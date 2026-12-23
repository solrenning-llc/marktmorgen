/**
 * What tests/api-review-share.ts takes for a whole run of tooling/api-review/test_review.py: one that left a check out,
 * because the machine could not make it, is not one, even when its count reaches the floor of its share (#5941). The
 * lines are the ones report() writes there, held by that file's own check of report().
 */
import { madeAll, runShare } from "./api-review-share";
import { done, is, part } from "./check";

part("a run counts only when it made every check");
is("a run that made every check gives their number", madeAll("said before\n1 of the 2 checks marked share() made\n908 checks, all passing.\n"), 908);
is(
  "one that left a check out gives none, whatever its count",
  madeAll("NOT RUN wait_writable\n  why: the limit is 1024\n908 checks, all passing. 1 not run here, said above.\n"),
  undefined,
);
is("nor does one with a check failing, or one that did not end", [madeAll("FAIL x\n1 of 908 checks failing.\n"), madeAll("")], [undefined, undefined]);
is(
  "only the last line says it: one before it, of another program, is not read",
  [
    madeAll("908 checks, all passing.\n907 checks, all passing. 1 not run here, said above.\n"),
    madeAll("908 checks, all passing.\nFAIL x\n1 of 908 checks failing.\n"),
    madeAll("10 checks, all passing.\n908 checks, all passing.\n"),
    madeAll("908 checks, all passing.\nsaid after\n"),
  ],
  [undefined, undefined, 908, undefined],
);

part("and runShare refuses the run that left one out");
/** Which of runShare's claims hold for a run that printed said and ended with status: it passed, its floor, its turn. */
const claims = (said: string, status = 0) => {
  const held: boolean[] = [];
  // Its own word on a run that failed is not this test's.
  const log = console.log;
  console.log = () => undefined;
  try {
    runShare(1, 900, () => ({ status, stdout: `25 of the 49 checks marked share() made in this run; their numbers add up to 625.\n${said}` }), (_, got, wanted) => held.push(JSON.stringify(got) === JSON.stringify(wanted)));
  } finally {
    console.log = log;
  }
  return held;
};
is("a run that made every check, at its floor, is taken", claims("900 checks, all passing.\n"), [true, true, true]);
is("one that left a check out is refused, though its count reaches the floor", claims("NOT RUN x\n  why: y\n900 checks, all passing. 1 not run here, said above.\n"), [false, false, true]);
is("one below its floor is refused", claims("899 checks, all passing.\n"), [true, false, true]);
is("and one that ended with an error is, whatever it said", claims("900 checks, all passing.\n", 1), [false, true, true]);

done();
