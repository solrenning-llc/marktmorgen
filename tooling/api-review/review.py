#!/usr/bin/env python3
"""The complete review of one PR head by one outside reviewer, called through the OpenRouter API (AGENTS.md, rule RA (c)).

Usage:
  python3 -I tooling/api-review/review.py <repo> <pr> <head> <base> <terra|gemini> <out dir> [--budget USD] [--turns N]
                                          [--rehearsal FILE]

<repo> is a git clone that holds both commits; <head> and <base> are full 40-character commit IDs (base = the merge base
of the PR's head with its base branch). <out dir> must not exist: the program creates it and writes there
  trees/head, trees/base   the two read-only copies the reviewer reads, written from each commit's tree (git ls-tree
                           and git cat-file): no .git, no history, no export attributes,
  answer.md                the reviewer's final text,
  messages.json            the whole conversation, log.jsonl one line per API call,
  run.json                 the run record that RA (c) publishes (written for every run, also one that failed).
--rehearsal FILE replays canned replies (a JSON list) instead of calling the API: no network, no cost.

This is the read-only review of RA (c), without tests and without the conference: those come in later PRs. The request
and the limit notice are read from docs/ in the same checkout as this program, so the texts fixed by
tests/agents-ra-section.test.ts are the ones sent. README.md lists what this program guarantees and what it does not.
"""
import argparse, hashlib, json, math, os, re, socket, subprocess, sys, time, urllib.error, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
DOCS = os.path.join(os.path.dirname(os.path.dirname(HERE)), "docs")
REQUEST_DOC = os.path.join(DOCS, "outside-review-api-full-request.md")
NOTICES_DOC = os.path.join(DOCS, "outside-review-api-limit-notices.md")
URL = "https://openrouter.ai/api/v1/chat/completions"
# The key is added by the network the program runs in: the program only ever sends this placeholder (RA (d)).
AUTH = {"Authorization": "Bearer placeholder", "Content-Type": "application/json"}
# Two of the three reviewers of RA (b) (MiniMax M3.1 Flash is not in this program), with the settings of their measurement. "flex" first and no
# fallback to another company's servers; data_collection "deny" keeps the PR off providers that train on prompts.
REVIEWERS = {
    "terra": {"model": "openai/gpt-6.1-terra", "name": "GPT-6.1 Terra (OpenAI)", "budget": 1.50,
              "provider": {"order": ["openai/flex", "openai"], "allow_fallbacks": False, "data_collection": "deny"}},
    "gemini": {"model": "google/gemini-4-neon", "name": "Gemini 4 Neon (Google)", "budget": 3.00,
               "provider": {"order": ["google-ai-studio/flex", "google-ai-studio"], "allow_fallbacks": False, "data_collection": "deny"}},
}
EFFORT, MAX_TOKENS, DEFAULT_TURNS = "high", 64_000, 45
TREES = ("head", "base")
MAX_TOOL_CHARS = 60_000      # one tool result
MAX_PATH_CHARS = 4_096       # a path or filter a tool is given (no path of the copies is longer), so the first and last lines of a result stay small
BODY_CHARS = MAX_TOOL_CHARS - 2 * MAX_PATH_CHARS   # what a result holds besides those lines
MAX_ROUND_CHARS = 150_000    # all the results of one round
MAX_LINE_CHARS = 1_500       # one matching line of a search
MAX_PER_FILE = 50            # matching lines of one file in a search
MAX_CALLS = 100              # tool calls in one reply
WAITS = [15, 45, 90, 150, 240, 300, 300, 300]
REFUSED = "error: the reading limit of this review was reached; write the final answer now, without calling tools."
OVER_ROUND = "error: this round's reading limit was reached; ask for this again in the next round."
CLOSING = (r"VEREDITO: (READY|CHANGES|CONFERIR)", r"ACHADOS: (\d+)", r"PREEXISTENTES: (\d+)")
SHA = re.compile(r"[0-9a-f]{40}")
REASONING_TEXT = ("type", "id", "format", "signature", "text", "summary", "data")   # the string fields of a reasoning block
GREP_ROW = re.compile(rb"([^\0]*)\0(\d+)\0([^\n]*)\n")


def shown(name):
    """A file name as a result shows it: as it is, or quoted as JSON when it holds a line break, another control
    character or a byte that is not UTF-8 (read as a lone surrogate), or begins with a quotation mark. So it never splits
    a line of the result, is always written out the same way, and a name shown as it is never looks like a quoted one."""
    return json.dumps(name) if name.startswith('"') or any(ord(c) < 32 or ord(c) == 127 or 0xD800 <= ord(c) <= 0xDFFF for c in name) else name


class Failed(Exception):
    """Ends the run without an answer; the record still says why."""


class NotSent(Exception):
    """The request never reached the API (the connection was refused or the name did not resolve): nothing was billed."""


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect is never followed: the request went to the API, so its answer, whatever it is, stops the run. Followed,
    a refused connection at the new address would be read as a request that never reached the API."""
    def redirect_request(self, *args, **kwargs):
        return None


class StreamCut(Exception):
    """A call that failed after its request was sent, so it may have been billed: what arrived of the reply, and why."""

    def __init__(self, reply, why):
        super().__init__(why)
        self.reply, self.why = reply, why


def received(r):
    """Whether any part of a reply arrived (text, a tool call or reasoning): then it may have been billed."""
    return bool(r["text"].strip() or r["calls"] or r["reasoning"])


def field(obj, key, types, bad):
    """obj[key] when it is missing, null or of one of these types. Any other shape is noted in bad and read as missing,
    so the rest of the piece is still read and kept before the stream is cut (a reply of unexpected shape never counts)."""
    v = obj.get(key)
    if v is None or (isinstance(v, types) and not isinstance(v, bool)): return v   # true and false are never a number here
    bad.append(f"the field {key} has an unexpected shape: {json.dumps(v)[:100]}")
    return None


def empty(r):
    """Whether a reply that arrived whole brings neither text nor a tool call."""
    return not (r["text"].strip() or r["calls"])


def cost_of(usage):
    """The reply's cost in US dollars, or None when the usage gives no finite, non-negative number."""
    c = usage.get("cost") if isinstance(usage, dict) else None
    if isinstance(c, bool) or not isinstance(c, (int, float)) or not math.isfinite(c) or c < 0: return None
    return float(c)


def sha256(data):
    # A lone surrogate (from a file name that is not UTF-8, or from the API) is hashed as answer.md writes it.
    return hashlib.sha256(data if isinstance(data, bytes) else data.encode("utf-8", "surrogatepass")).hexdigest()


# The SHA-256 of the code that runs. Run as a program, the code is compiled from exactly these bytes (see the end of this
# file), so a file changed after Python loaded it is never credited to the code that ran. Imported (as by the tests), it
# is the file read when the module loads.
PROGRAM_SHA256 = sha256(globals().get("PROGRAM_BYTES") or open(os.path.abspath(__file__), "rb").read())


def limit_notice():
    """The full review's limit notice, exactly as docs/outside-review-api-limit-notices.md writes it."""
    m = re.search(r"(?ms)^===== REVISÃO COMPLETA =====\n(.+?)\n\s*\n===== ", open(NOTICES_DOC, encoding="utf-8").read())
    if not m: raise SystemExit("the limit notice of the full review was not found in " + NOTICES_DOC)
    return m.group(1).strip()


def make_request(diff, pr, head, base, turns):
    """The request of RA (c), with its markers filled; the diff goes in last, so nothing inside it is taken for a marker."""
    text = open(REQUEST_DOC, encoding="utf-8").read()
    for key, value in (("{{PR}}", str(pr)), ("{{COMMIT}}", head), ("{{BASE}}", base), ("{{ROUNDS}}", str(turns - 1))):
        if key not in text: raise SystemExit(f"the request has no {key}")
        text = text.replace(key, value)
    if text.count("{{DIFF}}") != 1 or "{{" in text.replace("{{DIFF}}", ""): raise SystemExit("the request has an unknown marker")
    return text.replace("{{DIFF}}", diff)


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
            row = f"{f}:{n}:{x}"
            if len(row) > MAX_LINE_CHARS: row = row[:MAX_LINE_CHARS] + " [long line cut: read_file shows it whole]"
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


DECLS = [
    {"name": "read_file", "description": "Read lines of a file (numbered). The path starts with head/ (the PR's code) or base/ (the code before the PR). Without end_line, 400 lines from start_line are returned. A result is cut at 60,000 characters, on a line boundary, and then says from which line to continue. A single line longer than that is returned alone, in pieces: from_char is the first character of the line to return.",
     "parameters": {"type": "object", "properties": {"path": {"type": "string"}, "start_line": {"type": "integer"}, "end_line": {"type": "integer"}, "from_char": {"type": "integer"}}, "required": ["path"]}},
    {"name": "search", "description": "Search file contents with a Perl-compatible regular expression (git grep -P; case-sensitive unless the pattern starts with (?i)). By default only head/ is searched. path_glob limits the search and must start with head/ or base/, e.g. 'head/lib/*.ts' or 'base/'. At most 50 matches per file; the 50th match of a file is marked, since that file may have more. A long result is cut and then lists the files whose matches were not shown.",
     "parameters": {"type": "object", "properties": {"pattern": {"type": "string"}, "path_glob": {"type": "string"}}, "required": ["pattern"]}},
    {"name": "list_dir", "description": "List a directory, 800 entries at a time (fewer when the names are long; the result then says where to continue). Links are listed without following them. The path starts with head/ or base/. contains keeps only the names that contain that text (useful in large folders such as head/tests); start is the number of the first entry to return.",
     "parameters": {"type": "object", "properties": {"path": {"type": "string"}, "contains": {"type": "string"}, "start": {"type": "integer"}}, "required": ["path"]}},
]


def api_call(reviewer, messages, tool_choice=None):
    """One streamed call. Returns the text, the tool calls, the usage (with the cost), who served it and how it ended."""
    body = {"model": reviewer["model"], "messages": messages, "stream": True, "provider": reviewer["provider"],
            "usage": {"include": True}, "reasoning": {"effort": EFFORT}, "max_tokens": MAX_TOKENS,
            "tools": [{"type": "function", "function": d} for d in DECLS]}
    if tool_choice: body["tool_choice"] = tool_choice
    req = urllib.request.Request(URL, data=json.dumps(body).encode(), headers=AUTH)
    r = {"text": "", "calls": [], "usage": {}, "served": None, "provider": None, "gen": None, "reasoning": [], "finish": None}
    slots, order, active, blocks, current, done = {}, [], {}, [], {}, False

    def finish_reply():
        r["calls"] = [slots[k] for k in order]; r["reasoning"] = blocks
        return r

    try:
        resp = urllib.request.urlopen(req, timeout=1800)
    except urllib.error.HTTPError as e:
        # The API answered with an error status: the request reached it, so the call may have been billed.
        try: detail = e.read()[:600].decode("utf-8", "replace")
        except Exception: detail = ""
        raise StreamCut(finish_reply(), f"HTTP {e.code}: {detail[:400]}") from e
    except urllib.error.URLError as e:
        if isinstance(e.reason, (ConnectionRefusedError, socket.gaierror)): raise NotSent(f"URLError: {e.reason}") from e
        raise StreamCut(finish_reply(), f"URLError: {str(e.reason)[:200]}") from e
    except BaseException as e:   # a timeout or an interruption while the API may already be running the request
        raise StreamCut(finish_reply(), f"{type(e).__name__}: {str(e)[:200]}") from e
    try:
        with resp:
            for raw in resp:
                line = raw.decode("utf-8", "replace").strip()
                if not line or line.startswith(":"): continue
                if line.startswith("data:") and line[5:].strip() == "[DONE]": done = True; continue
                # Besides data, a server-sent event may hold only the fields event, id and retry; any other line means the
                # stream is not what it should be, so the reply is cut and does not count.
                if re.match(r"(event|id|retry)(:|$)", line): continue
                if not line.startswith("data:"): raise ValueError(f"a line that is not a server-sent event field: {line[:200]}")
                d = json.loads(line[5:])
                if d is None: continue   # a null piece brings nothing
                if not isinstance(d, dict): raise ValueError(f"a piece of unexpected shape: {line[:200]}")
                # Every field the program reads is checked for its shape. The whole piece is read first, keeping what has
                # the right shape (the identifier, the cost, the text), and only then a field of unexpected shape cuts the
                # stream, so nothing that arrived is lost and nothing of an unexpected shape is ever skipped.
                bad = []
                r["served"] = field(d, "model", str, bad) or r["served"]; r["provider"] = field(d, "provider", str, bad) or r["provider"]
                r["gen"] = field(d, "id", str, bad) or r["gen"]; r["usage"] = field(d, "usage", dict, bad) or r["usage"]
                for ch in field(d, "choices", list, bad) or []:
                    if ch is None: continue
                    if not isinstance(ch, dict): bad.append(f"a choice of unexpected shape: {json.dumps(ch)[:100]}"); continue
                    # How the reply ended: a finish other than stop or tool_calls (a filter, an error, the length) is kept,
                    # never replaced by a later one, so a reply that was cut once is never read as whole.
                    f = field(ch, "finish_reason", str, bad)
                    if f and r["finish"] in (None, "stop", "tool_calls"): r["finish"] = f
                    delta = field(ch, "delta", dict, bad) or {}
                    r["text"] += field(delta, "content", str, bad) or ""
                    # The turn's reasoning blocks arrive in pieces; they go back unchanged with the turn's tool calls.
                    # Pieces of one block share its index; a piece of another type or id under the same index starts a
                    # new block, so two blocks are never merged.
                    for rd in field(delta, "reasoning_details", list, bad) or []:
                        if not isinstance(rd, dict): bad.append(f"a reasoning block of unexpected shape: {json.dumps(rd)[:100]}"); continue
                        idx = field(rd, "index", int, bad) or 0
                        # The block's text fields and names are strings; one of another shape is left out.
                        rd = {k: v for k, v in rd.items() if k not in REASONING_TEXT or v is None or field(rd, k, str, bad) is not None}
                        blk = blocks[current[idx]] if idx in current else None
                        if blk is None or any(rd.get(k) is not None and blk.get(k) is not None and rd[k] != blk[k] for k in ("type", "id")):
                            blocks.append({}); current[idx] = len(blocks) - 1; blk = blocks[-1]
                        for k, v in rd.items():
                            if k in ("text", "summary", "data") and isinstance(v, str): blk[k] = (blk.get(k) or "") + v
                            elif v is not None or k not in blk: blk[k] = v
                    # A tool call arrives in pieces too. Pieces of one call share its index; a piece that brings another
                    # id under the same index starts a new call, which takes over that index for the pieces that follow.
                    for tc in field(delta, "tool_calls", list, bad) or []:
                        if not isinstance(tc, dict): bad.append(f"a tool call of unexpected shape: {json.dumps(tc)[:100]}"); continue
                        idx, tid = field(tc, "index", int, bad), field(tc, "id", str, bad)
                        if idx is None: key = order[-1] if (order and not tid) else ("noindex", len(order))
                        else:
                            key = active.get(idx)
                            if key is None or (tid and slots[key]["id"] and tid != slots[key]["id"]): key = (idx, len(order))
                            active[idx] = key
                        if key not in slots: slots[key] = {"id": "", "name": "", "args": ""}; order.append(key)
                        slot = slots[key]
                        slot["id"] = tid or slot["id"]
                        fn = field(tc, "function", dict, bad) or {}
                        slot["name"] = field(fn, "name", str, bad) or slot["name"]
                        slot["args"] += field(fn, "arguments", str, bad) or ""
                if d.get("error") is not None:
                    # Once the stream began, the call may have been billed: an error in it is a cut stream, recorded with
                    # the identifier, the cost and every part of the reply that came with it.
                    raise StreamCut(finish_reply(), f"API error in stream: {json.dumps(d['error'])[:400]}")
                if bad: raise ValueError(bad[0])
    except StreamCut:
        raise
    except BaseException as e:
        # A drop, a reply of unexpected shape or an interruption: what arrived is kept, and the call may have been billed.
        raise StreamCut(finish_reply(), f"{type(e).__name__}: {str(e)[:200]}") from e
    # A stream that ends without [DONE] was cut: the reply may be partial.
    if not done: raise StreamCut(finish_reply(), "the stream ended before [DONE]")
    return finish_reply()


def rehearsal_call(canned, messages):
    """The next canned reply: no network and no cost. "cost" is passed as written (a missing one is 0); "no_cost" leaves
    it out; "raise" fails the call before the request is sent; "cut" fails it after the reply's parts arrived."""
    if not canned: raise Failed("the canned replies ran out")
    f = canned.pop(0)
    if "raise" in f: raise NotSent(f["raise"])
    r = {"text": f.get("text", ""), "usage": {"prompt_tokens": f.get("prompt_tokens", 0), "completion_tokens": f.get("completion_tokens", 0),
                                               **({} if f.get("no_cost") else {"cost": f.get("cost", 0)})},
         "calls": [{"id": f"call_{len(messages)}_{i}", "name": c["name"], "args": json.dumps(c.get("args", {}))} for i, c in enumerate(f.get("calls", []))],
         "served": f.get("served", "rehearsal"), "provider": f.get("provider", "rehearsal"), "gen": f.get("gen"), "reasoning": f.get("reasoning", []),
         "finish": f.get("finish", "stop")}
    if f.get("cut"): raise StreamCut(r, f.get("why", "the stream ended before [DONE]"))
    return r


class Run:
    def __init__(self, args, reviewer, root, out, canned):
        self.reviewer, self.out, self.canned = reviewer, out, canned
        self.tools = Tools(root)
        self.budget, self.turns = args.budget, args.turns
        self.total = {"prompt_tokens": 0, "completion_tokens": 0, "cost": 0.0}
        self.generations, self.retries, self.messages, self.served, self.providers = [], 0, [], set(), set()
        self.turn, self.forced, self.api_calls = 0, False, 0
        self.final, self.finish, self.length_cut, self.cost_unknown, self.cut_replies = "", None, False, False, []
        self.finishes = []   # how each reply that arrived whole ended
        self.waits = [0] * len(WAITS) if canned is not None else WAITS
        self.log = open(os.path.join(out, "log.jsonl"), "w", encoding="utf-8")

    def write_log(self, entry):
        self.log.write(json.dumps(entry) + "\n"); self.log.flush()

    def count(self, r):
        """Counts one call that was answered, whole or cut: its tokens, cost, identifier and who served it."""
        usage = r["usage"] if isinstance(r["usage"], dict) else {}
        cost = cost_of(usage)
        self.api_calls += 1
        for k in ("prompt_tokens", "completion_tokens"):
            if isinstance(usage.get(k), int) and not isinstance(usage.get(k), bool): self.total[k] += usage[k]
        self.total["cost"] += cost or 0.0
        if r["gen"]: self.generations.append(r["gen"])
        if r["served"]: self.served.add(r["served"])
        if r["provider"]: self.providers.add(r["provider"])
        return usage, cost

    def account(self, r, turn, tool_choice, note=None):
        """Counts one reply that arrived whole. Without its cost the spending cap cannot be applied, so the run stops;
        the reply is kept in the conversation and, if it has text, as the answer, so no finding it brought is lost."""
        usage, cost = self.count(r)
        self.finishes.append(r["finish"])
        if r["finish"] == "length": self.length_cut = True
        self.write_log({"turn": turn, "gen": r["gen"], "served": r["served"], "provider": r["provider"], "usage": usage,
                        "finish": r["finish"], "tool_choice": tool_choice, "note": note,
                        "calls": [(c["name"], c["args"][:300]) for c in r["calls"]], "text_chars": len(r["text"])})
        if cost is None:
            self.cost_unknown = True
            if received(r): self.keep(r, final=True)
            raise Failed("a reply's usage has no valid cost: the spending cap cannot be applied")

    def keep(self, r, final=False):
        """Adds a reply to the conversation as it came (text, reasoning and tool calls with their ids); with final, its text
        is also kept as the answer, so a run that stops on it never loses a finding it brought."""
        self.messages.append({"role": "assistant", "content": r["text"] or None,
                              **({"reasoning_details": r["reasoning"]} if r["reasoning"] else {}),
                              **({"tool_calls": [{"id": c["id"], "type": "function", "function": {"name": c["name"], "arguments": c["args"]}} for c in r["calls"]]} if r["calls"] else {})})
        if final: self.final, self.finish = r["text"], r["finish"]

    def call(self, turn, tool_choice=None):
        """A request that never reached the API (the connection was refused or the name did not resolve) is tried again
        after a wait, keeping the conversation. Once a request was sent, the call may have been billed, so it is never
        sent again: any failure after that stops the run, and what arrived of it is counted and kept in the record."""
        sent_fails = 0
        while True:
            try:
                r = rehearsal_call(self.canned, self.messages) if self.canned is not None else api_call(self.reviewer, self.messages, tool_choice)
            except NotSent as e:
                if sent_fails == len(self.waits): raise Failed(f"the request did not reach the API in {sent_fails + 1} attempts: {e}")
                self.retries += 1
                self.write_log({"retry": self.retries, "why": str(e)})
                time.sleep(self.waits[sent_fails]); sent_fails += 1
                continue
            except StreamCut as e:
                # Everything that arrived (text, tool calls with their ids, reasoning, cost and identifier) is counted and
                # kept in the record (cut_replies), marked as cut, so a finding in it is never lost.
                p = e.reply
                usage, cost = self.count(p)
                if p["finish"] == "length": self.length_cut = True
                if cost is None: self.cost_unknown = True
                self.cut_replies.append({"turn": turn, "gen": p["gen"], "why": e.why, "cost": cost, "finish": p["finish"], "text": p["text"],
                                         "tool_calls": [{"id": c["id"], "name": c["name"], "args": c["args"]} for c in p["calls"]],
                                         "reasoning": p["reasoning"]})
                self.write_log({"turn": turn, "gen": p["gen"], "served": p["served"], "provider": p["provider"], "cut": e.why,
                                "usage": usage, "text_chars": len(p["text"]), "calls": len(p["calls"])})
                raise Failed(f"the call failed after its request was sent ({e.why}); "
                             + (f"its cost was US$ {cost}" if cost is not None else
                                f"its cost is unknown: generation {p['gen'] or '(no identifier)'} is on the API account's activity page"))
            self.account(r, turn, tool_choice, note="empty reply" if empty(r) else None)
            return r

    def answer_calls(self, r, refuse=False):
        # The reply is kept before anything else, so a finding in its text is never lost, also when the run stops here.
        self.keep(r, final=len(r["calls"]) > MAX_CALLS)
        if len(r["calls"]) > MAX_CALLS:
            # The answer to every call goes back to the provider; past this many, even short refusals would pass the round's limit.
            raise Failed(f"a reply asked for {len(r['calls'])} tool calls at once, more than the {MAX_CALLS} a reply may hold")
        wrap = (lambda x: json.dumps({"output": x}, ensure_ascii=False)) if self.reviewer["model"].startswith("google/") else (lambda x: x)
        # Room is kept for a refusal of each call still to come, so the round never passes its limit; at most MAX_CALLS
        # calls a reply, so those refusals always fit. Once a result did not fit, the round is full: the calls
        # after it are refused before they run.
        refusal = len(wrap(OVER_ROUND))
        used, sizes, over = 0, [], False
        for i, c in enumerate(r["calls"]):
            room = MAX_ROUND_CHARS - refusal * (len(r["calls"]) - i - 1)
            if refuse: result = REFUSED
            elif over or used >= room: result = OVER_ROUND
            elif c["name"] not in ("read_file", "search", "list_dir"): result = f"error: unknown tool {c['name']}"
            else:
                try:
                    args = json.loads(c["args"] or "{}")
                    if not isinstance(args, dict): raise ValueError("the arguments are not an object")
                    result = getattr(self.tools, c["name"])(**args)
                except Exception as e:
                    result = f"error: {e}"
            # The Google route passes only the first JSON object found in a tool result's text (measured 07/12/2026: a test
            # output holding "{...}" reached Gemini 4 Neon as that object alone). Wrapped in an object of its own, the
            # whole text reaches it. The other route gets the text as it is, as measured.
            content = wrap(result)
            # The round's limit counts what is sent, and is checked before a result is added, never after.
            if result not in (REFUSED, OVER_ROUND) and used + len(content) > room: result = OVER_ROUND; content = wrap(result); over = True
            used += len(content); sizes.append((c["name"], len(content)))
            self.messages.append({"role": "tool", "tool_call_id": c["id"], "content": content})
        self.write_log({"results": sizes})

    def conclude(self, r):
        self.keep(r, final=True)

    def review(self, request, notice):
        """Runs the conversation and returns how it ended: "natural", "budget" or "turns". The answer, the turns and the
        forced conclusion stay on the Run, so the record has them also when the run fails."""
        self.messages.append({"role": "user", "content": request})
        empties = 0
        for turn in range(1, self.turns + 1):
            self.turn = turn
            by_budget, by_turns = self.total["cost"] >= 0.85 * self.budget, turn == self.turns
            last = by_budget or by_turns
            if last: self.messages.append({"role": "user", "content": notice})
            # The concluding turn is sent like the others (same tools, no tool_choice), so the provider's cached prefix
            # still matches. Only if the reviewer calls a tool anyway are its calls refused and one more turn sent with
            # tool_choice "none", which may pass both limits (RA (c)).
            r = self.call(turn)
            if empty(r):
                # An empty reply brings nothing. Every call is a turn, so the same request goes again only as the next
                # turn, inside both limits; never after a reply cut for length, which the same request would only repeat.
                # An empty reply is asked again only when it ended as a whole reply (stop): one cut by the length, a filter
                # or an error would only be repeated, and paid for again.
                # A reply that stops the run is kept in the record, so its reasoning, if it brought any, is never lost.
                if r["finish"] != "stop":
                    self.keep(r); raise Failed(f"an empty reply that ended with {r['finish']}, never asked again")
                empties += 1
                if last or empties == 3:
                    self.keep(r); raise Failed(f"an empty reply ({empties} in a row, on turn {turn} of {self.turns}; finish={r['finish']})")
                self.retries += 1
                self.write_log({"retry": self.retries, "why": "empty reply"})
                continue
            empties = 0
            if last and r["calls"]:
                self.forced = True
                self.answer_calls(r, refuse=True)
                self.turn = turn + 1
                r = self.call(turn + 1, "none")
                if r["calls"]:
                    # The provider did not keep to tool_choice "none": the reply is kept whole, and the run is a failed one.
                    self.keep(r, final=True)
                    raise Failed("the forced conclusion called a tool again")
                if empty(r):
                    self.keep(r); raise Failed("the forced conclusion was empty")
            if last:
                self.conclude(r); return "budget" if by_budget else "turns"
            if not r["calls"]:
                # A reply without tool calls is the answer, whatever its form: it is never replaced by a later one. One out
                # of the asked form does not count (closing), and keeps its findings.
                self.conclude(r); return "natural"
            self.answer_calls(r)
        return "turns"


def closing(text):
    """The three closing lines: (format, verdict, findings, preexisting). They must be the text's last three lines, one
    after the other, exactly as asked, with nothing after them but one line break, or the format is "bad". The format
    is "ok" only when the verdict is the one of item 1 ("1. Veredito: ...") and agrees with the count of findings
    (CHANGES with at least 1, READY and CONFERIR with 0); otherwise it is "incoherent"."""
    tail = (text[:-1] if text.endswith("\n") else text).split("\n")[-3:]
    m = [re.fullmatch(p, l) for p, l in zip(CLOSING, tail)] if len(tail) == 3 else [None]
    if not all(m): return "bad", None, None, None
    verdict, found = m[0].group(1), int(m[1].group(1))
    said = re.search(r"(?im)^\W*1\.\W*veredito\W*(READY|CHANGES|CONFERIR)\b", text)
    agree = said is not None and said.group(1).upper() == verdict and (verdict == "CHANGES") == (found >= 1)
    return ("ok" if agree else "incoherent"), verdict, found, int(m[2].group(1))


def may_count(ended, fmt, verdict, rehearsal, finishes):
    """Whether the run may count as the reviewer's complete review (RA (c)), as far as the program can tell: a real run
    that ended by itself, with no reply cut by the token limit, every reply ended as a whole reply does ("tool_calls", and
    "stop" for the answer: none cut by a content filter or an error, the answer's included), its closing lines in the
    asked form and READY or CHANGES.
    A CHANGES whose text says something the diff touches was left unchecked does not count either; that is read in the
    text by whoever enqueues, not decided here. A run that does not count still keeps its findings."""
    whole = bool(finishes) and finishes[-1] == "stop" and all(f in ("stop", "tool_calls") for f in finishes)
    return not rehearsal and ended == "natural" and whole and fmt == "ok" and verdict in ("READY", "CHANGES")


def main(argv=None):
    ap = argparse.ArgumentParser(description="One complete outside review by API, read-only (AGENTS.md, RA (c)).")
    ap.add_argument("repo"); ap.add_argument("pr", type=int); ap.add_argument("head"); ap.add_argument("base")
    ap.add_argument("reviewer", choices=sorted(REVIEWERS)); ap.add_argument("out")
    ap.add_argument("--budget", type=float); ap.add_argument("--turns", type=int, default=DEFAULT_TURNS)
    ap.add_argument("--rehearsal")
    args = ap.parse_args(argv)
    reviewer = REVIEWERS[args.reviewer]
    if args.budget is None: args.budget = reviewer["budget"]
    if not (math.isfinite(args.budget) and args.budget > 0 and args.turns >= 2):
        raise SystemExit("the budget must be a finite number above 0 and the turns at least 2")
    for name in ("head", "base"):
        if not SHA.fullmatch(getattr(args, name)): raise SystemExit(f"{name} must be a full 40-character commit ID")
        git(args.repo, "cat-file", "-e", getattr(args, name) + "^{commit}")
    if os.path.lexists(args.out): raise SystemExit(f"{args.out} already exists: every run gets a folder of its own")
    # A rehearsal is decided by the option, never by the file's content: a file that is not a JSON list stops here,
    # before anything is sent, so a rehearsal never becomes a real call.
    rehearsal = args.rehearsal is not None
    canned = json.load(open(args.rehearsal, encoding="utf-8")) if rehearsal else None
    if rehearsal and not isinstance(canned, list): raise SystemExit("the rehearsal file must hold a JSON list of replies")
    urllib.request.install_opener(urllib.request.build_opener(NoRedirect))
    os.makedirs(args.out)
    root = os.path.join(args.out, "trees")
    make_trees(args.repo, args.head, args.base, root)
    diff = make_diff(args.repo, args.base, args.head)
    if not diff.strip(): raise SystemExit("the diff is empty")
    request, notice = make_request(diff, args.pr, args.head, args.base, args.turns), limit_notice()
    run = Run(args, reviewer, root, args.out, canned)
    ended, failure, start = "failed", None, time.time()
    try:
        ended = run.review(request, notice)
    except Failed as e:
        failure = str(e)
    except BaseException as e:   # an interruption still leaves the record of what was paid for
        failure = f"interrupted: {type(e).__name__}"
        raise
    finally:
        run.log.close()
        # A reply cut by the token limit, the last one or one with tool calls, makes the run a cut run.
        if ended != "failed" and run.length_cut: ended = "tokens"
        # The program's hash is the one read when it started; a file changed during the run makes the run not count.
        try: changed = sha256(open(os.path.abspath(__file__), "rb").read()) != PROGRAM_SHA256
        except OSError: changed = True   # a program file that can no longer be read is not the one that started
        if changed:
            ended = "failed"
            if failure is None: failure = "the program file changed during the run"
        fmt, verdict, found, pre = closing(run.final) if run.final else ("none", None, None, None)
        # An answer holding a lone surrogate is not valid UTF-8 as written: kept as it came, it never counts.
        if any(0xD800 <= ord(c) <= 0xDFFF for c in run.final): fmt = "not-utf8"
        # The JSON files escape every non-ASCII character, so a lone surrogate never stops them from being written, and
        # answer.md keeps it as the bytes sha256 hashes.
        json.dump(run.messages, open(os.path.join(args.out, "messages.json"), "w", encoding="utf-8"))
        open(os.path.join(args.out, "answer.md"), "w", encoding="utf-8", errors="surrogatepass").write(run.final)
        record = {"pr": args.pr, "head": args.head, "base": args.base, "reviewer": reviewer["name"], "model": reviewer["model"],
                  "provider_request": reviewer["provider"], "served_models": sorted(run.served), "providers": sorted(run.providers),
                  "effort": EFFORT, "max_tokens": MAX_TOKENS, "budget": args.budget, "max_turns": args.turns, "turns": run.turn,
                  "api_calls": run.api_calls, "ended": ended, "failure": failure, "finish": run.finish, "length_cut": run.length_cut,
                  "forced_conclusion": run.forced, "retries": run.retries, "secs": int(time.time() - start),
                  "format": fmt, "verdict": verdict, "findings": found, "preexisting": pre,
                  "may_count": may_count(ended, fmt, verdict, rehearsal, run.finishes), "finishes": run.finishes,
                  "answer_sha256": sha256(run.final) if run.final else None, "request_sha256": sha256(request),
                  "program_sha256": PROGRAM_SHA256, "program_changed": changed,
                  "rehearsal": rehearsal, "generations": run.generations, "cost_known": not run.cost_unknown,
                  "cut_replies": run.cut_replies, **run.total}
        json.dump(record, open(os.path.join(args.out, "run.json"), "w", encoding="utf-8"), indent=1, allow_nan=False)
    print(json.dumps({k: record[k] for k in ("pr", "reviewer", "turns", "ended", "format", "verdict", "findings", "may_count", "cost")}, ensure_ascii=False))
    return 0 if failure is None else 1


if __name__ == "__main__":
    # The bytes are read once, hashed and compiled from that same copy, and main() runs from it.
    source = open(os.path.abspath(__file__), "rb").read()
    space = {"__name__": "review_program", "__file__": __file__, "PROGRAM_BYTES": source}
    exec(compile(source, os.path.abspath(__file__), "exec"), space)
    sys.exit(space["main"]())
