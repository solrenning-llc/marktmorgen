#!/usr/bin/env python3
"""The read-only copies, the diff, the read tools, the requests and the run of the outside review by API (AGENTS.md, RA (c)).

For now this file holds what the reviewer is given to read and how one reviewer is run: make_trees writes trees/head and trees/base from each
commit's tree (git ls-tree and git cat-file: no .git, no history, no export attributes), make_diff gives the PR's diff,
Tools gives the three read tools over the copies (read_file, search and list_dir), and full_request and
conference_request make the requests, whose answers full_check and conf_check read, and Run runs one reviewer on one
request through the API, with its caps and its record. run_test and the command line come in the next PR, in this same
file. README.md lists what these parts guarantee and what they do not.
"""
import codecs, hashlib, http.client, io, itertools, json, math, os, re, resource, shutil, subprocess, tempfile, threading, time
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


def make_trees(repo, head, base, root):
    """head/ and base/ written blob by blob from each commit's tree (git ls-tree and git cat-file), so each copy holds
    exactly the committed files: no .git, no history, and no export attribute (export-ignore, export-subst) applied, as
    git archive would. A submodule has no files in this repository and is left out. The whole tree is checked before a
    file is written, and on any failure the copies this call made are removed, so none is ever left half written (or,
    if one cannot be removed, the error says so). Each
    commit is given as its full ID in the repository's object format (commit_ids). A partial clone is refused before any
    object is read, and every git run here, git cat-file included, has GIT_ENV and git_limits, as make_diff's."""
    refuse_partial_clone(repo)
    _, (head, base) = commit_ids(repo, head, base)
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
        for name, commit in (("head", head), ("base", base)):
            entries = tree_entries(repo, commit)
            listed_as_stored(commit, git_output(repo, ["rev-parse", "--verify", "--end-of-options", commit + "^{tree}"], lambda o: o.read(200).decode().strip()), entries)
            items = checked_items(commit, entries)
            dest = os.path.join(root, name)
            # The folder of the copies, and each folder above it this call makes, is readable too, whatever the umask
            # (#5560 A1 and A2): each is made one level at a time and given its mode at once.
            missing, up = [], root
            while not os.path.isdir(up):
                # A file (or a link that leads to no folder) in the way is refused before anything is made (#5560 A10).
                if os.path.lexists(up): raise SystemExit(f"{up!r}, in the name of the copies' folder, is not a folder")
                missing.append(up); up = os.path.dirname(up)
            for folder in reversed(missing): os.mkdir(folder); os.chmod(folder, 0o755)
            os.mkdir(dest)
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
        os.mkdir(full)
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
                    with open(target, "wb") as f: copy_blob(cat, oid, size, path, commit, f)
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
MAX_TOOL_CHARS = 60_000      # one tool result
MAX_PATH_CHARS = 4_096       # a path or filter a tool is given, as results show it, so a result's first and last lines stay small
BODY_CHARS = MAX_TOOL_CHARS - 2 * MAX_PATH_CHARS   # what a result holds besides those lines
MAX_LINE_CHARS = 1_500       # the text of one matching line of a search
MAX_PER_FILE = 50            # matching lines of one file in a search
KEEP_BYTES = 4 * MAX_LINE_CHARS + 4   # a matching line's bytes kept, enough for MAX_LINE_CHARS characters
MAX_NAME_BYTES = 8_192       # a file name in git grep's output (a path of the copies is at most 4,096 bytes)
MAX_LIST = 800               # entries of one list_dir page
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
    """read_file, search and list_dir over <root>/head and <root>/base. Each result is cut at a line and says what it
    left out, so a cut is never read as the end of a file, of a folder or of the matches; no file, line or output is
    held whole. A path outside the copies, or an argument that is not a number where one is asked, raises ValueError,
    which the caller returns to the model as an error."""

    def __init__(self, root):
        self.root = os.path.realpath(root)

    def inside(self, path):
        """The real path of path, which must start with head/ or base/ and stay inside that copy."""
        # The bound is on the path as a result shows it, so the first and last lines of a result always fit.
        if len(shown(str(path))) > MAX_PATH_CHARS: raise ValueError(f"a path is at most {MAX_PATH_CHARS} characters, as results show it")
        # The path given must itself start with head/ or base/ ("./head/a" or an absolute path does not), so the error
        # says what is wrong with it, never that a link led elsewhere (#5563 A5, Gemini 4 Neon 4).
        if str(path).split("/")[0] not in TREES: raise ValueError("paths start with head/ or base/, inside this folder")
        # A ".." that leaves the copy the path starts with is said as such, before any link is resolved, so the link
        # message below is only ever about a link (#5563 A11, Gemini 4 Neon 2).
        if os.path.normpath(str(path)).replace(os.sep, "/").split("/")[0] != str(path).split("/")[0]:
            raise ValueError("this path leaves the copy it starts with by '..'; give the other copy's path instead")
        p = os.path.realpath(os.path.join(self.root, str(path)))
        rel = os.path.relpath(p, self.root).replace(os.sep, "/")
        # A path that leaves the folder (resolved links included) starts with "..", so it is refused here too.
        if rel.split("/")[0] not in TREES: raise ValueError("paths start with head/ or base/, inside this folder")
        # A link never leads from one copy into the other, so what a head/ path shows is always the PR's code.
        if rel.split("/")[0] != str(path).split("/")[0]: raise ValueError("this path leads by a link into the other copy; read that copy's path instead")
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
        if glob in TREES: glob += "/"
        if not any(glob.startswith(t + "/") for t in TREES): return "error: path_glob must start with head/ or base/"
        if ".." in glob.split("/"): return "error: path not allowed"
        if not pattern: return "error: empty pattern"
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
         "incoherent": "o veredito não combina com os quatro números (READY só quando os quatro são zero; CHANGES nos outros casos)"}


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
        need(conf_check(text, first_line(pr, head))[0] == "ok", "a conference that counted is in the form of DC (g), for this PR and head")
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


def conf_check(text, first):
    """The form of a conference answer: (form, numbers). form is ok, bad (the five closing lines are not as asked),
    incoherent (the verdict does not match the numbers) or first-line (the first line is not the one asked for)."""
    rows = lines_of(text)
    tail = rows[-5:]
    m = [re.fullmatch(p, l) for p, l in zip(PATS, tail)] if len(tail) == 5 else [None]
    if not all(m): return "bad", None
    nums = [int(x.group(1)) for x in m[1:]]
    if (m[0].group(1) == "READY") != (sum(nums) == 0): return "incoherent", nums
    return ("ok" if rows[0] == first else "first-line"), nums


def full_check(text):
    """The form of a complete review: (form, verdict, findings). Its three closing lines, with at least one finding in
    CHANGES and none in READY or CONFERIR, as the request asks."""
    tail = lines_of(text)[-3:]
    m = [re.fullmatch(p, l) for p, l in zip(FULL_PATS, tail)] if len(tail) == 3 else [None]
    if not all(m): return "bad", None, None
    v, a = m[0].group(1), int(m[1].group(1))
    return ("ok" if (v == "CHANGES") == (a >= 1) else "incoherent"), v, a


def again(fmt, first):
    """What is sent to the reviewer when a conference answer is out of form: it sends the whole answer again."""
    return (f"Sua resposta não está no formato pedido: {WRONG[fmt]}. Envie a resposta inteira de novo (os itens 1 a 4 e o "
            f"fecho), começando exatamente pela linha \"{first}\" e terminando pelas cinco linhas do fecho. Só a resposta que "
            "você enviar agora será lida.")


# 4. The call to the API and the run (RA (c)): the reviewer's turns, its tools, the caps and what each run records.
API_URL = "https://openrouter.ai/api/v1/chat/completions"
NOTICES = "docs/outside-review-api-limit-notices.md"
EFFORT = "high"                  # the reasoning effort measured on 04/12/2026 (RA (b))
MAX_ROUND_CHARS = 150_000        # all the tool results of one turn
MAX_SSE_LINE = 4 << 20           # one line of the API's event stream
MAX_REPLY_CHARS = 2_000_000      # the text, the tool calls and the reasoning of one reply, together
MAX_EMPTY = 2                    # replies that did not serve (empty, or cut off after the model was reached) tried again, at most, in a row
MAX_NUDGES = 2                   # answers out of form asked again, at most, in a run
WAITS = (15, 45, 90, 150, 240, 300, 300, 300)   # seconds before each of the 8 new tries of a refused or dropped call (9 tries in all)
NUDGE = {"full": "Sua resposta não trouxe chamada de ferramenta nem a resposta final. Continue: use as ferramentas ou escreva a "
                 "resposta final no formato pedido, terminando pelas três linhas."}
REFUSED = "error: the reading limit of this review was reached; write the final answer now, without calling tools."
OVER_ROUND = "error: this round's reading limit was reached; ask for this again in the next round."

# What the model is told about each read tool: the texts measured with the pilot program on 04/12/2026, with only what
# this version does differently added (from_char, and [, ] and \\ as part of a name in path_glob). Each declared argument
# is a parameter of the Tools method of that name.
HEAD_IS = {"full": "the PR's code", "conference": "the current head: the PR with the author's correction"}


def declarations(mode):
    return (
        {"name": "read_file", "description": "Read lines of a file (numbered). The path starts with head/ (" + HEAD_IS[mode] + ") or base/ "
         "(the code before the PR). Without end_line, 400 lines from start_line are returned. A result is cut at 60,000 characters, "
         "on a line boundary, and then says from which line to continue. A line longer than one result comes alone, in pieces, "
         "from from_char on.",
         "parameters": {"type": "object", "properties": {"path": {"type": "string"}, "start_line": {"type": "integer"}, "end_line": {"type": "integer"},
                        "from_char": {"type": "integer"}}, "required": ["path"]}},
        {"name": "search", "description": "Search file contents with a Perl-compatible regular expression (git grep -P; case-sensitive "
         "unless the pattern starts with (?i)). By default only head/ is searched. path_glob limits the search and must start with "
         "head/ or base/, e.g. 'head/lib/*.ts' or 'base/'; only * and ? are wildcards in it, and [, ] and \\ are part of a name. "
         "At most 50 matches per file. A long result is cut and then lists the files whose matches were not shown.",
         "parameters": {"type": "object", "properties": {"pattern": {"type": "string"}, "path_glob": {"type": "string"}}, "required": ["pattern"]}},
        {"name": "list_dir", "description": "List a directory, 800 entries at a time. The path starts with head/ or base/. contains keeps "
         "only the names that contain that text (useful in large folders such as head/tests); start is the number of the first "
         "entry to return.",
         "parameters": {"type": "object", "properties": {"path": {"type": "string"}, "contains": {"type": "string"}, "start": {"type": "integer"}}, "required": ["path"]}},
    )


class Permanent(Exception):
    """An API error that the same call would only repeat (a refused key, no credit, a bad request): the run stops."""


class Transient(Exception):
    """A refused or dropped call that may pass a little later (429, 5xx, a cut connection, an unreadable line)."""


class NoAnswer(Exception):
    """The run ends without an answer; its record says why (RA (c))."""


def limit_notices(text):
    """The two limit notices of docs/outside-review-api-limit-notices.md, by mode: each is the text under its header."""
    parts = re.split(r"(?m)^===== (REVISÃO COMPLETA|CONFERÊNCIA) =====$", text)
    need(parts[0].strip() == "" and tuple(parts[1::2]) == ("REVISÃO COMPLETA", "CONFERÊNCIA"), "the notices file needs its two blocks, once each and in order")
    notices = {"full": parts[2].strip(), "conference": parts[4].strip()}
    need(all(notices.values()) and not any("\n" in v for v in notices.values()), "each limit notice is one paragraph")
    return notices


def parse_stream(lines):
    """One streamed reply of the API, read from its event lines (bytes). Returns text, tool calls, usage, the model and
    provider that served it, the generation ID, the reasoning blocks and how it finished. An error in the stream is
    Permanent when the same call would only repeat it (a 4xx other than 408 and 429) and Transient otherwise; a line
    that is not UTF-8, and a stream that ends before its [DONE], are Transient too. The error carries what had arrived
    (partial), so the cost and the generation ID of a call that did reach the model are never lost. reached says whether
    the model was reached: a line brought an ID, a usage or a choice (an error line alone does not)."""
    r = {"text": "", "calls": [], "usage": {}, "served": None, "provider": None, "gen": None, "reasoning": [], "finish": None, "odd": None, "reached": False}
    try:
        read_stream(lines, r)
    except (Permanent, Transient) as e:
        e.partial = r
        raise
    return r


def piece(d, name, kind):
    """A field of the stream that must be of a kind, or absent (None): anything else makes the reply unreadable."""
    v = d.get(name)
    if v is not None and not isinstance(v, kind): raise Transient(f"the reply's {name} is not a {kind.__name__}")
    return v


def read_stream(lines, r):
    slots, order, by_index, by_id, blocks, by_type, last_block, size, done = {}, [], {}, {}, [], {}, {}, 0, False
    for raw in lines:
        if len(raw) > MAX_SSE_LINE: raise Transient(f"a line of the reply passes {MAX_SSE_LINE} bytes")
        try: line = raw.decode("utf-8").strip()
        except UnicodeDecodeError: raise Transient("a line of the reply is not UTF-8") from None
        if line == "data: [DONE]": done = True
        if not line or line.startswith(":") or line == "data: [DONE]": continue
        if not line.startswith("data:"):
            r["odd"] = r["odd"] or line[:300]
            continue
        try: d = json.loads(line[5:])
        except ValueError as e: raise Transient(f"an unreadable line in the reply: {e}") from None
        if not isinstance(d, dict): raise Transient("a line of the reply is not a JSON object")
        # What a line says of the call is kept before its error is read, so an error line that brings the ID and the
        # cost keeps them. A field sent empty (null) never erases what an earlier line of the same reply said.
        r["served"] = d.get("model") or r["served"]; r["provider"] = d.get("provider") or r["provider"]; r["gen"] = d.get("id") or r["gen"]
        r["usage"] = d.get("usage") or r["usage"]
        r["reached"] = r["reached"] or bool(d.get("id") or d.get("usage") or d.get("choices"))
        if d.get("error") is not None:
            err = d["error"]
            code = err.get("code") if isinstance(err, dict) else None
            message = f"API error in the stream: {json.dumps(err)[:400]}"
            if type(code) is int and 400 <= code < 500 and code not in (408, 429): raise Permanent(message)
            raise Transient(message)
        for ch in piece(d, "choices", list) or []:
            if not isinstance(ch, dict): raise Transient("a choice of the reply is not a JSON object")
            r["finish"] = ch.get("finish_reason") or r["finish"]
            delta = piece(ch, "delta", dict) or {}
            text = piece(delta, "content", str) or ""
            r["text"] += text; size += len(text)
            # The turn's reasoning blocks (text, summary or the provider's opaque data) arrive in pieces. The pieces of
            # one block share its index and its type: a piece with the index and no type goes to the block its index
            # last began, and a piece with a type not seen at its index names that block if it has no type yet, or
            # begins a block. The blocks are kept in the order they began.
            for rd in piece(delta, "reasoning_details", list) or []:
                if not isinstance(rd, dict): raise Transient("a reasoning block of the reply is not a JSON object")
                at, kind = repr(rd.get("index")), rd.get("type")
                slot = last_block.get(at) if kind is None else by_type.get((at, repr(kind)))
                if slot is None and kind is not None and at in last_block and "type" not in last_block[at]: slot = last_block[at]
                if slot is None:
                    slot = {}
                    blocks.append(slot)
                if kind is not None: by_type[(at, repr(kind))] = slot
                last_block[at] = slot
                for k, v in rd.items():
                    if v is None: continue
                    if k in ("text", "summary", "data"):
                        if not isinstance(v, str): raise Transient(f"the {k} of a reasoning block is not text")
                        slot[k] = slot.get(k, "") + v; size += len(v)
                    else: slot[k] = v
            # A tool call arrives in pieces too. A piece with an id seen before goes to that call; one with a new id
            # starts a call, or names the call its index began without an id; one with no id goes to the call its index
            # last started, or, with no index either, to the last call. Only a call that starts sets what its index
            # points to, so a later piece of an earlier call, by its id, never moves the index back to it.
            for tc in piece(delta, "tool_calls", list) or []:
                if not isinstance(tc, dict): raise Transient("a tool call of the reply is not a JSON object")
                cid, idx = piece(tc, "id", str), tc.get("index")
                key = None
                if cid and cid in by_id: key = by_id[cid]
                elif cid:
                    near = by_index.get(idx) if idx is not None else None
                    if near is not None and not slots[near]["id"]: key = near
                elif idx is not None: key = by_index.get(idx)
                elif order: key = order[-1]
                if key is None:
                    key = len(order)
                    slots[key] = {"id": "", "name": "", "args": ""}
                    order.append(key)
                    if idx is not None: by_index[idx] = key
                elif idx is not None: by_index.setdefault(idx, key)
                if cid: by_id[cid] = key
                slot = slots[key]
                slot["id"] = cid or slot["id"]
                fn = piece(tc, "function", dict) or {}
                slot["name"] = piece(fn, "name", str) or slot["name"]
                args = piece(fn, "arguments", str) or ""
                slot["args"] += args; size += len(args)
        if size > MAX_REPLY_CHARS: raise Transient(f"the reply passes {MAX_REPLY_CHARS} characters")
    if not done: raise Transient("the reply ended before its [DONE]")
    r["calls"] = [slots[k] for k in order]
    r["reasoning"] = blocks


def http_lines(body):
    """POST body to the API and yield the reply's lines. The key is never here: the request says "Bearer placeholder",
    and the network of the machine that runs the review adds the key (RA (d)). An HTTP error that the same call would only
    repeat is Permanent; 408, 429, 5xx and a dropped connection are Transient."""
    req = urllib.request.Request(API_URL, data=json.dumps(body).encode(), headers={"Authorization": "Bearer placeholder", "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=1800) as resp:
            while True:
                raw = resp.readline(MAX_SSE_LINE + 1)
                if not raw: return
                yield raw
    except urllib.error.HTTPError as e:
        # Reading the error's own body can fail too (a dropped connection): that never escapes, the error is closed, and
        # its HTTP code still decides between Transient and Permanent.
        try: detail = e.read(600).decode("utf-8", "replace")
        except (OSError, http.client.HTTPException): detail = "(the body of the error could not be read)"
        finally: e.close()
        if e.code in (408, 429) or e.code >= 500: raise Transient(f"HTTP {e.code}: {detail[:200]}") from None
        raise Permanent(f"HTTP {e.code}: {detail}") from None
    except (OSError, http.client.HTTPException) as e:
        raise Transient(f"{type(e).__name__}: {str(e)[:200]}") from None


def whole(v):
    return v if type(v) is int and v >= 0 else 0


class Run:
    """One run of one reviewer on one request (RA (c)): the calls, the tool results, the caps and the record.

    mode is "full" or "conference"; tools maps each tool name to a function; transport(body) yields the reply's lines
    (http_lines, or a fake in the tests); wait(seconds) is time.sleep, or a recorder in the tests. Before each paid call,
    the first and every one sent again included, the run checks what it spent and which call it is: past 85% of
    budget_usd, or at the last of max_turns, it sends the limit notice of its mode, and the run is cut. If the reviewer
    still calls a tool in reply to the notice, the calls are refused and one more call is sent with tool_choice "none",
    which may pass both caps. Each call is limited to max_tokens of output, and the record keeps the real cost of every
    call that reached the model, also of one whose reply was cut off."""

    def __init__(self, request, mode, tools, model, provider, max_tokens, budget_usd, max_turns, notices, first=None,
                 transport=http_lines, wait=None, decls=None):
        need(mode in ("full", "conference"), f"mode is full or conference, not {mode!r}")
        need(mode == "full" or first, "a conference needs its first line")
        need(type(max_turns) is int and max_turns >= 2, "max_turns is a whole number of at least 2")
        need(type(max_tokens) is int and max_tokens > 0, "max_tokens is a whole number above zero")
        need(type(budget_usd) in (int, float) and math.isfinite(budget_usd) and budget_usd > 0, "the budget is a finite number of dollars above zero")
        decls = declarations(mode) if decls is None and mode in HEAD_IS else (decls or ())
        need(set(tools) == {d["name"] for d in decls}, "each tool has its declaration, and nothing else")
        self.request, self.mode, self.tools, self.model, self.provider = request, mode, tools, model, provider
        self.max_tokens, self.budget, self.max_turns, self.notice, self.first = max_tokens, float(budget_usd), max_turns, notices[mode], first
        self.transport, self.wait = transport, wait or time.sleep
        self.decls = [{"type": "function", "function": d} for d in decls]
        self.messages = [{"role": "user", "content": request}]
        self.log, self.gens = [], []
        self.cost, self.prompt_tokens, self.completion_tokens, self.retries, self.calls = 0.0, 0, 0, 0, 0
        self.served = self.served_provider = None

    def body(self, tool_choice):
        b = {"model": self.model, "messages": self.messages, "stream": True, "provider": self.provider, "usage": {"include": True},
             "reasoning": {"effort": EFFORT}, "max_tokens": self.max_tokens, "tools": self.decls}
        if tool_choice: b["tool_choice"] = tool_choice
        return b

    def account(self, r, tool_choice, note=None):
        """A call that reached the model: counted, and recorded with its ID before anything else, so the record names every
        call the account was charged for. Its cost must be a finite number of dollars, zero or more; otherwise the spending
        cap cannot be applied, and the run stops rather than spend blind."""
        usage = r["usage"] if isinstance(r["usage"], dict) else {}
        cost = usage.get("cost")
        self.calls += 1
        if r["gen"]: self.gens.append(r["gen"])
        self.served, self.served_provider = r["served"] or self.served, r["provider"] or self.served_provider
        self.log.append({"call": self.calls, "gen": r["gen"], "served": r["served"], "provider": r["provider"], "usage": usage, "finish": r["finish"],
                         "tool_choice": tool_choice, "note": note, "calls": [(c["name"], c["args"][:300]) for c in r["calls"]], "text_chars": len(r["text"])})
        if cost is None: raise NoAnswer("a reply came with no cost, so the spending cap cannot be applied")
        if type(cost) not in (int, float) or not math.isfinite(cost) or cost < 0:
            raise NoAnswer(f"a reply came with a cost that is not a number of dollars, zero or more ({json.dumps(cost)[:40]}), so the spending cap cannot be applied")
        self.cost += cost
        self.prompt_tokens += whole(usage.get("prompt_tokens")); self.completion_tokens += whole(usage.get("completion_tokens"))

    def retry(self, attempt, why):
        """A call sent again: counted, recorded and sent after its wait."""
        self.retries += 1
        self.log.append({"retry": self.retries, "why": why})
        self.wait(WAITS[min(attempt, len(WAITS) - 1)])

    def call(self, tool_choice=None):
        """One call. A call refused or dropped before the model was reached is sent again after a wait, keeping the
        conversation, so the calls already paid for are not lost: len(WAITS) times at most. A call that reached the model
        (parse_stream's reached) is paid for and counted (account); if its reply then failed, it comes back marked
        "failed", and the run decides, with the caps checked again, whether to send it again. A Permanent error stops
        the run."""
        for attempt in range(len(WAITS) + 1):
            try:
                r = parse_stream(self.transport(self.body(tool_choice)))
                self.account(r, tool_choice, note=None if (r["text"].strip() or r["calls"]) else "empty reply")
                return r
            except (Permanent, Transient) as e:
                partial = getattr(e, "partial", None)
                if partial and partial["reached"]:
                    self.account(partial, tool_choice, note=f"failed: {e}")
                    if isinstance(e, Permanent): raise NoAnswer(str(e)) from None
                    return {**partial, "failed": str(e)}
                if isinstance(e, Permanent): raise NoAnswer(str(e)) from None
                if attempt == len(WAITS): raise NoAnswer(f"no reply after {len(WAITS) + 1} tries: {e}") from None
                self.retry(attempt, str(e))

    def say(self, text):
        """A message from the program to the reviewer; next to another of its own, the two go as one, so the roles of the
        conversation always alternate."""
        if self.messages[-1]["role"] == "user": self.messages[-1] = {"role": "user", "content": self.messages[-1]["content"] + "\n\n" + text}
        else: self.messages.append({"role": "user", "content": text})

    def answer_calls(self, r, refuse=False):
        """The reviewer's tool calls of a turn, answered. Its reasoning blocks go back unchanged with them, as the providers
        ask for a tool-calling conversation. A tool that refuses an argument gives the reviewer an error to read. The
        results of one turn, the notices among them, add up to MAX_ROUND_CHARS at most (counted in the text of each result,
        before the Google route's JSON wrapping): a result is given only with room left for a notice to each call after
        it; the first that is not, and every one after it, is replaced by OVER_ROUND, or by nothing when even that has no
        room (a turn of some 1,800 calls). With refuse, every call gets REFUSED, under the same bound."""
        self.messages.append({"role": "assistant", "content": r["text"] or None, **({"reasoning_details": r["reasoning"]} if r["reasoning"] else {}),
                              "tool_calls": [{"id": c["id"], "type": "function", "function": {"name": c["name"], "arguments": c["args"]}} for c in r["calls"]]})
        used, sizes, over, n, notice = 0, [], False, len(r["calls"]), (REFUSED if refuse else OVER_ROUND)
        for i, c in enumerate(r["calls"]):
            later = len(notice) * (n - i - 1)
            result = None if (over or refuse) else self.run_tool(c["name"], c["args"])
            if result is None or used + len(result) + later > MAX_ROUND_CHARS:
                over = True
                result = notice if used + len(notice) + later <= MAX_ROUND_CHARS else ""
            used += len(result)
            sizes.append((c["name"], len(result)))
            # The Google route passes only the first JSON object found in a tool result's text (measured 07/12/2026), so
            # there the whole text goes wrapped in an object of its own. Other providers get the text as it is.
            content = json.dumps({"output": result}, ensure_ascii=False) if self.model.startswith("google/") else result
            self.messages.append({"role": "tool", "tool_call_id": c["id"], "content": content})
        self.log.append({"results": sizes})

    def run_tool(self, name, args):
        if name not in self.tools: return f"error: there is no tool named {name!r}; the tools are {', '.join(sorted(self.tools))}"
        try: kwargs = json.loads(args or "{}")
        except ValueError as e: return f"error: the arguments are not JSON: {e}"
        if not isinstance(kwargs, dict): return "error: the arguments are a JSON object"
        try: return str(self.tools[name](**kwargs))
        except (ValueError, TypeError, OSError) as e: return f"error: {e}"

    def run(self):
        """The whole run. Returns its record: how it ended (natural, budget, turns, tokens or no-answer), the answer and
        its form, the cost and the IDs of the calls (RA (c)). A reply cut by the token limit, the final one or one with
        tool calls, makes the run cut ("tokens"): the reviewer may have lost a read it asked for."""
        final, ended, why, forced, nudges, asked_again, finish, cut, idle = "", "no-answer", None, False, 0, [], None, False, 0
        try:
            while True:
                by_budget, by_turns = self.cost >= 0.85 * self.budget, self.calls + 1 >= self.max_turns
                last = by_budget or by_turns
                if last: self.say(self.notice)
                # The concluding call is sent like the others (same tools, no tool_choice), so the provider's cached
                # prefix still matches; only if the reviewer calls a tool anyway is one more call sent without tools.
                r = self.call()
                if last and not r.get("failed") and r["calls"]:
                    forced = True
                    self.answer_calls(r, refuse=True)
                    r = self.call("none")
                    if not r.get("failed") and not r["text"].strip(): raise NoAnswer("the concluding call, sent without tools, brought no text")
                if r.get("failed") or not (r["text"].strip() or r["calls"]):
                    if r["finish"] == "length": cut = True
                    if r.get("failed"): reason = f"a reply cut off after the model was reached: {r['failed']}"
                    elif r["finish"] == "length": raise NoAnswer("the reply ended for length with no text and no tool call")
                    else: reason = f"empty reply (finish={r['finish']}, first odd line={r['odd']})"
                    if last: raise NoAnswer(f"the reply to the limit notice did not serve: {reason}")
                    idle += 1
                    if idle > MAX_EMPTY: raise NoAnswer(f"{idle} replies in a row did not serve: {reason}")
                    if r.get("failed"): self.retry(idle - 1, reason)
                    continue
                idle, finish = 0, r["finish"]
                if finish == "length": cut = True
                if last:
                    final, ended = r["text"], ("budget" if by_budget else "turns")
                    break
                if not r["calls"]:
                    form = self.form(r["text"])
                    nudge = self.nudge(form, r["text"]) if (form != "ok" and finish != "length" and nudges < MAX_NUDGES) else None
                    if nudge:
                        nudges += 1; asked_again.append(form)
                        self.messages.append({"role": "assistant", "content": r["text"]}); self.say(nudge)
                        continue
                    final, ended = r["text"], "natural"
                    break
                self.answer_calls(r)
        except NoAnswer as e:
            final, ended, why = "", "no-answer", str(e)
        if final: self.messages.append({"role": "assistant", "content": final})
        if ended != "no-answer" and cut: ended = "tokens"
        return self.record(final, ended, why, forced, nudges, asked_again, self.calls)

    def form(self, text):
        return conf_check(text, self.first)[0] if self.mode == "conference" else full_check(text)[0]

    def nudge(self, form, text):
        """What is sent when an answer is out of form, or None: the conference's answer is asked again whole, saying what
        is wrong; the complete review's only when it has no verdict line at all, as measured on 04/12/2026 (an answer
        with a verdict line in another form is kept, and its record says its form)."""
        if self.mode == "conference": return again(form, self.first)
        return None if any(l.strip().startswith("VEREDITO:") for l in lines_of(text)) else NUDGE["full"]

    def record(self, final, ended, why, forced, nudges, asked_again, turn):
        rec = {"mode": self.mode, "model": self.model, "served": self.served, "provider": self.served_provider, "provider_request": self.provider,
               "effort": EFFORT, "max_tokens": self.max_tokens, "budget_usd": self.budget, "max_turns": self.max_turns, "turns": turn,
               "ended": ended, "why": why, "forced_conclusion": forced, "nudges": nudges, "asked_again": asked_again, "retries": self.retries,
               "cost_usd": round(self.cost, 6), "prompt_tokens": self.prompt_tokens, "completion_tokens": self.completion_tokens,
               "generations": list(self.gens), "request_sha256": hashlib.sha256(self.request.encode()).hexdigest(),
               "answer_sha256": hashlib.sha256(final.encode()).hexdigest() if final else None,
               "program_sha256": hashlib.sha256(open(os.path.abspath(__file__), "rb").read()).hexdigest()}
        if self.mode == "conference":
            form, nums = conf_check(final, self.first) if final else ("none", None)
            rec.update(form=form, verdict=(lines_of(final)[-5][len("VEREDITO: "):] if nums is not None else None), numbers=nums)
        else:
            form, verdict, findings = full_check(final) if final else ("none", None, None)
            rec.update(form=form, verdict=verdict, findings=findings)
        # What a person still reads (RA (c)): a CHANGES that says something the diff touches was left unchecked, and a
        # conference whose Parte B did not finish, do not count either; the program only tells the cases it can see.
        rec["counts_by_form"] = ended == "natural" and form == "ok" and rec["verdict"] != "CONFERIR"
        return rec, final
