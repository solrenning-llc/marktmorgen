/**
 * Share 4 of 4 of tooling/api-review/test_review.py (#5817, #6068); share 1, the reviewed SHA-256 and the rest are in
 * tests/api-review-tool.test.ts.
 */
import { done, part } from "./check";
import { runShare } from "./api-review-share";

part("the program's own tests, share 4 of 4");
runShare(4, 952);

done();
