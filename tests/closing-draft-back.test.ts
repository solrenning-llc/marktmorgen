/**
 * A store that runs again lets its held members go (lib/closing-holds.ts, releaseHolds), and the drafts their hold
 * kept go on as they were (#4394, Codex G). The member was let go first, so when the draft then failed, the next run
 * found no hold of ours on Stripe, passed the member over, answered done, and the record of the draft was deleted: the
 * invoice stayed a draft for good and was never collected. The drafts go on first now, and a member with one that did
 * not stays held, DRAFT_TRIES days at the most, so the next day's run finds it again.
 *
 * Checked against a stand-in for Stripe; nothing real is reached.
 */
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { claimHandle, setStripeAccount, setSubscription, storeFolder, storeForEmail, storeRef } from "@/lib/store";
import { DRAFT_TRIES, HELD_INDEX, holdCharges, paidKey, releaseHolds, releaseRestarted, workKey } from "@/lib/closing-holds";

process.env.STRIPE_SECRET_KEY = "sk_test_closing_draft_back_only";

const HANDLE = "closing-draft-back";
const EMAIL = "closing-draft-back@example.com";
const ENDED_AT = String(Date.UTC(2026, 9, 1, 12));
const SUB = "sub_ClosingMember01";
const DRAFT = "in_ClosingDraft001";
const SECOND = "in_ClosingDraft002";

type Sub = { id: string; status: string; metadata: Record<string, string>; pause_collection: unknown; customer: { id: string; email: string } };
type Invoice = { id: string; object: "invoice"; status: string; auto_advance: boolean; subscription?: string; customer?: string; metadata?: Record<string, string> };
let sub: Sub;
let invoices = new Map<string, Invoice>();
/** How the next writes of each invoice fail, one a write; an empty list is a write that works. */
let refusals = new Map<string, ("refused" | "missing" | "outage" | "lost")[]>();
/** What a read of an invoice answers instead of the invoice. */
let readAs: unknown;
/** What a write of an invoice answers, once it is made or not, instead of the invoice. */
let wroteAs: { body: unknown; made: boolean } | undefined;
let calls: string[] = [];
let keys: (string | null)[] = [];
const DAY = 86_400_000;
/** The day each part's store runs again: ten days after its plan ended. */
const NOW = Number(ENDED_AT) + 10 * DAY;
const realNow = Date.now;
/** What a write of the member's subscription answers instead of being made. */
let subAs: { status: number; body: unknown } | undefined;
/** The other members: on the search's first page, or one on each page after it. */
let later: Sub[] = [];
let onePage = false;

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const method = init?.method ?? "GET";
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  const path = url.pathname.replace(/^\/v1/, "");
  if (url.hostname !== "api.stripe.com") return new Response(null, { status: 404 });
  if (path === "/subscriptions/search") {
    if (onePage) return json({ object: "search_result", data: [sub, ...later], has_more: false, next_page: null });
    const at = Number(url.searchParams.get("page") ?? "0");
    const more = at < later.length;
    return json({ object: "search_result", data: [[sub, ...later][at]], has_more: more, next_page: more ? String(at + 1) : null });
  }
  calls.push(`${method} ${path}`);
  if (method === "POST" && path === `/subscriptions/${SUB}` && subAs) return json(subAs.body, subAs.status);
  const body = new URLSearchParams(String(init?.body ?? ""));
  if (method === "POST" && path === `/subscriptions/${SUB}`) {
    const hold = body.get("metadata[store_hold]");
    if (hold) sub.metadata.store_hold = hold;
    else delete sub.metadata.store_hold;
    sub.pause_collection = hold ? { behavior: "void" } : null;
    return json(sub);
  }
  const other = later.find((s) => path === `/subscriptions/${s.id}`);
  if (method === "POST" && other) {
    delete other.metadata.store_hold;
    other.pause_collection = null;
    return json(other);
  }
  if (method === "GET" && path === "/invoices") {
    const asked = url.searchParams.get("status");
    return json({ object: "list", has_more: false, data: [...invoices.values()].filter((i) => i.status === asked) });
  }
  const id = /^\/invoices\/(in_\w+)$/.exec(path)?.[1] ?? "";
  const invoice = invoices.get(id);
  if (method === "GET" && id) return readAs === "down" ? json({ error: { message: "down" } }, 500) : readAs !== undefined ? json(readAs) : invoice ? json(invoice) : json({ error: { code: "resource_missing", message: "No such invoice" } }, 404);
  if (method === "POST" && id) {
    keys.push(new Headers(init?.headers).get("idempotency-key"));
    const how = refusals.get(id)?.shift();
    if (how === "missing" || !invoice) return json({ error: { code: "resource_missing", message: "No such invoice" } }, 404);
    if (how === "outage") throw new TypeError("fetch failed");
    if (how === "refused") return json({ error: { code: "invoice_not_editable", message: "Synthetic refusal" } }, 400);
    if (wroteAs && !wroteAs.made) return json(wroteAs.body);
    invoice.auto_advance = body.get("auto_advance") === "true";
    invoice.metadata = body.get("metadata[closing_draft]") ? { closing_draft: body.get("metadata[closing_draft]")! } : {};
    if (how === "lost") throw new TypeError("the answer was lost");
    return json(wroteAs ? wroteAs.body : invoice);
  }
  return json({ error: { message: `no stand-in for ${method} ${path}` } }, 404);
}) as typeof fetch;

async function setup(drafts: string[] = [DRAFT]) {
  redis.clear();
  calls = [];
  keys = [];
  readAs = undefined;
  subAs = undefined;
  wroteAs = undefined;
  Date.now = () => NOW;
  later = [];
  onePage = false;
  refusals = new Map();
  sub = { id: SUB, status: "active", metadata: { store: HANDLE, store_hold: ENDED_AT }, pause_collection: { behavior: "void" }, customer: { id: "cus_ClosingDraft01", email: "member@example.com" } };
  invoices = new Map(drafts.map((id) => [id, { id, object: "invoice", status: "draft", auto_advance: false, subscription: SUB, customer: "cus_ClosingDraft01" }]));
  await claimHandle(EMAIL, HANDLE, "Closing draft back", "");
  await setStripeAccount(EMAIL, "acct_1ClosingDraftBk", true);
  await setSubscription(EMAIL, { customerId: "cus_closingdraftback1", subscriptionId: "sub_closingdraftback1", active: true, tier: "creator", cycle: "month", trialEnds: 0 });
  const store = (await storeForEmail(EMAIL))!;
  const ref = storeRef(store);
  const folder = await storeFolder(ref);
  await redis.pipeline([["HSET", workKey(folder), "calls", 100, `d:${SUB}`, drafts.join(",")], ["ZADD", HELD_INDEX, Number(ENDED_AT), ref]]);
  const kept = async () => (await redis.pipeline([["HGET", workKey(folder), `d:${SUB}`]]))[0];
  const run = () => releaseHolds(store, Date.now() + 60_000);
  const told: string[] = [];
  /** The daily walk of the held stores `day` days on: what it says of this one, and whether the store is still held. */
  const daily = async (day: number) => {
    Date.now = () => NOW + day * DAY;
    calls = [];
    const out = await releaseRestarted(Date.now() + 60_000, async (s) => told.push(s.handle) > 0);
    const [held, work] = await redis.pipeline([["ZSCORE", HELD_INDEX, ref], ["EXISTS", workKey(folder)]]);
    return [...out.map((r) => r.state), held !== null, work];
  };
  return { store, folder, kept, run, daily, told };
}
const advancing = () => [...invoices.values()].map((i) => i.auto_advance);
/** The daily walk's answer for a store still held, and for one let go. */
const HELD = ["held", true, 1];
const FREE = ["released", false, 0];

async function main() {
  console.error = () => {};

  const GONE = { done: true, released: 1, failed: 0 };
  const WAITS = { done: false, released: 0, failed: 1 };
  const LET_GO = `POST /subscriptions/${SUB}`;
  const ON = `POST /invoices/${DRAFT}`;
  const READ = `GET /invoices/${DRAFT}`;

  part("Control: the draft goes on, then the member is let go, in one run");
  {
    const { run, kept, daily } = await setup();
    is("done, in this order", [await run(), calls, advancing(), await kept()], [GONE, [ON, LET_GO], [true], null]);
    is("and the store with it", await daily(1), FREE);
  }

  for (const [how, first] of [["refused", ["refused"]], ["an outage", ["outage"]]] as const) {
    part(`The draft's write fails once (${how})`);
    const { daily, kept, told } = await setup();
    refusals.set(DRAFT, [...first]);
    is("Was RED: the member stays held, with its draft written down", [await daily(0), calls, Boolean(sub.metadata.store_hold), await kept(), told], [HELD, [ON, READ], true, DRAFT, []]);
    is("the next day the draft goes on, the member is let go, and the store with it", [await daily(1), calls, advancing(), told], [FREE, [ON, LET_GO], [true], [HANDLE]]);
    is("by a key of its own, or Stripe would answer with that failure again", new Set(keys).size, 2);
  }

  part("The draft's write is made and its answer lost: it is read, and nothing waits");
  {
    const { run } = await setup();
    refusals.set(DRAFT, ["lost"]);
    is("done", [await run(), calls, advancing()], [GONE, [ON, READ, LET_GO], [true]]);
  }

  part("A draft Stripe refuses every day: the member is held DRAFT_TRIES days at the most, then let go without it");
  {
    const { daily, told } = await setup();
    refusals.set(DRAFT, Array.from({ length: 9 }, () => "refused" as const));
    for (let day = 1; day < DRAFT_TRIES; day += 1) is(`day ${day}: held`, [await daily(day), Boolean(sub.metadata.store_hold)], [HELD, true]);
    is("then let go, the draft still a draft, its buyers told once", [await daily(DRAFT_TRIES), sub.pause_collection, advancing(), told], [FREE, null, [false], [HANDLE]]);
  }

  part("Two drafts of a member, the second one failing");
  {
    const { daily } = await setup([DRAFT, SECOND]);
    refusals.set(SECOND, ["refused"]);
    is("held, the first one on", [await daily(0), advancing(), Boolean(sub.metadata.store_hold)], [HELD, [true, false], true]);
    is("the next day both, and the member", [await daily(1), advancing(), sub.pause_collection], [FREE, [true, true], null]);
  }

  part("Two members, the draft of one failing: the other is let go, and what it paid last is not kept with the store");
  {
    const OTHER = "sub_ClosingMember02";
    const { daily, folder } = await setup();
    later = [{ ...sub, id: OTHER, metadata: { ...sub.metadata }, pause_collection: { behavior: "void" } }];
    onePage = true;
    await redis.pipeline([["HSET", paidKey(folder), SUB, "{}", OTHER, "{}"]]);
    refusals.set(DRAFT, ["refused"]);
    is("one let go, one held", [await daily(0), Boolean(sub.metadata.store_hold), Boolean(later[0].metadata.store_hold)], [HELD, true, false]);
    is("only the held one's payment is still written down", (await redis.pipeline([["HKEYS", paidKey(folder)]]))[0], [SUB]);
    is("the next day the store is let go, and nothing is kept", [await daily(1), (await redis.pipeline([["EXISTS", paidKey(folder)]]))[0]], [FREE, 0]);
  }

  part("Control: a member on the next page is let go no later than when a failed draft was never tried again");
  {
    const { daily } = await setup();
    later = [{ ...sub, id: "sub_ClosingMember03", metadata: { ...sub.metadata }, pause_collection: { behavior: "void" } }];
    refusals.set(DRAFT, Array.from({ length: 9 }, () => "refused" as const));
    is("not in the first run", [await daily(0), later[0].pause_collection], [HELD, { behavior: "void" }]);
    is("in the second", [await daily(1), later[0].pause_collection], [FREE, null]);
  }

  part("A draft its creator deleted waits for nothing");
  {
    const { run } = await setup();
    invoices.clear();
    is("done", [await run(), calls], [GONE, [ON, READ, LET_GO]]);
  }
  for (const status of ["open", "paid", "void", "uncollectible"]) {
    part(`An invoice already ${status} waits for nothing, though its write is refused`);
    const { run } = await setup();
    invoices.get(DRAFT)!.status = status;
    refusals.set(DRAFT, ["refused"]);
    is("done", [await run(), sub.pause_collection], [GONE, null]);
  }

  const itself = { id: DRAFT, object: "invoice", status: "draft", auto_advance: false };
  for (const [name, body] of [
    ["nothing of an invoice", {}],
    ["null", null],
    ["another invoice", { ...itself, id: SECOND, auto_advance: true }],
    ["the draft, still held", itself],
    ["a status it does not know", { ...itself, status: "odd" }],
    ["no status", { ...itself, status: undefined }],
  ] as const) {
    part(`An answer with ${name} is no proof (GPT-6.1 Terra)`);
    const { run, kept } = await setup();
    wroteAs = { body, made: false };
    readAs = body;
    is("neither from the write nor from the read: held", [await run(), Boolean(sub.metadata.store_hold), await kept()], [WAITS, true, DRAFT]);
    readAs = { ...itself, auto_advance: true };
    is("control: the read of the draft on its way is", await run(), GONE);
  }

  part("The draft's read fails too, or the budget has no call left for it: held");
  {
    const first = await setup();
    wroteAs = { body: {}, made: false };
    readAs = "down";
    is("the read refused", [await first.run(), calls], [WAITS, [ON, READ]]);
    const { run, folder } = await setup();
    wroteAs = { body: {}, made: false };
    await redis.pipeline([["HSET", workKey(folder), "calls", 0]]);
    is("no call left: not read", [await run(), calls], [WAITS, [ON]]);
  }

  part("The member's release fails after its draft went on: held, and let go the next day");
  {
    const { daily } = await setup();
    subAs = { status: 500, body: { error: { message: "down" } } };
    is("held", [await daily(0), advancing()], [HELD, [true]]);
    subAs = undefined;
    is("the next day, let go", [await daily(1), sub.pause_collection], [FREE, null]);
  }

  part("The days that a draft waited are not counted: held");
  {
    for (const said of [null, "3", -1, 1.5]) {
      const { run } = await setup();
      refusals.set(DRAFT, ["refused"]);
      const real = redis.run;
      redis.run = ((command: (string | number)[]) => (command[0] === "HINCRBY" && String(command[2]).startsWith("dtry:") ? said : real.call(redis, command))) as typeof redis.run;
      is(`${JSON.stringify(said)}`, [await run(), Boolean(sub.metadata.store_hold)], [WAITS, true]);
      redis.run = real;
    }
  }

  part("The plan ends again while a draft waits: the new hold writes that draft down, for its own release");
  {
    const { store, daily, folder, kept } = await setup();
    refusals.set(DRAFT, ["refused"]);
    is("held", await daily(0), HELD);
    const again = Number(ENDED_AT) + 11 * DAY;
    invoices.get(DRAFT)!.metadata = { closing_draft: ENDED_AT };
    await redis.pipeline([["DEL", workKey(folder)], ["HSET", workKey(folder), "calls", 100]]);
    const held = async () => {
      await holdCharges(store, again, Date.now() + 60_000);
      return [sub.metadata.store_hold, invoices.get(DRAFT)!.metadata?.closing_draft, await kept(), advancing()];
    };
    is("the new hold has it", await held(), [String(again), String(again), DRAFT, [false]]);
    is("let go with the member after that", [await daily(12), advancing()], [FREE, [true]]);
  }

  part("A hold cut short after it kept a draft: the same hold, tried again, writes it down");
  {
    const { store, kept, folder } = await setup();
    delete sub.metadata.store_hold;
    sub.pause_collection = null;
    await redis.pipeline([["HDEL", workKey(folder), `d:${SUB}`]]);
    invoices.get(DRAFT)!.metadata = { closing_draft: ENDED_AT };
    await holdCharges(store, Number(ENDED_AT), Date.now() + 60_000);
    is("written down", await kept(), DRAFT);
  }

  part("Control: a draft that the creator, or a hold of long ago, left as a draft is not ours");
  for (const metadata of [{}, { closing_draft: "1" }]) {
    const { store, kept, folder } = await setup();
    delete sub.metadata.store_hold;
    sub.pause_collection = null;
    await redis.pipeline([["HDEL", workKey(folder), `d:${SUB}`]]);
    invoices.get(DRAFT)!.metadata = metadata as Record<string, string>;
    await holdCharges(store, Number(ENDED_AT), Date.now() + 60_000);
    is(JSON.stringify(metadata), [await kept(), Boolean(sub.metadata.store_hold)], [null, true]);
  }

  Date.now = realNow;
  done();
}
void main();
