#!/usr/bin/env python3
"""The read-only copies and the diff of the outside review by API (AGENTS.md, rule RA (c)).

For now this file holds only what the reviewer is given to read: make_trees writes trees/head and trees/base from each
commit's tree (git ls-tree and git cat-file: no .git, no history, no export attributes), and make_diff gives the PR's
diff. The read tools, the API call and the run come in the next PRs, in this same file. README.md lists what these
parts guarantee and what they do not.
"""
import os, subprocess, tempfile

CHUNK = 1 << 20              # git's output is read, and a file copied, this many bytes at a time
MAX_FILES = 100_000          # the entries of one commit's tree (this repository has under 8,000)
MAX_LINK_BYTES = 4_095       # the target of a link in the copies: the longest Linux takes (PATH_MAX less its end byte)
MAX_ENTRY_BYTES = 8_192      # one entry of git ls-tree: its mode, kind, ID and a path of up to 4,096 bytes
MAX_DIFF_BYTES = 4 << 20     # the diff of one review: a bigger one does not fit a model's request whole

NOT_UTF8 = " [not UTF-8 line, shown with ! before it: \\xNN is a byte that is not UTF-8 and \\\\ is one backslash]"


def shown_line(raw):
    """One line of git's output as the reviewer reads it. A UTF-8 line is shown as it is. A line that is not UTF-8 is
    shown with "!" before it, each backslash doubled and each byte that is not UTF-8 written \\xNN, then NOT_UTF8: no line
    of git's diff begins with "!", so such a line never looks like a UTF-8 one, whatever text it holds, and it reads back
    exactly."""
    try: return raw.decode("utf-8")
    except UnicodeDecodeError: return "!" + raw.replace(b"\\", b"\\\\").decode("utf-8", "backslashreplace") + NOT_UTF8


def read_bounded(stream, limit, what):
    """All of stream, read a piece at a time; past limit bytes, SystemExit, so no output bigger than limit is held."""
    out = bytearray()
    while True:
        piece = stream.read(min(CHUNK, limit + 1 - len(out)))
        if not piece: return bytes(out)
        out += piece
        if len(out) > limit: raise SystemExit(f"{what} is larger than {limit} bytes")


def git_output(repo, args, read):
    """read(git's output stream) for args; SystemExit if git fails. git's errors go to a file, so a long error never
    stops git while its output is read."""
    with tempfile.TemporaryFile() as err:
        g = subprocess.Popen(["git", "-C", repo, *args], stdout=subprocess.PIPE, stderr=err)
        try: out = read(g.stdout)
        except BaseException: g.kill(); raise
        finally: g.stdout.close(); g.wait()
        if g.returncode != 0:
            err.seek(0)
            raise SystemExit(f"git {' '.join(args)} failed: {err.read(400).decode('utf-8', 'replace')}")
    return out


def make_diff(repo, base, head):
    """The PR's diff, each line as shown_line writes it. The prefixes and the plain text are set here, so no git setting
    of the user or the repository changes it, and a submodule's change is always in it, as its commit IDs.
    core.bigFileThreshold is set to the largest value git takes, so a setting never turns a big text file into "Binary
    files differ", and core.quotePath to git's default, so a path is always written in ASCII. A diff bigger than
    MAX_DIFF_BYTES is refused: it would not fit a model's request whole."""
    raw = git_output(repo, ["-c", "core.bigFileThreshold=9223372036854775807", "-c", "core.quotePath=true", "diff",
                             "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/",
                             "--no-relative", "--ignore-submodules=none", "--submodule=short", base, head],
                     lambda s: read_bounded(s, MAX_DIFF_BYTES, "the diff"))
    return "\n".join(shown_line(line) for line in raw.split(b"\n"))


def tree_entries(repo, commit):
    """[(mode, kind, oid, path)] of each entry of commit's tree. The output is read a piece at a time and each entry
    kept as it comes, so a tree of more than MAX_FILES entries, or an entry longer than MAX_ENTRY_BYTES, is refused
    before its output is held."""
    def read(stream):
        entries, rest = [], b""
        while True:
            piece = stream.read(CHUNK)
            *done, rest = (rest + piece).split(b"\0")
            for entry in done:
                if len(entry) > MAX_ENTRY_BYTES: raise SystemExit(f"an entry of the tree of {commit} is longer than {MAX_ENTRY_BYTES} bytes")
                meta, path = entry.split(b"\t", 1)
                mode, kind, oid = meta.decode().split(" ")
                entries.append((mode, kind, oid, path.decode("utf-8", "surrogateescape")))
            if len(entries) > MAX_FILES: raise SystemExit(f"the tree of {commit} has more than {MAX_FILES} entries")
            if len(rest) > MAX_ENTRY_BYTES: raise SystemExit(f"an entry of the tree of {commit} is longer than {MAX_ENTRY_BYTES} bytes")
            if not piece:
                if rest: raise SystemExit(f"git ls-tree ended in the middle of an entry of {commit}")
                return entries
    return git_output(repo, ["ls-tree", "-r", "-z", "--full-tree", commit], read)


def make_trees(repo, head, base, root):
    """head/ and base/ written blob by blob from each commit's tree (git ls-tree and git cat-file), so each copy holds
    exactly the committed files: no .git, no history, and no export attribute (export-ignore, export-subst) applied, as
    git archive would. A submodule has no files in this repository and is left out."""
    for name, commit in (("head", head), ("base", base)):
        dest = os.path.join(root, name)
        os.makedirs(dest)
        items, seen, folders = [], set(), set()
        for mode, kind, oid, path in tree_entries(repo, commit):
            parts = path.split("/")
            if any(part in ("", ".", "..", ".git") for part in parts): raise SystemExit(f"a path not allowed in {commit}: {path!r}")
            # A malformed tree can hold two entries of one name (a link and a folder): a file is never written through a
            # link or over another entry, so nothing is ever written outside the copies (git fsck refuses such trees).
            above = ["/".join(parts[:i]) for i in range(1, len(parts))]
            if path in seen or path in folders or any(a in seen for a in above):
                raise SystemExit(f"two entries of one path in {commit}: {path!r}")
            seen.add(path); folders.update(above)
            if kind == "blob": items.append((mode, oid, path))
        # Each file is asked for and copied in turn, a piece at a time, so no file is ever held in memory whole.
        cat = subprocess.Popen(["git", "-C", repo, "cat-file", "--batch"], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        try:
            for mode, oid, path in items:
                cat.stdin.write(oid.encode() + b"\n"); cat.stdin.flush()
                answer = cat.stdout.readline(200).decode("utf-8", "backslashreplace").split()
                if len(answer) != 3 or answer[0] != oid or answer[1] != "blob": raise SystemExit(f"git cat-file returned {answer} for {oid}")
                left = int(answer[2])
                target = os.path.join(dest, path)
                os.makedirs(os.path.dirname(target), exist_ok=True)
                if mode == "120000":
                    if left > MAX_LINK_BYTES: raise SystemExit(f"a link's target longer than {MAX_LINK_BYTES} bytes in {commit}: {path!r}")
                    os.symlink(cat.stdout.read(left), target)
                else:
                    with open(target, "wb") as f:
                        while left:
                            piece = cat.stdout.read(min(left, CHUNK))
                            if not piece: raise SystemExit(f"git cat-file stopped while copying {path!r}")
                            f.write(piece); left -= len(piece)
                    if mode == "100755": os.chmod(target, 0o755)
                if cat.stdout.read(1) != b"\n": raise SystemExit(f"git cat-file returned an unexpected output after {oid}")
        finally:
            cat.stdin.close(); cat.stdout.close(); cat.wait()
