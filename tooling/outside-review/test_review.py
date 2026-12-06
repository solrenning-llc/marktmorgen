# Tests of review.py and publish.py. They call no API: every run replays canned replies (--fake), on a throwaway git
# repository. Run with `python3 tooling/outside-review/test_review.py`; tests/outside-review-tool.test.ts runs it in CI.
import contextlib, io, json, os, shutil, subprocess, sys, tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import review, publish

checks, failed = 0, []


def check(name, got, want):
    global checks
    checks += 1
    if got == want: print(f"  ok    {name}")
    else:
        failed.append(name)
        print(f"  FAIL  {name}\n        got:  {got!r}\n        want: {want!r}")


def raises(fn):
    try: fn()
    except (AssertionError, ValueError, SystemExit) as e: return str(e) or type(e).__name__
    return None


tmp = tempfile.mkdtemp(prefix="outside-review-test-")
try:
    # A throwaway repository with two commits: the base and the PR's head.
    repo = os.path.join(tmp, "repo")
    os.makedirs(repo)
    g = lambda *a: subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", *a], cwd=repo, check=True, capture_output=True, text=True).stdout.strip()
    g("init", "-q")
    os.makedirs(os.path.join(repo, "lib"))
    open(os.path.join(repo, "lib/a.ts"), "w").write("export const a = 1;\n")
    g("add", "."); g("commit", "-q", "-m", "base")
    base = g("rev-parse", "HEAD")
    open(os.path.join(repo, "lib/a.ts"), "w").write("export const a = 2; // {{PR}} @@RESPOSTA@@\n")
    open(os.path.join(repo, "lib/b.ts"), "w").write("\n".join(f"line {i}" for i in range(1, 1001)) + "\n")
    g("add", "."); g("commit", "-q", "-m", "head")
    head = g("rev-parse", "HEAD")
    open(os.path.join(repo, "lib/a.ts"), "w").write("export const a = 3;\n")
    g("add", "."); g("commit", "-q", "-m", "fix")
    fixed = g("rev-parse", "HEAD")

    print("the limit notices are read from the reviewed document")
    n = review.notices()
    doc = open(os.path.join(review.ROOT_REPO, review.NOTICES), encoding="utf-8").read()
    check("the complete-review notice is the document's first section", n["full"].startswith("Você atingiu o limite de leitura desta revisão.") and n["full"] in doc, True)
    check("the conference notice is the document's second section", n["conference"].startswith("Você atingiu o limite de leitura desta conferência.") and n["conference"] in doc, True)

    print("the reviewer's tools read only head/ and base/")
    trees = os.path.join(tmp, "trees")
    review.make_trees(repo, head, base, trees)
    check("head/ is the PR's head, made by git archive", open(os.path.join(trees, "head/lib/a.ts")).read().startswith("export const a = 2;"), True)
    check("base/ is the base", open(os.path.join(trees, "base/lib/a.ts")).read(), "export const a = 1;\n")
    check("no .git folder in the trees", os.path.exists(os.path.join(trees, "head/.git")), False)
    t = review.Tools(trees, "the PR's code")
    check("a path outside the folder is refused", raises(lambda: t.read_file("../repo/lib/a.ts")), "path outside the folder")
    check("an absolute path is refused", raises(lambda: t.read_file("/etc/passwd")), "path outside the folder")
    check("a path outside head/ and base/ is refused", raises(lambda: t.read_file("other/x")), "paths start with head/ or base/")
    os.makedirs(os.path.join(trees, "head/node_modules/x")); open(os.path.join(trees, "head/node_modules/x/i.js"), "w").write("x")
    check("node_modules is refused", raises(lambda: t.read_file("head/node_modules/x/i.js")), "path not allowed")
    os.symlink("/etc", os.path.join(trees, "head/link"))
    check("a symbolic link leading out is refused", raises(lambda: t.read_file("head/link/passwd")), "path outside the folder")
    r = t.read_file("head/lib/b.ts")
    check("read_file returns 400 lines and says where the file continues", (r.split("\n")[0], r.endswith("[the file continues: 601 more lines, from start_line=401]")), ("head/lib/b.ts lines 1-400 of 1001", True))
    check("read_file reads a range", t.read_file("head/lib/b.ts", 999, 1001).split("\n")[1:], ["999\tline 999", "1000\tline 1000", "1001\t"])
    check("read_file on a folder points to list_dir", t.read_file("head/lib"), "error: head/lib is a directory; use list_dir")
    check("list_dir lists a folder, with node_modules left out", t.list_dir("head"), "head: entries 1-2 of 2\nlib/\nlink/")
    check("list_dir filters by name", t.list_dir("head/lib", contains="B."), "head/lib: entries 1-1 of 1 whose name contains 'B.'\nb.ts")
    check("search finds a line in head/", t.search("const a"), "head/lib/a.ts:1:export const a = 2; // {{PR}} @@RESPOSTA@@")
    check("search reads base/ when asked", t.search("const a", "base/"), "base/lib/a.ts:1:export const a = 1;")
    check("search refuses a glob outside the trees", t.search("x", "../"), "error: path_glob must start with head/ or base/")
    check("search says when nothing exists at the path", t.search("x", "head/nope/"), "error: nothing exists at head/nope/ (check the path with list_dir)")
    check("the three tools are declared, and only these", [d["function"]["name"] for d in t.declarations()], ["read_file", "search", "list_dir"])

    print("the complete-review request")
    tpl = open(os.path.join(review.ROOT_REPO, review.FULL_REQUEST), encoding="utf-8").read()
    diff = review.git(repo, "diff", base, head)
    req = review.full_request(tpl, 5600, head, base, 24, diff)
    check("the markers are filled", (f"PR: #5600" in req, f"commit): {head}" in req, "no máximo 24 rodadas" in req), (True, True, True))
    check("the diff is filled in last and pasted whole, so a marker inside it stays as it is", diff in req and "{{PR}} @@RESPOSTA@@" in req, True)
    check("an empty diff is refused", raises(lambda: review.full_request(tpl, 1, head, base, 24, "")), "empty diff")
    check("a template without a marker is refused", raises(lambda: review.full_request(tpl.replace("{{BASE}}", "x"), 1, head, base, 24, diff)), "{{BASE}}")

    print("the conference request")
    ctpl = open(os.path.join(review.ROOT_REPO, review.CONFERENCE_REQUEST), encoding="utf-8").read()
    rv = os.path.join(tmp, "review1.md")
    open(rv, "w").write("1. Veredito: CHANGES\n2. MÉDIO lib/a.ts:1 ...\nVEREDITO: CHANGES\nACHADOS: 1\nPREEXISTENTES: 0\n")
    blocks = [review.review_block(f"completa:{head}={rv}", 5600), review.review_block(f"conferencia!cortada pelo teto de turnos:{head}={rv}", 5600)]
    check("a review block says who reviewed which head", blocks[0].startswith(f"Revisão completa do PR #5600, feita por você no head {head}. Como foi escrita:"), True)
    check("a run that did not count is marked, with the reason", "Esta execução não contou: cortada pelo teto de turnos." in blocks[1], True)
    bad = os.path.join(tmp, "noverdict.md"); open(bad, "w").write("text with no closing verdict\n")
    check("a review with no closing verdict is refused", raises(lambda: review.review_block(f"completa:{head}={bad}", 1)), f"{bad} has no closing verdict")
    answer = "A1 corrected in lib/a.ts. " * 3
    creq = review.conference_request(ctpl, 5600, fixed, head, base, 24, blocks, answer, diff, review.git(repo, "diff", head, fixed))
    check("the four blocks are pasted, once each and in order", [b in creq for b in ("===== SUAS REVISÕES =====", "===== RESPOSTA DO AUTOR =====", "===== DIFF DO PR =====", "===== DIFF DA CORREÇÃO =====")], [True] * 4)
    check("marker-like text inside a pasted diff stays as it is", "{{PR}} @@RESPOSTA@@" in creq, True)
    check("the first line asked for names the PR and the current head", f"Conferência do PR #5600 no head {fixed}" in creq, True)
    empty = review.conference_request(ctpl, 5600, head, head, base, 24, blocks, answer, diff, "")
    check("an empty correction says the author changed no file", "vazio: o autor não mudou nenhum arquivo" in empty, True)
    check("a conference with no earlier review is refused", raises(lambda: review.conference_request(ctpl, 1, fixed, head, base, 24, [], answer, diff, "")), "a conference needs this reviewer's earlier reviews")
    check("an empty answer block is refused", raises(lambda: review.conference_request(ctpl, 5600, fixed, head, base, 24, blocks, "  \n", diff, "x")), "a block of the request is empty")

    print("the form of the answers")
    first = f"Conferência do PR #5600 no head {fixed}"
    ok_conf = f"{first}\nParte A ...\nVEREDITO: READY\nABERTOS: 0\nINDEFINIDOS: 0\nNOVOS: 0\nFORA: 0\n"
    check("a READY with four zeros is in form", review.conf_check(ok_conf, first)[0], "ok")
    check("a READY with a number above zero is incoherent", review.conf_check(ok_conf.replace("NOVOS: 0", "NOVOS: 1"), first)[0], "incoherent")
    check("a CHANGES with four zeros is incoherent", review.conf_check(ok_conf.replace("READY", "CHANGES"), first)[0], "incoherent")
    check("a wrong first line is caught", review.conf_check(ok_conf.replace(first, "Conferência"), first)[0], "first-line")
    check("closing lines in bold are not in form", review.conf_check(ok_conf.replace("FORA: 0", "**FORA: 0**"), first)[0], "bad")
    check("a complete review with CHANGES and one finding is in form", review.full_check("x\nVEREDITO: CHANGES\nACHADOS: 1\nPREEXISTENTES: 0")[0], "ok")
    check("a READY with a finding is incoherent", review.full_check("x\nVEREDITO: READY\nACHADOS: 1\nPREEXISTENTES: 0")[0], "incoherent")
    check("CONFERIR with no finding is in form", review.full_check("x\nVEREDITO: CONFERIR\nACHADOS: 0\nPREEXISTENTES: 2")[0], "ok")

    def run(argv, replies, label):
        fake = os.path.join(tmp, f"{label}-fake.json"); json.dump(replies, open(fake, "w"))
        with contextlib.redirect_stdout(io.StringIO()):
            return review.main(argv + ["--out", os.path.join(tmp, "out"), "--label", label, "--fake", fake])

    common = ["--git", repo, "--pr", "5600", "--base", base, "--model", "m", "--provider", "{}", "--max-tokens", "1000", "--budget", "1", "--max-turns", "4"]
    final_full = "1. CHANGES\n2. MÉDIO lib/a.ts:1\nVEREDITO: CHANGES\nACHADOS: 1\nPREEXISTENTES: 0"

    print("a complete review, replayed")
    s = run(["full", "--head", head] + common, [{"calls": [{"name": "read_file", "args": {"path": "head/lib/a.ts"}}], "cost": 0.1}, {"text": final_full, "cost": 0.2}], "full1")
    check("it ends by itself, in form, with the verdict and the count read from the answer", (s["ended"], s["format"], s["verdict"], s["findings"], s["preexisting"]), ("natural", "ok", "CHANGES", 1, 0))
    check("the cost is the sum of the replies", round(s["cost"], 6), 0.3)
    msgs = json.load(open(os.path.join(tmp, "out/full1-messages.json")))
    check("the tool's result went back to the model", msgs[2]["role"] == "tool" and "export const a = 2;" in msgs[2]["content"], True)
    check("the request recorded is the one sent, and its SHA-256 is recorded", review.sha256(open(os.path.join(tmp, "out/full1-request.md")).read()), s["request_sha256"])
    check("the trees are removed after the run", os.path.exists(os.path.join(tmp, "out/full1-trees")), False)
    check("a label already used is refused", raises(lambda: run(["full", "--head", head] + common, [], "full1")), f"{os.path.join(tmp, 'out', 'full1')}-run.json already exists: use another label for a new run")

    s = run(["full", "--head", head] + common, [{"text": "I think it is fine.", "cost": 0.01}, {"text": final_full, "cost": 0.01}], "full2")
    check("an answer out of form is asked for again once, and the next answer is read", (s["nudges"], s["asked_again"], s["verdict"]), (1, ["bad"], "CHANGES"))

    print("the ceilings")
    s = run(["full", "--head", head] + common, [{"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": 0.9}, {"text": final_full, "cost": 0.1}], "full3")
    msgs = json.load(open(os.path.join(tmp, "out/full3-messages.json")))
    check("past 85% of the cost ceiling, the document's notice is sent and the run is recorded as cut by cost", (s["ended"], msgs[-2]["content"] == review.notices()["full"]), ("budget", True))
    replies = [{"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": 0.01}] * 3 + [{"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": 0.01}, {"text": final_full, "cost": 0.01}]
    s = run(["full", "--head", head] + common, replies, "full4")
    msgs = json.load(open(os.path.join(tmp, "out/full4-messages.json")))
    check("at the turn ceiling, a tool call is refused and one more turn with no tool asks for the answer", (s["ended"], s["forced_conclusion"], review.REFUSED in [m.get("content") for m in msgs]), ("turns", True, True))
    s = run(["full", "--head", head] + common, [{"text": final_full, "cost": 0.01, "finish": "length"}], "full5")
    check("a final reply cut by the token limit is a cut run", s["ended"], "tokens")
    s = run(["full", "--head", head] + common, [{"calls": [{"name": "rm", "args": {}}], "cost": 0.01}, {"text": final_full, "cost": 0.01}], "full6")
    msgs = json.load(open(os.path.join(tmp, "out/full6-messages.json")))
    check("a tool that does not exist is answered with an error, never run", msgs[2]["content"], "error: no tool named 'rm'")

    print("a run with no answer is still recorded, with the reason")
    s = run(["full", "--head", head] + common, [{"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": 0.01}], "full7")
    check("it ends as failed, with no answer and the reason", (s["ended"], s["verdict"], s["failure"]), ("failed", None, "FAILED: the canned replies ran out"))
    out = os.path.join(tmp, "out")
    paths = publish.build(out, "full7", "GPT-6.1 Terra (OpenAI)", "Claude 2, sessão \"revisores\"")
    rec = open(paths[0]).read()
    check("only the record is published", [os.path.basename(p) for p in paths], ["full7-comment-2.md"])
    check("the record says there was no answer and why", ("Registro de uma revisão completa do PR #5600" in rec, "não houve resposta: FAILED: the canned replies ran out" in rec), (True, True))
    check("the record says this was a rehearsal with canned replies", "respostas gravadas, sem chamada à API: esta execução não é revisão" in rec, True)

    print("the published comments")
    paths = publish.build(out, "full1", "GPT-6.1 Terra (OpenAI)", "Claude 2, sessão \"revisores\"")
    c1, c2 = (open(p).read() for p in paths)
    check("the first comment opens with the publisher's line: verdict, head and reviewer by model and company, by API",
          c1.split("\n")[0], f"**CHANGES** — revisão completa do PR #5600 no head {head}, feita por GPT-6.1 Terra (OpenAI), por API.")
    check("the reviewer's text follows whole, word for word", final_full in c1, True)
    s_ = json.load(open(os.path.join(out, "full1-run.json")))
    check("the record gives the request, the answer and the program by SHA-256",
          all(s_[k] in c2 for k in ("request_sha256", "answer_sha256", "program_sha256")), True)
    check("the program's SHA-256 is this file's", s_["program_sha256"], review.sha256(open(review.__file__, "rb").read()))
    check("both comments end with the footer", c1.endswith(publish.FOOT) and c2.endswith(publish.FOOT), True)
    open(os.path.join(out, "full1-answer.md"), "a").write("edited")
    check("an answer file changed after the run is refused", raises(lambda: publish.build(out, "full1", "x", "y")), "the answer file is not the one the run recorded")

    print("a conference, replayed")
    cargs = ["conference", "--head", fixed, "--reviewed", head, "--answer", os.path.join(tmp, "answer.md"), "--review", f"completa:{head}={rv}"] + common
    open(os.path.join(tmp, "answer.md"), "w").write(answer)
    good = f"{first}\nParte A: A1 CORRIGIDO\nVEREDITO: READY\nABERTOS: 0\nINDEFINIDOS: 0\nNOVOS: 0\nFORA: 0"
    s = run(cargs, [{"text": "VEREDITO: READY", "cost": 0.01}, {"text": good, "cost": 0.01}], "conf1")
    msgs = json.load(open(os.path.join(tmp, "out/conf1-messages.json")))
    check("an answer out of form is asked for again, saying what is wrong", (s["asked_again"], "as últimas cinco linhas não estão na forma pedida" in msgs[-2]["content"]), (["bad"], True))
    check("a READY that ended by itself, in form, counts", (s["verdict"], s["conference"]["ready_counts"]), ("READY", True))
    s = run(cargs, [{"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": 0.9}, {"text": good, "cost": 0.01}], "conf2")
    msgs = json.load(open(os.path.join(tmp, "out/conf2-messages.json")))
    check("a READY of a run cut by a ceiling does not count, and the conference notice was sent",
          (s["ended"], s["conference"]["ready_counts"], msgs[-2]["content"] == review.notices()["conference"]), ("budget", False, True))
    paths = publish.build(out, "conf1", "MiniMax M3.1 Flash (MiniMax)", "Claude 2, sessão \"revisores\"")
    c1 = open(paths[0]).read()
    check("the conference comment's text starts with the line holding the exact head", c1.split("\n\n", 1)[1].startswith(first), True)
    check("the record names the reviewed head", f"| Head revisado | `{head}` |" in open(paths[1]).read(), True)

    print("the arguments")
    err = io.StringIO()
    with contextlib.redirect_stderr(err):
        check("a short commit is refused", raises(lambda: review.parse(["full", "--head", head[:10]] + common + ["--out", "o", "--label", "l"])), "2")
        check("a conference with no answer is refused", raises(lambda: review.parse(["conference", "--head", fixed, "--reviewed", head] + common + ["--out", "o", "--label", "l"])), "2")
        check("a run with no ceiling is refused", raises(lambda: review.parse(["full", "--head", head] + [a if a != "4" else "1" for a in common] + ["--out", "o", "--label", "l"])), "2")
        check("a label that could leave the folder is refused", raises(lambda: review.parse(["full", "--head", head] + common + ["--out", "o", "--label", "../x"])), "2")
finally:
    shutil.rmtree(tmp, ignore_errors=True)

print(f"\n{checks} checks, " + ("all passing." if not failed else f"{len(failed)} failing: " + "; ".join(failed)))
sys.exit(1 if failed else 0)
