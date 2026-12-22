/**
 * What tests/api-review-share.ts takes for a whole run of tooling/api-review/test_review.py: one that left a check out,
 * because the machine could not make it, is not one, even when its count reaches the floor of its share (#5941). The
 * lines are the ones report() writes there, held by that file's own check of report().
 */
import { madeAll } from "./api-review-share";
import { done, is, part } from "./check";

part("a run counts only when it made every check");
is("a run that made every check gives their number", madeAll("said before\n1 of the 2 checks marked share() made\n908 checks, all passing.\n"), 908);
is(
  "one that left a check out gives none, whatever its count",
  madeAll("NOT RUN wait_writable\n  why: the limit is 1024\n908 checks, all passing. 1 not run here, said above.\n"),
  undefined,
);
is("nor does one with a check failing, or one that did not end", [madeAll("FAIL x\n1 of 908 checks failing.\n"), madeAll("")], [undefined, undefined]);

done();
