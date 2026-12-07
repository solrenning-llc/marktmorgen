"""Tests of review.py, with canned replies on a throwaway git repository: no API is called and nothing real is touched.
Run: python3 tooling/api-review/test_review.py (tests/api-review-tool.test.ts runs it in CI)."""
import contextlib, io, json, os, shutil, socket, subprocess, sys, tempfile, urllib.error, urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import review  # noqa: E402

checks, failures = 0, []


def check(what, got, want):
    global checks
    checks += 1
    if got != want: failures.append(f"FAIL {what}\n  expected {want!r}\n  got      {got!r}")


TMP = tempfile.mkdtemp(prefix="api-review-test-")


def sh(*args, cwd):
    return subprocess.run(args, cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()


def make_repo():
    repo = os.path.join(TMP, "repo")
    os.makedirs(repo)
    sh("git", "init", "-q", cwd=repo)
    for k, v in (("user.name", "t"), ("user.email", "t@example.invalid"), ("commit.gpgsign", "false")): sh("git", "config", k, v, cwd=repo)
    os.makedirs(os.path.join(repo, "lib"))
    open(os.path.join(repo, "lib/a.ts"), "w").write("export const a = 1;\n")
    sh("git", "add", "-A", cwd=repo); sh("git", "commit", "-qm", "base", cwd=repo)
    base = sh("git", "rev-parse", "HEAD", cwd=repo)
    # The head adds a line that looks like a marker, a link to a file outside the trees and a big file.
    open(os.path.join(repo, "lib/a.ts"), "w").write("export const a = 2; // {{PR}} {{DIFF}}\n")
    open(os.path.join(repo, "lib/big.txt"), "w").write("".join(f"line {i} " + "x" * 100 + "\n" for i in range(1, 1001)))
    os.makedirs(os.path.join(repo, "lib/many"))
    for n in range(20): open(os.path.join(repo, f"lib/many/f{n}.txt"), "w").write("".join(f"line {i} " + "y" * 100 + "\n" for i in range(60)))
    os.symlink("../../../../outside.txt", os.path.join(repo, "lib/out-link"))
    # Export attributes that git archive would apply, an executable file and a line longer than one tool result.
    open(os.path.join(repo, ".gitattributes"), "w").write("hidden.txt export-ignore\nsubst.txt export-subst\n")
    open(os.path.join(repo, "hidden.txt"), "w").write("in the commit\n")
    open(os.path.join(repo, "subst.txt"), "w").write("$Format:%H$\n")
    open(os.path.join(repo, "run.sh"), "w").write("#!/bin/sh\n"); os.chmod(os.path.join(repo, "run.sh"), 0o755)
    open(os.path.join(repo, "long.txt"), "w").write("first\n" + "L" * 150_000 + "\nlast\n")
    sh("git", "add", "-A", cwd=repo); sh("git", "commit", "-qm", "head", cwd=repo)
    return repo, sh("git", "rev-parse", "HEAD", cwd=repo), base


REPO, HEAD, BASE = make_repo()
real_urlopen_top = urllib.request.urlopen
open(os.path.join(TMP, "outside.txt"), "w").write("SECRET-OUTSIDE\n")
FINAL_READY = "1. Veredito: READY\n2. nenhum\n\nVEREDITO: READY\nACHADOS: 0\nPREEXISTENTES: 0"
FINAL_CHANGES = "1. Veredito: CHANGES\n2. MÉDIO lib/a.ts:1\n\nVEREDITO: CHANGES\nACHADOS: 1\nPREEXISTENTES: 0"
runs = 0


def rehearse(canned, reviewer="terra", extra=()):
    """Runs main() with canned replies; returns (exit code, record, messages, stdout)."""
    global runs
    runs += 1
    out = os.path.join(TMP, f"out{runs}")
    f = os.path.join(TMP, f"canned{runs}.json")
    json.dump(canned, open(f, "w"))
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        code = review.main([REPO, "77", HEAD, BASE, reviewer, out, "--rehearsal", f, *extra])
    return code, json.load(open(os.path.join(out, "run.json"))), json.load(open(os.path.join(out, "messages.json"))), out


# 1. The request is the fixed text, filled, with the diff last.
diff = review.git(REPO, "diff", BASE, HEAD)
req = review.make_request(diff, 77, HEAD, BASE, 45)
doc = open(review.REQUEST_DOC, encoding="utf-8").read()
check("the request is the doc with its four markers filled and the diff in place of {{DIFF}}", req,
      doc.replace("{{PR}}", "77").replace("{{COMMIT}}", HEAD).replace("{{BASE}}", BASE).replace("{{ROUNDS}}", "44").replace("{{DIFF}}", diff))
check("a marker inside the diff is left as it is", "{{PR}} {{DIFF}}" in req, True)
notices = open(review.NOTICES_DOC, encoding="utf-8").read()
check("the limit notice is the full review's block of the notices doc", review.limit_notice() in notices.split("===== CONFERÊNCIA =====")[0], True)
check("and starts as that block does", review.limit_notice().startswith("Você atingiu o limite de leitura desta revisão."), True)

# 2. The tools read only the two trees.
root = os.path.join(TMP, "trees-check")
review.make_trees(REPO, HEAD, BASE, root)
t = review.Tools(root)
check("the trees have no .git", os.path.exists(os.path.join(root, "head/.git")), False)
check("read_file reads head/", t.read_file("head/lib/a.ts").split("\n")[1], "1\texport const a = 2; // {{PR}} {{DIFF}}")
check("read_file reads base/", t.read_file("base/lib/a.ts").split("\n")[1], "1\texport const a = 1;")
for bad in ("head/../../outside.txt", "/etc/passwd", "head/lib/out-link", "lib/a.ts", "trees-check", "head/.git/config"):
    try:
        t.read_file(bad); check(f"read_file refuses {bad}", "read", "refused")
    except ValueError:
        check(f"read_file refuses {bad}", "refused", "refused")
try:
    t.list_dir("head/../.."); check("list_dir refuses a path outside", "listed", "refused")
except ValueError:
    check("list_dir refuses a path outside", "refused", "refused")
check("search does not follow a link out of the trees", t.search("SECRET-OUTSIDE", "head/"), "(no matches)")
os.makedirs(os.path.join(root, "head/node_modules/pkg"))
open(os.path.join(root, "head/node_modules/pkg/i.js"), "w").write("COMMITTED_DEP\n")
check("a node_modules committed in the PR is searched, read and listed alike (#5553 A4)",
      (t.search("COMMITTED_DEP", "head/"), t.read_file("head/node_modules/pkg/i.js").split("\n")[1], "node_modules/" in t.list_dir("head").split("\n")),
      ("head/node_modules/pkg/i.js:1:COMMITTED_DEP", "1\tCOMMITTED_DEP", True))
shutil.rmtree(os.path.join(root, "head/node_modules"))
check("search refuses .. in the filter", t.search("x", "head/../"), "error: path not allowed")
check("search refuses a filter outside the trees", t.search("x", "lib/"), "error: path_glob must start with head/ or base/")
check("search finds in head/", t.search("const a = 2", "head/lib/*.ts"), "head/lib/a.ts:1:export const a = 2; // {{PR}} {{DIFF}}")
page = t.read_file("head/lib/big.txt")
check("read_file returns 400 lines and says where the file continues", (page.split("\n")[0], page.split("\n")[-1]),
      ("head/lib/big.txt lines 1-400 of 1001", "[the file continues: 601 more lines, from start_line=401]"))
cut = t.read_file("head/lib/big.txt", 1, 1000)
check("a cut by size says from which line to continue", "call again with start_line=" in cut.split("\n")[-1], True)
check("and is within the size limit", len(cut) < review.MAX_TOOL_CHARS + 200, True)
big_search = t.search("line", "head/")
check("a long search is cut and lists what it left out", "[cut at the size limit:" in big_search and "Matching lines not shown, by file (count; + means the file reached the 50 a search returns and may have more): head/lib/" in big_search, True)
check("list_dir lists a folder", t.list_dir("head/lib").split("\n")[1:], ["a.ts", "big.txt", "many/", "out-link"])

# 3. A whole run that ends by itself.
code, rec, msgs, out = rehearse([{"calls": [{"name": "list_dir", "args": {"path": "head/lib"}}], "cost": 0.01, "gen": "gen-1"},
                                 {"text": FINAL_CHANGES, "cost": 0.02, "gen": "gen-2"}])
check("a natural run exits 0", code, 0)
check("its record", {k: rec[k] for k in ("pr", "head", "base", "reviewer", "ended", "format", "verdict", "findings", "preexisting", "may_count", "turns", "api_calls", "generations", "failure", "cost_known", "served_models", "providers")},
      {"pr": 77, "head": HEAD, "base": BASE, "reviewer": "GPT-6.1 Terra (OpenAI)", "ended": "natural", "format": "ok", "verdict": "CHANGES",
       "findings": 1, "preexisting": 0, "may_count": False, "turns": 2, "api_calls": 2, "generations": ["gen-1", "gen-2"], "failure": None,
       "cost_known": True, "served_models": ["rehearsal"], "providers": ["rehearsal"]})
check("a rehearsal never counts, while the same real run would", review.may_count(rec["ended"], rec["format"], rec["verdict"], False, rec["finishes"]), True)
check("the cost is summed", round(rec["cost"], 6), 0.03)
check("the request sent is the one recorded", review.sha256(msgs[0]["content"]), rec["request_sha256"])
check("the answer is the one recorded", review.sha256(open(os.path.join(out, "answer.md")).read()), rec["answer_sha256"])
check("the program's hash is recorded", rec["program_sha256"], review.sha256(open(review.__file__, "rb").read()))
check("the tool result reaches the GPT-6.1 Terra as it is", msgs[2]["content"].split("\n")[0], "head/lib: entries 1-4 of 4")
check("the run folder holds the trees and the log", all(os.path.exists(os.path.join(out, p)) for p in ("trees/head/lib/a.ts", "trees/base/lib/a.ts", "log.jsonl")), True)

# 4. For the Gemini 4 Neon, a tool result goes inside an object of its own.
code, rec, msgs, _ = rehearse([{"calls": [{"name": "read_file", "args": {"path": "head/lib/a.ts"}}], "cost": 0.01},
                               {"text": FINAL_READY, "cost": 0.01}], reviewer="gemini")
check("the Gemini 4 Neon gets {\"output\": result}", json.loads(msgs[2]["content"])["output"].split("\n")[0], "head/lib/a.ts lines 1-2 of 2")
check("its record names it", (rec["reviewer"], rec["model"], rec["budget"]), ("Gemini 4 Neon (Google)", "google/gemini-4-neon", 3.0))

# 5. The limits: the budget, the turns and a tool call after the notice.
code, rec, msgs, _ = rehearse([{"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": 1.40},
                               {"text": FINAL_CHANGES, "cost": 0.05}])
check("past 85% of the budget the notice is sent", msgs[-2]["content"], review.limit_notice())
check("and the run is a cut run that does not count", (rec["ended"], review.may_count(rec["ended"], rec["format"], rec["verdict"], False, rec["finishes"]), rec["verdict"]), ("budget", False, "CHANGES"))
code, rec, msgs, _ = rehearse([{"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": 0.01},
                               {"calls": [{"name": "list_dir", "args": {"path": "base"}}], "cost": 0.01},
                               {"text": FINAL_READY, "cost": 0.01}], extra=("--turns", "2"))
check("on the last turn a tool call is refused", [m["content"] for m in msgs if m["role"] == "tool"][-1], review.REFUSED)
check("and one more call is made: a forced conclusion cut by turns", (rec["ended"], rec["forced_conclusion"], rec["turns"], rec["api_calls"]), ("turns", True, 3, 3))
code, rec, msgs, _ = rehearse([{"text": FINAL_READY, "cost": 0.01, "finish": "length"}])
check("a final reply cut by the token limit is a cut run", (rec["ended"], rec["length_cut"]), ("tokens", True))

# 6. The form of the answer.
code, rec, msgs, _ = rehearse([{"text": "Ainda estou lendo.", "cost": 0.01}, {"text": FINAL_READY, "cost": 0.01}])
check("a reply with no tool call is the answer, never asked again (#5551 A1)",
      ([m["role"] for m in msgs].count("user"), rec["api_calls"], rec["ended"], rec["format"]), (1, 1, "natural", "bad"))
code, rec, msgs, out = rehearse([{"text": "1. Veredito: CHANGES\n2. ALTO lib/a.ts:1 o achado", "cost": 0.01}, {"text": FINAL_READY, "cost": 0.01}])
check("a CHANGES without the closing lines is kept, not replaced by a later READY (#5551 A1)",
      (open(os.path.join(out, "answer.md")).read().endswith("o achado"), rec["verdict"], rec["format"], rec["may_count"]), (True, None, "bad", False))
check("closing lines with a blank line between them are a bad form (#5551 A6)",
      review.closing("1. Veredito: READY\n\nVEREDITO: READY\n\nACHADOS: 0\nPREEXISTENTES: 0")[0], "bad")
check("a closing READY that contradicts the CHANGES of item 1 is incoherent (#5551 A6)",
      review.closing("1. Veredito: CHANGES\n2. ALTO x\n\nVEREDITO: READY\nACHADOS: 0\nPREEXISTENTES: 0")[0], "incoherent")
check("closing lines without item 1's verdict are incoherent", review.closing("2. nada\nVEREDITO: READY\nACHADOS: 0\nPREEXISTENTES: 0")[0], "incoherent")
check("a space after a closing line, or a blank line after them, is a bad form (#5551 A6)",
      (review.closing(FINAL_READY + " ")[0], review.closing(FINAL_READY + "\n\n")[0], review.closing(FINAL_READY + "\n")[0]), ("bad", "bad", "ok"))
check("item 1 in bold is read", review.closing("1. **Veredito: CHANGES**\n2. ALTO x\n\nVEREDITO: CHANGES\nACHADOS: 1\nPREEXISTENTES: 0")[0], "ok")
conferir = review.closing("1. Veredito: CONFERIR\n\nVEREDITO: CONFERIR\nACHADOS: 0\nPREEXISTENTES: 0")
check("a CONFERIR in the asked form does not count (#5551 A16)", (conferir[:2], review.may_count("natural", *conferir[:2], False, ["stop"])), (("ok", "CONFERIR"), False))
check("CHANGES with 0 findings is incoherent", review.closing("1. Veredito: CHANGES\nVEREDITO: CHANGES\nACHADOS: 0\nPREEXISTENTES: 0")[0], "incoherent")
check("a line after the three is a bad form", review.closing(FINAL_READY + "\nObrigado.")[0], "bad")
check("bold closing lines are a bad form", review.closing("**VEREDITO: READY**\nACHADOS: 0\nPREEXISTENTES: 0")[0], "bad")

# 7. Failures still leave the record.
code, rec, msgs, _ = rehearse([{"text": FINAL_READY, "no_cost": True}])
check("a reply without its cost stops the run, with a record", (code, rec["ended"], rec["cost_known"], rec["failure"]),
      (1, "failed", False, "a reply's usage has no valid cost: the spending cap cannot be applied"))
code, rec, msgs, _ = rehearse([{"raise": "connection reset"}, {"text": FINAL_READY, "cost": 0.01}])
check("a request that never reached the API is tried again", (code, rec["retries"], rec["ended"], rec["cost_known"]), (0, 1, "natural", True))
code, rec, msgs, _ = rehearse([{"raise": "refused"}] * 9)
check("nine requests that never reached the API stop the run, with 8 retries counted (#5551 A10)",
      (code, rec["retries"], rec["failure"]), (1, 8, "the request did not reach the API in 9 attempts: refused"))
code, rec, msgs, _ = rehearse([{"text": "", "cost": 0.0}, {"text": "", "cost": 0.0}, {"text": "", "cost": 0.0}])
check("three empty replies in a row stop the run", (code, rec["failure"].startswith("an empty reply (3 in a row"), rec["api_calls"]), (1, True, 3))
code, rec, msgs, _ = rehearse([{"calls": [{"name": "read_file", "args": {"path": "head/lib/a.ts", "evil": 1}}, {"name": "rm", "args": {}}], "cost": 0.01},
                               {"text": FINAL_READY, "cost": 0.01}])
check("bad tool arguments and unknown tools get an error, not a crash",
      [m["content"][:6] for m in msgs if m["role"] == "tool"], ["error:", "error:"])

# 8. What the program refuses before any call.
for argv, why in (([REPO, "77", HEAD[:10], BASE, "terra", os.path.join(TMP, "x1")], "a short commit ID"),
                  ([REPO, "77", HEAD, BASE, "terra", TMP], "an output folder that exists"),
                  ([REPO, "77", HEAD, BASE, "terra", os.path.join(TMP, "x2"), "--budget", "0"], "a zero budget")):
    try:
        with contextlib.redirect_stderr(io.StringIO()): review.main(argv)
        check(f"refuses {why}", "ran", "refused")
    except SystemExit:
        check(f"refuses {why}", "refused", "refused")

# 10. The fixes of the first review round (findings of #5550).
check("the copies keep a file marked export-ignore", open(os.path.join(root, "head/hidden.txt")).read(), "in the commit\n")
check("the copies do not apply export-subst", open(os.path.join(root, "head/subst.txt")).read(), "$Format:%H$\n")
check("the copies keep the executable bit and the links", (os.access(os.path.join(root, "head/run.sh"), os.X_OK), os.readlink(os.path.join(root, "head/lib/out-link"))),
      (True, "../../../../outside.txt"))
first = t.read_file("head/long.txt", 2, 2)
check("a line longer than one result comes in pieces", (first.split("\n")[0], first.split("\n")[-1]),
      (f"head/long.txt line 2 of 4, characters 0-{review.BODY_CHARS} of 150000", f"[line 2 continues: call again with start_line=2, end_line=2, from_char={review.BODY_CHARS}]"))
lastpiece = t.read_file("head/long.txt", 2, 2, from_char=120000)
check("and its last piece reaches the end of the line", (lastpiece.split("\n")[0], lastpiece.split("\n")[1].endswith("L" * 10), lastpiece.count("\n")),
      ("head/long.txt line 2 of 4, characters 120000-150000 of 150000", True, 1))
mixed = t.read_file("head/long.txt", 1, 4)
check("a long line after short ones starts the next call", mixed.split("\n")[-1], "[cut at the size limit: lines 2-4 were not returned; call again with start_line=2]")
MARK = " [match 50 of this file, the most a search returns per file: it may have more]"
open(os.path.join(root, "head/many.txt"), "w").write("hit\n" * 70)
many = t.search("hit", "head/many.txt").split("\n")
check("a file's 50th match is marked: it may have more, never cut silently (#5551 A7)", (len(many), many[-1]), (50, "head/many.txt:50:hit" + MARK))
open(os.path.join(root, "head/few.txt"), "w").write("hit\n" * 49)
few = t.search("hit", "head/few.txt")
check("a file with 49 matches has them all and no mark (#5551 A17)", (few.count("head/few.txt:"), "[match 50" in few), (49, False))
open(os.path.join(root, "head/co:lon.txt"), "w").write("hit\n" * 70)
colon = t.search("hit", "head/co*").split("\n")
check("a file name holding ':' is read whole (#5551 A7)", (colon[0], colon[-1]), ("head/co:lon.txt:1:hit", "head/co:lon.txt:50:hit" + MARK))
open(os.path.join(root, "head/new\nline.txt"), "w").write("hit\n" * 70)
nl = t.search("hit", "head/new*").split("\n")
check("a file name holding a line break is shown quoted and never splits the result (#5551 A18)",
      (len(nl), nl[0], nl[-1].endswith(MARK)), (50, '"head/new\\nline.txt":1:hit', True))
real_run = review.subprocess.run
review.subprocess.run = lambda *a, **k: subprocess.CompletedProcess(a, 0, b"head/x.txt\x001\x00hit\nhead/y.txt:2:hit\n", b"")
odd_out = t.search("hit", "head/")
review.subprocess.run = real_run
check("search output that does not read whole is an error, never a partial result", odd_out, "error: the search output could not be read")
os.makedirs(os.path.join(root, "head/cap"))
for i in range(600): open(os.path.join(root, f"head/cap/file_{i:04}_abcdefghij.txt"), "w").write("hit " + "z" * 20 + "\n" * 0 + "\n" + ("hit\n" * 49))
capped = t.search("hit", "head/cap/")
check("a search with many capped files stays within one result's limit, and counts what it left out (#5551 A20, A21)",
      (len(capped) <= review.MAX_TOOL_CHARS, "(50+)" in capped.split("\n")[-1], capped.split("\n")[-1].startswith("[cut at the size limit:")), (True, True, True))
os.symlink(TMP, os.path.join(root, "head/lib/dir-link"))
check("a search through a link that leaves the copies is refused, also for a path that does not exist (#5551 A9)",
      (t.search("SECRET", "head/lib/dir-link/")[:6], t.search("x", "head/lib/dir-link/no_such_dir/")[:6], t.search("x", "head/lib/dir-link/outside.txt")[:6]),
      ("error:", "error:", "error:"))
check("the refusal does not tell whether the outside path exists",
      t.search("x", "head/lib/dir-link/no_such_dir/") == t.search("x", "head/lib/dir-link/" + os.path.basename(REPO) + "/"), True)
os.remove(os.path.join(root, "head/lib/dir-link"))

code, rec, msgs, out = rehearse([{"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": 0.01, "finish": "length"},
                                 {"text": FINAL_READY, "cost": 0.01}])
check("a tool-call reply cut by the token limit makes the run a cut run", (rec["ended"], rec["length_cut"]), ("tokens", True))
code, rec, msgs, out = rehearse([{"text": "1. Veredito: CHANGES\n2. GRAVE lib/a.ts:1 o achado", "cost": 0.01, "finish": "length"},
                                 {"text": "VEREDITO: CHANGES\nACHADOS: 1\nPREEXISTENTES: 0", "cost": 0.01}])
check("a final reply cut by the token limit before the closing lines is not nudged",
      (rec["ended"], "nudges" in rec, rec["api_calls"], open(os.path.join(out, "answer.md")).read().endswith("o achado")), ("tokens", False, 1, True))
code, rec, msgs, out = rehearse([{"text": FINAL_CHANGES, "no_cost": True}])
check("a reply without its cost is kept as the answer", (open(os.path.join(out, "answer.md")).read(), msgs[-1]["content"], rec["answer_sha256"]),
      (FINAL_CHANGES, FINAL_CHANGES, review.sha256(FINAL_CHANGES)))
for bad in (None, "abc", -1, float("nan"), float("inf"), True):
    code, rec, msgs, out = rehearse([{"text": FINAL_READY, "cost": bad}])
    check(f"a cost of {bad!r} stops the run at once, without a retry", (code, rec["retries"], rec["cost_known"], rec["failure"]),
          (1, 0, False, "a reply's usage has no valid cost: the spending cap cannot be applied"))
check("the record stays valid JSON", json.loads(open(os.path.join(out, "run.json")).read(), parse_constant=lambda c: (_ for _ in ()).throw(ValueError(c)))["cost"], 0.0)
code, rec, msgs, out = rehearse([{"text": "", "cost": 1.30}, {"text": FINAL_READY, "cost": 0.01}])
check("once the spending passed 85% of the cap, an empty reply is asked again only as the last turn, with the notice: a cut run",
      (code, rec["retries"], rec["ended"], rec["may_count"], msgs[-2]["content"]), (0, 1, "budget", False, review.limit_notice()))
code, rec, msgs, out = rehearse([{"text": "parte", "cost": 0.4, "cut": True, "gen": "g-cut"}, {"text": FINAL_READY, "cost": 0.01, "gen": "g-ok"}])
check("a cut stream whose cost arrived stops the run, its cost counted, without a retry",
      (code, round(rec["cost"], 6), rec["generations"], rec["retries"], rec["cost_known"], "its cost was US$ 0.4" in rec["failure"]), (1, 0.4, ["g-cut"], 0, True, True))
code, rec, msgs, out = rehearse([{"text": "parte", "cut": True, "no_cost": True, "gen": "g-cut"}, {"text": FINAL_READY, "cost": 0.01}])
check("a cut stream with part of a reply and no cost stops the run: its cost is unknown",
      (code, rec["cost_known"], rec["generations"], "generation g-cut" in rec["failure"]), (1, False, ["g-cut"], True))
code, rec, msgs, out = rehearse([{"text": "", "cut": True, "no_cost": True, "gen": "g-id"}, {"text": FINAL_READY, "cost": 0.01}])
check("a stream cut with only its identifier, no cost, stops the run with the cost unknown",
      (code, rec["retries"], rec["cost_known"], rec["generations"]), (1, 0, False, ["g-id"]))
code, rec, msgs, out = rehearse([{"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": 0.01}, {"text": "ok", "no_cost": True}])
check("a failed run records the turns it reached", (rec["turns"], rec["api_calls"]), (2, 2))
code, rec, msgs, out = rehearse([{"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": 0.01}, {"text": "Ainda lendo.", "cost": 0.01},
                                 {"text": FINAL_READY, "cost": 0.01}], extra=("--turns", "3"))
check("a reply without tool calls before the last turn ends the run there", (rec["turns"], rec["ended"], [m["role"] for m in msgs].count("user")), (2, "natural", 1))
check("the record names the reviewer: two of the three of RA (b)", sorted(review.REVIEWERS), ["gemini", "terra"])
for bad in ("inf", "nan", "-1"):
    try:
        with contextlib.redirect_stderr(io.StringIO()): review.main([REPO, "77", HEAD, BASE, "terra", os.path.join(TMP, "y" + bad), "--budget", bad])
        check(f"refuses the budget {bad}", "ran", "refused")
    except SystemExit:
        check(f"refuses the budget {bad}", "refused", "refused")

# 12. The findings of #5551's full reviews.
read3 = [{"name": "read_file", "args": {"path": "head/long.txt", "start_line": 2, "end_line": 2}}] * 3
code, rec, msgs, out = rehearse([{"calls": read3, "cost": 0.01}, {"text": FINAL_READY, "cost": 0.01}])
sent_results = [m["content"] for m in msgs if m["role"] == "tool"]
check("the round's limit is checked before a result is added, on what is sent (#5551 A8)",
      (sum(len(c) for c in sent_results) <= review.MAX_ROUND_CHARS, sent_results[-1]), (True, review.OVER_ROUND))
ran = []
real_read = review.Tools.read_file
review.Tools.read_file = lambda self, *a, **k: (ran.append(1), real_read(self, *a, **k))[1]
read30 = [{"name": "read_file", "args": {"path": "head/long.txt", "start_line": 2, "end_line": 2}}] * 30
code, rec, msgs, out = rehearse([{"calls": read30, "cost": 0.01}, {"text": FINAL_READY, "cost": 0.01}])
review.Tools.read_file = real_read
sent_results = [m["content"] for m in msgs if m["role"] == "tool"]
check("with 30 calls the round, refusals included, stays within its limit, and the calls after a full round never run (#5551 A8, A15)",
      (sum(len(c) for c in sent_results) <= review.MAX_ROUND_CHARS, len(ran), sent_results.count(review.OVER_ROUND)), (True, 3, 28))
code, rec, msgs, out = rehearse([{"calls": read3, "cost": 0.01}, {"text": FINAL_READY, "cost": 0.01}], reviewer="gemini")
sent_results = [m["content"] for m in msgs if m["role"] == "tool"]
class Args: budget, turns = 1.0, 5
fill = review.Run(Args, review.REVIEWERS["terra"], root, tempfile.mkdtemp(dir=TMP), None)
fill.tools = type("Fill", (), {"read_file": lambda self, **k: "x" * 49_990})()
fill.answer_calls({"text": "", "reasoning": [], "calls": [{"id": f"c{i}", "name": "read_file", "args": "{}"} for i in range(13)]})
fill.log.close()
check("room is kept for the refusals: a round that fills up still stays within its limit (#5551 A8)",
      sum(len(m["content"]) for m in fill.messages if m["role"] == "tool") <= review.MAX_ROUND_CHARS, True)
fit = review.Run(Args, review.REVIEWERS["terra"], root, tempfile.mkdtemp(dir=TMP), None)
fit.tools = type("Fit", (), {"read_file": lambda self, **k: "x" * 49_964})()
fit.answer_calls({"text": "", "reasoning": [], "calls": [{"id": f"c{i}", "name": "read_file", "args": "{}"} for i in range(3)]})
fit.log.close()
check("three results that fit the round are all returned: room is kept only for the calls still to come (#5551 A19)",
      [m["content"] == review.OVER_ROUND for m in fit.messages if m["role"] == "tool"], [False, False, False])
many_calls = review.Run(Args, review.REVIEWERS["gemini"], root, tempfile.mkdtemp(dir=TMP), None)
many_calls.tools = type("Short", (), {"read_file": lambda self, **k: "x" * 1_600})()
many_calls.answer_calls({"text": "", "reasoning": [], "calls": [{"id": f"c{i}", "name": "read_file", "args": "{}"} for i in range(100)]})
many_calls.log.close()
check("100 calls in a reply, results and refusals together, stay within the round's limit (#5551 A8)",
      sum(len(m["content"]) for m in many_calls.messages if m["role"] == "tool") <= review.MAX_ROUND_CHARS, True)
code, rec, msgs, out = rehearse([{"calls": [{"name": "list_dir", "args": {"path": "head"}}] * 101, "cost": 0.01}, {"text": FINAL_READY, "cost": 0.01}])
check("a reply with more than 100 tool calls stops the run (#5551 A8)",
      (code, rec["ended"], rec["failure"]), (1, "failed", "a reply asked for 101 tool calls at once, more than the 100 a reply may hold"))
code, rec, msgs, out = rehearse([{"text": FINAL_CHANGES, "calls": [{"name": "list_dir", "args": {"path": "head"}}] * 101, "cost": 0.01}])
check("its text and its tool calls are kept, in the answer and in the conversation (#5552 A3)",
      (code, open(os.path.join(out, "answer.md")).read(), msgs[-1]["content"], len(msgs[-1]["tool_calls"]), msgs[-1]["tool_calls"][0]["id"].startswith("call_")),
      (1, FINAL_CHANGES, FINAL_CHANGES, 101, True))
check("for Gemini the wrapped result is what is counted", (sum(len(c) for c in sent_results) <= review.MAX_ROUND_CHARS, json.loads(sent_results[-1])["output"]),
      (True, review.OVER_ROUND))
code, rec, msgs, out = rehearse([{"text": FINAL_READY, "cost": 0.01}])
check("the record gives the hash read when the program started", (rec["program_sha256"], rec["program_changed"]),
      (review.sha256(open(review.__file__, "rb").read()), False))
started = review.PROGRAM_SHA256
review.PROGRAM_SHA256 = "0" * 64
code, rec, msgs, out = rehearse([{"text": FINAL_READY, "cost": 0.01}])
review.PROGRAM_SHA256 = started
check("a program file changed during the run makes the run not count (#5551 A4)",
      (code, rec["program_changed"], rec["ended"], rec["failure"], rec["program_sha256"]), (1, True, "failed", "the program file changed during the run", "0" * 64))
real_open = review.open if hasattr(review, "open") else open
def no_program(f, *a, **k):
    if os.path.abspath(str(f)) == os.path.abspath(review.__file__) and "b" in (a[0] if a else k.get("mode", "")): raise OSError("gone")
    return real_open(f, *a, **k)
review.open = no_program
code, rec, msgs, out = rehearse([{"text": FINAL_READY, "cost": 0.01}])
del review.open
check("a program file that can no longer be read at the end still leaves the record, as changed",
      (code, rec["program_changed"], rec["ended"]), (1, True, "failed"))
check("a redirect is never followed (#5551 A2)",
      (review.NoRedirect().redirect_request(urllib.request.Request(review.URL), None, 307, "Temporary Redirect", {}, "http://elsewhere.invalid/"),
       any(isinstance(h, review.NoRedirect) for h in urllib.request._opener.handlers)), (None, True))
urllib.request.install_opener(None)
# Run as a program: the code that runs is compiled from the bytes whose hash the record gives, also when the file changes
# after Python loaded it (#5551 A4). The copy changes its own file right after loading, before main() runs.
prog = os.path.join(TMP, "prog")
os.makedirs(os.path.join(prog, "tooling/api-review")); os.makedirs(os.path.join(prog, "docs"))
for d in ("outside-review-api-full-request.md", "outside-review-api-limit-notices.md"):
    shutil.copy(os.path.join(review.DOCS, d), os.path.join(prog, "docs", d))
src = open(review.__file__, encoding="utf-8").read()
cut = src.index('if __name__ == "__main__":')
copy_path = os.path.join(prog, "tooling/api-review/review.py")
open(copy_path, "w", encoding="utf-8").write(src[:cut] + 'if __name__ == "__main__": open(__file__, "a").write("\\n# changed after load\\n")\n' + src[cut:])
json.dump([{"text": FINAL_READY, "cost": 0.01}], open(os.path.join(TMP, "prog.json"), "w"))
done = subprocess.run([sys.executable, "-I", copy_path, REPO, "77", HEAD, BASE, "terra", os.path.join(TMP, "progout"), "--rehearsal", os.path.join(TMP, "prog.json")],
                      capture_output=True, text=True)
prec = json.load(open(os.path.join(TMP, "progout/run.json")))
check("run as a program, the record's hash is the one of the code that ran, even after the file changed on loading",
      (done.returncode, prec["program_sha256"], prec["program_changed"], prec["ended"]),
      (0, review.sha256(open(copy_path, "rb").read()), False, "natural"))
# The copy also changes its file again from inside the code that runs: the record still gives the hash of the bytes that
# ran, and the run fails because the file is no longer those bytes.
cut2 = src.index("PROGRAM_SHA256 = ")
open(copy_path, "w", encoding="utf-8").write(src[:cut2] + 'if __name__ == "review_program": open(__file__, "a").write("\\n# changed again\\n")\n'
                                              + src[cut2:cut] + 'if __name__ == "__main__": open(__file__, "a").write("\\n# changed after load\\n")\n' + src[cut:])
ran_bytes = open(copy_path, "rb").read() + b"\n# changed after load\n"
done = subprocess.run([sys.executable, "-I", copy_path, REPO, "77", HEAD, BASE, "terra", os.path.join(TMP, "progout2"), "--rehearsal", os.path.join(TMP, "prog.json")],
                      capture_output=True, text=True)
prec = json.load(open(os.path.join(TMP, "progout2/run.json")))
check("the record gives the hash of the bytes that ran, and a file changed while they run fails the run (#5551 A4)",
      (done.returncode, prec["program_sha256"], prec["program_changed"], prec["ended"]), (1, review.sha256(ran_bytes), True, "failed"))
for k, v in (("diff.noprefix", "true"), ("color.diff", "always"), ("diff.mnemonicPrefix", "true")): sh("git", "config", k, v, cwd=REPO)
code, rec, msgs, out = rehearse([{"text": FINAL_READY, "cost": 0.01}])
for k in ("diff.noprefix", "color.diff", "diff.mnemonicPrefix"): sh("git", "config", "--unset", k, cwd=REPO)
check("no git setting changes the diff's prefixes or adds color (#5551 A11)",
      ("diff --git a/lib/a.ts b/lib/a.ts" in msgs[0]["content"], "\x1b" in msgs[0]["content"]), (True, False))

# 11. The fixes of the second round (conferences of #5550), and the closing simplification of #5550's last open findings.
code, rec, msgs, out = rehearse([{"text": FINAL_CHANGES, "cost": 0.3, "cut": True, "gen": "g-cut", "finish": None},
                                 {"text": FINAL_READY, "cost": 0.01, "gen": "g-ok"}])
check("a cut reply is kept in the record, marked as cut, and the run stops",
      (code, rec["verdict"], [(c["gen"], c["text"], c["cost"]) for c in rec["cut_replies"]]), (1, None, [("g-cut", FINAL_CHANGES, 0.3)]))
code, rec, msgs, out = rehearse([{"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": 0.2, "cut": True, "finish": "length"},
                                 {"text": FINAL_READY, "cost": 0.01}])
check("a cut tool-call reply that ended for length stops the run and marks the cut; a later READY never counts",
      (code, rec["ended"], rec["length_cut"], rec["verdict"], [c["tool_calls"][0]["name"] for c in rec["cut_replies"]], rec["cut_replies"][0]["tool_calls"][0]["id"] != ""),
      (1, "failed", True, None, ["list_dir"], True))
code, rec, msgs, out = rehearse([{"text": "parte", "cost": 0.4, "cut": True, "gen": "g1", "served": "m-a", "provider": "P-a",
                                  "prompt_tokens": 1000, "completion_tokens": 500}])
check("a cut call counts as a call, with its tokens and who served it",
      (rec["api_calls"], rec["served_models"], rec["providers"], rec["prompt_tokens"], rec["completion_tokens"]),
      (1, ["m-a"], ["P-a"], 1000, 500))
code, rec, msgs, out = rehearse([{"text": "", "calls": [{"name": "search", "args": {"pattern": "x"}}], "cost": 0.1, "cut": True,
                                  "reasoning": [{"type": "reasoning.text", "text": "pensando", "index": 0}]}])
check("a cut reply keeps its reasoning and its tool call ids in the record (#5550 N35)",
      (rec["cut_replies"][0]["reasoning"][0]["text"], rec["cut_replies"][0]["tool_calls"][0]["id"].startswith("call_"),
       rec["cut_replies"][0]["tool_calls"][0]["args"]), ("pensando", True, '{"pattern": "x"}'))
code, rec, msgs, out = rehearse([{"text": "parte", "cut": True, "no_cost": True, "gen": "g-x", "provider": "P-x"}])
check("a fatal cut still records who served it", (rec["providers"], rec["api_calls"], rec["cost_known"]), (["P-x"], 1, False))

# 13. The findings of #5552's full reviews.
null_file = os.path.join(TMP, "null.json"); open(null_file, "w").write("null")
calls_made = []
urllib.request.urlopen = lambda *a, **k: calls_made.append(1)
for content, why in (("null", "JSON null"), ('{"text": "x"}', "an object")):
    open(null_file, "w").write(content)
    try:
        with contextlib.redirect_stdout(io.StringIO()): review.main([REPO, "77", HEAD, BASE, "terra", os.path.join(TMP, f"nullout{len(why)}"), "--rehearsal", null_file])
        check(f"a rehearsal file holding {why} is refused before any call (#5552 A1)", "ran", "refused")
    except SystemExit as e:
        check(f"a rehearsal file holding {why} is refused before any call (#5552 A1)", (str(e), calls_made), ("the rehearsal file must hold a JSON list of replies", []))
try:
    with contextlib.redirect_stdout(io.StringIO()): review.main([REPO, "77", HEAD, BASE, "terra", os.path.join(TMP, "emptyname"), "--rehearsal", ""])
    check("a rehearsal option with an empty file name never becomes a real call (#5552 A1)", "ran", "stopped")
except (SystemExit, OSError):
    check("a rehearsal option with an empty file name never becomes a real call (#5552 A1)", ("stopped", calls_made), ("stopped", []))
urllib.request.urlopen = real_urlopen_top
code, rec, msgs, out = rehearse([])
check("an empty list is still a rehearsal, never a real call", (rec["rehearsal"], rec["failure"], calls_made), (True, "the canned replies ran out", []))
code, rec, msgs, out = rehearse([{"text": "", "cost": 0.01}, {"text": "", "cost": 0.01}, {"text": FINAL_READY, "cost": 0.01}], extra=("--turns", "2"))
check("every call is a turn: empty replies never pass the turn limit (#5552 A2)",
      (code, rec["api_calls"], rec["turns"], rec["ended"], rec["may_count"]), (1, 2, 2, "failed", False))
code, rec, msgs, out = rehearse([{"text": "", "cost": 0.01}, {"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": 0.01},
                                 {"text": FINAL_READY, "cost": 0.01}], extra=("--turns", "3"))
check("an empty reply is asked again as the next turn, and the last turn still gets the notice (#5552 A2)",
      (code, rec["api_calls"], rec["ended"], rec["retries"], msgs[-2]["content"]), (0, 3, "turns", 1, review.limit_notice()))
code, rec, msgs, out = rehearse([{"text": FINAL_READY, "cost": 0.01, "finish": "content_filter"}])
check("an answer stopped by a content filter is kept and does not count (#5552 A4)",
      (rec["ended"], rec["format"], rec["finish"], rec["may_count"], open(os.path.join(out, "answer.md")).read()), ("natural", "ok", "content_filter", False, FINAL_READY))
check("the same answer ended as a whole answer would count, in a real run", review.may_count("natural", "ok", "READY", False, ["tool_calls", "stop"]), True)
check("in a real run, an answer ended by a content filter or an error never counts (#5552 A4)",
      [review.may_count("natural", "ok", "READY", False, ["tool_calls", f]) for f in ("content_filter", "error", None)], [False, False, False])
check("in a real run, a filtered or odd reply before the answer makes the run not count (#5552 A4)",
      [review.may_count("natural", "ok", "READY", False, [f, "stop"]) for f in ("content_filter", "error", None, "length")], [False, False, False, False])
check("a run with no whole reply never counts", review.may_count("natural", "ok", "READY", False, []), False)
check("an answer that did not end with stop never counts, even after whole replies", review.may_count("natural", "ok", "READY", False, ["stop", "tool_calls"]), False)
code, rec, msgs, out = rehearse([{"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": 0.01, "finish": "content_filter"},
                                 {"text": FINAL_READY, "cost": 0.01}])
check("the record gives how each whole reply ended (#5552 A4)", rec["finishes"], ["content_filter", "stop"])
os.symlink("../base/lib/a.ts", os.path.join(root, "head/blink"))
os.symlink("../base/lib", os.path.join(root, "head/bdir"))
for why, call in (("read_file", lambda: t.read_file("head/blink")), ("list_dir", lambda: t.list_dir("head/bdir")),
                  ("search", lambda: t.search("const", "head/bdir/"))):
    try: got = call()
    except ValueError as e: got = f"error: {e}"
    check(f"{why} refuses a head/ path that a link leads into base/ (#5552 A6)", got, "error: this path leads by a link into the other copy; read that copy's path instead")
check("an explicit base/ path is still read", t.read_file("base/lib/a.ts").split("\n")[1], "1\texport const a = 1;")
for why, call in (("read_file", lambda: t.read_file("head/../base/lib/a.ts")), ("list_dir", lambda: t.list_dir("head/../base/lib"))):
    try: got = call()
    except ValueError as e: got = f"error: {e}"
    check(f"{why} refuses a head/ path that leads into base/ by .. (#5552 A6)", got, "error: this path leads by a link into the other copy; read that copy's path instead")
os.remove(os.path.join(root, "head/blink")); os.remove(os.path.join(root, "head/bdir"))
os.makedirs(os.path.join(TMP, "outside-dir"), exist_ok=True)
os.symlink(os.path.join(TMP, "outside-dir"), os.path.join(root, "head/lib/link_exists"))
os.symlink(os.path.join(TMP, "no-such-dir"), os.path.join(root, "head/lib/link_missing"))
listing = t.list_dir("head/lib").split("\n")[1:]
check("list_dir never follows a link: one to an outside folder looks like one to nothing (#5552 A8, A12)",
      [n for n in listing if n.startswith("link_")], ["link_exists", "link_missing"])
os.remove(os.path.join(root, "head/lib/link_exists")); os.remove(os.path.join(root, "head/lib/link_missing"))
os.makedirs(os.path.join(root, "head/longnames"))
for i in range(800): open(os.path.join(root, f"head/longnames/{i:04}_" + "n" * 200), "w").close()
pages, start, seen = [], 1, []
while start:
    pg = t.list_dir("head/longnames", start=start); pages.append(pg)
    seen += [l for l in pg.split("\n")[1:] if not l.startswith("[more entries")]
    start = int(pg.split("start=")[1].split(",")[0]) if "[more entries" in pg else None
check("list_dir cuts a page by size too, says where to continue, and the pages hold every entry once (#5552 A9)",
      (len(pages) > 1, all(len(pg) <= review.MAX_TOOL_CHARS for pg in pages), len(seen), len(set(seen))), (True, True, 800, 800))
deep = "head/" + "/".join(["d" * 160] * 6)
os.makedirs(os.path.join(root, deep))
for i in range(800): open(os.path.join(root, deep, f"{i:04}_" + "n" * 200), "w").close()
pages, start, seen = [], 1, []
while start:
    pg = t.list_dir(deep, start=start, contains="n" * 50); pages.append(pg)
    seen += [l for l in pg.split("\n")[1:] if not l.startswith("[more entries")]
    start = int(pg.split("start=")[1].split(",")[0]) if "[more entries" in pg else None
check("with a long path and a filter, every page, its first and last lines included, stays within one result (#5552 A9)",
      (len(deep) > 960, max(len(pg) for pg in pages) <= review.MAX_TOOL_CHARS, len(set(seen))), (True, True, 800))
pg = t.list_dir(deep, contains="n" * 200)
check("and with a filter as long as a name, a page holds entries and moves on (#5552 A14)",
      (len(pg) <= review.MAX_TOOL_CHARS, pg.split("\n")[0].split(": entries ")[1].startswith("1-0")), (True, False))
shutil.rmtree(os.path.join(root, "head/" + "d" * 160))
for why, call in (("read_file", lambda: t.read_file("head/" + "./" * 31_000 + "lib/a.ts")), ("list_dir", lambda: t.list_dir("head/" + "./" * 31_000)),
                  ("search", lambda: t.search("x", "head/" + "./" * 31_000 + "lib/")), ("list_dir's filter", lambda: t.list_dir("head", contains="x" * 4_097))):
    try: got = call()
    except ValueError as e: got = f"error: {e}"
    check(f"{why} refuses a path or filter longer than 4,096 characters, so no result's first line passes the limit (#5552 A9, A14)", got.startswith("error:") and "at most 4096 characters" in got, True)
long_name = "head/" + "x" * 200 + ".txt"
open(os.path.join(root, long_name), "w").write("first\n" + "L" * 150_000 + "\nlast\n" + "s\n" * 5_000)
open(os.path.join(root, long_name.replace(".txt", "-rows.txt")), "w").write(("r" * 100 + "\n") * 2_000)
check("read_file of many lines with a long path stays within one result, its first and last lines included",
      len(t.read_file(long_name.replace(".txt", "-rows.txt"), 1, 2_000)) <= review.MAX_TOOL_CHARS, True)
os.remove(os.path.join(root, long_name.replace(".txt", "-rows.txt")))
for args in ((long_name, 2, 2), (long_name, 2, 2, 58_000), (long_name, 1, 5_003), (long_name, 3)):
    check(f"read_file{args[1:]} with a long path stays within one result, its first and last lines included", len(t.read_file(*args)) <= review.MAX_TOOL_CHARS, True)
os.remove(os.path.join(root, long_name))
open(os.path.join(root, "head/a_cr.txt"), "w", newline="").write("before\rafter hit\n")
open(os.path.join(root, "head/b_many.txt"), "w").write("hit\n" * 60)
cr = t.search("hit", "head/").split("\n")
check("a carriage return inside a line never becomes a line break, and the next file keeps its name and its mark (#5552 A10)",
      ("head/a_cr.txt:1:before\rafter hit" in cr, "head/b_many.txt:50:hit" + MARK in cr), (True, True))
open(os.path.join(root, "head/has\rcr.txt"), "w").write("hit\n")
check("a name holding a carriage return is shown quoted, as it is (#5552 A10)", t.search("hit", "head/has*"), '"head/has\\rcr.txt":1:hit')
open(os.path.join(root, "head/crlf.txt"), "w", newline="").write("hit\r\n")
check("a line of a file with Windows line breaks is shown without its carriage return (#5552 A10)", t.search("hit", "head/crlf.txt"), "head/crlf.txt:1:hit")
for f in ("a_cr.txt", "b_many.txt", "has\rcr.txt", "crlf.txt"): os.remove(os.path.join(root, "head", f))
gconf = os.path.join(TMP, "gitconfig"); open(gconf, "w").write("[color]\n\tui = always\n\tgrep = always\n[grep]\n\tcolumn = true\n")
os.environ["GIT_CONFIG_GLOBAL"] = gconf
colored = t.search("const a", "head/lib/a.ts")
del os.environ["GIT_CONFIG_GLOBAL"]
check("no git setting colors the search or adds columns (#5552 A11)", colored, "head/lib/a.ts:1:export const a = 2; // {{PR}} {{DIFF}}")
sub = os.path.join(TMP, "subrepo"); os.makedirs(sub)
sh("git", "init", "-q", cwd=sub)
for k, v in (("user.name", "t"), ("user.email", "t@example.invalid"), ("commit.gpgsign", "false")): sh("git", "config", k, v, cwd=sub)
open(os.path.join(sub, "a.txt"), "w").write("1\n"); sh("git", "add", "-A", cwd=sub); sh("git", "commit", "-qm", "b", cwd=sub)
sbase = sh("git", "rev-parse", "HEAD", cwd=sub)
open(os.path.join(sub, "a.txt"), "w").write("2\n"); sh("git", "add", "-A", cwd=sub)
sh("git", "update-index", "--add", "--cacheinfo", f"160000,{sbase},vendor/mod", cwd=sub); sh("git", "commit", "-qm", "h", cwd=sub)
shead = sh("git", "rev-parse", "HEAD", cwd=sub)
for k, v in (("diff.ignoreSubmodules", "all"), ("diff.submodule", "log")): sh("git", "config", k, v, cwd=sub)
sdiff = review.make_diff(sub, sbase, shead)
check("a submodule's change is in the diff, whatever the git settings (#5552 A7)",
      ("diff --git a/vendor/mod b/vendor/mod" in sdiff, f"+Subproject commit {sbase}" in sdiff, "diff --git a/a.txt b/a.txt" in sdiff), (True, True, True))

# 14. The findings of #5553's full reviews.
bad_name = os.path.join(os.fsencode(root), b"head", b"bad_\x80.txt")
open(bad_name, "w").write("x\n")
open(os.path.join(root, "head", "name\nsecond.txt"), "w").write("x\n")
listing = t.list_dir("head").split("\n")
check("list_dir shows a name with a byte that is not UTF-8, or with a line break, quoted on one line (#5553 A1, A5, A8)",
      ('"bad_\\udc80.txt"' in listing, '"name\\nsecond.txt"' in listing), (True, True))
check("and the quoted name reads back to the file", t.read_file("head/" + json.loads('"bad_\\udc80.txt"')).split("\n")[1], "1\tx")
os.remove(bad_name); os.remove(os.path.join(root, "head", "name\nsecond.txt"))
lone = "1. Veredito: READY\n2. nenhum \ud83d\n\nVEREDITO: READY\nACHADOS: 0\nPREEXISTENTES: 0"
code, rec, msgs, out = rehearse([{"calls": [{"name": "read_file", "args": {"path": "head/lib/a.ts"}}], "cost": 0.01}, {"text": lone, "cost": 0.01}])
check("a lone surrogate in the reply never stops the record from being written, and answer.md is what was hashed (#5553 A1, A8)",
      (code, rec["verdict"], rec["answer_sha256"] == review.sha256(open(os.path.join(out, "answer.md"), "rb").read()), msgs[-1]["content"] == lone),
      (0, "READY", True, True))
code, rec, msgs, out = rehearse([{"text": "parte \ud83d", "cost": 0.1, "cut": True, "gen": "g-lone"}])
check("a lone surrogate in a cut reply never stops run.json from being written (#5553 A8)",
      (code, rec["generations"], rec["cut_replies"][0]["text"]), (1, ["g-lone"], "parte \ud83d"))
code, rec, msgs, out = rehearse([{"text": "", "cost": 0.2, "finish": "error"}, {"text": FINAL_READY, "cost": 0.3}])
check("an empty reply that ended with an error is never asked again (#5553 A2)",
      (code, rec["api_calls"], round(rec["cost"], 6), rec["failure"]), (1, 1, 0.2, "an empty reply that ended with error, never asked again"))
code, rec, msgs, out = rehearse([{"text": "", "cost": 0.2, "finish": "content_filter"}, {"text": FINAL_READY, "cost": 0.3}])
check("nor one that a content filter stopped (#5553 A2)", (code, rec["api_calls"]), (1, 1))
long_path = "head/" + "/".join(["p" * 200] * 5) + "/f.txt"
os.makedirs(os.path.dirname(os.path.join(root, long_path)))
open(os.path.join(root, long_path), "w").write("FOUND_DEEP\n")
check("a path of the copies longer than 1,000 characters is found, read and listed (#5553 A6)",
      (len(long_path) > 1_000, t.search("FOUND_DEEP", "head/").startswith(long_path + ":1:"), t.read_file(long_path).split("\n")[1],
       t.list_dir(os.path.dirname(long_path)).split("\n")[1]), (True, True, "1\tFOUND_DEEP", "f.txt"))
shutil.rmtree(os.path.join(root, "head/" + "p" * 200))
lsd = {"name": "list_dir", "args": {"path": "head"}}
code, rec, msgs, out = rehearse([{"calls": [lsd], "cost": 0.01}, {"calls": [lsd], "cost": 0.01}, {"text": "parte", "calls": [lsd], "cost": 0.01}], extra=("--turns", "2"))
check("a forced conclusion that calls a tool again fails the run and keeps the reply whole (#5553 A7, A9)",
      (code, rec["ended"], rec["failure"], msgs[-1]["content"], msgs[-1]["tool_calls"][0]["id"].startswith("call_"), open(os.path.join(out, "answer.md")).read()),
      (1, "failed", "the forced conclusion called a tool again", "parte", True, "parte"))
code, rec, msgs, out = rehearse([{"text": FINAL_READY, "cost": 0.01, "reasoning": [{"type": "reasoning.text", "text": "pensei"}]}])
check("the answer is kept in the conversation with its reasoning (#5553 A7)", msgs[-1]["reasoning_details"], [{"type": "reasoning.text", "text": "pensei"}])
open(os.path.join(root, "head/cr.txt"), "w", newline="").write("line1_a\rline1_b\nline2\r\nline3\n")
check("read_file splits lines only at a line break, as search counts them (#5553 A10)",
      (t.read_file("head/cr.txt").split("\n")[1:4], t.search("line2", "head/cr.txt")), (["1\tline1_a\rline1_b", "2\tline2", "3\tline3"], "head/cr.txt:2:line2"))
os.remove(os.path.join(root, "head/cr.txt"))

# 15. The findings of #5553's first conferences.
code, rec, msgs, out = rehearse([{"text": lone, "cost": 0.01}])
check("an answer with a lone surrogate is kept as it came but never counts (#5553 N2 of GPT-6.1 Terra)",
      (code, rec["format"], rec["may_count"], rec["answer_sha256"] == review.sha256(open(os.path.join(out, "answer.md"), "rb").read())),
      (0, "not-utf8", False, True))
why = [{"type": "reasoning.text", "text": "pensei"}]
code, rec, msgs, out = rehearse([{"text": "", "cost": 0.2, "finish": "error", "reasoning": why}])
check("an empty reply that ended with an error keeps its reasoning in the conversation (#5553 A2)",
      (code, msgs[-1]["role"], msgs[-1].get("reasoning_details")), (1, "assistant", why))
code, rec, msgs, out = rehearse([{"text": "", "cost": 0.01}, {"text": "", "cost": 0.01}, {"text": "", "cost": 0.01, "reasoning": why}])
check("so does the third empty reply in a row (#5553 A2)", (code, msgs[-1].get("reasoning_details")), (1, why))
code, rec, msgs, out = rehearse([{"calls": [lsd], "cost": 0.01}, {"calls": [lsd], "cost": 0.01}, {"text": "", "cost": 0.01, "reasoning": why}], extra=("--turns", "2"))
check("and an empty forced conclusion (#5553 A2)", (code, rec["failure"], msgs[-1].get("reasoning_details")), (1, "the forced conclusion was empty", why))
open(os.path.join(root, "head", '"q.txt'), "w").write("x\n")
open(os.path.join(root, "head", "caf\u00e9\nsec.txt"), "w").write("x\n")
listing = t.list_dir("head").split("\n")
check("a name that begins with a quotation mark is shown quoted, so it never looks like a quoted name (#5553 N3 of GPT-6.1 Terra)",
      ('"\\"q.txt"' in listing, '"q.txt' in listing), (True, False))
check("the list_dir filter reads the name itself, not its quoted form (#5553 N4 of GPT-6.1 Terra)",
      t.list_dir("head", contains="caf\u00e9").split("\n")[1], '"caf\\u00e9\\nsec.txt"')
os.remove(os.path.join(root, "head", '"q.txt')); os.remove(os.path.join(root, "head", "caf\u00e9\nsec.txt"))
open(bad_name, "w").write("NEEDLE_BAD\n")
found = t.search("NEEDLE_BAD", "head/")
check("search shows a name with a byte that is not UTF-8 quoted, and it reads back (#5553 N5 of GPT-6.1 Terra, N1 of Gemini 4 Neon)",
      (found, t.read_file(json.loads(found.rsplit(":", 2)[0])).split("\n")[1]), ('"head/bad_\\udc80.txt":1:NEEDLE_BAD', "1\tNEEDLE_BAD"))
os.remove(bad_name)
open(os.path.join(root, "head/cr.txt"), "w", newline="").write("abc\r")
check("a carriage return at the end of a file is left out by read_file and by search alike (#5553 N6 of GPT-6.1 Terra)",
      (t.read_file("head/cr.txt").split("\n")[1], t.search("abc", "head/cr.txt")), ("1\tabc", "head/cr.txt:1:abc"))
os.remove(os.path.join(root, "head/cr.txt"))

# 9. The API call: only the placeholder, never a key from the environment; the stream is read piece by piece.
sent = []


class FakeResp:
    def __init__(self, lines): self.lines = [l.encode() for l in lines]
    def __iter__(self): return iter(self.lines)
    def __enter__(self): return self
    def __exit__(self, *a): return False


def fake_urlopen(lines):
    def f(req, timeout=None):
        sent.append(req)
        if isinstance(lines, BaseException): raise lines
        return FakeResp(lines)
    return f


os.environ["OPENROUTER_API_KEY"] = "sk-or-test-not-a-key"
stream = ['data: {"id":"g1","model":"m","provider":"P","choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read_file","arguments":"{\\"pa"}}]}}]}',
          ': keep-alive',
          'data: {"id":"g1","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\\":\\"head/x\\"}"}}]}}]}',
          'data: {"id":"g1","choices":[{"finish_reason":"tool_calls","delta":{}}],"usage":{"prompt_tokens":5,"completion_tokens":2,"cost":0.001}}',
          'data: [DONE]']
real_urlopen = urllib.request.urlopen
urllib.request.urlopen = fake_urlopen(stream)
try:
    r = review.api_call(review.REVIEWERS["terra"], [{"role": "user", "content": "x"}])
    check("a tool call in pieces is joined", r["calls"], [{"id": "c1", "name": "read_file", "args": '{"path":"head/x"}'}])
    check("the usage and who served are read", (r["usage"]["cost"], r["provider"], r["gen"], r["finish"]), (0.001, "P", "g1", "tool_calls"))
    hdrs = dict(sent[-1].header_items())
    check("only the placeholder is sent as the key", hdrs.get("Authorization"), "Bearer placeholder")
    check("the key in the environment is never sent", "sk-or-test" in json.dumps(hdrs) + sent[-1].data.decode(), False)
    body = json.loads(sent[-1].data)
    check("the request names the model, the provider order, the effort and the tokens",
          (body["model"], body["provider"], body["reasoning"], body["max_tokens"], body["stream"]),
          ("openai/gpt-6.1-terra", review.REVIEWERS["terra"]["provider"], {"effort": "high"}, 64000, True))
    def chunk(delta=None, **top):
        return "data: " + json.dumps({**top, "choices": [{"delta": delta or {}}]} if delta is not None else top)
    end = ['data: {"choices":[{"finish_reason":"stop","delta":{}}],"usage":{"cost":0.001}}', "data: [DONE]"]
    urllib.request.urlopen = fake_urlopen([
        chunk({"tool_calls": [{"index": 0, "id": "c1", "function": {"name": "read_file", "arguments": "{\"path\":"}}]}, id="g2", model="m1", provider="P1"),
        chunk({"tool_calls": [{"index": 0, "function": {"arguments": "\"a\"}"}}]}, model=None, provider=None),
        chunk({"tool_calls": [{"index": 0, "id": "c2", "function": {"name": "list_dir", "arguments": "{\"path\":"}}]}),
        chunk({"tool_calls": [{"index": 0, "function": {"arguments": "\"b\"}"}}]}), *end])
    r = review.api_call(review.REVIEWERS["terra"], [])
    check("two calls under one index, the second in pieces, are kept apart",
          [(c["id"], c["name"], c["args"]) for c in r["calls"]], [("c1", "read_file", '{"path":"a"}'), ("c2", "list_dir", '{"path":"b"}')])
    check("a later null model or provider does not erase who served", (r["served"], r["provider"], r["gen"]), ("m1", "P1", "g2"))
    urllib.request.urlopen = fake_urlopen([
        chunk({"reasoning_details": [{"index": 0, "type": "reasoning.text", "text": "pen"}]}),
        chunk({"reasoning_details": [{"index": 0, "type": "reasoning.text", "text": "sei"}]}),
        chunk({"reasoning_details": [{"index": 0, "type": "reasoning.encrypted", "data": "QUJD"}]}),
        chunk({"reasoning_details": [{"index": None, "type": "reasoning.summary", "summary": "s"}]}),
        chunk({"content": "x"}), *end])
    r = review.api_call(review.REVIEWERS["terra"], [])
    check("reasoning blocks of another type under one index are not merged, and a null index is read as 0",
          [(b.get("type"), b.get("text") or b.get("data") or b.get("summary")) for b in r["reasoning"]],
          [("reasoning.text", "pensei"), ("reasoning.encrypted", "QUJD"), ("reasoning.summary", "s")])
    urllib.request.urlopen = fake_urlopen([chunk({"content": "x"}, id="g-nodone"), 'data: {"choices":[{"finish_reason":"stop","delta":{}}],"usage":{"cost":0.001}}'])
    try:
        review.api_call(review.REVIEWERS["terra"], []); check("a stream with its finish and usage but no [DONE] is a cut stream (#5551 A5)", "returned", "StreamCut")
    except review.StreamCut as e:
        check("a stream with its finish and usage but no [DONE] is a cut stream (#5551 A5)", ("StreamCut", e.reply["gen"]), ("StreamCut", "g-nodone"))
    urllib.request.urlopen = fake_urlopen([chunk({"reasoning_details": [{"index": 0, "type": "reasoning.text", "text": None}]}),
                                           chunk({"reasoning_details": [{"index": 0, "type": "reasoning.text", "text": "abc"}]}),
                                           'data: {"choices":[{"delta":null}]}', 'data: {"choices":null}', 'data: null', chunk({"content": "y"}), *end])
    r = review.api_call(review.REVIEWERS["terra"], [])
    check("null pieces in a stream are read, not a crash (#5551 A3)", (r["reasoning"][0]["text"], r["text"]), ("abc", "y"))
    for odd in ('data: {"choices":[123]}', 'data: "texto"', 'data: [1]'):
        urllib.request.urlopen = fake_urlopen([chunk({"content": FINAL_READY}, id="g-shape"), odd, *end])
        try:
            review.api_call(review.REVIEWERS["terra"], []); check(f"a piece of unexpected shape ({odd}) is a cut stream, never ignored (#5551 A14)", "returned", "StreamCut")
        except review.StreamCut as e:
            check(f"a piece of unexpected shape ({odd}) is a cut stream, never ignored (#5551 A14)", (e.reply["text"], e.reply["gen"]), (FINAL_READY, "g-shape"))
    urllib.request.urlopen = fake_urlopen([chunk({"content": "um achado"}, id="g-odd"), 'data: {"choices":[{"delta":{"tool_calls":5}}]}'])
    try:
        review.api_call(review.REVIEWERS["terra"], []); check("a reply of unexpected shape is a cut stream that keeps what arrived (#5551 A3)", "returned", "StreamCut")
    except review.StreamCut as e:
        check("a reply of unexpected shape is a cut stream that keeps what arrived (#5551 A3)", (e.reply["text"], e.reply["gen"]), ("um achado", "g-odd"))
    class Interrupted(FakeResp):
        def __iter__(self):
            yield from self.lines
            raise KeyboardInterrupt
    urllib.request.urlopen = lambda req, timeout=None: Interrupted([chunk({"content": "achado grave"}, id="g-int")])
    try:
        review.api_call(review.REVIEWERS["terra"], []); check("an interruption mid-stream keeps what arrived (#5551 A3)", "returned", "StreamCut")
    except review.StreamCut as e:
        check("an interruption mid-stream keeps what arrived (#5551 A3)", (e.reply["text"], e.reply["gen"], e.why.startswith("KeyboardInterrupt")), ("achado grave", "g-int", True))
    urllib.request.urlopen = fake_urlopen([chunk({"content": "metade da resposta"}, id="g3")])
    try:
        review.api_call(review.REVIEWERS["terra"], []); check("a stream that ends before [DONE] is a cut stream", "returned", "StreamCut")
    except review.StreamCut as e:
        check("a stream that ends before [DONE] is a cut stream", ("StreamCut", e.reply["text"], e.reply["gen"]), ("StreamCut", "metade da resposta", "g3"))
    urllib.request.urlopen = fake_urlopen([chunk({"reasoning_details": [{"index": 0, "type": "reasoning.text", "text": "a"}]}, id="g-r"),
                                           'data: {"error":{"code":500,"message":"upstream dropped"}}'])
    try:
        review.api_call(review.REVIEWERS["terra"], []); check("an error after only reasoning is a cut stream, with its identifier", "returned", "StreamCut")
    except review.StreamCut as e:
        check("an error after only reasoning is a cut stream, with its identifier and the reasoning", ("StreamCut", e.reply["gen"], e.reply["reasoning"][0]["text"]), ("StreamCut", "g-r", "a"))
    urllib.request.urlopen = fake_urlopen([chunk({"content": "x"}, id="g-p"),
                                           'data: {"id":"g-p","usage":{"cost":0.2},"choices":[]}', 'data: {"error":{"code":400,"message":"bad"}}'])
    try:
        review.api_call(review.REVIEWERS["terra"], []); check("an error 400 after part of a reply is a cut stream, its cost kept", "returned", "StreamCut")
    except review.StreamCut as e:
        check("an error 400 after part of a reply is a cut stream, its cost kept", ("StreamCut", review.cost_of(e.reply["usage"])), ("StreamCut", 0.2))
    urllib.request.urlopen = fake_urlopen([chunk({"content": "x"}), 'data: {"error":{"code":400,"message":"bad"}}'])
    try:
        review.api_call(review.REVIEWERS["terra"], []); check("an error after part of a reply is a cut stream", "returned", "StreamCut")
    except review.StreamCut:
        check("an error after part of a reply is a cut stream", "StreamCut", "StreamCut")
    urllib.request.urlopen = fake_urlopen(["event: message", "id: 7", "retry: 100", chunk({"content": "z"}), *end])
    check("the fields event, id and retry of a server-sent event are read, not taken for the reply", review.api_call(review.REVIEWERS["terra"], [])["text"], "z")
    urllib.request.urlopen = fake_urlopen([chunk({"content": FINAL_READY}, id="g-line"), "unexpected line", *end])
    try:
        review.api_call(review.REVIEWERS["terra"], []); check("a line that is no server-sent event field is a cut stream (#5552 A4)", "returned", "StreamCut")
    except review.StreamCut as e:
        check("a line that is no server-sent event field is a cut stream (#5552 A4)", (e.reply["text"], e.reply["gen"]), (FINAL_READY, "g-line"))
    for bad in ('{"choices":[{"delta":[]}]}', '{"choices":{}}', '{"choices":[{"delta":{"content":5}}]}', '{"choices":[{"delta":{"content":[]}}]}',
                '{"choices":[{"delta":{"tool_calls":{}}}]}', '{"choices":[{"delta":{"tool_calls":[[]]}}]}', '{"choices":[{"delta":{"tool_calls":[{"index":"0"}]}}]}',
                '{"choices":[{"delta":{"tool_calls":[{"index":0,"function":[]}]}}]}', '{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":0}}]}}]}',
                '{"choices":[{"delta":{"reasoning_details":[5]}}]}', '{"choices":[{"delta":{"reasoning_details":[{"index":true}]}}]}',
                '{"choices":[{"finish_reason":0,"delta":{}}]}', '{"usage":[]}', '{"id":5}', '{"model":false}'):
        urllib.request.urlopen = fake_urlopen([chunk({"content": "ok"}, id="g-bad"), "data: " + bad, *end])
        try:
            review.api_call(review.REVIEWERS["terra"], []); check(f"a field of unexpected shape ({bad}) cuts the stream, never skipped (#5552 A4)", "returned", "StreamCut")
        except review.StreamCut as e:
            check(f"a field of unexpected shape ({bad}) cuts the stream, never skipped (#5552 A4)", e.reply["text"], "ok")
    urllib.request.urlopen = fake_urlopen(['data: {"id":"charged-2","model":42,"usage":{"cost":0.3},"choices":[{"delta":{"content":"o achado"}}]}', *end])
    try:
        review.api_call(review.REVIEWERS["terra"], []); check("a field of unexpected shape keeps the identifier, the cost and the text of its piece (#5552 A5, A13)", "returned", "StreamCut")
    except review.StreamCut as e:
        check("a field of unexpected shape keeps the identifier, the cost and the text of its piece (#5552 A5, A13)",
              (e.reply["gen"], review.cost_of(e.reply["usage"]), e.reply["text"], "model" in e.why), ("charged-2", 0.3, "o achado", True))
    for blk in ('{"index":0,"type":5,"text":"pensei"}', '{"index":0,"type":"reasoning.text","text":"pensei","signature":[]}', '{"index":0,"text":"pensei","id":{}}'):
        urllib.request.urlopen = fake_urlopen(['data: {"id":"g-rd","choices":[{"delta":{"reasoning_details":[' + blk + ']}}]}', chunk({"content": FINAL_READY}), *end])
        try:
            review.api_call(review.REVIEWERS["terra"], []); check(f"a reasoning block with a field of unexpected shape ({blk}) cuts the stream (#5552 A4)", "returned", "StreamCut")
        except review.StreamCut as e:
            check(f"a reasoning block with a field of unexpected shape ({blk}) cuts the stream, keeping its text (#5552 A4)",
                  (e.reply["gen"], e.reply["reasoning"][0]["text"]), ("g-rd", "pensei"))
    for piece, kept, want in (('{"choices":[5,{"delta":{"content":"c"}}]}', lambda r: r["text"], "c"),
                              ('{"choices":[{"delta":{"tool_calls":[5,{"index":0,"id":"c9","function":{"name":"read_file","arguments":"{}"}}]}}]}', lambda r: r["calls"][0]["id"], "c9"),
                              ('{"choices":[{"delta":{"reasoning_details":[5,{"index":0,"text":"t"}]}}]}', lambda r: r["reasoning"][0]["text"], "t")):
        urllib.request.urlopen = fake_urlopen(["data: " + piece, *end])
        try:
            review.api_call(review.REVIEWERS["terra"], []); check(f"an item of unexpected shape cuts the stream and the rest of its piece is kept ({piece})", "returned", "StreamCut")
        except review.StreamCut as e:
            check(f"an item of unexpected shape cuts the stream and the rest of its piece is kept ({piece})", kept(e.reply), want)
    urllib.request.urlopen = fake_urlopen(['data: {"choices":[{"delta":{"reasoning_details":[{"index":0,"type":"reasoning.encrypted","data":"QUJD","signature":null}]}}]}', *end])
    check("a null field of a reasoning block goes back as it came", review.api_call(review.REVIEWERS["terra"], [])["reasoning"][0],
          {"index": 0, "type": "reasoning.encrypted", "data": "QUJD", "signature": None})
    urllib.request.urlopen = fake_urlopen(['data: {"id":"g-e","usage":{"cost":0.1},"error":{"code":500},"choices":[{"delta":{"content":"ACHADO IMPORTANTE"}}]}'])
    try:
        review.api_call(review.REVIEWERS["terra"], []); check("an error that comes with text keeps the text, the identifier and the cost (#5553 A3)", "returned", "StreamCut")
    except review.StreamCut as e:
        check("an error that comes with text keeps the text, the identifier and the cost (#5553 A3)",
              (e.reply["text"], e.reply["gen"], review.cost_of(e.reply["usage"]), e.why.startswith("API error in stream")), ("ACHADO IMPORTANTE", "g-e", 0.1, True))
    urllib.request.urlopen = fake_urlopen(['data: {"error":null,"choices":[{"delta":{"content":"z"}}]}', *end])
    check("an error field that is null is no error (#5553 A11)", review.api_call(review.REVIEWERS["terra"], [])["text"], "z")
    urllib.request.urlopen = fake_urlopen(['data:{"choices":[{"delta":{"content":"w"}}]}', 'data:{"choices":[{"finish_reason":"stop","delta":{}}],"usage":{"cost":0.001}}', "data:[DONE]"])
    check("data:[DONE] without a space ends the stream as data: [DONE] does (#5553 A11)", review.api_call(review.REVIEWERS["terra"], [])["text"], "w")
    for first, then in (("content_filter", "stop"), ("length", "stop"), ("error", "tool_calls")):
        urllib.request.urlopen = fake_urlopen([chunk({"content": "x"}), 'data: {"choices":[{"finish_reason":"' + first + '","delta":{}}]}',
                                               'data: {"choices":[{"finish_reason":"' + then + '","delta":{}}],"usage":{"cost":0.001}}', "data: [DONE]"])
        check(f"a {first} followed by {then} in one stream is kept as {first} (#5552 A4)", review.api_call(review.REVIEWERS["terra"], [])["finish"], first)
    urllib.request.urlopen = fake_urlopen([chunk({"content": "x"}), 'data: {"choices":[{"finish_reason":"tool_calls","delta":{}}]}',
                                           'data: {"choices":[{"finish_reason":"stop","delta":{}}],"usage":{"cost":0.001}}', "data: [DONE]"])
    check("between stop and tool_calls the later one is kept", review.api_call(review.REVIEWERS["terra"], [])["finish"], "stop")
    urllib.request.urlopen = fake_urlopen(['data: {"id":"charged-1","usage":{"cost":0.2},"error":{"code":500,"message":"bad"}}'])
    try:
        review.api_call(review.REVIEWERS["terra"], []); check("an error that brings its identifier and cost keeps them (#5552 A5)", "returned", "StreamCut")
    except review.StreamCut as e:
        check("an error that brings its identifier and cost keeps them (#5552 A5)", (e.reply["gen"], review.cost_of(e.reply["usage"])), ("charged-1", 0.2))
    urllib.request.urlopen = fake_urlopen(['data: {"error":{"code":400,"message":"bad"}}'])
    try:
        review.api_call(review.REVIEWERS["terra"], []); check("an error as the stream's first line is a cut stream too", "no", "StreamCut")
    except review.StreamCut:
        check("an error as the stream's first line is a cut stream too", "StreamCut", "StreamCut")
    # Through Run.call: a refused connection is tried again; anything after the request was sent stops the run.
    class A: budget, turns = 1.0, 5
    run = review.Run(A, review.REVIEWERS["terra"], root, tempfile.mkdtemp(dir=TMP), None)
    run.waits = [0] * len(review.WAITS)
    answers = [urllib.error.URLError(ConnectionRefusedError("refused")), urllib.error.URLError(socket.gaierror("no name")), stream]
    def seq(req, timeout=None):
        a = answers.pop(0)
        if isinstance(a, BaseException): raise a
        return FakeResp(a)
    urllib.request.urlopen = seq
    check("a refused connection and an unresolved name are tried again", (run.call(1)["calls"][0]["name"], run.retries, run.cost_unknown), ("read_file", 2, False))
    for why, exc in (("a 503", urllib.error.HTTPError(review.URL, 503, "busy", {}, io.BytesIO(b"busy"))),
                     ("a 401", urllib.error.HTTPError(review.URL, 401, "no", {}, io.BytesIO(b"no key"))),
                     ("a timeout after the request was sent (#5551 A2)", TimeoutError("timed out")),
                     ("an interruption while waiting for the reply (#5551 A3)", KeyboardInterrupt())):
        run = review.Run(A, review.REVIEWERS["terra"], root, tempfile.mkdtemp(dir=TMP), None)
        run.waits = [0] * len(review.WAITS)
        urllib.request.urlopen = fake_urlopen(exc)
        try:
            run.call(1); check(f"{why} stops the run with its cost unknown", "no", "Failed")
        except review.Failed as e:
            check(f"{why} stops the run with its cost unknown, never sending again",
                  ("Failed", str(e).startswith("the call failed after its request was sent"), run.retries, run.cost_unknown, run.api_calls, len(run.cut_replies)),
                  ("Failed", True, 0, True, 1, 1))
        run.log.close()
finally:
    urllib.request.urlopen = real_urlopen
    del os.environ["OPENROUTER_API_KEY"]

shutil.rmtree(TMP, ignore_errors=True)
if failures:
    print("\n".join(failures)); print(f"{len(failures)} of {checks} checks failing."); sys.exit(1)
print(f"{checks} checks, all passing.")
