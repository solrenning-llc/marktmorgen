"""Tests of review.py's read-only copies and diff, on throwaway git repositories: nothing real is touched.
Run: python3 tooling/api-review/test_review.py (tests/api-review-tool.test.ts runs it in CI)."""
import os, shutil, subprocess, sys, tempfile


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


def limited(code):
    """Runs code with review imported under a 256 MiB address-space limit, as the reviewers' probes did."""
    pre = ("import resource, sys; resource.setrlimit(resource.RLIMIT_AS, (256 << 20, 256 << 20)); "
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
except SystemExit as e: print(e)"""), f"the diff is larger than {review.MAX_DIFF_BYTES} bytes")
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


class Endless:
    """A stream of git ls-tree output that never ends an entry; it stops after 100 pieces, so a reader that never stops
    is seen."""
    reads = 0
    def read(self, n=-1):
        Endless.reads += 1
        if Endless.reads > 100: raise SystemExit("read 100 pieces")
        return b"x" * n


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
seen = []
review.git_output = (lambda real: lambda repo, args, read: seen.append(args) or real(repo, args, read))(review.git_output)
review.make_diff(REPO, BASE, HEAD)
check("make_diff sets core.bigFileThreshold to the largest value git takes (#5554 A2)", seen[0][:2], ["-c", "core.bigFileThreshold=9223372036854775807"])
check("a failing git is an error, never an empty diff", refused(lambda: review.make_diff(REPO, BASE, "0" * 40)).startswith("git -c core.bigFileThreshold"), True)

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

shutil.rmtree(TMP, ignore_errors=True)
if failures:
    print("\n".join(failures)); print(f"{len(failures)} of {checks} checks failing."); sys.exit(1)
print(f"{checks} checks, all passing.")
