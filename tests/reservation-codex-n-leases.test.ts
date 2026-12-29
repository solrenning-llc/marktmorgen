import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { reservations } from "../scripts/reservation-check.mjs";

// #3206 kept Codex N's SG2(17) row while N still held hunks of lib/store-join.ts. Codex only reads the
// repository since 12/11/2026, so Claude 2, its releaser (READ_ONLY_AGENTS), removed that stalled row
// (#4954, on the coordinator's request for #2287) and Codex A3's row for its closed #2338 (for #3817).
// On 28/12/2026 the owner approved the release of every row that was left: nobody works as Codex any more. Eleven of the
// fifteen branches they named are in main. Whoever takes up one of the four still open (#2352, #2430, #2435, #2757)
// reserves what it needs in that agent's own file. These checks keep the released files free.
const text = readFileSync("docs/reservations/codex.md", "utf8");
const rows = reservations(text);
const held = (item: string) => rows.filter((r) => r.item.startsWith(item)).map((r) => r.file);

test("Codex N's SG2(17) remaining-callers row is released and no longer reserves lib/store-join.ts", () => {
  assert.equal(text.includes("SG2(17): remaining paid-email callers fail closed"), false);
  assert.equal(rows.some((r) => r.file === "lib/store-join.ts"), false, "lib/store-join.ts is still reserved in codex.md");
});

// On 21/11/2026 the coordinator (Claude 5 ibqho, 20261121T220653Z-claude-5-ibqho-c51b, option (a)) released Codex N's
// #2674 extension row for #3067: #2674 already conflicts with main in lib/inbound-mail.ts and will be re-merged on top of
// #3067's block by its adopter (Claude 5 iacVn3r, 20261121T220553Z-claude-5-f44e and 20261121T225749Z-claude-5-cdd3),
// who re-reserves what it still needs after #3067 enters. #2674's "unknown -> retry" is not superseded by main: main's
// withinLimit is fail-open when Redis cannot be asked. A releaser only removes whole rows (onlyRemoves), so the row goes.
test("Codex N's #2674 extension row is released, and lib/inbound-mail.ts is no longer reserved", () => {
  assert.deepEqual(held("SG2(17) #2674 extension"), []);
  assert.equal(rows.some((r) => r.file === "lib/inbound-mail.ts"), false, "lib/inbound-mail.ts is still reserved in codex.md");
});

test("Codex H2's SES row, whose port went to #3067 on 09/11 (C1-20261109-1603-TODOS-71), is released", () => {
  assert.deepEqual(held("SES/CX123(24): require exact deduplication claim evidence"), []);
  assert.equal(rows.some((r) => r.file === "tests/ses-dedup-ack-world.ts"), false, "tests/ses-dedup-ack-world.ts is still reserved in codex.md");
});

test("Codex A3's row for the closed #2338 (codex/a3-c97a-email) is released", () => {
  assert.deepEqual(held("CX-101(1) / CX-102(a)"), []);
  assert.equal(text.includes("codex/a3-c97a-email"), false);
});

test("no row is left: Codex reserves no file", () => {
  assert.deepEqual(rows, []);
  // The table stays, whole and empty, for the check that reads it: nothing follows its separator, so no row is hidden
  // under another heading or in a second table.
  const table = "## Reservations before code\n\n| Agent | Item | Branch | Files (exact paths) | Since (Fortaleza) |\n| --- | --- | --- | --- | --- |";
  assert.equal(text.split(table).length, 2);
  assert.equal(text.split(table)[1].trim(), "");
});

test("no row records lib/inbox.ts as a hunk lease, since main released it on 09/11", () => {
  assert.doesNotMatch(text, /lib\/inbox\.ts: ONLY/);
  assert.doesNotMatch(text, /Additional lib\/inbox\.ts lease/);
});
