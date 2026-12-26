/**
 * Issues #4178 and #4180 (Codex V, uploads/storage): an email's picture (lib/mail-pictures.ts, keepMailPicture) and a
 * buyer's review photo (lib/review-photo.ts, putReviewPhoto) are new files in the store's images/<imageFolder>/
 * folder, which the storage brake never measures (lib/storage-quota.ts lists stores/<folder>/ and the vault), and no
 * line priced what they keep: each was a cost with no ceiling in the registry. Each now has its own line, at the
 * bound the code already holds it to, for the first year: an email picture takes one of the store's integration units
 * ("mail-picture", lib/metered-limits.ts), and a review photo one of the store's own count (takeReviewPhoto), since an order
 * may hold many products, each with a review of its own (tests/review-photo-limit.test.ts puts them through the route). Whether email pictures get a count of their own is the owner's (a new visible limit);
 * this prices what keeping them costs without one.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_MAIL_PICTURE_BYTES } from "@/lib/mail-picture-rules";
import { MAX_REVIEW_PHOTOS, MAX_REVIEW_PHOTO_BYTES, REVIEW_PHOTO_WINDOW_DAYS } from "@/lib/review-summary";
import { ORDERS_INCLUDED } from "@/lib/order-rules";
import { STORE_ALLOWANCES } from "@/lib/store-allowance-rules";
import { TASK_ROOM_BYTES } from "@/lib/assignment-rules";
import { COMMUNITY_PICTURES, PICTURE_BYTES } from "@/lib/community-picture-rules";
import { paidStorageBytes } from "@/lib/storage-rules";
import { CLOSING_DAYS, WARN_WEEK_DAYS } from "@/lib/plan-closing-rules";
import { COST_LINES, GB, PER_PAYMENT_LINES, STORAGE_PER_GB } from "./plan-cost-registry";

const TIERS = ["creator", "pro", "scale"] as const;
const lineNaming = (file: string, name: string) => COST_LINES.find((line) => line.sources.some((source) => source.file === file && source.names.includes(name)));

test("a line prices the review photos kept, at every one the store may put in a year", () => {
  const line = lineNaming("lib/review-photo.ts", "putReviewPhoto");
  assert.ok(line, "a line names putReviewPhoto");
  for (const tier of TIERS) {
    const bound = ((ORDERS_INCLUDED[tier] * Math.ceil(365 / REVIEW_PHOTO_WINDOW_DAYS) * MAX_REVIEW_PHOTOS * MAX_REVIEW_PHOTO_BYTES) / GB) * STORAGE_PER_GB;
    assert.ok(line.monthlyUsd(tier) >= bound - 1e-12, `${tier}: ${line.monthlyUsd(tier)} < ${bound}`);
  }
});

test("a line prices the email pictures kept, at every integration unit's picture for a year", () => {
  const line = lineNaming("lib/mail-pictures.ts", "keepMailPicture");
  assert.ok(line, "a line names keepMailPicture");
  for (const tier of TIERS) {
    const bound = ((STORE_ALLOWANCES[tier].integration * 12 * MAX_MAIL_PICTURE_BYTES) / GB) * STORAGE_PER_GB;
    assert.ok(line.monthlyUsd(tier) >= bound - 1e-12, `${tier}: ${line.monthlyUsd(tier)} < ${bound}`);
  }
});

test("both are still kept from a plan's end to its closing day, and priced there too", () => {
  const line = PER_PAYMENT_LINES.find((one) => one.id === "retained-files");
  assert.ok(line, "a line prices the files kept after a plan ends");
  for (const tier of TIERS) {
    const bytes = STORE_ALLOWANCES[tier].integration * 12 * MAX_MAIL_PICTURE_BYTES + ORDERS_INCLUDED[tier] * Math.ceil(365 / REVIEW_PHOTO_WINDOW_DAYS) * MAX_REVIEW_PHOTOS * MAX_REVIEW_PHOTO_BYTES;
    const rest = paidStorageBytes(tier) + TASK_ROOM_BYTES[tier] + COMMUNITY_PICTURES[tier] * PICTURE_BYTES;
    const bound = ((bytes + rest) / GB) * STORAGE_PER_GB * ((CLOSING_DAYS + WARN_WEEK_DAYS) / 30);
    assert.ok(line.monthlyUsd(tier) >= bound - 1e-9, `${tier}: ${line.monthlyUsd(tier)} < ${bound}`);
  }
});
