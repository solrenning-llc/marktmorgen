# One review of one PR by one outside model, called through the OpenRouter API (AGENTS.md, rule RA (c)).
#
#   python3 -I tooling/outside-review/review.py full|conference --git <repository> --pr N --head <sha> --base <sha>
#       --model <id> --provider '<json>' --max-tokens N --budget <usd> --max-turns N --out <folder> --label <name>
#       [conference: --reviewed <sha> --answer <file> --review completa|conferencia|focal[!why]:<sha>=<file> ...]
#       [--fake <file>]
#
# full: the complete review. The request is docs/outside-review-api-full-request.md with its markers filled, the diff
#   from the base to the head last, so nothing inside the diff is ever taken for a marker.
# conference: the conference of rule DC (e). The request is docs/outside-review-api-conference-request.md with its
#   markers filled and its four blocks pasted as they are: this reviewer's reviews and conferences of the PR, whole, as
#   published (a run that did not count is marked with its reason), the author's answer, the diff from the base to the
#   reviewed head and the diff from the reviewed head to the current head.
#
# The reviewer reads two copies of the repository, head/ and base/, written from git's own tree (no .git folder), through three
# read-only tools: read_file, search and list_dir. It has no internet and runs nothing. Every run has a cost ceiling
# (--budget) and a turn ceiling (--max-turns): when one is reached, the limit notice of
# docs/outside-review-api-limit-notices.md is sent for the model to conclude, and the run is recorded as cut. The hard
# spending limit is the key's own, set by the owner. This program never reads a key: it sends "Bearer placeholder", and
# the session's network adds the key.
#
# Output, in --out: <label>-request.md (the request sent), <label>-answer.md, <label>-messages.json,
# <label>-log.jsonl and <label>-run.json (the record that publish.py turns into the record comment). A run never writes
# over an existing file: if any of these is already there, it is refused, and a new run takes a new label.
# --fake <file> replays canned replies (a JSON list of {"text", "calls": [{"name", "args"}], "cost", "finish"}) with no
# network call, for the tests and for a rehearsal.
import argparse, decimal, errno, hashlib, http.client, json, math, os, re, shutil, signal, subprocess, sys, tempfile, threading, time, urllib.error, urllib.request

# Run as a script, the program reads its own file once and runs those very bytes, so the code that runs is the code its
# SHA-256 names, even if the file changed between Python's load and this read.
# A version of the file that would not record the SHA-256 of the bytes it runs is refused, never run.
if __name__ == "__main__" and "_PROGRAM_BYTES" not in globals():
    _bytes = open(os.path.abspath(__file__), "rb").read()
    if b'PROGRAM_SHA256 = sha256(globals()["_PROGRAM_BYTES"] if "_PROGRAM_BYTES" in globals()' not in _bytes:
        raise SystemExit("review.py changed after Python loaded it, to a version that does not record the bytes it runs: run it again")
    exec(compile(_bytes, os.path.abspath(__file__), "exec"),
         {"__name__": "__main__", "__file__": __file__, "__builtins__": __builtins__, "_PROGRAM_BYTES": _bytes})
    raise SystemExit(0)

URL = "https://openrouter.ai/api/v1/chat/completions"
EFFORT = "high"
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT_REPO = os.path.dirname(os.path.dirname(HERE))
FULL_REQUEST = "docs/outside-review-api-full-request.md"
CONFERENCE_REQUEST = "docs/outside-review-api-conference-request.md"
NOTICES = "docs/outside-review-api-limit-notices.md"
TREE_NAMES = ("head", "base")
MAX_TOOL_CHARS = 60_000      # one result
MAX_ROUND_CHARS = 150_000    # all the results of one round
MAX_LINE_CHARS = 1_500       # one matching line of a search
LINK_NOTE_CHARS = 900        # the note of a search that names the links it did not search
PART_BYTES = 50_000          # one part of a line read with read_file's line_part
SEARCH_SECONDS = 120         # one search
BLOCKS = ("SUAS REVISÕES", "RESPOSTA DO AUTOR", "DIFF DO PR", "DIFF DA CORREÇÃO")
# A count has at most six ASCII digits: a longer one, or a digit of another script (U+0660, a full-width 0), is out of form,
# never read as a number (#5536, Gemini 4 Neon).
PATS = (r"VEREDITO: (READY|CHANGES)", r"ABERTOS: ([0-9]{1,6})", r"INDEFINIDOS: ([0-9]{1,6})", r"NOVOS: ([0-9]{1,6})", r"FORA: ([0-9]{1,6})")
FULL_PATS = (r"VEREDITO: (READY|CHANGES|CONFERIR)", r"ACHADOS: ([0-9]{1,6})", r"PREEXISTENTES: ([0-9]{1,6})")
NUDGE = ("Sua resposta não trouxe chamada de ferramenta nem a resposta final. Continue: use as ferramentas ou escreva a "
         "resposta final no formato pedido, terminando pelas três linhas.")
WRONG = {"bad": "as últimas cinco linhas não estão na forma pedida (VEREDITO, ABERTOS, INDEFINIDOS, NOVOS e FORA, nesta ordem, cada "
                "linha só com a palavra, os dois-pontos e o valor, e nada depois delas)",
         "first-line": "a primeira linha não é exatamente a linha pedida",
         "incoherent": "o veredito não combina com os quatro números (READY só quando os quatro são zero; CHANGES nos outros casos)"}
REFUSED = "error: the reading limit of this review was reached; write the final answer now, without calling tools."
OVER_ROUND = "error: this round's reading limit was reached; ask for this again in the next round."
CUT_ROUND = "\n[cut at this round's reading limit: the rest was not returned; ask for it again in the next round]"
NORMAL_ENDS = ("stop", "tool_calls", "length")   # the end reasons of a reply that ended normally, or was cut by its length;
# a reply with no end reason fails the call (_take_reply)
sha256 = lambda b: hashlib.sha256(b if isinstance(b, bytes) else b.encode("utf-8")).hexdigest()
# The program's SHA-256 is of the bytes that run (above); imported as a module, as the tests do, it is of the file read
# at import. The file is read again at the end of a run: a file changed during the run is recorded as such.
PROGRAM_SHA256 = sha256(globals()["_PROGRAM_BYTES"] if "_PROGRAM_BYTES" in globals() else open(os.path.abspath(__file__), "rb").read())
# Text as the API may send it can hold a lone surrogate (half of a pair, escaped alone), which has no UTF-8 form. Pairs
# are joined and a lone half becomes U+FFFD, so the answer can always be written, and its SHA-256 is of the bytes written.
whole = lambda t: t.encode("utf-16", "surrogatepass").decode("utf-16", "replace")
GIT = shutil.which("git") or "git"
# The room reserved for a run's record when its label is taken: a fixed part, a part per turn and room for the answer
# the record holds when the answer file cannot be made. The model, provider, end reason and call ids are never longer than
# MAX_META_CHARS (a longer one fails its call), and every other text from the API in the record is cut to a length (cut), so
# the record fits in this room; an answer kept in the record that would not fit is left out of it, and the record says so.
RECORD_FIXED, RECORD_PER_TURN, ANSWER_ROOM = 1 << 20, 4 << 10, 2 << 20
EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"   # git's empty tree: no .gitattributes in it
# The context the costs are summed in: precise enough for every cost within its range (account), and any rounding is an error.
EXACT = decimal.Context(prec=300, traps=[decimal.Inexact, decimal.Rounded, decimal.InvalidOperation, decimal.Overflow])


class Permanent(Exception): pass


def notices(repo=ROOT_REPO):
    """The two limit notices, read from the reviewed document: {"full": ..., "conference": ...}."""
    text = open(os.path.join(repo, NOTICES), encoding="utf-8").read()
    parts = re.split(r"(?m)^===== (REVISÃO COMPLETA|CONFERÊNCIA) =====$", text)
    assert parts[1::2] == ["REVISÃO COMPLETA", "CONFERÊNCIA"], "the notices document needs its two sections, in order"
    full, conf = (p.strip() for p in parts[2::2])
    assert full and conf
    return {"full": full, "conference": conf}


def git(repo, *args):
    return subprocess.run(["git", "--no-replace-objects", *args], cwd=repo, capture_output=True, text=True, encoding="utf-8", errors="replace", check=True).stdout


def diff(repo, a, b):
    """The diff from a to b, whatever any git attribute or setting says. Attributes come from nowhere: not from the trees
    (the empty tree is their source), not from the user's or the system's files, and a repository whose own
    info/attributes sets any is refused. No configuration but the repository's, no external diff, no text conversion,
    no color, no size above which a file is taken as binary, fixed prefixes, every submodule change shown, and no replacement object (git replace) followed, so the diff
    is of the commits named. git then decides by the content alone: a file with a NUL byte is shown as "Binary files ...
    differ", and a text file in full. Bytes that are not UTF-8 are shown as U+FFFD, and a note at the end says so."""
    info = git(repo, "rev-parse", "--git-path", "info/attributes").strip()
    info = info if os.path.isabs(info) else os.path.join(repo, info)
    # Only a line that sets something counts: blank lines and comments set no attribute.
    if os.path.isfile(info) and any(l.strip() and not l.strip().startswith(b"#") for l in open(info, "rb").read().splitlines()):
        raise SystemExit(f"{info} sets git attributes in this repository: the diff would follow them; remove it or use a clean clone")
    raw = subprocess.run([GIT, "--no-replace-objects", "-c", "core.attributesFile=/dev/null", "-c", f"core.bigFileThreshold={2**63 - 1}",
                          f"--attr-source={EMPTY_TREE}", "diff",
                          "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative", "--ignore-submodules=none", "--submodule=short",
                          "--src-prefix=a/", "--dst-prefix=b/", a, b, "--"],
                         cwd=repo, capture_output=True, check=True,
                         env={"PATH": os.defpath, "GIT_CONFIG_NOSYSTEM": "1", "GIT_ATTR_NOSYSTEM": "1"}).stdout
    try: return raw.decode("utf-8")
    except UnicodeDecodeError:
        return (raw.decode("utf-8", "replace").rstrip("\n") + "\n[nota do programa: este diff tem bytes que não são UTF-8, "
                "mostrados como \ufffd; as linhas com esse caractere não são exatas]\n")


MAX_META_CHARS = 300   # the longest model, provider, id or end reason a reply may bring: the record keeps it whole


def cut(v, n=300):
    """A text from the API, as the record keeps it: at most n characters, and says how many it left out. The model, provider,
    end reason and call ids never reach it longer than MAX_META_CHARS (a longer one fails its call): for them it is only a guard."""
    return v[:n] + f" [... {len(v) - n} characters cut]" if isinstance(v, str) and len(v) > n else v


def plain(v):
    """v with every value JSON can hold as it is, and any other (an infinite number, an object) as its repr, so a record can
    always be written."""
    if isinstance(v, dict): return {str(k): plain(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)): return [plain(x) for x in v]
    if v is None or isinstance(v, (str, bool, int)) or (isinstance(v, float) and math.isfinite(v)): return v
    return repr(v)


def write_all(fd, data):
    """Writes all of data to fd, however many writes it takes; a write that writes nothing is a full disk."""
    view = memoryview(data)
    while view:
        n = os.write(fd, view)
        if n <= 0: raise OSError(errno.ENOSPC, "no byte could be written")
        view = view[n:]


def reserve(fd, room):
    """Reserves room bytes for the file fd: with posix_fallocate where the system has it, and otherwise (no such call, or a
    filesystem that does not take it) by writing zeros, a part at a time."""
    fallocate = getattr(os, "posix_fallocate", None)
    if fallocate is not None:
        try: fallocate(fd, 0, room); return
        except OSError as e:
            if e.errno not in (errno.EOPNOTSUPP, errno.EINVAL, errno.ENOSYS): raise
    zeros = bytes(1 << 20)
    while room:
        part = min(room, len(zeros)); write_all(fd, zeros[:part]); room -= part


def _make_dir(path, made):
    """Makes the folder and records it in made as one step: a Ctrl-C, held during it, never comes between the two, so a
    folder this program made is always one it knows it made and removes (#5536, Terra)."""
    mask = getattr(signal, "pthread_sigmask", None)
    old = mask(signal.SIG_BLOCK, {signal.SIGINT}) if mask else None
    try:
        os.mkdir(path)
        if made is not None: made.append(path)
    finally:
        if mask: mask(signal.SIG_SETMASK, old)


def _body_whole(e, body):
    """True only when the body read is all the server meant to send: its Content-Length says that many bytes, or it came
    in chunks, which http.client reads to the closing chunk or fails on. A body cut short that happens to end in valid
    JSON is never taken for the whole refusal (#5538, Terra)."""
    try:
        h = getattr(e, "headers", None) or {}
        te, cl = h.get("Transfer-Encoding"), h.get("Content-Length")
    except Exception:
        return False
    if te is not None: return str(te).strip().lower() == "chunked" and len(body) <= MAX_REFUSAL_BYTES
    return cl is not None and re.fullmatch(r"[0-9]{1,9}", str(cl).strip()) is not None and int(str(cl).strip()) == len(body)


def _create(path, made, opened, **kw):
    """Creates the file, only if it is not there, opens it for writing, and records it as one step, as _make_dir does
    for a folder: made gets its path, removed at clean-up, and opened the open file, closed at clean-up. A Ctrl-C, held
    during it, never leaves the file, or its descriptor, unrecorded (#5538, Terra and Gemini)."""
    mask = getattr(signal, "pthread_sigmask", None)
    old = mask(signal.SIG_BLOCK, {signal.SIGINT}) if mask else None
    try:
        f = open(path, "x", **kw)
        made.append(path)
        opened.append(f)
        return f
    finally:
        if mask: mask(signal.SIG_SETMASK, old)


def make_trees(repo, head, base, dest, reviewed=None, owned=None):
    """head/ and base/ under dest, and revisado/ when reviewed is given, each the repository at that commit, every
    tracked file as committed (no .git folder). A folder already there is refused, never removed."""
    # On a failure, only what this call made is removed: each copy whose folder it created (write_tree says so the moment
    # it creates it), and dest if it created dest. A folder made by anyone else, even at the same moment, is never removed.
    # A final slash names the same folder, so it is taken off, and the parent made is never the folder itself. Nothing
    # else is changed: "link/.." stays as written, so the folder made is the one the system finds, which the caller removes.
    # Each folder is made and recorded in one step (_make_dir), so a Ctrl-C never leaves one this call made unrecorded.
    dest = dest.rstrip("/") or "/"
    # dest is recorded in the caller's owned, when given, in the step that makes it, so the caller always knows it made it
    # (#5538, Terra and Gemini); it is taken out of it again when this call removes it.
    made, owned = [], ([] if owned is None else owned)
    try:
        os.makedirs(os.path.dirname(dest) or ".", exist_ok=True)
        try: _make_dir(dest, owned)
        except FileExistsError: raise ValueError(f"{dest} already exists: a trees folder is never mixed into or removed") from None
        for name, sha in (("head", head), ("base", base)) + ((("revisado", reviewed),) if reviewed else ()):
            write_tree(repo, sha, os.path.join(dest, name), made)
    except BaseException:
        for t in made: shutil.rmtree(t, ignore_errors=True)
        for t in list(owned):
            try: os.rmdir(t); owned.remove(t)
            except OSError: pass
        raise


def write_tree(repo, sha, target, created=None):
    """The commit's tree, read from git's objects, so .gitattributes (export-ignore, export-subst, filters) changes
    nothing: every tracked file, byte for byte, with its executable bit; a link stays a link if it stays inside the tree;
    a submodule is an empty folder. No replacement object (git replace) is followed: the copy is of the commit named. The folder is added to created the moment it is made, so a caller removes only it."""
    os.makedirs(os.path.dirname(target) or ".", exist_ok=True)
    try: _make_dir(target, created)   # one step: a folder already there, even one made by another run at this moment, is refused
    except FileExistsError:
        e = ValueError(f"{target} already exists: it is never removed or mixed into"); e.existed = True; raise e
    root = os.path.realpath(target)
    listing = subprocess.run(["git", "--no-replace-objects", "ls-tree", "-r", "-z", "--full-tree", sha], cwd=repo, capture_output=True, check=True).stdout
    entries = []
    for item in listing.split(b"\0"):
        if not item: continue
        meta, path = item.split(b"\t", 1)
        mode, kind, obj = meta.decode().split(" ")
        path = path.decode("utf-8", "surrogateescape")
        full = os.path.realpath(os.path.join(root, path))
        if os.path.isabs(path) or not full.startswith(root + os.sep) or ".git" in path.split("/"): raise ValueError(f"unsafe path in the tree: {path!r}")
        entries.append((mode, kind, obj, path))
    blobs = [e for e in entries if e[1] == "blob"]
    # Each blob is read from git and written in parts, so a large file takes no more memory than a part (#5529, Terra).
    # The names go to git from a thread of their own, so neither side waits on a full pipe.
    p = subprocess.Popen(["git", "--no-replace-objects", "cat-file", "--batch"], cwd=repo, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    def feed():
        try:
            for e in blobs: p.stdin.write(e[2].encode() + b"\n")
            p.stdin.close()
        except OSError: pass
    feeder = threading.Thread(target=feed, daemon=True); feeder.start()
    links = []
    try:
        for mode, kind, obj, path in entries:
            full = os.path.join(root, path)
            os.makedirs(os.path.dirname(full), exist_ok=True)
            if kind == "commit":
                os.makedirs(full, exist_ok=True); continue
            got, _, size = p.stdout.readline().decode().split(" ")
            assert got == obj, "git cat-file answered out of order"
            left = int(size)
            if mode == "120000":
                links.append((path, p.stdout.read(left).decode("utf-8", "surrogateescape"))); p.stdout.read(1); continue
            with open(full, "wb") as f:
                while left:
                    part = p.stdout.read(min(left, 1 << 20))
                    if not part: raise ValueError("git cat-file ended before the blob did")
                    f.write(part); left -= len(part)
            p.stdout.read(1)
            os.chmod(full, 0o755 if mode == "100755" else 0o644)
    except BaseException:
        p.kill(); p.wait(); feeder.join(); p.stdout.close(); raise
    p.wait(); feeder.join(); p.stdout.close()
    if p.returncode: raise subprocess.CalledProcessError(p.returncode, "git cat-file --batch")
    # Links are made after every file, and checked once all of them exist, so neither a file written through a link nor
    # a chain of links can lead out of the tree.
    for path, link in links:
        if os.path.isabs(link): raise ValueError(f"the link {path} leads out of the tree")
        os.symlink(link, os.path.join(root, path))
    for path, link in links:
        to = os.path.realpath(os.path.join(root, path))
        if not (to == root or to.startswith(root + os.sep)): raise ValueError(f"the link {path} leads out of the tree")


class _Reader:
    """Reads a pipe a piece at a time: until(delim) gives (the bytes before delim, whether they were cut), skipping the
    first skip bytes, keeping at most keep bytes after them and dropping the rest up to delim, or None at the end of the
    output with no delim (left then says whether some bytes came before that end, and rest holds them, as until would
    have given them). total then holds how many bytes came before delim (or the end)."""
    def __init__(self, f): self.f, self.buf, self.left = f, bytearray(), False

    def until(self, delim, keep=None, skip=0):
        kept, cut, seen = bytearray(), False, 0
        while True:
            i = self.buf.find(delim)
            part = self.buf if i < 0 else self.buf[:i]
            lo = min(len(part), max(0, skip - seen))   # the bytes of this piece still skipped
            room = len(part) - lo if keep is None else max(0, keep - len(kept))
            kept += part[lo:lo + room]; cut = cut or len(part) - lo > room
            seen += len(part)
            if i >= 0: del self.buf[:i + 1]; self.total = seen; return bytes(kept), cut
            self.buf = bytearray(); chunk = self.f.read1(65536) if hasattr(self.f, "read1") else self.f.read(65536)
            if not chunk:
                self.left, self.rest, self.total = seen > 0, (bytes(kept), cut), seen; return None
            self.buf += chunk


# Bytes that are not UTF-8 are decoded one per byte, as lone surrogates (surrogateescape), so that after a text is cut
# to what a tool shows, the tool knows whether what it shows had any; each is then shown as U+FFFD.
_NOT_UTF8 = re.compile("[\udc80-\udcff]")


def _shown(text):
    """The text as a tool shows it, and whether it held bytes that are not UTF-8 (each now shown as U+FFFD)."""
    return _NOT_UTF8.sub("\ufffd", text), _NOT_UTF8.search(text) is not None


NOTE_LINES = 50   # the most lines one read_file names as holding bytes that are not UTF-8: it stops before the next one


def _lines_note(lines):
    if not lines: return ""
    return f"\n[bytes that are not valid UTF-8 are shown as U+FFFD, one per byte, on lines {', '.join(map(str, lines))}]"


class Tools:
    """The reviewer's read-only tools, confined to head/ and base/ under root."""

    def __init__(self, root, head_is):
        self.root = os.path.realpath(root)
        assert all(os.path.isdir(os.path.join(self.root, t)) for t in TREE_NAMES), "the trees folder needs head/ and base/"
        self.head_is = head_is
        # The links in the copies, read once: search (git grep) does not follow them, so a search names the links it
        # did not search, and refuses a path that goes through one (#5536, Terra).
        self.links = {}
        for t in TREE_NAMES:
            for dirpath, dirnames, filenames in os.walk(os.path.join(self.root, t)):
                for n in dirnames + filenames:
                    full = os.path.join(dirpath, n)
                    if os.path.islink(full): self.links[os.path.relpath(full, self.root)] = os.readlink(full)

    def inside(self, path):
        p = os.path.realpath(os.path.join(self.root, str(path)))
        if p != self.root and not p.startswith(self.root + os.sep): raise ValueError("path outside the folder")
        rel = p[len(self.root):]
        if not (rel == "" or any(rel == "/" + t or rel.startswith("/" + t + "/") for t in TREE_NAMES)):
            raise ValueError("paths start with head/ or base/")
        # The copies hold only tracked files (write_tree), so a tracked node_modules/ is read like any other folder.
        if "/.git/" in rel + "/": raise ValueError("path not allowed")
        return p

    # Every result is cut on a line boundary and says what it left out, so a cut is never read as the end of a file,
    # of a folder or of the matches.
    def read_file(self, path, start_line=1, end_line=None, line_part=None):
        p = self.inside(path)
        if os.path.isdir(p): return f"error: {path} is a directory; use list_dir"
        s = max(1, int(start_line or 1))
        if line_part is not None: return self.read_part(path, p, s, max(1, int(line_part)))
        # The file is read a piece at a time, never whole: only the lines asked for are kept, each cut at the size limit,
        # and the others are only counted. Lines end at LF alone, as in the diff and in search, and every byte before the
        # LF is shown: a CR is shown wherever it is, the CR of a CRLF line end included.
        want = int(end_line) if end_line else s + 399
        kept, count, held = {}, 0, 0   # held: the bytes kept, which stop past what the size limit could show
        with open(p, "rb") as f:
            rd = _Reader(f)
            while True:
                got = rd.until(b"\n", MAX_TOOL_CHARS * 4)
                if got is None:
                    # What follows the last LF is the last line, empty when the file ends with LF, as split("\n") counts.
                    count += 1
                    if s <= count <= want and held <= MAX_TOOL_CHARS * 4: kept[count] = rd.rest
                    break
                count += 1
                # Each kept line counts its bytes and the characters its row adds (number, tab, line break), so even empty
                # lines stop being kept once the rows could not fit: a row has at least a quarter as many characters.
                if s <= count <= want and held <= MAX_TOOL_CHARS * 4:
                    kept[count] = got; held += len(got[0]) + len(str(count)) + 2
        e = min(count, want)
        if e < s: return f"{path} has {count} lines; lines {s}-{e} is an empty range"
        out, used, last, bad, bad_cut = [], 0, s - 1, [], False
        for i in range(s, e + 1):
            if i not in kept: break   # past the bytes kept: more than the size limit, so the note says where to go on
            raw, cut = kept[i]
            row = f"{i}\t{raw.decode('utf-8', 'surrogateescape')}"
            if out and used + len(row) + 1 > MAX_TOOL_CHARS: break
            long = len(row) > MAX_TOOL_CHARS or cut
            # The row is cut before it is shown, so the bytes of a character cut at the end of what was kept never show.
            row, odd = _shown(row[:MAX_TOOL_CHARS])
            # The note names every such line: a read stops before the line that would make them more than it names, and
            # says where to go on (#5531, Terra).
            if odd and len(bad) == NOTE_LINES: bad_cut = True; break
            if odd: bad.append(i)
            if long: row += f" [line {i} cut at 60,000 characters: read it in parts with start_line={i} and line_part=1, 2, ...]"
            out.append(row); used += len(row) + 1; last = i
        note = "" if last == e else (f"\n[cut at the size limit: lines {last + 1}-{e} were not returned; call again with start_line={last + 1}]"
                                     if not bad_cut else
                                     f"\n[cut after {NOTE_LINES} lines with bytes that are not UTF-8: lines {last + 1}-{e} were not returned; call again with start_line={last + 1}]")
        if last == e and e < count and not end_line: note = f"\n[the file continues: {count - e} more lines, from start_line={e + 1}]"
        # The note on bytes that are not UTF-8 comes right after the first line, so a cut at the round's limit, which
        # takes from the end, never takes it without the rows it is about.
        return f"{path} lines {s}-{last} of {count}" + _lines_note(bad) + "\n" + "\n".join(out) + note

    def read_part(self, path, p, s, k):
        """Part k of line s: its bytes from (k - 1) * PART_BYTES, at most PART_BYTES of them, moved to whole characters."""
        skip = (k - 1) * PART_BYTES
        with open(p, "rb") as f:
            rd, count = _Reader(f), 0
            while True:
                count += 1
                here = count == s
                got = rd.until(b"\n", PART_BYTES + 3 if here else 0, skip if here else 0)
                lf = got is not None
                if not lf: got = rd.rest
                if here: break
                if not lf: return f"{path} has {count} lines; line {s} does not exist"
        size = rd.total   # every byte before the LF, a CR included, as read_file shows the line
        if size == 0: return f"{path} line {s} is empty (0 bytes)"
        data = got[0][:max(0, size - skip)]
        # A part starts after the UTF-8 continuation bytes at its start, which end the last character of the part before,
        # and ends after the continuation bytes that end its own last character: at most 3 each way, so every character
        # is shown whole, in exactly one part, and a part holds at most PART_BYTES + 3 bytes.
        cont = lambda b: 0x80 <= b <= 0xBF
        a = 0
        while k > 1 and a < 3 and a < len(data) and cont(data[a]): a += 1
        if skip + a >= size: return f"{path} line {s} has {size} bytes, all shown before part {k}"
        end = min(PART_BYTES, len(data))
        while end < len(data) and end - PART_BYTES < 3 and cont(data[end]): end += 1
        text, odd = _shown(data[a:end].decode("utf-8", "surrogateescape"))
        more = f"\n[line {s} continues: call again with line_part={k + 1}]" if skip + end < size else ""
        return f"{path} line {s}, part {k}: bytes {skip + a + 1}-{skip + end} of {size}" + (_lines_note([s]) if odd else "") + f"\n{text}{more}"

    def search(self, pattern, path_glob="head/"):
        glob = path_glob or "head/"
        if glob in TREE_NAMES: glob += "/"
        if not any(glob.startswith(t + "/") for t in TREE_NAMES): return "error: path_glob must start with head/ or base/"
        if ".." in glob.split("/") or ".git" in glob.split("/"): return "error: path not allowed"
        if not pattern: return "error: empty pattern"
        fixed = re.split(r"[*?\[]", glob)[0]
        # A path with no wildcard must exist itself; with one, the folder before the wildcard must.
        # The folder before a wildcard, never a file or a link whose name starts the wildcard (#5536, Gemini).
        probe = fixed if (fixed == glob or fixed.endswith("/")) else os.path.dirname(fixed)
        if not os.path.exists(os.path.join(self.root, probe)): return f"error: nothing exists at {probe} (check the path with list_dir)"
        # The path as the system finds it ("d/./x" and "d//x" are "d/x"): it goes through a link when its real path differs
        # (#5536, Terra).
        # (Within this function "cut" is a local name, so short_ cuts a text here.)
        short_ = lambda t, n: t if len(t) <= n else t[:n] + "..."
        plain_ = os.path.normpath(os.path.join(self.root, probe))
        rel_ = os.path.relpath(plain_, self.root)
        if os.path.realpath(plain_) != os.path.join(os.path.realpath(self.root), rel_):
            through = next((l for l in sorted(self.links) if (rel_ + "/").startswith(l + "/")), rel_)
            return (f"error: {short_(probe, 300)} goes through the link {short_(json.dumps(through), 300)} (to {short_(json.dumps(self.links.get(through, '')), 300)}), "
                    "which search does not follow; search the path it leads to")
        skipped = sorted(l for l in self.links if l.startswith(rel_ + "/"))
        # The note is kept within LINK_NOTE_CHARS, inside the room the matching lines leave (MAX_TOOL_CHARS - 1,000), so a
        # result with it never passes the size limit (#5536, Terra).
        note = ""
        if skipped:
            shown_ = []
            for l in skipped:
                item = f"{short_(json.dumps(l), 120)} -> {short_(json.dumps(self.links[l]), 120)}"
                if sum(len(x) + 2 for x in shown_) + len(item) > LINK_NOTE_CHARS - 300: break
                shown_.append(item)
            left_ = len(skipped) - len(shown_)
            note = (f"\n[not searched: {len(skipped)} link(s) in this path, which search does not follow: " + ", ".join(shown_)
                    + (f", and {left_} more (list_dir shows them)" if left_ else "") + ". read_file and list_dir follow them; search the paths they lead to.]")
        # The output of git grep is read as bytes, a piece at a time, and never past the size limit, so a search with a
        # huge output takes no more memory or time than the result it shows; git grep is then stopped. -z ends the file
        # name and the line number with a NUL, so a name holding ":" or a line break is read whole, and no line break is
        # translated: a lone CR stays in its line. A name that is not UTF-8 is read as list_dir reads it (a lone
        # surrogate), so the name, sent back, opens that very file. Every byte of the line before the LF git grep prints is
        # shown, as read_file shows it: a CR is shown wherever it is, the CR of a CRLF line end included. -a searches a file with
        # a NUL byte too, as text, so no file is left out of "every matching line" (#5526, Terra).
        with tempfile.TemporaryFile() as err:
            # No setting outside the call shapes the output: no system or user configuration (no HOME), no repository
            # above the trees (the ceiling stops the search for one), and no color or column whatever is set.
            p = subprocess.Popen([GIT, "-c", "color.ui=never", "-c", "color.grep=never", "-c", "grep.column=false", "grep", "--no-index",
                                  "--no-color", "--no-column", "-n", "-z", "-a", "-P", "-e", pattern, "--", glob, ":(exclude,glob)**/.git/**"],
                                 cwd=self.root, stdout=subprocess.PIPE, stderr=err, stdin=subprocess.DEVNULL,
                                 env={"PATH": os.defpath, "GIT_CONFIG_NOSYSTEM": "1", "GIT_ATTR_NOSYSTEM": "1",
                                      "GIT_CEILING_DIRECTORIES": os.path.dirname(self.root)})
            late = []
            def stop(): late.append(True); p.kill()
            timer = threading.Timer(SEARCH_SECONDS, stop); timer.start()
            out, used, more = [], 0, False
            try:
                rd = _Reader(p.stdout)
                while True:
                    name = rd.until(b"\0")
                    num = name and rd.until(b"\0", 20)
                    line = num and rd.until(b"\n", MAX_LINE_CHARS * 4)
                    if line is None:
                        if (name is None and not rd.left) or late: break
                        raise ValueError("git grep ended in the middle of a matching line")
                    if not num[0].isdigit(): raise ValueError("git grep gave a matching line out of its form")
                    text, cut = line[0].decode("utf-8", "surrogateescape"), line[1]
                    if len(text) > MAX_LINE_CHARS: text, cut = text[:MAX_LINE_CHARS], True
                    text, odd = _shown(text)   # cut first, so the bytes of a character cut at the end never show
                    # The name in JSON quotes: a name holding ":" or a line break never makes a result ambiguous (#5531, Terra).
                    row = (f"{json.dumps(name[0].decode('utf-8', 'surrogateescape'))}:{num[0].decode()}:{text}"
                           + (" [long line cut at 1,500 characters: read_file shows more of it]" if cut else "")
                           + (" [bytes that are not valid UTF-8 are shown as U+FFFD, one per byte]" if odd else ""))
                    if used + len(row) + 1 > MAX_TOOL_CHARS - 1_000 - len(note): more = True; break
                    out.append(row); used += len(row) + 1
            finally:
                timer.cancel()
                if p.poll() is None: p.kill()
                p.stdout.close(); code = p.wait()
            err.seek(0); why = err.read(400).decode("utf-8", "replace").strip()
        if late and not more:
            if not out: return f"error: the search took more than {SEARCH_SECONDS} seconds; narrow the pattern or the path_glob"
            return "\n".join(out) + f"\n[cut: the search took more than {SEARCH_SECONDS} seconds, and was stopped after {len(out)} matching lines. Narrow the pattern or the path_glob.]" + note
        if not more and (code not in (0, 1) or (not out and why)): return "error: " + (why or f"git grep ended with code {code}")
        if not out: return "(no matches)" + note
        if more: return "\n".join(out) + f"\n[cut at the size limit: {len(out)} matching lines shown, and there are more. Narrow the pattern or the path_glob to see them.]" + note
        return "\n".join(out) + note

    def list_dir(self, path="head", contains="", start=1):
        p = self.inside(path or "head")
        if not os.path.isdir(p): return f"error: {path} is not a directory"
        # A name holding a control character (a line break would make one entry look like two), or starting with a double
        # quote, is shown as a JSON string, so every line names exactly one entry (#5533, Terra).
        # The line breaks are all those a reader may split on: the C0 and C1 controls (U+0085 among them) and U+2028 and
        # U+2029 (#5533, Terra). A folder's "/" goes inside the JSON string, so the string decodes as written (#5533, Terra N8).
        # A link is shown as a link, with where it leads, as "name -> target": search does not follow it (#5536, Terra); a name
        # holding " -> " is then written as a JSON string too.
        show = lambda n: json.dumps(n) if n.startswith('"') or " -> " in n or any(ord(c) < 32 or 127 <= ord(c) <= 159 or c in "\u2028\u2029" for c in n) else n
        raw = sorted(n for n in os.listdir(p) if n != ".git")
        if contains: raw = [n for n in raw if str(contains).lower() in n.lower()]
        links = {n for n in raw if os.path.islink(os.path.join(p, n))}
        names = [show(n) + " -> " + json.dumps(os.readlink(os.path.join(p, n))) if n in links else show(n + ("/" if os.path.isdir(os.path.join(p, n)) else "")) for n in raw]
        s = max(1, int(start or 1)); page = names[s - 1:s - 1 + 800]; page_links = any(n in links for n in raw[s - 1:s - 1 + 800])
        head = f"{path}: entries {s}-{s - 1 + len(page)} of {len(names)}" + (f" whose name contains '{contains}'" if contains else "") + (
            "; a line that starts with a double quote is a name written as a JSON string, with a folder's / inside it" if any(n.startswith('"') for n in page) else "") + (
            "; a line with \" -> \" after the name is a link, with where it leads as a JSON string (read_file and list_dir follow it, search does not)"
            if page_links else "")
        more = "" if s - 1 + len(page) >= len(names) else f"\n[more entries: call again with start={s + len(page)}, or pass contains to filter by name]"
        return head + "\n" + "\n".join(page) + more

    def table(self):
        return {"read_file": self.read_file, "search": self.search, "list_dir": self.list_dir}

    def declarations(self):
        return [{"type": "function", "function": d} for d in [
            {"name": "read_file", "description": "Read lines of a file (numbered). The path starts with head/ (" + self.head_is + ") or base/ (the code before the PR). Without end_line, 400 lines from start_line are returned. A result is cut at 60,000 characters, on a line boundary, and then says from which line to continue. With line_part, only line start_line is read, in parts of 50,000 bytes, each moved to whole characters (so at most 50,003 bytes): line_part=1 is the first part, 2 the next, and so on (for a line too long to show whole).",
             "parameters": {"type": "object", "properties": {"path": {"type": "string"}, "start_line": {"type": "integer"}, "end_line": {"type": "integer"}, "line_part": {"type": "integer"}}, "required": ["path"]}},
            {"name": "search", "description": "Search file contents with a Perl-compatible regular expression (git grep -P; case-sensitive unless the pattern starts with (?i)). By default only head/ is searched. path_glob limits the search and must start with head/ or base/, e.g. 'head/lib/*.ts' or 'base/'. Every matching line is returned, as \"file\":line:text, the file name as a JSON string. A long result is cut at the size limit and says so; narrow the pattern or the path_glob to see the rest.",
             "parameters": {"type": "object", "properties": {"pattern": {"type": "string"}, "path_glob": {"type": "string"}}, "required": ["pattern"]}},
            {"name": "list_dir", "description": "List a directory, 800 entries at a time. The path starts with head/ or base/. contains keeps only the names that contain that text (useful in large folders such as head/tests); start is the number of the first entry to return.",
             "parameters": {"type": "object", "properties": {"path": {"type": "string"}, "contains": {"type": "string"}, "start": {"type": "integer"}}, "required": ["path"]}},
        ]]


def full_request(template, pr, head, base, rounds, diff):
    assert diff.strip(), "empty diff"
    text = template
    for k, v in (("{{PR}}", str(pr)), ("{{COMMIT}}", head), ("{{BASE}}", base), ("{{ROUNDS}}", str(rounds))):
        assert k in text, k
        text = text.replace(k, v)
    assert text.count("{{DIFF}}") == 1 and "{{" not in text.replace("{{DIFF}}", ""), "a marker was left in the request"
    return text.replace("{{DIFF}}", diff)   # last, so nothing inside the diff is ever taken for a marker


def review_block(spec, pr):
    """One entry of SUAS REVISÕES from "completa|conferencia|focal[!why]:<sha>=<file>". The text is pasted as written."""
    m = re.fullmatch(r"(completa|conferencia|focal)(?:!(.+?))?:([0-9a-f]{40})=(.+)", spec)
    if not m: raise ValueError(f"a review is completa|conferencia|focal[!why]:<40-character head>=<file>, not {spec!r}")
    kind, why, sha, path = m.groups()
    name = {"completa": "Revisão completa", "conferencia": "Conferência", "focal": "Revisão focal"}[kind]
    review = open(path, encoding="utf-8", newline="").read()
    # A run that did not count is pasted whole, as published, whatever its form (RA (c)), and so is a focal review (DC (e)),
    # which may have been written on the owner's computer, with no closing lines; a review or conference that counted has
    # its verdict.
    assert review.strip(), f"{path} is empty"
    assert why or kind == "focal" or re.search(r"(?m)^VEREDITO: (READY|CHANGES|CONFERIR)\r?$", review), f"{path} has no closing verdict"
    mark = f" Esta execução não contou: {why}." if why else ""
    return f"{name} do PR #{pr}, feita por você no head {sha}.{mark} Como foi escrita:\n\n" + review


def conference_request(template, pr, head, reviewed, base, rounds, reviews, answer, prdiff, fixdiff):
    assert reviews, "a conference needs this reviewer's earlier reviews"
    assert prdiff.strip(), "empty diff from the base to the reviewed head"
    if not fixdiff.strip(): fixdiff = "vazio: o autor não mudou nenhum arquivo"
    text = template
    for k, v in (("@@PR@@", str(pr)), ("@@HEAD_REVISADO@@", reviewed), ("@@HEAD@@", head), ("@@BASE@@", base), ("@@ROUNDS@@", str(rounds))):
        assert k in text, k
        text = text.replace(k, v)
    # The pasted texts are kept as written; only the line break that ends a diff is left out, so the block ends cleanly.
    blocks = {"@@REVISOES@@": "\n\n".join(reviews), "@@RESPOSTA@@": answer, "@@PRDIFF@@": prdiff.rstrip("\n"), "@@FIXDIFF@@": fixdiff.rstrip("\n")}
    for k in blocks: assert text.count(k) == 1, k
    # The structure is checked on the template, before pasting: a pasted review, answer or diff may quote a header line.
    check_conference_request(text, pr, head, rounds)
    assert all(v.strip() for v in blocks.values()), "a block of the request is empty"
    # One pass, so a pasted block that holds marker-like text (a PR that changes the request texts) stays as it is.
    return re.sub("|".join(map(re.escape, blocks)), lambda m: blocks[m.group(0)], text)


def first_line(pr, head):
    return f"Conferência do PR #{pr} no head {head}"


def check_conference_request(request, pr, head, rounds):
    own = re.split(r"(?m)^===== SUAS REVISÕES =====$", request)   # a line of its own: a pasted diff may quote the header
    assert len(own) == 2, "the request needs exactly one SUAS REVISÕES block"
    assert own[0].count(first_line(pr, head)) == 1, "the request does not name this PR and head as the first line of the answer"
    # Checked before the blocks are pasted, so only the part before them can hold an unfilled marker.
    assert not re.search(r"@@[A-Z_]+@@", own[0]) and "{{" not in own[0], "a marker was left in the request"
    assert f"no máximo {rounds} rodadas" in own[0], "the request names another reading limit"
    blocks = re.split(r"(?m)^===== (SUAS REVISÕES|RESPOSTA DO AUTOR|DIFF DO PR|DIFF DA CORREÇÃO) =====$", request)
    assert tuple(blocks[1::2]) == BLOCKS, "the request needs its four blocks, once each and in order"
    assert [b.strip() for b in blocks[2::2]] == ["@@REVISOES@@", "@@RESPOSTA@@", "@@PRDIFF@@", "@@FIXDIFF@@"], "each block holds only its marker"


def lines_of(text):
    """The answer's lines as written: a CRLF line end is a line end, and one final line break is left out."""
    t = text.replace("\r\n", "\n")
    return (t[:-1] if t.endswith("\n") else t).split("\n")


def conf_check(text, first):
    """The form of a conference answer: its first line, its five closing lines and a verdict that matches the numbers."""
    rows = lines_of(text)
    first_ok = rows[0] == first
    tail = rows[-5:]
    m = [re.fullmatch(p, l) for p, l in zip(PATS, tail)] if len(tail) == 5 else [None]
    if not all(m): return "bad", None, first_ok, [None]
    nums = [int(x.group(1)) for x in m[1:]]
    fmt = "ok" if (m[0].group(1) == "READY") == (sum(nums) == 0) else "incoherent"
    if fmt == "ok" and not first_ok: fmt = "first-line"
    return fmt, nums, first_ok, m


def full_check(text):
    """The form of a complete review: its three closing lines, with CHANGES exactly when there is a finding."""
    tail = lines_of(text)[-3:]
    m = [re.fullmatch(p, l) for p, l in zip(FULL_PATS, tail)] if len(tail) == 3 else [None]
    if not all(m): return "bad", [None]
    v, a = m[0].group(1), int(m[1].group(1))
    return ("ok" if (v == "CHANGES") == (a >= 1) else "incoherent"), m


def again(fmt, first):
    return (f"Sua resposta não está no formato pedido: {WRONG[fmt]}. Envie a resposta inteira de novo (os itens 1 a 4 e o "
            f"fecho), começando exatamente pela linha \"{first}\" e terminando pelas cinco linhas do fecho. Só a resposta que "
            "você enviar agora será lida.")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect is never followed: a request is answered by the server it was sent to, or it fails there, so a request
    that was already sent can never come back as an error of another connection."""
    def redirect_request(self, *args, **kwargs): return None


OPENER = urllib.request.build_opener(NoRedirect)
urllib.request.install_opener(OPENER)   # the program's requests go through urlopen, with this opener


# The shape of the API's reply, as it was sent for both reviewers (GPT-6.1 Terra and Gemini 4 Neon, through OpenRouter) on
# 06/12/2026, in replies with text, reasoning and tool calls, asked with "stream": false (#5536). The reply comes whole, as one
# JSON object, after the blank lines the API sends to keep the connection open while the model works. Every key outside
# these sets, and every value of another type, fails the call: a change in the API stops the reviews, visibly, until this
# program is changed to read it, and never makes a reply be read wrong. A whole reply, read at once, has no pieces to join
# and no order to keep, which a stream had.
REPLY_KEYS = {"id", "object", "created", "model", "provider", "choices", "service_tier", "system_fingerprint", "usage"}
REPLY_NEEDS = {"id", "object", "created", "model", "provider", "choices", "usage"}
CHOICE_KEYS, CHOICE_NEEDS = {"index", "message", "finish_reason", "native_finish_reason", "logprobs"}, {"index", "message", "finish_reason"}
MESSAGE_KEYS = {"role", "content", "reasoning", "reasoning_details", "tool_calls", "refusal"}
DETAIL_KEYS = {"type", "text", "summary", "data", "signature", "format", "id", "index"}
DETAIL_TYPES = {"reasoning.text", "reasoning.summary", "reasoning.encrypted"}
CALL_KEYS, FUNCTION_KEYS = {"index", "id", "type", "function"}, {"name", "arguments"}
USAGE_KEYS = {"prompt_tokens", "completion_tokens", "total_tokens", "cost", "is_byok", "prompt_tokens_details",
              "completion_tokens_details", "cost_details"}
MAX_REPLY_BYTES = 50_000_000   # a whole reply: far above the largest one a call of at most max_tokens can bring
MAX_REFUSAL_BYTES = 8_192   # the largest body of an HTTP refusal (429, or a 4xx other than 408) that can prove it (#5538, Terra)


def _no_constant(name):
    raise ValueError(f"{name} is not a JSON number")


def _one_each(pairs):
    """A JSON object with each key once: a key sent twice (two costs, say) is no reply this program can read (#5536, Terra)."""
    d = {}
    for k, v in pairs:
        if k in d: raise ValueError(f"the key {cut(json.dumps(k), 100)} twice in one object")
        d[k] = v
    return d


# What a check of the reply's shape may raise, on any value the API may send: each is a reply this program does not read.
# decimal.Decimal raises an ArithmeticError (InvalidOperation) on a number like 1e99999999999999999999 (#5536, Gemini N8).
SHAPE_ERRORS = (ValueError, TypeError, KeyError, AttributeError, RecursionError, ArithmeticError)


def _keys(where, d, allowed, needed=frozenset()):
    if not isinstance(d, dict): raise ValueError(f"{where} is not an object")
    extra, missing = set(d) - allowed, set(needed) - set(d)
    if extra: raise ValueError(f"{where} has a key this program does not read: {cut(', '.join(sorted(map(str, extra))), 200)}")
    if missing: raise ValueError(f"{where} lacks {', '.join(sorted(missing))}")


def _text(where, v, empty=True, short=True):
    """A text, or null; a short one (an id, a name, an end reason) is at most MAX_META_CHARS characters."""
    if v is None: return None
    if not isinstance(v, str) or (not empty and not v) or (short and len(v) > MAX_META_CHARS):
        raise ValueError(f"{where} is not a text{' of at most ' + str(MAX_META_CHARS) + ' characters' if short else ''}")
    return v


def _whole(where, v, low=0):
    if isinstance(v, bool) or not isinstance(v, int) or not low <= v < 10**15: raise ValueError(f"{where} is not a whole number in range")
    return v


def _api_error(d, r):
    """A reply that is the API's error. A refusal (a 429, or an error that will not change: 4xx other than 408) that comes
    alone was given before any generation, so nothing was billed; any other error, or one that comes with anything else,
    may come after a generation was started and billed, so its cost is unknown."""
    err = d["error"]
    code = err.get("code") if isinstance(err, dict) else None
    try: shown = cut(json.dumps(err, default=str), 400)
    except SHAPE_ERRORS: shown = "(an error this program cannot show)"
    others = sorted(map(str, set(d) - {"error"}))
    msg = f"API error: {shown}" + (f"; the reply also brought: {cut(', '.join(others), 200)}" if others else "")
    if isinstance(code, int) and not isinstance(code, bool) and 400 <= code < 500 and code != 408 and not others: raise Permanent(msg)
    r["meta"] = r["incomplete"] = True
    raise RuntimeError(msg)


def _refusal_alone(body):
    """Whether the body of an HTTP refusal proves one: one JSON object whose only key is the API's error. Anything else
    (an empty body, one too long or not JSON, one that brings anything with the error, such as an id or a usage) does not,
    and then the cost of the call is unknown, as for any failure that may come after a generation (#5538, Terra)."""
    if len(body) > MAX_REFUSAL_BYTES: return False
    try: d = json.loads(body.decode("utf-8"), parse_float=decimal.Decimal, parse_constant=_no_constant, object_pairs_hook=_one_each)
    except (ValueError, RecursionError, ArithmeticError): return False
    return isinstance(d, dict) and list(d) == ["error"] and d["error"] is not None


def _take_reply(d, r):
    """Checks the API's reply whole, then takes it into r: a reply out of shape fails before any of it is taken."""
    if not isinstance(d, dict): raise ValueError("the reply is not an object")
    if d.get("error") is not None: _api_error(d, r)   # "error": null is no error, and a key out of the shape below
    _keys("the reply", d, REPLY_KEYS, REPLY_NEEDS)
    meta = {k: _text(f"the reply's {k}", d[k], empty=False) for k in ("id", "model", "provider")}
    if None in meta.values(): raise ValueError("the reply lacks its id, model or provider")
    if d["object"] != "chat.completion": raise ValueError(f"the reply's object is {cut(str(d['object']), 100)}")
    _whole("the reply's created", d["created"])
    for k in ("service_tier", "system_fingerprint"): _text(f"the reply's {k}", d.get(k))
    choices = d["choices"]
    if not isinstance(choices, list) or len(choices) != 1: raise ValueError("the reply's choices are not a list of one choice")
    ch = choices[0]
    _keys("the choice", ch, CHOICE_KEYS, CHOICE_NEEDS)
    if type(ch["index"]) is not int or ch["index"] != 0: raise ValueError("the choice's index is not 0")
    if ch.get("logprobs") is not None: raise ValueError("the choice has logprobs")
    finish = _text("the end reason", ch["finish_reason"], empty=False)
    if finish is None: raise ValueError("the reply has no end reason")
    _text("the provider's end reason", ch.get("native_finish_reason"))
    m = ch["message"]
    _keys("the message", m, MESSAGE_KEYS, {"role"})
    if m["role"] != "assistant": raise ValueError("the message's role is not assistant")
    if m.get("refusal") is not None: raise ValueError("the model sent a refusal")
    content = _text("the message's content", m.get("content"), short=False) or ""
    said = _text("the message's reasoning", m.get("reasoning"), short=False)
    # A null list is no list; any other value that is not a list (false, 0, {} or "") is not in the shape.
    details = [] if m.get("reasoning_details") is None else m["reasoning_details"]
    calls = [] if m.get("tool_calls") is None else m["tool_calls"]
    if not isinstance(details, list) or not isinstance(calls, list): raise ValueError("the message's reasoning details or tool calls are not a list")
    blocks = []
    for x in details:
        _keys("a reasoning detail", x, DETAIL_KEYS, {"type", "index"})
        if not isinstance(x["type"], str) or x["type"] not in DETAIL_TYPES: raise ValueError(f"a reasoning detail of type {cut(str(x['type']), 100)}")
        _whole("a reasoning detail's index", x["index"])
        _text("a reasoning detail's id", x.get("id"), empty=False); _text("a reasoning detail's format", x.get("format"), empty=False)
        for k in ("text", "summary", "data", "signature"): _text(f"a reasoning detail's {k}", x.get(k), short=False)
        # Each block goes back to the API with the tool calls as it came, with no null value.
        blocks.append({k: v for k, v in x.items() if v is not None})
    got, ids = [], set()
    for c in calls:
        _keys("a tool call", c, CALL_KEYS, {"id", "type", "function"})
        if "index" in c: _whole("a tool call's index", c["index"])
        if c["type"] != "function": raise ValueError("a tool call's type is not function")
        cid = _text("a tool call's id", c["id"], empty=False)
        fn = c["function"]
        _keys("a tool call's function", fn, FUNCTION_KEYS, FUNCTION_KEYS)
        name = _text("a tool call's name", fn["name"], empty=False)
        args = _text("a tool call's arguments", fn["arguments"], short=False)
        if cid is None or name is None or args is None: raise ValueError("a tool call lacks its id, its name or its arguments")
        # Each call is answered by its id: two calls with one id could not be told apart.
        if cid in ids: raise ValueError("two tool calls with the same id")
        ids.add(cid); got.append({"id": cid, "name": name, "args": args})
    usage = d["usage"]
    _keys("the usage", usage, USAGE_KEYS, {"cost"})
    for k in ("prompt_tokens", "completion_tokens", "total_tokens"):
        if k in usage: _whole(f"the usage's {k}", usage[k])
    if "is_byok" in usage and not isinstance(usage["is_byok"], bool): raise ValueError("the usage's is_byok is not true or false")
    for k in ("prompt_tokens_details", "completion_tokens_details", "cost_details"):
        if usage.get(k) is not None and not isinstance(usage[k], dict): raise ValueError(f"the usage's {k} is not an object")
    cost = usage["cost"]
    # The cost as the API wrote it, in decimal (parse_float), within a range the API's costs never leave (#5526, #5529).
    if isinstance(cost, bool) or not isinstance(cost, (decimal.Decimal, int)) or cost < 0 or \
            (isinstance(cost, decimal.Decimal) and (cost.as_tuple().exponent < -100 or cost.adjusted() >= 15)) or \
            (isinstance(cost, int) and cost >= 10**15):
        raise ValueError("the usage's cost is not a number of dollars in range")
    # All of it is checked: it is taken, in one step, with Ctrl-C held, and marked whole last, so an interruption finds
    # either none of it taken or all of it, its usage and exact cost included (#5538, Gemini).
    taken_usage = {**{k: usage[k] for k in ("prompt_tokens", "completion_tokens", "total_tokens") if k in usage}, "cost": float(cost)}
    mask = getattr(signal, "pthread_sigmask", None)
    old = mask(signal.SIG_BLOCK, {signal.SIGINT}) if mask else None
    try:
        r["gen"], r["served"], r["provider"] = meta["id"], meta["model"], meta["provider"]
        r["text"], r["reasoning"], r["calls"], r["finish"] = content, blocks, got, finish
        # Reasoning sent as plain text too is generation data: it is kept, and the log records it (#5538, Terra). It is
        # not sent back: the blocks are what the API takes back with the tool calls.
        if said: r["meta"], r["said"] = True, said
        r["usage"], r["cost_exact"] = taken_usage, cost
        r["whole"] = True   # read and checked whole: an interruption from here on records it as the reply it is (#5538, Terra)
    finally:
        if mask: mask(signal.SIG_SETMASK, old)


class Run:
    def __init__(self, a, request, tools, log, fake=None):
        self.a, self.request, self.tools, self.log, self.fake = a, request, tools, log, fake
        self.decls, self.table = tools.declarations(), tools.table()
        self.tot = {"prompt_tokens": 0, "completion_tokens": 0, "cost": 0.0}
        self.spent = decimal.Decimal(0)   # the same costs, summed in decimal, for the ceiling: no float rounding moves it
        self.gens = []
        self.served = self.provider = None
        self.last_text = ""   # the last answer the reviewer wrote (text with no tool call), kept if the run fails after it
        self.last_in_messages = False   # whether that answer is already in the conversation (asked for again)
        self.cost_unknown = False   # a call was paid for but its cost was never read: the total is then a lower bound
        self.called = False   # whether a request was ever about to be sent: before it, a failure leaves nothing to record
        # The loop's own counts live here, so a run that fails keeps them in its record.
        self.turn, self.forced, self.nudges, self.asked_again, self.finish = 0, False, 0, [], None
        self.messages = [{"role": "user", "content": request}]

    @staticmethod
    def new_reply():
        return {"text": "", "calls": [], "usage": {}, "cost_exact": None, "served": None, "provider": None, "gen": None, "reasoning": [], "finish": None, "meta": False, "incomplete": False, "said": None, "whole": False}

    @staticmethod
    def has_data(r):
        """Whether a reply brought any generation data: then it was, or may have been, paid for."""
        # A model, provider or id that came but could not be kept (not a text) counts too (#5531, Terra N5).
        return bool(r["text"] or r["calls"] or r["gen"] or r["usage"] or r["reasoning"] or r["served"] or r["provider"] or r["finish"] or r.get("meta"))

    def _call(self, tool_choice=None, r=None):
        # The reply is filled in r once it is read whole and checked; r is the caller's, so it sees what came on a failure.
        r = self.new_reply() if r is None else r
        if self.fake is not None:
            # Rehearsal: the next canned reply, with no network call and no cost beyond the canned one.
            if not self.fake: raise SystemExit("FAILED: the canned replies ran out")
            f = self.fake.pop(0)
            # A canned end reason is held to the rule of the API's (#5533, Terra N17): a text of at most MAX_META_CHARS.
            fin = f.get("finish", "stop")
            if fin is not None and not (isinstance(fin, str) and len(fin) <= MAX_META_CHARS):
                raise RuntimeError(f"the canned reply has a finish_reason that is not a text of at most {MAX_META_CHARS} characters")
            if f.get("raise"):
                # A rehearsed broken reply: what was taken before the break, then the error.
                r.update({k: v for k, v in f.get("partial", {}).items()})
                raise RuntimeError(f["raise"])
            # A canned cost written as a string is the exact text the API would send (for the costs a float cannot hold).
            c = f.get("cost", 0)
            r.update({"text": f.get("text", ""), "usage": {"prompt_tokens": 0, "completion_tokens": 0, "cost": float(c)},
                    "cost_exact": decimal.Decimal(c) if isinstance(c, str) else None,
                    "calls": [{"id": f"call_{len(self.messages)}_{i}", "name": c["name"], "args": json.dumps(c.get("args", {}))} for i, c in enumerate(f.get("calls", []))],
                    "served": "fake", "provider": "fake", "gen": None, "reasoning": [], "finish": f.get("finish", "stop")})
            return r
        body = {"model": self.a.model, "messages": self.messages, "stream": False, "provider": self.a.provider, "usage": {"include": True},
                "reasoning": {"effort": EFFORT}, "max_tokens": self.a.max_tokens, "tools": self.decls}
        if tool_choice: body["tool_choice"] = tool_choice
        req = urllib.request.Request(URL, data=json.dumps(body).encode(),
                                     headers={"Authorization": "Bearer placeholder", "Content-Type": "application/json"})
        # The whole reply, read at once and never past MAX_REPLY_BYTES; a break while reading fails the call with nothing
        # taken, and the caller then says its cost is unknown.
        with urllib.request.urlopen(req, timeout=1800) as resp:
            raw = resp.read(MAX_REPLY_BYTES + 1)
        self._take(raw, r)
        return r

    @staticmethod
    def _take(raw, r):
        """Reads the API's reply strictly: the blank lines that keep the connection open, one JSON object in the shape both
        reviewers' replies had when it was checked (REPLY_KEYS and the sets after it), with each key once, and nothing
        after it but blank space. Anything else fails the call with nothing of it taken, and the reply counts as one that
        may have been paid for, so its cost is unknown (#5536)."""
        try:
            if len(raw) > MAX_REPLY_BYTES: raise ValueError(f"the reply is larger than {MAX_REPLY_BYTES:,} bytes")
            try: text = raw.decode("utf-8")
            except UnicodeDecodeError: raise ValueError("the reply is not UTF-8") from None
            try: d = json.loads(text, parse_float=decimal.Decimal, parse_constant=_no_constant, object_pairs_hook=_one_each)
            # A number decimal cannot hold raises an ArithmeticError, not a ValueError (#5536, Gemini N8).
            except (ValueError, RecursionError, ArithmeticError) as e: raise ValueError(f"the reply is not one JSON object ({type(e).__name__}: {cut(str(e), 300)})") from None
            _take_reply(d, r)
        except SHAPE_ERRORS as e:
            r["meta"] = r["incomplete"] = True
            # The API's error, if the reply has one, is shown too, wherever it is in the reply, even when the reply failed
            # the check before its error was read (a key twice, say): only to say what happened; the call still fails as a
            # reply not read, its cost unknown, never as a refusal (#5536, Terra N26). The whole failure stays within the
            # 1,500 characters call() keeps: 600 + 300 + 350, each with its cut note, and the words around them.
            said = ""
            try:
                plain_ = json.loads(raw.decode("utf-8"), parse_float=decimal.Decimal, parse_constant=_no_constant)
                if isinstance(plain_, dict) and plain_.get("error") is not None:
                    said = "; the API's error in it: " + cut(json.dumps(plain_["error"], default=str), 350)
            except SHAPE_ERRORS: pass
            raise RuntimeError(f"the API sent a reply this program does not read: {cut(str(e), 600)}; the reply starts: "
                               f"{cut(raw[:2000].decode('utf-8', 'replace').strip(), 300)}{said}") from None

    def account(self, r, turn, tool_choice, note=None, dropped=None):
        # What the call brought is recorded first (its id, who served it, the answer, the cost), and the log line last,
        # whatever happens, so a reply that stops the run, or a log that cannot be written, loses none of it.
        usage = r["usage"] if isinstance(r["usage"], dict) else {}
        r["accounted"] = True   # recorded: an error from here on never records it twice
        self.finish = r["finish"]   # the end reason of the last call made, which a failed run records
        if r["gen"]: self.gens.append(r["gen"])
        self.served, self.provider = r["served"] or self.served, r["provider"] or self.provider
        # An answer is kept before the cost is checked, so a run that stops here keeps it: text with no tool call, or
        # the text of the concluding call sent with no tools, whose stray calls are never answered.
        if r["text"].strip() and (not r["calls"] or tool_choice == "none"): self.last_text, self.last_in_messages = r["text"], False
        for k in ("prompt_tokens", "completion_tokens"):
            v = usage.get(k)
            # A whole number below 10**15, like a cost: never a float (1e308 twice is infinity) and never one so long that the
            # record could not be written (#5529, Terra and Gemini).
            if isinstance(v, int) and not isinstance(v, bool) and 0 <= v < 10**15: self.tot[k] += v
        cost = usage.get("cost")
        try:
            # A reply accepted by the server that brought no generation data at all (no text, call, id, usage,
            # reasoning, model, provider or end reason) may still have been billed, and nothing says what it cost: it is never sent again, and the run stops.
            if not self.has_data(r):
                self.cost_unknown = True
                raise SystemExit("FAILED: the reply brought no generation data: whether it was billed, and what it cost, is unknown, so it is not sent again")
            if isinstance(cost, bool) or not isinstance(cost, (int, float)) or not math.isfinite(cost):
                self.cost_unknown = True
                raise SystemExit("FAILED: the reply's usage has no cost: the spending cap cannot be applied")
            # The cost as the API wrote it, in decimal; the float is only what the record shows.
            exact = r.get("cost_exact")
            if isinstance(exact, bool) or not isinstance(exact, (decimal.Decimal, int)) or (isinstance(exact, decimal.Decimal) and not exact.is_finite()):
                exact = decimal.Decimal(repr(float(cost)))
            # A negative cost is no cost: summed, it would lower the spending and hide the cap (#5526, Terra).
            if cost < 0 or exact < 0:
                self.cost_unknown = True
                raise SystemExit("FAILED: the reply's usage has a negative cost: the spending cap cannot be applied")
            # The sum is exact (EXACT traps any rounding), so a cost is kept within a range the API's costs never leave:
            # at most 100 decimal places and below US$ 10**15, so no sum of them can overflow either (#5526, Gemini). Out of
            # it, it is no cost (#5529, Terra).
            # A zero is held to the same range: 0e-500 is no cost either (#5529, Terra and Gemini).
            exact = decimal.Decimal(exact)
            if exact.as_tuple().exponent < -100 or exact.adjusted() >= 15:
                self.cost_unknown = True
                raise SystemExit("FAILED: the reply's cost is out of any real range: the spending cap cannot be applied")
            spent = EXACT.add(self.spent, exact)   # summed first: a failure here changes neither total
            self.tot["cost"] += float(cost); self.spent = spent
            r["costed"] = True
            # A reply this program could not read may have billed more than the cost it read.
            if r.get("incomplete"): self.cost_unknown = True
        finally:
            # The partial text and calls of a cut reply are kept here, marked as dropped: never taken for an answer.
            self.log.write(json.dumps({"turn": turn, "gen": r["gen"], "served": r["served"], "provider": r["provider"], "usage": usage,
                                       "finish": r["finish"], "tool_choice": tool_choice, "note": note,
                                       "calls": [(c["name"], c["args"][:300]) for c in r["calls"]], "text_chars": len(r["text"]),
                                       "reasoning_blocks": [x.get("type") for x in r["reasoning"]],
                                       **({"reasoning_text": r["said"]} if r.get("said") else {}),
                                       **({"dropped": dropped} if dropped else {})}) + "\n"); self.log.flush()

    def call(self, turn, tool_choice=None):
        # A request is sent once, never again: whatever fails, the run stops there, and it is still recorded and published,
        # and a new run may be made (RA (c)). So every request sent is a turn, the turn ceiling bounds the requests, and a
        # run makes at most one call of unknown cost. A failure that may come after the provider started, and billed, a
        # generation leaves the cost possibly incomplete: any failure but a 429 or an error that will not change (4xx other
        # than 408), which refuse the request before any generation, also when the API gives them in its reply alone.
        # A reply that came but could not be read was, or may have been, paid for: it is recorded as a cut reply, with
        # its cost said to be unknown. Then the run stops. An interruption records what came, then goes on.
        r = self.new_reply()
        self.called = True
        try:
            r = self._call(tool_choice, r)
            self.account(r, turn, tool_choice, note=None if (r["text"].strip() or r["calls"]) else "empty reply")
            return r
        except Permanent as e:
            # The API refused the request in its reply, with nothing else: nothing was generated or billed.
            self.stop(r, turn, tool_choice, f"FAILED: {e}", empty_may_bill=False)
        except urllib.error.HTTPError as e:
            # A redirect (3xx) is never followed (NoRedirect): it is the answer of the server the request reached.
            # A refusal code says nothing was generated only when its body says so: the API's error, alone (#5538, Terra).
            # The cost is set unknown before the body is read, so a body that cannot be read, or an interruption while it is
            # read, leaves it unknown; a body that proves the refusal gives the run back the state it had.
            refusal_code = e.code == 429 or (400 <= e.code < 500 and e.code != 408)
            self.finish = None
            was_unknown, self.cost_unknown, refused = self.cost_unknown, True, False
            try:
                # Never more than this is read: an error body may be huge (#5526, Gemini).
                body = e.read(MAX_REFUSAL_BYTES + 1 if refusal_code else 600)
                detail = body[:600].decode("utf-8", "replace")
                refused = refusal_code and _body_whole(e, body) and _refusal_alone(body)
            except Exception as x: detail = f"(its body could not be read: {type(x).__name__})"
            if refused: self.cost_unknown = was_unknown
            self.stop(r, turn, tool_choice, f"FAILED: HTTP {e.code}: {detail}" + ("" if refused else
                      ": the provider may have started, and billed, a generation whose cost was never read"), empty_may_bill=not refused)
        except (OSError, RuntimeError, http.client.HTTPException, ValueError) as e:
            # Long enough for a failure of the reply's shape whole: its reason (at most 600 characters) and the start of
            # the reply (at most 300) (#5536, Terra).
            why = f"{type(e).__name__}: {str(e)[:1500]}"
            # Whatever broke (reading the reply, or writing the log), what came is recorded once (settle), and the run stops:
            # the request is never sent again, even when the cost of what came was read.
            if r.get("accounted") or self.has_data(r): self.stop(r, turn, tool_choice, f"FAILED: {why}: the reply broke, so the request is not sent again")
            self.stop(r, turn, tool_choice, f"FAILED: {why}: the request may have been started, and billed, with its cost never read")
        except SystemExit:
            raise
        except Exception as e:
            # An error nobody expected, while reading the reply: the run stops, with what came recorded.
            self.stop(r, turn, tool_choice, f"FAILED: {type(e).__name__}: {str(e)[:300]}")
        except BaseException:
            # An interruption (Ctrl-C): what came is recorded, and an unknown cost is said, before it goes on.
            self.settle(r, turn, tool_choice, "interrupted")
            raise

    def settle(self, r, turn, tool_choice, why, empty_may_bill=True):
        """Records a call that ended in an error. A reply already recorded is not recorded again; one that brought
        generation data is recorded as cut, with its cost if it came; one with no data may still have been billed (unless
        empty_may_bill is false). Returns True when this call's cost is unknown, and then says so in the record."""
        if r.get("accounted"):
            unknown = not r.get("costed")
        elif r.get("whole"):
            # Read and checked whole before the failure (an interruption between reading and recording it): it is the reply
            # it is, its answer kept, never a cut one (#5538, Terra).
            # Its tool calls are never run: they and its text go to the log, marked as dropped (#5538, Terra N12).
            dropped = {"text": r["text"], "calls": [(c["id"], c["name"], c["args"]) for c in r["calls"]]} if r["calls"] else None
            try: self.account(r, turn, tool_choice, note=why, dropped=dropped); unknown = not r.get("costed")
            except (SystemExit, Exception): unknown = not r.get("costed")
        elif self.has_data(r):
            try: self.cut(r, turn, tool_choice, why); unknown = False
            except (SystemExit, Exception): unknown = not r.get("costed")   # a cost counted before the failure is known
        else:
            self.finish = None   # this call brought no end reason; the previous call's is not its
            unknown = empty_may_bill
        if unknown: self.cost_unknown = True
        return unknown

    def stop(self, r, turn, tool_choice, why, empty_may_bill=True):
        """A failure that ends the run. What came is recorded (settle), and the reason given is the failure's own,
        saying when that call's cost is unknown."""
        if self.settle(r, turn, tool_choice, why, empty_may_bill): why += "; the cost of this call is unknown"
        raise SystemExit(why)

    def cut(self, r, turn, tool_choice, why):
        """A reply that broke after generation data arrived (it came but could not be read, or recording it failed):
        recorded, with its cost if it was read, as an empty reply. Its text and calls go to the log, marked as dropped, and
        are never taken for an answer."""
        dropped = {"text": r["text"], "calls": [(c["id"], c["name"], c["args"]) for c in r["calls"]]} if (r["text"] or r["calls"]) else None
        r["text"], r["calls"] = "", []
        r["finish"] = r["finish"] or "cut"
        self.account(r, turn, tool_choice, note=f"reply cut: {why}", dropped=dropped)
        return r

    def answer_calls(self, r, refuse=False):
        # The reviewer's reasoning blocks of the turn go back unchanged with its tool calls, as the providers ask for a
        # tool-calling conversation, so the reviewer continues its own line of thought.
        self.messages.append({"role": "assistant", "content": r["text"] or None,
                              **({"reasoning_details": r["reasoning"]} if r["reasoning"] else {}),
                              "tool_calls": [{"id": c["id"], "type": "function", "function": {"name": c["name"], "arguments": c["args"]}} for c in r["calls"]]})
        used, sizes, n, round_cut = 0, [], len(r["calls"]), False
        for k, c in enumerate(r["calls"]):
            # What this call may return: the round's limit, less what is used and the room kept for a refusal of each call
            # after it. A call that cannot get a cut result is refused without running its tool, and every call after a
            # cut one is refused, so the round's results stay within its limit.
            room = MAX_ROUND_CHARS - used - len(OVER_ROUND) * (n - k - 1)
            if refuse: result = REFUSED
            elif round_cut or room <= len(CUT_ROUND): result = OVER_ROUND
            else:
                try:
                    if c["name"] not in self.table: raise ValueError(f"no tool named {c['name']!r}")
                    result = self.table[c["name"]](**json.loads(c["args"] or "{}"))
                except Exception as e: result = f"error: {e}"
                # A result that would take the round past what it may return is cut on a line boundary and says so.
                if len(result) > room:
                    keep = result[:room - len(CUT_ROUND)]
                    result = (keep[:keep.rfind("\n")] if "\n" in keep else "") + CUT_ROUND; round_cut = True
            # A refusal that would itself pass the limit (only in a turn of more than about 1,785 calls) is left empty, so the
            # round's results never pass it.
            if used + len(result) > MAX_ROUND_CHARS: result = ""
            # A file name that is not UTF-8 comes from the copies as a lone surrogate. It stays one: the JSON of the
            # request and of the run's files escapes it (\udcff), and the name the reviewer sends back is read into the
            # same surrogate, so the tools open that very file; a name written with a backslash is escaped otherwise.
            used += len(result); sizes.append((c["name"], len(result), "[cut" in result[-400:] or result == OVER_ROUND))
            self.messages.append({"role": "tool", "tool_call_id": c["id"], "content": result})
        self.log.write(json.dumps({"results": sizes}) + "\n"); self.log.flush()

    def loop(self, conclude, first):
        """Returns (final text, how it ended, finish reason, turns, forced conclusion, nudges, formats asked again)."""
        a, conference = self.a, self.a.mode == "conference"
        final, ended, empties = "", "?", 0

        def empty(r):
            # An empty reply is paid for and is a turn: it is tried again by the next turn, under the ceilings and with the
            # notice. Never when it ended for length, which the same request would only repeat; three in a row stop the run.
            if r["text"].strip() or r["calls"]: return False
            why = f"(finish={r['finish']})"
            if r["finish"] == "length": raise SystemExit(f"FAILED: the reply ended for length with no text and no tool call {why}")
            if last: raise SystemExit(f"FAILED: the concluding reply was empty {why}")
            if empties >= 2: raise SystemExit(f"FAILED: three empty replies in a row {why}")
            return True

        # self.turn counts every request sent (a request is never sent again), so the turn ceiling bounds the requests;
        # each pass of the loop is one turn more, and the turn at the ceiling ends it.
        while True:
            turn = self.turn = self.turn + 1
            # "Passed 85%" (RA (c)), summed and compared in decimal, so no float rounding moves it (#5526, Terra A7).
            by_budget = self.spent > EXACT.multiply(decimal.Decimal("0.85"), decimal.Decimal(repr(float(a.budget))))
            by_turns = turn >= a.max_turns
            last = by_budget or by_turns
            if last:
                # After a request for the form, the notice goes in the same message: two user messages never follow each other.
                if self.messages[-1]["role"] == "user": self.messages[-1] = {"role": "user", "content": self.messages[-1]["content"] + "\n\n" + conclude}
                else: self.messages.append({"role": "user", "content": conclude})
            # The concluding turn is sent exactly like the others (same tools, no tool_choice), so the provider's cached
            # prefix still matches. Only if the reviewer calls a tool anyway are its calls refused and one more turn sent
            # with tool_choice "none", which some providers serve without the cache.
            r = self.call(turn)
            # A reply the API ended for an abnormal reason (a content filter, an error) ends the run at once, even an
            # empty one: it is never asked again, so a later answer cannot make the run look ended by itself.
            if not last and r["finish"] not in NORMAL_ENDS:
                # An empty one leaves the last answer the reviewer wrote, if any, as the answer, still not counted. Its text,
                # even one that came with tool calls, is the answer then, and so goes into the conversation.
                if r["text"].strip(): self.last_text, self.last_in_messages = r["text"], False
                self.finish = r["finish"]; final = self.last_text; ended = "stopped"; break
            # A reply cut by its length that came with tool calls may have cut a call or the text before it: its calls are
            # never run, and the run ends there as cut by tokens; its text, if any, is the answer, still not counted (#5526, Terra).
            if r["finish"] == "length" and r["calls"]:   # also on the concluding turn (#5526, Terra A2 and Gemini N1)
                if r["text"].strip(): self.last_text, self.last_in_messages = r["text"], False
                self.finish = r["finish"]; final = self.last_text; ended = "tokens"; break
            # On the concluding turn, a reply the API ended for an abnormal reason (a content filter, an error, no end
            # reason) that came with tool calls is not answered either: its calls may be cut, and no further call is sent
            # past the ceiling. Its text, if any, is the answer, still not counted; the run is cut by the ceiling (#5533, Gemini).
            if last and r["calls"] and r["finish"] not in NORMAL_ENDS:
                if r["text"].strip(): self.last_text, self.last_in_messages = r["text"], False
                self.finish = r["finish"]; final = self.last_text; ended = "budget" if by_budget else "turns"; break
            if empty(r):
                empties += 1; continue
            empties = 0
            if last and r["calls"]:
                self.forced = True
                self.answer_calls(r, refuse=True)
                turn += 1; self.turn = turn   # the turn with no tools is a turn, as the log counts it
                r = self.call(turn, "none")
                empty(r)    # an empty reply here is an empty concluding reply
                # The reply to the call with no tools must bring text: tool calls alone are not an answer. Calls that
                # come with text are not answered (they are in the log), and the text is the answer.
                if not r["text"].strip(): raise SystemExit("FAILED: the concluding reply, sent with no tools, brought no text")
            self.finish = r["finish"]
            if last:
                final = r["text"]; ended = "budget" if by_budget else "turns"; break
            if not r["calls"]:
                fmt_now = conf_check(r["text"], first)[0] if conference else full_check(r["text"])[0]
                if fmt_now != "ok" and self.finish == "stop" and self.nudges < 2:
                    self.nudges += 1; self.asked_again.append(fmt_now)
                    self.messages.append({"role": "assistant", "content": r["text"]}); self.last_in_messages = True
                    self.messages.append({"role": "user", "content": again(fmt_now, first) if conference else NUDGE})
                    continue
                final = r["text"]; ended = "natural"; break
            self.answer_calls(r)
        # The final answer goes into the conversation here, once, unless it is already in it: an answer asked again for its
        # form is. Then a run stopped by an empty abnormal reply, which keeps that answer, ends on the request that followed it.
        if final and not self.last_in_messages:
            self.messages.append({"role": "assistant", "content": final}); self.last_in_messages = True
        # A final reply that ended for length was cut by the token limit: the run is a cut run, like one cut by turns or cost.
        if self.finish == "length": ended = "tokens"
        # A final reply the API ended for another reason than a normal end (a content filter, an error) did not end by
        # itself: it is recorded as stopped, and its READY does not count.
        elif ended == "natural" and self.finish != "stop": ended = "stopped"
        return final, ended, self.finish, self.turn, self.forced, self.nudges, self.asked_again


def parse(argv):
    p = argparse.ArgumentParser(description="One review of one PR by one outside model, by API (AGENTS.md, RA (c)).")
    p.add_argument("mode", choices=("full", "conference"))
    p.add_argument("--git", required=True, help="the repository's git folder, holding the PR's commits")
    p.add_argument("--pr", required=True, type=int)
    p.add_argument("--head", required=True)
    p.add_argument("--base", required=True)
    p.add_argument("--reviewed", help="conference: the reviewed head (DC, 'Quatro termos')")
    p.add_argument("--answer", help="conference: the author's answer, as published")
    p.add_argument("--review", action="append", default=[], help="conference: completa|conferencia|focal[!why]:<sha>=<file>, oldest first")
    p.add_argument("--model", required=True)
    p.add_argument("--provider", required=True, type=json.loads, help="OpenRouter provider routing, as JSON")
    p.add_argument("--max-tokens", required=True, type=int)
    p.add_argument("--budget", required=True, type=float, help="the cost ceiling of this run, in US dollars")
    p.add_argument("--max-turns", required=True, type=int, help="the turn ceiling; the request names it minus one as rounds")
    p.add_argument("--out", required=True)
    p.add_argument("--label", required=True)
    p.add_argument("--fake", help="canned replies (JSON), for a rehearsal with no network call")
    a = p.parse_args(argv)
    full_sha = re.compile(r"[0-9a-f]{40}")
    for name in ("head", "base") + (("reviewed",) if a.mode == "conference" else ()):
        if not full_sha.fullmatch(getattr(a, name) or ""): p.error(f"--{name} must be a full 40-character commit")
    if a.mode == "conference" and not (a.answer and a.review): p.error("a conference needs --answer and at least one --review")
    if a.mode == "full" and (a.reviewed or a.answer or a.review): p.error("--reviewed, --answer and --review belong to a conference")
    if not math.isfinite(a.budget) or a.budget <= 0 or a.max_turns < 2 or a.max_tokens <= 0: p.error("the ceilings must be finite and positive, and --max-turns at least 2")
    if not re.fullmatch(r"[A-Za-z0-9_.-]+", a.label): p.error("--label: letters, digits, _ . - only")
    return a


def main(argv=None):
    a = parse(argv if argv is not None else sys.argv[1:])
    os.makedirs(a.out, exist_ok=True)
    out = os.path.join(a.out, a.label)
    rounds = a.max_turns - 1
    first = first_line(a.pr, a.head)
    if a.mode == "full":
        request = full_request(open(os.path.join(ROOT_REPO, FULL_REQUEST), encoding="utf-8").read(), a.pr, a.head, a.base, rounds,
                               diff(a.git, a.base, a.head))
        head_is = "the PR's code"
    else:
        request = conference_request(open(os.path.join(ROOT_REPO, CONFERENCE_REQUEST), encoding="utf-8").read(), a.pr, a.head,
                                     a.reviewed, a.base, rounds, [review_block(s, a.pr) for s in a.review],
                                     open(a.answer, encoding="utf-8", newline="").read(), diff(a.git, a.base, a.reviewed),
                                     diff(a.git, a.reviewed, a.head))
        head_is = "the current head: the PR with the author's correction"
    conclude = notices()[a.mode]
    fake = json.load(open(a.fake, encoding="utf-8")) if a.fake else None   # read before the label is taken
    trees = out + "-trees"
    # A run never writes over a file it did not make: if any of its files or its trees folder is already there (another
    # run's, or one left by a run that was stopped), it is refused, and every file below is created only if absent.
    taken = [p for p in [out + x for x in ("-run.json", "-request.md", "-answer.md", "-messages.json", "-log.jsonl")] + [trees] if os.path.lexists(p)]
    if taken: raise SystemExit(f"{taken[0]} already exists: a run never writes over another run's files; use another label or folder")
    # The label is taken at once, atomically: the record is created empty, and a second run with the same label, even
    # one started at the same moment, is refused before it writes anything.
    # The record's room is reserved now, before anything is paid for, and the record stays open: it is written into that
    # room at the end, with no new opening of the file, so a disk that fills during the run, or a umask that gives the
    # owner no read, still takes it (#5529, Terra and Gemini). With no room, the run is refused here, and the label given
    # back. A Ctrl-C is held from before the file is made until the run's own cleanup can give the label back.
    room = RECORD_FIXED + RECORD_PER_TURN * a.max_turns + ANSWER_ROOM
    mask = getattr(signal, "pthread_sigmask", None)
    if mask: mask(signal.SIG_BLOCK, {signal.SIGINT})
    fd = None
    try:
        fd = os.open(out + "-run.json", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
        reserve(fd, room)
    except BaseException as e:
        if fd is not None:
            os.close(fd)
            try: os.remove(out + "-run.json")
            except OSError: pass
        if mask: mask(signal.SIG_UNBLOCK, {signal.SIGINT})
        if isinstance(e, FileExistsError): raise SystemExit(f"{out}-run.json already exists: use another label for a new run")
        if isinstance(e, OSError): raise SystemExit(f"no room for the run's record ({e}): the run was not started")
        raise
    made, opened, trees_made, run, interrupt, log = [out + "-run.json"], [], [], None, None, None
    # A Ctrl-C that comes while the run's files and record are written waits until the record is written, and is raised
    # then: the record of a run that sent a request is never left empty by it (#5526, Terra). Before that, it interrupts
    # the run as before, and the run is recorded as failed.
    held = {"on": False, "came": False}
    def on_sigint(signum, frame):
        if held["on"]: held["came"] = True
        else: raise KeyboardInterrupt()
    try: old_sigint = signal.signal(signal.SIGINT, on_sigint)
    except ValueError: old_sigint = None   # not the main thread, where no handler can be set: the default stays
    try:
        start = time.time()
        try:
            if mask: mask(signal.SIG_UNBLOCK, {signal.SIGINT})   # a Ctrl-C held until now comes here, where the label is given back
            # Each file and the trees folder are made and recorded in one step, so a Ctrl-C never leaves one unrecorded.
            make_trees(a.git, a.head, a.base, trees, owned=trees_made)
            with _create(out + "-request.md", made, opened, encoding="utf-8", newline="") as f:   # newline="": written byte for byte
                f.write(request)
            log = _create(out + "-log.jsonl", made, opened, encoding="utf-8")
            run = Run(a, request, Tools(trees, head_is), log, fake)
            final, ended, finish, turn, forced, nudges, asked_again = run.loop(conclude, first)
            failure = None
            held["on"] = True
        except BaseException as e:
            held["on"] = True
            if run is None or not run.called:
                # Nothing was sent: what this run made is removed, and the label is given back.
                for f_ in opened:
                    try: f_.close()
                    except Exception: pass   # the original error is the one raised; what the run made is removed anyway
                if trees_made: shutil.rmtree(trees, ignore_errors=True)
                os.close(fd); fd = None
                for p in made:
                    try: os.remove(p)
                    except OSError: pass
                raise
            # A run that failed after a request was sent (an API error, a refused key, empty replies, an unexpected error,
            # an interruption) is still recorded and published, with the reason (RA (c)); the last answer the reviewer wrote
            # before the failure, if any, is kept and published as its text. An interruption is raised again once recorded.
            if not isinstance(e, (SystemExit, Exception)): interrupt = e
            failure = str(e) if isinstance(e, SystemExit) else f"{type(e).__name__}: {e}"
            # What the loop had counted is kept: the turns, the forced conclusion, the requests for the form.
            final, ended, finish, turn, forced, nudges, asked_again = run.last_text, "failed", run.finish, run.turn, run.forced, run.nudges, run.asked_again
        # A log that cannot be closed (its last lines could not be written: a full disk) never stops the record: the trees
        # are still removed and the record is still written, and it says the log is incomplete.
        try: log.close()
        except Exception as e: failure = (failure + "; " if failure else "") + f"the log could not be closed, so it may lack its last lines: {type(e).__name__}: {e}"
        shutil.rmtree(trees, ignore_errors=True)
        final = whole(final)
        # The final answer is added to the conversation unless this very answer is already in it (the loop adds the answer it
        # ends with, and an answer asked for again is in it); an earlier answer with the same words does not count.
        # The JSON files are written with every character outside ASCII escaped, so no text can stop their writing.
        # A file that cannot be created (one put there by another process after the check above, a full disk) never stops
        # the record: the record is written below whatever happens here, says which file failed and, if it is the answer,
        # holds the answer itself, so the run can still be published. A file already there is never written over.
        unwritten = []
        try:
            with open(out + "-messages.json", "x", encoding="utf-8") as f:
                json.dump(run.messages + ([{"role": "assistant", "content": final}] if final and not run.last_in_messages else []), f)
        except Exception as e: unwritten.append(f"{out}-messages.json: {type(e).__name__}: {e}")
        answer_kept = None
        try:
            with open(out + "-answer.md", "x", encoding="utf-8", newline="") as f: f.write(final)   # its SHA-256 is of these exact bytes
        except Exception as e: unwritten.append(f"{out}-answer.md: {type(e).__name__}: {e}"); answer_kept = final
        if unwritten: failure = (failure + "; " if failure else "") + "files not written: " + "; ".join(unwritten)
        fmt, conference, verdict, findings, preexisting = "bad", None, None, None, None
        try:
            if a.mode == "conference":
                fmt, nums, first_ok, m = conf_check(final, first)
                # A READY only counts when the run ended by itself: a run cut by a limit did not read all it was asked to.
                conference = {"open": nums[0], "undefined": nums[1], "new": nums[2], "outside": nums[3], "first_line_ok": first_ok,
                              "ready_counts": m[0].group(1) == "READY" and fmt == "ok" and ended == "natural"} if all(m) else None
                verdict = m[0].group(1) if all(m) else None
            else:
                fmt, m = full_check(final)
                verdict, findings, preexisting = (m[0].group(1), int(m[1].group(1)), int(m[2].group(1))) if all(m) else (None, None, None)
        except Exception as e:
            # The record is always written: an answer that cannot be read is out of form, with the reason.
            fmt, conference, verdict, findings, preexisting = "bad", None, None, None, None
            failure = failure or f"the answer could not be read: {type(e).__name__}: {e}"
        # The program's SHA-256 is the code that was loaded; a file changed during the run is recorded as changed.
        # A file that is gone or cannot be read counts as changed; the record is still written.
        try: program_now = sha256(open(os.path.abspath(__file__), "rb").read())
        except OSError: program_now = None
        summary = {"mode": a.mode, "pr": a.pr, "head": a.head, "base": a.base, "reviewed": a.reviewed, "label": a.label,
                   "model": a.model, "served": cut(run.served), "provider": cut(run.provider), "provider_request": a.provider,
                   "max_tokens": a.max_tokens, "budget": a.budget, "max_turns": a.max_turns, "effort": EFFORT,
                   "request_doc": FULL_REQUEST if a.mode == "full" else CONFERENCE_REQUEST, "conference": conference,
                   "finish": cut(finish), "asked_again": asked_again, "turns": turn, "ended": ended, "forced_conclusion": forced,
                   "nudges": nudges, "failure": cut(failure, 4000), "secs": int(time.time() - start), "format": fmt, "verdict": verdict,
                   "findings": findings, "preexisting": preexisting, "answer_sha256": sha256(final), "request_sha256": sha256(request),
                   "program_sha256": PROGRAM_SHA256, "program_changed_during_run": program_now != PROGRAM_SHA256, "fake": bool(a.fake),
                   "generations": [cut(g) for g in run.gens], **run.tot, "cost_exact": format(run.spent, "f"), "cost_complete": not run.cost_unknown,
                   **({"answer_text": answer_kept} if answer_kept is not None else {})}
        # The record is made whole before it is written, into the room reserved when the label was taken, through the file
        # kept open since then, and the file is then cut to its size. An answer kept in the record that would not fit in the
        # room is left out, and the record says so. If the disk still refuses it, the whole record is printed, so it can be
        # saved by hand as <label>-run.json and published (#5529, Terra).
        # Whatever value came into it, the record is always JSON: any value JSON cannot hold is kept as its repr (#5531, Terra).
        summary = plain(summary)
        record = json.dumps(summary, indent=1, allow_nan=False).encode("utf-8")
        if len(record) > room and "answer_text" in summary:
            summary.pop("answer_text")
            summary["answer_omitted"] = f"the answer file could not be made, and the answer ({len(final)} characters) did not fit in the record's room"
            record = json.dumps(summary, indent=1, allow_nan=False).encode("utf-8")
        try:
            os.lseek(fd, 0, os.SEEK_SET); write_all(fd, record); os.ftruncate(fd, len(record))
        except OSError as e:
            print("RECORD (save as " + os.path.basename(out) + "-run.json):\n" + record.decode("utf-8"))
            raise SystemExit(f"FAILED: {out}-run.json could not be written ({e}): it is incomplete; the whole record was printed above")
        print(json.dumps({k: summary[k] for k in ("label", "turns", "ended", "secs", "format", "verdict", "findings", "preexisting", "cost")}))
    finally:
        if fd is not None:
            try: os.close(fd)
            except OSError: pass
        if old_sigint is not None: signal.signal(signal.SIGINT, old_sigint)
        if mask: mask(signal.SIG_UNBLOCK, {signal.SIGINT})
    if held["came"] and interrupt is None: interrupt = KeyboardInterrupt()
    if interrupt is not None: raise interrupt
    return summary


if __name__ == "__main__":
    main()
