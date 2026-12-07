#!/usr/bin/env python3
"""The complete review of one PR head by one outside reviewer, called through the OpenRouter API (AGENTS.md, rule RA (c)).

Usage:
  python3 -I tooling/api-review/review.py <repo> <pr> <head> <base> <terra|gemini> <out dir> [--budget USD] [--turns N]
                                          [--rehearsal FILE]

<repo> is a git clone that holds both commits; <head> and <base> are full 40-character commit IDs (base = the merge base
of the PR's head with its base branch). <out dir> must not exist: the program creates it and writes there
  trees/head, trees/base   the two read-only copies the reviewer reads (from git archive: no .git, no history),
  answer.md                the reviewer's final text,
  messages.json            the whole conversation, log.jsonl one line per API call,
  run.json                 the run record that RA (c) publishes (written for every run, also one that failed).
--rehearsal FILE replays canned replies (a JSON list) instead of calling the API: no network, no cost.

This is the read-only review of RA (c), without tests and without the conference: those come in later PRs. The request
and the limit notice are read from docs/ in the same checkout as this program, so the texts fixed by
tests/agents-ra-section.test.ts are the ones sent. README.md lists what this program guarantees and what it does not.
"""
import argparse, hashlib, http.client, json, os, re, subprocess, sys, time, urllib.error, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
DOCS = os.path.join(os.path.dirname(os.path.dirname(HERE)), "docs")
REQUEST_DOC = os.path.join(DOCS, "outside-review-api-full-request.md")
NOTICES_DOC = os.path.join(DOCS, "outside-review-api-limit-notices.md")
URL = "https://openrouter.ai/api/v1/chat/completions"
# The key is added by the network the program runs in: the program only ever sends this placeholder (RA (d)).
AUTH = {"Authorization": "Bearer placeholder", "Content-Type": "application/json"}
# The reviewers of RA (b) that are measured for this review, with the settings of the measurement. "flex" first and no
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
    """head/ and base/ from git archive: the committed files only, no .git and no history."""
    for name, commit in (("head", head), ("base", base)):
        dest = os.path.join(root, name)
        os.makedirs(dest)
        tar = git(repo, "archive", "--format=tar", commit, data=True)
        subprocess.run(["tar", "-x", "--no-same-owner", "-C", dest], input=tar, check=True)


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

    def read_file(self, path, start_line=1, end_line=None):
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
            if len(row) > MAX_TOOL_CHARS: row = row[:MAX_TOOL_CHARS] + " [long line cut at the size limit]"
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
    {"name": "read_file", "description": "Read lines of a file (numbered). The path starts with head/ (the PR's code) or base/ (the code before the PR). Without end_line, 400 lines from start_line are returned. A result is cut at 60,000 characters, on a line boundary, and then says from which line to continue.",
     "parameters": {"type": "object", "properties": {"path": {"type": "string"}, "start_line": {"type": "integer"}, "end_line": {"type": "integer"}}, "required": ["path"]}},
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
    slots, order, reasoning = {}, [], {}
    with urllib.request.urlopen(req, timeout=1800) as resp:
        for raw in resp:
            line = raw.decode("utf-8", "replace").strip()
            if not line or line.startswith(":") or line == "data: [DONE]": continue
            if not line.startswith("data:"):
                r["odd"] = r["odd"] or line[:300]; continue
            d = json.loads(line[5:])
            if "error" in d:
                err = d["error"]; code = err.get("code") if isinstance(err, dict) else None
                msg = f"API error in stream: {json.dumps(err)[:400]}"
                if isinstance(code, int) and 400 <= code < 500 and code not in (408, 429): raise Permanent(msg)
                raise RuntimeError(msg)
            r["served"] = d.get("model", r["served"]); r["provider"] = d.get("provider", r["provider"]); r["gen"] = d.get("id", r["gen"])
            r["usage"] = d.get("usage") or r["usage"]
            for ch in d.get("choices", []):
                r["finish"] = ch.get("finish_reason") or r["finish"]
                delta = ch.get("delta", {})
                r["text"] += delta.get("content") or ""
                # The turn's reasoning blocks arrive in pieces; they go back unchanged with the turn's tool calls.
                for rd in delta.get("reasoning_details") or []:
                    slot = reasoning.setdefault(rd.get("index", 0), {})
                    for k, v in rd.items():
                        if k in ("text", "summary", "data") and isinstance(v, str): slot[k] = slot.get(k, "") + v
                        else: slot[k] = v
                # A tool call arrives in pieces too. Pieces of one call share its index; a piece that brings another id
                # under the same index (or no index at all) starts a new call.
                for tc in delta.get("tool_calls") or []:
                    key = tc.get("index")
                    if key is None: key = order[-1] if (order and not tc.get("id")) else ("noindex", len(order))
                    elif key in slots and tc.get("id") and slots[key]["id"] and tc["id"] != slots[key]["id"]: key = (key, len(order))
                    if key not in slots: slots[key] = {"id": "", "name": "", "args": ""}; order.append(key)
                    slot = slots[key]
                    slot["id"] = tc.get("id") or slot["id"]
                    fn = tc.get("function") or {}
                    slot["name"] = fn.get("name") or slot["name"]
                    slot["args"] += fn.get("arguments") or ""
    r["calls"] = [slots[k] for k in order]; r["reasoning"] = [reasoning[i] for i in sorted(reasoning)]
    return r


def rehearsal_call(canned, messages):
    if not canned: raise Failed("the canned replies ran out")
    f = canned.pop(0)
    if "raise" in f: raise RuntimeError(f["raise"])
    return {"text": f.get("text", ""), "usage": {"prompt_tokens": 0, "completion_tokens": 0, **({} if f.get("no_cost") else {"cost": float(f.get("cost", 0))})},
            "calls": [{"id": f"call_{len(messages)}_{i}", "name": c["name"], "args": json.dumps(c.get("args", {}))} for i, c in enumerate(f.get("calls", []))],
            "served": "rehearsal", "provider": "rehearsal", "gen": f.get("gen"), "reasoning": [], "finish": f.get("finish", "stop"), "odd": None}


class Run:
    def __init__(self, args, reviewer, root, out, canned):
        self.reviewer, self.out, self.canned = reviewer, out, canned
        self.tools = Tools(root)
        self.budget, self.turns = args.budget, args.turns
        self.total = {"prompt_tokens": 0, "completion_tokens": 0, "cost": 0.0}
        self.generations, self.retries, self.messages = [], 0, []
        self.waits = [0] * len(WAITS) if canned is not None else WAITS
        self.log = open(os.path.join(out, "log.jsonl"), "w", encoding="utf-8")

    def account(self, r, turn, tool_choice, note=None):
        usage = r["usage"]
        for k in ("prompt_tokens", "completion_tokens"): self.total[k] += usage.get(k, 0) or 0
        self.total["cost"] += float(usage.get("cost", 0) or 0)
        if r["gen"]: self.generations.append(r["gen"])
        self.log.write(json.dumps({"turn": turn, "gen": r["gen"], "served": r["served"], "provider": r["provider"], "usage": usage,
                                   "finish": r["finish"], "tool_choice": tool_choice, "note": note,
                                   "calls": [(c["name"], c["args"][:300]) for c in r["calls"]], "text_chars": len(r["text"])}) + "\n")
        self.log.flush()
        # Without the cost of each reply the spending cap cannot be applied: the run stops.
        if (r["text"].strip() or r["calls"]) and "cost" not in usage: raise Failed("a reply's usage has no cost: the spending cap cannot be applied")

    def call(self, turn, tool_choice=None):
        """A refused or dropped request (408, 429, 5xx, a cut connection, an unreadable line) is tried again after a wait,
        keeping the conversation. An error that will not change stops the run. An empty reply is counted and tried again
        twice at most, never when it ended for length, which the same request would only repeat."""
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
            except Permanent as e:
                raise Failed(str(e))
            except urllib.error.HTTPError as e:
                detail = e.read()[:600].decode("utf-8", "replace")
                if e.code not in (408, 429) and e.code < 500: raise Failed(f"HTTP {e.code}: {detail}")
                last = f"HTTP {e.code}: {detail[:200]}"
            except (OSError, RuntimeError, http.client.HTTPException, ValueError) as e:
                last = f"{type(e).__name__}: {str(e)[:200]}"
            self.retries += 1
            self.log.write(json.dumps({"retry": attempt + 1, "why": last}) + "\n"); self.log.flush()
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
        self.log.write(json.dumps({"results": sizes}) + "\n"); self.log.flush()

    def review(self, request, notice):
        """Returns (final text, how it ended, the last reply's finish reason, nudges, forced conclusion, turns)."""
        self.messages.append({"role": "user", "content": request})
        nudges, forced, turn = 0, False, 0
        for turn in range(1, self.turns + 1):
            by_budget, by_turns = self.total["cost"] >= 0.85 * self.budget, turn == self.turns
            last = by_budget or by_turns
            if last: self.messages.append({"role": "user", "content": notice})
            # The concluding turn is sent like the others (same tools, no tool_choice), so the provider's cached prefix
            # still matches. Only if the reviewer calls a tool anyway are its calls refused and one more turn sent with
            # tool_choice "none", which may pass both limits (RA (c)).
            r = self.call(turn)
            if last and r["calls"]:
                forced = True
                self.answer_calls(r, refuse=True)
                r = self.call(turn + 1, "none")
            if last:
                return r["text"], ("budget" if by_budget else "turns"), r["finish"], nudges, forced, turn
            if not r["calls"]:
                if not re.search(r"(?m)^\s*VEREDITO:", r["text"]) and nudges < 2:
                    nudges += 1
                    self.messages.append({"role": "assistant", "content": r["text"]}); self.messages.append({"role": "user", "content": NUDGE})
                    continue
                return r["text"], "natural", r["finish"], nudges, forced, turn
            self.answer_calls(r)
        return "", "turns", None, nudges, forced, turn


def closing(text):
    """The three closing lines: (format, verdict, findings, preexisting). The format is "ok" only when the verdict and the
    count of findings agree (CHANGES with at least 1, READY and CONFERIR with 0)."""
    tail = [l for l in text.strip().split("\n") if l.strip()][-3:]
    m = [re.fullmatch(p, l.strip()) for p, l in zip(CLOSING, tail)] if len(tail) == 3 else [None]
    if not all(m): return "bad", None, None, None
    verdict, found = m[0].group(1), int(m[1].group(1))
    return ("ok" if (verdict == "CHANGES") == (found >= 1) else "incoherent"), verdict, found, int(m[2].group(1))


def counts(ended, fmt, verdict):
    """Whether this run counts as the reviewer's complete review (RA (c)): it ended by itself, its closing lines are in
    the asked form and its verdict says nothing was left unchecked. A run that does not count still keeps its findings."""
    return ended == "natural" and fmt == "ok" and verdict in ("READY", "CHANGES")


def main(argv=None):
    ap = argparse.ArgumentParser(description="One complete outside review by API, read-only (AGENTS.md, RA (c)).")
    ap.add_argument("repo"); ap.add_argument("pr", type=int); ap.add_argument("head"); ap.add_argument("base")
    ap.add_argument("reviewer", choices=sorted(REVIEWERS)); ap.add_argument("out")
    ap.add_argument("--budget", type=float); ap.add_argument("--turns", type=int, default=DEFAULT_TURNS)
    ap.add_argument("--rehearsal")
    args = ap.parse_args(argv)
    reviewer = REVIEWERS[args.reviewer]
    if args.budget is None: args.budget = reviewer["budget"]
    if not (args.budget > 0 and args.turns >= 2): raise SystemExit("the budget must be above 0 and the turns at least 2")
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
    final, ended, finish, nudges, forced, turns, failure, start = "", "failed", None, 0, False, 0, None, time.time()
    try:
        final, ended, finish, nudges, forced, turns = run.review(request, notice)
    except Failed as e:
        failure = str(e)
    except BaseException as e:   # an interruption still leaves the record of what was paid for
        failure = f"interrupted: {type(e).__name__}"
        raise
    finally:
        run.log.close()
        # A final reply that ended for length was cut by the token limit: a cut run, like one cut by turns or cost.
        if ended != "failed" and finish == "length": ended = "tokens"
        fmt, verdict, found, pre = closing(final) if final else ("none", None, None, None)
        json.dump(run.messages + ([{"role": "assistant", "content": final}] if final else []),
                  open(os.path.join(args.out, "messages.json"), "w", encoding="utf-8"), ensure_ascii=False)
        open(os.path.join(args.out, "answer.md"), "w", encoding="utf-8").write(final)
        record = {"pr": args.pr, "head": args.head, "base": args.base, "reviewer": reviewer["name"], "model": reviewer["model"],
                  "provider_request": reviewer["provider"], "effort": EFFORT, "max_tokens": MAX_TOKENS, "budget": args.budget,
                  "max_turns": args.turns, "turns": turns, "ended": ended, "failure": failure, "finish": finish,
                  "forced_conclusion": forced, "nudges": nudges, "retries": run.retries, "secs": int(time.time() - start),
                  "format": fmt, "verdict": verdict, "findings": found, "preexisting": pre, "counts": counts(ended, fmt, verdict),
                  "answer_sha256": sha256(final) if final else None, "request_sha256": sha256(request),
                  "program_sha256": sha256(open(os.path.abspath(__file__), "rb").read()),
                  "rehearsal": canned is not None, "generations": run.generations, **run.total}
        json.dump(record, open(os.path.join(args.out, "run.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print(json.dumps({k: record[k] for k in ("pr", "reviewer", "turns", "ended", "format", "verdict", "findings", "counts", "cost")}, ensure_ascii=False))
    return 0 if failure is None else 1


if __name__ == "__main__":
    sys.exit(main())
