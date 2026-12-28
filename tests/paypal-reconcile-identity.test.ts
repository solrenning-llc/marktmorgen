/**
 * The daily PayPal reconciliation (settlePayPal) books a payout only on unambiguous evidence for that line.
 *
 * #4656: two lines of one batch that came back SUCCESS with the same payout_item_id were both dropped from the
 * batch, although the book's once-only write (by that item id) held only one of them: the other was owed again and
 * the next payday paid it twice. A sender_item_id read twice let the last row overwrite the first. A read that
 * repeats either id now keeps the whole batch on its way, read again next time.
 *
 * #4657: a SUCCESS item whose receiver is another address was booked as paid to the affiliate. A line that kept
 * its receiver's print when it was sent is now booked only when the receiver PayPal answers has that same print.
 *
 * #4417: a SUCCESS item was booked with our own figure whatever amount or currency PayPal named. #4387: a page about
 * another batch, DENIED, released the lines of the batch asked for. Both now keep the line on its way.
 *
 * Test by Codex X8 (X8-20261113-1727 and -1817 reports), transcribed by Claude 2; PayPal, Stripe, Redis and the
 * book are synthetic.
 */
import { createHmac } from "node:crypto";
import { deriveKey } from "@/lib/secret-box";
import { paypalChecks, connectPayPal, payWithPayPal, settlePayPal } from "@/lib/paypal-payouts";
import { readBook } from "@/lib/affiliates";
import type { Store } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { markLive } from "./live-store";
import { done, is, part } from "./check";

const STATS = "statsrec01";
const OPEN = `nl:pp:open:${STATS}`;
const CLIENT = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
const SECRET = "EFGHijklMNOPqrstUVWXyz0123456789abcd";
const DAY = 86_400_000;

/** What the stand-in does with the next POST. */
type Next = "make" | "make-then-drop" | "drop-before" | "server" | "garbled" | "forget-key";
let next: Next = "make";
/** Whether a duplicate sender_batch_id's refusal carries the link to the original batch. */
let duplicateLink = true;
const byKey = new Map<string, { status: number; body: unknown }>();
const bySender = new Map<string, string>();
let batches = 0;
/** Stripe's refunds as readBook reads them (review of Codex G on #2681, second GRAVE). */
const stripeState = "normal" as "normal" | "down" | "refunded";
let posts = 0;
/** The receivers of each POST, in order (review of Codex H2 on #2681). */
let receivers: string[][] = [];
const items = new Map<string, { status: string; receiver: string; amount: unknown }>();
/** What PayPal answers about a batch, before a case changes it. */
type Told = { batch_header?: Record<string, unknown>; items: { payout_item_id: string; payout_item: { sender_item_id: string; receiver?: string; amount?: unknown } }[] };
/** Tamper with what the stand-in answers for a batch read. */
let tamper: ((body: Told) => void) | null = null;

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
  if (url.hostname === "api.stripe.com") {
    if (stripeState === "down") return json({ error: { message: "synthetic unavailable" } }, 500);
    if (stripeState === "refunded" && url.pathname === "/v1/refunds") return json({ object: "list", data: [{ id: "re_1", object: "refund", payment_intent: "pi_cs_1", amount: 10000, currency: "usd", status: "succeeded" }, { id: "re_2", object: "refund", payment_intent: "pi_cs_2", amount: 5000, currency: "usd", status: "succeeded" }], has_more: false });
    return json({ object: "list", data: [], has_more: false });
  }
  if (url.hostname !== "api-m.paypal.com") return json({ error: "unexpected" }, 404);
  if (url.pathname === "/v1/oauth2/token") return json({ access_token: "A21AAtoken", token_type: "Bearer", scope: "https://uri.paypal.com/payments/payouts", expires_in: 32400 });
  const headers = new Headers(init?.headers);
  if (url.pathname === "/v1/payments/payouts" && init?.method === "POST") {
    posts += 1;
    const mode = next;
    const key = headers.get("paypal-request-id") ?? "";
    const body = JSON.parse(String(init.body)) as { sender_batch_header: { sender_batch_id: string }; items: { sender_item_id: string; receiver: string; amount: unknown }[] };
    receivers.push(body.items.map((item) => item.receiver));
    const sender = body.sender_batch_header.sender_batch_id;
    if (mode === "drop-before") throw new TypeError("fetch failed: before PayPal");
    if (mode === "server") return json({ name: "INTERNAL_SERVER_ERROR" }, 500);
    if (mode === "garbled") return new Response("<html>", { status: 201 });
    if (mode === "forget-key") byKey.delete(key);
    const kept = byKey.get(key);
    if (kept) return json(kept.body, kept.status);
    const original = bySender.get(sender);
    if (original) {
      const detail: Record<string, unknown> = { field: "sender_batch_id", issue: "Batch with given sender_batch_id already exists" };
      if (duplicateLink) detail.link = { href: `https://api-m.paypal.com/v1/payments/payouts/${original}`, rel: "self", method: "GET" };
      return json({ name: "USER_BUSINESS_ERROR", message: "User business error.", details: [detail], links: [] }, 400);
    }
    batches += 1;
    const id = `BATCH${batches}REC`;
    bySender.set(sender, id);
    for (const item of body.items) items.set(`${id}:${item.sender_item_id}`, { status: "SUCCESS", receiver: item.receiver, amount: item.amount });
    const made = { status: 201, body: { batch_header: { payout_batch_id: id, batch_status: "PENDING", sender_batch_header: body.sender_batch_header } } };
    byKey.set(key, made);
    if (mode === "make-then-drop") throw new TypeError("fetch failed: the answer was lost");
    return json(made.body, made.status);
  }
  const batch = /^\/v1\/payments\/payouts\/(BATCH\d+REC)$/.exec(url.pathname)?.[1];
  if (batch) {
    const mine = [...items.entries()].filter(([k]) => k.startsWith(`${batch}:`));
    const body = {
      batch_header: { payout_batch_id: batch, batch_status: "SUCCESS" },
      total_pages: 1,
      items: mine.map(([k, { status, receiver, amount }], i) => ({ payout_item_id: `ITEM${batch}${i}`, payout_batch_id: batch, transaction_status: status, payout_item: { sender_item_id: k.split(":")[1], receiver, amount } })),
    };
    tamper?.(body);
    return json(body);
  }
  return json({ name: "RESOURCE_NOT_FOUND" }, 404);
}) as typeof fetch;

function shop(): Store {
  return {
    sid: "sidrecon01", handle: "harbor", name: "Harbor Kitchen", previousHandles: [], releasedHandles: [],
    statsId: STATS, stripeAccountId: "acct_1TestHarbor0001", currency: "usd",
    affiliates: { enabled: true, percent: 30, days: 30, rates: {}, payday: 5, hold: 0 },
  } as unknown as Store;
}

async function seed(store: Store): Promise<void> {
  redis.clear();
  byKey.clear();
  bySender.clear();
  items.clear();
  batches = 0;
  posts = 0;
  receivers = [];
  duplicateLink = true;
  const at = Math.floor(Date.now() / 1000) - 86_400;
  const person = (id: string, email: string, code: string) => JSON.stringify({ id, email, code, status: "approved", appliedAt: 1, decidedAt: 2, note: "" });
  const sale = (ref: string, aff: string, base: number) => JSON.stringify({ ref, pi: `pi_${ref}`, aff, at, product: "p1", title: "Guide", base, total: base, currency: "usd", rate: 30, self: false });
  await redis.pipeline([
    ["HSET", `nl:aff:${STATS}:people`, "aaaaaaaaaaaa", person("aaaaaaaaaaaa", "sara@example.com", "sara")],
    ["HSET", `nl:aff:${STATS}:people`, "bbbbbbbbbbbb", person("bbbbbbbbbbbb", "tom@example.com", "tom")],
    ["HSET", `nl:aff:${STATS}:sales`, "cs_1", sale("cs_1", "aaaaaaaaaaaa", 10000)],
    ["HSET", `nl:aff:${STATS}:sales`, "cs_2", sale("cs_2", "bbbbbbbbbbbb", 5000)],
  ]);
  await markLive(store);
  const linked = await connectPayPal(store, CLIENT, SECRET);
  if (!linked.ok) throw new Error(`not linked: ${JSON.stringify(linked)}`);
}

/** The open batch fields, the unknown ones as "?". */
async function fields(): Promise<string[]> {
  const [raw] = await redis.pipeline([["HKEYS", OPEN]]);
  return (raw as string[]).map((f) => (f.startsWith("?") ? "?" : f)).sort();
}

const paidCents = async (store: Store) => (await readBook(store)).rows.reduce((n, r) => n + r.paid, 0);

async function main(): Promise<void> {
  process.env.STRIPE_SECRET_KEY = "sk_test_paypal_reconcile_only";
  console.error = () => {};
  const store = shop();

  for (const alias of ["provider-item", "sender-item"] as const) {
    part(`A batch whose read repeats an identity (${alias}) stays on its way`);
    await seed(store);
    next = "make";
    is("control: a batch is made", (await payWithPayPal(store)).ok, true);
    tamper = (body) => {
      const [first, second] = body.items;
      if (alias === "provider-item") second.payout_item_id = first.payout_item_id;
      else second.payout_item.sender_item_id = first.payout_item.sender_item_id;
    };
    const held = await settlePayPal(store);
    tamper = null;
    is("no payout booked on ambiguous evidence", [held.paid, held.released, held.waiting], [0, 0, 2]);
    is("the batch remains open", await fields(), ["BATCH1REC"]);
    is("nothing was written to the book", await paidCents(store), 0);
    await settlePayPal(store);
    is("the healthy read books both amounts exactly once", [await paidCents(store), await fields()], [4500, []]);
  }

  part("A SUCCESS item whose receiver is another address stays on its way");
  await seed(store);
  next = "make";
  is("control: a batch is made", (await payWithPayPal(store)).ok, true);
  tamper = (body) => { body.items[0].payout_item.receiver = "different@example.test"; };
  const wrong = await settlePayPal(store);
  tamper = null;
  is("the mismatched line is not booked and stays waiting", [wrong.paid, wrong.waiting, wrong.released], [1, 1, 0]);
  is("Was RED (read before review): the creator is told PayPal named another receiver", (await paypalChecks(store)).differs, 1);
  is("the batch remains open", await fields(), ["BATCH1REC"]);
  const healthy = await settlePayPal(store);
  is("the next healthy read books the line it held, once", [healthy.paid, await paidCents(store), await fields()], [1, 4500, []]);

  part("A paid receiver PayPal gives back in another letter case is the same receiver (Claude 4's MÉDIO on #4682)");
  await seed(store);
  next = "make";
  is("control: a batch is made", (await payWithPayPal(store)).ok, true);
  tamper = (body) => { for (const item of body.items) if (item.payout_item.receiver) item.payout_item.receiver = ` ${item.payout_item.receiver.toUpperCase()} `; };
  const cased = await settlePayPal(store);
  tamper = null;
  is("both paid lines are booked, none left waiting", [cased.paid, cased.waiting, cased.released], [2, 0, 0]);
  is("the book holds both amounts once, and the batch is closed", [await paidCents(store), await fields()], [4500, []]);

  part("A batch sent before addresses were compared in lower case kept the print of the address exactly as it was");
  await seed(store);
  next = "make";
  is("control: a batch is made", (await payWithPayPal(store)).ok, true);
  const printed = (address: string) => createHmac("sha256", deriveKey("paypal-payout-receiver/v1")!).update(address).digest("hex");
  const [flat] = await redis.pipeline([["HGETALL", OPEN]]);
  let rewritten = 0;
  for (let i = 0; i < (flat as string[]).length; i += 2) {
    const [field, was] = (flat as string[]).slice(i, i + 2);
    const now = was.replace(printed("sara@example.com"), () => ((rewritten += 1), printed("Sara@Example.com")));
    await redis.pipeline([["HSET", OPEN, field, now]]);
  }
  is("control: the line keeps such a print", rewritten, 1);
  tamper = (body) => { for (const item of body.items) if (item.payout_item.receiver === "sara@example.com") item.payout_item.receiver = "Sara@Example.com"; };
  const before = await settlePayPal(store);
  tamper = null;
  is("the same address is booked, none left waiting", [before.paid, before.waiting, await paidCents(store), await fields()], [2, 0, 4500, []]);

  part("Was RED (read before the conference): the server got its own data key while a batch was on its way");
  const dataKey = process.env.NIMBUS_DATA_KEY;
  delete process.env.NIMBUS_DATA_KEY;
  await seed(store);
  next = "make";
  is("control: a batch is made", (await payWithPayPal(store)).ok, true);
  process.env.NIMBUS_DATA_KEY = "synthetic-data-key-for-this-test-only-32";
  tamper = (body) => { body.items[0].payout_item.receiver = "different@example.test"; };
  await settlePayPal(store);
  tamper = null;
  is("control: another receiver is still told apart", [await paidCents(store) > 0, (await paypalChecks(store)).differs], [true, 1]);
  const rekeyed = await settlePayPal(store);
  is("an exact answer is booked, and is never told as another receiver's", [rekeyed.paid, (await paypalChecks(store)).differs, await paidCents(store), await fields()], [1, 0, 4500, []]);
  if (dataKey === undefined) delete process.env.NIMBUS_DATA_KEY;
  else process.env.NIMBUS_DATA_KEY = dataKey;

  // Claude 5 on #4682 (6920583705, MÉDIO, money): an item that did NOT pay (FAILED, RETURNED, BLOCKED, REFUNDED,
  // REVERSED) released its line whatever receiver PayPal named, so the next payday paid the affiliate again. A read of
  // another receiver's item proves neither the payment nor its failure: the line stays on its way, as for SUCCESS.
  type Item = { transaction_status?: string; payout_item: { receiver?: string } };
  for (const status of ["FAILED", "RETURNED", "BLOCKED", "REFUNDED", "REVERSED", "FAILED, no receiver"]) {
    part(`A ${status} item whose receiver is not the one it was sent to stays on its way`);
    await seed(store);
    next = "make";
    is("control: a batch is made", (await payWithPayPal(store)).ok, true);
    tamper = (body) => {
      const first = body.items[0] as unknown as Item;
      first.transaction_status = status.split(",")[0];
      if (status.includes("no receiver")) delete first.payout_item.receiver;
      else first.payout_item.receiver = "different@example.test";
    };
    const held = await settlePayPal(store);
    tamper = null;
    is("the mismatched line is not released (stays on its way); the other is booked", [held.paid, held.waiting, held.released], [1, 1, 0]);
    posts = 0;
    receivers = [];
    await payWithPayPal(store);
    is("no second payment is sent to the same affiliate", receivers.flat().includes("sara@example.com"), false);
  }

  part("Control: a FAILED item for the receiver it was sent to is released, as before");
  await seed(store);
  next = "make";
  is("control: a batch is made", (await payWithPayPal(store)).ok, true);
  tamper = (body) => { (body.items[0] as unknown as Item).transaction_status = "FAILED"; };
  const failed = await settlePayPal(store);
  tamper = null;
  is("released, owed again; the other booked", [failed.paid, failed.waiting, failed.released], [1, 0, 1]);

  // #4417: the first line was sent as 30.00 USD.
  const other: [string, unknown][] = [
    ["a tenth of the amount", { value: "3.00", currency: "USD" }],
    ["one cent more", { value: "30.01", currency: "USD" }],
    ["another currency", { value: "30.00", currency: "EUR" }],
    ["no currency", { value: "30.00" }],
    ["a number, not text", { value: 30, currency: "USD" }],
    ["a thousands separator", { value: "3,0.00", currency: "USD" }],
    ["a sign", { value: "-30.00", currency: "USD" }],
    ["two decimal points", { value: "30.00.00", currency: "USD" }],
    ["no amount at all", undefined],
    ["a null amount", null],
  ];
  for (const status of ["SUCCESS", "FAILED"]) {
    for (const [name, amount] of other) {
      part(`A ${status} item that names ${name} stays on its way`);
      await seed(store);
      next = "make";
      is("control: a batch is made", (await payWithPayPal(store)).ok, true);
      tamper = (body) => {
        (body.items[0] as unknown as Item).transaction_status = status;
        body.items[0].payout_item.amount = amount;
      };
      const held = await settlePayPal(store);
      tamper = null;
      is("neither booked nor released; the other is booked", [held.paid, held.waiting, held.released], [1, 1, 0]);
      is("the book holds only the other's amount, and the batch stays open", [await paidCents(store), await fields()], [1500, ["BATCH1REC"]]);
      is("Was RED (Terra on #6038): said as an answer that differs, never as one to pay by hand", await paypalChecks(store), { checking: 0, manual: 0, differs: 1 });
      [...items.values()][0].status = "PENDING";
      for (const [doubt, change] of [
        ["still naming other figures", (body: Told) => { body.items[0].payout_item.amount = amount; }],
        ["still naming another receiver", (body: Told) => { body.items[0].payout_item.receiver = "someone-else@example.com"; }],
        ["without its item", (body: Told) => { body.items.splice(0, 1); }],
        ["about another batch", (body: Told) => { body.batch_header = { payout_batch_id: "BATCHOTHER", batch_status: "PENDING" }; }],
      ] as [string, NonNullable<typeof tamper>][]) {
        tamper = change;
        const read = await settlePayPal(store);
        tamper = null;
        is(`Was RED (Terra on #6038): answered PENDING ${doubt}, the doubt stays`, [read.waiting, await paypalChecks(store)], [1, { checking: 0, manual: 0, differs: 1 }]);
      }
      await settlePayPal(store);
      is("answered with its own figures, still pending: nothing left to check", await paypalChecks(store), { checking: 0, manual: 0, differs: 0 });
      [...items.values()][0].status = "SUCCESS";
      const later = await settlePayPal(store);
      is("the next healthy read books it, once", [later.paid, await paidCents(store), await fields()], [1, 4500, []]);
    }
  }

  part("A line from before its receiver's print was kept: its doubt stays until it is booked");
  await seed(store);
  next = "make";
  is("control: a batch is made", (await payWithPayPal(store)).ok, true);
  const kept = JSON.parse(String((await redis.pipeline([["HGET", OPEN, "BATCH1REC"]]))[0])) as { lines: { r?: string }[] };
  for (const line of kept.lines) delete line.r;
  await redis.pipeline([["HSET", OPEN, "BATCH1REC", JSON.stringify(kept)]]);
  tamper = (body) => { body.items[0].payout_item.amount = { value: "3.00", currency: "USD" }; };
  await settlePayPal(store);
  tamper = null;
  is("control: another amount is told", (await paypalChecks(store)).differs, 1);
  [...items.values()][0].status = "PENDING";
  const undone = await settlePayPal(store);
  is("Was RED (Terra on #6038): its own amount, still pending, does not say whose receiver it is", [undone.waiting, (await paypalChecks(store)).differs], [1, 1]);
  [...items.values()][0].status = "SUCCESS";
  const ended = await settlePayPal(store);
  is("booked by its amount, as before, and nothing is left to say", [ended.paid, (await paypalChecks(store)).differs, await paidCents(store), await fields()], [1, 0, 4500, []]);

  for (const [name, change] of [
    ["still pending", (body: Told) => { (body.items[0] as unknown as Item).transaction_status = "PENDING"; }],
    ["paid, with no id of its own", (body: Told) => { body.items[0].payout_item_id = ""; }],
  ] as [string, NonNullable<typeof tamper>][]) {
    for (const [what, other] of [["receiver", { receiver: "someone-else@example.com" }], ["amount", { amount: { value: "3.00", currency: "USD" } }]] as const) {
      part(`An item ${name} that names another ${what} is on its way, with nothing said yet`);
      await seed(store);
      next = "make";
      is("control: a batch is made", (await payWithPayPal(store)).ok, true);
      tamper = (body) => { change(body); Object.assign(body.items[0].payout_item, other); };
      const early = await settlePayPal(store);
      tamper = null;
      is("neither booked nor released, and not told as one that differs", [early.paid, early.waiting, early.released, await paypalChecks(store)], [1, 1, 0, { checking: 0, manual: 0, differs: 0 }]);
    }
  }

  part("Items that name no line of ours do not hold the batch, however many");
  await seed(store);
  next = "make";
  is("control: a batch is made", (await payWithPayPal(store)).ok, true);
  tamper = (body) => { for (const id of ["ITEMOTHER1", "ITEMOTHER2"]) body.items.push({ payout_item_id: id, payout_item: {} as { sender_item_id: string } }); };
  const beside = await settlePayPal(store);
  tamper = null;
  is("both lines booked, the batch closed", [beside.paid, await paidCents(store), await fields()], [2, 4500, []]);

  for (const value of ["30", "30.0", "30.000", "030.00"]) {
    part(`Control: the same amount written "${value}" is the same amount`);
    await seed(store);
    next = "make";
    is("control: a batch is made", (await payWithPayPal(store)).ok, true);
    tamper = (body) => { body.items[0].payout_item.amount = { value, currency: "USD" }; };
    const same = await settlePayPal(store);
    tamper = null;
    is("both booked, the batch closed", [same.paid, await paidCents(store), await fields()], [2, 4500, []]);
  }

  // #4387: whatever the state another batch's page gives.
  for (const [name, header] of [
    ["another batch, DENIED", { payout_batch_id: "BATCHOTHER", batch_status: "DENIED" }],
    ["another batch, SUCCESS", { payout_batch_id: "BATCHOTHER", batch_status: "SUCCESS" }],
    ["no batch, CANCELED", { batch_status: "CANCELED" }],
    ["no header", undefined],
  ] as [string, Record<string, unknown> | undefined][]) {
    part(`A page that answers for ${name} moves nothing`);
    await seed(store);
    next = "make";
    is("control: a batch is made", (await payWithPayPal(store)).ok, true);
    tamper = (body) => { body.batch_header = header; };
    const held = await settlePayPal(store);
    tamper = null;
    is("nothing booked, nothing released", [held.paid, held.waiting, held.released], [0, 2, 0]);
    is("the batch stays open and the book is empty", [await fields(), await paidCents(store)], [["BATCH1REC"], 0]);
    await settlePayPal(store);
    is("the next healthy read books both, once", [await paidCents(store), await fields()], [4500, []]);
  }

  part("Control: the batch asked for, DENIED as a whole, releases every line whatever its items name");
  await seed(store);
  next = "make";
  is("control: a batch is made", (await payWithPayPal(store)).ok, true);
  tamper = (body) => {
    body.batch_header = { payout_batch_id: "BATCH1REC", batch_status: "DENIED" };
    for (const item of body.items) item.payout_item.amount = { value: "1.00", currency: "EUR" };
  };
  const denied = await settlePayPal(store);
  tamper = null;
  is("both released, the batch closed, the book empty", [denied.released, denied.waiting, await fields(), await paidCents(store)], [2, 0, [], 0]);
  done();
}

void main();
