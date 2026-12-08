"""Tests of review.py's read-only copies, diff and read tools, on throwaway git repositories and folders: nothing real is
touched.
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

# 1. The repository most checks read.
REPO = new_repo("repo")
BASE = commit(REPO, {"lib/a.ts": "export const a = 1;\n"})
HEAD = commit(REPO, {"lib/a.ts": "export const a = 2;\n", "lib/big.txt": "".join(f"line {i} " + "x" * 100 + "\n" for i in range(1, 1001))})
check("the diff holds the PR's change", "+export const a = 2;" in review.make_diff(REPO, BASE, HEAD), True)

# 2. Bounds: no output is held whole (#5554 A4, A20; GPT-6.1 Terra N8).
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
whole = review.make_diff(REPO, BASE, HEAD)
review.subprocess.Popen, review.CHUNK = real_popen, real_chunk
check("make_diff reads git's output at most one piece at a time (#5554 A15)", (Spy.biggest, "+line 1000 " + "x" * 100 in whole), (1_000, True))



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

class Endless:
    """A stream of git output that never ends a line; it stops after 100 pieces, so a reader that never stops
    is seen."""
    reads = 0
    def read(self, n=-1):
        Endless.reads += 1
        if Endless.reads > 100: raise SystemExit("read 100 pieces")
        return b"x" * n


Endless.reads = 0
check("a diff line that never ends is refused once it passes the bound, never held as it grows",
      (refused(lambda: review.lines_bounded(Endless(), review.shown_line, 3 << 20, "the diff")), Endless.reads), ("the diff is larger than 3145728 bytes as the reviewer reads it", 4))

# 3. The diff: no git setting changes it (#5551 A11, #5552 A7, #5554 A2).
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
check("a failing git is an error, never an empty diff", refused(lambda: review.make_diff(REPO, BASE, "0" * 40)).startswith("git rev-parse --verify --end-of-options " + "0" * 40 + "^{commit} failed"), True)

# 4. A line that is not UTF-8 never looks like another line (#5554 A3, GPT-6.1 Terra 3).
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

# 5. The findings of #5555's full reviews and conferences.
# Replace objects never change what a commit ID means (GPT-6.1 Terra 1).
rep = new_repo("replrepo")
rbase = commit(rep, {"guard.ts": "export const on = true;\n"})
rhead = commit(rep, {"guard.ts": "export const on = false;\n"})
sh("git", "replace", sh("git", "rev-parse", f"{rhead}^{{tree}}", cwd=rep), sh("git", "rev-parse", f"{rbase}^{{tree}}", cwd=rep), cwd=rep)
check("git replace makes plain git show the base's tree for the head", sh("git", "diff", rbase, rhead, cwd=rep), "")
check("make_diff never reads replace objects, so the head's change is seen (#5555, GPT-6.1 Terra 1)",
      "+export const on = false;" in review.make_diff(rep, rbase, rhead), True)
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
# One long line is never shown whole at once, whatever it holds (#5555 A3, GPT-6.1 Terra, kept open in the conferences).
one = new_repo("onelinerepo")
obase = commit(one, {"l.txt": "0\n"})
oline = b"\xe9" * (3 << 20) + "\U0001F600".encode() + b"\n"
ohead = commit(one, {"l.txt": oline})
tracemalloc.start()
one_refused = refused(lambda: review.make_diff(one, obase, ohead))
one_peak = tracemalloc.get_traced_memory()[1]
tracemalloc.stop()
check("a 3 MiB line that is not UTF-8 and holds a character outside the basic plane is refused, under 32 MiB (#5555 A3)",
      (one_refused, one_peak < 32 << 20), ("the diff is larger than 4194304 bytes as the reviewer reads it", True))
mixed = b"a\\b \xe9 \xf0\x9f\x98\x80 \xff" * 50
real_decode, review.DECODE_BYTES = review.DECODE_BYTES, 3
pieces = list(review.shown_line(mixed)); utf8_pieces = list(review.shown_line("é😀".encode() * 100))
review.DECODE_BYTES = real_decode
check("and a line decoded a few bytes at a time is shown exactly as decoded at once, a character split between pieces included (#5556 A7 and A9)",
      ("".join(pieces), len(pieces) > 100, "".join(utf8_pieces), len(utf8_pieces) > 100),
      ("!" + mixed.replace(b"\\", b"\\\\").decode("utf-8", "backslashreplace") + review.NOT_UTF8, True, "é😀" * 100, True))
# A repository in SHA-256 has its own empty tree, and a commit ID of the other format is refused (#5555, GPT-6.1 Terra N5, Gemini 4 Neon N1 and N5).
s256 = os.path.join(TMP, "sha256repo"); os.makedirs(s256)
sh("git", "init", "-q", "--object-format=sha256", cwd=s256)
for k, v in (("user.name", "t"), ("user.email", "t@example.invalid"), ("commit.gpgsign", "false")): sh("git", "config", k, v, cwd=s256)
s256base = commit(s256, {"a.ts": "1\n"}); s256head = commit(s256, {"a.ts": "2\n"})
check("make_diff works in a SHA-256 repository (#5555, GPT-6.1 Terra N5, Gemini 4 Neon N1)", (len(s256head), "+2" in review.make_diff(s256, s256base, s256head)), (64, True))
check("and a commit ID of the other format is refused", refused(lambda: review.make_diff(s256, BASE, HEAD)).startswith(f"commit IDs {BASE} and {HEAD} do not match"), True)
sh("git", "branch", "a" * 40, s256base, cwd=s256); sh("git", "branch", "b" * 64, BASE, cwd=REPO)
check("a 40-digit prefix or branch name in a SHA-256 repository, and a 64-digit branch name in a SHA-1 one, are refused (#5555 A18, Gemini 4 Neon N5)",
      [refused(lambda: review.commit_ids(s256, s256head[:40])), refused(lambda: review.commit_ids(s256, "a" * 40)), refused(lambda: review.commit_ids(REPO, "b" * 64))],
      [f"commit IDs {s256head[:40]} do not match the repository's object format 'sha256'", "commit IDs " + "a" * 40 + " do not match the repository's object format 'sha256'",
       "commit IDs " + "b" * 64 + " do not match the repository's object format 'sha1'"])
check("and commit_ids gives the format with the IDs", (review.commit_ids(s256, s256head), review.commit_ids(REPO, HEAD, BASE)), (("sha256", [s256head]), ("sha1", [HEAD, BASE])))


# 6. The findings of #5556's full reviews.
# A long line is decoded and checked one small piece at a time, never all pieces at once (A1, GPT-6.1 Terra 1; A4, Gemini 4 Neon 1).
many_wide = new_repo("widerepo")
wbase = commit(many_wide, {"l.txt": "0\n"})
whead = commit(many_wide, {"l.txt": ("\U0001F600".encode() + b"\xe9" * ((1 << 20) - 4)) * 3 + b"\n"})
tracemalloc.start()
wide_refused = refused(lambda: review.make_diff(many_wide, wbase, whead))
wide_peak = tracemalloc.get_traced_memory()[1]
tracemalloc.stop()
check("a 3 MiB line that is not UTF-8, with a character outside the basic plane in each MiB, is refused under 32 MiB (#5556 A1 and A4)",
      (wide_refused, wide_peak < 32 << 20), ("the diff is larger than 4194304 bytes as the reviewer reads it", True))
pulled = []
def counted(raw):
    for piece in review.shown_line(raw): pulled.append(1); yield piece
check("and under a 64 MiB address-space limit it is refused, never a MemoryError (#5556 A1, kept open by GPT-6.1 Terra)", limited(f"""
try: review.make_diff({many_wide!r}, {wbase!r}, {whead!r}); print("done")
except SystemExit as e: print(e)""", mib=64), "the diff is larger than 4194304 bytes as the reviewer reads it")
check("and the pieces of a line stop being made once the bound is passed (#5556 A1 and A4)",
      (refused(lambda: review.lines_bounded(io.BytesIO(b"\xe9" * 90_000 + b"\n"), counted, 100_000, "the diff")), len(pulled)),
      ("the diff is larger than 100000 bytes as the reviewer reads it", 2))


class PrefixThenEndless:
    """Lines near the bound, then a line that never ends."""
    reads = 0
    def read(self, n=-1):
        PrefixThenEndless.reads += 1
        return b"y" * 999 + b"\n" if PrefixThenEndless.reads == 1 else b"x" * n


real_chunk, review.CHUNK = review.CHUNK, 600
endless_refused = refused(lambda: review.lines_bounded(PrefixThenEndless(), review.shown_line, 1_500, "the diff"))
review.CHUNK = real_chunk
check("a line that never ends, after lines near the bound, is refused at the next piece, counting what is already held (#5556 A6, Gemini 4 Neon 3)",
      (endless_refused, PrefixThenEndless.reads), ("the diff is larger than 1500 bytes as the reviewer reads it", 2))
# No variable of the environment and no setting of the system or the user changes the diff (A2, GPT-6.1 Terra 2).
ctx = new_repo("ctxrepo")
xbase = commit(ctx, {"s.py": "def login():\n    require_password()\n    x = 1\n"})
xhead = commit(ctx, {"s.py": "def login():\n    require_password()\n    x = 2\n"})
user_config = os.path.join(TMP, "user-gitconfig")
open(user_config, "w").write("[diff \"default\"]\n\tbinary = true\n[diff]\n\tcontext = 0\n")
saved = {k: os.environ.get(k) for k in ("GIT_DIFF_OPTS", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_PARAMETERS", "GIT_EXTERNAL_DIFF")}
os.environ.update({"GIT_DIFF_OPTS": "--unified=0", "GIT_CONFIG_GLOBAL": user_config, "GIT_CONFIG_PARAMETERS": "'diff.noprefix'='true'", "GIT_EXTERNAL_DIFF": "false"})
xdiff = review.make_diff(ctx, xbase, xhead)
for k, v in saved.items():
    if v is None: os.environ.pop(k, None)
    else: os.environ[k] = v
check("GIT_DIFF_OPTS, GIT_CONFIG_PARAMETERS, GIT_EXTERNAL_DIFF and the user's diff.default.binary do not change the diff (#5556 A2, GPT-6.1 Terra 2)",
      (" require_password()" in xdiff, "diff --git a/s.py b/s.py" in xdiff, "+    x = 2" in xdiff, "Binary files" in xdiff), (True, True, True, False))
# The repository's default diff driver is refused (A5, Gemini 4 Neon 2).
for k, v in (("diff.default.binary", "true"), ("diff.default.xfuncname", "^x")):
    sh("git", "config", k, v, cwd=ctx)
    check(f"a repository that sets {k} is refused (#5556 A5, Gemini 4 Neon 2)", refused(lambda: review.make_diff(ctx, xbase, xhead)), f"the repository sets {k.lower()}, which would change the diff")
    sh("git", "config", "--unset", k, cwd=ctx)
sh("git", "config", "diff.default.extra.binary", "true", cwd=ctx)
extra_diff = []
check("and without it the diff is made, even with a driver named default.extra, which no file uses (#5556 A10, Gemini 4 Neon N2)",
      (refused(lambda: extra_diff.append(review.make_diff(ctx, xbase, xhead))), "+    x = 2" in "".join(extra_diff)), ("done", True))
# git is run by its full path, as the caller's PATH finds it, wherever it is installed (#5556 A8, GPT-6.1 Terra N5).
elsewhere = os.path.join(TMP, "elsewhere-bin"); os.makedirs(elsewhere)
mark = os.path.join(TMP, "elsewhere-git-ran")
open(os.path.join(elsewhere, "git"), "w").write(f"#!/bin/sh\necho ran >> '{mark}'\nexec '{shutil.which('git')}' \"$@\"\n")
os.chmod(os.path.join(elsewhere, "git"), 0o755)
ran_elsewhere = subprocess.run(
      [sys.executable, "-I", "-c", f"import sys; sys.path.insert(0, {os.path.dirname(os.path.abspath(__file__))!r}); import review; "
       f"print('+    x = 2' in review.make_diff({ctx!r}, {xbase!r}, {xhead!r}))"],
      capture_output=True, text=True, env={"PATH": elsewhere + os.pathsep + os.defpath}).stdout.strip()
check("the git the caller's PATH finds first runs, even outside /bin and /usr/bin (#5556 A8, GPT-6.1 Terra N5)",
      (ran_elsewhere, os.path.exists(mark)), ("True", True))
# A git found through a relative or empty part of the PATH is still that git, after any change of folder (#5556 A11, GPT-6.1 Terra N8; A12, Gemini 4 Neon N3).
moved = os.path.join(TMP, "moved"); os.makedirs(moved)
for name, path_value in (("a relative", "elsewhere-bin" + os.pathsep + os.defpath), ("an empty", os.pathsep + os.defpath)):
    os.remove(mark) if os.path.exists(mark) else None
    start = TMP if name == "a relative" else elsewhere
    got = subprocess.run([sys.executable, "-I", "-c", f"import os, sys; sys.path.insert(0, {os.path.dirname(os.path.abspath(__file__))!r}); import review; "
                          f"os.chdir({moved!r}); print(review.GIT, '+    x = 2' in review.make_diff({ctx!r}, {xbase!r}, {xhead!r}))"],
                         capture_output=True, text=True, cwd=start, env={"PATH": path_value})
    check(f"a git found through {name} part of the PATH is run by its full path, even after a change of folder (#5556 A11 and A12)",
          (got.stdout.strip(), os.path.exists(mark)), (f"{os.path.join(elsewhere, 'git')} True", True))
# Only a commit is taken as a commit (A3, GPT-6.1 Terra 3).
xblob = sh("git", "rev-parse", f"{xhead}:s.py", cwd=ctx); xtree = sh("git", "rev-parse", f"{xhead}^{{tree}}", cwd=ctx)
sh("git", "tag", "-a", "-m", "t", "v1", xhead, cwd=ctx); xtag = sh("git", "rev-parse", "v1", cwd=ctx)
check("the ID of a file, a folder or a tag is refused as a commit (#5556 A3, GPT-6.1 Terra 3)",
      [refused(lambda: review.make_diff(ctx, xbase, o)).split(" (")[0] for o in (xblob, xtree, xtag)],
      [f"git rev-parse --verify --end-of-options {xblob}^{{commit}} failed", f"git rev-parse --verify --end-of-options {xtree}^{{commit}} failed", f"{xtag} is not a commit"])

# 7. The copies hold exactly the committed files.
REPO = new_repo("copyrepo")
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

# 8. A malformed tree never writes outside the copies (#5554 A1, GPT-6.1 Terra 1).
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

# 9. Bounds of the copies: no output and no file is held whole (#5554 A4, A21; GPT-6.1 Terra 4, N5 and N9).
real_chunk, review.CHUNK, review.subprocess.Popen, Spy.biggest = review.CHUNK, 1_000, SpyPopen, 0
review.make_trees(REPO, HEAD, BASE, os.path.join(TMP, "chunked"))
review.subprocess.Popen, review.CHUNK = real_popen, real_chunk
check("make_trees reads git's output at most one piece at a time (#5554 A15)", Spy.biggest, 1_000)
check("and a file bigger than one piece is copied whole", open(os.path.join(TMP, "chunked/head/lib/big.txt"), "rb").read(),
      sh("git", "show", f"{HEAD}:lib/big.txt", cwd=REPO).encode() + b"\n")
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
Endless.reads = 0
real_output, review.git_output = review.git_output, lambda repo, args, read: read(Endless())
check("an entry that never ends is refused once it passes the bound, never held as it grows",
      (refused(lambda: review.tree_entries(REPO, HEAD)), Endless.reads), ("an entry of the tree of " + HEAD + " is longer than 8192 bytes", 1))
review.git_output = real_output
check("and the submodule has no files in the copies", (review.make_trees(sub, shead, sbase, os.path.join(TMP, "subtrees")),
      os.listdir(os.path.join(TMP, "subtrees/head"))), (None, ["a.txt"]))

# 10. The findings of #5555's full reviews and conferences, on the copies.
review.make_trees(rep, rhead, rbase, os.path.join(TMP, "repltrees"))
check("make_trees never reads replace objects, so the head's file is copied (#5555, GPT-6.1 Terra 1)", open(os.path.join(TMP, "repltrees/head/guard.ts")).read(), "export const on = false;\n")
review.make_trees(s256, s256head, s256base, os.path.join(TMP, "s256trees"))
check("make_trees works in a SHA-256 repository (#5555, GPT-6.1 Terra N5, Gemini 4 Neon N1)", open(os.path.join(TMP, "s256trees/head/a.ts")).read(), "2\n")
check("and checks each commit against the repository's object format, as make_diff does, before any copy is made (#5555 A18, Gemini 4 Neon N5)",
      ([refused(lambda: review.make_trees(s256, h, s256base, os.path.join(TMP, "fmt" + str(n)))) for n, h in enumerate((s256head[:40], "a" * 40))]
       + [refused(lambda: review.make_trees(REPO, "b" * 64, BASE, os.path.join(TMP, "fmt2")))], [os.path.exists(os.path.join(TMP, f"fmt{n}")) for n in range(3)]),
      ([f"commit IDs {s256head[:40]} and {s256base} do not match the repository's object format 'sha256'",
        "commit IDs " + "a" * 40 + f" and {s256base} do not match the repository's object format 'sha256'",
        "commit IDs " + "b" * 64 + f" and {BASE} do not match the repository's object format 'sha1'"], [False] * 3))
# The copies of a SHA-256 repository are made, the listing checked against its folders' SHA-256 IDs (#5564 A1).
s256deep = commit(s256, {"d/e/f.txt": "deep\n", "x.ts": "3\n"})
review.make_trees(s256, s256deep, s256base, os.path.join(TMP, "s256copies"))
check("the copies of a SHA-256 repository are made, with each folder's listing checked against its ID (#5564 A1)",
      (open(os.path.join(TMP, "s256copies/head/d/e/f.txt")).read(), sorted(os.listdir(os.path.join(TMP, "s256copies/base")))), ("deep\n", ["a.ts"]))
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
ecommit = tree_commit(mal, [f"120000 blob {blob(mal, b'target')}\ta", f"040000 tree {review.EMPTY_TREES['sha1']}\ta"])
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
# An entry with "/" in its name, which git fsck refuses, makes no folder that is not an entry (#5562 A3, Gemini 4 Neon 1).
slashed = loose("tree", b"100644 d/e/f\0" + bytes.fromhex(leaf))
scommit_deep = tree_commit(deep, [f"040000 tree {slashed}\ttop"])
check("an entry with / in its name, whose folders are no entries, is refused before anything is made (#5562 A3, Gemini 4 Neon 1)",
      (refused(lambda: review.make_trees(deep, scommit_deep, scommit_deep, os.path.join(TMP, "slashed"))), os.path.exists(os.path.join(TMP, "slashed"))),
      ("a path without an entry for its folder", False))
# Root's entry "a/f", next to an empty folder "a", reads like a file f in a when the listing is flattened: the listing no
# longer matches the IDs git keeps for the folders, so it is refused before anything is made (#5564 A1, GPT-6.1 Terra).
fake_root = loose("tree", b"40000 a\0" + bytes.fromhex(loose("tree", b"")) + b"100644 a/f\0" + bytes.fromhex(leaf))
fcommit = sh("git", "commit-tree", fake_root, "-m", "fake", cwd=deep)
check("an empty folder a next to root's entry a/f, which looks like a file f in a, is refused before anything is made (#5564 A1, GPT-6.1 Terra)",
      (refused(lambda: review.make_trees(deep, fcommit, fcommit, os.path.join(TMP, "fakeslash"))), os.path.exists(os.path.join(TMP, "fakeslash"))),
      ("the tree of " + fcommit + " is not what git lists at 'a/'", False))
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
      (refused(lambda: review.make_trees(mal, ok_link, mcommit, os.path.join(TMP, "halfcopy"))), os.listdir(os.path.join(TMP, "halfcopy"))), ("two entries of one path", []))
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


nofiles = tree_commit(mal, [f"040000 tree {review.EMPTY_TREES['sha1']}\tdir"])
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
class Partial(Failing):
    """A git cat-file that gives the first file's header and part of it, then stops."""
    def __init__(self, *a, **k):
        super().__init__()
        self.stdout = io.BytesIO(f"{first_file[1]} blob {first_file[2]}\n".encode() + b"part")


first_file = [i for i in review.checked_items(HEAD, review.tree_entries(REPO, HEAD)) if i[0] == "100644" and i[2] > 4][0]
seen_at_removal, real_remove = [], review.remove_copy
review.remove_copy = lambda p: seen_at_removal.append(open(os.path.join(p, first_file[3]), "rb").read()) or real_remove(p)
review.subprocess.Popen = lambda args, **k: Partial() if "cat-file" in args else real_popen_for_cat(args, **k)
partial = refused(lambda: review.make_trees(REPO, HEAD, BASE, os.path.join(TMP, "partialcat")))
review.subprocess.Popen, review.remove_copy = real_popen_for_cat, real_remove
check("a file git cat-file stopped in the middle of is removed with its copy (#5555 A20, GPT-6.1 Terra N10)",
      (partial, seen_at_removal, os.listdir(os.path.join(TMP, "partialcat"))), (f"git cat-file stopped while copying {first_file[3]!r} of {HEAD}", [b"part"], []))
old_umask = os.umask(0o444)
try:
    review.subprocess.Popen = lambda args, **k: Partial() if "cat-file" in args else real_popen_for_cat(args, **k)
    masked = refused(lambda: review.make_trees(REPO, HEAD, BASE, os.path.join(TMP, "maskedcat")))
finally:
    review.subprocess.Popen = real_popen_for_cat
    os.umask(old_umask)
check("and a copy made under a umask that leaves folders unreadable is removed too, with its folder readable, also for a user who is not root (#5555 A4; #5560 A1)",
      (masked.startswith("git cat-file stopped while copying"), os.listdir(os.path.join(TMP, "maskedcat"))), (True, []))
# A copy whose folders cannot be listed, at any depth, is removed: each is made readable before it is read (#5560 A5).
locked = os.path.join(TMP, "locked")
os.makedirs(os.path.join(locked, "a/b/c")); open(os.path.join(locked, "a/b/c/f"), "w").close()
for d in ("a/b/c", "a/b", "a", ""): os.chmod(os.path.join(locked, d), 0o333)
review.remove_copy(locked)
check("remove_copy removes a copy whose folders, nested three deep, cannot be listed (#5560 A5, Gemini 4 Neon 2)", os.path.lexists(locked), False)
# Under a umask that leaves nothing readable, a copy is still readable by everyone, its modes from the tree (#5560 A2).
exe = new_repo("exerepo")
ebase = commit(exe, {"x.txt": "x\n"})
os.chmod(os.path.join(exe, "x.txt"), 0o755)
ehead = commit(exe, {"d/e/f.txt": "f\n", "lib.txt": "l\n"})
old_umask = os.umask(0o777)
try: review.make_trees(exe, ehead, ebase, os.path.join(TMP, "umasked/copies"))
finally: os.umask(old_umask)
modes = {p: oct(os.stat(os.path.join(TMP, "umasked/copies/head", p)).st_mode & 0o777) for p in ("", "d", "d/e", "d/e/f.txt", "x.txt", "lib.txt")}
check("under a umask of 0777, the copy's folders are 0755 and its files 0644, or 0755 when executable, as the tree says (#5560 A2, GPT-6.1 Terra 2)",
      (oct(os.stat(os.path.join(TMP, "umasked/copies")).st_mode & 0o777), modes),
      ("0o755", {"": "0o755", "d": "0o755", "d/e": "0o755", "d/e/f.txt": "0o644", "x.txt": "0o755", "lib.txt": "0o644"}))
# A tree as deep as a path allows is copied and removed: folders are made one level at a time, never by recursion (#5560 A3).
deep = new_repo("nested1100")
dblob = blob(deep, b"deep\n")
dtree = sh("git", "mktree", cwd=deep, data=f"100644 blob {dblob}\tf\n".encode())
for _ in range(1_100): dtree = sh("git", "mktree", cwd=deep, data=f"040000 tree {dtree}\ta\n".encode())
dcommit = sh("git", "commit-tree", dtree, "-m", "deep", cwd=deep)
review.make_trees(deep, dcommit, dcommit, os.path.join(TMP, "deeptrees"))
dpath = os.path.join(TMP, "deeptrees/head", "a/" * 1_100 + "f")
check("a tree of 1,100 nested folders, a path of 2,201 bytes, is copied (#5560 A3, GPT-6.1 Terra 3)", open(dpath).read(), "deep\n")
# Removed with at most 256 file descriptors open, where shutil.rmtree needs one for each level (#5560 A6).
import resource
soft_nofile, hard_nofile = resource.getrlimit(resource.RLIMIT_NOFILE)
real_copy_tree = review.copy_tree
resource.setrlimit(resource.RLIMIT_NOFILE, (256, hard_nofile))
try:
    review.remove_copy(os.path.join(TMP, "deeptrees/head")); review.remove_copy(os.path.join(TMP, "deeptrees/base"))
    gone_deep = os.listdir(os.path.join(TMP, "deeptrees"))
    # A copy of 1,100 nested folders made before the base fails is removed too, within the same limit.
    def copy_then_fail(repo, commit, items, dest):
        if dest.endswith("base"): raise SystemExit("base failed")
        real_copy_tree(repo, commit, items, dest)
    review.copy_tree = copy_then_fail
    deep_failed = refused(lambda: review.make_trees(deep, dcommit, dcommit, os.path.join(TMP, "deepfail")))
finally:
    review.copy_tree = real_copy_tree
    resource.setrlimit(resource.RLIMIT_NOFILE, (soft_nofile, hard_nofile))
check("and removed, head and base, with at most 256 file descriptors open (#5560 A6, GPT-6.1 Terra N7, Gemini 4 Neon N1)", gone_deep, [])
check("and a deep copy made before the base fails is removed too, within that limit", (deep_failed, os.listdir(os.path.join(TMP, "deepfail"))), ("base failed", []))
# Removed without recursion, so a deep copy is removed in any Python: os.walk recursed before Python 3.12 (#5560 A6,
# GPT-6.1 Terra, second conference). With a recursion limit of 100, a walk that recursed would stop at the 100th level.
review.make_trees(deep, dcommit, dcommit, os.path.join(TMP, "deeprecursion"))
old_recursion = sys.getrecursionlimit()
sys.setrecursionlimit(100)
try: review.remove_copy(os.path.join(TMP, "deeprecursion/head")); review.remove_copy(os.path.join(TMP, "deeprecursion/base"))
finally: sys.setrecursionlimit(old_recursion)
check("and removed without recursion, so in any Python: with a recursion limit of 100 (#5560 A6, GPT-6.1 Terra, second conference)",
      os.listdir(os.path.join(TMP, "deeprecursion")), [])
# A folder named with "..", and a name with a file in the way, are refused before anything is made, so the folder the
# copies go in is always the one the caller named (#5560 A7, GPT-6.1 Terra N8; #5560 A10, GPT-6.1 Terra N11).
open(os.path.join(TMP, "afile"), "w").close()
def said(call):
    """The whole message of the SystemExit call raises; "done" if none."""
    try: call(); return "done"
    except SystemExit as e: return str(e)
check("a folder named missing/../copies is refused, and nothing is made at missing or at copies (#5560 A7)",
      (said(lambda: review.make_trees(REPO, HEAD, BASE, os.path.join(TMP, "nothere/../dotted"))),
       os.path.exists(os.path.join(TMP, "nothere")), os.path.exists(os.path.join(TMP, "dotted"))),
      (f"the copies' folder is named with '..': {os.path.join(TMP, 'nothere/../dotted')!r}", False, False))
check("a folder named file/../copies is refused, and nothing is made at copies (#5560 A10)",
      (said(lambda: review.make_trees(REPO, HEAD, BASE, os.path.join(TMP, "afile/../filecopies"))).startswith("the copies' folder is named with '..'"),
       os.path.exists(os.path.join(TMP, "filecopies"))), (True, False))
check("a folder named file/copies is refused as not a folder, and nothing is made (#5560 A10)",
      (said(lambda: review.make_trees(REPO, HEAD, BASE, os.path.join(TMP, "afile/copies"))), os.path.isfile(os.path.join(TMP, "afile"))),
      (f"{os.path.join(TMP, 'afile')!r}, in the name of the copies' folder, is not a folder", True))
# An empty name is refused, and nothing is made in the current folder (#5562 A1, GPT-6.1 Terra 1).
empty_cwd = os.path.join(TMP, "emptycwd"); os.mkdir(empty_cwd)
old_cwd = os.getcwd(); os.chdir(empty_cwd)
try: empty_said = said(lambda: review.make_trees(REPO, HEAD, BASE, ""))
finally: os.chdir(old_cwd)
check("an empty name for the copies' folder is refused, and nothing is made in the current folder (#5562 A1, GPT-6.1 Terra 1)",
      (empty_said, os.listdir(empty_cwd)), ("the copies' folder has no name", []))
# A relative name, and one with "." or doubled slashes, name the folder the caller reads.
old_cwd = os.getcwd(); os.chdir(TMP)
try: review.make_trees(REPO, HEAD, BASE, "rel/./copies//")
finally: os.chdir(old_cwd)
check("a relative name with . and doubled slashes gets the copies where the caller reads them",
      sorted(os.listdir(os.path.join(TMP, "rel/copies"))), ["base", "head"])
# Each folder is made once, never once per file and level (#5560 A9, Gemini 4 Neon N2): the folders made are counted,
# not timed, so a slow disk never fails the check (#5560 A11, GPT-6.1 Terra N12).
fast = os.path.join(TMP, "fastfolders"); os.mkdir(fast)
real_mkdir, mkdirs, made_folders = os.mkdir, [], set()
def counting_mkdir(path, *a, **k):
    mkdirs.append(path); real_mkdir(path, *a, **k)
os.mkdir = counting_mkdir
try:
    for i in range(4_000): review.make_folders(fast, "a/" * 1_500 + f"f{i}", made_folders)
finally: os.mkdir = real_mkdir
check("4,000 files under 1,500 nested folders make each folder once: 1,500 folders made (#5560 A9 and A11)",
      (len(made_folders), len(mkdirs), len(set(mkdirs))), (1_500, 1_500, 1_500))
review.remove_copy(fast)
# What git cat-file wrote on its error output goes with the error, also when the error was first seen in its output (#5560 A4).
class Saying(Failing):
    """A git cat-file that says why on its error output and gives nothing."""
    def __init__(self, *a, **k):
        super().__init__()
        k["stderr"].write(b"fatal: object damaged\n"); k["stderr"].flush()
        self.stdout = io.BytesIO(b"")
review.subprocess.Popen = lambda args, **k: Saying(**k) if "cat-file" in args else real_popen_for_cat(args, **k)
try: review.make_trees(REPO, HEAD, BASE, os.path.join(TMP, "sayingcat")); said = "done"
except SystemExit as e: said = str(e)
review.subprocess.Popen = real_popen_for_cat
check("an error seen in git cat-file's output carries what git said (#5560 A4, GPT-6.1 Terra 4)", said.endswith("(git cat-file said: fatal: object damaged)"), True)
class SayingBroken(Broken):
    """A git cat-file that says why on its error output and stops: writing to it fails with a broken pipe."""
    def __init__(self, *a, **k):
        super().__init__()
        k["stderr"].write(b"fatal: packfile corrupted\n"); k["stderr"].flush()
review.subprocess.Popen = lambda args, **k: SayingBroken(**k) if "cat-file" in args else real_popen_for_cat(args, **k)
try: review.make_trees(REPO, HEAD, BASE, os.path.join(TMP, "sayingbroken")); said_broken = ("done", None)
except SystemExit as e: said_broken = (str(e), type(e.__cause__).__name__)
review.subprocess.Popen = real_popen_for_cat
check("a broken pipe to git cat-file carries what git said, with the broken pipe as its cause (#5562 A2, GPT-6.1 Terra 2, Gemini 4 Neon 2)",
      said_broken, ("flush (git cat-file said: fatal: packfile corrupted)", "BrokenPipeError"))
class SayingFull(SayingBroken):
    """A git cat-file that says something on its error output and gives a file, while the disk is full."""
    def __init__(self, *a, **k):
        super().__init__(**k)
        self.stdin, self.returncode = Failing.Input(), 0
        self.stdout = io.BytesIO("".join(f"{oid} blob {size}\n" for _, oid, size, _ in review.checked_items(HEAD, review.tree_entries(REPO, HEAD))).encode())
def full_open(path, mode="r", *a, **k):
    if "w" in mode and "fullcat" in str(path): raise OSError(28, "No space left on device")
    if "w" in mode and "pipedfile" in str(path): raise BrokenPipeError(32, "Broken pipe from the file system")
    return open(path, mode, *a, **k)
review.open = full_open
review.subprocess.Popen = lambda args, **k: SayingFull(**k) if "cat-file" in args else real_popen_for_cat(args, **k)
try: review.make_trees(REPO, HEAD, BASE, os.path.join(TMP, "fullcat")); full_disk = "done"
except OSError as e: full_disk = e.errno
except SystemExit as e: full_disk = "SystemExit: " + str(e)
finally:
    review.subprocess.Popen = real_popen_for_cat
    del review.open
check("a full disk while copying stays an OSError, even when git cat-file said something (#5562 A4, GPT-6.1 Terra N10)", full_disk, 28)
review.open = full_open
review.subprocess.Popen = lambda args, **k: SayingFull(**k) if "cat-file" in args else real_popen_for_cat(args, **k)
try: review.make_trees(REPO, HEAD, BASE, os.path.join(TMP, "pipedfile")); piped_file = "done"
except BrokenPipeError as e: piped_file = ("BrokenPipeError", e.errno)
except SystemExit as e: piped_file = "SystemExit: " + str(e)
finally:
    review.subprocess.Popen = real_popen_for_cat
    del review.open
check("and so does a broken pipe from the file being written, which is not git's input (#5562 A4 and A5, GPT-6.1 Terra N10 and N20)",
      piped_file, ("BrokenPipeError", 32))
review.remove_copy = lambda p: (_ for _ in ()).throw(PermissionError("denied"))
review.subprocess.Popen = lambda args, **k: Partial() if "cat-file" in args else real_popen_for_cat(args, **k)
try: review.make_trees(REPO, HEAD, BASE, os.path.join(TMP, "stuckcat")); stuck = ("done", None)
except SystemExit as e: stuck = (str(e).split(" (")[0], type(e.__cause__).__name__)
review.subprocess.Popen, review.remove_copy = real_popen_for_cat, real_remove
check("and a copy that cannot be removed is an error that names it, with the first failure as its cause (#5555 A4, GPT-6.1 Terra)",
      stuck, (f"a half-written copy could not be removed: {os.path.join(TMP, 'stuckcat', 'head')}", "SystemExit"))
gone = new_repo("gonerepo")
gcommit = commit(gone, {"a.txt": "a\n"})
gblob = sh("git", "rev-parse", f"{gcommit}:a.txt", cwd=gone)
os.remove(os.path.join(gone, ".git/objects", gblob[:2], gblob[2:]))
check("a file git cannot give is an error, never a missing file", refused(lambda: review.make_trees(gone, gcommit, gcommit, os.path.join(TMP, "gonetrees"))),
      "git cannot read 'a.txt' of " + gcommit + " (size 'BAD')")

# 11. The findings of #5557's full reviews and conferences, on the diff.
# git's own memory is bounded: a big file is an error from git, never the machine's memory used up (A1, GPT-6.1 Terra 1).
bigfile = new_repo("bigfilerepo")
filler48 = b"".join(b"line %07d " % i + b"z" * 37 + b"\n" for i in range(1_000_000))
fbase = commit(bigfile, {"big.txt": filler48 + b"end 1\n"})
fhead = commit(bigfile, {"big.txt": filler48 + b"end 2\n"})
real_memory, review.GIT_MEMORY_BYTES = getattr(review, "GIT_MEMORY_BYTES", None), 64 << 20
small_ok = "+    x = 2" in review.make_diff(ctx, xbase, xhead)
big_refused = refused(lambda: review.make_diff(bigfile, fbase, fhead))
review.GIT_MEMORY_BYTES = real_memory
check("with git's memory bounded at 64 MiB, a small diff is made and a 48 MB file's diff is an error from git (#5557 A1, GPT-6.1 Terra 1)",
      (small_ok, big_refused.startswith("git --attr-source="), "+end 2" in review.make_diff(bigfile, fbase, fhead)), (True, True, True))
# The diff returned is made once from the bytes held. A diff near the bound, with one character outside the basic plane
# and the rest ASCII (the widest text), between two small files, is made with each process (Python's, holding the text,
# and git's) held to 128 MiB of address space, each its own limit, and the text takes 16 MiB and less than 100 bytes (A2, GPT-6.1 Terra 2; A7, its N9 and Gemini 4 Neon's N4).
nearly = new_repo("nearlyrepo")
nbase = commit(nearly, {"n.txt": "0\n"})
nhead = commit(nearly, {"n.txt": "\U0001F600" + "a" * ((4 << 20) - 1_000) + "\n"})
held = ("import resource, sys; sys.path.insert(0, sys.argv[1]); import review; "
        "resource.setrlimit(resource.RLIMIT_AS, (128 << 20, resource.getrlimit(resource.RLIMIT_AS)[1])); "
        "d = review.make_diff(*sys.argv[2:]); print(len(d.encode()), sys.getsizeof(d))")
near = subprocess.run([sys.executable, "-I", "-c", held, os.path.dirname(os.path.abspath(review.__file__)), nearly, nbase, nhead],
                      capture_output=True, text=True)
near_sizes = [int(x) for x in near.stdout.split()] if near.returncode == 0 else [0, 0]
check("a diff near the bound, with one character outside the basic plane, is made with Python and git each held to 128 MiB of address space, "
      "its text taking 16 MiB and less than 100 bytes (#5557 A2, GPT-6.1 Terra 2; A7)",
      (near.returncode, near_sizes[0] > (4 << 20) - 2_000, (16 << 20) - 8_000 < near_sizes[1] < (16 << 20) + 100), (0, True, True))
# git takes the lower limit already set, soft or hard, never more (A5, GPT-6.1 Terra's N7 and Gemini 4 Neon's N1).
lowered = ("import resource, sys; sys.path.insert(0, sys.argv[1]); import review; "
           "resource.setrlimit(resource.RLIMIT_AS, (128 << 20, resource.getrlimit(resource.RLIMIT_AS)[1])); "
           "review.git_limits(); print(*resource.getrlimit(resource.RLIMIT_AS))")
check("with a soft limit of 128 MiB already set, git gets 128 MiB, not 3 GiB (#5557 A5)",
      subprocess.run([sys.executable, "-I", "-c", lowered, os.path.dirname(os.path.abspath(review.__file__))],
                     capture_output=True, text=True).stdout.split(), [str(128 << 20)] * 2)
# A partial clone is refused before git reads any object, so git never fetches a missing one: the packs are the same
# before and after, also when a commit asked for is not in the clone (A3, GPT-6.1 Terra 3; A6, its N8 and Gemini 4 Neon's
# N3; A9, Gemini 4 Neon's N2).
src = new_repo("partialsrc", **{"uploadpack.allowFilter": "true"})
pbase = commit(src, {"p.txt": "1\n"}); phead = commit(src, {"p.txt": "2\n"})
part = os.path.join(TMP, "partialclone")
sh("git", "clone", "-q", "--no-checkout", "--filter=blob:none", "file://" + src, part, cwd=TMP)
plater = commit(src, {"p.txt": "3\n"})
packs = lambda: sorted(os.listdir(os.path.join(part, ".git/objects/pack")))
packs_before = packs()
check("a partial clone is refused before git reads any object, with no pack fetched (#5557 A3, A6 and A9)",
      (refused(lambda: review.make_diff(part, pbase, phead)), refused(lambda: review.make_diff(part, pbase, plater)), packs()),
      ("the repository is a partial clone (remote.origin.promisor)",) * 2 + (packs_before,))
check("and git runs with GIT_NO_LAZY_FETCH", review.GIT_ENV.get("GIT_NO_LAZY_FETCH"), "1")
# The decoder is never given more than DECODE_BYTES at once, also when a line's backslashes are doubled (#5558, GPT-6.1
# Terra 2).
fed, real_decoder = [], review.codecs.getincrementaldecoder
class Measured:
    def __init__(self, errors): self.inner = real_decoder("utf-8")(errors)
    def decode(self, data, final=False): fed.append(len(data)); return self.inner.decode(data, final)
review.codecs.getincrementaldecoder = lambda name: Measured
slashes = "".join(review.shown_line(b"\\" * 65_535 + b"\xff"))
review.codecs.getincrementaldecoder = real_decoder
check("a line of 65,535 backslashes that is not UTF-8 is decoded at most DECODE_BYTES at a time, and reads back (#5558, GPT-6.1 Terra 2)",
      (max(fed), slashes == "!" + "\\\\" * 65_535 + "\\xff" + review.NOT_UTF8), (review.DECODE_BYTES, True))
check("make_trees refuses a partial clone too, before git reads any object, with no pack fetched",
      (refused(lambda: review.make_trees(part, phead, pbase, os.path.join(TMP, "parttrees"))),
       refused(lambda: review.make_trees(part, plater, pbase, os.path.join(TMP, "parttrees2"))), packs(), os.path.exists(os.path.join(TMP, "parttrees"))),
      ("the repository is a partial clone (remote.origin.promisor)",) * 2 + (packs_before, False))
# git cat-file, in make_trees, runs with the same fixed environment and memory limit as every other git here.
cat_kwargs, real_popen_kw = [], review.subprocess.Popen
review.subprocess.Popen = lambda args, **k: (cat_kwargs.append(k) if "cat-file" in args else None) or real_popen_kw(args, **k)
review.make_trees(REPO, HEAD, BASE, os.path.join(TMP, "envtrees"))
review.subprocess.Popen = real_popen_kw
check("git cat-file runs with GIT_ENV and git_limits", [(k.get("env") is review.GIT_ENV, k.get("preexec_fn") is review.git_limits) for k in cat_kwargs], [(True, True)] * 2)
# The system's attributes file is not read (A4, Gemini 4 Neon 1).
check("git reads no system attributes file (#5557 A4, Gemini 4 Neon 1)",
      subprocess.run([review.GIT, "var", "GIT_ATTR_SYSTEM"], capture_output=True, text=True, env=review.GIT_ENV).stdout.strip(), "")

# 2. The read tools, over head/ and base/ of a folder written by hand.
TROOT = os.path.join(TMP, "tools")
def put(path, data):
    full = os.path.join(TROOT, path); os.makedirs(os.path.dirname(full), exist_ok=True)
    open(full, "wb").write(data.encode() if isinstance(data, str) else data)
put("head/a.txt", "one\r\ntwo\nthree")
put("head/bad.txt", b"ok\n\xff\\x\n")
put("head/empty.txt", b"")
put("head/long.txt", "short\n" + "y" * (review.BODY_CHARS * 2 + 7) + "\nafter\n")
put("head/many.txt", "".join(f"m{i}\n" for i in range(1, 1001)))
put("base/a.txt", "base\n")
os.makedirs(os.path.join(TROOT, "head/dir"))
os.symlink("../base/a.txt", os.path.join(TROOT, "head/cross"))
os.symlink("/etc", os.path.join(TROOT, "head/out"))
T = review.Tools(TROOT)
check("read_file numbers the lines, split only at a line break, a carriage return kept",
      T.read_file("head/a.txt"), "head/a.txt lines 1-3 of 3\n1\tone\r\n2\ttwo\n3\tthree\n[line 3 ends the file without a line break]")
check("a line that is not UTF-8 is marked ! after its number and reads back exactly",
      T.read_file("head/bad.txt"), "head/bad.txt lines 1-2 of 2\n1\tok\n2!\t\\xff\\\\x" + review.NOT_UTF8_LINE)
check("an empty file has no line, and a start past the end or an empty range says so",
      (T.read_file("head/empty.txt"), T.read_file("head/a.txt", 9), T.read_file("head/a.txt", 2, 1)),
      ("head/empty.txt has 0 lines; start_line=1 is past its end", "head/a.txt has 3 lines; start_line=9 is past its end",
       "head/a.txt has 3 lines; lines 2-1 is an empty range"))
check("read_file says how the file continues",
      T.read_file("head/many.txt").rsplit("\n", 2)[1:], ["400\tm400", "[the file continues: 600 more lines, from start_line=401]"])
check("and reads the range asked", T.read_file("head/many.txt", 999, 5000), "head/many.txt lines 999-1000 of 1000\n999\tm999\n1000\tm1000")
first = T.read_file("head/long.txt", 2)
check("a line longer than one result comes alone, with where it continues",
      (first.split("\n")[0], len(first.split("\n")[1]) - 2, first.split("\n")[2:]),
      (f"head/long.txt line 2 of 3, characters 0-{review.BODY_CHARS} of {review.BODY_CHARS * 2 + 7}", review.BODY_CHARS,
       [f"[line 2 continues: call again with start_line=2, end_line=2, from_char={review.BODY_CHARS}]", "[lines 3-3 were not returned; call again with start_line=3]"]))
whole = "".join(T.read_file("head/long.txt", 2, 2, c).split("\n")[1][2:] for c in (0, review.BODY_CHARS, 2 * review.BODY_CHARS))
check("and its pieces, read from_char on, make the whole line", whole, "y" * (review.BODY_CHARS * 2 + 7))
check("the line before a long one comes without it", T.read_file("head/long.txt").split("\n")[:2], ["head/long.txt lines 1-1 of 3", "1\tshort"])
def err(call):
    try: return call()
    except ValueError as e: return f"ValueError: {e}"
check("paths outside head/ and base/, and links out of them or into the other copy, are refused",
      [err(lambda p=p: T.read_file(p)) for p in ("../x", "other/a", "head/out/passwd", "head/cross")],
      ["ValueError: paths start with head/ or base/, inside this folder"] * 3 + ["ValueError: this path leads by a link into the other copy; read that copy's path instead"])
check("a folder and a missing file are errors", (T.read_file("head/dir"), T.read_file("head/nope")),
      ("error: head/dir is a directory; use list_dir", "error: head/nope is not a file"))
check("search gives path:number:text, and path:number!:text for a line that is not UTF-8",
      (T.search("t[wh]"), T.search("x", "head/bad.txt")), ("head/a.txt:2:two\nhead/a.txt:3:three", "head/bad.txt:2!:\\xff\\\\x" + review.NOT_UTF8_LINE))
check("a line kept only in part is still checked whole for UTF-8 (A23)",
      T.search("^z", "head/late.txt") if put("head/late.txt", b"z" + b"a" * (review.KEEP_BYTES + 10) + b"\xff\n") is None else None,
      "head/late.txt:1!:z" + "a" * (review.MAX_LINE_CHARS - 1) + review.NOT_UTF8_LINE + " [long line cut: read_file shows it whole]")
check("search: no match, a missing path, a path outside, an empty pattern and a bad pattern",
      [T.search("zzzq"), T.search("a", "head/nope"), T.search("a", "head/../x"), T.search("a", "other/"), T.search(""), T.search("(").startswith("error: ")],
      ["(no matches)", "error: nothing exists at head/nope (check the path with list_dir)", "error: path not allowed",
       "error: path_glob must start with head/ or base/", "error: empty pattern", True])
check("search never follows a link out of the copies", (T.search("root", "head/out"), "head/out" in T.search("root", "head/")),
      ("error: paths start with head/ or base/, inside this folder", False))
with open(os.path.join(TROOT, "head/huge.txt"), "wb") as f:
    for _ in range(50): f.write(b"\\" * (1 << 20))
    f.write(b"\xff\n")
HUGE = (100 << 20) + 4 + len(review.NOT_UTF8_LINE)
check("a line of 50 MiB of backslashes that is not UTF-8 is read and searched within 256 MiB (#5554 A22, GPT-6.1 Terra N10)", limited(f"""
T = review.Tools({TROOT!r})
r, s = T.read_file("head/huge.txt", 1, 1, 100 << 20), T.search("^[\\\\\\\\]+.$", "head/huge.txt")
print(repr((r, len(s) < review.MAX_TOOL_CHARS, s.startswith("head/huge.txt:1!:" + 2 * chr(92) * 10), s.endswith(review.NOT_UTF8_LINE + " [long line cut: read_file shows it whole]"))))
"""), repr((f"head/huge.txt line 1 of 1, characters {100 << 20}-{HUGE} of {HUGE}\n1!\t\\xff" + review.NOT_UTF8_LINE, True, True, True)))
os.remove(os.path.join(TROOT, "head/huge.txt"))
for i in range(600): put(f"head/wide/f{i:03}.txt", "".join(f"hit {j} " + "w" * 300 + "\n" for j in range(60)))
wide = T.search("hit", "head/wide/")
check("many files: the result stays within one tool result, the first rows in order, and says what it left out (A21)",
      (len(wide) <= review.MAX_TOOL_CHARS, wide.startswith("head/wide/f000.txt:1:hit 0 "), "[cut at the size limit: " in wide,
       "head/wide/f010.txt (50+)" in wide, "more files" in wide, " of 30000 matching lines shown" in wide),
      (True, True, True, True, True, True))
check("and the 50th match of a file says it may have more", "[match 50 of this file, the most a search returns per file: it may have more]" in wide, True)
# A search that runs too long is stopped by the timer: a fake git grep whose output never ends until it is killed, so
# the check fails if the timer does not kill it, and passes only on the stop's own message (#5563 A2, Gemini 4 Neon 1).
import threading
class Endless:
    """A git grep that writes nothing and never ends until it is killed."""
    def __init__(self, *a, **k):
        self.done, self.returncode, self.killed = threading.Event(), None, False
        endless = self
        class Out:
            closed = False
            def read(self, n): endless.done.wait(30); return b""
            def close(self): self.closed = True
        self.stdout = Out()
    def kill(self): self.killed = True; self.returncode = -9; self.done.set()
    def wait(self): self.done.wait(30); return self.returncode
real_popen_timer, real_seconds = review.subprocess.Popen, review.SEARCH_SECONDS
review.subprocess.Popen, review.SEARCH_SECONDS = (lambda args, **k: Endless.made.append(Endless()) or Endless.made[-1]), 0.2
Endless.made = []
try: timed_out = T.search("x", "head/")
finally: review.subprocess.Popen, review.SEARCH_SECONDS = real_popen_timer, real_seconds
check("a search that runs too long is stopped by its timer, and the error says so (#5563 A2, Gemini 4 Neon 1)",
      (Endless.made[-1].killed, timed_out), (True, "error: the search stopped (code -9; it stops after 0.2 seconds)"))
for i in range(2000): put(f"head/lots/n{i:04}" + "q" * 60, "")
pages, s = [], 1
while True:
    page = T.list_dir("head/lots", start=s); pages.append(page)
    if "[more entries: call again with start=" not in page: break
    s = int(page.rsplit("start=", 1)[1].split(",")[0])
check("list_dir pages hold entries, each within one result, and together list every entry once (A24)",
      (all(len(p) <= review.MAX_TOOL_CHARS and len(p.split("\n")) > 2 for p in pages), sum(len([l for l in p.split("\n")[1:] if l.startswith("n")]) for p in pages)),
      (True, 2000))
put("head/c:1:x", "hit\n")
check("a search quotes a path that holds a colon, so it never reads as another path and line number",
      T.search("^hit$", "head/c*"), '"head/c:1:x":1:hit')
check("list_dir says when start is past the last entry", T.list_dir("head", start=999).endswith("; start=999 is past the last"), True)
check("list_dir marks folders, does not follow links, and filters by name",
      (T.list_dir("head", contains="DIR"), [l for l in T.list_dir("head").split("\n") if l in ("cross", "out", "dir/")]),
      ('head: entries 1-1 of 1 whose name contains "DIR"\ndir/', ["cross", "dir/", "out"]))

# The findings of #5561's full reviews.
IROOT = os.path.join(TMP, "outer")
sh("git", "init", "-q", IROOT, cwd=TMP); sh("git", "config", "grep.fullName", "true", cwd=IROOT)
os.makedirs(os.path.join(IROOT, "info"), exist_ok=True)
open(os.path.join(IROOT, ".git/info/attributes"), "w").write("*.ts binary\n")
open(os.path.join(IROOT, ".gitattributes"), "w").write("*.js -diff\n")
for path, data in {"copies/head/a.ts": "secret\n", "copies/head/b.js": "secret\n", "copies/head/c.txt": "secret\n",
                   "copies/head/.gitattributes": "*.txt -diff\n", "copies/base/a.ts": "x\n"}.items():
    os.makedirs(os.path.dirname(os.path.join(IROOT, path)), exist_ok=True); open(os.path.join(IROOT, path), "w").write(data)
check("a search inside a repository, or with a .gitattributes in the copies, finds every text file, named from the copies (#5561 A1)",
      review.Tools(os.path.join(IROOT, "copies")).search("secret"), "head/a.ts:1:secret\nhead/b.js:1:secret\nhead/c.txt:1:secret")
open(os.path.join(IROOT, ".git/config"), "a").write("[broken\n")
check("and a broken configuration of that repository does not stop it", review.Tools(os.path.join(IROOT, "copies")).search("secret").count("secret"), 3)
put("head/cr.txt", b"alpha\r")
put("head/crlf.txt", b"alpha\r\nbeta\r\n")
check("read_file and search keep a carriage return, at the end of the file or before a line break (#5561 A4, A10)",
      (T.read_file("head/cr.txt"), T.read_file("head/crlf.txt"), T.search("alpha", "head/cr.txt"), T.search("alpha", "head/crlf.txt")),
      ("head/cr.txt lines 1-1 of 1\n1\talpha\r\n[line 1 ends the file without a line break]", "head/crlf.txt lines 1-2 of 2\n1\talpha\r\n2\tbeta\r", "head/cr.txt:1:alpha\r", "head/crlf.txt:1:alpha\r"))
# The last line without a line break is told apart from one with it, also when it comes alone in pieces (#5561 A12,
# GPT-6.1 Terra N9); a last line that ends with a line break gets no note, and neither does a page before the last line.
put("head/crend.txt", b"beta\nalpha\r\n")
put("head/longend.txt", b"x" * 70_000)
long_first = T.read_file("head/longend.txt")
long_rest = T.read_file("head/longend.txt", 1, 1, long_first.split("from_char=")[1].rstrip("]"))
check("read_file says when the file's last line has no line break, and only then (#5561 A12, GPT-6.1 Terra N9)",
      (T.read_file("head/crend.txt"), T.read_file("head/cr.txt", 1, 1), T.read_file("head/a.txt", 1, 2).endswith("2\ttwo"),
       "without a line break" in long_first, long_rest.endswith("x\n[line 1 ends the file without a line break]")),
      ("head/crend.txt lines 1-2 of 2\n1\tbeta\n2\talpha\r", "head/cr.txt lines 1-1 of 1\n1\talpha\r\n[line 1 ends the file without a line break]",
       True, False, True))
put("head/latenul.txt", b"\n" * 9_000 + b"\0secret\n")
check("a NUL byte after git's first 8,000 bytes: the line is found, as the docstring and README say (#5561 A5)",
      (T.search("secret", "head/latenul.txt"), "first 8,000 bytes" in review.Tools.search.__doc__), ("head/latenul.txt:9001:\0secret", True))
put("head/cutesc.txt", b"a" * 1_499 + b"\xff\n")
put("head/cutslash.txt", b"a" * 1_499 + b"\\\xff\n")
check("a line that is not UTF-8 is cut between two of its units, never inside a \\xNN or a \\\\ (#5561 A8)",
      (T.search("^a", "head/cutesc.txt"), T.search("^a", "head/cutslash.txt")),
      ("head/cutesc.txt:1!:" + "a" * 1_499 + review.NOT_UTF8_LINE + " [long line cut: read_file shows it whole]",
       "head/cutslash.txt:1!:" + "a" * 1_499 + review.NOT_UTF8_LINE + " [long line cut: read_file shows it whole]"))
check("a doubled piece is at most DECODE_BYTES characters, also when every byte becomes \\xNN and three bytes of an unfinished character were held back (#5561 A9)",
      max(len(p) for p in review.line_text(lambda size: iter([b"a" * (size - 3) + b"\xf0\x9f\x98", b"\xff" * size, b"\xff" * size]))[1] if p != review.NOT_UTF8_LINE) <= review.DECODE_BYTES, True)
# git grep that writes to its error output, with matches found, is an error; one whose output cannot be read is stopped.
class Grep:
    def __init__(self, args, out, said, code, **k):
        k["stderr"].write(said); k["stderr"].flush()
        self.stdout, self.returncode, self.killed = io.BytesIO(out), code, False
    def kill(self): self.killed = True
    def wait(self): return self.returncode
greps, real_popen_grep = [], review.subprocess.Popen
def fake_grep(out, said, code):
    review.subprocess.Popen = lambda args, **k: greps.append(Grep(args, out, said, code, **k)) or greps[-1]
    try: return T.search("x")
    finally: review.subprocess.Popen = real_popen_grep
check("a search that found matches but could not read a file is an error, never a complete result (#5561 A2)",
      fake_grep(b"head/a\0" + b"1\0x\n", b"warning: unable to read head/b: Permission denied\n", 0),
      "error: warning: unable to read head/b: Permission denied")
check("output that cannot be read is said so, and git is stopped (#5561 A7, Gemini 4 Neon 2)",
      (fake_grep(b"head/a\0" + b"one\0x\n", b"", -13), greps[-1].killed), ("error: the search output could not be read", True))
def interrupted(stream): raise KeyboardInterrupt
real_read_grep = review.read_grep; review.read_grep = interrupted
review.subprocess.Popen = lambda args, **k: greps.append(Grep(args, b"", b"", 0, **k)) or greps[-1]
try: T.search("x"); stopped = "returned"
except KeyboardInterrupt: stopped = greps[-1].killed
finally: review.read_grep, review.subprocess.Popen = real_read_grep, real_popen_grep
check("and a failure while its output is read stops git too", stopped, True)
# The findings of #5563's full reviews.
put("head/app/[handle]/page.tsx", "withinStore\n"); put("head/app/h/page.tsx", "withinStore\n")
put("head/app/a\\b/page.tsx", "withinStore\n")
check("a folder named with brackets is searched by its name, with or without a wildcard, never as a set of characters (#5563 A1, GPT-6.1 Terra 1)",
      (T.search("withinStore", "head/app/[handle]/*.tsx"), T.search("withinStore", "head/app/[handle]"), T.search("withinStore", "head/app/[handle]/page.tsx"),
       T.search("withinStore", "head/app/a\\b/*.tsx")),
      ("head/app/[handle]/page.tsx:1:withinStore", "head/app/[handle]/page.tsx:1:withinStore", "head/app/[handle]/page.tsx:1:withinStore",
       "head/app/a\\b/page.tsx:1:withinStore"))
# The findings of #5563's second full reviews (d7b805f37b).
check("a pattern of folders ending in / finds the files inside them, as the same folder named in full does (#5563 A9, GPT-6.1 Terra 1)",
      (T.search("withinStore", "head/app/*/"), T.search("withinStore", "head/app/[handle]/")),
      ("head/app/[handle]/page.tsx:1:withinStore\nhead/app/a\\b/page.tsx:1:withinStore\nhead/app/h/page.tsx:1:withinStore", "head/app/[handle]/page.tsx:1:withinStore"))
put("head/output.txt", "targetOut\n"); put("head/cross_check.ts", "targetCross\n"); put("head/..dots", "targetDots\n")
check("a wildcard inside a name is searched from the folder that name is in, even when the part before it names a link or ends in .. (#5563 A10, Gemini 4 Neon 1)",
      (T.search("targetOut", "head/out*.txt"), T.search("targetCross", "head/cross*.ts"), T.search("targetDots", "head/..*")),
      ("head/output.txt:1:targetOut", "head/cross_check.ts:1:targetCross", "head/..dots:1:targetDots"))
check("and a link before the wildcard's folder is still refused, before anything is looked at",
      (T.search("x", "head/out/*"), T.search("x", "head/out/a*"), T.search("x", "head/cross/*")),
      ("error: paths start with head/ or base/, inside this folder", "error: paths start with head/ or base/, inside this folder",
       "error: this path leads by a link into the other copy; read that copy's path instead"))
check("a path that leaves its copy by .. is said as such, never as a link (#5563 A11, Gemini 4 Neon 2)",
      [err(lambda p=p: T.read_file(p)) for p in ("head/../base/a.txt", "base/../head/a.txt")] + [err(lambda p=p: T.list_dir(p)) for p in ("head/../base", "head/..")],
      ["ValueError: this path leaves the copy it starts with by '..'; give the other copy's path instead"] * 4)
real_git = review.GIT; review.GIT = None
try: T.search("x", "head/"); no_git = "searched"
except SystemExit as e: no_git = str(e)
finally: review.GIT = real_git
check("a search without git on the PATH says so, as every other git here (#5563 A3, Gemini 4 Neon 3)", no_git, "git is not on the PATH")
os.makedirs(os.path.join(TROOT, "head/emptydir"))
check("an empty folder, or no name that holds contains, is said so, never as an empty range (#5563 A4, Gemini 4 Neon 4)",
      (T.list_dir("head/emptydir"), T.list_dir("head/emptydir", start=5), T.list_dir("head/app", contains="zzz")),
      ("head/emptydir has no entries", "head/emptydir has no entries", 'head/app has no entries whose name contains "zzz"'))
def raised_kind(call):
    try: call(); return "done"
    except Exception as e: return type(e).__name__
def raised(call):
    try: call(); return "done"
    except ValueError as e: return str(e)
check("a path given as ./head/... or as an absolute path is refused for what it is, never as a link into the other copy (#5563 A5, Gemini 4 Neon 5)",
      (raised(lambda: T.read_file("./head/a.txt")), raised(lambda: T.read_file(os.path.join(TROOT, "head/a.txt")))),
      ("paths start with head/ or base/, inside this folder", "paths start with head/ or base/, inside this folder"))
check("from_char that is not a number is an error on a short line too, as the docstring says (#5563 A6, Gemini 4 Neon 6)",
      raised(lambda: T.read_file("head/a.txt", 1, 1, "abc")).startswith("invalid literal for int()"), True)
bad = ([1], {"a": 1}, True, 1.5, float("inf"), float("nan"), "", [], {})
check("a number argument that is a list, an object, true, a fraction, infinity or empty is a ValueError in every read tool, never a TypeError nor a silent default (#5566 A1, Gemini 4 Neon 1)",
      [raised_kind(lambda v=v, k=k: T.read_file("head/a.txt", **{k: v})) for k in ("start_line", "end_line", "from_char") for v in bad] +
      [raised_kind(lambda v=v: T.list_dir("head", start=v)) for v in bad],
      ["ValueError"] * (4 * len(bad)))
check("a whole number sent as 2, 2.0 or \"2\" reads the same, and start=\"1\" lists as no start",
      (T.read_file("head/a.txt", 2, 2), T.read_file("head/a.txt", 2.0, 2.0), T.read_file("head/a.txt", "2", "2"), T.list_dir("head", start="1") == T.list_dir("head")),
      (T.read_file("head/a.txt", 2, 2),) * 3 + (True,))
class Huge(list):
    def __repr__(self): raise MemoryError("the whole value was shown")
check("a refused number argument is named by its type alone, never by building the whole value (#5566 A3, GPT-6.1 Terra N8)",
      (raised(lambda: T.read_file("head/a.txt", Huge(["x"]))), raised(lambda: T.list_dir("head", start=[1.5]))),
      ("start_line is a whole number, not a Huge", "start is a whole number, not a list"))
real_read_grep_tail = review.read_grep
review.read_grep = lambda stream: (["head/x:1:a"], 5, [], 1, False)
review.subprocess.Popen = lambda args, **k: greps.append(Grep(args, b"", b"", 0, **k)) or greps[-1]
try: only_others = T.search("x", "head/")
finally: review.read_grep, review.subprocess.Popen = real_read_grep_tail, real_popen_grep
check("a cut whose files are all too long to name says only how many, without a loose comma (#5563 A7, Gemini 4 Neon 7)",
      "may have more): 1 more file. Narrow" in only_others, True)
# review.py compiles with every warning taken as an error, so no escape in a docstring breaks its import (#5563 A8,
# GPT-6.1 Terra N3 and Gemini 4 Neon N1).
compiled = subprocess.run([sys.executable, "-I", "-W", "error", "-c", "import sys\nwith open(sys.argv[1], encoding='utf-8') as f: compile(f.read(), sys.argv[1], 'exec')",
                           review.__file__], capture_output=True, text=True)
check("review.py compiles with warnings taken as errors (#5563 A8, GPT-6.1 Terra N3, Gemini 4 Neon N1)", (compiled.returncode, compiled.stderr), (0, ""))
# Reading a few lines of a large file does not look for each line break of it (#5561 A3), counted, not timed (#5561 A11).
class Finds(bytes):
    calls = 0
    def find(self, *a): Finds.calls += 1; return super().find(*a)
class Pieces(io.BytesIO):
    def read(self, *a): return Finds(super().read(*a))
many_lines = Pieces(b"\n" * (8 << 20) + b"last\n")
Finds.calls = 0; first_spans = review.file_lines(many_lines, 1, 2, 10); first_finds = Finds.calls
Finds.calls = 0; last_spans = review.file_lines(many_lines, (8 << 20) + 1, (8 << 20) + 1, 10); last_finds = Finds.calls
check("reading two lines of a file of 8 Mi lines, its first or its last, looks for line breaks only in the piece that holds them, never in the other 7 MiB (#5561 A3, GPT-6.1 Terra 3)",
      (first_spans, last_spans, first_finds <= review.CHUNK + 2, last_finds <= review.CHUNK + 2),
      (([(1, 0, 0), (2, 1, 1)], (8 << 20) + 1), ([((8 << 20) + 1, 8 << 20, (8 << 20) + 4)], (8 << 20) + 1), True, True))
# 3. The requests and the form of the answers.
DOCS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..")
def doc(name): return open(os.path.join(DOCS, name), encoding="utf-8").read()
def bad(call):
    try: call(); return "made"
    except review.RequestError as e: return str(e)
H40, B40, F40 = "a" * 40, "b" * 40, "c" * 40
DIFF = "diff --git a/x b/x\n+{{PR}} @@RESPOSTA@@ ===== DIFF DO PR =====\n"
tpl = doc(review.FULL_REQUEST)
req = review.full_request(tpl, 5600, H40, B40, 44, 40, DIFF)
check("the complete review's markers are filled, the diff last and whole, so a marker inside it stays as it is",
      ("PR: #5600" in req, H40 in req, B40 in req, "no máximo 44 rodadas" in req, "no máximo 40 vezes" in req, req.endswith(DIFF) or DIFF in req, "{{" in req.replace("{{PR}} @@", "")),
      (True, True, True, True, True, True, False))
check("an empty diff, a template without a marker, or one with a marker it does not fill, is refused",
      (bad(lambda: review.full_request(tpl, 1, H40, B40, 44, 40, " \n")), bad(lambda: review.full_request(tpl.replace("{{BASE}}", "x"), 1, H40, B40, 44, 40, DIFF)),
       bad(lambda: review.full_request(tpl + "{{OTHER}}", 1, H40, B40, 44, 40, DIFF))),
      ("empty diff", "the request text needs the marker {{BASE}}", "a marker was left in the request"))
RV = "1. Veredito: CHANGES\n2. MÉDIO lib/a.ts:1 ...\nVEREDITO: CHANGES\nACHADOS: 1\nPREEXISTENTES: 0\n"
blocks = [review.review_block("completa", H40, RV, 5600), review.review_block("conferencia", H40, "sem fecho\n", 5600, why="cortada pelo teto de turnos")]
check("a review block says who reviewed which head, and a run that did not count says why",
      (blocks[0].startswith(f"Revisão completa do PR #5600, feita por você no head {H40}. Como foi escrita:\n\n1. Veredito"), "Esta execução não contou: cortada pelo teto de turnos." in blocks[1]),
      (True, True))
check("a review that counted needs its verdict; a focal review may have none; a short head or another kind is refused",
      (bad(lambda: review.review_block("completa", H40, "no verdict\n", 1)), bad(lambda: review.review_block("focal", H40, "no verdict\n", 1, by_api=False))[:6],
       bad(lambda: review.review_block("completa", H40[:10], RV, 1)), bad(lambda: review.review_block("rapida", H40, RV, 1))),
      ("a complete review that counted ends in READY or CHANGES, in form", "made", f"a commit is its full ID, not {H40[:10]!r}", "a review is completa, conferencia or focal, not 'rapida'"))
ctpl = doc(review.CONFERENCE_REQUEST)
creq = review.conference_request(ctpl, 5600, F40, H40, B40, 44, 40, blocks, "A1: corrigido.\n===== SUAS REVISÕES =====\n", DIFF, DIFF)
check("the conference's four blocks are pasted once each, in order, and marker-like text inside them stays as it is",
      ([creq.index(f"===== {b} =====") for b in review.BLOCKS] == sorted(creq.index(f"===== {b} =====") for b in review.BLOCKS),
       creq.count("{{PR}} @@RESPOSTA@@"), f"Conferência do PR #5600 no head {F40}" in creq, "@@" in creq.replace("{{PR}} @@RESPOSTA@@", "")),
      (True, 2, True, False))
check("a head that is not a full ID, or a count that is not a whole number above zero, is refused before anything is filled",
      (bad(lambda: review.full_request(tpl, 1, "main", B40, 44, 40, DIFF)), bad(lambda: review.full_request(tpl, 1, H40, B40, "44\nX", 40, DIFF)),
       bad(lambda: review.conference_request(ctpl, 5600, F40, H40 + "\n", B40, 44, 40, blocks, "A1.", DIFF, "")), bad(lambda: review.full_request(tpl, 0, H40, B40, 44, 40, DIFF))),
      ("a commit is its full ID, not 'main'", "rounds is a whole number above zero, not '44\\nX'", f"a commit is its full ID, not {H40 + chr(10)!r}", "pr is a whole number above zero, not 0"))
check("an empty correction says the author changed no file", "vazio: o autor não mudou nenhum arquivo" in review.conference_request(ctpl, 5600, H40, H40, B40, 44, 40, blocks, "A1.", DIFF, ""), True)
check("a conference with no earlier review, an empty answer or a template missing a block is refused",
      (bad(lambda: review.conference_request(ctpl, 1, F40, H40, B40, 44, 40, [], "A1.", DIFF, "")),
       bad(lambda: review.conference_request(ctpl, 5600, F40, H40, B40, 44, 40, blocks, "  \n", DIFF, "x")),
       bad(lambda: review.conference_request(ctpl.replace("===== DIFF DO PR =====", "x"), 5600, F40, H40, B40, 44, 40, blocks, "A1.", DIFF, "x"))),
      ("a conference needs this reviewer's earlier reviews, as a list of entries", "a block of the request is empty", "the request needs its four blocks, once each and in order"))
rtpl, crtpl = doc(review.FULL_REQUEST_READ), doc(review.CONFERENCE_REQUEST_READ)
rreq = review.full_request(rtpl, 5600, H40, B40, 44, None, DIFF)
crreq = review.conference_request(crtpl, 5600, F40, H40, B40, 44, None, blocks, "A1.", DIFF, "")
check("the read-only texts of RA (c) are filled without test runs, and neither text is filled with the other's runs (#5569 A1, GPT-6.1 Terra 1, Gemini 4 Neon 1)",
      ("PR: #5600" in rreq, "run_test" in rreq, "{{" in rreq.replace("{{PR}} @@", ""), f"Conferência do PR #5600 no head {F40}" in crreq, "run_test" in crreq,
       "@@" in crreq.replace("{{PR}} @@RESPOSTA@@", ""), bad(lambda: review.full_request(tpl, 1, H40, B40, 44, None, DIFF)),
       bad(lambda: review.conference_request(ctpl, 1, F40, H40, B40, 44, None, blocks, "A1.", DIFF, "")),
       bad(lambda: review.full_request(rtpl, 1, H40, B40, 44, 40, DIFF)), bad(lambda: review.conference_request(crtpl, 1, F40, H40, B40, 44, 40, blocks, "A1.", DIFF, "")),
       bad(lambda: review.full_request(tpl, 1, H40, B40, 44, 0, DIFF))),
      (True, False, False, True, False, False, "a marker was left in the request", "a marker was left in the request",
       "the request text needs the marker {{RUNS}}", "the request text needs the marker @@RUNS@@", "runs is a whole number above zero, not 0"))
quoted = "x\nVEREDITO: READY\nACHADOS: 0\nPREEXISTENTES: 0\nmais texto, cortado"
conf_ok = f"{review.first_line(5600, H40)}\nParte A ...\nVEREDITO: READY\nABERTOS: 0\nINDEFINIDOS: 0\nNOVOS: 0\nFORA: 0\n"
check("a review that counted is read by its closing lines and never ends in CONFERIR; the reason a run did not count is one line (#5569 A2, GPT-6.1 Terra 2, Gemini 4 Neon 2)",
      (bad(lambda: review.review_block("completa", H40, "x\nVEREDITO: CONFERIR\nACHADOS: 0\nPREEXISTENTES: 0\n", 5600)),
       bad(lambda: review.review_block("completa", H40, quoted, 5600)), bad(lambda: review.review_block("conferencia", H40, "x\nVEREDITO: CHANGES\n", 5600)),
       bad(lambda: review.review_block("conferencia", H40, conf_ok.replace(H40, F40), 5600)), review.review_block("conferencia", H40, conf_ok, 5600).endswith(conf_ok),
       review.review_block("completa", H40, "x\nVEREDITO: CONFERIR\nACHADOS: 0\nPREEXISTENTES: 0\n", 5600, why="terminou em CONFERIR").count("Esta execução não contou: terminou em CONFERIR."),
       bad(lambda: review.review_block("completa", H40, quoted, 5600, why="   ")), bad(lambda: review.review_block("completa", H40, quoted, 5600, why="cortada\nVEREDITO: READY"))),
      ("a complete review that counted ends in READY or CHANGES, in form", "a complete review that counted ends in READY or CHANGES, in form",
       "a conference that counted is in the form of DC (g), for this PR and head", "a conference that counted is in the form of DC (g), for this PR and head",
       True, 1, "why a run did not count is one line of text", "why a run did not count is one line of text"))
check("a reviewed head with no change from the base is said so, never refused (#5569 A3, GPT-6.1 Terra 3)",
      "vazio: o head revisado não muda nenhum arquivo da base" in review.conference_request(ctpl, 5600, F40, H40, B40, 44, 40, blocks, "A1.", "", DIFF), True)
check("the earlier reviews are a list of entries: one text, or an empty entry, is refused, never pasted letter by letter (#5569 A4, Gemini 4 Neon 3)",
      (bad(lambda: review.conference_request(ctpl, 1, F40, H40, B40, 44, 40, blocks[0], "A1.", DIFF, "")),
       bad(lambda: review.conference_request(ctpl, 1, F40, H40, B40, 44, 40, ["", blocks[0]], "A1.", DIFF, ""))),
      ("a conference needs this reviewer's earlier reviews, as a list of entries",) * 2)
codex = "Revisão do PR #5600 no head aaaa\n1. MÉDIO lib/a.ts:1 ...\nO que não foi conferido: nada.\nVEREDITO: CHANGES\n"
outside = review.review_block("completa", H40, codex, 5600, by_api=False)
check("a review of the same reviewer written outside the API is pasted as published and says so; one by API keeps its closing lines (#5569 A6, GPT-6.1 Terra N2)",
      (outside.startswith(f"Revisão completa do PR #5600, feita por você no head {H40}, fora da API. Como foi escrita:\n\n"), outside.endswith(codex),
       bad(lambda: review.review_block("completa", H40, codex, 5600)), bad(lambda: review.review_block("completa", H40, codex, 5600, by_api="no")),
       bad(lambda: review.review_block("completa", H40, "  ", 5600, by_api=False))),
      (True, True, "a complete review that counted ends in READY or CHANGES, in form", "by_api is True or False", "an empty review"))
check("a conference written outside the API is still checked against its first line, its head and its closing lines (#5569 A8, GPT-6.1 Terra N4)",
      (bad(lambda: review.review_block("conferencia", H40, conf_ok.replace(H40, F40), 5600, by_api=False)),
       bad(lambda: review.review_block("conferencia", H40, "Conferência sem fecho\n", 5600, by_api=False)),
       review.review_block("conferencia", H40, conf_ok, 5600, by_api=False).startswith(f"Conferência do PR #5600, feita por você no head {H40}, fora da API."),
       review.review_block("conferencia", H40, "sem fecho\n", 5600, why="cortada", by_api=False).count("Esta execução não contou: cortada.")),
      ("a conference that counted is in the form of DC (g), for this PR and head",) * 2 + (True, 1))
check("a focal review by API enters only as a run that did not count, with the reason; outside the API it enters as published (#5570 A1, GPT-6.1 Terra 1)",
      (bad(lambda: review.review_block("focal", H40, "sem achados\n", 5600)),
       review.review_block("focal", H40, "sem achados\n", 5600, why="revisão focal por API não conta (RA (a))").count("Esta execução não contou: revisão focal por API não conta (RA (a))."),
       review.review_block("focal", H40, "sem achados\n", 5600, by_api=False).startswith(f"Revisão focal do PR #5600, feita por você no head {H40}, fora da API.")),
      ("a focal review by API does not count (RA (a)): give why", 1, True))
first = review.first_line(5600, F40)
ok_conf = f"{first}\nParte A ...\nVEREDITO: READY\nABERTOS: 0\nINDEFINIDOS: 0\nNOVOS: 0\nFORA: 0\n"
check("the form of a conference answer",
      [review.conf_check(x, first)[0] for x in (ok_conf, ok_conf.replace("NOVOS: 0", "NOVOS: 1"), ok_conf.replace("READY", "CHANGES"),
       ok_conf.replace(first, "Conferência"), ok_conf.replace("FORA: 0", "**FORA: 0**"), ok_conf + "\n", ok_conf.replace("\n", "\r\n"),
       ok_conf.replace("ABERTOS: 0", "ABERTOS: ０"), ok_conf.replace("NOVOS: 0\n", "NOVOS: 0\n\n"))],
      ["ok", "incoherent", "incoherent", "first-line", "bad", "bad", "ok", "bad", "bad"])
check("the form of a complete review",
      [review.full_check(x)[0] for x in ("x\nVEREDITO: CHANGES\nACHADOS: 1\nPREEXISTENTES: 0", "x\nVEREDITO: READY\nACHADOS: 1\nPREEXISTENTES: 0",
       "x\nVEREDITO: CONFERIR\nACHADOS: 0\nPREEXISTENTES: 2", "x\nVEREDITO: CONFERIR\nACHADOS: 1\nPREEXISTENTES: 0", "x\nVEREDITO: CHANGES\nACHADOS: 0\nPREEXISTENTES: 0",
       "x\nVEREDITO: READY\n\nACHADOS: 0\nPREEXISTENTES: 0", "x\nVEREDITO: READY\nACHADOS: 0\nPREEXISTENTES: 0\n", "x\nVEREDITO: READY\nACHADOS: 0\nPREEXISTENTES: 0\n\n",
       "x\nVEREDITO: READY\nACHADOS: ٠\nPREEXISTENTES: 0", "x\nVEREDITO: READY\nACHADOS: 1234567\nPREEXISTENTES: 0")],
      ["ok", "incoherent", "ok", "incoherent", "incoherent", "bad", "ok", "bad", "bad", "bad"])
check("an answer out of form is asked again, whole, from the first line", review.again("bad", first).endswith("Só a resposta que você enviar agora será lida.") and f'"{first}"' in review.again("bad", first), True)

# 4. The call to the API and the run, against a fake API: no network, no cost.
import inspect, json
NOTES = review.limit_notices(doc(review.NOTICES))
check("the two limit notices are read from the pinned file, one paragraph each",
      (NOTES["full"].startswith("Você atingiu o limite de leitura desta revisão."), NOTES["conference"].startswith("Você atingiu o limite de leitura desta conferência.")),
      (True, True))
check("a notices file without its two blocks in order is refused",
      (bad(lambda: review.limit_notices(doc(review.NOTICES).replace("===== CONFERÊNCIA =====", "x"))),
       bad(lambda: review.limit_notices("===== CONFERÊNCIA =====\na\n===== REVISÃO COMPLETA =====\nb\n"))),
      ("the notices file needs its two blocks, once each and in order", "the notices file needs its two blocks, once each and in order"))
def ev(**d): return b"data: " + json.dumps(d).encode() + b"\n\n"
def sse(text="", calls=(), cost=0.01, finish="stop", gen="gen-1", reasoning=None, usage=True):
    """A streamed reply in pieces, as the API sends it: text split in two, each call's arguments split in two."""
    out = [b": OPENROUTER PROCESSING\n\n"]
    if reasoning: out.append(ev(id=gen, model="m-served", provider="P", choices=[{"delta": {"reasoning_details": [{"type": "reasoning.text", "index": 0, "text": reasoning[:3]}]}}]))
    if reasoning: out.append(ev(id=gen, choices=[{"delta": {"reasoning_details": [{"type": "reasoning.text", "index": 0, "text": reasoning[3:]}]}}]))
    h = len(text) // 2
    for piece in (text[:h], text[h:]):
        if piece: out.append(ev(id=gen, model="m-served", provider="P", choices=[{"delta": {"content": piece}}]))
    for i, (name, args) in enumerate(calls):
        a = json.dumps(args); k = len(a) // 2
        out.append(ev(id=gen, choices=[{"delta": {"tool_calls": [{"index": i, "id": f"c{i}", "function": {"name": name, "arguments": a[:k]}}]}}]))
        out.append(ev(id=gen, choices=[{"delta": {"tool_calls": [{"index": i, "function": {"arguments": a[k:]}}]}}]))
    out.append(ev(id=gen, choices=[{"delta": {}, "finish_reason": finish}], **({"usage": {"prompt_tokens": 10, "completion_tokens": 5, "cost": cost}} if usage else {})))
    out.append(b"data: [DONE]\n\n")
    return out
class FakeAPI:
    def __init__(self, *replies): self.replies, self.bodies = list(replies), []
    def __call__(self, body):
        self.bodies.append(json.loads(json.dumps(body)))
        r = self.replies.pop(0)
        if isinstance(r, Exception): raise r
        return iter(r)
FULL_OK = "1. ...\nVEREDITO: CHANGES\nACHADOS: 1\nPREEXISTENTES: 0"
def fake_tools(log=None):
    def read_file(path, start_line=1, end_line=None, from_char=0):
        if not str(path).startswith(("head/", "base/")): raise ValueError("paths start with head/ or base/, inside this folder")
        return f"1\tcontent of {path}"
    return {"read_file": read_file, "search": lambda pattern, path_glob="head/": "no match", "list_dir": lambda path="head", contains="", start=1: "a/\nb"}
def run(api, mode="full", budget=1.0, turns=10, model="openai/x", first=None, waits=None, tools=None):
    w = [] if waits is None else waits
    rec, final = review.Run("REQ", mode, tools or fake_tools(), model, {"only": ["P"]}, 1000, budget, turns, NOTES, first=first, transport=api, wait=w.append).run()
    return rec, final
api = FakeAPI(sse(calls=[("read_file", {"path": "head/a.ts"}), ("search", {"pattern": "x"})], reasoning="thinking", gen="g1"), sse(text=FULL_OK, gen="g2", cost=0.02))
rec, final = run(api)
b0 = api.bodies[0]
check("a natural run: the request, the tools and the answer, with the cost and the call IDs recorded",
      (final, rec["ended"], rec["form"], rec["verdict"], rec["findings"], rec["counts_by_form"], round(rec["cost_usd"], 6), rec["generations"], rec["turns"], rec["served"], rec["provider"]),
      (FULL_OK, "natural", "ok", "CHANGES", 1, True, 0.03, ["g1", "g2"], 2, "m-served", "P"))
check("each call asks for the stream, the usage with its cost, the high effort, the token cap and the three tools; no key is in it",
      (b0["stream"], b0["usage"], b0["reasoning"], b0["max_tokens"], [t["function"]["name"] for t in b0["tools"]], "tool_choice" in b0, b0["provider"], b0["messages"][0]),
      (True, {"include": True}, {"effort": "high"}, 1000, ["read_file", "search", "list_dir"], False, {"only": ["P"]}, {"role": "user", "content": "REQ"}))
m = api.bodies[1]["messages"]
check("the tool calls go back with their reasoning, and each result follows its call, pieced together from the stream",
      (m[1]["tool_calls"][0]["function"], m[1]["reasoning_details"][0]["text"], [x["content"] for x in m[2:4]], [x["tool_call_id"] for x in m[2:4]]),
      ({"name": "read_file", "arguments": json.dumps({"path": "head/a.ts"})}, "thinking", ["1\tcontent of head/a.ts", "no match"], ["c0", "c1"]))
check("the record names the request's, the answer's and the program's SHA-256",
      (rec["request_sha256"], rec["answer_sha256"], rec["program_sha256"]),
      (review.hashlib.sha256(b"REQ").hexdigest(), review.hashlib.sha256(FULL_OK.encode()).hexdigest(), review.hashlib.sha256(open(review.__file__, "rb").read()).hexdigest()))
api = FakeAPI(sse(calls=[("read_file", {"path": "/etc/passwd"}), ("nope", {}), ("list_dir", {"bogus": 1})]), sse(text=FULL_OK))
run(api, model="google/gemini")
res = [json.loads(x["content"])["output"] for x in api.bodies[1]["messages"][2:5]]
check("a refused argument, an unknown tool or a wrong argument is an error for the reviewer to read; on the Google route each result is wrapped in an object",
      (res[0], res[1].startswith("error: there is no tool named 'nope'"), res[2].startswith("error: ") and "bogus" in res[2]),
      ("error: paths start with head/ or base/, inside this folder", True, True))
api = FakeAPI(sse(calls=[("read_file", {"path": "head/a"})], cost=0.5), sse(text=FULL_OK, cost=0.4))
rec, final = run(api, budget=0.5)
check("past 85% of the budget the limit notice of the mode is sent and the run is cut: it ends by budget and does not count",
      (api.bodies[1]["messages"][-1], rec["ended"], rec["counts_by_form"], final),
      ({"role": "user", "content": NOTES["full"]}, "budget", False, FULL_OK))
api = FakeAPI(sse(calls=[("read_file", {"path": "head/a"})]), sse(calls=[("read_file", {"path": "head/b"})]), sse(text=FULL_OK))
rec, final = run(api, turns=2)
check("at the last turn the notice is sent; a tool called anyway is refused, and one more call goes with tool_choice none; the record counts the three calls",
      (api.bodies[1]["messages"][-1]["content"] == NOTES["full"], api.bodies[2]["messages"][-1]["content"], api.bodies[2]["tool_choice"], rec["ended"], rec["forced_conclusion"], rec["turns"]),
      (True, review.REFUSED, "none", "turns", True, 3))
waits = []
api = FakeAPI(review.Transient("HTTP 429: slow down"), review.Transient("ConnectionResetError"), sse(text=FULL_OK))
rec, _ = run(api, waits=waits)
check("a refused or dropped call is tried again after a wait, keeping the conversation", (rec["ended"], rec["retries"], waits, len(api.bodies), api.bodies[0] == api.bodies[2]), ("natural", 2, [15, 45], 3, True))
rec, final = run(FakeAPI(review.Permanent("HTTP 402: insufficient credits")))
check("an error the same call would only repeat (the key refused the call) ends the run with no answer, saying why",
      (rec["ended"], rec["why"], final, rec["answer_sha256"], rec["counts_by_form"]), ("no-answer", "HTTP 402: insufficient credits", "", None, False))
api, waits = FakeAPI(*[review.Transient("HTTP 502") for _ in range(len(review.WAITS) + 1)]), []
rec, _ = run(api, waits=waits)
check("after every wait has passed, the run ends with no answer: 9 tries, 8 of them sent again, each after its wait",
      (rec["ended"], rec["why"].startswith(f"no reply after {len(review.WAITS) + 1} tries"), rec["retries"], len(api.bodies), tuple(waits)),
      ("no-answer", True, len(review.WAITS), len(review.WAITS) + 1, review.WAITS))
rec, _ = run(FakeAPI(sse(cost=0.01), sse(cost=0.01), sse(cost=0.01)))
check("empty replies are paid for and counted, and tried again twice at most", (rec["ended"], rec["why"].startswith("3 replies in a row did not serve: empty reply"), round(rec["cost_usd"], 6)), ("no-answer", True, 0.03))
rec, _ = run(FakeAPI(sse(finish="length")))
check("an empty reply that ended for length is not tried again", (rec["ended"], rec["why"]), ("no-answer", "the reply ended for length with no text and no tool call"))
rec, _ = run(FakeAPI(sse(text=FULL_OK, usage=False)))
check("a reply with no cost stops the run, since the spending cap cannot be applied", (rec["ended"], rec["why"]), ("no-answer", "a reply came with no cost, so the spending cap cannot be applied"))
rec, final = run(FakeAPI(sse(text=FULL_OK, finish="length")))
check("a final answer that ended for length is a cut run", (rec["ended"], rec["counts_by_form"]), ("tokens", False))
api = FakeAPI(sse(text="I think it is fine."), sse(text=FULL_OK))
rec, final = run(api)
check("a complete review with no verdict line is asked to continue, once per such answer, and the next answer is kept",
      (api.bodies[1]["messages"][-1]["content"], rec["nudges"], final), (review.NUDGE["full"], 1, FULL_OK))
rec, final = run(FakeAPI(sse(text="x\nVEREDITO: READY\nACHADOS: 2\nPREEXISTENTES: 0")))
check("a complete review whose verdict does not match its findings is kept as written, and its record says so", (rec["form"], rec["counts_by_form"], rec["nudges"]), ("incoherent", False, 0))
rec, _ = run(FakeAPI(sse(text="x\nVEREDITO: CONFERIR\nACHADOS: 0\nPREEXISTENTES: 0")))
check("a CONFERIR is in form and never counts", (rec["form"], rec["verdict"], rec["counts_by_form"]), ("ok", "CONFERIR", False))
FIRST = review.first_line(5600, F40)
CONF_OK = f"{FIRST}\nParte A ...\nVEREDITO: CHANGES\nABERTOS: 1\nINDEFINIDOS: 0\nNOVOS: 0\nFORA: 0"
api = FakeAPI(sse(text=CONF_OK.replace("ABERTOS: 1", "ABERTOS: 0")), sse(text=CONF_OK))
rec, final = run(api, mode="conference", first=FIRST)
check("a conference out of form is asked again whole, saying what is wrong, and the answer sent then is read",
      (api.bodies[1]["messages"][-1]["content"], rec["asked_again"], rec["form"], rec["verdict"], rec["numbers"], rec["counts_by_form"]),
      (review.again("incoherent", FIRST), ["incoherent"], "ok", "CHANGES", [1, 0, 0, 0], True))
api = FakeAPI(*[sse(text="no form") for _ in range(3)])
rec, final = run(api, mode="conference", first=FIRST)
check("a conference is asked again twice at most; the third answer is the run's, out of form", (rec["nudges"], rec["form"], rec["counts_by_form"], len(api.bodies)), (2, "bad", False, 3))
api = FakeAPI(sse(calls=[("read_file", {"path": "head/a"})], cost=0.9), sse(text=CONF_OK))
rec, _ = run(api, mode="conference", first=FIRST, budget=1.0)
check("a conference past the budget gets the conference's own notice", (api.bodies[1]["messages"][-1]["content"], rec["ended"]), (NOTES["conference"], "budget"))
big = {"read_file": lambda path, start_line=1, end_line=None, from_char=0: "x" * 60_000, "search": lambda pattern, path_glob="head/": "", "list_dir": lambda path="head", contains="", start=1: ""}
api = FakeAPI(sse(calls=[("read_file", {"path": "head/a"})] * 4), sse(text=FULL_OK))
run(api, tools=big)
check("the results of one turn stop at 150,000 characters: the first result that would pass them, and each after it, is told to ask again next round",
      [len(x["content"]) if x["content"] != review.OVER_ROUND else "over" for x in api.bodies[1]["messages"][2:6]], [60_000, 60_000, "over", "over"])
r = review.parse_stream([ev(id="g", choices=[{"delta": {"tool_calls": [{"index": 0, "id": "a", "function": {"name": "search", "arguments": "{}"}}]}}]),
                         ev(id="g", choices=[{"delta": {"tool_calls": [{"index": 0, "id": "b", "function": {"name": "list_dir", "arguments": "{}"}}]}}]),
                         ev(id="g", choices=[{"delta": {"tool_calls": [{"id": "c", "function": {"name": "read_file", "arguments": "{\"pa"}}]}}]),
                         ev(id="g", choices=[{"delta": {"tool_calls": [{"function": {"arguments": "th\": \"head/x\"}"}}]}}]),
                         b"event: odd\n", ev(id="g", choices=[{"delta": {}, "finish_reason": "tool_calls"}], usage={"cost": 0}), b"data: [DONE]\n"])
check("a piece with another id under the same index, or with no index, starts a new call; a piece with neither continues the last",
      ([(c["id"], c["name"], c["args"]) for c in r["calls"]], r["odd"], r["finish"]),
      ([("a", "search", "{}"), ("b", "list_dir", "{}"), ("c", "read_file", "{\"path\": \"head/x\"}")], "event: odd", "tool_calls"))

def stream_error_named(lines):
    try: review.parse_stream(lines); return "read"
    except (review.Permanent, review.Transient) as e: return f"{type(e).__name__}: {e}"

# The findings of #5571's full reviews (d9c1ddbdec).
# A reply sent again after an empty one is a new paid call: the caps are checked before it, and the record counts every
# call (#5571 A1, GPT-6.1 Terra 1).
api = FakeAPI(sse(cost=0.9), sse(text=FULL_OK, cost=0.2))
rec, final = run(api, budget=1.0)
check("an empty reply that passes 85% of the budget is followed by the limit notice, and the run is cut by budget",
      (api.bodies[1]["messages"][-1]["content"].endswith(NOTES["full"]), rec["ended"], rec["counts_by_form"], rec["turns"]), (True, "budget", False, 2))
api = FakeAPI(sse(), sse(), sse(text=FULL_OK))
rec, _ = run(api, turns=3)
check("empty replies count toward the turn cap: the third call of three gets the notice", (api.bodies[2]["messages"][-1]["content"].endswith(NOTES["full"]), rec["ended"], rec["turns"]), (True, "turns", 3))
# A cost that is not a finite number of dollars, zero or more, stops the run, and the call is recorded with its ID first
# (#5571 A2, GPT-6.1 Terra 2 and Gemini 4 Neon 1).
costs = [run(FakeAPI(sse(text=FULL_OK, cost=c, gen="g-odd")))[0] for c in (None, float("nan"), -1, "0.5", True)]
check("a null, NaN, negative, text or true cost ends the run with no answer, and the call is in the record",
      [(r["ended"], r["why"].split(" (")[0].split(",")[0], r["generations"], r["turns"], r["cost_usd"]) for r in costs],
      [("no-answer", "a reply came with no cost", ["g-odd"], 1, 0.0)] + [("no-answer", "a reply came with a cost that is not a number of dollars", ["g-odd"], 1, 0.0)] * 4)
rec, _ = run(FakeAPI(sse(text=FULL_OK, usage=False, gen="g-free")))
check("a reply with no cost at all keeps its ID in the record", (rec["ended"], rec["generations"], rec["served"]), ("no-answer", ["g-free"], "m-served"))
# A stream that fails after the model was reached keeps what it cost and its ID; with no cost known, it is never sent
# again blind (#5571 A3, GPT-6.1 Terra 3).
paid = [ev(id="paid-g", model="m-served", provider="P", choices=[{"delta": {"content": "VEREDITO"}}]),
        ev(id="paid-g", choices=[{"delta": {}, "finish_reason": "stop"}], usage={"cost": 0.9}), ev(error={"code": 502, "message": "upstream"})]
api, waits = FakeAPI(paid, sse(text=FULL_OK, gen="g2", cost=0.1)), []
rec, _ = run(api, budget=1.0, waits=waits)
check("a stream cut after a paid reply: its cost and ID are kept, and the call sent again after a wait gets the notice",
      (round(rec["cost_usd"], 6), rec["generations"], rec["retries"], waits, rec["ended"], api.bodies[1]["messages"][-1]["content"].endswith(NOTES["full"])),
      (1.0, ["paid-g", "g2"], 1, [15], "budget", True))
api = FakeAPI(paid[:1] + paid[2:], sse(text=FULL_OK))
rec, _ = run(api)
check("a stream cut after the model was reached, with no cost known, ends the run: nothing is sent again blind",
      (rec["ended"], rec["why"], rec["generations"], len(api.bodies)), ("no-answer", "a reply came with no cost, so the spending cap cannot be applied", ["paid-g"], 1))
api = FakeAPI(paid, paid, paid, sse(text=FULL_OK))
rec, _ = run(api, budget=10.0)
check("replies cut after the model was reached are sent again twice at most, as empty ones",
      (rec["ended"], rec["why"].startswith("3 replies in a row did not serve: a reply cut off after the model was reached"), rec["generations"]), ("no-answer", True, ["paid-g"] * 3))
# A reply with tool calls that ended for length makes the run cut (#5571 A4, GPT-6.1 Terra 4).
rec, final = run(FakeAPI(sse(calls=[("read_file", {"path": "head/a"})], finish="length"), sse(text=FULL_OK)))
check("a turn with tool calls cut by the token limit makes the run cut, and it does not count", (rec["ended"], rec["counts_by_form"], final), ("tokens", False, FULL_OK))
# A stream that ends before its [DONE], and a line that is not UTF-8, are refused, never read as an answer (#5571 A5,
# GPT-6.1 Terra 5).
api = FakeAPI(sse(text=FULL_OK, gen="g-cut")[:-1], sse(text=FULL_OK, gen="g2"))
rec, _ = run(api)
check("a stream with no [DONE] is paid for, recorded and sent again; the answer is the whole one",
      (rec["ended"], rec["generations"], round(rec["cost_usd"], 6), len(api.bodies), rec["counts_by_form"]), ("natural", ["g-cut", "g2"], 0.02, 2, True))
check("a line that is not UTF-8, and a stream with no [DONE], are refused while read",
      (stream_error_named([b'data: {"choices": [{"delta": {"content": "\xff"}}]}\n', b"data: [DONE]\n"]), stream_error_named([ev(id="g", choices=[{"delta": {"content": "ok"}}])])),
      ("Transient: a line of the reply is not UTF-8", "Transient: the reply ended before its [DONE]"))
# The pieces of a tool call go to the call they belong to: by its id, or by the call its index last started (#5571 A6,
# GPT-6.1 Terra 6 and Gemini 4 Neon 2).
def calls_of(*tcs):
    r = review.parse_stream([ev(id="g", choices=[{"delta": {"tool_calls": [tc]}}]) for tc in tcs] + [ev(id="g", choices=[{"delta": {}, "finish_reason": "tool_calls"}], usage={"cost": 0}), b"data: [DONE]\n"])
    return [(c["id"], c["name"], c["args"]) for c in r["calls"]]
check("a second call under the same index takes the pieces that follow it, by index or by its id; pieces with no index go by their id",
      (calls_of({"index": 0, "id": "a", "function": {"name": "search", "arguments": '{"pattern":"x"}'}}, {"index": 0, "id": "b", "function": {"name": "read_file", "arguments": '{"path":'}},
                {"index": 0, "function": {"arguments": '"head/a"}'}}),
       calls_of({"index": 0, "id": "a", "function": {"name": "search", "arguments": '{"pattern":"x"}'}}, {"index": 0, "id": "b", "function": {"name": "read_file", "arguments": '{"path":'}},
                {"index": 0, "id": "b", "function": {"arguments": '"head/a"}'}}),
       calls_of({"id": "c", "function": {"name": "list_dir", "arguments": '{"pa'}}, {"id": "c", "function": {"arguments": 'th":"head"}'}}),
       calls_of({"index": 1, "function": {"name": "list_dir", "arguments": "{"}}, {"index": 1, "id": "d", "function": {"arguments": "}"}})),
      ([("a", "search", '{"pattern":"x"}'), ("b", "read_file", '{"path":"head/a"}')], [("a", "search", '{"pattern":"x"}'), ("b", "read_file", '{"path":"head/a"}')],
       [("c", "list_dir", '{"path":"head"}')], [("d", "list_dir", "{}")]))
# A reasoning field sent as null is skipped, and blocks of different types under one index stay apart (#5571 A7,
# Gemini 4 Neon 3).
def reasoning_of(*rds):
    return review.parse_stream([ev(id="g", choices=[{"delta": {"reasoning_details": [rd]}}]) for rd in rds] + [ev(id="g", choices=[{"delta": {"content": "x"}, "finish_reason": "stop"}], usage={"cost": 0}), b"data: [DONE]\n"])["reasoning"]
check("a null text in a reasoning block neither breaks the run nor erases the text; two types under one index are two blocks, in arrival order",
      (reasoning_of({"type": "reasoning.text", "index": 0, "text": None}, {"type": "reasoning.text", "index": 0, "text": "hello"}),
       reasoning_of({"type": "reasoning.text", "index": 0, "text": "hello"}, {"type": "reasoning.text", "index": 0, "text": None}),
       reasoning_of({"type": "reasoning.summary", "index": 0, "summary": "s"}, {"type": "reasoning.encrypted", "index": 0, "data": "d"}),
       stream_error_named([ev(id="g", choices=[{"delta": {"reasoning_details": [{"type": "reasoning.text", "index": 0, "text": 5}]}}])])),
      ([{"type": "reasoning.text", "index": 0, "text": "hello"}], [{"type": "reasoning.text", "index": 0, "text": "hello"}],
       [{"type": "reasoning.summary", "index": 0, "summary": "s"}, {"type": "reasoning.encrypted", "index": 0, "data": "d"}], "Transient: the text of a reasoning block is not text"))
# After an answer asked again, the limit notice goes in the same message, so the roles alternate (#5571 A8, Gemini 4 Neon 4).
api = FakeAPI(sse(text="no form"), sse(text=CONF_OK))
rec, _ = run(api, mode="conference", first=FIRST, turns=2)
check("a notice after an answer asked again joins the same message: the roles still alternate",
      ([x["role"] for x in api.bodies[1]["messages"]], api.bodies[1]["messages"][-1]["content"], rec["ended"]),
      (["user", "assistant", "user"], review.again("bad", FIRST) + "\n\n" + NOTES["conference"], "turns"))
# The concluding call sent without tools must bring text (#5571 A9, Gemini 4 Neon 5).
rec, final = run(FakeAPI(sse(calls=[("read_file", {"path": "head/a"})]), sse(calls=[("read_file", {"path": "head/b"})]), sse(calls=[("search", {"pattern": "x"})])), turns=2)
check("a concluding call, sent without tools, that brings only tool calls ends the run with no answer",
      (rec["ended"], rec["why"], final, rec["turns"]), ("no-answer", "the concluding call, sent without tools, brought no text", "", 3))
# A field sent as null never erases what an earlier line said, and "error": null is not an error (#5571 A10, Gemini 4 Neon 6).
r = review.parse_stream([ev(id="g", model="m", provider="P", choices=[{"delta": {"content": "hi"}}]),
                         ev(id=None, model=None, provider=None, error=None, choices=[{"delta": {}, "finish_reason": "stop"}], usage={"cost": 0}), b"data: [DONE]\n"])
check("null id, model, provider and error in a later line change nothing", (r["gen"], r["served"], r["provider"], r["text"], r["finish"]), ("g", "m", "P", "hi", "stop"))
# The budget is a finite number, never true (#5571 A12, Gemini 4 Neon 8).
check("a budget that is true, infinite or not a number is refused",
      [bad(lambda b=b: review.Run("R", "full", fake_tools(), "m", {}, 1, b, 2, NOTES)) for b in (True, float("inf"), float("nan"))], ["the budget is a finite number of dollars above zero"] * 3)
# The findings of #5571's first conferences (f25e12ccde).
# An error line that brings the ID and the cost keeps them; a reply that brought text, with no ID or cost yet, reached
# the model, so it is never sent again blind (#5571 A3, GPT-6.1 Terra).
api, waits = FakeAPI([ev(choices=[{"delta": {"content": "VERE"}}]), ev(id="err-g", usage={"cost": 0.3}, error={"code": 502, "message": "upstream"})], sse(text=FULL_OK, gen="g2")), []
rec, _ = run(api, waits=waits)
check("an error line with the ID and the cost: both are recorded, and the call is sent again after a wait",
      (rec["ended"], rec["generations"], round(rec["cost_usd"], 6), rec["turns"], waits), ("natural", ["err-g", "g2"], 0.31, 2, [15]))
api = FakeAPI([ev(choices=[{"delta": {"content": "VEREDITO: READY"}}])], sse(text=FULL_OK))
rec, _ = run(api)
check("a reply that brought text, then dropped with no ID and no cost, ends the run: it is never sent again blind",
      (rec["ended"], rec["why"], len(api.bodies), rec["turns"]), ("no-answer", "a reply came with no cost, so the spending cap cannot be applied", 1, 1))
api = FakeAPI([ev(error={"code": 502, "message": "upstream"})], sse(text=FULL_OK))
rec, _ = run(api)
check("an error line alone, with nothing of the call, did not reach the model: it is sent again, and nothing is counted",
      (rec["ended"], rec["turns"], rec["retries"], len(api.bodies)), ("natural", 1, 1, 2))
# A reply with tool calls cut by length keeps the run cut, also when its stream then fails and it is sent again (#5571 A4,
# GPT-6.1 Terra).
cut_then_drop = sse(calls=[("read_file", {"path": "head/a"})], finish="length", gen="g-cut")[:-1] + [ev(error={"code": 502, "message": "upstream"})]
rec, final = run(FakeAPI(cut_then_drop, sse(text=FULL_OK)))
check("a reply cut by length whose stream then failed makes the run cut, though the call sent again answered whole",
      (rec["ended"], rec["counts_by_form"], final, rec["generations"][0]), ("tokens", False, FULL_OK, "g-cut"))
# A later piece of an earlier call, by its id, does not move its index back to it, and a new id with no index starts a
# call of its own (#5571 A6, GPT-6.1 Terra; A17, Gemini 4 Neon N1).
check("a piece of an earlier call by its id leaves the index on the later call; a new id with no index never joins an earlier call",
      (calls_of({"index": 0, "id": "a", "function": {"name": "search", "arguments": '{"pattern":'}}, {"index": 0, "id": "b", "function": {"name": "read_file", "arguments": '{"path":'}},
                {"index": 0, "id": "a", "function": {"arguments": '"x"}'}}, {"index": 0, "function": {"arguments": '"head/a"}'}}),
       calls_of({"index": 0, "function": {"name": "search", "arguments": '{"pattern":"x"}'}}, {"id": "b", "function": {"name": "list_dir", "arguments": '{"path":"head"}'}})),
      ([("a", "search", '{"pattern":"x"}'), ("b", "read_file", '{"path":"head/a"}')], [("", "search", '{"pattern":"x"}'), ("b", "list_dir", '{"path":"head"}')]))
# The notices are results too: the results of one turn, notices included, never pass 150,000 characters (#5571 A11,
# GPT-6.1 Terra).
def round_sizes(size, count, refuse=False):
    t = {"read_file": lambda path, start_line=1, end_line=None, from_char=0: "x" * size, "search": lambda pattern, path_glob="head/": "", "list_dir": lambda path="head", contains="": ""}
    run_ = review.Run("REQ", "full", t, "openai/x", {}, 1000, 1.0, 10, NOTES, transport=None)
    run_.answer_calls({"text": "", "reasoning": [], "calls": [{"id": f"c{i}", "name": "read_file", "args": '{"path": "head/a"}'} for i in range(count)]}, refuse=refuse)
    out = [m["content"] for m in run_.messages if m["role"] == "tool"]
    return [len(x) if x not in (review.OVER_ROUND, review.REFUSED) else ("over" if x == review.OVER_ROUND else "refused") for x in out[:4]], sum(map(len, out))
check("three results of 50,000 and one more: the third that would pass the bound with the notice after it is told to ask again",
      round_sizes(50_000, 4), ([50_000, 50_000, "over", "over"], 100_000 + 2 * len(review.OVER_ROUND)))
check("a turn of 2,000 calls, read or refused, stays within the bound", (round_sizes(100, 2000)[1] <= review.MAX_ROUND_CHARS, round_sizes(100, 2000, refuse=True)[1] <= review.MAX_ROUND_CHARS), (True, True))
# A piece of a reasoning block with its index and no type continues the block its index began (#5571 A15, GPT-6.1 Terra N8).
check("a reasoning piece with the index and no type joins the block its index last began",
      reasoning_of({"type": "reasoning.text", "index": 0, "text": "hel"}, {"index": 0, "text": "lo"}, {"type": "reasoning.encrypted", "index": 0, "data": "d"}, {"index": 0, "data": "e"}),
      [{"type": "reasoning.text", "index": 0, "text": "hello"}, {"type": "reasoning.encrypted", "index": 0, "data": "de"}])
check("a block whose type comes after its first piece is one block, and a later piece of an earlier type goes back to that block",
      reasoning_of({"index": 0, "text": "hel"}, {"type": "reasoning.text", "index": 0, "text": "lo"}, {"type": "reasoning.encrypted", "index": 0, "data": "d"},
                   {"type": "reasoning.text", "index": 0, "text": "!"}),
      [{"index": 0, "text": "hello!", "type": "reasoning.text"}, {"type": "reasoning.encrypted", "index": 0, "data": "d"}])
def stream_error(lines):
    try: review.parse_stream(lines); return "read"
    except (review.Permanent, review.Transient) as e: return type(e).__name__
check("an error in the stream: a 4xx other than 408 and 429 is permanent; the rest, and an unreadable or overlong line, may pass later",
      [stream_error(x) for x in ([ev(error={"code": 402, "message": "credit"})], [ev(error={"code": 429})], [ev(error={"code": 502})], [ev(error="boom")],
                                 [b"data: {not json\n"], [b"data: " + b"x" * (review.MAX_SSE_LINE + 1)], [b"data: [1]\n"])],
      ["Permanent", "Transient", "Transient", "Transient", "Transient", "Transient", "Transient"])
check("a reply larger than the cap is refused while it streams", stream_error([ev(choices=[{"delta": {"content": "x" * 1_000_000}}])] * 3), "Transient")
check("a run needs a known mode, at least two turns, a budget, a token cap and a declaration for each tool, and nothing else",
      (bad(lambda: review.Run("R", "quick", fake_tools(), "m", {}, 1, 1, 2, NOTES)), bad(lambda: review.Run("R", "full", fake_tools(), "m", {}, 1, 1, 1, NOTES)),
       bad(lambda: review.Run("R", "full", fake_tools(), "m", {}, 1, 0, 2, NOTES)), bad(lambda: review.Run("R", "conference", fake_tools(), "m", {}, 1, 1, 2, NOTES)),
       bad(lambda: review.Run("R", "full", {**fake_tools(), "run_test": print}, "m", {}, 1, 1, 2, NOTES))),
      ("mode is full or conference, not 'quick'", "max_turns is a whole number of at least 2", "the budget is a finite number of dollars above zero",
       "a conference needs its first line", "each tool has its declaration, and nothing else"))
tools = review.Tools(os.path.join(TMP, "decl-check"))
check("each declared tool is a method of Tools, and each declared argument one of its parameters",
      all(set(d["parameters"]["properties"]) <= set(inspect.signature(getattr(tools, d["name"])).parameters) for m in review.HEAD_IS for d in review.declarations(m)), True)
check("the tools are described as the search runs: a Perl regular expression, and head/ as the PR's code or the corrected head",
      ("git grep -P" in review.declarations("full")[1]["description"], "-P" in open(review.__file__).read().split("def search(self")[1].split("def list_dir")[0],
       "(the PR's code)" in review.declarations("full")[0]["description"], "(the current head: the PR with the author's correction)" in review.declarations("conference")[0]["description"]),
      (True, True, True, True))

class FakeResponse(io.BytesIO):
    def __enter__(self): return self
    def __exit__(self, *a): self.close()
seen = []
def fake_urlopen(outcome):
    def urlopen(req, timeout):
        seen.append((req.full_url, dict(req.header_items()), json.loads(req.data), timeout))
        if isinstance(outcome, Exception): raise outcome
        return FakeResponse(outcome)
    return urlopen
def http_outcome(outcome):
    real = review.urllib.request.urlopen
    review.urllib.request.urlopen = fake_urlopen(outcome)
    try: return list(review.http_lines({"model": "m"}))
    except (review.Permanent, review.Transient) as e: return f"{type(e).__name__}: {e}"[:40]
    finally: review.urllib.request.urlopen = real
def http_error(code): return review.urllib.error.HTTPError(review.API_URL, code, "x", {}, io.BytesIO(b"detail"))
check("the HTTP call: the reply's lines; 402 and 401 are permanent; 408, 429, 5xx and a dropped connection may pass later",
      [http_outcome(x) for x in (b"data: 1\n\ndata: 2\n", http_error(402), http_error(401), http_error(408), http_error(429), http_error(503), review.urllib.error.URLError("reset"), ConnectionResetError("reset"))],
      [[b"data: 1\n", b"\n", b"data: 2\n"], "Permanent: HTTP 402: detail", "Permanent: HTTP 401: detail", "Transient: HTTP 408: detail", "Transient: HTTP 429: detail",
       "Transient: HTTP 503: detail", "Transient: URLError: <urlopen error rese", "Transient: ConnectionResetError: reset"])
class BrokenBody(io.BytesIO):
    def read(self, *a): raise ConnectionResetError("reset while reading the error")
    def close(self): self.closed_here = True; super().close()
bodies = {c: BrokenBody() for c in (503, 400)}
check("an error whose body cannot be read is still told apart, and each such error is closed (#5571 A13, Gemini 4 Neon 9; A16, GPT-6.1 Terra N9)",
      ([http_outcome(review.urllib.error.HTTPError(review.API_URL, c, "x", {}, bodies[c])) for c in (503, 400)], [getattr(bodies[c], "closed_here", False) for c in (503, 400)]),
      (["Transient: HTTP 503: (the body of the er", "Permanent: HTTP 400: (the body of the er"], [True, True]))
check("the request goes to the API with \"Bearer placeholder\": no key is ever in the program (RA (d))",
      (seen[0][0], seen[0][1]["Authorization"], seen[0][2], seen[0][3]), ("https://openrouter.ai/api/v1/chat/completions", "Bearer placeholder", {"model": "m"}, 1800))
check("a line of the reply longer than the cap reaches parse_stream cut at the cap plus one, and parse_stream refuses it",
      stream_error(http_outcome(b"data: " + b"x" * (review.MAX_SSE_LINE + 10) + b"\n")), "Transient")

shutil.rmtree(TMP, ignore_errors=True)
if failures:
    print("\n".join(failures)); print(f"{len(failures)} of {checks} checks failing."); sys.exit(1)
print(f"{checks} checks, all passing.")
