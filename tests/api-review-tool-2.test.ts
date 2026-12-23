/**
 * Share 2 of 2 of tooling/api-review/test_review.py (#5817); share 1, the reviewed SHA-256 and the rest are in
 * tests/api-review-tool.test.ts.
 */
import { done, part } from "./check";
import { runShare } from "./api-review-share";

part("the program's own tests, share 2 of 2");
// Share 1 makes one check more: the 49 checks marked share() go 25 to share 1 and 24 to share 2 (#5870).
runShare(2, 1005);

done();
