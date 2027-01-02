/**
 * What tests/api-review-share.ts takes for a whole run of tooling/api-review/test_review.py: one that left a check out,
 * because the machine could not make it, is not one, even when its count reaches the floor of its share (#5941), unless
 * it is one that the CI, which does not run as root, cannot make, named in RUNNER_CANNOT. The
 * lines are the ones report() writes there, held by that file's own check of report().
 */
import { madeAll, RUNNER_CANNOT, runShare } from "./api-review-share";
import { done, is, part } from "./check";

part("a run counts only when it made every check");
is("a run that made every check gives their number", madeAll("said before\n1 of the 2 checks marked share() made\n908 checks, all passing.\n"), 908);
is(
  "one that left a check out gives none, whatever its count",
  madeAll("NOT RUN wait_writable\n  why: the limit is 1024\n908 checks, all passing. 1 not run here, said above.\n"),
  undefined,
);
const [named] = RUNNER_CANNOT;
is(
  "one that left out only a check no runner can make gives its number, and none with another left out too, with one said twice, or with more counted than are there",
  [
    madeAll(`NOT RUN ${named}\n  why: z\n908 checks, all passing. 1 not run here, said above.\n`),
    madeAll(`NOT RUN ${named}\n  why: z\nNOT RUN x\n  why: y\n908 checks, all passing. 2 not run here, said above.\n`),
    madeAll(`NOT RUN ${named}\n  why: z\nNOT RUN ${named}\n  why: z\n908 checks, all passing. 2 not run here, said above.\n`),
    madeAll(`NOT RUN ${named}\n  why: z\n908 checks, all passing. 2 not run here, said above.\n`),
    madeAll(`NOT RUN ${named}\n  why: z\n908 checks, all passing.\n`),
    madeAll(`NOT RUN ${named} and more\n  why: z\n908 checks, all passing. 1 not run here, said above.\n`),
  ],
  [908, undefined, undefined, undefined, 908, undefined],
);
is("nor does one with a check failing, or one that did not end", [madeAll("FAIL x\n1 of 908 checks failing.\n"), madeAll("")], [undefined, undefined]);
is(
  "only the last line and what is right above it say it: what came before, of another program, is not read",
  [
    madeAll("908 checks, all passing.\n907 checks, all passing. 1 not run here, said above.\n"),
    madeAll("908 checks, all passing.\nFAIL x\n1 of 908 checks failing.\n"),
    madeAll("10 checks, all passing.\n908 checks, all passing.\n"),
    madeAll("908 checks, all passing.\nsaid after\n"),
    madeAll("NOT RUN x\n  why: y\nsaid between\n908 checks, all passing.\n"),
    madeAll(`NOT RUN x\nsaid between\nNOT RUN ${named}\n  why: z\n908 checks, all passing. 1 not run here, said above.\n`),
    madeAll(`NOT RUN ${named}\n  why: z\nsaid between\n908 checks, all passing. 1 not run here, said above.\n`),
    madeAll(`NOT RUN ${named}\n908 checks, all passing. 1 not run here, said above.\n`),
    madeAll("NOT RUN x\n  why: y\n908 checks, all passing.\n"),
    madeAll(`NOT RUN x\n  why: y\nNOT RUN ${named}\n  why: z\n908 checks, all passing. 1 not run here, said above.\n`),
  ],
  [undefined, undefined, 908, undefined, 908, 908, undefined, undefined, 908, 908],
);

part("and runShare refuses the run that left one out");
/** Which of runShare's claims hold for a run that printed said and ended with status: it passed, its floor, its turn; and what it logs, added to words. */
const claims = (said: string, status = 0, words: string[] = []) => {
  const held: boolean[] = [];
  // Its own word on a run that failed is not this test's.
  const log = console.log;
  console.log = (...what: unknown[]) => void words.push(what.join(" "));
  try {
    runShare(1, 900, () => ({ status, stdout: `25 of the 49 checks marked share() made in this run; their numbers add up to 625.\n${said}` }), (_, got, wanted) => held.push(JSON.stringify(got) === JSON.stringify(wanted)));
  } finally {
    console.log = log;
  }
  return held;
};
is("a run that made every check, at its floor, is taken", claims("900 checks, all passing.\n"), [true, true, true]);
is("one that left a check out is refused, though its count reaches the floor", claims("NOT RUN x\n  why: y\n900 checks, all passing. 1 not run here, said above.\n"), [false, false, true]);
const words: string[] = [];
is(
  "a check no runner can make is left out with its reason in the log",
  [claims(`NOT RUN ${named}\n  why: /sys/fs/cgroup only reads\n900 checks, all passing. 1 not run here, said above.\n`, 0, words), words],
  [[true, true, true], [`      NOT RUN ${named}\n        why: /sys/fs/cgroup only reads`]],
);
is("one below its floor is refused", claims("899 checks, all passing.\n"), [true, false, true]);
is("and one that ended with an error is, whatever it said", claims("900 checks, all passing.\n", 1), [false, true, true]);

done();
