#!/usr/bin/env python3
"""The read-only copies, the diff, the read tools, the requests, the reading of the API's reply and the request to the
API of the outside review by API (AGENTS.md, rule RA (c)).

For now this file holds what the reviewer is given to read, how one call is sent to the API and how its reply is read:
make_trees writes trees/head and trees/base from each commit's tree (git ls-tree and git cat-file: no .git, no history,
no export attributes), make_diff gives the PR's diff, Tools gives the three read tools over the copies (read_file,
search and list_dir), full_request and conference_request make the requests, whose answers full_check and conf_check
read, and parse_stream reads the text, the tool calls, the reasoning and the cost of the streamed reply of one call to
the API. open_call sends one call in a child process (fetch), which ends itself at the call's deadline, and which the
parent ends at its first wait, read or close after it (a stopped child, while the caller does something else, only
then); open_reply sends the request to the API through it, its body written as JSON within the call's end (json_body),
and handles the reply's status; call_model makes one turn of a review, with a point before each attempt where the run
checks its caps (next_body), each attempt in the record with its cost, or with its cost unknown; prices_of, call_most,
carried_most and spent count what a run spends, from the model's published prices, an attempt whose cost is unknown at
the most its call could cost, or at the cost its reply said when that is more (#5629); RunCheck is the run's point of check before each attempt: it checks each attempt against
its call's max_tokens, sums the spending, decides when the limit notice goes and bounds each call (#5620 A6);
fetch_listing fetches the model's public price listing, with a GET and no key, for prices_of; tool_decls gives the
model the read tools, answer_call answers each call of them and answer_calls a round of calls; links_step gives the
command that checks the links of the copy a test is to run in, and test_steps the commands of one test file's run,
that check first and then the file's own, chosen by the file's name, a .ts file's by a launcher that node reads as
text (RUN_ONE) (RA (e)); limit_notice gives the limit notice of a complete review or of a conference, read from
docs/outside-review-api-limit-notices.md (RA (c)); and run_turns makes the turns of one review, from its request to its
answer, with the read tools, the sending of the limit notice and the answer asked for again (RA (c)); and run_record
reads what run_turns gave and left into the fields of the run's record, and record_comments writes the run's
comments for the PR from them: the reviewer's text under the publisher's line, the record and its annexes (RA (c)).
error_result gives the result of a run an error ended, from what run_turns kept of it. need_plain, held_text,
reviewer_name and served_reasons are the checks a complete review makes that do not depend on its run: the names the
comments write, the texts RA (c) holds by their SHA-256, the reviewers RA (b) names and the model that served each
reply. review_full makes one complete review or one conference (DC (e)), only reading the code or, with tests, running
tests too, from the commits to the record and the comments,
and publishes nothing, and recorded gives them for a run an interruption left in state; main is the command
line ("full", a complete review, and "conference"), which writes the run's record and comments to stdout as one JSON
text (run_json) and publishes
nothing. output_end and fail_lines give what the model gets of a test's output: its end, and the lines that report a
failure (RA (e)); make_test_copy and put_files make the copy a test runs in, from the commit's objects, with the files
the model writes and copies from the other copy and a record of each; and RunGroup, folder_bytes and run_limited bound a
test's run, its memory and processes in control groups of its own, its folder's disk and its time, and end every process
it left; and isolated, launch and own_copy run one step as a user with no privileges, in an empty network namespace, with
an empty environment, a size limit on each file and nothing it can write but its own folder and an empty
/dev/shm (RA (e)); and
TestRuns is the run_test tool, each run in a copy made for it alone, with what the model gets and the run's record,
which Tools and tool_decls offer when they are given one, as review_full gives them for a review with tests. README.md lists what these parts guarantee and what they do not.
"""
import bisect, codecs, ctypes, decimal, errno, fcntl, fractions, functools, hashlib, io, itertools, json, math, os, re, resource, secrets, select, shutil, signal, socket, stat, struct, subprocess, sys, tempfile, threading, time
import unicodedata
import urllib.error, urllib.request

CHUNK = 1 << 20              # git's output is read, and a file copied, this many bytes at a time
DECODE_BYTES = 64 << 10      # every line is checked and decoded this many bytes at a time (at most 1 MiB as text)
MAX_FILES = 100_000          # the entries of one commit's tree, folders included (this repository has under 9,000)
MAX_TREE_BYTES = 16 << 20    # git ls-tree's whole output for one commit (this repository's is under 1 MiB)
MAX_ENTRY_BYTES = 8_192      # one entry of git ls-tree: its mode, kind, ID, size and a path of up to 4,096 bytes
MAX_COPY_BYTES = 1 << 30     # the files of one copy, all together (this repository's are under 100 MiB)
MAX_LINK_BYTES = 4_095       # the target of a link in the copies: the longest Linux takes (PATH_MAX less its end byte)
MAX_DIFF_BYTES = 4 << 20     # the diff of one review, as the reviewer reads it: a bigger one does not fit a request whole
EMPTY_TREES = {"sha1": "4b825dc642cb6eb9a060e54bf8d69288fbee4904",   # git's empty tree in each object format: the
               "sha256": "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321"}   # diff reads attributes from it

NOT_UTF8 = " [not UTF-8 line, shown with ! before it: \\xNN is a byte that is not UTF-8 and \\\\ is one backslash]"


def decoded(raw, errors, doubled=False):
    """raw decoded as UTF-8, at most DECODE_BYTES at a time (with each backslash doubled first, if doubled: then half as
    many bytes of raw at a time, so a doubled piece is never longer either): a character split between two pieces is
    decoded whole, and a backslash is one byte, never part of a longer UTF-8 sequence."""
    decoder, step = codecs.getincrementaldecoder("utf-8")(errors), max(1, DECODE_BYTES // 2) if doubled else DECODE_BYTES
    for i in range(0, len(raw), step):
        part = raw[i:i + step]
        yield decoder.decode(part.replace(b"\\", b"\\\\") if doubled else part)
    yield decoder.decode(b"", final=True)


def shown_line(raw):
    """One line of git's output as the reviewer reads it, in pieces. A UTF-8 line is shown as it is. A line that is not
    UTF-8 is shown with "!" before it, each backslash doubled and each byte that is not UTF-8 written \\xNN, then
    NOT_UTF8: no line of git's diff begins with "!", so such a line never looks like a UTF-8 one, whatever text it holds,
    and it reads back exactly. The line is checked and decoded DECODE_BYTES at a time, so its text is never made whole
    at once."""
    try:
        for _ in decoded(raw, "strict"): pass
    except UnicodeDecodeError:
        yield "!"
        yield from decoded(raw, "backslashreplace", doubled=True)
        yield NOT_UTF8
        return
    yield from decoded(raw, "strict")


# git runs with only this environment, so no variable of the user's (GIT_DIFF_OPTS, GIT_EXTERNAL_DIFF, GIT_DIR,
# GIT_CONFIG_PARAMETERS and the rest) changes what it reads or writes, and it reads neither the system's nor the user's
# configuration: only the repository's own, which make_diff checks.
GIT_ENV = {"PATH": os.defpath, "LC_ALL": "C", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull,
           "GIT_ATTR_NOSYSTEM": "1",   # nor the system's attributes file (/etc/gitattributes)
           "GIT_NO_LAZY_FETCH": "1"}   # nor fetches a missing object, in a git that knows this variable (make_diff and make_trees refuse a partial clone in any case)
# The most memory git may take (or the caller's lower limit). A diff that needs more, as one of a file near 1 GiB does,
# is an error from git, and that review does not run. It bounds git, not the machine: on a machine with less memory free
# than this, the caller sets a lower limit first, which git_limits keeps.
GIT_MEMORY_BYTES = 3 << 30
# The git program is the one the caller's PATH finds, by its full path, so git outside /bin and /usr/bin still runs.
# shutil.which can answer with a relative path (a relative or empty part of PATH): it is made absolute here, once, so
# neither a later change of folder nor GIT_ENV's PATH ever picks another git.
GIT = (found := shutil.which("git")) and os.path.abspath(found)


def git_command(repo, *args):
    """git for repo, never reading replace objects (refs/replace), so a commit ID always means that commit's content."""
    if not GIT: raise SystemExit("git is not on the PATH")
    return [GIT, "--no-replace-objects", "-C", repo, *args]


def commit_id(value):
    """A commit given as its full ID only, so it is never read as a branch, a path or an option."""
    if not re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", value or ""): raise SystemExit(f"not a full commit ID: {value!r}")
    return value


def commit_ids(repo, *commits):
    """The repository's object format and each commit as its full ID in that format (SHA-1 or SHA-256). A full ID is
    always read by git as an object, never as a branch or a file, but only in the repository's own format: a 40-digit
    ID in a SHA-256 repository would be a short prefix or a branch's name, and a 64-digit one in a SHA-1 repository a
    branch's name. So an ID of the other format is refused, and so is the ID of an object that is not a commit (a
    file, a folder or a tag)."""
    ids = [commit_id(c) for c in commits]
    form = git_output(repo, ["rev-parse", "--show-object-format"], lambda s: s.read(64)).decode().strip()
    if form not in EMPTY_TREES or any(len(c) != len(EMPTY_TREES[form]) for c in ids):
        raise SystemExit(f"commit IDs {' and '.join(ids)} do not match the repository's object format {form!r}")
    for c in ids:
        if git_output(repo, ["rev-parse", "--verify", "--end-of-options", c + "^{commit}"], lambda s: s.read(200)).decode().strip() != c:
            raise SystemExit(f"{c} is not a commit")
    return form, ids


def git_limits():
    """Run in git's process before it starts: the most memory it may take (GIT_MEMORY_BYTES of address space, or the
    lower soft or hard limit that was already set)."""
    soft, hard = resource.getrlimit(resource.RLIMIT_AS)
    limit = min(v for v in (GIT_MEMORY_BYTES, soft, hard) if v != resource.RLIM_INFINITY)
    resource.setrlimit(resource.RLIMIT_AS, (limit, limit))


def git_output(repo, args, read):
    """read(git's output stream) for args; SystemExit if git fails. git's errors go to a file, so a long error never
    stops git while its output is read."""
    with tempfile.TemporaryFile() as err:
        g = subprocess.Popen(git_command(repo, *args), stdout=subprocess.PIPE, stderr=err, env=GIT_ENV, preexec_fn=git_limits)
        try: out = read(g.stdout)
        except BaseException: g.kill(); raise
        finally: g.stdout.close(); g.wait()
        if g.returncode != 0:
            err.seek(0)
            raise SystemExit(f"git {' '.join(args)} failed: {err.read(400).decode('utf-8', 'replace')}")
    return out


def lines_bounded(stream, show, limit, what):
    """The lines of stream, each as show writes it in pieces, joined by line breaks. The stream is read a piece at a
    time, each piece of a line is written as it comes, and the bound is checked before a line is decoded (on its bytes)
    and after each piece (on the bytes written), so neither the output read nor the text made ever passes limit by more
    than one piece: SystemExit past it."""
    out, size, rest = io.BytesIO(), 0, b""   # kept as UTF-8, so a character outside the basic plane never widens it
    def add(line, end):
        nonlocal size
        # A line is never shown shorter than its bytes, so a line that cannot fit is refused before it is decoded.
        if size + len(line) + len(end) > limit: raise SystemExit(f"{what} is larger than {limit} bytes as the reviewer reads it")
        for text in itertools.chain(show(line), (end,)):   # one piece at a time, never all of them at once
            data = text.encode("utf-8")
            size += len(data)
            if size > limit: raise SystemExit(f"{what} is larger than {limit} bytes as the reviewer reads it")
            out.write(data)
    while True:
        piece = stream.read(CHUNK)
        if not piece:
            add(rest, "")
            return str(out.getbuffer(), "utf-8")   # the text returned is made once, from the bytes held, never copied first
        buf, pos = rest + piece, 0
        while (j := buf.find(b"\n", pos)) >= 0:
            add(buf[pos:j], "\n"); pos = j + 1
        rest = buf[pos:]
        if size + len(rest) > limit: raise SystemExit(f"{what} is larger than {limit} bytes as the reviewer reads it")


def config_names(repo, pattern):
    """The names of the repository's git settings that match pattern (only the repository's own: GIT_ENV leaves out
    the system's and the user's), at most 8 KiB of them. git config exits with 1 when none matches; any other failure
    is an error."""
    with tempfile.TemporaryFile() as err:
        g = subprocess.Popen(git_command(repo, "config", "--name-only", "--get-regexp", pattern), stdout=subprocess.PIPE, stderr=err, env=GIT_ENV,
                             preexec_fn=git_limits)
        try:
            out = g.stdout.read(8_193)
            if len(out) > 8_192: raise SystemExit(f"the repository's settings matching {pattern} are longer than 8192 bytes")
        except BaseException: g.kill(); raise
        finally: g.stdout.close(); g.wait()
        if g.returncode not in (0, 1):
            err.seek(0)
            raise SystemExit(f"git config --get-regexp {pattern} failed: {err.read(400).decode('utf-8', 'replace')}")
    return out.decode("utf-8", "replace").split()


def refuse_partial_clone(repo):
    """SystemExit for a partial clone, before git reads any object: reading a missing one could fetch it."""
    partial = config_names(repo, r"^(extensions\.partialclone|remote\..+\.promisor)$")
    if partial: raise SystemExit(f"the repository is a partial clone ({', '.join(partial)}): git could fetch a missing object")


def make_diff(repo, base, head):
    """The PR's diff, each line as shown_line writes it. Every option that shapes it is set here, so no git setting of
    the user or the repository changes it: the prefixes, plain text, three lines of context, the default algorithm,
    renames found (with git's default limit of 1,000 files), no order file, full IDs, and a submodule's change always in it, as its commit IDs. Attributes are read
    from git's empty tree, so neither the commit's .gitattributes nor the working tree's nor the user's marks a text file
    as binary; the repository's own info/attributes would still be read, so a repository that has one is refused, and
    so is one whose configuration sets the default diff driver (diff.default.*), which applies to every file; GIT_ENV
    leaves out the system's and the user's configuration and every git variable of the environment.
    core.bigFileThreshold is set to the largest value git takes, so a big text file is never "Binary files differ", and
    core.quotePath to git's default, so a path is always written in ASCII. A diff bigger than MAX_DIFF_BYTES, as the
    reviewer reads it, is refused: it would not fit a model's request whole."""
    refuse_partial_clone(repo)
    form, (base, head) = commit_ids(repo, base, head)
    info = os.path.join(repo, git_output(repo, ["rev-parse", "--git-path", "info/attributes"], lambda s: s.read(8_192)).decode().strip())
    if os.path.exists(info) and os.path.getsize(info): raise SystemExit(f"the repository has an info/attributes file, which would change the diff: {info}")
    default = config_names(repo, r"^diff\.default\.[^.]+$")   # the default driver's own settings, never a driver "default.x"
    if default: raise SystemExit(f"the repository sets {', '.join(default)}, which would change the diff")
    return git_output(repo, [f"--attr-source={EMPTY_TREES[form]}", "-c", "core.attributesFile=/dev/null", "-c", "core.bigFileThreshold=9223372036854775807",
                             "-c", "core.quotePath=true", "-c", "diff.suppressBlankEmpty=false", "diff",
                             "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "--unified=3",
                             "--inter-hunk-context=0", "--diff-algorithm=myers", "--indent-heuristic", "--find-renames", "-l1000", "-O/dev/null",
                             "--full-index", "--no-relative", "--ignore-submodules=none", "--submodule=short", base, head, "--"],
                      lambda s: lines_bounded(s, shown_line, MAX_DIFF_BYTES, "the diff"))


def tree_entries(repo, commit):
    """[(mode, kind, oid, size, path)] of each entry of commit's tree, folders included (size is None for a folder or a
    submodule). The output is read a piece at a time and each entry kept as it comes, so a tree of more than MAX_FILES
    entries or MAX_TREE_BYTES, or an entry longer than MAX_ENTRY_BYTES, is refused before more of it is held."""
    def read(stream):
        entries, rest, total = [], b"", 0
        while True:
            piece = stream.read(CHUNK)
            total += len(piece)
            if total > MAX_TREE_BYTES: raise SystemExit(f"the tree of {commit} is larger than {MAX_TREE_BYTES} bytes")
            *done, rest = (rest + piece).split(b"\0")
            for entry in done:
                if len(entry) > MAX_ENTRY_BYTES: raise SystemExit(f"an entry of the tree of {commit} is longer than {MAX_ENTRY_BYTES} bytes")
                meta, path = entry.split(b"\t", 1)
                mode, kind, oid, size = meta.decode().split()
                path = path.decode("utf-8", "surrogateescape")
                if size != "-" and not size.isdigit(): raise SystemExit(f"git cannot read {path!r} of {commit} (size {size!r})")
                entries.append((mode, kind, oid, None if size == "-" else int(size), path))
            if len(entries) > MAX_FILES: raise SystemExit(f"the tree of {commit} has more than {MAX_FILES} entries")
            if len(rest) > MAX_ENTRY_BYTES: raise SystemExit(f"an entry of the tree of {commit} is longer than {MAX_ENTRY_BYTES} bytes")
            if not piece:
                if rest: raise SystemExit(f"git ls-tree ended in the middle of an entry of {commit}")
                return entries
    return git_output(repo, ["ls-tree", "-r", "-t", "-l", "-z", "--full-tree", commit, "--"], read)


def listed_as_stored(commit, root, entries):
    """Checks that entries (git ls-tree -r -t, in its order) are the commit's trees as stored: each folder's object ID is
    worked out again from the entries listed in it, and must be the ID git keeps for it, up to the root tree. A malformed
    tree can hold an entry whose name has "/" (git fsck refuses it): flattened, root's "a/f" next to an empty folder "a"
    reads like a file f in a, which the copy would then show. Here such a listing no longer matches the stored IDs, so it
    is refused (#5564 A1, GPT-6.1 Terra). Each listed entry is hashed once, so the check takes time in proportion to the
    tree's listing, and only the folders on the current path are held, one at a time."""
    algo = "sha1" if len(root) == 40 else "sha256"
    open_trees = [("", root, bytearray())]   # (prefix of its entries' paths, its ID, its contents as stored)
    def close():
        prefix, oid, raw = open_trees.pop()
        h = hashlib.new(algo, b"tree %d\0" % len(raw)); h.update(raw)
        if h.hexdigest() != oid: raise SystemExit(f"the tree of {commit} is not what git lists at {prefix or '/'!r}")
    for mode, kind, oid, _, path in entries:
        while not path.startswith(open_trees[-1][0]): close()
        name = path[len(open_trees[-1][0]):]
        if "/" in name: raise SystemExit(f"a path without an entry for its folder in {commit}: {path!r}")
        open_trees[-1][2].extend(mode.lstrip("0").encode() + b" " + name.encode("utf-8", "surrogateescape") + b"\0" + bytes.fromhex(oid))
        if kind == "tree": open_trees.append((path + "/", oid, bytearray()))
    while open_trees: close()


def checked_items(commit, entries):
    """The files and links of entries, after checking the whole tree: no path with "", ".", ".." or ".git" as a part, no
    two entries of one path (a link and a folder, even an empty one, or two files), and at most MAX_COPY_BYTES in all.
    The paths are checked in a tree of folders, one name per level, so the check takes time and memory in proportion to
    the paths' length, however deep they are."""
    folders, items, size = {}, [], 0
    for mode, kind, oid, blob_size, path in entries:
        parts = path.split("/")
        if any(part in ("", ".", "..", ".git") for part in parts): raise SystemExit(f"a path not allowed in {commit}: {path!r}")
        # A malformed tree can hold two entries of one name (a link and a folder): a file is never written through a
        # link or over another entry, so nothing is ever written outside the copies (git fsck refuses such trees).
        # Each folder of a path must be an entry of its own, listed before it (git ls-tree -r -t lists each folder
        # before what it holds): a malformed tree with "/" in an entry's name can no longer make folders that are not
        # entries, so every folder made is counted within MAX_FILES and MAX_TREE_BYTES (#5562 A3, Gemini 4 Neon 1).
        node = folders
        for part in parts[:-1]:
            if part not in node: raise SystemExit(f"a path without an entry for its folder in {commit}: {path!r}")
            node = node[part]
            if node is None: raise SystemExit(f"two entries of one path in {commit}: {path!r}")
        if parts[-1] in node: raise SystemExit(f"two entries of one path in {commit}: {path!r}")
        node[parts[-1]] = {} if kind == "tree" else None
        if kind == "blob":
            items.append((mode, oid, blob_size, path))
            size += blob_size
            if size > MAX_COPY_BYTES: raise SystemExit(f"the files of {commit} are larger than {MAX_COPY_BYTES} bytes")
    return items


def copy_blob(cat, oid, size, path, commit, out):
    """Reads one blob of size bytes from git cat-file, a piece at a time, into out (a file, or a list for a link)."""
    left = size
    while left:
        piece = cat.stdout.read(min(left, CHUNK))
        if not piece: raise SystemExit(f"git cat-file stopped while copying {path!r} of {commit}")
        out.write(piece) if hasattr(out, "write") else out.append(piece)
        left -= len(piece)
    if cat.stdout.read(1) != b"\n": raise SystemExit(f"git cat-file returned an unexpected output after {oid}")


def make_trees(repo, head, base, root, reviewed=None):
    """head/ and base/, and revisado/ when reviewed, the head reviewed that a conference with tests needs too, is given:
    each written blob by blob from each commit's tree (git ls-tree and git cat-file), so each copy holds
    exactly the committed files: no .git, no history, and no export attribute (export-ignore, export-subst) applied, as
    git archive would. A submodule has no files in this repository and is left out. The whole tree is checked before a
    file is written, and on any failure the copies this call made are removed, so none is ever left half written (or,
    if one cannot be removed, the error says so). Each
    commit is given as its full ID in the repository's object format (commit_ids). A partial clone is refused before any
    object is read, and every git run here, git cat-file included, has GIT_ENV and git_limits, as make_diff's."""
    refuse_partial_clone(repo)
    commits = commit_ids(repo, head, base, *(() if reviewed is None else (reviewed,)))[1]
    made = []
    # A ".." in the folder's name is refused, so the folder made and the folder the caller reads are always the same
    # one: "missing/../b" is never made at b while missing does not exist, and "file/../b" is never taken for b (#5560
    # A7 and A10). Without a "..", abspath only puts the current folder before a relative name and takes out "." and
    # doubled slashes, which name the same folder; and the folders above it then end at "/", which always exists.
    # An empty name is no folder: it is refused, never taken for the current folder (#5562 A1, GPT-6.1 Terra 1).
    if not root: raise SystemExit("the copies' folder has no name")
    if ".." in root.split(os.sep): raise SystemExit(f"the copies' folder is named with '..': {root!r}")
    root = os.path.abspath(root)
    try:
        for name, commit in zip(REVISED_TREES, commits):
            items = checked_tree(repo, commit)
            dest = os.path.join(root, name)
            # The folder of the copies, and each folder above it this call makes, is readable too, whatever the umask
            # (#5560 A1 and A2): each is made one level at a time and given its mode at once.
            missing, up = [], root
            while not os.path.isdir(up):
                # A file (or a link that leads to no folder) in the way is refused before anything is made (#5560 A10).
                if os.path.lexists(up): raise SystemExit(f"{up!r}, in the name of the copies' folder, is not a folder")
                missing.append(up); up = os.path.dirname(up)
            for folder in reversed(missing): os.mkdir(folder, 0o755); os.chmod(folder, 0o755)
            os.mkdir(dest, 0o755)
            made.append(dest)
            os.chmod(dest, 0o755)   # a umask never leaves a copy unreadable (#5560 A2)
            copy_tree(repo, commit, items, dest)
    except BaseException as failure:
        # Only the copies this call created are removed (mkdir refuses a folder that already exists), and a link is
        # removed, never what it points to. A copy that cannot be removed is an error that names it, never silence.
        left = []
        for dest in made:
            try: remove_copy(dest)
            except OSError as e: left.append(f"{dest} ({e})")
        if left: raise SystemExit(f"a half-written copy could not be removed: {'; '.join(left)}") from failure
        raise


def checked_tree(repo, commit):
    """The files and links of commit (checked_items), after checking that git lists its trees as stored
    (listed_as_stored): what a copy of commit writes, read before anything is written."""
    return checked_listing(repo, commit)[1]


def checked_listing(repo, commit):
    """(entries, items): every entry of commit's tree (tree_entries) and its files and links (checked_items), after
    both checks of checked_tree, so whatever reads a commit's tree reads it only once it is checked (#5928 A2 of
    Gemini 4 Neon: put_files read the other copy's tree unchecked)."""
    entries = tree_entries(repo, commit)
    tree = git_output(repo, ["rev-parse", "--verify", "--end-of-options", commit + "^{tree}"],
                      lambda o: o.read(200).decode().strip())
    listed_as_stored(commit, tree, entries)
    return entries, checked_items(commit, entries)


def remove_copy(dest):
    """Removes a copy this call made, even one whose folders cannot be listed (a umask can leave them so): each folder
    is made readable by its owner before it is read, a link is never followed, and any failure is raised. The folders
    are listed one at a time from a list of its own, never by recursion (os.walk recurses before Python 3.12), and each
    is closed before the next is read, so a copy as deep as a path allows is removed with one file descriptor and in
    any Python, where shutil.rmtree keeps one open for each level (#5560 A6)."""
    os.chmod(dest, 0o700)
    todo, folders = [dest], []
    while todo:
        folder = todo.pop()
        folders.append(folder)
        with os.scandir(folder) as entries: listed = [(e.path, e.is_dir(follow_symlinks=False)) for e in entries]
        for path, is_folder in listed:
            if is_folder: os.chmod(path, 0o700); todo.append(path)
            else: os.unlink(path)   # a file or a link, never what the link points to
    for folder in reversed(folders): os.rmdir(folder)   # each folder after every folder under it


def raised_by(error, call):
    """Whether error, caught in a frame that called call, was raised by call itself, and not by a signal's handler that
    ran in that frame once call returned, or inside call (#5764 A4 of GPT-6.1 Terra): below the frame that caught it,
    its traceback goes into call's own frame and no further, or into no frame at all, as for a function written in C."""
    below = error.__traceback__.tb_next
    return below is None or (below.tb_next is None and below.tb_frame.f_code is getattr(call, "__code__", None))


def copy_id(path):
    """The device and inode of the folder at path (os.lstat, so a link is never followed), which review_full keeps in
    state as copy_id beside copy, the folder's path, to tell it from what may be at its name later (remove_named)."""
    there = os.lstat(path)
    return there.st_dev, there.st_ino


# what review_full says when owner_only refuses work
WORK_UNSAFE = ("work is a folder of this user that only its owner can write in, under folders no other user can"
               " rename a folder in: each belongs to this user or to root, and only its owner can write in it, or it"
               " has the sticky bit")

def owner_only(work):
    """Whether no other user can rename work, or put another folder at a name in it: each folder above work, from the
    root, read by os.lstat, is a folder, never a link, that belongs to this process's user or to root (uid 0), and that
    no one else can write in, or that has the sticky bit, which keeps other users from renaming or removing a name they
    do not own (#5756); work itself, read last, is a folder of this user that no one else can write in, with no
    exception for the sticky bit nor for root, since the sticky bit does not keep another user from making a folder at
    a free name in it, as the copies' folder's is once removed (#5798 A3 of Gemini 4 Neon). Apart from the sticky bit
    of a folder above work, a folder whose group can write in it is refused, since the group may hold another user
    (#5798 A2 of GPT-6.1 Terra). remove_named takes the copies' folder away by its path, and device and inode tell it
    from another only while it exists, so another user who could rename it, or a folder above it, or make a folder at
    its name once it is gone, could have another folder removed."""
    me, path = os.geteuid(), os.sep
    for part in [""] + work.split(os.sep)[1:]:
        path = os.path.join(path, part)
        there = os.lstat(path)
        if not stat.S_ISDIR(there.st_mode) or there.st_uid not in (0, me): return False
        if there.st_mode & 0o022 and not there.st_mode & stat.S_ISVTX: return False
    return there.st_uid == me and not there.st_mode & 0o022


def remove_named(path, ident):
    """Removes the copies' folder that review_full made at path, whose device and inode are ident (copy_id), by
    remove_copy, and returns once remove_copy returned, which it does only once the folder's own os.rmdir returned; when
    the folder is gone already, it returns at once, having removed nothing. That it is gone already is read only from a
    listing of the folder that holds it, which os.listdir gave back, never from an error, which a signal handler may
    raise anywhere (#5758 A1 of GPT-6.1 Terra): a folder still there is never taken for gone, and one gone is never
    removed again (#5753 A13 of GPT-6.1 Terra). Nothing at path is removed unless os.lstat sees there a folder, never a
    link, with ident: another folder, or a link, put at its name while the copies' folder is still there, under another
    name, is left as it is and raises FileExistsError. Device and inode tell the folder from another only while it
    exists: once it is gone, the system may give the same numbers to a new folder at its name, and what is under the
    folder is removed by its path; so the folder that holds it must be one no other user can make or rename a folder
    in, and each folder above one no other user can rename a folder in, which review_full checks before anything is
    sent (owner_only, #5756, #5798 A3 of Gemini 4 Neon). Anything else raises,
    with what is at path left as it is, so whoever calls can call it again (remove_left)."""
    parent, name = os.path.split(path)
    if name not in os.listdir(parent): return
    there = os.lstat(path)
    if not stat.S_ISDIR(there.st_mode) or (there.st_dev, there.st_ino) != ident:
        raise FileExistsError(f"{path!r} is not the copies' folder this run made, which is no longer there by that"
                              " name")
    remove_copy(path)


def release_copy(state):
    """Takes the copies' folder out of state once remove_named returned for it: first maybe_copy, when it names the same
    folder (an interruption in review_full before it took maybe_copy out leaves both; #5760 of GPT-6.1 Terra), so that,
    once it has run, state no longer names as maybe_copy the folder it took out; then copy, before copy_id, so that
    state never names a folder without the device and inode that tell it from another (an interruption in between
    leaves copy_id alone, which names no folder). Until it has run, state may still name a folder remove_named removed,
    as copy and, after an interruption before review_full took maybe_copy out, as maybe_copy too (#5760 A3 of GPT-6.1
    Terra); remove_left then finds it gone by the listing and takes both out."""
    if state.get("maybe_copy") == state["copy"]: del state["maybe_copy"]
    del state["copy"]
    del state["copy_id"]


def remove_left(state):
    """What whoever calls review_full does with the copies' folder state still names as copy after it (a failure or an
    interruption of its removal, or one before it): removes it (remove_named), or finds it gone, and then takes it out
    of state (release_copy). A folder named only as maybe_copy is never removed. Raises what remove_named raises, with
    state as it was, so it can be called again."""
    if "copy" not in state: return
    remove_named(state["copy"], state["copy_id"])
    release_copy(state)


# How a file of a copy is made, for open: its owner's alone until it gets its mode, and every folder of a copy is made
# with no other mode than its own, so no umask lets another user of the machine write to one while it is being made
# (#5936 N11 of GPT-6.1 Terra). It is C code, so an interruption never comes between the file made and open holding it.
OWNERS = functools.partial(os.open, mode=0o600)


def make_folders(dest, path, made):
    """The folders of path under dest, made one level at a time (never by recursion, so a tree as deep as a path of 4,096
    bytes allows is copied), each readable by everyone whatever the umask; made holds the folders already there. A file
    whose folder is made costs one look-up, and each folder is made once, so a deep tree is copied in time in proportion
    to its paths (#5560 A9)."""
    missing, folder = [], path.rpartition("/")[0]
    while folder and folder not in made:
        missing.append(folder)
        folder = folder.rpartition("/")[0]
    for folder in reversed(missing):
        full = os.path.join(dest, folder)
        os.mkdir(full, 0o755)
        os.chmod(full, 0o755)
        made.add(folder)


def copy_tree(repo, commit, items, dest):
    """Writes items (the files and links of commit) under dest, from one git cat-file. Every folder and file gets its
    mode from the tree (0o755 for a folder and an executable file, 0o644 for any other file), never from the umask."""
    # Each file is asked for and copied in turn, a piece of at most CHUNK bytes at a time.
    folders = set()
    with tempfile.TemporaryFile() as err:
        cat = subprocess.Popen(git_command(repo, "cat-file", "--batch"), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=err,
                               env=GIT_ENV, preexec_fn=git_limits)
        piped = None   # the error writing to git's input, kept where it happens: the only error that means git stopped
        try:
            for mode, oid, size, path in items:
                try: cat.stdin.write(oid.encode() + b"\n"); cat.stdin.flush()
                except OSError as e: piped = e; raise
                answer = cat.stdout.readline(200).decode("utf-8", "backslashreplace").split()
                if answer != [oid, "blob", str(size)]: raise SystemExit(f"git cat-file returned {answer} for {oid} of {size} bytes")
                target = os.path.join(dest, path)
                make_folders(dest, path, folders)
                if mode == "120000":
                    if size > MAX_LINK_BYTES: raise SystemExit(f"a link's target longer than {MAX_LINK_BYTES} bytes in {commit}: {path!r}")
                    pieces = []
                    copy_blob(cat, oid, size, path, commit, pieces)
                    link = b"".join(pieces)
                    if not link or b"\0" in link: raise SystemExit(f"a link's target empty or holding a NUL byte in {commit}: {path!r}")
                    os.symlink(link, target)
                else:
                    with open(target, "wb", opener=OWNERS) as f: copy_blob(cat, oid, size, path, commit, f)
                    os.chmod(target, 0o755 if mode == "100755" else 0o644)
            failure = None
        except BaseException as e:
            cat.kill(); failure = e
        # Closing the input can fail if git already stopped; the output is still closed and git still waited for.
        try: cat.stdin.close()
        except OSError: pass
        cat.stdout.close(); cat.wait()
        err.seek(0)
        said = err.read(400).decode("utf-8", "replace").strip()
        # What git said goes with the error, also when the error was seen first in its output (#5560 A4) or when
        # writing to git's input failed (#5562 A2): only then. Any other error, a full disk or a broken pipe from the
        # file being written (a FUSE file system can give one), stays as it is, so its caller still catches it (#5562
        # A4 and A5, GPT-6.1 Terra N10 and N20).
        if (isinstance(failure, SystemExit) or failure is piped) and said: raise SystemExit(f"{failure} (git cat-file said: {said})") from failure
        if failure is not None: raise failure
        if cat.returncode != 0: raise SystemExit(f"git cat-file failed for {commit}: {said}")


# The three read tools the reviewer is given: read_file, search and list_dir, over <root>/head and <root>/base only.
TREES = ("head", "base")
REVISED_TREES = ("head", "base", "revisado")   # a conference with tests: revisado/ is the reviewed head (RA (e))


def trees_named(trees):
    """The copies as the model is told them: "head/ or base/", or "head/, base/ or revisado/"."""
    names = [t + "/" for t in trees]
    return ", ".join(names[:-1]) + " or " + names[-1]


MAX_TOOL_CHARS = 60_000      # one tool result
MAX_PATH_CHARS = 4_096       # a path or filter a tool is given, as results show it, so a result's first and last lines stay small
BODY_CHARS = MAX_TOOL_CHARS - 2 * MAX_PATH_CHARS   # what a result holds besides those lines
MAX_LINE_CHARS = 1_500       # the text of one matching line of a search
MAX_PER_FILE = 50            # matching lines of one file in a search
KEEP_BYTES = 4 * MAX_LINE_CHARS + 4   # a matching line's bytes kept, enough for MAX_LINE_CHARS characters
MAX_NAME_BYTES = 8_192       # a file name in git grep's output (a path of the copies is at most 4,096 bytes)
MAX_LIST = 800               # entries of one list_dir page
MAX_PATTERN_BYTES = 4_096    # a search's pattern, in UTF-8
SEARCH_SECONDS = 120         # a search stops after this
NOT_UTF8_LINE = " [not UTF-8 line, marked ! after its number: \\xNN is a byte that is not UTF-8 and \\\\ is one backslash]"


def shown(name, colon=False):
    """A file name as a result shows it: as it is, or quoted as JSON when it holds a line break, another control
    character or a byte that is not UTF-8 (read as a lone surrogate), or begins with a quotation mark, or, with colon
    (a search's "path:number:text"), holds ":". So it never splits a line of the result, is always written out the same
    way, and a name shown as it is never looks like a quoted one or like a name and a line number."""
    quote = name.startswith('"') or (colon and ":" in name) or any(ord(c) < 32 or ord(c) == 127 or 0xD800 <= ord(c) <= 0xDFFF for c in name)
    return json.dumps(name) if quote else name


def line_text(read):
    """(is_utf8, pieces) for one line of a file, read(size) giving its bytes afresh in pieces of at most size bytes. The
    line is first checked whole, a piece at a time; a UTF-8 line's pieces are its text, and the pieces of a line that is
    not UTF-8 have each backslash doubled and each byte that is not UTF-8 written \\xNN, then NOT_UTF8_LINE, so it reads
    back exactly. The marker that tells the two apart (! after the line's number) is written by the tool, never by the
    file, so no line of a file looks like another. No piece of text is longer than DECODE_BYTES characters: a doubled
    piece is read from (DECODE_BYTES - 12) // 4 bytes, since a byte becomes at most four characters (\\xNN) and the
    decoder may hold back up to three bytes of an unfinished character from the piece before (#5561 A9)."""
    check = codecs.getincrementaldecoder("utf-8")("strict")
    try:
        for part in read(DECODE_BYTES): check.decode(part)
        check.decode(b"", final=True)
    except UnicodeDecodeError:
        def doubled():
            d = codecs.getincrementaldecoder("utf-8")("backslashreplace")
            for part in read(max(1, (DECODE_BYTES - 12) // 4)): yield d.decode(part.replace(b"\\", b"\\\\"))
            yield d.decode(b"", final=True)
            yield NOT_UTF8_LINE
        return False, doubled()

    def plain():
        d = codecs.getincrementaldecoder("utf-8")("strict")
        for part in read(DECODE_BYTES): yield d.decode(part)
        yield d.decode(b"", final=True)
    return True, plain()


def file_lines(f, s, e, keep):
    """(spans, total) of a file read a piece at a time: spans holds (number, start, end) for at most keep of the lines s to
    e, end leaving out the line break, and only it, so a carriage return stays as it is in the file (#5561 A4, A10);
    total is the number of lines. Lines are split only at a line break; the one that ends
    the last line starts no line of its own, and an empty file has no line. A piece with no line in s to e is only
    counted (bytes.count), so a large file is read fast whatever lines are asked for (#5561 A3)."""
    f.seek(0)
    spans, start, pos, count = [], 0, 0, 0

    while True:
        chunk = f.read(CHUNK)
        if not chunk: break
        breaks = chunk.count(b"\n")
        # Lines count + 1 to count + breaks end in this piece: when none of them is asked for, the piece is only counted,
        # and the line that starts after its last line break gets its start from rfind.
        if count + breaks < s or count + 1 > e or len(spans) >= keep:
            if breaks: start = pos + chunk.rfind(b"\n") + 1
            count += breaks
        else:
            i = 0
            while (j := chunk.find(b"\n", i)) >= 0:
                count += 1
                if s <= count <= e and len(spans) < keep: spans.append((count, start, pos + j))
                start, i = pos + j + 1, j + 1
        pos += len(chunk)
    if pos > start:
        count += 1
        if s <= count <= e and len(spans) < keep: spans.append((count, start, pos))
    return spans, count


def file_reader(f, start, end):
    """read(size) for read_file's line_text: the bytes from start to end of f, a piece of at most size bytes at a time."""

    def read(size):
        f.seek(start)
        left = end - start
        while left > 0:
            part = f.read(min(size, left))
            if not part: break
            left -= len(part)
            yield part
    return read


def as_int(value, name, default):
    """A number argument of a read tool, as the model sent it in JSON: None takes the default; a whole number, or text
    that is one, is read. Anything else (a list, an object, true or false, 1.5, an empty text) raises ValueError, never
    a TypeError nor a silent default, so the caller always returns it to the model as an error (#5566 A1, Gemini 4 Neon 1)."""
    if value is None: return default
    if isinstance(value, str): return int(value)
    if isinstance(value, float) and value.is_integer(): return int(value)
    if isinstance(value, int) and not isinstance(value, bool): return value
    # Only the type is named: the value itself may be huge, and showing it would build all of it (#5566 A3, GPT-6.1 Terra N8).
    raise ValueError(f"{name} is a whole number, not a {type(value).__name__}")


class Tools:
    """read_file, search and list_dir over the copies <root>/<tree> of trees (head and base, or REVISED_TREES), and
    run_test when tests (a TestRuns over the same copies) is given. Each result is cut at a line and says what it
    left out, so a cut is never read as the end of a file, of a folder or of the matches; no file, line or output is
    held whole. A path outside the copies, or an argument that is not a number where one is asked, raises ValueError,
    which the caller returns to the model as an error."""

    def __init__(self, root, trees=TREES, tests=None):
        self.root, self.trees, self.tests = os.path.realpath(root), tuple(trees), tests
        self.named, self.other = trees_named(self.trees), "the other copy" if len(self.trees) == 2 else "another copy"

    def run_test(self, tree, path, args=None, write_files=None, copy_from_other_tree=None):
        """One run of a test file (TestRuns.run_test); answer_call offers it only when tests is given."""
        return self.tests.run_test(tree, path, args, write_files, copy_from_other_tree)

    def inside(self, path):
        """The real path of path, which must start with one of the copies (head/ or base/) and stay inside that copy."""
        # The bound is on the path as a result shows it, so the first and last lines of a result always fit.
        if len(shown(str(path))) > MAX_PATH_CHARS: raise ValueError(f"a path is at most {MAX_PATH_CHARS} characters, as results show it")
        # The path given must itself start with head/ or base/ ("./head/a" or an absolute path does not), so the error
        # says what is wrong with it, never that a link led elsewhere (#5563 A5, Gemini 4 Neon 4).
        if str(path).split("/")[0] not in self.trees: raise ValueError(f"paths start with {self.named}, inside this folder")
        # A ".." that leaves the copy the path starts with is said as such, before any link is resolved, so the link
        # message below is only ever about a link (#5563 A11, Gemini 4 Neon 2).
        if os.path.normpath(str(path)).replace(os.sep, "/").split("/")[0] != str(path).split("/")[0]:
            raise ValueError(f"this path leaves the copy it starts with by '..'; give {self.other}'s path instead")
        p = os.path.realpath(os.path.join(self.root, str(path)))
        rel = os.path.relpath(p, self.root).replace(os.sep, "/")
        # A path that leaves the folder (resolved links included) starts with "..", so it is refused here too.
        if rel.split("/")[0] not in self.trees: raise ValueError(f"paths start with {self.named}, inside this folder")
        # A link never leads from one copy into the other, so what a head/ path shows is always the PR's code.
        if rel.split("/")[0] != str(path).split("/")[0]: raise ValueError(f"this path leads by a link into {self.other}; read that copy's path instead")
        return p

    def read_file(self, path, start_line=1, end_line=None, from_char=0):
        """Lines start_line to end_line (400 lines when end_line is left out) of a file, each as "number<TAB>text", or
        "number!<TAB>text" when the line is not UTF-8. A line longer than one result comes alone, from_char on. When the
        file's last line is returned and has no line break at its end, a note says so, so "alpha\r" at the end of a file
        never reads as a line "alpha\r\n" (#5561 A12)."""
        p = self.inside(path)
        path = shown(str(path))
        if os.path.isdir(p): return f"error: {path} is a directory; use list_dir"
        if not os.path.isfile(p): return f"error: {path} is not a file"
        s = max(1, as_int(start_line, "start_line", 1))
        e = as_int(end_line, "end_line", s + 399)
        first_char = max(0, as_int(from_char, "from_char", 0))   # checked here, whatever line is read, so a bad one is always an error (#5563 A6)
        with open(p, "rb") as f:
            # Only the lines that can fit one result are kept, as offsets: each takes at least two characters.
            spans, total = file_lines(f, s, e, BODY_CHARS // 2 + 1)
            if total: f.seek(-1, os.SEEK_END)
            unended = f"\n[line {total} ends the file without a line break]" if total and f.read(1) != b"\n" else ""
            if s > total: return f"{path} has {total} lines; start_line={s} is past its end"
            e = min(e, total)
            if e < s: return f"{path} has {total} lines; lines {s}-{e} is an empty range"
            out, used, last = [], 0, s - 1
            for n, a, b in spans:
                if n > e: break
                ok, pieces = line_text(file_reader(f, a, b))
                label = f"{n}\t" if ok else f"{n}!\t"
                room = BODY_CHARS - used - len(label) - 1
                text, size = [], 0
                for piece in pieces:
                    size += len(piece)
                    if size <= room: text.append(piece)
                if size <= room:
                    out.append(label + "".join(text)); used += len(label) + size + 1; last = n
                    continue
                if out: break
                # A line longer than one result is returned alone, in pieces: from_char is its first character to return.
                f0 = min(first_char, size)
                got, seen = [], 0
                for piece in line_text(file_reader(f, a, b))[1]:
                    lo, hi = max(f0, seen), min(f0 + BODY_CHARS, seen + len(piece))
                    if lo < hi: got.append(piece[lo - seen:hi - seen])
                    seen += len(piece)
                piece = "".join(got)
                end = f0 + len(piece)
                note = "" if end >= size else f"\n[line {n} continues: call again with start_line={n}, end_line={n}, from_char={end}]"
                if n < e: note += f"\n[lines {n + 1}-{e} were not returned; call again with start_line={n + 1}]"
                if n == total and end >= size: note += unended
                return f"{path} line {n} of {total}, characters {f0}-{end} of {size}\n{label}{piece}" + note
        note = "" if last == e else f"\n[cut at the size limit: lines {last + 1}-{e} were not returned; call again with start_line={last + 1}]"
        if last == e and e < total and end_line is None: note = f"\n[the file continues: {total - e} more lines, from start_line={e + 1}]"
        if last == total: note += unended
        return f"{path} lines {s}-{last} of {total}\n" + "\n".join(out) + note

    def search(self, pattern, path_glob="head/"):
        """The lines that match pattern (a Perl regular expression) in the files under path_glob, at most MAX_PER_FILE a
        file, each as "path:number:text", or "path:number!:text" when the line is not UTF-8. A path holding ":" is quoted,
        and a carriage return stays as it is in the file. A file git takes for
        binary (a NUL byte in its first 8,000 bytes) is not searched; read_file reads it. In path_glob, only * and ? are
        wildcards; [, ] and \\ are part of a name."""
        glob = str(path_glob or "head/")
        if len(shown(glob)) > MAX_PATH_CHARS: return f"error: a path is at most {MAX_PATH_CHARS} characters, as results show it"
        if glob in self.trees: glob += "/"
        if not any(glob.startswith(t + "/") for t in self.trees): return f"error: path_glob must start with {self.named}"
        if ".." in glob.split("/"): return "error: path not allowed"
        if not pattern: return "error: empty pattern"
        # git takes the pattern as one argument, which Linux bounds at 128 KiB: a longer one would fail to start git, an
        # OSError, never an answer (#5661 A1 and A4 of GPT-6.1 Terra and Gemini 4 Neon)
        if len(str(pattern).encode("utf-8", "surrogatepass")) > MAX_PATTERN_BYTES: return f"error: a pattern is at most {MAX_PATTERN_BYTES:,} bytes in UTF-8"
        # Only * and ? are wildcards: [ ] and \ are part of a name, as in app/[handle]/page.tsx, so a folder named with
        # brackets is searched, never taken for a set of characters (#5563 A1, GPT-6.1 Terra 1).
        fixed = re.split(r"[*?]", glob)[0]
        spec = re.sub(r"([\\\[\]])", r"\\\1", glob) if fixed != glob else ":(literal)" + glob
        # A pattern of folders ("head/*/") is the files inside them: git takes a pathspec ending in "/" for a folder only,
        # so it would find nothing; its * also matches "/", so "head/*/*" holds every file under those folders (#5563 A9,
        # GPT-6.1 Terra 1).
        if fixed != glob and glob.endswith("/"): spec += "*"
        # The folder the search starts from is what is checked, and what must exist: the path itself without a wildcard,
        # the part before the wildcard when it ends a folder, or else the folder that part is in, since a part of a name
        # ("head/out" of "head/out*.txt", "head/.." of "head/..*") is no path to look at (#5563 A10, Gemini 4 Neon 1). It
        # is checked before anything is looked at, so a link never lets a search tell what exists outside the copies, and
        # a mistyped name is an error, never "no matches".
        probe = fixed if (fixed == glob or fixed.endswith("/")) else os.path.dirname(fixed)
        try: self.inside(probe)
        except ValueError as e: return f"error: {e}"
        if not os.path.lexists(os.path.join(self.root, probe)): return f"error: nothing exists at {shown(probe)} (check the path with list_dir)"
        # git grep --no-index never follows a link, so a link in the copies never leads the search outside them; it runs
        # with the same fixed environment and memory limit as every git here, in one thread, so its memory does not grow
        # with the machine's processors, and stops after SEARCH_SECONDS. GIT_DIR is no repository, so neither a repository
        # the copies sit in (its configuration, its attributes) nor a .gitattributes in the copies changes what is found
        # or how it is named (#5561 A1).
        if not GIT: raise SystemExit("git is not on the PATH")   # as git_command says it (#5563 A3, Gemini 4 Neon 3)
        with tempfile.TemporaryFile() as err:
            g = subprocess.Popen([GIT, "grep", "--no-index", "--no-exclude-standard", "--no-color", "--no-column", "-z", "-n", "-I", "-P", "--threads=1",
                                  f"--max-count={MAX_PER_FILE}", "-e", str(pattern), "--", spec],
                                 cwd=self.root, stdout=subprocess.PIPE, stderr=err, env={**GIT_ENV, "GIT_DIR": os.devnull}, preexec_fn=git_limits)
            timer = threading.Timer(SEARCH_SECONDS, g.kill); timer.start()
            # git is stopped as soon as its output is not read to the end (unreadable, or a failure here), so it never runs
            # on, and is always waited for (#5561 A7).
            try:
                found = read_grep(g.stdout)
                if found[4]: g.kill()
            except BaseException:
                g.kill(); raise
            finally:
                g.stdout.close(); g.wait(); timer.cancel()
            err.seek(0); stderr = err.read(4_000).decode("utf-8", "backslashreplace").strip()
        rows, total, tail, others, broken = found
        # Output that does not read whole as "name NUL line NUL text" and a line break is an error, never a partial result.
        if broken: return "error: the search output could not be read"
        # Anything git wrote on its error output (a file it could not read, say) makes the search an error, even with
        # matches found, so a search that missed a file never looks complete (#5561 A2).
        if g.returncode not in (0, 1) or stderr:
            return "error: " + (stderr[:400] or f"the search stopped (code {g.returncode}; it stops after {SEARCH_SECONDS} seconds)")
        if not total: return "(no matches)"
        if not tail and not others: return "\n".join(rows)
        return ("\n".join(rows) + f"\n[cut at the size limit: {len(rows)} of {total} matching lines shown. Matching lines not shown, "
                "by file (count; + means the file reached the 50 a search returns and may have more): " + ", ".join(tail)
                # A file name too long for the list is only counted, and the count reads right alone (#5563 A7).
                + ((", and " if tail else "") + f"{others} more file{'s' if others != 1 else ''}" if others else "") + ". Narrow the pattern or the path_glob to see them.]")

    def list_dir(self, path="head", contains="", start=1):
        """The entries of a folder, a folder's name ending in /, MAX_LIST a page, those whose name holds contains."""
        path = str(path or "head")
        p = self.inside(path)
        path = shown(path)
        if not os.path.isdir(p): return f"error: {path} is not a directory"
        contains = str(contains or "")
        if len(json.dumps(contains)) > MAX_PATH_CHARS: return f"error: contains is at most {MAX_PATH_CHARS} characters, as results show it"
        # A link is never followed here, so a listing never tells what exists where a link points. The filter reads the
        # name itself, never the quoted form shown. A copy holds at most MAX_FILES entries, so a folder's names fit.
        names = sorted(shown(n) + ("/" if not os.path.islink(os.path.join(p, n)) and os.path.isdir(os.path.join(p, n)) else "")
                       for n in os.listdir(p) if not contains or contains.lower() in n.lower())
        s = max(1, as_int(start, "start", 1))
        # An empty folder, or no name that holds contains, is said so, never as an empty range (#5563 A4).
        if not names: return f"{path} has no entries" + (f" whose name contains {json.dumps(contains)}" if contains else "")
        if s > len(names): return f"{path} has {len(names)} entries" + (f" whose name contains {json.dumps(contains)}" if contains else "") + f"; start={s} is past the last"

        def page_of(page):
            head = f"{path}: entries {s}-{s - 1 + len(page)} of {len(names)}" + (f" whose name contains {json.dumps(contains)}" if contains else "")
            more = "" if s - 1 + len(page) >= len(names) else f"\n[more entries: call again with start={s + len(page)}, or pass contains to filter by name]"
            return head + "\n" + "\n".join(page) + more
        # A page holds MAX_LIST entries at most, and fewer when the whole result would pass one result's limit: the most
        # that fit, found by halving, and never none while entries are left.
        page = names[s - 1:s - 1 + MAX_LIST]
        lo, hi = min(1, len(page)), len(page)
        while lo < hi:
            mid = (lo + hi + 1) // 2
            if len(page_of(page[:mid])) <= MAX_TOOL_CHARS: lo = mid
            else: hi = mid - 1
        return page_of(page[:lo])


MAX_ROUND_CHARS = 150_000    # all the results of one round of tool calls, the result that passes it included
MAX_ROUND_CALLS = 20         # the calls of one round that are answered: each one may search the copies for SEARCH_SECONDS
MAX_ERROR_CHARS = 2_000      # the text of a tool's error given to the model
MAX_NESTING = 20             # lists and objects inside one another in a call's arguments: a tool's are one object
# what a tool call gets when the round's results have reached MAX_ROUND_CHARS, and after the reading limit
OVER_ROUND = "error: this round's reading limit was reached; ask for this again in the next round."
REFUSED = "error: the reading limit of this review was reached; write the final answer now, without calling tools."
# what each tool call of a reply that ended for length gets: the reply was cut at its max_tokens, so its calls may not be
# all it meant to send, and the last one may be cut too; none is run, and the model is told, so it sends again what it
# still needs (#5713 achado 1 of GPT-6.1 Terra; a call cut before its arguments would only get the error of its missing
# argument, answer_call, #5713 N1 of Gemini 4 Neon)
CUT = "error: your reply was cut at its max_tokens, so this call may be incomplete; it was not run. Send it again if you still need it."
TOOL_PARAMETERS = {   # each read tool's arguments, with their JSON types, and those it cannot go without
    "read_file": ({"path": "string", "start_line": "integer", "end_line": "integer", "from_char": "integer"}, ("path",)),
    "search": ({"pattern": "string", "path_glob": "string"}, ("pattern",)),
    "list_dir": ({"path": "string", "contains": "string", "start": "integer"}, ("path",)),
}
RUN_TEST_PARAMETERS = ({"tree": "string", "path": "string", "args": "array", "write_files": "array", "copy_from_other_tree": "array"},
                       ("tree", "path"))   # run_test's, offered only with a TestRuns (Tools.tests); what the lists hold TestRuns checks


def tool_decls(conference, trees=TREES, tests=False):
    """The tools as the model is given them (the tools of a request), each described as Tools does it: head/ is the
    PR's code in a full review, and the current head, the PR with the author's correction, in a conference. trees are
    the copies (TREES, or REVISED_TREES in a conference with tests, whose revisado/ is the reviewed head); with tests,
    run_test follows the read tools (RA (e))."""
    named = trees_named(trees)
    revised = " revisado/ is the repository at the reviewed head (before the correction)." if "revisado" in trees else ""
    head_is = "the current head: the PR with the author's correction" if conference else "the PR's code"
    described = {
        "read_file": "Read lines of a file, each numbered (number, a tab and the line; a ! after the number marks a line that"
                     " is not UTF-8). The path starts with head/ (" + head_is + ") or base/ (the code before the PR). Without"
                     f" end_line, 400 lines from start_line are returned. A result is cut at {MAX_TOOL_CHARS:,} characters, on"
                     " a line boundary, and then says from which line to continue; a line longer than that comes alone, in"
                     " pieces, from the character from_char on." + revised,
        "search": "Search file contents with a Perl-compatible regular expression (git grep -P; case-sensitive unless the"
                  " pattern starts with (?i)). By default only head/ is searched. path_glob limits the search and must"
                  f" start with {named}, e.g. 'head/lib/*.ts' or 'base/'; only * and ? are wildcards. At most"
                  f" {MAX_PER_FILE} matches per file; a binary file is not searched (read_file reads it). A long result"
                  " is cut and then lists the files whose matches were not shown.",
        "list_dir": f"List a directory, {MAX_LIST} entries at a time; a folder's name ends in /. The path starts with"
                    f" {named}. contains keeps only the names that contain that text, in capitals or not (useful"
                    " in large folders such as head/tests); start is the number of the first entry to return.",
    }
    decls = [{"type": "function", "function": {"name": name, "description": described[name], "parameters": {
        "type": "object", "properties": {k: {"type": t} for k, t in kinds.items()}, "required": list(needed)}}}
             for name, (kinds, needed) in TOOL_PARAMETERS.items()]
    if tests: decls.append({"type": "function", "function": {"name": "run_test", "description": (
        f"Run one test file in a throwaway copy of {named}, with no network, as a user with no privileges, in"
        f" at most {TEST_SECONDS // 60} minutes. The command is chosen by the file's name: a tests/*.test.ts file runs"
        " as the repository's test runner runs one file in CI (esbuild, CommonJS, the test aliases and environment of"
        " tests/test-config.mjs); another .ts file is bundled with esbuild as CommonJS and run with node; a .mjs, .js or"
        " .cjs file runs with node; a .py file with python3, as CI runs it, and a scripts/test_*_redis.py against a Redis"
        " 7.4 of the run's own. args are passed to the file. write_files"
        " writes files into the copy before the run (for example a short probe test of your own, or a changed line);"
        " copy_from_other_tree copies files from the other tree into the copy (for example the PR's test from head/ into"
        " base/, to see whether it fails before the change). Nothing you write or copy is kept: every run starts from a"
        " fresh copy. Returns the exit code of each step, the end of its output and the lines that report a failure"
        " anywhere in it." + (revised[:-1] + "; copy_from_other_tree copies from head/ into base/ or revisado/." if revised else "")),
        "parameters": {"type": "object", "properties": {
            "tree": {"type": "string", "enum": list(trees)},
            "path": {"type": "string", "description": "the file to run, relative to the tree, e.g. tests/agent-mail-tool.test.ts"},
            "args": {"type": "array", "items": {"type": "string"}},
            "write_files": {"type": "array", "items": {"type": "object", "properties": {"path": {"type": "string"}, "content": {"type": "string"}},
                                                       "required": ["path", "content"]}},
            "copy_from_other_tree": {"type": "array", "items": {"type": "string"}}}, "required": ["tree", "path"]}}})
    return decls


class WrittenNumber:
    """A JSON number of a call's arguments written with a fraction or an exponent (1.5, 3.0, 1e3, 0e4300): a number,
    but never read as a whole number, so none is rounded to a float nor read past what decimal holds."""


def nesting(text):
    """How deep lists and objects go in JSON text: its brackets counted in order, those inside a JSON text (from a
    quote to the next quote that no backslash escapes, or to the end) left out. It is counted before the text is read,
    because how deep Python's json reads depends on the machine's stack (#5663 A3), and by one pass over the text, with
    no pattern, so the time grows with the text's length and no memory grows with it (#5664 A1 of Gemini 4 Neon and
    GPT-6.1 Terra: a pattern took the square of the length of a text with no closing quote, and a pattern's memory grew
    with a text's length)."""
    depth = deepest = 0
    inside = escaped = False
    for c in text:
        if escaped: escaped = False
        elif inside:
            if c == "\\": escaped = True
            elif c == '"': inside = False
        elif c == '"': inside = True
        elif c in "[{":
            depth += 1
            deepest = max(deepest, depth)
        elif c in "]}": depth -= 1
    return deepest


def json_kind(v):
    """What a JSON value is, in the words of an error to the model: a number, written whole or not, is "a number"."""
    if v is None: return "null"
    if isinstance(v, bool): return "true or false"
    if isinstance(v, (int, WrittenNumber)): return "a number"
    return "a list" if isinstance(v, list) else "an object" if isinstance(v, dict) else "a text"


def answer_call(tools, name, arguments):
    """What the model gets for one call of a read tool (Tools): the tool's result, or an error that says what was
    wrong, never an exception, for anything the model could send. name is the tool's name, a text, arguments the call's
    arguments as the model wrote them, JSON text (none, or an empty text, is no argument; anything else that is not a
    text is an error): an object, each of whose names, at any depth, is given once, with lists and objects at most
    MAX_NESTING deep, no NaN or Infinity, naming only the tool's arguments, with those it cannot go without, each text
    argument a text (null for one it can go without is left to the tool's default), checked before anything else is
    read of it, so a number given for a text is said to be a number (#5661 A9 of Gemini 4 Neon). A number argument is
    read by the tool, as_int, when it is written as a whole number (3); one written with a fraction or an exponent
    (3.0, 1e3, 0e4300) is an error, never a float it rounds to (#5661 A3, A7 and A8, #5663 A1 and A2). A ValueError of
    the tool, as for a path outside the copies, is returned as an error too, its text cut at MAX_ERROR_CHARS; any other
    failure of the program is raised. run_test is a tool only when tools has a TestRuns (Tools.tests): its list
    arguments are lists, or null for one it can go without, and what they hold TestRuns checks (RA (e))."""
    offered = {**TOOL_PARAMETERS, **({"run_test": RUN_TEST_PARAMETERS} if getattr(tools, "tests", None) is not None else {})}
    if not isinstance(name, str) or name not in offered:
        return f"error: there is no tool {json.dumps(str(name))[:200]}; the tools are {', '.join(offered)}"
    kinds, needed = offered[name]
    if not (arguments is None or isinstance(arguments, str)): return "error: the arguments are not JSON text"
    if arguments and nesting(arguments) > MAX_NESTING:
        return f"error: the arguments are not JSON as read here: lists and objects nested more than {MAX_NESTING} deep"
    try:
        given = json.loads(arguments, parse_constant=not_json, parse_float=lambda _: WrittenNumber(), object_pairs_hook=unique_names) if arguments else {}
    except ValueError as e:
        return f"error: the arguments are not JSON as read here: {str(e)[:MAX_ERROR_CHARS]}"
    if not isinstance(given, dict): return "error: the arguments are not a JSON object"
    odd = sorted(set(given) - set(kinds))
    if odd: return f"error: {name} has no argument {json.dumps(odd[0])[:200]}; its arguments are {', '.join(kinds)}"
    missing = [k for k in needed if k not in given]
    if missing: return f"error: {name} needs {missing[0]}"
    for k, v in given.items():
        if kinds[k] == "string":
            if not (isinstance(v, str) or (v is None and k not in needed)): return f"error: {k} is a text, not {json_kind(v)}"
        elif kinds[k] == "array":
            if not (isinstance(v, list) or v is None): return f"error: {k} is a list, not {json_kind(v)}"
        elif isinstance(v, WrittenNumber): return f"error: {k} is a whole number, written without a fraction or an exponent"
    try: return getattr(tools, name)(**given)
    except ValueError as e: return f"error: {str(e)[:MAX_ERROR_CHARS]}"


def answer_calls(tools, calls, wrap=False, refuse=False, cut=False):
    """The results of one round of tool calls (answer_call), one for each call, in order: calls are (name, arguments)
    pairs. Once the results given, as they are given (wrapped, with wrap), reach MAX_ROUND_CHARS, each call after gets
    OVER_ROUND, as does each call past the first MAX_ROUND_CALLS, so a round's work is bounded too (#5661 A2 of GPT-6.1
    Terra), and with refuse, past the reading limit, every call gets REFUSED; with cut, when the reply that made the calls
    ended for length, every call gets CUT, and none is run (refuse first). With wrap, each result is given as the
    JSON object {"output": result}, whose escapes can make it several times longer than the result: a
    provider that passes on only the first JSON object found in a tool result's text then passes all of it (measured
    on 07/12/2026: a test's output holding "statuses: {...}" reached Gemini 4 Neon as that object alone)."""
    out, used = [], 0
    for n, (name, arguments) in enumerate(calls):
        over = used >= MAX_ROUND_CHARS or n >= MAX_ROUND_CALLS
        result = REFUSED if refuse else CUT if cut else OVER_ROUND if over else answer_call(tools, name, arguments)
        given = json.dumps({"output": result}, ensure_ascii=False) if wrap else result
        used += len(given)
        out.append(given)
    return out


def escaped_prefix(x, limit):
    """The longest start of x, a line with each backslash doubled and each byte that is not UTF-8 written \\xNN, of at most
    limit characters that ends between two of its units: a character, a \\\\ or a \\xNN."""
    end = 0
    for m in re.finditer(r"\\(?:\\|x[0-9a-f]{2})|.", x[:limit + 4], re.S):
        if m.end() > limit: break
        end = m.end()
    return x[:end]


def read_grep(stream):
    """Reads git grep -z output a piece at a time: (rows, total, tail, others, broken). Each match is "name NUL line NUL
    text" and a line break; the name ends at the NUL byte, so a name holding ":" or a line break is read whole, and a
    name's byte that is not UTF-8 is kept (as a lone surrogate, as list_dir reads it). Rows are made only while one
    result has room; after that a match is only counted, by file, and the files named are bounded too. Each line is
    checked whole for UTF-8, a piece at a time, though only its first KEEP_BYTES are kept; no count grows with the
    number of files."""
    rows, used, total, tail, tail_chars, others = [], 0, 0, [], 0, 0
    name, num, text, size, field, check, ok = bytearray(), bytearray(), bytearray(), 0, 0, None, True
    current, count, hidden, full = None, 0, 0, False

    def close_file():
        nonlocal tail_chars, others
        if not hidden: return
        item = f"{current} ({hidden}{'+' if count >= MAX_PER_FILE else ''})"
        if tail_chars + len(item) + 2 > 10_000: others += 1
        else: tail.append(item); tail_chars += len(item) + 2
    while True:
        chunk = stream.read(CHUNK)
        if not chunk: break
        i = 0
        while i < len(chunk):
            if field < 2:
                j = chunk.find(b"\0", i)
                (name if field == 0 else num).extend(chunk[i:] if j < 0 else chunk[i:j])
                if len(name) > MAX_NAME_BYTES or len(num) > 20: return rows, total, tail, others, True
                if j < 0: break
                field, i = field + 1, j + 1
                if field == 2: check, ok = codecs.getincrementaldecoder("utf-8")("strict"), True
                continue
            j = chunk.find(b"\n", i)
            part = chunk[i:] if j < 0 else chunk[i:j]
            if len(text) < KEEP_BYTES: text.extend(part[:KEEP_BYTES - len(text)])
            size += len(part)
            if ok:
                for k in range(0, len(part), DECODE_BYTES):
                    try: check.decode(part[k:k + DECODE_BYTES])
                    except UnicodeDecodeError: ok = False; break
            if j < 0: break
            if not num.isdigit(): return rows, total, tail, others, True
            if ok:
                try: check.decode(b"", final=True)
                except UnicodeDecodeError: ok = False
            total += 1
            f = shown(bytes(name).decode("utf-8", "surrogateescape"), colon=True)
            if f != current:
                close_file()
                current, count, hidden = f, 0, 0
            count += 1
            cut = size > len(text)
            raw = bytes(text)
            # A line cut inside a character loses only that character: the decoder keeps an unfinished one back.
            if ok: x = codecs.getincrementaldecoder("utf-8")("strict").decode(raw, final=not cut)
            else: x = codecs.getincrementaldecoder("utf-8")("backslashreplace").decode(raw.replace(b"\\", b"\\\\"), final=not cut)
            label, mark = f"{f}:{num.decode()}" + ("" if ok else "!"), "" if ok else NOT_UTF8_LINE
            # Only the line's text is cut, at MAX_LINE_CHARS characters, never the name, the line number or the mark, and a
            # line that is not UTF-8 never inside a \\ or a \xNN, so what is shown reads back (#5561 A8).
            row = (f"{label}:{x}{mark}" if not cut and len(x) <= MAX_LINE_CHARS
                   else f"{label}:{x[:MAX_LINE_CHARS] if ok else escaped_prefix(x, MAX_LINE_CHARS)}{mark} [long line cut: read_file shows it whole]")
            if count == MAX_PER_FILE: row += f" [match {MAX_PER_FILE} of this file, the most a search returns per file: it may have more]"
            # Once one row does not fit, every later match is only counted, so the rows shown are the first ones, in order.
            if full or used + len(row) + 1 > MAX_TOOL_CHARS - 12_000: full = True; hidden += 1
            else: rows.append(row); used += len(row) + 1
            name, num, text, size, field, i = bytearray(), bytearray(), bytearray(), 0, 0, j + 1
    close_file()
    return rows, total, tail, others, bool(field or name or num)


# The requests sent to the reviewer, from the texts of RA (c) and (e), and the form its answer must have. The texts with
# tests (RA (e)) take the most test runs; the read-only texts (RA (c)), also used when a run is repeated without run_test,
# take none (#5569 A1).
FULL_REQUEST = "docs/outside-review-api-full-request-tests.md"
CONFERENCE_REQUEST = "docs/outside-review-api-conference-request-tests.md"
FULL_REQUEST_READ = "docs/outside-review-api-full-request.md"
CONFERENCE_REQUEST_READ = "docs/outside-review-api-conference-request.md"
BLOCKS = ("SUAS REVISÕES", "RESPOSTA DO AUTOR", "DIFF DO PR", "DIFF DA CORREÇÃO")
# A count has at most six ASCII digits: a longer one, or a digit of another script (U+0660, a full-width 0), is out of form,
# never read as a number.
PATS = (r"VEREDITO: (READY|CHANGES)", r"ABERTOS: ([0-9]{1,6})", r"INDEFINIDOS: ([0-9]{1,6})", r"NOVOS: ([0-9]{1,6})", r"FORA: ([0-9]{1,6})")
FULL_PATS = (r"VEREDITO: (READY|CHANGES|CONFERIR)", r"ACHADOS: ([0-9]{1,6})", r"PREEXISTENTES: ([0-9]{1,6})")
WRONG = {"bad": "as últimas cinco linhas não estão na forma pedida (VEREDITO, ABERTOS, INDEFINIDOS, NOVOS e FORA, nesta ordem, cada "
                "linha só com a palavra, os dois-pontos e o valor, e nada depois delas)",
         "first-line": "a primeira linha não é exatamente a linha pedida",
         "incoherent": "o veredito não combina com os quatro números (READY só quando os quatro são zero; CHANGES nos outros casos)",
         "items": "faltam os itens 1 a 4 antes do fecho, cada um no começo de uma linha e na ordem, como o pedido os descreve "
                  "(1. Parte A, 2. Parte B, 3. FORA DA CORREÇÃO e o item 4)"}
# A line that may be an item of the answer, when it is at the first level (cm_first): at most three blanks before it, as
# a list of the first level may have them
# (#5698 N2 of GPT-6.1 Terra: items indented by two blanks were out of form), at most the ** or __ of bold or the #s of a
# heading, or both, the #s first ("## **1. Veredito**", #5701 MÉDIO of GPT-6.1 Terra), its number, 1 to 4, a point, and
# its title, after any blanks, * and _. The blanks, the number and the title.
ITEM = re.compile(r"( {0,3})(?:#{1,6}[ \t]*)?(?:\*\*|__)?([1-4])\.(?![0-9])[ \t*_]*(.*)")
# A line inside a fenced block of code is not an item (#5701 MÉDIO of GPT-6.1 Terra: the form of the request quoted in
# a block was taken for the items), nor is a line inside an HTML block, which is raw HTML, not markdown, and an HTML
# comment is not shown at all (#5702 N2 of GPT-6.1 Terra: items written only in a comment were taken for the review).
# Which lines are in one is read as CommonMark 0.31.2 reads it (cm_blocks), with the block quotes, list items,
# paragraphs and HTML blocks around the fences: a fence opened in a list item ("- ```")
# closes at a fence indented as the item's text, a line that ends the item ends the block too (#5701 A2 and N2 of
# GPT-6.1 Terra), three backticks or more with another backtick after them on the line do not open a block (#5701 N3 and
# N6 of GPT-6.1 Terra, N1 of Gemini 4 Neon), and a fence inside an HTML block is part of that block, not a fence (#5701
# N7 of GPT-6.1 Terra). A line is read by positions in it, never by copies of what is left of it, and what a line needs
# of its own end is found once, so the reading takes time in proportion to the text (#5701 N5 of GPT-6.1 Terra: a line
# of almost two million ">" took 104 seconds). The patterns, each matched where the containers of a line end:
CM_QUOTE = re.compile(r" {0,3}> ?")   # the mark of a block quote, and the one blank after it
CM_LIST = re.compile(r"( {0,3})([-+*]|([0-9]{1,9})[.)])(?= |$)")   # the mark of a list item, and an ordered one's number
CM_HEADING = re.compile(r" {0,3}#{1,6}(?: |$)")   # an ATX heading
CM_SETEXT = re.compile(r" {0,3}(?:=+|-+)[ ]*$")   # the line under a setext heading, after a paragraph
CM_OPEN = re.compile(r" {0,3}(`{3,}|~{3,})")   # the fence that opens a block
CM_CLOSE = re.compile(r" {0,3}(`{3,}|~{3,})[ ]*$")   # the fence that closes one
# The start of an HTML block of each type, 1 to 7, and the end of one of types 1 to 5, on a line; types 6 and 7 end at a
# blank line. These are the patterns of commonmark.js 0.31.2, with its \s (CM_WS) and its case-insensitive matching of
# ASCII letters only.
CM_WS = "[\t\n\x0b\x0c\r \xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]"
CM_WS_SET = frozenset("\t\n\x0b\x0c\r \xa0\u1680\u2028\u2029\u202f\u205f\u3000\ufeff" + "".join(map(chr, range(0x2000, 0x200b))))
CM_HTML_OPEN = (None,
                re.compile(r"<(?:script|pre|textarea|style)(?:" + CM_WS + r"|>|\Z)", re.I | re.A),
                re.compile(r"<!--"),
                re.compile(r"<[?]"),
                re.compile(r"<![A-Za-z]"),
                re.compile(r"<!\[CDATA\["),
                re.compile(r"<[/]?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|"
                           r"details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|"
                           r"h[123456]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|"
                           r"optgroup|option|p|param|section|search|summary|table|tbody|td|tfoot|th|thead|title|tr|"
                           r"track|ul)(?:" + CM_WS + r"|[/]?[>]|\Z)", re.I | re.A),
                None)   # type 7 is read by cm_tag_line
CM_HTML_CLOSE = (None, re.compile(r"</(?:script|pre|textarea|style)>", re.I | re.A), re.compile(r"-->"),
                 re.compile(r"\?>"), re.compile(r">"), re.compile(r"\]\]>"))
CM_QUOTED = ("q",)   # a block quote on the stack of containers


class CmLine:
    """A line of cm_blocks: its text, each tab moved to the next multiple of four, where only blanks are left in it
    (end), and, for each of - * and _, found once when first asked, where only it and blanks are left and where the
    third last of it stands (breaks)."""
    __slots__ = ("text", "end", "breaks")

    def __init__(self, raw):
        self.text = raw.expandtabs(4)
        self.end = len(self.text.rstrip(" "))
        self.breaks = {}


def cm_lead(ln, p, most):
    """The blanks at position p of the line, counted up to most."""
    n = 0
    while n < most and ln.text.startswith(" ", p + n): n += 1
    return n


def cm_break(ln, p):
    """Whether the line is a thematic break from p: at most three blanks, then three or more of one of - * and _, with
    only blanks between and after them."""
    t, q = ln.text, p + cm_lead(ln, p, 3)
    if q >= len(t) or t[q] not in "-*_": return False
    if t[q] not in ln.breaks:
        last = t.rfind(t[q])
        second = t.rfind(t[q], 0, last) if last > 0 else -1
        ln.breaks[t[q]] = len(t.rstrip(t[q] + " ")), t.rfind(t[q], 0, second) if second > 0 else -1
    only, third = ln.breaks[t[q]]
    return only <= q <= third


def cm_fence(ln, p):
    """The fence the line opens at p, or None: three backticks or tildes, or more, at most three blanks in; three
    backticks or more with another backtick after them on the line open no block."""
    m = CM_OPEN.match(ln.text, p)
    if not m or (m.group(1)[0] == "`" and ln.text.find("`", m.end()) >= 0): return None
    return m.group(1)


def cm_item(ln, p, para):
    """(content column, the position its text starts at, whether the item began empty) for a line that starts a list
    item at p, or None. With para, the line follows a paragraph at its own level, and only an item that can interrupt
    it starts: one not empty, and an ordered one only from 1. Five blanks or more after the mark: the text starts one
    blank after it (the rest is indented code)."""
    if cm_break(ln, p): return None
    m = CM_LIST.match(ln.text, p)
    if not m: return None
    e = m.end()
    empty = e >= ln.end
    if para and (empty or (m.group(3) is not None and int(m.group(3)) != 1)): return None
    if empty: return e - p + 1, len(ln.text), True
    n = cm_lead(ln, e, 5)
    if n >= 5: return e - p + 1, e + 1, False
    return e - p + n, e + n, False


def cm_tag_char(c, kind):
    """Whether c is an ASCII letter (kind "a"), a letter, digit or hyphen of a tag name ("t"), the first character of an
    attribute's name ("s"), a later one ("n"), or a character of an unquoted attribute value ("u")."""
    if kind == "u": return c not in "\"'=<>`" and ord(c) > 0x20
    if "a" <= c.lower() <= "z" and c.isascii(): return True
    return c in {"a": "", "t": "0123456789-", "s": "_:", "n": "0123456789:._-"}[kind]


# The moves of cm_tag_line after a tag's name: from each state, the classes of characters it reads (CM_WS_SET is "w",
# the rest as cm_tag_char, or the character itself), each to the state it leads to. A after the name or a value, B in
# the blanks after one, N in an attribute's name, C in the blanks after a name, Q after "=", V in an unquoted value, S
# and T in a value quoted by ' and ", D after "/", E after ">".
CM_TAG_MOVES = {"A": (("w", "B"), ("/", "D"), (">", "E")),
                "B": (("w", "B"), ("s", "N"), ("/", "D"), (">", "E")),
                "N": (("n", "N"), ("w", "C"), ("=", "Q"), ("/", "D"), (">", "E")),
                "C": (("w", "C"), ("=", "Q"), ("s", "N"), ("/", "D"), (">", "E")),
                "Q": (("w", "Q"), ("u", "V"), ("'", "S"), ('"', "T")),
                "V": (("u", "V"), ("w", "B"), ("/", "D"), (">", "E")),
                "S": (("'", "A"), ("not '", "S")), "T": (('"', "A"), ('not "', "T")),
                "D": ((">", "E"),), "E": (("w", "E"),)}


def cm_tag_moves(state, c):
    """The states state leads to on c."""
    for cls, to in CM_TAG_MOVES[state]:
        if cls == "w": ok = c in CM_WS_SET
        elif cls in ("s", "n", "u"): ok = cm_tag_char(c, cls)
        elif cls.startswith("not "): ok = c != cls[4:]
        else: ok = c == cls
        if ok: yield to


def cm_tag_line(text, q):
    """Whether the line from q, a "<", is an open or a closing tag with only blanks after it, which starts an HTML block
    of type 7: what commonmark.js 0.31.2 matches with its pattern of an open tag (a name, attributes, each a blank or
    more, a name and, after a "=", a value unquoted or quoted, and "/>" or ">") or of a closing one. Its class of blanks (CM_WS_SET)
    holds blanks that an unquoted value may also hold, so the pattern can take a text in many ways, and backtracking
    through them took seconds on a line of a few thousand (#5711 MÉDIO of GPT-6.1 Terra: "<a x=", 5,000 no-break
    spaces and "!"). Here every way is followed at once, as a set of states, so the reading takes time in proportion to
    the line."""
    n, i = len(text), q + 1
    closing = text.startswith("/", i)
    i += closing
    if i >= n or not cm_tag_char(text[i], "a"): return False
    i += 1
    while i < n and cm_tag_char(text[i], "t"): i += 1
    if closing:
        while i < n and text[i] in CM_WS_SET: i += 1
        states = {"E"} if text.startswith(">", i) else set()
        i += 1
    else:
        states = {"A"}
    while states and i < n:
        states = {to for s in states for to in cm_tag_moves(s, text[i])}
        i += 1
    return "E" in states


def cm_html(ln, p, para):
    """The type of the HTML block the line starts at p, 1 to 7, or 0. With para, the line follows a paragraph, which an
    HTML block of type 7 does not interrupt."""
    q = p + cm_lead(ln, p, 3)
    if not ln.text.startswith("<", q): return 0
    for kind in range(1, 7):
        if CM_HTML_OPEN[kind].match(ln.text, q): return kind
    return 7 if not para and cm_tag_line(ln.text, q) else 0


def cm_starts(ln, p):
    """Whether the line starts a block at p, so it is not the lazy continuation of a paragraph left open in a container
    the line does not continue."""
    if ln.text.startswith("    ", p): return False
    return bool(CM_QUOTE.match(ln.text, p) or cm_fence(ln, p) or CM_HEADING.match(ln.text, p) or cm_break(ln, p)
                or cm_item(ln, p, False) or cm_html(ln, p, True))


CM_ESCAPABLE = frozenset("!\"#$%&'()*+,./:;<=>?@[\\]^_`{|}~-")
CM_JS_WS = "".join(sorted(CM_WS_SET))


def cm_spaces(s, i, newline):
    """The position after the spaces at i, and, with newline, at most one line end and the spaces after it."""
    while s.startswith(" ", i): i += 1
    if newline and s.startswith("\n", i):
        i += 1
        while s.startswith(" ", i): i += 1
    return i


def cm_line_end(s, i):
    """The position after the spaces at i and the line end after them, or None when something else follows them."""
    i = cm_spaces(s, i, False)
    if i == len(s): return i
    return i + 1 if s[i] == "\n" else None


def cm_label(s, i):
    """The position after the link label at i ("[", at most 999 code units of UTF-16, none an unescaped bracket, and
    "]"), or None: what commonmark.js 0.31.2 matches with its pattern of a label, read one character at a time."""
    if not s.startswith("[", i): return None
    j, tokens, units = i + 1, 0, 0
    while j < len(s) and s[j] != "]":
        c = s[j]
        if c == "[": return None
        wide = ord(c) > 0xFFFF
        if c == "\\":
            if j + 1 >= len(s): return None
            nxt = s[j + 1]
            tokens += 2 if ord(nxt) > 0xFFFF else 1
            units += 1 + (2 if ord(nxt) > 0xFFFF else 1)
            j += 2
        else:
            tokens += 2 if wide else 1
            units += 2 if wide else 1
            j += 1
    if j >= len(s) or tokens > 1000 or units + 2 > 1001: return None
    return j + 1


def cm_destination(s, i):
    """The position after the link destination at i, or None: in <> (no <, > or line end in it, a backslash taking the
    character after it) or, otherwise, up to a space, a tab or a line end, its parentheses balanced."""
    if s.startswith("<", i):
        j = i + 1
        while j < len(s):
            c = s[j]
            if c == ">": return j + 1
            if c in "<\n": return None
            if c == "\\":
                if j + 1 >= len(s) or s[j + 1] in "\n\r\u2028\u2029": return None
                j += 2
            else:
                j += 1
        return None
    j, depth = i, 0
    while j < len(s):
        c = s[j]
        if c == "\\" and j + 1 < len(s) and s[j + 1] in CM_ESCAPABLE: j += 2
        elif c == "(":
            depth += 1; j += 1
        elif c == ")":
            if depth < 1: break
            depth -= 1; j += 1
        elif c in " \t\n\x0b\x0c\r": break
        else: j += 1
    if (j == i and not s.startswith(")", j)) or depth != 0: return None
    return j


def cm_title(s, i):
    """The position after the link title at i, in "", '' or (), or None; a backslash takes the character after it."""
    if i >= len(s) or s[i] not in "\"'(": return None
    close = ")" if s[i] == "(" else s[i]
    j = i + 1
    while j < len(s):
        c = s[j]
        if c == "\\":
            if j + 1 >= len(s): return None
            j += 2
        elif c == close: return j + 1
        elif c == "(" and close == ")": return None
        else: j += 1
    return None


def cm_reference(s, i):
    """The position after the link reference definition at i, or None, as commonmark.js 0.31.2 parses one at the start
    of a paragraph's text: a label with more than blanks in it, ":", the destination, an optional title, and the end of
    the line; a title not followed by the end of the line is dropped when the line ends after the destination."""
    j = cm_label(s, i)
    if j is None or not s[i + 1:j - 1].strip(CM_JS_WS) or not s.startswith(":", j): return None
    j = cm_destination(s, cm_spaces(s, j + 1, True))
    if j is None: return None
    before = j
    k = cm_spaces(s, j, True)
    title = cm_title(s, k) if k != before else None
    end = cm_line_end(s, title) if title is not None else None
    return end if end is not None else cm_line_end(s, before)


def cm_only_references(text):
    """Whether a paragraph's text is link reference definitions and nothing else, so a line of = or - under it is no
    setext heading: commonmark.js takes them out of the paragraph first, and an empty paragraph makes no heading."""
    i = 0
    while text.startswith("[", i):
        j = cm_reference(text, i)
        if j is None: break
        i = j
    return i == len(text)


def cm_text(raw, col):
    """A paragraph's line as commonmark.js keeps it: the row from the character at column col (tabs moved to the next
    multiple of four), its first that is not a blank, with a line end after it and each NUL as U+FFFD."""
    c = 0
    for i, ch in enumerate(raw):
        if c >= col and ch not in " \t": return raw[i:].replace("\0", "\ufffd") + "\n"
        c = c + 4 - c % 4 if ch == "\t" else c + 1
    return "\n"


def cm_blocks(rows, tops=None):
    """For each row, "f" when it is part of a fenced block of code (its fences included), "h" when it is part of an HTML
    block, and "" otherwise, as CommonMark 0.31.2 reads the block structure: block quotes, list items (with the content column of each, the blank line that ends an item that
    began empty, and lazy continuation lines), paragraphs, indented code, ATX and setext headings, thematic breaks, HTML
    blocks of the seven types and fences; a tab moves to the next multiple of four. A paragraph of link reference
    definitions alone makes no setext heading (cm_only_references; #5711 LEVE of Gemini 4 Neon). A fence closes at a fence of its own
    character, at least as long, with only blanks after it, within the containers it opened in, or where a line ends one
    of them, or at the end. The containers are a stack, each block quote CM_QUOTED and each list item ["l", the blanks
    of its content column, whether it began empty]; stops holds, in order, the place on it of each block quote and of an
    item that began empty and has had no other line, where a blank line stops continuing them. The tests hold it against
    the reference implementation (commonmark.js 0.31.2) on cases of each kind. With tops, a list, it also gets, for each
    row, whether the row is at the first level of the answer: in no container, or the first line of a list item that is
    in none, also when that line opens a list or a block quote in the item, as in "4. - test.py: passed" (#5711 MÉDIO of
    GPT-6.1 Terra, N1 of Gemini 4 Neon in its conference). A row in a block quote, in a list item it does not start, in
    an item of an item that does not start a top item, or the lazy continuation of a paragraph in an item, is not."""
    out, stack, stops, leaf, para, text = [], [], [], None, False, []
    if tops is None: tops = []
    # text: the lines of the paragraph open, as commonmark.js keeps them, read when a line of = or - comes under it
    # leaf: the fenced block open, ("f", its character, its length, how many containers it opened in), the HTML block
    # open, ("h", its type, how many containers it opened in), or None
    for raw in rows:
        ln = CmLine(raw)
        t, p, i = ln.text, 0, 0
        while i < len(stack):   # the containers the line continues
            c = stack[i]
            if c is CM_QUOTED:
                m = CM_QUOTE.match(t, p)
                if not m: break
                p = m.end()
            elif p >= ln.end:   # a blank rest continues every list item up to the next stop, and stops there
                j = bisect.bisect_left(stops, i)
                i = stops[j] if j < len(stops) else len(stack)
                break
            elif t.startswith(c[1], p):
                p += len(c[1])
                if c[2]:   # it began empty, and now has a line
                    c[2] = False
                    del stops[bisect.bisect_left(stops, i)]
            else:
                break
            i += 1
        if leaf is not None:
            if i >= leaf[-1] and leaf[0] == "f":
                m = CM_CLOSE.match(t, p)
                if m and m.group(1)[0] == leaf[1] and len(m.group(1)) >= leaf[2]: leaf = None
                out.append("f")
                tops.append(False)
                continue
            if i >= leaf[-1] and not (p >= ln.end and leaf[1] >= 6):   # a blank line ends an HTML block of type 6 or 7
                if leaf[1] <= 5 and CM_HTML_CLOSE[leaf[1]].search(t, p): leaf = None
                out.append("h")
                tops.append(False)
                continue
            leaf = None   # a line that ends a container the block opened in ends the block
        if i < len(stack):
            if para and p < ln.end and not cm_starts(ln, p):
                out.append("")   # the lazy continuation of the paragraph
                tops.append(False)
                text.append(cm_text(raw, p))
                continue
            del stack[i:]
            del stops[bisect.bisect_left(stops, i):]
            para = False
        while not t.startswith("    ", p):   # the containers the line opens
            m = CM_QUOTE.match(t, p)
            if m:
                stops.append(len(stack))
                stack.append(CM_QUOTED)
                p, para = m.end(), False
                continue
            item = cm_item(ln, p, para)
            if not item: break
            if item[2]: stops.append(len(stack))
            stack.append(["l", " " * item[0], item[2]])
            p, para = item[1], False
        tops.append(i == 0 and (not stack or stack[0] is not CM_QUOTED))   # a top item's first line, whatever it opens
        indented = t.startswith("    ", p)
        mark = None if indented else cm_fence(ln, p)
        kind = 0 if indented or mark else cm_html(ln, p, para)
        if mark:
            leaf, para = ("f", mark[0], len(mark), len(stack)), False
        elif kind:
            leaf, para = ("h", kind, len(stack)), False
            if kind <= 5 and CM_HTML_CLOSE[kind].search(t, p): leaf = None   # it ends on the line it starts
        elif p >= ln.end or (not indented and (CM_HEADING.match(t, p) or cm_break(ln, p)
                                               or (para and CM_SETEXT.match(t, p) and not cm_only_references("".join(text))))):
            para = False
        elif para:   # the paragraph goes on (indented code interrupts none); after definitions alone, from this line
            if not indented and CM_SETEXT.match(t, p): text = []
            text.append(cm_text(raw, p))
        elif not indented:
            para, text = True, [cm_text(raw, p)]   # a paragraph
        out.append("f" if mark else "h" if kind else "")
    return out
# The name each item's title is, as the request names the item (casefolded), followed only by blanks and then a mark
# (:, ., a dash, a parenthesis, * _ or `) or the end of the line; None, a title read otherwise. The request writes
# "2. Parte B:", so a line that goes on with words, such as "2. Parte B não foi conferida" in a list inside Part A, is
# not item 2 (#5698 A1 of GPT-6.1 Terra), nor one that names the part further on.
ITEM_NAMES = {False: ("veredito", None, None, None), True: ("parte a", "parte b", "fora da correção", None)}
ITEM_AFTER_NAME = r"[ \t]*(?:[:.\-–—*_`(]|$)"
# A complete review is read by its structure alone: items 1 to 4 at the first level, in order, item 1 named Veredito as
# the request writes it; what items 2 to 4 say is not judged here. No rule on their words tells a report of the tests
# from a finding written in its place: each narrower rule refused a real report (#5699 A8 and A9, #5700 A15 and A22 of
# GPT-6.1 Terra, #5699 A11 of Gemini 4 Neon), each wider one took a finding (#5699 A2, #5700 A9 and A23 of GPT-6.1
# Terra). This reading only decides whether the answer is in form, so an answer that lost the body of the review (its
# closing lines alone, #5697 A1 of GPT-6.1 Terra) is out of form, and the turns of a review (run_turns) ask for it again:
# a finding written in the place of an item is not lost, since the review is published whole and its findings count
# (ZA (b)), and a review whose item 4 does not say its tests does not count (RA (e)); who counts the review reads that
# (DC (j)).


def item_titled(title, conference, index):
    """Whether title (its marks of bold and code before it taken out) is that of item index + 1 of a conference or of a
    complete review: the name ITEM_NAMES gives it, read casefolded, followed only by a mark or the end of the line, or
    any title where ITEM_NAMES gives none (the comment above)."""
    name = ITEM_NAMES[conference][index]
    return name is None or re.match(re.escape(name) + ITEM_AFTER_NAME, title.casefold()) is not None


class RequestError(ValueError):
    """A request that cannot be made as RA (c) and (e) ask: it is never sent."""


def need(ok, message):
    if not ok: raise RequestError(message)


def need_ids(*shas, **numbers):
    """Each commit is a full ID and each number a whole number above zero, so nothing else is ever written in a request."""
    for s in shas: need(isinstance(s, str) and re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", s), f"a commit is its full ID, not {s!r}")
    for k, n in numbers.items(): need(type(n) is int and n > 0, f"{k} is a whole number above zero, not {n!r}")


def fill(text, pairs):
    """text with each marker of pairs replaced by its value, everywhere it stands; a marker missing is an error."""
    for k, v in pairs:
        need(k in text, f"the request text needs the marker {k}")
        text = text.replace(k, v)
    return text


def with_runs(pairs, marker, runs):
    """pairs, and the most test runs when the text is one with tests: runs is None for a read-only text, which has no
    such marker, and a whole number above zero for a text with tests, which needs it."""
    if runs is None: return pairs
    need_ids(runs=runs)
    return pairs + ((marker, str(runs)),)


def full_request(template, pr, head, base, rounds, runs, diff):
    """The complete review's request: the text of RA (c), or of RA (e) with runs, with its markers filled, the diff last,
    so nothing inside the diff is ever taken for a marker."""
    need_ids(head, base, pr=pr, rounds=rounds)
    need(diff.strip(), "empty diff")
    text = fill(template, with_runs((("{{PR}}", str(pr)), ("{{COMMIT}}", head), ("{{BASE}}", base), ("{{ROUNDS}}", str(rounds))), "{{RUNS}}", runs))
    need(text.count("{{DIFF}}") == 1 and "{{" not in text.replace("{{DIFF}}", ""), "a marker was left in the request")
    return text.replace("{{DIFF}}", diff)


def review_block(kind, head, text, pr, why=None, by_api=True):
    """One entry of SUAS REVISÕES: a review this reviewer wrote, pasted as published. kind is completa, conferencia or
    focal; why, when given, is why that run did not count (RA (c)); by_api is False for a review of the same reviewer
    written outside the API (the Codex with the same model, RA (b), or the owner's computer, DC (e)). A complete review
    written outside the API has no fixed closing lines: it is pasted as published, and the entry says so (#5569 A6). A
    conference has the form of DC (g) on either path, so it is always checked against its first line and its closing
    lines (#5569 A8)."""
    names = {"completa": "Revisão completa", "conferencia": "Conferência", "focal": "Revisão focal"}
    need(kind in names, f"a review is completa, conferencia or focal, not {kind!r}")
    need_ids(head, pr=pr)
    need(text.strip(), "an empty review")
    need(type(by_api) is bool, "by_api is True or False")
    # The reason a run did not count is one line of text, so the entry's first line stays one line (#5569 A2).
    need(why is None or (isinstance(why, str) and why.strip() and not re.search(r"[\r\n]", why)), "why a run did not count is one line of text")
    # A run that did not count is pasted whole, whatever its form (RA (c)), and so is a focal review (DC (e)), which may
    # have no closing lines. A complete review or a conference that counted is read by its closing lines, never by a
    # verdict quoted above them, and ends in READY or CHANGES: one that ends in CONFERIR did not count (#5569 A2).
    if why is None and by_api and kind == "completa":
        form, verdict, _ = full_check(text)
        need(form == "ok" and verdict in ("READY", "CHANGES"), "a complete review that counted ends in READY or CHANGES, in form")
    # A focal review by API does not count yet (RA (a)), so it enters only as a run that did not count, with the reason,
    # never as a later review that moves the reviewed head (#5570 A1).
    need(not (kind == "focal" and by_api and why is None), "a focal review by API does not count (RA (a)): give why")
    if why is None and kind == "conferencia":
        # the items 1 to 4 are asked of a conference by API, not of one pasted from outside it, whose request may name its
        # parts otherwise (#5698 A4 of GPT-6.1 Terra)
        need(conf_check(text, first_line(pr, head))[0] in (("ok",) if by_api else ("ok", "items")),
             "a conference that counted is in the form of DC (g), for this PR and head")
    mark = f" Esta execução não contou: {why}." if why else ""
    where = "" if by_api else ", fora da API"
    return f"{names[kind]} do PR #{pr}, feita por você no head {head}{where}.{mark} Como foi escrita:\n\n" + text


def first_line(pr, head):
    return f"Conferência do PR #{pr} no head {head}"


def check_conference_template(text, pr, head, rounds):
    """The structure of a conference request, checked before the blocks are pasted, since a pasted review, answer or diff
    may quote a header line or a marker."""
    own = re.split(r"(?m)^===== SUAS REVISÕES =====$", text)
    need(len(own) == 2, "the request needs exactly one SUAS REVISÕES block")
    need(own[0].count(first_line(pr, head)) == 1, "the request does not name this PR and head as the first line of the answer")
    need(not re.search(r"@@[A-Z_]+@@", own[0]) and "{{" not in own[0], "a marker was left in the request")
    need(f"no máximo {rounds} rodadas" in own[0], "the request names another reading limit")
    blocks = re.split(r"(?m)^===== (SUAS REVISÕES|RESPOSTA DO AUTOR|DIFF DO PR|DIFF DA CORREÇÃO) =====$", text)
    need(tuple(blocks[1::2]) == BLOCKS, "the request needs its four blocks, once each and in order")
    need([b.strip() for b in blocks[2::2]] == ["@@REVISOES@@", "@@RESPOSTA@@", "@@PRDIFF@@", "@@FIXDIFF@@"], "each block holds only its marker")


def conference_request(template, pr, head, reviewed, base, rounds, runs, reviews, answer, prdiff, fixdiff):
    """The conference's request: the text of RA (c), or of RA (e) with runs, with its markers filled and its four blocks
    pasted as written. reviews is a list of review_block entries, never one text (#5569 A4)."""
    need_ids(head, reviewed, base, pr=pr, rounds=rounds)
    need(isinstance(reviews, (list, tuple)) and reviews and all(isinstance(r, str) and r.strip() for r in reviews),
         "a conference needs this reviewer's earlier reviews, as a list of entries")
    # The reviewed head may hold no change from the base (a correction that undid the PR): it is said so (#5569 A3).
    if not prdiff.strip(): prdiff = "vazio: o head revisado não muda nenhum arquivo da base"
    if not fixdiff.strip(): fixdiff = "vazio: o autor não mudou nenhum arquivo"
    text = fill(template, with_runs((("@@PR@@", str(pr)), ("@@HEAD_REVISADO@@", reviewed), ("@@HEAD@@", head), ("@@BASE@@", base),
                                     ("@@ROUNDS@@", str(rounds))), "@@RUNS@@", runs))
    check_conference_template(text, pr, head, rounds)
    # Only the line break that ends a diff is left out, so the block ends cleanly; the rest is kept as written.
    blocks = {"@@REVISOES@@": "\n\n".join(reviews), "@@RESPOSTA@@": answer, "@@PRDIFF@@": prdiff.rstrip("\n"), "@@FIXDIFF@@": fixdiff.rstrip("\n")}
    need(all(v.strip() for v in blocks.values()), "a block of the request is empty")
    # One pass, so a pasted block that holds marker-like text (a PR that changes the request texts) stays as it is.
    return re.sub("|".join(map(re.escape, blocks)), lambda m: blocks[m.group(0)], text)


def lines_of(text):
    """The answer's lines as written: a CRLF line end is a line end, and one final line break is left out."""
    t = text.replace("\r\n", "\n")
    return (t[:-1] if t.endswith("\n") else t).split("\n")


def cm_first(rows):
    """For each row, whether it is at the first level of the answer (cm_blocks) and in no fenced block of code or HTML
    block."""
    tops = []
    return [k == "" and top for k, top in zip(cm_blocks(rows, tops), tops)]


def has_items(rows, conference, first):
    """Whether rows hold the items 1 to 4 that the request asks the answer to write, in order, with any lines between
    them, each a line of ITEM whose title is that of the item (item_titled, for a conference or a complete review) and
    at the first level of the answer (first, one flag a row, from cm_first on the whole answer). A line of a list inside
    an item, or of a block quote, is not taken for an item (#5698 A1 of GPT-6.1 Terra: a list in Part A, indented by
    three, was taken for the items), whatever item 1 is: a list item, a heading or a line in bold (#5702 N3 of GPT-6.1
    Terra: headings indented by three after "# 1. Veredito" were refused; #5711 MÉDIO of GPT-6.1 Terra: headings indented
    by three after the list of item 1 had ended were refused, and items nested in a list after item 1 in bold were
    taken). Nor is a line in a fenced block of code or in an HTML block (#5701 MÉDIO, A2, N2 and N3 of GPT-6.1 Terra, N1
    of Gemini 4 Neon; #5702 N2 of GPT-6.1 Terra). Of the 403 complete reviews
    and 536 conferences received until 12/12/2026, 4 complete reviews leave the form under this reading, each without
    the items: three of the closing lines alone or a line and the closing lines (two rehearsals and a test of the
    command line), and one that lists the PR's files in their place; none other changes form."""
    want = 0
    for row, top in zip(rows, first):
        m = ITEM.match(row) if top else None
        if not m or int(m.group(2)) != want + 1 or not item_titled(m.group(3).lstrip("*_` "), conference, want): continue
        want += 1
        if want == 4: return True
    return False


def conf_check(text, first):
    """The form of a conference answer: (form, numbers). form is ok, bad (the five closing lines are not as asked),
    incoherent (the verdict does not match the numbers), first-line (the first line is not the one asked for) or items
    (the items 1 to 4 the request asks for are not between the first line and the closing lines, has_items: an answer of
    its first line and its closing lines alone holds none of them; #5697 A1 of GPT-6.1 Terra)."""
    rows = lines_of(text)
    tail = rows[-5:]
    m = [re.fullmatch(p, l) for p, l in zip(PATS, tail)] if len(tail) == 5 else [None]
    if not all(m): return "bad", None
    nums = [int(x.group(1)) for x in m[1:]]
    if (m[0].group(1) == "READY") != (sum(nums) == 0): return "incoherent", nums
    if rows[0] != first: return "first-line", nums
    return ("ok" if has_items(rows[1:-5], True, cm_first(rows)[1:-5]) else "items"), nums


def full_check(text):
    """The form of a complete review: (form, verdict, findings). form is ok, bad (the three closing lines are not as
    asked), incoherent (no finding in CHANGES, or one in READY or CONFERIR) or items (the items 1 to 4 the request asks
    for are not before the closing lines, has_items: an answer of the closing lines alone, or of a sentence and the
    closing lines, holds none of them; #5697 A1 of GPT-6.1 Terra, in the review and in both conferences: asked for its
    answer again, a reviewer could send its closing lines with nothing of the review)."""
    lines = lines_of(text)
    m = [re.fullmatch(p, l) for p, l in zip(FULL_PATS, lines[-3:])] if len(lines) >= 3 else [None]
    if not all(m): return "bad", None, None
    v, a = m[0].group(1), int(m[1].group(1))
    if (v == "CHANGES") != (a >= 1): return "incoherent", v, a
    return ("ok" if has_items(lines[:-3], False, cm_first(lines)[:-3]) else "items"), v, a


def again(fmt, first):
    """What is sent to the reviewer when a conference answer is out of form: it sends the whole answer again."""
    return (f"Sua resposta não está no formato pedido: {WRONG[fmt]}. Envie a resposta inteira de novo (os itens 1 a 4 e o "
            f"fecho), começando exatamente pela linha \"{first}\" e terminando pelas cinco linhas do fecho. Só a resposta que "
            "você enviar agora será lida.")


# 4. The streamed reply of one call to the API (RA (c)), read piece by piece.
MAX_SSE_LINE = 4 << 20           # one line of the API's event stream, and the data of one event
MAX_STREAM_BYTES = 32 << 20      # all the lines of one reply, as they arrive
MAX_REPLY_CHARS = 2_000_000      # what is kept of the text of one reply
MODEL_NAME_CUT = 100             # a second model a reply names is said in its error by this many characters
MAX_META_CHARS = 1 << 16         # kept apart: how it finished and the usage other than the cost; each model and each provider the same
READ_BYTES = 1 << 16            # what one read asks for, of what has already arrived
MAX_ID_CHARS = 1000              # the call's ID, kept apart too, as the cost is: neither is ever left out for room
NEW_PART = 100                   # counted for each tool call or reasoning block begun, so their number is bounded too
TEXT_FIELDS = ("text", "summary", "data")   # the fields of a reasoning block that arrive in pieces


class Permanent(Exception):
    """An API error that the same call would only repeat (a refused key, no credit, a bad request): the run stops."""


class Transient(Exception):
    """A refused or dropped call that may pass a little later (429, 5xx, a cut connection, an unreadable line)."""


def permanent(code):
    """An HTTP code that the same call would only repeat: a 4xx other than 408 and 429. Every other code may pass later."""
    return type(code) is int and 400 <= code < 500 and code not in (408, 429)


def parse_stream(reply, into=None):
    """One streamed reply of the API, read from reply (the HTTP reply, whose read1(n) gives what has already arrived),
    its lines split as they arrive (stream_lines), so no more than MAX_SSE_LINE bytes and one read is ever held of one
    line: a line longer than MAX_SSE_LINE is refused there, never read further. The reply is read as the event stream
    defines it (read_stream): an event's data lines are joined and read as one JSON object at the empty line that ends
    it. Returns the text, the tool calls, the reasoning (its blocks, and its text as the API also sends it), the usage,
    the model and provider that served it, the generation ID and how it finished. An error in the stream is Permanent
    when the same call would only repeat it (a 4xx other than 408 and 429) and Transient otherwise; an event that cannot
    be read, a failure of the reply itself (a dropped connection) and a stream that ends before its [DONE] are Transient
    too. The error carries what had arrived (partial), so the cost and the generation ID of a call that did reach the
    model are never lost: after an event that cannot be read, the events that follow are still read for the ID, the model,
    the provider, the cost and the counts of tokens alone (salvage), up to the [DONE], and only then is the first failure raised; the first error event decides instead, and
    the reading goes on after it in the same way, so a cost sent after it is kept. reached says whether the model was
    reached: an event brought an ID, a usage or a choice (an error event alone does not). Reading stops at the [DONE],
    and the reply is closed (when it can be) however the reading ends. A reply read past its call's end (a Call gone
    late) is never whole, even with its [DONE]: it fails as a cut, with what had arrived, unless an error event among
    what had arrived decides first, as above (#5591 A2 and N10). into, when given, is a dict of the caller's that the
    reply is read into as it arrives, so what had been kept of it (its ID, the cost it claims) is the caller's on every
    way out of the reading, an interruption included: whatever had been written into it when the reading ends stays
    there, however the reading ends, which can be a part of an event. into must be a dict or a subclass of one, by its
    real class (TypeError otherwise, before it is changed); the reply is closed however that fails."""
    r = {"text": "", "calls": [], "reasoning": [], "thinking": "", "usage": {}, "served": None, "provider": None, "gen": None, "finish": None, "odd": None, "reached": False}
    try:
        if into is not None:
            if not issubclass(type(into), dict): raise TypeError("into is not a dict")
            into.clear(); into.update(r); r = into
        read_stream(reply, r)
        whole_unicode(r)
    except (Permanent, Transient) as e:
        # What goes with an error is always valid Unicode: half of a character left in its text, in a tool call's name
        # or arguments, or in the reasoning (it could not be written) is shown as U+FFFD there. That text is never an
        # answer.
        r["text"] = mended(r["text"])
        for c in r["calls"]: c["name"], c["args"] = mended(c["name"]), mended(c["args"])
        r["thinking"] = mended(r["thinking"])
        for b in r["reasoning"]:
            for k in TEXT_FIELDS:
                if k in b: b[k] = mended(b[k])
        e.partial = r
        raise
    finally:
        # Closing what is left of the reply cannot change what was read, nor the error the reading ended with: a failure
        # to close it is not an error of the call, whatever error the reply raises for it.
        close = getattr(reply, "close", None)
        try:
            if close: close()
        except Exception: pass
    return r


def joined(parts):
    """The pieces of a text joined once, with a character the API escaped as two halves (a surrogate pair, as JSON writes
    an emoji) made whole again when its halves came in different pieces."""
    return "".join(parts).encode("utf-16", "surrogatepass").decode("utf-16", "surrogatepass")


def mended(text):
    """A text with each half of a character (a lone surrogate) shown as U+FFFD, so it can be written."""
    return "".join("\ufffd" if "\ud800" <= c <= "\udfff" else c for c in text)


def whole_unicode(r):
    """A reply whose text, a tool call's name or arguments, the reasoning's text, or a reasoning block's text, summary
    or data, keeps half of a character (a lone surrogate, which JSON can carry and UTF-8 cannot), once its pieces are
    joined, is refused: it could not be written, published or hashed."""
    for what, v in ([("text", r["text"]), ("reasoning", r["thinking"])] + [(f"tool call's {k}", c[k]) for c in r["calls"] for k in ("name", "args")]
                    + [(f"reasoning block's {k}", b[k]) for b in r["reasoning"] for k in TEXT_FIELDS if k in b]):
        try: v.encode("utf-8")
        except UnicodeEncodeError: raise Transient(f"the reply's {what} carries half of a character, which is not valid Unicode") from None


def whole(v, name):
    """The ID, the model, the provider or how the reply finished, each sent whole in one event: one that carries half of a
    character is refused before it is kept, so what is kept, and what goes with an error, is valid Unicode."""
    try: v.encode("utf-8")
    except UnicodeEncodeError: raise Transient(f"the reply's {name} carries half of a character, which is not valid Unicode") from None
    return v


def piece(d, name, kind):
    """A field of the stream that must be of a kind, or absent (None): anything else makes the reply unreadable."""
    v = d.get(name)
    if isinstance(v, Twice): raise Transient(f"the reply gives its {name} more than once")
    if v is not None and not isinstance(v, kind): raise Transient(f"the reply's {name} is not a {kind.__name__}")
    return v


def count(st, n, meta=False):
    """n more characters kept of the reply, refused before they are kept when they would pass the cap: what is kept never
    passes it, also on an error line, whose error then decides. How the reply finished and the usage other than its cost
    (meta) have a cap of their own, MAX_META_CHARS; the call's ID, its cost and the models and providers that served it
    (meta) are kept apart from both caps, so nothing else kept ever leaves them out of what goes with an error."""
    key, cap, what = ("meta", MAX_META_CHARS, "the reply's finish and usage") if meta else ("size", MAX_REPLY_CHARS, "the reply")
    if st[key] + n > cap: raise Transient(f"{what} pass {cap} characters" if meta else f"{what} passes {cap} characters")
    st[key] += n


def sized(k, v):
    """The size of the field k: v as it is kept, or a Transient when v cannot be written as JSON or carries half of a
    character."""
    n = len(k) + len(dumped(v))
    try: json.dumps({k: v}, ensure_ascii=False).encode("utf-8")
    except UnicodeEncodeError: raise Transient(f"the reply's {dumped(k[:100])} carries half of a character, which is not valid Unicode") from None
    return n


def put(st, store, k, v, meta=False):
    """v kept as store[k], counting only what it changes in what is kept: a field sent again in each piece replaces its
    earlier value, so it is counted once, at its latest size, never once per piece."""
    n = sized(k, v)
    count(st, n - st["held"].get((id(store), k), 0), meta)
    store[k] = v; st["held"][(id(store), k)] = n


def dumped(v):
    """v written as JSON, or a Transient when it is nested too deeply to be written."""
    try: return json.dumps(v, default=inexact)
    except (RecursionError, ValueError): raise Transient("a field of the reply is nested too deeply") from None


LINE_END = re.compile(rb"[\r\n]")


def stream_lines(reply):
    """The lines of the stream, as bytes without their ends, as the event stream defines them: a line ends with "\r\n",
    "\n" or "\r", and the last one may have no end. The reply is read with read1, which gives what has already arrived
    (at most READ_BYTES), so the reading never waits for more than the [DONE] that ends it. A "\r" that ends what was
    read waits for the next read, where a "\n" that follows it belongs to it. What is held of a line never passes
    MAX_SSE_LINE bytes and one read: a line longer than that is refused there, never read further. All the lines, with
    their ends, are counted one at a time as they are given, so every line that fits in MAX_STREAM_BYTES is given before
    the cap is raised, and the bytes after the [DONE] are never counted. A failure of the reading is a Transient (a
    Permanent or Transient it raises is kept as it is), and it carries, as pending, what had arrived of the line it
    cut."""
    read1 = getattr(reply, "read1", None)
    if read1 is None: raise Transient("the reply cannot be read: it has no read1")
    buf, total, after_cr = bytearray(), 0, False
    while True:
        try: chunk = read1(READ_BYTES)
        except (Permanent, Transient) as e:
            e.pending = bytes(buf)
            raise
        except Exception as e:
            cut = Transient(safe_text(f"the reply could not be read: {told(e, 200)}"))   # never raising (#5626 achado 1 of GPT-6.1 Terra)
            cut.pending = bytes(buf)
            raise cut from None
        if not chunk:
            if buf: yield bytes(buf)
            return
        if after_cr and chunk[:1] == b"\n": chunk, total = chunk[1:], total + 1
        after_cr, start, scan = False, 0, len(buf)
        buf += chunk
        while True:
            m = LINE_END.search(buf, scan)
            if m is None: break
            end = m.start()
            if end - start > MAX_SSE_LINE: raise Transient(f"a line of the reply passes {MAX_SSE_LINE} bytes")
            line = bytes(buf[start:end])
            if buf[end] == 13:
                if end + 1 < len(buf):
                    if buf[end + 1] == 10: end += 1
                else: after_cr = True
            total += end + 1 - start
            if total > MAX_STREAM_BYTES: raise Transient(f"the lines of the reply pass {MAX_STREAM_BYTES} bytes")
            start = scan = end + 1
            yield line
        del buf[:start]
        if len(buf) > MAX_SSE_LINE: raise Transient(f"a line of the reply passes {MAX_SSE_LINE} bytes")
        if total + len(buf) > MAX_STREAM_BYTES: raise Transient(f"the lines of the reply pass {MAX_STREAM_BYTES} bytes")


def safe_text(text):
    """A message made of text from outside (an exception's), with half of a character written as its escape, so the
    message is always valid Unicode."""
    return text.encode("utf-8", "backslashreplace").decode("utf-8")


def stream_text(raw, first):
    """One line of the stream as text, the byte order mark that may begin the stream dropped from the first; a line
    that is not UTF-8 is a Transient in its place."""
    if first and raw.startswith(b"\xef\xbb\xbf"): raw = raw[3:]
    try: return raw.decode("utf-8")
    except UnicodeDecodeError: return Transient("a line of the reply is not UTF-8")


def field_of(line):
    """A line of an event as the event stream defines it: (name, value), the value without the one space that may follow
    the colon; a line with no colon is a field with an empty value. A comment (a line that begins with a colon) is None."""
    if line.startswith(":"): return None
    name, colon, value = line.partition(":")
    if colon and value.startswith(" "): value = value[1:]
    return name, value


def is_done(data):
    """The data of the event that ends the reply: [DONE], with or without spaces around it. Data with another line, even
    an empty one, is another event: it is not JSON, so it is refused, and the reading goes on to the real end."""
    return data.strip(" ") == "[DONE]"


def not_json(name):
    """NaN, Infinity and -Infinity, which Python's json reads and JSON does not have: an event that carries one is refused."""
    raise ValueError(f"{name} is not JSON")


class Inexact:
    """A JSON number with a fraction or an exponent that no float holds exactly (exact_float), kept as its text. The
    event is still read, so its other fields (the ID, the cost, an error) are kept; only the field that carries it is
    refused, when it is read (inexact): it is never read as another number."""
    __slots__ = ("text",)
    def __init__(self, text): self.text = text


def exact_float(text):
    """A JSON number with a fraction or an exponent, read as a float only when the float holds it exactly, that is, when
    the float, written in its shortest form, is the same number: one too large (it would be infinite), too small (a
    number other than zero that would become zero, losing its sign too, or another, rounder number below the normal
    range) or with more digits than a float keeps is an Inexact, never read as another number. A server that writes
    each float in its shortest form, as JSON.stringify does, only sends numbers that are read."""
    v = float(text)
    try: same = decimal.Decimal(repr(v)) == decimal.Decimal(text)
    except decimal.DecimalException: same = False
    return v if same else Inexact(text)


class Twice:
    """The value of a name that its JSON object, in an event of the reply, gives more than once (names_once): which of
    the values is meant cannot be told, as which of two costs was paid. As with an Inexact, the event is still read, so
    its other fields (the ID, the cost, an error) are kept; only the field that carries it is refused, when it is read
    (piece, usage, inexact) (#5610 A1 and N13 of GPT-6.1 Terra)."""
    __slots__ = ("name",)
    def __init__(self, name): self.name = name


def names_once(pairs):
    """A JSON object of an event, with a Twice as the value of each name that it gives more than once."""
    d = {}
    for k, v in pairs: d[k] = Twice(k) if k in d else v
    return d


def inexact(o):
    """json.dumps's default: an Inexact or a Twice found in a field being kept refuses that field."""
    if isinstance(o, Inexact): raise Transient(f"the reply carries the number {o.text[:40]}, which no float holds exactly")
    if isinstance(o, Twice): raise Transient(f"the reply gives the name {json.dumps(o.name[:40])} more than once")
    raise TypeError(f"{type(o).__name__} is not JSON")


def event_of(data):
    """The data of one event, its lines joined: its JSON object, in which a name given more than once, at any depth, has
    a Twice as its value (names_once), so that field is refused when it is read and the others are still read (#5610 A1
    and N13 of GPT-6.1 Terra). An event that cannot be read is a Transient."""
    try: d = json.loads(data, parse_constant=not_json, parse_float=exact_float, object_pairs_hook=names_once)
    except (ValueError, RecursionError) as e: raise Transient(f"an unreadable event in the reply: {str(e)[:200]}") from None
    if not isinstance(d, dict): raise Transient("an event of the reply is not a JSON object")
    return d


def api_error(err):
    """The error an error line of the stream sends: Permanent when the same call would only repeat it, else Transient."""
    code = err.get("code") if isinstance(err, dict) else None
    # A number no float holds exactly is written as its text, in quotes, and a value given more than once as a note:
    # this is the message, not the reply. A code given more than once is not a code, so the error is Transient.
    try: said = json.dumps(err, default=lambda o: o.text if isinstance(o, Inexact) else "(given more than once)" if isinstance(o, Twice) else str(o))[:400]
    except (RecursionError, ValueError): said = "(nested too deeply to be written)"
    return (Permanent if permanent(code) else Transient)(f"API error in the stream: {said}")


def new_state():
    """What read_stream keeps while it reads one reply: the pieces of its text, its tool calls and its reasoning, and
    what has been counted against the caps."""
    return {"text": [], "thinking": [], "slots": {}, "order": [], "by_index": {}, "by_id": {}, "blocks": [], "by_block": {}, "shut": False,
            "size": 0, "meta": 0, "held": {}}


def read_stream(reply, r):
    """The lines of one reply, read into r, event by event, as the event stream defines it: the values of an event's
    data fields are joined with "\n" and read as one JSON object at the empty line that ends the event; other fields
    are skipped (the first line of one is kept in r["odd"]), and an event with no data is not read. The event whose data
    is [DONE] ends the reply. What arrives in pieces is kept as a list of pieces and joined once, at the end or at the
    error: a text grown piece by piece would be copied whole at each piece. Everything kept is counted before it is kept
    (count and put)."""
    st = new_state()
    lines, first, failed, values, data_bytes, spoiled, at_start = stream_lines(reply), None, None, [], 0, False, True

    def take(d, quiet=False):
        """One event's object, read into r: its ID, its model, its provider, its cost and the counts of tokens it says (salvage) alone after a
        failure (first) or an error event (failed), otherwise all of it. The first error event is read whole, even after a failure, so the ID, the cost,
        the model, the provider or how the reply finished that it brings are kept; a field of it that cannot be read
        never hides its error. It decides, but the reading goes on, every event after it (another error event too) read
        for its ID, its model, its provider, its cost and its counts of tokens alone, so a cost sent after it is kept; it is raised at the [DONE] or where the reading
        ends. quiet: a failure of its fields is not kept (the reading ends for another reason, which decides)."""
        nonlocal first, failed
        r["reached"] = r["reached"] or bool(d.get("id") or d.get("usage") or d.get("choices"))
        had_first, err = first, d.get("error")
        if isinstance(err, Twice):
            # An error given more than once is no error the reply can be said to send: which one is meant cannot be
            # told. It fails the reading of its event, as any field that cannot be read does, and never takes the place
            # of the first error event, so a later error event that can be read still decides (#5610 N15 of GPT-6.1 Terra).
            # The other fields of its event are read as they would be without it: whole, unless a failure came before
            # this event (had_first), and only the error is refused (#5611 A3, N3 of GPT-6.1 Terra and of Gemini 4 Neon).
            if not quiet: first = first or Transient("the reply gives its error more than once")
            err = None
        try: (read_line if not failed and (err is not None or not had_first) else salvage)(d, r, st)
        except Transient as e:
            if err is None and not quiet: first = first or e
        if err is not None: failed = failed or api_error(err)

    def finish():
        """The [DONE]: the reply ends, with the first error event's error or else the first failure, if there was one. A
        [DONE] read past the call's end (a reply gone late, Call.go_late) is no end of the reply: it fails as a cut, with
        what had arrived, the cost included (#5591 A2)."""
        if failed or first: raise failed or first
        if getattr(reply, "late", False) is True:
            raise Transient("the reply could not be read: TimeoutError: the call passed its deadline")

    def gathered():
        """The data of the event gathered so far, its values joined with "\n"."""
        return "\n".join(values)

    def reset():
        nonlocal values, data_bytes, spoiled
        values, data_bytes, spoiled = [], 0, False

    def spoil(e):
        """An event that cannot be read (a line that is not UTF-8, data over the cap): what was gathered of it before is
        read for its ID, its model, its provider, its cost and its counts of tokens alone, and its error, if it sends one, is not raised (the event is broken, and its
        failure decides); the rest of it, up to its empty line, [DONE] included, is never read, and the next event is."""
        nonlocal first, spoiled
        data = gathered()
        if values and not is_done(data):
            try: d = event_of(data)
            except Transient: d = None
            if d is not None:
                r["reached"] = r["reached"] or bool(d.get("id") or d.get("usage") or d.get("choices"))
                salvage(d, r, st)
        reset()
        first, spoiled = first or e, True
        st["shut"] = True

    def cut_line(raw):
        """What had arrived of the line a failure of the reading cut: a data line is added to the event gathered, and
        ended reads that event as at its end. A line cut inside its JSON makes the event unreadable, so the failure
        decides; a line whose JSON had all arrived is read whole, as any event at the end of the reading is, and an
        error it sends decides. A line that is not UTF-8 or not a data line, or would pass the data cap, is not read."""
        nonlocal data_bytes
        if not raw or spoiled: return
        line = stream_text(raw, at_start)
        f = None if isinstance(line, Transient) else field_of(line)
        if f is None or f[0] != "data": return
        n = data_bytes + len(f[1].encode("utf-8")) + (1 if values else 0)
        if n > MAX_SSE_LINE: return
        data_bytes = n
        values.append(f[1])

    def ended(e, eof=False):
        """The reading ended before the empty line of the event gathered (a failure of the reply, a cap, the end of the
        stream). An event whose data is [DONE] ends the reply as it does at its empty line only at the end of the stream
        (eof), where nothing more can come; a failure or a cap reached after its line is no end of the reply, and is
        raised. Any other event is read whole, as at its empty line, so what it carries (the text, the model, the cost) is
        kept, but a failure of its own is not raised: what ended the reading is; an error event decides, as it always
        does."""
        if values and not spoiled:
            data = gathered()
            if is_done(data):
                if eof: return finish()
            else:
                try: d = event_of(data)
                except Transient: d = None
                if d is not None: take(d, quiet=True)
        raise failed or first or e

    try:
        while True:
            # The first error event's error (failed), or else the first failure of an event that can be read past
            # (first), is raised at the end, after the events that follow it were read for the ID, the model, the
            # provider, the cost and the counts of tokens alone (salvage);
            # what ends the reading (a failure of the reply, the caps on a line and on all of them, the end of the
            # stream) raises it too, if there is one.
            try: raw = next(lines)
            except StopIteration: return ended(Transient("the reply ended before its [DONE]"), eof=True)
            except (Permanent, Transient) as e:
                cut_line(getattr(e, "pending", b""))
                return ended(e)
            line, at_start = stream_text(raw, at_start), False
            if isinstance(line, Transient):
                spoil(line)
                continue
            if not line:
                # The empty line ends the event: it is read, unless it was spoiled or has no data.
                if spoiled or not values:
                    reset()
                    continue
                data = gathered()
                reset()
                if data == "": continue
                if is_done(data): return finish()
                try: d = event_of(data)
                except Transient as e:
                    first, st["shut"] = first or e, True
                    continue
                take(d)
                continue
            f = field_of(line)
            if f is None or spoiled: continue
            name, value = f
            if name != "data":
                r["odd"] = r["odd"] or line[:300]
                continue
            # The data of an event is counted in bytes, as it arrives, with the "\n" that joins its lines.
            data_bytes += len(value.encode("utf-8")) + (1 if values else 0)
            if data_bytes > MAX_SSE_LINE:
                spoil(Transient(f"an event of the reply passes {MAX_SSE_LINE} bytes"))
                continue
            values.append(value)
    finally:
        r["text"] = joined(st["text"])
        r["calls"] = [{"id": c["id"], "name": joined(c["name"]), "args": joined(c["args"])} for c in (st["slots"][k] for k in st["order"])]
        r["thinking"] = joined(st["thinking"])
        r["reasoning"] = [{k: (joined(v) if k in TEXT_FIELDS else v) for k, v in b.items()} for b in st["blocks"]]


def salvage(d, r, st, models=True):
    """An event after the first failure or an error event: only its ID, its cost and the counts of tokens it says
    (said_counts, #5628 achado leve of Gemini 4 Neon) are read, so the cost of the call is not lost, and the model and
    the provider it names, so a model or a provider other than the first is kept (meta), whatever failed before (#5739
    A1 of GPT-6.1 Terra; #5740 A1 of GPT-6.1 Terra); not models, the body of a refusal (error_trace), whose model and
    provider no reply served. Its choices are not read, so when they may carry a piece of the reasoning or of a tool call (pieces), the
    pieces are shut."""
    if pieces_in(d): st["shut"] = True
    for read in (lambda: meta(d, r, st, "id", "gen"),
                 *([lambda: meta(d, r, st, "model", "served"), lambda: meta(d, r, st, "provider", "provider")] if models else []),
                 lambda: usage(d, r, st, cost_only=True)):
        try: read()
        except Transient: pass


def pieces_in(d):
    """Whether the choices of an event may carry a piece of the reasoning or of a tool call: any reasoning_details or
    tool_calls that is neither null nor an empty list, or choices, a choice or a delta that is not of its kind, which
    cannot be looked into."""
    chs = d.get("choices")
    if chs is None: return False
    if not isinstance(chs, list): return True
    for ch in chs:
        if not isinstance(ch, dict): return True
        delta = ch.get("delta")
        if delta is None: continue
        if not isinstance(delta, dict): return True
        for k in ("reasoning_details", "tool_calls"):
            v = delta.get(k)
            if v is not None and v != []: return True
    return False


def read_line(d, r, st):
    """One event of the reply, read into r and st. Each field is checked before it is kept: the ID, the model, the
    provider, the usage and the choices are each read on their own, so one that cannot be read never stops the others of
    its event from being kept (the cost of an error event survives a model sent as a list), and the first failure is raised
    once the whole event is read. A field sent empty (null) never erases what an earlier event said, a usage keeps the
    fields an earlier one gave that it does not give again, and "error": null is no error."""
    failed = []
    for read in (lambda: meta(d, r, st, "id", "gen"), lambda: meta(d, r, st, "model", "served"), lambda: meta(d, r, st, "provider", "provider"),
                 lambda: usage(d, r, st), lambda: choices(d, r, st)):
        try: read()
        except Transient as e: failed.append(e)
    if failed: raise failed[0]


def name_id(v):
    """What tells a model's or a provider's name apart from another: the name itself up to MAX_META_CHARS, which is kept
    whole, and past it the SHA-256 of the whole name (#5743), which what is kept of such a name also ends with, after
    its first MAX_META_CHARS characters and an ellipsis (kept_name, #5787). Each is tagged with whether the name
    passed the cap, so a short name never reads as the same as a long one, whatever text it holds (#5786 A1 of Gemini 4
    Neon)."""
    if len(v) <= MAX_META_CHARS: return (False, v)
    return (True, hashlib.sha256(v.encode("utf-8", "surrogatepass")).hexdigest())


def kept_name(v):
    """What is kept of a model's or a provider's name: the name itself up to MAX_META_CHARS; past it, its first
    MAX_META_CHARS characters, an ellipsis and the SHA-256 of the whole name, so two names that share their first
    MAX_META_CHARS characters are still kept as two wherever what is kept is read, as the record lists the providers
    (run_record; #5787, ANTERIOR of #5786 A4 of GPT-6.1 Terra), and the same name is kept the same each time."""
    if len(v) <= MAX_META_CHARS: return v
    return v[:MAX_META_CHARS] + "\u2026 (SHA-256 " + name_id(v)[1] + ")"


def named(st, slot, v):
    """The name kept as r[slot] (meta), told apart by name_id, for this reply only."""
    st.setdefault("names", {})[slot] = name_id(v)


def same_name(st, r, slot, v):
    """Whether v is the name kept as r[slot]: by name_id, never by what is kept of the two (#5743). Each name kept is
    told apart as it is kept (named), so one that was not is never read as the same as v."""
    return st.get("names", {}).get(slot) == name_id(v)


def meta(d, r, st, name, key):
    """The ID, the model or the provider of an event, kept when the event gives it. The ID has a cap of its own, and so
    do each model and each provider the reply names, so no other field ever leaves them out."""
    v = piece(d, name, str)
    if not v: return
    whole(v, name)
    # Each model the reply names is kept apart from MAX_META_CHARS, with a cap of its own the size of it, so what the
    # finish and the usage took of MAX_META_CHARS never leaves a model out (#5736 A8, #5739 A2 of GPT-6.1 Terra). A
    # model is kept whole up to that cap, so two that differ never read alike (#5736 A10); past it, by its first
    # MAX_META_CHARS characters, an ellipsis and the SHA-256 of the whole name (kept_name), longer than any model kept
    # whole, so it always reads as another model
    # (served_reasons), and the reply fails. A reply whose events name two models is never read as the reply of either
    # (#5735 A3 of GPT-6.1 Terra): the second model (served_also) is kept first, in one item, and then that it did
    # (two_models); a second model kept is itself a reply that named two wherever it is read (arrived, served_reasons),
    # so an interruption between the two, whatever the record's class, never loses either (#5739 A4 of GPT-6.1 Terra),
    # and the second is never replaced by a
    # model a later event names, which an error event or an event after the failure may still bring (#5739 A3 of GPT-6.1
    # Terra, A5 of Gemini 4 Neon): what is kept stays two models, bounded. The error says each by its first 100
    # characters, as every other error of the reply cuts what the reply wrote (#5736 A4 of Gemini 4 Neon)
    # Two names past the cap that share their first MAX_META_CHARS characters are told apart by the SHA-256 of each
    # whole name (same_name), kept for this reply only (st) (#5743), and so is what is kept of them (kept_name, #5787)
    if name == "model":
        kept = kept_name(v)
        if r.get(key) is None: r[key] = kept; named(st, key, v)
        elif not same_name(st, r, key, v):
            if "served_also" not in r: r["served_also"] = kept; named(st, "served_also", v)
            r["two_models"] = True
            raise Transient(f"the reply names two models: {r[key][:MODEL_NAME_CUT]!r} and {v[:MODEL_NAME_CUT]!r}")
        if len(v) > MAX_META_CHARS: raise Transient(f"the reply's model passes {MAX_META_CHARS} characters")
        return
    # Each provider the reply names is kept the same way, apart from MAX_META_CHARS, so what the finish and the usage
    # took of it never leaves a provider out, nor one too long to keep whole (#5740 N3 of Gemini 4 Neon): past the cap,
    # by its first MAX_META_CHARS characters, an ellipsis and its SHA-256 (kept_name), a name no provider the run asks
    # for has. A reply whose events name two providers is never read as served by the first alone: the second
    # (provider_also) is kept and never replaced, and any further one that is neither of the two is never lost either:
    # that there was one is kept (providers_past), so whoever reads the attempt knows that a provider it does not see
    # served part of the reply (#5740 A1 of GPT-6.1 Terra). The reply then fails, so its cost is unknown, whichever
    # event named the provider.
    # A provider kept cut is never read as a whole name: the attempt keeps that one was (providers_cut), which the record
    # says, and the listing refuses a provider's name past MAX_META_CHARS for each provider the run asks for and prices
    # (prices_of), so a cut name is never one the run priced (#5742 achado 1 of GPT-6.1 Terra; A10, N4 of GPT-6.1 Terra).
    # Only a cut name is longer than MAX_META_CHARS, so the mark is also read from the names kept (arrived), and an
    # interruption between keeping a cut name and marking it never loses the mark (#5742 A9: N3 of GPT-6.1 Terra = N1 of
    # Gemini 4 Neon).
    if name == "provider":
        kept = kept_name(v)
        if r.get(key) is None: r[key] = kept; named(st, key, v)
        elif not same_name(st, r, key, v) and "provider_also" not in r:
            r["provider_also"] = kept; named(st, "provider_also", v)
        elif not same_name(st, r, key, v) and not same_name(st, r, "provider_also", v): r["providers_past"] = True
        if len(v) > MAX_META_CHARS and kept in (r[key], r.get("provider_also")): r["providers_cut"] = True
        if not same_name(st, r, key, v):
            raise Transient(f"the reply names two providers: {r[key][:MODEL_NAME_CUT]!r} and {v[:MODEL_NAME_CUT]!r}")
        if len(v) > MAX_META_CHARS: raise Transient(f"the reply's provider passes {MAX_META_CHARS} characters")
        return
    if name == "id":
        if len(v) > MAX_ID_CHARS: raise Transient(f"the reply's id passes {MAX_ID_CHARS} characters")
        r[key] = v
    else: put(st, r, key, v, meta=True)


def usage(d, r, st, cost_only=False):
    """The usage of an event, merged into what earlier events gave. The cost is read first and is never counted against a
    cap, so no other field, of this event or an earlier one, ever leaves it out; it must be a number of dollars: finite,
    zero or more (true is not a number here), held exactly by a float (exact_float). A cost that is not is never kept,
    nor does it take away a cost an earlier event gave: the reply then fails, so its attempt's cost is unknown, and the
    earlier cost stays as the attempt's cost seen (call_model, #5598 N4). Each other field is kept if it fits its cap, whatever failed before it, and the first failure (the cost's, or a field's that did not fit) is raised only
    once every field was tried, so the fields that fit still go with the error. The counts of tokens it says are kept
    first, in r["said"] (said_counts), in every case; with cost_only (salvage), only they and the cost are read."""
    u = piece(d, "usage", dict) or {}
    said_counts(u, r)
    cost, bad = u.get("cost"), None
    if cost is not None:
        if isinstance(cost, Inexact): bad = Transient(f"the reply's cost {cost.text[:40]} is a number no float holds exactly")
        elif isinstance(cost, Twice): bad = Transient("the reply gives its cost more than once")
        else:
            try: ok = type(cost) in (int, float) and math.isfinite(float(cost)) and cost >= 0
            except OverflowError: ok = False
            if ok: r["usage"]["cost"] = cost
            else: bad = Transient("the reply's cost is not a number of dollars, zero or more")
    if not cost_only:
        for k, v in u.items():
            if k == "cost" or v is None: continue
            try: put(st, r["usage"], k, v, meta=True)
            except Transient as e: bad = bad or e
    if bad: raise bad


USAGES_MOST = 64   # the different usages of one reply kept for known_cost; one more makes its cost unknown
USAGE_COUNTS = ("prompt", "cached", "written", "output", "reasoning")   # the counts of a usage, as said_counts keeps them
USAGE_COUNT_MOST = 2 ** 53   # the largest count of a kept usage: a float holds every whole number up to it exactly


def said_counts(u, r):
    """Keeps in r["said"] the most output and the most reasoning tokens that any usage of the reply said, read from every
    event, also after a failure of the stream (salvage) and from a refusal's own body (error_trace), and whatever cap
    the rest of the usage passed, so a reply that once said it passed its call's max_tokens is never taken as within it
    because a later count was lower, or because the count came after a failure (#5618; #5620 A3, A4). A count is a number
    (said_value); anything else is not read here. Each usage that says a count is also kept in r["usages"], its counts
    (USAGE_COUNTS, None for one it does not say), each different one once, USAGES_MOST at most, and r["said"]["more"]
    set when there are more, so known_cost holds the cost to the floor of every usage the reply said, not only of its
    last (#5722). A usage with a count that is not a whole number from 0 to USAGE_COUNT_MOST (a negative one, a decimal
    one, one past it) is not kept, and r["said"]["odd"] is set: such a reply's cost is unknown, whichever of its usages
    has such a count, the last one too, since every usage of the reply is read here (#5723, A1 to A3 of GPT-6.1 Terra and A1 and A2 of Gemini 4 Neon: a negative count made a
    floor wrong either way, a decimal one was priced at another usage's tiers, and counts of any size were kept)."""
    pd, od = u.get("prompt_tokens_details"), u.get("completion_tokens_details")
    pd, od = pd if isinstance(pd, dict) else {}, od if isinstance(od, dict) else {}
    said = r.setdefault("said", {})
    for key, v in (("output", u.get("completion_tokens")), ("reasoning", od.get("reasoning_tokens"))):
        n = said_value(v)
        if n is not None and (key not in said or n > said[key]): said[key] = n
    counts = tuple(said_value(v) for v in (u.get("prompt_tokens"), pd.get("cached_tokens"), pd.get("cache_write_tokens"),
                                           u.get("completion_tokens"), od.get("reasoning_tokens")))
    usages = r.setdefault("usages", [])
    if all(n is None for n in counts): return
    if not all(n is None or (whole_count(n) and n <= USAGE_COUNT_MOST) for n in counts): said["odd"] = True
    elif counts not in usages:
        if len(usages) < USAGES_MOST: usages.append(counts)
        else: said["more"] = True


def said_value(v):
    """A count of tokens as a reply said it: a number, a decimal one too, bool aside (said_count); a number that no float
    holds exactly (Inexact) is read as the least float at or above it, so it is over a whole max_tokens that a float
    holds exactly (any up to 2**53) exactly when the number is, and over a larger one whenever the number is (#5617 A3,
    part of #5618; #5628 achado mínimo of Gemini 4 Neon); one whose exponent is out of decimal's reach is read as a float
    above it (above), never raising (#5628 achado of GPT-6.1 Terra and Gemini 4 Neon); None for anything else."""
    if isinstance(v, Inexact):
        try:
            d = decimal.Decimal(v.text)
            f = float(d)
            return f if decimal.Decimal(f) >= d else math.nextafter(f, math.inf)
        except decimal.DecimalException: return above(v.text)
    return v if said_count(v) else None


def above(text):
    """A float at or above the JSON number text, whose exponent decimal cannot hold: an infinite one past the largest
    float, the largest negative float below the least one, zero for a zero, and otherwise the float next above the
    nearest, so a count read from it is never below what it says."""
    f = float(text)
    if f == -math.inf: return -sys.float_info.max
    if f == math.inf: return f
    if not re.search(r"[1-9]", re.split(r"[eE]", text)[0]): return 0.0
    return math.nextafter(f, math.inf)


def choices(d, r, st):
    """The choices of an event: how the reply finished, its text, its reasoning and its tool calls. Choices that fail
    shut the pieces of the reasoning and of the tool calls (pieces): what failed may have left one unread."""
    try: choices_read(d, r, st)
    except Transient: st["shut"] = True; raise


def choices_read(d, r, st):
    """The choices of an event, for choices."""
    chs = piece(d, "choices", list) or []
    # One choice is asked: a reply with another, in the same event or by its index, would mix its text into the first's,
    # so it is refused.
    if len(chs) > 1: raise Transient("the reply carries more than one choice, and only one is asked")
    for ch in chs:
        if not isinstance(ch, dict): raise Transient("a choice of the reply is not a JSON object")
        idx = ch.get("index")
        if idx is not None and not (type(idx) is int and idx == 0): raise Transient("a choice of the reply has an index other than 0, and only one choice is asked")
        finish = piece(ch, "finish_reason", str)
        if finish: put(st, r, "finish", whole(finish, "finish"), meta=True)
        delta = piece(ch, "delta", dict) or {}
        text = piece(delta, "content", str) or ""
        if text: count(st, len(text)); st["text"].append(text)
        # The reasoning arrives twice: as blocks (reasoning_details), which go back to the model in the next turn, and as
        # text (reasoning), kept apart for the record. Both are kept, and counted.
        thinking = piece(delta, "reasoning", str) or ""
        if thinking: count(st, len(thinking)); st["thinking"].append(thinking)
        for rd in piece(delta, "reasoning_details", list) or []: reasoning_block(rd, st)
        for tc in piece(delta, "tool_calls", list) or []: tool_call(tc, st)


def reasoning_block(rd, st):
    """A piece of a reasoning block (its text, its summary or the provider's opaque data), joined to the block its index
    began: the pieces of one block share its index, and the blocks are kept in the order they began. A piece whose
    fields are all null brings nothing and is skipped, with nothing counted. A piece is kept whole or not at all: it is
    checked whole, and counted whole against the cap, before anything of it is kept. A piece of a
    type other than the one its block already has begins another block at that index, in the order it came: Gemini 4 Neon
    sends its reasoning's text and then the provider's data of it, both at index 0 (27 December 2026). A piece that goes
    back to a type whose block another one followed at its index could be more of that block or a new one: it is refused
    (#6084 A1 of GPT-6.1 Terra). So is a piece with no index, with an id other than the one its block already has, with a field that is not of its kind, or with a type, an id or
    another field (not the text, the summary or the data) that carries half of a character: none is placed by
    a guess, and the refusal shuts the pieces (shut_pieces). The index is a whole number, counted by its digits as it is
    kept; the type and the id are text; text, summary and data arrive in pieces, whose halves of a character may come
    in two of them, so they are joined in order and checked at the end (whole_unicode); every other field replaces its
    earlier value, counted once at its latest size. A field sent as null is skipped."""
    shut_pieces(reasoning_piece, rd, st)


def shut_pieces(read, p, st):
    """One piece of the reasoning or of a tool call, read by read, while the pieces are open. Once a piece is refused,
    or anything else may have left one unread (choices that fail, an event that cannot be read, an event read for its ID,
    model, provider, cost and counts of tokens alone whose choices may carry one), the pieces are shut: every later piece of the reasoning or of a tool
    call is skipped, with nothing kept or counted and no error of its own, so the first failure, already raised or kept,
    is the one the reply ends with. What goes with the error is what was kept before it: a refused piece of the
    reasoning keeps nothing, and a piece of a tool call that passes the cap keeps what of it was counted before the
    count that passed, and nothing after it: in tool_call_piece's order, the call it begins, its id, then its name, each
    only if its own count fit (a piece whose call does not fit keeps nothing). No later piece can begin a block or a
    call out of order, join one it does not belong to, or join one across a piece left unread (the reasoning's text and
    the reply's text are still read)."""
    if st["shut"]: return
    try: read(p, st)
    except Transient: st["shut"] = True; raise


def reasoning_piece(rd, st):
    """One piece of the reasoning, for reasoning_block: checked whole and counted whole, then kept."""
    if not isinstance(rd, dict): raise Transient("a reasoning block of the reply is not a JSON object")
    if all(v is None for v in rd.values()): return
    idx = rd.get("index")
    if type(idx) is not int: raise Transient("a piece of a reasoning block has no index, or one that is not a whole number")
    slot = st["by_block"].get(idx)
    names = {}
    for k, name in (("type", "a type"), ("id", "an id")):
        v = piece(rd, k, str)
        if v is None: continue
        names[k] = whole(v, f"reasoning block's {k}")
        if slot is not None and slot.get(k, v) != v:
            if k == "type" and (idx, v) not in st["by_block"]: slot = None; continue
            if k == "type": raise Transient(f"a piece of the reasoning at index {str(idx)[:40]} comes back to a type whose block another one followed")
            raise Transient(f"a piece of the reasoning block at index {str(idx)[:40]} comes with {name} other than its block's")
    texts, fields = {}, {}
    for k, v in rd.items():
        if v is None or k in ("index", "type", "id"): continue
        if k in TEXT_FIELDS:
            if not isinstance(v, str): raise Transient(f"the {k} of a reasoning block is not text")
            texts[k] = v
        else: fields[k] = sized(k, v)
    held = (lambda k: 0) if slot is None else (lambda k: st["held"].get((id(slot), k), 0))
    names = {k: v for k, v in names.items() if slot is None or k not in slot}
    count(st, (NEW_PART + len(str(idx)) if slot is None else 0) + sum(sized(k, v) for k, v in names.items())
          + sum(len(v) for v in texts.values()) + sum(n - held(k) for k, n in fields.items()))
    if slot is None:
        slot = {"index": idx}; st["by_block"][idx] = slot; st["blocks"].append(slot)
    for k, v in names.items(): slot[k] = v; st["held"][(id(slot), k)] = sized(k, v)
    if "type" in names: st["by_block"][(idx, names["type"])] = slot
    for k, v in texts.items(): slot.setdefault(k, []).append(v)
    for k, n in fields.items(): slot[k] = rd[k]; st["held"][(id(slot), k)] = n


def tool_call(tc, st):
    """A piece of a tool call, read while the pieces are open (shut_pieces)."""
    shut_pieces(tool_call_piece, tc, st)


def tool_call_piece(tc, st):
    """A piece of a tool call, joined to the call it belongs to. A piece with an id seen before goes to that call; one
    with a new id starts a call, or names the call its index began without an id; one with no id goes to the call its
    index last started, or, with no index either, to the last call. Only a call that starts sets what its index points
    to, so a later piece of an earlier call, by its id, never moves the index back to it; one under another index than
    the one its call began with is refused, never read by a guess. Only function calls are asked: a call of another
    type, or one that carries another type's content, is refused, never read as an empty function call. The id arrives
    whole in one piece and is checked for Unicode when it arrives; the name and the arguments arrive in pieces, joined
    in order and checked at the end (whole_unicode). Every field kept, and each call begun, with its index, is
    counted."""
    if not isinstance(tc, dict): raise Transient("a tool call of the reply is not a JSON object")
    cid, idx, kind = piece(tc, "id", str), tc.get("index"), piece(tc, "type", str)
    if idx is not None and type(idx) is not int: raise Transient("the index of a tool call is not a whole number")
    if kind not in (None, "function"): raise Transient(f"the reply carries a tool call of type {dumped(kind[:40])}, and only function calls are read")
    if tc.get("custom") is not None: raise Transient("the reply carries a tool call of type \"custom\", and only function calls are read")
    fn = piece(tc, "function", dict) or {}
    name, args = piece(fn, "name", str) or "", piece(fn, "arguments", str) or ""
    if cid: whole(cid, "tool call's id")
    slots, order, by_index, by_id = st["slots"], st["order"], st["by_index"], st["by_id"]
    key = None
    if cid and cid in by_id:
        key = by_id[cid]
        # A piece of a call, by its id, under an index other than the one the call began with cannot be placed: the pieces
        # that follow under either index would be read as one call or as two by a guess, so it is refused.
        if idx is not None and idx != slots[key]["index"]:
            raise Transient(f"a piece of the tool call {dumped(cid[:40])} comes under an index other than the one it began with")
    elif cid:
        near = by_index.get(idx) if idx is not None else None
        if near is not None and not slots[near]["id"]: key = near
    elif idx is not None: key = by_index.get(idx)
    elif order: key = order[-1]
    if key is None:
        count(st, NEW_PART + (idx.bit_length() // 8 if idx is not None else 0)); key = len(order)
        slots[key] = {"id": "", "index": idx, "name": [], "args": []}
        order.append(key)
        if idx is not None: by_index[idx] = key
    slot = slots[key]
    if cid and not slot["id"]: count(st, len(cid)); slot["id"] = cid; by_id[cid] = key
    if name: count(st, len(name)); slot["name"].append(name)
    if args: count(st, len(args)); slot["args"].append(args)


# 5. Sending one call to the API (RA (c)): a child process sends it and ends itself at the call's deadline, by the
# system's timer, and the parent (open_call) ends it at its first wait, read or close past the deadline (a stopped
# child, which runs nothing, its timer included, only then: #5593 A3). No wait on the network (the lookup, the connect, a
# proxy's tunnel, TLS, a send or a read) can outlast the deadline, even with the parent gone, and nothing of the
# network is shared with the parent: no socket, no thread.
CALL_SECONDS = 1800              # the longest one call may take, from its start to the last read of its reply
MAX_CALL_BYTES = 64 << 20        # one call as it is given to the child: its line of URL and headers, and its body
TIMER_SLACK = 0.05               # how far past its deadline the child's timer may be set: the timer's own rounding
MAX_HEAD_BYTES = 1 << 20         # the child's first line: the reply's status, reason and headers, or its error
CHILD = [sys.executable, "-I", os.path.abspath(__file__), "fetch"]   # the child: this file, isolated from the user's
# environment of Python; the call's deadline follows as its last argument


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect is never followed: on another connection the call would start again past what was checked of it, and a
    301, 302 or 303 would also send the call as a GET without its body (#5584 A1 and A11). Its 3xx comes back as the
    reply it is. Its Location is never read, so one that cannot be parsed raises nothing of its own (#5579 A2)."""
    def redirect_request(self, req, fp, code, msg, headers, newurl): return None
    def http_error_302(self, req, fp, code, msg, headers): return None
    http_error_301 = http_error_303 = http_error_307 = http_error_308 = http_error_302


def arm_deadline(deadline):
    """Sets the system's timer (SIGALRM, its default action restored and the signal unblocked first, whatever the parent
    left) to end this process at deadline, a time.monotonic (the system's clock, which every process reads alike), or
    ends it with code 2 if the deadline is no finite number, has passed or is more than CALL_SECONDS away. The timer
    counts real time, a stop of the process included. After setting it, the time it has left is read before the clock,
    so that their sum is never earlier than the instant it fires; if that sum is past the deadline (the process was
    stopped between reading the clock and setting the timer), the timer is set again from the clock read anew. So it
    never fires more than TIMER_SLACK past the deadline, wherever the process is stopped (#5589 A2). A process stopped
    (SIGSTOP) runs nothing, its timer's signal included, which ends it only once it runs again; while it is stopped,
    only another process can end it (the parent's SIGKILL does), and a stopped child whose parent is gone is beyond
    what its timer can do (#5590)."""
    if type(deadline) not in (int, float) or not math.isfinite(deadline): raise SystemExit(2)
    signal.signal(signal.SIGALRM, signal.SIG_DFL)
    signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGALRM})
    while True:
        left = deadline - time.monotonic()
        if not 0 < left <= CALL_SECONDS: raise SystemExit(2)
        signal.setitimer(signal.ITIMER_REAL, left)
        rest = signal.getitimer(signal.ITIMER_REAL)[0]
        if time.monotonic() + rest <= deadline + TIMER_SLACK: return


def fetch(deadline, stdin, stdout):
    """The child's side of one call (python3 -I review.py fetch <deadline>): it first sets its timer to end it at the
    deadline (arm_deadline), before it reads anything, so nothing it waits on, the call it is given and the lookup of
    the address included, outlasts the call while it runs, even with its parent gone, stopped or not reading (#5589 A1
    and A2). Then it reads the call from stdin, a line of JSON with the URL, the headers, the proxies (null: the
    environment's, as urllib reads them, its no_proxy included; {}: none, the call goes straight to its address; any
    other value is refused as an error, so no proxy given here can be bypassed or lack the URL's scheme, #5590 A1, N3
    and N7), the method ("POST", also when none is given, or "GET", which takes no body) and the body's length,
    then exactly that many bytes of body, without waiting for the end of its input, and sends it, as a POST of that
    body or a GET with none, following no redirect. It writes to stdout a line of JSON with the reply's status, reason and headers (an error status
    included), or with the error that kept the call from any reply (a URL that cannot be read, or that is not http or
    https, included: nothing is opened for it), and then the reply's body as it arrives, flushed at each read. A call cut short of its length is never sent. A reply read to its
    end short of its Content-Length ends the child with code 3, and a connection that breaks mid-reply with code 1
    (#5588, GPT-6.1 Terra and Gemini 4 Neon, PREEXISTENTE): only code 0 ends a reply."""
    try: deadline = float(deadline)
    except ValueError: raise SystemExit(2) from None
    arm_deadline(deadline)
    line = stdin.readline(MAX_CALL_BYTES + 1)
    if not line.endswith(b"\n") or len(line) > MAX_CALL_BYTES: raise SystemExit(2)
    meta = json.loads(line)
    length, method = meta["length"], meta.get("method", "POST")
    if type(length) is not int or not 0 <= length <= MAX_CALL_BYTES - len(line): raise SystemExit(2)
    if method not in ("POST", "GET") or (method == "GET" and length): raise SystemExit(2)
    body = stdin.read(length)   # exactly the body: the parent need not close its end (#5590)
    if len(body) != length: raise SystemExit(2)
    handlers = [NoRedirect]
    try:
        if type(meta["proxies"]) is dict and not meta["proxies"]: handlers.append(urllib.request.ProxyHandler({}))
        elif meta["proxies"] is not None: raise ValueError("proxies must be null (the environment's) or {} (none)")
        req = urllib.request.Request(meta["url"], data=body if method == "POST" else None, method=method)
        if req.type not in ("http", "https"): raise ValueError("the URL must be http or https")   # no file, data, ftp
        for k, v in meta["headers"]: req.add_header(k, v)
        reply = urllib.request.build_opener(*handlers).open(req, timeout=CALL_SECONDS)
    except urllib.error.HTTPError as e: reply = e
    except Exception as e:
        stdout.write(json.dumps({"error": f"{type(e).__name__}: {str(e)[:500]}"}).encode() + b"\n")
        stdout.flush()
        return
    head = {"status": reply.getcode(), "reason": str(reply.reason)[:500], "headers": [[k, v] for k, v in reply.headers.items()]}
    stdout.write(json.dumps(head).encode() + b"\n")
    stdout.flush()
    while chunk := reply.read1(READ_BYTES):
        stdout.write(chunk)
        stdout.flush()
    if getattr(reply, "length", None): raise SystemExit(3)   # read to its end short of its Content-Length


def time_left(end):
    """The seconds left before end (a time.monotonic), or a TimeoutError once it has passed."""
    left = end - time.monotonic()
    if left <= 0: raise TimeoutError("the call passed its deadline")
    return left


def end_child(proc):
    """Ends the child, if it still runs, and lets go of its pipes: what is left of a call, however it ends."""
    try:
        if proc.poll() is None: proc.kill()
        proc.wait()
    finally:
        for f in (proc.stdin, proc.stdout):
            if f is not None: f.close()


class ChildLeft(Exception):
    """A call's child that could not be ended, so it may still run: the run stops, and what had ended the call is said."""


def told(e, most=None):
    """An error as text, its type and its message, cut at most characters when most is given: an error's own message may
    fail to be written (its __str__ raising), and then it is said so, so writing what an error was never raises in its
    place (#5624 N7 of GPT-6.1 Terra, #5626 achado 1 of GPT-6.1 Terra); an interruption it raises gets through. A message
    that is a subclass of str is cut with str's own slicing, which gives plain text, so a method it overrides is never
    called (#5641 achado of Gemini 4 Neon)."""
    try: said = str.__getitem__(str(e), slice(None, most))
    except Exception: said = "(its message could not be written)"
    return f"{type(e).__name__}: {said}"


HALF_OR_BACKSLASH = re.compile("[\\\\\ud800-\udfff]")   # a backslash, or half of a character


def exact_text(text):
    """text, plain str, as valid Unicode that reads back as it was: each backslash doubled and half of a character
    written as its escape (\\udcff), so two different texts are never written alike, as safe_text may write them (half of
    a character, and its escape written out) (#5641 A1 and A6 of GPT-6.1 Terra)."""
    return HALF_OR_BACKSLASH.sub(lambda m: "\\\\" if m.group() == "\\" else f"\\u{ord(m.group()):04x}", text)


KILL_FAILED = "killing the call's child at the call's end, or waiting for it, failed"
READ_FAILED = "what the call's child had written could not all be read"
UNENDED = "the call's child could not be ended"
END_INTERRUPTED = "the ending of the call's child was interrupted"


def put_failure(ending_failures, step, e):
    """Puts in ending_failures, the call's list (open_call), the failure e of step of the ending of the call's child, as
    text: the step and the error (told), as exact_text writes it, so it is valid Unicode and two different failures are
    never said alike; the same failure, already there, is not put again, so an ending tried again, or an error that passes
    through two endings, says each failure once (#5626 achado 2 of Gemini 4 Neon, #5641 MÍNIMO of GPT-6.1 Terra)."""
    said = f"{step} ({exact_text(told(e))})"
    if said not in ending_failures: ending_failures.append(said)


def end_under(proc, active, ending_failures):
    """Ends proc while active, an exception, is being raised, so the error the caller gets is still active (#5624 A2 and
    A3 of GPT-6.1 Terra and Gemini 4 Neon): an ordinary error while ending is put in ending_failures (put_failure), never
    raised in its place (whoever holds the child in own ends it once more); an interruption (KeyboardInterrupt,
    SystemExit) while ending is raised in place of an ordinary error, with it as its context, so it reaches the caller as
    an interruption, and is put in ending_failures when active is an interruption already. Which of the two active is, is
    read from its type, never from a __class__ it overrides (#5648 A3 of Gemini 4 Neon)."""
    try: end_child(proc)
    except Exception as e: put_failure(ending_failures, UNENDED, e)
    except BaseException as e:
        if issubclass(type(active), Exception): raise
        put_failure(ending_failures, END_INTERRUPTED, e)


def wait_on(fd, end, write=False):
    """Waits until fd can be written (write) or read, or has been closed at its other end, or raises TimeoutError at
    end. It uses poll, which takes any file number (select takes none above 1023)."""
    waiter = select.poll()
    waiter.register(fd, select.POLLOUT if write else select.POLLIN)
    if not waiter.poll(math.ceil(time_left(end) * 1000)): raise TimeoutError("the call passed its deadline")


def child_ended(proc, end):
    """The child closed its output: its exit code, waited for at most until end. A child that ended with another code
    than 0 broke off its reply (a dropped connection is an error in the child), so its end is no end of the reply."""
    try: code = proc.wait(timeout=time_left(end))
    except subprocess.TimeoutExpired: raise TimeoutError("the call passed its deadline") from None
    if code: raise Transient(f"the call's child ended with code {code}, before its reply ended")


class Call:
    """The reply of one call, read from its child: status, reason and headers (a list of pairs), and read1 and close,
    as parse_stream reads it. Each read waits at most until the call's end, and the clock is read again after each wait,
    before anything is given (#5591 A1). An end of the reply is the child's own end, with code 0. At the call's end,
    the reply goes late (go_late): its child is ended, and what it had already written is still given, so the
    identifier and the cost it carries are kept (#5591 A2), but nothing read from then on ends the reply: a [DONE] read
    late fails as a cut (parse_stream), and once that is all read, the next read fails with TimeoutError (#5589 A1).
    ending_failures is the call's list (open_call), which gets each failure to end the child."""
    def __init__(self, proc, end, kept, head, ending_failures):
        self.proc, self.end, self.kept, self.done, self.late = proc, end, bytes(kept), False, False
        self.status, self.reason, self.headers = head["status"], head["reason"], head["headers"]
        self.ending_failures = ending_failures
    def go_late(self):
        """The call's end has passed: the child is ended, then what it had written and not yet been read (at most a
        pipe's buffer, since the child is gone) is kept to be given. The reply is done however this ends. An ordinary
        error is never raised in place of the call's end (#5626 achado 1 of Gemini 4 Neon): each one is put in
        ending_failures with its step, also when the ending tried again then succeeds (#5626 N5 and N6 of GPT-6.1
        Terra): killing the child or waiting for it (KILL_FAILED), after which what it wrote is not read, since it may
        still write; reading what it had written (READ_FAILED), after which what had been kept is still given; and the
        ending tried again at the end (UNENDED). An interruption is raised, the child then ended with end_under."""
        if self.late: return
        self.late = True
        try:
            try:
                if self.proc.poll() is None: self.proc.kill()
                self.proc.wait()
            except Exception as e: put_failure(self.ending_failures, KILL_FAILED, e)
            else:
                try:
                    out = self.proc.stdout
                    if out is not None and not out.closed:
                        while chunk := os.read(out.fileno(), READ_BYTES): self.kept += chunk
                except Exception as e: put_failure(self.ending_failures, READ_FAILED, e)
        except BaseException as e:
            self.done = True
            end_under(self.proc, e, self.ending_failures)
            raise
        try: end_child(self.proc)
        except Exception as e: put_failure(self.ending_failures, UNENDED, e)
        finally: self.done = True
    def read1(self, n=-1):
        n = READ_BYTES if n is None or n <= 0 else n
        try:
            while True:
                if not self.late and time.monotonic() >= self.end: self.go_late()
                if self.kept:
                    out, self.kept = self.kept[:n], self.kept[n:]
                    return out
                if self.late: raise TimeoutError("the call passed its deadline")
                if self.done: return b""
                fd = self.proc.stdout.fileno()
                try: wait_on(fd, self.end)
                except TimeoutError: continue   # the end: the reply goes late, above
                chunk = os.read(fd, n)
                if chunk:
                    self.kept = chunk   # given above, once the clock has been read again after the wait
                    continue
                try: child_ended(self.proc, self.end)
                except TimeoutError: continue
                self.done = True
        except BaseException as e:
            end_under(self.proc, e, self.ending_failures)   # the error the read raised stays the one raised (#5624 A2 and A3)
            raise
    def close(self):
        end_child(self.proc)


def call_end(end):
    """The end of one call: the caller's end (a time.monotonic), never more than CALL_SECONDS from now, which is also the
    end without one, so the parent and the child have the same end (#5589 N8). An end that is not a number, or is NaN,
    is a ValueError (NaN passes every comparison, #5593 N1), and one already past, 0 included, a TimeoutError."""
    if end is not None and (type(end) not in (int, float) or end != end):
        raise ValueError("the call's end must be a number, and not NaN")
    cap = time.monotonic() + CALL_SECONDS
    end = cap if end is None else min(end, cap)
    time_left(end)
    return end


def open_call(url, headers, body, end=None, proxies=None, own=None, method="POST", *, ending_failures):
    """Sends one call (a POST of body, bytes, to url, with headers, a dict, or, with method "GET", a GET with no body,
    body then empty) in a child (fetch), and returns its reply, a
    Call, once its status and headers have arrived. The call ends at end (a time.monotonic), set by its sender, but
    never later than CALL_SECONDS from now, the most one call may take, which is also its end without one; an end of 0
    is an end. An end already past fails it at once, with no child, as an end that is not a number, or is NaN, fails as a
    ValueError. Each wait (to give the child the call, and for the
    reply) waits only until the end, which ends the child, and the call fails with TimeoutError, unless the child had
    written the reply's headers whole by then. A reply read past the end, its headers included (the clock is read again after
    each wait), goes late (Call.go_late): what had already arrived is still read, for its identifier and its cost, but
    it never ends the reply, which fails as a cut, with them (#5589 A1, #5591 A1 and A2, #5593 A1). The child is given the same end, as its last
    argument, and ends itself then (arm_deadline). A call that could not reach any reply (no address, a refused
    connection, a TLS error) is Transient, as a reply the child broke off. proxies is None for the environment's, or {} for
    none: the child refuses any other value, as an error. Whatever ends the call before its reply is returned, an interruption too, ends the
    child, with end_under, so the error that ended it stays the one raised (#5624 A2 and A3). own, a list, gets the child
    as soon as it is started, so whoever gave it ends the child on its own way out, also when an interruption comes after
    the reply was returned and before it was kept (#5610 A2 of GPT-6.1 Terra); the child also ends itself at the call's
    end, whatever happens here.

    ending_failures, a list that the caller makes for the call and reads once it is over (call_model makes one per
    attempt), gets each failure to end the child while the call waits, reads or passes its end, here and in the Call
    returned (end_under, go_late), as text with its step (put_failure): the failure is never raised in place of the error
    the call ends with, nor kept on that error, so it is never lost whichever error is raised, nor said twice. A failure
    of the Call's close is not put there: close raises it to whoever closes the reply, and the turn then ends the child
    itself (call_model) (#5649 MÍNIMO of GPT-6.1 Terra). It has no default: a call made without it is refused, before any child is
    started, so a failure to end a child can never be dropped by a caller that did not ask for it."""
    if method not in ("POST", "GET") or (method == "GET" and body): raise ValueError('the method is "POST", or "GET" with no body')
    end = call_end(end)
    call = json.dumps({"url": url, "headers": list(headers.items()), "proxies": proxies, "method": method, "length": len(body)}).encode()
    call += b"\n" + body
    if len(call) > MAX_CALL_BYTES: raise ValueError(f"the call passes {MAX_CALL_BYTES} bytes")
    proc = None
    try:
        proc = subprocess.Popen(CHILD + [repr(end)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL)
        if own is not None: own.append(proc)
        fd = proc.stdin.fileno()
        os.set_blocking(fd, False)
        sent = 0
        while sent < len(call):
            wait_on(fd, end, write=True)
            try: sent += os.write(fd, call[sent:sent + READ_BYTES])
            except BlockingIOError: pass
            except BrokenPipeError: break   # the child is gone: its end tells why
        proc.stdin.close()
        out, got = proc.stdout.fileno(), bytearray()
        while b"\n" not in got:
            if len(got) > MAX_HEAD_BYTES: raise Transient(f"the child's first line passes {MAX_HEAD_BYTES} bytes")
            try: wait_on(out, end)
            except TimeoutError as late:
                # the end, with the first line read in part: the child is ended and what it had written is read, so a
                # reply whose headers had come goes late with its identifier and its cost (#5593 A1). An ordinary error
                # while doing it is never raised itself (#5626 achado 1 of Gemini 4 Neon), and is put in ending_failures
                # with its step (#5626 N6 of GPT-6.1 Terra): killing the child or waiting for it, after which nothing is
                # read and the TimeoutError is raised; reading what it wrote, after which a reply whose headers came whole
                # still goes late. The child is then ended once more below
                try:
                    if proc.poll() is None: proc.kill()
                    proc.wait()
                except Exception as e:
                    put_failure(ending_failures, KILL_FAILED, e)
                    raise late from None
                try:
                    while chunk := os.read(out, READ_BYTES): got += chunk
                except Exception as e: put_failure(ending_failures, READ_FAILED, e)
                if b"\n" not in got: raise
                break
            chunk = os.read(out, READ_BYTES)
            if not chunk:
                child_ended(proc, end)
                raise Transient("the call's child ended before any reply")
            got += chunk
        line, _, kept = bytes(got).partition(b"\n")
        if len(line) > MAX_HEAD_BYTES: raise Transient(f"the child's first line passes {MAX_HEAD_BYTES} bytes")
        try: head = json.loads(line)
        except ValueError: raise Transient("the child's first line is not JSON") from None
        if not isinstance(head, dict): raise Transient("the child's first line is not an object")
        if "error" in head: raise Transient(safe_text(f"the call could not be sent: {str(head['error'])[:500]}"))
        ok = (type(head.get("status")) is int and 100 <= head["status"] <= 599 and isinstance(head.get("reason"), str)
              and isinstance(head.get("headers"), list)
              and all(isinstance(h, list) and len(h) == 2 and all(isinstance(x, str) for x in h) for h in head["headers"]))
        if not ok: raise Transient("the child's first line is not a status, a reason and headers")
        call = Call(proc, end, kept, head, ending_failures)
        if time.monotonic() >= end: call.go_late()   # the headers came, but read past the end (#5591 A1)
        return call
    except BaseException as e:
        if proc is not None: end_under(proc, e, ending_failures)   # the error raised stays the one raised (#5624 A2 and A3)
        raise

API_URL = "https://openrouter.ai/api/v1/chat/completions"   # the one address a review calls (RA (c))
ERROR_BYTES = 600                # what is read, at most, of an error's own body


SERIALIZE_PIECES = 1024         # pieces of a body written as JSON between two readings of the clock, at most
SERIALIZE_BYTES = 1 << 20       # bytes of it written between two readings of the clock, at most (and one piece more)
TEXT_SLICE = 1 << 16            # characters of one text written as JSON at a time


def json_text(text):
    """A text (a str) as JSON, a slice of at most TEXT_SLICE characters at a time, so no piece takes the whole of a
    long text (#5595 A4). A slice of a str never splits a character, so the pieces put together are json.dumps(text)."""
    if len(text) <= TEXT_SLICE:
        yield json.dumps(text); return
    yield '"'
    for i in range(0, len(text), TEXT_SLICE): yield json.dumps(text[i:i + TEXT_SLICE])[1:-1]
    yield '"'


def json_pieces(body):
    """body as JSON, in pieces that put together are what json.dumps writes (ASCII only, its separators): a dict is
    an object, a list or a tuple an array, a str a text (json_text), and None, a bool, an int or a float a value as
    json.dumps writes it. A piece is made only when it is asked for, so whoever asks can stop between two pieces.
    Unlike json.dumps, a float that is not finite is refused (a ValueError: it is not JSON), as a key that is not a str,
    and any other value (a TypeError); a list or dict inside itself is a ValueError. Nested values are walked without
    recursion, so the depth is bounded by the bytes, not by the stack."""
    done, inside, stack, value = object(), set(), [], body
    while True:
        if isinstance(value, str): yield from json_text(value)
        elif isinstance(value, (dict, list, tuple)):
            if id(value) in inside: raise ValueError("Circular reference detected")
            inside.add(id(value))
            is_dict = isinstance(value, dict)
            stack.append([value, iter(value.items() if is_dict else value), is_dict, True])
            yield "{" if is_dict else "["
        elif value is None or isinstance(value, (bool, int, float)): yield json.dumps(value, allow_nan=False)
        else: raise TypeError(f"Object of type {type(value).__name__} is not JSON serializable")
        while True:
            if not stack: return
            frame = stack[-1]
            item = next(frame[1], done)
            if item is done:
                stack.pop(); inside.discard(id(frame[0]))
                yield "}" if frame[2] else "]"
                continue
            if not frame[3]: yield ", "
            frame[3] = False
            if frame[2]:
                key, value = item
                if not isinstance(key, str): raise TypeError(f"keys must be str, not {type(key).__name__}")
                yield from json_text(key)
                yield ": "
            else: value = item
            break


class TooLarge(ValueError):
    """A body that json_body refuses for its size alone: past MAX_CALL_BYTES. A ValueError, as any body refused."""


def json_body(body, end):
    """body as JSON (json_pieces), in bytes, made a piece at a time: the call's end (call_end) is checked before the
    first piece is made, and again before the next piece once SERIALIZE_PIECES pieces or SERIALIZE_BYTES bytes have
    been made since, so no long text and no long run of short pieces waits for the clock (#5595 A4, N1). The body is
    refused, as TooLarge (a ValueError), at the first piece that would take it past MAX_CALL_BYTES, before that piece is kept,
    and the pieces kept are joined as they come, into one buffer, never held one by one (#5595 N29)."""
    out, pieces, made, since = bytearray(), json_pieces(body), 0, SERIALIZE_BYTES
    while True:
        if made >= SERIALIZE_PIECES or since >= SERIALIZE_BYTES:
            time_left(end); made = since = 0
        piece = next(pieces, None)
        if piece is None: return bytes(out)
        made += 1; since += len(piece)
        if len(out) + len(piece) > MAX_CALL_BYTES: raise TooLarge(f"the call passes {MAX_CALL_BYTES} bytes")
        out += piece.encode("ascii")   # ASCII only, as json.dumps writes it


def open_reply(body, end=None, url=API_URL, proxies=None, own=None, *, ending_failures):
    """POST body, as JSON, to the API (open_call: by default its one address, with the environment's proxies) and return
    its streamed reply, a Call, for parse_stream to read and close. The key is never here: the request says "Bearer
    placeholder", and the network of the machine that runs the review adds the key (RA (d)). A status other than 2xx
    is an error: at most ERROR_BYTES of its own body are kept, read within the call's end (only what is kept is
    bounded: the child, ended right after, may have read more than that from the network, #5595 A2, N10 and A8), and
    the reply is closed however that reading ends. A failure to read the body, or to close the reply, never hides
    the status: when the close fails, the child is ended once more, and a child that still runs is said in the
    error's message (#5595 A3 and N11). The body is made into JSON within the call's end and refused once it passes
    MAX_CALL_BYTES, without waiting for the whole of it, a long text included (json_body, #5595 A4). A 4xx other
    than 408 and 429 is Permanent; any other status, a 3xx too (no redirect is followed), is Transient; either error
    carries its status (status) and, as its partial, what its own body says of the model (error_trace). A call that
    could not be sent or answered is Transient, and one past its end a TimeoutError (open_call). own and
    ending_failures go to open_call, so a failure to end the child as the body was read is in ending_failures, whatever
    error is raised."""
    end = call_end(end)
    reply = open_call(url, {"Authorization": "Bearer placeholder", "Content-Type": "application/json"},
                      json_body(body, end), end=end, proxies=proxies, own=own, ending_failures=ending_failures)
    if 200 <= reply.status < 300: return reply
    got, unclosed, whole = b"", None, False
    try:
        while len(got) < ERROR_BYTES and (chunk := reply.read1(ERROR_BYTES - len(got))): got += chunk
        whole = len(got) < ERROR_BYTES
        detail = got[:ERROR_BYTES].decode("utf-8", "replace")
    except Exception: detail = "(the body of the error could not be read)"
    finally:
        # A failure to close the reply never hides the status (#5595 A3); the child is then ended once more, here, so
        # an interruption while the body was read does not skip it (#5595 N11, N2)
        try: reply.close()
        except BaseException as e:
            # an interruption while the reply closes, too, ends the child first, and then goes on (#5597 A1)
            try: end_child(reply.proc)
            except Exception: pass
            if not isinstance(e, Exception): raise
            unclosed = e
    note = ""
    if unclosed is not None:
        # a child that still runs is said in the error, never kept quiet (#5595 N11)
        if reply.proc.poll() is None:
            note = f" (the reply could not be closed, and its child still runs: {type(unclosed).__name__}: {str(unclosed)[:200]})"
    error = (Permanent(safe_text(f"HTTP {reply.status}: {detail}{note}")) if permanent(reply.status)
             else Transient(safe_text(f"HTTP {reply.status}: {detail[:200]}{note}")))
    error.status = reply.status   # the API's own answer, before any reply was streamed
    error.partial = error_trace(got, whole)
    raise error


def error_trace(body, whole):
    """What an error's own body says of the model, as a reply's partial: its generation ID, its cost and the counts of
    tokens it says (salvage), and
    whether the call may have reached the model (reached). The ID, the cost and the counts are read only from a body read whole, all
    UTF-8 (a byte order mark that may begin it dropped, as json.loads drops it), that is one JSON object, each of whose
    names, at any depth, is given once (unique_names); the cost is the usage's (usage.cost), as in a reply: what the body
    says was paid, not a proof of it, since a gateway may send any body (#5609 A1 of GPT-6.1 Terra); call_model keeps
    it as the attempt's cost seen, and the run counts the attempt at the most it could have cost, or at that cost seen
    when it is more (spent, #5629). A body sent as an event
    stream is not read for them: OpenRouter streams only with a 200, once a provider accepted the request, so such a
    body with another status could only come from a gateway, and its cost would prove nothing either. Every refusal may have reached the model, so none is ever taken as free, and its cost is unknown when the
    body gives none: nothing in a response proves that the request was refused before a provider accepted it, since a
    gateway between this machine and the API may send any status and any body, also one shaped as OpenRouter's own
    error, after the provider accepted the request (#5608 A1 of GPT-6.1 Terra, kept open in its conference, which also
    makes A2 of Gemini 4 Neon moot: no word or name of the body is looked for). This replaces the reading of the members
    of a cut body of #5606, closed by DC (i) with A6, A8 and A9 of GPT-6.1 Terra open."""
    data = body[3:] if body.startswith(b"\xef\xbb\xbf") else body
    try: text = data.decode("utf-8")
    except UnicodeDecodeError: text = None
    trace = {"gen": None, "usage": {}, "reached": True}
    if whole and text is not None:
        try: d = json.loads(text, parse_constant=not_json, parse_float=exact_float, object_pairs_hook=unique_names)
        except (ValueError, RecursionError): d = None
        if isinstance(d, dict): salvage(d, trace, new_state(), models=False)
    return trace


def unique_names(pairs):
    """A JSON object read from an error's body (error_trace), each of whose names, at any depth, is given once: one that
    gives a name twice cannot say which value is the one meant, as which of two costs was paid, so it is not read
    (ValueError). The whole body is left unread, since what it gives is only the ID, the cost seen and the counts of tokens, and the status
    decides the error; an event of a reply, whose fields decide the turn, refuses only the field given twice (names_once)."""
    d = dict(pairs)
    if len(d) < len(pairs): raise ValueError("a name given twice")
    return d


WAITS = (15, 45, 90, 150, 240, 300, 300, 300)   # seconds before each attempt after the first: about 24 minutes in all
MAX_EMPTY = 2                    # empty replies of one turn tried again, at most


class Stopped(Exception):
    """The turn stops: an error the same call would only repeat, an empty reply that cannot be asked for again, or every
    attempt failed."""


class Refused(Stopped):
    """The turn stops because the API refused the call with an error the same call would only repeat (Permanent: a
    refused key, no credit, a bad request); the run then ends with no answer, as RA (c) says of a call the key refuses
    (#5716 A3 of GPT-6.1 Terra)."""


def whole_count(v):
    """Whether v is a count of tokens: a whole number, zero or more (true is not a number here)."""
    return type(v) is int and v >= 0


def priced_floor(usage, price):
    """The least the call could have cost, from the tokens the reply says it used, each kind at the cheapest price the
    model bills it (price: one set of prices, never prices_of's ProviderPrices, from which known_cost takes those of
    the provider and each tier that may apply, tiers_for, #5615 A5, N3 of GPT-6.1 Terra; dollars per token; "input" the cheapest of an input token read from no cache, "written" of
    one written to the cache, "input" when not given, "cached" of one read from the cache, "output" of an output token
    other than reasoning, "reasoning" of a reasoning token, "output" when not given; and "request", the cheapest price
    of a request by itself, none when not given, #5612 A1). The reply must split its tokens: the input tokens read
    from the cache (prompt_tokens_details.cached_tokens, #5611 A1), those written to it (cache_write_tokens), and the
    output tokens that were reasoning (completion_tokens_details.reasoning_tokens, #5612 A2); each part is priced at
    its own price. A reply that does not give the whole split could have been billed at any of the prices it leaves
    open, so no floor would tell a cost below what it paid: the floor is None, and the cost unknown (#5614 A1, N1 of
    GPT-6.1 Terra; every reply of GPT-6.1 Terra and Gemini 4 Neon measured so far, 4,134, gives the whole split). None
    also when the counts are not whole numbers, zero or more, with the cached and written ones together no more than
    the input ones and the reasoning ones no more than the output ones (#5611 A2), or when a count is too large for a
    float (#5611 A4), or when the floor is past the largest float, whether it reaches it as a float or as a whole number
    a float cannot hold, as prices given as whole numbers with a request price of 0 leave it (#5727)."""
    prompt, out = usage.get("prompt_tokens"), usage.get("completion_tokens")
    pd, od = usage.get("prompt_tokens_details"), usage.get("completion_tokens_details")
    if not (isinstance(pd, dict) and isinstance(od, dict)): return None
    cached, written, reasoning = pd.get("cached_tokens"), pd.get("cache_write_tokens"), od.get("reasoning_tokens")
    if not all(whole_count(n) for n in (prompt, out, cached, written, reasoning)): return None
    if cached + written > prompt or reasoning > out: return None
    # a sum of prices given as whole numbers stays a whole number, which may pass the largest float without raising
    # here and then raise where known_cost compares it with the cost: math.isfinite reads it as a float (#5727)
    try:
        total = ((prompt - cached - written) * price["input"] + written * price.get("written", price["input"])
                 + cached * price["cached"] + (out - reasoning) * price["output"]
                 + reasoning * price.get("reasoning", price["output"]) + price.get("request", 0.0))
        return total if math.isfinite(total) else None
    except OverflowError: return None


def least_floor(counts, price):
    """The least a call could have cost by one usage the reply said (counts, as said_counts keeps them), at one set of
    prices (priced_floor's): each part whose split it gives priced at its own price, and each part whose split it leaves
    open (a count it does not say) priced at the cheapest price that part could have been billed at: the input tokens at
    the cheapest of an input, a cached and a written token, the output tokens at the cheaper of an output and a reasoning
    token. Reasoning tokens said without an output total are reasoning, at the reasoning price (#5770, the second
    PREEXISTENTE of Gemini 4 Neon in #5768). Counts that contradict one another (cached and written tokens past the input
    total said, or reasoning tokens past the output total said) give None: no bill is consistent with them, so the
    reply's cost is unknown, never priced at the smaller count (#5769, the PREEXISTENTE of GPT-6.1 Terra and the first
    of Gemini 4 Neon in #5768). A count it does not say adds nothing of its own, but what the others
    say of it does: the cached tokens a usage says are priced as cached and the written ones as written, also when it
    does not say its input total, and when it says the total and only one of the two, the rest of the total at the
    cheaper of the two prices it could still have been billed at, never at the price of the part it says (#5724, a
    defect older than #5722: the PREEXISTENTE of GPT-6.1 Terra and the fourth finding of Gemini 4 Neon in #5723). So
    this is never above what any bill consistent with that usage could be (#5722). None when a count is not a whole
    number from 0 to USAGE_COUNT_MOST, which said_counts never keeps (#5723, N2 of Gemini 4 Neon in its conference: a
    count too large for a float in a part other than the input total was priced as zero), and when the floor is past
    the largest float, whether it reaches it as a float or as a whole number a float cannot hold (#5723, N28 of GPT-6.1
    Terra in its conference: prices given as whole numbers made the sum raise OverflowError; #5726, A2 of GPT-6.1 Terra
    and A4 of Gemini 4 Neon: so did a sum left a whole number by a request price of 0, at math.isfinite)."""
    if not all(n is None or (whole_count(n) and n <= USAGE_COUNT_MOST) for n in counts): return None
    prompt, cached, written, out, reasoning = counts
    if prompt is not None and (cached or 0) + (written or 0) > prompt: return None   # #5769
    if out is not None and reasoning is not None and reasoning > out: return None
    cheapest_in = min(price["input"], price["cached"], price.get("written", price["input"]))
    cheapest_out = min(price["output"], price.get("reasoning", price["output"]))
    try:
        written_price = price.get("written", price["input"])
        if prompt is None: total = (cached or 0) * price["cached"] + (written or 0) * written_price + 0.0
        elif cached is not None and written is not None:
            total = (prompt - cached - written) * price["input"] + written * written_price + cached * price["cached"]
        # one part said, the other not: the rest is input or the part not said, never the part said (#5724)
        elif cached is not None and written is None:
            total = cached * price["cached"] + (prompt - cached) * min(price["input"], written_price)
        elif written is not None and cached is None:
            total = written * written_price + (prompt - written) * min(price["input"], price["cached"])
        else: total = prompt * cheapest_in
        if out is not None and reasoning is not None:
            total += (out - reasoning) * price["output"] + reasoning * price.get("reasoning", price["output"])
        elif out is not None: total += out * cheapest_out
        elif reasoning is not None: total += reasoning * price.get("reasoning", price["output"])   # #5770
        total += price.get("request", 0.0)
        return total if math.isfinite(total) else None
    except OverflowError: return None


def implied_parts(usages):
    """The least counts of each part of the bill that the usages a reply said imply, taken together: each usage says at
    least what had been billed when it was sent, so the bill holds every part it implies, also a part it implies without
    naming it, together with every part another usage says (#5774, the PREEXISTENTES of GPT-6.1 Terra and Gemini 4 Neon
    in #5773). The input is split in three parts, the tokens neither cached nor written (n), the cached (c) and the
    written (w); a usage bounds c and w by what it says of them, n + w by its input total less its cached tokens, n + c
    by its input total less its written ones, n by its input total less both, and n + c + w by its input total, each
    only when it says the counts the bound needs. The output is split in two, the tokens that are not reasoning (q) and
    the reasoning (r): bounded by the reasoning a usage says, by its output total less its reasoning, and by its output
    total. Gives (n, c, w, n + w, n + c, n + c + w) and (q, r, q + r), each the most any usage implies of it, 0 when none
    does; a negative bound, which only usages that contradict their own totals give, bounds nothing."""
    def most(values): return max([0] + [v for v in values if v is not None])
    said = lambda u, *i: all(u[k] is not None for k in i)
    inputs = (most(u[0] - u[1] - u[2] for u in usages if said(u, 0, 1, 2)), most(u[1] for u in usages),
              most(u[2] for u in usages), most(u[0] - u[1] for u in usages if said(u, 0, 1)),
              most(u[0] - u[2] for u in usages if said(u, 0, 2)), most(u[0] for u in usages))
    outputs = (most(u[3] - u[4] for u in usages if said(u, 3, 4)), most(u[4] for u in usages), most(u[3] for u in usages))
    return inputs, outputs


def least_input(bounds, plain, cached, written):
    """The least the input of a bill can cost, at plain, cached and written prices a token, under the bounds that
    implied_parts gives of its parts (n, c, w, n + w, n + c, n + c + w): each part at its own bound, and what the three
    sums still need on top of those, placed where it costs least. With x more plain tokens, the cached and written ones
    needed are fixed, and what the total still needs goes to the cheaper of the two; the cost is convex and piecewise
    linear in x, so its least is at 0 or at a point where a piece ends, which are the candidates tried."""
    n, c, w, nw, nc, total = bounds
    a, b, t = nw - n - w, nc - n - c, total - n - c - w
    def more(x):
        y, z = max(0, b - x), max(0, a - x)
        # a price may be a whole number (JSON gives one); a candidate whose sum of a whole number and a float passes the
        # largest float costs more than any that does not, so it is never the least (#5775 achado 1 of Gemini 4 Neon)
        try: return x * plain + y * cached + z * written + max(0, t - x - y - z) * min(cached, written)
        except OverflowError: return math.inf
    return n * plain + c * cached + w * written + min(more(max(0, x)) for x in (0, a, b, t, a + b - t))


def joint_floor(usages, price):
    """The least a call could have cost by all the usages the reply said, taken together, at one set of prices: the
    least a bill holding every part they imply could cost (implied_parts), the input at the plain, cached and written
    prices (least_input), the output that is not reasoning at the output price and the reasoning at the reasoning price,
    and what the output total still needs on top of those at the cheaper of the two, with the request price. Priced one
    usage at a time (least_floor), parts said in different usages were each priced alone (#5772, the PREEXISTENTE of
    GPT-6.1 Terra in #5771), and, priced by the most of each count said, a part one usage implies without saying it was
    not held with a part another says (#5774, the PREEXISTENTES of GPT-6.1 Terra and Gemini 4 Neon in #5773). 0.0 when
    the reply said no usage; None as least_floor gives it, for a count that is not a whole number from 0 to
    USAGE_COUNT_MOST or a floor past the largest float."""
    if not usages: return 0.0
    if not all(n is None or (whole_count(n) and n <= USAGE_COUNT_MOST) for c in usages for n in c): return None
    inputs, (q, r, o) = implied_parts(usages)
    written = price.get("written", price["input"])
    reasoning = price.get("reasoning", price["output"])
    try:
        total = least_input(inputs, price["input"], price["cached"], written) + 0.0
        total += q * price["output"] + r * reasoning + max(0, o - q - r) * min(price["output"], reasoning)
        total += price.get("request", 0.0)
        return total if math.isfinite(total) else None
    except OverflowError: return None


def known_cost(r, price):
    """The cost of a reply read whole, taken as known only when it holds against the reply's own tokens: given, and not
    below the least those tokens could have cost (priced_floor, which needs the whole split of its tokens the reply
    gives: how many input tokens were read from the cache and written to it, and how many output tokens were reasoning;
    #5614 A1), with at least one output token when the reply brings anything the model wrote: text (blanks too), a tool
    call or reasoning (#5611 A2), with at least one reasoning token when it brings reasoning, as text or as a block
    (#5612 A8, N4 of GPT-6.1 Terra: a reply that brings reasoning and says it used no reasoning token could have its
    tokens priced below what it made), and, the other way round, with at least one output token other than reasoning
    when it wrote text or a tool call (#5613 A6, N10 of GPT-6.1 Terra and N1 of Gemini 4 Neon: the split it gives
    cannot be priced, whichever price is the dearer), and with at least one input token, since every call sends a body
    (#5619, #5617 A4 of GPT-6.1 Terra: a reply that says it read none could have its cost known below what the call
    cost), and with no more output or reasoning tokens said by an earlier event of the reply than its last usage says
    (said_counts, #5717, N2 of GPT-6.1 Terra in #5716: the tokens it was billed for are then open, and the floor of the
    last usage could be below what it paid). price is the cheapest price of each kind (priced_floor), or the
    prices of the provider that served the reply, by its name, out of ProviderPrices (prices_of), at every tier that
    may apply to the input tokens the reply says it used: the greatest of their whole floors (tiers_for, #5615 A4; #5617 A1). A reply that names no provider, or one
    the listing does not give, has an unknown cost, since the floor of another provider could be below what it paid
    (#5615 A1, N1 of GPT-6.1 Terra). Otherwise None, unknown, and the
    run counts the attempt at the most it could have cost, never below that for a lower cost the reply claims (#5610 N1
    of GPT-6.1 Terra), and at the cost the reply claims when that is more (spent, #5629). A reply that claims less than its own tokens cost, or a cost with
    no tokens, is read as wrong, whether by mistake or by a change on the way. Without price nothing can be checked, so
    no cost is known. What this cannot see is a reply whose tokens and cost were both lowered on the way, consistently:
    only what holds the stream's TLS between OpenRouter and this program could do that, and it holds the key's header
    too, so it could spend the key without this program at all; only the key's own limit, set by the owner, bounds that
    (RA (c))."""
    usage = r.get("usage") or {}
    cost = usage.get("cost")
    if isinstance(price, ProviderPrices):
        # prices of a model are not another model's: a reply that another model served, or that does not say which, has
        # an unknown cost, as one whose provider the listing does not give (#5748 A2 of GPT-6.1 Terra, A1 of Gemini 4 Neon)
        if price.model is not None and r.get("served") != price.model: return None
        tiers = price.get(r.get("provider")) if isinstance(r.get("provider"), str) else None
        # the tiers that may have billed the reply are those of the largest input count any of its usages said, and
        # every usage is priced at them, the last one too: a provider bills a call once, at the tier of its input, which
        # an earlier usage may say is larger than the last one does (#5725, the third finding of Gemini 4 Neon in #5723);
        # a usage that does not say its input total says at least the cached and written tokens it gives, which that
        # total is never below (#5767 A1 of GPT-6.1 Terra, kept open in its second conference), also when they are
        # said in different usages (#5772): the least input total a bill holding every part the usages imply could have
        # (implied_parts and least_input at one a token, #5774)
        top = usage.get("prompt_tokens")
        if whole_count(top):
            said = list(r.get("usages") or ())
            whole = all(n is None or (whole_count(n) and n <= USAGE_COUNT_MOST) for c in said for n in c)
            top = max([top] + [c[0] if c[0] is not None else (c[1] or 0) + (c[2] or 0) for c in said]
                      + ([least_input(implied_parts(said)[0], 1, 1, 1)] if whole else []))
        sets = tiers_for(tiers, top) if tiers is not None else None
    else: sets = None if price is None else [price]
    if cost is None or not sets: return None
    floors = [priced_floor(usage, p) for p in sets]
    if None in floors: return None
    floor = max(floors)
    # every call sends a body, so a reply that says it read no input token cannot be priced from its tokens (#5619)
    if usage["prompt_tokens"] < 1: return None
    if (r["text"] or r["calls"] or r["thinking"] or r["reasoning"]) and usage["completion_tokens"] < 1: return None
    said = (usage.get("completion_tokens_details") or {}).get("reasoning_tokens")
    if (r["thinking"] or r["reasoning"]) and said is not None and said < 1: return None
    if (r["text"] or r["calls"]) and said is not None and usage["completion_tokens"] - said < 1: return None
    # an earlier event of the reply that said more output or reasoning tokens than its last usage (said_counts) leaves
    # the tokens it was billed for open, so the floor of the last usage could be below what it paid (#5717)
    most = r.get("said") or {}
    if most.get("output", 0) > usage["completion_tokens"] or most.get("reasoning", 0) > (said or 0): return None
    # every usage the reply said, earlier ones too, bounds what it paid: a cost below the least that any of them could
    # have cost (least_floor), at every set of prices that may have billed it, is unknown (#5722); so is the cost of a
    # reply with more usages than are kept, or with a count that is not a whole number from 0 to USAGE_COUNT_MOST
    # (#5723). Each is priced at every tier that may have billed the reply, from the largest input count any usage said
    # (#5725); so is a cost below the least of all of them taken together, a bill holding every part they imply
    # (joint_floor, #5772, #5774)
    if most.get("more") or most.get("odd"): return None
    for counts in r.get("usages") or ():
        for p in sets:
            least = least_floor(counts, p)
            if least is None: return None
            floor = max(floor, least)
    for p in sets:
        least = joint_floor(list(r.get("usages") or ()), p)
        if least is None: return None
        floor = max(floor, least)
    # The floor is a sum of floats; a cost that misses it only by the float's own error still holds.
    return cost if cost >= floor * (1 - 1e-9) else None


def child_left(attempts, tries, last):
    """Stops the turn for an attempt whose child could not be ended, tried twice: the attempt's record lists each
    different failure (unended), its outcome as it was (#5636 A1 of GPT-6.1 Terra), and ChildLeft says them after how
    the attempt ended, the last failure its cause (#5636 N10 of GPT-6.1 Terra)."""
    said = [exact_text(told(f)) for f in tries]
    attempts[-1]["unended"] = said
    raise ChildLeft(safe_text(f"the attempt's child could not be ended ({'; then '.join(said)}), after {attempts[-1]['outcome']}")) from last


def attempt_of(r, error, price=None):
    """An attempt's record, from the reply read whole (r) or from the error it ended with and what had arrived of it (the
    error's own partial). The cost is known only from a reply read whole whose cost holds against its own tokens
    (known_cost); otherwise it is None, unknown, never zero, and cost_seen keeps what had arrived of it, a claim of the
    reply or of the refusal's own body, not a proof of what was paid (#5609 A1, #5610 N1 of GPT-6.1 Terra). A cost that
    one event gives more than once is not read (Twice), so the reply fails and its cost is unknown. An attempt that failed
    may have reached the model, whatever had arrived of it: a refusal (#5608 A1), a cut reply, a call past its end, a
    dropped connection. output and reasoning keep the most output and reasoning tokens that any event of what had arrived
    said, also after a failure of the stream and in a refusal's own body (said_counts), each when it is a number (None
    otherwise), so the run can check each attempt against its call's max_tokens (RunCheck; #5618)."""
    got = r if r is not None else getattr(error, "partial", None) or {}
    a = arrived(got)   # read before the error is told: telling it cannot change what had arrived (#5707 MÉDIO of GPT-6.1 Terra)
    if error is None: outcome = "reply" if (r["text"].strip() or r["calls"]) else "empty"
    else: outcome = safe_text(told(error))   # never raising in its place (#5624 N7 of GPT-6.1 Terra)
    return {"outcome": outcome, "status": getattr(error, "status", None), "gen": a["gen"],
            "cost": known_cost(r, price) if error is None else None, "cost_seen": a["cost_seen"],
            "served": a["served"], "provider": a["provider"], "finish": a["finish"],
            "reached": bool(got.get("reached")) if error is None else True,
            "output": a["output"], "reasoning": a["reasoning"],
            # the second model of a reply that named two (meta), only then (#5736 A1 of GPT-6.1 Terra), read with the
            # rest of what had arrived, before the error is told (#5736 N2 of Gemini 4 Neon)
            **{k: a[k] for k in ("served_also", "two_models", "provider_also", "providers_past", "providers_cut") if k in a}}


def so_far(seen, error):
    """What a record not yet complete keeps of its attempt (call_model): what had been read of the streamed reply (seen),
    or else, when the call was refused, what the refusal's own body says (the error's partial), with its status (#5707
    LEVE of Gemini 4 Neon)."""
    got = seen or getattr(error, "partial", None) or {}
    return dict(arrived(got), status=getattr(error, "status", None))


def fill_record(record, seen, error):
    """The record not yet complete, given what had arrived (so_far); a failure to read it (what an error's own message
    may have left in its partial, say) leaves the record as it is and never takes the place of the error or of the
    interruption on its way out (#5707 N12 of GPT-6.1 Terra)."""
    try: record.update(so_far(seen, error))
    except Exception: pass


def arrived(got):
    """What an attempt's record keeps of what had arrived of its reply (got, read whole or not): the generation ID, the
    cost the reply claims (cost_seen, never a proof of what was paid), the model and provider that served it, how it
    finished, and the most output and reasoning tokens that any event said; and, of a reply that named two models (meta),
    the second (served_also), only then, so an attempt keeps it however its record is made: whole (attempt_of) or not yet
    complete, as an interruption leaves it (so_far; #5736 A1 of GPT-6.1 Terra and N2 of Gemini 4 Neon); and so, of a
    reply that named two providers, the second (provider_also) and that it named more (providers_past; #5740 A1 of
    GPT-6.1 Terra), and that one it kept is cut (providers_cut, also read from a name kept past MAX_META_CHARS, which only a
    cut one is; #5742 achado 1 and A9)."""
    usage, said = got.get("usage") or {}, got.get("said") or {}
    return {"gen": got.get("gen"), "cost_seen": usage.get("cost"), "served": got.get("served"),
            "provider": got.get("provider"), "finish": got.get("finish"), "output": said.get("output"),
            "reasoning": said.get("reasoning"), **({"served_also": got["served_also"]} if got.get("served_also") else {}),
            **({"provider_also": got["provider_also"]} if got.get("provider_also") else {}),
            **({"providers_past": True} if got.get("providers_past") else {}),
            **({"providers_cut": True} if got.get("providers_cut") or any(isinstance(got.get(k), str) and len(got[k]) > MAX_META_CHARS
                                                                         for k in ("provider", "provider_also")) else {}),
            **({"two_models": True} if got.get("two_models") or got.get("served_also") else {})}


def call_model(next_body, attempts, price, sleep=time.sleep, url=API_URL, proxies=None):
    """One turn of a review: a body sent to the API (open_reply) and its reply read (parse_stream). Returns the reply, as
    parse_stream gives it, once it brings text or a tool call.

    Before each attempt, the first included, next_body(attempts) is asked for the body to send: it is the run's point of
    check, where the run (which gives it) checks its caps, its spending and its number of calls (RA (c)), may change the
    body (a limit notice) and may stop the turn by raising, before anything is sent. call_model itself checks no cap.
    The run counts an attempt whose cost is None at the most that call could have cost, or at the cost its reply said
    when that is more (spent, #5629), never at zero: call_model tries
    again an attempt whose cost is unknown, and it is the run's check, before the next one (RunCheck), that counts that
    attempt so in the spending and decides the limit notice and the stop: a call whose bound does not fit what is left of
    the cost cap is not sent, and the key's own limit still holds above all (RA (c), #5621 N3 of GPT-6.1 Terra; #5652 N3
    of Gemini 4 Neon and N4 of GPT-6.1 Terra). price is the model's cheapest price of each kind (priced_floor: an input token read from no cache, one written
    to the cache, one read from it, an output token other than reasoning, a reasoning token, and a request by itself), or
    those of each provider by its name, in tiers (ProviderPrices, #5615 A1; known_cost holds a cost to every tier that may apply, #5615 A4, #5617 A1), which the run takes from the model's published prices: a reply's cost is known only when it holds against the reply's own tokens at that price
    (known_cost); with price None no cost is known (#5610 N1 of GPT-6.1 Terra).

    Each attempt is appended to attempts as it is sent, as "interrupted", its cost unknown, and completed as it ends
    (attempt_of): how it ended ("reply", "empty" or the error), the refusal's status, the generation ID, the cost, the
    cost seen, the model and provider that served it, how it finished and whether it may have reached the model. An
    interruption (KeyboardInterrupt, SystemExit) before the attempt ended leaves it "interrupted", its cost unknown, with
    what had been read of the reply, or of a refusal's own body (so_far: its call ID, the cost it claims, the model and
    provider that served it), and goes on; one that comes once the attempt's record is complete, while its child is being ended, leaves the record as
    the attempt ended: what was sent and read does not change (#5611 A5). All of it is in one try, so the attempt is in
    the record whenever anything of it was sent, and the reply's child, if it still runs, is ended on every way out of
    the attempt (#5600 A8, A4 and A5): open_call gives it to call_model as soon as it starts
    (own), so an interruption after the reply was returned, before parse_stream has it, ends it too (#5610 A2).

    Each attempt has its own list of the failures to end its child within the call (ending_failures, open_call): each is
    said in the attempt's record, after how the attempt ended (an error, or "interrupted"), whichever error the call
    ended with, so the first failure to kill the child is kept with the last (#5624 A4 of GPT-6.1 Terra), and the error
    keeps its call ID, its cost and its tokens. The child is then ended by the turn, tried twice: one that still cannot
    be ended stops the turn (ChildLeft, child_left), once the attempt is in the record, also on the way out of an
    ordinary error that the attempt did not expect, which the record then says, its cost unknown, and which ChildLeft
    carries as its context (#5645 LEVE 2 of GPT-6.1 Terra), with how the attempt ended and each different failure of the
    two tries, so the first is never hidden by the last, the last its cause; the attempt's record keeps how it ended and
    lists those failures (unended) (#5636 LEVE 1, A1 and N10 of GPT-6.1 Terra): no other attempt is sent while it may
    still run (#5624 N2 of GPT-6.1 Terra). It is the turn's own tries that decide, since a child that the turn ends is
    no longer running, whatever failed before.

    Tried again, after the next wait of WAITS: an empty reply, and an attempt that failed with an error that the same
    call might not repeat (Transient, or a call past its end). The turn stops (Stopped) on an error that the same call
    would only repeat (Permanent), on an empty reply that ended for length or that the provider stopped (its
    finish_reason not in ENDS: content_filter, error), on the third empty reply, and once WAITS is spent."""
    empties, last = 0, None
    for n in range(len(WAITS) + 1):
        if n: sleep(WAITS[n - 1])
        body = next_body(attempts)
        r = error = None
        own = []   # the attempt's child, given by open_call as soon as it starts (#5610 A2)
        ending = []   # each failure to end that child within the call, as text (open_call)
        escaping, added = None, False   # an ordinary error the attempt did not expect, on its way out (#5645 LEVE 2)
        seen = {}   # what has arrived of the reply, read into as it comes (parse_stream's into)
        sent = {"outcome": "interrupted", "status": None, "gen": None, "cost": None, "cost_seen": None,
                "served": None, "provider": None, "finish": None, "reached": True, "output": None, "reasoning": None}
        try:
            attempts.append(sent)
            added = True
            try: r = parse_stream(open_reply(body, url=url, proxies=proxies, own=own, ending_failures=ending), into=seen)
            except (Permanent, Transient, TimeoutError) as e: error = e
            attempts[-1] = attempt_of(r, error, price)
        except Exception as e:
            # an ordinary error that the attempt did not expect leaves it with its record saying the error (told, so an
            # error whose message cannot be written is said by its type), its cost unknown, and is raised as it was, or,
            # when the child cannot be ended, as the context of ChildLeft below (#5645 LEVE 2 of GPT-6.1 Terra); a
            # record not yet complete keeps what had arrived of the reply, as below
            escaping = e
            if added:
                if attempts[-1] is sent: fill_record(sent, seen, error)
                attempts[-1]["outcome"] = safe_text(told(e))
            raise
        except BaseException:
            # an interruption before the attempt's record was complete (it is still the one appended as it was sent)
            # leaves it "interrupted", its cost unknown, with what had arrived of the reply (so_far): its call ID and the
            # cost it claims, so the call can be found on the API's activity page, and the run still counts it at its
            # most. A record already complete stays as the attempt ended (#5611 A5).
            if added and attempts[-1] is sent: fill_record(sent, seen, error)
            raise
        finally:
            # the failures to end the child within the call go into the record after how the attempt ended, each once
            if added: attempts[-1]["outcome"] += "".join(f" ({said})" for said in ending)
            # it always lets go of the child's pipes; a failure here hides nothing of the attempt, and one that stays,
            # tried twice, stops the turn below, never on the way out of an interruption (#5624 N2). Each different
            # failure of the two tries is kept, told apart by its whole text, so a first one is never hidden by the last
            # (#5636 LEVE 1 of GPT-6.1 Terra, #5641 LEVE of GPT-6.1 Terra), the last kept as the cause (#5636 N10)
            left = None
            for proc in own:
                tries, last = [], None
                for _ in range(2):
                    try:
                        end_child(proc); tries, last = [], None; break
                    except Exception as e:
                        last = e
                        if all(told(e) != told(f) for f in tries): tries.append(e)
                if left is None and tries: left = (tries, last)
            if left is not None and escaping is not None and sys.exc_info()[1] is escaping:
                # on the way out of an ordinary error, a child that cannot be ended stops the turn as below, with that
                # error as the context; never on the way out of an interruption (#5624 N2, #5645 LEVE 2), one that came
                # while that error was being recorded too: what leaves is the error still on its way out, not the one
                # first caught (#5645 N5 of GPT-6.1 Terra), read with sys.exc_info, which Python 3.10 has too (#5649
                # LEVE of GPT-6.1 Terra)
                child_left(attempts, *left)
        if left is not None: child_left(attempts, *left)
        outcome = attempts[-1]["outcome"]
        if isinstance(error, Permanent): raise Refused(outcome)
        if error is None and outcome == "reply": return r
        if error is None:
            if r["finish"] == "length": raise Stopped("an empty reply that ended for length")
            if r["finish"] not in ENDS:   # the provider stopped it: asked again, it would only stop it again (#5716 A2)
                raise Stopped(safe_text(f"an empty reply the provider stopped (finish_reason {r['finish']})"))
            empties += 1
            if empties > MAX_EMPTY: raise Stopped(safe_text(f"three empty replies (finish={r['finish']})"))
        last = outcome
    raise Stopped(safe_text(f"every attempt failed, after {len(WAITS) + 1}: {last}"))


class PriceError(ValueError):
    """The model's published prices cannot be read as this program needs them: the run cannot bound what it spends."""


PRICE_KINDS = ("prompt", "completion", "input_cache_read", "input_cache_write", "internal_reasoning", "request")
UNSENT_KINDS = ("web_search", "image", "audio", "input_audio_cache")   # billed only for what the run never sends
PRICE_TEXT = re.compile(r"[0-9]{1,12}(\.[0-9]{1,30})?")


def dollars(v, what):
    """A price of the listing: a decimal number of dollars, written as text, zero or more. Anything else is unknown."""
    if not (isinstance(v, str) and PRICE_TEXT.fullmatch(v)): raise PriceError(f"{what} is not a price in dollars: {safe_text(repr(v))[:80]}")
    return float(v)


def tier_prices(tier, base, where):
    """The prices of one tier of an endpoint (its base prices, or an override, which gives only what it changes): each
    kind this program counts, as dollars per token (per request for "request")."""
    known = PRICE_KINDS + UNSENT_KINDS + (("discount", "overrides") if base is None else ("min_prompt_tokens",))
    for k in tier:
        if k not in known: raise PriceError(f"{where} bills {safe_text(repr(k))[:80]}, a kind of price this program does not know")
    got = dict(base or {})
    for k in PRICE_KINDS:
        if k in tier: got[k] = dollars(tier[k], f"{where} {k}")
    for k in ("prompt", "completion"):
        if k not in got: raise PriceError(f"{where} gives no {k} price")
    return got


class ProviderPrices(dict):
    """The prices of each provider the run lets serve the model, by the provider's name, as a reply names the provider
    that served it (prices_of, known_cost): for each, its tiers, a tuple of (from, prices) pairs, from None for the base
    prices and otherwise the number of input tokens above which an override applies (min_prompt_tokens), prices the
    price of each kind of token, as priced_floor takes them (#5615 A1 and A4, N1 of GPT-6.1 Terra in its review and N2 in its conference).
    model is the model whose listing gave them (prices_of), or None: a reply that another model served, or that does not
    say which, is not priced by them (known_cost; #5748 A2 of GPT-6.1 Terra, A1 of Gemini 4 Neon)."""
    model = None


def tiers_for(tiers, prompt):
    """The sets of prices that may have billed a reply that says it used prompt input tokens, out of one provider's
    tiers (ProviderPrices), each as priced_floor takes it. Which count of input tokens a provider compares with the
    number from which an override applies is not written: it may be prompt, or a smaller one, such as the tokens not
    read from the cache (#5617 A1, N1 of GPT-6.1 Terra). So every tier that applies to some count from zero to prompt
    may have billed it: the base prices, each override from a number below prompt and, since it is not written whether
    an override applies at exactly its number, an override from prompt itself (#5615 A4). known_cost holds the cost to
    the greatest of their whole floors, never to a mix of the cheapest kinds of two tiers, which no tier bills (#5615
    A4, kept open by GPT-6.1 Terra in its round-2 conference): a cost below the floor of any tier that may have billed
    it is unknown and counted at its call's bound, or at the cost it said when that is more (spent), never at less, so
    a cost is never taken as known below what its
    tokens could cost (#5615 A6; #5617 A1). None when prompt is not a count of tokens."""
    if not whole_count(prompt): return None
    return [p for f, p in tiers if f is None or f <= prompt] or None


def prices_of(listing, tags):
    """The cheapest and the dearest price per token of the model, from the endpoints of the OpenRouter listing of the
    model (GET /api/v1/models/{model}/endpoints, read as JSON) whose tags are those the run lets serve it (its provider
    order, with no fallback). Each tag must be listed exactly once. Every tier counts: the base prices and each override
    (a dearer price above some number of input tokens).

    cheapest, for known_cost (the least a reply's tokens could have cost), is a ProviderPrices: for each provider, by
    the name the listing gives it (provider_name), which is the name a reply gives of the provider that served it, the
    prices of each kind in each tier of its endpoint, so a reply is held to the prices of the provider that served it,
    never to a cheaper one's (#5615 A1, N1 of GPT-6.1 Terra), and to every tier that may apply to its input tokens
    (tiers_for, #5615 A4, N2 of GPT-6.1 Terra; #5617 A1, N1 of GPT-6.1 Terra); known_cost hands priced_floor the prices of each tier that may apply (#5615 A5). Two endpoints of the run that share a
    provider's name are refused, since a reply could not say which of them served it (measured on 09/12/2026: the
    "flex" and the standard endpoints of OpenAI and of Google AI Studio share the name, and the standard ones served
    about 1% of 4,190 calls, at twice the price); so is an endpoint with no provider's name. Each kind: "input", an input token
    read from no cache, at the prompt price; "written", one written to the cache, at the price of writing to the cache,
    the least it pays whether that price is billed instead of the prompt price (as measured for OpenAI on 2,072 calls,
    09/12/2026) or on top of it, or at the prompt price where none is given (#5613 A4, N2 of Gemini 4 Neon); "cached", one read from the cache; "output", an output token other than
    reasoning, at the completion price; "reasoning", a reasoning token, at the reasoning price, or the completion price
    where none is given; "request", one request by itself (#5612 A1 and A2). dearest, for call_most (the most a call could cost): "input", the most any input token can
    cost, read, written or neither, a token written to the cache counted at the prompt price and the price of writing
    together, which holds whether that price is billed instead of the other or on top of it (#5613 A4); "output", the most an output token can cost, reasoning or not; "request", the most
    one request is billed by itself; "model", the model the listing is of (its id), and "order", the tags, in order, so
    call_most bounds only a body sent to that model and to those providers, in that order, with no fallback (#5617 A2,
    N2 of GPT-6.1 Terra).

    The listing is refused (PriceError), so nothing is run, when a kind of price is unknown to this program (it could
    bill what nothing here counts), when a price is not a number of dollars, zero or more, when a discount other than
    zero is given (how it applies is not written), or when a tag is missing or listed twice. The kinds billed only for
    what the run never sends (web search, images, audio) are let be."""
    data = listing.get("data") if isinstance(listing, dict) else None
    eps = data.get("endpoints") if isinstance(data, dict) else None
    if not isinstance(eps, list): raise PriceError("the listing has no list of endpoints")
    model = data.get("id")
    if not (isinstance(model, str) and model): raise PriceError("the listing names no model")
    if not (isinstance(tags, (list, tuple)) and tags and all(isinstance(t, str) and t for t in tags) and len(set(tags)) == len(tags)):
        raise PriceError("the run names no provider, or names one twice")
    kind = lambda t, k, other: t.get(k, t[other])
    tiers, cheapest = [], ProviderPrices()
    cheapest.model = model   # whose prices these are, so another model's reply is not priced by them (#5748 A2)
    for tag in tags:
        found = [e for e in eps if isinstance(e, dict) and e.get("tag") == tag]
        if len(found) != 1: raise PriceError(f"the listing has {len(found)} endpoints tagged {safe_text(tag)[:80]}, not one")
        pricing = found[0].get("pricing")
        where = f"the endpoint {safe_text(tag)[:80]}"
        name = found[0].get("provider_name")
        if not (isinstance(name, str) and name): raise PriceError(f"{where} gives no provider's name")
        if len(name) > MAX_META_CHARS:   # a reply's provider past it is kept cut (meta), so it is never a listed name (#5742 achado 1)
            raise PriceError(f"{where} gives a provider's name longer than {MAX_META_CHARS} characters, which a reply could not give whole")
        if name in cheapest: raise PriceError(f"{where} shares its provider's name with another endpoint of the run, so a reply could not say which served it")
        cheapest[name] = None   # its prices, below, once its tiers are read
        own = len(tiers)
        if not isinstance(pricing, dict): raise PriceError(f"{where} gives no prices")
        disc = pricing.get("discount", 0)
        if not (type(disc) in (int, float) and disc == 0): raise PriceError(f"{where} gives a discount, and how it applies is not written")
        base = tier_prices(pricing, None, where)
        tiers.append(base)
        overrides = pricing.get("overrides", [])
        if not isinstance(overrides, list): raise PriceError(f"{where} gives overrides that are not a list")
        for o in overrides:
            if not (isinstance(o, dict) and whole_count(o.get("min_prompt_tokens"))):
                raise PriceError(f"{where} gives an override with no number of input tokens from which it applies")
            tiers.append(tier_prices(o, base, f"{where} override"))
        froms = [None] + [o["min_prompt_tokens"] for o in overrides]
        cheapest[name] = tuple((f, {"input": t["prompt"], "written": kind(t, "input_cache_write", "prompt"),
                                    "cached": kind(t, "input_cache_read", "prompt"), "output": t["completion"],
                                    "reasoning": kind(t, "internal_reasoning", "completion"), "request": t.get("request", 0.0)})
                               for f, t in zip(froms, tiers[own:]))
    dearest = {"input": max(max(t["prompt"] + t.get("input_cache_write", 0.0), kind(t, "input_cache_read", "prompt")) for t in tiers),
               "output": max(max(t["completion"], kind(t, "internal_reasoning", "completion")) for t in tiers),
               "request": max(t.get("request", 0.0) for t in tiers), "model": model, "order": tuple(tags)}
    return cheapest, dearest


class Given(list):
    """The list of one call's own children, each also given, as it is added, to another list (own), when there is one."""
    def __init__(self, own): super().__init__(); self.own = own
    def append(self, proc):
        super().append(proc)
        if self.own is not None: self.own.append(proc)


LISTING_URL = "https://openrouter.ai/api/v1/models/{}/endpoints"   # the model's published endpoints and prices, public
MAX_LISTING_BYTES = 1 << 20     # one listing, read whole: today's are about 8,200 bytes
MODEL_NAME = re.compile(r"[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*\Z")   # a model's name, with no variant (":")
ENDING_PASSES = 10      # passes of a fetch's ending cut by an interruption before it stops (#5624 A7)
# what fetch_listing says when its ending stops, written here so that saying it calls nothing (#5627)
LISTING_ENDING_CUT = (f"the ending of the listing's child was cut on each of its {ENDING_PASSES} passes and stopped; the child"
                      " may still run")
LISTING_SAID_CUT = ("what was to be said of the ending of the listing's child, and of the interruptions that came during it,"
                    f" was cut on each of its {2 * ENDING_PASSES} passes")
LISTING_SAID_CUT_RUNS = LISTING_SAID_CUT + "; the child may still run"


def fetch_listing(model, end=None, proxies=None, own=None, url=LISTING_URL, *, ending_failures):
    """The OpenRouter listing of the model's endpoints, read as JSON, for prices_of: a GET of url, with the model's name
    in it, sent with open_call, in its child, within the call's end, with no key (the listing is public). The name must
    be a model's name with no variant, lower case, its owner and its model, so the address holds nothing else; one that
    is not is refused (PriceError) before anything is sent. A status other than 200 is an error, Permanent or
    Transient as for a reply (permanent), with the status. The body is read whole (the child's own end, with code 0)
    and refused (PriceError) when it passes MAX_LISTING_BYTES, is not UTF-8, is not a JSON object read with each name
    given once at any depth (unique_names) and no NaN or Infinity, or is the listing of another model (data.id). A
    number with a fraction or an exponent that no float holds exactly is kept as an Inexact (exact_float), never read as
    another number, so a discount such as 1e-400 is not read as zero and prices_of refuses it (#5622 A2 of GPT-6.1
    Terra).

    ending_failures, a plain list that the caller makes for the fetch and reads once it is over, as open_call's (another
    value is refused before anything is sent): open_call puts in it each failure to end the child while the call waits,
    reads or passes its end, a reply gone late included (#5638 achado 1 of Gemini 4 Neon), and the fetch puts in it what
    an interruption leaves to be said of the ending of its child, below. Nothing is put on an error.

    The child is ended on every way out of the fetch, an interruption right after open_call returned too, whether or
    not own is given (#5622 A1 of GPT-6.1 Terra and Gemini 4 Neon); own, a list, also gets it, as from open_call, but
    the fetch ends only its own child, never one that another fetch sharing own started (#5622 A4). A child that cannot
    be ended, tried twice, raises ChildLeft, which says each different failure of the two tries, in order (exact_text),
    the last its cause, and what had ended the fetch, such as its HTTP status (#5622 A5; #5638 achado 3 of Gemini 4
    Neon); its message is valid Unicode (safe_text, #5638 achado 2). An interruption (KeyboardInterrupt, SystemExit), of
    the fetch or of the ending, is never turned into ChildLeft: the ending is still tried twice, the interruption goes on
    once it is done, and a child that could not be ended is said in ending_failures (#5622 N5 and N7 of GPT-6.1 Terra).
    All of the ending is in one try, its state kept outside it, so an interruption anywhere in it, before its first try
    too, is kept, and the ending goes on where it was (#5624 A1 of GPT-6.1 Terra); what is raised is worked out again on
    every pass, and what is to be said is written on each pass into a list of its own, set as a whole only once all is
    written: every interruption that came, other than the arrival of the one raised, is said with its number in the order
    they came, so two alike, or one raised twice, are said twice, one that came once that was worked out too (#5624 N1
    and N3, #5627 A1). Each error is written with told, so writing it never raises, and the ending stops after
    ENDING_PASSES passes each cut by an interruption, so it never goes round forever (#5624 A7 of GPT-6.1 Terra): what is
    raised (the fetch's own interruption, kept with no call, or else the first that came) and what is to be said, that
    the child may still run included, are then written on the passes left, up to twice ENDING_PASSES in all, never going
    back to the ending, so an interruption as they are written is said too and what is raised stays the same (#5627);
    with those passes cut too, a fixed text says that what was to be said was cut and, where it may, that the child may
    still run. What is to be said is added to ending_failures out of every try and with no call (the list is plain, so
    adding to it runs no code of this program), where CPython lets no interruption in, so none can come in its place
    (#5627 A3 of GPT-6.1 Terra). An interruption at the loop's own jump, between two passes, is out of every try and goes
    on as it came. A listing read here proves only what the listing says at that moment: prices_of reads it."""
    if type(ending_failures) is not list: raise ValueError("ending_failures is a plain list")
    if not (isinstance(model, str) and MODEL_NAME.match(model)): raise PriceError("the model's name is not an owner and a model, lower case, with no variant")
    # this fetch's own child, also given to own as soon as it starts; only it is ended here, never a child another
    # fetch sharing own started (#5622 A4)
    mine = Given(own)
    got, error = bytearray(), None
    # the ending's state, set before the fetch, so that the ending, below, starts inside its own try (#5624 A1 of
    # GPT-6.1 Terra): the child being ended (at) and its failed tries, the interruption kept (late), the children not
    # ended (unended, by their place in mine) with every failure of each, in order (fails: those of the child being
    # ended), and what is raised (stop, left)
    at, tries, fails, late, unended, stop, left, passes, came, own, ended, cut, said = 0, 0, (), None, {}, None, None, 0, (), None, False, False, None
    try:
        reply = open_call(url.format(model), {"Accept": "application/json"}, b"", end=end, proxies=proxies, own=mine, method="GET",
                          ending_failures=ending_failures)
        if reply.status != 200:
            raise (Permanent if permanent(reply.status) else Transient)(f"HTTP {reply.status} for the listing of {model}")
        # a loop with no condition of its own, whose body ends on a plain statement: CPython 3.13 leaves the jump back
        # of a loop that tests its condition at its end out of the try around it, and CPython 3.14 that of a loop whose
        # body ends on an if, so an interruption there would skip the ending of the child (#5638)
        while True:
            chunk = reply.read1(READ_BYTES)
            if not chunk: break
            if len(got) + len(chunk) > MAX_LISTING_BYTES: raise PriceError(f"the listing passes {MAX_LISTING_BYTES} bytes")
            got += chunk
    except Exception as e:
        error = e
        raise
    except BaseException as e:
        # an interruption of the fetch, kept with no call, as what the ending raises (#5627 N1 of Gemini 4 Neon)
        error = own = e
        raise
    finally:
        # the child is ended on every way out, an interruption right after open_call returned too (#5622 A1); one that
        # cannot be ended, tried twice, is said, with what had ended the fetch (#5622 A5). An interruption, of the fetch
        # or of the ending, stays an interruption, never an ordinary error: the ending is still tried twice, and its
        # failure is said in ending_failures (#5622 N5 and N7 of GPT-6.1 Terra). All of the ending is in one try, its
        # state kept outside it: an interruption anywhere in it, before the first try too, is kept and the ending goes on
        # where it was, so it is raised only once the child is ended, or its failure said (#5624 A1 of GPT-6.1 Terra)
        while True:
            try:
                # the passes are counted (#5624 A7 of GPT-6.1 Terra): the ending stops once ENDING_PASSES were all cut
                # (cut), and what is raised and what is to be said are then written on the passes left, up to twice as
                # many, never going back to the ending, so an interruption as they are written is kept and said too, and
                # what is raised stays the same (#5627 achado of Gemini 4 Neon, achados 1 and 2 and N2 of GPT-6.1 Terra)
                passes += 1
                if passes > 2 * ENDING_PASSES: break
                if not ended and passes > ENDING_PASSES: ended = cut = True
                # each step is safe to do again, should an interruption come before the next one is kept; every failure
                # of a child's tries is kept, in order, with no call (#5638 achado 3 of Gemini 4 Neon), by a loop with no
                # condition of its own, for the same reason as the read's above (#5638)
                while True:
                    if ended or at >= len(mine): break
                    if tries == 2:
                        unended[at] = fails
                        at, tries, fails = at + 1, 0, ()
                        continue
                    try: end_child(mine[at])
                    except Exception as e:
                        fails, tries = fails + (e,), tries + 1
                        continue
                    except BaseException as e:
                        came += (e,)   # kept with no call before it (#5627 N1 of Gemini 4 Neon)
                        fails, tries = fails + (e,), tries + 1
                        if late is None: late = e
                        continue
                    at, tries, fails = at + 1, 0, ()
                ended = True
                # what is raised is worked out again on every pass, so an interruption that comes while it is, or once
                # it was, is still kept and said (#5624 N3 of GPT-6.1 Terra): the fetch's own interruption, or else the
                # first that came. What is to be said is written into a list of its own, set as a whole (said) only once
                # all of it is written, so a pass cut while it is written leaves none of it half given, and the next pass
                # writes it all again, the interruption that cut it included (#5624 N1 of Gemini 4 Neon); it is added to
                # ending_failures only below, out of every try, with no call
                stop = own if own is not None else late
                # the first child not ended says each different failure of its tries, in order, the last its cause,
                # and ChildLeft also says what had ended the fetch; every failure is written as exact_text writes it
                # (#5638 achados 2 and 3 of Gemini 4 Neon)
                failed = unended[min(unended)] if unended else ()
                left, notes = None, []
                if failed:
                    # each different failure once, in order, by a loop with no if in it: CPython 3.13 leaves the jump
                    # back of a loop's if out of the try around it, so an interruption there would escape the ending
                    distinct = {}
                    for f in failed: distinct.setdefault(exact_text(told(f)), f)
                    text = f"the listing's child could not be ended ({'; then '.join(distinct)})"
                    if stop is None:
                        left = ChildLeft(safe_text(text + (f", after {told(error)}" if error is not None else "")))
                        left.__cause__ = failed[-1]
                    else: notes.append(text)
                if cut: notes.append(LISTING_ENDING_CUT)
                # every interruption that came, other than the arrival of the one raised, is said with its number in
                # the order they came, so two alike, or one raised twice, are said twice (#5627 achado 1 of GPT-6.1
                # Terra, A1, kept open in its conferences)
                for number, other in enumerate(came, 1):
                    if number == 1 and own is None: continue
                    notes.append(f"another interruption came while the listing's child was being ended (number {number} to come: {exact_text(told(other))})")
                said = notes
                break
            except BaseException as e:
                came += (e,)   # kept with no call, so no interruption can come between catching it and keeping it
                if late is None: late = e
        # out of every try, and with no call, so no interruption can come here (CPython lets one in only where code is
        # called, or at a jump back): what is raised is worked out, what is to be said, or, when every pass that wrote it
        # was cut, a fixed text in its place, is added to ending_failures, and it is raised (#5627 A1 and A3 of GPT-6.1
        # Terra, kept open in its conferences). The one jump back, the loop's own between two passes, is out of every
        # try: an interruption there goes on as it came
        if stop is None: stop = own if own is not None else late
        if stop is not None:
            if said is None: said = [LISTING_SAID_CUT_RUNS] if cut or unended else [LISTING_SAID_CUT]
            ending_failures += said
            if cut or unended or stop is not error: raise stop
        if left is not None: raise left
    try: listing = json.loads(bytes(got).decode("utf-8"), parse_constant=not_json, parse_float=exact_float, object_pairs_hook=unique_names)
    except (ValueError, RecursionError) as e: raise PriceError(f"the listing is not JSON as read here: {str(e)[:200]}") from None
    data = listing.get("data") if isinstance(listing, dict) else None
    if not (isinstance(data, dict) and data.get("id") == model): raise PriceError("the listing is not that of the model asked for")
    return listing


BODY_KEYS = {"model", "messages", "stream", "provider", "usage", "reasoning", "max_tokens", "tools", "tool_choice"}
MESSAGE_KEYS = {"role", "content", "tool_calls", "reasoning_details", "tool_call_id"}


def text_body(body):
    """The max_tokens of a request's JSON (body, as sent) that asks only for what call_most counts, or ValueError. The
    body is read as JSON with each name given once at any depth, and with no NaN or Infinity (#5614 A4, N2 of Gemini 4
    Neon). It is an object with only the keys of BODY_KEYS: no second choice (n), no other cap on the output than
    max_tokens (max_completion_tokens), no plugin, modality or other option that a price this program does not count
    could bill, such as web search, images or audio (#5614 A2, N2 of GPT-6.1 Terra); max_tokens is a count of tokens;
    the model's name has no variant (a ":" such as ":online", which adds a web search); the reasoning gives only its
    effort; each message has only the keys of MESSAGE_KEYS and text, or no content, never a list of parts, which could
    hold an image, a file or audio; each tool is a function."""
    sent = json.loads(body, parse_constant=not_json, object_pairs_hook=unique_names) if isinstance(body, str) else None
    if not isinstance(sent, dict): raise ValueError("the body is not a JSON object")
    odd = sorted(set(sent) - BODY_KEYS)
    if odd: raise ValueError(f"the body asks for what the bound does not count: {', '.join(odd)[:200]}")
    max_tokens = sent.get("max_tokens")
    if not (type(max_tokens) is int and max_tokens > 0): raise ValueError("the body gives no max_tokens as a count of tokens")
    if not (isinstance(sent.get("model"), str) and ":" not in sent["model"]): raise ValueError("the body's model is not a name with no variant")
    if "reasoning" in sent and not (isinstance(sent["reasoning"], dict) and set(sent["reasoning"]) <= {"effort"}):
        raise ValueError("the body's reasoning gives more than its effort")
    messages = sent.get("messages")
    if not (isinstance(messages, list) and all(isinstance(m, dict) and set(m) <= MESSAGE_KEYS and (m.get("content") is None or isinstance(m["content"], str))
                                               for m in messages)):
        raise ValueError("the body's messages are not text only")
    tools = sent.get("tools", [])
    if not (isinstance(tools, list) and all(isinstance(t, dict) and t.get("type") == "function" for t in tools)):
        raise ValueError("the body's tools are not functions only")
    return max_tokens


def call_most(body, carried, dearest):
    """The most one call can cost, before it is sent, at the dearest prices (prices_of). body: the request's JSON, as
    sent, which must be a body of text only, as text_body checks: the bound reads max_tokens from the body itself, so it
    cannot be given another max_tokens than the one sent (#5613 A3, N3 of GPT-6.1 Terra). Its input tokens are bounded by its bytes: a tokenizer gives at most one token per byte of the text, and the
    JSON around each message and tool is more bytes than the tokens a chat template adds around it. carried: the tokens
    of reasoning sent back to the model that the body's bytes do not hold (a block of reasoning sent back encrypted is
    read by the provider as the reasoning it encrypts), for which the run counts, for each reply sent back, the output
    tokens that reply said it used, when its cost held against its tokens, or max_tokens (carried_most). The output is bounded by
    max_tokens, which caps the reasoning too, and the request by its own price. The prices bound only the model and the
    providers they are of (prices_of): the body must name that model and ask for exactly those providers, in that order,
    with no fallback (provider: order and allow_fallbacks false, and nothing else but data_collection, "deny" or "allow",
    which only leaves out some of those providers), so no provider whose prices were not read can serve the call (#5617
    A2, N2 of GPT-6.1 Terra)."""
    if not whole_count(carried): raise ValueError("carried is a count of tokens")
    max_tokens = text_body(body)
    if not (isinstance(dearest.get("model"), str) and isinstance(dearest.get("order"), tuple) and dearest["order"]):
        raise ValueError("the prices name no model and no order of providers")
    sent = json.loads(body)
    if sent["model"] != dearest["model"]: raise ValueError("the body's model is not the one the prices are of")
    provider = sent.get("provider")
    if not (isinstance(provider, dict) and set(provider) - {"data_collection"} == {"order", "allow_fallbacks"}
            and provider["allow_fallbacks"] is False and provider["order"] == list(dearest["order"])
            and provider.get("data_collection", "deny") in ("deny", "allow")):
        raise ValueError("the body does not ask for the providers the prices are of, in their order, with no fallback")
    return (len(body.encode("utf-8")) + carried) * dearest["input"] + max_tokens * dearest["output"] + dearest["request"]


class Overran(Exception):
    """A reply that says it used more output tokens, or more reasoning tokens, than its call's max_tokens: the provider
    did not keep to the cap, so no bound of the run (call_most) holds, and the run is to stop (#5613 A2, N2 of GPT-6.1
    Terra). over_cap raises it; carried_most checks a reply sent back to the model, and RunCheck every attempt (#5613
    A7, N11 of GPT-6.1 Terra)."""


def said_count(n):
    """Whether a reply's count of tokens is a number, a decimal one too (10000.0), bool aside: a count that is not a
    whole number still says how many tokens the provider used (#5615 A2, N2 of GPT-6.1 Terra)."""
    return type(n) in (int, float)


def over_cap(output, reasoning, max_tokens):
    """Overran when the output or the reasoning tokens a reply says it used (each counted when it is a number, a
    decimal one too, said_count) pass its call's max_tokens."""
    for what, n in (("output", output), ("reasoning", reasoning)):
        if said_count(n) and n > max_tokens: raise Overran(f"the reply says it used {n} {what} tokens, more than the call's max_tokens {max_tokens}")


def carried_most(r, max_tokens, price):
    """The most reasoning a reply sent back to the model can bring with it, in tokens: the output tokens the reply said
    it used, when its cost holds against its own tokens (known_cost, at price), so its counts agree with what it brought,
    and no more than max_tokens; max_tokens otherwise, a reply whose counts contradict it or are not given included
    (#5612 A3, N3 of GPT-6.1 Terra and N1 of Gemini 4 Neon), and a reply that brings a block of reasoning while it says
    it used no reasoning token (completion_tokens_details.reasoning_tokens 0), whose output tokens cannot be taken to
    hold that block (#5612 A3, as GPT-6.1 Terra kept it open). max_tokens must be a count of tokens (#5612 A4). A reply
    that says it used more output tokens, or more reasoning tokens, than max_tokens, whether its cost is known or not,
    raises Overran (#5613 A2; #5614 A3, N1 of Gemini 4 Neon), whether the count is a whole number or a decimal one
    (#5615 A2, N2 of GPT-6.1 Terra). A reply one of whose usages said more output tokens, or more reasoning tokens, than
    the last one (r["said"], said_counts) has counts that contradict one another, and gets max_tokens too (#5716 A1 of
    GPT-6.1 Terra: a reply that said 88 reasoning tokens and then 1 was counted at the last 3 output tokens)."""
    if not (type(max_tokens) is int and max_tokens > 0): raise ValueError("max_tokens is a count of tokens")
    usage = r.get("usage") or {}
    od = usage.get("completion_tokens_details")
    over_cap(usage.get("completion_tokens"), od.get("reasoning_tokens") if isinstance(od, dict) else None, max_tokens)
    if known_cost(r, price) is None: return max_tokens
    usage = r["usage"]
    said = (usage.get("completion_tokens_details") or {}).get("reasoning_tokens")
    if r["reasoning"] and said is not None and said < 1: return max_tokens
    most = r.get("said") or {}
    if most.get("output", 0) > usage["completion_tokens"] or most.get("reasoning", 0) > (said or 0): return max_tokens
    return usage["completion_tokens"]


def at_least(x):
    """x, a number, as the least float at or above it: the nearest float, or the next one up when the nearest is below
    x; infinite when x is above every float (#5634 A2, N2 and N3 of GPT-6.1 Terra), and the most negative float when
    x is below every float, never minus infinity, which is below x (#5644 achado of Gemini 4 Neon)."""
    try: f = float(x)
    except OverflowError: return math.inf if x > 0 else -sys.float_info.max
    return math.nextafter(f, math.inf) if f < x else f


EXACT_EXPONENT = 400   # an Inexact cost whose exponent passes this, either way, is not built as a Fraction of its digits
EXACT_TEXT = 1000   # nor is one written with more characters than this, whatever its exponent


def said_exactly(v):
    """A cost a reply said, v, as the exact number it was written as (a Fraction): a float as the decimal of its
    shortest form, which is its text, since exact_float reads no other number as a float; a whole number as it is; an
    Inexact as its decimal text (#5640 A1 of GPT-6.1 Terra). An Inexact written with more than EXACT_TEXT characters,
    or that is not zero and whose exponent passes EXACT_EXPONENT, either way, or is out of decimal's reach, is the float
    said_value reads, at or above it, never a Fraction built of that many digits, which could take the run's memory and
    time (#5640 N2 of Gemini 4 Neon; A4, kept open in its conference, for many digits with a small exponent); that
    float, when finite, is given as a Fraction, so the sum stays exact (#5640 N1 of Gemini 4 Neon), and an infinite one
    as it is."""
    if isinstance(v, Inexact):
        try:
            d = decimal.Decimal(v.text) if len(v.text) <= EXACT_TEXT else None
            if d is not None and d.is_finite() and (d.is_zero() or abs(d.adjusted()) <= EXACT_EXPONENT):
                return fractions.Fraction(d)
        except (decimal.DecimalException, ValueError, OverflowError): pass
        f = said_value(v)
        return fractions.Fraction(f) if math.isfinite(f) else f
    if isinstance(v, float): return fractions.Fraction(decimal.Decimal(repr(v))) if math.isfinite(v) else v
    return fractions.Fraction(v)


def spent_exactly(attempts, bounds, room=False):
    """What the run has spent, at the most, as an exact number (a Fraction), or infinite: each attempt at its cost when
    it is known (known_cost), and at the most its call could cost (call_most, bounds, one for each attempt, in order)
    when it is not, never at zero, nor below the cost the reply itself said as usage kept it (cost_seen: the last cost
    a usage gave that usage could read, read as said_value reads a number), which may be more than that bound when the
    cost is unknown because it does not hold against the tokens (#5629 achado of GPT-6.1 Terra). Each cost said is
    counted as the exact number it was written as (said_exactly), each bound as the exact value of its float, and they
    are added exactly, so a sum of large costs said as whole numbers never raises (#5634 A2, N2 and N3 of GPT-6.1 Terra
    and Gemini 4 Neon), the spending is never rounded down (#5634 N5 of GPT-6.1 Terra), and costs said as decimals sum
    to their decimal sum, never above it (#5640 A1 of GPT-6.1 Terra). With room, as the stop counts the spending
    (RunCheck), an attempt counted at its bound counts it BOUND_ROOM above its float, as the stop let that call through
    (fits), so the float's rounding of an earlier bound never lets a later call through that the exact costs would not
    fit (#5652 A6 of GPT-6.1 Terra). An attempt with no bound, or a bound with no attempt, is a mistake of the run,
    refused."""
    if len(bounds) != len(attempts): raise ValueError(f"{len(attempts)} attempts and {len(bounds)} bounds")
    def term(a, bound):
        if a["cost"] is not None: return said_exactly(a["cost"])
        bound = exact_bound(bound)
        if room and isinstance(bound, fractions.Fraction): bound *= 1 + BOUND_ROOM
        return bound if said_value(a.get("cost_seen")) is None else max(bound, said_exactly(a.get("cost_seen")))
    terms = [term(a, b) for a, b in zip(attempts, bounds)]
    if any(isinstance(t, float) and math.isnan(t) for t in terms): return math.nan
    if math.inf in terms: return math.inf
    if -math.inf in terms: return -math.inf
    return sum(terms, fractions.Fraction(0))


# how far above its float each bound is taken when the stop checks it (fits), as a share of the bound: far more than the
# relative rounding of the few float operations of call_most, and of a price read from its decimal text; as a share, it
# is less than a cent only on a bound below 2**40 cents, about US$11 billion, and a call whose exact bound fits the cap
# by less than this room is refused (#5652 N6 of GPT-6.1 Terra)
BOUND_ROOM = fractions.Fraction(1, 2**40)


def fits(spending, budget, *bounds):
    """Whether calls of these bounds (call_most) still fit the cost cap, budget, after spending: only a finite spending
    (spent_exactly gives every finite sum as a Fraction) and finite bounds, added exactly, never above budget. A
    spending that is not a finite number, infinite either way or NaN, or a bound that is not finite, never fits, and
    nothing is added then, so a huge Fraction never meets an infinite float (#5652 N1 and N2 of Gemini 4 Neon). The
    bounds count BOUND_ROOM above their floats. With no bound, whether the spending is a finite number within the cap."""
    if not isinstance(spending, fractions.Fraction) or not all(math.isfinite(b) for b in bounds): return False
    # each bound a little above its float, so the float's rounding of call_most's sums and products, and of the prices
    # read from their decimal text, never lets a call through that its exact cost would not fit (#5652 N1 of GPT-6.1 Terra)
    return spending + sum((fractions.Fraction(b) for b in bounds), fractions.Fraction(0)) * (1 + BOUND_ROOM) <= budget


def exact_bound(bound):
    """A call's bound (call_most), a float, as its exact value (a Fraction), or as it is when it is not finite."""
    return fractions.Fraction(bound) if math.isfinite(bound) else bound


def spent(attempts, bounds):
    """What the run has spent, at the most (spent_exactly), as a float never below it (at_least)."""
    return at_least(spent_exactly(attempts, bounds))


NOTICE_SHARE = 0.85   # the share of the cost cap past which the run sends the limit notice (RA (c))


class RunCheck:
    """The run's point of check (RA (c)), given to call_model as next_body and asked before every attempt, the first
    included: it checks the caps of the run and gives the body to send. A run makes one RunCheck, with its cost cap
    (budget, dollars), its turn cap (max_turns: calls of the model, a new attempt of the same
    call, after a failure or an empty reply, included, since RA (c) checks the number of the call before each call,
    #5620 A2), the model's dearest prices
    (prices_of) and build, the run's own maker of a body: build(notice, tools) gives the request, a dict, with the limit
    notice in it when notice is true and with no tools when tools is false. The request is made into JSON as open_reply
    sends it (json_body), read and bounded as those bytes, and given to call_model as the object read back from them,
    so the bytes sent are exactly the bytes bounded (#5620 A1). Before each turn the run calls start_turn, with the reasoning
    it sends back that the body's bytes do not hold (carried_most).

    Before each attempt it checks every attempt so far against its call's max_tokens (over_cap: Overran stops the run)
    and sums what the run has spent (spent), each attempt at its known cost or, when that is unknown, at its call's bound
    or at the cost its reply said, whichever is more (#5629), never at zero. The
    limit notice goes from the attempt at which the spending has passed NOTICE_SHARE of budget, or at which the call with
    no notice, at its worst, would leave no room within the cap for the call with the notice as it would go now (the
    spending read as the stop reads it, with the room; a body with the notice past MAX_CALL_BYTES cannot be sent, so no
    room is kept for it), or from the last call the turn
    cap allows, and stays in every body after it. After the notice, one turn more may come,
    with no tools: for a reply to the notice that still calls a tool. A call with the notice is never tried again: when
    it fails or its reply is empty, the next body is refused (Stopped), so after the notice at most two calls are sent,
    the call with it and the one turn more (RA (c), #5621 N1 of GPT-6.1 Terra); the attempts are checked against max_tokens
    first, so one that passed it still stops the run as Overran (#5621 A6). The cost cap is a stop too: a call's cost is known only after it, so a call whose bound, with what was spent, passes the cap is
    never sent (Stopped), the call with the notice and the turn more with no tools included, nor is any call when what
    was spent is not a finite number (infinite either way, or NaN), or when a bound is not finite (fits); so the run never spends past its cost cap while the provider bills at the prices published, for no more output tokens than max_tokens and no more input tokens than call_most counts (#5652 N2 of GPT-6.1 Terra), and bills the cost its reply says when the run takes that cost as known (known_cost: the run counts it, not the prices, #5654 A1 of GPT-6.1 Terra), and past_cap says when a
    reply's cost took it past. The turn cap stays the notice's trigger, which
    the turn more with no tools can pass; the key's own limit, set by the owner, still holds above all (RA (c)). It bounds each call before it is sent
    (call_most, at the dearest prices) and keeps the bounds, one for each attempt, in order; the body is read by
    text_body, so a body that asks for what the bound does not count is refused before anything is sent, and nothing of
    it is kept, nor the notice it would have carried (#5620 A5). After a turn,
    the run calls check, which checks the turn's last attempt too and gives what the run has spent, a body given with
    no attempt after it counted at its call's bound."""

    def __init__(self, budget, max_turns, dearest, build):
        if not (type(budget) in (int, float) and math.isfinite(budget) and budget > 0): raise ValueError("budget is a number of dollars above zero")
        if not (type(max_turns) is int and max_turns > 0): raise ValueError("max_turns is a number of turns above zero")
        self.budget, self.max_turns, self.dearest, self.build = budget, max_turns, dearest, build
        self.bounds, self.caps = [], []   # for each attempt, in order: its call's bound and its max_tokens
        self.turn, self.carried, self.tools = 0, 0, True
        self.noticed = False   # whether a body with the limit notice was given in this turn
        self.notice = None   # why the limit notice went: "cost" or "turns"; None before it
        self.capped = False   # whether the cost cap stopped a call: the run is then cut by it (RA (c), #5729 achado 2 of GPT-6.1 Terra)

    def start_turn(self, carried, tools=True):
        """A new turn, with the reasoning it sends back that the body's bytes do not hold (carried, a count of tokens). After
        the limit notice, only one turn more, with no tools."""
        if not whole_count(carried): raise ValueError("carried is a count of tokens")
        if self.notice is not None and (tools or not self.tools):
            raise ValueError("after the limit notice only one turn more may come, with no tools")
        self.turn += 1
        self.carried, self.tools, self.noticed = carried, tools, False

    def check(self, attempts, exactly=False, room=False):
        """What the run has spent at the most (spent), once every attempt is checked against its call's max_tokens. A
        body given with no attempt after it (the turn stopped, by an interruption, between the body and the attempt's
        entry in the record, which call_model makes before anything is sent) is counted at its call's bound, never at
        zero; any other mismatch between the attempts and the bodies given is refused. With exactly, the spending is the
        exact number (spent_exactly), which the limit notice is checked against (#5640 A1 of GPT-6.1 Terra), and with no
        exactly, the least float at or above it (at_least, as spent gives it). With room, exactly or not, each attempt
        counted at its bound counts it BOUND_ROOM above its float, as the stop let that call through (#5654 A4 of Gemini
        4 Neon); the stop, and the check of room for the call with the limit notice before it, read the spending with
        the room, while the notice's trigger at NOTICE_SHARE of the cap and past_cap read it with no room, so the room
        never sends the notice by that share nor says the cap was passed when it was not (#5652 A6, N7 and N8 of GPT-6.1
        Terra; #5659 A2 and A3 of GPT-6.1 Terra and Gemini 4 Neon)."""
        given = len(self.bounds)
        if len(attempts) not in (given, given - 1): raise ValueError(f"{len(attempts)} attempts and {given} bounds")
        for a, cap in zip(attempts, self.caps): over_cap(a["output"], a["reasoning"], cap)
        done = list(attempts) + [{"cost": None}] * (given - len(attempts))
        # the room counts with exactly or not, so it is never asked for and then left out (#5654 A4 of Gemini 4 Neon)
        spending = spent_exactly(done, self.bounds, room=room)
        return spending if exactly else at_least(spending)

    def past_cap(self, attempts):
        """Whether what the run has spent (check, exactly) is past its cost cap, or not a finite number. The stop keeps
        every call within the cap while the provider bills at the prices published, for no more output tokens than
        max_tokens and no more input tokens than call_most counts, and bills the cost its reply says when the run takes
        that cost as known; a reply whose cost is above the most
        its call could cost there can take the spending past it, and this says so for the run's record, also after its
        last call; the stop sends no call after it (#5652 N3 of GPT-6.1 Terra)."""
        return not fits(self.check(attempts, exactly=True), said_exactly(self.budget))

    def bounded(self, notice):
        """The body this turn would send, with the limit notice when notice: its max_tokens, the most it can cost
        (call_most) and the body as JSON text, made as open_reply sends it (json_body), so the bound is of exactly the
        bytes sent (#5620 A1); a body that asks for what the bound does not count is refused (text_body)."""
        sent = json_body(self.build(notice, self.tools), call_end(None)).decode("ascii")
        return text_body(sent), call_most(sent, self.carried, self.dearest), sent

    def __call__(self, attempts):
        if self.turn < 1: raise ValueError("no turn was started")
        if len(attempts) != len(self.bounds): raise ValueError(f"{len(attempts)} attempts and {len(self.bounds)} bounds")
        # every attempt is checked first, so one that passed max_tokens stops the run as Overran (#5621 A6)
        spending = self.check(attempts, exactly=True)
        # after the call with the limit notice, no new attempt of it: a failed or empty one ends the turn (#5621 N1)
        if self.noticed: raise Stopped("after the limit notice, a call is not tried again (RA (c))")
        notice = self.notice
        if notice is None:
            # exactly: the spending, the share and the cap as the numbers they were written as, so a spending at 85%
            # of the cap exactly sends no notice (#5640 A1 of GPT-6.1 Terra)
            if spending > said_exactly(NOTICE_SHARE) * said_exactly(self.budget): notice = "cost"
            # the call about to be sent is call number len(self.bounds) + 1, new attempts included (RA (c), #5620 A2)
            elif len(self.bounds) + 1 >= self.max_turns: notice = "turns"
        cap, bound, sent = self.bounded(notice is not None)
        # the spending as the stop reads it: each attempt counted at its bound with the room the stop let that call
        # through with (#5652 A6 of GPT-6.1 Terra)
        spending, budget = self.check(attempts, exactly=True, room=True), said_exactly(self.budget)
        # a call with no notice goes only when, after it at its worst, the call with the notice, as it would go now, still
        # fits the cap as the stop will read it then; otherwise this call carries the notice. The body with the notice is
        # made once, and the room is checked against that body's own bound, which is the body sent when it goes (#5656
        # A10 of GPT-6.1 Terra). This comes before the stop, so the stop reads the call that would go: the call with the
        # notice goes when it fits, a smaller max_tokens of its own included (#5656 A1 and A3 of GPT-6.1 Terra and Gemini
        # 4 Neon). A body with the notice past MAX_CALL_BYTES (TooLarge) cannot be sent: no room is kept for it, and the
        # call with no notice goes when it fits (#5652 A7 of GPT-6.1 Terra); when the notice is due by NOTICE_SHARE or
        # by the turn cap, a body with it past that size is refused as too large, before the stop (#5658). A spending
        # that is not a finite number skips this check, so no body with the notice is made for it, and the stop ends the
        # run (fits); a body with the notice already due is made above, as for any spending (#5659 A4 of Gemini 4 Neon)
        if notice is None and isinstance(spending, fractions.Fraction):
            try: noticed = self.bounded(True)
            except TooLarge: noticed = None
            if noticed is not None and not fits(spending, budget, bound, noticed[1]):
                notice = "cost"
                cap, bound, sent = noticed
        # the cap is a stop: a call whose worst cost does not fit what is left of it is never sent, nor is any call
        # when what was spent is not a finite number
        if not fits(spending, budget, bound):
            self.capped = True
            raise Stopped(f"the call's worst cost, US${bound:.6f}, does not fit what is left of the cost cap of US${self.budget} (RA (c))")
        # nothing is kept of a body refused before this point, the notice included (#5620 A5)
        self.notice, self.noticed = notice, notice is not None
        self.bounds.append(bound); self.caps.append(cap)
        return json.loads(sent)


# The limit notice of a run (RA (c)), read from its file.
NOTICE_BLOCKS = ("REVISÃO COMPLETA", "CONFERÊNCIA")   # the blocks of docs/outside-review-api-limit-notices.md, in order


def blank_text(text):
    """Whether text is only blank lines: empty lines and lines of spaces and tabs only. Any other white space, as a
    carriage return or a no-break space, is text (#5691 A8)."""
    return text.strip(" \t\n") == ""


def notice_edges(lines):
    """The index of the first line of lines (a sequence of lines, with at least one that is not blank) that is not
    blank, and the index just after the last one. It reads the lines only by their indexes, from each end, and stops at
    the first line that is not blank, so it makes at most one read more than there are lines: the time is linear in
    the lines (#5691 A7 of GPT-6.1 Terra: a line taken from the front of the list each time made it quadratic)."""
    start, end = 0, len(lines)
    while blank_text(lines[start]): start += 1
    while blank_text(lines[end - 1]): end -= 1
    return start, end


def limit_notice(doc, conference):
    """The limit notice of a complete review (conference False) or of a conference (conference True), from the text of
    docs/outside-review-api-limit-notices.md (doc): the text of its block, after the block's own header line, without
    the blank lines before and after it, and every other line as it is (#5691 A1 of GPT-6.1 Terra: the first line lost
    its leading spaces), with blank_text and notice_edges. A header is a line "===== NAME =====", whole, ended by a
    line feed only. A doc that is not a text, or whose headers are not the two of NOTICE_BLOCKS, once each and in that
    order, with nothing but blank lines before the first, or with either block of blank lines only, is refused
    (RequestError), whichever notice is asked for; so is a conference that is not True or False."""
    need(isinstance(doc, str), "the limit notices are a text")
    need(type(conference) is bool, "conference is True or False")
    parts = re.split(r"(?m)^===== (.+) =====$(?=\n)", doc)   # a last line with no line feed is text (#5693 A1)
    need(blank_text(parts[0]) and tuple(parts[1::2]) == NOTICE_BLOCKS, "the limit notices are not the two blocks, in order")
    need(not blank_text(parts[2]) and not blank_text(parts[4]), "a limit notice is empty")
    lines = parts[4 if conference else 2].split("\n")
    start, end = notice_edges(lines)   # the block is not blank, so a line is left
    return "\n".join(lines[start:end])


# One review's turns (RA (c)): the read tools, the limit notice and the answer asked for again.
# What a complete review's reply out of form gets: it asks for the whole answer again, never for its end alone, so an
# answer whose closing lines were wrong is not followed by those lines alone, without its findings (#5697 A1 of
# GPT-6.1 Terra). The program measured used it only for a reply with no VEREDITO line, and said "Continue".
NUDGE = ("Sua resposta não trouxe chamada de ferramenta nem a resposta final no formato pedido. Use as ferramentas ou "
         "envie a resposta final inteira de novo: os itens 1 a 4 e, no fim, as três linhas do fecho (VEREDITO, ACHADOS e "
         "PREEXISTENTES). Só a resposta que você enviar agora será lida.")
MAX_NUDGES = 2   # answers out of form asked for again in one run, at most
ENDS = frozenset({"stop", "tool_calls", "length", None})   # the finish_reason of a reply the provider did not stop (#5716 A2)


def run_turns(first, tools, conference, model, provider, effort, max_tokens, budget, max_turns, dearest, price, notice,
              messages, attempts, first_line=None, call=call_model, kept=None):
    """The turns of one review, from its request (first, the text sent first) to its answer, with the tools of tools
    (a Tools: the read tools over its copies, and run_test when it has a TestRuns) given to the model as tool_decls
    gives them, each call answered by answer_calls. Each body asks for
    model, with the providers of provider (the order and no fallback that call_most needs), effort and max_tokens. The
    run's point of check is a RunCheck with its cost cap (budget), its turn cap (max_turns) and the model's dearest
    prices (dearest); each turn is one call (call, call_model with its price, given the run's point of check as its
    next_body and attempts itself), and attempts, given empty, gets each attempt as call_model records it. messages,
    given empty, gets the conversation: the request, each reply with its tool calls, its reasoning blocks (sent back,
    as the providers ask for a conversation with tool calls) and its text, and each tool's result. A reply that is not
    sent back (the answer, or one that passed its call's max_tokens) is put in messages with its text and its reasoning
    blocks. Each tool call goes back with its own id, so each result answers exactly one call. A reply call_model read
    never repeats an id (parse_stream puts a piece with an id seen before into that call, and refuses one under another
    index); a call whose id the reply left empty is given one of its own (call_<turn>_<index>_<n>), and so is an id
    repeated by a call other than call_model (#5699 B3 of GPT-6.1 Terra), and an id that an earlier turn of the run
    already gave, by the provider or by run_turns, so each id answers one call in the whole conversation (#5700 achado 3
    of Gemini 4 Neon).

    kept, when given (an empty dict), gets for the record what messages cannot hold: the run's RunCheck (run), once the
    request is in messages and before the first call (#5732 MÉDIO of Gemini 4 Neon), with messages and the limit
    notice's message (noticed), which is in messages once its attempt was recorded, and each reply as call returned it (replies), whole, with its text, its tool calls, its reasoning
    blocks and its reasoning as text (thinking), the calls of a reply that passed its call's max_tokens included, which
    are never answered. A reply is put there by the first instruction after call returns it: an interruption that comes
    after call returned and before that instruction leaves the reply out of kept and out of messages, and its attempt in
    attempts still has, as call_model records it, the call's ID, the cost the reply claims and its tokens, so the call
    can be found on the API's activity page and the run still counts it. kept also gets the kind of each reply (kinds,
    REPLY_KINDS), in the order of the replies, each put in by one instruction once it is known; what the result says of
    the replies (the answers asked for again, the texts said beside a tool call, the cuts, the answer of a run that
    stops) is computed from these two lists (tally), never kept apart, so an interruption at any line counts nothing
    twice or half, and a run an error ended gets its result from them too (error_result).

    What these hold however the run ends, a return, an error that call or a read tool raises, and one interruption
    (KeyboardInterrupt, SystemExit) at any line of run_turns or inside call included: every body that has an attempt in
    attempts is the start of messages, message for message, so messages holds all that was sent (its end may hold a
    reply and results that no call sent back yet); the limit notice is in messages exactly when the call that carries
    it has its attempt in attempts (call_model records the attempt before anything of it is sent, so a body that was
    given and never recorded was never sent), and once only; and kept holds the RunCheck and every reply that call
    returned, but, as said above, the last one when the interruption came right after it was returned. An empty reply,
    which call_model tries again and never returns, is not kept: its attempt is in attempts (#5699 N3 of GPT-6.1 Terra).

    After each turn the run calls RunCheck.check, which checks that turn's attempts, the last one included, against
    its call's max_tokens: one that passed it stops the run (Overran) before its tool calls are answered, and a run
    that call_model stopped (Stopped) after such an attempt is told as Overran, as RunCheck tells it before an attempt
    (#5621 A6).

    The limit notice (notice, limit_notice) goes in the body at the call RunCheck says it is due, after the conversation
    so far, and stays in that place in every body after it: once the call with it has answered, it is put into messages.
    A reply that ended for length gets CUT for each of its tool calls, none of which is run, since its calls may not be
    all it meant to send (#5713 achado 1 of GPT-6.1 Terra); once the limit notice went, REFUSED comes first, so such a
    reply to the notice gets REFUSED, as below (#5713 N2 of GPT-6.1 Terra). A reply to the notice that still calls a tool gets REFUSED for each call, and one turn more is sent, with the same tools and
    tool_choice "none", so the conversation's start stays the same for the provider's cache; that turn's text is the
    answer, whatever it holds. A reply with no tool call before the notice is the answer when it is in the asked form: a
    conference's (conf_check, its first line first_line) or a complete review's, its three closing lines (full_check,
    its form ok); otherwise, unless it ended for length (asked again, it would end the same), it is asked for again, at
    most MAX_NUDGES times in a run: a conference with again, which says what is wrong, and a complete review with NUDGE.
    The reply then asked for is a turn like any other, so the caps count it. Each result is wrapped (answer_calls) for a
    model of Google, whose route passes on only the first JSON object of a tool result's text.

    The reasoning a reply sends back that the body's bytes may not hold is counted for every turn after it
    (carried_most, summed over the replies whose reasoning goes back: one with tool calls, and one asked for again).
    Returns the answer, how the run ended ("natural", "cost" or "turns" when the limit notice went for that reason,
    "tokens" when the answer's reply ended for length, or "stopped" when RunCheck or call_model stopped it, Stopped or
    Overran, whose text is then the reason, told), that reason or None, how many answers were asked for again, why the
    notice went (RunCheck.notice) and the run's RunCheck (run), whose bounds and caps, one for each attempt, check and
    past_cap give the record what the run spent at the most and whether it passed its cost cap, as a dict. However the
    run ends, the result also gives the text of each reply asked for again (asked), out of form, in order, so no text the
    reviewer wrote as its answer is left out of what the record shows (#5697 A2 of GPT-6.1 Terra), and the text of each
    reply that also called a tool, when that text is not blank (said), in order, so a finding written beside a tool call,
    after the limit notice too, is never left out either (#5713 achado 2 of GPT-6.1 Terra), but for the reply that ends
    the run, whose text is the answer, tool calls or not (#5713 N3 of GPT-6.1 Terra); and how many replies with tool
    calls ended for length (cuts), however the run ends: each whose calls got CUT or REFUSED, the reply that ends the
    run (whose calls are never answered) and the reply that stops it as Overran, none of whose calls was run, so the
    record can say that the run was cut there, though it may have gone on (#5713 achado 1 and A6 of GPT-6.1 Terra); in
    a run stopped, the
    answer is the text of the last reply asked for again or, after it, of the reply that passed its call's max_tokens
    or that the provider stopped, when that text is not blank, or "" when there is none (#5698 A2 of GPT-6.1 Terra, N2
    and N3 of Gemini 4 Neon), and "" when the API refused the call (Refused), whose run RA (c) says ends with no answer;
    the text of each reply asked for again is still in asked (#5716 A3 of GPT-6.1 Terra). A reply the provider stopped
    (its finish_reason not in ENDS: content_filter, error) is neither an answer that ends the run on its own nor one
    asked for again, which would only be stopped the same way: it stops the run, its tool calls not answered (#5716 A2
    of GPT-6.1 Terra). Any other error leaves run_turns as it was raised, and the caller
    that gave kept has the RunCheck there."""
    # plain types only, refused before any call: run_record reads a run's lists and request as they are stored, so a
    # subclass (which may keep its items elsewhere, or answer otherwise each time it is read) would make a run whose
    # calls its record cannot show (#5800 A1 and A2 of GPT-6.1 Terra)
    need(type(first) is str, "first is the request, a text")
    need(type(messages) is list and type(attempts) is list, "messages and attempts are lists")
    need(not messages and not attempts, "a run starts with no messages and no attempts")
    need(kept is None or (type(kept) is dict and not kept), "kept, when given, is an empty dict")
    if conference: need(isinstance(first_line, str) and first_line != "", "a conference needs the first line it asks for")
    decls, wrap = tool_decls(conference, tools.trees, tools.tests is not None), model.startswith("google/")
    noticed = {"role": "user", "content": notice}
    carrier = []   # how many attempts there were when the first body with the notice was given: its attempt's index

    def in_messages(): return any(m is noticed for m in messages)

    def build(with_notice, use_tools):
        body = {"model": model, "provider": provider, "stream": True, "usage": {"include": True}, "reasoning": {"effort": effort},
                "max_tokens": max_tokens, "tools": decls,
                "messages": messages + ([noticed] if with_notice and not in_messages() else [])}
        if not use_tools: body["tool_choice"] = "none"
        return body

    run = RunCheck(budget, max_turns, dearest, build)

    def next_body(given):
        """The run's point of check as call gets it: RunCheck's body, and, for the first body with the limit notice,
        the index its attempt will have in attempts."""
        if given is not attempts: raise ValueError("call gives next_body the run's own attempts")
        body = run(given)
        if run.noticed and not carrier: carrier.append(len(given))
        return body

    def place():
        """Puts the limit notice into messages once the call that carries it has its attempt in attempts, and once
        only; asked after every call and on every way out of the run."""
        if carrier and len(attempts) > carrier[0] and not in_messages(): messages.append(noticed)

    replies = []   # each reply with text or a tool call, as call read it
    given = set()   # every tool call's id the run has given, in all its turns
    kinds = []   # the kind of each reply of replies, in order, each put in by one instruction once it is known (REPLY_KINDS)
    messages.append({"role": "user", "content": first})   # before kept names the run as started (#5732 MÉDIO of Gemini 4 Neon)
    if kept is not None: kept.update(run=run, replies=replies, kinds=kinds, messages=messages, noticed=noticed)
    carried, use_tools = 0, True

    def reply_of(r, content):
        """A reply as it goes into messages: content and, when the reply sent any, its reasoning blocks."""
        return {"role": "assistant", "content": content, **({"reasoning_details": r["reasoning"]} if r["reasoning"] else {})}

    def ended(r, how):
        messages.append(reply_of(r, r["text"]))
        kinds.append("answer")   # the reply that ends the run, its calls never answered, counted in cuts (#5713 A6)
        nudges, asked, said, cuts, _ = tally(replies, kinds)
        return {"answer": r["text"], "ended": "tokens" if r["finish"] == "length" else how, "why": None,
                "nudges": nudges, "asked": asked, "said": said, "cuts": cuts, "notice": run.notice, "run": run}

    try:
        while True:
            run.start_turn(carried, use_tools)
            r = call(next_body, attempts, price)
            replies.append(r)   # the first instruction after call returns it
            place()
            try: run.check(attempts)
            except Overran:
                messages.append(reply_of(r, r["text"]))
                kinds.append("stop")   # its calls are never answered (#5713 A6); its text the answer (#5698 A2, N2 of Gemini 4 Neon)
                raise
            if r["finish"] not in ENDS:   # the provider stopped the reply: no end of its own, nor asked again (#5716 A2)
                messages.append(reply_of(r, r["text"]))
                kinds.append("stop")
                raise Stopped(safe_text(f"the provider stopped the reply (finish_reason {r['finish']})"))
            if run.notice is not None and not (use_tools and r["calls"]): return ended(r, run.notice)
            if not r["calls"]:
                form = conf_check(r["text"], first_line)[0] if conference else full_check(r["text"])[0]
                if form == "ok" or r["finish"] == "length" or kinds.count("asked") >= MAX_NUDGES: return ended(r, "natural")
                kinds.append("asked")
                messages.append(reply_of(r, r["text"]))
                messages.append({"role": "user", "content": again(form, first_line) if conference else NUDGE})
                if r["reasoning"]: carried += carried_most(r, max_tokens, price)   # its reasoning goes back too
                continue
            ids = []
            for i, c in enumerate(r["calls"]):
                k, n = c["id"], 0
                while not k or k in given: n += 1; k = f"call_{run.turn}_{i}_{n}"
                given.add(k)   # a set, so a reply with many calls takes no time in proportion to their square (#5716 A4)
                ids.append(k)
            kinds.append("call")
            messages.append({**reply_of(r, r["text"] or None),
                             "tool_calls": [{"id": k, "type": "function", "function": {"name": c["name"], "arguments": c["args"]}}
                                            for k, c in zip(ids, r["calls"])]})
            results = answer_calls(tools, [(c["name"], c["args"]) for c in r["calls"]], wrap=wrap, refuse=run.notice is not None,
                                    cut=r["finish"] == "length")
            messages.extend({"role": "tool", "tool_call_id": k, "content": out} for k, out in zip(ids, results))
            if r["reasoning"]: carried += carried_most(r, max_tokens, price)
            use_tools = run.notice is None
    except (Stopped, Overran) as e:
        stop = e
        if isinstance(e, Stopped):
            try: run.check(attempts)
            except Overran as over: stop = over
        nudges, asked, said, cuts, stop_answer = tally(replies, kinds)
        return {"answer": "" if isinstance(e, Refused) else stop_answer, "ended": "stopped", "why": safe_text(told(stop)), "nudges": nudges,
                "asked": asked, "said": said, "cuts": cuts, "notice": run.notice, "run": run}
    finally:
        # the notice of a call that was recorded and then failed, whatever the error; an interruption that arrives
        # while this puts it in does not leave it out: it is put in, and the interruption goes on
        try: place()
        except BaseException:
            place(); raise

RESULT_KEYS = {"answer", "ended", "why", "nudges", "asked", "said", "cuts", "notice", "run"}   # what run_turns returns
ENDINGS = ("natural", "cost", "turns", "tokens", "stopped")   # how run_turns says a run ended
REPLY_KINDS = ("asked", "call", "answer", "stop")   # the kinds of a reply that run_turns puts in kept["kinds"]


def tally(replies, kinds):
    """What the result of a run says of its replies, read from them (replies) and their kinds (kinds, one for each of the
    first replies, as run_turns puts them in, REPLY_KINDS): how many answers were asked for again (nudges) and the text of
    each (asked), in order; the text of each reply that also called a tool ("call"), when not blank (said); how many
    replies with tool calls ended for length (cuts), each of whose calls got CUT or REFUSED ("call"), the one that ends
    the run ("answer") and the one that stops it ("stop"); and the answer of a run that stops: the text of the last
    reply asked for again or, after it, of the reply that stops or ends the run, when that text is not blank, or "" when
    there is none (an error after the reply that ends the run was put in leaves its text the answer: #5732 ALTO of
    Gemini 4 Neon and MÉDIO of GPT-6.1 Terra). Each kind is put in by one instruction, so however a run ends, an interruption included, nothing is
    counted twice or half (#5729 N5 of GPT-6.1 Terra, N3 of Gemini 4 Neon), and a reply whose kind is not in yet is
    left to who reads them (error_result)."""
    asked, said, cuts, stop_answer = [], [], 0, ""
    for r, kind in zip(replies, kinds):
        if r["calls"] and r["finish"] == "length": cuts += 1
        if kind == "asked": asked.append(r["text"]); stop_answer = r["text"]
        elif kind == "call" and r["text"].strip(): said.append(r["text"])
        elif kind in ("stop", "answer") and r["text"].strip(): stop_answer = r["text"]   # #5732 ALTO of Gemini 4 Neon
    return len(asked), asked, said, cuts, stop_answer


def error_result(kept, error):
    """The result of a run that run_turns left with an error (error, what it raised) instead of a result, as run_record
    reads it, so that run gets its record too, as RA (c) asks of every run (#5729 achado 1 of GPT-6.1 Terra): ended as
    stopped, why the error, the run's RunCheck from kept and, from its replies and their kinds (tally), the answers
    asked for again, the texts said beside a tool call, the cuts and, as the answer, the one a stop would have. A reply
    that arrived (the last in kept's replies) and has no kind yet is taken in as the reply that stops a run is: its
    text, when not blank, is the answer, and it counts in cuts when it called a tool and ended for length, so no text
    the reviewer wrote is left out (#5729 A1 of GPT-6.1 Terra); when the last reply called no tool and ended for
    length, a cut that no count holds, why says so, before the error's text (#5732 LEVE of GPT-6.1 Terra, N2 of Gemini 4
    Neon). The notice is the run's only when its message is in the run's messages, put there once the attempt that
    carries it was recorded (#5732 LEVE of GPT-6.1 Terra), and run_record reads it from the result. A kept with no RunCheck, no replies or no kinds is of a
    run that never started, which sent nothing, and one whose replies or kinds are not what run_turns leaves (more than
    one reply with no kind, a kind not in REPLY_KINDS, a reply after the one that ends or stops the run) is not of a run:
    both refused (#5729 N2 of Gemini 4 Neon). messages is checked to be a list by its type, as run_turns takes it, of
    which only the identity of each item is read (#5804 A2 of GPT-6.1 Terra); replies and kinds are as run_turns makes
    them. Its RunCheck is checked by its type, as run_record checks it, so a result this gives is one run_record can
    record (#5804 N4 of GPT-6.1 Terra)."""
    need(type(kept) is dict and type(kept.get("run")) is RunCheck and type(kept.get("replies")) is list
         and type(kept.get("kinds")) is list and type(kept.get("messages")) is list
         and type(kept.get("noticed")) is dict,
         "kept is what run_turns left of a run that started")
    replies, kinds = kept["replies"], kept["kinds"]
    need(len(kinds) <= len(replies) <= len(kinds) + 1 and all(k in REPLY_KINDS for k in kinds)
         and all(k in ("asked", "call") for k in kinds[:-1])
         and (len(replies) == len(kinds) or not kinds or kinds[-1] in ("asked", "call"))
         and all(type(r) is dict and type(r.get("text")) is str and type(r.get("calls")) is list and "finish" in r
                 for r in replies), "kept is what run_turns left of a run that started")
    need(isinstance(error, BaseException), "error is what run_turns raised")
    run = kept["run"]
    nudges, asked, said, cuts, answer = tally(replies, kinds + ["stop"] * (len(replies) - len(kinds)))
    # the last reply, with no tool call, cut for length: its cut is in no count (#5732 LEVE of GPT-6.1 Terra)
    last = replies[-1] if replies else None
    # before the error's text, so a cell that cuts a long reason never leaves it out (#5732 N2 of Gemini 4 Neon)
    cut = " after its last reply ended for length" if last and not last["calls"] and last["finish"] == "length" else ""
    # the notice was sent only when the attempt that carries it was recorded: then it is in messages (#5732 LEVE of GPT-6.1 Terra)
    sent = any(m is kept["noticed"] for m in kept["messages"])
    return {"answer": answer, "ended": "stopped", "why": safe_text("the run ended with an error" + cut + ": " + told(error, 500)),
            "nudges": nudges, "asked": asked, "said": said, "cuts": cuts, "notice": run.notice if sent else None, "run": run}


def unstarted_result(begun, error):
    """The result of a run that run_turns left with an error (error, what it raised) before it made its point of
    check, so before any call was sent, as run_record reads it, so that run can get its record too, as RA (c) asks of
    every run (#5733, A4 of GPT-6.1 Terra in #5732; review_full and main use it, #5812 A2): ended as stopped, why the
    error, with no answer, no reply and no notice, and, as its point of check, begun, a RunCheck with
    the run's caps and prices at which no call was given, so its record says no request was given to a call, no
    attempt and a cost of zero, known."""
    # by their type, not isinstance, so an object that only says it is one, or a RunCheck of another kind, is refused
    # (#5800 A4 of Gemini 4 Neon)
    need(type(begun) is RunCheck and not begun.bounds and begun.notice is None and not begun.capped,
         "begun is a point of check at which no call was given")
    need(issubclass(type(error), BaseException), "error is what run_turns raised")
    return {"answer": "", "ended": "stopped", "nudges": 0, "asked": [], "said": [], "cuts": 0, "notice": None,
            "why": safe_text("the run ended with an error before its first call, so nothing was sent: "
                             + told(error, 500)),
            "run": begun}


with open(__file__, "rb") as _program:   # this file as it was when the module was loaded, for the record (RA (c))
    PROGRAM_SHA256 = hashlib.sha256(_program.read()).hexdigest()


def run_record(result, messages, attempts, pr, head, base, model, conference, tests=None):
    """The record of one run (RA (c)), as a dict, read from what run_turns gave and left: its result, the conversation
    (messages, whose first message is the request sent, empty only for a run that gave no call, as unstarted_result's;
    #5733) and the attempts (attempts), with the PR (pr), the head and the base reviewed (full IDs) and the model asked
    for (model); messages and attempts are lists, as run_turns takes them, and a subclass is refused before it is read
    (#5799 A2 and A5 to A10; #5800 A1 of GPT-6.1 Terra), and each attempt is a dict or a subclass of dict, as the call
    records it, read through its own item, as RunCheck reads it (#5800 N2 and N4 of GPT-6.1 Terra): an attempt that
    reads the same each time is recorded with the cost the run's point of check counted; one that reads otherwise each
    time may not be, since the record reads it after the run (issue #5806). It holds the PR, head, base and model;
    the models and the
    providers that served the attempts, each once, in the order they first served (served, providers), with whether a
    reply named more providers than the two its attempt keeps (providers_past, meta) and whether one kept is cut
    (providers_cut, meta); the SHA-256 of
    the request given to the calls (None when no call started; a call's attempt is recorded before the call goes out,
    so one interrupted may or may not have reached the API, which this program cannot tell, and its attempt then says
    so, its cost counted as any cost not known, below; #5729 achado 3 and A4 of GPT-6.1 Terra), of this program's file as it was when the module was loaded and of the answer (None when the run
    brought no answer, a blank one included, and no_answer then says why; #5729 achado 2 of Gemini 4 Neon); the id each attempt's call got in the API, in order, an attempt with none left out, and how many attempts
    there were; what the run spent at the most (cost, a float never below it, and cost_exact, the exact number: each
    attempt at its cost when known and, when not, at the larger of its call's bound and the cost the reply itself said
    (cost_seen), never at zero, as spent_exactly counts it (#5729 achado 4 of GPT-6.1 Terra), but with no attempt checked against its max_tokens, so a run that Overran gets
    its record too), whether every cost was known (cost_known), whether the spending passed the cost cap (past_cap), whether
    the known costs alone passed it (past_cap_sure: only then did the run surely pass it; issue #5785), the
    attempts whose cost passed the most their call could cost, the known cost or, when it is not known, the cost the
    reply said (over_bound: each with its number, from 1, its id in the API or None, its cost as the reply said it,
    and whether that cost is known (spent_exactly counts a cost not known at the larger of the two; #5729 achado 1 of
    Gemini 4 Neon), the bound the run counted it against before sending it, and the two exact numbers compared, as text, the cost as said_exactly reads it and the bound as exact_bound does, so the
    comparison can be made again from what is published; #5728 A2 of GPT-6.1 Terra) and the run's caps (budget,
    max_turns); the attempts, by their number from 1, whose cost is not known and whose reply said more output or
    reasoning tokens than their call's max_tokens (cost_overran): the bound their cost is counted at is then no bound,
    so record_comments says the cost has no known maximum (#5751 A1 of GPT-6.1 Terra, issue #5752);
    how the run ended, why, why the limit notice went and how many answers were asked for again, with the text of each
    and its SHA-256 (asked), the text of each reply that also called a tool, with its SHA-256 (said, #5713 A2), and how
    many replies with tool calls ended for length (cuts, as run_turns counts them, #5713 A1 and A6);
    whether it is a conference (True or False), the form of the answer (conf_check, with the first line DC (g) asks of a
    conference of this PR and head, first_line(pr, head), or full_check, by conference; #5728 A8 and A9 of Gemini 4
    Neon) and its verdict; the answer itself, as the reviewer wrote it (answer, None when the run brought none), which a
    later conference is given, and the numbers its closing lines give, by their names (numbers: the four of a conference,
    or the two of a complete review, and None in an answer without its closing lines); and the
    reasons, read from the run alone, why the run does not count as a review or a conference (not_counted, in RA (c)'s
    words): cut by a cap (the limit notice went, the answer ended for length, a reply with tool calls ended for length,
    so its calls were not run, #5713 A1, or the cost cap stopped the next call, #5729 achado 2 of GPT-6.1 Terra), stopped, out of form, or, in a complete
    review, the verdict CONFERIR. An empty list means none of these: whether a CHANGES left something the diff touches
    unchecked, or a conference left its Part B unfinished, is read in the reviewer's text, not here. tests is the
    records of the tests the run ran, in order (TestRuns.records), an empty list when it could run tests and ran none,
    or None for a run that only reads the code; the record keeps them as they are (tests)."""
    # the point of check by its type, so a RunCheck of another kind, whose bounds may read otherwise each time, is
    # refused (#5804 A4 of Gemini 4 Neon)
    need(type(result) is dict and type(result.get("run")) is RunCheck and RESULT_KEYS <= set(result)
         and isinstance(result["answer"], str) and isinstance(result["asked"], list) and isinstance(result["said"], list)
         and all(isinstance(t, str) for t in result["asked"] + result["said"])
         and type(result["cuts"]) is int and result["cuts"] >= 0 and type(result["nudges"]) is int and result["nudges"] >= 0
         and result["ended"] in ENDINGS
         and (isinstance(result["why"], str) if result["ended"] == "stopped" else result["why"] is None)
         and result["notice"] in (None, result["run"].notice),   # the notice sent, or none (#5732 A2 of GPT-6.1 Terra)
         "result is what run_turns returned")   # #5729 achado 3 of Gemini 4 Neon
    need_ids(head, base, pr=pr)
    need(isinstance(model, str) and model, "model is the model asked for")
    # lists, as run_turns takes them, by their type, so a subclass or an object that only says it is a list is refused
    # before it is read, never read through its own methods (#5799 A2 and A5 to A10; #5800 A1 of GPT-6.1 Terra); and
    # the request message as run_turns makes it, read once
    need(type(messages) is list, "messages start with the request sent")
    need(type(attempts) is list, "attempts are as call_model records them")
    first = messages[0] if messages and type(messages[0]) is dict else {}
    role, request = first.get("role"), first.get("content")
    # no message only for a run that gave no call, as unstarted_result's (#5733), with its result as unstarted_result
    # gives it: stopped, with no answer, reply, cut or notice, each of its type, so a text that says it equals any
    # other is refused (#5804 A1 of GPT-6.1 Terra), and its why a text by its type, so one that only says it is a text
    # never writes the record through its own methods (#5804 A10, N6 of Gemini 4 Neon)
    unstarted = {"answer": "", "ended": "stopped", "nudges": 0, "asked": [], "said": [], "cuts": 0, "notice": None}
    shaped = type(result["why"]) is str and all(type(result[k]) is type(v) and result[k] == v
                                                for k, v in unstarted.items())
    # and its point of check one at which no call was given, as unstarted_result takes it: no bound, no notice, not
    # capped (#5810 A1 of Gemini 4 Neon)
    begun = result["run"]
    need(not messages and not attempts and not begun.bounds and begun.notice is None and not begun.capped and shaped
         or type(role) is str and role == "user" and type(request) is str, "messages start with the request sent")
    # each attempt a dict or a subclass of dict, as run_turns takes what its call records (#5729 N2; #5800 N2 of
    # GPT-6.1 Terra), read as RunCheck reads it, through its own item, so the record says the cost the run's point of
    # check counted when the attempt reads the same each time (#5800 N4 of GPT-6.1 Terra; issue #5806); an object that
    # only says it is a dict is refused
    need(all(issubclass(type(a), dict) and "cost" in a for a in attempts), "attempts are as call_model records them")
    need(type(conference) is bool, "conference is True or False")
    need(tests is None or type(tests) is list, "tests is the list of the tests the run ran, or None")
    run, answer = result["run"], result["answer"]
    sha = lambda text: hashlib.sha256(text.encode("utf-8")).hexdigest()
    given = len(run.bounds)
    need(len(attempts) in (given, given - 1), f"{len(attempts)} attempts and {given} bounds")
    done = list(attempts) + [{"cost": None}] * (given - len(attempts))
    spending = spent_exactly(done, run.bounds)
    numbers = None
    if conference:
        (form, counted), verdict = conf_check(answer, first_line(pr, head)), None
        if counted is not None: numbers = dict(zip(("ABERTOS", "INDEFINIDOS", "NOVOS", "FORA"), counted))
    else:
        form, verdict, counted = full_check(answer)
        if counted is not None:   # its closing lines are as asked, and the last one is PREEXISTENTES
            numbers = {"ACHADOS": counted, "PREEXISTENTES": int(lines_of(answer)[-1][len("PREEXISTENTES: "):])}
    if conference and form != "bad": verdict = lines_of(answer)[-5][len("VEREDITO: "):]
    over = []   # each attempt whose cost passed its call's bound: the known cost, or else the one the reply said (#5729 achado 1 of Gemini 4 Neon)
    for n, (a, b) in enumerate(zip(attempts, run.bounds), 1):
        cost, known = (a["cost"], True) if a["cost"] is not None else (a.get("cost_seen"), False)
        if known or said_value(cost) is not None:
            if said_exactly(cost) > exact_bound(b):
                over.append({"attempt": n, "gen": a.get("gen") or None, "cost": cost, "known": known, "bound": b,
                             "cost_exact": str(said_exactly(cost)), "bound_exact": str(exact_bound(b))})
    # each attempt of unknown cost whose reply said more output or reasoning tokens than its call's max_tokens: its
    # provider did not keep to the cap, so the bound its cost is counted at is no bound, and the run's cost has no known
    # maximum (#5751 A1 of GPT-6.1 Terra, issue #5752); a known cost holds against its own tokens, so it stays known
    overran = [n for n, (a, cap) in enumerate(zip(attempts, run.caps), 1) if a["cost"] is None
               and any(said_count(a.get(k)) and a.get(k) > cap for k in ("output", "reasoning"))]
    reasons = []
    if result["notice"] is not None: reasons.append(f"cortada: o aviso de limite foi mandado ({result['notice']})")
    if result["ended"] == "tokens": reasons.append("cortada: a resposta terminou por tamanho")
    if result["cuts"] == 1: reasons.append("cortada: 1 resposta com chamada de ferramenta terminou por tamanho")
    if result["cuts"] > 1: reasons.append(f"cortada: {result['cuts']} respostas com chamada de ferramenta terminaram por tamanho")
    if run.capped: reasons.append("cortada: a chamada seguinte não cabia no que restava do teto de custo")   # #5729 achado 2
    if result["ended"] == "stopped": reasons.append("parada: " + result["why"])
    if form != "ok": reasons.append(f"fora do formato ({form})")
    if verdict == "CONFERIR": reasons.append("diz que algo ficou sem conferir (CONFERIR)")
    # the models that served: each attempt's, and the second of a reply that named two (#5736 N1 of Gemini 4 Neon); and
    # so the providers, with whether a reply named more than the two it kept (#5740 A1 of GPT-6.1 Terra)
    served = list(dict.fromkeys(m for a in attempts for m in (a.get("served"), a.get("served_also")) if m))
    providers = list(dict.fromkeys(p for a in attempts for p in (a.get("provider"), a.get("provider_also")) if p))
    return {"pr": pr, "head": head, "base": base, "model": model, "served": served, "providers": providers,
            "providers_past": any(a.get("providers_past") for a in attempts),
            "providers_cut": any(a.get("providers_cut") for a in attempts),
            # a request was given to a call only when a call has its attempt (#5729 achado 3 of GPT-6.1 Terra); an answer that
            # is blank is no answer, as everywhere else (#5729 achado 2 of Gemini 4 Neon)
            "request_sha256": sha(request) if attempts else None, "program_sha256": PROGRAM_SHA256,
            "answer_sha256": sha(answer) if answer.strip() else None,
            "no_answer": None if answer.strip() else ("parada: " + result["why"] if result["ended"] == "stopped" else "a resposta veio vazia"),
            "gens": [a["gen"] for a in attempts if a.get("gen")], "attempts": len(attempts),
            # each cost through its own item, as RunCheck reads it (#5804 A3 of GPT-6.1 Terra, A5 of Gemini 4 Neon)
            "cost": at_least(spending), "cost_exact": spending, "cost_known": all(a["cost"] is not None for a in done),
            "past_cap": not fits(spending, said_exactly(run.budget)),
            # whether the known costs alone pass the cap: only then did the run surely pass it, since an unknown cost is
            # counted at a bound it may not have spent, and with no known maximum at one it may pass (#5784 A2 of GPT-6.1
            # Terra, issue #5785)
            "past_cap_sure": not fits(spent_exactly([a for a in done if a["cost"] is not None],
                                                    [b for a, b in zip(done, run.bounds) if a["cost"] is not None]),
                                      said_exactly(run.budget)),
            "over_bound": over, "cost_overran": overran,
            "budget": run.budget, "max_turns": run.max_turns,
            "ended": result["ended"], "why": result["why"], "notice": result["notice"], "nudges": result["nudges"],
            "asked": [{"text": t, "sha256": sha(t)} for t in result["asked"]],
            "said": [{"text": t, "sha256": sha(t)} for t in result["said"]], "cuts": result["cuts"],
            "answer": answer if answer.strip() else None,
            "conference": conference, "form": form, "verdict": verdict, "numbers": numbers, "not_counted": reasons,
            "tests": None if tests is None else list(tests)}


GITHUB_COMMENT = 65_536   # the most characters GitHub takes in one comment
COMMENT_TEXT = 60_000   # the most text of one comment, under GITHUB_COMMENT, with room for its first line
FOOT = "\n\n---\n_Generated by [Claude Code](https://claude.ai/code)_\n"   # how every comment of this session ends
KINDS = {False: "revisão completa", True: "conferência"}


def pieces(text, size=COMMENT_TEXT):
    """text in pieces of at most size characters, each ending at a line end when one is in reach, so that the pieces,
    joined, are text exactly; a line longer than size is cut at size."""
    out = []
    while len(text) > size:
        cut = text.rfind("\n", 0, size) + 1 or size
        out.append(text[:cut]); text = text[cut:]
    return out + [text] if text or not out else out


CELL_CHARS = 200   # the most of one value from outside shown in a cell; an id of the API is far shorter
LIST_CHARS = 2_000   # the most a list of values from outside takes in the record's table; a longer one goes to an annex


def cell(value):
    """A value from outside (the API's or a run's) as a table cell: in a code span, so nothing in it is read as markdown,
    a link or a mention, on one line, with no backtick and no bar that would end the span or the cell, and at most
    CELL_CHARS characters of it, with how long it was when it is cut, so the record keeps to one comment."""
    text = re.sub(r"[\x00-\x1f\x7f\u2028\u2029]+", " ", str(value)).replace("`", "'").replace("|", "/")
    if len(text) > CELL_CHARS: text = text[:CELL_CHARS] + f"... (cortado: {len(text)} caracteres)"
    return f"`{text}`" if text.strip() else "`-`"


def listed(values, joiner):
    """A list of values from outside (ids, models, providers) for the record: (its cell, whether it goes whole to an
    annex). The cell shows each value, in a code span, joined by joiner, when cell shows every one whole and they take at
    most LIST_CHARS characters; otherwise it says how many there are, and the list goes whole to an annex, so a value is
    never published cut or changed (an id must find its call in the API's activity page) and the record never passes
    what one comment holds (#5728 A3 and A4 of GPT-6.1 Terra). A value that starts and ends with a space goes to the
    annex too, since a code span then drops one space at each end, and so, as a precaution, does a value with a space at
    one end only, which a code span keeps (#5728 A4 of GPT-6.1 Terra, second look, and A15, N7 of GPT-6.1 Terra)."""
    if not values: return "nenhum", False
    shown = [cell(v) for v in values]
    if all(f"`{v}`" == c and str(v) == str(v).strip() for v, c in zip(values, shown)) and sum(len(c) + len(joiner) for c in shown) <= LIST_CHARS:
        return joiner.join(shown), False
    return f"{len(values)}, inteiros no anexo abaixo", True


def fenced(text):
    """text in a code block whose fence is longer than any run of backticks in it, so text never ends the block."""
    fence = "`" * max(4, 1 + max((len(m) for m in re.findall(r"`+", text)), default=0))
    return f"{fence}text\n{text}\n{fence}"


def dollars_up(x):
    """A spending in dollars (an exact number, as spent_exactly gives it), to the next ten-thousandth up, never below
    it, written from its digits with no decimal context, whose precision could round it down (#5728 A5 of GPT-6.1 Terra
    and A7 of Gemini 4 Neon); one that is not a finite number says so."""
    if isinstance(x, float) and not math.isfinite(x): return "desconhecido (sem limite finito)"
    n = math.ceil(fractions.Fraction(x) * 10_000)   # integers: no decimal context rounds them
    whole, part = divmod(abs(n), 10_000)   # of the size, so a negative is never written as its floor (#5728 A13, N1 of Gemini 4 Neon)
    return f"US$ {'-' if n < 0 else ''}{whole}.{part:04}"


PLAIN_ASCII = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 .,()-'\"/")
PLAIN_KINDS = ("L", "M", "N", "Zs", "So", "Pd", "Pi", "Pf")   # the kinds of character a name may hold past ASCII
# the characters of those kinds that show nothing: Unicode's default ignorable code points that are not format
# characters (Cf) or unassigned (Cn), which PLAIN_KINDS leaves out already, the braille blank, the musical null
# notehead, which lib/bulk-label-rules.ts already takes out of a label, the Egyptian hieroglyph full and half blanks and
# the Khitan small script filler, so a name of them only is never published blank, nor one with them hidden in it
# (#5782, ANTERIOR of #5780 A2 of GPT-6.1 Terra; #5788 A1 of GPT-6.1 Terra)
PLAIN_BLANK = frozenset(map(chr, [0x034F, 0x115F, 0x1160, 0x17B4, 0x17B5, 0x180B, 0x180C, 0x180D, 0x180F, 0x2800,
                                  0x3164, 0xFFA0, 0x13441, 0x13442, 0x16FE4, 0x1D159, *range(0xFE00, 0xFE10),
                                  *range(0xE0100, 0xE01F0)]))
# what GitHub turns into a link with no markdown: an address that starts with www., a reference to an issue (GH-1) and
# a commit's SHA (7 to 40 hexadecimal digits), written as a word of its own (#5737); its word boundaries and letters are
# ASCII's, so no letter or digit past ASCII beside it, which Unicode's \b and case folding take for part of the word,
# hides one (#5780 A1 of Gemini 4 Neon)
PLAIN_LINKED = re.compile(r"www\.|\bgh-[0-9]|(?<![0-9a-z])[0-9a-f]{7,40}(?![0-9a-z])", re.IGNORECASE | re.ASCII)


def need_plain(name, text):
    """who or by, the reviewer and the publisher as the comments name them: one line of plain text, at most 200
    characters, that GitHub shows as it is written (record_comments; the complete review checks them before anything is
    sent, #5734 A7 and #5781). In ASCII it holds only letters, digits, the space and . , ( ) - ' " / (PLAIN_ASCII), so no
    character that markdown or GitHub reads is there: none for code, tables, emphasis, strikethrough (~~), links, HTML,
    entities (&), escapes, headings, issues (#), emoji (:) or mentions (@; #5737, ANTERIOR of #5736 A5 of GPT-6.1
    Terra), and no control character (#5736 N3 of GPT-6.1 Terra). Past ASCII it holds only letters, marks, digits,
    spaces, symbols such as an emoji, dashes and quotation marks (PLAIN_KINDS), so no control or format character (one
    that turns the text around or hides), none of the characters of those kinds that show nothing (PLAIN_BLANK, #5782),
    no other punctuation, no line or paragraph separator and no half of a character, as a byte of the command line that
    is not UTF-8 is read (#5734 A1 of GPT-6.1 Terra, conference). No part of it is a link GitHub makes by itself
    (PLAIN_LINKED): an address that starts with www., GH- and a digit, or a word of 7 to 40 hexadecimal digits, which a
    commit's SHA may be, even one of letters only, such as "defaced" (#5737)."""
    written = isinstance(text, str) and len(text) <= 200   # the size first, so a long text is never encoded (#5734 A14)
    if written:
        try: text.encode("utf-8")
        except UnicodeEncodeError: written = False
    need(written and text.strip() and not PLAIN_LINKED.search(text)
         and all(c in PLAIN_ASCII if c < "\x80" else c not in PLAIN_BLANK and (unicodedata.category(c) in PLAIN_KINDS
                 or unicodedata.category(c)[0] in PLAIN_KINDS) for c in text),
         f"{name} is one line of plain text")


TESTS_HEAD = ("| Execução | Cópia | Arquivo | Arquivos da cópia trocados | Arquivos novos escritos | Copiados de outra cópia |"
              " Códigos de saída | SHA-256 da saída |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n")


def packed(blocks, joiner):
    """The blocks, in order, joined by joiner into as few texts as keep each at most COMMENT_TEXT characters, a block
    never cut: one longer than that is a text alone."""
    out = []
    for block in blocks:
        if out and len(out[-1]) + len(joiner) + len(block) <= COMMENT_TEXT: out[-1] += joiner + block
        else: out.append(block)
    return out


def test_row(n, test):
    """The row of one test run (a record of TestRuns), the run n, in the record's table (RA (e)): the copy, the file,
    the files of the copy a written or copied file replaced, the new ones written and those copied from the other copy,
    each "nenhum" when there are none, with the SHA-256 of each file written, each step's exit code and its limit, and
    the SHA-256 of the output the reviewer was given. A list too long for its cell, or with a name the cell would change,
    is counted there and whole in the run's annex (listed)."""
    put = test["files"]
    def files(chosen):
        shown, annex = listed([f["path"] for f in chosen], "<br>")
        if annex or not chosen: return shown
        return "<br>".join(cell(f["path"]) + (f" (SHA-256 `{f['sha256']}`)" if f["how"] == "written" else "") for f in chosen)
    return "| " + " | ".join([
        str(n), f"{test['tree']}/", listed([test["path"]], "")[0], files([f for f in put if f["replaced"]]),
        files([f for f in put if f["how"] == "written" and not f["replaced"]]),
        files([f for f in put if f["how"] == "copied"]),
        ", ".join(str(s["code"]) + (f" (limite: {cell(s['limit'])})" if s["limit"] else "") for s in test["steps"]),
        f"`{test['output_sha256']}`"]) + " |"


def test_blocks(n, test):
    """The annex of the run n (a record of TestRuns), as blocks, each a comment can hold: the run's record as JSON text,
    with no content, then the whole content of each file the reviewer wrote and the output it was given, each with its
    SHA-256, in as many code blocks as it needs, whose texts, joined, are the text."""
    texts = [("registro", None, json.dumps({k: [{x: y for x, y in f.items() if x != "content"} for f in v] if k == "files" else v
                                            for k, v in test.items() if k != "output"}, ensure_ascii=True))]
    texts += [(f"arquivo escrito pelo revisor, {k} de {sum(f['how'] == 'written' for f in test['files'])}", f["sha256"], f["content"])
              for k, f in enumerate([f for f in test["files"] if f["how"] == "written"], 1)]
    texts.append(("saída que o revisor recebeu", test["output_sha256"], test["output"]))
    out = []
    for what, sha, text in texts:
        parts = pieces(text, COMMENT_TEXT // 3)   # room for the fence, at most one more than the piece
        out += [f"**Execução {n}, {what}**" + (f", parte {k} de {len(parts)}" if len(parts) > 1 else "")
                + (f" (SHA-256 do texto inteiro: `{sha}`)" if sha else "") + ":\n\n" + fenced(part)
                for k, part in enumerate(parts, 1)]
    return out


def record_comments(record, answer, who, by, request_doc, reviewed=None):
    """The comments of one run for the PR (RA (c), DC (g)), from its record (run_record) and its answer, in the order
    they are published: the reviewer's text, whole and with no word changed, under one line of the publisher (with the
    verdict, the head and the reviewer, who, alone; or NÃO CONTA and the reasons, when the run does not count), in as
    many comments as it needs, each piece at most COMMENT_TEXT characters, cut at a line end, so the pieces joined are
    the text; then the record, a table of its fields, saying who published it (by) and the request text it was made from
    (request_doc), and, for a conference, the head reviewed (reviewed); then, for a run that ran tests, the record's
    table of them, one row a test (test_row), and their annexes, with each file the reviewer wrote and each output it was
    given, whole (test_blocks; RA (e)), in as many comments as they need; then, in annexes, each reply asked for again,
    whole, in a code block, with its SHA-256 (#5697 A2), and after them each text written beside a tool call, the same
    way (#5713 A2 of GPT-6.1 Terra: a finding written there counts too). A run with no answer has no comment of the reviewer's text:
    its record says why, and the annexes still hold each text it wrote (#5728 A6 of GPT-6.1 Terra). A text longer than
    one comment goes in as many comments as it needs, each piece in a code block (fenced), so no part of it is read as
    markdown that another comment opened (an HTML comment that a code block cut in two would let hide the rest; #5728 A1
    of GPT-6.1 Terra), and the pieces joined are the text. Every value from outside (a model's or a provider's name, an
    id, a reason) is in a code span, on one line, so none is read as markdown, a link or a mention; a list of them that
    cell would change or that is long goes whole to an annex, one value a line as JSON text (listed). Each comment ends
    with FOOT, and one past GITHUB_COMMENT characters is refused, never published cut. request_doc is the request text
    of the run's kind: the complete review's or the conference's, with tests or read-only (#5728 A10 of Gemini 4 Neon)."""
    conference = record.get("conference")
    need(type(conference) is bool, "the record says whether it is a conference")
    need((reviewed is not None) == conference, "a conference, and only a conference, gives the head reviewed")
    need(isinstance(answer, str), "the answer is a text")
    # a blank answer is no answer, as the record reads it (run_record): it has no comment of the reviewer's text (#5731
    # MÉDIO of GPT-6.1 Terra and Gemini 4 Neon)
    need(not answer.strip() if record["answer_sha256"] is None else
         hashlib.sha256(answer.encode("utf-8")).hexdigest() == record["answer_sha256"], "the answer is the one the record holds")
    for name, text in (("who", who), ("by", by)): need_plain(name, text)
    need(request_doc in ((CONFERENCE_REQUEST, CONFERENCE_REQUEST_READ) if conference else (FULL_REQUEST, FULL_REQUEST_READ)),
         "request_doc is the request text of this kind of run")
    tests = record["tests"]
    need((tests is None) == (request_doc in (CONFERENCE_REQUEST_READ, FULL_REQUEST_READ)),
         "a run made from a request text with tests, and only one, has the record of its tests")
    if conference: need_ids(reviewed)
    kind = KINDS[conference]
    pr, head = record["pr"], record["head"]
    out = []
    if record["answer_sha256"] is not None:
        reasons = record["not_counted"]
        first = (f"**{record['verdict']}** — {kind} do PR #{pr} no head {head}, feita por {who}, por API." if not reasons
                 else f"**NÃO CONTA** — {kind} do PR #{pr} no head {head}, feita por {who}, por API: "
                      + "; ".join(cell(r) for r in reasons) + ".")
        if len(answer) <= COMMENT_TEXT: out.append(first + "\n\n" + answer + FOOT)
        else:
            parts = pieces(answer, COMMENT_TEXT // 3)   # room for the fence, at most one more than the piece
            out.append(first + f" O texto passa do que cabe num comentário: vai em {len(parts)} blocos de código, sem nenhuma"
                       " palavra mudada, e os blocos, juntos, são o texto.\n\n" + fenced(parts[0]) + FOOT)
            out += [f"Continuação ({k} de {len(parts)}) do texto de {who} acima, sem nenhuma palavra mudada.\n\n" + fenced(part) + FOOT
                    for k, part in enumerate(parts[1:], 2)]
    lists = {"gens": ("identificadores das chamadas na API", "<br>"), "served": ("modelos que atenderam", ", "),
             "providers": ("fornecedores que atenderam", ", ")}
    shown = {key: listed(record[key], joiner) for key, (_, joiner) in lists.items()}
    unbounded = any(record.get(k) for k in ("cost_unbounded", "providers_past", "cost_unnamed_provider", "cost_other_model",
                                            "cost_overran"))
    rows = [("Revisor", f"{who}, por API (OpenRouter)"), ("Tipo", kind), ("PR e head", f"#{pr} @ `{head}`"),
            ("Base", f"`{record['base']}`"), *([("Head revisado", f"`{reviewed}`")] if conference else []),
            ("Modelo pedido", cell(record["model"])),
            ("Modelos que atenderam", shown["served"][0]), ("Fornecedores que atenderam", shown["providers"][0]
             + ("; e uma resposta deu mais fornecedores que os dois que a tentativa dela guarda" if record.get("providers_past") else "")
             + (f"; e um nome passava de {MAX_META_CHARS} caracteres e está só pelo começo, com reticências e o"
                f" SHA-256 do nome inteiro no fim"
                if record.get("providers_cut") else "")
             # a reply read whole, or an attempt that failed after it may have reached the model (reached), that does
             # not say its provider is not in the list, which so is not whole (#5745 A2, #5748 A1)
             + ("; e uma tentativa não diz o fornecedor que a atendeu" if record.get("cost_unnamed_provider") else "")),
            ("Texto do pedido", f"`{request_doc}`"), ("SHA-256 do pedido dado às chamadas", f"`{record['request_sha256']}`" if record["request_sha256"] else "nenhum: nenhuma chamada começou"),
            ("SHA-256 da resposta", f"`{record['answer_sha256']}`" if record["answer_sha256"] else "sem resposta: " + cell(record["no_answer"])),
            ("SHA-256 do programa" + (", que também roda os testes" if tests is not None else ""), f"`{record['program_sha256']}`"),
            ("Testes rodados", "nenhum: a execução só lê o código" if tests is None else
             f"{len(tests)}, na tabela logo abaixo, que é parte deste registro" if tests else "nenhum"),
            ("Identificadores das chamadas na API", shown["gens"][0]), ("Tentativas", str(record["attempts"])),
            ("Como terminou", cell(record["ended"]) + ("; motivo: " + cell(record["why"]) if record["why"] else "")
             + "; aviso de limite: " + (cell(record["notice"]) if record["notice"] else "não mandado")
             + f"; respostas pedidas de novo: {len(record['asked'])}"
             + f"; respostas com chamada de ferramenta cortadas por tamanho: {record['cuts']}"
             + f"; textos escritos ao lado de uma chamada de ferramenta: {len(record['said'])}"),
            ("Tetos da execução", f"US$ {record['budget']}; {record['max_turns']} vezes"),
            ("Custo", ("sem máximo conhecido: " + "; e ".join(
                        (["uma resposta foi atendida por um fornecedor que a execução não pediu, cujos preços ela não leu ("
                          + ", ".join(cell(p) for p in record["cost_unbounded"]) + ")"] if record.get("cost_unbounded") else [])
                        + (["uma resposta deu mais fornecedores que os dois que o registro guarda, e algum pode não ter sido"
                            " pedido"] if record.get("providers_past") else [])
                        + (["uma tentativa não diz o fornecedor que a atendeu, e ele pode não ter sido pedido"]
                           if record.get("cost_unnamed_provider") else [])
                        + (["uma resposta foi atendida por outro modelo que não o pedido, ou não diz qual, cujos preços a"
                            " execução não leu"] if record.get("cost_other_model") else [])
                        # a reply of unknown cost that said more tokens than its call's max_tokens: its call's bound is no
                        # bound (#5751 A1 of GPT-6.1 Terra, issue #5752)
                        + ([f"{len(record['cost_overran'])} tentativa{'s' if len(record['cost_overran']) > 1 else ''} de"
                            " custo desconhecido disse" + ("ram" if len(record['cost_overran']) > 1 else "")
                            + " mais tokens que o max_tokens da própria chamada, cujo máximo então não vale"]
                           if record.get("cost_overran") else []))
                       # how an unknown cost is counted is said once, after the figure, and never as the call's bound
                       # alone, which the cost its reply said may pass (#5784 achado of GPT-6.1 Terra)
                       + "; pelos preços do modelo e dos fornecedores pedidos, "
                       if unbounded else "no máximo ") + dollars_up(record["cost_exact"])
             # a cost with no known maximum is never also said to be known whole (#5748 A1 of Gemini 4 Neon)
             + ("" if record["cost_known"] and unbounded else "; todos os custos conhecidos" if record["cost_known"]
                else "; com custo desconhecido, contado pelo maior entre o máximo que a chamada podia custar e o custo que a"
                     " resposta disse")
             # with no known maximum, the count may be below what was spent, so it never says the cap was kept; and the
             # cap is said passed only when the known costs alone pass it, the count of an unknown cost being no more than
             # the most it may have cost (#5784 A2 of GPT-6.1 Terra, issue #5785)
             + ("; passou do teto de custo" if record["past_cap_sure"]
                else "; pode ter passado do teto de custo" if record["past_cap"] or unbounded else "")),
            ("Tentativas que custaram mais que o máximo da própria chamada",   # in the annex, never past one comment (#5728 A11)
             f"{len(record['over_bound'])}, inteiras no anexo abaixo, com o identificador, o custo, se ele é conhecido, e o máximo"
             " de cada uma e os dois números exatos comparados"
             if record["over_bound"] else "nenhuma"),
            ("Formato da resposta", cell(record["form"]) + ("; veredito " + cell(record["verdict"]) if record["verdict"] else "")),
            ("Conta", "não: " + "; ".join(cell(r) for r in record["not_counted"]) if record["not_counted"] else
             "nenhum motivo lido da execução a impede; se algo ficou sem conferir, o texto do revisor diz")]
    out.append(f"Registro da execução (regra RA (c)), publicado por {by}, que rodou o programa: isso não é verificação "
               "independente de quem o roda (RA (d)).\n\n| Campo | Valor |\n| --- | --- |\n"
               + "\n".join(f"| {k} | {v} |" for k, v in rows) + FOOT)
    if tests:
        tables = packed([test_row(n, test) for n, test in enumerate(tests, 1)], "\n")
        out += ["Testes desta execução, parte do registro acima (regra RA (e))" + (f", {k} de {len(tables)}" if len(tables) > 1 else "")
                + ".\n\n" + TESTS_HEAD + rows_ + FOOT for k, rows_ in enumerate(tables, 1)]
        texts = packed([b for n, test in enumerate(tests, 1) for b in test_blocks(n, test)], "\n\n")
        out += [f"Anexo dos testes acima ({k} de {len(texts)}): o que o revisor escreveu em cada execução e a saída que"
                " recebeu, sem nenhuma palavra mudada.\n\n" + text + FOOT for k, text in enumerate(texts, 1)]
    annexes = [(what + ", inteiros, um por linha, cada um", record[key]) for key, (what, _) in lists.items() if shown[key][1]]
    if record["over_bound"]:
        annexes.append(("tentativas que custaram mais que o máximo da própria chamada, inteiras, uma por linha, cada uma",
                        record["over_bound"]))
    for what, values in annexes:
        # a cost a reply said as a number no float holds exactly (Inexact) is written as its text (#5731 LEVE of Gemini 4 Neon)
        parts = pieces("\n".join(json.dumps(v, ensure_ascii=True, default=lambda o: o.text if isinstance(o, Inexact) else str(o))
                                 for v in values), COMMENT_TEXT // 3)
        for k, part in enumerate(parts, 1):
            out.append(f"Anexo do registro acima: {what} como texto JSON"
                       + (f", parte {k} de {len(parts)}" if len(parts) > 1 else "") + ".\n\n" + fenced(part) + FOOT)
    for what, texts in (("resposta pedida de novo", record["asked"]),
                        ("texto escrito ao lado de uma chamada de ferramenta", record["said"])):   # #5713 A2
        for n, text in enumerate(texts, 1):
            parts = pieces(text["text"], COMMENT_TEXT // 3)   # room for the fence, at most one more than the piece
            for k, part in enumerate(parts, 1):
                out.append(f"Anexo do registro acima: {what} {n} de {len(texts)}"
                           + (f", parte {k} de {len(parts)}" if len(parts) > 1 else "")
                           + f" (SHA-256 do texto inteiro: `{text['sha256']}`), como o revisor o escreveu.\n\n" + fenced(part) + FOOT)
    # a comment past what GitHub takes would be refused or cut there: the run's comments are refused here instead
    need(all(len(c) <= GITHUB_COMMENT for c in out), f"a comment of this run passes {GITHUB_COMMENT} characters")
    return out


# The check of a copy's links: the first command of a test run (RA (e)). With the copy as the working directory, it
# finds every link of the copy, at any depth, never going into what a link leads to, and ends with an error when one
# leads out of the copy, by itself or through another link: its caller then runs no test (#5672 A3 of GPT-6.1 Terra: a
# test.py that is a link to a file of a tree beside the copy would run that tree's code as the copy's). A link leads
# out when the way it names, read part by part as the system reads it, leaves the copy at any point: by a path that
# starts at / or by a .. above the copy's top. The way of a link is read with nothing outside the copy read, so what
# it is taken as depends on the copy alone, not on the process that reads the link or on where the copy is (#5679 A2
# of GPT-6.1 Terra: a link to /proc/self/fd/0 led into the copy for the check and out of it for the test). Each part
# is read with lstat and readlink, by its path from the copy's top, in a loop with no call inside another (#5679 A3 of
# GPT-6.1 Terra: realpath called itself for each link of a chain), and only a name that is not there is taken as it is
# written: any other error ends the check with an error (#5679 A1 of Gemini 4 Neon: realpath took a path it could not
# read, one longer than the system takes, as written, and the link passed). A way is followed to its end, however many
# links it has: the system follows 40 links for one path and opens nothing by a 41st, but a program that follows links
# on its own goes on (#5679 A4 of Gemini 4 Neon: the check left the way at the 41st link, and esbuild read an outside
# file past it), and a long way that ends in the copy stays, as any link that stays in the copy, as CI has it (#5679
# A3, in the second conference: with a way of more than 40 links ending the check with an error, a chain of 1,100
# links in the copy let no test of that copy run). Where a link's way ends is kept, so each link is followed once,
# however many ways pass by it. A way that comes back to a link it is still following never ends: the system opens
# nothing by it, node's realpath and esbuild stop with an error, and python3's realpath takes that link as a name and
# goes on. Such a way is followed no further: with a .. in what is left of it, the link is taken as leading out, also
# when python3's realpath would end in the copy; with none, the link stays. What is left of a way that came back is
# left of every link it was still following; the links from the one it came back to onwards lead to one another, so
# what is left of each of them is left of all of them. The folders are read one at a time, each closed before the next
# is opened, with no call inside another, so the depth of the copy costs no open file and no stack (#5672 A7 of Gemini
# 4 Neon). One link may lead out: node_modules at the copy's top, when what it leads to, as it is written in the link,
# is the path of the installed packages' directory as the caller names it, character for character, and that path is a
# plain one: it starts at /, it has no empty part, no . and no .., and each part of it, read with lstat from /, is a
# folder and not a link. Such a path leads to the same folder for the check and for the test; one with a link in it
# may not (#5679 A2, in the conferences: a node_modules to /proc/self/fd/3, written as the caller named the packages,
# was the packages for the check and another directory for the test). The parts of that path are all the check reads
# outside the copy; a path that cannot be read is not a plain one. Every other link that leads to the packages,
# through the copy's node_modules or not, leads out, and a node_modules that is a folder is read as any folder is
# (#5672 A6 of Gemini 4 Neon). A copy that cannot be read whole ends the check with an error too, and so does a
# working directory that is no longer there (getcwd fails; its listing would be empty). python3 is started with -I, so
# it runs no module of the copy before the check: none of a directory PYTHONPATH names, and none of the user's site
# directory, which is in the copy when HOME is (RA (e)).
LINKS_TEXT = """import os, stat, sys
ends = {}
def close(parts, up, again=None):
    if again: up = ".." in parts[parts.index((again,)):]
    for part in parts[::-1]:
        if part == "..": up = True
        elif isinstance(part, tuple): ends[part[0]] = "out" if up else "back"
    return up
def leaves(folder, name):
    at, parts = folder.split("/")[1:], [name]
    while parts:
        part = parts.pop()
        if isinstance(part, tuple): ends[part[0]] = tuple(at)
        elif part == "..":
            if not at: return close(parts, True)
            at.pop()
        elif part not in ("", "."):
            path = "/".join([".", *at, part])
            end = ends.get(path)
            if end is None:
                try: link = stat.S_ISLNK(os.lstat(path).st_mode)
                except (FileNotFoundError, NotADirectoryError): link = False
                if link:
                    ends[path], to = "following", os.readlink(path)
                    parts.append((path,))
                    if to.startswith("/"): return close(parts, True)
                    parts.extend(to.split("/")[::-1])
                else: at.append(part)
            elif end == "following": return close(parts, False, path)
            elif end in ("out", "back"): return close(parts, end == "out")
            else: at = list(end)
    return False
def plain(path):
    parts, at = path.split("/"), ""
    if parts[0] or not all(parts[1:]) or "." in parts or ".." in parts: return False
    for part in parts[1:]:
        at += "/" + part
        try: folder = stat.S_ISDIR(os.lstat(at).st_mode)
        except OSError: return False
        if not folder: return False
    return True
def installed(path):
    return len(sys.argv) > 1 and os.readlink(path) == sys.argv[1] and plain(sys.argv[1])
try:
    os.getcwd()
    found, pending = [], ["."]
    while pending:
        folder = pending.pop()
        with os.scandir(folder) as entries:
            listed = [(e.name, e.is_symlink(), e.is_dir(follow_symlinks=False)) for e in entries]
        for name, link, inner in listed:
            path = folder + "/" + name
            if inner: pending.append(path)
            elif link and leaves(folder, name) and not (path == "./node_modules" and installed(path)): found.append(path[2:])
except OSError as e:
    sys.exit("no test is run: the copy's links could not be checked: %s" % ascii(str(e)))
if found:
    sys.exit("no test is run: %d link(s) of the copy lead out of it: %s" % (len(found), ", ".join(map(ascii, sorted(found)[:20]))))
"""


def links_step(packages=None):
    """The command that checks a copy's links, as a list of arguments, to be run with the copy as the working directory
    before any file of the copy is: it ends with 0 and says nothing when no link of the copy leads out of it, and with
    an error that counts those that do and names the first 20, in order, when one does, or that says the copy's links
    could not be checked. packages, when given, is the directory of the installed packages, as an absolute path: the
    copy's node_modules, at its top, may be a link to that path, written in the link as it is given here, character
    for character, when the path is a plain one (no empty part, no . and no .., each part a folder and not a link).
    With none, no link may lead out. A packages that is not None or an absolute path, with no NUL, raises
    ValueError."""
    if packages is None: return ["python3", "-I", "-c", LINKS_TEXT]
    if not (isinstance(packages, str) and packages.startswith("/") and "\0" not in packages):
        raise ValueError("packages is the absolute path of the installed packages' directory, or None")
    return ["python3", "-I", "-c", LINKS_TEXT, packages]


# The command a test run uses, chosen by the file's name, never one the model writes (RA (e)).
SAFE_PATH = re.compile(r"[A-Za-z0-9_.\-/]+")     # a path a test run is given: relative to its copy
SAFE_ARG = re.compile(r"[A-Za-z0-9_.\-/=:,@+]+")   # an argument passed to the test file
# The most characters of a path or of an argument, and the most arguments. The system starts no command with an
# argument of 131,072 bytes or more, or with arguments and environment over what it gives them, which is never under
# 131,072 bytes in all; a path and 32 arguments at these lengths, with the launcher's text, take less than a third of
# that (#5687 A2 of GPT-6.1 Terra: an argument of 131,072 characters was accepted, and its command could not be
# started).
ARG_CHARS, ARGS_MOST = 1024, 32
# The launcher of a .ts file. node reads it as the text of its --eval option, so no file is written for it: a file of
# the commit is never replaced by it, in the copy or out of it (#5672 A2 of GPT-6.1 Terra). With the copy as the working
# directory, it bundles one file with esbuild, a test named as CI's runner names a test's bundle (the test's name and
# .cjs, so a test that reads its own __filename sees the name it sees in CI; #5690 A1 of GPT-6.1 Terra) and another .ts,
# which CI's runner does not run, as bundle.cjs (so a name of 255 characters, the most the system takes, still fits;
# #5690 A2 and A3), into a directory of its own, made by mkdtemp beside the copy (in the copy's parent directory, where
# the measured program kept its bundle) and removed at the end: no place with a fixed name is written, two runs never
# share a bundle (#5672 A1), and the launcher writes nothing into the copy, wherever the temporary directory is, the
# copy itself included (RA (e); #5672 A5), so a test finds nothing generated in the tree it examines. It runs the bundle
# with node and ends by its exit code, never by process.exit(), which can deadlock in Node 24 (tests/check.ts; #5672
# A4). Its arguments: "test" and a name in tests/ (bundled with tests/test-config.mjs's aliases and run in its test
# environment, as tests/run.mjs runs one file), or "ts" and a path (bundled the same way, without those aliases, run in
# the environment as it is, esbuild's warnings shown, where CI's runner shows only its errors); what follows goes to the
# bundle. Every file is bundled as CommonJS, as CI's runner bundles a test: an older (CommonJS) module in the bundle
# reads the bundle's require, __filename and __dirname, and a name esbuild cannot read is asked at run time from the
# bundle's directory, outside the copy, as in CI, whose runner bundles into a directory of os.tmpdir(). A file with an
# await at its top cannot be bundled as CommonJS: esbuild says so, and the run ends with 1; an async function around its
# code runs it. #5687 and #5688, which bundled another .ts as ESM and gave its older modules a require and names of
# their own, were closed by DC (i): one require for every module of a bundle never answers as node does in every case,
# and each round of review found new ones (#5687 A1 to A8, #5688 A1 to A17).
RUN_ONE_TEXT = r"""import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
const [kind, file, ...rest] = process.argv.slice(1);
const root = process.cwd(), here = join(root, "tests");
let options = { entryPoints: [join(root, file)], logLevel: "warning" }, env = process.env, name = "bundle";
if (kind === "test") {
  const { testAliases, testEnvironment } = await import(pathToFileURL(join(here, "test-config.mjs")).href);
  options = { entryPoints: [join(here, file)], logLevel: "error", alias: testAliases(file, root, here) };
  env = testEnvironment(process.env);
  name = file;
}
const out = mkdtempSync(join(dirname(root), "run-one-"));
try {
  const bundle = join(out, name + ".cjs");
  await build({ ...options, bundle: true, format: "cjs", platform: "node", outfile: bundle });
  process.exitCode = spawnSync(process.execPath, [bundle, ...rest], { stdio: "inherit", env }).status ?? 1;
} finally {
  rmSync(out, { recursive: true, force: true });
}
setTimeout(() => process.exit(process.exitCode), 5_000).unref();
"""
RUN_ONE = ["node", "--input-type=module", "--eval", RUN_ONE_TEXT, "--"]   # the launcher's command; its arguments follow


def checked_path(path):
    """A path a test run is given, as it is, when it is written as a place inside its copy: letters, digits, _ . - and
    /, not starting with - (a command would read it as an option), with no empty part (so not starting or ending with
    /, and with no //), no . part and no .. part, so a file has one spelling only (./tests/a.test.ts or
    tests//a.test.ts would not be read as the tests/<name>.test.ts it names), with no .git or node_modules part, and
    of ARG_CHARS characters at most; anything else raises ValueError. Only the text is read here: that no link of the
    copy leads out of it is checked in the copy itself, by the first command test_steps gives (links_step; #5672 A3 of
    GPT-6.1 Terra)."""
    parts = path.split("/") if isinstance(path, str) else []
    if not (isinstance(path, str) and SAFE_PATH.fullmatch(path) and not path.startswith("-")
            and not {"", ".", "..", ".git", "node_modules"} & set(parts) and len(path) <= ARG_CHARS):
        raise ValueError("a path is relative to the copy, of letters, digits, _ . - and / only, not starting with -,"
                         f" with no empty, . or .. part, not in .git or node_modules and of {ARG_CHARS} characters at"
                         " most, not " + json.dumps(str(path))[:200])
    return path


# A Redis integration test (scripts/test_*_redis.py) runs as the CI's job runs it (RA (e)): with
# MARKTMORGEN_REDIS_INTEGRATION=1, against a Redis at REDIS_PORT of the loopback, here one of the run's own, which this
# text, run by python3 with the redis-server, the port, the test and its args, starts in a folder beside the copy, waits
# for and ends with the test, whose exit code it gives (128 and the number of the signal that ended it, as a shell does).
REDIS_TEST = re.compile(r"scripts/test_[A-Za-z0-9_]+_redis\.py")
REDIS_VERSION = re.compile(r"\bv=7\.4\.\d+\b")   # the version of the CI job's image, as redis-server --version gives it
REDIS_PORT = "16379"
REDIS_TEXT = """import os, socket, subprocess, sys, tempfile, time
server, port, test = sys.argv[1], sys.argv[2], sys.argv[3:]
folder = tempfile.mkdtemp(prefix="redis-", dir="..")
def answers():
    try:
        with socket.create_connection(("127.0.0.1", int(port)), 1) as s:
            s.sendall(b"PING\\r\\n")
            return s.recv(7) == b"+PONG\\r\\n"
    except OSError: return False
with open(os.path.join(folder, "log"), "wb") as log:
    redis = subprocess.Popen([server, "--bind", "127.0.0.1", "--port", port, "--save", "", "--appendonly", "no", "--dir",
                              folder], stdin=subprocess.DEVNULL, stdout=log, stderr=log)
try:
    end = time.monotonic() + 30
    while not answers():
        if redis.poll() is not None or time.monotonic() > end: sys.exit("no test is run: the run's own Redis did not start")
        time.sleep(0.05)
    code = subprocess.run(["python3", *test], env={**os.environ, "MARKTMORGEN_REDIS_INTEGRATION": "1"}).returncode
finally:
    redis.terminate(); redis.wait()
sys.exit(code if code >= 0 else 128 - code)
"""


def redis_server():
    """The system's redis-server, by its full path, when it is of the CI job's version (REDIS_VERSION); None when there
    is none, or it is of another version: a test is never run against a Redis the CI does not run it against."""
    path = shutil.which("redis-server", path=TEST_PATH)
    if path is None: return None
    try: said = subprocess.run([path, "--version"], capture_output=True, stdin=subprocess.DEVNULL, timeout=30).stdout
    except (OSError, subprocess.TimeoutExpired): return None
    return path if REDIS_VERSION.search(said.decode("utf-8", "replace")) else None


def test_steps(path, args=(), packages=None, redis=None):
    """The commands that run one test file with its copy as the working directory, in order, each a list of arguments:
    the caller runs each after the one before ended, and none after one that ended with a code other than 0. The first
    is always the check of the copy's links (links_step, with packages, the directory of the installed packages the
    copy's node_modules may lead to), which ends with an error when a link of the copy leads out of it. The second
    runs the file, chosen by the file's name: a file of tests/ whose name ends with .test.ts, tests/.test.ts too
    (#5688 A3 of GPT-6.1 Terra), runs as the repository's runner, which picks one by that ending, runs one file in CI,
    by the launcher (RUN_ONE) with "test"; another .ts by the launcher with "ts", bundled as CommonJS too; a .mjs, .js
    or .cjs runs with node; a .py with python3, as CI runs scripts/test_*.py. redis is the system's redis-server
    (redis_server) or None: with it, a scripts/test_*_redis.py runs against a Redis of the run's own (REDIS_TEXT), and
    with none it is refused, since it would check nothing; and a file of tests/ is given it as REDIS_ARITY_SERVER, with
    which some of them start a Redis of their own to compare with, and which CI does not set (RA (e)). args, ARGS_MOST texts of SAFE_ARG at
    most, each of ARG_CHARS characters at most, follow the file: the system starts a command of that size, when the
    environment the caller gives it leaves the room (#5687 A2 of GPT-6.1 Terra). The launcher writes no file into the
    copy or to a place with a fixed name: its bundle is in a directory of its own beside the copy, in the copy's
    parent directory, which the caller keeps for the run alone, inside the run's limits, and removes with it. Anything
    else raises ValueError."""
    path, first = checked_path(path), links_step(packages)
    if not (isinstance(args, (list, tuple)) and len(args) <= ARGS_MOST
            and all(isinstance(a, str) and SAFE_ARG.fullmatch(a) and len(a) <= ARG_CHARS for a in args)):
        raise ValueError("args are texts of letters, digits and _ . - / = : , @ + only,"
                         f" {ARGS_MOST} at most, each of {ARG_CHARS} characters at most")
    if re.fullmatch(r"tests/[^/]*\.test\.ts", path):
        given = ["env", f"REDIS_ARITY_SERVER={redis}"] if redis else []
        return [first, [*given, *RUN_ONE, "test", path.split("/", 1)[1], *args]]
    if path.endswith(".ts"): return [first, [*RUN_ONE, "ts", path, *args]]
    if re.search(r"\.(mjs|js|cjs)$", path): return [first, ["node", path, *args]]
    if REDIS_TEST.fullmatch(path):
        if not redis:
            raise ValueError(f"{path} runs against a Redis 7.4, the version CI runs it against, and none is here: no test"
                             " is run")
        return [first, ["python3", "-I", "-c", REDIS_TEXT, redis, REDIS_PORT, path, *args]]
    if path.endswith(".py"): return [first, ["python3", path, *args]]
    raise ValueError("only .ts, .mjs, .js, .cjs and .py files can be run")


# What the model gets of a test's output (RA (e)): its end, and the lines that report a failure, read from the whole
# output, so a failure printed early is not lost when only the end of a long output is shown.
OUTPUT_END_CHARS = 20_000         # the characters of the end of an output the model gets
FAIL_LINES_MOST, FAIL_LINE_CHARS = 100, 300   # the failure lines shown, and the characters shown of each
# A line reports a failure when it has, anywhere, FAIL or failing as a word, AssertionError (node's assert) or the head
# of a Python traceback, or when it starts with "not ok" and a number (TAP) or, after blanks, with a word ending in
# Error; a passing line of tests/check.ts ("  ok    <name>") or of TAP ("ok" and a number) does not, even when its name
# says "failing". The patterns read text, so a word is a word in any language: a letter that is not ASCII is a letter
# (#5914 A4 of GPT-6.1 Terra), and so is a mark that joins the letter before it, as the accent of "a\u0303" (Unicode
# category M, which Python's \w leaves out; #5914 A4, conference of GPT-6.1 Terra).
def word_class():
    """A regular expression class of the characters of a word: \\w and every mark (Unicode category M)."""
    spans, first = [], None
    for code in range(sys.maxunicode + 2):
        mark = code <= sys.maxunicode and unicodedata.category(chr(code)).startswith("M")
        if mark and first is None:
            first = code
        elif not mark and first is not None:
            spans.append("\\U%08x-\\U%08x" % (first, code - 1))
            first = None
    return "[\\w" + "".join(spans) + "]"
PASS_LINE = re.compile(r"  ok    |\s*ok \d+(?!\S)")   # only the two formats, never any line that starts with ok (#5914 A3)
OUTPUT_PIECE = 1 << 20   # an output is read this many bytes at a time
OUTPUT_OVERLAP = 64      # bytes kept of the piece before, more than the longest text FAIL_ANYWHERE finds and one
SHOWN_BYTES = 4 * FAIL_LINE_CHARS   # the bytes kept of a line's start, to show its first FAIL_LINE_CHARS characters
BLANK_RUN, DIGIT_RUN = re.compile(r"\s*"), re.compile(r"\d*")
NOT_OK, CHECK_OK = re.compile(r"not ok \d"), "  ok    "   # the two parts of FAIL_AT_START and PASS_LINE at column 0
# FAIL_LINE: FAIL_ANYWHERE, FAIL_AT_START and PASS_LINE on each line of a text of whole lines at once, read by the regular
# expression engine and not by a Python loop over the lines (#5917 achado 1 of GPT-6.1 Terra: 8 MiB of empty lines
# took 25 s, one line at a time): a blank is one other than the line feed, so no pattern reads past a line's end;
# each match is one whole line that reports a failure and is not a passing line. It first looks for a text every such
# line holds, so a line with none, an empty one above all, is passed over at once.
# WORD and the patterns built on it are made on their first use, never when this file loads: review.py runs itself as a
# child for each request (CHILD, fetch), and building WORD reads every code point, about 0.1 s that each child paid
# before it armed its deadline, and that made the test suite 65% slower (#5920 A1 of Gemini 4 Neon). They are read as
# names of this module all the same (__getattr__).
PATTERN_NAMES = ("WORD", "FAIL_ANYWHERE", "FAIL_AT_START", "WORD_RUN", "FAIL_LINE")
_patterns = {}


def failure_patterns():
    """WORD and the patterns built on it (PATTERN_NAMES), made once, at their first use."""
    if not _patterns:
        word = word_class()
        made = {"WORD": word,
                "FAIL_ANYWHERE": re.compile(r"(?<!W)FAIL(?!W)|AssertionError|Traceback \(most recent call last\)"
                                            r"|(?<!W)failing(?!W)".replace("W", word)),
                "FAIL_AT_START": re.compile(r"not ok \d|\s*W*Error(?!W)".replace("W", word)),
                "WORD_RUN": re.compile(word + "*"),
                "FAIL_LINE": re.compile((r"(?m)^(?=[^\n]*?(?:FAIL|failing|Traceback \(most|not ok \d|Error))"
                                         r"(?!  ok    |[^\S\n]*ok \d+(?!\S))"
                                         r"(?:not ok \d|[^\S\n]*W*Error(?!W)|[^\n]*?(?:"
                                         r"(?<!W)FAIL(?!W)|AssertionError|Traceback \(most recent call last\)"
                                         r"|(?<!W)failing(?!W)))[^\n]*").replace("W", word))}
        _patterns.update(made)
    return _patterns


def __getattr__(name):
    if name in PATTERN_NAMES:
        return failure_patterns()[name]
    raise AttributeError("module %r has no attribute %r" % (__name__, name))


class LineStart:
    """FAIL_AT_START and PASS_LINE read on a line as its bytes come, none of them kept, so a line of any length is
    read whole (#5914 N4 of GPT-6.1 Terra: a start read to a fixed length could not tell a passing line whose number
    went on past it). After its blanks (\\s), the line's first word (WORD characters) is read to its end, however
    long: it ends in Error (FAIL_AT_START), or it is ok and a space (" ") follows it, and then the number after that is
    read to its end and is followed by a blank or the line's end (PASS_LINE). Its first 8 characters give "not ok"
    and a digit, and "  ok    ". What it says of a line is what the two patterns say of the whole line."""
    def __init__(self):
        self.decode = codecs.getincrementaldecoder("utf-8")("surrogateescape").decode
        self.first, self.phase, self.word, self.end, self.digits = "", "blank", "", "", 0
        self.error = self.number = False

    def feed(self, data, final=False):
        """Reads the line's next bytes, data; final, the line has ended."""
        if self.phase == "done" and len(self.first) >= 8:
            return
        text, at = self.decode(data, final), 0
        self.first += text[:8 - len(self.first)]
        while self.phase != "done":
            if self.phase == "blank":
                at = BLANK_RUN.match(text, at).end()
                if at == len(text):
                    if final:
                        self.phase = "done"
                    return
                self.phase = "word"
            elif self.phase == "word":
                stop = failure_patterns()["WORD_RUN"].match(text, at).end()
                self.word, self.end = (self.word + text[at:stop][:3])[:3], (self.end + text[at:stop][-5:])[-5:]
                if stop == len(text) and not final:
                    return
                self.error = self.end == "Error"
                if stop < len(text) and self.word == "ok" and text[stop] == " ":
                    self.phase, at = "number", stop + 1
                else:
                    self.phase = "done"
            else:
                stop = DIGIT_RUN.match(text, at).end()
                self.digits += stop - at
                if stop == len(text) and not final:
                    return
                self.number = self.digits > 0 and (stop == len(text) or BLANK_RUN.match(text, stop).end() > stop)
                self.phase = "done"

    def fails(self):
        """Whether FAIL_AT_START matches the line; read once it has ended."""
        return self.error or bool(NOT_OK.match(self.first))

    def passes(self):
        """Whether PASS_LINE matches the line; read once it has ended."""
        return self.number or self.first == CHECK_OK


ESCAPED_BYTES = {c: "\ufffd" for c in range(0xDC80, 0xDD00)}   # what surrogateescape reads a byte that is not UTF-8 as


def output_end(f, chars=OUTPUT_END_CHARS):
    """The end of a test's output, f, a binary file open for reading and seeking, as text: its last chars characters at
    most, read from its last 4 * chars bytes at most (a character is 4 bytes at most), so a long output costs no more
    to read than a short one. A character cut at the start of what is read is left out whole: its bytes are read as
    one character each, and what is read then holds more than chars characters, so they are never among the last ones.
    A byte that is not UTF-8 is one character, shown as U+FFFD, so the characters shown are the ones counted. When the
    output does not fit, a first line says how many of its bytes are not shown."""
    size = f.seek(0, 2)
    start = max(0, size - 4 * chars)
    f.seek(start)
    data = b""
    # a read may give fewer bytes than asked, so it is read again until the end is all there (#5917 achado 3 of GPT-6.1
    # Terra: one read of a file that gave 3 bytes at a time showed the wrong bytes)
    while len(data) < size - start and (got := f.read(size - start - len(data))):
        data += got
    text = data.decode("utf-8", "surrogateescape")
    if len(text) > chars:
        start += len(text[:-chars].encode("utf-8", "surrogateescape"))
        text = text[-chars:]
    # each byte that is not UTF-8 is one character, as it was counted, so what is shown is never fewer characters than
    # what was kept (#5914 A5)
    shown = text.translate(ESCAPED_BYTES)
    return (f"[the first {start} bytes of this output are not shown]\n" if start else "") + shown


def complete_utf8(data):
    """data without an incomplete UTF-8 character at its end: the bytes of a character a piece's end cut are left for
    the piece after it."""
    for back in range(1, min(4, len(data)) + 1):
        lead = data[-back]
        if lead < 0x80: return data
        if lead >= 0xC0:
            return data[:-back] if (2 if lead < 0xE0 else 3 if lead < 0xF0 else 4) > back else data
    return data


def found_in(window, inside, more):
    """Whether window, bytes of one line, holds a text FAIL_ANYWHERE finds, each word boundary read from a character
    that is really there (#5914 A1 and A2): when inside, the window starts inside the line, after bytes that are no
    longer kept, so a text at its first character, whose neighbour before is gone, is not taken (it lay, with its
    neighbour, in the window before); when more, the line goes on after the window, so a text at its end, whose
    neighbour after is not read yet, is not taken (it is in the next window whole, with its neighbour), and the bytes
    of a character the end cut are left for that window."""
    text = (complete_utf8(window) if more else window).decode("utf-8", "surrogateescape")
    return any(not (more and m.end() == len(text)) for m in failure_patterns()["FAIL_ANYWHERE"].finditer(text, 1 if inside else 0))


def fail_lines(f):
    """The lines of a test's whole output, f, a binary file open for reading and seeking, that report a failure
    (FAIL_ANYWHERE, FAIL_AT_START, not PASS_LINE): the first FAIL_LINES_MOST of them, each cut at FAIL_LINE_CHARS
    characters (a byte that is not UTF-8 shown as U+FFFD), and how many there are in all. The output is read
    OUTPUT_PIECE bytes at a time, and of each line only its first SHOWN_BYTES bytes and the last OUTPUT_OVERLAP bytes
    read are kept, so a line of any length costs a few pieces of memory: a text FAIL_ANYWHERE finds is found across
    two pieces, and its word boundaries are read from the characters around it (found_in); FAIL_AT_START and
    PASS_LINE are read on the whole line as it comes (LineStart). The lines whole in a piece, which most are, are read
    all at once by FAIL_LINE, so such a line that reports no failure costs no Python work; each one that does is
    counted, and the first ones kept. A line cut by a piece's end is read as it comes, as above. The last line
    counts also with no line feed after it."""
    found, count = [], 0
    head, carry, hit, open_line, inside, start = b"", b"", False, False, False, LineStart()
    def shown(text):
        # each byte that is not UTF-8 is one character, shown as one U+FFFD, as output_end shows it (#5917 achado 2 of
        # GPT-6.1 Terra and achado of Gemini 4 Neon: "replace" made one U+FFFD of 2 or 3 such bytes)
        return text[:FAIL_LINE_CHARS].translate(ESCAPED_BYTES)
    def finish():
        nonlocal count
        start.feed(b"", True)
        if (hit or start.fails()) and not start.passes():
            count += 1
            if len(found) < FAIL_LINES_MOST:
                # SHOWN_BYTES hold FAIL_LINE_CHARS whole characters at least (4 bytes each at most, and a byte that is
                # not UTF-8 is one), so a character their end cuts is never among the ones shown
                found.append(shown(head.decode("utf-8", "surrogateescape")))
    f.seek(0)
    while chunk := f.read(OUTPUT_PIECE):
        at = 0
        while at < len(chunk):
            if not open_line and (last := chunk.rfind(b"\n", at)) >= 0:
                # the lines whole in this piece, read at once; a line feed ends a character, so none is cut
                for m in failure_patterns()["FAIL_LINE"].finditer(chunk[at:last].decode("utf-8", "surrogateescape")):
                    count += 1
                    if len(found) < FAIL_LINES_MOST:
                        found.append(shown(m.group()))
                at = last + 1
                continue
            feed = chunk.find(b"\n", at)
            piece = chunk[at:len(chunk) if feed < 0 else feed]
            if len(head) < SHOWN_BYTES: head += piece[:SHOWN_BYTES - len(head)]
            start.feed(piece)
            window = carry + piece
            hit = hit or found_in(window, inside, feed < 0)
            carry, open_line = window[-OUTPUT_OVERLAP:], True
            if len(window) > OUTPUT_OVERLAP:
                inside = True
                # the kept bytes start at a character's start: the bytes of one the cut split are left out
                for _ in range(3):
                    if carry and 0x80 <= carry[0] < 0xC0: carry = carry[1:]
            if feed < 0: break
            finish()
            head, carry, hit, open_line, inside, start, at = b"", b"", False, False, False, LineStart(), feed + 1
    if open_line:
        # the output ends the last line: a text at the end of what is kept of it has nothing after it
        hit = hit or found_in(carry, inside, False)
        finish()
    return found, count


# The copy a test runs in (RA (e)): made for each run from the commit's own objects, with the files the model writes and
# the files it copies from the other copy, and a record of each, before any command runs in it.
PUT_FILES_MOST = 20            # the files one run writes and copies, together
WRITE_CHARS = 200_000          # the characters of one file the model writes
COPY_FILE_BYTES = 4 << 20      # one file copied from the other copy (this repository's largest test is under 200 KiB)


def make_test_copy(repo, commit, dest):
    """A copy of commit's files at dest, made as make_trees makes head/ and base/ (from git ls-tree and git cat-file,
    every tree checked first, checked_tree, before anything is made), so a run starts from the commit's files and
    nothing else, whatever an earlier run left: never from a copy on disk, whose links a copy of files could follow.
    dest does not exist yet, and is in a folder the caller made for this run alone and removes when the run ends,
    however it ends: this call removes nothing and raises any failure or interruption as it is, so what one leaves half
    written is in the caller's folder, and goes with it (#5928 A1, N24 and N25 of GPT-6.1 Terra: a removal here had to
    tell, after an interruption, whether dest was its own, which nothing can show)."""
    refuse_partial_clone(repo)
    _, (commit,) = commit_ids(repo, commit)
    items = checked_tree(repo, commit)
    os.mkdir(dest, 0o755)   # refuses a name already taken, a link too
    os.chmod(dest, 0o755)   # a umask never leaves the copy unreadable
    copy_tree(repo, commit, items, dest)


NAME_BYTES = 255    # the longest name of one part of a path (Linux NAME_MAX)
PATH_BYTES = 4096   # a whole path is shorter than this (Linux PATH_MAX, its final zero byte included)


def put_file(dest, path, data, mode):
    """Writes data at path (checked_path) in the copy dest, with mode, whatever the umask, and says whether it replaced
    a file of the copy. Only through folders: each part of the path that exists must be a folder and not a link, and the
    file, if it exists, a plain file, never a link, so nothing is ever written outside the copy; a part that does not
    exist is made as a folder (0o755). Anything else raises ValueError, after which the copy is not used."""
    parts, at = path.split("/"), dest
    for i, part in enumerate(parts[:-1]):
        at = os.path.join(at, part)
        try: kind = os.lstat(at).st_mode
        except FileNotFoundError: os.mkdir(at, 0o755); os.chmod(at, 0o755); continue
        if not stat.S_ISDIR(kind):
            # the part is named from the path's own parts, whatever dest ends with (#5928 A3 of Gemini 4 Neon)
            raise ValueError(f"{path} cannot be written: {'/'.join(parts[:i + 1])} is not a folder in the copy")
    target = os.path.join(at, parts[-1])
    try: kind = os.lstat(target).st_mode
    except FileNotFoundError: kind = None
    if kind is not None and not stat.S_ISREG(kind):
        raise ValueError(f"{path} cannot be written: it is not a plain file in the copy")
    # Nothing runs in the copy while it is made (put_files is called before any command), so what lstat saw stays.
    # Opened as a file object at once, never as a number: an interruption before the with block has it still closes it
    # (#5936 LEVE of GPT-6.1 Terra).
    with open(target, "wb", opener=OWNERS) as f:
        os.fchmod(f.fileno(), mode)
        f.write(data)
    return kind is not None


def put_files(repo, dest, source, writes=(), copies=()):
    """Puts into the copy dest (make_test_copy) the files the model asked for, before the run: copies, the paths of
    files copied from commit source (the other copy), each from source's own objects, so a link is never followed; then
    writes, the files it writes ([{"path", "content"}]). At most PUT_FILES_MOST in all, no path twice, each path a
    checked_path; a written file is the content's UTF-8, at most WRITE_CHARS characters (0o644); a copied file is a
    plain file of source (not a link, a folder or a submodule) of at most COPY_FILE_BYTES, with its mode from source's
    tree. Returns the record of each, in the order put: {"path", "how" ("copied" or "written"), "replaced" (whether it
    replaced a file of the copy), "bytes", "sha256"}. Anything else raises ValueError, whose text the model is given;
    the copy is then not used."""
    if not isinstance(writes, (list, tuple)) or not isinstance(copies, (list, tuple)):
        raise ValueError("write_files is a list of {path, content} and copy_from_other_tree a list of paths")
    if len(writes) + len(copies) > PUT_FILES_MOST:
        raise ValueError(f"a run writes and copies {PUT_FILES_MOST} files at most")
    asked = [("copied", checked_path(p), None) for p in copies]
    for w in writes:
        if not (isinstance(w, dict) and set(w) == {"path", "content"} and isinstance(w["content"], str)):
            raise ValueError("each file of write_files is {path, content}, the content a string")
        if len(w["content"]) > WRITE_CHARS: raise ValueError(f"a written file is {WRITE_CHARS} characters at most")
        try: data = w["content"].encode("utf-8")
        except UnicodeEncodeError:
            raise ValueError(f"the content of {checked_path(w['path'])} is not text that UTF-8 can hold") from None
        asked.append(("written", checked_path(w["path"]), data))
    paths = [p for _, p, _ in asked]
    if len(set(paths)) != len(paths): raise ValueError("a path is given twice")
    # A name the system cannot hold is refused here, as any other request, never as the OSError (ENAMETOOLONG) a
    # write would raise (#5928 A2 of GPT-6.1 Terra, A1 of Gemini 4 Neon): checked_path allows only one-byte characters.
    for path in paths:
        if max(map(len, path.split("/"))) > NAME_BYTES:
            raise ValueError(f"{path[:200]} has a part longer than {NAME_BYTES} characters, the most a name may have")
        if len(os.fsencode(os.path.join(dest, path))) >= PATH_BYTES:
            raise ValueError(f"{path[:200]} is too long for the copy: its whole path would pass {PATH_BYTES - 1} bytes")
    found = {}
    if copies:
        refuse_partial_clone(repo)
        _, (source,) = commit_ids(repo, source)
        wanted = set(copies)
        # read only once the other copy's tree is checked as make_test_copy checks it (#5928 A2 of Gemini 4 Neon)
        found = {path: (mode, oid, size)
                 for mode, kind, oid, size, path in checked_listing(repo, source)[0] if path in wanted}
    record = []
    for how, path, data in asked:
        mode = 0o644
        if how == "copied":
            entry = found.get(path)
            if entry is None or entry[0] not in ("100644", "100755"):
                raise ValueError(f"{path} is not a file in the other copy"
                                 + (" (it is a link, a folder or a submodule)" if entry else ""))
            if entry[2] > COPY_FILE_BYTES:
                raise ValueError(f"{path} is larger than {COPY_FILE_BYTES} bytes, the most a run copies")
            # One byte more than the tree says is read, so a git that gave more is seen, without holding more.
            data = git_output(repo, ["cat-file", "blob", entry[1]], lambda o: o.read(entry[2] + 1))
            if len(data) != entry[2]:
                raise SystemExit(f"git cat-file gave {len(data)} bytes for {path} of {source}, not {entry[2]}")
            mode = 0o755 if entry[0] == "100755" else 0o644
        replaced = put_file(dest, path, data, mode)
        record.append({"path": path, "how": how, "replaced": replaced, "bytes": len(data),
                       "sha256": hashlib.sha256(data).hexdigest()})
    return record


# The limits of one test run (RA (e)): its time, its memory and processes (in control groups of its own), and the disk
# its folder takes (its copy and its output). With no control groups to bound it, no test runs.
TEST_SECONDS = 600               # the run's time, at which it is ended
TEST_MEMORY_BYTES = 4 << 30      # the memory of all its processes together, swap included
TEST_PROCESSES = 512             # its processes and threads together
TEST_FILE_BYTES = 1 << 30        # one file it writes (launch)
TEST_DISK_BYTES = 2 << 30        # the files and folders under its folder, its copy and its output included
TEST_DISK_LEFT = 2 << 30         # what the disk it is on is to have left, before a run and all along it
ENTRY_BYTES = 4096               # what each of them counts for at least, so empty ones are bounded too (524,288 of them)
CGROUP_ROOT = "/sys/fs/cgroup"
END_ROUNDS, END_PAUSE = 100, 0.05   # the rounds in which every process left in a run's groups is ended, and the pause


class HeldBack:
    """The interruptions of this process (every signal with a handler of Python's, as a Ctrl+C or the SIGTERM of cli)
    held back while a block runs, so what the block makes is known before one is raised, and what it has to undo is
    undone whole: each is handed to its handler where the block says (now), or as the block ends. A signal that ends the
    process by itself is not held. Python runs handlers in the main thread alone: in another one there is none to hold.
    Before the block begins, and once it has ended, each signal goes straight to the handler it had, and when that one
    raises, the others are still given back; should another raise as they are, a signal may be left with take, which
    only hands it on."""

    def __enter__(self):
        self.came, self.found, self.holding = [], {}, False
        try:
            if threading.current_thread() is threading.main_thread():
                for number in signal.valid_signals():
                    handler = signal.getsignal(number)
                    if callable(handler): self.found[number] = handler; signal.signal(number, self.take)
            self.holding = True
        except BaseException: self.give_back(); raise
        return self

    def take(self, number, frame):
        if self.holding: self.came.append(number)
        else: self.found[number](number, frame)

    def give_back(self):
        for number, handler in self.found.items():
            if signal.getsignal(number) == self.take: signal.signal(number, handler)

    def now(self):
        """Hands each signal that came to its handler, in order, whatever the handler of one before it raises."""
        raised = None
        while self.came:
            number = self.came.pop(0)
            try: self.found[number](number, None)
            except BaseException as e: raised = e   # the last one raised is the one raised here
        if raised is not None: raise raised

    def __exit__(self, *said):
        try: self.holding = False; self.give_back()
        finally:
            try: self.give_back()
            finally: self.now()


class RunGroup:
    """The control groups of one test run, made at once under root: with cgroup v2 (root has cgroup.controllers, and
    memory and pids in its cgroup.subtree_control), one group with memory.max, memory.swap.max 0 and pids.max; with
    cgroup v1, one group in root/memory, with memory.limit_in_bytes and memory.memsw.limit_in_bytes (memory and swap
    together: a system that does not give it could take a run's memory past its limit into swap, and is refused), and
    one in root/pids, with pids.max. With neither, or when they cannot be read or a limit cannot be written, SystemExit,
    after removing what was made: no test runs without its limits. Any other error is raised as it is, after that too, from
    the SystemExit that names what could not be removed, if any. join(pid) puts a process into them (the run's, before it
    starts its command), end_processes() ends every process left in them and remove() removes them. It is made
    and used with interruptions held back (HeldBack, in run_limited)."""

    def __init__(self, root=CGROUP_ROOT):
        name, self.groups = "api-review-run-" + os.urandom(8).hex(), []
        def read(path):
            try:
                with open(path) as f: return f.read().split()
            except FileNotFoundError: return None
            except OSError as e: raise SystemExit(f"no test runs: {path} could not be read ({described(e)})") from None
        enabled = read(os.path.join(root, "cgroup.subtree_control"))
        if read(os.path.join(root, "cgroup.controllers")) is not None:
            if not enabled or not {"memory", "pids"} <= set(enabled):
                raise SystemExit(f"no test runs: {root} does not give memory and pids to its groups"
                                 " (cgroup.subtree_control)")
            self.v2, groups = True, [os.path.join(root, name)]
            limits = [(groups[0], "memory.max", TEST_MEMORY_BYTES), (groups[0], "memory.swap.max", 0),
                      (groups[0], "pids.max", TEST_PROCESSES)]
        elif os.path.isdir(os.path.join(root, "memory")) and os.path.isdir(os.path.join(root, "pids")):
            if not os.path.exists(os.path.join(root, "memory", "memory.memsw.limit_in_bytes")):
                raise SystemExit(f"no test runs: {root} does not limit memory and swap together"
                                 " (memory.memsw.limit_in_bytes)")
            self.v2, groups = False, [os.path.join(root, "memory", name), os.path.join(root, "pids", name)]
            limits = [(groups[0], "memory.limit_in_bytes", TEST_MEMORY_BYTES),
                      (groups[0], "memory.memsw.limit_in_bytes", TEST_MEMORY_BYTES),
                      (groups[1], "pids.max", TEST_PROCESSES)]
        else:
            raise SystemExit(f"no test runs: no control groups with memory and pids under {root}")
        try:
            for group in groups:
                # A name that is there is another program's: never among the groups removed, whatever error comes next.
                if os.path.lexists(group): raise FileExistsError(errno.EEXIST, os.strerror(errno.EEXIST), group)
                self.groups.append(group)   # before it is made, so whatever comes next, it is removed
                try: os.mkdir(group, 0o755)
                except OSError: self.groups.pop(); raise   # not made: another's, if its name was taken, is never removed
            for group, limit, value in limits: self.write(group, limit, value)
        except BaseException as e:
            left = None   # no process is in a group yet (join comes after), so they are only removed
            try: self.remove()
            except SystemExit as said: left = said
            if isinstance(e, OSError):
                raise SystemExit(f"no test runs: the run's limits could not be set ({described(e)})"
                                 + (f"; {left}" if left else "")) from None
            if left: raise e from left   # as itself, for what catches it, with what was left as its cause
            raise

    @staticmethod
    def write(group, name, value):
        """Writes value to the file name of group."""
        with open(os.path.join(group, name), "w") as f: f.write(str(value))

    def join(self, pid):
        """Puts the process pid into the run's groups."""
        for group in self.groups: self.write(group, "cgroup.procs", pid)

    def left(self):
        """The processes still in the run's groups; a group already removed has none."""
        pids = set()
        for group in self.groups:
            try:
                with open(os.path.join(group, "cgroup.procs")) as f: pids |= {int(x) for x in f.read().split()}
            except FileNotFoundError: pass
        return pids

    def memory_killed(self):
        """Whether the system ended a process of the run for its memory limit (oom_kill, in memory.events with cgroup v2
        and in memory.oom_control with cgroup v1)."""
        path = os.path.join(self.groups[0], "memory.events" if self.v2 else "memory.oom_control")
        try:
            with open(path) as f: fields = dict(line.split() for line in f if len(line.split()) == 2)
        except FileNotFoundError: return False
        return int(fields.get("oom_kill", 0)) > 0

    def end_processes(self):
        """Ends every process left in the run's groups: no process can start one more (pids.max 0), and each is sent
        SIGKILL, in rounds until none is left (END_ROUNDS at most, END_PAUSE apart), by the kernel itself where it can
        (cgroup.kill, with cgroup v2). A process that is still there after the last round is an error that says so: never
        a run whose processes may still be going. A round the system refuses is made again too: a count that is being
        told to stop may hold, for a moment more, every file this process may open."""
        for _ in range(END_ROUNDS):
            wrong = None
            try:
                pids = self.left()
                if not pids: return
                self.write(self.groups[-1], "pids.max", 0)
                if self.v2 and os.path.exists(os.path.join(self.groups[0], "cgroup.kill")):
                    self.write(self.groups[0], "cgroup.kill", 1)
                else:
                    for pid in pids: self.kill(pid)
            except OSError as e: wrong = e
            time.sleep(END_PAUSE)
        if wrong: raise wrong
        pids = self.left()
        if pids: raise SystemExit(f"processes of a test run could not be ended: {sorted(pids)[:20]}")

    def kill(self, pid):
        """Sends SIGKILL to pid, a process of the run's groups. The process is held (pidfd) before its number is looked
        for in the groups again, so a number that another process has taken since is never sent it; nor is 0, which the
        kernel lists for a process this one cannot see, and which would be this process's own group."""
        if not pid: return
        held = None
        try:
            held = os.pidfd_open(pid)
            if pid in self.left(): signal.pidfd_send_signal(held, signal.SIGKILL)
        except ProcessLookupError: pass
        finally:
            if held is not None: os.close(held)

    def remove(self):
        """Removes the run's groups, once no process is left in them, each one tried whatever becomes of another; what
        cannot be removed is an error that names it."""
        left = []
        for group in self.groups:
            for _ in range(END_ROUNDS):
                try: os.rmdir(group); break
                except OSError:
                    # A system that only reads refuses the removal before it looks whether the group is there.
                    try: os.lstat(group)
                    except FileNotFoundError: break
                    except OSError: pass   # it cannot be looked at either: it is tried again, then named as left
                    time.sleep(END_PAUSE)
            else: left.append(group)
        if left: raise SystemExit(f"a test run's control group could not be removed: {', '.join(left)}")


def folder_bytes(path, most, stop=lambda: False, within=None):
    """The disk space the files and folders under path (from the open folder within, where given) take (st_blocks, and ENTRY_BYTES at least for each), counted until
    it passes most or stop(), asked at each one, says so. Each folder is opened from the one it is in, never by a path
    and never through a link, so whatever replaces a folder while it is counted, nothing outside path is read. A link
    counts as itself; a file or folder that goes away while it is counted, or is no longer a folder, counts no further;
    and what cannot be counted for any other reason (folders one in another, more than this process may hold open) counts
    as more than most, so it is never taken for no space. A count made while processes write under path can miss what
    they move from what is still to be counted to what already was, and what one holds open once it is removed: during a
    run those are bounded by what the disk is to have left (run_limited), and the count after it is whole."""
    total, walk = 0, []   # walk: [(each folder being counted, open; what is left to read of it)], the deepest last
    def enter(name, within=None):
        fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=within)
        try: walk.append((fd, os.scandir(fd)))
        except BaseException: os.close(fd); raise
    def leave():
        fd, entries = walk.pop()
        try: entries.close()
        finally: os.close(fd)
    try:
        try: enter(path, within)
        except (FileNotFoundError, NotADirectoryError): return 0
        while walk and total <= most and not stop():
            e = next(walk[-1][1], None)
            if e is None: leave(); continue
            try:
                found = e.stat(follow_symlinks=False)
                total += max(found.st_blocks * 512, ENTRY_BYTES)
                if stat.S_ISDIR(found.st_mode): enter(e.name, walk[-1][0])
            except (FileNotFoundError, NotADirectoryError): pass
    except OSError: return most + 1
    finally:
        while walk: leave()
    return total


RUN_THREADS, RUN_LOCK = [], threading.Lock()   # the threads of the runs here, each with its run's done; changed by one run at a time
STUCK_MOST = 4   # how many threads of runs that are done the system may still hold up for one more run to start
HURRY = 10   # the rounds a thread of a run is still waited for once it is to be left behind

# What a run is started as: a shell that waits for a line, and becomes the run's command then, with nothing to read. A
# command that is not there, or that may not be run, ends as the shell says it: 127 or 126, and why in what the run wrote.
GATE = ["/bin/sh", "-c", 'read -r go && exec "$@" </dev/null', "sh"]


def run_limited(command, cwd, folder, out, err, seconds=TEST_SECONDS, poll=1.0, groups=RunGroup):
    """Runs command (a list of arguments) with cwd as its working directory, its output written to out and err (open
    files), inside control groups made for it (groups(), a RunGroup), in a session of its own, and looks at it every
    poll seconds. Its process waits (GATE) until it is in the groups, and only then becomes the command, so every process
    it starts is in them; the seconds are counted from before that, and end a run that is not in them yet too. It is
    ended when folder takes more than TEST_DISK_BYTES (folder_bytes) or its disk has less than TEST_DISK_LEFT left
    ("disk"), or when it has lasted seconds ("time"). With less than that left before it starts, no test runs
    (SystemExit), nor with STUCK_MOST threads of runs that are done still held up by the system, each with files open: what
    never answers is left behind a bounded number of times. The threads of runs still going do not count. The folder is
    counted in a thread of its own, every poll seconds too, so a count that takes long, or one held up by the disk, keeps
    neither the time nor what the disk has left from being looked at; and what a count finds ends the run then, not at
    the next look. A count that fails ends it too, and its error is raised, whatever limit the run had passed. The folder is held open from before the run, so what is counted is the one given, wherever
    a process moves it; and one no longer at its path, or with another there, as a count begins or as it ends, is taken
    for one past its limit. However the run is over, by itself too, every process of it is ended and its groups are
    removed. A run that passed no limit then has its folder counted once more, whole, as nothing writes under it any
    longer, with no other count going on; one that passed a limit is not counted again.
    A count the disk holds up is waited for END_ROUNDS rounds at most, and the last one TEST_SECONDS. Past that the
    folder could not be counted, an error unless the run had passed a limit, and the count is left behind HURRY rounds
    later, as it is once an interruption has ended the run, with its own hold on the folder.
    Interruptions are held back (HeldBack) from before the groups are made until they are removed, and handed on between
    two looks, where one ends the run as any other end does, and while a count is waited for: none comes while the
    command is being started, or leaves half of this undone. The thread that puts the run into its groups is waited for
    HURRY rounds before they are removed, so it is over, its files closed, unless the system itself holds it up.
    Returns (exit code, the limit passed: "disk", "time", "memory" or None)."""
    with HeldBack() as held:
        disk = os.open(folder, os.O_RDONLY | os.O_DIRECTORY)
        def short():
            has = os.fstatvfs(disk)
            return has.f_bavail * has.f_frsize < TEST_DISK_LEFT
        def moved(at):
            try: return not os.path.samestat(os.lstat(folder), os.fstat(at))
            except OSError: return True
        def full(at, stop): return moved(at) or folder_bytes(".", TEST_DISK_BYTES, stop, at) > TEST_DISK_BYTES or moved(at)
        over, answered, past = threading.Event(), threading.Event(), []   # past: what the counts found, True or the error of one
        done = threading.Event()   # its threads are waited for no more
        looks, found, ends, counter, rounds = select.poll(), None, None, None, END_ROUNDS   # found: ready once past has something; ends: once the command is over
        def beside(work):
            """The thread of work(at), which says whether the folder is past its limit. at, the folder held open, and found
            are its own, closed as it ends, so one the disk holds up can be left behind."""
            mine = []
            def run():
                try:
                    if work(mine[0]): past.append(True)
                except BaseException as e: past.append(e)
                finally:
                    if past: os.eventfd_write(mine[1], 1)
                    for one in mine: os.close(one)
            try:
                for one in (disk, found): mine.append(os.dup(one))
                thread = threading.Thread(target=run, daemon=True); thread.done = done
                with RUN_LOCK: RUN_THREADS.append(thread)
                thread.start()   # noted first: once started, its files are its own
            except BaseException:
                for one in mine: os.close(one)
                raise
            return thread
        def ended(thread, seconds):
            """Whether thread ends within seconds, the interruptions that come meanwhile handed on."""
            nonlocal rounds
            until = time.monotonic() + seconds
            while thread.is_alive():
                if time.monotonic() >= until: rounds = HURRY; return False
                hand_on(); thread.join(END_PAUSE)
            return True
        def hand_on():
            nonlocal rounds
            try: held.now()
            except BaseException: rounds = HURRY; raise
        def enters(at):
            """Puts the run in its groups and lets it go on: in a thread too, so its seconds end it here as well."""
            try:
                with proc.stdin as go:
                    if over.is_set(): return   # its number may be another process's by now
                    try: group.join(proc.pid)
                    except BaseException as e:   # noted before its shell, told nothing, ends by itself
                        if not over.is_set(): past.append(e)   # once the run is over, it has no groups to be in
                        return
                    go.write(b"\n")
            except BrokenPipeError: pass   # its shell is gone, so the run is over, which is seen by itself
            except OSError:
                if not over.is_set(): raise
        def counts(at):
            while not over.wait(poll):
                if full(at, over.is_set): return True
        try:
            found = os.eventfd(0)
            with RUN_LOCK:
                RUN_THREADS[:] = [one for one in RUN_THREADS if one.is_alive() or not one.done.is_set()]
                left = sum(one.done.is_set() for one in RUN_THREADS)
            if left >= STUCK_MOST: raise SystemExit(f"no test runs: {left} threads of the runs before are still held up by the system")
            if short(): raise SystemExit(f"no test runs: its disk has less than {TEST_DISK_LEFT} bytes left")
            group, proc, entering, limit, memory, stuck = groups(), None, None, None, False, None
            try:
                hand_on()
                end = time.monotonic() + seconds
                proc = subprocess.Popen(GATE + command, cwd=cwd, stdin=subprocess.PIPE, stdout=out, stderr=err,
                                        start_new_session=True)
                ends = os.pidfd_open(proc.pid)
                for one in (ends, found): looks.register(one, select.POLLIN)
                entering = beside(enters); counter = beside(counts)
                while not limit:
                    hand_on()
                    looks.poll(1000 * max(0, min(poll, end - time.monotonic())))
                    if past or proc.poll() is not None: break
                    if time.monotonic() >= end: limit = "time"
                    elif short(): limit = "disk"
            finally:
                over.set()
                try:
                    if proc: proc.kill()   # it may not be in the groups yet
                    if entering: entering.join(HURRY * END_PAUSE)   # while its number is still its own, and its groups are there
                    group.end_processes()
                    if proc: proc.wait()
                    memory = group.memory_killed()
                except (Exception, SystemExit) as e: stuck = e; raise
                finally:
                    if proc and not entering: proc.stdin.close()
                    try: group.remove()
                    except SystemExit as left:   # neither hides the other: what still runs, and the group left with it
                        if stuck is None: raise
                        raise SystemExit(f"{stuck if isinstance(stuck, SystemExit) else described(stuck)}; {left}") from None
            # The last count waits for the one before it: the two at once could hold more files open than this process may.
            counted = ended(counter, END_ROUNDS * END_PAUSE)
            if not limit: limit = "disk" if True in past else "memory" if memory else None
            if counted and not past and not limit:
                counter = beside(lambda at: full(at, answered.is_set))
                counted = ended(counter, TEST_SECONDS)
            for one in past:   # each thread may have added its own: an error is never hidden by what a count found
                if one is not True: raise one
            if past: limit = limit or "disk"
            if not (counted or limit): raise SystemExit("a test run's folder could not be counted: its disk does not answer")
        finally:
            answered.set()
            try:
                if counter: ended(counter, rounds * END_PAUSE)
            finally:
                done.set()
                for one in (disk, found, ends):
                    if one is not None: os.close(one)
        return proc.returncode, limit


# The command one step of a test's run is started with (RA (e)): in network, mount and IPC namespaces of its own
# (unshare), where launch, run as root, leaves the run nothing to write but its folder and an empty /dev/shm, and nothing
# to find outside SYSTEM_FOLDERS but that folder and what it is given to read, brings the loopback interface up, sets the
# size limit of each file (TEST_FILE_BYTES), drops to the run's unprivileged user, with no groups and with no_new_privs
# (so no setuid program gives privileges back), and starts the step under timeout, with only TEST_PATH, HOME and TMPDIR
# (the run's folder, so a test's own files are never in the tree it reads) and LANG.
TEST_PATH = "/usr/local/bin:/usr/bin:/bin"   # the fixed PATH of a test's run
TEST_KILL_SECONDS = 10                       # timeout's wait between SIGTERM and SIGKILL
UNSHARE = (found := shutil.which("unshare", path=TEST_PATH)) and os.path.abspath(found)
SIOCGIFFLAGS, SIOCSIFFLAGS, IFF_UP, PR_SET_NO_NEW_PRIVS = 0x8913, 0x8914, 0x1, 38
MS_NOSUID, MS_NODEV, MS_BIND = 2, 4, 4096                                     # mount(2)
SYS_MOUNT_SETATTR, AT_FDCWD, AT_RECURSIVE, MOUNT_ATTR_RDONLY = 442, -100, 0x8000, 1   # mount_setattr(2), Linux 5.12
SHM_BYTES = 1 << 30                          # the run's own /dev/shm, held in its memory limit
# What of / a run still finds: the system's programs and what they read. Every other folder there is an empty one.
SYSTEM_FOLDERS = ("bin", "sbin", "lib", "lib32", "lib64", "libx32", "usr", "etc", "opt", "nix", "dev", "proc", "sys")


class LaunchOps:
    """What launch does to the system, one method each, so its order and its checks can be tested with no root."""
    def __init__(self): self.libc = ctypes.CDLL(None, use_errno=True)
    def call(self, name, *args):
        """Calls name of the C library, each number as a long, as the kernel reads it; an OSError when it fails."""
        args = [ctypes.c_long(a) if isinstance(a, int) else a for a in args]
        if getattr(self.libc, name)(*args) == -1:
            e = ctypes.get_errno(); raise OSError(e, f"{name}: {os.strerror(e)}")
    def read_only_but(self, folder, reads):
        """Makes every mount of the run's mount namespace read-only but folder, a mount of its own, and /dev/shm, an empty
        one: /tmp and the other folders every user can write are not the run's, so it leaves nothing in them, takes
        nothing another run left, and its disk is what folder_bytes counts. Of / it finds only SYSTEM_FOLDERS, folder and
        reads (folders too): every other folder there, as /run, /tmp, /var and /home, is an empty one nobody can write. A
        socket of the system's services is a file, which a network namespace does not hide, and one on a read-only
        mount still answers: one that every user may call would reach the network, or change data, for the run."""
        def mount(source, target, kind=None, flags=MS_BIND, data=None):
            self.call("mount", os.fsencode(source), os.fsencode(target), kind, flags, data)
        def read_only(path, recursive, on):
            attr = struct.pack("QQQQ", MOUNT_ATTR_RDONLY if on else 0, 0 if on else MOUNT_ATTR_RDONLY, 0, 0)
            self.call("syscall", SYS_MOUNT_SETATTR, AT_FDCWD, os.fsencode(path), AT_RECURSIVE if recursive else 0,
                      attr, len(attr))
        # Each held open first, so it is still there to be mounted once the folder it is in is covered.
        umask = os.umask(0o022)   # the folders made on the way to these are for the run's user to go through
        kept = [(path, os.open(path, os.O_PATH | os.O_DIRECTORY)) for path in (folder, *reads)]
        covered = {e.path for e in os.scandir("/") if e.is_dir(follow_symlinks=False) and e.name not in SYSTEM_FOLDERS}
        for path in sorted(covered): mount("tmpfs", path, b"tmpfs", MS_NOSUID | MS_NODEV, b"mode=755")
        for path, fd in kept:
            if "/" + path.split("/")[1] in covered: os.makedirs(path, exist_ok=True)
            mount(f"/proc/self/fd/{fd}", path); os.close(fd)
        os.umask(umask)
        read_only("/", True, True); read_only(folder, False, False)
        mount("tmpfs", "/dev/shm", b"tmpfs", MS_NOSUID | MS_NODEV, b"mode=1777,size=%d" % SHM_BYTES)
    def sockets(self, folder, top="/"):
        """The paths of the sockets that the run still finds under top, in name order: every folder is looked in but folder,
        the run's own, and the kernel's /proc and /sys, no link followed, since what it leads to is looked in where it
        is. What is there is what counts, not the names the system lists its sockets by: one may have been bound by a
        name that says no folder, or by a link, or have another name since. A folder that cannot be listed ends the run
        before its step, by its error."""
        found, todo = [], [top]
        while todo:
            with os.scandir(todo.pop()) as entries:
                for e in entries:
                    if e.is_dir(follow_symlinks=False):
                        if e.path not in (folder, "/proc", "/sys"): todo.append(e.path)
                    elif not e.is_file(follow_symlinks=False) and stat.S_ISSOCK(e.stat(follow_symlinks=False).st_mode):
                        found.append(e.path)
        return sorted(found)
    def loopback_up(self):
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            flags = struct.unpack("16sh", fcntl.ioctl(s, SIOCGIFFLAGS, struct.pack("16sh", b"lo", 0)))[1]
            fcntl.ioctl(s, SIOCSIFFLAGS, struct.pack("16sh", b"lo", flags | IFF_UP))
    def file_limit(self, size): resource.setrlimit(resource.RLIMIT_FSIZE, (size, size))
    def no_new_privs(self): self.call("prctl", PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)
    def drop(self, uid, gid): os.setgroups([]); os.setgid(gid); os.setuid(uid)
    def ids(self): return os.getuid(), os.geteuid(), os.getgid(), os.getegid(), os.getgroups()
    def regain(self): os.setuid(0)
    def enter(self, folder): os.chdir(folder)
    def execute(self, command, env):
        # This interpreter ignores these two, which a command started by it would too: a writer in a pipeline would not end
        # with its reader, nor a program at the size limit of its file.
        for one in (signal.SIGPIPE, signal.SIGXFSZ): signal.signal(one, signal.SIG_DFL)
        os.execvpe(command[0], command, env)


def refused(uid, gid, copy, seconds, reads, step):
    """Why no step can be run with these, as isolated and launch take them, or None."""
    def full(path, folders): return (isinstance(path, str) and re.fullmatch(r"(/[^/]+){%d,}" % folders, path)
                                     and not {".", ".."} & set(path.split("/")))
    if not all(type(n) is int and n > 0 for n in (uid, gid, seconds)):
        return f"its user, its group and its seconds are not three whole numbers above zero: {uid!r}, {gid!r}, {seconds!r}"
    if not full(copy, 2): return f"the copy is not a full path to a folder in the run's own: {copy!r}"
    own = os.path.dirname(copy) + "/"
    for path in reads:
        if not full(path, 1): return f"what it reads is not a full path: {path!r}"
        if own.startswith(path + "/") or path.startswith(own): return f"what it reads holds the run's folder, or is in it: {path!r}"
    if not step: return "it has no command"


def launch(argv, ops=None):
    """Run as root inside the run's own namespaces, by the command isolated() gives: argv is the user's uid, its gid, the
    copy (the working directory), the run's seconds, how many folders it is given to read, those folders, then the
    step's command. The run's folder is the copy's parent, HOME and TMPDIR of the step. Leaves nothing the run can write
    but that folder and an empty /dev/shm, and of / nothing to find but SYSTEM_FOLDERS, that folder and what it is given
    to read, with no socket of the system's in any of it; brings the loopback interface up (the only one there: no site,
    proxy or API is reachable through it; AF_VSOCK, a virtual machine's line to its host, is of no network namespace, and
    is not closed here), sets the size limit of each file the run writes, sets no_new_privs, drops to uid and gid
    with no other group, checks that every id is now theirs and that root cannot be taken back, enters the copy as that
    user, and only then starts the step, under timeout (seconds, then SIGKILL after TEST_KILL_SECONDS), with an
    environment of TEST_PATH, HOME, TMPDIR and LANG=C.UTF-8 only. Any failure ends it before the step starts."""
    ops = ops or LaunchOps()
    (uid, gid), copy, seconds, given = map(int, argv[:2]), argv[2], int(argv[3]), int(argv[4])
    if not 0 <= given <= len(argv) - 5: raise SystemExit(f"no test runs: {given} folders to read are not in what follows: {argv[5:]}")
    reads, command = argv[5:5 + given], argv[5 + given:]
    why = refused(uid, gid, copy, seconds, reads, command)
    if why: raise SystemExit(f"no test runs: {why}")
    folder = os.path.dirname(copy)   # the launcher of test_steps makes its bundle there, beside the copy
    ops.read_only_but(folder, reads)
    found = ops.sockets(folder)
    if found: raise SystemExit(f"no test runs: it would find sockets of the system's: {', '.join(found)}")
    ops.loopback_up()
    ops.file_limit(TEST_FILE_BYTES)
    ops.no_new_privs()
    ops.drop(uid, gid)
    ids = ops.ids()
    if ids != (uid, uid, gid, gid, []): raise SystemExit(f"no test runs: the run's ids are {ids}, not {uid} and {gid}")
    try: ops.regain()
    except PermissionError: pass
    else: raise SystemExit("no test runs: root could be taken back after dropping it")
    ops.enter(copy)
    env = {"PATH": TEST_PATH, "HOME": folder, "TMPDIR": folder, "LANG": "C.UTF-8"}
    ops.execute(["timeout", "-k", str(TEST_KILL_SECONDS), str(seconds), *command], env)


def isolated(step, copy, uid, gid, seconds=TEST_SECONDS, reads=()):
    """The command that runs step (a list of arguments, as test_steps gives it) isolated, with copy as its working
    directory: copy is a full path as it is written (no . or .. part and no / at its end), and its parent folder, not
    the root, is the run's alone, since it is all the run can write. reads are the folders outside SYSTEM_FOLDERS that it
    is given to read, by their full paths, none of them in the run's folder nor holding it. unshare makes network, mount and IPC namespaces of
    its own, and in them this interpreter runs launch (from this file, with -I, so nothing of the copy or of the
    environment is imported), as root until it drops to uid and gid. No other process may run as uid meanwhile: a
    process may signal those of its own user, whatever run they are of."""
    if not UNSHARE: raise SystemExit(f"no test runs: unshare is not on {TEST_PATH}")
    why = refused(uid, gid, copy, seconds, reads, step)
    if why: raise ValueError(f"no test runs: {why}")
    here = os.path.dirname(os.path.abspath(__file__))
    return [UNSHARE, "--net", "--mount", "--ipc", "--", sys.executable, "-I", "-c",
            "import sys; sys.path.insert(0, sys.argv[1]); import review; review.launch(sys.argv[2:])",
            here, str(uid), str(gid), copy, str(seconds), str(len(reads)), *reads, *step]


def own_copy(folder, uid, gid):
    """Gives folder and everything under it to uid and gid, links themselves and never what they lead to, so the run's
    user can write there (a test writes its own files, and the .ts launcher its bundle beside the copy). The folders are
    listed one at a time from a list of their own, as remove_copy lists them. A folder that is a link is refused."""
    if not stat.S_ISDIR(os.lstat(folder.rstrip("/")).st_mode): raise NotADirectoryError(f"not a folder, or a link to one: {folder!r}")
    todo = [folder]
    os.lchown(folder, uid, gid)
    while todo:
        with os.scandir(todo.pop()) as entries:
            for e in entries:
                os.lchown(e.path, uid, gid)
                if e.is_dir(follow_symlinks=False): todo.append(e.path)


PROGRAM_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))   # the checkout of this program
FULL_REQUEST_DOC = "docs/outside-review-api-full-request.md"     # RA (c): the complete review's request, read only
NOTICES_DOC = "docs/outside-review-api-limit-notices.md"         # RA (c): the limit notices
# the SHA-256 of each text as RA (c) holds it (PINS in tests/agents-ra-section.test.ts): a text that is not the one held
# is never sent (#5735 A2 of GPT-6.1 Terra)
HELD_TEXTS = {FULL_REQUEST_DOC: "ad49aed41b913b22bb3d9d3f63bcd687e6450b7ac5991f2c2049d0622db3758b",
              FULL_REQUEST: "2052c3bb14f8fa0cd9bc39a7864d93d04022e5299091135d67a56d7c4027d31b",
              CONFERENCE_REQUEST_READ: "e4dd8b3f5390804423a8d0e1127b4e8dc305dc52a3e24a7aeaeb0e8b0836a9d0",
              CONFERENCE_REQUEST: "816b310c12b77f0ae7b9c39f9692e03ffb77706d6372e8575fcfebe5b1f51058",
              NOTICES_DOC: "6894d293794effb0fed8f04f9d6678fff6ec190c621570862ce507515557e25b"}
# the three reviewers RA (b) names, each with the name the comments give it and the name OpenRouter's price listing
# gives the model (read on 15/12/2026), so a run is published under the model it asked for and the listing confirms the
# model is that reviewer (#5735 A3 of GPT-6.1 Terra, A5 of GPT-6.1 Terra)
REVIEWERS = {"openai/gpt-6.1-terra": ("GPT-6.1 Terra (OpenAI)", "OpenAI: GPT-6.1 Terra"),
             "google/gemini-4-neon": ("Gemini 4 Neon (Google)", "Google: Gemini 4 Neon"),
             "minimax/minimax-m3.1-flash": ("MiniMax M3.1 Flash (MiniMax)", "MiniMax: MiniMax M3.1 Flash")}


def held_text(docs, path):
    """The text at path in docs, this program's own checkout, when its SHA-256 is the one RA (c) holds (HELD_TEXTS)."""
    need(path in HELD_TEXTS, f"{path} is a text RA (c) holds")
    with open(os.path.join(docs, path), "rb") as f: data = f.read()
    need(hashlib.sha256(data).hexdigest() == HELD_TEXTS[path], f"{path} is the text RA (c) holds (its SHA-256)")
    return data.decode("utf-8")


def reviewer_name(model, listing):
    """The name the comments give the reviewer model is, when model is one of the reviewers RA (b) names (REVIEWERS) and
    its price listing (fetch_listing) gives it the name REVIEWERS holds for it (#5735 A3 and A5 of GPT-6.1 Terra)."""
    need(model in REVIEWERS, "the model is a reviewer RA (b) names")
    published, listed = REVIEWERS[model]
    data = listing.get("data") if isinstance(listing, dict) else None
    need(isinstance(data, dict) and data.get("id") == model and data.get("name") == listed,
         f"the price listing gives {model} the name {listed!r}")
    return published


def served_reasons(model, attempts):
    """Why a run asked of model does not count, read from the model that served each attempt (attempts, as call_model
    records them; #5735 A3 of GPT-6.1 Terra): an attempt another model served, and a reply read whole, or an attempt
    that failed after it may have reached the model, as every failure may (reached, attempt_of: a cut stream, a refusal,
    a call past its end, a dropped connection; #5748 A1 of GPT-6.1 Terra, in its review and its conferences), that does
    not say which model served it. A reply whose events name two models fails as it is read (meta), and its attempt keeps that
    it did (two_models), a reason in itself, and the second model (served_also), so the other is a reason whichever came
    first, also when a later attempt is served by the model asked for (#5736 A1 of GPT-6.1 Terra). A model longer than
    MAX_META_CHARS was kept cut (meta), so it is another model whatever the model asked for (#5736 A10)."""
    other = list(dict.fromkeys(m for a in attempts for m in (a.get("served"), a.get("served_also"))
                               if m and (m != model or len(m) > MAX_META_CHARS)))
    unnamed = sum(1 for a in attempts if (a.get("outcome") in ("reply", "empty") or a.get("reached")) and not a.get("served"))
    two = sum(1 for a in attempts if a.get("two_models") or a.get("served_also"))   # a reply that named two models is a reason in itself (#5736 A1)
    reasons = ["atendida por outro modelo que não o pedido: " + ", ".join(other)] if other else []
    if two == 1: reasons.append("1 resposta deu dois modelos diferentes")
    if two > 1: reasons.append(f"{two} respostas deram dois modelos diferentes")
    if unnamed == 1: reasons.append("1 tentativa não diz o modelo que a atendeu")
    if unnamed > 1: reasons.append(f"{unnamed} tentativas não dizem o modelo que as atendeu")
    return reasons


def need_tests(tests):
    """What a review that runs tests gives of them (RA (e)), checked before anything is sent: a dict with most, the most
    runs of the review; uid and gid, the user and the group the tests run as, neither of them root's; packages, the
    folder of the repository's installed packages; and browsers, the folder of its browsers, or None. Each folder is an
    existing one, named from the root and without '..'."""
    need(type(tests) is dict and set(tests) == {"most", "uid", "gid", "packages", "browsers"},
         "tests gives most, uid, gid, packages and browsers")
    need(all(type(tests[k]) is int and tests[k] > 0 for k in ("most", "uid", "gid")),
         "most, uid and gid are whole numbers above zero: no test runs as root")
    need(all(type(p) is str and os.path.isabs(p) and ".." not in p.split(os.sep) and os.path.isdir(p)
             for p in (tests["packages"], *([] if tests["browsers"] is None else [tests["browsers"]]))),
         "packages, and browsers when given, are existing folders, named from the root and without '..'")


def request_text(conference, tests):
    """The path of the request text of a run: of a conference or of a complete review, and with tests or only reading."""
    return ((FULL_REQUEST_READ, FULL_REQUEST), (CONFERENCE_REQUEST_READ, CONFERENCE_REQUEST))[conference][tests]


def isolation_works(runs):
    """Runs one command that does nothing as runs (a TestRuns) runs a test's steps, in a folder of its own, and raises
    SystemExit unless it ends well: a machine where no test can run isolated is found out before a review that needs
    them is paid for, not by its model (RA (e))."""
    work = os.path.join(runs.work_root, "first"); copy = os.path.join(work, "copy")
    os.mkdir(work); os.mkdir(copy)
    os.chmod(work, 0o755)
    own_copy(work, runs.uid, runs.gid)
    with open(os.path.join(work, "output"), "x+b") as out:
        code, limit = runs.runner(["true"], copy, work, out, runs.uid, runs.gid, runs.reads)
        said = output_end(out)
    if code != 0 or limit:
        raise SystemExit(f"no test can run isolated here, so no review was sent: exit code {code}, limit {limit}: {said}")
    remove_run(work)


def review_full(repo, pr, head, base, model, provider, effort, max_tokens, budget, max_turns, by, work, *, state,
                docs=PROGRAM_ROOT, api_url=API_URL, listing_url=LISTING_URL, proxies=None, tests=None, conference=None):
    """One complete review by API, or, with conference, one conference, only reading the code (RA (c)) or, with tests,
    running tests too (RA (e)), from the commits to the comments for the PR, which it gives and does not publish: the
    record of the run (run_record) and its comments (record_comments), in order.
    repo is the repository, pr the PR, head and base full IDs; model the model's name, provider the providers that may
    serve it (a dict: order, allow_fallbacks false and, optionally, data_collection, as call_most asks), effort and
    max_tokens each call's, budget and max_turns the run's caps; by names the publisher, as record_comments writes it,
    and the reviewer is named by the model (reviewer_name), which must be one RA (b) names and the one the price listing
    names so (#5735 A3 and A5); work is an existing folder for the copies, named from the root and without '..' (#5735 A4 of Gemini 4 Neon). The request (full_request) and the limit notice (limit_notice)
    are read from docs, this program's own checkout, never from the PR's copies, and only when each is the text RA (c)
    holds, by its SHA-256 (held_text; #5735 A2); the rounds of reading are the turn cap less one.

    tests is None, or what the tests need (need_tests): the request is then the one with tests, the reviewer has run_test
    (TestRuns), against the system's Redis 7.4 when there is one (redis_server), each run in a folder of its own under
    the copies' folder, removed when it ends, or with the copies when it could not be; the copies' folder can then be
    passed through, not listed, by other users, since the tests' user must reach its run's; and one command is run
    isolated (isolation_works) before anything is sent to the API. Each test's record is in the run's (state's tests).

    conference is None, or what a conference needs (DC (e)): a dict with reviewed, the head of the reviewer's latest
    review that counted; reviews, that reviewer's reviews and conferences of the PR, in order, each an entry as
    review_block writes it; and answer, the author's answer to each finding. The request is then the conference's
    (conference_request), with the PR's diff up to the head reviewed and the diff of the correction, from it to head; the
    copies have revisado/, the head reviewed, too when it runs tests; and the answer, the limit notice, the record and
    the comments are a conference's.

    state, which every caller gives (#5735 A1), is an empty dict that gets what makes the run's record and comments
    (recorded) and the path of the copies' folder, a new name under work with 128 random bits: a name already taken is
    refused and never named. The name is in state, as maybe_copy, before the folder is made (#5735 A8 of Gemini 4 Neon),
    so whenever the folder exists, state names it, and as copy once os.mkdir returned, which
    proves the folder is this call's, with its device and inode (copy_id) beside it, in one step (only for its owner,
    whatever the umask, set inside the cleanup that removes the folder, so its failure never leaves it; #5740 N11 of
    GPT-6.1 Terra, N4 of Gemini 4 Neon); maybe_copy is then taken out, and copy, when state has it, is the one that
    holds. A name taken as os.mkdir runs is refused, its FileExistsError raised, and stays named as maybe_copy, which
    nothing removes: no FileExistsError tells os.mkdir's own refusal apart from the error of a signal's handler raised
    once os.mkdir made the folder, neither by its traceback's frames (a handler written in C adds none) nor by the file
    it names (os.mkdir(root) called again by a handler names root), so state never stops naming a folder that may be
    this call's (#5790, ANTERIOR of #5789 A3 of GPT-6.1 Terra; before, #5761 of Gemini 4 Neon, #5777 finding 1 and N2
    of GPT-6.1 Terra, and #5778).
    A failure or an interruption as the folder is made, or before its device and inode are read, leaves
    maybe_copy: a folder whose owner cannot be proved, which review_full never removes and whoever calls must never
    remove either (#5740 A2 and N9 of GPT-6.1 Terra). An interruption that comes after the run was handed to run_turns
    and before review_full gives the record and the comments (in its last steps, or while it removes the copies or makes
    the record) leaves the run there, for whoever calls to record it with recorded; and a failure or an interruption
    that comes after the folder was named as copy and before review_full took it out of state, once removed, leaves it
    named as copy, with copy_id, for whoever calls to finish by remove_left, which removes it only if it is still there
    and is the folder copy_id names (as far as remove_named says), and only takes it out of state if it is gone already
    (#5735 A1 of GPT-6.1 Terra; #5753 A13 of GPT-6.1 Terra). Nothing here changes a signal's handler.

    Before anything is sent to the API, the model's price listing is read (fetch_listing, at listing_url) and its
    prices taken for exactly the providers asked for (prices_of), the diff is made (make_diff) and the copies of the
    head and the base are written (make_trees) in a new folder under work, which is removed (remove_named) when the
    run ends, however it ends, and then taken out of state (release_copy), save in the cases said above: a failure or
    an interruption that leaves it named as copy for whoever calls to finish, and one as it is made, or before its
    device and inode are read, which leaves it with no owner proved (#5745 N3 of GPT-6.1 Terra). The run (run_turns)
    calls the API at api_url (call_model), with proxies (None: the environment's).
    A run that run_turns leaves by an error after its point of check was made is recorded all the same, with what it
    kept (error_result), and its record and comments are given with the error: a run that sent a call is never left
    out of what is published, whatever ended it. So is one it leaves before its point of check was made, from the
    moment review_full hands the run to it (state's begun), with no call sent: its record says so (unstarted_result;
    #5733, A4 of GPT-6.1 Terra in #5732). An interruption (an error that is not an Exception) is recorded the same way
    and given as the error, for whoever calls to raise it again once the record and the comments are kept. An error
    before the run is handed to run_turns (the listing, the diff, the copies, the request), when nothing was sent to the
    API, is raised as it is. Every
    argument is checked before anything is sent (provider as call_most asks, effort high as RA (b) measured, max_tokens
    a count of tokens, budget and max_turns the caps RunCheck takes, max_turns above one, the model a reviewer RA
    (b) names, by as record_comments writes it, work an existing folder named from the root and without ".." that this
    process can list (os.listdir's own error is raised as it is; #5760 N2 of GPT-6.1 Terra) and that no other user
    can make or rename a folder in, nor rename one in any folder above it (owner_only, #5756, #5798 A3), and the texts
    the ones
    RA (c) holds; #5734 A3, A7 and A8, #5735 A2 to A4), so a wrong one never stops a run that already cost. The
    copy's removal failing, or interrupted, after the run was handed to run_turns does not lose the run: it is given
    as left, and the record and comments are made all the same (#5734 A2).

    Returns (record, comments, error, left): error is None when run_turns returned, or the error it raised; left is
    None when the copy was removed, or the error its removal raised."""
    # every argument the run reads is checked before anything is sent, so a wrong one never stops a run that already
    # cost (#5734 A3, A7 and A8; #5735 A2 to A4): the providers as call_most asks for them, the effort the reviewers
    # were measured at (RA (b)), each call's max_tokens, the caps as RunCheck asks for them, the turn cap above one so
    # that the request has a round of reading, the model, the publisher's name, the copies' folder and the texts, all
    # before the listing is read (#5740 of Gemini 4 Neon)
    need(type(provider) is dict and set(provider) - {"data_collection"} == {"order", "allow_fallbacks"}
         and provider["allow_fallbacks"] is False and type(provider["order"]) is list and provider["order"]
         and all(type(p) is str for p in provider["order"]) and provider.get("data_collection", "deny") in ("deny", "allow"),
         "provider gives the order of providers, with no fallback, as call_most asks")
    need(effort == "high", "the effort is high, the one the reviewers were measured at (RA (b))")
    need(type(max_tokens) is int and max_tokens > 0, "max_tokens is a count of tokens")
    need(type(budget) in (int, float) and math.isfinite(budget) and budget > 0, "budget is a number of dollars above zero")
    need(type(max_turns) is int and max_turns > 1, "max_turns is a number of turns above one: the rounds of reading are one less")
    need(model in REVIEWERS, "the model is a reviewer RA (b) names")   # again with its listing, by reviewer_name
    # the reviewer's name, as record_comments asks of it once the run cost, so a name it refuses never lets a run be paid
    # whose comments cannot be made (#5781)
    need_plain("who", REVIEWERS[model][0])
    need_plain("by", by)
    # named from the root and without "..", as make_trees asks of the copies' folder, so it is refused before the listing
    # is read and state's copy names the same folder wherever the caller is when it reads it (#5740 of Gemini 4 Neon)
    need(type(work) is str and os.path.isabs(work) and ".." not in work.split(os.sep) and os.path.isdir(work),
         "work is an existing folder, named from the root and without '..'")
    # a folder this process can list, as remove_named needs to read that the copies' folder is gone, so a folder that
    # can be written but not listed is refused before anything is sent, not found out once the run cost (#5760 of
    # GPT-6.1 Terra): os.listdir's own error is raised as it is, never taken for another, so neither the system's
    # reason nor an error a signal handler raised in it is lost (#5760 N2 of GPT-6.1 Terra)
    os.listdir(work)
    # a folder of this user in which no other user can make or rename a folder, under folders in which no other user
    # can rename one, since the copies' folder is removed by its path (remove_named): one another user could rename,
    # or make at its name once it is gone, with a folder of theirs, would have their folder removed (#5756, N8 of
    # GPT-6.1 Terra in #5755; #5798 A3 of Gemini 4 Neon)
    need(owner_only(work), WORK_UNSAFE)
    need(type(state) is dict and not state, "state is an empty dict")
    if tests is not None: need_tests(tests)
    need(conference is None or type(conference) is dict and set(conference) == {"reviewed", "reviews", "answer"}
         and type(conference["answer"]) is str, "conference gives reviewed, reviews and answer")
    confers = conference is not None
    template = held_text(docs, request_text(confers, tests is not None))
    notice = limit_notice(held_text(docs, NOTICES_DOC), confers)
    ending = []
    listing = fetch_listing(model, proxies=proxies, url=listing_url, ending_failures=ending)
    if ending: raise SystemExit("the listing's child may still run: " + "; ".join(map(str, ending)))
    who = reviewer_name(model, listing)
    cheapest, dearest = prices_of(listing, provider["order"])
    reviewed, most = conference["reviewed"] if confers else None, None if tests is None else tests["most"]
    if confers: first = conference_request(template, pr, head, reviewed, base, max_turns - 1, most, conference["reviews"],
                                           conference["answer"], make_diff(repo, base, reviewed), make_diff(repo, reviewed, head))
    else: first = full_request(template, pr, head, base, max_turns - 1, most, make_diff(repo, base, head))
    root = os.path.join(work, "api-review-" + secrets.token_hex(16))
    # a name already taken is never named in state, so the caller's cleanup by state's copy never reaches a folder that
    # is not this call's (#5740 A2 of GPT-6.1 Terra); mkdir refuses one taken after this look, as below
    if os.path.lexists(root): raise FileExistsError(f"the copies' folder is taken: {root!r}")
    # the reviewer's tools are made before the folder exists and before the run is marked begun, so an error or an
    # interruption making them is raised as it is, with no run recorded and no folder to remove (#5816, of GPT-6.1 Terra
    # in the weekly test of 21/12/2026; #5825 A1 of GPT-6.1 Terra)
    commits = {"head": head, "base": base, **({"revisado": reviewed} if confers and tests is not None else {})}
    runs = None if tests is None else TestRuns(repo, commits, os.path.join(root, "runs"), tests["packages"], tests["uid"],
                                               tests["gid"], most, isolated_runner, redis_server(), tests["browsers"])
    tools = Tools(root) if runs is None else Tools(root, tuple(commits), runs)
    messages, attempts, kept, error = [], [], {}, None
    names = set(cheapest)   # the names the listing gives the providers the run lets serve the model
    # the name is put in state as maybe_copy before the folder may exist, so state names it whenever it exists (#5735 A8
    # of Gemini 4 Neon), and as copy only once os.mkdir returned, which proves the folder is this call's: an interruption
    # in between leaves maybe_copy, a folder whose owner cannot be proved, which nothing here removes and whoever calls
    # must never remove either, but which state never loses (#5740 A2 and N9 of GPT-6.1 Terra)
    state.update(maybe_copy=root, kept=kept, messages=messages, attempts=attempts, of=(pr, head, base, model), by=by,
                 who=who, providers=sorted(names), tests=None if runs is None else runs.records, reviewed=reviewed)
    # a name taken as os.mkdir runs stays named as maybe_copy, which nothing removes: no FileExistsError tells
    # os.mkdir's own refusal apart from a signal's handler's error raised once os.mkdir made the folder, neither by its
    # frames (a handler written in C adds none) nor by its file (os.mkdir(root) called again names root), so state
    # never stops naming a folder that may be this call's (#5790; before, #5761, #5777 and #5778)
    os.mkdir(root, 0o700)
    # named as copy with its device and inode in one step: a failure or an interruption before leaves maybe_copy alone,
    # a folder whose owner cannot be proved, which nothing removes (#5740 A2 and N9 of GPT-6.1 Terra)
    state.update(copy=root, copy_id=copy_id(root))
    try:
        # inside the try whose finally removes the folder, so a failure or an interruption here never leaves it
        # (#5740 N11 of GPT-6.1 Terra, N4 of Gemini 4 Neon)
        del state["maybe_copy"]
        os.chmod(root, 0o700)   # whatever the umask, the folder is its owner's to write in (#5740 A3 of GPT-6.1 Terra)
        make_trees(repo, head, base, root, commits.get("revisado"))
        if runs is not None:
            os.mkdir(runs.work_root)
            for folder in (root, runs.work_root): os.chmod(folder, 0o711)   # the tests' user passes through, and lists neither
            isolation_works(runs)
        def call(next_body, attempts_, price):
            # a reply that a provider the run did not ask for served, or another model, or that does not say which
            # provider or model served it, is not bounded by the prices the run checks its cost against (#5745 A1 and
            # A2 of GPT-6.1 Terra): the run stops before the next attempt is sent, the first of a call or one tried again, and
            # before the wait for one tried again, and does not count (recorded); a reply call_model gives is given to
            # run_turns, which keeps it, so what the reviewer wrote in it is in the record and the comments (#5740 A1 of
            # GPT-6.1 Terra, N8 of GPT-6.1 Terra and N1 and N2 of Gemini 4 Neon), and an empty one, which call_model would
            # try again, stays only as its attempt in the record (#5745 N2 of GPT-6.1 Terra)
            def body(sent):
                outside(names, model, sent)
                return next_body(sent)
            def wait(seconds):
                outside(names, model, attempts_)
                time.sleep(seconds)
            return call_model(body, attempts_, price, sleep=wait, url=api_url, proxies=proxies)
        try:
            # the run is handed to run_turns: from here it is recorded however it ends, also when it ends before its
            # point of check is made, with no call sent, at a point of check of its caps and prices at which no call is
            # given, made before, so the record never makes one (unstarted_result; #5733, A4 of GPT-6.1 Terra in #5732)
            state["begun"] = RunCheck(budget, max_turns, dearest, None)
            state["result"] = run_turns(first, tools, confers, model, provider, effort, max_tokens, budget, max_turns,
                                        dearest, cheapest, notice, messages, attempts,
                                        first_line(pr, head) if confers else None, call=call, kept=kept)
        except BaseException as e:
            if "begun" not in state: raise
            error = state["error"] = e
    finally:
        left = None
        try:
            # removed only while it is the folder copy_id names, and taken out of state only once remove_named
            # returned: a failure or an interruption before leaves it named as copy, with copy_id, for whoever calls
            # to finish by remove_left, which takes it out of state once a listing shows it gone, so a folder that is
            # gone is never removed by its name, and one still there is never lost (#5753 A13; #5758 A1 and N10 of
            # GPT-6.1 Terra)
            remove_named(root, state["copy_id"])
            release_copy(state)
        except BaseException as e:
            if "begun" not in state: raise
            left = e   # the run is recorded all the same, and whoever calls raises this once they are kept (#5734 A2)
    return (*recorded(state), error, left)


def outside_providers(names, attempts):
    """The providers that served an attempt (attempts, as call_model records them), the one its reply named first and the
    second, when it named two (provider_also), that are not among names, the providers the run lets serve the model, by
    the names its listing gives them (prices_of), in order, once each."""
    return list(dict.fromkeys(p for a in attempts for p in (a.get("provider"), a.get("provider_also"))
                              if p is not None and p not in names))


def unnamed_providers(attempts):
    """How many attempts read a reply whole (a reply or an empty one), or failed after they may have reached the model
    (reached, as served_reasons reads them), that do not say which provider served them: it may be one the run did not
    ask for, at prices the run did not read (#5745 A2, #5748 A1 of GPT-6.1 Terra)."""
    return sum(1 for a in attempts if (a.get("outcome") in ("reply", "empty") or a.get("reached")) and not a.get("provider"))


def outside(names, model, attempts):
    """Stops the run (RuntimeError), before its next attempt is sent, once an attempt was served by a provider the run
    did not ask for (outside_providers), or by more providers than its attempt keeps (providers_past), one of which the
    run cannot see and so cannot say it asked for, or read a reply whole, or failed after it may have reached the model
    (reached), that does not say which provider served it (unnamed_providers), or once a reply was served by another model than
    model, the one asked for, or does not say which (served_reasons): the cost the run checks is bounded by the prices of its own providers for its own model
    alone (#5740 A1, #5745 A1 and A2, #5748 A1 of GPT-6.1 Terra)."""
    other = outside_providers(names, attempts)
    if other: raise RuntimeError("a reply was served by a provider the run did not ask for, whose cost the run's prices do"
                                 " not bound: " + ", ".join(repr(p[:MODEL_NAME_CUT]) for p in other))
    if any(a.get("providers_past") for a in attempts):
        raise RuntimeError("a reply named more providers than its attempt keeps, one of which the run cannot say it asked for")
    if unnamed_providers(attempts):
        raise RuntimeError("a reply does not say which provider served it, so the run cannot say it asked for it")
    if served_reasons(model, attempts):
        raise RuntimeError("a reply was served by another model than the one asked for, or does not say which, whose cost"
                           " the run's prices do not bound")


def provider_reasons(names, attempts):
    """Why a run does not count, from the provider that served each attempt: one served by a provider the run did not
    ask for (outside_providers), whose cost the run's prices do not bound, and a reply that named more providers than
    its attempt keeps (providers_past), one of which may be such a provider (#5740 A1 of GPT-6.1 Terra)."""
    other = outside_providers(names, attempts)
    past = sum(1 for a in attempts if a.get("providers_past"))
    unnamed = unnamed_providers(attempts)   # #5745 A2 of GPT-6.1 Terra
    reasons = ["atendida por um fornecedor que a execução não pediu, cujo custo os preços pedidos não limitam: " + ", ".join(other)] if other else []
    if past == 1: reasons.append("1 resposta deu mais fornecedores que os dois que o registro guarda, e algum pode não ter sido pedido")
    if past > 1: reasons.append(f"{past} respostas deram mais fornecedores que os dois que o registro guarda, e algum pode não ter sido pedido")
    if unnamed == 1: reasons.append("1 tentativa não diz o fornecedor que a atendeu, e ele pode não ter sido pedido")
    if unnamed > 1: reasons.append(f"{unnamed} tentativas não dizem o fornecedor que as atendeu, e algum pode não ter sido pedido")
    return reasons


def recorded(state):
    """The record and the comments of the run review_full keeps in state (a dict review_full filled), once it handed
    the run to run_turns (begun): from the result run_turns gave, or else from what it kept, with the error that ended
    it (state's error, or, when the run ended by an interruption that left review_full before that was kept, an
    interruption), by error_result, or, when it ended before its point of check was made, so with no call sent, by
    unstarted_result (#5733). review_full makes them so, and whoever calls makes them so when an interruption left
    review_full before it gave them (#5735 A1). The reviewer is the one review_full named by its listing
    (reviewer_name). A run that a model other than the one asked for served, or with a reply read whole, or an attempt
    that failed after it may have reached the model (reached), that does not say which model served it, does not count:
    the record says so among the reasons (not_counted, by served_reasons), and the comments with it
    (#5735 A3)."""
    need(type(state) is dict and type(state.get("kept")) is dict and "begun" in state,
         "the run was handed to run_turns")
    # the error is told from none by identity, never by its truth, which an error can define (#5799 A1 of GPT-6.1 Terra)
    ended = state.get("error")
    if ended is None: ended = KeyboardInterrupt()
    if "run" in state["kept"]: result = state.get("result") or error_result(state["kept"], ended)
    else: result = unstarted_result(state["begun"], ended)   # ended before its point of check: no call was sent (#5733)
    record = run_record(result, state["messages"], state["attempts"], *state["of"], state.get("reviewed") is not None, state.get("tests"))
    # a reply that another model served, or that does not say which served it, is never published as the review of the
    # model asked for (#5735 A3)
    record["not_counted"].extend(served_reasons(record["model"], state["attempts"]))
    # nor one that a provider the run did not ask for served, whose cost the run's prices do not bound (#5740 A1)
    record["not_counted"].extend(provider_reasons(state["providers"], state["attempts"]))
    # and its cost is then shown with no maximum: the prices the run read do not bound it (#5740 A1 of GPT-6.1 Terra)
    other = outside_providers(state["providers"], state["attempts"])
    if other: record["cost_unbounded"] = other
    # so is it when a reply does not say which provider served it, or another model served one, or one does not say
    # which, since the prices the run read are its own providers' for its own model (#5745 A1 and A2 of GPT-6.1 Terra)
    if unnamed_providers(state["attempts"]): record["cost_unnamed_provider"] = True
    if served_reasons(record["model"], state["attempts"]): record["cost_other_model"] = True
    return record, record_comments(record, result["answer"], state["who"], state["by"],
                                   request_text(record["conference"], record["tests"] is not None), state.get("reviewed"))


def json_value(value):
    """value as JSON reads it: a cost said as a number no float holds exactly (Inexact) as its text, as record_comments
    writes it, and a number that is not finite (a cost that overflowed a float), which JSON does not have, as its text
    too ("inf"), never as Infinity, at any depth (#5734 A9 of Gemini 4 Neon)."""
    if isinstance(value, Inexact): return value.text
    if isinstance(value, float) and not math.isfinite(value): return str(value)
    if isinstance(value, dict): return {k: json_value(x) for k, x in value.items()}
    if isinstance(value, (list, tuple)): return [json_value(x) for x in value]
    return value


def run_json(record, comments):
    """The run as main writes it to stdout: one JSON text, {"record": the record, "comments": each comment as it is
    to be published, in order}, ending with a line end. A value JSON does not have is written as its text (json_value;
    another one, such as a fraction, as str gives it), and every character past ASCII as its escape, so the text is
    ASCII and any stdout writes it as it is. The text is one object, so a part of it cut before its closing brace is
    never JSON: an output cut short is never read as a run (#5762, the folder of files it replaces)."""
    need(type(comments) is list and all(type(c) is str for c in comments), "the comments are a list of texts")
    run = {"record": json_value(record), "comments": comments}
    return json.dumps(run, ensure_ascii=True, indent=1, allow_nan=False, default=str) + "\n"


# the line before the run's JSON on stderr when stdout may not have taken it whole
STDOUT_CUT = "the run's JSON may not have been written whole to stdout; it follows whole\n"
UNREADABLE = "(its message could not be read)"


def described(e):
    """The type of e and the first 500 characters of its message, as stderr tells an error. An error whose message
    cannot be made (its __str__ raises) is described by its type and UNREADABLE, so describing an error never raises
    an error of its own in place of the one that ended the run (#5766 A3 of GPT-6.1 Terra)."""
    try: return f"{type(e).__name__}: {str(e)[:500]}"
    except Exception: return f"{type(e).__name__}: {UNREADABLE}"


def wait_writable(out):
    """Waits until the file under out, a binary stream, can take more bytes, or its other end was closed, as a write to
    it would if it blocked. It uses poll, which takes any file number (select takes none above 1023; #5764 N1 of Gemini
    4 Neon), as wait_on does."""
    waiter = select.poll()
    waiter.register(out.fileno(), select.POLLOUT)
    waiter.poll()


def full_for_now(out, error, call):
    """Raises error, a BlockingIOError caught as call wrote to or flushed out, a binary stream, unless it says that
    out's file takes no more for now: only when call itself raised it (raised_by) and the file is non-blocking. One
    from a blocking file, or one a signal's handler raised, also on a non-blocking file, came from elsewhere and goes
    on as it came (#5764 N3 and A4 of GPT-6.1 Terra)."""
    if os.get_blocking(out.fileno()) or not raised_by(error, call): raise error


def write_whole(stream, text):
    """Writes text whole to stream and flushes it. A write to a file opened non-blocking can take only part of the
    bytes and return, with no error when Python runs unbuffered (-u), which left a run cut short on stdout with exit
    code 0 (#5764 MÉDIO of GPT-6.1 Terra): so the bytes go to stream's binary layer, the part each write took is
    counted (what it returns, None when it took nothing, or the characters_written of BlockingIOError), and when the
    file takes no more, the rest waits until it can (wait_writable), as a blocking write would; flushing waits the
    same way. A BlockingIOError is taken for a full file only when the write or the flush itself raised it and the
    file is non-blocking (full_for_now). A stream with no binary layer (a test's) takes the text as it is."""
    out = getattr(stream, "buffer", None)
    if out is None:
        stream.write(text)
        stream.flush()
        return
    def flushed(flush):
        while True:
            try: return flush()
            except BlockingIOError as e:
                full_for_now(out, e, flush)
                wait_writable(out)
    flushed(stream.flush)   # what the text layer holds goes first
    data = memoryview(text.encode(getattr(stream, "encoding", None) or "utf-8", "backslashreplace"))
    while data:
        try: took = out.write(data)
        except BlockingIOError as e:
            full_for_now(out, e, out.write)
            took = e.characters_written
        if not took: wait_writable(out)
        data = data[took or 0:]
    flushed(out.flush)


def provider_json(text):
    """--provider as JSON, each name given once at any depth and with no NaN or Infinity (#5734 A8 of Gemini 4 Neon)."""
    return json.loads(text, object_pairs_hook=unique_names, parse_constant=not_json)


def tests_json(text):
    """--tests as JSON, read as --provider is; null, which review_full takes for a review with no tests, is refused, so
    a review asked for with --tests is never paid for without them."""
    tests = provider_json(text)
    if tests is None: raise ValueError("--tests gives what the tests need")
    return tests


def conference_file(path, pr):
    """What a conference of the PR pr needs, as review_full takes it, from the file at path: a JSON text with reviewed,
    the head reviewed; answer, the author's answer; and reviews, a list, in order, of what the reviewer wrote before,
    each with kind, head and text, and why and by_api when it has them, as review_block takes them. A file, since the
    reviews of one PR can be longer than an argument of a command may be. A name given twice, or one a
    review does not have, is refused here, and the file's other names by review_full, before anything is sent."""
    with open(path, encoding="utf-8") as f: given = provider_json(f.read())
    need(type(given) is dict and type(given.get("reviews")) is list, "the conference's file is an object with reviews, a list")
    for x in given["reviews"]:
        need(type(x) is dict and {"kind", "head", "text"} <= set(x) <= {"kind", "head", "text", "why", "by_api"}
             and type(x["kind"]) is str and type(x["text"]) is str,
             "each review of the conference's file gives kind, head and text, and why and by_api when it has them")
    return {**given, "reviews": [review_block(pr=pr, **x) for x in given["reviews"]]}


def main(argv, api_url=API_URL, listing_url=LISTING_URL, proxies=None):
    """The command line: "full", one complete review by API, or "conference", one conference, from what its file gives
    (conference_file, read before anything is sent), each by review_full, with the run's record and comments written
    to stdout as one JSON text (run_json), for whoever runs the command to keep where it wants; it writes no file and
    publishes nothing (#5762: a folder of files written whole whatever stops them was the source of every finding of
    #5734, #5753 and #5762, so the command line leaves where the run is kept to its caller). review_full checks every
    argument before anything is sent: a --work that does not exist, or that this process cannot list, is refused then.
    The run's JSON is made before anything is written and then written to stdout once, never twice: when writing or
    flushing it raises, whatever stopped it (an error, or an interruption as it is written), the same text goes whole to
    stderr, after a line that says stdout may not have taken it whole, and the error is raised again (#5753 A8 of
    GPT-6.1 Terra), so a run that cost money is not lost while one of the two takes it; when stdout had taken it whole
    (the error or the interruption came as it was flushed, also in the writing that follows an interruption before it),
    the two hold the same text, once each, which whoever reads them sees is one run (#5763 of GPT-6.1 Terra). main
    changes no signal's handler (#5760): a signal handler can raise between any two steps of Python code, so a second
    interruption, as the text goes to stderr, can leave the run only in what stdout took, which is never JSON when it is
    cut (run_json); a SIGTERM raises only when the process runs main through cli.
    When review_full raises before it hands the run to run_turns, nothing was sent:
    the copies' folder that state still names as copy is finished (remove_left: removed while it is the folder of
    copy_id, or taken out of state when a listing shows it gone; #5735 A8), while a folder state names only as
    maybe_copy, which may not be this run's, is never removed, only named on stderr (#5753 A4). When an interruption
    leaves review_full after it handed the run to run_turns (#5735 A1; #5733), or comes after it gave the run and
    before its JSON began to be written (#5753 of GPT-6.1 Terra), the run is written from what review_full kept
    (recorded), unless it began to be written, the copy is finished the same way, even when writing fails (#5753 A3),
    and the interruption is raised again. main finishes the copy only while state names it as copy, which review_full
    stops doing once it removed it: one it still names after the run was handed to run_turns (its removal failed or was
    interrupted) is finished by main by remove_left, also when the run ended without an interruption, which never
    removes another folder that took its name (#5755 of GPT-6.1 Terra; #5753 A13 and #5759); a failure of it is told
    once on stderr, and an interruption in it is told as one and raised again, never taken for a failure nor lost (#5762
    A3); the folder
    named only as maybe_copy is named on stderr whatever happens. The review, the writing and the finishing are one
    run of steps in one try, with no try ending between them, so no instruction between the writing and the finishing
    is outside main's handling, also a NOP that a trace may interrupt: an interruption that comes anywhere between them
    still has the copy finished, or said to be left (#5765 A1 of GPT-6.1 Terra). A notice that may have to be said
    again, as an interruption or an error came once it began to be written, is said again on a line of its own that
    says only what is known, that a notice of it may have been written above, whole or in part, never what did not
    happen (#5765 N2, A4, N4 and N5 of GPT-6.1 Terra). The reviewer is named by the model and its price
    listing (reviewer_name). --provider and --tests are read as JSON with each name once and no NaN
    or Infinity; without --tests the review only reads the code, and with it the reviewer runs tests too (RA (e)). Returns 0 when the
    run counts as far as the run shows (its record's not_counted is empty), 1 when it does not; once the run is
    written, it raises again an interruption that ended the run, or one that came as the copy was removed, or else, when
    the copy is still left, the error of its removal by review_full (#5734 A2)."""
    import argparse
    parser = argparse.ArgumentParser(prog="review.py", description="A review by API (RA (c)). It publishes nothing.")
    sub = parser.add_subparsers(dest="command", required=True)
    kinds = [sub.add_parser(name, help=f"one {what}, from the commits to the comments, written to stdout as one JSON text")
             for name, what in (("full", "complete review"), ("conference", "conference"))]
    for name, kind, what in (("--repo", str, "the repository"), ("--pr", int, "the PR's number"),
                             ("--head", str, "the head, a full ID"), ("--base", str, "the base, a full ID"),
                             ("--model", str, "the model, as OpenRouter names it"),
                             ("--provider", provider_json, "the providers, as JSON: order, allow_fallbacks false"),
                             ("--effort", str, "the reasoning effort"), ("--max-tokens", int, "each call's max_tokens"),
                             ("--budget", float, "the run's cost cap, in dollars"),
                             ("--max-turns", int, "the run's turn cap"),
                             ("--by", str, "who publishes"), ("--work", str, "an existing folder for the copies")):
        for run in kinds: run.add_argument(name, type=kind, required=True, help=what)
    for run in kinds:
        run.add_argument("--tests", type=tests_json, help="what the tests need, as JSON: most, uid, gid, packages and"
                         " browsers (need_tests); without it, the reviewer only reads the code")
    kinds[1].add_argument("--from", dest="given", required=True, help="the file with what the conference needs, as JSON:"
                          " reviewed, reviews and answer (conference_file)")
    args = parser.parse_args(argv)
    conference = conference_file(args.given, args.pr) if args.command == "conference" else None
    # began: the run's JSON, once it began to be written, so it is never written twice to stdout; whole: stdout took
    # it whole
    state, began, whole = {}, [], []
    # what stderr was told of the run ("run"), of the copy ("copy") and of the folder named only as maybe_copy
    # ("maybe"): "begun" once its
    # notice began to be written, "done" once it was written whole or there was nothing to say. A notice said again,
    # as an interruption or an error came once it began, before it was marked done, starts a line of its own and says
    # only that a notice of it may have been written above, whole or in part: whether any of it was written, or all,
    # cannot be known from here (#5765 N2, A4, N4 and N5 of GPT-6.1 Terra)
    told = {}
    def say(key, text):
        again = REPEATED_NOTICE if key in told else ""
        told[key] = "begun"
        write_whole(sys.stderr, again + text)
        told[key] = "done"
    def name_maybe(ended=None):
        # a folder state names only as maybe_copy may be another's: it is never removed, only named, for whoever runs
        # the command to look at; one state also names as copy is this run's, removed by whoever has it (#5753 A4 of
        # Gemini 4 Neon); after the run was handed to run_turns, it is a copy whose removal failed or was interrupted
        # (#5753 A13; #5812 A4 of Gemini 4 Neon); while ended, the error or interruption that ended the run, is raised,
        # an error of that writing never takes its place: it is added to its notes, with the folder, once, as its notes
        # themselves say, which are set here in one instruction, so no interruption can come between the note and a mark
        # of it (#5793 LEVE and A6, N12, of GPT-6.1 Terra); the notice is tried twice, as the copy is finished and again
        # in main's handling of what ended the run, so an interruption before the note is added, or a refusal of stderr
        # that does not last, still has it on stderr; when stderr refuses both, the folder is only in the notes, which
        # Python 3.10 does not print (#5793 N7, N8 and A7, N13, of GPT-6.1 Terra, N1 of Gemini 4 Neon)
        if told.get("maybe") == "done": return
        if "copy" not in state and state.get("maybe_copy") and os.path.lexists(state["maybe_copy"]):
            try:
                say("maybe", "a folder for the copies may be left, not removed since it may not be this"
                             f" run's: {state['maybe_copy']!r}\n")
            except Exception as e:
                if ended is None: raise
                # what is known: the notice failed, which may be once stderr took it whole, as when flushing fails,
                # so the note never says that stderr does not have it (#5796 A17, MÍNIMO of GPT-6.1 Terra)
                said = (f"a folder for the copies may be left, not removed since it may not be this run's:"
                        f" {state['maybe_copy']!r}; its notice on stderr failed and may not be there whole")
                def unnoted():
                    # the notes, while they are a list without the note, else None: notes that cannot be read never
                    # take ended's place (#5794 A9): notes that are not a list (None, a number, a list's subclass, an
                    # iterator that may never end) are neither read nor added to, and ended is raised as it is; a list
                    # is read without running code of its own: a note kept as a subclass of str by str's own
                    # startswith, so it is still found (#5794 A10), its type its real one, never what its __class__
                    # says, which may claim str or raise (#5794 A11)
                    try: notes = getattr(ended, "__notes__", [])
                    except Exception: return None
                    if type(notes) is not list: return None
                    if any(issubclass(type(n), str) and str.startswith(n, said) for n in notes): return None
                    return notes
                # read before stderr's error is described, so a note already added never has it described again, as
                # describing runs that error's own code, which may never end (#5795 A16, N5 of GPT-6.1 Terra)
                if unnoted() is None: return
                note = f"{said}: {described(e)}"
                # read again once it is described, as its code may change them (#5795 A13, N2 of GPT-6.1 Terra), and
                # set from that list, never from another read, which may give what is not a list (#5795 A12 of
                # GPT-6.1 Terra); as noted does, an exception that takes no attribute keeps no note
                notes = unnoted()
                if notes is None: return
                try: ended.__notes__ = [*notes, note]
                except Exception: pass
        else: told["maybe"] = "done"
    def copy_said():
        # named on stderr, with its device and inode, when it may be left, for whoever runs the command to find it
        # among other runs' copies in --work and to tell it from a folder that took its name later (#5764 LEVE and N1
        # of GPT-6.1 Terra)
        ident = " (device {}, inode {})".format(*state["copy_id"]) if state.get("copy_id") else ""
        return repr(state["copy"]) + ident
    def tell(copy, e, removing=True):
        # written by write_whole, as the run is (#5764 N2 of Gemini 4 Neon); after a notice of the copy that began and
        # may be cut, the line says so and that the copies may be left, never that their removal was interrupted; so
        # does a notice from main's own handling (removing false), which cannot know what came before it: a removal
        # that failed, one that was interrupted, or none tried (#5766 LEVE of Gemini 4 Neon)
        why = described(e)
        if told.get("copy") == "begun" or not removing: say("copy", f"the copies at {copy} may be left: {why}\n")
        elif isinstance(e, Exception): say("copy", f"the copies at {copy} were not removed: {why}\n")
        else: say("copy", f"the copies' removal was interrupted, so the copies at {copy} may be left: {why}\n")
    started = []   # finish began, so main's handling does not begin it again
    def finish(ended=None):
        started.append(True)
        # the copy review_full still names as copy, when its own removal failed or was interrupted (#5755 of GPT-6.1
        # Terra), is finished by remove_left: removed while it is the folder of copy_id, or taken out of state when a
        # listing shows it gone, never another folder that took its name (#5753 A13; #5760); a failure is told once,
        # and an interruption is told and raised again, so main never returns as if none came (#5762 A3 of GPT-6.1
        # Terra and Gemini 4 Neon); the folder named only as maybe_copy is named whatever happens
        try:
            if "copy" in state:
                copy = copy_said()   # before remove_left, which takes the copy out of state once it is removed
                try: remove_left(state)
                except BaseException as e:
                    tell(copy, e)
                    # by the type, not isinstance, as main does with what ended the run (#5812 N1 of Gemini 4 Neon)
                    if not issubclass(type(e), Exception): raise
        finally: name_maybe(ended)
    def noted(ended, note):
        # added to the notes of what is raised in its place (__notes__, which Python prints from 3.11 on and which
        # add_note fills; set here as a list, so 3.10 keeps it too; #5766 N5 and N7 of GPT-6.1 Terra); notes that
        # are not a list (None, a number, a list's subclass, an iterator that may never end) are neither read nor
        # added to, as in name_maybe, so reading them never hangs main nor raises in place of ended (#5797, of Gemini
        # 4 Neon in #5796)
        try:
            notes = getattr(ended, "__notes__", [])
            if type(notes) is list: ended.__notes__ = [*notes, note]
        except Exception: pass   # an exception that takes no attribute keeps no note; it is still raised
    def write(record, comments):
        text = run_json(record, comments)   # made before anything is written, so the same text goes to stderr
        try:
            began.append(text)   # inside the try, so an interruption once it is set still sends the run to stderr
            write_whole(sys.stdout, text)
            whole.append(True)
        except BaseException as cut:
            # the run cost money: when stdout cannot take it whole, it goes whole to stderr, so it is never lost while
            # stderr takes it (#5753 A8 of GPT-6.1 Terra); not before began is set, when nothing went to stdout and
            # main writes the run itself, once, never sending it to stderr first as though stdout had failed (#5766
            # MÉDIO of Gemini 4 Neon); said as a notice, so a second one, from main's handling of an interruption
            # that came before this one was written whole, says the first may be cut; an error of that writing never
            # takes the place of what stopped stdout, which is raised, with the error in its notes when they are a list
            # (noted; notes that are not a list are left as they are, #5815 of GPT-6.1 Terra), and, while whole is
            # not set (it is set once the text is written whole and flushed), main's handling sends the run to stderr
            # again (resend), also when stdout took the text whole and its flush failed; once whole is set, the run is on
            # stdout and is not sent again (#5767 LEVE, N3 and N5 of GPT-6.1 Terra), also by an interruption that comes
            # once whole is set and before write returns (#5776 LEVE of GPT-6.1 Terra)
            if began and not whole:
                try: say("run", STDOUT_CUT + text)
                except Exception as e: noted(cut, f"the run's JSON could not be written to stderr: {described(e)}")
            raise
    def resend(ended):
        # the run began to be written to stdout, which did not take it whole, and an interruption came before stderr
        # took it whole, after an error of stdout (#5766 MÉDIO of Gemini 4 Neon), also in main's own writing of it
        # (#5766 N6 of GPT-6.1 Terra): it goes to stderr again; an error of that writing never takes the place of what
        # ended the run, which is raised, and is added to its notes when they are a list (noted; #5766 N5 and N7 of
        # GPT-6.1 Terra; notes that are not a list are left as they are, #5815 of GPT-6.1 Terra)
        if began and not whole and told.get("run") != "done":
            try: say("run", STDOUT_CUT + began[0])
            except Exception as e: noted(ended, f"the run's JSON could not be written to stderr again: {described(e)}")
    # the review, the writing and the finishing are steps of one try body, with no try ending between them: the end of
    # a try leaves a NOP that no handler covers, which a trace can interrupt, so an interruption between the writing
    # and the finishing would leave main with the copy neither finished nor told (#5765 A1 of GPT-6.1 Terra)
    try:
        try:
            record, comments, error, left = review_full(args.repo, args.pr, args.head, args.base, args.model,
                                                        args.provider, args.effort, args.max_tokens, args.budget,
                                                        args.max_turns, args.by, args.work, tests=args.tests, conference=conference, api_url=api_url,
                                                        listing_url=listing_url, proxies=proxies, state=state)
            write(record, comments)
            finish()
        except BaseException as ended:
            # before the run is handed to run_turns nothing was sent, so nothing is written; after (#5733), an
            # interruption left review_full before it gave the run (#5735 A1), or came after it gave it and before its
            # JSON began to be written (#5753 of GPT-6.1 Terra): the run is written all the same, from what review_full
            # kept (recorded), unless it began to be written; the copy is finished however the review and the writing
            # end, unless finish began: before the run is handed to run_turns (the copies' folder an interruption left,
            # which state names from before it is made; #5735 A8), even when writing fails (#5753 A3 of Gemini 4 Neon),
            # and once the run is written; the interruption, or the error, is raised again
            try:
                try:
                    if "begun" in state and not began: write(*recorded(state))
                except BaseException as failed:
                    resend(failed)
                    raise
                resend(ended)
            finally:
                if not started: finish(ended)
            raise
    except BaseException as e:
        if "copy" in state and told.get("copy") != "done": tell(copy_said(), e, removing=False)
        name_maybe(e)
        raise
    # by the type, not isinstance, so an interruption that only says it is an Exception is raised again, never taken
    # for an error (#5812 A1 of GPT-6.1 Terra)
    if error is not None and not issubclass(type(error), Exception): raise error
    if left is not None and (not issubclass(type(left), Exception) or "copy" in state): raise left
    return 0 if not record["not_counted"] else 1


REPEATED_NOTICE = "\na notice of this may have been written above, whole or in part: "


class Terminated(BaseException):
    """What a SIGTERM raises while cli runs main, as a Ctrl+C raises KeyboardInterrupt."""


def terminated(signum, frame):
    raise Terminated()


def cli(argv, **kwargs):
    """The command line as its process runs it: main, with SIGTERM given a handler that raises Terminated, as Python's
    own SIGINT handler raises KeyboardInterrupt, so a SIGTERM that comes once a call cost money stops the run as a
    Ctrl+C does: main writes the run and finishes the copy, instead of the process ending at once with neither (#5763
    MÉDIO of GPT-6.1 Terra); main's removal of the copy that fails or is interrupted, also by another SIGTERM, is told
    on stderr and may leave the folder, while a failed removal by review_full that main then finishes is not told, as
    no copy is left (main; #5763 A4 of GPT-6.1 Terra). The handler it found is put back when main ends. A SIGTERM
    before the handler is given ends the process before anything is sent. No other handler is changed, and none
    defers a signal (#5760), but while a test runs (HeldBack, in run_limited), between two looks at it."""
    old = signal.signal(signal.SIGTERM, terminated)
    try: return main(argv, **kwargs)
    finally: signal.signal(signal.SIGTERM, old)


def isolated_runner(step, copy, folder, out, uid, gid, reads):
    """Runs one step of a test's run for real: isolated, as uid and gid, given reads to read (isolated), in control groups
    of its own, with folder's disk and the step's time watched (run_limited), which removes the groups after; its stdout and stderr go together to out.
    Returns (exit code, the limit passed or None): a step timeout ended at TEST_SECONDS passed the time limit too."""
    start = time.monotonic()
    code, limit = run_limited(isolated(step, copy, uid, gid, reads=reads), copy, folder, out, out)
    return code, limit or ("time" if code != 0 and time.monotonic() - start >= TEST_SECONDS else None)


def step_label(step):
    """How a step of test_steps is named to the model and in the record: the check of the copy's links in words, the
    launcher by its name, what runs a test against a Redis of its own in words, any other command as it is."""
    if step[:4] == ["python3", "-I", "-c", LINKS_TEXT]: return "check that no link of the copy leads out of it"
    if step[:4] == ["python3", "-I", "-c", REDIS_TEXT]: return " ".join(["with a Redis 7.4 of its own: python3", *step[6:]])
    if step[0] == "env": return " ".join([*step[:2], step_label(step[2:])])
    if step[:len(RUN_ONE)] == RUN_ONE: return " ".join(["launcher", *step[len(RUN_ONE):]])
    return " ".join(step)


def remove_run(work):
    """Removes the folder of a run, whatever the run left in it: a folder too deep for a path (a process can make one
    step by step), which remove_copy cannot name, is removed by rm, which goes down as the process did."""
    try: remove_copy(work)
    except OSError as e:
        if e.errno != errno.ENAMETOOLONG: raise
        subprocess.run(["rm", "-rf", "--", work], check=True, stdin=subprocess.DEVNULL)


class TestRuns:
    """The run_test tool (RA (e)): each call runs one test file in a copy made for it alone, of one of the review's
    commits (commits: {"head": ID, "base": ID}, and "revisado", the reviewed head, in a conference), with the files the
    model writes into it and copies from the other copy (head/'s for base/ and revisado/, base/'s for head/). At most
    most calls run a test; a call refused before a step starts is not a run, and its ValueError says why. repo is the
    repository; work_root, a folder made for this review alone, whose folders uid can reach, holds each run's folder while it
    runs, and the caller removes it at the end, with what a run that could not be removed left; packages is the
    directory of the installed packages, the copy's node_modules, or None. runner runs one step (isolated_runner, which
    needs root; the tests give others), given the packages and the browsers to read. redis is the system's redis-server
    (redis_server), or None, and browsers the folder of the browsers the repository's Playwright expects, or None, which
    the run finds where Playwright looks, in .cache/ms-playwright of its home, beside the copy. records has each run's
    record, in order: the copy and its commit, the file and
    its args, the files put (put_files, with the content of each written one), each step's exit code and limit, the
    run's seconds, and the text the model was given, with its SHA-256."""

    def __init__(self, repo, commits, work_root, packages, uid, gid, most, runner=isolated_runner, redis=None,
                 browsers=None):
        self.repo, self.commits, self.work_root, self.packages = repo, dict(commits), work_root, packages
        self.uid, self.gid, self.most, self.runner, self.records = uid, gid, most, runner, []
        self.redis, self.browsers = redis, browsers
        self.reads = [path for path in (packages, browsers) if path is not None]

    def run_test(self, tree, path, args=None, write_files=None, copy_from_other_tree=None):
        """One run. Returns the text the model is given (answer), or raises ValueError, whose text it is given."""
        if tree not in self.commits: raise ValueError(f"tree is {' or '.join(self.commits)}")
        if len(self.records) >= self.most:
            raise ValueError(f"the limit of {self.most} test runs of this review was reached: no test was run")
        args, writes, copies = ([] if v is None else v for v in (args, write_files, copy_from_other_tree))
        steps = test_steps(path, args, self.packages, self.redis)
        work = os.path.join(self.work_root, "run-" + secrets.token_hex(16))
        copy, done = os.path.join(work, "copy"), []
        try:
            os.mkdir(work); os.chmod(work, 0o755)
            make_test_copy(self.repo, self.commits[tree], copy)
            put = put_files(self.repo, copy, self.commits["base" if tree == "head" else "head"], writes, copies)
            if not os.path.lexists(os.path.join(copy, path)): raise ValueError(f"{path} does not exist in {tree}/")
            if self.packages is not None:
                if os.path.lexists(os.path.join(copy, "node_modules")):
                    raise ValueError(f"{tree}/ has a node_modules of its own: no test is run in it")
                os.symlink(self.packages, os.path.join(copy, "node_modules"))
            if self.browsers is not None:
                os.mkdir(os.path.join(work, ".cache"))
                os.symlink(self.browsers, os.path.join(work, ".cache", "ms-playwright"))
            own_copy(work, self.uid, self.gid)
            start = time.monotonic()
            for n, step in enumerate(steps):
                # The output is in the run's folder, so it counts in the run's disk; "x": a file of this name that is
                # already there, a link too, is never opened.
                with open(os.path.join(work, f"output-{n}"), "x+b") as out:
                    code, limit = self.runner(step, copy, work, out, self.uid, self.gid, self.reads)
                    done.append((step_label(step), code, limit, output_end(out), *fail_lines(out)))
                if code != 0 or limit: break
            seconds = int(time.monotonic() - start)
        finally:
            if os.path.lexists(work): remove_run(work)
        written = {w["path"]: w["content"] for w in writes}
        files = [{**f, "content": written[f["path"]]} if f["how"] == "written" else f for f in put]
        text = self.answer(tree, put, done, seconds)
        self.records.append({
            "tree": tree, "commit": self.commits[tree], "path": path, "args": list(args), "files": files,
            "steps": [{"step": d[0], "code": d[1], "limit": d[2]} for d in done], "seconds": seconds,
            "output_sha256": hashlib.sha256(text.encode()).hexdigest(), "output": text})
        return text

    def answer(self, tree, put, done, seconds):
        """The text of a run: its number, each step with its exit code, its limit and the end of its output, the lines
        that report a failure, read from the whole output, what the run put into the copy, and how the run ended."""
        def ended(code, limit): return f"exit code {code}" + (f" ({limit} limit)" if limit else "")
        parts, failing = [f"run {len(self.records) + 1} of at most {self.most}"], []
        for label, code, limit, end, found, count in done:
            parts += [f"$ {label}", ended(code, limit)] + (["--- output ---", end.removesuffix("\n")] if end else [])
            if count:
                failing += [f"{label}: {count} line(s) reporting a failure"
                            + (f", the first {len(found)} shown" if count > len(found) else "") + ":", *found]
        if failing: parts += ["--- lines reporting a failure, from the whole output ---", *failing]
        if put:
            replaced = ", ".join(f["path"] for f in put if f["replaced"])
            parts.append(f"[this run wrote or copied files into {tree}/"
                         + (f" (files of {tree}/ replaced: {replaced})" if replaced else "") + f": it did not run {tree}/"
                         f" as it is; for the test of {tree}/, run it with nothing written or copied]")
        parts.append(f"[{ended(*done[-1][1:3])}; ran in {seconds} s, with no network, as a user with no privileges, in a"
                     " copy made for this run alone, with memory, process, file, disk and time limits]")
        return "\n".join(parts)


if __name__ == "__main__" and len(sys.argv) == 3 and sys.argv[1] == "fetch":
    fetch(sys.argv[2], sys.stdin.buffer, sys.stdout.buffer)
elif __name__ == "__main__":
    sys.exit(cli(sys.argv[1:]))
