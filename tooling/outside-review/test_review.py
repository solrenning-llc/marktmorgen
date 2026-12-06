# Tests of review.py and publish.py. They call no API: every run replays canned replies (--fake), on a throwaway git
# repository. Run with `python3 tooling/outside-review/test_review.py`; tests/outside-review-tool.test.ts runs it in CI.
import builtins, contextlib, errno, hashlib, io, json, os, shutil, subprocess, sys, tempfile, threading, urllib.error, urllib.request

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


def shaped(lines):
    """A recorded stream line by line, with the fields the API sends in every event (id, model and provider, as in the
    stream's first event, object, created, choices and a choice's index and delta) filled where a test leaves them out, so a
    test is about what it names: the strict reader (#5536) fails any event without them. Every number is kept as written."""
    first, out = {}, []
    def once(pairs):
        if len({k for k, _ in pairs}) < len(pairs): raise ValueError("a key twice")
        return dict(pairs)
    for ln in lines:
        if not (isinstance(ln, (bytes, bytearray)) and ln.startswith(b"data: {")): out.append(ln); continue
        raw = []
        keep = lambda t: raw.append(t) or f"\0num{len(raw) - 1}\0"
        try: d = json.loads(ln[6:], parse_float=keep, parse_int=keep, parse_constant=keep, object_pairs_hook=once)
        except ValueError: out.append(ln); continue   # a line a test wrote out of form (not JSON, a key twice) goes as it is
        if not isinstance(d, dict): out.append(ln); continue
        if d.get("error") is None:   # an error event may come bare; its choices are filled as any other's
            for k, v in (("id", "gen-t"), ("model", "m"), ("provider", "p")):
                if k not in d: d[k] = first.get(k, v)
                first.setdefault(k, d[k])
            d.setdefault("object", "chat.completion.chunk"); d.setdefault("created", 1)
            if "choices" not in d: d["choices"] = []
        for ch in d.get("choices") if isinstance(d.get("choices"), list) else []:
            if isinstance(ch, dict): ch.setdefault("index", 0); ch.setdefault("delta", {})
        text = json.dumps(d)
        for i, t in enumerate(raw): text = text.replace(json.dumps(f"\0num{i}\0"), t)
        out.append(b"data: " + text.encode() + (b"\n\n" if ln.endswith(b"\n\n") else b"\n"))
    return out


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
    check("list_dir lists a folder, node_modules included, and a link as a link, with where it leads (#5536, Terra)", t.list_dir("head"),
          'head: entries 1-3 of 3; a line with " -> " after the name is a link, with where it leads as a JSON string (read_file and list_dir follow it, search does not)\nlib/\nlink -> "/etc"\nnode_modules/')
    check("list_dir filters by name", t.list_dir("head/lib", contains="B."), "head/lib: entries 1-1 of 1 whose name contains 'B.'\nb.ts")
    check("search finds a line in head/", t.search("const a"), '"head/lib/a.ts":1:export const a = 2; // {{PR}} @@RESPOSTA@@')
    check("search reads base/ when asked", t.search("const a", "base/"), '"base/lib/a.ts":1:export const a = 1;')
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
    check("a label already used is refused", raises(lambda: run(["full", "--head", head] + common, [], "full1")), f"{os.path.join(tmp, 'out', 'full1')}-run.json already exists: a run never writes over another run's files; use another label or folder")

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
        body = b"".join(shaped([b"data: " + json.dumps(x).encode() + b"\n\n" for x in lines])) + b"data: [DONE]\n\n"
        old = review.urllib.request.urlopen
        review.urllib.request.urlopen = lambda *x, **k: io.BytesIO(body)
        try: return r_, r_._call(), log_
        finally: review.urllib.request.urlopen = old
    # A new tool call comes whole in its id, type and name at the next index; its arguments follow under the same index, as
    # both reviewers' streams sent them when they were checked (#5536).
    tc = lambda i, id_, name, args: {"choices": [{"delta": {"tool_calls": [{**({"index": i} if i is not None else {}), **({"id": id_, "type": "function"} if id_ else {}), "function": {**({"name": name} if name else {}), "arguments": args}}]}}]}
    end_ = lambda f: {"choices": [{"delta": {}, "finish_reason": f}], "usage": {"cost": 0.01}}
    got = try_(lambda: streamed([tc(0, "call_1", "read_file", ""), tc(0, None, None, '{"path":'), tc(0, None, None, '"head/a"}'), tc(1, "call_2", "search", '{"pattern":'), tc(1, None, None, '"x"}'), end_("tool_calls")])[1])
    checkf("tool calls at indexes 0 and 1 are read whole, in order", lambda: [(c["id"], c["name"], c["args"]) for c in got["calls"]], [("call_1", "read_file", '{"path":"head/a"}'), ("call_2", "search", '{"pattern":"x"}')])
    # The strict reader (#5536): a piece that does not follow that order fails the call, and is never read some other way.
    for name_, pieces_, why_ in [
            ("a second call under the index of the first", [tc(0, "call_1", "read_file", "{}"), tc(0, "call_2", "search", "{}")], "another id or a name"),
            ("a name in pieces (#5536, Terra)", [tc(0, "call_1", "read_", "{}"), tc(0, None, "file", "")], "another id or a name"),
            ("a call that skips an index", [tc(1, "call_1", "read_file", "{}")], "out of order"),
            ("a piece of an earlier call", [tc(0, "call_1", "read_file", ""), tc(1, "call_2", "search", ""), tc(0, None, None, "{}")], "out of order"),
            ("a new call with no id", [tc(0, None, "read_file", "{}")], "its id, its type and its name"),
            ("two calls with one id", [tc(0, "call_1", "read_file", "{}"), tc(1, "call_1", "search", "{}")], "the same id")]:
        got = try_(lambda: streamed(pieces_ + [end_("tool_calls")])[1])
        checkf(f"the stream fails on {name_}", lambda: isinstance(got, str) and "does not read" in got and why_ in got, True)
    got = try_(lambda: streamed([{"id": "gen-1", "model": "m1", "provider": "p1", "choices": [{"delta": {"content": "hi"}}]}, {"id": None, "model": None, "provider": None, "choices": None, "usage": {"cost": 0.1}}])[1])
    checkf("an event with a null id, model or provider fails the call (#5536)", lambda: isinstance(got, str) and "lacks its id, model or provider" in got, True)
    r_ = review.Run(types.SimpleNamespace(model="m", provider={}, max_tokens=10, budget=1.0, mode="full", max_turns=3), "q", t, io.StringIO())
    old = review.urllib.request.urlopen
    review.urllib.request.urlopen = lambda *x, **k: io.BytesIO(b"".join(shaped([b'data: {"id": "gen-3", "model": "m3", "provider": "p3", "choices": [{"delta": {"content": "hi"}}]}\n\n', b'data: {"usage": {"prompt_tokens": 1, "cost": null}}\n\n'])))
    try: err_ = try_(lambda: raises(lambda: r_.call(1)))
    finally: review.urllib.request.urlopen = old
    checkf("a reply whose cost is null stops the run, after its call is recorded", lambda: ("cost of this call is unknown" in (err_ or ""), r_.gens, r_.served, r_.provider, "gen-3" in r_.log.getvalue()), (True, ["gen-3"], "m3", "p3", True))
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
    checkf("search finds nothing in .git, and finds node_modules", lambda: sorted(json.loads(l.rsplit(":", 2)[0]) for l in t.search("const a").split("\n")), ["head/lib/a.ts", "head/node_modules/x/i.js"])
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
    # Changed in #5521 (A2, Terra): such a reply may have been billed, so it is not sent again; the run stops, cost incomplete.
    checkf("a reply with no data at all stops the run, its cost incomplete", lambda: (s["ended"], s["cost_complete"], "no generation data" in (s["failure"] or "")), ("failed", False, True))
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
        def __init__(self, items): self.items = shaped(items)
        def __enter__(self): return self
        def __exit__(self, *x): return False
        def __iter__(self):
            for it in self.items:
                if isinstance(it, BaseException): raise it
                yield it
    line_ = lambda d: b"data: " + json.dumps(d).encode() + b"\n"
    def over_network(responses, fn, max_turns=3):
        a_ = types.SimpleNamespace(model="m", provider={}, max_tokens=10, budget=1.0, mode="full", max_turns=max_turns)
        r_ = review.Run(a_, "q", t, io.StringIO())
        old_open = review.urllib.request.urlopen
        def opener(*x, **k):
            nxt = responses.pop(0)
            if isinstance(nxt, BaseException): raise nxt
            return Resp(nxt)
        review.urllib.request.urlopen = opener
        try: return r_, try_(lambda: fn(r_))
        finally: review.urllib.request.urlopen = old_open
    paid = [line_({"id": "gen-cut", "model": "m", "provider": "p", "choices": [{"delta": {"content": "half"}}]}),
            line_({"usage": {"prompt_tokens": 5, "completion_tokens": 3, "cost": 0.05}})]
    good_stream = [line_({"id": "gen-ok", "model": "m", "provider": "p", "choices": [{"delta": {"content": "done"}, "finish_reason": "stop"}]}),
            line_({"usage": {"cost": 0.01}}), b"data: [DONE]\n"]
    # T1 (Terra): a stream that breaks after a paid generation is counted, and never sent again blindly.
    # Since #5522 (A1, Terra), the run stops there, even when the cost came: the request is never sent again.
    r_, got = over_network([paid + [ConnectionResetError("reset")], good_stream], lambda r: raises(lambda: r.call(1)))
    checkf("a stream cut after a paid generation keeps its id and cost, and is not sent again", lambda: (r_.gens, round(r_.tot["cost"], 4), "not sent again" in got, r_.cost_unknown), (["gen-cut"], 0.05, True, False))
    r_, got = over_network([[paid[0], ConnectionResetError("reset")], good_stream], lambda r: raises(lambda: r.call(1)))
    checkf("a stream cut after a generation with no cost stops the run, its cost unknown", lambda: ("cost of this call is unknown" in got, r_.gens, r_.cost_unknown), (True, ["gen-cut"], True))
    # T3 (Terra): a stream with neither its end mark nor an end reason was cut, not finished.
    r_, got = over_network([paid, good_stream], lambda r: raises(lambda: r.call(1)))
    checkf("a stream that stops before its end is a cut reply, not an answer", lambda: (r_.last_text, r_.finish, r_.gens), ("", "cut", ["gen-cut"]))
    # G6 (Gemini) asked that repetitions be counted; since the PR that replaced #5521, a request is never sent again.
    refused = lambda: urllib.error.URLError(ConnectionRefusedError(111, "refused"))
    left = [refused() for _ in range(3)]
    r_, got = over_network(left, lambda r: raises(lambda: r.call(1)), max_turns=10)
    checkf("a failed request is not sent again: the run stops at the first failure", lambda: ("URLError" in (got or ""), len(left)), (True, 2))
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
    checkf("an unknown cost is published as such", lambda: "a soma pode não ter o custo de pelo menos uma chamada, que não foi lido" in open(paths[-1], encoding="utf-8").read(), True)

    print("corrections of the #5520 conferences (each check failed before its correction, except the one marked as kept behavior)")
    # A2 (Terra) and N1 (Gemini): a reply that breaks in an unexpected way, or on a permanent error, after a generation
    # began is recorded, its unknown cost said, and the failure keeps its own reason.
    r_, got = over_network([[paid[0], TypeError("odd piece")]], lambda r: raises(lambda: r.call(1)))
    checkf("an unexpected error after a generation with no cost marks the cost unknown", lambda: (r_.gens, r_.cost_unknown, "TypeError: odd piece" in got, "cost of this call is unknown" in got), (["gen-cut"], True, True, True))
    r_, got = over_network([[paid[0], line_({"error": {"code": 402, "message": "Insufficient credits"}})]], lambda r: raises(lambda: r.call(1)))
    checkf("a permanent error after a generation keeps its reason, with the unknown cost", lambda: ("Insufficient credits" in got, "402" in got, r_.cost_unknown, r_.gens), (True, True, True, ["gen-cut"]))
    # N4 (Terra): a request that broke before any data may have been billed: its cost is unknown. Since #5521 (A1, Terra)
    # it is not sent again either: the run stops.
    r_, got = over_network([[ConnectionResetError("reset")], good_stream], lambda r: raises(lambda: r.call(1)))
    checkf("a request that broke before any data stops the run, its possible cost unknown", lambda: ("may have been started" in got, r_.cost_unknown), (True, True))
    # N3 (Terra): a failed run records the end reason of its last call.
    seq = iter([{"text": "no closing lines", "calls": [], "usage": {"cost": 0.01}, "served": "m", "provider": "p", "gen": "g1", "reasoning": [], "finish": "stop", "odd": None},
                {"text": "", "calls": [{"id": "c1", "name": "list_dir", "args": "{}"}], "usage": {"cost": 0.01}, "served": "m", "provider": "p", "gen": "g2", "reasoning": [], "finish": "tool_calls", "odd": None},
                {"text": "", "calls": [], "usage": {}, "served": "m", "provider": "p", "gen": "g3", "reasoning": [], "finish": "length", "odd": None}])
    old_call = review.Run._call
    review.Run._call = lambda self, *x, **k: next(seq)
    try: s = try_(lambda: run(["full", "--head", head] + common, [], "full30"))
    finally: review.Run._call = old_call
    checkf("a failed run records the last call's end reason", lambda: (s["ended"], s["finish"]), ("failed", "length"))
    # A6 (Terra): a file left by another run is never written over, even with no record beside it.
    os.makedirs(os.path.join(tmp, "out"), exist_ok=True)
    open(os.path.join(tmp, "out/full31-request.md"), "w").write("mine")
    err_ = try_(lambda: raises(lambda: run(["full", "--head", head] + common, [{"text": final_full, "cost": 0.01}], "full31")))
    checkf("a run refuses a label whose request file is already there, and leaves it", lambda: ("full31-request.md already exists" in (err_ or ""), open(os.path.join(tmp, "out/full31-request.md")).read()), (True, "mine"))
    # N5 (Terra) and N2 (Gemini): a run that fails before its first call leaves nothing behind, and its label is free.
    bad_fake = os.path.join(tmp, "missing-fake.json")
    with contextlib.redirect_stdout(io.StringIO()):
        err_ = try_(lambda: raises(lambda: review.main(["full", "--head", head] + common + ["--out", os.path.join(tmp, "out"), "--label", "full32", "--fake", bad_fake])))
    checkf("a missing --fake file leaves no record and no trees", lambda: (err_ is not None, os.path.exists(os.path.join(tmp, "out/full32-run.json")), os.path.exists(os.path.join(tmp, "out/full32-trees"))), (True, False, False))
    old_tools = review.Tools
    review.Tools = lambda *x, **k: (_ for _ in ()).throw(RuntimeError("tools"))
    try: err_ = try_(lambda: raises(lambda: run(["full", "--head", head] + common, [], "full33")))
    finally: review.Tools = old_tools
    checkf("a failure while setting up the run gives back the label and removes its files",
           lambda: ("RuntimeError: tools" in (err_ or ""), sorted(n for n in os.listdir(os.path.join(tmp, "out")) if n.startswith("full33-") and not n.endswith("-fake.json"))), (True, []))
    # N3 (Gemini): the help names the focal review.
    help_ = io.StringIO()
    with contextlib.redirect_stdout(help_): raises(lambda: review.parse(["--help"]))
    checkf("the help names the focal review", lambda: "completa|conferencia|focal" in help_.getvalue(), True)
    # N2 (Terra): the diff says what it cannot show: a binary file as binary, bytes that are not UTF-8 with a note.
    open(os.path.join(arepo, "bin.dat"), "wb").write(b"\x00\x01\x02"); ga("add", "-A"); ga("commit", "-qm", "4"); c4 = ga("rev-parse", "HEAD")
    open(os.path.join(arepo, "bin.dat"), "wb").write(b"\x00\x01\x03"); ga("commit", "-qam", "5"); c5 = ga("rev-parse", "HEAD")
    checkf("a binary file is shown as binary", lambda: "Binary files a/bin.dat and b/bin.dat differ" in review.diff(arepo, c4, c5), True)
    checkf("a diff with bytes that are not UTF-8 says so", lambda: review.diff(arepo, c2, c3).endswith("as linhas com esse caractere não são exatas]\n"), True)
    checkf("a text file under a -diff attribute is still shown as text (kept behavior: this one passed before too)", lambda: "+two" in review.diff(arepo, c1, c2), True)
    info_ = os.path.join(arepo, ".git/info/attributes"); os.makedirs(os.path.dirname(info_), exist_ok=True)
    open(info_, "w").write("*.ts diff=custom\n")
    checkf("a repository whose own attributes file sets any is refused", lambda: "sets git attributes" in (raises(lambda: review.diff(arepo, c1, c2)) or ""), True)
    os.remove(info_)
    # A5 (Terra): run as a script, the code that runs is the one whose SHA-256 is recorded, even if the file changed
    # between Python's load and the program's own read.
    prog = os.path.join(tmp, "prog"); os.makedirs(os.path.join(prog, "tooling/outside-review")); os.makedirs(os.path.join(prog, "docs"))
    for d in (review.FULL_REQUEST, review.CONFERENCE_REQUEST, review.NOTICES): shutil.copy(os.path.join(review.ROOT_REPO, d), os.path.join(prog, d))
    copy_ = os.path.join(prog, "tooling/outside-review/review.py")
    loaded = open(review.__file__, encoding="utf-8").read()
    changed = loaded.replace('EFFORT = "high"', 'EFFORT = "probe"', 1)
    open(copy_, "w", encoding="utf-8").write(changed)   # the file changes after Python loaded `loaded`
    fake5 = os.path.join(tmp, "fake5.json"); json.dump([{"text": final_full, "cost": 0.01}], open(fake5, "w"))
    argv_ = sys.argv
    sys.argv = [copy_, "full", "--head", head] + common + ["--out", os.path.join(tmp, "out"), "--label", "full34", "--fake", fake5]
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            try: exec(compile(loaded, copy_, "exec"), {"__name__": "__main__", "__file__": copy_, "__builtins__": __builtins__})
            except SystemExit: pass
    finally: sys.argv = argv_
    rec = try_(lambda: json.load(open(os.path.join(tmp, "out/full34-run.json"))))
    checkf("the recorded SHA-256 is of the code that ran", lambda: (rec["effort"], rec["program_sha256"] == hashlib.sha256(changed.encode("utf-8")).hexdigest()), ("probe", True))

    print("corrections of the second conferences of #5520 (each check failed before its correction, except the one marked as kept behavior)")
    # A2 (Terra): a reply that brought only reasoning before a malformed piece is still seen, and its cost said unknown.
    rpieces = line_({"choices": [{"delta": {"reasoning_details": [{"type": "reasoning.text", "text": "t", "index": 0}, {"type": "reasoning.text", "text": "u", "index": [1]}]}}]})
    r_, got = over_network([[rpieces]], lambda r: raises(lambda: r.call(1)))
    checkf("reasoning that came before a malformed piece is recorded, its cost unknown", lambda: (r_.cost_unknown, "cost of this call is unknown" in (got or "")), (True, True))
    # N8 (Terra): a timeout or a server error tried again may hide a billed generation; a 429 does not.
    e502 = lambda: urllib.error.HTTPError("u", 502, "bad gateway", {}, io.BytesIO(b"x"))
    e429 = lambda: urllib.error.HTTPError("u", 429, "slow down", {}, io.BytesIO(b"x"))
    # Since #5521 (A1, Terra), such a request is not sent again: the run stops, its cost incomplete.
    r_, got = over_network([e502(), list(good_stream)], lambda r: raises(lambda: r.call(1)))
    checkf("a server error makes the cost possibly incomplete, and stops the run", lambda: ("may have started" in got, r_.cost_unknown), (True, True))
    r_, got = over_network([e429(), list(good_stream)], lambda r: raises(lambda: r.call(1)))
    checkf("a 429 stops the run, and leaves the cost complete", lambda: ("HTTP 429" in (got or ""), r_.cost_unknown), (True, False))
    # N9 (Terra): a repository attributes file with only comments and blank lines sets nothing, and is not refused.
    open(info_, "w").write("# nothing set here\n\n")
    checkf("an attributes file with only comments is not refused", lambda: "+two" in review.diff(arepo, c1, c2), True)
    os.remove(info_)
    # N6 (Terra): a folder another run makes at the same moment is kept, even if this run is interrupted right then.
    race2 = os.path.join(tmp, "race2")
    real_mkdir = os.mkdir
    def interrupted_mkdir(path, *a, **k):
        if path == os.path.join(race2, "head"):
            subprocess.run(["mkdir", "-p", path], check=True); open(os.path.join(path, "theirs.txt"), "w").write("theirs")
            raise KeyboardInterrupt()
        return real_mkdir(path, *a, **k)
    os.mkdir = interrupted_mkdir
    try: try_(lambda: review.make_trees(repo, head, base, race2))
    finally: os.mkdir = real_mkdir
    checkf("an interruption while another run makes the folder leaves its folder", lambda: os.path.exists(os.path.join(race2, "head/theirs.txt")), True)
    # A21 (Terra): an interruption before the first request leaves nothing; one after it is recorded, then raised again.
    old_loop = review.Run.loop
    review.Run.loop = lambda self, *x: (_ for _ in ()).throw(KeyboardInterrupt())
    try: got = try_(lambda: run(["full", "--head", head] + common, [], "full40"))
    finally: review.Run.loop = old_loop
    checkf("an interruption before the first request gives back the label and leaves no file",
           lambda: (got.startswith("raised KeyboardInterrupt"), sorted(n for n in os.listdir(os.path.join(tmp, "out")) if n.startswith("full40-") and not n.endswith("-fake.json"))), (True, []))
    seq = iter([{"text": "", "calls": [{"id": "c1", "name": "list_dir", "args": "{}"}], "usage": {"cost": 0.01}, "served": "m", "provider": "p", "gen": "g1", "reasoning": [], "finish": "tool_calls", "odd": None}])
    def calls_then_stop(self, *x, **k):
        try: return next(seq)
        except StopIteration: raise KeyboardInterrupt()
    old_call = review.Run._call
    review.Run._call = calls_then_stop
    try: got = try_(lambda: run(["full", "--head", head] + common, [], "full41"))
    finally: review.Run._call = old_call
    rec = rec41 = try_(lambda: json.load(open(os.path.join(tmp, "out/full41-run.json"))))
    checkf("an interruption after a request is recorded as a failed run, then raised again", lambda: (got.startswith("raised KeyboardInterrupt"), rec["ended"], rec["generations"], round(rec["cost"], 4)), (True, "failed", ["g1"], 0.01))
    # A5 (Terra): a file changed, after Python loaded the program, to a version that would not record the bytes it runs
    # is refused, never run.
    open(copy_, "w", encoding="utf-8").write("raise SystemExit('the other version ran')\n")
    sys.argv = [copy_, "full", "--head", head] + common + ["--out", os.path.join(tmp, "out"), "--label", "full42", "--fake", fake5]
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            got = None
            try: exec(compile(loaded, copy_, "exec"), {"__name__": "__main__", "__file__": copy_, "__builtins__": __builtins__})
            except SystemExit as e: got = str(e)
    finally: sys.argv = argv_
    checkf("a version that would not record the bytes it runs is refused", lambda: "changed after Python loaded it" in (got or ""), True)

    print("corrections of the #5521 reviews (each check failed before its correction, except the one marked as kept behavior)")
    # A1 (Terra): a request that may have been billed with its cost unread is never sent again, so a run makes at most
    # one call of unknown cost, whatever the turns; only a request that surely never left is tried again.
    sent = []
    def counting(responses):
        def opener(*x, **k):
            sent.append(1); nxt = responses.pop(0)
            if isinstance(nxt, BaseException): raise nxt
            return Resp(nxt)
        return opener
    old_open = review.urllib.request.urlopen
    review.urllib.request.urlopen = counting([e502() for _ in range(30)])
    def live():
        with contextlib.redirect_stdout(io.StringIO()):
            return review.main(["full", "--head", head] + common + ["--out", os.path.join(tmp, "out"), "--label", "full50"])
    try: s = try_(live)
    finally: review.urllib.request.urlopen = old_open
    s = try_(lambda: json.load(open(os.path.join(tmp, "out/full50-run.json"))))
    checkf("server errors in every turn send one request, and the run stops with its cost incomplete", lambda: (len(sent), s["ended"], s["cost_complete"]), (1, "failed", False))
    # A2 (Terra): a stream with only its end mark may have been billed: its cost is unknown, and it is not sent again.
    r_, got = over_network([[b"data: [DONE]\n"], list(good_stream)], lambda r: raises(lambda: r.call(1)))
    checkf("a stream with no generation data marks the cost unknown and is not sent again", lambda: ("ended with no end reason" in (got or ""), "cost of this call is unknown" in (got or ""), r_.cost_unknown), (True, True, True))
    # A2 (Terra) and A8 (Gemini): an interruption records what came, with its cost or its cost unknown, then goes on.
    r_, got = over_network([[paid[0], KeyboardInterrupt()]], lambda r: r.call(1))
    checkf("an interruption after a generation with no cost keeps its id and marks the cost unknown", lambda: (got.startswith("raised KeyboardInterrupt"), r_.gens, r_.cost_unknown, r_.finish), (True, ["gen-cut"], True, "cut"))
    r_, got = over_network([paid + [KeyboardInterrupt()]], lambda r: r.call(1))
    checkf("an interruption after a paid generation keeps its id and its cost", lambda: (got.startswith("raised KeyboardInterrupt"), r_.gens, round(r_.tot["cost"], 4), r_.cost_unknown), (True, ["gen-cut"], 0.05, False))
    def before_data(r):
        r.finish = "tool_calls"   # the previous call's end reason
        return r.call(2)
    r_, got = over_network([KeyboardInterrupt()], before_data)
    checkf("an interruption before any data marks the cost unknown and the end reason as none", lambda: (got.startswith("raised KeyboardInterrupt"), r_.cost_unknown, r_.finish), (True, True, None))
    checkf("an interrupted run records an incomplete cost and no stale end reason", lambda: (rec41["cost_complete"], rec41["finish"]), (False, None))
    # A10 (Gemini): an unexpected error in a reply accepted by the server, before any data, marks the cost unknown.
    r_, got = over_network([[line_({"choices": [123]})]], lambda r: raises(lambda: r.call(1)))
    checkf("a choice that is not an object fails the call, its cost unknown (#5536)", lambda: ("a choice is not an object" in (got or ""), r_.cost_unknown), (True, True))
    r_, got = over_network([[line_({"error": {"code": 402, "message": "Insufficient credits"}})]], lambda r: raises(lambda: r.call(1)))
    checkf("a permanent error before any data leaves the cost complete (kept behavior: this one passed before too)", lambda: ("Insufficient credits" in (got or ""), r_.cost_unknown), (True, False))
    # A3 (Terra): a replacement object (git replace) is never followed: the diff and the copy are of the commits named.
    ga("replace", c2, c3)
    checkf("the diff ignores git replace", lambda: ("+two\n" in review.diff(arepo, c1, c2), "\ufffd" in review.diff(arepo, c1, c2)), (True, False))
    rt = os.path.join(tmp, "trees-replace")
    try_(lambda: review.make_trees(arepo, c2, c1, rt))
    checkf("the copy ignores git replace", lambda: open(os.path.join(rt, "head/a.ts"), "rb").read(), b"two\n")
    ga("replace", "-d", c2)
    # A4 (Terra): a setting of the repository cannot hide a submodule change from the diff.
    ga("update-index", "--add", "--cacheinfo", f"160000,{c1},sub"); open(os.path.join(arepo, "a.ts"), "w").write("six\n")
    ga("add", "a.ts"); ga("commit", "-qm", "6"); c6 = ga("rev-parse", "HEAD")
    ga("update-index", "--cacheinfo", f"160000,{c2},sub"); open(os.path.join(arepo, "a.ts"), "w").write("seven\n")
    ga("add", "a.ts"); ga("commit", "-qm", "7"); c7 = ga("rev-parse", "HEAD")
    ga("config", "diff.ignoreSubmodules", "all")
    checkf("a submodule change is shown whatever the repository's settings", lambda: (f"+Subproject commit {c2}" in review.diff(arepo, c6, c7), "+seven" in review.diff(arepo, c6, c7)), (True, True))
    ga("config", "--unset", "diff.ignoreSubmodules")
    # A5 (Terra): a final reply the API ended for another reason than a normal end did not end by itself.
    s = try_(lambda: run(["full", "--head", head] + common, [{"text": final_full, "cost": 0.01, "finish": "content_filter"}], "full51"))
    checkf("a final reply stopped by a content filter is recorded as stopped", lambda: (s["ended"], s["finish"]), ("stopped", "content_filter"))
    s = try_(lambda: run(cargs, [{"text": ok_conf, "cost": 0.01, "finish": "content_filter"}], "conf51"))
    checkf("and its READY does not count", lambda: (s["verdict"], s["conference"]["ready_counts"]), ("READY", False))
    # A6 (Terra) and A9 (Gemini): a program file gone during the run is recorded as changed, and the record is written.
    old_file = review.__file__
    review.__file__ = os.path.join(tmp, "gone", "review.py")
    try: s = try_(lambda: run(["full", "--head", head] + common, [{"text": final_full, "cost": 0.01}], "full52"))
    finally: review.__file__ = old_file
    checkf("a program file gone during the run is recorded as changed", lambda: (s["program_changed_during_run"], json.load(open(os.path.join(tmp, "out/full52-run.json")))["ended"]), (True, "natural"))
    # A7 (Terra): a cost is published with every decimal it has.
    s = try_(lambda: run(["full", "--head", head] + common, [{"text": final_full, "cost": 0.000049}], "full53"))
    paths = try_(lambda: publish.build(os.path.join(tmp, "out"), "full53", "x (y)", "z"))
    checkf("a cost of US$ 0.000049 is published as such", lambda: "| Custo | US$ 0.000049 |" in open(paths[-1], encoding="utf-8").read(), True)

    print("corrections of the #5521 conferences (each check failed before its correction)")
    # A1 (Terra, still open after the first round): every request sent is a turn, a request sent again included, so the
    # turn ceiling bounds the requests; a request is sent again only while a turn is left after it for the notice.
    def live_run(responses, label):
        sent.clear()
        old_open = review.urllib.request.urlopen
        review.urllib.request.urlopen = counting(responses)
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                try_(lambda: review.main(["full", "--head", head] + common + ["--out", os.path.join(tmp, "out"), "--label", label]))
        finally: review.urllib.request.urlopen = old_open
        return try_(lambda: json.load(open(os.path.join(tmp, f"out/{label}-run.json"))))
    s = live_run([e429() for _ in range(30)], "full60")
    checkf("a 429 in every turn sends no more requests than the turn ceiling, and stops with the cost complete",
           lambda: (len(sent) < 4, s["turns"] == len(sent), s["ended"], "HTTP 429" in s["failure"], s["cost_complete"]), (True, True, "failed", True, True))
    final_stream = [line_({"id": "gen-f", "model": "m", "provider": "p", "choices": [{"delta": {"content": final_full}, "finish_reason": "stop"}]}),
                    line_({"usage": {"cost": 0.01}}), b"data: [DONE]\n"]
    s = live_run([e429(), final_stream], "full61")
    checkf("a 429 is never sent again: one request, one turn, the cost complete", lambda: (len(sent), s["turns"], s["ended"], s["cost_complete"]), (1, 1, "failed", True))
    # N2 (Terra): a redirect is never followed, so a request already sent never comes back as an error of another
    # connection that would be taken for one never sent.
    import http.server, threading
    hits = []
    class Redirecting(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            hits.append(self.path); self.rfile.read(int(self.headers.get("Content-Length") or 0))
            self.send_response(302); self.send_header("Location", f"http://127.0.0.1:{self.server.server_port}/second"); self.send_header("Content-Length", "0"); self.end_headers()
        do_GET = do_POST
        def log_message(self, *x): pass
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Redirecting)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    def post_once():
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), review.NoRedirect)
        try: opener.open(urllib.request.Request(f"http://127.0.0.1:{srv.server_port}/first", data=b"{}"), timeout=10)
        except urllib.error.HTTPError as e: return e.code
    checkf("a redirect is not followed: the 302 is the answer, and the second address is never asked", lambda: (post_once(), hits), (302, ["/first"]))
    srv.shutdown(); srv.server_close()
    # (The program run as a script, above, installed its own copy of the opener: the check is on what is installed.)
    checkf("the program's requests go through an opener that follows no redirect",
           lambda: [type(h).__name__ for h in review.urllib.request._opener.handlers if isinstance(h, urllib.request.HTTPRedirectHandler)], ["NoRedirect"])
    e302 = lambda: urllib.error.HTTPError("u", 302, "found", {}, io.BytesIO(b"x"))
    r_, got = over_network([e302(), list(good_stream)], lambda r: raises(lambda: r.call(1)))
    checkf("a redirect answer stops the run, its cost possibly incomplete", lambda: ("may have started" in (got or ""), r_.cost_unknown), (True, True))

    print("corrections of the second conferences of #5521 (each check failed before its correction)")
    # A15 (N7, Terra): there is no wait before a request is sent again, since none is: an interruption right after a
    # 429 records the one turn sent.
    old_sleep = review.time.sleep
    review.time.sleep = lambda *x: (_ for _ in ()).throw(KeyboardInterrupt())
    try: s = live_run([e429(), final_stream], "full70")
    finally: review.time.sleep = old_sleep
    checkf("after a 429, the record counts the one request sent", lambda: (len(sent), s["turns"]), (1, 1))
    # A16 (N8, Terra): an answer whose body cannot be read still leaves its cost possibly incomplete.
    class BrokenBody(io.BytesIO):
        def __init__(self, exc): super().__init__(b""); self.exc = exc
        def read(self, *x): raise self.exc
    e302_broken = lambda exc: urllib.error.HTTPError("u", 302, "found", {}, BrokenBody(exc))
    r_, got = over_network([e302_broken(ConnectionResetError("reset")), list(good_stream)], lambda r: raises(lambda: r.call(1)))
    checkf("a redirect whose body breaks stops the run with its cost possibly incomplete", lambda: ("HTTP 302" in (got or ""), r_.cost_unknown), (True, True))
    def interrupted_read(r):
        r.finish = "tool_calls"
        return r.call(2)
    r_, got = over_network([e302_broken(KeyboardInterrupt())], interrupted_read)
    checkf("an interruption while its body is read leaves the cost possibly incomplete, and no stale end reason", lambda: (got.startswith("raised KeyboardInterrupt"), r_.cost_unknown, r_.finish), (True, True, None))

    print("corrections of the #5522 reviews (each check failed before its correction, except the one marked as kept behavior)")
    # A1 (Terra): a stream that broke after its cost came stops the run: the request is never sent again.
    s = live_run([paid + [ConnectionResetError("reset")], final_stream], "full80")
    checkf("a run whose stream broke after a paid generation sends no other request", lambda: (len(sent), s["ended"], round(s["cost"], 4), s["cost_complete"]), (1, "failed", 0.05, True))
    # A2 (Terra): a file name that is not UTF-8 never stops the run's record.
    repo8 = os.path.join(tmp, "repo8"); os.makedirs(repo8)
    g8 = lambda *a: subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", *a], cwd=repo8, check=True, capture_output=True).stdout.strip()
    g8("init", "-q"); open(os.path.join(repo8, "a.txt"), "w").write("a\n"); g8("add", "-A"); g8("commit", "-qm", "0"); b8 = g8("rev-parse", "HEAD").decode()
    open(os.path.join(repo8.encode(), b"x\xff.txt"), "w").write("x\n"); g8("add", "-A"); g8("commit", "-qm", "1"); c8 = g8("rev-parse", "HEAD").decode()
    s = try_(lambda: run(["full", "--git", repo8, "--pr", "5600", "--head", c8, "--base", b8] + common[6:],
                         [{"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": 0.01}, {"text": final_full, "cost": 0.01}], "full81"))
    # Since the conferences of #5522 (N9, Terra), the name stays a lone surrogate, escaped by the JSON only.
    checkf("a file name that is not UTF-8 is listed, and the run is recorded", lambda: (s["ended"], "x\udcff.txt" in json.load(open(os.path.join(tmp, "out/full81-messages.json")))[2]["content"]), ("natural", True))
    # A3 (Terra): a file with more than 50 matching lines says so, and where to go on.
    open(os.path.join(trees, "head/lib/many.ts"), "w").write("hit\n" * 60)
    # Since the conferences of #5522 (A3, N7 and N8, Terra; N1, Gemini), there is no count per file: every match is returned.
    checkf("a file with more than 50 matches returns all of them", lambda: len(t.search("hit", "head/lib/many.ts").split("\n")), 60)
    os.remove(os.path.join(trees, "head/lib/many.ts"))
    # A4 (Terra): an interrupted reply keeps its partial text in the log, marked as dropped.
    r_, got = over_network([[paid[0], KeyboardInterrupt()]], lambda r: r.call(1))
    checkf("the partial text of an interrupted reply is kept in the log, as dropped", lambda: ('"dropped": {"text": "half"' in r_.log.getvalue(), r_.last_text), (True, ""))
    # A5 (Terra): a comment file already there is never written over.
    s = try_(lambda: run(["full", "--head", head] + common, [{"text": final_full, "cost": 0.01}], "full82"))
    open(os.path.join(tmp, "out/full82-comment-1.md"), "w").write("mine")
    err_ = try_(lambda: publish.build(os.path.join(tmp, "out"), "full82", "x (y)", "z"))
    checkf("a comment file already there is refused, and kept", lambda: ("FileExistsError" in str(err_), open(os.path.join(tmp, "out/full82-comment-1.md")).read()), (True, "mine"))
    # A6 (Terra): a key in the environment is never sent: the request carries only the placeholder.
    seen_req = []
    def capturing(*x, **k):
        seen_req.append(x[0]); return Resp(list(final_stream))
    old_open = review.urllib.request.urlopen; review.urllib.request.urlopen = capturing
    os.environ["OPENROUTER_API_KEY"] = "sk-or-test-secret"
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            try_(lambda: review.main(["full", "--head", head] + common + ["--out", os.path.join(tmp, "out"), "--label", "full83"]))
    finally: review.urllib.request.urlopen = old_open; del os.environ["OPENROUTER_API_KEY"]
    checkf("a key in the environment is never sent (kept behavior: this one passed before too)",
           lambda: (seen_req[0].get_header("Authorization"), any("sk-or-test-secret" in str(v) for v in seen_req[0].header_items()), b"sk-or-test-secret" in seen_req[0].data), ("Bearer placeholder", False, False))
    # A7 (Gemini): a log that cannot be written records the call once, with its answer and its cost.
    class BadLog(io.StringIO):
        def write(self, *x): raise OSError(28, "No space left on device")
    def bad_log(r):
        r.log = BadLog(); return raises(lambda: r.call(1))
    r_, got = over_network([list(good_stream)], bad_log)
    checkf("a log that cannot be written records the call once, with its answer and cost", lambda: (r_.gens, r_.last_text, round(r_.tot["cost"], 4), r_.cost_unknown), (["gen-ok"], "done", 0.01, False))
    # A8 (Gemini): a 429 in the stream, before any data, refuses the request: the cost stays complete.
    r_, got = over_network([[line_({"error": {"code": 429, "message": "Rate limited"}})]], lambda r: raises(lambda: r.call(1)))
    checkf("a 429 in the stream leaves the cost complete", lambda: ("Rate limited" in (got or ""), r_.cost_unknown), (True, False))
    # A9 (Gemini): "error": null is no error.
    _, got = over_network([[line_({"error": None, "id": "gen-n", "model": "m", "provider": "p", "choices": [{"delta": {"content": "ok"}, "finish_reason": "stop"}]}),
                            line_({"usage": {"cost": 0.01}}), b"data: [DONE]\n"]], lambda r: r.call(1))
    checkf("a stream line with error: null is read as data", lambda: got["text"], "ok")
    # A10 (Gemini): a table cell never holds a line break, CR included.
    checkf("a table cell holds no carriage return", lambda: publish.cell("a\r\nb\rc|d"), "a b c\\|d")
    # A11 (Gemini): the text of the concluding reply sent with no tools is kept, even when its cost is unknown.
    seq = iter([{"text": "", "calls": [{"id": f"c{i}", "name": "list_dir", "args": "{}"}], "usage": {"cost": 0.01}, "served": "m", "provider": "p", "gen": f"g{i}", "reasoning": [], "finish": "tool_calls", "odd": None} for i in range(4)]
               + [{"text": "the concluding words", "calls": [{"id": "c9", "name": "list_dir", "args": "{}"}], "usage": {"cost": None}, "served": "m", "provider": "p", "gen": "g9", "reasoning": [], "finish": "stop", "odd": None}])
    old_call = review.Run._call
    review.Run._call = lambda self, *x, **k: next(seq)
    try: s = try_(lambda: run(["full", "--head", head] + common, [], "full84"))
    finally: review.Run._call = old_call
    checkf("the concluding reply's text is kept when its cost is unknown", lambda: (s["ended"], open(os.path.join(tmp, "out/full84-answer.md")).read()), ("failed", "the concluding words"))
    # A12 (Gemini): a path with no wildcard that does not exist is an error, not "no matches".
    checkf("a search in a file that does not exist says so", lambda: t.search("x", "head/lib/nonexistent.ts"), "error: nothing exists at head/lib/nonexistent.ts (check the path with list_dir)")

    print("corrections of the first conferences of #5522 (each check failed before its correction, except the one marked as kept behavior)")
    # A3 and N7 (Terra): a file name holding ":" is read whole, in the rows and in the list of matches not shown.
    os.makedirs(os.path.join(trees, "head/colon"))
    open(os.path.join(trees, "head/colon/a:one"), "w").write("hit\n" * 3); open(os.path.join(trees, "head/colon/a:two"), "w").write("hit\n" * 3)
    got = try_(lambda: t.search("hit", "head/colon/"))
    # Kept behavior: this check passed also before the correction, whose rows were read whole; the list of matches not
    # shown, where the colon was misread, is gone (second conferences of #5522).
    checkf("a name holding a colon is read whole", lambda: sorted(got.split("\n")), sorted(f'"head/colon/a:{w}":{i}:hit' for w in ("one", "two") for i in (1, 2, 3)))
    shutil.rmtree(os.path.join(trees, "head/colon"))
    # N8 (Terra) and N1 (Gemini): a search result is never above the size limit.
    os.makedirs(os.path.join(trees, "head/many"))
    for i in range(300): open(os.path.join(trees, f"head/many/f{i:03}.ts"), "w").write("hit\n" * 60)
    checkf("a search over many files stays under the size limit", lambda: len(t.search("hit", "head/many/")) <= review.MAX_TOOL_CHARS, True)
    shutil.rmtree(os.path.join(trees, "head/many"))
    # A4 (Terra): a dropped tool call keeps its id.
    tcall = line_({"id": "gen-tc", "model": "m", "provider": "p", "choices": [{"delta": {"tool_calls": [{"index": 0, "id": "call_abc", "type": "function", "function": {"name": "list_dir", "arguments": "{"}}]}}]})
    r_, got = over_network([[tcall, KeyboardInterrupt()]], lambda r: r.call(1))
    checkf("a dropped tool call keeps its id in the log", lambda: '"call_abc"' in r_.log.getvalue(), True)
    # N9 (Terra): a name that is not UTF-8 and the name written with its escape are two files, each read as itself.
    root9 = os.path.join(tmp, "trees9"); os.makedirs(os.path.join(root9, "head")); os.makedirs(os.path.join(root9, "base"))
    open(os.path.join(root9.encode(), b"head/x\xff.txt"), "w").write("bytes\n"); open(os.path.join(root9, "head/x\\udcff.txt"), "w").write("literal\n")
    r9 = review.Run(types.SimpleNamespace(model="m", provider={}, max_tokens=10, budget=1.0, mode="full", max_turns=3), "q", review.Tools(root9, "x"), io.StringIO())
    def via_run(name, args):
        # Through the run, as the reviewer sees it: the tool result and the reviewer's arguments both cross JSON.
        r9.answer_calls({"text": "", "reasoning": [], "calls": [{"id": "c", "name": name, "args": json.dumps(args)}]})
        return json.loads(json.dumps(r9.messages[-1]["content"]))
    names9 = try_(lambda: via_run("list_dir", {"path": "head"}).split("\n")[1:])
    checkf("the two names are listed apart, and each, sent back, opens its own file",
           lambda: (len(set(names9)), sorted(via_run("read_file", {"path": "head/" + n}).split("\n")[1] for n in names9)), (2, ["1\tbytes", "1\tliteral"]))
    # N10 (Terra) and N2 (Gemini): a publication with a destination taken creates nothing.
    s = try_(lambda: run(["full", "--head", head] + common, [{"text": final_full, "cost": 0.01}], "full85"))
    open(os.path.join(tmp, "out/full85-comment-2.md"), "w").write("mine")
    err_ = try_(lambda: publish.build(os.path.join(tmp, "out"), "full85", "x (y)", "z"))
    checkf("a publication whose second file is taken creates no first file", lambda: (os.path.exists(os.path.join(tmp, "out/full85-comment-1.md")), open(os.path.join(tmp, "out/full85-comment-2.md")).read()), (False, "mine"))
    # N11 (Terra): an answer holding a lone surrogate is written, with the surrogate replaced.
    s = try_(lambda: run(["full", "--head", head] + common, [{"text": "x\udcff\n" + final_full, "cost": 0.01}], "full86"))
    checkf("an answer with a lone surrogate is recorded and written", lambda: (s["ended"], open(os.path.join(tmp, "out/full86-answer.md"), encoding="utf-8").read().startswith("x\ufffd\n")), ("natural", True))
    # N3 (Gemini): a cost counted before the log failed stays known.
    def bad_log_cut(r):
        r.log = BadLog(); return raises(lambda: r.call(1))
    r_, got = over_network([paid + [ConnectionResetError("reset")]], bad_log_cut)
    checkf("a cut reply whose cost was counted before the log failed keeps the cost complete", lambda: (round(r_.tot["cost"], 4), r_.cost_unknown), (0.05, False))

    print("corrections of the second conferences of #5522 (each check failed on the code before it, except the two marked as kept behavior)")
    # N23 (Terra): a search takes no more memory than the result it shows: 600,000 matching lines under 100 MB.
    child = ("import os, resource, sys; sys.path.insert(0, sys.argv[1]); import review; "
             "resource.setrlimit(resource.RLIMIT_AS, (100_000_000, 100_000_000)); "
             "r = review.Tools(sys.argv[2], 'x').search('hit', 'head/big.txt'); print(len(r) <= review.MAX_TOOL_CHARS, r.endswith('to see them.]'))")
    open(os.path.join(trees, "head/big.txt"), "w").write("hit\n" * 600_000)
    got = try_(lambda: subprocess.run([sys.executable, "-I", "-c", child, os.path.dirname(os.path.abspath(review.__file__)), trees],
                                      capture_output=True, text=True, timeout=300))
    checkf("a search of 600,000 matching lines runs in 100 MB, and is cut at the size limit",
           lambda: (got.returncode, got.stdout.strip()) if not isinstance(got, str) else got, (0, "True True"))
    os.remove(os.path.join(trees, "head/big.txt"))
    # N24 (Terra) and N4 (Gemini): names that are not UTF-8 are told apart by search, and each, sent back, opens its file.
    root10 = os.path.join(tmp, "trees10"); os.makedirs(os.path.join(root10, "head")); os.makedirs(os.path.join(root10, "base"))
    for raw, word in ((b"x\xfe", "fe"), (b"x\xff", "ff"), (b"x\xef\xbf\xbd", "fffd")):
        open(os.path.join(root10.encode(), b"head/" + raw), "w").write(f"needle {word}\n")
    r10 = review.Run(types.SimpleNamespace(model="m", provider={}, max_tokens=10, budget=1.0, mode="full", max_turns=3), "q", review.Tools(root10, "x"), io.StringIO())
    def via_run10(name, args):
        r10.answer_calls({"text": "", "reasoning": [], "calls": [{"id": "c", "name": name, "args": json.dumps(args)}]})
        return json.loads(json.dumps(r10.messages[-1]["content"]))
    rows10 = try_(lambda: via_run10("search", {"pattern": "needle"}).split("\n"))
    checkf("search tells names that are not UTF-8 apart, and each, sent back, opens its own file",
           lambda: sorted((row.rsplit(":", 2)[2], via_run10("read_file", {"path": json.loads(row.rsplit(":", 2)[0])}).split("\n")[1]) for row in rows10),
           [("needle fe", "1\tneedle fe"), ("needle ff", "1\tneedle ff"), ("needle fffd", "1\tneedle fffd")])
    # N25 (Terra) and N5 (Gemini): a lone CR stays in its line, and the next file's name is read whole.
    Tools10 = review.Tools(root10, "x")
    open(os.path.join(root10, "head/a.txt"), "wb").write(b"before\rneedle after\n"); open(os.path.join(root10, "head/b.txt"), "wb").write(b"needle2\nneedle3\n")
    checkf("a lone CR stays in its matching line, and the next file is read whole",
           lambda: Tools10.search("needle", "head/[ab].txt").split("\n"), ['"head/a.txt":1:before\rneedle after', '"head/b.txt":1:needle2', '"head/b.txt":2:needle3'])
    # Kept behavior: a file name holding a line break is read whole (the NUL of -z ends it).
    open(os.path.join(root10, "head/l\nb.txt"), "w").write("lb needle\n")
    checkf("a file name holding a line break is read whole", lambda: Tools10.search("lb needle", "head/"), '"head/l\\nb.txt":1:lb needle')
    # Every byte before the LF is shown, the CR of a CRLF line end included (corrections of the second conferences of #5524).
    open(os.path.join(root10, "head/c.txt"), "wb").write(b"crlf needle\r\n")
    checkf("a CRLF line is shown with its CR, as every byte before the LF", lambda: Tools10.search("needle", "head/c.txt"), '"head/c.txt":1:crlf needle\r')
    # A search stopped by its time limit says so (the timer is made to fire at once).
    real_timer = threading.Timer
    class AtOnce:
        def __init__(s, secs, fn): s.fn = fn
        def start(s): s.fn()
        def cancel(s): pass
    threading.Timer = AtOnce   # the module review uses
    # A pattern that matches nothing: whenever git grep is stopped, there is no matching line, so the answer is one.
    try: got = try_(lambda: Tools10.search("no-such-text-anywhere", "head/"))
    finally: threading.Timer = real_timer
    checkf("a search stopped by its time limit says so", lambda: got, "error: the search took more than 120 seconds; narrow the pattern or the path_glob")
    # N26 (Terra): no destination is ever removed. A comment file that takes the second name after the check keeps the
    # first, which the error names; a write that fails creates no destination and leaves no work folder.
    s = try_(lambda: run(["full", "--head", head] + common, [{"text": final_full, "cost": 0.01}], "full87"))
    real_link = publish.os.link
    def racing_link(src, dst):
        if dst.endswith("full87-comment-2.md"): open(dst, "w").write("theirs")
        if dst.endswith("full87-comment-1.md"):
            real_link(src, dst); os.remove(dst); open(dst, "w").write("replaced"); return
        return real_link(src, dst)
    publish.os.link = racing_link
    try: err_ = try_(lambda: publish.build(os.path.join(tmp, "out"), "full87", "x (y)", "z"))
    finally: publish.os.link = real_link
    checkf("a comment file replaced while publishing is never removed, and the error names the first",
           lambda: (open(os.path.join(tmp, "out/full87-comment-1.md")).read(), open(os.path.join(tmp, "out/full87-comment-2.md")).read(), "full87-comment-1.md was created by this call and is kept" in err_,
                    [f for f in os.listdir(os.path.join(tmp, "out")) if "publishing" in f]), ("replaced", "theirs", True, []))
    s = try_(lambda: run(["full", "--head", head] + common, [{"text": final_full, "cost": 0.01}], "full88"))
    def full_disk(path, mode="r", *a, **k):
        if "publishing" in str(path) and path.endswith("/1"): raise OSError(28, "No space left on device")
        return builtins.open(path, mode, *a, **k)
    publish.open = full_disk
    try: err_ = try_(lambda: publish.build(os.path.join(tmp, "out"), "full88", "x (y)", "z"))
    finally: del publish.open
    checkf("a write that fails creates no comment file and leaves no work folder",
           lambda: (sorted(f for f in os.listdir(os.path.join(tmp, "out")) if f.startswith("full88-comment") or "publishing" in f), "No space left" in err_), ([], True))

    print("corrections of the #5523 reviews (each check failed on the code before it, except the one marked as kept behavior)")
    ready_full = "1. READY\nVEREDITO: READY\nACHADOS: 0\nPREEXISTENTES: 0"
    # Terra 1 and Gemini 3: a trees folder that is already there is refused, mixed into by nothing and never removed,
    # also when another process makes it after the run's check.
    keep2 = os.path.join(tmp, "keep2"); os.makedirs(keep2); open(os.path.join(keep2, "mine.txt"), "w").write("mine")
    err_ = try_(lambda: raises(lambda: review.make_trees(repo, head, base, keep2)))
    checkf("make_trees refuses a folder already there, even with no head/ in it, and writes nothing in it",
           lambda: (err_ is not None, sorted(os.listdir(keep2))), (True, ["mine.txt"]))
    real_make = review.make_trees
    def late_folder(repo_, h, b, dest, reviewed=None):
        os.makedirs(dest); open(os.path.join(dest, "notes.txt"), "w").write("theirs"); return real_make(repo_, h, b, dest, reviewed)
    review.make_trees = late_folder
    try: err_ = try_(lambda: run(["full", "--head", head] + common, [{"text": final_full, "cost": 0.01}], "full89"))
    finally: review.make_trees = real_make
    checkf("a trees folder made by another process after the check is left whole",
           lambda: open(os.path.join(tmp, "out/full89-trees/notes.txt")).read(), "theirs")
    # Terra 2: a reply the API ended for an abnormal reason ends the run, even when it would be asked again for its form.
    s = try_(lambda: run(["full", "--head", head] + common, [{"text": "1. The defect in lib/a.ts is", "finish": "content_filter", "cost": 0.01},
                                                             {"text": ready_full, "cost": 0.01}], "full90"))
    checkf("a filtered reply ends the run as stopped, and a later READY is never asked for",
           lambda: (s["ended"], s["turns"], s["verdict"], s["finish"]), ("stopped", 1, None, "content_filter"))
    s = try_(lambda: run(["full", "--head", head] + common, [{"text": "", "finish": "content_filter", "cost": 0.01},
                                                             {"text": ready_full, "cost": 0.01}], "full91"))
    checkf("an empty filtered reply also ends the run as stopped", lambda: (s["ended"], s["turns"]), ("stopped", 1))
    # Terra 3: an answer file put there by another process after the check leaves the record written, with the answer.
    real_loop = review.Run.loop
    def late_answer(self, *a):
        res = real_loop(self, *a); open(os.path.join(tmp, "out/full92-answer.md"), "w").write("theirs"); return res
    review.Run.loop = late_answer
    try: s = try_(lambda: run(["full", "--head", head] + common, [{"text": final_full, "cost": 0.01}], "full92"))
    finally: review.Run.loop = real_loop
    rec = try_(lambda: json.load(open(os.path.join(tmp, "out/full92-run.json"))))
    checkf("an answer file taken after the check leaves the record, which holds the answer and names the file",
           lambda: (rec["verdict"], rec["answer_text"], "full92-answer.md" in rec["failure"], open(os.path.join(tmp, "out/full92-answer.md")).read()),
           ("CHANGES", final_full, True, "theirs"))
    paths = try_(lambda: publish.build(os.path.join(tmp, "out"), "full92", "x (y)", "z"))
    checkf("and it is published from the record", lambda: final_full in open(paths[0]).read(), True)
    # Terra 4: a repository setting that takes small files as binary does not hide a text change in the diff.
    repo11 = os.path.join(tmp, "repo11"); os.makedirs(repo11); g11 = lambda *x: subprocess.run(["git", "-C", repo11, *x], check=True, capture_output=True, text=True).stdout.strip()
    g11("init", "-q"); open(os.path.join(repo11, "t.txt"), "w").write("a\nb\n"); g11("add", "t.txt"); g11("-c", "user.name=x", "-c", "user.email=x@x", "commit", "-qm", "1")
    c11a = g11("rev-parse", "HEAD"); open(os.path.join(repo11, "t.txt"), "w").write("a\nc\n"); g11("-c", "user.name=x", "-c", "user.email=x@x", "commit", "-qam", "2")
    c11b = g11("rev-parse", "HEAD"); g11("config", "core.bigFileThreshold", "1")
    checkf("core.bigFileThreshold in the repository does not turn a text change into Binary files",
           lambda: ("+c" in review.diff(repo11, c11a, c11b), "Binary files" in review.diff(repo11, c11a, c11b)), (True, False))
    # Terra 5: read_file reads a file a piece at a time: one line of a 2,000,000-line file in 100 MB.
    open(os.path.join(trees, "head/long.txt"), "w").write("line of text\n" * 2_000_000)
    child = ("import os, resource, sys; sys.path.insert(0, sys.argv[1]); import review; "
             "resource.setrlimit(resource.RLIMIT_AS, (100_000_000, 100_000_000)); "
             "print(review.Tools(sys.argv[2], 'x').read_file('head/long.txt', 1, 1).split(chr(10))[:2])")
    got = try_(lambda: subprocess.run([sys.executable, "-I", "-c", child, os.path.dirname(os.path.abspath(review.__file__)), trees],
                                      capture_output=True, text=True, timeout=300))
    checkf("read_file reads one line of a 2,000,000-line file in 100 MB",
           lambda: (got.returncode, got.stdout.strip()) if not isinstance(got, str) else got, (0, "['head/long.txt lines 1-1 of 2000001', '1\\tline of text']"))
    os.remove(os.path.join(trees, "head/long.txt"))
    # Gemini 4: a lone CR stays in its line in read_file, as in the diff and in search.
    open(os.path.join(trees, "head/cr.txt"), "wb").write(b"line1a\rline1b\nline2 target\n")
    checkf("read_file keeps a lone CR in its line", lambda: t.read_file("head/cr.txt").split("\n")[1:3], ["1\tline1a\rline1b", "2\tline2 target"])
    # Every byte before the LF is shown, the CR of a CRLF line end included (corrections of the second conferences of #5524).
    open(os.path.join(trees, "head/crlf.txt"), "wb").write(b"x\r\ny\r\n")
    checkf("read_file reads a CRLF line with its CR, as every byte before the LF", lambda: t.read_file("head/crlf.txt").split("\n")[1:3], ["1\tx\r", "2\ty\r"])
    os.remove(os.path.join(trees, "head/cr.txt")); os.remove(os.path.join(trees, "head/crlf.txt"))
    # Terra 6: the results of one round stay within the round's limit.
    for i in range(3): open(os.path.join(trees, f"head/r{i}.txt"), "w").write(("y" * 99 + "\n") * 590)
    r12 = review.Run(types.SimpleNamespace(model="m", provider={}, max_tokens=10, budget=1.0, mode="full", max_turns=3), "q", t, io.StringIO())
    try_(lambda: r12.answer_calls({"text": "", "reasoning": [], "calls": [{"id": f"c{i}", "name": "read_file", "args": json.dumps({"path": f"head/r{i}.txt", "end_line": 590})} for i in range(3)]}))
    res12 = [m["content"] for m in r12.messages if m["role"] == "tool"]
    checkf("the results of one round stay within its limit, and the cut one says so",
           lambda: (sum(len(x) for x in res12) <= review.MAX_ROUND_CHARS, res12[-1].endswith("ask for it again in the next round]")), (True, True))
    for i in range(3): os.remove(os.path.join(trees, f"head/r{i}.txt"))
    # Gemini 1: search is not shaped by a setting of a repository above the trees (color, column).
    up = os.path.join(tmp, "up"); os.makedirs(os.path.join(up, "trees/head")); os.makedirs(os.path.join(up, "trees/base"))
    subprocess.run(["git", "init", "-q", up], check=True)
    for k, v in (("color.ui", "always"), ("color.grep", "always"), ("grep.column", "true")): subprocess.run(["git", "-C", up, "config", k, v], check=True)
    open(os.path.join(up, "trees/head/a.ts"), "w").write("export const a = 1;\n")
    checkf("search is not shaped by the settings of a repository above the trees",
           lambda: review.Tools(os.path.join(up, "trees"), "x").search("const a"), '"head/a.ts":1:export const a = 1;')
    # Gemini 2: the search tool's description promises no list of the files not shown.
    checkf("the search tool's description promises no list of files", lambda: "lists the files" in json.dumps(t.declarations()), False)

    print("corrections of the first conferences of #5523 (each check failed on the code before it)")
    # A2 (Terra) and N3 (Gemini): a reply with no end reason is not a normal end: it ends the run, never asked again.
    s = try_(lambda: run(["full", "--head", head] + common, [{"text": "1. The defect in lib/a.ts is", "finish": None, "cost": 0.01},
                                                             {"text": ready_full, "cost": 0.01}], "full93"))
    checkf("a reply with no end reason ends the run as stopped, and a later READY is never asked for",
           lambda: (s["ended"], s["turns"], s["verdict"]), ("stopped", 1, None))
    # N8 (Terra): an empty filtered reply after an answer asked again for its form leaves that answer as the answer.
    s = try_(lambda: run(["full", "--head", head] + common, [{"text": "1. MÉDIO lib/a.ts:1 the defect", "cost": 0.01},
                                                             {"text": "", "finish": "content_filter", "cost": 0.01}], "full94"))
    checkf("an empty filtered reply keeps the answer written before it, and the run is stopped",
           lambda: (s["ended"], open(os.path.join(tmp, "out/full94-answer.md"), encoding="utf-8").read()), ("stopped", "1. MÉDIO lib/a.ts:1 the defect"))
    # N4 (Gemini): a trees folder named with a final slash is made, as before.
    slash = os.path.join(tmp, "slash-trees") + "/"
    err_ = try_(lambda: review.make_trees(repo, head, base, slash))
    checkf("make_trees makes a new folder named with a final slash", lambda: (err_, sorted(os.listdir(slash))), (None, ["base", "head"]))
    # N7 (Terra) and N1 (Gemini): read_file of 2,000,000 empty lines, all asked for, runs in 100 MB.
    open(os.path.join(trees, "head/blanks.txt"), "w").write("\n" * 2_000_000)
    child = ("import os, resource, sys; sys.path.insert(0, sys.argv[1]); import review; "
             "resource.setrlimit(resource.RLIMIT_AS, (100_000_000, 100_000_000)); "
             "r = review.Tools(sys.argv[2], 'x').read_file('head/blanks.txt', 1, 2_000_000); print(len(r) <= review.MAX_TOOL_CHARS + 200, r.split(chr(10))[0][:24])")
    got = try_(lambda: subprocess.run([sys.executable, "-I", "-c", child, os.path.dirname(os.path.abspath(review.__file__)), trees],
                                      capture_output=True, text=True, timeout=300))
    checkf("read_file of 2,000,000 empty lines, all asked for, runs in 100 MB",
           lambda: (got.returncode, got.stdout.strip()) if not isinstance(got, str) else got, (0, "True head/blanks.txt lines 1-"))
    os.remove(os.path.join(trees, "head/blanks.txt"))
    # A6 (Terra) and N2 (Gemini): the round's results stay within its limit, refusals included, and no tool runs once
    # the round is cut.
    for i in range(7): open(os.path.join(trees, f"head/q{i}.txt"), "w").write(("y" * 99 + "\n") * 590)
    r13 = review.Run(types.SimpleNamespace(model="m", provider={}, max_tokens=10, budget=1.0, mode="full", max_turns=3), "q", t, io.StringIO())
    ran = []
    real_read = r13.table["read_file"]
    r13.table["read_file"] = lambda **k: (ran.append(k["path"]), real_read(**k))[1]
    try_(lambda: r13.answer_calls({"text": "", "reasoning": [], "calls": [{"id": f"c{i}", "name": "read_file", "args": json.dumps({"path": f"head/q{i}.txt", "end_line": 590})} for i in range(7)]}))
    res13 = [m["content"] for m in r13.messages if m["role"] == "tool"]
    checkf("the results of one round, refusals included, stay within its limit, and every call after the cut one is refused",
           lambda: (sum(len(x) for x in res13) <= review.MAX_ROUND_CHARS, res13[2].endswith("ask for it again in the next round]"), res13[3:] == [review.OVER_ROUND] * 4, len(ran)),
           (True, True, True, 3))
    for i in range(7): os.remove(os.path.join(trees, f"head/q{i}.txt"))

    print("corrections of the second conferences of #5523 (each check failed on the code before it)")
    # A1 (Terra): a path through a link and ".." names the folder the system finds, which is the one made.
    sl = os.path.join(tmp, "sl"); os.makedirs(os.path.join(sl, "a/b")); os.symlink(os.path.join(sl, "a/b"), os.path.join(sl, "link"))
    err_ = try_(lambda: review.make_trees(repo, head, base, os.path.join(sl, "link/../t") + "/"))
    checkf("make_trees makes the folder the system finds through a link and '..', never another",
           lambda: (err_, os.path.isdir(os.path.join(sl, "a/t/head")), os.path.exists(os.path.join(sl, "t"))), (None, True, False))
    # A6 (Terra): the round's results never pass its limit, even with more calls than refusals could fit.
    r14 = review.Run(types.SimpleNamespace(model="m", provider={}, max_tokens=10, budget=1.0, mode="full", max_turns=3), "q", t, io.StringIO())
    try_(lambda: r14.answer_calls({"text": "", "reasoning": [], "calls": [{"id": f"c{i}", "name": "list_dir", "args": json.dumps({"path": "head"})} for i in range(1_800)]}))
    res14 = [m["content"] for m in r14.messages if m["role"] == "tool"]
    checkf("the results of a turn of 1,800 calls stay within the round's limit, every call answered",
           lambda: (len(res14), sum(len(x) for x in res14) <= review.MAX_ROUND_CHARS), (1_800, True))

    print("corrections of the #5524 reviews (each check failed on the code before it)")
    # A3 (Terra) and A7 (Gemini): a log that cannot be closed (a full disk) never stops the record or the clean-up.
    class FailClose(io.StringIO):
        name = "log"
        def close(self):
            if not getattr(self, "failed_once", False): self.failed_once = True; raise OSError(28, "No space left on device")
            super().close()
    review.open = lambda f, *k, **kw: FailClose() if str(f).endswith("-log.jsonl") else builtins.open(f, *k, **kw)
    try: s = try_(lambda: run(["full", "--head", head] + common, [{"text": final_full, "cost": 0.01}], "full95"))
    finally: del review.open
    rec = try_(lambda: json.load(open(os.path.join(tmp, "out/full95-run.json"))))
    checkf("a log that cannot be closed leaves the record written, saying so, and the trees removed",
           lambda: (rec["verdict"], "the log could not be closed" in rec["failure"], os.path.exists(os.path.join(tmp, "out/full95-trees"))),
           ("CHANGES", True, False))
    # A4 (Terra): a line longer than the size limit is read whole, in parts, every character once.
    longline = ("ab\u00e9\u4e2d\U0001f600" * 30_000).encode("utf-8")   # 330,000 bytes, characters of 1 to 4 bytes
    open(os.path.join(trees, "head/long1.txt"), "wb").write(b"first\n" + longline + b"\r\nlast\n")
    def parts_of(path, line):
        got, k = [], 1
        while k < 20:
            r = t.read_file(path, line, None, k); head_, _, body = r.partition("\n")
            got.append(body.split("\n[line ")[0]); k += 1
            if "continues: call again with line_part=" not in r: break
        return got
    pl = try_(lambda: parts_of("head/long1.txt", 2))
    checkf("read_file reads a 330,000-byte line in parts of at most 50,000 bytes, every character whole and once",
           lambda: (len(pl), "".join(pl).encode("utf-8") == longline + b"\r", max(len(x.encode("utf-8")) for x in pl) <= review.PART_BYTES + 3), (7, True, True))
    checkf("the cut row says how to read the line in parts", lambda: "line_part=1" in t.read_file("head/long1.txt", 2, 2), True)
    checkf("search no longer says read_file shows a long line whole", lambda: "shows it whole" in t.search("ab", "head/long1.txt"), False)
    os.remove(os.path.join(trees, "head/long1.txt"))
    # A5 (Terra): bytes that are not UTF-8 are told apart from a U+FFFD written in the file.
    open(os.path.join(trees, "head/bad1.txt"), "wb").write(b"x \xff y\nx \xef\xbf\xbd y\n")
    checkf("read_file says which lines hold bytes that are not UTF-8", lambda: t.read_file("head/bad1.txt").split("\n")[1],
           "[bytes that are not valid UTF-8 are shown as U+FFFD, one per byte, on lines 1]")
    checkf("search marks a row with bytes that are not UTF-8, and not one with U+FFFD written in it",
           lambda: [x.endswith("one per byte]") for x in t.search("x ", "head/bad1.txt").split("\n")], [True, False])
    os.remove(os.path.join(trees, "head/bad1.txt"))
    # A6 (Terra): a lone CR that ends the file is shown. Since #5526, the CR of a CRLF line end is shown too, as here.
    open(os.path.join(trees, "head/cr2.txt"), "wb").write(b"a\r\nneedle\r")
    checkf("read_file shows a lone CR at the end of the file", lambda: t.read_file("head/cr2.txt").split("\n")[1:3], ["1\ta\r", "2\tneedle\r"])
    os.remove(os.path.join(trees, "head/cr2.txt"))
    # A9 (Gemini): a reply ended abnormally with text and tool calls, after an answer asked again for its form, puts
    # its text, which is the answer, into the conversation.
    s = try_(lambda: run(["full", "--head", head] + common, [{"text": "1. MÉDIO lib/a.ts:1 the defect", "cost": 0.01},
         {"text": "second partial", "calls": [{"name": "list_dir", "args": {"path": "head"}}], "finish": "content_filter", "cost": 0.01}], "full96"))
    msgs = try_(lambda: json.load(open(os.path.join(tmp, "out/full96-messages.json"))))
    checkf("the text of an abnormal reply with tool calls is the answer and the conversation's last message",
           lambda: (s["ended"], open(os.path.join(tmp, "out/full96-answer.md"), encoding="utf-8").read(), msgs[-1]), ("stopped", "second partial", {"role": "assistant", "content": "second partial"}))

    print("corrections of the first conferences of #5524 (each check failed on the code before it)")
    # A5, reading (Terra): the note on bytes that are not UTF-8 survives a cut at the round's limit.
    for i in range(3): open(os.path.join(trees, f"head/u{i}.txt"), "wb").write(b"\xff" + b"y" * 98 + b"\n" + (b"y" * 99 + b"\n") * 589)
    r15 = review.Run(types.SimpleNamespace(model="m", provider={}, max_tokens=10, budget=1.0, mode="full", max_turns=3), "q", t, io.StringIO())
    try_(lambda: r15.answer_calls({"text": "", "reasoning": [], "calls": [{"id": f"c{i}", "name": "read_file", "args": json.dumps({"path": f"head/u{i}.txt", "end_line": 590})} for i in range(3)]}))
    res15 = [m["content"] for m in r15.messages if m["role"] == "tool"]
    checkf("a read_file result cut at the round's limit keeps the note on bytes that are not UTF-8",
           lambda: (res15[-1].endswith("ask for it again in the next round]"), "one per byte, on lines 1]" in res15[-1]), (True, True))
    for i in range(3): os.remove(os.path.join(trees, f"head/u{i}.txt"))
    # A6, search (Terra): a lone CR that ends the file is shown. Since #5526, the CR of a CRLF line end is shown too.
    open(os.path.join(trees, "head/cr3.txt"), "wb").write(b"needle\r\nneedle\r")
    checkf("search shows a lone CR that ends the file", lambda: t.search("needle", "head/cr3.txt").split("\n")[1], '"head/cr3.txt":2:needle\r')
    os.remove(os.path.join(trees, "head/cr3.txt"))
    # A10 (Terra): the tool's description gives the real size of a part.
    checkf("read_file's description says a part holds at most 50,003 bytes", lambda: "at most 50,003 bytes" in json.dumps(t.declarations()), True)
    # A12 (Gemini): a part that reaches the end of the line says it does not continue, the next part does not exist,
    # and an empty line says it is empty.
    open(os.path.join(trees, "head/e1.txt"), "wb").write(b"a" * 49_999 + "\u00e9".encode("utf-8") + b"\n\n")
    checkf("a part that shows the end of the line does not say it continues", lambda: "continues" in t.read_file("head/e1.txt", 1, None, 1), False)
    checkf("a part past the end of the line says so, with no inverted range", lambda: t.read_file("head/e1.txt", 1, None, 2),
           "head/e1.txt line 1 has 50001 bytes, all shown before part 2")
    checkf("an empty line read in parts says it is empty", lambda: t.read_file("head/e1.txt", 2, None, 1), "head/e1.txt line 2 is empty (0 bytes)")
    os.remove(os.path.join(trees, "head/e1.txt"))

    print("corrections of the second conferences of #5524 (each check failed on the code before it)")
    # A6, search (Terra) and N10 (Terra): search never reads a file itself, so it holds to its time limit, and shows the
    # CR before the LF whatever happens to the file after git grep read it.
    open(os.path.join(trees, "head/cr4.txt"), "wb").write(b"needle\r")
    real_open = builtins.open
    builtins.open = lambda f, *k, **kw: (_ for _ in ()).throw(OSError(5, "read error")) if str(f).endswith("cr4.txt") else real_open(f, *k, **kw)
    try: got = try_(lambda: t.search("needle", "head/cr4.txt"))
    finally: builtins.open = real_open
    checkf("search shows the CR that ends a file it cannot read again", lambda: got, '"head/cr4.txt":1:needle\r')
    os.remove(os.path.join(trees, "head/cr4.txt"))

    print("corrections of the full reviews of #5526 (each check failed on the code before it, but the one that a comment file that differs is still never written over, which guards what was right before)")
    out = os.path.join(tmp, "out")
    # Terra, ALTO: a negative cost is refused, never summed.
    s = run(["full", "--head", head] + common, [{"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": -10}, {"text": final_full, "cost": 0.9}], "n5526a")
    checkf("a negative cost stops the run, its cost marked incomplete", lambda: (s["ended"], "negative cost" in (s["failure"] or ""), s["cost_complete"]), ("failed", True, False))
    # Gemini, MÉDIO: a cost that makes the sum overflow is refused, and the record stays valid JSON.
    s = run(["full", "--head", head] + common, [{"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": 1e308}, {"text": final_full, "cost": 1e308}], "n5526g")
    # Since #5529, such a cost is out of any real range, and stops the run at its first call.
    checkf("a cost that would make the sum overflow stops the run, its cost marked incomplete and finite",
           lambda: (s["ended"], "real range" in (s["failure"] or ""), s["cost_complete"], json.loads(open(os.path.join(out, "n5526g-run.json")).read(), parse_constant=lambda c: c)["cost"] == 0), ("failed", True, False, True))
    # Gemini, MÉDIO: the body of an HTTP error is read up to 600 bytes, never whole.
    class Big(io.BytesIO):
        asked = []
        def read(self, n=-1): Big.asked.append(n); return super().read(n)
    r_, got = over_network([urllib.error.HTTPError("u", 502, "bad gateway", {}, Big(b"x" * 5_000_000))], lambda r: raises(lambda: r.call(1)))
    checkf("the body of an HTTP error is read up to 600 bytes", lambda: (bool(Big.asked), all(0 <= n <= 600 for n in Big.asked)), (True, True))
    # Terra, ALTO: a reply cut by its length that came with tool calls ends the run as cut; its calls are not run.
    s = run(["full", "--head", head] + common, [{"text": "half of a finding", "calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": 0.01, "finish": "length"}, {"text": final_full, "cost": 0.01}], "n5526b")
    msgs81 = json.load(open(os.path.join(out, "n5526b-messages.json")))
    checkf("a reply cut by its length with tool calls ends the run as cut, and its calls are not run", lambda: (s["ended"], s["turns"], any(m.get("role") == "tool" for m in msgs81)), ("tokens", 1, False))
    # Terra, LEVE: the notice goes when the spending passed 85%, not when it is exactly 85%.
    s = run(["full", "--head", head] + common, [{"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": 0.85}, {"text": final_full, "cost": 0.01}], "n5526c")
    checkf("a spending of exactly 85% of the ceiling sends no notice", lambda: s["ended"], "natural")
    # Terra, MÉDIO: a Ctrl-C while the files are written waits for the record, and is raised after it.
    import signal
    real_dump = review.json.dump
    sent = []
    def dump_then_interrupt(obj, *a, **k):
        if isinstance(obj, list) and obj and isinstance(obj[0], dict) and "role" in obj[0] and not sent: sent.append(1); os.kill(os.getpid(), signal.SIGINT)
        return real_dump(obj, *a, **k)
    review.json.dump = dump_then_interrupt
    try: got = try_(lambda: run(["full", "--head", head] + common, [{"text": final_full, "cost": 0.01}], "n5526d"))
    finally: review.json.dump = real_dump
    checkf("a Ctrl-C while the files are written is raised only after the record is written", lambda: (got.startswith("raised KeyboardInterrupt"), json.load(open(os.path.join(out, "n5526d-run.json")))["ended"]), (True, "natural"))
    # Terra, MÉDIO: a lone surrogate the API sent in the model, the provider or an id never stops the publication.
    run(["full", "--head", head] + common, [{"text": final_full, "cost": 0.01}], "n5526e")
    rec84 = json.load(open(os.path.join(out, "n5526e-run.json"))); rec84.update(served="m\udc80", provider="p\udc80", generations=["g\udc80"])
    json.dump(rec84, open(os.path.join(out, "n5526e-run.json"), "w"))
    checkf("a lone surrogate in the record's metadata is shown escaped, and the comments are written",
           lambda: "`m\\udc80`" in open(publish.build(out, "n5526e", "GPT-6.1 Terra (OpenAI)", "x")[1], encoding="utf-8").read(), True)
    # Terra, MÉDIO: a publication stopped after its first comment (a full disk) is completed by the same call, never
    # writing over the comment already there.
    run(["full", "--head", head] + common, [{"text": final_full, "cost": 0.01}], "n5526f")
    real_link, links = os.link, []
    def link_full(src, dst):
        links.append(dst)
        if len(links) == 2: raise OSError(28, "No space left on device")
        return real_link(src, dst)
    os.link = link_full
    try: got = try_(lambda: publish.build(out, "n5526f", "GPT-6.1 Terra (OpenAI)", "x"))
    finally: os.link = real_link
    first85 = open(os.path.join(out, "n5526f-comment-1.md"), "rb").read()
    checkf("a publication stopped after its first comment is completed by the same call, the first kept as it was",
           lambda: (got.startswith("raised FileExistsError"), [os.path.basename(p) for p in publish.build(out, "n5526f", "GPT-6.1 Terra (OpenAI)", "x")],
                    open(os.path.join(out, "n5526f-comment-1.md"), "rb").read() == first85), (True, ["n5526f-comment-1.md", "n5526f-comment-2.md"], True))
    open(os.path.join(out, "n5526f-comment-1.md"), "a").write("a note")
    checkf("a comment file that differs from the text is still never written over", lambda: try_(lambda: publish.build(out, "n5526f", "GPT-6.1 Terra (OpenAI)", "x")).startswith("raised FileExistsError"), True)
    # Terra, MÉDIO: search reads a file with a NUL byte too.
    open(os.path.join(trees, "head/nul.txt"), "wb").write(b"a\0b\nneedle\n")
    checkf("search finds a line in a file that has a NUL byte", lambda: t.search("needle", "head/nul.txt"), '"head/nul.txt":2:needle')
    os.remove(os.path.join(trees, "head/nul.txt"))

    print("corrections of the first conferences of #5526 (each check failed on the code before it)")
    # Terra A2 and Gemini N1: a reply cut by its length with tool calls on the concluding turn ends the run as cut too.
    s = run(["full", "--head", head] + common, [{"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": 0.9},
                                               {"text": "half of a finding", "calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": 0.01, "finish": "length"},
                                               {"text": final_full, "cost": 0.01}], "n5526h")
    checkf("a reply cut by its length with tool calls on the concluding turn ends the run as cut, with no more call",
           lambda: (s["ended"], s["turns"], s["forced_conclusion"]), ("tokens", 2, False))
    # Terra A7: exactly 85% of a ceiling whose float product rounds below it sends no notice.
    s = run(["full", "--head", head] + [a if a != "1" else "0.29" for a in common], [{"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": 0.2465}, {"text": final_full, "cost": 0.01}], "n5526i")
    checkf("exactly 85% of a ceiling of US$ 0.29 sends no notice", lambda: s["ended"], "natural")

    print("corrections of the second conferences of #5526 (each check failed on the code before it)")
    # Terra A1: a tiny negative cost, which a float reads as -0.0, is still negative.
    s = run(["full", "--head", head] + common, [{"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": "-1e-400"}, {"text": final_full, "cost": 0.01}], "n5526j")
    checkf("a tiny negative cost that a float reads as -0.0 stops the run", lambda: (s["ended"], "negative cost" in (s["failure"] or "")), ("failed", True))
    # Terra A7 and N19: the cost is compared with the ceiling as the API wrote it, not as a float rounded it.
    s = run(["full", "--head", head] + [a if a != "1" else "0.29" for a in common], [{"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": "0.24650000000000001"}, {"text": final_full, "cost": 0.01}], "n5526k")
    checkf("a cost just past 85% that a float rounds to exactly 85% sends the notice", lambda: s["ended"], "budget")
    s = run(["full", "--head", head] + [a if a != "1" else "0.2002783120652701" for a in common], [{"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": "0.170236565255479585"}, {"text": final_full, "cost": 0.01}], "n5526l")
    checkf("a cost of exactly 85% that a float rounds above it sends no notice", lambda: s["ended"], "natural")
    # The stream path reads the cost in decimal too.
    neg = [b'data: {"id":"gen-n","model":"m","provider":"p","choices":[{"delta":{"content":"' + final_full.encode().replace(b"\n", b"\\n") + b'"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"cost":-1e-400}}\n', b"data: [DONE]\n"]
    r_, got = over_network([neg], lambda r: r.call(1))
    checkf("a tiny negative cost in the stream fails the call, its cost unknown", lambda: (r_.cost_unknown, "cost is not a number of dollars in range" in (got or "")), (True, True))

    print("corrections of the full reviews of #5529 (each check failed on the code before it)")
    # Terra A1: a record the disk refuses is printed whole, and the run says run.json is incomplete.
    real_open = builtins.open
    def full_disk_record(path, mode="r", *x, **k):
        if str(path).endswith("n5529a-run.json") and ("w" in mode or "+" in mode): raise OSError(28, "No space left on device")
        return real_open(path, mode, *x, **k)
    fake = os.path.join(tmp, "n5529a-fake.json"); json.dump([{"text": final_full, "cost": 0.01}], open(fake, "w"))
    def refused_write(*x, **k): raise OSError(28, "No space left on device")
    printed = io.StringIO(); review.open = full_disk_record; real_write_all = getattr(review, "write_all", None); review.write_all = refused_write
    try:
        with contextlib.redirect_stdout(printed):
            err = try_(lambda: review.main(["full", "--head", head] + common + ["--out", os.path.join(tmp, "out"), "--label", "n5529a", "--fake", fake]))
    finally:
        del review.open
        if real_write_all: review.write_all = real_write_all
        else: del review.write_all
    rec = printed.getvalue().split("-run.json):\n", 1)[-1]
    checkf("a record the disk refuses is printed whole, and the run says run.json is incomplete",
           lambda: ("is incomplete" in str(err), json.loads(rec[:rec.rindex("}") + 1])["label"]), (True, "n5529a"))
    # Terra A2: an error event that brings an id and a cost keeps them.
    r_, got = over_network([[line_({"id": "gen-e", "model": "m", "provider": "p", "usage": {"cost": 0.05}, "error": {"code": 429, "message": "x"}})]], lambda r: raises(lambda: r.call(1)))
    checkf("an error event that brings an id and a cost keeps them, the cost complete", lambda: ("gen-e" in r_.gens, r_.tot["cost"], r_.cost_unknown), (True, 0.05, False))
    # Terra A3: a large file is copied in parts, never held whole in memory.
    repo5529m = os.path.join(tmp, "repo5529m"); os.makedirs(repo5529m)
    g9 = lambda *a: subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", *a], cwd=repo5529m, check=True, capture_output=True, text=True).stdout.strip()
    g9("init", "-q"); big = os.urandom(8 << 20); real_open(os.path.join(repo5529m, "big.bin"), "wb").write(big); real_open(os.path.join(repo5529m, "s.txt"), "w").write("x\n")
    g9("add", "."); g9("commit", "-q", "-m", "c"); c9 = g9("rev-parse", "HEAD")
    import tracemalloc
    tracemalloc.start(); t9 = os.path.join(tmp, "trees5529"); review.make_trees(repo5529m, c9, c9, t9); peak = tracemalloc.get_traced_memory()[1]; tracemalloc.stop()
    checkf("a large file is copied whole, in parts, never held in memory", lambda: (real_open(os.path.join(t9, "head/big.bin"), "rb").read() == big, real_open(os.path.join(t9, "base/s.txt")).read(), peak < (4 << 20)), (True, "x\n", True))
    # One usage per reply (#5536, Terra): a second one, even with only token counts, fails the call; the cost already read
    # is kept, as a lower bound, and a second cost never replaces it.
    for second_ in ({"prompt_tokens": 5}, {"cost": 0.001}):
        r_, got = over_network([[line_({"id": "gen-u", "model": "m", "provider": "p", "choices": [{"delta": {"content": "done"}, "finish_reason": "stop"}]}),
                                 line_({"usage": {"cost": 0.01}}), line_({"usage": second_}), b"data: [DONE]\n"]], lambda r: r.call(1))
        checkf(f"a second usage {json.dumps(second_)} fails the call, and the cost read first stays, as a lower bound", lambda: (r_.tot["cost"], r_.cost_unknown, "a second usage" in (got or "")), (0.01, True, True))
    # Terra A5: a cost past 85% by less than the default decimal precision still sends the notice.
    s = run(["full", "--head", head] + [a if a != "1" else "0.29" for a in common], [{"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": "0.24650000000000000000000000001"}, {"text": final_full, "cost": 0.01}], "n5529e")
    checkf("a cost past 85% by less than the default decimal precision sends the notice", lambda: s["ended"], "budget")
    # Terra A6: token counts that are not whole numbers are not summed, so the record holds no infinity.
    tok = [line_({"id": "gen-t", "model": "m", "provider": "p", "choices": [{"delta": {"content": "done"}, "finish_reason": "stop"}]}),
           line_({"usage": {"prompt_tokens": 1e308, "cost": 0.01}}), b"data: [DONE]\n"]
    r_, got = over_network([list(tok), list(tok)], lambda r: (r.call(1), r.call(2)))
    checkf("token counts of 1e308 twice leave the totals finite, and the record valid JSON", lambda: json.dumps(r_.tot, allow_nan=False) and r_.tot["prompt_tokens"], 0)
    # Terra A7: the published cost is the exact sum.
    s = run(["full", "--head", head] + common, [{"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": "0.1"}, {"text": final_full, "cost": "0.2"}], "n5529g")
    paths = publish.build(os.path.join(tmp, "out"), "n5529g", "GPT-6.1 Terra (OpenAI)", "Claude 2")
    checkf("the published cost is the exact sum, 0.1 + 0.2 = 0.3", lambda: "| Custo | US$ 0.3 |" in real_open(paths[-1], encoding="utf-8").read(), True)
    # Gemini A8: a file named like the base commit does not make the diff ambiguous.
    repo5529d = os.path.join(tmp, "repo5529d"); os.makedirs(repo5529d)
    g8 = lambda *a: subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", *a], cwd=repo5529d, check=True, capture_output=True, text=True).stdout.strip()
    g8("init", "-q"); real_open(os.path.join(repo5529d, "a.txt"), "w").write("a\n"); g8("add", "."); g8("commit", "-q", "-m", "base"); b8 = g8("rev-parse", "HEAD")
    real_open(os.path.join(repo5529d, b8), "w").write("named like the base\n"); g8("add", "."); g8("commit", "-q", "-m", "head"); h8 = g8("rev-parse", "HEAD")
    checkf("a file named like the base commit does not make the diff ambiguous", lambda: f"b/{b8}" in review.diff(repo5529d, b8, h8), True)
    # Gemini A9: a reply of only spaces before a refusal was generation data: its cost is unknown.
    r_, got = over_network([[line_({"choices": [{"delta": {"content": " "}}]}), line_({"error": {"code": 429, "message": "x"}})]], lambda r: raises(lambda: r.call(1)))
    checkf("a reply of only spaces before a refusal leaves the cost unknown", lambda: (r_.cost_unknown, "unknown" in (got or "")), (True, True))

    print("corrections of the first conferences of #5529 (each check failed on the code before it)")
    # Terra A1: the record's room is reserved when the label is taken, so a disk that fills during the run still takes it.
    # (Made stronger in the corrections of the second conferences, below.)
    # Terra N8 and Gemini N2: a token count of 4,300 digits is not summed, so the record can always be written.
    huge = [line_({"id": "gen-h", "model": "m", "provider": "p", "choices": [{"delta": {"content": "done"}, "finish_reason": "stop"}]}),
            line_({"usage": {"prompt_tokens": 10 ** 4299 * 9, "cost": 0.01}}), b"data: [DONE]\n"]
    r_, got = over_network([list(huge), list(huge)], lambda r: (r.call(1), r.call(2)))
    checkf("token counts of 4,300 digits are not summed, and the totals stay writable", lambda: (r_.tot["prompt_tokens"], len(json.dumps(r_.tot)) < 200), (0, True))
    # Terra N9 and Gemini N3: a zero with 500 decimal places is out of range too.
    s = run(["full", "--head", head] + common, [{"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": "0e-500"}, {"text": final_full, "cost": "0.01"}], "n5529i")
    checkf("a zero cost with 500 decimal places stops the run as out of range", lambda: (s["ended"], "real range" in (s["failure"] or ""), s["cost_complete"]), ("failed", True, False))

    print("corrections of the second conferences of #5529 (each check failed on the code before it, but the one marked as kept behavior)")
    room = lambda turns: getattr(review, "RECORD_FIXED", 0) + getattr(review, "RECORD_PER_TURN", 0) * turns + getattr(review, "ANSWER_ROOM", 0)
    rjson = lambda label: os.path.join(tmp, "out", f"{label}-run.json")
    def sized_run(label, replies):
        """A run that notes the size of its record when its first call is made, with the record's file never opened by name."""
        seen, real_call = [], review.Run._call
        def noting(self, *x, **k):
            seen.append(os.path.getsize(rjson(label)) if os.path.exists(rjson(label)) else None); return real_call(self, *x, **k)
        def no_opening(path, mode="r", *x, **k):
            if str(path).endswith(f"{label}-run.json"): raise OSError(28, "No space left on device")
            return real_open(path, mode, *x, **k)
        review.Run._call, review.open = noting, no_opening
        try: got = try_(lambda: run(["full", "--head", head] + common, replies, label))
        finally: review.Run._call = real_call; del review.open
        return got, seen
    # Terra A1, N23 and Gemini N5: the room is reserved before the first call, and the record goes into it with no new
    # opening of its file (so a umask with no read for the owner does not stop it either: Terra N24).
    got, seen = sized_run("n5529j", [{"text": final_full, "cost": 0.01}])
    checkf("the record's room is reserved before the first call, and the record is written into it with no new opening",
           lambda: (seen[0] >= room(4) > 0, json.loads(real_open(rjson("n5529j"), encoding="utf-8").read())["ended"], os.path.getsize(rjson("n5529j")) < 100000), (True, "natural", True))
    # Gemini N4: a system with no posix_fallocate, or one that answers ENOSYS, reserves the room by writing zeros.
    real_fallocate = os.posix_fallocate
    del os.posix_fallocate
    try: got, seen = sized_run("n5529k", [{"text": final_full, "cost": 0.01}])
    finally: os.posix_fallocate = real_fallocate
    checkf("with no posix_fallocate, the room is reserved by writing zeros", lambda: (seen[0] >= room(4) > 0, json.loads(real_open(rjson("n5529k"), encoding="utf-8").read())["ended"]), (True, "natural"))
    def enosys(*x): raise OSError(errno.ENOSYS, "Function not implemented")
    os.posix_fallocate = enosys
    try: got, seen = sized_run("n5529l", [{"text": final_full, "cost": 0.01}])
    finally: os.posix_fallocate = real_fallocate
    checkf("a posix_fallocate that answers ENOSYS reserves the room by writing zeros", lambda: (seen[0] >= room(4) > 0, json.loads(real_open(rjson("n5529l"), encoding="utf-8").read())["ended"]), (True, "natural"))
    # Terra N22 and Gemini N4: a Ctrl-C during the reservation gives the label back.
    def interrupted(*x): raise KeyboardInterrupt()
    os.posix_fallocate = interrupted
    try: err = try_(lambda: run(["full", "--head", head] + common, [{"text": final_full, "cost": 0.01}], "n5529m"))
    finally: os.posix_fallocate = real_fallocate
    checkf("a Ctrl-C during the reservation gives the label back", lambda: ("KeyboardInterrupt" in str(err), os.path.exists(rjson("n5529m"))), (True, False))
    # Kept behavior: with no room for the record, the run is refused before any call, and the label is given back.
    def no_room(*x): raise OSError(errno.ENOSPC, "No space left on device")
    os.posix_fallocate = no_room
    try: err = try_(lambda: run(["full", "--head", head] + common, [{"text": final_full, "cost": 0.01}], "n5529n"))
    finally: os.posix_fallocate = real_fallocate
    checkf("(kept) with no room for the record, the run is refused before any call, and the label given back", lambda: ("no room" in str(err), os.path.exists(rjson("n5529n"))), (True, False))
    # Gemini N4: a write that writes only part of its bytes is carried on until all are written.
    rd, wr = os.pipe(); real_write = os.write
    os.write = lambda fd, b: real_write(fd, bytes(b[:3]))
    try: try_(lambda: review.write_all(wr, b"0123456789"))
    finally: os.write = real_write
    os.close(wr); got = os.read(rd, 100); os.close(rd)
    check("a write that writes only part of its bytes is carried on until all are written", got, b"0123456789")
    # An answer that can be kept neither in its file nor in the record's room is left out of the record, which says so,
    # and the record is published alone.
    saved = {k: getattr(review, k, None) for k in ("RECORD_FIXED", "RECORD_PER_TURN", "ANSWER_ROOM")}
    for k in saved: setattr(review, k, 0)
    def no_answer_file(path, mode="r", *x, **k):
        if str(path).endswith("n5529o-answer.md"): raise OSError(28, "No space left on device")
        return real_open(path, mode, *x, **k)
    review.open = no_answer_file
    try: try_(lambda: run(["full", "--head", head] + common, [{"text": final_full, "cost": 0.01}], "n5529o"))
    finally:
        del review.open
        for k, v in saved.items():
            if v is None: delattr(review, k)
            else: setattr(review, k, v)
    def published_o():
        paths = publish.build(os.path.join(tmp, "out"), "n5529o", "GPT-6.1 Terra (OpenAI)", "Claude 2")
        return (len(paths), "a resposta não foi gravada" in real_open(paths[0], encoding="utf-8").read())
    checkf("an answer kept neither in its file nor in the record is left out, said so, and the record published alone",
           lambda: ("answer_omitted" in json.loads(real_open(rjson("n5529o"), encoding="utf-8").read()), published_o()), (True, (1, True)))

    print("corrections of the full reviews of #5531 (each check failed on the code before it)")
    # Terra: a model, provider, id or end reason that is not a text (1e309 is infinity) is not taken: the call fails, its
    # cost unknown, and the record stays writable (redone in the corrections of the second conferences, below).
    inf = [b'data: {"id": 7, "model": 1e309, "provider": ["p"], "choices": [{"delta": {"content": "done"}, "finish_reason": 1e309}]}\n',
           line_({"usage": {"cost": 0.01}}), b"data: [DONE]\n"]
    r_, got = over_network([inf], lambda r: raises(lambda: r.call(1)))
    checkf("a model, provider, id or end reason that is not a text is not taken: the call fails, its cost unknown",
           lambda: (r_.served, r_.provider, r_.gens, "does not read" in (got or ""), r_.cost_unknown), (None, None, [], True, True))
    # Gemini 4 Neon: NaN, and a large list, from the API are not taken either, and the record still fits its room.
    nan = [b'data: {"id": NaN, "model": ' + json.dumps(["x" * 1000] * 40).encode() + b', "provider": Infinity, "choices": [{"delta": {"content": "done"}, "finish_reason": NaN}]}\n',
           line_({"usage": {"cost": 0.01}}), b"data: [DONE]\n"]
    r_, got = over_network([nan], lambda r: raises(lambda: r.call(1)))
    checkf("NaN, Infinity and a large list from the API are not taken as the model, provider, id or end reason",
           lambda: (r_.served, r_.provider, r_.gens, "does not read" in (got or ""), r_.cost_unknown), (None, None, [], True, True))
    # Gemini 4 Neon: a run whose answer was left out is published even when a partial answer file is there, and its
    # failure is in the record.
    with real_open(os.path.join(tmp, "out", "n5529o-run.json"), encoding="utf-8") as f: rec = json.load(f)
    rec["failure"] = "FAILED: the canned replies ran out; files not written: x-answer.md: OSError"
    with real_open(os.path.join(tmp, "out", "n5531g-run.json"), "w", encoding="utf-8") as f: json.dump(rec, f)
    with real_open(os.path.join(tmp, "out", "n5531g-answer.md"), "wb") as f: f.write("não".encode("utf-8")[:2])
    def published_g():
        paths = publish.build(os.path.join(tmp, "out"), "n5531g", "GPT-6.1 Terra (OpenAI)", "Claude 2")
        body = real_open(paths[0], encoding="utf-8").read()
        return (len(paths), "| Falha |" in body, "canned replies ran out" in body)
    checkf("a run whose answer was left out is published past a partial answer file, with its failure", lambda: try_(published_g), (1, True, True))
    with real_open(os.path.join(tmp, "out", "n5531h-run.json"), "w", encoding="utf-8") as f: json.dump(rec, f)
    def published_h():
        body = real_open(publish.build(os.path.join(tmp, "out"), "n5531h", "GPT-6.1 Terra (OpenAI)", "Claude 2")[0], encoding="utf-8").read()
        return ("| Falha |" in body, "canned replies ran out" in body)
    checkf("a run whose answer was left out, with no answer file, still says why it failed", lambda: try_(published_h), (True, True))
    checkf("a record with a value JSON cannot hold is still written, the value as its repr",
           lambda: json.loads(json.dumps(review.plain({"x": float("inf"), "y": [1, {"z": object}]}), allow_nan=False))["x"], "inf")
    # Terra: a file name holding ":" never makes a search result ambiguous.
    os.makedirs(os.path.join(trees, "head/amb"))
    real_open(os.path.join(trees, "head/amb/fake:7:injected"), "w").write("needle\n")
    real_open(os.path.join(trees, "head/amb/fake"), "w").write("".join("x\n" for _ in range(6)) + "injected:1:needle\n")
    checkf("a file name holding a colon never makes two search results the same", lambda: (lambda rows: (len(rows), len(set(rows))))(t.search("needle", "head/amb/").split("\n")), (2, 2))
    shutil.rmtree(os.path.join(trees, "head/amb"))
    # Terra: read_file names every line that holds bytes that are not UTF-8, and stops before one it could not name.
    real_open(os.path.join(trees, "head/bad52.txt"), "wb").write(b"\xff\n" * 52)
    got = try_(lambda: t.read_file("head/bad52.txt"))
    checkf("read_file names every line with bytes that are not UTF-8, and stops before one it could not name",
           lambda: (" more]" in got.split("\n")[1], got.split("\n")[1].endswith("49, 50]"), "start_line=51" in got, "\n51\t" in got), (False, True, True, False))
    os.remove(os.path.join(trees, "head/bad52.txt"))

    print("corrections of the first conferences of #5531 (each check failed on the code before it)")
    # Terra N5: an id that is not a text, before a refusal, still says the call brought data: its cost is unknown.
    r_, got = over_network([[line_({"id": 7}), line_({"error": {"code": 429, "message": "x"}})]], lambda r: raises(lambda: r.call(1)))
    checkf("an id that is not a text, before a refusal, leaves the cost unknown", lambda: (r_.cost_unknown, "unknown" in (got or "")), (True, True))
    # Terra N6: an end reason that is not a text, after "stop", fails the call: the run never ends as natural.
    s = live_run([[line_({"id": "gen-n6", "model": "m", "provider": "p", "choices": [{"delta": {"content": final_full}, "finish_reason": "stop"}]}),
                   line_({"choices": [{"delta": {}, "finish_reason": 123}]}), line_({"usage": {"cost": 0.01}}), b"data: [DONE]\n"]], "full5531n6")
    checkf("an end reason that is not a text, after stop, never leaves the run ended as natural",
           lambda: (s["ended"], "the end reason is not a text" in (s.get("failure") or "")), ("failed", True))
    # Gemini 4 Neon N1: with 50 lines holding bytes that are not UTF-8 and a cut at the size limit, the note says the size limit.
    real_open(os.path.join(trees, "head/bad50.txt"), "wb").write(b"\xff\n" * 50 + (b"y" * 400 + b"\n") * 300)
    got = try_(lambda: t.read_file("head/bad50.txt"))
    checkf("a read cut at the size limit after 50 lines with bytes that are not UTF-8 says the size limit",
           lambda: ("[cut at the size limit:" in got, "[cut after 50 lines" in got), (True, False))
    os.remove(os.path.join(trees, "head/bad50.txt"))

    print("corrections of the second conferences of #5531 (each check failed on the code before it)")
    # Terra N8: an end reason that is not a text is no proof that a stream with no end mark ended: it fails the call.
    r_, got = over_network([[line_({"id": "gen-n8", "model": "m", "provider": "p", "choices": [{"delta": {"content": final_full}, "finish_reason": 123}]}),
                             line_({"usage": {"cost": 0.01}})]], lambda r: raises(lambda: r.call(1)))
    checkf("an end reason that is not a text, with no end mark, never takes the text as an answer",
           lambda: ("the end reason is not a text" in (got or ""), r_.cost_unknown), (True, True))
    # Terra N9: an end reason that is not a text after a cut by length fails the call: no other call is sent.
    r_, got = over_network([[line_({"id": "gen-n9", "model": "m", "provider": "p", "choices": [{"delta": {"content": "half"}, "finish_reason": "length"}]}),
                             line_({"choices": [{"delta": {}, "finish_reason": 123}]}), line_({"usage": {"cost": 0.01}}), b"data: [DONE]\n"]], lambda r: raises(lambda: r.call(1)))
    checkf("an end reason that is not a text, after a cut by length, fails the call", lambda: "the end reason is not a text" in (got or ""), True)
    # Gemini 4 Neon N2: an empty model, provider or id brings nothing, so a refusal before any data leaves the cost complete.
    r_, got = over_network([[line_({"id": "", "model": "", "provider": "", "error": {"code": 429, "message": "Rate limited"}})]], lambda r: raises(lambda: r.call(1)))
    checkf("an empty model, provider and id before a refusal are not in the stream's shape: the refusal is said, its cost unknown (#5536)",
           lambda: (r_.cost_unknown, "429" in (got or ""), "not in the stream's shape" in (got or "")), (True, True, True))
    r_, got = over_network([[line_({"error": {"code": 429, "message": "Rate limited"}})]], lambda r: raises(lambda: r.call(1)))
    checkf("a bare refusal before any data leaves the cost complete", lambda: (r_.cost_unknown, "429" in (got or "")), (False, True))

    print("corrections of the full reviews of #5533 (each check failed on the code before it)")
    # Terra A1: an end reason that differs from an earlier one (a content filter, then "stop") fails the call: a reply cut by
    # the filter is never taken for a whole one.
    s = live_run([[line_({"id": "gen-a1", "model": "m", "provider": "p", "choices": [{"delta": {"content": final_full}, "finish_reason": "content_filter"}]}),
                   line_({"choices": [{"delta": {}, "finish_reason": "stop"}]}), line_({"usage": {"cost": 0.01}}), b"data: [DONE]\n"]], "full5533a1")
    checkf("a content filter, then stop, never leaves the run ended as natural",
           lambda: (s["ended"], "two different end reasons" in (s.get("failure") or ""), s["verdict"]), ("failed", True, None))
    # Terra A2: an error that comes with generated text in the same event leaves the cost unknown, not complete.
    r_, got = over_network([[line_({"choices": [{"delta": {"content": "generated"}}], "error": {"code": 429, "message": "x"}})]], lambda r: raises(lambda: r.call(1)))
    checkf("an error that comes with generated text leaves the cost unknown", lambda: (r_.cost_unknown, "unknown" in (got or "")), (True, True))
    # Terra A3: a name with a line break never makes one entry look like two.
    os.makedirs(os.path.join(trees, "head/nl"))
    for n in ("foo", "bar", "foo\nbar", '"q"'): real_open(os.path.join(trees, "head/nl", n), "w").write("x\n")
    listed = try_(lambda: t.list_dir("head/nl").split("\n")[1:])
    checkf("a name with a line break or a leading double quote is listed as one JSON string",
           lambda: (len(listed), '"foo\\nbar"' in listed, json.dumps('"q"') in listed, "foo" in listed, "bar" in listed), (4, True, True, True, True))
    shutil.rmtree(os.path.join(trees, "head/nl"))
    # Terra A4: an id longer than the record keeps is never published as a fragment: the call fails, the id not taken.
    long_id = "gen-" + "x" * 400
    r_, got = over_network([[line_({"id": long_id, "model": "m", "provider": "p", "choices": [{"delta": {"content": "done"}, "finish_reason": "stop"}]}),
                             line_({"usage": {"cost": 0.01}}), b"data: [DONE]\n"]], lambda r: raises(lambda: r.call(1)))
    checkf("an id longer than 300 characters is not taken: the call fails, and no fragment is recorded",
           lambda: (r_.gens, "id is not a text of at most 300 characters" in (got or "")), ([], True))

    # Gemini 4 Neon: on the concluding turn, a reply ended by a content filter, or with no end reason, that came with tool
    # calls sends no further call past the ceiling, and its text is kept as the answer.
    for fin, lab in (("content_filter", "n5533g1"), (None, "n5533g2")):
        s = run(["full", "--head", head] + common, [{"calls": [{"name": "list_dir", "args": {"path": "head"}}], "cost": 0.9},
                                                   {"text": "partial finding", "calls": [{"name": "read_file", "args": {"path": "head/a"}}], "cost": 0.01, "finish": fin},
                                                   {"text": final_full, "cost": 0.01}], lab)
        checkf(f"an end reason {fin} with tool calls on the concluding turn sends no more call and keeps the text",
               lambda: (s["ended"], s["turns"], s["forced_conclusion"], s["finish"], real_open(os.path.join(tmp, f"out/{lab}-answer.md"), encoding="utf-8").read().strip()),
               ("budget", 2, False, fin, "partial finding"))

    print("corrections of the first conferences of #5533 (each check failed on the code before it)")
    # Terra A3, still open: U+0085, U+2028 and U+2029, which a reader may split lines on, are escaped too.
    os.makedirs(os.path.join(trees, "head/nl2"))
    for n in ("foo", "bar", "foo\x85bar", "a\u2028b"): real_open(os.path.join(trees, "head/nl2", n), "w").write("x\n")
    listed2 = try_(lambda: t.list_dir("head/nl2").splitlines()[1:])
    checkf("a name with U+0085 or U+2028 is listed as one JSON string, with no line split in it",
           lambda: (len(listed2), json.dumps("foo\x85bar") in listed2, json.dumps("a\u2028b") in listed2), (4, True, True))
    shutil.rmtree(os.path.join(trees, "head/nl2"))
    # Terra N8: a folder's "/" goes inside the JSON string, so it decodes as written.
    os.makedirs(os.path.join(trees, "head/nl3/d\nx"))
    checkf("a folder with a line break in its name is one JSON string that decodes with its /",
           lambda: json.loads(t.list_dir("head/nl3").split("\n")[1]), "d\nx/")
    shutil.rmtree(os.path.join(trees, "head/nl3"))
    # Terra N7: the event that fails the call (a second end reason, an id too long) is not taken (#5536: the strict reader
    # takes no part of an event it cannot read whole); what came before it reaches the log of the cut reply as dropped, and
    # the line itself is in the failure.
    for lab, ev, seen_ in (("conflict", {"choices": [{"delta": {"content": " lost text"}, "finish_reason": "stop"}]}, " lost text"),
                           ("long id", {"id": "gen-" + "y" * 400, "choices": [{"delta": {"content": " lost text"}}]}, "gen-yyyy")):
        r_, got = over_network([[line_({"id": "gen-n7", "model": "m", "provider": "p", "choices": [{"delta": {"content": "first"}, "finish_reason": "content_filter"}]}),
                                 line_(ev), line_({"usage": {"cost": 0.01}}), b"data: [DONE]\n"]], lambda r: raises(lambda: r.call(1)))
        checkf(f"the text of the event that fails the call ({lab}) reaches the log as dropped",
               lambda: ('"text": "first"' in r_.log.getvalue() and '"dropped"' in r_.log.getvalue(), "FAILED" in (got or ""), seen_ in (got or "")), (True, True, True))

    # Gemini 4 Neon N2: an error that comes with only empty choices (no text, call, reasoning or end reason) brought no
    # generation data: a 429 then leaves the cost complete.
    # An empty end reason is not in the stream's shape (#5536): the refusal is said, and the cost is then unknown.
    for ev, unknown_ in (({"delta": {}, "finish_reason": ""}, True), ({"delta": {"content": ""}, "finish_reason": None}, False)):
        r_, got = over_network([[line_({"choices": [ev], "error": {"code": 429, "message": "x"}})]], lambda r: raises(lambda: r.call(1)))
        checkf(f"a refusal with only empty choices {json.dumps(ev)} leaves the cost {'unknown' if unknown_ else 'complete'}", lambda: (r_.cost_unknown, "429" in (got or "")), (unknown_, True))

    print("corrections of the second conferences of #5533 (each check failed on the code before it)")
    # Terra A2, still open: reasoning sent as plain text in the delta, with a 429 in the same event, is generation data.
    r_, got = over_network([[line_({"choices": [{"delta": {"reasoning": "thinking"}}], "error": {"code": 429, "message": "x"}})]], lambda r: raises(lambda: r.call(1)))
    checkf("a refusal that comes with plain-text reasoning leaves the cost unknown", lambda: (r_.cost_unknown, "unknown" in (got or "")), (True, True))
    # Terra A6, still open: an event with a second end reason and an error is read whole before the call fails.
    r_, got = over_network([[line_({"id": "gen-a6", "model": "m", "provider": "p", "choices": [{"delta": {"content": "first"}, "finish_reason": "content_filter"}]}),
                             line_({"choices": [{"delta": {"content": " lost text"}, "finish_reason": "stop"}], "error": {"code": 429, "message": "x"}})]],
                           lambda r: raises(lambda: r.call(1)))
    checkf("an event with an error and a second end reason fails with both said; what came before reaches the log as dropped, its cost unknown",
           lambda: ('"text": "first"' in r_.log.getvalue() and '"dropped"' in r_.log.getvalue(), r_.cost_unknown, "429" in (got or "") and "went on after its end reason" in (got or "")), (True, True, True))
    # Terra N17: a canned end reason longer than 300 characters is held to the API's rule: the rehearsal fails.
    s = try_(lambda: run(["full", "--head", head] + common, [{"text": final_full, "cost": 0.01, "finish": "x" * 301}], "n5533n17"))
    checkf("a canned end reason longer than 300 characters fails the rehearsal, and is never recorded cut",
           lambda: (s["ended"], "finish_reason that is not a text of at most 300 characters" in (s.get("failure") or ""), s["finish"]), ("failed", True, None))

    print("corrections of the full reviews of #5536 (each check failed on the code before it)")
    # The strict reader: the stream as both reviewers sent it on 06/12/2026 (long values shortened), read whole.
    G = '"id":"gen-g1","object":"chat.completion.chunk","created":1796582157,"model":"google/gemini-4-neon","provider":"Google AI Studio"'
    U = ('"usage":{"prompt_tokens":111,"completion_tokens":605,"total_tokens":716,"cost":0.004704,"is_byok":false,"prompt_tokens_details":{"cached_tokens":0,'
         '"cache_write_tokens":0,"audio_tokens":0,"video_tokens":0},"cost_details":{"upstream_inference_cost":0.004704,"upstream_inference_prompt_cost":0.0001665,'
         '"upstream_inference_completions_cost":0.0045375},"completion_tokens_details":{"reasoning_tokens":592,"image_tokens":0,"audio_tokens":0}}')
    gem = [b": OPENROUTER PROCESSING\n", b"\n",
           ('data: {' + G + ',"choices":[{"index":0,"delta":{"content":"","role":"assistant","reasoning":"**Analyzing ","reasoning_details":[{"type":"reasoning.text","text":"**Analyzing ","format":"google-gemini-v1","index":0}]},"finish_reason":null,"native_finish_reason":null}]}\n').encode(), b"\n",
           ('data: {' + G + ',"choices":[{"index":0,"delta":{"content":"Yes, 1009","role":"assistant"},"finish_reason":null,"native_finish_reason":null}]}\n').encode(), b"\n",
           ('data: {' + G + ',"choices":[{"index":0,"delta":{"content":"","role":"assistant","reasoning":null,"reasoning_details":[{"type":"reasoning.encrypted","data":"Ev4MCvsMAVjV","format":"google-gemini-v1","index":0}]},"finish_reason":null,"native_finish_reason":null}]}\n').encode(), b"\n",
           ('data: {' + G + ',"choices":[{"index":0,"delta":{"content":"","role":"assistant","reasoning":null},"finish_reason":"stop","native_finish_reason":"STOP"}]}\n').encode(), b"\n",
           ('data: {' + G + ',"service_tier":"flex","choices":[{"index":0,"delta":{"content":"","role":"assistant"},"finish_reason":"stop","native_finish_reason":"STOP"}],' + U + '}\n').encode(), b"\n",
           b"data: [DONE]\n"]
    r_, got = over_network([list(gem)], lambda r: r._call())
    checkf("a reply in the shape Gemini 4 Neon sends is read whole: text, both reasoning blocks, end reason and exact cost",
           lambda: (got["text"], [(b["type"], b["index"]) for b in got["reasoning"]], got["finish"], got["cost_exact"], got["gen"], got["provider"]),
           ("Yes, 1009", [("reasoning.text", 0), ("reasoning.encrypted", 0)], "stop", review.decimal.Decimal("0.004704"), "gen-g1", "Google AI Studio"))
    T = '"id":"gen-t3","object":"chat.completion.chunk","created":1796582137,"model":"openai/gpt-6.1-terra","provider":"OpenAI"'
    piece = lambda i, rest: ('data: {' + T + ',"choices":[{"index":0,"delta":{"content":null,"role":"assistant","tool_calls":[{"index":' + str(i) + ',' + rest + '}]},"finish_reason":null,"native_finish_reason":null}],"service_tier":null}\n').encode()
    terra = []
    for i, f in enumerate("abc"):
        terra += [piece(i, f'"id":"call_{f}","type":"function","function":{{"name":"read_file","arguments":""}}'), piece(i, '"function":{"arguments":""}'),
                  piece(i, '"function":{"arguments":"{\\"path\\": \\"head/' + f + '.md\\"}"}')]
    terra += [('data: {' + T + ',"choices":[{"index":0,"delta":{"content":"","role":"assistant"},"finish_reason":"tool_calls","native_finish_reason":"completed"}],"service_tier":null}\n').encode(),
              ('data: {' + T + ',"service_tier":"flex","choices":[{"index":0,"delta":{"content":"","role":"assistant"},"finish_reason":"tool_calls","native_finish_reason":"completed"}],' + U + '}\n').encode(),
              b"data: [DONE]\n"]
    r_, got = over_network([list(terra)], lambda r: r._call())
    checkf("three tool calls in the shape GPT-6.1 Terra sends are read whole, in order",
           lambda: [(c["id"], c["name"], c["args"]) for c in got["calls"]], [(f"call_{f}", "read_file", '{"path": "head/' + f + '.md"}') for f in "abc"])
    # Each departure from that shape fails the call, whole, with what it was; nothing of the event is taken.
    ok_ev = lambda **k: {"id": "gen-s", "model": "m", "provider": "p", "choices": [{"index": 0, "delta": {"content": "x"}}], **k}
    stop_ev = {"choices": [{"delta": {}, "finish_reason": "stop"}], "usage": {"cost": 0.01}}
    for name_, lines_, why_ in [
            ("a key the program does not read, in an event", [line_(ok_ev(annotations=[]))], "a key this program does not read: annotations"),
            ("a key the program does not read, in a delta", [line_(ok_ev(choices=[{"index": 0, "delta": {"images": []}}]))], "a key this program does not read: images"),
            ("a key the program does not read, in the usage", [line_(ok_ev()), line_({"choices": [{"delta": {}, "finish_reason": "stop"}], "usage": {"cost": 0.01, "credits": 1}})], "a key this program does not read: credits"),
            ("another object", [line_(ok_ev(object="chat.completion"))], "object is chat.completion"),
            ("two choices", [line_(ok_ev(choices=[{"index": 0, "delta": {}}, {"index": 1, "delta": {}}]))], "at most one choice"),
            ("a choice at index 1", [line_(ok_ev(choices=[{"index": 1, "delta": {}}]))], "index is not 0"),
            ("an id that changes within the reply (#5536, Terra)", [line_(ok_ev()), line_(ok_ev(id="gen-other"))], "the id changed within the reply"),
            ("a provider that changes within the reply (#5536, Terra)", [line_(ok_ev()), line_(ok_ev(provider="q"))], "the provider changed within the reply"),
            ("text after the end reason", [line_(ok_ev()), line_(stop_ev), line_(ok_ev())], "went on after its end reason"),
            ("a role that is not assistant", [line_(ok_ev(choices=[{"index": 0, "delta": {"role": "user"}}]))], "role is not assistant"),
            ("a refusal", [line_(ok_ev(choices=[{"index": 0, "delta": {"refusal": "no"}}]))], "the model sent a refusal"),
            ("a reasoning detail of another type", [line_(ok_ev(choices=[{"index": 0, "delta": {"reasoning_details": [{"type": "reasoning.image", "index": 0}]}}]))], "of type reasoning.image"),
            ("a reasoning block that goes on after another started", [line_(ok_ev(choices=[{"index": 0, "delta": {"reasoning_details": [
                {"type": "reasoning.text", "text": "a", "index": 0}, {"type": "reasoning.encrypted", "data": "z", "index": 1}, {"type": "reasoning.text", "text": "b", "index": 0}]}}]))], "went on after another one started"),
            ("a cost that is not a number", [line_(ok_ev()), line_({"choices": [{"delta": {}, "finish_reason": "stop"}], "usage": {"cost": "0.01"}})], "cost is not a number of dollars in range")]:
        r_, got = over_network([lines_ + [line_(stop_ev) if "usage" not in json.dumps(lines_[-1].decode()) else b"", b"data: [DONE]\n"]], lambda r: raises(lambda: r.call(1)))
        checkf(f"the stream fails on {name_}", lambda: ("does not read" in (got or ""), why_ in (got or ""), r_.cost_unknown), (True, True, True))
    for name_, body_, why_ in [("a line that is not data", [line_(ok_ev()), b"event: ping\n"], "not data"),
                               ("data after the end mark", [line_(ok_ev()), line_(stop_ev), b"data: [DONE]\n", line_(ok_ev())], "after the stream's end mark"),
                               ("a line that is not UTF-8", [line_(ok_ev()), b"data: {\"x\": \"\xff\"}\n"], "not UTF-8"),
                               ("NaN as a number", [line_(ok_ev()), b'data: {"usage": {"cost": NaN}}\n'], "NaN is not a JSON number")]:
        r_, got = over_network([body_ + [b"data: [DONE]\n"]], lambda r: raises(lambda: r.call(1)))
        checkf(f"the stream fails on {name_}", lambda: ("does not read" in (got or ""), why_ in (got or "")), (True, True))
    r_, got = over_network([[line_(ok_ev()), line_(stop_ev)]], lambda r: raises(lambda: r.call(1)))
    checkf("a stream with an end reason but no end mark was cut", lambda: ("before its end mark" in (got or ""), r_.cost_unknown), (True, False))
    # Gemini 4 Neon (#5536): a usage that is not an object, in an error event, never hides the API's error.
    for bad_ in ([1, 2], "bad", 123):
        r_, got = over_network([[line_({"usage": bad_, "error": {"code": 429, "message": "Rate limited"}})]], lambda r: raises(lambda: r.call(1)))
        checkf(f"a usage {json.dumps(bad_)} in an error event never hides the error", lambda: ("Rate limited" in (got or ""), "usage is not an object" in (got or "")), (True, True))
    # Gemini 4 Neon (#5536): the closing counts are ASCII digits only.
    checkf("a count in Arabic-Indic digits is out of form", lambda: review.full_check("x\nVEREDITO: READY\nACHADOS: \u0660\nPREEXISTENTES: \u0660")[0], "bad")
    checkf("a count in full-width digits is out of form", lambda: review.conf_check(ok_conf.replace("ABERTOS: 0", "ABERTOS: \uff10"), first)[0], "bad")
    # Terra (#5536): search does not follow a link, so it refuses a path through one and names the links it did not search.
    os.makedirs(os.path.join(trees, "head/ln/real")); real_open(os.path.join(trees, "head/ln/real/f.ts"), "w").write("needle\n")
    os.symlink("real", os.path.join(trees, "head/ln/alias"))
    tl = review.Tools(trees, "the PR's code")
    checkf("a search through a link is refused, naming where it leads", lambda: (tl.search("needle", "head/ln/alias/").startswith("error:"), '"real"' in tl.search("needle", "head/ln/alias/")), (True, True))
    checkf("a search over a folder with a link names the link it did not search", lambda: ("head/ln/real/f.ts" in tl.search("needle", "head/ln/"), '"head/ln/alias" -> "real"' in tl.search("needle", "head/ln/")), (True, True))
    checkf("list_dir shows the link as a link", lambda: "alias -> \"real\"" in tl.list_dir("head/ln"), True)
    shutil.rmtree(os.path.join(trees, "head/ln"))
    # Terra (#5536): a Ctrl-C right after a folder is made never leaves it behind: making and recording it is one step.
    for which_ in ("dest", "head"):
        dest_ = os.path.join(tmp, f"sigint-{which_}")
        target_ = dest_ if which_ == "dest" else os.path.join(dest_, "head")
        def mkdir_then_sigint(path, *a, **k):
            real_mkdir(path, *a, **k)
            if path == target_: os.kill(os.getpid(), review.signal.SIGINT)
        os.mkdir = mkdir_then_sigint
        try: got = try_(lambda: review.make_trees(repo, head, base, dest_))
        finally: os.mkdir = real_mkdir
        checkf(f"a Ctrl-C right after {which_}/ is made leaves nothing behind", lambda: (str(got).startswith("raised KeyboardInterrupt"), os.path.exists(dest_)), (True, False))

    print("corrections of the conferences of #5536 (20 of these checks failed on the code before them; the rest guard the same findings)")
    # Terra A1: a key twice in one object is no reply this program can read: the later cost never replaces the earlier one.
    r_, got = over_network([[line_(ok_ev()), (b'data: {"id": "gen-s", "object": "chat.completion.chunk", "created": 1, "model": "m", "provider": "p", '
                                               b'"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}], "usage": {"cost": 0.90, "cost": 0.01}}\n'), b"data: [DONE]\n"]],
                           lambda r: raises(lambda: r.call(1)))
    checkf("a key twice in one object fails the call, its cost marked unknown", lambda: ("the key \"cost\" twice in one object" in (got or ""), r_.cost_unknown), (True, True))
    # Terra A2 and Gemini N2: the failure keeps both ids that differ, at their longest, and the line.
    r_, got = over_network([[line_(ok_ev(id="a" * 300)), line_(ok_ev(id="b" * 300)), b"data: [DONE]\n"]], lambda r: raises(lambda: r.call(1)))
    checkf("a failure keeps both ids that differ, 300 characters each, and the line", lambda: ("b" * 300 in (got or ""), "the line:" in (got or "")), (True, True))
    r_, got = over_network([[line_({"usage": "bad", "error": {"code": 500, "message": "m" * 300}})]], lambda r: raises(lambda: r.call(1)), max_turns=1)
    checkf("a long API error in an event out of shape keeps the API's error and the shape problem", lambda: ("m" * 300 in (got or ""), "usage is not an object" in (got or "")), (True, True))
    # Terra N9: a reasoning detail whose type is not a text, in an error event, never hides the API's error.
    r_, got = over_network([[line_({"choices": [{"index": 0, "delta": {"reasoning_details": [{"type": [], "index": 0}]}}], "error": {"code": 429, "message": "Rate limited"}})]],
                           lambda r: raises(lambda: r.call(1)))
    checkf("a reasoning detail of type [] in an error event never hides the error, and marks the cost unknown",
           lambda: ("Rate limited" in (got or ""), "not in the stream's shape" in (got or ""), r_.cost_unknown), (True, True, True))
    # Terra N11: a block's signature comes once; a second one fails the call, never joined to the first.
    sig_ = {"type": "reasoning.encrypted", "data": "z", "signature": "signed-value", "index": 0}
    r_, got = over_network([[line_(ok_ev(choices=[{"index": 0, "delta": {"reasoning_details": [sig_]}}])),
                             line_(ok_ev(choices=[{"index": 0, "delta": {"reasoning_details": [{"type": "reasoning.encrypted", "signature": "signed-value", "index": 0}]}}])),
                             line_(stop_ev), b"data: [DONE]\n"]], lambda r: raises(lambda: r.call(1)))
    checkf("a second signature in one reasoning block fails the call", lambda: "a reasoning block brings its signature twice" in (got or ""), True)
    # Terra N13 and Gemini N5: a value of another type fails the call, an empty one included.
    for name_, ev_ in [("choices false", ok_ev(choices=False)), ("choices 0", ok_ev(choices=0)), ("choices {}", ok_ev(choices={})), ('choices ""', ok_ev(choices="")),
                       ("reasoning details 0", ok_ev(choices=[{"index": 0, "delta": {"reasoning_details": 0}}])),
                       ("tool calls {}", ok_ev(choices=[{"index": 0, "delta": {"tool_calls": {}}}])),
                       ("a function []", ok_ev(choices=[{"index": 0, "delta": {"tool_calls": [{"index": 0, "id": "c", "type": "function", "function": []}]}}])),
                       ("a choice index false", ok_ev(choices=[{"index": False, "delta": {}}]))]:
        r_, got = over_network([[line_(ev_), line_(stop_ev), b"data: [DONE]\n"]], lambda r: raises(lambda: r.call(1)))
        checkf(f"the stream fails on {name_}", lambda: "does not read" in (got or ""), True)
    # Gemini N5: a zero cost out of range (0e20) fails at once: the text of its reply is never kept.
    r_ = None
    def zero_e20(r):
        try: r.call(1)
        except (ValueError, SystemExit, RuntimeError): pass
        return r.last_text
    r_, got = over_network([[line_(ok_ev(choices=[{"index": 0, "delta": {"content": "leaked answer"}}])),
                             b'data: {"choices": [{"delta": {}, "finish_reason": "stop"}], "usage": {"cost": 0e20}}\n', b"data: [DONE]\n"]], zero_e20)
    checkf("a cost of 0e20 fails the call, and the reply's text is never kept", lambda: (got, r_.cost_unknown), ("", True))
    # Gemini N1: a reasoning block with another id is another block, even at the same index, type and format.
    two_ = [{"type": "reasoning.summary", "summary": "s1", "format": "openai-responses-v1", "id": "rs_1", "index": 0},
            {"type": "reasoning.summary", "summary": "s2", "format": "openai-responses-v1", "id": "rs_2", "index": 0}]
    r_, got = over_network([[line_(ok_ev(choices=[{"index": 0, "delta": {"reasoning_details": [x]}}])) for x in two_] + [line_(stop_ev), b"data: [DONE]\n"]],
                           lambda r: r._call())
    checkf("two reasoning blocks at the same index with two ids are read as two blocks", lambda: [b.get("id") for b in got["reasoning"]], ["rs_1", "rs_2"])
    # Terra A3 and Gemini N3: search finds a link by the real path of the folder it searches, however the path is written.
    os.makedirs(os.path.join(trees, "head/ln/real")); real_open(os.path.join(trees, "head/ln/real/f.ts"), "w").write("needle\n")
    os.symlink("real", os.path.join(trees, "head/ln/alias")); real_open(os.path.join(trees, "head/ln/alias_real.ts"), "w").write("needle\n")
    os.makedirs(os.path.join(trees, "head/ln/a")); os.symlink("real", os.path.join(trees, "head/ln/ab"))
    tl = review.Tools(trees, "the PR's code")
    for glob_ in ("head/ln/./alias/", "head//ln/alias/", "head/ln/real/../alias/"):
        checkf(f"a search through a link written as {glob_} is refused", lambda: tl.search("needle", glob_).startswith("error:"), True)
    checkf("a search of head/./ln/ names the links it did not search", lambda: '"head/ln/alias" -> "real"' in tl.search("needle", "head/./ln/"), True)
    checkf("a wildcard after a link's name searches the files it matches", lambda: '"head/ln/alias_real.ts":1:needle' in tl.search("needle", "head/ln/alias*"), True)
    checkf("a wildcard after a folder's name names the link it did not search", lambda: '"head/ln/ab" -> "real"' in tl.search("needle", "head/ln/a*"), True)
    shutil.rmtree(os.path.join(trees, "head/ln"))
    # Terra N10 and Gemini N4: the note of the links is short, and a result with it stays within the size limit.
    os.makedirs(os.path.join(trees, "head/big/t"))
    for i in range(40): real_open(os.path.join(trees, f"head/big/f{i}.txt"), "w").write(("match " + "x" * 90 + "\n") * 40)
    for i in range(30): os.symlink("t" * 1 + "/" + "y" * 200, os.path.join(trees, "head/big/" + f"l{i:02d}" + "z" * 200))
    tl = review.Tools(trees, "the PR's code")
    res_ = tl.search("match", "head/big/")
    checkf("a search with many matches and many links stays within the size limit, naming how many links", lambda: (len(res_) <= review.MAX_TOOL_CHARS, "30 link(s)" in res_, "more (list_dir shows them)" in res_), (True, True, True))
    checkf("a search with no match and many links is short", lambda: len(tl.search("nothing-here", "head/big/")) < 1_200, True)
    shutil.rmtree(os.path.join(trees, "head/big"))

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
