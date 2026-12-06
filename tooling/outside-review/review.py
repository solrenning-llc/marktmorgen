# One review of one PR by one outside model, called through the OpenRouter API (AGENTS.md, rule RA (c)).
#
#   python3 -I tooling/outside-review/review.py full|conference --git <repository> --pr N --head <sha> --base <sha>
#       --model <id> --provider '<json>' --max-tokens N --budget <usd> --max-turns N --out <folder> --label <name>
#       [conference: --reviewed <sha> --answer <file> --review completa|conferencia[!why]:<sha>=<file> ...]
#       [--fake <file>]
#
# full: the complete review. The request is docs/outside-review-api-full-request.md with its markers filled, the diff
#   from the base to the head last, so nothing inside the diff is ever taken for a marker.
# conference: the conference of rule DC (e). The request is docs/outside-review-api-conference-request.md with its
#   markers filled and its four blocks pasted as they are: this reviewer's reviews and conferences of the PR, whole, as
#   published (a run that did not count is marked with its reason), the author's answer, the diff from the base to the
#   reviewed head and the diff from the reviewed head to the current head.
#
# The reviewer reads two copies of the repository, head/ and base/, written from git's own tree (no .git folder), through three
# read-only tools: read_file, search and list_dir. It has no internet and runs nothing. Every run has a cost ceiling
# (--budget) and a turn ceiling (--max-turns): when one is reached, the limit notice of
# docs/outside-review-api-limit-notices.md is sent for the model to conclude, and the run is recorded as cut. The hard
# spending limit is the key's own, set by the owner. This program never reads a key: it sends "Bearer placeholder", and
# the session's network adds the key.
#
# Output, in --out: <label>-request.md (the request sent), <label>-answer.md, <label>-messages.json,
# <label>-log.jsonl and <label>-run.json (the record that publish.py turns into the record comment). An existing
# <label>-run.json is never overwritten: a new run takes a new label.
# --fake <file> replays canned replies (a JSON list of {"text", "calls": [{"name", "args"}], "cost", "finish"}) with no
# network call, for the tests and for a rehearsal.
import argparse, hashlib, http.client, json, math, os, re, shutil, subprocess, sys, time, urllib.error, urllib.request

URL = "https://openrouter.ai/api/v1/chat/completions"
EFFORT = "high"
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT_REPO = os.path.dirname(os.path.dirname(HERE))
FULL_REQUEST = "docs/outside-review-api-full-request.md"
CONFERENCE_REQUEST = "docs/outside-review-api-conference-request.md"
NOTICES = "docs/outside-review-api-limit-notices.md"
TREE_NAMES = ("head", "base")
FULL_REQUEST_TESTS = "docs/outside-review-api-full-request-tests.md"
CONFERENCE_REQUEST_TESTS = "docs/outside-review-api-conference-request-tests.md"
MAX_TOOL_CHARS = 60_000      # one result
MAX_ROUND_CHARS = 150_000    # all the results of one round
MAX_LINE_CHARS = 1_500       # one matching line of a search
WAITS = [15, 45, 90, 150, 240, 300, 300, 300]
BLOCKS = ("SUAS REVISÕES", "RESPOSTA DO AUTOR", "DIFF DO PR", "DIFF DA CORREÇÃO")
# A count has at most six digits: a longer one is out of form, never read as a number.
PATS = (r"VEREDITO: (READY|CHANGES)", r"ABERTOS: (\d{1,6})", r"INDEFINIDOS: (\d{1,6})", r"NOVOS: (\d{1,6})", r"FORA: (\d{1,6})")
FULL_PATS = (r"VEREDITO: (READY|CHANGES|CONFERIR)", r"ACHADOS: (\d{1,6})", r"PREEXISTENTES: (\d{1,6})")
NUDGE = ("Sua resposta não trouxe chamada de ferramenta nem a resposta final. Continue: use as ferramentas ou escreva a "
         "resposta final no formato pedido, terminando pelas três linhas.")
WRONG = {"bad": "as últimas cinco linhas não estão na forma pedida (VEREDITO, ABERTOS, INDEFINIDOS, NOVOS e FORA, nesta ordem, cada "
                "linha só com a palavra, os dois-pontos e o valor, e nada depois delas)",
         "first-line": "a primeira linha não é exatamente a linha pedida",
         "incoherent": "o veredito não combina com os quatro números (READY só quando os quatro são zero; CHANGES nos outros casos)"}
REFUSED = "error: the reading limit of this review was reached; write the final answer now, without calling tools."
OVER_ROUND = "error: this round's reading limit was reached; ask for this again in the next round."
RUNNER = None   # what runs one test: sandbox.run, loaded only for a review with tests; the tests set a stand-in
sha256 = lambda b: hashlib.sha256(b if isinstance(b, bytes) else b.encode("utf-8")).hexdigest()
# The program's SHA-256 is read when it is loaded, the code that runs, and read again at the end of a run: a file changed
# during the run is recorded as such, never named by the new file's SHA-256.
PROGRAM_SHA256 = sha256(open(os.path.abspath(__file__), "rb").read())


class Permanent(Exception): pass


def notices(repo=ROOT_REPO):
    """The two limit notices, read from the reviewed document: {"full": ..., "conference": ...}."""
    text = open(os.path.join(repo, NOTICES), encoding="utf-8").read()
    parts = re.split(r"(?m)^===== (REVISÃO COMPLETA|CONFERÊNCIA) =====$", text)
    assert parts[1::2] == ["REVISÃO COMPLETA", "CONFERÊNCIA"], "the notices document needs its two sections, in order"
    full, conf = (p.strip() for p in parts[2::2])
    assert full and conf
    return {"full": full, "conference": conf}


def git(repo, *args):
    return subprocess.run(["git", *args], cwd=repo, capture_output=True, text=True, encoding="utf-8", errors="replace", check=True).stdout


def diff(repo, a, b):
    """The diff from a to b as text, whatever .gitattributes says: no external diff, no text conversion, and a file git
    would call binary shown as text."""
    return git(repo, "diff", "--no-ext-diff", "--no-textconv", "--text", a, b)


def make_trees(repo, head, base, dest, reviewed=None):
    """head/ and base/ under dest, and revisado/ when reviewed is given, each the repository at that commit, every
    tracked file as committed (no .git folder). A folder already there is refused, never removed."""
    # On a failure, every copy this call made is removed, and dest if this call made it and it is left empty; a folder
    # that already existed is never removed (write_tree refuses it).
    made, dest_new = [], not os.path.lexists(dest)
    try:
        for name, sha in (("head", head), ("base", base)) + ((("revisado", reviewed),) if reviewed else ()):
            target = os.path.join(dest, name)
            try: write_tree(repo, sha, target)
            except Exception as e:
                if not getattr(e, "existed", False): made.append(target)
                raise
            made.append(target)
    except Exception:
        for t in made: shutil.rmtree(t, ignore_errors=True)
        if dest_new:
            try: os.rmdir(dest)
            except OSError: pass
        raise


def write_tree(repo, sha, target):
    """The commit's tree, read from git's objects, so .gitattributes (export-ignore, export-subst, filters) changes
    nothing: every tracked file, byte for byte, with its executable bit; a link stays a link if it stays inside the tree;
    a submodule is an empty folder."""
    os.makedirs(os.path.dirname(target) or ".", exist_ok=True)
    try: os.mkdir(target)   # one step: a folder already there, even one made by another run at this moment, is refused
    except FileExistsError:
        e = ValueError(f"{target} already exists: it is never removed or mixed into"); e.existed = True; raise e
    root = os.path.realpath(target)
    listing = subprocess.run(["git", "ls-tree", "-r", "-z", "--full-tree", sha], cwd=repo, capture_output=True, check=True).stdout
    entries = []
    for item in listing.split(b"\0"):
        if not item: continue
        meta, path = item.split(b"\t", 1)
        mode, kind, obj = meta.decode().split(" ")
        path = path.decode("utf-8", "surrogateescape")
        full = os.path.realpath(os.path.join(root, path))
        if os.path.isabs(path) or not full.startswith(root + os.sep) or ".git" in path.split("/"): raise ValueError(f"unsafe path in the tree: {path!r}")
        entries.append((mode, kind, obj, path))
    blobs = [e for e in entries if e[1] == "blob"]
    data = subprocess.run(["git", "cat-file", "--batch"], cwd=repo, input=b"".join(e[2].encode() + b"\n" for e in blobs),
                          capture_output=True, check=True).stdout
    pos, links = 0, []
    for mode, kind, obj, path in entries:
        full = os.path.join(root, path)
        os.makedirs(os.path.dirname(full), exist_ok=True)
        if kind == "commit":
            os.makedirs(full, exist_ok=True); continue
        nl = data.index(b"\n", pos)
        got, _, size = data[pos:nl].decode().split(" ")
        assert got == obj, "git cat-file answered out of order"
        body = data[nl + 1:nl + 1 + int(size)]; pos = nl + 1 + int(size) + 1
        if mode == "120000":
            links.append((path, body.decode("utf-8", "surrogateescape"))); continue
        with open(full, "wb") as f: f.write(body)
        os.chmod(full, 0o755 if mode == "100755" else 0o644)
    # Links are made after every file, and checked once all of them exist, so neither a file written through a link nor
    # a chain of links can lead out of the tree.
    for path, link in links:
        if os.path.isabs(link): raise ValueError(f"the link {path} leads out of the tree")
        os.symlink(link, os.path.join(root, path))
    for path, link in links:
        to = os.path.realpath(os.path.join(root, path))
        if not (to == root or to.startswith(root + os.sep)): raise ValueError(f"the link {path} leads out of the tree")


class Tools:
    """The reviewer's read-only tools, confined to head/ and base/ under root."""

    def __init__(self, root, head_is, names=TREE_NAMES, max_runs=0, node_modules=None, runner=None):
        """names: the trees, head/ and base/, and revisado/ in a conference with tests. max_runs: the test runs allowed;
        0 gives no run_test tool. runner: what runs one test (sandbox.run; the tests pass a stand-in)."""
        self.root = os.path.realpath(root)
        self.names = tuple(names)
        assert all(os.path.isdir(os.path.join(self.root, t)) for t in self.names), "the trees folder needs " + ", ".join(t + "/" for t in self.names)
        self.head_is = head_is
        self.listed = "head/, revisado/ or base/" if "revisado" in self.names else "head/ or base/"
        self.max_runs, self.node_modules, self.runner, self.test_runs = max_runs, node_modules, runner, []

    def inside(self, path):
        p = os.path.realpath(os.path.join(self.root, str(path)))
        if p != self.root and not p.startswith(self.root + os.sep): raise ValueError("path outside the folder")
        rel = p[len(self.root):]
        if not (rel == "" or any(rel == "/" + t or rel.startswith("/" + t + "/") for t in self.names)):
            raise ValueError("paths start with " + self.listed)
        # The copies hold only tracked files (write_tree), so a tracked node_modules/ is read like any other folder.
        if "/.git/" in rel + "/": raise ValueError("path not allowed")
        return p

    # Every result is cut on a line boundary and says what it left out, so a cut is never read as the end of a file,
    # of a folder or of the matches.
    def read_file(self, path, start_line=1, end_line=None):
        p = self.inside(path)
        if os.path.isdir(p): return f"error: {path} is a directory; use list_dir"
        lines = open(p, encoding="utf-8", errors="replace").read().split("\n")
        s = max(1, int(start_line or 1))
        e = min(len(lines), int(end_line) if end_line else s + 399)
        if e < s: return f"{path} has {len(lines)} lines; lines {s}-{e} is an empty range"
        out, used, last = [], 0, s - 1
        for i in range(s, e + 1):
            row = f"{i}\t{lines[i-1]}"
            if out and used + len(row) + 1 > MAX_TOOL_CHARS: break
            if len(row) > MAX_TOOL_CHARS:
                row = row[:MAX_TOOL_CHARS] + f" [line {i} cut at 60,000 characters: the rest of this line was not returned and this tool cannot show it; search can find text in it]"
            out.append(row); used += len(row) + 1; last = i
        note = "" if last == e else f"\n[cut at the size limit: lines {last + 1}-{e} were not returned; call again with start_line={last + 1}]"
        if last == e and e < len(lines) and not end_line: note = f"\n[the file continues: {len(lines) - e} more lines, from start_line={e + 1}]"
        return f"{path} lines {s}-{last} of {len(lines)}\n" + "\n".join(out) + note

    def search(self, pattern, path_glob="head/"):
        glob = path_glob or "head/"
        if glob in self.names: glob += "/"
        if not any(glob.startswith(t + "/") for t in self.names): return "error: path_glob must start with " + self.listed
        if ".." in glob.split("/") or ".git" in glob.split("/"): return "error: path not allowed"
        if not pattern: return "error: empty pattern"
        fixed = re.split(r"[*?\[]", glob)[0]
        probe = fixed if (fixed.endswith("/") or os.path.exists(os.path.join(self.root, fixed))) else os.path.dirname(fixed)
        if not os.path.exists(os.path.join(self.root, probe)): return f"error: nothing exists at {probe} (check the path with list_dir)"
        r = subprocess.run(["git", "grep", "--no-index", "-n", "-I", "-P", "--max-count=50", "-e", pattern, "--", glob, ":(exclude,glob)**/.git/**"],
                           cwd=self.root, capture_output=True, text=True, encoding="utf-8", timeout=120, errors="replace")
        if r.returncode not in (0, 1) or (not r.stdout and r.stderr.strip()): return "error: " + r.stderr.strip()[:400]
        if not r.stdout: return "(no matches)"
        rows = r.stdout.rstrip("\n").split("\n")
        out, used = [], 0
        for row in rows:
            if len(row) > MAX_LINE_CHARS: row = row[:MAX_LINE_CHARS] + " [long line cut: read_file shows it whole]"
            if used + len(row) + 1 > MAX_TOOL_CHARS - 12_000: break
            out.append(row); used += len(row) + 1
        else:
            return "\n".join(out)
        rest = {}
        for row in rows[len(out):]:
            f = row.split(":", 1)[0]; rest[f] = rest.get(f, 0) + 1
        tail, used2 = [], 0
        for f, c in rest.items():
            item = f"{f} ({c})"
            if used2 + len(item) + 2 > 10_000: tail.append(f"... and {len(rest) - len(tail)} more files"); break
            tail.append(item); used2 += len(item) + 2
        return ("\n".join(out) + f"\n[cut at the size limit: {len(out)} of {len(rows)} matching lines shown. Matching lines not shown, "
                f"by file (count): " + ", ".join(tail) + ". Narrow the pattern or the path_glob to see them.]")

    def list_dir(self, path="head", contains="", start=1):
        p = self.inside(path or "head")
        if not os.path.isdir(p): return f"error: {path} is not a directory"
        names = sorted(n + ("/" if os.path.isdir(os.path.join(p, n)) else "") for n in os.listdir(p) if n != ".git")
        if contains: names = [n for n in names if str(contains).lower() in n.lower()]
        s = max(1, int(start or 1)); page = names[s - 1:s - 1 + 800]
        head = f"{path}: entries {s}-{s - 1 + len(page)} of {len(names)}" + (f" whose name contains '{contains}'" if contains else "")
        more = "" if s - 1 + len(page) >= len(names) else f"\n[more entries: call again with start={s + len(page)}, or pass contains to filter by name]"
        return head + "\n" + "\n".join(page) + more

    def run_test(self, tree, path, args=None, write_files=None, copy_from_other_tree=None, module="esm"):
        if tree not in self.names: return "error: tree is " + " or ".join(self.names)
        if len(self.test_runs) >= self.max_runs: return f"error: the limit of {self.max_runs} test runs of this review was reached"
        other = "base" if tree == "head" else "head"   # base/ and revisado/ copy from head/
        t0, rep = time.time(), {}
        try:
            out = self.runner(os.path.join(self.root, tree), path, args=args or [], write_files=write_files or [],
                              copy_from=os.path.join(self.root, other), copy_files=copy_from_other_tree or [],
                              module=module or "esm", node_modules=self.node_modules, report=rep)
        except Exception as e:
            out = f"error: {e}"
        if write_files or copy_from_other_tree:
            out += (f"\n[this run wrote or copied files into {tree}/"
                    + (f" (files of {tree}/ replaced: {', '.join(rep['changed_tree_files'])})" if rep.get("changed_tree_files") else "")
                    + f": it did not run {tree}/ as it is; for the test of head/, run it with nothing written or copied]")
        self.test_runs.append({"tree": tree, "path": path, "args": args or [], "module": module or "esm",
                               "copied_from_other_tree": copy_from_other_tree or [],
                               "written": [{"path": f.get("path"), "sha256": sha256(str(f.get("content", ""))), "content": str(f.get("content", ""))} for f in (write_files or [])],
                               "changed_tree_files": rep.get("changed_tree_files", []),
                               "exit_codes": [int(x) for x in re.findall(r"exit code (\d+)", out)], "secs": int(time.time() - t0),
                               "output_sha256": sha256(out), "output": out})
        return f"run {len(self.test_runs)} of at most {self.max_runs}\n" + out

    def table(self):
        t = {"read_file": self.read_file, "search": self.search, "list_dir": self.list_dir}
        if self.max_runs: t["run_test"] = self.run_test
        return t

    def declarations(self):
        decls = [
            {"name": "read_file", "description": "Read lines of a file (numbered). The path starts with head/ (" + self.head_is + ") or base/ (the code before the PR). Without end_line, 400 lines from start_line are returned. A result is cut at 60,000 characters, on a line boundary, and then says from which line to continue.",
             "parameters": {"type": "object", "properties": {"path": {"type": "string"}, "start_line": {"type": "integer"}, "end_line": {"type": "integer"}}, "required": ["path"]}},
            {"name": "search", "description": "Search file contents with a Perl-compatible regular expression (git grep -P; case-sensitive unless the pattern starts with (?i)). By default only head/ is searched. path_glob limits the search and must start with head/ or base/, e.g. 'head/lib/*.ts' or 'base/'. At most 50 matches per file. A long result is cut and then lists the files whose matches were not shown.",
             "parameters": {"type": "object", "properties": {"pattern": {"type": "string"}, "path_glob": {"type": "string"}}, "required": ["pattern"]}},
            {"name": "list_dir", "description": "List a directory, 800 entries at a time. The path starts with head/ or base/. contains keeps only the names that contain that text (useful in large folders such as head/tests); start is the number of the first entry to return.",
             "parameters": {"type": "object", "properties": {"path": {"type": "string"}, "contains": {"type": "string"}, "start": {"type": "integer"}}, "required": ["path"]}},
        ]
        if self.max_runs:
            decls.append({"name": "run_test", "description": "Run one test file in a throwaway copy of head/ or base/, with no network, as an unprivileged user, with a 10-minute limit. The command is chosen by the file's name: a tests/*.test.ts file runs exactly as the repository's test runner runs one file in CI (esbuild, CommonJS, the test aliases and environment of tests/test-config.mjs); another .ts file is bundled with esbuild and run with node (module esm, or cjs); a .mjs, .js or .cjs file runs with node; a .py file with python3, as CI runs it. args are passed to the file. write_files writes files into the copy before the run (for example a short probe test of your own, or a changed line); copy_from_other_tree copies files from the other tree into the copy (for example the PR's test from head/ into base/, to see whether it fails before the change). Nothing you write or copy is kept: every run starts from a fresh copy. Returns the exit code, the lines that report a failure anywhere in the output, and the end of the output.",
                "parameters": {"type": "object", "properties": {
                    "tree": {"type": "string", "enum": list(self.names)},
                    "path": {"type": "string", "description": "the file to run, relative to the tree, e.g. tests/agent-mail-tool.test.ts"},
                    "args": {"type": "array", "items": {"type": "string"}},
                    "write_files": {"type": "array", "items": {"type": "object", "properties": {"path": {"type": "string"}, "content": {"type": "string"}}, "required": ["path", "content"]}},
                    "copy_from_other_tree": {"type": "array", "items": {"type": "string"}},
                    "module": {"type": "string", "enum": ["esm", "cjs"]}}, "required": ["tree", "path"]}})
        if "revisado" in self.names:   # the conference with tests: a third tree, the repository at the reviewed head
            note = " revisado/ is the repository at the reviewed head (before the correction); copy_from_other_tree copies from head/ into base/ or revisado/."
            for d in decls:
                d["description"] = d["description"].replace("head/ or base/", self.listed) + (note if d["name"] in ("read_file", "run_test") else "")
        return [{"type": "function", "function": d} for d in decls]


def full_request(template, pr, head, base, rounds, diff, runs=None):
    """runs: the most test runs allowed, for the request with tests ({{RUNS}}); None for the read-only request."""
    assert diff.strip(), "empty diff"
    text = template
    for k, v in (("{{PR}}", str(pr)), ("{{COMMIT}}", head), ("{{BASE}}", base), ("{{ROUNDS}}", str(rounds))) + ((("{{RUNS}}", str(runs)),) if runs is not None else ()):
        assert k in text, k
        text = text.replace(k, v)
    assert text.count("{{DIFF}}") == 1 and "{{" not in text.replace("{{DIFF}}", ""), "a marker was left in the request"
    return text.replace("{{DIFF}}", diff)   # last, so nothing inside the diff is ever taken for a marker


def review_block(spec, pr):
    """One entry of SUAS REVISÕES from "completa|conferencia|focal[!why]:<sha>=<file>". The text is pasted as written."""
    m = re.fullmatch(r"(completa|conferencia|focal)(?:!(.+?))?:([0-9a-f]{40})=(.+)", spec)
    if not m: raise ValueError(f"a review is completa|conferencia|focal[!why]:<40-character head>=<file>, not {spec!r}")
    kind, why, sha, path = m.groups()
    name = {"completa": "Revisão completa", "conferencia": "Conferência", "focal": "Revisão focal"}[kind]
    review = open(path, encoding="utf-8", newline="").read()
    # A run that did not count is pasted whole, as published, whatever its form (RA (c)), and so is a focal review (DC (e)),
    # which may have been written on the owner's computer, with no closing lines; a review or conference that counted has
    # its verdict.
    assert review.strip(), f"{path} is empty"
    assert why or kind == "focal" or re.search(r"(?m)^VEREDITO: (READY|CHANGES|CONFERIR)\r?$", review), f"{path} has no closing verdict"
    mark = f" Esta execução não contou: {why}." if why else ""
    return f"{name} do PR #{pr}, feita por você no head {sha}.{mark} Como foi escrita:\n\n" + review


def conference_request(template, pr, head, reviewed, base, rounds, reviews, answer, prdiff, fixdiff, runs=None):
    assert reviews, "a conference needs this reviewer's earlier reviews"
    assert prdiff.strip(), "empty diff from the base to the reviewed head"
    if not fixdiff.strip(): fixdiff = "vazio: o autor não mudou nenhum arquivo"
    text = template
    for k, v in (("@@PR@@", str(pr)), ("@@HEAD_REVISADO@@", reviewed), ("@@HEAD@@", head), ("@@BASE@@", base), ("@@ROUNDS@@", str(rounds))) + ((("@@RUNS@@", str(runs)),) if runs is not None else ()):
        assert k in text, k
        text = text.replace(k, v)
    # The pasted texts are kept as written; only the line break that ends a diff is left out, so the block ends cleanly.
    blocks = {"@@REVISOES@@": "\n\n".join(reviews), "@@RESPOSTA@@": answer, "@@PRDIFF@@": prdiff.rstrip("\n"), "@@FIXDIFF@@": fixdiff.rstrip("\n")}
    for k in blocks: assert text.count(k) == 1, k
    # The structure is checked on the template, before pasting: a pasted review, answer or diff may quote a header line.
    check_conference_request(text, pr, head, rounds)
    assert all(v.strip() for v in blocks.values()), "a block of the request is empty"
    # One pass, so a pasted block that holds marker-like text (a PR that changes the request texts) stays as it is.
    return re.sub("|".join(map(re.escape, blocks)), lambda m: blocks[m.group(0)], text)


def first_line(pr, head):
    return f"Conferência do PR #{pr} no head {head}"


def check_conference_request(request, pr, head, rounds):
    own = re.split(r"(?m)^===== SUAS REVISÕES =====$", request)   # a line of its own: a pasted diff may quote the header
    assert len(own) == 2, "the request needs exactly one SUAS REVISÕES block"
    assert own[0].count(first_line(pr, head)) == 1, "the request does not name this PR and head as the first line of the answer"
    # Checked before the blocks are pasted, so only the part before them can hold an unfilled marker.
    assert not re.search(r"@@[A-Z_]+@@", own[0]) and "{{" not in own[0], "a marker was left in the request"
    assert f"no máximo {rounds} rodadas" in own[0], "the request names another reading limit"
    blocks = re.split(r"(?m)^===== (SUAS REVISÕES|RESPOSTA DO AUTOR|DIFF DO PR|DIFF DA CORREÇÃO) =====$", request)
    assert tuple(blocks[1::2]) == BLOCKS, "the request needs its four blocks, once each and in order"
    assert [b.strip() for b in blocks[2::2]] == ["@@REVISOES@@", "@@RESPOSTA@@", "@@PRDIFF@@", "@@FIXDIFF@@"], "each block holds only its marker"


def lines_of(text):
    """The answer's lines as written: a CRLF line end is a line end, and one final line break is left out."""
    t = text.replace("\r\n", "\n")
    return (t[:-1] if t.endswith("\n") else t).split("\n")


def conf_check(text, first):
    """The form of a conference answer: its first line, its five closing lines and a verdict that matches the numbers."""
    rows = lines_of(text)
    first_ok = rows[0] == first
    tail = rows[-5:]
    m = [re.fullmatch(p, l) for p, l in zip(PATS, tail)] if len(tail) == 5 else [None]
    if not all(m): return "bad", None, first_ok, [None]
    nums = [int(x.group(1)) for x in m[1:]]
    fmt = "ok" if (m[0].group(1) == "READY") == (sum(nums) == 0) else "incoherent"
    if fmt == "ok" and not first_ok: fmt = "first-line"
    return fmt, nums, first_ok, m


def full_check(text):
    """The form of a complete review: its three closing lines, with CHANGES exactly when there is a finding."""
    tail = lines_of(text)[-3:]
    m = [re.fullmatch(p, l) for p, l in zip(FULL_PATS, tail)] if len(tail) == 3 else [None]
    if not all(m): return "bad", [None]
    v, a = m[0].group(1), int(m[1].group(1))
    return ("ok" if (v == "CHANGES") == (a >= 1) else "incoherent"), m


def again(fmt, first):
    return (f"Sua resposta não está no formato pedido: {WRONG[fmt]}. Envie a resposta inteira de novo (os itens 1 a 4 e o "
            f"fecho), começando exatamente pela linha \"{first}\" e terminando pelas cinco linhas do fecho. Só a resposta que "
            "você enviar agora será lida.")


class Run:
    def __init__(self, a, request, tools, log, fake=None):
        self.a, self.request, self.tools, self.log, self.fake = a, request, tools, log, fake
        self.decls, self.table = tools.declarations(), tools.table()
        self.tot = {"prompt_tokens": 0, "completion_tokens": 0, "cost": 0.0}
        self.gens, self.retries = [], 0
        self.served = self.provider = None
        self.last_text = ""   # the last answer the reviewer wrote (text with no tool call), kept if the run fails after it
        self.last_in_messages = False   # whether that answer is already in the conversation (asked for again)
        self.cost_unknown = False   # a call was paid for but its cost was never read: the total is then a lower bound
        # The loop's own counts live here, so a run that fails keeps them in its record.
        self.turn, self.forced, self.nudges, self.asked_again, self.finish = 0, False, 0, [], None
        self.messages = [{"role": "user", "content": request}]

    @staticmethod
    def new_reply():
        return {"text": "", "calls": [], "usage": {}, "served": None, "provider": None, "gen": None, "reasoning": [], "finish": None, "odd": None}

    @staticmethod
    def has_data(r):
        """Whether a reply brought any generation data: then it was, or may have been, paid for."""
        return bool(r["text"].strip() or r["calls"] or r["gen"] or r["usage"] or r["reasoning"] or r["served"] or r["provider"] or r["finish"])

    def _call(self, tool_choice=None, r=None):
        # The reply is filled in r as it arrives, so the caller keeps what came even when the stream breaks.
        r = self.new_reply() if r is None else r
        if self.fake is not None:
            # Rehearsal: the next canned reply, with no network call and no cost beyond the canned one.
            if not self.fake: raise SystemExit("FAILED: the canned replies ran out")
            f = self.fake.pop(0)
            if f.get("raise"):
                # A rehearsed broken stream: what arrived before the break, then the error.
                r.update({k: v for k, v in f.get("partial", {}).items()})
                raise RuntimeError(f["raise"])
            r.update({"text": f.get("text", ""), "usage": {"prompt_tokens": 0, "completion_tokens": 0, "cost": float(f.get("cost", 0))},
                    "calls": [{"id": f"call_{len(self.messages)}_{i}", "name": c["name"], "args": json.dumps(c.get("args", {}))} for i, c in enumerate(f.get("calls", []))],
                    "served": "fake", "provider": "fake", "gen": None, "reasoning": [], "finish": f.get("finish", "stop"), "odd": None})
            return r
        body = {"model": self.a.model, "messages": self.messages, "stream": True, "provider": self.a.provider, "usage": {"include": True},
                "reasoning": {"effort": EFFORT}, "max_tokens": self.a.max_tokens, "tools": self.decls}
        if tool_choice: body["tool_choice"] = tool_choice
        req = urllib.request.Request(URL, data=json.dumps(body).encode(),
                                     headers={"Authorization": "Bearer placeholder", "Content-Type": "application/json"})
        slots, order, reasoning, done = {}, [], [], False
        active, by_id, active_r = {}, {}, {}

        def fill():
            r["calls"] = [slots[k] for k in order]; r["reasoning"] = list(reasoning)
        with urllib.request.urlopen(req, timeout=1800) as resp:
            for raw in resp:
                line = raw.decode("utf-8", "replace").strip()
                if line == "data: [DONE]": done = True; continue
                if not line or line.startswith(":"): continue
                if not line.startswith("data:"):
                    r["odd"] = r["odd"] or line[:300]; continue
                try: d = json.loads(line[5:])
                except ValueError: d = None
                if not isinstance(d, dict): fill(); raise ValueError(f"unreadable stream line: {line[:200]}")
                if "error" in d:
                    err = d["error"]; code = err.get("code") if isinstance(err, dict) else None
                    msg = f"API error in stream: {json.dumps(err)[:400]}"
                    fill()
                    if isinstance(code, int) and 400 <= code < 500 and code not in (408, 429): raise Permanent(msg)
                    raise RuntimeError(msg)
                # A field sent as null keeps what was already read.
                r["served"] = d.get("model") or r["served"]; r["provider"] = d.get("provider") or r["provider"]; r["gen"] = d.get("id") or r["gen"]
                r["usage"] = d.get("usage") or r["usage"]
                for ch in d.get("choices") or []:
                    r["finish"] = ch.get("finish_reason") or r["finish"]
                    delta = ch.get("delta") or {}
                    r["text"] += delta.get("content") or ""
                    # The turn's reasoning blocks (text, summary or the provider's opaque data) arrive in pieces, kept
                    # in the order they came. A piece joins the last block of its index only when its type and id do
                    # not differ from that block's; otherwise it starts a new block. A field sent as null is skipped.
                    for rd in delta.get("reasoning_details") or []:
                        if not isinstance(rd, dict): continue
                        i = rd.get("index") or 0
                        slot = active_r.get(i)
                        if slot is None or any(rd.get(k) is not None and slot.get(k) is not None and rd.get(k) != slot.get(k) for k in ("type", "id")):
                            slot = {}; reasoning.append(slot); active_r[i] = slot
                        for k, v in rd.items():
                            if v is None: continue
                            if k in ("text", "summary", "data") and isinstance(v, str): slot[k] = (slot.get(k) or "") + v
                            else: slot[k] = v
                    # A tool call arrives in pieces too. A piece with a known id goes to that call; a piece with no id
                    # goes to the call its index holds now (with no index, to the last call); a piece that brings a new
                    # id starts a new call, which its index then holds, unless the call there has no id yet.
                    for tc in delta.get("tool_calls") or []:
                        idx, tid = tc.get("index"), tc.get("id")
                        if tid and tid in by_id: key = by_id[tid]
                        elif idx is not None and idx in active and not (tid and slots[active[idx]]["id"]): key = active[idx]
                        elif idx is None and not tid and order: key = order[-1]
                        else: key = len(order)
                        if key not in slots: slots[key] = {"id": "", "name": "", "args": ""}; order.append(key)
                        if idx is not None: active[idx] = key
                        if tid: by_id[tid] = key
                        slot = slots[key]
                        slot["id"] = tc.get("id") or slot["id"]
                        fn = tc.get("function") or {}
                        slot["name"] = fn.get("name") or slot["name"]
                        slot["args"] += fn.get("arguments") or ""
                    fill()
        fill()
        # A stream that stopped with neither its end mark nor an end reason was cut on the way, not finished.
        if not (done or r["finish"]): raise RuntimeError("the stream ended before its end")
        return r

    def account(self, r, turn, tool_choice, note=None):
        # The call is recorded first (its id, who served it, the log line), so a reply that stops the run below is still
        # in the record.
        usage = r["usage"]
        if r["gen"]: self.gens.append(r["gen"])
        self.served, self.provider = r["served"] or self.served, r["provider"] or self.provider
        self.log.write(json.dumps({"turn": turn, "gen": r["gen"], "served": r["served"], "provider": r["provider"], "usage": usage,
                                   "finish": r["finish"], "tool_choice": tool_choice, "note": note,
                                   "calls": [(c["name"], c["args"][:300]) for c in r["calls"]], "text_chars": len(r["text"]),
                                   "reasoning_blocks": [x.get("type") for x in r["reasoning"]]}) + "\n"); self.log.flush()
        # An answer (text with no tool call) is kept before the cost is checked, so a run that stops here keeps it.
        if r["text"].strip() and not r["calls"]: self.last_text, self.last_in_messages = r["text"], False
        for k in ("prompt_tokens", "completion_tokens"): self.tot[k] += usage.get(k, 0) or 0
        cost = usage.get("cost")
        # A reply that brought no generation data at all (no text, call, id, usage, reasoning, model, provider or end
        # reason: a proxy page, a stream with only keep-alive lines) has no cost to read, and is an empty reply. Any
        # other reply needs its cost.
        if not self.has_data(r): return
        if isinstance(cost, bool) or not isinstance(cost, (int, float)) or not math.isfinite(cost):
            self.cost_unknown = True
            raise SystemExit("FAILED: the reply's usage has no cost: the spending cap cannot be applied")
        self.tot["cost"] += float(cost)

    def call(self, turn, tool_choice=None):
        # A refused or dropped request (429, 5xx, a cut connection, an unreadable line) is tried again after a wait, keeping
        # the conversation, so the turns already paid for are not lost. An error that will not change (4xx other than
        # 408/429) stops the run. A reply that came, even empty, is paid for: it is returned and counted, and the loop
        # treats an empty one as a turn, under the same ceilings.
        # A stream that broke after generation data arrived was, or may have been, paid for: it is never sent again
        # blindly. It is recorded as a cut empty reply, with its text and calls dropped (they are incomplete); its cost,
        # if it came, is counted and the loop treats it as an empty turn, and with no cost the run stops (the total
        # would be a guess). Only a request that brought no generation data is tried again.
        last = None
        for attempt in range(len(WAITS) + 1):
            r = self.new_reply()
            try:
                r = self._call(tool_choice, r)
                self.account(r, turn, tool_choice, note=None if (r["text"].strip() or r["calls"]) else "empty reply")
                return r
            except Permanent as e:
                if self.has_data(r): self.cut(r, turn, tool_choice, str(e))
                raise SystemExit(f"FAILED: {e}")
            except urllib.error.HTTPError as e:
                detail = e.read()[:600].decode("utf-8", "replace")
                if e.code not in (408, 429) and e.code < 500: raise SystemExit(f"HTTP {e.code}: {detail}")
                last = f"HTTP {e.code}: {detail[:200]}"
            except (OSError, RuntimeError, http.client.HTTPException, ValueError) as e:
                last = f"{type(e).__name__}: {str(e)[:200]}"
                if self.has_data(r): return self.cut(r, turn, tool_choice, last)
            if attempt == len(WAITS): break
            self.retries += 1
            self.log.write(json.dumps({"retry": attempt + 1, "why": last}) + "\n"); self.log.flush()
            if self.fake is None: time.sleep(WAITS[attempt])
        raise SystemExit(f"FAILED after {len(WAITS) + 1} attempts: {last}")

    def cut(self, r, turn, tool_choice, why):
        """A reply whose stream broke after generation data arrived: recorded, with its cost, as an empty reply."""
        r["text"], r["calls"] = "", []
        r["finish"] = r["finish"] or "cut"
        self.account(r, turn, tool_choice, note=f"stream cut: {why}")
        return r

    def answer_calls(self, r, refuse=False):
        # The reviewer's reasoning blocks of the turn go back unchanged with its tool calls, as the providers ask for a
        # tool-calling conversation, so the reviewer continues its own line of thought.
        self.messages.append({"role": "assistant", "content": r["text"] or None,
                              **({"reasoning_details": r["reasoning"]} if r["reasoning"] else {}),
                              "tool_calls": [{"id": c["id"], "type": "function", "function": {"name": c["name"], "arguments": c["args"]}} for c in r["calls"]]})
        used, sizes = 0, []
        for c in r["calls"]:
            if refuse: result = REFUSED
            elif used >= MAX_ROUND_CHARS: result = OVER_ROUND
            else:
                try:
                    if c["name"] not in self.table: raise ValueError(f"no tool named {c['name']!r}")
                    result = self.table[c["name"]](**json.loads(c["args"] or "{}"))
                except Exception as e: result = f"error: {e}"
            used += len(result); sizes.append((c["name"], len(result), "[cut" in result[-400:] or result == OVER_ROUND))
            self.messages.append({"role": "tool", "tool_call_id": c["id"], "content": result})
        self.log.write(json.dumps({"results": sizes}) + "\n"); self.log.flush()

    def loop(self, conclude, first):
        """Returns (final text, how it ended, finish reason, turns, forced conclusion, nudges, formats asked again)."""
        a, conference = self.a, self.a.mode == "conference"
        final, ended, empties = "", "?", 0

        def empty(r):
            # An empty reply is paid for and is a turn: it is tried again by the next turn, under the ceilings and with the
            # notice. Never when it ended for length, which the same request would only repeat; three in a row stop the run.
            if r["text"].strip() or r["calls"]: return False
            why = f"(finish={r['finish']}, first odd line={r['odd']})"
            if r["finish"] == "length": raise SystemExit(f"FAILED: the reply ended for length with no text and no tool call {why}")
            if last: raise SystemExit(f"FAILED: the concluding reply was empty {why}")
            if empties >= 2: raise SystemExit(f"FAILED: three empty replies in a row {why}")
            return True

        for turn in range(1, a.max_turns + 1):
            self.turn = turn
            by_budget, by_turns = self.tot["cost"] >= 0.85 * a.budget, turn == a.max_turns
            last = by_budget or by_turns
            if last:
                # After a request for the form, the notice goes in the same message: two user messages never follow each other.
                if self.messages[-1]["role"] == "user": self.messages[-1] = {"role": "user", "content": self.messages[-1]["content"] + "\n\n" + conclude}
                else: self.messages.append({"role": "user", "content": conclude})
            # The concluding turn is sent exactly like the others (same tools, no tool_choice), so the provider's cached
            # prefix still matches. Only if the reviewer calls a tool anyway are its calls refused and one more turn sent
            # with tool_choice "none", which some providers serve without the cache.
            r = self.call(turn)
            if empty(r):
                empties += 1; continue
            empties = 0
            if last and r["calls"]:
                self.forced = True
                self.answer_calls(r, refuse=True)
                turn += 1; self.turn = turn   # the turn with no tools is a turn, as the log counts it
                r = self.call(turn, "none")
                empty(r)    # an empty reply here is an empty concluding reply
                # The reply to the call with no tools must bring text: tool calls alone are not an answer. Calls that
                # come with text are not answered (they are in the log), and the text is the answer.
                if not r["text"].strip(): raise SystemExit("FAILED: the concluding reply, sent with no tools, brought no text")
                if r["calls"]: self.last_text, self.last_in_messages = r["text"], False
            self.finish = r["finish"]
            if last:
                final = r["text"]; ended = "budget" if by_budget else "turns"; break
            if not r["calls"]:
                fmt_now = conf_check(r["text"], first)[0] if conference else full_check(r["text"])[0]
                if fmt_now != "ok" and self.finish != "length" and self.nudges < 2:
                    self.nudges += 1; self.asked_again.append(fmt_now)
                    self.messages.append({"role": "assistant", "content": r["text"]}); self.last_in_messages = True
                    self.messages.append({"role": "user", "content": again(fmt_now, first) if conference else NUDGE})
                    continue
                final = r["text"]; ended = "natural"; break
            self.answer_calls(r)
        # The final answer goes into the conversation here, once, so the record of the conversation always ends with it.
        if final and not self.last_in_messages:
            self.messages.append({"role": "assistant", "content": final}); self.last_in_messages = True
        # A final reply that ended for length was cut by the token limit: the run is a cut run, like one cut by turns or cost.
        if self.finish == "length": ended = "tokens"
        return final, ended, self.finish, self.turn, self.forced, self.nudges, self.asked_again


def parse(argv):
    p = argparse.ArgumentParser(description="One review of one PR by one outside model, by API (AGENTS.md, RA (c)).")
    p.add_argument("mode", choices=("full", "conference"))
    p.add_argument("--git", required=True, help="the repository's git folder, holding the PR's commits")
    p.add_argument("--pr", required=True, type=int)
    p.add_argument("--head", required=True)
    p.add_argument("--base", required=True)
    p.add_argument("--reviewed", help="conference: the reviewed head (DC, 'Quatro termos')")
    p.add_argument("--answer", help="conference: the author's answer, as published")
    p.add_argument("--review", action="append", default=[], help="conference: completa|conferencia[!why]:<sha>=<file>, oldest first")
    p.add_argument("--model", required=True)
    p.add_argument("--provider", required=True, type=json.loads, help="OpenRouter provider routing, as JSON")
    p.add_argument("--max-tokens", required=True, type=int)
    p.add_argument("--budget", required=True, type=float, help="the cost ceiling of this run, in US dollars")
    p.add_argument("--max-turns", required=True, type=int, help="the turn ceiling; the request names it minus one as rounds")
    p.add_argument("--out", required=True)
    p.add_argument("--label", required=True)
    p.add_argument("--tests", type=int, default=0, help="the most test runs allowed (RA (e)); 0, the default, is the read-only review of RA (c)")
    p.add_argument("--node-modules", default=os.path.join(ROOT_REPO, "node_modules"), help="with --tests: the node_modules folder linked into each test's copy")
    p.add_argument("--fake", help="canned replies (JSON), for a rehearsal with no network call")
    a = p.parse_args(argv)
    full_sha = re.compile(r"[0-9a-f]{40}")
    for name in ("head", "base") + (("reviewed",) if a.mode == "conference" else ()):
        if not full_sha.fullmatch(getattr(a, name) or ""): p.error(f"--{name} must be a full 40-character commit")
    if a.mode == "conference" and not (a.answer and a.review): p.error("a conference needs --answer and at least one --review")
    if a.mode == "full" and (a.reviewed or a.answer or a.review): p.error("--reviewed, --answer and --review belong to a conference")
    if not math.isfinite(a.budget) or a.budget <= 0 or a.max_turns < 2 or a.max_tokens <= 0: p.error("the ceilings must be finite and positive, and --max-turns at least 2")
    if a.tests < 0: p.error("--tests is a number of runs, 0 or more")
    if not re.fullmatch(r"[A-Za-z0-9_.-]+", a.label): p.error("--label: letters, digits, _ . - only")
    return a


def main(argv=None):
    a = parse(argv if argv is not None else sys.argv[1:])
    os.makedirs(a.out, exist_ok=True)
    out = os.path.join(a.out, a.label)
    rounds, runs = a.max_turns - 1, (a.tests or None)
    first = first_line(a.pr, a.head)
    runner, sandbox_sha = None, None
    if a.tests:
        # The review with tests of RA (e). A rehearsal (--fake) runs no test, so it needs no sandbox.
        global RUNNER
        if RUNNER is None and not a.fake:
            sys.path.insert(0, HERE)
            import sandbox
            missing = sandbox.ready()
            if missing: raise SystemExit(f"the sandbox cannot run on this machine: {missing}")
            RUNNER = sandbox.run
        runner = RUNNER or (lambda *x, **k: "error: a rehearsal runs no test")
        sandbox_sha = sha256(open(os.path.join(HERE, "sandbox.py"), "rb").read())
    if a.mode == "full":
        request_doc = FULL_REQUEST_TESTS if a.tests else FULL_REQUEST
        request = full_request(open(os.path.join(ROOT_REPO, request_doc), encoding="utf-8").read(), a.pr, a.head, a.base, rounds,
                               diff(a.git, a.base, a.head), runs)
        head_is, names = "the PR's code", TREE_NAMES
    else:
        request_doc = CONFERENCE_REQUEST_TESTS if a.tests else CONFERENCE_REQUEST
        request = conference_request(open(os.path.join(ROOT_REPO, request_doc), encoding="utf-8").read(), a.pr, a.head,
                                     a.reviewed, a.base, rounds, [review_block(s, a.pr) for s in a.review],
                                     open(a.answer, encoding="utf-8", newline="").read(), diff(a.git, a.base, a.reviewed),
                                     diff(a.git, a.reviewed, a.head), runs)
        head_is = "the current head: the PR with the author's correction"
        # The conference with tests reads and runs a third tree, the repository at the reviewed head (RA (e)).
        names = TREE_NAMES + ("revisado",) if a.tests else TREE_NAMES
    conclude = notices()[a.mode]
    trees = out + "-trees"
    if os.path.lexists(trees): raise SystemExit(f"{trees} already exists: it is never removed; use another label or folder")
    # The label is taken at once, atomically: the record is created empty, and a second run with the same label, even
    # one started at the same moment, is refused before it writes anything.
    try: os.close(os.open(out + "-run.json", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644))
    except FileExistsError: raise SystemExit(f"{out}-run.json already exists: use another label for a new run")
    try: make_trees(a.git, a.head, a.base, trees, a.reviewed if "revisado" in names else None)
    except BaseException:
        os.remove(out + "-run.json")   # nothing ran: the label is given back
        raise
    open(out + "-request.md", "w", encoding="utf-8", newline="").write(request)   # newline="": written byte for byte
    fake = json.load(open(a.fake, encoding="utf-8")) if a.fake else None
    start = time.time()
    with open(out + "-log.jsonl", "w", encoding="utf-8") as log:
        tools = Tools(trees, head_is, names, a.tests, a.node_modules, runner)
        run = Run(a, request, tools, log, fake)
        failure, final = None, ""
        try:
            final, ended, finish, turn, forced, nudges, asked_again = run.loop(conclude, first)
        except (SystemExit, Exception) as e:
            # A run that failed (an API error, a refused key, empty replies, an unexpected error) is still recorded and
            # published, with the reason (RA (c)); the last answer the reviewer wrote before the failure, if any, is kept
            # and published as its text.
            failure = str(e) if isinstance(e, SystemExit) else f"{type(e).__name__}: {e}"
            # What the loop had counted is kept: the turns, the forced conclusion, the requests for the form.
            final, ended, finish, turn, forced, nudges, asked_again = run.last_text, "failed", run.finish, run.turn, run.forced, run.nudges, run.asked_again
        finally:
            # The final answer is added to the conversation unless this very answer is already in it (the loop adds the
            # answer it ends with, and an answer asked for again is in it); an earlier answer with the same words does not count.
            json.dump(run.messages + ([{"role": "assistant", "content": final}] if final and not run.last_in_messages else []),
                      open(out + "-messages.json", "w", encoding="utf-8"), ensure_ascii=False)
            shutil.rmtree(trees, ignore_errors=True)
    open(out + "-answer.md", "w", encoding="utf-8", newline="").write(final)   # its SHA-256 is of these exact bytes
    fmt, conference, verdict, findings, preexisting = "bad", None, None, None, None
    try:
        if a.mode == "conference":
            fmt, nums, first_ok, m = conf_check(final, first)
            # A READY only counts when the run ended by itself: a run cut by a limit did not read all it was asked to.
            conference = {"open": nums[0], "undefined": nums[1], "new": nums[2], "outside": nums[3], "first_line_ok": first_ok,
                          "ready_counts": m[0].group(1) == "READY" and fmt == "ok" and ended == "natural"} if all(m) else None
            verdict = m[0].group(1) if all(m) else None
        else:
            fmt, m = full_check(final)
            verdict, findings, preexisting = (m[0].group(1), int(m[1].group(1)), int(m[2].group(1))) if all(m) else (None, None, None)
    except Exception as e:
        # The record is always written: an answer that cannot be read is out of form, with the reason.
        fmt, conference, verdict, findings, preexisting = "bad", None, None, None, None
        failure = failure or f"the answer could not be read: {type(e).__name__}: {e}"
    # The program's SHA-256 is the code that was loaded; a file changed during the run is recorded as changed.
    program_now = sha256(open(os.path.abspath(__file__), "rb").read())
    summary = {"mode": a.mode, "pr": a.pr, "head": a.head, "base": a.base, "reviewed": a.reviewed, "label": a.label,
               "model": a.model, "served": run.served, "provider": run.provider, "provider_request": a.provider,
               "max_tokens": a.max_tokens, "budget": a.budget, "max_turns": a.max_turns, "effort": EFFORT,
               "request_doc": request_doc, "conference": conference,
               "finish": finish, "asked_again": asked_again, "turns": turn, "ended": ended, "forced_conclusion": forced,
               "nudges": nudges, "failure": failure, "retries": run.retries, "secs": int(time.time() - start), "format": fmt, "verdict": verdict,
               "findings": findings, "preexisting": preexisting, "answer_sha256": sha256(final), "request_sha256": sha256(request),
               "program_sha256": PROGRAM_SHA256, "program_changed_during_run": program_now != PROGRAM_SHA256, "fake": bool(a.fake),
               "tests": bool(a.tests), "max_test_runs": a.tests, "test_runs": tools.test_runs, "sandbox_sha256": sandbox_sha,
               "generations": run.gens, **run.tot, "cost_complete": not run.cost_unknown}
    json.dump(summary, open(out + "-run.json", "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print(json.dumps({k: summary[k] for k in ("label", "turns", "ended", "secs", "format", "verdict", "findings", "preexisting", "cost")}))
    return summary


if __name__ == "__main__":
    main()
