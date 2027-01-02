/**
 * A store that runs again lets its held members go (lib/closing-holds.ts, releaseHolds), and the drafts their hold
 * kept go on as they were (#4394, Codex G). The member was let go first, so when the draft then failed, the next run
 * found no hold of ours on Stripe, passed the member over, answered done, and the record of the draft was deleted: the
 * invoice stayed a draft for good and was never collected. The draft now goes on first, and a member whose draft failed
 * stays held, where the next run finds them.
 *
 * Checked against a stand-in for Stripe; nothing real is reached.
 */
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { claimHandle, setStripeAccount, setSubscription, storeFolder, storeForEmail, storeRef } from "@/lib/store";
import { HELD_INDEX, releaseHolds, releaseRestarted, workKey } from "@/lib/closing-holds";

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
/** How the next writes of each invoice fail, one a write ("slow" works, late); an empty list is a write that works. */
let refusals = new Map<string, ("refused" | "missing" | "busy" | "outage" | "lost" | "slow")[]>();
/** What a write of an invoice answers, once it is made or not, instead of the invoice. */
let wroteAs: { body: unknown; made: boolean } | undefined;
let calls: string[] = [];
let keys: (string | null)[] = [];
const DAY = 86_400_000;
/** The day each part's store runs again: ten days after its plan ended. */
const NOW = Number(ENDED_AT) + 10 * DAY;
const realNow = Date.now;
/** What Stripe answers the next writes of the member's subscription, one each; empty, they work. */
let subAs: number[] = [];
/** The other members: on the search's first page, or one on each page after it. */
let later: Sub[] = [];
let onePage = false;
/** How long a "busy" or a "slow" answer takes. */
let slow = 0;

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
  const body = new URLSearchParams(String(init?.body ?? ""));
  const one = [sub, ...later].find((s) => path === `/subscriptions/${s.id}`);
  if (method === "POST" && one) {
    keys.push(new Headers(init?.headers).get("idempotency-key"));
    if (subAs.length && one === sub) {
      const status = subAs.shift()!;
      if (status !== 200) return json({ error: { code: "synthetic", message: "Synthetic refusal" } }, status);
    }
    const mark = body.get("metadata[store_hold]");
    if (mark) one.metadata.store_hold = mark;
    else if (mark === "") delete one.metadata.store_hold;
    if (body.has("metadata[hold_member_resumes]")) {
      if (body.get("metadata[hold_member_resumes]")) one.metadata.hold_member_resumes = body.get("metadata[hold_member_resumes]")!;
      else delete one.metadata.hold_member_resumes;
    }
    if (body.get("pause_collection[behavior]")) one.pause_collection = { behavior: body.get("pause_collection[behavior]"), ...(body.get("pause_collection[resumes_at]") ? { resumes_at: Number(body.get("pause_collection[resumes_at]")) } : {}) };
    else if (body.get("pause_collection") === "") one.pause_collection = null;
    return json(one);
  }
  if (method === "GET" && path === "/invoices") {
    const asked = url.searchParams.get("status");
    return json({ object: "list", has_more: false, data: [...invoices.values()].filter((i) => i.status === asked) });
  }
  const id = /^\/invoices\/(in_\w+)$/.exec(path)?.[1] ?? "";
  const invoice = invoices.get(id);
  if (method === "POST" && id) {
    keys.push(new Headers(init?.headers).get("idempotency-key"));
    const how = refusals.get(id)?.shift();
    if (how === "missing" || !invoice) return json({ error: { code: "resource_missing", message: "No such invoice" } }, 404);
    if (how === "busy" || how === "slow") advanceNow();
    if (how === "busy") return json({ error: { code: "rate_limit", message: "Synthetic" } }, 429);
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

const advanceNow = () => {
  const now = Date.now() + slow;
  if (slow) Date.now = () => now;
};

async function setup(drafts: string[] = [DRAFT]) {
  redis.clear();
  calls = [];
  keys = [];
  subAs = [];
  wroteAs = undefined;
  Date.now = () => NOW;
  later = [];
  onePage = false;
  slow = 0;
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
  const SAYS = `POST /subscriptions/${SUB}`;
  const ON = `POST /invoices/${DRAFT}`;
  const ON2 = `POST /invoices/${SECOND}`;
  const mark = () => sub.metadata.store_hold ?? null;
  const PAUSED = { behavior: "void" };

  part("Control: nothing fails, and the draft and its member go on by the same two writes");
  {
    const { run, kept, daily } = await setup();
    is("the draft first", [await run(), calls, advancing(), await kept(), mark(), sub.pause_collection], [GONE, [ON, SAYS], [true], null, null, null]);
    is("and the store with it", await daily(1), FREE);
  }

  for (const how of ["busy", "outage", "lost"] as const) {
    part(`The draft's write fails once (${how})`);
    const { daily, kept, told } = await setup();
    refusals.set(DRAFT, [how]);
    is("Was RED: the member stays held, and the draft written down", [await daily(0), calls, mark(), sub.pause_collection, await kept(), told], [HELD, [ON], ENDED_AT, PAUSED, DRAFT, []]);
    is("the next run asks for it again, and the store is let go", [await daily(1), calls, advancing(), mark(), sub.pause_collection, told], [FREE, [ON, SAYS], [true], null, null, [HANDLE]]);
    is("by a key of its own, or Stripe would answer with that failure again", [keys.length, new Set(keys).size], [3, 3]);
  }

  for (const how of ["refused", "missing"] as const) {
    part(`A draft Stripe will never let go on (${how}) holds nobody: the other one goes on, and the member is let go`);
    const { daily, told } = await setup([DRAFT, SECOND]);
    refusals.set(DRAFT, [how]);
    const said: string[] = [];
    console.error = (...words: unknown[]) => said.push(String(words[0]));
    is("in one run", [await daily(0), calls, advancing(), mark(), told], [FREE, [ON, ON2, SAYS], [false, true], null, [HANDLE]]);
    console.error = () => {};
    is("the log names it, and not the other", [said.filter((words) => words.includes(DRAFT)).length, said.filter((words) => words.includes(SECOND)).length], [1, 0]);
  }

  for (const how of ["busy", "outage"] as const) {
    part(`A draft that fails every day (${how}) holds nobody from its third failure on, on its page or after it`);
    const { daily, told } = await setup([DRAFT, SECOND]);
    later = [{ ...sub, id: "sub_ClosingMember03", metadata: { ...sub.metadata }, pause_collection: PAUSED }];
    refusals.set(DRAFT, [how, how, how, how]);
    is("the first and the second", [await daily(0), calls, await daily(1), calls, later[0].pause_collection, told], [HELD, [ON, ON2], HELD, [ON, ON2], PAUSED, []]);
    is("the third lets everyone go", [await daily(2), calls, advancing(), mark(), later[0].pause_collection, told], [FREE, [ON, ON2, SAYS, "POST /subscriptions/sub_ClosingMember03"], [false, true], null, null, [HANDLE]]);
  }

  part("Two drafts of one member that fail every day: each has its own count, and both reach it the same day");
  {
    const { daily } = await setup([DRAFT, SECOND]);
    for (const id of [DRAFT, SECOND]) refusals.set(id, ["busy", "busy", "busy", "busy"]);
    is("held twice", [await daily(0), calls, await daily(1), calls], [HELD, [ON, ON2], HELD, [ON, ON2]]);
    is("then let go", [await daily(2), calls, mark()], [FREE, [ON, ON2, SAYS], null]);
  }

  part("The time ends while the first draft fails: the second is left for the next day");
  {
    const { daily } = await setup([DRAFT, SECOND]);
    slow = 60_000;
    refusals.set(DRAFT, ["busy"]);
    is("no more calls that day", [await daily(0), calls, mark()], [HELD, [ON], ENDED_AT]);
    is("the next day both", [await daily(1), calls, mark()], [FREE, [ON, ON2, SAYS], null]);
  }

  part("The time ends while the first draft goes on: the second goes on too, before their member");
  {
    const { daily } = await setup([DRAFT, SECOND]);
    slow = 60_000;
    refusals.set(DRAFT, ["slow"]);
    await daily(0);
    is("both, and the member let go", [calls, advancing(), mark()], [[ON, ON2, SAYS], [true, true], null]);
  }

  part("A count that does not read lets nobody go");
  {
    const { daily } = await setup();
    refusals.set(DRAFT, ["busy", "busy", "busy", "busy"]);
    const real = redis.pipeline;
    for (const [day, count] of [null, "many", undefined].entries()) {
      redis.pipeline = (async (commands: (string | number)[][]) => {
        const out = await real.call(redis, commands);
        return commands[0]?.[0] === "HINCRBY" && String(commands[0][2]).startsWith("t:") ? [count] : out;
      }) as typeof redis.pipeline;
      is(`${count}`, [await daily(day), mark()], [HELD, ENDED_AT]);
    }
    redis.pipeline = real;
  }

  part("The draft goes on and the member's own write then fails: the next day both again");
  {
    const { daily, kept } = await setup();
    subAs = [500];
    is("held for it", [await daily(0), calls, advancing(), mark(), await kept()], [HELD, [ON, SAYS], [true], ENDED_AT, DRAFT]);
    // It was paid in between: Stripe does not change a paid invoice.
    refusals.set(DRAFT, ["refused"]);
    is("the next day", [await daily(1), calls, mark(), sub.pause_collection], [FREE, [ON, SAYS], null, null]);
  }

  part("Two members on a page, the draft of one failing: the other is let go the same day");
  {
    const { daily } = await setup();
    later = [{ ...sub, id: "sub_ClosingMember02", metadata: { ...sub.metadata }, pause_collection: PAUSED }];
    onePage = true;
    refusals.set(DRAFT, ["busy"]);
    is("one held, one with nothing left", [await daily(0), mark(), later[0].metadata.store_hold ?? null, later[0].pause_collection], [HELD, ENDED_AT, null, null]);
    is("the next day the store is let go", [await daily(1), mark()], [FREE, null]);
  }

  for (const status of ["open", "paid", "void", "uncollectible"]) {
    part(`An invoice already ${status} has gone on`);
    const { run } = await setup();
    wroteAs = { body: { id: DRAFT, object: "invoice", status, auto_advance: false }, made: false };
    is("done", await run(), GONE);
  }
  const itself = { id: DRAFT, object: "invoice", status: "draft", auto_advance: false };
  for (const [name, body] of [
    ["nothing of an invoice", {}],
    ["null", null],
    ["another invoice", { ...itself, id: SECOND, auto_advance: true }],
    ["the draft, still held", itself],
    ["a text for its advance", { ...itself, auto_advance: "false" }],
    ["a status it does not know", { ...itself, status: "odd" }],
    ["no status", { ...itself, status: undefined }],
  ] as const) {
    part(`An answer with ${name} is no proof (GPT-6.1 Terra)`);
    const { run, kept } = await setup();
    wroteAs = { body, made: false };
    is("held, and tried again", [await run(), calls, mark(), await kept()], [WAITS, [ON], ENDED_AT, DRAFT]);
  }

  Date.now = realNow;
  done();
}

main().catch((error) => {
  console.error = console.log;
  console.log(error);
  process.exit(1);
});
