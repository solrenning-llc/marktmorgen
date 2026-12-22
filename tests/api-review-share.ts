/**
 * One share of tooling/api-review/test_review.py, as tests/api-review-tool.test.ts and tests/api-review-tool-2.test.ts
 * to -4 run it (#5817, #6068): the checks marked share() there go to the four shares in turn, and every other check runs
 * in each.
 */
import { spawnSync } from "node:child_process";
import { is } from "./check";

/**
 * The checks no runner of the CI can make, by the words test_review.py says them with, since each takes root. The first
 * makes control groups of the system's own; the checks before it there hold the same limits on groups that are not real.
 * The second makes namespaces and changes its user; the checks before it there hold the order of what is done for it, and
 * that no step starts when one of them fails, with nothing of it really done. The third is
 * a whole run so isolated, with its control groups; the checks before it there run the tool with nothing isolated.
 */
export const RUNNER_CANNOT = [
  "on the system's own control groups, a run that starts more processes than its limit is held to it, one past its memory is ended and said so, and none of their processes, nor their groups, is left",
  "a step really isolated runs as its user with no group and no way back to root, sees one network interface, the loopback, which works, writes its own folder and an empty /dev/shm and nothing else, finds of the folders open to every user, and of /run, nothing but the way to its own and to what it is given to read, calls no socket there, does not start when it would find one, holds each file to its limit, has only the environment it is given, and is ended at its time",
  "a whole run of the run_test tool, isolated for real: the links' check and the test run as the run's user, in the copy, which can write beside the copy, as the launcher does, and nothing else, reads the packages, and nothing is left",
];

/**
 * How many checks a run of the suite made, from the last line it printed, or undefined when it did not make every one: a
 * check that the machine could not make fails nothing there, and is said after the count ("1 not run here, said above."),
 * so a run that left one out is no pass here, whatever its count (#5941), save one that left out only checks that
 * RUNNER_CANNOT names. A line before the last says nothing of the run.
 */
export function madeAll(stdout: string): number | undefined {
  const last = /(?:^|\n)(\d+) checks, all passing\.(?: (\d+) not run here, said above\.)?\n?$/.exec(stdout);
  const left = [...stdout.matchAll(/^NOT RUN (.*)$/gm)].map((said) => said[1]);
  if (!last || left.length !== Number(last[2] ?? 0) || new Set(left).size !== left.length) return undefined;
  return left.every((what) => RUNNER_CANNOT.includes(what)) ? Number(last[1]) : undefined;
}

type Ran = { status: number | null; stdout: string | null; stderr?: string | null; error?: Error };

/** How many shares the suite runs in, one test file each: two came near the runner's limit on a busy machine (#6068). */
export const SHARES = 4;
type Share = 1 | 2 | 3 | 4;

/** The suite's share index of SHARES, run. */
function runSuite(index: Share): Ran {
  // The limit ends a hung run, and a busy runner does not reach it: 300 seconds did, on a run whose checks all passed
  // (#5695), 540 seconds did in a merge group, and 580 seconds did for the whole suite (#5817). It stays under the
  // runner's 600 seconds for the whole file (TEST_FILE_TIMEOUT_MS), so the file still says what stopped.
  return spawnSync("python3", ["tooling/api-review/test_review.py"], {
    encoding: "utf8",
    timeout: 580_000,
    env: { ...process.env, TEST_REVIEW_SHARE: `${index}/${SHARES}` },
  });
}

/**
 * Runs share index of SHARES, which must pass with at least least checks and make its turn of the checks marked share(). The
 * run and what says each claim are for tests/api-review-share-made.test.ts alone.
 */
export function runShare(index: Share, least: number, run: (index: Share) => Ran = runSuite, say: (name: string, got: unknown, wanted: unknown) => void = is): void {
  const r = run(index);
  const total = madeAll(r.stdout ?? "");
  say(`test_review.py share ${index} of ${SHARES} passes`, r.status === 0 && Boolean(total), true);
  for (const what of (r.stdout ?? "").match(/^NOT RUN .*$/gm) ?? []) console.log(`      ${what}`);
  if (!(r.status === 0 && total)) console.log(`${r.stdout ?? ""}${r.stderr ?? ""}`.slice(-4000) + (r.error ? `\n${r.error.message}` : ""));
  say(`and runs at least ${least} checks`, (total ?? 0) >= least, true);
  // The share makes the checks marked share() whose numbers (from 1) are index, index + SHARES, ...: their count and
  // their sum tell that it made its own turn and not another share's.
  const marked = /(\d+) of the (\d+) checks marked share\(\) made in this run; their numbers add up to (\d+)\./.exec(r.stdout ?? "");
  const all = Number(marked?.[2] ?? 0);
  const turn = Array.from({ length: all }, (_, k) => k + 1).filter((n) => n % SHARES === index % SHARES);
  say(
    "and makes its turn of the checks marked share(), of at least 60",
    [Number(marked?.[1] ?? -1), Number(marked?.[3] ?? -1), all >= 60],
    [turn.length, turn.reduce((sum, n) => sum + n, 0), true],
  );
}
