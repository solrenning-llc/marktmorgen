/**
 * Share 2 of 2 of tooling/api-review/test_review.py (#5817); share 1, the reviewed SHA-256 and the rest are in
 * tests/api-review-tool.test.ts.
 */
import { done, part } from "./check";
import { runShare } from "./api-review-share";

part("the program's own tests, share 2 of 2");
runShare(2, 779);

done();
