/**
 * 623 [SZ7], unit 3: the one email when a sold-out limited product is back.
 *
 * Acceptance (docs/codex-queue.md, 623): a restock sends one email to each
 * confirmed address and deletes the list; an address that never confirmed
 * gets nothing. Each batch is taken from the store's emails before it goes;
 * a batch tried again keeps its key, so nobody is written to twice; a send
 * that failed, a spent figure or a read out of shape keeps everything and
 * waits (never dropped); somebody who left meanwhile is skipped; each run
 * stops at its ceilings. Synthetic Redis and email service only.
 */
import { addProduct, claimHandle, ensureListId, ensureStatsId, ensureStoreId, setMailSettings, setProductExtras, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { STOCK_ALERT_DUE, askStockAlert, confirmStockAlert, dueMember, forgetStockAlertPerson, leaveStockAlert } from "@/lib/stock-alerts";
import { RESTOCK_BATCH, RESTOCK_RUN_PRODUCTS, RESTOCK_WAIT_MS, type RestockDeps, runRestocks } from "@/lib/stock-alert-send";
import { readListing } from "@/lib/catalog";
import { stockLeft } from "@/lib/stock";
import { leadsKey } from "@/lib/contact-rules";
import { storeForIdExactly } from "@/lib/store-exact";
import { sendBatch, type BatchMessage, type EmailMeter } from "@/lib/email";
import { STOCK_ALERT_WORDS } from "@/lib/buyer-words/stock-alert";
import { createHash } from "node:crypto";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";

type Sent = { to: string[]; subject: string; text: string; html: string; headers?: Record<string, string> };
const batches: { batch: Sent[]; key: string }[] = [];
/** How the stand-in email service answers a batch: 200, a status, or "lost" (taken, then the answer is lost). */
let batchAnswer: number | "lost" = 200;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.hostname === "api.resend.com" && url.pathname === "/emails/batch") {
    if (batchAnswer !== 200 && batchAnswer !== "lost") return new Response("{}", { status: batchAnswer });
    const batch = JSON.parse(String(init?.body)) as Sent[];
    if (batchAnswer === "lost") {
      batches.push({ batch, key: new Headers(init?.headers).get("Idempotency-Key") ?? "" });
      throw new TypeError("fetch failed");
    }
    batches.push({ batch, key: new Headers(init?.headers).get("Idempotency-Key") ?? "" });
    return Response.json({ data: batch.map((_, i) => ({ id: `synthetic_${i}` })) });
  }
  if (url.hostname === "api.resend.com") return new Response(JSON.stringify({ id: "email_1" }));
  return new Response("{}", { status: 404 });
}) as typeof fetch;

const OWNER = "owner@example.com";
const POSTAL = "12 Harbor Road, Portland, ME 04101";

/** A send that answers `outcome` and keeps what it was asked to send. */
function sender(outcome: "sent" | "retry" | "refused") {
  const calls: { messages: BatchMessage[]; key: string; meter: EmailMeter }[] = [];
  const send = (async (messages: BatchMessage[], key: string, meter: EmailMeter) => {
    calls.push({ messages, key, meter });
    return outcome;
  }) as typeof sendBatch;
  return { calls, send };
}

/**
 * A send that writes the batch to the email service through the runtime it was handed, as sendBatch does
 * (lib/resend-fallback-transport.ts), the service answering `answer`; then, as sendBatch does then, "retry".
 */
function posting(answer: number | "lost") {
  const calls: { messages: BatchMessage[]; key: string }[] = [];
  const send = (async (messages: BatchMessage[], key: string, _meter: EmailMeter, _only?: "resend" | "amazon", runtime?: { fetch?: typeof fetch }) => {
    calls.push({ messages, key });
    batchAnswer = answer;
    try {
      const body = JSON.stringify(messages.map((m) => ({ to: [m.to], subject: m.subject, text: m.text, html: m.html })));
      await (runtime?.fetch ?? fetch)("https://api.resend.com/emails/batch", { method: "POST", headers: { "Idempotency-Key": key }, body });
    } catch {
      // The answer was lost on the way.
    } finally {
      batchAnswer = 200;
    }
    return "retry" as const;
  }) as typeof sendBatch;
  return { calls, send };
}

const real: RestockDeps = { load: storeForIdExactly, readProduct: readListing, left: (s, p) => stockLeft(s, p), send: sendBatch };

async function main(): Promise<void> {
  redis.clear();
  process.env.RESEND_API_KEY = "re_test_a_stand_in_key_for_tests_only";
  await claimHandle(OWNER, "harbor", "Harbor Prints", "");
  await ensureStoreId(OWNER);
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_harbor", subscriptionId: "sub_harbor", active: true, tier: "pro", period: paidPeriod() });
  await setMailSettings(OWNER, { fromName: "Harbor Prints", address: POSTAL });
  const made = await addProduct(OWNER, "Signed Print", "", "40", null);
  if (!made.ok) throw new Error("no product");
  const pid = made.product.id;
  await setProductExtras(OWNER, pid, { stock: 1 });
  let store = (await storeForEmail(OWNER)) as Store;
  const sid = store.statsId!;
  const member = dueMember(store.sid!, pid);
  // The one unit is sold.
  redis.run(["HSET", `nl:stock:${sid}:${pid}`, "cs_sold", JSON.stringify({ until: 0, paid: true })]);
  is("sold out", await stockLeft(store, (await readListing(store, pid))!), 0);

  const listKey = `nl:sa:${sid}:${pid}`;
  const due = () => redis.run(["ZSCORE", STOCK_ALERT_DUE, member]);
  const makeDue = () => redis.run(["ZADD", STOCK_ALERT_DUE, 0, member]);
  const place = async (email: string, confirm = true) => {
    const asked = await askStockAlert({ store, productId: pid, email, left: 0 });
    if (!asked.ok) throw new Error(`not asked: ${email}`);
    if (confirm) await confirmStockAlert(asked.confirm, store);
    return asked;
  };

  part("Confirming puts the product on the job's list");
  is("nothing due before anyone confirmed", due(), null);
  await place("ana@example.com", false);
  is("an address that did not confirm puts nothing there", due(), null);
  await place("ben@example.com");
  await place("cleo@example.com");
  is("a confirmed address does", typeof due(), "string");

  part("Still sold out: nothing is sent, and the product is looked at again later");
  makeDue();
  const before = Date.now();
  is("no email", await runRestocks(Date.now() + 30_000, real), 0);
  is("no batch", batches.length, 0);
  is("looked at again after the wait", Number(due()) >= before + RESTOCK_WAIT_MS, true);
  is("the list is whole", redis.run(["HLEN", listKey]), 3);

  part("Units left that cannot be read: unknown, nothing sent, never 'back'");
  makeDue();
  const broken = sender("sent");
  is("no email", await runRestocks(Date.now() + 30_000, { ...real, left: async () => { throw new Error("Stock reading unavailable"); }, send: broken.send }), 0);
  is("nothing asked of the email service", broken.calls.length, 0);
  is("waits", Number(due()) > Date.now(), true);

  part("Back in stock: one email to each confirmed address, then the list is deleted");
  await setProductExtras(OWNER, pid, { stock: 2 });
  store = (await storeForEmail(OWNER)) as Store;
  makeDue();
  is("two emails", await runRestocks(Date.now() + 30_000, real), 2);
  is("one batch", batches.length, 1);
  const [sent] = batches;
  is("to the confirmed addresses only", sent.batch.map((m) => m.to[0]).sort(), ["ben@example.com", "cleo@example.com"]);
  const mail = sent.batch[0];
  is("subject", mail.subject, "Signed Print is back in stock");
  is("the product's link, in the text", mail.text.includes(`/@harbor/p/`), true);
  is("the creator's postal address, in the text and the HTML", [mail.text.includes(POSTAL), mail.html.includes(POSTAL)], [true, true]);
  is("a stop link, in the text", mail.text.includes("/@harbor/back-in-stock?leave="), true);
  is("one-click unsubscribe for mail apps", [mail.headers?.["List-Unsubscribe"]?.includes(`/api/store/stock-alert/leave?i=${store.sid}&t=`) ?? false, mail.headers?.["List-Unsubscribe-Post"]], [true, "List-Unsubscribe=One-Click"]);
  is("no picture, so nothing to track an opening", /<img\b/i.test(mail.html), false);
  is("in the store's language", mail.html.includes('lang="en-US"'), true);
  is("sent under a key made of the batch", sent.key.startsWith(`stock-alert:${sid}:${pid}:`), true);
  is("the confirmed addresses are gone, the one that never confirmed is still there", redis.run(["HKEYS", listKey]), ["ana@example.com"]);
  is("the batch record is gone", redis.run(["EXISTS", `${listKey}:job`]), 0);
  is("next run: back, and nobody confirmed left, so the list goes whole and the product leaves the job", [await runRestocks(Date.now() + 30_000, real), redis.run(["HLEN", listKey]), due()], [0, 0, null]);
  const leaveLinksLeft = redis.keys().filter((k) => k.startsWith("nl:sa:t:") && String(redis.run(["GET", k])).includes('"k":"leave"'));
  is("every leave link went with it", leaveLinksLeft, []);
  is("still one batch: nobody written to twice", batches.length, 1);

  part("A send that failed keeps everything; tried again under the same key");
  await place("dee@example.com");
  await place("eli@example.com");
  makeDue();
  const failing = sender("retry");
  is("nothing sent", await runRestocks(Date.now() + 30_000, { ...real, send: failing.send }), 0);
  is("asked once, as the store's emails", [failing.calls.length, failing.calls[0]?.meter.by, failing.calls[0]?.meter.by === "store" && failing.calls[0].meter.kind], [1, "store", "email"]);
  is("both addresses kept", redis.run(["HLEN", listKey]) as number >= 2, true);
  is("waits", Number(due()) > Date.now(), true);
  makeDue();
  const refused = sender("refused");
  const cap = process.env.MARKETING_DAILY_CAP;
  const dayCommands: (string | number)[][] = [];
  const runBeforeRefund = redis.run;
  redis.run = (command: (string | number)[]) => {
    if ((command[0] === "INCRBY" || command[0] === "DECRBY") && String(command[1]).startsWith("nl:mail:day:")) dayCommands.push(command);
    return runBeforeRefund.call(redis, command);
  };
  process.env.MARKETING_DAILY_CAP = "10"; // Synthetic nonzero cap so the real reservation and refund both write.
  try {
    is("a refusal (a spent figure) sends nothing either", await runRestocks(Date.now() + 30_000, { ...real, send: refused.send }), 0);
  } finally {
    redis.run = runBeforeRefund;
    if (cap === undefined) delete process.env.MARKETING_DAILY_CAP;
    else process.env.MARKETING_DAILY_CAP = cap;
  }
  is("the refused batch gives back exactly what it reserved on the same day", dayCommands, [
    ["INCRBY", dayCommands[0]?.[1], 2],
    ["DECRBY", dayCommands[0]?.[1], 2],
  ]);
  is("the same batch, under the same key", [refused.calls[0]?.key, refused.calls[0]?.messages.map((m) => m.to).sort()], [failing.calls[0].key, ["dee@example.com", "eli@example.com"]]);
  is("still kept", redis.run(["HEXISTS", listKey, "dee@example.com"]), 1);

  part("Somebody who left meanwhile is skipped");
  const eliLeave = (await place("eli@example.com")).leave;
  is("left", await leaveStockAlert(eliLeave, store), true);
  makeDue();
  const third = sender("sent");
  is("one email", await runRestocks(Date.now() + 30_000, { ...real, send: third.send }), 1);
  is("only to who is still there, still under the same key", [third.calls[0].messages.map((m) => m.to), third.calls[0].key], [["dee@example.com"], failing.calls[0].key]);

  part("Sent, but the clean-up did not come back as asked: tried again under the same key, never a new batch");
  redis.run(["DEL", listKey]);
  await place("fay@example.com");
  makeDue();
  const run = redis.run.bind(redis);
  redis.run = (c: (string | number)[]) => (String(c[0]).toUpperCase() === "HDEL" && c[1] === listKey ? "garbage" : run(c));
  const first = sender("sent");
  await runRestocks(Date.now() + 30_000, { ...real, send: first.send });
  redis.run = run;
  is("sent once", first.calls.length, 1);
  is("the batch is kept", redis.run(["EXISTS", `${listKey}:job`]), 1);
  // Codex U on #3620: the email goes before the clean-up, so it never says the address is already deleted.
  const already: Record<string, RegExp> = {
    en: /is now deleted|has been deleted/i,
    es: /ya se ha borrado/i,
    fr: /maintenant supprimée/i,
    de: /ist jetzt daraus gelöscht/i,
    it: /ora è stato cancellato/i,
    nl: /er nu uit gewist/i,
    pt: /já foi apagado/i,
  };
  is("the email sent while its clean-up was still to come never says the address is already deleted", [
    redis.run(["HEXISTS", listKey, "fay@example.com"]),
    already.en.test(first.calls[0].messages[0].text),
  ], [1, false]);
  is("in no language", Object.entries(already).filter(([lang, done]) => done.test(STOCK_ALERT_WORDS[lang as keyof typeof STOCK_ALERT_WORDS].backAfter)).map(([lang]) => lang), []);
  makeDue();
  const second = sender("sent");
  await runRestocks(Date.now() + 30_000, { ...real, send: second.send });
  is("tried again as the same batch under the same key, which the email service sends to nobody twice", second.calls[0]?.key, first.calls[0].key);
  is("then cleaned up", [redis.run(["HEXISTS", listKey, "fay@example.com"]), redis.run(["EXISTS", `${listKey}:job`])], [0, 0]);

  part("An unreadable address during cleanup keeps the same batch");
  const cleanupEmail = "restock-cleanup@example.test";
  await place(cleanupEmail);
  makeDue();
  const sentBeforeCleanup = sender("sent");
  redis.run = (c) => (c[0] === "HGET" && c[1] === listKey && c[2] === cleanupEmail ? "{unreadable" : run(c));
  try {
    await runRestocks(Date.now() + 30_000, { ...real, send: sentBeforeCleanup.send });
  } finally {
    redis.run = run;
  }
  is("the provider got one batch", sentBeforeCleanup.calls.length, 1);
  is("an unreadable cleanup keeps the batch and its address for retry", [
    redis.run(["EXISTS", `${listKey}:job`]), redis.run(["HEXISTS", listKey, cleanupEmail]),
  ], [1, 1]);
  makeDue();
  const finishCleanup = sender("sent");
  await runRestocks(Date.now() + 30_000, { ...real, send: finishCleanup.send });
  is("cleanup is retried under the same provider key", finishCleanup.calls[0]?.key, sentBeforeCleanup.calls[0]?.key);
  is("the address and batch are cleaned up when the reply is readable", [
    redis.run(["EXISTS", `${listKey}:job`]), redis.run(["HEXISTS", listKey, cleanupEmail]),
  ], [0, 0]);

  part("The Portuguese words are Portugal's (the store's pt locale is pt-PT; Codex U on #3620)");
  const pt = STOCK_ALERT_WORDS.pt;
  const ptText = Object.values(pt).flatMap((v): string[] =>
    typeof v === "string" ? [v] : typeof v === "function" ? [(v as (...a: string[]) => string)("Loja Lanterna", "Gravura Assinada", "40 €")] : Object.values(v as Record<string, { title: string; body: string }>).flatMap((n) => [n.title, n.body]),
  ).join("\n");
  is("no Brazilian forms", ["você", "estoque", "apert", "digitad", "deu errado", "me avise", "olhe no"].filter((w) => ptText.toLowerCase().includes(w)), []);

  part("A person erased while their batch waits is not written to");
  await place("gus@example.com");
  makeDue();
  await runRestocks(Date.now() + 30_000, { ...real, send: sender("retry").send });
  await forgetStockAlertPerson(sid, [pid], "gus@example.com");
  makeDue();
  const afterErase = sender("sent");
  await runRestocks(Date.now() + 30_000, { ...real, send: afterErase.send });
  is("nothing asked of the email service for nobody", afterErase.calls.length, 0);
  is("the batch is gone", redis.run(["EXISTS", `${listKey}:job`]), 0);

  part("Whom the store's list took off is passed over, and off this list with the batch");
  const row = (email: string, contact: object | string) => redis.run(["HSET", leadsKey(store.listId!), email, typeof contact === "string" ? contact : JSON.stringify({ at: "2026-11-01T00:00:00.000Z", agreed: true, sources: [], ...contact })]);
  const offList = ["bounced", "complained", "refused"] as const;
  for (const why of offList) {
    await place(`${why}@example.com`);
    row(`${why}@example.com`, { unsub: true, gone: why });
  }
  await place("left@example.com");
  row("left@example.com", { unsub: true });
  await place("on@example.com");
  row("on@example.com", {});
  await place("nowhere@example.com");
  makeDue();
  row("on@example.com", "{unreadable");
  const unread = sender("sent");
  is("a list row that does not read: nobody is written to, and the batch waits", [await runRestocks(Date.now() + 30_000, { ...real, send: unread.send }), unread.calls.length, redis.run(["EXISTS", `${listKey}:job`]), Number(due()) > Date.now()], [0, 0, 1, true]);
  row("on@example.com", {});
  makeDue();
  const kept = sender("sent");
  is("three emails", await runRestocks(Date.now() + 30_000, { ...real, send: kept.send }), 3);
  is("to who only unsubscribed, who is on the list and who never was", kept.calls.flatMap((c) => c.messages.map((m) => m.to)).sort(), ["left@example.com", "nowhere@example.com", "on@example.com"]);
  is("and nobody of the batch is left waiting", [...offList, "left", "on", "nowhere"].map((who) => redis.run(["HEXISTS", listKey, `${who}@example.com`])), [0, 0, 0, 0, 0, 0]);
  await place("settled@example.com");
  row("settled@example.com", "{unreadable");
  redis.run(["SET", `${listKey}:job`, JSON.stringify({ at: 1, emails: ["settled@example.com"], unknownSince: 1 })]);
  makeDue();
  const none = sender("sent");
  await runRestocks(Date.now() + 30_000, { ...real, send: none.send });
  is("a batch already taken as sent needs no list row to end", [none.calls.length, redis.run(["EXISTS", `${listKey}:job`]), redis.run(["HEXISTS", listKey, "settled@example.com"])], [0, 0, 0]);

  part("Ceilings: a batch at most per product each run, and RESTOCK_RUN_PRODUCTS products");
  redis.run(["DEL", listKey]);
  for (let i = 0; i < RESTOCK_BATCH + 5; i += 1) await place(`reader${i}@example.com`);
  makeDue();
  const big = sender("sent");
  is("one batch this run", await runRestocks(Date.now() + 30_000, { ...real, send: big.send }), RESTOCK_BATCH);
  is("the rest next run", await runRestocks(Date.now() + 30_000, { ...real, send: big.send }), 5);
  let loads = 0;
  for (let i = 0; i < RESTOCK_RUN_PRODUCTS + 3; i += 1) redis.run(["ZADD", STOCK_ALERT_DUE, 0, dueMember("e".repeat(32), `p${i}`)]);
  await runRestocks(Date.now() + 30_000, { ...real, load: async () => { loads += 1; return "unknown"; } });
  is("no more products looked at than the ceiling", loads <= RESTOCK_RUN_PRODUCTS, true);
  is("a store that cannot be read waits, never leaves the job", redis.run(["ZCARD", STOCK_ALERT_DUE]) as number >= RESTOCK_RUN_PRODUCTS + 3, true);
  redis.run(["ZADD", STOCK_ALERT_DUE, 0, dueMember("e".repeat(32), "p0")]);
  await runRestocks(Date.now() + 30_000, { ...real, load: async () => "none" });
  is("a store that is gone, exactly, leaves it", redis.run(["ZSCORE", STOCK_ALERT_DUE, dueMember("e".repeat(32), "p0")]), null);

  part("The products due, read out of shape: unknown, nothing sent");
  makeDue();
  redis.run = (c: (string | number)[]) => (String(c[0]).toUpperCase() === "ZRANGEBYSCORE" ? "garbage" : run(c));
  const shape = sender("sent");
  is("no email", await runRestocks(Date.now() + 30_000, { ...real, send: shape.send }), 0);
  redis.run = run;
  is("nothing asked", shape.calls.length, 0);

  part("A batch whose send stayed unknown is never sent again (Claude 3 on #3620)");
  redis.run(["DEL", listKey, `nl:sa:${sid}:${pid}:job`]);
  await place("fay@example.com");
  await place("gus@example.com");
  makeDue();
  const lost = posting("lost");
  await runRestocks(Date.now() + 30_000, { ...real, send: lost.send });
  is("tried once: the email service may have taken it, the answer was lost", lost.calls.length, 1);
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 21 * 3_600_000;
    makeDue();
    const still = sender("retry");
    await runRestocks(Date.now() + 30_000, { ...real, send: still.send });
    is("the day the email service keeps a batch's key nearly over: never tried under a new key", still.calls.every((c) => c.key === lost.calls[0].key), true);
    is("an unknown is taken as sent: the addresses leave the list", [redis.run(["HEXISTS", listKey, "fay@example.com"]), redis.run(["HEXISTS", listKey, "gus@example.com"])], [0, 0]);
    Date.now = () => realNow() + 26 * 3_600_000;
    makeDue();
    const later = sender("sent");
    await runRestocks(Date.now() + 30_000, { ...real, send: later.send });
    is("a day later: nobody written to a second time", later.calls.flatMap((c) => c.messages.map((m) => m.to)), []);
  } finally {
    Date.now = realNow;
  }

  part("A batch known not to have gone is never dropped, however long the email service stays down (Claude 1 on #3620)");
  redis.run(["DEL", listKey, `nl:sa:${sid}:${pid}:job`]);
  await place("hal@example.com");
  await place("ivy@example.com");
  makeDue();
  const busy = posting(429);
  await runRestocks(Date.now() + 30_000, { ...real, send: busy.send });
  is("tried once, and the email service said no (429)", busy.calls.length, 1);
  try {
    Date.now = () => realNow() + 21 * 3_600_000;
    makeDue();
    const unset = sender("retry");
    await runRestocks(Date.now() + 30_000, { ...real, send: unset.send });
    is("21 hours on, still not sent (no sender ready, nothing written): tried again", unset.calls.length, 1);
    is("a known non-send is never taken as sent: the addresses stay", [redis.run(["HEXISTS", listKey, "hal@example.com"]), redis.run(["HEXISTS", listKey, "ivy@example.com"])], [1, 1]);
    makeDue();
    const refusedAgain = posting(429);
    await runRestocks(Date.now() + 30_000, { ...real, send: refusedAgain.send });
    is("still refused at 21 hours: the addresses stay", [redis.run(["HEXISTS", listKey, "hal@example.com"]), redis.run(["HEXISTS", listKey, "ivy@example.com"])], [1, 1]);
    Date.now = () => realNow() + 22 * 3_600_000;
    makeDue();
    const back = sender("sent");
    await runRestocks(Date.now() + 30_000, { ...real, send: back.send });
    is("the service is back: both get their one email", back.calls.flatMap((c) => c.messages.map((m) => m.to)).sort(), ["hal@example.com", "ivy@example.com"]);
    is("and then leave the list", [redis.run(["HEXISTS", listKey, "hal@example.com"]), redis.run(["HEXISTS", listKey, "ivy@example.com"])], [0, 0]);
  } finally {
    Date.now = realNow;
  }

  part("Through the real sendBatch: a 429 for 21 hours keeps the list; an answer lost is settled, never sent twice");
  redis.run(["DEL", listKey, `nl:sa:${sid}:${pid}:job`]);
  await place("jo@example.com");
  makeDue();
  const busyFrom = batches.length;
  try {
    batchAnswer = 429;
    is("the service says 429: nothing sent", await runRestocks(Date.now() + 30_000, real), 0);
    Date.now = () => realNow() + 21 * 3_600_000;
    makeDue();
    is("still 429 at 21 hours: nothing sent", await runRestocks(Date.now() + 30_000, real), 0);
    is("and the address stays", redis.run(["HEXISTS", listKey, "jo@example.com"]), 1);
    batchAnswer = 200;
    Date.now = () => realNow() + 22 * 3_600_000;
    makeDue();
    is("the service is back: one email", await runRestocks(Date.now() + 30_000, real), 1);
    is("one batch delivered", batches.slice(busyFrom).flatMap((b) => b.batch.flatMap((m) => m.to)), ["jo@example.com"]);
  } finally {
    batchAnswer = 200;
    Date.now = realNow;
  }
  redis.run(["DEL", listKey, `nl:sa:${sid}:${pid}:job`]);
  await place("kit@example.com");
  makeDue();
  const lostFrom = batches.length;
  try {
    batchAnswer = "lost";
    is("taken, the answer lost: counted as nothing sent yet", await runRestocks(Date.now() + 30_000, real), 0);
    batchAnswer = 200;
    Date.now = () => realNow() + 21 * 3_600_000;
    makeDue();
    await runRestocks(Date.now() + 30_000, real);
    is("21 hours on: settled as sent, the address leaves", redis.run(["HEXISTS", listKey, "kit@example.com"]), 0);
    is("written to once only", batches.slice(lostFrom).flatMap((b) => b.batch.flatMap((m) => m.to)), ["kit@example.com"]);
  } finally {
    batchAnswer = 200;
    Date.now = realNow;
  }

  part("A batch Amazon (SES) took in part, with no answer through the runtime's fetch, is settled, never written twice (Claude 1 on #3620, 6802175503)");
  // SES sends with the global fetch, not the one handed to sendBatch, so only its durable markers say it took someone:
  // the same key lib/ses.ts writes for each recipient it took (nl:ses:did:<sha256(batch key + newline + address)>).
  const sesDid = (batchKey: string, to: string) => `nl:ses:did:${createHash("sha256").update(`${batchKey}\n${to}`).digest("hex").slice(0, 40)}`;
  /** As sendBatch through SES: takes the first address (its marker written), then the rest stays unsent: "retry". */
  const sesPartly = () => {
    const calls: { messages: BatchMessage[]; key: string }[] = [];
    const send = (async (messages: BatchMessage[], key: string) => {
      calls.push({ messages, key });
      const pending = messages.filter((m) => redis.run(["GET", sesDid(key, m.to)]) === null);
      if (pending.length) redis.run(["SET", sesDid(key, pending[0].to), "1", "EX", 2 * 86_400]);
      return "retry" as const;
    }) as typeof sendBatch;
    return { calls, send };
  };
  redis.run(["DEL", listKey, `nl:sa:${sid}:${pid}:job`]);
  await place("dee@example.com");
  await place("eli@example.com");
  makeDue();
  const partly = sesPartly();
  await runRestocks(Date.now() + 30_000, { ...real, send: partly.send });
  is("tried once: SES took dee, then stopped", partly.calls.length, 1);
  const job = () => JSON.parse(String(redis.run(["GET", `nl:sa:${sid}:${pid}:job`]) ?? "{}")) as { unknownSince?: number };
  is("SES's own marker is evidence the batch may be taken: written down with when", typeof job().unknownSince, "number");
  try {
    Date.now = () => realNow() + 21 * 3_600_000;
    makeDue();
    const after = sender("retry");
    await runRestocks(Date.now() + 30_000, { ...real, send: after.send });
    is("21 hours on: settled as sent, never tried under a new key", after.calls.every((c) => c.key === partly.calls[0].key), true);
    is("the addresses leave the list", [redis.run(["HEXISTS", listKey, "dee@example.com"]), redis.run(["HEXISTS", listKey, "eli@example.com"])], [0, 0]);
    Date.now = () => realNow() + 26 * 3_600_000;
    makeDue();
    const nextDay = sender("sent");
    await runRestocks(Date.now() + 30_000, { ...real, send: nextDay.send });
    is("a day later: dee is never written to a second time", nextDay.calls.flatMap((c) => c.messages.map((m) => m.to)), []);
  } finally {
    Date.now = realNow;
  }

  part("The note that a batch may be taken, its write's reply lost: written on the next run, never forgotten");
  redis.run(["DEL", listKey, `nl:sa:${sid}:${pid}:job`]);
  await place("fin@example.com");
  await place("gil@example.com");
  makeDue();
  const partlyAgain = sesPartly();
  let dropOne = true;
  redis.run = (c: (string | number)[]) => {
    if (dropOne && String(c[0]).toUpperCase() === "SET" && String(c[1]).endsWith(":job") && String(c[2]).includes("unknownSince")) {
      dropOne = false;
      return "garbage";
    }
    return run(c);
  };
  try {
    await runRestocks(Date.now() + 30_000, { ...real, send: partlyAgain.send });
    is("the write's reply came back out of shape", dropOne, false);
    redis.run = run;
    is("so the note is not there yet", job().unknownSince, undefined);
    Date.now = () => realNow() + 3_600_000;
    makeDue();
    await runRestocks(Date.now() + 30_000, { ...real, send: sesPartly().send });
    is("the next run sees SES's markers and writes the note", typeof job().unknownSince, "number");
  } finally {
    redis.run = run;
    Date.now = realNow;
  }

  done();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
