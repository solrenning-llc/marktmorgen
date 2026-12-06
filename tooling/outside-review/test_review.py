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


def try_(fn):
    try: return fn()
    except BaseException as e: return f"raised {type(e).__name__}: {e}"


def checkf(name, fn, want):
    check(name, try_(fn), want)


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
    check("head/ is the PR's head, written from git's tree", open(os.path.join(trees, "head/lib/a.ts")).read().startswith("export const a = 2;"), True)
    check("base/ is the base", open(os.path.join(trees, "base/lib/a.ts")).read(), "export const a = 1;\n")
    check("no .git folder in the trees", os.path.exists(os.path.join(trees, "head/.git")), False)
    t = review.Tools(trees, "the PR's code")
    check("a path outside the folder is refused", raises(lambda: t.read_file("../repo/lib/a.ts")), "path outside the folder")
    check("an absolute path is refused", raises(lambda: t.read_file("/etc/passwd")), "path outside the folder")
    check("a path outside head/ and base/ is refused", raises(lambda: t.read_file("other/x")), "paths start with head/ or base/")
    os.makedirs(os.path.join(trees, "head/node_modules/x")); open(os.path.join(trees, "head/node_modules/x/i.js"), "w").write("x")
    # T8 (#5520): the copies hold only tracked files, so a tracked node_modules/ is read like any other folder.
    checkf("a tracked node_modules file is read", lambda: t.read_file("head/node_modules/x/i.js").split("\n")[1], "1\tx")
    os.symlink("/etc", os.path.join(trees, "head/link"))
    check("a symbolic link leading out is refused", raises(lambda: t.read_file("head/link/passwd")), "path outside the folder")
    r = t.read_file("head/lib/b.ts")
    check("read_file returns 400 lines and says where the file continues", (r.split("\n")[0], r.endswith("[the file continues: 601 more lines, from start_line=401]")), ("head/lib/b.ts lines 1-400 of 1001", True))
    check("read_file reads a range", t.read_file("head/lib/b.ts", 999, 1001).split("\n")[1:], ["999\tline 999", "1000\tline 1000", "1001\t"])
    check("read_file on a folder points to list_dir", t.read_file("head/lib"), "error: head/lib is a directory; use list_dir")
    check("list_dir lists a folder, node_modules included", t.list_dir("head"), "head: entries 1-3 of 3\nlib/\nlink/\nnode_modules/")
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

    print("corrections of the first reviews (each check failed before its correction)")
    # T1: a folder already there is never removed: make_trees refuses it, and so does a run whose trees folder exists.
    keep = os.path.join(tmp, "keep"); os.makedirs(os.path.join(keep, "head")); open(os.path.join(keep, "head/mine.txt"), "w").write("mine")
    checkf("make_trees refuses a folder that already exists, and leaves it", lambda: (raises(lambda: review.make_trees(repo, head, base, keep)) is not None, os.path.exists(os.path.join(keep, "head/mine.txt"))), (True, True))
    os.makedirs(os.path.join(tmp, "out/full8-trees/head")); open(os.path.join(tmp, "out/full8-trees/head/mine.txt"), "w").write("mine")
    checkf("a run whose trees folder already exists is refused, and the folder stays", lambda: (raises(lambda: run(["full", "--head", head] + common, [{"text": final_full, "cost": 0.01}], "full8")) is not None, os.path.exists(os.path.join(tmp, "out/full8-trees/head/mine.txt"))), (True, True))
    # T2: an empty reply is tried again only while the cost ceiling is not reached.
    s = try_(lambda: run(["full", "--head", head] + common, [{"text": "", "cost": 0.9}, {"text": "", "cost": 0.9}, {"text": final_full, "cost": 0.1}], "full9"))
    checkf("an empty reply counts as a turn: past 85% of the cost ceiling the notice goes out, and an empty concluding reply ends the run",
           lambda: (s["ended"], round(s["cost"], 6), json.load(open(os.path.join(tmp, "out/full9-messages.json")))[-1]["content"].endswith(review.notices()["full"]), "concluding reply was empty" in (s["failure"] or "")), ("failed", 1.8, True, True))
    # T3 and G11: the cost ceiling is a finite number.
    with contextlib.redirect_stderr(io.StringIO()):
        check("a cost ceiling of nan or inf is refused", [raises(lambda: review.parse(["full", "--head", head] + [x if x != "1" else v for x in common] + ["--out", "o", "--label", "l"])) for v in ("nan", "inf")], ["2", "2"])
    # T4: the trees hold every tracked file, whatever .gitattributes says about exports.
    repo2 = os.path.join(tmp, "repo2"); os.makedirs(repo2)
    g2 = lambda *a: subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", *a], cwd=repo2, check=True, capture_output=True, text=True).stdout.strip()
    g2("init", "-q")
    open(os.path.join(repo2, ".gitattributes"), "w").write("hidden.ts export-ignore\nsubst.ts export-subst\n")
    open(os.path.join(repo2, "hidden.ts"), "w").write("export const hidden = 1;\n")
    open(os.path.join(repo2, "subst.ts"), "w").write("// $Format:%H$\n")
    open(os.path.join(repo2, "run.sh"), "w").write("#!/bin/sh\n"); os.chmod(os.path.join(repo2, "run.sh"), 0o755)
    os.symlink("hidden.ts", os.path.join(repo2, "alias.ts"))
    g2("add", "."); g2("commit", "-q", "-m", "c"); c2 = g2("rev-parse", "HEAD")
    t2 = os.path.join(tmp, "trees2"); try_(lambda: review.make_trees(repo2, c2, c2, t2))
    checkf("a file marked export-ignore is in the trees", lambda: os.path.exists(os.path.join(t2, "head/hidden.ts")), True)
    checkf("a file marked export-subst is as committed", lambda: open(os.path.join(t2, "head/subst.ts")).read(), "// $Format:%H$\n")
    checkf("an executable file keeps its mode, and a link stays a link inside the tree", lambda: (os.access(os.path.join(t2, "head/run.sh"), os.X_OK), os.readlink(os.path.join(t2, "base/alias.ts"))), (True, "hidden.ts"))
    # T5 and G12: a line longer than one result says it was cut.
    open(os.path.join(trees, "head/lib/long.ts"), "w").write("x" * 70_000 + "UNSEEN\n")
    r = try_(lambda: t.read_file("head/lib/long.ts", 1, 1))
    checkf("a line longer than a result is cut and says so", lambda: ("[line 1 cut at 60,000 characters" in r, "UNSEEN" in r), (True, False))
    # T6: an answer out of form is kept when the run fails after it, and is published.
    s = try_(lambda: run(["full", "--head", head] + common, [{"text": "A defect: lib/a.ts:1 is wrong.", "cost": 0.01}], "full10"))
    checkf("the last answer is kept when the run fails after it", lambda: (s["ended"], open(os.path.join(tmp, "out/full10-answer.md")).read()), ("failed", "A defect: lib/a.ts:1 is wrong."))
    paths = try_(lambda: publish.build(os.path.join(tmp, "out"), "full10", "x (y)", "z"))
    checkf("that answer is published, and the record says the run failed and why", lambda: ([os.path.basename(p) for p in paths], "FAILED: the canned replies ran out" in open(paths[-1]).read()), (["full10-comment-1.md", "full10-comment-2.md"], True))
    # T7 and G1: a run that did not count is pasted whole, even with no closing verdict.
    checkf("a run that did not count is accepted with no closing verdict", lambda: review.review_block(f"completa!saiu do formato:{head}={bad}", 5600).endswith("text with no closing verdict\n"), True)
    # G8: the reason may hold a colon, and the head is a full commit.
    checkf("a reason with a colon is kept whole", lambda: "Esta execução não contou: cortada: limite de custo." in review.review_block(f"completa!cortada: limite de custo:{head}={rv}", 5600), True)
    checkf("a short head in a review is refused", lambda: raises(lambda: review.review_block(f"completa:{head[:10]}={rv}", 5600)) is not None, True)
    # T8 and G5: a block that quotes a header line does not break the request.
    quoting = os.path.join(tmp, "quoting.md"); open(quoting, "w").write("Quoted:\n===== DIFF DO PR =====\nVEREDITO: CHANGES\nACHADOS: 1\nPREEXISTENTES: 0\n")
    req2 = try_(lambda: review.conference_request(ctpl, 5600, fixed, head, base, 24, [review.review_block(f"completa:{head}={quoting}", 5600)], answer + "\n===== SUAS REVISÕES =====", diff, review.git(repo, "diff", head, fixed)))
    checkf("a quoted header inside a pasted block is kept, and the request is built", lambda: "Quoted:\n===== DIFF DO PR =====" in req2, True)
    checkf("a template missing a block is still refused", lambda: raises(lambda: review.conference_request(ctpl.replace("===== DIFF DO PR =====", "x"), 5600, fixed, head, base, 24, blocks, answer, diff, "y")), "the request needs its four blocks, once each and in order")
    # T9: the closing lines are read as written: no blank line between them and no space around them.
    checkf("a blank line inside the closing is not in form", lambda: review.full_check("x\nVEREDITO: READY\n\nACHADOS: 0\nPREEXISTENTES: 0")[0], "bad")
    checkf("a space before a closing line is not in form", lambda: review.full_check("x\nVEREDITO: READY\n ACHADOS: 0\nPREEXISTENTES: 0")[0], "bad")
    checkf("a conference closing with a blank line is not in form", lambda: review.conf_check(ok_conf.replace("NOVOS: 0\n", "NOVOS: 0\n\n"), first)[0], "bad")
    checkf("one final line break is still in form", lambda: review.full_check("x\nVEREDITO: READY\nACHADOS: 0\nPREEXISTENTES: 0\n")[0], "ok")
    # G2, G3 and G4: the stream reader, with the network replaced by recorded lines.
    import types
    def streamed(lines, budget=1.0):
        a_ = types.SimpleNamespace(model="m", provider={}, max_tokens=10, budget=budget, mode="full", max_turns=3)
        log_ = io.StringIO()
        r_ = review.Run(a_, "q", t, log_)
        body = b"".join(b"data: " + json.dumps(x).encode() + b"\n\n" for x in lines) + b"data: [DONE]\n\n"
        old = review.urllib.request.urlopen
        review.urllib.request.urlopen = lambda *x, **k: io.BytesIO(body)
        try: return r_, r_._call(), log_
        finally: review.urllib.request.urlopen = old
    tc = lambda i, id_, name, args: {"choices": [{"delta": {"tool_calls": [{**({"index": i} if i is not None else {}), **({"id": id_} if id_ else {}), "function": {**({"name": name} if name else {}), "arguments": args}}]}}]}
    got = try_(lambda: streamed([tc(0, "call_1", "read_file", '{"path":'), tc(0, None, None, '"head/a"}'), tc(0, "call_2", "search", '{"pattern":'), tc(0, None, None, '"x"}'), tc(0, "call_2", None, "")])[1])
    checkf("two calls under one index are kept apart, whole", lambda: [(c["id"], c["name"], c["args"]) for c in got["calls"]], [("call_1", "read_file", '{"path":"head/a"}'), ("call_2", "search", '{"pattern":"x"}')])
    got = try_(lambda: streamed([{"id": "gen-1", "model": "m1", "provider": "p1", "choices": [{"delta": {"content": "hi"}}]}, {"id": None, "model": None, "provider": None, "choices": None, "usage": {"cost": 0.1}}])[1])
    checkf("null fields in a stream keep what was already read", lambda: (got["gen"], got["served"], got["provider"], got["text"]), ("gen-1", "m1", "p1", "hi"))
    r_, _, _ = streamed([], 1.0)
    old = review.urllib.request.urlopen
    review.urllib.request.urlopen = lambda *x, **k: io.BytesIO(b'data: {"id": "gen-3", "model": "m3", "provider": "p3", "choices": [{"delta": {"content": "hi"}}]}\n\ndata: {"usage": {"prompt_tokens": 1, "cost": null}}\n\n')
    try: err_ = try_(lambda: raises(lambda: r_.call(1)))
    finally: review.urllib.request.urlopen = old
    checkf("a reply whose cost is null stops the run, after its call is recorded", lambda: ("no cost" in (err_ or ""), r_.gens, r_.served, r_.provider, "gen-3" in r_.log.getvalue()), (True, ["gen-3"], "m3", "p3", True))
    # G4: a run that stops on an unexpected error is still recorded.
    old_call = review.Run._call
    review.Run._call = lambda self, *x, **k: (_ for _ in ()).throw(TypeError("unexpected"))
    try: s = try_(lambda: run(["full", "--head", head] + common, [], "full11"))
    finally: review.Run._call = old_call
    checkf("an unexpected error ends the run as failed, recorded with the reason", lambda: (s["ended"], "TypeError: unexpected" in (s["failure"] or "")), ("failed", True))
    # G6: two user messages never follow each other.
    s = try_(lambda: run(["full", "--head", head] + common[:-2] + ["--max-turns", "2"], [{"text": "out of form", "cost": 0.01}, {"text": final_full, "cost": 0.01}], "full12"))
    roles = try_(lambda: [m["role"] for m in json.load(open(os.path.join(tmp, "out/full12-messages.json")))])
    checkf("a format request followed by the limit notice is one user message", lambda: any(a_ == b_ == "user" for a_, b_ in zip(roles, roles[1:])), False)
    # G9: the turn with no tools counts as a turn.
    s = json.load(open(os.path.join(tmp, "out/full4-run.json")))
    turns_logged = [json.loads(l)["turn"] for l in open(os.path.join(tmp, "out/full4-log.jsonl")) if '"turn"' in l]
    checkf("the turn count is the number of turns called", lambda: (s["turns"], max(turns_logged)), (5, 5))
    # G7: an answer recorded by the run but missing is refused, never published as no answer.
    os.remove(os.path.join(tmp, "out/full2-answer.md"))
    checkf("a missing answer file of a run that had an answer is refused", lambda: raises(lambda: publish.build(os.path.join(tmp, "out"), "full2", "x", "y")), "the answer file is not the one the run recorded")
    # G10: search leaves out .git, as the other tools do; node_modules is read (T8, #5520).
    os.makedirs(os.path.join(trees, "head/.git")); open(os.path.join(trees, "head/.git/config"), "w").write("const a\n")
    open(os.path.join(trees, "head/node_modules/x/i.js"), "w").write("const a\n")
    checkf("search finds nothing in .git, and finds node_modules", lambda: sorted(l.split(":")[0] for l in t.search("const a").split("\n")), ["head/lib/a.ts", "head/node_modules/x/i.js"])
    checkf("search refuses a glob inside .git", lambda: t.search("x", "head/.git/"), "error: path not allowed")

    print("corrections of the first conferences (each check failed before its correction)")
    # A2 (still open in the conference): an empty reply is a turn, so the ceilings and the notice apply to it.
    s = try_(lambda: run(["full", "--head", head] + common, [{"text": "", "cost": 0.9}, {"text": final_full, "cost": 0.1}], "full13"))
    checkf("after an empty reply that passes 85% of the cost ceiling, the notice is sent and the run is cut by cost",
           lambda: (s["ended"], json.load(open(os.path.join(tmp, "out/full13-messages.json")))[-2]["content"].endswith(review.notices()["full"])), ("budget", True))
    many = [{"text": "", "cost": 0.01}, {"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": 0.01}] * 2 + [{"text": final_full, "cost": 0.01}] * 20
    s = try_(lambda: run(["full", "--head", head] + common, many, "full14"))
    calls14 = try_(lambda: sum(1 for l in open(os.path.join(tmp, "out/full14-log.jsonl")) if '"turn"' in l))
    checkf("empty replies count against the turn ceiling: four turns, two of them empty, and one turn with no tools", lambda: (s["ended"], s["turns"], calls14), ("turns", 5, 5))
    # A9 and N5: one final line break at most; CRLF line ends are line ends.
    checkf("two final line breaks are not in form", lambda: review.full_check("x\nVEREDITO: READY\nACHADOS: 0\nPREEXISTENTES: 0\n\n")[0], "bad")
    checkf("a conference followed by a blank line is not in form", lambda: review.conf_check(ok_conf + "\n", first)[0], "bad")
    checkf("CRLF line ends are read as line ends", lambda: (review.full_check("x\r\nVEREDITO: READY\r\nACHADOS: 0\r\nPREEXISTENTES: 0\r\n")[0], review.conf_check(ok_conf.replace("\n", "\r\n"), first)[0]), ("ok", "ok"))
    # N1 (Gemini): text written with a tool call is not an answer.
    s = try_(lambda: run(["full", "--head", head] + common, [{"text": "I will read lib/a.ts first.", "calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": 0.01}], "full15"))
    checkf("text sent with a tool call is not kept as the answer of a run that fails", lambda: (s["ended"], open(os.path.join(tmp, "out/full15-answer.md")).read()), ("failed", ""))
    # N2 (Terra): an answer whose reply has no cost is kept, and the run stops.
    old_call = review.Run._call
    review.Run._call = lambda self, *x, **k: {"text": final_full, "calls": [], "usage": {"cost": None}, "served": "m", "provider": "p", "gen": "gen-9", "reasoning": [], "finish": "stop", "odd": None}
    try: s = try_(lambda: run(["full", "--head", head] + common, [], "full16"))
    finally: review.Run._call = old_call
    checkf("an answer whose cost is unknown is kept, and the run fails", lambda: (s["ended"], open(os.path.join(tmp, "out/full16-answer.md")).read(), "no cost" in s["failure"]), ("failed", final_full, True))
    checkf("and the kept answer is in the conversation once", lambda: sum(1 for m in json.load(open(os.path.join(tmp, "out/full16-messages.json"))) if m.get("content") == final_full), 1)
    # N2 (Gemini): a failure after a request for the form does not add the answer twice.
    checkf("a failure after a request for the form records the conversation as it was", lambda: [m["role"] for m in json.load(open(os.path.join(tmp, "out/full10-messages.json")))], ["user", "assistant", "user"])
    # N3 (Gemini): a reply with no data at all is an empty reply, tried again, not a reply with no cost.
    seq = iter([{"text": "", "calls": [], "usage": {}, "served": None, "provider": None, "gen": None, "reasoning": [], "finish": None, "odd": "<html>502</html>"},
                {"text": final_full, "calls": [], "usage": {"cost": 0.01}, "served": "m", "provider": "p", "gen": "gen-10", "reasoning": [], "finish": "stop", "odd": None}])
    review.Run._call = lambda self, *x, **k: next(seq)
    try: s = try_(lambda: run(["full", "--head", head] + common, [], "full17"))
    finally: review.Run._call = old_call
    checkf("a reply with no data at all is tried again", lambda: (s["ended"], s["verdict"]), ("natural", "CHANGES"))
    # N3 (Terra) and N4 (Gemini): links are checked once all of them exist, so a chain of links cannot lead out.
    repo3 = os.path.join(tmp, "repo3"); os.makedirs(os.path.join(repo3, "d1/d2/d3"))
    g3 = lambda *a: subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", *a], cwd=repo3, check=True, capture_output=True, text=True).stdout.strip()
    g3("init", "-q")
    os.symlink("d1/d2/d3/z/../../../../secret.txt", os.path.join(repo3, "a")); os.symlink("../../..", os.path.join(repo3, "d1/d2/d3/z"))
    open(os.path.join(repo3, "f.txt"), "w").write("x")
    g3("add", "."); g3("commit", "-q", "-m", "c"); c3 = g3("rev-parse", "HEAD")
    open(os.path.join(tmp, "secret.txt"), "w").write("outside")
    t3 = os.path.join(tmp, "t3", "trees")
    err3 = try_(lambda: raises(lambda: review.make_trees(repo3, c3, c3, t3)))
    checkf("a chain of links that leads out of the tree is refused, and the copy it made is removed", lambda: (err3 is not None and "leads out of the tree" in err3, os.path.exists(t3 + "/head")), (True, False))

    print("corrections of the second conferences (each check failed before its correction)")
    # N5 (Terra): the copy's folder is created in one step, so a folder another run makes at the same moment is refused, never removed.
    race = os.path.join(tmp, "race")
    real_makedirs, real_mkdir = os.makedirs, os.mkdir
    def other_run(path):
        if path == os.path.join(race, "head") and not os.path.exists(path):   # another run makes the folder just before
            subprocess.run(["mkdir", "-p", path], check=True); open(os.path.join(path, "theirs.txt"), "w").write("theirs")
    def racing_makedirs(path, *a, **k): other_run(path); return real_makedirs(path, *a, **k)
    def racing_mkdir(path, *a, **k): other_run(path); return real_mkdir(path, *a, **k)
    os.makedirs, os.mkdir = racing_makedirs, racing_mkdir
    try: err5 = try_(lambda: raises(lambda: review.make_trees(repo, head, base, race)))
    finally: os.makedirs, os.mkdir = real_makedirs, real_mkdir
    checkf("a folder made by another run at the same moment is refused and kept", lambda: (err5 is not None, os.path.exists(os.path.join(race, "head/theirs.txt"))), (True, True))
    # N6 (Terra): a reply with generation data but no usage has an unknown cost and stops the run.
    review.Run._call = lambda self, *x, **k: {"text": "", "calls": [], "usage": {}, "served": "m", "provider": "p", "gen": None, "reasoning": [{"type": "reasoning.text", "text": "thinking"}], "finish": "stop", "odd": None}
    try: s = try_(lambda: run(["full", "--head", head] + common, [], "full18"))
    finally: review.Run._call = old_call
    checkf("a reply with reasoning but no usage stops the run for its unknown cost", lambda: (s["ended"], "no cost" in (s["failure"] or "")), ("failed", True))
    # N7 (Terra) and N6 (Gemini): the final answer is recorded even when it repeats an earlier text word for word.
    same = "I think it is fine."
    s = try_(lambda: run(["full", "--head", head] + common, [{"text": same, "cost": 0.01}, {"text": same, "cost": 0.01}, {"text": same, "cost": 0.01}], "full19"))
    checkf("an answer repeated three times is recorded three times", lambda: [m["role"] for m in json.load(open(os.path.join(tmp, "out/full19-messages.json")))], ["user", "assistant", "user", "assistant", "user", "assistant"])
    # N8 (Terra): an answer with CRLF line ends is written and published as it came.
    crlf = ok_conf.replace("\n", "\r\n").replace(first, f"Conferência do PR #5600 no head {fixed}")
    s = try_(lambda: run(cargs, [{"text": crlf, "cost": 0.01}], "conf3"))
    paths = try_(lambda: publish.build(os.path.join(tmp, "out"), "conf3", "x (y)", "z"))
    checkf("a READY with CRLF line ends counts, and is published with its SHA-256", lambda: (s["conference"]["ready_counts"], [os.path.basename(p) for p in paths], crlf in open(paths[0], newline="").read()),
           (True, ["conf3-comment-1.md", "conf3-comment-2.md"], True))

    print("corrections of the #5520 reviews (each check failed before its correction)")
    class Resp:
        """A response whose lines may end in a broken connection."""
        def __init__(self, items): self.items = items
        def __enter__(self): return self
        def __exit__(self, *x): return False
        def __iter__(self):
            for it in self.items:
                if isinstance(it, BaseException): raise it
                yield it
    line_ = lambda d: b"data: " + json.dumps(d).encode() + b"\n"
    def over_network(responses, fn, waits=(0, 0)):
        a_ = types.SimpleNamespace(model="m", provider={}, max_tokens=10, budget=1.0, mode="full", max_turns=3)
        r_ = review.Run(a_, "q", t, io.StringIO())
        old_open, old_waits = review.urllib.request.urlopen, review.WAITS
        def opener(*x, **k):
            nxt = responses.pop(0)
            if isinstance(nxt, BaseException): raise nxt
            return Resp(nxt)
        review.urllib.request.urlopen, review.WAITS = opener, list(waits)
        try: return r_, try_(lambda: fn(r_))
        finally: review.urllib.request.urlopen, review.WAITS = old_open, old_waits
    paid = [line_({"id": "gen-cut", "model": "m", "provider": "p", "choices": [{"delta": {"content": "half"}}]}),
            line_({"usage": {"prompt_tokens": 5, "completion_tokens": 3, "cost": 0.05}})]
    good_stream = [line_({"id": "gen-ok", "model": "m", "provider": "p", "choices": [{"delta": {"content": "done"}, "finish_reason": "stop"}]}),
            line_({"usage": {"cost": 0.01}}), b"data: [DONE]\n"]
    # T1 (Terra): a stream that breaks after a paid generation is counted, and never sent again blindly.
    r_, got = over_network([paid + [ConnectionResetError("reset")], good_stream], lambda r: r.call(1))
    checkf("a stream cut after a paid generation keeps its id and cost, and is not sent again", lambda: (r_.gens, round(r_.tot["cost"], 4), r_.retries, got["text"]), (["gen-cut"], 0.05, 0, ""))
    r_, got = over_network([[paid[0], ConnectionResetError("reset")], good_stream], lambda r: raises(lambda: r.call(1)))
    checkf("a stream cut after a generation with no cost stops the run, its cost unknown", lambda: ("no cost" in got, r_.gens, r_.cost_unknown), (True, ["gen-cut"], True))
    # T3 (Terra): a stream with neither its end mark nor an end reason was cut, not finished.
    r_, got = over_network([paid, good_stream], lambda r: r.call(1))
    checkf("a stream that stops before its end is a cut reply, not an answer", lambda: (got["text"], got["finish"], r_.gens), ("", "cut", ["gen-cut"]))
    # G6 (Gemini): a request tried N times counts N - 1 repetitions.
    r_, got = over_network([OSError("down")] * 3, lambda r: raises(lambda: r.call(1)))
    checkf("three failed attempts count two repetitions", lambda: (r_.retries, "after 3 attempts" in got), (2, True))
    # G1 (Gemini): reasoning blocks are kept apart by type and id, and a null field is skipped.
    rd = lambda **k: {"choices": [{"delta": {"reasoning_details": [k]}}]}
    _, got = over_network([[line_(rd(type="reasoning.text", text="a", index=0)), line_(rd(type="reasoning.text", text=None, index=0)),
                            line_(rd(type="reasoning.text", text="b", index=0)), line_(rd(type="reasoning.encrypted", data="zz", index=0)),
                            line_({"usage": {"cost": 0.01}, "choices": [{"delta": {}, "finish_reason": "stop"}]}), b"data: [DONE]\n"]], lambda r: r._call())
    checkf("reasoning pieces join only their own block, in order", lambda: got["reasoning"], [{"type": "reasoning.text", "text": "ab", "index": 0}, {"type": "reasoning.encrypted", "data": "zz", "index": 0}])
    # T4 (Terra): the diff ignores .gitattributes, so a file marked -diff is shown as text.
    arepo = os.path.join(tmp, "attrs"); os.makedirs(arepo)
    ga = lambda *x: subprocess.run(["git", "-C", arepo, *x], check=True, capture_output=True, text=True).stdout.strip()
    ga("init", "-q"); ga("config", "user.email", "t@t"); ga("config", "user.name", "t"); ga("config", "commit.gpgsign", "false")
    open(os.path.join(arepo, ".gitattributes"), "w").write("*.ts -diff\n"); open(os.path.join(arepo, "a.ts"), "w").write("one\n")
    ga("add", "-A"); ga("commit", "-qm", "1"); c1 = ga("rev-parse", "HEAD")
    open(os.path.join(arepo, "a.ts"), "w").write("two\n"); ga("commit", "-qam", "2"); c2 = ga("rev-parse", "HEAD")
    s = try_(lambda: run(["full", "--git", arepo, "--pr", "5600", "--head", c2, "--base", c1] + common[6:], [{"text": final_full, "cost": 0.01}], "full27"))
    checkf("a file marked -diff is sent as text in the request", lambda: "+two" in open(os.path.join(tmp, "out/full27-request.md"), encoding="utf-8").read(), True)
    # G4 (Gemini): bytes that are not UTF-8 never stop the program.
    open(os.path.join(arepo, "a.ts"), "wb").write(b"two \xff\n"); ga("commit", "-qam", "3"); c3 = ga("rev-parse", "HEAD")
    checkf("git output that is not UTF-8 is read with a replacement", lambda: "two \ufffd" in review.git(arepo, "cat-file", "-p", f"{c3}:a.ts"), True)
    # G5 (Gemini): a copy that fails removes every copy this call made, and the folder it made.
    dest5 = os.path.join(tmp, "trees-g5")
    err5 = try_(lambda: raises(lambda: review.make_trees(repo, head, "f" * 40, dest5)))
    checkf("a failed base copy leaves nothing behind", lambda: (err5 is not None, os.path.exists(dest5)), (True, False))
    # T7 (Terra): a focal review is pasted, with its own name and with no closing lines required.
    focal = os.path.join(tmp, "focal.md"); open(focal, "w").write("Revisão focal: sem achados.\n")
    blk = try_(lambda: review.review_block(f"focal:{head}={focal}", 5600))
    checkf("a focal review is accepted and named as such", lambda: (blk.startswith(f"Revisão focal do PR #5600"), blk.endswith("Revisão focal: sem achados.\n")), (True, True))
    # T10 (Terra): the texts that must be reproduced whole keep their spaces and line breaks.
    spaced = os.path.join(tmp, "spaced.md"); open(spaced, "w").write("  indented first line\nVEREDITO: CHANGES\nACHADOS: 1\nPREEXISTENTES: 0\n\n")
    blk = try_(lambda: review.review_block(f"completa:{head}={spaced}", 5600))
    checkf("a pasted review keeps its first spaces and last line breaks", lambda: blk.endswith("\n  indented first line\nVEREDITO: CHANGES\nACHADOS: 1\nPREEXISTENTES: 0\n\n"), True)
    req10 = try_(lambda: review.conference_request(ctpl, 5600, fixed, head, base, 24, blocks, "  A1: kept as written.\n", diff, review.git(repo, "diff", head, fixed)))
    checkf("the author's answer is pasted as written", lambda: "\n  A1: kept as written.\n" in req10, True)
    s = try_(lambda: run(["full", "--head", head] + common, [{"text": final_full + "\n\n", "cost": 0.01}], "full20"))
    paths = try_(lambda: publish.build(os.path.join(tmp, "out"), "full20", "x (y)", "z"))
    checkf("the published comment holds the answer whole", lambda: (final_full + "\n\n" + publish.FOOT) in open(paths[0], encoding="utf-8").read(), True)
    # T9 (Terra): a count too long to be a number is out of form, and the record is still written.
    s = try_(lambda: run(["full", "--head", head] + common, [{"text": "x\nVEREDITO: CHANGES\nACHADOS: " + "9" * 5000 + "\nPREEXISTENTES: 0", "cost": 0.01}], "full21"))
    checkf("a 5,000-digit count is out of form, recorded", lambda: (s["format"], os.path.getsize(os.path.join(tmp, "out/full21-run.json")) > 0), ("bad", True))
    # T11 (Terra) and G2 (Gemini): a run that fails keeps the turns and the requests for the form it had counted.
    s = try_(lambda: run(["full", "--head", head] + common, [{"text": "no closing lines", "cost": 0.01}], "full22"))
    checkf("a failed run keeps its turns and its requests for the form", lambda: (s["ended"], s["turns"], s["nudges"], s["asked_again"]), ("failed", 2, 1, ["bad"]))
    # G3 (Gemini): the reply sent with no tools must be text.
    call_ = {"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": 0.01}
    s = try_(lambda: run(["full", "--head", head] + common, [call_] * 5, "full23"))
    checkf("a concluding reply with no text is a failure, not an answer", lambda: (s["ended"], "brought no text" in (s["failure"] or "")), ("failed", True))
    s = try_(lambda: run(["full", "--head", head] + common, [{"text": "no closing lines", "cost": 0.01}] + [call_] * 3 + [{**call_, "text": "the answer, with a stray call"}], "full28"))
    checkf("after a request for the form, a concluding reply with text and a call is the answer, and ends the conversation", lambda: (s["ended"], open(os.path.join(tmp, "out/full28-answer.md")).read(), json.load(open(os.path.join(tmp, "out/full28-messages.json")))[-1]),
           ("turns", "the answer, with a stray call", {"role": "assistant", "content": "the answer, with a stray call"}))
    # T5 (Terra): the program's SHA-256 is the code that was loaded, and a change during the run is recorded.
    old_sha = review.PROGRAM_SHA256 if hasattr(review, "PROGRAM_SHA256") else None
    review.PROGRAM_SHA256 = "0" * 64
    try: s = try_(lambda: run(["full", "--head", head] + common, [{"text": final_full, "cost": 0.01}], "full24"))
    finally:
        if old_sha is None: del review.PROGRAM_SHA256
        else: review.PROGRAM_SHA256 = old_sha
    checkf("the record names the loaded program and says the file changed", lambda: (s["program_sha256"], s["program_changed_during_run"]), ("0" * 64, True))
    # T6 (Terra): the label is taken before the run starts, so a second run with it is refused at once.
    seen = []
    old_call = review.Run._call
    def watching(self, *x, **k):
        seen.append(os.path.exists(os.path.join(tmp, "out/full25-run.json")))
        return {"text": final_full, "calls": [], "usage": {"cost": 0.01}, "served": "m", "provider": "p", "gen": "g", "reasoning": [], "finish": "stop", "odd": None}
    review.Run._call = watching
    try: s = try_(lambda: run(["full", "--head", head] + common, [], "full25"))
    finally: review.Run._call = old_call
    checkf("the record is reserved before the first call", lambda: seen, [True])
    # T2 (Terra): a run with a call of unknown cost publishes its total as a lower bound.
    review.Run._call = lambda self, *x, **k: {"text": "", "calls": [], "usage": {}, "served": "m", "provider": "p", "gen": "g", "reasoning": [], "finish": "stop", "odd": None}
    try: s = try_(lambda: run(["full", "--head", head] + common, [], "full26"))
    finally: review.Run._call = old_call
    paths = try_(lambda: publish.build(os.path.join(tmp, "out"), "full26", "x (y)", "z"))
    checkf("an unknown cost is published as such", lambda: "o custo de pelo menos uma chamada é desconhecido" in open(paths[-1], encoding="utf-8").read(), True)

    print("the arguments")
    err = io.StringIO()
    with contextlib.redirect_stderr(err):
        check("a short commit is refused", raises(lambda: review.parse(["full", "--head", head[:10]] + common + ["--out", "o", "--label", "l"])), "2")
        check("a conference with no answer is refused", raises(lambda: review.parse(["conference", "--head", fixed, "--reviewed", head] + common + ["--out", "o", "--label", "l"])), "2")
        check("a run with no ceiling is refused", raises(lambda: review.parse(["full", "--head", head] + [a if a != "4" else "1" for a in common] + ["--out", "o", "--label", "l"])), "2")
        check("a label that could leave the folder is refused", raises(lambda: review.parse(["full", "--head", head] + common + ["--out", "o", "--label", "../x"])), "2")

    print("the sandbox's rules, without running it")
    import sandbox
    check("a path relative to the tree is allowed", sandbox.rel("tests/a.test.ts"), "tests/a.test.ts")
    for bad in ("/etc/passwd", "../x", "tests/../../x", ".git/config", "node_modules/x/i.js", "a b.ts", "a;rm.ts", ""):
        check(f"the path {bad!r} is refused", raises(lambda: sandbox.rel(bad)) is not None, True)
    check("a tests/*.test.ts file runs as CI runs one file", sandbox.command("tests/a.test.ts", ["x"], "esm"), [["node", ".ort-run-one.mjs", "a.test.ts", "x"]])
    check("in a tree with no test config it is bundled like any .ts file", sandbox.command("tests/a.test.ts", [], "esm", False)[0][0], "node_modules/.bin/esbuild")
    check("a .py file runs with python3, as CI runs it", sandbox.command("scripts/test_x.py", [], "esm"), [["python3", "scripts/test_x.py"]])
    check("a .mjs file runs with node", sandbox.command("tooling/x.test.mjs", [], "esm"), [["node", "tooling/x.test.mjs"]])
    check("any other kind of file is not run", sandbox.command("run.sh", [], "esm"), None)
    out = io.BytesIO(b"  ok    the failing case is caught\n  FAIL  sums\nAssertionError: 1 != 2\nTraceback (most recent call last):\nall good\nnot ok 3 x")
    check("failure lines come from the whole output, and a passing line named 'failing' is not one",
          sandbox.fail_lines(out), (["  FAIL  sums", "AssertionError: 1 != 2", "Traceback (most recent call last):", "not ok 3 x"], 4))
    check("a long output keeps its end and says what was cut", sandbox.tail("x" * (sandbox.MAX_OUT + 5)).split("\n")[0], "[first 5 characters cut; the last 20000 follow]")
    t2 = review.Tools(trees, "the PR's code", max_runs=0)
    check("with no test runs allowed there is no run_test tool", ("run_test" in t2.table(), [d["function"]["name"] for d in t2.declarations()]), (False, ["read_file", "search", "list_dir"]))

    print("run_test, with a stand-in for the sandbox")
    calls = []
    def stand_in(tree, path, **k):
        calls.append((os.path.basename(tree), path, k))
        if k.get("report") is not None and k.get("write_files"): k["report"]["changed_tree_files"] = [w["path"] for w in k["write_files"] if w["path"] == "lib/a.ts"]
        return "$ python3 x\nexit code 1\n[exit code 1]"
    os.makedirs(os.path.join(trees, "revisado"), exist_ok=True)
    t3 = review.Tools(trees, "the current head", ("head", "base", "revisado"), 2, "/nm", stand_in)
    decl = {d["function"]["name"]: d["function"] for d in t3.declarations()}
    check("the conference with tests offers run_test on the three trees", decl["run_test"]["parameters"]["properties"]["tree"]["enum"], ["head", "base", "revisado"])
    check("its tools say paths start with head/, revisado/ or base/", "head/, revisado/ or base/" in decl["list_dir"]["description"], True)
    r1 = t3.run_test("base", "tests/a.test.ts", copy_from_other_tree=["tests/a.test.ts"])
    check("base/ copies from head/, and the node_modules folder is passed on", (calls[0][0], calls[0][2]["copy_from"].endswith("/head"), calls[0][2]["node_modules"]), ("base", True, "/nm"))
    check("a run that copied a file says it did not run the tree as it is", "it did not run base/ as it is" in r1, True)
    r2 = t3.run_test("head", "x.py", write_files=[{"path": "lib/a.ts", "content": "x"}, {"path": "probe.py", "content": "y"}])
    rec = t3.test_runs[1]
    check("the record keeps the files replaced, each file written with its SHA-256, and the exit code",
          (rec["changed_tree_files"], [w["sha256"] for w in rec["written"]], rec["exit_codes"]), (["lib/a.ts"], [review.sha256("x"), review.sha256("y")], [1, 1]))
    check("the record keeps the output the reviewer saw, with its SHA-256", rec["output_sha256"], review.sha256(rec["output"]))
    check("past the limit of runs, no test runs", (t3.run_test("head", "x.py"), len(calls)), ("error: the limit of 2 test runs of this review was reached", 2))
    check("a tree that is not one of the three is refused", review.Tools(trees, "h", ("head", "base"), 5, None, stand_in).run_test("revisado", "x.py"), "error: tree is head or base")

    if os.path.isfile(os.path.join(review.ROOT_REPO, review.FULL_REQUEST_TESTS)):
        print("a review with tests, replayed")
        review.RUNNER = stand_in
        s = run(["full", "--head", head, "--tests", "3"] + common, [{"calls": [{"name": "run_test", "args": {"tree": "head", "path": "lib/a.ts"}}], "cost": 0.01}, {"text": final_full, "cost": 0.01}], "tests1")
        req = open(os.path.join(tmp, "out/tests1-request.md")).read()
        check("the request is the one with tests, with the most runs filled in", (s["request_doc"], "no máximo 3 vezes" in req or "3 vezes" in req), (review.FULL_REQUEST_TESTS, True))
        check("the record keeps the test runs and the sandbox's SHA-256", (len(s["test_runs"]), s["sandbox_sha256"]), (1, review.sha256(open(os.path.join(HERE, "sandbox.py"), "rb").read())))
        paths = publish.build(os.path.join(tmp, "out"), "tests1", "GPT-6.1 Terra (OpenAI)", "Claude 2")
        rec = open(paths[1]).read()
        check("the record lists the run, and an annex holds the output the reviewer saw",
              ("| 1 | head/ (como ela é) | `lib/a.ts` | nenhum |" in rec, len(paths), "exit code 1" in open(paths[2]).read()), (True, 3, True))
        open(os.path.join(tmp, "answer.md"), "w").write(answer)
        s = run(["conference", "--head", fixed, "--reviewed", head, "--answer", os.path.join(tmp, "answer.md"), "--review", f"completa:{head}={rv}", "--tests", "2"] + common,
                [{"calls": [{"name": "read_file", "args": {"path": "revisado/lib/a.ts"}}], "cost": 0.01}, {"text": good, "cost": 0.01}], "tests2")
        msgs = json.load(open(os.path.join(tmp, "out/tests2-messages.json")))
        check("the conference with tests reads revisado/, the repository at the reviewed head", msgs[2]["content"].split("\n")[1], "1\texport const a = 2; // {{PR}} @@RESPOSTA@@")
        check("and its request is the conference request with tests", s["request_doc"], review.CONFERENCE_REQUEST_TESTS)
        review.RUNNER = None

    if sandbox.ready() is None:
        print("the sandbox itself (it runs only as root, on a machine set up for it)")
        probe = "import os, urllib.request\ntry:\n    urllib.request.urlopen('https://example.com', timeout=5); print('NETWORK')\nexcept Exception: print('no network')\nprint(sorted(os.environ)); print(os.getuid() != 0)\n"
        o = sandbox.run(os.path.join(trees, "head"), "probe.py", write_files=[{"path": "probe.py", "content": probe}])
        check("a test has no network, an empty environment and no root", ("no network" in o, "['HOME', 'LANG', 'PATH', 'TMPDIR']" in o, "\nTrue\n" in o), (True, True, True))
        rep = {}
        o = sandbox.run(os.path.join(trees, "head"), "fail.py", write_files=[{"path": "fail.py", "content": "print('FAIL one')\nraise SystemExit(3)\n"}], report=rep)
        check("its exit code and failure lines come back", ("exit code 3" in o, "FAIL one" in o.split("lines reporting a failure")[-1]), (True, True))
        check("the run's copy is deleted after it", (rep["work"].startswith(sandbox.WORK_ROOT + "/"), os.path.exists(rep["work"])), (True, False))
        # A node_modules tracked deeper in the tree is copied; only the root one is replaced by the installed folder.
        os.makedirs(os.path.join(trees, "head/lib/node_modules"), exist_ok=True)
        open(os.path.join(trees, "head/lib/node_modules/fx.py"), "w").write("print('tracked fixture')\n")
        o = sandbox.run(os.path.join(trees, "head"), "lib/node_modules/fx.py")
        check("a node_modules tracked below the root is copied and runs", "tracked fixture" in o, True)
    else:
        print(f"the sandbox itself: NOT RUN here ({sandbox.ready()}); these checks are not counted")
finally:
    shutil.rmtree(tmp, ignore_errors=True)

print(f"\n{checks} checks, " + ("all passing." if not failed else f"{len(failed)} failing: " + "; ".join(failed)))
sys.exit(1 if failed else 0)
