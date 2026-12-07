"""Tests of review.py, with canned replies on a throwaway git repository: no API is called and nothing real is touched.
Run: python3 tooling/api-review/test_review.py (tests/api-review-tool.test.ts runs it in CI)."""
import contextlib, io, json, os, shutil, subprocess, sys, tempfile, urllib.error, urllib.request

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
for bad in ("head/../../outside.txt", "/etc/passwd", "head/lib/out-link", "lib/a.ts", "trees-check", "head/.git/config", "head/node_modules/x"):
    try:
        t.read_file(bad); check(f"read_file refuses {bad}", "read", "refused")
    except ValueError:
        check(f"read_file refuses {bad}", "refused", "refused")
try:
    t.list_dir("head/../.."); check("list_dir refuses a path outside", "listed", "refused")
except ValueError:
    check("list_dir refuses a path outside", "refused", "refused")
check("search does not follow a link out of the trees", t.search("SECRET-OUTSIDE", "head/"), "(no matches)")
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
check("a long search is cut and lists what it left out", "[cut at the size limit:" in big_search and "Matching lines not shown, by file (count): head/lib/" in big_search, True)
check("list_dir lists a folder", t.list_dir("head/lib").split("\n")[1:], ["a.ts", "big.txt", "many/", "out-link"])

# 3. A whole run that ends by itself.
code, rec, msgs, out = rehearse([{"calls": [{"name": "list_dir", "args": {"path": "head/lib"}}], "cost": 0.01, "gen": "gen-1"},
                                 {"text": FINAL_CHANGES, "cost": 0.02, "gen": "gen-2"}])
check("a natural run exits 0", code, 0)
check("its record", {k: rec[k] for k in ("pr", "head", "base", "reviewer", "ended", "format", "verdict", "findings", "preexisting", "may_count", "turns", "api_calls", "generations", "failure", "cost_known", "served_models", "providers")},
      {"pr": 77, "head": HEAD, "base": BASE, "reviewer": "GPT-6.1 Terra (OpenAI)", "ended": "natural", "format": "ok", "verdict": "CHANGES",
       "findings": 1, "preexisting": 0, "may_count": False, "turns": 2, "api_calls": 2, "generations": ["gen-1", "gen-2"], "failure": None,
       "cost_known": True, "served_models": ["rehearsal"], "providers": ["rehearsal"]})
check("a rehearsal never counts, while the same real run would", review.may_count(rec["ended"], rec["format"], rec["verdict"], False), True)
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
check("and the run is a cut run that does not count", (rec["ended"], review.may_count(rec["ended"], rec["format"], rec["verdict"], False), rec["verdict"]), ("budget", False, "CHANGES"))
code, rec, msgs, _ = rehearse([{"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": 0.01},
                               {"calls": [{"name": "list_dir", "args": {"path": "base"}}], "cost": 0.01},
                               {"text": FINAL_READY, "cost": 0.01}], extra=("--turns", "2"))
check("on the last turn a tool call is refused", [m["content"] for m in msgs if m["role"] == "tool"][-1], review.REFUSED)
check("and one more call is made: a forced conclusion cut by turns", (rec["ended"], rec["forced_conclusion"], rec["turns"], rec["api_calls"]), ("turns", True, 3, 3))
code, rec, msgs, _ = rehearse([{"text": FINAL_READY, "cost": 0.01, "finish": "length"}])
check("a final reply cut by the token limit is a cut run", (rec["ended"], rec["length_cut"]), ("tokens", True))

# 6. The form of the answer.
code, rec, msgs, _ = rehearse([{"text": "Ainda estou lendo.", "cost": 0.01}, {"text": FINAL_READY, "cost": 0.01}])
check("an answer with no tool call and no verdict is nudged once", ([m["content"] for m in msgs if m["role"] == "user"][1], rec["nudges"], rec["ended"], rec["format"]), (review.NUDGE, 1, "natural", "ok"))
check("CONFERIR does not count", review.may_count("natural", *review.closing("VEREDITO: CONFERIR\nACHADOS: 0\nPREEXISTENTES: 0")[:2], False), False)
check("CHANGES with 0 findings is incoherent", review.closing("VEREDITO: CHANGES\nACHADOS: 0\nPREEXISTENTES: 0")[0], "incoherent")
check("a line after the three is a bad form", review.closing(FINAL_READY + "\nObrigado.")[0], "bad")
check("bold closing lines are a bad form", review.closing("**VEREDITO: READY**\nACHADOS: 0\nPREEXISTENTES: 0")[0], "bad")

# 7. Failures still leave the record.
code, rec, msgs, _ = rehearse([{"text": FINAL_READY, "no_cost": True}])
check("a reply without its cost stops the run, with a record", (code, rec["ended"], rec["cost_known"], rec["failure"]),
      (1, "failed", False, "a reply's usage has no valid cost: the spending cap cannot be applied"))
code, rec, msgs, _ = rehearse([{"raise": "connection reset"}, {"text": FINAL_READY, "cost": 0.01}])
check("a dropped call is tried again", (code, rec["retries"], rec["ended"]), (0, 1, "natural"))
code, rec, msgs, _ = rehearse([{"text": "", "cost": 0.0}, {"text": "", "cost": 0.0}, {"text": "", "cost": 0.0}])
check("three empty replies stop the run", (code, rec["failure"].startswith("three empty replies")), (1, True))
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
      ("head/long.txt line 2 of 4, characters 0-60000 of 150000", "[line 2 continues: call again with start_line=2, end_line=2, from_char=60000]"))
lastpiece = t.read_file("head/long.txt", 2, 2, from_char=120000)
check("and its last piece reaches the end of the line", (lastpiece.split("\n")[0], lastpiece.split("\n")[1].endswith("L" * 10), lastpiece.count("\n")),
      ("head/long.txt line 2 of 4, characters 120000-150000 of 150000", True, 1))
mixed = t.read_file("head/long.txt", 1, 4)
check("a long line after short ones starts the next call", mixed.split("\n")[-1], "[cut at the size limit: lines 2-4 were not returned; call again with start_line=2]")

code, rec, msgs, out = rehearse([{"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": 0.01, "finish": "length"},
                                 {"text": FINAL_READY, "cost": 0.01}])
check("a tool-call reply cut by the token limit makes the run a cut run", (rec["ended"], rec["length_cut"]), ("tokens", True))
code, rec, msgs, out = rehearse([{"text": "1. Veredito: CHANGES\n2. GRAVE lib/a.ts:1 o achado", "cost": 0.01, "finish": "length"},
                                 {"text": "VEREDITO: CHANGES\nACHADOS: 1\nPREEXISTENTES: 0", "cost": 0.01}])
check("a final reply cut by the token limit before the closing lines is not nudged",
      (rec["ended"], rec["nudges"], rec["api_calls"], open(os.path.join(out, "answer.md")).read().endswith("o achado")), ("tokens", 0, 1, True))
code, rec, msgs, out = rehearse([{"text": FINAL_CHANGES, "no_cost": True}])
check("a reply without its cost is kept as the answer", (open(os.path.join(out, "answer.md")).read(), msgs[-1]["content"], rec["answer_sha256"]),
      (FINAL_CHANGES, FINAL_CHANGES, review.sha256(FINAL_CHANGES)))
for bad in (None, "abc", -1, float("nan"), float("inf"), True):
    code, rec, msgs, out = rehearse([{"text": FINAL_READY, "cost": bad}])
    check(f"a cost of {bad!r} stops the run at once, without a retry", (code, rec["retries"], rec["cost_known"], rec["failure"]),
          (1, 0, False, "a reply's usage has no valid cost: the spending cap cannot be applied"))
check("the record stays valid JSON", json.loads(open(os.path.join(out, "run.json")).read(), parse_constant=lambda c: (_ for _ in ()).throw(ValueError(c)))["cost"], 0.0)
code, rec, msgs, out = rehearse([{"text": "", "cost": 1.30}, {"text": FINAL_READY, "cost": 0.01}])
check("no retry once the spending passed 85% of the cap", (code, rec["retries"], rec["failure"].startswith("the spending limit was reached before a call could be tried again")), (1, 0, True))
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
roles = [m["role"] for m in msgs]
check("no nudge before the last turn: the limit notice follows alone", (rec["nudges"], any(a == b == "user" for a, b in zip(roles, roles[1:]))), (0, False))
check("the record names the reviewer: two of the three of RA (b)", sorted(review.REVIEWERS), ["gemini", "terra"])
for bad in ("inf", "nan", "-1"):
    try:
        with contextlib.redirect_stderr(io.StringIO()): review.main([REPO, "77", HEAD, BASE, "terra", os.path.join(TMP, "y" + bad), "--budget", bad])
        check(f"refuses the budget {bad}", "ran", "refused")
    except SystemExit:
        check(f"refuses the budget {bad}", "refused", "refused")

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
        if isinstance(lines, Exception): raise lines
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
    urllib.request.urlopen = fake_urlopen(['data: {"error":{"code":400,"message":"bad"}}'])
    try:
        review.api_call(review.REVIEWERS["terra"], []); check("an error as the stream's first line is a cut stream too", "no", "StreamCut")
    except review.StreamCut:
        check("an error as the stream's first line is a cut stream too", "StreamCut", "StreamCut")
    # Through Run.call: a 503 is tried again, a 401 stops the run.
    class A: budget, turns = 1.0, 5
    run = review.Run(A, review.REVIEWERS["terra"], root, tempfile.mkdtemp(dir=TMP), None)
    run.waits = [0] * len(review.WAITS)
    answers = [urllib.error.HTTPError(review.URL, 503, "busy", {}, io.BytesIO(b"busy")), stream]
    def seq(req, timeout=None):
        a = answers.pop(0)
        if isinstance(a, Exception): raise a
        return FakeResp(a)
    urllib.request.urlopen = seq
    check("a 503 is tried again", (run.call(1)["calls"][0]["name"], run.retries), ("read_file", 1))
    urllib.request.urlopen = fake_urlopen(urllib.error.HTTPError(review.URL, 401, "no", {}, io.BytesIO(b"no key")))
    try:
        run.call(2); check("a 401 stops the run", "no", "Failed")
    except review.Failed as e:
        check("a 401 stops the run", ("Failed", str(e).startswith("HTTP 401")), ("Failed", True))
    run.log.close()
finally:
    urllib.request.urlopen = real_urlopen
    del os.environ["OPENROUTER_API_KEY"]

shutil.rmtree(TMP, ignore_errors=True)
if failures:
    print("\n".join(failures)); print(f"{len(failures)} of {checks} checks failing."); sys.exit(1)
print(f"{checks} checks, all passing.")
