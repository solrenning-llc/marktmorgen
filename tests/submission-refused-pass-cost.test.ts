/**
 * Issue #5004: a student's hand-in refused for storage spends none of the store's monthly upload budget (the budget is
 * taken in openReservedVault's admission, once storage has room; lib/submission-store.ts), so what the pass does cost
 * is priced on the buyer action it took ("submission-open"): its vault listing, its Stream read, its ledger commands at
 * the reviewed bound and the daily total's store commands (SUBMISSION_REFUSED_PASS). The Blob listing it may send is the
 * blob-list line's, at most once a UTC day a store, already at its monthly most for every paid plan.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  R2_CLASS_A_MICRO_USD_PER_MILLION, STREAM_API_ALLOWANCE_MICRO_USD_PER_MILLION, UPLOAD_BUDGET_COMMANDS_PER_OPEN, UPLOAD_OPEN_FENCE_EXTRA_COMMANDS,
  UPSTASH_MICRO_USD_PER_MILLION_COMMANDS, submissionRefusedPassMicroUsd,
} from "@/lib/spend-cost-table";
import { STREAM_HELD_REQUESTS } from "@/lib/stream-rules";
import { VAULT_LIST_PAGES } from "@/lib/vault-rules";
import { PAID_UPLOAD_OPENS } from "@/lib/upload-budget-policy";
import { NON_PAYING_ALLOWANCES, STORE_ALLOWANCES } from "@/lib/store-allowance-rules";
import { BLOB_LIST_MEASURES_A_MONTH, BLOB_LIST_MEASURES_PER_OPEN, BLOB_TALLY_OPEN_COMMANDS, COMMAND, COST_LINES, SUBMISSION_REFUSED_PASS, figureCost, nonPayingWorst } from "./plan-cost-registry";

test("a refused hand-in is priced at least at its vault listing, its Stream read and its ledger commands", () => {
  const floor = (VAULT_LIST_PAGES * R2_CLASS_A_MICRO_USD_PER_MILLION + STREAM_HELD_REQUESTS * STREAM_API_ALLOWANCE_MICRO_USD_PER_MILLION
    + (UPLOAD_BUDGET_COMMANDS_PER_OPEN + UPLOAD_OPEN_FENCE_EXTRA_COMMANDS) * UPSTASH_MICRO_USD_PER_MILLION_COMMANDS) / 1_000_000;
  // floor is in micro-USD, as submissionRefusedPassMicroUsd is.
  assert.ok(submissionRefusedPassMicroUsd() >= floor, `${submissionRefusedPassMicroUsd()} < ${floor}`);
  assert.ok(SUBMISSION_REFUSED_PASS >= submissionRefusedPassMicroUsd() / 1_000_000 + BLOB_TALLY_OPEN_COMMANDS * COMMAND - 1e-15);
});

test("every buyer action carries a refused hand-in on top of its own cost", () => {
  const line = COST_LINES.find((one) => one.id === "buyer-actions")!;
  for (const tier of ["creator", "pro", "scale"] as const) {
    const units = STORE_ALLOWANCES[tier].buyer;
    assert.ok(line.monthlyUsd(tier) >= figureCost(STORE_ALLOWANCES[tier], "buyer") + units * SUBMISSION_REFUSED_PASS - 1e-12, tier);
  }
});

test("so does every one of a store that pays nothing", () => {
  const trial = NON_PAYING_ALLOWANCES.trial as { buyer: number };
  const [before, own, buyer] = [nonPayingWorst(), figureCost(NON_PAYING_ALLOWANCES.trial, "buyer"), trial.buyer];
  assert.ok(buyer > 0);
  trial.buyer = buyer + 1000;
  try {
    const more = nonPayingWorst() - before - (figureCost(NON_PAYING_ALLOWANCES.trial, "buyer") - own);
    assert.ok(more >= 1000 * SUBMISSION_REFUSED_PASS - 1e-9, String(more));
  } finally {
    trial.buyer = buyer;
  }
});

test("the Blob listing it leaves out is the blob-list line's, at its monthly most for every paid plan", () => {
  for (const tier of ["creator", "pro", "scale"] as const) {
    assert.ok(PAID_UPLOAD_OPENS[tier] * BLOB_LIST_MEASURES_PER_OPEN >= BLOB_LIST_MEASURES_A_MONTH, `${tier}: the blob-list line prices every daily listing`);
  }
});

test("the hand-in door takes the budget only in the vault's admission, after storage", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync("lib/submission-store.ts", "utf8");
  assert.ok(source.includes("() => steps.reserveStoreUpload(ask.store, ask.file.bytes, \"r2\")"));
  assert.ok(!source.includes("async () => true,"), "no admission that pays nothing");
});
