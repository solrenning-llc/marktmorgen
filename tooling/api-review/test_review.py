"""Tests of review.py's read-only copies and read tools, on a throwaway git repository: nothing real is touched.
Run: python3 tooling/api-review/test_review.py (tests/api-review-tool.test.ts runs it in CI)."""
import io, json, os, shutil, subprocess, sys, tempfile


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


# 1. The tools read only the two trees.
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
      ("head/lib/big.txt lines 1-400 of 1000", "[the file continues: 600 more lines, from start_line=401]"))
cut = t.read_file("head/lib/big.txt", 1, 1000)
check("a cut by size says from which line to continue", "call again with start_line=" in cut.split("\n")[-1], True)
check("and is within the size limit", len(cut) < review.MAX_TOOL_CHARS + 200, True)
big_search = t.search("line", "head/")
check("a long search is cut and lists what it left out", "[cut at the size limit:" in big_search and "Matching lines not shown, by file (count; + means the file reached the 50 a search returns and may have more): head/lib/" in big_search, True)
check("list_dir lists a folder", t.list_dir("head/lib").split("\n")[1:], ["a.ts", "big.txt", "many/", "out-link"])

# 2. The fixes of the first review round (findings of #5550).
check("the copies keep a file marked export-ignore", open(os.path.join(root, "head/hidden.txt")).read(), "in the commit\n")
check("the copies do not apply export-subst", open(os.path.join(root, "head/subst.txt")).read(), "$Format:%H$\n")
check("the copies keep the executable bit and the links", (os.access(os.path.join(root, "head/run.sh"), os.X_OK), os.readlink(os.path.join(root, "head/lib/out-link"))),
      (True, "../../../../outside.txt"))
first = t.read_file("head/long.txt", 2, 2)
check("a line longer than one result comes in pieces", (first.split("\n")[0], first.split("\n")[-1]),
      (f"head/long.txt line 2 of 3, characters 0-{review.BODY_CHARS} of 150000", f"[line 2 continues: call again with start_line=2, end_line=2, from_char={review.BODY_CHARS}]"))
lastpiece = t.read_file("head/long.txt", 2, 2, from_char=120000)
check("and its last piece reaches the end of the line", (lastpiece.split("\n")[0], lastpiece.split("\n")[1].endswith("L" * 10), lastpiece.count("\n")),
      ("head/long.txt line 2 of 3, characters 120000-150000 of 150000", True, 1))
mixed = t.read_file("head/long.txt", 1, 4)
check("a long line after short ones starts the next call", mixed.split("\n")[-1], "[cut at the size limit: lines 2-3 were not returned; call again with start_line=2]")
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
class Counted(io.BytesIO):
    """A stream that keeps how many bytes were read from it, also after it is closed."""
    read_bytes = 0
    def read(self, n=-1):
        piece = super().read(n); Counted.read_bytes += len(piece); return piece


class FakeGrep:
    """Stands for git grep, giving the output it is made with."""
    out = b""
    def __init__(self, *a, **k): self.stdout, self.returncode = Counted(FakeGrep.out), None
    def kill(self): self.returncode = -9
    def wait(self):
        if self.returncode is None: self.returncode = 0
        return self.returncode


real_popen = review.subprocess.Popen
FakeGrep.out = b"head/x.txt\x001\x00hit\nhead/y.txt:2:hit\n"
review.subprocess.Popen = FakeGrep
odd_out = t.search("hit", "head/")
review.subprocess.Popen = real_popen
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

# 3. The findings of #5551's full reviews.
for k, v in (("diff.noprefix", "true"), ("color.diff", "always"), ("diff.mnemonicPrefix", "true")): sh("git", "config", k, v, cwd=REPO)
settings_diff = review.make_diff(REPO, BASE, HEAD)
for k in ("diff.noprefix", "color.diff", "diff.mnemonicPrefix"): sh("git", "config", "--unset", k, cwd=REPO)
check("no git setting changes the diff's prefixes or adds color (#5551 A11)",
      ("diff --git a/lib/a.ts b/lib/a.ts" in settings_diff, "\x1b" in settings_diff), (True, False))

# 4. The findings of #5552's full reviews.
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

# 5. The findings of #5553's full reviews.
bad_name = os.path.join(os.fsencode(root), b"head", b"bad_\x80.txt")
open(bad_name, "w").write("x\n")
open(os.path.join(root, "head", "name\nsecond.txt"), "w").write("x\n")
listing = t.list_dir("head").split("\n")
check("list_dir shows a name with a byte that is not UTF-8, or with a line break, quoted on one line (#5553 A1, A5, A8)",
      ('"bad_\\udc80.txt"' in listing, '"name\\nsecond.txt"' in listing), (True, True))
check("and the quoted name reads back to the file", t.read_file("head/" + json.loads('"bad_\\udc80.txt"')).split("\n")[1], "1\tx")
os.remove(bad_name); os.remove(os.path.join(root, "head", "name\nsecond.txt"))
long_path = "head/" + "/".join(["p" * 200] * 5) + "/f.txt"
os.makedirs(os.path.dirname(os.path.join(root, long_path)))
open(os.path.join(root, long_path), "w").write("FOUND_DEEP\n")
check("a path of the copies longer than 1,000 characters is found, read and listed (#5553 A6)",
      (len(long_path) > 1_000, t.search("FOUND_DEEP", "head/").startswith(long_path + ":1:"), t.read_file(long_path).split("\n")[1],
       t.list_dir(os.path.dirname(long_path)).split("\n")[1]), (True, True, "1\tFOUND_DEEP", "f.txt"))
shutil.rmtree(os.path.join(root, "head/" + "p" * 200))
open(os.path.join(root, "head/cr.txt"), "w", newline="").write("line1_a\rline1_b\nline2\r\nline3\n")
check("read_file splits lines only at a line break, as search counts them (#5553 A10)",
      (t.read_file("head/cr.txt").split("\n")[1:4], t.search("line2", "head/cr.txt")), (["1\tline1_a\rline1_b", "2\tline2", "3\tline3"], "head/cr.txt:2:line2"))
os.remove(os.path.join(root, "head/cr.txt"))

# 6. The findings of #5553's first conferences.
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

# 7. The findings of #5553's second conferences.
open(os.path.join(root, "head", '"quote.txt'), "w").write("NEEDLE_Q\n")
check("search shows the whole path, which begins with head/, so a name that begins with a quotation mark is shown as it is there (#5553 A17)",
      (t.search("NEEDLE_Q", "head/"), '"\\"quote.txt"' in t.list_dir("head").split("\n")), ('head/"quote.txt:1:NEEDLE_Q', True))
os.remove(os.path.join(root, "head", '"quote.txt'))
deep_folders = ["é" * 40] * 7
deep_bytes = os.path.join(os.fsencode(root), b"head", *[d.encode() for d in deep_folders], b"f_\x80.txt")
os.makedirs(os.path.dirname(deep_bytes))
open(deep_bytes, "w").write("NEEDLE_LONGPATH and the rest of the line\n")
deep_shown = json.dumps("head/" + "/".join(deep_folders) + "/f_\udc80.txt")
deep_found = t.search("NEEDLE_LONGPATH", "head/")
check("a match whose path, as search shows it, is longer than 1,500 characters keeps the whole quoted path, the line number and the text (#5553 A18)",
      (len(deep_shown) > review.MAX_LINE_CHARS, deep_found), (True, deep_shown + ":1:NEEDLE_LONGPATH and the rest of the line"))
try: deep_back = t.read_file(json.loads(deep_found.rsplit(":", 2)[0])).split("\n")[1]
except ValueError: deep_back = "the path shown does not read back"
check("and the quoted path reads back to the file (#5553 A18)", deep_back, "1\tNEEDLE_LONGPATH and the rest of the line")
shutil.rmtree(os.path.join(os.fsencode(root), b"head", deep_folders[0].encode()))
long_line = "NEEDLE_LONGLINE " + "w" * 3_000
open(os.path.join(root, "head/longline.txt"), "w").write(long_line + "\n")
check("a long line with a short path is cut at 1,500 characters of its text, with the mark (#5553 A18)",
      t.search("NEEDLE_LONGLINE", "head/longline.txt"), "head/longline.txt:1:" + long_line[:review.MAX_LINE_CHARS] + " [long line cut: read_file shows it whole]")
os.remove(os.path.join(root, "head/longline.txt"))

# 8. The findings of #5554's full reviews.
# A malformed tree with a link and a folder of one name never writes outside the copies (GPT-6.1 Terra 1).
mal = os.path.join(TMP, "malrepo"); os.makedirs(mal)
sh("git", "init", "-q", cwd=mal)
for k, v in (("user.name", "t"), ("user.email", "t@example.invalid"), ("commit.gpgsign", "false")): sh("git", "config", k, v, cwd=mal)
victim = os.path.join(TMP, "victim"); os.makedirs(victim)
def hashed(data): return subprocess.run(["git", "hash-object", "-w", "--stdin"], cwd=mal, input=data, capture_output=True, check=True).stdout.decode().strip()
inner = subprocess.run(["git", "mktree"], cwd=mal, input=f"100644 blob {hashed(b'PWNED')}\tx\n".encode(), capture_output=True, check=True).stdout.decode().strip()
tree = subprocess.run(["git", "mktree"], cwd=mal, input=f"120000 blob {hashed(victim.encode())}\ta\n040000 tree {inner}\ta\n".encode(),
                      capture_output=True, check=True).stdout.decode().strip()
mcommit = sh("git", "commit-tree", tree, "-m", "m", cwd=mal)
try:
    review.make_trees(mal, mcommit, mcommit, os.path.join(TMP, "maltrees")); mal_result = "written"
except SystemExit as e: mal_result = str(e).split(":")[0]
check("a tree with a link and a folder of one name is refused, and nothing is written outside the copies (#5554, GPT-6.1 Terra 1)",
      (mal_result, os.listdir(victim)), (f"two entries of one path in {mcommit}", []))
# A git setting never turns a big text file into "Binary files differ" (GPT-6.1 Terra 2).
big = os.path.join(TMP, "bigrepo"); os.makedirs(big)
sh("git", "init", "-q", cwd=big)
for k, v in (("user.name", "t"), ("user.email", "t@example.invalid"), ("commit.gpgsign", "false"), ("core.bigFileThreshold", "1m"), ("core.quotePath", "false")):
    sh("git", "config", k, v, cwd=big)
filler = "".join(f"const v{i} = {i};\n" for i in range(80_000))
open(os.path.join(big, "big.ts"), "w").write(filler + "const changed = 1;\n"); open(os.path.join(big, "é.ts"), "w").write("1\n")
sh("git", "add", "-A", cwd=big); sh("git", "commit", "-qm", "b", cwd=big); bbase = sh("git", "rev-parse", "HEAD", cwd=big)
open(os.path.join(big, "big.ts"), "w").write(filler + "const changed = 2;\n"); open(os.path.join(big, "é.ts"), "w").write("2\n")
sh("git", "add", "-A", cwd=big); sh("git", "commit", "-qm", "h", cwd=big); bhead = sh("git", "rev-parse", "HEAD", cwd=big)
bdiff = review.make_diff(big, bbase, bhead)
check("a big text file's change is in the diff whatever core.bigFileThreshold says, and paths are quoted as git's default (#5554, GPT-6.1 Terra 2)",
      (os.path.getsize(os.path.join(big, "big.ts")) > 1 << 20, "+const changed = 2;" in bdiff, "Binary files" in bdiff, 'diff --git "a/\\303\\251.ts"' in bdiff),
      (True, True, False, True))
# A line that is not UTF-8 reads back exactly: \xNN is a byte, a doubled backslash one backslash (GPT-6.1 Terra 3).
NU = review.NOT_UTF8
open(os.path.join(root, "head/l1.py"), "wb").write(b"# -*- coding: latin-1 -*-\nv = '\\xe9' + '\xe9'\n")
open(os.path.join(root, "head/l2.py"), "wb").write(b"# -*- coding: latin-1 -*-\nv = '\\xe8' + '\xe8'\n")
open(os.path.join(root, "head/u8.py"), "wb").write(b"v = '\\xe9'\n")
r1, r2 = t.read_file("head/l1.py").split("\n"), t.read_file("head/l2.py").split("\n")
check("read_file writes a line that is not UTF-8 so it reads back exactly, and marks it (#5554, GPT-6.1 Terra 3)",
      (r1[0], r1[1], r1[2], r2[2], t.read_file("head/u8.py").split("\n")[1]),
      ("head/l1.py lines 1-2 of 2", "1\t# -*- coding: latin-1 -*-", "2\tv = '\\\\xe9' + '\\xe9'" + NU, "2\tv = '\\\\xe8' + '\\xe8'" + NU, "1\tv = '\\xe9'"))
check("and search writes it the same way", t.search("v = ", "head/l1.py"), "head/l1.py:2:v = '\\\\xe9' + '\\xe9'" + NU)
os.remove(os.path.join(root, "head/l1.py")); os.remove(os.path.join(root, "head/l2.py")); os.remove(os.path.join(root, "head/u8.py"))
lat = os.path.join(TMP, "latrepo"); os.makedirs(lat)
sh("git", "init", "-q", cwd=lat)
for k, v in (("user.name", "t"), ("user.email", "t@example.invalid"), ("commit.gpgsign", "false")): sh("git", "config", k, v, cwd=lat)
open(os.path.join(lat, "a.py"), "wb").write(b"v = '\xe9'\n"); sh("git", "add", "-A", cwd=lat); sh("git", "commit", "-qm", "b", cwd=lat); lbase = sh("git", "rev-parse", "HEAD", cwd=lat)
open(os.path.join(lat, "a.py"), "wb").write(b"v = '\xe8'\n"); sh("git", "add", "-A", cwd=lat); sh("git", "commit", "-qm", "h", cwd=lat); lhead = sh("git", "rev-parse", "HEAD", cwd=lat)
ldiff = review.make_diff(lat, lbase, lhead)
check("and the diff writes the two bytes apart, each line marked", ("-v = '\\xe9'" + NU in ldiff, "+v = '\\xe8'" + NU in ldiff), (True, True))
# core.bigFileThreshold is set to the largest value git takes (GPT-6.1 Terra 2, kept open in the first conference).
seen_args, real_git = [], review.git
review.git = lambda repo, *args, data=False: seen_args.append(args) or ""
review.make_diff(REPO, BASE, HEAD)
review.git = real_git
check("make_diff sets core.bigFileThreshold to the largest value git takes (#5554 A2)", seen_args[0][:2], ("-c", "core.bigFileThreshold=9223372036854775807"))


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


# Files are copied, and a search's output read, a piece at a time (GPT-6.1 Terra 4 and N5).
real_chunk, review.CHUNK, review.subprocess.Popen, Spy.biggest = review.CHUNK, 1_000, SpyPopen, 0
review.make_trees(REPO, HEAD, BASE, os.path.join(TMP, "chunked"))
copied_biggest, Spy.biggest = Spy.biggest, 0
t.search("line", "head/lib/")
review.subprocess.Popen, review.CHUNK = real_popen, real_chunk
check("make_trees and search read at most one piece at a time (#5554 A4, GPT-6.1 Terra N5)", (copied_biggest <= 1_000, Spy.biggest <= 1_000), (True, True))
check("and a file bigger than one piece is copied whole", open(os.path.join(TMP, "chunked/head/lib/big.txt"), "rb").read(),
      sh("git", "show", f"{HEAD}:lib/big.txt", cwd=REPO).encode() + b"\n")


def limited(code):
    """Runs code with review imported under a 256 MiB address-space limit, as the reviewers' probes did."""
    pre = ("import resource, sys; resource.setrlimit(resource.RLIMIT_AS, (256 << 20, 256 << 20)); "
           f"sys.path.insert(0, {os.path.dirname(os.path.abspath(__file__))!r}); import review; t = review.Tools({root!r}); ")
    r = subprocess.run([sys.executable, "-I", "-c", pre + code], capture_output=True, text=True, timeout=600)
    return r.stdout.strip() if r.returncode == 0 else "failed: " + r.stderr.strip()[-300:]


# Many matches, a 9 MiB matching line and an 80 MiB line all stay within memory (GPT-6.1 Terra 4, N2 and N3).
os.makedirs(os.path.join(root, "head/lots"))
for i in range(11_000): open(os.path.join(root, f"head/lots/f{i:05}.txt"), "w").write("hit\n" * 50)
check("a search with 550,000 matches stays within 256 MiB and says what it left out (#5554 A4)",
      limited("r = t.search('hit', 'head/lots/'); print(r.startswith('head/lots/f00000.txt:1:hit'), '550000 matching lines' in r)"), "True True")
shutil.rmtree(os.path.join(root, "head/lots"))
open(os.path.join(root, "head/huge.txt"), "w").write("NEEDLE_HUGE " + "h" * (9 << 20) + "\n")
kept, real_readable = [], review.readable
review.readable = lambda raw: kept.append(len(raw)) or real_readable(raw)
huge = t.search("NEEDLE_HUGE", "head/huge.txt")
review.readable = real_readable
check("a single matching line of 9 MiB is shown cut, never refused, keeping only the start of its text (#5554, GPT-6.1 Terra N2)",
      (huge, max(kept) <= review.KEEP_BYTES), ("head/huge.txt:1:NEEDLE_HUGE " + "h" * (review.MAX_LINE_CHARS - 12) + " [long line cut: read_file shows it whole]", True))
os.remove(os.path.join(root, "head/huge.txt"))
open(os.path.join(root, "head/long80.txt"), "w").write("x\n" + "L" * (100 << 20))
check("read_file returns the first piece of a 100 MiB second line within 256 MiB, holding the file and the line once each (#5554, GPT-6.1 Terra N3)",
      limited("print(t.read_file('head/long80.txt', 2).split(chr(10))[0])"), f"head/long80.txt line 2 of 2, characters 0-{review.BODY_CHARS} of {100 << 20}")
os.remove(os.path.join(root, "head/long80.txt"))
# The line break that ends the last line starts no line of its own (GPT-6.1 Terra 5).
open(os.path.join(root, "head/one.txt"), "w").write("line1\n"); open(os.path.join(root, "head/empty.txt"), "w").write("")
open(os.path.join(root, "head/nl.txt"), "w").write("\n")
check("a file ending in a line break has as many lines as search counts, and an empty file none (#5554, GPT-6.1 Terra 5)",
      (t.read_file("head/one.txt"), t.read_file("head/empty.txt"), t.search("^$", "head/one.txt"), t.read_file("head/nl.txt"), t.search("^$", "head/nl.txt")),
      ("head/one.txt lines 1-1 of 1\n1\tline1", "head/empty.txt has 0 lines; lines 1-0 is an empty range", "(no matches)", "head/nl.txt lines 1-1 of 1\n1\t", "head/nl.txt:1:"))
os.remove(os.path.join(root, "head/one.txt")); os.remove(os.path.join(root, "head/empty.txt")); os.remove(os.path.join(root, "head/nl.txt"))
# A folder of long quoted names is paged, never with an empty page, each page within one result (Gemini 4 Neon 1, N1; GPT-6.1 Terra N4).
os.makedirs(os.path.join(root, "head/esc"))
for i in range(200): open(os.path.join(os.fsencode(root), b"head/esc", b"%03d_" % i + b"\x80" * 196), "w").write("x")
start, got_pages, seen = 1, [], []
while len(got_pages) < 50:
    pg = t.list_dir("head/esc", start=start); got_pages.append(pg)
    seen += [l for l in pg.split("\n")[1:] if l.startswith('"')]
    m = __import__("re").search(r"call again with start=(\d+)", pg)
    if not m: break
    start = int(m.group(1))
check("a folder of long quoted names is paged with entries on every page, each within one result, every name once (#5554, Gemini 4 Neon 1)",
      (len(got_pages) > 1, all(len(pg) <= review.MAX_TOOL_CHARS for pg in got_pages), len(seen), len(set(seen))), (True, True, 200, 200))
shutil.rmtree(os.path.join(root, "head/esc"))
# The list_dir filter is bounded in the form the result shows it; a link's target is bounded (Gemini 4 Neon N2, N3).
check("a list_dir filter longer than 4,096 characters as the result shows it is refused (#5554, Gemini 4 Neon N2)",
      t.list_dir("head", contains="é" * 1_000), f"error: contains is at most {review.MAX_PATH_CHARS} characters, as results show it")
lk = os.path.join(TMP, "linkrepo"); os.makedirs(lk)
sh("git", "init", "-q", cwd=lk)
for k, v in (("user.name", "t"), ("user.email", "t@example.invalid"), ("commit.gpgsign", "false")): sh("git", "config", k, v, cwd=lk)
ltree = subprocess.run(["git", "mktree"], cwd=lk, input=f"120000 blob {subprocess.run(['git', 'hash-object', '-w', '--stdin'], cwd=lk, input=b'x' * 5_000, capture_output=True, check=True).stdout.decode().strip()}\tl\n".encode(),
                       capture_output=True, check=True).stdout.decode().strip()
lcommit = sh("git", "commit-tree", ltree, "-m", "l", cwd=lk)
try:
    review.make_trees(lk, lcommit, lcommit, os.path.join(TMP, "linktrees")); lk_result = "written"
except SystemExit as e: lk_result = str(e).split(" in ")[0]
check("a link whose target passes 4,096 bytes is refused (#5554, Gemini 4 Neon N3)", lk_result, f"a link's target longer than {review.MAX_LINK_BYTES} bytes")
# The path a tool is given is shown as results show names (Gemini 4 Neon 2).
os.makedirs(os.path.join(os.fsencode(root), b"head/dir_\x80"))
open(os.path.join(os.fsencode(root), b"head/dir_\x80/f.txt"), "w").write("x\n")
open(os.path.join(root, "head/a\nb.txt"), "w").write("x\n")
outs = (t.read_file("head/dir_\udc80/f.txt"), t.list_dir("head/dir_\udc80"), t.search("x", "head/dir_\udc80/missing.ts"), t.read_file("head/a\nb.txt"))
check("a path with a byte that is not UTF-8 or a line break is shown quoted in a tool's result, which is always valid UTF-8 (#5554, Gemini 4 Neon 2)",
      ([o.split("\n")[0] for o in outs], [o.encode("utf-8", "strict") is not None for o in outs]),
      (['"head/dir_\\udc80/f.txt" lines 1-1 of 1', '"head/dir_\\udc80": entries 1-1 of 1', 'error: nothing exists at "head/dir_\\udc80/missing.ts" (check the path with list_dir)',
        '"head/a\\nb.txt" lines 1-1 of 1'], [True] * 4))
shutil.rmtree(os.path.join(os.fsencode(root), b"head/dir_\x80")); os.remove(os.path.join(root, "head/a\nb.txt"))
# path_glob is bounded like any path, and a path without a wildcard must exist (Gemini 4 Neon 3 and 4).
check("a path_glob longer than a path is refused (#5554, Gemini 4 Neon 3)", t.search("hello", "head/*" + "a" * 200_000),
      f"error: a path is at most {review.MAX_PATH_CHARS} characters, as results show it")
check("a search in a file that does not exist is an error, not 'no matches' (#5554, Gemini 4 Neon 4)", t.search("a", "head/lib/does_not_exist.ts"),
      "error: nothing exists at head/lib/does_not_exist.ts (check the path with list_dir)")
# An empty path lists head/ and says so; end_line=0 is an empty range (Gemini 4 Neon 5 and 6).
check("list_dir with an empty path says it lists head (#5554, Gemini 4 Neon 5)", t.list_dir("").split("\n")[0].startswith("head: entries 1-"), True)
check("read_file with end_line=0 gives an empty range (#5554, Gemini 4 Neon 6)", t.read_file("head/lib/a.ts", 1, 0), "head/lib/a.ts has 1 lines; lines 1-0 is an empty range")

shutil.rmtree(TMP, ignore_errors=True)
if failures:
    print("\n".join(failures)); print(f"{len(failures)} of {checks} checks failing."); sys.exit(1)
print(f"{checks} checks, all passing.")
