/**
 * A member held at a store's closing has every open invoice voided and every
 * draft kept as a draft (lib/closing-holds.ts, holdOne), so nothing issued
 * before the closing is collected after it. Stripe lists them in pages: they
 * are read until Stripe says no more follow, each page past the first taken
 * from the closing's budget, and a page that does not prove the list whole
 * holds nobody: nothing is written, and the member is tried again (#4347).
 * Checked against a stand-in for Stripe; nothing real is reached.
 */
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { claimHandle, setStripeAccount, storeFolder, storeForEmail, storeRef } from "@/lib/store";
import { retryHolds, workKey } from "@/lib/closing-holds";

process.env.STRIPE_SECRET_KEY = "sk_test_closing_holds_every_only";

const ACCOUNT = "acct_1ClosingEvery";
const ENDED_AT = Date.UTC(2026, 9, 1, 12);
const MEMBER = "sub_ClosingMember01";
const CUSTOMER = "cus_ClosingMember1";
const HANDLE = "closing-every-inv";
const EMAIL = "closing-every-inv@example.com";
/** The calls taken before anything is written: the member read again, the hold's own five and its refund's three. */
const OWN = 9;

type Invoice = Record<string, unknown> & { id: string };
/** The member's invoices, by status, and pages answered as they are in place of the stand-in's own ("status page"). */
let lists: Record<string, Invoice[]> = {};
const asIs = new Map<string, unknown>();
const writes: { path: string; body: URLSearchParams }[] = [];
const pages: string[] = [];
/** Before which list asked, counted from 1, a draft is finalized; and whether the drafts' list still gives it. */
let finalizes = 0;
let staysDraft = false;

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  if (url.hostname !== "api.stripe.com") return new Response(null, { status: 404 });
  const path = url.pathname.replace(/^\/v1/, "");
  if ((init?.method ?? "GET") !== "GET") {
    writes.push({ path, body: new URLSearchParams(String(init?.body ?? "")) });
    return json({ id: path.split("/").at(-1) === "void" ? path.split("/").at(-2) : path.split("/").at(-1) });
  }
  if (path === `/subscriptions/${MEMBER}`) return json({ id: MEMBER, status: "past_due", metadata: { store: HANDLE }, customer: { id: CUSTOMER, email: "member@example.com" } });
  if (path === "/invoices") {
    const status = url.searchParams.get("status") ?? "";
    const after = url.searchParams.get("starting_after");
    if (status !== "paid") pages.push(status);
    // An empty id is none to start after: Stripe refuses it.
    if (after === "") return json({ error: { type: "invalid_request_error", message: "You passed an empty string for 'starting_after'." } }, 400);
    // Stripe finalizes the member's draft once the first of the two lists is answered.
    if (finalizes === pages.length) lists = { open: [...(lists.open ?? []), ...(lists.draft ?? [])], ...(staysDraft ? { draft: lists.draft ?? [] } : {}) };
    const given = asIs.get(`${status} ${pages.filter((one) => one === status).length}`);
    if (given !== undefined) return json(given);
    const all = lists[status] ?? [];
    const from = after ? all.findIndex((row) => row.id === after) + 1 : 0;
    const size = Number(url.searchParams.get("limit"));
    return json({ object: "list", data: all.slice(from, from + size), has_more: from + size < all.length });
  }
  return json({ error: { message: `no stand-in for ${path}` } }, 404);
}) as typeof fetch;

const invoice = (status: string, n: number, extra: Record<string, unknown> = {}): Invoice => ({
  id: `in_Every${status}${String(n).padStart(5, "0")}`, status, subscription: MEMBER, customer: CUSTOMER, ...(status === "draft" ? { auto_advance: true } : {}), ...extra,
});
const many = (status: string, count: number) => Array.from({ length: count }, (_, i) => invoice(status, i + 1));

/** One day's try at the member, with this many calls left in the closing's budget. */
async function tryMember(calls: number, given: Record<string, Invoice[]>, odd: [string, unknown][] = []) {
  redis.clear();
  writes.length = 0;
  pages.length = 0;
  lists = given;
  asIs.clear();
  for (const [page, reply] of odd) asIs.set(page, reply);
  await claimHandle(EMAIL, HANDLE, "Closing every invoice", "");
  await setStripeAccount(EMAIL, ACCOUNT, true);
  const store = (await storeForEmail(EMAIL))!;
  const folder = await storeFolder(storeRef(store));
  await redis.pipeline([["HSET", workKey(folder), "calls", calls, `f:${MEMBER}`, "1", `m:${MEMBER}`, "member@example.com"]]);
  const counts = await retryHolds(store, ENDED_AT, Date.now() + 60_000);
  const [left, kept] = await redis.pipeline([["HGET", workKey(folder), "calls"], ["HGET", workKey(folder), `d:${MEMBER}`]]);
  return {
    voided: new Set(writes.filter((w) => w.path.endsWith("/void")).map((w) => w.path.split("/")[2])).size,
    drafts: new Set(writes.filter((w) => w.body.get("auto_advance") === "false").map((w) => w.path.split("/")[2])).size,
    paused: writes.some((w) => w.path === `/subscriptions/${MEMBER}`),
    written: writes.length,
    left: Number(left),
    kept: typeof kept === "string" ? kept.split(",").length : 0,
    ...counts,
  };
}

async function main() {
  part("Every open invoice is voided, however many there are");
  for (const [count, asked] of [[10, 1], [11, 1], [100, 1], [101, 2], [230, 3]]) {
    const held = await tryMember(1000, { open: many("open", count) });
    is(`${count}: all voided, the member held, nothing left to try`, [held.voided, held.paused, held.failed, held.over], [count, true, 0, 0]);
    is(`${count}: ${asked} page(s) read, and each past the first taken from the budget`, [pages.filter((s) => s === "open").length, 1000 - held.left], [asked, OWN + (asked - 1) + count]);
  }

  part("Every draft is kept as a draft, and written down to be let go again");
  for (const [count, asked] of [[11, 1], [101, 2]]) {
    const held = await tryMember(1000, { draft: many("draft", count) });
    is(`${count}: all kept and written down, the member held`, [held.drafts, held.kept, held.paused, held.failed], [count, count, true, 0]);
    is(`${count}: the calls taken`, 1000 - held.left, OWN + (asked - 1) + 2 * count);
  }

  {
    const again = await tryMember(1000, { draft: [invoice("draft", 1, { metadata: { closing_draft: "1" } })] });
    is("one marked by a hold before, and let go on since: kept again, and written down once", [again.drafts, again.kept, 1000 - again.left], [1, 1, OWN + 2]);
  }

  part("A draft Stripe finalizes while the lists are read is voided like any open invoice");
  for (const stays of [false, true]) {
    finalizes = stays ? 1 : 2;
    staysDraft = stays;
    const held = await tryMember(1000, { draft: many("draft", 1) });
    is(stays ? "given in both lists" : "between the two", [held.voided, held.drafts, held.kept, held.paused, held.failed], [1, 0, 0, true, 0]);
  }
  finalizes = 0;

  part("A list that is not proved whole holds nobody: nothing is written, and the member is tried again");
  for (const status of ["open", "draft"]) {
    const whole = { [status]: many(status, 150) };
    const second = many(status, 150).slice(100);
    const odd: [string, [string, unknown][]][] = [
      ["a first page that does not say whether more follow", [[`${status} 1`, { object: "list", data: many(status, 10) }]]],
      ["one that says so with a word", [[`${status} 1`, { object: "list", data: many(status, 10), has_more: "false" }]]],
      ["an empty page that says more follow", [[`${status} 1`, { object: "list", data: [], has_more: true }]]],
      ["a second page that is not a list", [[`${status} 2`, { object: "list" }]]],
      ["a second page with another member's invoice", [[`${status} 2`, { object: "list", data: [...second, invoice(status, 900, { subscription: "sub_SomebodyElse1" })], has_more: false }]]],
      ["the first page given again", [[`${status} 2`, { object: "list", data: many(status, 100), has_more: true }]]],
      ["an invoice listed twice in one page", [[`${status} 1`, { object: "list", data: [...many(status, 2), invoice(status, 1)], has_more: false }]]],
    ];
    for (const [what, replies] of odd) {
      const held = await tryMember(1000, whole, replies);
      is(`${status}: ${what}`, [held.written, held.failed, held.over], [0, 1, 0]);
    }
  }

  part("A budget that does not cover the next page, or the writes: nothing is written, and the member is told it may be charged");
  for (const status of ["open", "draft"]) {
    const page = await tryMember(OWN, { [status]: many(status, 101) });
    is(`${status}: no call left for the second page`, [page.written, page.over, page.failed, page.left, pages.filter((s) => s === status).length], [0, 1, 0, 0, 1]);
  }
  const both = await tryMember(OWN, { draft: many("draft", 1), open: many("open", 101) });
  is("no call left for the second page of the open ones, with a draft read before", [both.written, both.over, both.failed], [0, 1, 0]);
  const short = await tryMember(OWN + 1 + 100, { open: many("open", 101) });
  is("one call short of the last void", [short.written, short.over, short.failed], [0, 1, 0]);
  const exact = await tryMember(OWN + 1 + 101, { open: many("open", 101) });
  is("exactly enough", [exact.voided, exact.paused, exact.over, exact.left], [101, true, 0, 0]);
  done();
}

main().catch((error) => { console.error(error); process.exit(1); });
