"""Tests of review.py's read-only copies and diff, on throwaway git repositories: nothing real is touched.
Run: python3 tooling/api-review/test_review.py (tests/api-review-tool.test.ts runs it in CI)."""
import io, os, shutil, subprocess, sys, tempfile


sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import review  # noqa: E402

checks, failures = 0, []


def check(what, got, want):
    global checks
    checks += 1
    if got != want: failures.append(f"FAIL {what}\n  expected {want!r}\n  got      {got!r}")


TMP = tempfile.mkdtemp(prefix="api-review-test-")


def sh(*args, cwd, data=None):
    return subprocess.run(args, cwd=cwd, check=True, capture_output=True, input=data).stdout.decode().strip()


def new_repo(name, **config):
    repo = os.path.join(TMP, name)
    os.makedirs(repo)
    sh("git", "init", "-q", cwd=repo)
    for k, v in {"user.name": "t", "user.email": "t@example.invalid", "commit.gpgsign": "false", **config}.items(): sh("git", "config", k, v, cwd=repo)
    return repo


def commit(repo, files, message="c"):
    """Writes files ({path: bytes or str}) and commits them; returns the commit ID."""
    for path, data in files.items():
        full = os.path.join(repo, path)
        os.makedirs(os.path.dirname(full), exist_ok=True)
        open(full, "wb").write(data.encode() if isinstance(data, str) else data)
    sh("git", "add", "-A", cwd=repo); sh("git", "commit", "-qm", message, cwd=repo)
    return sh("git", "rev-parse", "HEAD", cwd=repo)


def tree_commit(repo, lines):
    """A commit of a tree written by hand with git mktree (lines: "mode kind oid\\tname"), which git add never makes."""
    return sh("git", "commit-tree", sh("git", "mktree", cwd=repo, data="".join(l + "\n" for l in lines).encode()), "-m", "m", cwd=repo)


def blob(repo, data): return sh("git", "hash-object", "-w", "--stdin", cwd=repo, data=data)


def refused(call):
    """The message of the SystemExit call raises, without what follows its first " in " or ":"; "done" if none."""
    try: call(); return "done"
    except SystemExit as e: return str(e).split(" in ")[0].split(":")[0]


# 1. The copies hold exactly the committed files.
REPO = new_repo("repo")
BASE = commit(REPO, {"lib/a.ts": "export const a = 1;\n"})
open(os.path.join(TMP, "outside.txt"), "w").write("SECRET-OUTSIDE\n")
os.makedirs(os.path.join(REPO, "lib"), exist_ok=True)
os.symlink("../../../../outside.txt", os.path.join(REPO, "lib/out-link"))
open(os.path.join(REPO, "run.sh"), "w").write("#!/bin/sh\n"); os.chmod(os.path.join(REPO, "run.sh"), 0o755)
HEAD = commit(REPO, {"lib/a.ts": "export const a = 2;\n", ".gitattributes": "hidden.txt export-ignore\nsubst.txt export-subst\n",
                     "hidden.txt": "in the commit\n", "subst.txt": "$Format:%H$\n",
                     "lib/big.txt": "".join(f"line {i} " + "x" * 100 + "\n" for i in range(1, 1001))})
open(os.path.join(REPO, "untracked.txt"), "w").write("not committed\n")
root = os.path.join(TMP, "trees")
review.make_trees(REPO, HEAD, BASE, root)
check("the copies have no .git", (os.path.exists(os.path.join(root, "head/.git")), os.path.exists(os.path.join(root, "base/.git"))), (False, False))
check("each copy holds its commit's files", (open(os.path.join(root, "head/lib/a.ts")).read(), open(os.path.join(root, "base/lib/a.ts")).read()),
      ("export const a = 2;\n", "export const a = 1;\n"))
check("and only them", (sorted(os.listdir(os.path.join(root, "base"))), os.path.exists(os.path.join(root, "head/untracked.txt"))), (["lib"], False))
check("the copies keep a file marked export-ignore", open(os.path.join(root, "head/hidden.txt")).read(), "in the commit\n")
check("the copies do not apply export-subst", open(os.path.join(root, "head/subst.txt")).read(), "$Format:%H$\n")
check("the copies keep the executable bit and the links, as links",
      (os.access(os.path.join(root, "head/run.sh"), os.X_OK), os.readlink(os.path.join(root, "head/lib/out-link"))), (True, "../../../../outside.txt"))
try: review.make_trees(REPO, HEAD, BASE, root); again = "written"
except FileExistsError: again = "refused"
check("a copy that already exists is never written over", again, "refused")

# 2. A malformed tree never writes outside the copies (#5554 A1, GPT-6.1 Terra 1).
mal = new_repo("malrepo")
victim = os.path.join(TMP, "victim"); os.makedirs(victim)
inner = sh("git", "mktree", cwd=mal, data=f"100644 blob {blob(mal, b'PWNED')}\tx\n".encode())
mcommit = tree_commit(mal, [f"120000 blob {blob(mal, victim.encode())}\ta", f"040000 tree {inner}\ta"])
check("a tree with a link and a folder of one name is refused, and nothing is written outside the copies (#5554 A1)",
      (refused(lambda: review.make_trees(mal, mcommit, mcommit, os.path.join(TMP, "maltrees"))), os.listdir(victim)), ("two entries of one path", []))
for bad in ("..", ".", ".git"):
    inner_bad = sh("git", "mktree", cwd=mal, data=f"100644 blob {blob(mal, b'PWNED')}\tx\n".encode())
    bad_commit = tree_commit(mal, [f"040000 tree {inner_bad}\t{bad}"])
    check(f"a tree with a folder named {bad} is refused, and nothing is written", (refused(lambda: review.make_trees(mal, bad_commit, bad_commit, os.path.join(TMP, "badtrees" + str(len(bad))))),
          os.path.exists(os.path.join(TMP, "x")), os.path.exists(os.path.join(TMP, "badtrees" + str(len(bad)), "head", bad, "x"))), ("a path not allowed", False, False))
lcommit = tree_commit(mal, [f"120000 blob {blob(mal, b'x' * 5_000)}\tl"])
check("a link whose target passes 4,095 bytes is refused (#5554 A19, Gemini 4 Neon N3)",
      refused(lambda: review.make_trees(mal, lcommit, lcommit, os.path.join(TMP, "linktrees"))), f"a link's target longer than {review.MAX_LINK_BYTES} bytes")
ok_link = tree_commit(mal, [f"120000 blob {blob(mal, b'y/' * (review.MAX_LINK_BYTES // 2) + b'y')}\tl"])
check("and one of exactly 4,095 bytes is copied", (refused(lambda: review.make_trees(mal, ok_link, ok_link, os.path.join(TMP, "linktrees2"))),
      os.readlink(os.path.join(TMP, "linktrees2/head/l"))), ("done", "y/" * (review.MAX_LINK_BYTES // 2) + "y"))

# 3. Bounds: no output and no file is held whole (#5554 A4, A20 and A21; GPT-6.1 Terra 4, N5, N8 and N9).
real_popen = subprocess.Popen


class Spy:
    """Wraps a stream and keeps the largest piece read from it."""
    biggest = 0
    def __init__(self, stream): self.stream = stream
    def read(self, n=-1):
        piece = self.stream.read(n); Spy.biggest = max(Spy.biggest, len(piece)); return piece
    def __getattr__(self, name): return getattr(self.stream, name)


class SpyPopen(real_popen):
    def __init__(self, *a, **k):
        super().__init__(*a, **k)
        if self.stdout is not None: self.stdout = Spy(self.stdout)


real_chunk, review.CHUNK, review.subprocess.Popen, Spy.biggest = review.CHUNK, 1_000, SpyPopen, 0
review.make_trees(REPO, HEAD, BASE, os.path.join(TMP, "chunked"))
copied_biggest, Spy.biggest = Spy.biggest, 0
review.make_diff(REPO, BASE, HEAD)
review.subprocess.Popen, review.CHUNK = real_popen, real_chunk
check("make_trees and make_diff read git's output at most one piece at a time (#5554 A15)", (copied_biggest, Spy.biggest <= 1_000), (1_000, True))
check("and a file bigger than one piece is copied whole", open(os.path.join(TMP, "chunked/head/lib/big.txt"), "rb").read(),
      sh("git", "show", f"{HEAD}:lib/big.txt", cwd=REPO).encode() + b"\n")


def limited(code, mib=256):
    """Runs code with review imported under an address-space limit (256 MiB, as the reviewers' probes did)."""
    pre = (f"import resource, sys; resource.setrlimit(resource.RLIMIT_AS, ({mib} << 20, {mib} << 20)); "
           f"sys.path.insert(0, {os.path.dirname(os.path.abspath(__file__))!r}); import review; ")
    r = subprocess.run([sys.executable, "-I", "-c", pre + code], capture_output=True, text=True, timeout=600)
    return r.stdout.strip() if r.returncode == 0 else "failed: " + r.stderr.strip()[-300:]


huge = new_repo("hugerepo")
hbase = commit(huge, {"a.txt": "0\n"})
with open(os.path.join(huge, "a.txt"), "w") as f:
    for i in range(1_000_000): f.write(f"{i:09}\n")
hhead = commit(huge, {})
check("a diff bigger than the bound is refused, within 256 MiB, never held whole (#5554 A20, GPT-6.1 Terra N8)",
      limited(f"""
try: review.make_diff({huge!r}, {hbase!r}, {hhead!r}); print("done")
except SystemExit as e: print(e)"""), f"the diff is larger than {review.MAX_DIFF_BYTES} bytes as the reviewer reads it")
with open(os.path.join(huge, "b.bin"), "wb") as f:
    for _ in range(100): f.write(b"B" * (1 << 20))
hbig = commit(huge, {})
check("a 100 MiB file is copied within 256 MiB", limited(f"""
import os
review.make_trees({huge!r}, {hbig!r}, {hbig!r}, {os.path.join(TMP, "hugetrees")!r}); print(os.path.getsize({os.path.join(TMP, "hugetrees/head/b.bin")!r}))"""), str(100 << 20))
many = new_repo("manyrepo")
real_files, review.MAX_FILES = review.MAX_FILES, 3
mtree = commit(many, {"a": "1", "b": "2", "c": "3"})
check("a tree of as many entries as the bound is copied", refused(lambda: review.make_trees(many, mtree, mtree, os.path.join(TMP, "manytrees"))), "done")
mtree2 = commit(many, {"d": "4"})
check("and a tree of more entries than the bound is refused (#5554 A21)",
      refused(lambda: review.make_trees(many, mtree2, mtree2, os.path.join(TMP, "manytrees2"))), "the tree of " + mtree2 + " has more than 3 entries")
review.MAX_FILES = real_files
real_entry, review.MAX_ENTRY_BYTES = review.MAX_ENTRY_BYTES, 80
long_path = commit(many, {"x" * 60: "5"})
check("an entry of the tree longer than its bound is refused before it is held", refused(lambda: review.make_trees(many, long_path, long_path, os.path.join(TMP, "longtrees"))),
      "an entry of the tree of " + long_path + " is longer than 80 bytes")
review.MAX_ENTRY_BYTES = real_entry
real_tree, review.MAX_TREE_BYTES = review.MAX_TREE_BYTES, 100
check("a tree whose listing passes its bound is refused", refused(lambda: review.make_trees(many, mtree, mtree, os.path.join(TMP, "bigtree"))),
      f"the tree of {mtree} is larger than 100 bytes")
review.MAX_TREE_BYTES = real_tree


class Endless:
    """A stream of git ls-tree output that never ends an entry; it stops after 100 pieces, so a reader that never stops
    is seen."""
    reads = 0
    def read(self, n=-1):
        Endless.reads += 1
        if Endless.reads > 100: raise SystemExit("read 100 pieces")
        return b"x" * n


Endless.reads = 0
check("a diff line that never ends is refused once it passes the bound, never held as it grows",
      (refused(lambda: review.lines_bounded(Endless(), review.shown_line, 3 << 20, "the diff")), Endless.reads), ("the diff is larger than 3145728 bytes as the reviewer reads it", 4))
Endless.reads = 0
real_output, review.git_output = review.git_output, lambda repo, args, read: read(Endless())
check("an entry that never ends is refused once it passes the bound, never held as it grows",
      (refused(lambda: review.tree_entries(REPO, HEAD)), Endless.reads), ("an entry of the tree of " + HEAD + " is longer than 8192 bytes", 1))
review.git_output = real_output

# 4. The diff: no git setting changes it (#5551 A11, #5552 A7, #5554 A2).
for k, v in (("diff.noprefix", "true"), ("color.diff", "always"), ("diff.mnemonicPrefix", "true"), ("diff.external", "false")): sh("git", "config", k, v, cwd=REPO)
settings_diff = review.make_diff(REPO, BASE, HEAD)
check("no git setting changes the diff's prefixes, adds color or runs another diff program (#5551 A11)",
      ("diff --git a/lib/a.ts b/lib/a.ts" in settings_diff, "\x1b" in settings_diff, "+export const a = 2;" in settings_diff), (True, False, True))
sub = new_repo("subrepo", **{"diff.ignoreSubmodules": "all", "diff.submodule": "log"})
sbase = commit(sub, {"a.txt": "1\n"})
open(os.path.join(sub, "a.txt"), "w").write("2\n"); sh("git", "add", "-A", cwd=sub)
sh("git", "update-index", "--add", "--cacheinfo", f"160000,{sbase},vendor/mod", cwd=sub); sh("git", "commit", "-qm", "h", cwd=sub)
shead = sh("git", "rev-parse", "HEAD", cwd=sub)
sdiff = review.make_diff(sub, sbase, shead)
check("a submodule's change is in the diff, whatever the git settings (#5552 A7)",
      ("diff --git a/vendor/mod b/vendor/mod" in sdiff, f"+Subproject commit {sbase}" in sdiff, "diff --git a/a.txt b/a.txt" in sdiff), (True, True, True))
check("and the submodule has no files in the copies", (review.make_trees(sub, shead, sbase, os.path.join(TMP, "subtrees")),
      os.listdir(os.path.join(TMP, "subtrees/head"))), (None, ["a.txt"]))
big = new_repo("bigrepo", **{"core.bigFileThreshold": "1m", "core.quotePath": "false"})
filler = "".join(f"const v{i} = {i};\n" for i in range(80_000))
bbase = commit(big, {"big.ts": filler + "const changed = 1;\n", "é.ts": "1\n"})
bhead = commit(big, {"big.ts": filler + "const changed = 2;\n", "é.ts": "2\n"})
bdiff = review.make_diff(big, bbase, bhead)
check("a big text file's change is in the diff whatever core.bigFileThreshold says, and paths are quoted as git's default (#5554 A2)",
      (os.path.getsize(os.path.join(big, "big.ts")) > 1 << 20, "+const changed = 2;" in bdiff, "Binary files" in bdiff, 'diff --git "a/\\303\\251.ts"' in bdiff),
      (True, True, False, True))
seen, real_git_output = [], review.git_output
review.git_output = (lambda real: lambda repo, args, read: seen.append(args) or real(repo, args, read))(review.git_output)
review.make_diff(REPO, BASE, HEAD)
diff_args = [a for a in seen if "diff" in a][0]
check("make_diff sets core.bigFileThreshold to the largest value git takes (#5554 A2)", "core.bigFileThreshold=9223372036854775807" in diff_args, True)
review.git_output = real_git_output
check("a failing git is an error, never an empty diff", refused(lambda: review.make_diff(REPO, BASE, "0" * 40)).startswith("git --attr-source="), True)

# 5. A line that is not UTF-8 never looks like another line (#5554 A3, GPT-6.1 Terra 3).
NU = review.NOT_UTF8
lat = new_repo("latrepo")
lbase = commit(lat, {"a.py": b"v = '\xe9'\n", "u.py": b"v = 1\n"})
# u.py's new line is UTF-8 and holds, as text, exactly what the Latin-1 line of a.py is shown as, mark included.
lhead = commit(lat, {"a.py": b"v = '\\xe9' + '\xe8'\n", "u.py": ("v = '\\\\xe9' + '\\xe8'" + NU + "\n").encode()})
ldiff = review.make_diff(lat, lbase, lhead).split("\n")
check("a line that is not UTF-8 is shown with ! before it, its backslashes doubled and each byte that is not UTF-8 as \\xNN",
      ("!-v = '\\xe9'" + NU in ldiff, "!+v = '\\\\xe9' + '\\xe8'" + NU in ldiff), (True, True))
check("and a UTF-8 line holding the same text is shown as it is, never with ! before it, so the two never look alike (#5554 A3)",
      ("+v = '\\\\xe9' + '\\xe8'" + NU in ldiff, [l for l in ldiff if l.startswith("!")]), (True, ["!-v = '\\xe9'" + NU, "!+v = '\\\\xe9' + '\\xe8'" + NU]))
check("no other line of git's diff begins with !", all(not l.startswith("!") for l in settings_diff.split("\n") + sdiff.split("\n") + bdiff.split("\n")), True)

# 6. The findings of #5555's full reviews.
# Replace objects never change what a commit ID means (GPT-6.1 Terra 1).
rep = new_repo("replrepo")
rbase = commit(rep, {"guard.ts": "export const on = true;\n"})
rhead = commit(rep, {"guard.ts": "export const on = false;\n"})
sh("git", "replace", sh("git", "rev-parse", f"{rhead}^{{tree}}", cwd=rep), sh("git", "rev-parse", f"{rbase}^{{tree}}", cwd=rep), cwd=rep)
check("git replace makes plain git show the base's tree for the head", sh("git", "diff", rbase, rhead, cwd=rep), "")
review.make_trees(rep, rhead, rbase, os.path.join(TMP, "repltrees"))
check("make_diff and make_trees never read replace objects, so the head's change is seen (#5555, GPT-6.1 Terra 1)",
      ("+export const on = false;" in review.make_diff(rep, rbase, rhead), open(os.path.join(TMP, "repltrees/head/guard.ts")).read()),
      (True, "export const on = false;\n"))
# No attribute hides a text change: the commit's, the working tree's, the user's (GPT-6.1 Terra 2, Gemini 4 Neon 5).
att = new_repo("attrrepo", **{"diff.bin.binary": "true", "core.attributesFile": os.path.join(TMP, "user-attributes")})
open(os.path.join(TMP, "user-attributes"), "w").write("*.js diff=bin\n")
abase = commit(att, {"s.ts": "export const on = true;\n", "u.js": "1\n", "w.py": "1\n", "img.bin": b"\0\1\2"})
ahead = commit(att, {".gitattributes": "s.ts -diff\n", "s.ts": "export const on = false;\n", "u.js": "2\n", "w.py": "2\n", "img.bin": b"\0\1\3"})
open(os.path.join(att, ".gitattributes"), "w").write("s.ts -diff\nw.py binary\n")
adiff = review.make_diff(att, abase, ahead)
check("no .gitattributes of the commit or of the working tree, and no attributes file or binary driver of the user, hides a text change (#5555, GPT-6.1 Terra 2)",
      ("+export const on = false;" in adiff, "+2" in adiff.split("diff --git a/u.js")[1].split("diff --git")[0], "diff --git a/w.py" in adiff and "Binary files a/w.py" not in adiff, "Binary files a/img.bin and b/img.bin differ" in adiff),
      (True, True, True, True))
os.makedirs(os.path.join(att, ".git/info"), exist_ok=True); open(os.path.join(att, ".git/info/attributes"), "w").write("s.ts -diff\n")
check("a repository with an info/attributes file, which git would still read, is refused", refused(lambda: review.make_diff(att, abase, ahead)),
      "the repository has an info/attributes file, which would change the diff")
os.remove(os.path.join(att, ".git/info/attributes"))
# No diff setting changes the diff, and a commit ID is never read as anything else (Gemini 4 Neon 5).
cfg = new_repo("cfgrepo")
cbase = commit(cfg, {"a.ts": "".join(f"line {i}\n" for i in range(40)), "b.ts": "x\n\ny\n", "old.ts": "".join(f"keep {i}\n" for i in range(30)),
                     **{f"r{n}.ts": "".join(f"row {n} {i}\n" for i in range(30)) for n in range(4)}})
os.rename(os.path.join(cfg, "old.ts"), os.path.join(cfg, "new.ts"))
for n in range(4): os.remove(os.path.join(cfg, f"r{n}.ts"))
chead = commit(cfg, {**{f"s{n}.ts": "".join(f"row {n} {i}\n" for i in range(30)).replace(f"row {n} 5\n", "changed\n") for n in range(4)},
                     "a.ts": "".join(f"line {i}\n" for i in range(40)).replace("line 5\n", "five\n").replace("line 15\n", "fifteen\n"), "b.ts": "x\n\nz\n"})
clean_diff = review.make_diff(cfg, cbase, chead)
for k, v in (("diff.context", "0"), ("diff.interHunkContext", "20"), ("diff.algorithm", "patience"), ("diff.suppressBlankEmpty", "true"),
             ("diff.renames", "false"), ("diff.renameLimit", "1"), ("diff.orderFile", "missing-order-file"), ("core.abbrev", "4"), ("diff.indentHeuristic", "false")):
    sh("git", "config", k, v, cwd=cfg)
open(os.path.join(cfg, chead), "w").write("a file named as the head\n")
check("no diff setting changes the diff, and a file named as a commit ID does not confuse it (#5555, Gemini 4 Neon 5)", review.make_diff(cfg, cbase, chead), clean_diff)
check("the renamed files, exact and changed, are shown as renames (#5555, Gemini 4 Neon N4)", ["rename from old.ts" in clean_diff] + [f"rename from r{n}.ts" in clean_diff for n in range(4)], [True] * 5)
pinned = [a for a in seen if "diff" in a][0]
check("make_diff pins each option a setting could change", [o in pinned for o in ("--unified=3", "--inter-hunk-context=0", "--diff-algorithm=myers",
      "--indent-heuristic", "--find-renames", "-l1000", "-O/dev/null", "--full-index", "diff.suppressBlankEmpty=false", "core.attributesFile=/dev/null")], [True] * 10)
check("a commit given other than as its full ID is refused", [refused(lambda: review.make_diff(cfg, v, chead)) for v in ("HEAD", "--output=x", chead[:12])],
      ["not a full commit ID", "not a full commit ID", "not a full commit ID"])
# The bound counts the diff as the reviewer reads it, and nothing past it is held (GPT-6.1 Terra 3, Gemini 4 Neon 1).
exp = new_repo("exprepo")
ebase = commit(exp, {"l.txt": "0\n"})
with open(os.path.join(exp, "l.txt"), "wb") as f: f.write(b"\xe9\n" * 1_200_000)
ehead = commit(exp, {})
check("a diff under the bound in git's bytes but over it as shown is refused, within 256 MiB (#5555, GPT-6.1 Terra 3, Gemini 4 Neon 1)",
      limited(f"""
try: review.make_diff({exp!r}, {ebase!r}, {ehead!r}); print("done")
except SystemExit as e: print(e)"""), f"the diff is larger than {review.MAX_DIFF_BYTES} bytes as the reviewer reads it")
import tracemalloc
tracemalloc.start()
exp_refused = refused(lambda: review.make_diff(exp, ebase, ehead))
exp_peak = tracemalloc.get_traced_memory()[1]
tracemalloc.stop()
check("and the lines are shown one at a time, so the memory used stays near the bound, under 32 MiB (#5555 A3)",
      (exp_refused, exp_peak < 32 << 20), ("the diff is larger than 4194304 bytes as the reviewer reads it", True))
# A repository in SHA-256 has its own empty tree, and a commit ID of the other format is refused (#5555, GPT-6.1 Terra N5, Gemini 4 Neon N1).
s256 = os.path.join(TMP, "sha256repo"); os.makedirs(s256)
sh("git", "init", "-q", "--object-format=sha256", cwd=s256)
for k, v in (("user.name", "t"), ("user.email", "t@example.invalid"), ("commit.gpgsign", "false")): sh("git", "config", k, v, cwd=s256)
s256base = commit(s256, {"a.ts": "1\n"}); s256head = commit(s256, {"a.ts": "2\n"})
review.make_trees(s256, s256head, s256base, os.path.join(TMP, "s256trees"))
check("make_diff and make_trees work in a SHA-256 repository (#5555, GPT-6.1 Terra N5, Gemini 4 Neon N1)",
      (len(s256head), "+2" in review.make_diff(s256, s256base, s256head), open(os.path.join(TMP, "s256trees/head/a.ts")).read()), (64, True, "2\n"))
check("and a commit ID of the other format is refused", refused(lambda: review.make_diff(s256, BASE, HEAD)).startswith(f"commit IDs {BASE} and {HEAD} do not match"), True)
# The copies' total size is checked before any file is written (GPT-6.1 Terra 4).
same = new_repo("samerepo")
one = blob(same, b"S" * 5_000)
scommit = tree_commit(same, [f"100644 blob {one}\tf{i}" for i in range(10)])
real_copy, review.MAX_COPY_BYTES = review.MAX_COPY_BYTES, 40_000
check("files that pass the copies' bound together are refused before a file is written (#5555, GPT-6.1 Terra 4)",
      (refused(lambda: review.make_trees(same, scommit, scommit, os.path.join(TMP, "sametrees"))), os.path.exists(os.path.join(TMP, "sametrees"))),
      (f"the files of {scommit} are larger than 40000 bytes", False))
review.MAX_COPY_BYTES = real_copy
# A link and an empty folder of one name are refused (GPT-6.1 Terra 5).
ecommit = tree_commit(mal, [f"120000 blob {blob(mal, b'target')}\ta", f"040000 tree {review.EMPTY_TREES["sha1"]}\ta"])
check("a tree with a link and an empty folder of one name is refused (#5555, GPT-6.1 Terra 5)",
      refused(lambda: review.make_trees(mal, ecommit, ecommit, os.path.join(TMP, "emptytrees"))), "two entries of one path")
# A deep path is checked in time and memory in proportion to its length (Gemini 4 Neon 2).
import hashlib, zlib
deep = new_repo("deeprepo")
def loose(kind, body):
    data = f"{kind} {len(body)}\0".encode() + body
    oid = hashlib.sha1(data).hexdigest()
    os.makedirs(os.path.join(deep, ".git/objects", oid[:2]), exist_ok=True)
    open(os.path.join(deep, ".git/objects", oid[:2], oid[2:]), "wb").write(zlib.compress(data))
    return oid
leaf = loose("blob", b"1")
level = loose("tree", b"".join(b"100644 f%03d\0" % i + bytes.fromhex(leaf) for i in range(120)))
for _ in range(1_890): level = loose("tree", b"40000 d\0" + bytes.fromhex(level))
dcommit = tree_commit(deep, [f"040000 tree {level}\ttop"])
check("a tree of 120 files under 1,890 folders is checked within 256 MiB (#5555, Gemini 4 Neon 2)",
      limited(f"print(len(review.checked_items({dcommit!r}, review.tree_entries({deep!r}, {dcommit!r}))))"), "120")
check("and 120 branches of 1,890 folders each, which share no folder, are checked within 256 MiB (#5555, Gemini 4 Neon N2)", limited("""
def entries():
    for b in range(120):
        path = f"b{b:03d}"
        yield "040000", "tree", "0" * 40, None, path
        for _ in range(1_890):
            path += "/d"
            yield "040000", "tree", "0" * 40, None, path
        yield "100644", "blob", "0" * 40, 1, path + "/f"
print(len(review.checked_items("c", entries())))"""), "120")
# A link's target is read a piece at a time and is never empty, holds no NUL byte and is never cut (Gemini 4 Neon 3).
bad_links = [tree_commit(mal, [f"120000 blob {blob(mal, t)}\tl"]) for t in (b"", b"a\0b")]
check("a link whose target is empty or holds a NUL byte is refused (#5555, Gemini 4 Neon 3)",
      [refused(lambda: review.make_trees(mal, c, c, os.path.join(TMP, "badlink" + c[:6]))) for c in bad_links],
      ["a link's target empty or holding a NUL byte"] * 2)


class Short:
    """A git cat-file whose output stops after 2 of 20 bytes."""
    stdout = io.BytesIO(b"ab")


short_out = []
check("a link whose target stops early is refused before it is written", (refused(lambda: review.copy_blob(Short, "0" * 40, 20, "l", "c", short_out)), short_out),
      ("git cat-file stopped while copying 'l' of c", [b"ab"]))
long_link = tree_commit(mal, [f"120000 blob {blob(mal, b'k/' * 1_000)}\tl"])
real_chunk, review.CHUNK, review.subprocess.Popen, Spy.biggest = review.CHUNK, 1_000, SpyPopen, 0
review.make_trees(mal, long_link, long_link, os.path.join(TMP, "longlink"))
review.subprocess.Popen, review.CHUNK = real_popen, real_chunk
check("and a link's target is read at most one piece at a time", (Spy.biggest, os.readlink(os.path.join(TMP, "longlink/head/l"))), (1_000, "k/" * 1_000))


# git cat-file is always closed and waited for, and its failure is an error with its message (Gemini 4 Neon 4).
class Broken:
    """A git cat-file that stopped: writing to it and closing its input fail."""
    made = []
    def __init__(self, *a, **k):
        self.returncode, self.killed, self.waited = 1, False, False
        self.stdin, self.stdout = self.Input(), io.BytesIO()
        Broken.made.append(self)
    class Input:
        def write(self, data): pass
        def flush(self): raise BrokenPipeError("flush")
        def close(self): raise BrokenPipeError("close")
    def kill(self): self.killed = True
    def wait(self): self.waited = True


real_popen_for_cat = review.subprocess.Popen
review.subprocess.Popen = lambda args, **k: Broken() if "cat-file" in args else real_popen_for_cat(args, **k)
try: review.make_trees(REPO, HEAD, BASE, os.path.join(TMP, "brokencat")); broke = "done"
except BrokenPipeError as e: broke = str(e)
review.subprocess.Popen = real_popen_for_cat
check("a git cat-file that stopped is killed, its output closed and waited for, even when closing its input fails (#5555, Gemini 4 Neon 4)",
      (broke, Broken.made[-1].killed, Broken.made[-1].stdout.closed, Broken.made[-1].waited), ("flush", True, True, True))
check("and the copy it left half written is removed (#5555 A4)", os.listdir(os.path.join(TMP, "brokencat")), [])
check("a failure on the base removes the head copy this call made too (#5555 A4)",
      (refused(lambda: review.make_trees(REPO, HEAD, "0" * 40, os.path.join(TMP, "halfcopy"))).startswith("git ls-tree"), os.listdir(os.path.join(TMP, "halfcopy"))), (True, []))
os.makedirs(os.path.join(TMP, "kept/head")); open(os.path.join(TMP, "kept/head/mine.txt"), "w").write("not this call's\n")
try: review.make_trees(REPO, HEAD, BASE, os.path.join(TMP, "kept")); kept = "written"
except FileExistsError: kept = "refused"
check("and a copy that was already there is never removed", (kept, os.listdir(os.path.join(TMP, "kept/head"))), ("refused", ["mine.txt"]))
class Failing(Broken):
    """A git cat-file that is asked for nothing and ends with an error."""
    class Input:
        def write(self, data): pass
        def flush(self): pass
        def close(self): pass


nofiles = tree_commit(mal, [f"040000 tree {review.EMPTY_TREES["sha1"]}\tdir"])
review.subprocess.Popen = lambda args, **k: Failing() if "cat-file" in args else real_popen_for_cat(args, **k)
failed_cat = refused(lambda: review.make_trees(mal, nofiles, nofiles, os.path.join(TMP, "failcat")))
review.subprocess.Popen = real_popen_for_cat
check("and a git cat-file that ends with an error is an error", failed_cat, f"git cat-file failed for {nofiles}")
class Lying(Failing):
    """A git cat-file that gives each object with a size other than the tree's."""
    def __init__(self, *a, **k):
        super().__init__()
        self.returncode, self.stdout = 0, io.BytesIO(f"{first_oid} blob 999\n".encode())


first_oid = review.checked_items(HEAD, review.tree_entries(REPO, HEAD))[0][1]
review.subprocess.Popen = lambda args, **k: Lying() if "cat-file" in args else real_popen_for_cat(args, **k)
lied = refused(lambda: review.make_trees(REPO, HEAD, HEAD, os.path.join(TMP, "lyingcat")))
review.subprocess.Popen = real_popen_for_cat
check("a size from git cat-file other than the tree's is an error", lied.startswith(f"git cat-file returned ['{first_oid}', 'blob', '999']"), True)
gone = new_repo("gonerepo")
gcommit = commit(gone, {"a.txt": "a\n"})
gblob = sh("git", "rev-parse", f"{gcommit}:a.txt", cwd=gone)
os.remove(os.path.join(gone, ".git/objects", gblob[:2], gblob[2:]))
check("a file git cannot give is an error, never a missing file", refused(lambda: review.make_trees(gone, gcommit, gcommit, os.path.join(TMP, "gonetrees"))),
      "git cannot read 'a.txt' of " + gcommit + " (size 'BAD')")

shutil.rmtree(TMP, ignore_errors=True)
if failures:
    print("\n".join(failures)); print(f"{len(failures)} of {checks} checks failing."); sys.exit(1)
print(f"{checks} checks, all passing.")
