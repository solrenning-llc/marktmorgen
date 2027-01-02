/**
 * One share of tooling/api-review/test_review.py, as tests/api-review-tool.test.ts and tests/api-review-tool-2.test.ts
 * run it (#5817): the checks marked share() there go to the two shares in turn, and every other check runs in each.
 */
import { spawnSync } from "node:child_process";
import { is } from "./check";

/**
 * The checks that the CI, which does not run as root, cannot make, by the words test_review.py says them with. This one makes
 * control groups of the system's own, which takes root; the checks before it there hold the same limits on groups that are not real.
 */
export const RUNNER_CANNOT = [
  "on the system's own control groups, a run that starts more processes than its limit is held to it, one past its memory is ended and said so, and none of their processes, nor their group, is left, also when the run made a group inside its own",
];

/**
 * How many checks a run of the suite made, from the last line it printed, or undefined when it did not make every one: a
 * check that the machine could not make fails nothing there, and is said after the count ("1 not run here, said above."),
 * so a run that left one out is no pass here, whatever its count (#5941), save one that left out only checks that
 * RUNNER_CANNOT names. Those checks are read only where report() writes them, two lines each, right above the last line,
 * and only as many as that line says: whatever comes before says nothing of the run, whoever printed it.
 */
export function madeAll(stdout: string): number | undefined {
  const last = /(?:^|\n)((?:NOT RUN .*\n {2}why: .*\n)*)(\d+) checks, all passing\.(?: (\d+) not run here, said above\.)?\n?$/.exec(stdout);
  if (!last) return undefined;
  const above = [...last[1].matchAll(/^NOT RUN (.*)$/gm)].map((said) => said[1]);
  const count = Number(last[3] ?? 0);
  if (above.length < count) return undefined;
  const left = above.slice(above.length - count);
  if (new Set(left).size !== left.length) return undefined;
  return left.every((what) => RUNNER_CANNOT.includes(what)) ? Number(last[2]) : undefined;
}

type Ran = { status: number | null; stdout: string | null; stderr?: string | null; error?: Error };

/** The suite's share index of 2, run. */
function runSuite(index: 1 | 2): Ran {
  // The limit ends a hung run, and a busy runner does not reach it: 300 seconds did, on a run whose checks all passed
  // (#5695), 540 seconds did in a merge group, and 580 seconds did for the whole suite (#5817). It stays under the
  // runner's 600 seconds for the whole file (TEST_FILE_TIMEOUT_MS), so the file still says what stopped.
  return spawnSync("python3", ["tooling/api-review/test_review.py"], {
    encoding: "utf8",
    timeout: 580_000,
    env: { ...process.env, TEST_REVIEW_SHARE: `${index}/2` },
  });
}

/**
 * Runs share index of 2, which must pass with at least least checks and make its turn of the checks marked share(). The
 * run and what says each claim are for tests/api-review-share-made.test.ts alone.
 */
export function runShare(index: 1 | 2, least: number, run: (index: 1 | 2) => Ran = runSuite, say: (name: string, got: unknown, wanted: unknown) => void = is): void {
  const r = run(index);
  const total = madeAll(r.stdout ?? "");
  say(`test_review.py share ${index} of 2 passes`, r.status === 0 && Boolean(total), true);
  for (const what of (r.stdout ?? "").match(/^NOT RUN .*(?:\n {2}why: .*)?$/gm) ?? []) console.log(what.replace(/^/gm, "      "));
  if (!(r.status === 0 && total)) console.log(`${r.stdout ?? ""}${r.stderr ?? ""}`.slice(-4000) + (r.error ? `\n${r.error.message}` : ""));
  say(`and runs at least ${least} checks`, (total ?? 0) >= least, true);
  // The share makes the checks marked share() whose numbers (from 1) are index, index + 2, ...: their count and their sum
  // tell that it made its own turn and not the other share's.
  const marked = /(\d+) of the (\d+) checks marked share\(\) made in this run; their numbers add up to (\d+)\./.exec(r.stdout ?? "");
  const all = Number(marked?.[2] ?? 0);
  const turn = Array.from({ length: all }, (_, k) => k + 1).filter((n) => n % 2 === index % 2);
  say(
    "and makes its turn of the checks marked share(), of at least 49",
    [Number(marked?.[1] ?? -1), Number(marked?.[3] ?? -1), all >= 49],
    [turn.length, turn.reduce((sum, n) => sum + n, 0), true],
  );
}
