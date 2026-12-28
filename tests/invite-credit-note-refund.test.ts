/**
 * An invite credit is half of what an invited store's invoice kept. Money
 * given back through a credit note stands twice in what Stripe answers: in
 * the invoice's `post_payment_credit_notes_amount`, and among the payment's
 * refunds. It comes off once, matched by the refund's own id
 * (lib/creator-invite-credit.ts, #4463); a note put on the balance or paid
 * back outside Stripe still comes off beside any refund. When the notes do not
 * read, or do not add up to the invoice's own figure, the two cannot be told
 * apart: nothing is earned, and the next run that reads well pays.
 *
 * Every service and identifier here is a local synthetic stand-in.
 */
import { claimHandle, setSubscription, storeForEmail } from "@/lib/store";
import { ALL_KEY, OWED_KEY, byKey, creditKey } from "@/lib/creator-invites";
import { settleInvites } from "@/lib/creator-invite-credit";
import { INVITE_HOLD_DAYS } from "@/lib/creator-invite-rules";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

const DAY = 86_400;
const NOW_MS = Date.UTC(2026, 9, 16, 12);
const NOW = Math.floor(NOW_MS / 1000);
const INVITER = "cus_Inviter0001";
const INVITED = "cus_Invited0001";
const INVOICE = "in_NoteOnce0001";
const INTENT = "pi_note_once";
type Row = Record<string, unknown>;
let noted = 0;
let refunds: Row[] = [];
let notes: unknown = [];
let asked: string[] = [];
/** A second invoice, a day later, paid by another payment and with nothing given back. */
const LATER = "in_NoteOnce0002";
let later = false;
/** What the last run said it earned, and in how many stores it failed. */
let said: number[] = [];
/** Whether Stripe leaves the question about the notes without an answer. */
let down = false;

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.origin !== "https://api.stripe.com") throw new Error(`unexpected synthetic request to ${url.origin}`);
  const path = url.pathname.replace(/^\/v1/, "");
  const list = (data: Row[]) => Response.json({ object: "list", data, has_more: false });
  if (path === "/invoices") return list(url.searchParams.get("customer") === INVITED ? [invoice(), ...(later ? [laterInvoice()] : [])] : []);
  if (path === "/refunds") return list(url.searchParams.get("payment_intent") === INTENT ? refunds : []);
  if (path === "/credit_notes") {
    asked.push(url.searchParams.get("invoice") ?? "");
    if (down) throw new TypeError("fetch failed");
    return Array.isArray(notes) ? list(notes as Row[]) : Response.json(notes);
  }
  const customer = [INVITER, INVITED].find((id) => path === `/customers/${id}` || path === `/customers/${id}/balance_transactions`);
  if (customer && path === `/customers/${customer}`) return Response.json({ id: customer, object: "customer", balance: 0, currency: "usd" });
  if (customer) {
    if (init?.method !== "POST") return list([]);
    const form = new URLSearchParams(String(init.body));
    return Response.json({ id: "cbtxn_NoteOnce001", object: "customer_balance_transaction", customer, amount: Number(form.get("amount")), currency: form.get("currency"), metadata: { nimbus_invite_credit: form.get("metadata[nimbus_invite_credit]") } });
  }
  throw new Error(`unexpected synthetic operation ${init?.method} ${path}`);
}) as typeof fetch;

/** $100.00 paid after the invite and past the days a refund may be asked in. */
const invoice = (): Row => {
  const at = NOW - (INVITE_HOLD_DAYS + 4) * DAY;
  return {
    id: INVOICE, object: "invoice", customer: INVITED, status: "paid", amount_paid: 10_000, post_payment_credit_notes_amount: noted, currency: "usd",
    created: at, status_transitions: { paid_at: at }, parent: { type: "subscription_details" },
    payments: { object: "list", data: [{ payment: { type: "payment_intent", payment_intent: INTENT } }], has_more: false },
  };
};
const laterInvoice = (): Row => {
  const at = NOW - (INVITE_HOLD_DAYS + 3) * DAY;
  return { ...invoice(), id: LATER, post_payment_credit_notes_amount: 0, created: at, status_transitions: { paid_at: at }, payments: { object: "list", data: [{ payment: { type: "payment_intent", payment_intent: "pi_note_later" } }], has_more: false } };
};
const refund = (id: string, amount: number, status = "succeeded"): Row => ({ id, object: "refund", payment_intent: INTENT, currency: "usd", amount, status });
const back = (id: string, amount: number, type: string | null = "refund"): Row => ({ refund: id, amount_refunded: amount, type });
const note = (id: string, amount: number, parts: unknown = [], extra: Row = {}): Row => ({
  id, object: "credit_note", invoice: INVOICE, customer: INVITED, currency: "usd", status: "issued", type: "post_payment", amount, post_payment_amount: amount, refunds: parts, ...extra,
});

/** One daily run over the figure the invoice gives, its refunds and its credit notes: complete, the credit written, and how often the notes were asked for. */
async function run(figure: number, given: Row[], written: unknown, bonusCents = 0) {
  redis.clear();
  [noted, refunds, notes, asked] = [figure, given, written, []];
  for (const [who, customer] of [["inviter", INVITER], ["invited", INVITED]]) {
    await claimHandle(`${who}@example.com`, who, who, "");
    await setSubscription(`${who}@example.com`, { customerId: customer, subscriptionId: `sub_${who}000001`, active: true, period: paidPeriod() });
  }
  const invited = (await storeForEmail("invited@example.com"))!.sid;
  const inviter = (await storeForEmail("inviter@example.com"))!.sid;
  redis.run(["SET", byKey(invited), JSON.stringify({ r: inviter, at: NOW - 60 * DAY, terms: { version: 1, sharePercent: 50, bonusCents } })]);
  redis.run(["ZADD", ALL_KEY, NOW - 60 * DAY, invited]);
  return again();
}
async function again() {
  const quiet = console.error;
  console.error = () => {};
  const counts = await settleInvites(Date.now() + 60_000, NOW_MS).finally(() => { console.error = quiet; });
  said = [counts.earned, counts.failed];
  const kept = JSON.parse(String(redis.run(["GET", creditKey(INVOICE)]))) as { cents: number } | null;
  return [counts.complete, kept && kept.cents, redis.run(["SISMEMBER", OWED_KEY, INVOICE])];
}
const PENDING = [false, null, 0];

async function main(): Promise<void> {
  process.env.STRIPE_SECRET_KEY = "sk_test_invite_note_once";

  part("$40 of $100 given back through a credit note comes off once");
  is("the note and its refund: half of $60", await run(4000, [refund("re_a", 4000)], [note("cn_a", 4000, [back("re_a", 4000)])]), [true, 3000, 0]);
  is("the notes were asked for once, of this invoice", asked, [INVOICE]);
  is("the kind of refund not said (null)", await run(4000, [refund("re_a", 4000)], [note("cn_a", 4000, [back("re_a", 4000, null)])]), [true, 3000, 0]);
  is("the kind of refund left out", await run(4000, [refund("re_a", 4000)], [note("cn_a", 4000, [{ refund: "re_a", amount_refunded: 4000 }])]), [true, 3000, 0]);
  for (const status of ["pending", "requires_action"]) is(`a refund still on its way (${status})`, await run(4000, [refund("re_a", 4000, status)], [note("cn_a", 4000, [back("re_a", 4000)])]), [true, 3000, 0]);
  is("one refund shared by two notes", await run(4000, [refund("re_a", 4000)], [note("cn_a", 1000, [back("re_a", 1000)]), note("cn_b", 3000, [back("re_a", 3000)])]), [true, 3000, 0]);

  part("What is not the same money still comes off");
  is("a refund with no note: half of $60, and no notes asked for", [await run(0, [refund("re_a", 4000)], []), asked], [[true, 3000, 0], []]);
  is("a note on the balance with no refund: half of $60, and no notes asked for", [await run(4000, [], [note("cn_a", 4000)]), asked], [[true, 3000, 0], []]);
  is("a note on the balance beside a refund of its own: half of $30", await run(3000, [refund("re_a", 4000)], [note("cn_a", 3000)]), [true, 1500, 0]);
  is("a note part refund, part balance: half of $50", await run(5000, [refund("re_a", 4000)], [note("cn_a", 5000, [back("re_a", 4000)])]), [true, 2500, 0]);
  is("a second refund beside the note's: half of $50", await run(4000, [refund("re_a", 4000), refund("re_b", 1000)], [note("cn_a", 4000, [back("re_a", 4000)])]), [true, 2500, 0]);
  is("a refund only part of which the note claims: half of $50", await run(3000, [refund("re_a", 5000)], [note("cn_a", 3000, [back("re_a", 3000)])]), [true, 2500, 0]);
  is("money given back on a payment record, outside these refunds: half of $50", await run(4000, [refund("re_b", 1000)], [note("cn_a", 4000, [{ type: "payment_record_refund", amount_refunded: 4000, payment_record_refund: { payment_record: "prec_a", refund_group: "g" } }])]), [true, 2500, 0]);
  is("a note whose refund failed and was made again with no note: half of $60", await run(4000, [refund("re_a", 4000, "failed"), refund("re_b", 4000)], [note("cn_a", 4000, [back("re_a", 4000)])]), [true, 3000, 0]);
  is("made again in two parts: the same", await run(4000, [refund("re_a", 4000, "failed"), refund("re_b", 1500), refund("re_c", 2500)], [note("cn_a", 4000, [back("re_a", 4000)])]), [true, 3000, 0]);
  is("a note whose refund failed, and no other: the note comes off", await run(4000, [refund("re_a", 4000, "failed")], [note("cn_a", 4000, [back("re_a", 4000)])]), [true, 3000, 0]);
  is("the same for one canceled", await run(4000, [refund("re_a", 4000, "canceled")], [note("cn_a", 4000, [back("re_a", 4000)])]), [true, 3000, 0]);
  is("a note whose refund failed, beside another note and its own refund: half of $50", await run(5000, [refund("re_a", 4000, "failed"), refund("re_b", 1000)], [note("cn_a", 4000, [back("re_a", 4000)]), note("cn_b", 1000, [back("re_b", 1000)])]), [true, 2500, 0]);
  is("a voided note is none of it", await run(4000, [refund("re_a", 4000)], [note("cn_v", 2000, [back("re_a", 2000)], { status: "void" }), note("cn_a", 4000, [back("re_a", 4000)])]), [true, 3000, 0]);

  part("Notes that cannot be told apart earn nothing yet");
  const good = note("cn_a", 4000, [back("re_a", 4000)]);
  const odd: [string, unknown][] = [
    ["nothing", null],
    ["not a list", { object: "credit_note" }],
    ["another object that has rows", { object: "search_result", data: [good], has_more: false }],
    ["a list with no rows of its own", { object: "list", data: null, has_more: false }],
    ["more rows than were asked for, though they add up", { object: "list", data: Array.from({ length: 101 }, (_, i) => note(`cn_${i}`, i ? 1 : 3900, i ? [] : [back("re_a", 3900)])), has_more: false }],
    ["a list cut short", { object: "list", data: [good], has_more: true }],
    ["a list that does not say whether it is", { object: "list", data: [good] }],
    ["no notes at all, though the invoice has a figure", []],
    ["notes that add up to less than the figure", [note("cn_a", 3999, [back("re_a", 3999)])]],
    ["notes that add up to more", [good, note("cn_b", 1)]],
    ["a note of another invoice", [note("cn_a", 4000, [back("re_a", 4000)], { invoice: "in_Another0001" })]],
    ["a note in another currency", [note("cn_a", 4000, [back("re_a", 4000)], { currency: "eur" })]],
    ["a note listed twice", [note("cn_a", 2000, [back("re_a", 2000)]), note("cn_a", 2000, [back("re_a", 2000)])]],
    ["a note with no id", [note("", 4000, [back("re_a", 4000)])]],
    ["a note in a state not known", [note("cn_a", 4000, [back("re_a", 4000)], { status: "draft" })]],
    ["an amount in words", [note("cn_a", 4000, [back("re_a", 4000)], { post_payment_amount: "4000" })]],
    ["amounts in parts of a cent, though they add up", [note("cn_a", 2000.5, [back("re_a", 2000)]), note("cn_b", 1999.5, [back("re_a", 1999)])]],
    ["refunds that are not a list", [note("cn_a", 4000, null)]],
    ["a refund with no id", [note("cn_a", 4000, [{ type: "refund", amount_refunded: 4000 }])]],
    ["a refund with an id that is not a word", [note("cn_a", 4000, [{ type: "refund", refund: 7, amount_refunded: 4000 }])]],
    ["a refund that is not one", [note("cn_a", 4000, [null])]],
    ["a refund in one word", [note("cn_a", 4000, ["re_a"])]],
    ["a note with an id that is not a word", [note(7 as unknown as string, 4000, [back("re_a", 4000)])]],
    ["a refund with no amount", [note("cn_a", 4000, [{ type: "refund", refund: "re_a" }])]],
    ["a refund of a kind not known", [note("cn_a", 4000, [back("re_a", 4000, "other")])]],
    ["a row that is not a note", [null]],
    ["a row in one word", ["cn_a"]],
  ];
  const laterCredit = () => (JSON.parse(String(redis.run(["GET", creditKey(LATER)]))) as { cents: number } | null)?.cents ?? null;
  // Each is known not to be known: the store's next invoice still earns, which a failure of any other kind would stop.
  later = true;
  for (const [what, answer] of odd) is(what, [await run(4000, [refund("re_a", 4000)], answer), laterCredit()], [PENDING, 5000]);
  down = true;
  is("(control) no answer at all stops the store's run there, the next invoice too", [await run(4000, [refund("re_a", 4000)], [good]), laterCredit()], [PENDING, null]);
  down = false;
  later = false;
  is("a refund in a state not known, whatever the note says of it", await run(4000, [refund("re_a", 4000, "reversed")], [note("cn_a", 4000, [back("re_a", 4000)])]), PENDING);
  is("a refund claimed for more than it gave back", await run(5000, [refund("re_a", 4000)], [note("cn_a", 5000, [back("re_a", 5000)])]), PENDING);
  is("refunds claimed for more than their note", await run(1000, [refund("re_a", 4000)], [note("cn_a", 1000, [back("re_a", 4000)])]), PENDING);
  is("the same beside a note that hides it in the sum", await run(4000, [refund("re_a", 4000)], [note("cn_a", 1000, [back("re_a", 4000)]), note("cn_b", 3000)]), PENDING);
  is("a note whose refund failed, beside another of another amount", await run(4000, [refund("re_a", 4000, "failed"), refund("re_b", 1000)], [note("cn_a", 4000, [back("re_a", 4000)])]), PENDING);
  is("a note naming a refund that is not among the payment's, beside one of the same amount", await run(4000, [refund("re_b", 4000)], [note("cn_a", 4000, [back("re_a", 4000)])]), PENDING);

  part("An invoice that cannot be told apart does not hold the next one back");
  later = true;
  is("the first earns nothing yet, and the run is not complete", await run(4000, [refund("re_a", 4000, "failed"), refund("re_b", 1000)], [note("cn_a", 4000, [back("re_a", 4000)])]), PENDING);
  is("the next one, with nothing given back, earns half of $100, and the run says it: one earned, one store failed", [laterCredit(), said], [5000, [1, 1]]);
  is("the same on the next run, with the next one's written once", [await again(), laterCredit()], [PENDING, 5000]);
  is("both read well: both earn", [await run(0, [], []), laterCredit()], [[true, 5000, 0], 5000]);
  later = false;
  is("(the same refund and note again)", await run(1000, [refund("re_a", 4000)], [note("cn_a", 1000, [back("re_a", 4000)])]), PENDING);
  notes = [note("cn_a", 1000, [back("re_a", 1000)])];
  is("the next run that reads well pays: half of $60", await again(), [true, 3000, 0]);

  part("The invited store's own bonus, written by a later run whose listing then fails, is counted all the same");
  is("(a first run writes the share and the bonus)", [await run(0, [], [], 500), said], [[true, 5000, 0], [2, 0]]);
  const bonus = creditKey(`bonus_${(await storeForEmail("invited@example.com"))!.sid}`);
  redis.run(["DEL", bonus]);
  const plain = redis.pipeline;
  redis.pipeline = (async (batch: (string | number)[][]) => {
    if (batch[0][0] === "ZADD" && redis.run(["GET", bonus])) throw new Error("synthetic: the listing failed");
    return plain(batch);
  }) as typeof redis.pipeline;
  await again();
  redis.pipeline = plain;
  is("one earned, one store failed", said, [1, 1]);
  await again();
  is("the next run lists it, and counts nothing twice", said, [0, 0]);
  done();
}

main().catch((error) => { console.error(error); process.exit(1); });
