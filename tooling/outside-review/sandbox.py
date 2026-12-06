# Runs one test for an outside reviewer (AGENTS.md, rule RA (e)), in a throwaway copy of one tree (head/, base/ or
# revisado/), as the unprivileged user USER, in an empty network namespace (only the loopback interface is up: no site,
# no proxy and no API is reachable), with an empty environment and a time limit. The copy is made fresh for every run
# and deleted after it.
# Each run also gets its own control groups, with a memory limit (MEM_LIMIT) and a process limit (PIDS_LIMIT), a size
# limit per file written (FILE_LIMIT, prlimit --fsize) and a limit on the whole copy, the test's output included
# (DISK_LIMIT, checked every second; only the end of the output is read back). When the run ends, or a limit is passed,
# every process left in its groups is killed, the background ones included.
# Only these commands run, chosen by the file's name, never a command the model writes:
#   tests/*.test.ts      -> exactly as tests/run.mjs runs one file in CI: bundled by esbuild as CommonJS with the
#                           repository's test aliases (tests/test-config.mjs testAliases), then run with node under
#                           testEnvironment(); the small launcher RUN_ONE is written into the copy for that
#   other *.ts           -> bundled with esbuild (ESM, or CommonJS if asked), then run with node
#   *.mjs, *.js, *.cjs   -> node <file> [args]
#   *.py                 -> python3 <file> [args], as CI runs scripts/test_*.py (the folder of the file stays on the
#                           import path, so a test imports its sibling module; isolation comes from the user and the
#                           namespace, not from python's -I)
#
# Setting up the machine, once, as root (README.md, "The sandbox"): the user USER with no login, WORK_ROOT owned by root
# with mode 0755, cgroup v1 with the memory and pids controllers, and unshare, runuser, prlimit and timeout installed.
# The program runs as root, because it creates the namespace and the groups; the test runs as USER.
import os, re, shutil, subprocess, time, uuid

WORK_ROOT = "/var/tmp/ort"
USER = "ortest"
TIMEOUT = 600
MAX_OUT = 20_000
# Lines that report a failure (tests/check.ts prints "FAIL", node's assert "AssertionError", TAP "not ok", python
# "Traceback"/"Error"): they are collected from the WHOLE output, so a failure printed early is not lost when only the
# end of a long output is returned.
FAIL_LINE = re.compile(rb"\bFAIL\b|AssertionError|^not ok \d|Traceback \(most recent call last\)|^\s*\w*Error\b|\bfailing\b")
# A passing check line of tests/check.ts ("  ok    <name>") is never a failure line, even when its name says "failing".
PASS_LINE = re.compile(rb"^\s*ok\s")
MAX_FAIL_LINES, MAX_FAIL_LINE = 100, 300
MEM_LIMIT = 4 * 1024**3
PIDS_LIMIT = 512
FILE_LIMIT = 1024**3
DISK_LIMIT = 2 * 1024**3
CGROUPS = ("/sys/fs/cgroup/memory", "/sys/fs/cgroup/pids")
SAFE_PATH = re.compile(r"^[A-Za-z0-9_.\-/]+$")
SAFE_ARG = re.compile(r"^[A-Za-z0-9_.\-/=:,@+]+$")
# Brings the loopback interface up inside the fresh network namespace, where no other interface exists.
LO_UP = ("import fcntl,socket,struct;s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);r=struct.pack('16sh',b'lo',0);"
         "f=struct.unpack('16sh',fcntl.ioctl(s,0x8913,r))[1];fcntl.ioctl(s,0x8914,struct.pack('16sh',b'lo',f|1))")

# Written into the copy as .ort-run-one.mjs; it imports the repository's own test config, so it follows any change of it.
RUN_ONE = """import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { resolve, join } from "node:path";
import { testAliases, testEnvironment } from "./tests/test-config.mjs";
const file = process.argv[2], root = process.cwd(), here = join(root, "tests");
const bundle = resolve(root, "..", "bundle.cjs");
await build({ entryPoints: [join(here, file)], bundle: true, platform: "node", format: "cjs", outfile: bundle, logLevel: "error", alias: testAliases(file, root, here) });
const r = spawnSync(process.execPath, [bundle, ...process.argv.slice(3)], { stdio: "inherit", env: testEnvironment(process.env) });
process.exit(r.status ?? 1);
"""


def rel(path):
    """A path relative to the tree: letters, digits, _ . - / only, never absolute, never .., .git or node_modules."""
    if not path or not SAFE_PATH.fullmatch(path) or path.startswith("/") or ".." in path.split("/") or path.split("/")[0] in (".git", "node_modules"):
        raise ValueError(f"path not allowed: {path!r} (relative to the tree, letters, digits, _ . - / only)")
    return path


def tail(text):
    if len(text) <= MAX_OUT: return text
    return f"[first {len(text) - MAX_OUT} characters cut; the last {MAX_OUT} follow]\n" + text[-MAX_OUT:]


def fail_lines(f):
    """The lines of a whole output (a binary file object) that report a failure: (the first MAX_FAIL_LINES, the count)."""
    found, count, rest = [], 0, b""
    f.seek(0)
    def take(ln):
        nonlocal count
        if FAIL_LINE.search(ln) and not PASS_LINE.match(ln):
            count += 1
            if len(found) < MAX_FAIL_LINES: found.append(ln[:MAX_FAIL_LINE].decode("utf-8", "replace"))
    while True:
        chunk = f.read(1 << 20)
        if not chunk: break
        lines = (rest + chunk).split(b"\n"); rest = lines.pop()
        for ln in lines: take(ln)
    if rest: take(rest)
    return found, count


def read_end(f):
    """Only the end of an output is read, never the whole file: the output counts in DISK_LIMIT while the test runs, and
    the model gets at most MAX_OUT characters of it (tail), so reading more would only load the executor."""
    size = f.seek(0, 2); f.seek(max(0, size - 4 * MAX_OUT))
    text = f.read().decode("utf-8", "replace")
    return (f"[first {size - 4 * MAX_OUT} bytes of this output not read]\n" + text) if size > 4 * MAX_OUT else text


def command(test, args, module, has_test_config=True):
    """The steps that run one file, chosen by its name; None when the file's kind cannot be run. A tests/*.test.ts file
    runs as CI runs it only in a tree that has tests/test-config.mjs; elsewhere it is bundled like any .ts file."""
    if has_test_config and re.fullmatch(r"tests/[^/]+\.test\.ts", test):
        return [["node", ".ort-run-one.mjs", test.split("/", 1)[1], *args]]
    if test.endswith(".ts"):
        bundle = os.path.join("..", "bundle.mjs" if module == "esm" else "bundle.cjs")
        return [["node_modules/.bin/esbuild", test, "--bundle", "--platform=node", f"--format={module}", f"--outfile={bundle}", "--log-level=warning"],
                ["node", bundle, *args]]
    if re.search(r"\.(mjs|js|cjs)$", test): return [["node", test, *args]]
    if test.endswith(".py"): return [["python3", test, *args]]
    return None


def _du(path):
    total = 0
    for root, dirs, files in os.walk(path):
        for f in files:
            try: total += os.lstat(os.path.join(root, f)).st_blocks * 512
            except OSError: pass
    return total


def _kill_group(groups):
    """Kills every process left in the run's groups (background ones included) and removes the groups."""
    for _ in range(50):
        pids = set()
        for g in groups:
            try: pids |= {int(x) for x in open(os.path.join(g, "cgroup.procs")).read().split()}
            except OSError: pass
        if not pids: break
        for pid in pids:
            try: os.kill(pid, 9)
            except OSError: pass
        time.sleep(0.1)
    for g in groups:
        try: os.rmdir(g)
        except OSError: pass


def _run_limited(full, cwd, work):
    """Runs one step inside its own groups; returns (exit code, end of stdout, end of stderr, the limit passed or None,
    the failure lines of stdout and of stderr)."""
    name = "ort-" + uuid.uuid4().hex
    groups = [os.path.join(c, name) for c in CGROUPS]
    for g in groups: os.makedirs(g)
    open(os.path.join(groups[0], "memory.limit_in_bytes"), "w").write(str(MEM_LIMIT))
    open(os.path.join(groups[1], "pids.max"), "w").write(str(PIDS_LIMIT))
    join = " && ".join(f"echo $$ > {g}/cgroup.procs" for g in groups)
    wrapped = ["sh", "-c", join + ' && exec "$@"', "sh", *full]
    out_f, err_f = (open(os.path.join(work, n), "w+b") for n in (".ort-out", ".ort-err"))
    limit = None
    try:
        proc = subprocess.Popen(wrapped, cwd=cwd, stdout=out_f, stderr=err_f)
        start = time.time()
        while proc.poll() is None:
            time.sleep(1)
            if _du(work) > DISK_LIMIT: limit = "disk limit"
            elif time.time() - start > TIMEOUT + 60: limit = "time limit"
            if limit: _kill_group(groups); proc.wait()
        code = proc.returncode
        try:
            if int(open(os.path.join(groups[0], "memory.failcnt")).read()) > 0 and code != 0: limit = limit or "memory limit"
        except OSError: pass
    finally:
        _kill_group(groups)
    return code, read_end(out_f), read_end(err_f), limit, [fail_lines(out_f), fail_lines(err_f)]


def ready():
    """None when this machine can run the sandbox, else what is missing."""
    if os.geteuid() != 0: return "the sandbox runs as root (it creates the namespace and the groups)"
    for c in CGROUPS:
        if not os.path.isdir(c): return f"{c} is missing: the sandbox needs cgroup v1 with the memory and pids controllers"
    for tool in ("unshare", "runuser", "prlimit", "timeout"):
        if not shutil.which(tool): return f"{tool} is not installed"
    try: import pwd; pwd.getpwnam(USER)
    except KeyError: return f"the user {USER} does not exist"
    if not os.path.isdir(WORK_ROOT): return f"{WORK_ROOT} does not exist"
    return None


def run(tree_dir, test, args=(), write_files=(), copy_from=None, copy_files=(), module="esm", node_modules=None, report=None):
    """tree_dir: the head/, base/ or revisado/ folder; test: the file to run inside it; write_files: [{path, content}]
    written into the copy before the run; copy_from + copy_files: files copied from another tree (e.g. the PR's test into
    base/); node_modules: the folder linked as node_modules in the copy. report, if a dict, receives "changed_tree_files":
    the files of the tree that a write or a copy replaced (a run with none ran the tree as it is; new files, such as a
    probe, are not in it)."""
    changed = [] if report is None else report.setdefault("changed_tree_files", [])
    test = rel(test)
    args = [str(a) for a in (args or [])]
    for a in args:
        if not SAFE_ARG.fullmatch(a): raise ValueError(f"argument not allowed: {a!r}")
    if module not in ("esm", "cjs"): raise ValueError("module is esm or cjs")
    missing = ready()
    if missing: return f"error: the sandbox cannot run on this machine: {missing}"
    work = os.path.join(WORK_ROOT, uuid.uuid4().hex)
    if report is not None: report["work"] = work   # the run's own folder, deleted when the run ends
    dest = os.path.join(work, "w")
    os.makedirs(work, mode=0o755)
    try:
        # .git is left out everywhere; node_modules only at the root, where the installed one is linked: a node_modules
        # tracked deeper in the tree is part of the PR's code and is copied (the trees hold only tracked files).
        root = os.path.abspath(tree_dir)
        shutil.copytree(tree_dir, dest, symlinks=True,
                        ignore=lambda d, names: [n for n in names if n == ".git" or (n == "node_modules" and os.path.abspath(d) == root)])
        for p in copy_files or ():
            p = rel(p); src = os.path.join(copy_from, p)
            if not os.path.isfile(src): raise ValueError(f"{p} does not exist in the other tree")
            if os.path.lexists(os.path.join(dest, p)) and p not in changed: changed.append(p)
            os.makedirs(os.path.dirname(os.path.join(dest, p)) or dest, exist_ok=True); shutil.copy2(src, os.path.join(dest, p))
        for f in write_files or ():
            p = rel(f.get("path", "")); c = f.get("content", "")
            if not isinstance(c, str) or len(c) > 200_000: raise ValueError(f"content of {p} missing or too long")
            if os.path.lexists(os.path.join(dest, p)) and p not in changed: changed.append(p)
            os.makedirs(os.path.dirname(os.path.join(dest, p)) or dest, exist_ok=True)
            open(os.path.join(dest, p), "w", encoding="utf-8").write(c)
        if not os.path.isfile(os.path.join(dest, test)): return f"error: {test} does not exist in this tree"
        if node_modules: os.symlink(node_modules, os.path.join(dest, "node_modules"))
        subprocess.run(["chown", "-R", f"{USER}:{USER}", work], check=True)
        steps = command(test, args, module, os.path.isfile(os.path.join(dest, "tests/test-config.mjs")))
        if steps is None: return "error: only .ts, .mjs, .js, .cjs and .py files can be run"
        if steps[0][1] == ".ort-run-one.mjs":
            open(os.path.join(dest, ".ort-run-one.mjs"), "w", encoding="utf-8").write(RUN_ONE)
        out, start, code, limit, fail_report = [], time.time(), None, None, []
        for cmd in steps:
            inner = ["runuser", "-u", USER, "--", "prlimit", f"--fsize={FILE_LIMIT}", "--", "env", "-i",
                     "PATH=/usr/local/bin:/usr/bin:/bin", f"HOME={work}", "LANG=C.UTF-8", f"TMPDIR={work}",
                     "timeout", "-k", "10", str(TIMEOUT), *cmd]
            full = ["unshare", "--net", "--", "sh", "-c", 'python3 -I -c "$0" && exec "$@"', LO_UP, *inner]
            code, stdout, stderr, limit, fails = _run_limited(full, dest, work)
            for (lines, count), name in zip(fails, ("stdout", "stderr")):
                if count: fail_report.append(f"{' '.join(cmd)} ({name}): {count} line(s) reporting a failure"
                                             + (f", the first {len(lines)} shown" if count > len(lines) else "") + ":\n" + "\n".join(lines))
            limit = limit or ("time limit" if code in (124, 137) else None)
            out.append(f"$ {' '.join(cmd)}\nexit code {code}" + (f" ({limit})" if limit else "")
                       + ("\n--- stdout ---\n" + stdout if stdout else "") + ("\n--- stderr ---\n" + stderr if stderr else ""))
            if code != 0: break
        fails = ("\n--- lines reporting a failure, from the whole output ---\n" + "\n".join(fail_report)) if fail_report else ""
        return tail("\n".join(out)) + fails + (f"\n[exit code {code}" + (f" ({limit})" if limit else "") + f"; ran in {int(time.time() - start)} s, no network, as an unprivileged user, in a throwaway copy, with memory, process, file and disk limits]")
    finally:
        shutil.rmtree(work, ignore_errors=True)
