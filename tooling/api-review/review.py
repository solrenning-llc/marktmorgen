#!/usr/bin/env python3
"""The diff of the outside review by API (AGENTS.md, rule RA (c)).

For now this file holds only make_diff, which gives the PR's diff as the reviewer reads it. The read-only copies, the
read tools, the API call and the run come in the next PRs, in this same file. README.md lists what this part guarantees
and what it does not.
"""
import codecs, io, itertools, os, re, resource, shutil, subprocess, tempfile

CHUNK = 1 << 20              # git's output is read this many bytes at a time
DECODE_BYTES = 64 << 10      # every line is checked and decoded this many bytes at a time (at most 1 MiB as text)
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
           "GIT_NO_LAZY_FETCH": "1"}   # nor fetches a missing object, in a git that knows this variable (make_diff refuses a partial clone in any case)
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
    # A partial clone is refused before git reads any object: reading a missing one could fetch it.
    partial = config_names(repo, r"^(extensions\.partialclone|remote\..+\.promisor)$")
    if partial: raise SystemExit(f"the repository is a partial clone ({', '.join(partial)}): git could fetch a missing object while making the diff")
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
