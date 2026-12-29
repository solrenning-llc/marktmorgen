/**
 * A store that runs again lets its held members go (lib/closing-holds.ts, releaseHolds), and the drafts their hold
 * kept go on as they were (#4394, Codex G). The member was let go first, so when the draft then failed, the next run
 * found no hold of ours on Stripe, passed the member over, answered done, and the record of the draft was deleted: the
 * invoice stayed a draft for good and was never collected. Such a member is now marked (DRAFTS_LEFT), so the next run
 * finds them and asks for the draft once more.
 *
 * Checked against a stand-in for Stripe; nothing real is reached.
 */
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { claimHandle, setStripeAccount, setSubscription, storeFolder, storeForEmail, storeRef } from "@/lib/store";
import { DRAFTS_LEFT } from "@/lib/closing-buyers-rules";
import { HELD_INDEX, holdCharges, releaseHolds, releaseRestarted, workKey } from "@/lib/closing-holds";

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
/** What the member's subscription says when it is read by itself, where the search is behind. */
let live: Record<string, unknown> | null | undefined;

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
  if (method === "GET" && one) return json(live === undefined ? one : live && { ...one, ...live });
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
  subAs = [];
  wroteAs = undefined;
  Date.now = () => NOW;
  later = [];
  onePage = false;
  live = undefined;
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

  const READ = `GET /subscriptions/${SUB}`;

  part("Control: nothing fails, and the member is let go as before, by the same writes");
  {
    const { run, kept, daily } = await setup();
    is("done, in this order", [await run(), calls, advancing(), await kept(), mark(), sub.pause_collection], [GONE, [SAYS, ON], [true], null, null, null]);
    is("each by the key of before", keys, [`closing-release:${SUB}:${ENDED_AT}`, `closing-draft-back:${DRAFT}:${ENDED_AT}`]);
    is("and the store with it", await daily(1), FREE);
  }

  for (const how of ["refused", "outage", "lost"] as const) {
    part(`The draft's write fails once (${how})`);
    const { daily, kept, told } = await setup();
    refusals.set(DRAFT, [how]);
    is("Was RED: the member is charged again as before, with a mark, and the draft written down", [await daily(0), calls, mark(), sub.pause_collection, await kept(), told], [HELD, [SAYS, ON, SAYS], DRAFTS_LEFT, null, DRAFT, []]);
    is("the next run asks for it again, and the store is let go", [await daily(1), calls, advancing(), mark(), told], [FREE, [READ, ON, SAYS], [true], null, [HANDLE]]);
    is("each write by a key of its own, or Stripe would answer with that failure again", [keys.length, new Set(keys).size], [5, 5]);
  }

  part("A draft Stripe refuses in both runs is left as it is; the other one goes on in the first");
  {
    const { daily, kept, told } = await setup([DRAFT, SECOND]);
    refusals.set(DRAFT, ["refused", "refused", "refused"]);
    const said: string[] = [];
    console.error = (...words: unknown[]) => said.push(String(words[0]));
    is("the first run", [await daily(0), calls, advancing(), await kept()], [HELD, [SAYS, ON, ON2, SAYS], [false, true], DRAFT]);
    is("the second asks for the failed one alone", [await daily(1), calls, advancing(), mark(), told], [FREE, [READ, ON, SAYS], [false, true], null, [HANDLE]]);
    console.error = () => {};
    is("the log names it each time, and never the other", [said.filter((words) => words.includes(DRAFT)).length, said.filter((words) => words.includes(SECOND)).length], [2, 0]);
  }

  part("A member who left before the first run: Stripe refuses their write, and nothing is asked of the draft");
  {
    const { daily, run } = await setup();
    subAs = [400, 400];
    is("as before", [await daily(0), calls, advancing(), mark()], [HELD, [SAYS], [false], ENDED_AT]);
    is("and the run says that one waits", await run(), WAITS);
  }
  for (const [name, now] of [
    ["left, which the search does not say yet", { status: "canceled" }],
    ["is held again by a new ending", { metadata: { store_hold: String(NOW) } }],
    ["was marked no more", { metadata: {} }],
  ] as const) {
    part(`Between the two runs the member ${name}`);
    const { daily } = await setup();
    refusals.set(DRAFT, ["refused"]);
    await daily(0);
    live = now;
    is("their subscription is read, and nothing is asked", [await daily(1), calls, advancing()], [FREE, [READ], [false]]);
  }
  for (const [name, now] of [["another subscription", { id: "sub_ClosingMember09" }], ["null", null]] as const) {
    part(`Their subscription answers ${name}`);
    const { daily, kept } = await setup();
    refusals.set(DRAFT, ["refused"]);
    await daily(0);
    live = now;
    is("unknown: tried the next day", [await daily(1), calls, mark(), await kept()], [HELD, [READ], DRAFTS_LEFT, DRAFT]);
    live = undefined;
    is("and then", [await daily(2), advancing(), mark()], [FREE, [true], null]);
  }

  part("Between the two runs the store's plan ends again");
  {
    const { store } = await setup();
    refusals.set(DRAFT, ["refused"]);
    await releaseHolds(store, Date.now() + 60_000);
    calls = [];
    is("nothing is asked: the draft stays a draft, as before", [await releaseHolds({ ...store, subscriptionActive: false, planEndedAt: new Date(NOW).toISOString() }, Date.now() + 60_000), calls, advancing(), mark()], [GONE, [], [false], DRAFTS_LEFT]);
  }

  part("Between the two runs the member pauses on their own: the second run leaves that pause");
  {
    const { daily, store } = await setup();
    refusals.set(DRAFT, ["refused"]);
    await daily(0);
    const own = { behavior: "void", resumes_at: Math.floor(NOW / 1000) + 20 * 86_400 };
    sub.pause_collection = own;
    is("the draft goes on, the pause stays", [await daily(1), advancing(), sub.pause_collection, mark()], [FREE, [true], own, null]);
    // The plan ends again instead: the new hold keeps their own day to resume, as for a member with no mark.
    sub.metadata.store_hold = DRAFTS_LEFT;
    await redis.pipeline([["HSET", workKey(await storeFolder(storeRef(store))), "calls", 100]]);
    await holdCharges(store, NOW + 2 * DAY, Date.now() + 60_000);
    is("and a new hold writes it down", [mark(), sub.metadata.hold_member_resumes], [String(NOW + 2 * DAY), String(own.resumes_at)]);
  }

  part("The mark does not come off: the next day again, and the draft is not asked for twice");
  {
    const { daily } = await setup();
    refusals.set(DRAFT, ["refused"]);
    await daily(0);
    subAs = [500];
    is("held for it", [await daily(1), calls, advancing(), mark()], [HELD, [READ, ON, SAYS], [true], DRAFTS_LEFT]);
    is("the next day", [await daily(2), calls, mark()], [FREE, [READ, SAYS], null]);
    is("by a key of its own", new Set(keys).size, keys.length);
  }

  part("The mark cannot be written: as before this change, the draft is lost, and the log named it");
  {
    const { daily } = await setup();
    refusals.set(DRAFT, ["refused"]);
    subAs = [200, 500];
    is("the first run", [await daily(0), calls, mark()], [HELD, [SAYS, ON, SAYS], null]);
    is("the next finds nobody", [await daily(1), calls], [FREE, []]);
  }

  part("Two members, the draft of one failing: the other is let go the same day");
  {
    const { daily } = await setup();
    later = [{ ...sub, id: "sub_ClosingMember02", metadata: { ...sub.metadata }, pause_collection: { behavior: "void" } }];
    onePage = true;
    refusals.set(DRAFT, ["refused"]);
    is("one marked, one with nothing left", [await daily(0), mark(), later[0].metadata.store_hold ?? null, later[0].pause_collection], [HELD, DRAFTS_LEFT, null, null]);
    is("the next day the store is let go", await daily(1), FREE);
  }

  part("A member on the next page is let go when it was before: in the run after the one that failed");
  {
    const { daily } = await setup();
    later = [{ ...sub, id: "sub_ClosingMember03", metadata: { ...sub.metadata }, pause_collection: { behavior: "void" } }];
    refusals.set(DRAFT, ["refused", "refused"]);
    is("not in the first", [await daily(0), later[0].pause_collection], [HELD, { behavior: "void" }]);
    is("in the second", [await daily(1), later[0].pause_collection], [FREE, null]);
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
    is("tried again", [await run(), mark(), await kept()], [WAITS, DRAFTS_LEFT, DRAFT]);
  }

  part("Drafts that take all the time of a run: none is given up before it was asked for");
  {
    const THIRD = "in_ClosingDraft003";
    const { store, kept } = await setup([DRAFT, SECOND, THIRD]);
    for (const id of [DRAFT, SECOND, THIRD]) refusals.set(id, ["outage", "outage"]);
    const real = globalThis.fetch;
    // Each write of a draft takes 20 seconds, past the step's 12.
    globalThis.fetch = (async (...asked: Parameters<typeof fetch>) => {
      const at = Date.now();
      if (String(asked[0]).includes("/invoices/")) Date.now = () => at + 20_000;
      return real(...asked);
    }) as typeof fetch;
    const day = async (n: number) => {
      Date.now = () => NOW + n * DAY;
      calls = [];
      return [await releaseHolds(store, Date.now() + 12_000), calls, await kept(), mark()];
    };
    is("the first run asks for one, and all wait", await day(0), [WAITS, [SAYS, ON, SAYS], [DRAFT, SECOND, THIRD].join(","), DRAFTS_LEFT]);
    is("the second gives that one up, and the others wait", await day(1), [WAITS, [READ, ON], [SECOND, THIRD].join(","), DRAFTS_LEFT]);
    is("the next", await day(2), [WAITS, [READ, ON2], THIRD, DRAFTS_LEFT]);
    is("and the last lets the store go", await day(3), [GONE, [READ, `POST /invoices/${THIRD}`, SAYS], null, null]);
    globalThis.fetch = real;
  }
  part("Control: drafts that go on are all asked for in one run, however long they take, as before");
  {
    const { store } = await setup([DRAFT, SECOND]);
    const real = globalThis.fetch;
    globalThis.fetch = (async (...asked: Parameters<typeof fetch>) => {
      if (String(asked[0]).includes("/invoices/")) Date.now = () => NOW + 60_000;
      return real(...asked);
    }) as typeof fetch;
    is("both", [await releaseHolds(store, NOW + 12_000), advancing()], [GONE, [true, true]]);
    globalThis.fetch = real;
  }

  Date.now = realNow;
  done();
}

main().catch((error) => {
  console.error = console.log;
  console.log(error);
  process.exit(1);
});
