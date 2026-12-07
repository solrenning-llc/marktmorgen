#!/usr/bin/env python3
"""The read-only copies and the three read tools of the outside review by API (AGENTS.md, rule RA (c)).

For now this file holds only what the reviewer reads with: make_trees writes trees/head and trees/base from each
commit's tree (git ls-tree and git cat-file: no .git, no history, no export attributes), make_diff gives the PR's diff,
and Tools gives the reviewer read_file, search and list_dir over those two copies, and nothing else. The API call and
the run (the request, the limits, the record) come in the next PR, in this same file. README.md lists what these parts
guarantee and what they do not.
"""
import json, os, re, subprocess, tempfile, threading

TREES = ("head", "base")
MAX_TOOL_CHARS = 60_000      # one tool result
MAX_PATH_CHARS = 4_096       # a path or filter a tool is given (no path of the copies is longer), so the first and last lines of a result stay small
BODY_CHARS = MAX_TOOL_CHARS - 2 * MAX_PATH_CHARS   # what a result holds besides those lines
MAX_LINE_CHARS = 1_500       # one matching line of a search
MAX_PER_FILE = 50            # matching lines of one file in a search
KEEP_BYTES = 4 * MAX_LINE_CHARS + 4   # the bytes of a matching line's text kept, enough for MAX_LINE_CHARS characters
MAX_LINK_BYTES = 4_096       # the target of a link in the copies
CHUNK = 1 << 20              # a file is copied, and a search's output read, this many bytes at a time
PATH_BYTES = 4_096           # the longest path a file system gives


NOT_UTF8 = " [not UTF-8 line: \\xNN is a byte that is not UTF-8 and \\\\ is one backslash]"


def readable(raw):
    """(text, is_utf8) for a line's bytes: the text as it is when the line is UTF-8. Otherwise each backslash is doubled
    and each byte that is not UTF-8 is written \\xNN, so the line reads back exactly and never looks like another one;
    whoever shows it adds NOT_UTF8 after it."""
    try: return str(raw, "utf-8"), True
    except UnicodeDecodeError: return bytes(raw).replace(b"\\", b"\\\\").decode("utf-8", "backslashreplace"), False


def shown(name):
    """A file name as a result shows it: as it is, or quoted as JSON when it holds a line break, another control
    character or a byte that is not UTF-8 (read as a lone surrogate), or begins with a quotation mark. So it never splits
    a line of the result, is always written out the same way, and a name shown as it is never looks like a quoted one.
    list_dir gives it a bare name; search gives it the whole path, which begins with head/ or base/, so there a path
    shown as it is never begins with a quotation mark, and a quoted one always begins with "head/ or "base/."""
    return json.dumps(name) if name.startswith('"') or any(ord(c) < 32 or ord(c) == 127 or 0xD800 <= ord(c) <= 0xDFFF for c in name) else name


def git(repo, *args, data=False):
    r = subprocess.run(["git", "-C", repo, *args], capture_output=True, check=False)
    if r.returncode != 0: raise SystemExit(f"git {' '.join(args)} failed: {r.stderr.decode('utf-8', 'replace')[:400]}")
    if data: return r.stdout
    # A line that is not UTF-8 is shown as readable() writes it, with NOT_UTF8 after it, so it reads back exactly.
    return "\n".join(t if ok else t + NOT_UTF8 for t, ok in map(readable, r.stdout.split(b"\n")))


def make_diff(repo, base, head):
    """The PR's diff. The prefixes and the plain text are set here, so no git setting of the user or the repository
    changes it, and a submodule's change is always in it, as its commit IDs. core.bigFileThreshold is set above any
    file's size (the largest git takes), so a setting never turns a big text file into "Binary files differ", and core.quotePath to git's
    default, so a setting never changes how a path is written."""
    return git(repo, "-c", "core.bigFileThreshold=9223372036854775807", "-c", "core.quotePath=true", "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/",
               "--no-relative", "--ignore-submodules=none", "--submodule=short", base, head)


def make_trees(repo, head, base, root):
    """head/ and base/ written blob by blob from each commit's tree (git ls-tree and git cat-file), so each copy holds
    exactly the committed files: no .git, no history, and no export attribute (export-ignore, export-subst) applied, as
    git archive would. A submodule has no files in this repository and is left out."""
    for name, commit in (("head", head), ("base", base)):
        dest = os.path.join(root, name)
        os.makedirs(dest)
        items, entries, folders = [], set(), set()
        for entry in git(repo, "ls-tree", "-r", "-z", "--full-tree", commit, data=True).split(b"\0"):
            if not entry: continue
            meta, raw = entry.split(b"\t", 1)
            mode, kind, oid = meta.decode().split(" ")
            path = raw.decode("utf-8", "surrogateescape")
            parts = path.split("/")
            if any(part in ("", ".", "..", ".git") for part in parts): raise SystemExit(f"a path not allowed in {commit}: {path!r}")
            # A malformed tree can hold two entries of one name (a link and a folder): a file is never written through a
            # link or over another entry, so nothing is ever written outside the copies (git fsck refuses such trees).
            above = ["/".join(parts[:i]) for i in range(1, len(parts))]
            if path in entries or path in folders or any(a in entries for a in above):
                raise SystemExit(f"two entries of one path in {commit}: {path!r}")
            entries.add(path); folders.update(above)
            if kind == "blob": items.append((mode, oid, path))
        # Each file is asked for and copied in turn, a piece at a time, so no file and no copy is ever held in memory whole.
        cat = subprocess.Popen(["git", "-C", repo, "cat-file", "--batch"], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        try:
            for mode, oid, path in items:
                cat.stdin.write(oid.encode() + b"\n"); cat.stdin.flush()
                answer = cat.stdout.readline().decode("utf-8", "backslashreplace").split()
                if len(answer) != 3 or answer[0] != oid or answer[1] != "blob": raise SystemExit(f"git cat-file returned {answer} for {oid}")
                size = answer[2]
                left = int(size)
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


def read_grep(stream):
    """Reads git grep -z output a piece at a time: (rows, rest, per, total, broken). Each match is "name NUL line NUL text"
    and a line break: the name ends at the NUL byte, so a name holding ":" or a line break is read whole, and a name's
    byte that is not UTF-8 is kept (as a lone surrogate, as list_dir reads it), so the name shown can be read back. A row
    is made only while one result has room; after that a match is only counted in rest, by file."""
    rows, used, rest, per, total = [], 0, {}, {}, 0
    name, num, text, size, field = bytearray(), bytearray(), bytearray(), 0, 0
    while True:
        chunk = stream.read(CHUNK)
        if not chunk: break
        i = 0
        while i < len(chunk):
            if field < 2:
                j = chunk.find(b"\0", i)
                (name if field == 0 else num).extend(chunk[i:] if j < 0 else chunk[i:j])
                if len(name) > 2 * PATH_BYTES or len(num) > 20: return rows, rest, per, total, True
                if j < 0: break
                field, i = field + 1, j + 1
                continue
            j = chunk.find(b"\n", i)
            part = chunk[i:] if j < 0 else chunk[i:j]
            if len(text) < KEEP_BYTES: text.extend(part[:KEEP_BYTES - len(text)])
            size += len(part)
            if j < 0: break
            if not num.isdigit(): return rows, rest, per, total, True
            total += 1
            f = shown(bytes(name).decode("utf-8", "surrogateescape"))
            per[f] = per.get(f, 0) + 1
            if rest: rest[f] = rest.get(f, 0) + 1
            else:
                raw, cut = bytes(text), size > len(text)
                # The carriage return that ends a line of a file with Windows line breaks is left out of the line shown.
                if not cut: raw = raw.removesuffix(b"\r")
                else:
                    # A line cut inside a character loses only that character, never its UTF-8 reading.
                    for k in range(4):
                        try: raw[:len(raw) - k].decode("utf-8"); raw = raw[:len(raw) - k]; break
                        except UnicodeDecodeError: pass
                x, ok = readable(raw)
                mark = "" if ok else NOT_UTF8
                # Only the line's text is cut, at MAX_LINE_CHARS characters, never the name or the line number: a long quoted
                # name (non-ASCII folders, a byte that is not UTF-8) never hides where the match is or what it is.
                row = (f"{f}:{num.decode()}:{x}{mark}" if not cut and len(x) <= MAX_LINE_CHARS
                       else f"{f}:{num.decode()}:{x[:MAX_LINE_CHARS]}{mark} [long line cut: read_file shows it whole]")
                # A file's 50th match is marked: that file may have more. The marks are part of the rows, so one budget holds all.
                if per[f] == MAX_PER_FILE: row += f" [match {MAX_PER_FILE} of this file, the most a search returns per file: it may have more]"
                if used + len(row) + 1 > MAX_TOOL_CHARS - 12_000: rest[f] = 1
                else: rows.append(row); used += len(row) + 1
            name, num, text, size, field, i = bytearray(), bytearray(), bytearray(), 0, 0, j + 1
    return rows, rest, per, total, bool(field or name or num)


class Tools:
    """read_file, search and list_dir over <root>/head and <root>/base. Each result is cut on a line boundary and says
    what it left out, so a cut is never read as the end of a file, of a folder or of the matches."""

    def __init__(self, root):
        self.root = os.path.realpath(root)

    def inside(self, path):
        # The bound is on the path as a result shows it, so the first and last lines of a result always fit.
        if len(shown(str(path))) > MAX_PATH_CHARS: raise ValueError(f"a path is at most {MAX_PATH_CHARS} characters, as results show it")
        p = os.path.realpath(os.path.join(self.root, str(path)))
        rel = os.path.relpath(p, self.root).replace(os.sep, "/")
        # A path that leaves the folder (resolved links included) starts with "..", so it is refused here too.
        if rel.split("/")[0] not in TREES: raise ValueError("paths start with head/ or base/, inside this folder")
        # A link never leads from one copy into the other, so what a head/ path shows is always the PR's code.
        # The copy asked for is the path's first part as written, before ".." is resolved.
        if rel.split("/")[0] != str(path).split("/")[0]:
            raise ValueError("this path leads by a link into the other copy; read that copy's path instead")
        if ".git" in rel.split("/"): raise ValueError("path not allowed")
        return p

    def read_file(self, path, start_line=1, end_line=None, from_char=0):
        p = self.inside(path)
        path = shown(str(path))
        if os.path.isdir(p): return f"error: {path} is a directory; use list_dir"
        with open(p, "rb") as f: data = f.read()
        # The lines are found in the bytes, and only the lines returned are made text, so a big file is held once, never
        # twice over. Lines are split only at a line break, as git and search count them; a carriage return inside a line
        # stays in it, and one that ends a line (before its line break, or at the end of the file) is left out, as search
        # leaves it out. The line break that ends the last line starts no line of its own, and an empty file has no line.
        stop_all = len(data) - 1 if data.endswith(b"\n") else len(data)
        total = data.count(b"\n", 0, stop_all) + 1 if data else 0
        view = memoryview(data)

        def line_at(pos):
            j = data.find(b"\n", pos, stop_all)
            stop = stop_all if j < 0 else j
            cut = stop - 1 if stop > pos and data[stop - 1] == 13 else stop
            text, ok = readable(view[pos:cut])
            return text, ok, stop + 1
        s = max(1, int(start_line or 1))
        e = min(total, int(end_line) if end_line is not None else s + 399)
        if e < s: return f"{path} has {total} lines; lines {s}-{e} is an empty range"
        pos = 0
        for _ in range(s - 1): pos = data.index(b"\n", pos) + 1
        out, used, last = [], 0, s - 1
        for i in range(s, e + 1):
            text, ok, nxt = line_at(pos)
            mark = "" if ok else NOT_UTF8
            size = len(str(i)) + 1 + len(text) + len(mark)
            if out and used + size + 1 > BODY_CHARS: break
            if size > BODY_CHARS:
                # A line longer than one result is returned alone, in pieces: from_char is its first character to return.
                f0 = min(max(0, int(from_char or 0)), len(text))
                piece = text[f0:f0 + BODY_CHARS]
                end = f0 + len(piece)
                note = "" if end >= len(text) else f"\n[line {i} continues: call again with start_line={i}, end_line={i}, from_char={end}]"
                if i < e: note += f"\n[lines {i + 1}-{e} were not returned; call again with start_line={i + 1}]"
                return f"{path} line {i} of {total}, characters {f0}-{end} of {len(text)}{mark}\n{i}\t{piece}" + note
            out.append(f"{i}\t{text}{mark}"); used += size + 1; last = i; pos = nxt
        note = "" if last == e else f"\n[cut at the size limit: lines {last + 1}-{e} were not returned; call again with start_line={last + 1}]"
        if last == e and e < total and end_line is None: note = f"\n[the file continues: {total - e} more lines, from start_line={e + 1}]"
        return f"{path} lines {s}-{last} of {total}\n" + "\n".join(out) + note

    def search(self, pattern, path_glob="head/"):
        glob = str(path_glob or "head/")
        if len(shown(glob)) > MAX_PATH_CHARS: return f"error: a path is at most {MAX_PATH_CHARS} characters, as results show it"
        if glob in TREES: glob += "/"
        if not any(glob.startswith(t + "/") for t in TREES): return "error: path_glob must start with head/ or base/"
        if ".." in glob.split("/"): return "error: path not allowed"
        if not pattern: return "error: empty pattern"
        fixed = re.split(r"[*?\[]", glob)[0]
        # The path is checked before anything is looked at, so a link never lets a search tell what exists outside the
        # copies. The folder probed below is the path itself or its parent, so it is inside too.
        try: self.inside(fixed)
        except ValueError as e: return f"error: {e}"
        # A path without a wildcard must exist itself, so a mistyped name is an error, never "no matches".
        probe = fixed if (fixed == glob or fixed.endswith("/") or os.path.exists(os.path.join(self.root, fixed))) else os.path.dirname(fixed)
        if not os.path.lexists(os.path.join(self.root, probe)): return f"error: nothing exists at {shown(probe)} (check the path with list_dir)"
        # git grep --no-index does not follow symbolic links, so a link in the repository never leads the search outside.
        # --no-color and --no-column keep a git setting from changing the output's form. The output is read as bytes, so a
        # carriage return in a name or a line stays as it is and never becomes a line break, and a name's byte that is not
        # UTF-8 is kept (as a lone surrogate, as list_dir reads it), so the name shown can be read back.
        # The output is read a piece at a time, and each match is made a row as it comes: past one result's room, a match
        # is only counted, and only the first KEEP_BYTES of a line's text are kept, so no output, however big, is held
        # in memory. The search stops after 120 seconds.
        with tempfile.TemporaryFile() as err:
            g = subprocess.Popen(["git", "grep", "--no-index", "--no-color", "--no-column", "-z", "-n", "-I", "-P", f"--max-count={MAX_PER_FILE}",
                                  "-e", pattern, "--", glob], cwd=self.root, stdout=subprocess.PIPE, stderr=err)
            timer = threading.Timer(120, g.kill); timer.start()
            try: rows, rest, per, total, broken = read_grep(g.stdout)
            finally:
                g.stdout.close(); g.wait(); timer.cancel()
            err.seek(0); stderr = err.read().decode("utf-8", "backslashreplace")
        if g.returncode not in (0, 1) or (not total and stderr.strip()):
            return "error: " + (stderr.strip()[:400] or f"the search stopped (code {g.returncode}; it stops after 120 seconds)")
        # Output that does not read whole as "name NUL line NUL text" and a line break is an error, never a partial result.
        if broken: return "error: the search output could not be read"
        if not total: return "(no matches)"
        if not rest: return "\n".join(rows)
        tail, used2 = [], 0
        for f, c in rest.items():
            item = f"{f} ({c}{'+' if per[f] >= MAX_PER_FILE else ''})"
            if used2 + len(item) + 2 > 10_000: tail.append(f"... and {len(rest) - len(tail)} more files"); break
            tail.append(item); used2 += len(item) + 2
        return ("\n".join(rows) + f"\n[cut at the size limit: {len(rows)} of {total} matching lines shown. Matching lines not shown, "
                "by file (count; + means the file reached the 50 a search returns and may have more): " + ", ".join(tail)
                + ". Narrow the pattern or the path_glob to see them.]")

    def list_dir(self, path="head", contains="", start=1):
        path = str(path or "head")
        p = self.inside(path)
        path = shown(path)
        if not os.path.isdir(p): return f"error: {path} is not a directory"
        # A link is never followed here, so a listing never tells what exists where a link points, outside the copies.
        contains = str(contains or "")
        if len(json.dumps(contains)) > MAX_PATH_CHARS: return f"error: contains is at most {MAX_PATH_CHARS} characters, as results show it"
        # The filter reads the name itself, never the quoted form shown, so an escaped character is still found.
        names = sorted(shown(n) + ("/" if not os.path.islink(os.path.join(p, n)) and os.path.isdir(os.path.join(p, n)) else "")
                       for n in os.listdir(p) if not contains or contains.lower() in n.lower())
        s = max(1, int(start or 1))

        def page_of(page):
            head = f"{path}: entries {s}-{s - 1 + len(page)} of {len(names)}" + (f" whose name contains {json.dumps(contains)}" if contains else "")
            more = "" if s - 1 + len(page) >= len(names) else f"\n[more entries: call again with start={s + len(page)}, or pass contains to filter by name]"
            return head + "\n" + "\n".join(page) + more
        # A page holds 800 entries at most, and fewer when the whole result, its first and last lines included, would
        # pass one result's limit: the most that fit, found by halving, and never none while entries are left.
        page = names[s - 1:s - 1 + 800]
        lo, hi = min(1, len(page)), len(page)
        while lo < hi:
            mid = (lo + hi + 1) // 2
            if len(page_of(page[:mid])) <= MAX_TOOL_CHARS: lo = mid
            else: hi = mid - 1
        return page_of(page[:lo])
