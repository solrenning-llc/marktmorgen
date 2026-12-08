"""Tests of review.py's diff, on throwaway git repositories: nothing real is touched.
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


# 7. The findings of #5557's full reviews.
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
# The system's attributes file is not read (A4, Gemini 4 Neon 1).
check("git reads no system attributes file (#5557 A4, Gemini 4 Neon 1)",
      subprocess.run([review.GIT, "var", "GIT_ATTR_SYSTEM"], capture_output=True, text=True, env=review.GIT_ENV).stdout.strip(), "")

shutil.rmtree(TMP, ignore_errors=True)
if failures:
    print("\n".join(failures)); print(f"{len(failures)} of {checks} checks failing."); sys.exit(1)
print(f"{checks} checks, all passing.")
