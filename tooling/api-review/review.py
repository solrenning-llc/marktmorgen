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
import argparse, hashlib, http.client, json, math, os, re, subprocess, sys, time, urllib.error, urllib.request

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
MAX_ROUND_CHARS = 150_000    # all the results of one round
MAX_LINE_CHARS = 1_500       # one matching line of a search
WAITS = [15, 45, 90, 150, 240, 300, 300, 300]
NUDGE = ("Sua resposta não trouxe chamada de ferramenta nem a resposta final. Continue: use as ferramentas ou escreva a "
         "resposta final no formato pedido, terminando pelas três linhas.")
REFUSED = "error: the reading limit of this review was reached; write the final answer now, without calling tools."
OVER_ROUND = "error: this round's reading limit was reached; ask for this again in the next round."
CLOSING = (r"VEREDITO: (READY|CHANGES|CONFERIR)", r"ACHADOS: (\d+)", r"PREEXISTENTES: (\d+)")
SHA = re.compile(r"[0-9a-f]{40}")


class Failed(Exception):
    """Ends the run without an answer; the record still says why."""


class Permanent(Exception):
    """An API error that the same request would only repeat."""


class StreamCut(Exception):
    """A stream that stopped after it began: the reply received so far, why, and whether the error is one that the same
    request would only repeat."""

    def __init__(self, reply, why, permanent=False):
        super().__init__(why)
        self.reply, self.why, self.permanent = reply, why, permanent


def received(r):
    """Whether any part of a reply arrived (text, a tool call or reasoning): then it may have been billed."""
    return bool(r["text"].strip() or r["calls"] or r["reasoning"])


def cost_of(usage):
    """The reply's cost in US dollars, or None when the usage gives no finite, non-negative number."""
    c = usage.get("cost") if isinstance(usage, dict) else None
    if isinstance(c, bool) or not isinstance(c, (int, float)) or not math.isfinite(c) or c < 0: return None
    return float(c)


def sha256(data):
    return hashlib.sha256(data if isinstance(data, bytes) else data.encode()).hexdigest()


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
        p = os.path.realpath(os.path.join(self.root, str(path)))
        rel = os.path.relpath(p, self.root).replace(os.sep, "/")
        # A path that leaves the folder (resolved links included) starts with "..", so it is refused here too.
        if rel.split("/")[0] not in TREES: raise ValueError("paths start with head/ or base/, inside this folder")
        if ".git" in rel.split("/") or "node_modules" in rel.split("/"): raise ValueError("path not allowed")
        return p

    def read_file(self, path, start_line=1, end_line=None, from_char=0):
        p = self.inside(path)
        if os.path.isdir(p): return f"error: {path} is a directory; use list_dir"
        lines = open(p, encoding="utf-8", errors="replace").read().split("\n")
        s = max(1, int(start_line or 1))
        e = min(len(lines), int(end_line) if end_line else s + 399)
        if e < s: return f"{path} has {len(lines)} lines; lines {s}-{e} is an empty range"
        out, used, last = [], 0, s - 1
        for i in range(s, e + 1):
            row = f"{i}\t{lines[i - 1]}"
            if out and used + len(row) + 1 > MAX_TOOL_CHARS: break
            if len(row) > MAX_TOOL_CHARS:
                # A line longer than one result is returned alone, in pieces: from_char is its first character to return.
                text, f0 = lines[i - 1], min(max(0, int(from_char or 0)), len(lines[i - 1]))
                piece = text[f0:f0 + MAX_TOOL_CHARS]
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
        probe = fixed if (fixed.endswith("/") or os.path.exists(os.path.join(self.root, fixed))) else os.path.dirname(fixed)
        if not os.path.exists(os.path.join(self.root, probe)): return f"error: nothing exists at {probe} (check the path with list_dir)"
        # git grep --no-index does not follow symbolic links, so a link in the repository never leads the search outside.
        r = subprocess.run(["git", "grep", "--no-index", "-n", "-I", "-P", "--max-count=50", "-e", pattern, "--", glob],
                           cwd=self.root, capture_output=True, text=True, timeout=120, errors="replace")
        if r.returncode not in (0, 1) or (not r.stdout and r.stderr.strip()): return "error: " + r.stderr.strip()[:400]
        if not r.stdout: return "(no matches)"
        rows = r.stdout.rstrip("\n").split("\n")
        out, used = [], 0
        for row in rows:
            if len(row) > MAX_LINE_CHARS: row = row[:MAX_LINE_CHARS] + " [long line cut: read_file shows it whole]"
            if used + len(row) + 1 > MAX_TOOL_CHARS - 12_000: break
            out.append(row); used += len(row) + 1
        if len(out) == len(rows): return "\n".join(out)
        rest = {}
        for row in rows[len(out):]:
            f = row.split(":", 1)[0]; rest[f] = rest.get(f, 0) + 1
        tail, used2 = [], 0
        for f, c in rest.items():
            item = f"{f} ({c})"
            if used2 + len(item) + 2 > 10_000: tail.append(f"... and {len(rest) - len(tail)} more files"); break
            tail.append(item); used2 += len(item) + 2
        return ("\n".join(out) + f"\n[cut at the size limit: {len(out)} of {len(rows)} matching lines shown. Matching lines not shown, "
                "by file (count): " + ", ".join(tail) + ". Narrow the pattern or the path_glob to see them.]")

    def list_dir(self, path="head", contains="", start=1):
        p = self.inside(path or "head")
        if not os.path.isdir(p): return f"error: {path} is not a directory"
        names = sorted(n + ("/" if os.path.isdir(os.path.join(p, n)) else "") for n in os.listdir(p) if n not in (".git", "node_modules"))
        if contains: names = [n for n in names if str(contains).lower() in n.lower()]
        s = max(1, int(start or 1)); page = names[s - 1:s - 1 + 800]
        head = f"{path}: entries {s}-{s - 1 + len(page)} of {len(names)}" + (f" whose name contains '{contains}'" if contains else "")
        more = "" if s - 1 + len(page) >= len(names) else f"\n[more entries: call again with start={s + len(page)}, or pass contains to filter by name]"
        return head + "\n" + "\n".join(page) + more


DECLS = [
    {"name": "read_file", "description": "Read lines of a file (numbered). The path starts with head/ (the PR's code) or base/ (the code before the PR). Without end_line, 400 lines from start_line are returned. A result is cut at 60,000 characters, on a line boundary, and then says from which line to continue. A single line longer than that is returned alone, in pieces: from_char is the first character of the line to return.",
     "parameters": {"type": "object", "properties": {"path": {"type": "string"}, "start_line": {"type": "integer"}, "end_line": {"type": "integer"}, "from_char": {"type": "integer"}}, "required": ["path"]}},
    {"name": "search", "description": "Search file contents with a Perl-compatible regular expression (git grep -P; case-sensitive unless the pattern starts with (?i)). By default only head/ is searched. path_glob limits the search and must start with head/ or base/, e.g. 'head/lib/*.ts' or 'base/'. At most 50 matches per file. A long result is cut and then lists the files whose matches were not shown.",
     "parameters": {"type": "object", "properties": {"pattern": {"type": "string"}, "path_glob": {"type": "string"}}, "required": ["pattern"]}},
    {"name": "list_dir", "description": "List a directory, 800 entries at a time. The path starts with head/ or base/. contains keeps only the names that contain that text (useful in large folders such as head/tests); start is the number of the first entry to return.",
     "parameters": {"type": "object", "properties": {"path": {"type": "string"}, "contains": {"type": "string"}, "start": {"type": "integer"}}, "required": ["path"]}},
]


def api_call(reviewer, messages, tool_choice=None):
    """One streamed call. Returns the text, the tool calls, the usage (with the cost), who served it and how it ended."""
    body = {"model": reviewer["model"], "messages": messages, "stream": True, "provider": reviewer["provider"],
            "usage": {"include": True}, "reasoning": {"effort": EFFORT}, "max_tokens": MAX_TOKENS,
            "tools": [{"type": "function", "function": d} for d in DECLS]}
    if tool_choice: body["tool_choice"] = tool_choice
    req = urllib.request.Request(URL, data=json.dumps(body).encode(), headers=AUTH)
    r = {"text": "", "calls": [], "usage": {}, "served": None, "provider": None, "gen": None, "reasoning": [], "finish": None, "odd": None}
    slots, order, active, blocks, current, done = {}, [], {}, [], {}, False

    def finish_reply():
        r["calls"] = [slots[k] for k in order]; r["reasoning"] = blocks
        return r

    resp = urllib.request.urlopen(req, timeout=1800)   # a refusal (HTTPError) comes here, before anything is received
    try:
        with resp:
            for raw in resp:
                line = raw.decode("utf-8", "replace").strip()
                if not line or line.startswith(":"): continue
                if line == "data: [DONE]": done = True; continue
                if not line.startswith("data:"):
                    r["odd"] = r["odd"] or line[:300]; continue
                d = json.loads(line[5:])
                if "error" in d:
                    err = d["error"]; code = err.get("code") if isinstance(err, dict) else None
                    msg = f"API error in stream: {json.dumps(err)[:400]}"
                    permanent = isinstance(code, int) and 400 <= code < 500 and code not in (408, 429)
                    # Once part of the reply, its identifier or its cost arrived, the call may have been billed: it is a
                    # cut stream, so what arrived is counted and kept.
                    if received(finish_reply()) or r["gen"] or cost_of(r["usage"]) is not None: raise StreamCut(r, msg, permanent)
                    if permanent: raise Permanent(msg)
                    raise RuntimeError(msg)
                r["served"] = d.get("model") or r["served"]; r["provider"] = d.get("provider") or r["provider"]; r["gen"] = d.get("id") or r["gen"]
                r["usage"] = d.get("usage") or r["usage"]
                for ch in d.get("choices", []):
                    r["finish"] = ch.get("finish_reason") or r["finish"]
                    delta = ch.get("delta", {})
                    r["text"] += delta.get("content") or ""
                    # The turn's reasoning blocks arrive in pieces; they go back unchanged with the turn's tool calls.
                    # Pieces of one block share its index; a piece of another type or id under the same index starts a
                    # new block, so two blocks are never merged.
                    for rd in delta.get("reasoning_details") or []:
                        idx = 0 if rd.get("index") is None else rd["index"]
                        blk = blocks[current[idx]] if idx in current else None
                        if blk is None or any(rd.get(k) is not None and blk.get(k) is not None and rd[k] != blk[k] for k in ("type", "id")):
                            blocks.append({}); current[idx] = len(blocks) - 1; blk = blocks[-1]
                        for k, v in rd.items():
                            if k in ("text", "summary", "data") and isinstance(v, str): blk[k] = blk.get(k, "") + v
                            elif v is not None or k not in blk: blk[k] = v
                    # A tool call arrives in pieces too. Pieces of one call share its index; a piece that brings another
                    # id under the same index starts a new call, which takes over that index for the pieces that follow.
                    for tc in delta.get("tool_calls") or []:
                        idx, tid = tc.get("index"), tc.get("id")
                        if idx is None: key = order[-1] if (order and not tid) else ("noindex", len(order))
                        else:
                            key = active.get(idx)
                            if key is None or (tid and slots[key]["id"] and tid != slots[key]["id"]): key = (idx, len(order))
                            active[idx] = key
                        if key not in slots: slots[key] = {"id": "", "name": "", "args": ""}; order.append(key)
                        slot = slots[key]
                        slot["id"] = tid or slot["id"]
                        fn = tc.get("function") or {}
                        slot["name"] = fn.get("name") or slot["name"]
                        slot["args"] += fn.get("arguments") or ""
    except (StreamCut, Permanent, RuntimeError):
        raise
    except (OSError, http.client.HTTPException, ValueError) as e:
        raise StreamCut(finish_reply(), f"{type(e).__name__}: {str(e)[:200]}")
    # A stream that ends without [DONE] and without its finish and usage was cut: the reply may be partial.
    if not done and not (r["finish"] and r["usage"]): raise StreamCut(finish_reply(), "the stream ended before [DONE]")
    return finish_reply()


def rehearsal_call(canned, messages):
    """The next canned reply: no network and no cost. "cost" is passed as written (a missing one is 0); "no_cost" leaves
    it out; "raise" fails the call before anything arrives; "cut" stops the stream after the reply's parts arrived."""
    if not canned: raise Failed("the canned replies ran out")
    f = canned.pop(0)
    if "raise" in f: raise RuntimeError(f["raise"])
    r = {"text": f.get("text", ""), "usage": {"prompt_tokens": f.get("prompt_tokens", 0), "completion_tokens": f.get("completion_tokens", 0),
                                               **({} if f.get("no_cost") else {"cost": f.get("cost", 0)})},
         "calls": [{"id": f"call_{len(messages)}_{i}", "name": c["name"], "args": json.dumps(c.get("args", {}))} for i, c in enumerate(f.get("calls", []))],
         "served": f.get("served", "rehearsal"), "provider": f.get("provider", "rehearsal"), "gen": f.get("gen"), "reasoning": [],
         "finish": f.get("finish", "stop"), "odd": None}
    if f.get("cut"): raise StreamCut(r, f.get("why", "the stream ended before [DONE]"), bool(f.get("permanent")))
    return r


class Run:
    def __init__(self, args, reviewer, root, out, canned):
        self.reviewer, self.out, self.canned = reviewer, out, canned
        self.tools = Tools(root)
        self.budget, self.turns = args.budget, args.turns
        self.total = {"prompt_tokens": 0, "completion_tokens": 0, "cost": 0.0}
        self.generations, self.retries, self.messages, self.served, self.providers = [], 0, [], set(), set()
        self.turn, self.nudges, self.forced, self.api_calls = 0, 0, False, 0
        self.final, self.finish, self.length_cut, self.cost_unknown, self.cut_replies = "", None, False, False, []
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
        if r["finish"] == "length": self.length_cut = True
        self.write_log({"turn": turn, "gen": r["gen"], "served": r["served"], "provider": r["provider"], "usage": usage,
                        "finish": r["finish"], "tool_choice": tool_choice, "note": note,
                        "calls": [(c["name"], c["args"][:300]) for c in r["calls"]], "text_chars": len(r["text"])})
        if cost is None:
            self.cost_unknown = True
            if received(r):
                self.messages.append({"role": "assistant", "content": r["text"] or None,
                                      **({"tool_calls": [{"id": c["id"], "type": "function", "function": {"name": c["name"], "arguments": c["args"]}} for c in r["calls"]]} if r["calls"] else {})})
                self.final, self.finish = r["text"], r["finish"]
            raise Failed("a reply's usage has no valid cost: the spending cap cannot be applied")

    def call(self, turn, tool_choice=None):
        """A refused or dropped request (408, 429, 5xx, a connection that fails before the reply begins, a stream cut
        whose cost arrived) is tried again after a wait, keeping the conversation, while the spending stays under 85% of
        the cap. A stream cut after part of the reply arrived, with no cost, stops the run: its cost is unknown. An error
        that will not change stops the run. An empty reply is counted and tried again twice at most, never when it ended
        for length, which the same request would only repeat."""
        last, empties = None, 0
        for attempt in range(len(self.waits) + 1):
            try:
                r = rehearsal_call(self.canned, self.messages) if self.canned is not None else api_call(self.reviewer, self.messages, tool_choice)
                if r["text"].strip() or r["calls"]:
                    self.account(r, turn, tool_choice); return r
                self.account(r, turn, tool_choice, note="empty reply")
                empties += 1; last = f"empty reply (finish={r['finish']}, first odd line={r['odd']})"
                if r["finish"] == "length": raise Failed("the reply ended for length with no text and no tool call")
                if empties > 2: raise Failed(f"three empty replies: {last}")
            except StreamCut as e:
                # What a cut call brought is counted and kept in the record (cut_replies), marked as incomplete, also
                # when the call is tried again: a finding in it is never lost.
                p = e.reply
                usage, cost = self.count(p) if (received(p) or p["gen"] or cost_of(p["usage"]) is not None) else ({}, None)
                self.cut_replies.append({"turn": turn, "gen": p["gen"], "why": e.why, "cost": cost, "finish": p["finish"],
                                         "text": p["text"], "tool_calls": [{"name": c["name"], "args": c["args"]} for c in p["calls"]]})
                self.write_log({"turn": turn, "gen": p["gen"], "served": p["served"], "provider": p["provider"], "cut": e.why,
                                "usage": usage, "text_chars": len(p["text"]), "calls": len(p["calls"])})
                if cost is None and received(p):
                    self.cost_unknown = True
                    raise Failed(f"the stream was cut after part of the reply arrived ({e.why}); its cost is unknown: generation "
                                 f"{p['gen'] or '(no identifier)'} is on the API account's activity page")
                if e.permanent: raise Failed(e.why)
                last = f"stream cut: {e.why}"
            except Permanent as e:
                raise Failed(str(e))
            except urllib.error.HTTPError as e:
                detail = e.read()[:600].decode("utf-8", "replace")
                if e.code not in (408, 429) and e.code < 500: raise Failed(f"HTTP {e.code}: {detail}")
                last = f"HTTP {e.code}: {detail[:200]}"
            except (OSError, RuntimeError, http.client.HTTPException, ValueError) as e:
                last = f"{type(e).__name__}: {str(e)[:200]}"
            if self.total["cost"] >= 0.85 * self.budget:
                raise Failed(f"the spending limit was reached before a call could be tried again; the last failure: {last}")
            self.retries += 1
            self.write_log({"retry": attempt + 1, "why": last})
            if attempt < len(self.waits): time.sleep(self.waits[attempt])
        raise Failed(f"{len(self.waits) + 1} attempts failed: {last}")

    def answer_calls(self, r, refuse=False):
        self.messages.append({"role": "assistant", "content": r["text"] or None,
                              **({"reasoning_details": r["reasoning"]} if r["reasoning"] else {}),
                              "tool_calls": [{"id": c["id"], "type": "function", "function": {"name": c["name"], "arguments": c["args"]}} for c in r["calls"]]})
        used, sizes = 0, []
        for c in r["calls"]:
            if refuse: result = REFUSED
            elif used >= MAX_ROUND_CHARS: result = OVER_ROUND
            elif c["name"] not in ("read_file", "search", "list_dir"): result = f"error: unknown tool {c['name']}"
            else:
                try:
                    args = json.loads(c["args"] or "{}")
                    if not isinstance(args, dict): raise ValueError("the arguments are not an object")
                    result = getattr(self.tools, c["name"])(**args)
                except Exception as e:
                    result = f"error: {e}"
            used += len(result); sizes.append((c["name"], len(result)))
            # The Google route passes only the first JSON object found in a tool result's text (measured 07/12/2026: a test
            # output holding "{...}" reached Gemini 4 Neon as that object alone). Wrapped in an object of its own, the
            # whole text reaches it. The other route gets the text as it is, as measured.
            content = json.dumps({"output": result}, ensure_ascii=False) if self.reviewer["model"].startswith("google/") else result
            self.messages.append({"role": "tool", "tool_call_id": c["id"], "content": content})
        self.write_log({"results": sizes})

    def conclude(self, r):
        self.final, self.finish = r["text"], r["finish"]
        self.messages.append({"role": "assistant", "content": r["text"]})

    def review(self, request, notice):
        """Runs the conversation and returns how it ended: "natural", "budget" or "turns". The answer, the turns, the
        nudges and the forced conclusion stay on the Run, so the record has them also when the run fails."""
        self.messages.append({"role": "user", "content": request})
        for turn in range(1, self.turns + 1):
            self.turn = turn
            by_budget, by_turns = self.total["cost"] >= 0.85 * self.budget, turn == self.turns
            last = by_budget or by_turns
            if last: self.messages.append({"role": "user", "content": notice})
            # The concluding turn is sent like the others (same tools, no tool_choice), so the provider's cached prefix
            # still matches. Only if the reviewer calls a tool anyway are its calls refused and one more turn sent with
            # tool_choice "none", which may pass both limits (RA (c)).
            r = self.call(turn)
            if last and r["calls"]:
                self.forced = True
                self.answer_calls(r, refuse=True)
                self.turn = turn + 1
                r = self.call(turn + 1, "none")
            if last:
                self.conclude(r); return "budget" if by_budget else "turns"
            if not r["calls"]:
                # A reply cut by the token limit is never nudged: it ends the run as a cut run.
                if r["finish"] != "length" and not re.search(r"(?m)^\s*VEREDITO:", r["text"]) and self.nudges < 2:
                    self.messages.append({"role": "assistant", "content": r["text"]})
                    # When the next turn is the last, its limit notice is the only message that follows.
                    if not (self.total["cost"] >= 0.85 * self.budget or turn + 1 == self.turns):
                        self.nudges += 1
                        self.messages.append({"role": "user", "content": NUDGE})
                    continue
                self.conclude(r); return "natural"
            self.answer_calls(r)
        return "turns"


def closing(text):
    """The three closing lines: (format, verdict, findings, preexisting). The format is "ok" only when the verdict and the
    count of findings agree (CHANGES with at least 1, READY and CONFERIR with 0)."""
    tail = [l for l in text.strip().split("\n") if l.strip()][-3:]
    m = [re.fullmatch(p, l.strip()) for p, l in zip(CLOSING, tail)] if len(tail) == 3 else [None]
    if not all(m): return "bad", None, None, None
    verdict, found = m[0].group(1), int(m[1].group(1))
    return ("ok" if (verdict == "CHANGES") == (found >= 1) else "incoherent"), verdict, found, int(m[2].group(1))


def may_count(ended, fmt, verdict, rehearsal):
    """Whether the run may count as the reviewer's complete review (RA (c)), as far as the program can tell: a real run
    that ended by itself, with no reply cut by the token limit, its closing lines in the asked form and READY or CHANGES.
    A CHANGES whose text says something the diff touches was left unchecked does not count either; that is read in the
    text by whoever enqueues, not decided here. A run that does not count still keeps its findings."""
    return not rehearsal and ended == "natural" and fmt == "ok" and verdict in ("READY", "CHANGES")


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
    canned = json.load(open(args.rehearsal, encoding="utf-8")) if args.rehearsal else None
    os.makedirs(args.out)
    root = os.path.join(args.out, "trees")
    make_trees(args.repo, args.head, args.base, root)
    diff = git(args.repo, "diff", "--no-ext-diff", "--no-textconv", args.base, args.head)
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
        fmt, verdict, found, pre = closing(run.final) if run.final else ("none", None, None, None)
        json.dump(run.messages, open(os.path.join(args.out, "messages.json"), "w", encoding="utf-8"), ensure_ascii=False)
        open(os.path.join(args.out, "answer.md"), "w", encoding="utf-8").write(run.final)
        record = {"pr": args.pr, "head": args.head, "base": args.base, "reviewer": reviewer["name"], "model": reviewer["model"],
                  "provider_request": reviewer["provider"], "served_models": sorted(run.served), "providers": sorted(run.providers),
                  "effort": EFFORT, "max_tokens": MAX_TOKENS, "budget": args.budget, "max_turns": args.turns, "turns": run.turn,
                  "api_calls": run.api_calls, "ended": ended, "failure": failure, "finish": run.finish, "length_cut": run.length_cut,
                  "forced_conclusion": run.forced, "nudges": run.nudges, "retries": run.retries, "secs": int(time.time() - start),
                  "format": fmt, "verdict": verdict, "findings": found, "preexisting": pre,
                  "may_count": may_count(ended, fmt, verdict, canned is not None),
                  "answer_sha256": sha256(run.final) if run.final else None, "request_sha256": sha256(request),
                  "program_sha256": sha256(open(os.path.abspath(__file__), "rb").read()),
                  "rehearsal": canned is not None, "generations": run.generations, "cost_known": not run.cost_unknown,
                  "cut_replies": run.cut_replies, **run.total}
        json.dump(record, open(os.path.join(args.out, "run.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1, allow_nan=False)
    print(json.dumps({k: record[k] for k in ("pr", "reviewer", "turns", "ended", "format", "verdict", "findings", "may_count", "cost")}, ensure_ascii=False))
    return 0 if failure is None else 1


if __name__ == "__main__":
    sys.exit(main())
