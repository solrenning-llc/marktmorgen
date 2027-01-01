/**
 * How much of what a charge gave back was one invoice's, when the charge also paid another (#4451): goneOfShare
 * (lib/closing-refunds.ts), on figures alone. Apart from tests/closing-refunds-invoice-share.test.ts, which reads
 * whole closings and so also runs on a version without this function.
 */
import { goneOfShare } from "@/lib/closing-refunds";
import { done, is, part } from "./check";

part("How much of what a charge gave back was this invoice's");
const of = (amount: number, gone: number, share: number, own: number, elsewhere: number) => Object.values(goneOfShare({ amount, gone }, share, own, elsewhere));
is("only this invoice's: all of it, even more than its amount", [of(100, 30, 100, 0, 0), of(100, 130, 100, 0, 0)], [[30, 30, true], [130, 130, true]]);
is("shared: nothing, ours, the other's", [of(100, 0, 20, 0, 0), of(100, 10, 20, 10, 0), of(100, 50, 20, 0, 50)], [[0, 0, true], [10, 10, true], [0, 0, true]]);
is("shared, not named: unknown while either could hold it", [of(100, 10, 20, 0, 0), of(100, 85, 20, 0, 0)], [[0, 10, false], [5, 20, false]]);
is("known once the other's part is full, or this one's is", [of(100, 90, 20, 0, 80), of(100, 60, 20, 20, 0), of(100, 100, 20, 0, 0)], [[10, 10, true], [20, 20, true], [20, 20, true]]);
is("more given back under this invoice than its part (before this fix) is all counted", of(80, 50, 10, 50, 0), [50, 50, true]);
done();
