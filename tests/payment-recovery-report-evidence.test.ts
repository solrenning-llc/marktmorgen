import { recoveredFrom, recoveryReport } from "@/lib/payment-recovery-report";
import { countKey, monthOf, sentKey } from "@/lib/dunning-keys";
import { ERASING_KEY, type Store, erasingField, storeRef } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const now = Date.UTC(2026, 10, 5, 1);
const store = { sid: "c0dec0dec0dec0dec0dec0dec0dec0e1", email: "owner-recovery-evidence@example.com", handle: "recovery-evidence", previousHandles: [], releasedHandles: [], stripeAccountId: "acct_test_recovery_evidence", statsId: "f".repeat(32), currency: "usd" } as unknown as Store;
const cache = `nl:dun:report:${store.statsId}:v2`;
const invoice = (id = "in_confirmed", extra: Record<string, unknown> = {}) => ({ id, object: "invoice", status: "paid", currency: "usd", amount_paid: 1234, attempt_count: 2, paid_out_of_band: false, billing_reason: "subscription_cycle", status_transitions: { paid_at: now / 1000 - 60 }, parent: { subscription_details: { metadata: { store: store.handle } } }, ...extra });
const page = (data: unknown, has_more: unknown = false) => ({ object: "list", data, has_more });
const original = redis.pipeline;
let replies: unknown[] = [];
let reads = 0;
let writes = 0;
let fault: { command: string; reply: unknown[] } | null = null;
let eraseStoreDuringInvoiceRead = false;
let markErasingDuringInvoiceRead = false;
redis.pipeline = async commands => {
  // The cache is written by an EVAL since L-1159 (#4887); count it, so the refusal guards below still watch every write.
  if (commands.some(c => (c[0] === "SET" && c[1] === cache) || (c[0] === "EVAL" && c.includes(cache)))) writes += 1;
  if (fault && commands[0]?.[0] === fault.command) return fault.reply;
  return original(commands);
};
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  if ((init?.method ?? "GET") !== "GET" || url.pathname !== "/v1/invoices") throw new Error("Unexpected provider operation");
  if (eraseStoreDuringInvoiceRead) {
    await original([["DEL", `nl:store:id:${store.sid}`], ["DEL", cache]]);
    eraseStoreDuringInvoiceRead = false;
  }
  if (markErasingDuringInvoiceRead) {
    // The erasure walk's first step: the store's field in the erasing hash, while its live id still exists.
    await original([["HSET", ERASING_KEY, await erasingField(storeRef(store)), String(Date.now())]]);
    markErasingDuringInvoiceRead = false;
  }
  let body = replies[Math.min(reads, replies.length - 1)];
  reads += 1;
  // As Stripe does with a creation date to start from: older rows are left out, and nothing says so.
  const since = url.searchParams.get("created[gte]");
  const listed = body as { data?: unknown } | null;
  if (since !== null && Array.isArray(listed?.data)) body = { ...listed, data: listed.data.filter((row) => !(Number((row as { created?: unknown } | null)?.created) < Number(since))) };
  return new Response(JSON.stringify(body), { status: 200 });
}) as typeof fetch;
const reset = (pages: unknown[] = [page([invoice()])]) => { redis.clear(); redis.run(["SET", `nl:store:id:${store.sid}`, store.email]); replies = pages; reads = 0; writes = 0; fault = null; eraseStoreDuringInvoiceRead = false; };
async function refuses(name: string, fresh = true) {
  let refused = false;
  try { await recoveryReport(store, fresh, now); } catch { refused = true; }
  is(name + ": unconfirmed report refused", refused, true);
  is(name + ": no successful cache write", writes, 0);
  is(name + ": no successful cached result", await original([["GET", cache]]), [null]);
}
async function main() {
  process.env.STRIPE_SECRET_KEY = "sk_test_recovery_evidence_only";
  part("A renewal paid in the last 30 days can be on an invoice made long before (#4732)");
  for (const days of [59, 61, 400]) {
    reset([page([invoice("in_overdue", { created: now / 1000 - days * 86_400 })])]);
    const report = await recoveryReport(store, true, now);
    is(`an invoice made ${days} days ago and paid a minute ago is counted`, [report?.recovered, report?.cents, report?.complete], [1, 1234, true]);
  }
  reset([page([invoice("in_old", { created: now / 1000 - 61 * 86_400, status_transitions: { paid_at: now / 1000 - 31 * 86_400 } })])]);
  is("one paid before the window is not", (await recoveryReport(store, true, now))?.recovered, 0);
  part("An odd row paid before the window hides no figure");
  {
    const old = { created: now / 1000 - 500 * 86_400, status_transitions: { paid_at: now / 1000 - 31 * 86_400 } };
    for (const [name, odd] of [
      ["no currency", { currency: undefined }], ["no attempt count", { attempt_count: null }],
      ["a reason not known", { billing_reason: "a_reason_of_years_ago" }], ["no amount", { amount_paid: undefined }],
    ] as const) {
      reset([page([invoice(), invoice("in_old", { ...old, ...odd })])]);
      let asked = 0;
      const line = redis.pipeline;
      redis.pipeline = async (commands) => {
        asked += commands.filter((c) => c[0] === "EXISTS" && String(c[1]) === sentKey(store.stripeAccountId!, "in_old")).length;
        return line(commands);
      };
      const report = await recoveryReport(store, true, now);
      redis.pipeline = line;
      is(`${name}: the renewal paid now is still counted, and the old row is asked nothing`, [report?.recovered, report?.cents, report?.complete, asked], [1, 1234, true, 0]);
      reset([page([invoice(), invoice("in_new", odd)])]);
      await refuses(`the same row paid inside the window, ${name}`);
    }
    reset([page([invoice(), invoice("in_old", old), invoice("in_old", old)])]);
    await refuses("an old row listed twice");
    reset([page([invoice(), invoice("not-an-invoice", old)])]);
    await refuses("an old row with no name of its own");
  }
  part("An incomplete invoice page is not a complete zero result");
  for (const [name, reply] of [
    ["missing envelope", {}], ["null envelope", null], ["array envelope", []],
    ["missing list kind", { data: [], has_more: false }], ["missing rows", { object: "list", has_more: false }],
    ["null rows", page(null)], ["missing completion", { object: "list", data: [] }], ["null completion", page([], null)],
    ["empty partial page", page([], true)], ["missing identity", page([{}])], ["null row", page([null])],
    ["invalid identity", page([invoice("not-an-invoice")])], ["duplicate identities", page([invoice(), invoice()])],
    ["overfull page", page(Array.from({ length: 101 }, (_, n) => invoice("in_" + n)))],
    ["missing amount", page([invoice("in_amount", { amount_paid: undefined })])],
    ["numeric-text amount", page([invoice("in_amount", { amount_paid: "1234" })])],
    ["missing currency", page([invoice("in_currency", { currency: undefined })])],
    ["unknown attempt count", page([invoice("in_attempt", { attempt_count: null })])],
    ["missing payment time", page([invoice("in_time", { status_transitions: {} })])],
    ["future payment time", page([invoice("in_time", { status_transitions: { paid_at: now / 1000 + 1 } })])],
    ["unknown billing reason", page([invoice("in_reason", { billing_reason: "not_a_stripe_reason" })])],
    ["prototype-shaped billing reason", page([invoice("in_reason", { billing_reason: "__proto__" })])],
  ] as [string, unknown][]) {
    reset([reply]); await refuses(name); is(name + ": no extra provider read", reads, 1);
  }
  part("Redis evidence needs the exact envelope and values");
  for (const reply of [[], [null], [[]], [["1"]], [["1", "2", "3"]], [[null, {}]], [["bad", "2"]], [["-1", "0"]], [["9007199254740992", "0"]], [["1", 2]]] as unknown[][]) {
    reset(); fault = { command: "HMGET", reply }; await refuses("Unknown monthly counts " + JSON.stringify(reply));
  }
  reset([page([])]);
  await original([["HSET", countKey(store.statsId!, monthOf(now)), "failed", String(Number.MAX_SAFE_INTEGER), "cards", "2"]]);
  await refuses("Monthly counter total outside the exact integer range");
  reset([page([])]);
  await original([["SET", cache, JSON.stringify({ at: Math.floor(now / 1000), currency: "usd", recovered: 0, cents: 0, afterEmail: 0, afterEmailCents: 0, elsewhere: 0, month: { failed: Number.MAX_SAFE_INTEGER, cards: 2 }, complete: true })]]);
  let unsafeCacheRefused = false;
  try { await recoveryReport(store, false, now); } catch { unsafeCacheRefused = true; }
  is("cached monthly counter total outside the exact integer range is refused", unsafeCacheRefused, true);
  is("unsafe cached monthly total starts no provider work or replacement write", [reads, writes], [0, 0]);
  for (const reply of [[], [undefined], [null], ["1"], [2], [true], [1, 0]] as unknown[][]) {
    reset(); fault = { command: "EXISTS", reply }; await refuses("Unknown email receipt " + JSON.stringify(reply));
  }
  for (const reply of [[], [undefined], [0], [{}], ["{}"], ["broken JSON"], ["[]"]] as unknown[][]) {
    reset(); fault = { command: "GET", reply }; await refuses("Unknown cached reading " + JSON.stringify(reply), false); is("unknown cached response starts no provider work", reads, 0);
  }
  part("A kept report that is not this store's report of now is refused, and one that is, is read");
  const kept = { v: 3, at: Math.floor(now / 1000), currency: "usd", recovered: 2, cents: 500, afterEmail: 0, afterEmailCents: 0, elsewhere: 0, month: { failed: 0, cards: 0 }, complete: true };
  for (const [name, odd] of [["in another currency", { currency: "brl" }], ["read later than now", { at: Math.floor(now / 1000) + 1 }], ["read at no time", { at: "1790000000" }], ["of a version not known", { v: 2 }]] as const) {
    reset([page([])]);
    await original([["SET", cache, JSON.stringify({ ...kept, ...odd })]]);
    is(`${name}: refused, with no provider work and nothing written`, [await recoveryReport(store, false, now).then(() => "shown", () => "refused"), reads, writes], ["refused", 0, 0]);
  }
  reset([page([])]);
  await original([["SET", cache, JSON.stringify(kept)]]);
  is("control: the store's own is shown as kept", [(await recoveryReport(store, false, now))?.cents, reads], [500, 0]);
  part("An invoice whose payment has no time that reads is not one paid before the window");
  for (const paid_at of [0, -1, 1.5]) {
    reset([page([invoice(), invoice("in_untimed", { status_transitions: { paid_at } })])]);
    await refuses(`paid at ${paid_at}`);
  }
  part("Confirmed zero, amounts, receipts and page cap retain their meaning");
  reset([page([])]);
  const zero = await recoveryReport(store, true, now);
  is("confirmed empty invoice list and absent counters mean zero", [zero?.recovered, zero?.cents, zero?.month, zero?.complete], [0, 0, { failed: 0, cards: 0 }, true]);
  reset(); await original([["SET", sentKey(store.stripeAccountId!, "in_confirmed"), "1"], ["HSET", countKey(store.statsId!, monthOf(now)), "failed", "3", "cards", "2"]]);
  const known = await recoveryReport(store, true, now);
  is("confirmed amount, attribution and monthly counts", [known?.recovered, known?.cents, known?.afterEmail, known?.afterEmailCents, known?.month], [1, 1234, 1, 1234, { failed: 3, cards: 2 }]);
  const before = reads;
  is("confirmed cache retains the report", await recoveryReport(store, false, now), known);
  is("confirmed cache makes no provider call", reads, before);
  reset([page([invoice("in_manual", { billing_reason: "manual" })])]);
  const manual = await recoveryReport(store, true, now);
  is("recognized non-renewal invoice is not reported as recovered", [manual?.recovered, manual?.cents, manual?.complete], [0, 0, true]);
  reset([page([])]);
  await original([["HSET", countKey(store.statsId!, monthOf(now)), "failed", String(Number.MAX_SAFE_INTEGER - 2), "cards", "2"]]);
  const edge = await recoveryReport(store, true, now);
  is("largest exact monthly counter total remains known", edge?.month, { failed: Number.MAX_SAFE_INTEGER - 2, cards: 2 });
  reset([page([invoice("in_first")], true), page([invoice("in_first")])]);
  await refuses("repeated next-page identity"); is("duplicate page stops before another request", reads, 2);
  reset(Array.from({ length: 10 }, (_, n) => page([invoice("in_page" + n)], true)));
  const capped = await recoveryReport(store, true, now);
  is("existing ten-page cap is still explicitly partial", [reads, capped?.recovered, capped?.complete], [10, 10, false]);
  for (const amount of [NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    let refused = false;
    try { recoveredFrom([invoice("in_amount", { amount_paid: amount })], new Set([store.handle]), "usd", new Set(), now); } catch { refused = true; }
    is("pure recovered amount remains unknown " + String(amount), refused, true);
  }
  let overflow = false;
  try { recoveredFrom([invoice("in_large", { amount_paid: Number.MAX_SAFE_INTEGER }), invoice("in_next")], new Set([store.handle]), "usd", new Set(), now); } catch { overflow = true; }
  is("an unrepresentable total is not rounded into a known amount", overflow, true);
  part("A Stripe report that returns after store erasure cannot recreate the studio's recovery cache");
  reset([page([])]);
  await original([["SET", `nl:store:id:${store.sid}`, "owner@example.com"]]);
  eraseStoreDuringInvoiceRead = true;
  is("the report still finishes from the already-started synthetic Stripe read", (await recoveryReport(store, true, now))?.complete, true);
  is("the eraser removed the live-id fence", Number(redis.run(["EXISTS", `nl:store:id:${store.sid}`])), 0);
  is("RED: the late report does not recreate deleted store data", Number(redis.run(["EXISTS", cache])), 0);

  part("A report that returns once erasure has begun, its live id still there, writes no cache either");
  reset([page([])]);
  markErasingDuringInvoiceRead = true;
  is("the report still finishes", (await recoveryReport(store, true, now))?.complete, true);
  is("the live id is still there, so only the erasure field refuses the write", Number(redis.run(["EXISTS", `nl:store:id:${store.sid}`])), 1);
  is("no cache is written once erasure has begun", Number(redis.run(["EXISTS", cache])), 0);

  part("Control: a live store that is not being erased still gets its cache");
  reset([page([])]);
  is("the report finishes", (await recoveryReport(store, true, now))?.complete, true);
  is("its cache is written", Number(redis.run(["EXISTS", cache])), 1);
  done();
}
main().catch(error => { console.error(error); process.exit(1); });
