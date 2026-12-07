#!/usr/bin/env python3
"""The read-only copies and the three read tools of the outside review by API (AGENTS.md, rule RA (c)).

For now this file holds only what the reviewer reads with: make_trees writes trees/head and trees/base from each
commit's tree (git ls-tree and git cat-file: no .git, no history, no export attributes), make_diff gives the PR's diff,
and Tools gives the reviewer read_file, search and list_dir over those two copies, and nothing else. The API call and
the run (the request, the limits, the record) come in the next PR, in this same file. README.md lists what these parts
guarantee and what they do not.
"""
import json, os, re, subprocess

TREES = ("head", "base")
MAX_TOOL_CHARS = 60_000      # one tool result
MAX_PATH_CHARS = 4_096       # a path or filter a tool is given (no path of the copies is longer), so the first and last lines of a result stay small
BODY_CHARS = MAX_TOOL_CHARS - 2 * MAX_PATH_CHARS   # what a result holds besides those lines
MAX_LINE_CHARS = 1_500       # one matching line of a search
MAX_PER_FILE = 50            # matching lines of one file in a search
GREP_ROW = re.compile(rb"([^\0]*)\0(\d+)\0([^\n]*)\n")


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
    return r.stdout if data else r.stdout.decode("utf-8", "replace")


def make_diff(repo, base, head):
    """The PR's diff. The prefixes and the plain text are set here, so no git setting of the user or the repository
    changes it, and a submodule's change is always in it, as its commit IDs."""
    return git(repo, "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/",
               "--no-relative", "--ignore-submodules=none", "--submodule=short", base, head)


def make_trees(repo, head, base, root):
    """head/ and base/ written blob by blob from each commit's tree (git ls-tree and git cat-file), so each copy holds
    exactly the committed files: no .git, no history, and no export attribute (export-ignore, export-subst) applied, as
    git archive would. A submodule has no files in this repository and is left out."""
    for name, commit in (("head", head), ("base", base)):
        dest = os.path.join(root, name)
        os.makedirs(dest)
        items = []
        for entry in git(repo, "ls-tree", "-r", "-z", "--full-tree", commit, data=True).split(b"\0"):
            if not entry: continue
            meta, raw = entry.split(b"\t", 1)
            mode, kind, oid = meta.decode().split(" ")
            path = raw.decode("utf-8", "surrogateescape")
            if any(part in ("", ".", "..", ".git") for part in path.split("/")): raise SystemExit(f"a path not allowed in {commit}: {path!r}")
            if kind == "blob": items.append((mode, oid, path))
        out = subprocess.run(["git", "-C", repo, "cat-file", "--batch"], input="".join(o + "\n" for _, o, _ in items).encode(),
                             capture_output=True, check=True).stdout
        pos = 0
        for mode, oid, path in items:
            nl = out.index(b"\n", pos)
            got, _, size = out[pos:nl].decode().split(" ")
            if got != oid: raise SystemExit(f"git cat-file returned {got} for {oid}")
            data, pos = out[nl + 1:nl + 1 + int(size)], nl + 2 + int(size)
            target = os.path.join(dest, path)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            if mode == "120000": os.symlink(data, target)
            else:
                with open(target, "wb") as f: f.write(data)
                if mode == "100755": os.chmod(target, 0o755)


class Tools:
    """read_file, search and list_dir over <root>/head and <root>/base. Each result is cut on a line boundary and says
    what it left out, so a cut is never read as the end of a file, of a folder or of the matches."""

    def __init__(self, root):
        self.root = os.path.realpath(root)

    def inside(self, path):
        if len(str(path)) > MAX_PATH_CHARS: raise ValueError(f"a path is at most {MAX_PATH_CHARS} characters")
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
        if os.path.isdir(p): return f"error: {path} is a directory; use list_dir"
        # Lines are split only at a line break, as git and search count them; a carriage return inside a line stays in it,
        # and one that ends a line (before its line break, or at the end of the file) is left out, as search leaves it out.
        lines = [l.removesuffix("\r") for l in open(p, encoding="utf-8", errors="replace", newline="").read().split("\n")]
        s = max(1, int(start_line or 1))
        e = min(len(lines), int(end_line) if end_line else s + 399)
        if e < s: return f"{path} has {len(lines)} lines; lines {s}-{e} is an empty range"
        out, used, last = [], 0, s - 1
        for i in range(s, e + 1):
            row = f"{i}\t{lines[i - 1]}"
            if out and used + len(row) + 1 > BODY_CHARS: break
            if len(row) > BODY_CHARS:
                # A line longer than one result is returned alone, in pieces: from_char is its first character to return.
                text, f0 = lines[i - 1], min(max(0, int(from_char or 0)), len(lines[i - 1]))
                piece = text[f0:f0 + BODY_CHARS]
                end = f0 + len(piece)
                note = "" if end >= len(text) else f"\n[line {i} continues: call again with start_line={i}, end_line={i}, from_char={end}]"
                if i < e: note += f"\n[lines {i + 1}-{e} were not returned; call again with start_line={i + 1}]"
                return f"{path} line {i} of {len(lines)}, characters {f0}-{end} of {len(text)}\n{i}\t{piece}" + note
            out.append(row); used += len(row) + 1; last = i
        note = "" if last == e else f"\n[cut at the size limit: lines {last + 1}-{e} were not returned; call again with start_line={last + 1}]"
        if last == e and e < len(lines) and not end_line: note = f"\n[the file continues: {len(lines) - e} more lines, from start_line={e + 1}]"
        return f"{path} lines {s}-{last} of {len(lines)}\n" + "\n".join(out) + note

    def search(self, pattern, path_glob="head/"):
        glob = path_glob or "head/"
        if glob in TREES: glob += "/"
        if not any(glob.startswith(t + "/") for t in TREES): return "error: path_glob must start with head/ or base/"
        if ".." in glob.split("/"): return "error: path not allowed"
        if not pattern: return "error: empty pattern"
        fixed = re.split(r"[*?\[]", glob)[0]
        # The path is checked before anything is looked at, so a link never lets a search tell what exists outside the
        # copies. The folder probed below is the path itself or its parent, so it is inside too.
        try: self.inside(fixed)
        except ValueError as e: return f"error: {e}"
        probe = fixed if (fixed.endswith("/") or os.path.exists(os.path.join(self.root, fixed))) else os.path.dirname(fixed)
        if not os.path.exists(os.path.join(self.root, probe)): return f"error: nothing exists at {probe} (check the path with list_dir)"
        # git grep --no-index does not follow symbolic links, so a link in the repository never leads the search outside.
        # --no-color and --no-column keep a git setting from changing the output's form. The output is read as bytes, so a
        # carriage return in a name or a line stays as it is and never becomes a line break, and a name's byte that is not
        # UTF-8 is kept (as a lone surrogate, as list_dir reads it), so the name shown can be read back.
        r = subprocess.run(["git", "grep", "--no-index", "--no-color", "--no-column", "-z", "-n", "-I", "-P", f"--max-count={MAX_PER_FILE}",
                            "-e", pattern, "--", glob], cwd=self.root, capture_output=True, timeout=120)
        stdout, stderr = r.stdout, r.stderr.decode("utf-8", "replace")
        if r.returncode not in (0, 1) or (not stdout and stderr.strip()): return "error: " + stderr.strip()[:400]
        if not stdout: return "(no matches)"
        # With -z each match is "name NUL line NUL text" and a line break: the name ends at the NUL byte, so a name holding
        # ":" or a line break is read whole. Output that does not read whole this way is an error, never a partial result.
        found = list(GREP_ROW.finditer(stdout))
        if sum(len(m.group(0)) for m in found) != len(stdout): return "error: the search output could not be read"
        # The carriage return that ends a line of a file with Windows line breaks is left out of the line shown.
        hits = [(shown(m.group(1).decode("utf-8", "surrogateescape")), m.group(2).decode("ascii"),
                 m.group(3).removesuffix(b"\r").decode("utf-8", "replace")) for m in found]
        # A file's 50th match is marked: that file may have more. The marks are part of the rows, so one budget holds all.
        rows, per = [], {}
        for f, n, x in hits:
            per[f] = per.get(f, 0) + 1
            # Only the line's text is cut, at MAX_LINE_CHARS characters, never the name or the line number: a long quoted
            # name (non-ASCII folders, a byte that is not UTF-8) never hides where the match is or what it is (#5553 A18).
            row = f"{f}:{n}:{x}" if len(x) <= MAX_LINE_CHARS else f"{f}:{n}:{x[:MAX_LINE_CHARS]} [long line cut: read_file shows it whole]"
            if per[f] == MAX_PER_FILE: row += f" [match {MAX_PER_FILE} of this file, the most a search returns per file: it may have more]"
            rows.append(row)
        out, used = [], 0
        for row in rows:
            if used + len(row) + 1 > MAX_TOOL_CHARS - 12_000: break
            out.append(row); used += len(row) + 1
        if len(out) == len(rows): return "\n".join(out)
        rest = {}
        for f, _, _ in hits[len(out):]: rest[f] = rest.get(f, 0) + 1
        tail, used2 = [], 0
        for f, c in rest.items():
            item = f"{f} ({c}{'+' if per[f] >= MAX_PER_FILE else ''})"
            if used2 + len(item) + 2 > 10_000: tail.append(f"... and {len(rest) - len(tail)} more files"); break
            tail.append(item); used2 += len(item) + 2
        return ("\n".join(out) + f"\n[cut at the size limit: {len(out)} of {len(rows)} matching lines shown. Matching lines not shown, "
                "by file (count; + means the file reached the 50 a search returns and may have more): " + ", ".join(tail)
                + ". Narrow the pattern or the path_glob to see them.]")

    def list_dir(self, path="head", contains="", start=1):
        p = self.inside(path or "head")
        if not os.path.isdir(p): return f"error: {path} is not a directory"
        # A link is never followed here, so a listing never tells what exists where a link points, outside the copies.
        if len(str(contains)) > MAX_PATH_CHARS: return f"error: contains is at most {MAX_PATH_CHARS} characters"
        # The filter reads the name itself, never the quoted form shown, so an escaped character is still found.
        names = sorted(shown(n) + ("/" if not os.path.islink(os.path.join(p, n)) and os.path.isdir(os.path.join(p, n)) else "")
                       for n in os.listdir(p) if not contains or str(contains).lower() in n.lower())
        s = max(1, int(start or 1))

        def page_of(page):
            head = f"{path}: entries {s}-{s - 1 + len(page)} of {len(names)}" + (f" whose name contains '{contains}'" if contains else "")
            more = "" if s - 1 + len(page) >= len(names) else f"\n[more entries: call again with start={s + len(page)}, or pass contains to filter by name]"
            return head + "\n" + "\n".join(page) + more
        # A page holds 800 entries at most, and fewer when the whole result, its first and last lines included, would
        # pass one result's limit.
        page = names[s - 1:s - 1 + 800]
        while len(page) > 1 and len(page_of(page)) > MAX_TOOL_CHARS: page = page[:-max(1, (len(page_of(page)) - MAX_TOOL_CHARS) // 300)]
        return page_of(page)
