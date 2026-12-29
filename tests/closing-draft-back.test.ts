/**
 * A store that runs again lets its held members go (lib/closing-holds.ts, releaseHolds), and the drafts their hold
 * kept go on as they were (#4394, Codex G). The subscription is let go first, so when the draft then failed, the next
 * run found no hold of ours on Stripe, passed the member over, answered done, and the record of the draft was deleted:
 * the invoice stayed a draft for good and was never collected. The store's record of a draft is now kept until Stripe
 * says that the draft went on, and the store stays among those whose members are held until then: each daily run tries
 * it again (draftsLeft), DRAFT_TRIES of them at the most.
 *
 * Checked against a stand-in for Stripe; nothing real is reached.
 */
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { claimHandle, setStripeAccount, setSubscription, storeFolder, storeForEmail, storeRef } from "@/lib/store";
import { standingOf } from "@/lib/plan-standing";
import { DRAFT_TRIES, HELD_INDEX, holdCharges, releaseHolds, releaseRestarted, retryHolds, workKey } from "@/lib/closing-holds";

process.env.STRIPE_SECRET_KEY = "sk_test_closing_draft_back_only";

const HANDLE = "closing-draft-back";
const EMAIL = "closing-draft-back@example.com";
const ENDED_AT = String(Date.UTC(2026, 9, 1, 12));
const SUB = "sub_ClosingMember01";
const DRAFT = "in_ClosingDraft001";
const SECOND = "in_ClosingDraft002";

type Sub = { id: string; status: string; metadata: Record<string, string>; pause_collection: unknown; customer: { email: string } };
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
/** What a read of the member's subscription answers instead of it. */
let subAs: { status: number; body: unknown } | undefined;
/** Pages of the search after the first, each one member. */
let later: Sub[] = [];

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const method = init?.method ?? "GET";
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  const path = url.pathname.replace(/^\/v1/, "");
  if (url.hostname !== "api.stripe.com") return new Response(null, { status: 404 });
  if (path === "/subscriptions/search") {
    const at = Number(url.searchParams.get("page") ?? "0");
    const more = at < later.length;
    return json({ object: "search_result", data: [[sub, ...later][at]], has_more: more, next_page: more ? String(at + 1) : null });
  }
  calls.push(`${method} ${path}`);
  const body = new URLSearchParams(String(init?.body ?? ""));
  if (method === "POST" && path === `/subscriptions/${SUB}`) {
    const hold = body.get("metadata[store_hold]");
    if (hold) sub.metadata.store_hold = hold;
    else delete sub.metadata.store_hold;
    sub.pause_collection = hold ? { behavior: "void" } : null;
    return json(sub);
  }
  if (method === "GET" && path === `/subscriptions/${SUB}`) return subAs ? json(subAs.body, subAs.status) : json(sub);
  const other = later.find((s) => path === `/subscriptions/${s.id}`);
  if (method === "GET" && other) return json(other);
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
  if (method === "GET" && id) return readAs !== undefined ? json(readAs) : invoice ? json(invoice) : json({ error: { code: "resource_missing", message: "No such invoice" } }, 404);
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
  refusals = new Map();
  sub = { id: SUB, status: "active", metadata: { store: HANDLE, store_hold: ENDED_AT }, pause_collection: { behavior: "void" }, customer: { email: "member@example.com" } };
  invoices = new Map(drafts.map((id) => [id, { id, object: "invoice", status: "draft", auto_advance: false }]));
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

  const GONE = { done: true, released: 1, failed: 0, waiting: 0 };
  const WAITS = { ...GONE, waiting: 1 };
  const LET_GO = `POST /subscriptions/${SUB}`;
  const ON = `POST /invoices/${DRAFT}`;
  const READ = `GET /invoices/${DRAFT}`;
  const ASKED = `GET /subscriptions/${SUB}`;

  part("Control: the member is let go and its draft goes on, in one run");
  {
    const { run, kept, folder } = await setup();
    is("done", await run(), GONE);
    is("the draft goes on, and nothing of it is left to try, nor a day of trying counted", [advancing(), await kept(), await redis.pipeline([["HEXISTS", workKey(folder), "dtry"]])], [[true], null, [0]]);
    is("the subscription first, then the draft", calls, [LET_GO, ON]);
    is("the draft's write has a key of its own for this closing", keys, [`closing-draft-back:${DRAFT}:${ENDED_AT}`]);
  }

  for (const how of ["refused", "outage", "lost"] as const) {
    part(`The draft's write fails once after the member was let go (${how})`);
    const { daily, told } = await setup();
    refusals.set(DRAFT, [how]);
    is("it is tried again in the same run: the store is let go, the draft on", [await daily(0), sub.metadata.store_hold, advancing(), told], [FREE, undefined, [true], [HANDLE]]);
    is("the draft is read only when Stripe refused it, not when no answer came", calls, [LET_GO, ON, ...(how === "refused" ? [READ] : []), ASKED, ON]);
    is("the second write has no key, so Stripe never answers with the first one's result", keys.at(-1), null);
  }

  for (const how of ["refused", "outage", "lost"] as const) {
    part(`Was RED: it fails in the whole of the first run (${how})`);
    const { daily, kept, told } = await setup();
    refusals.set(DRAFT, [how, how]);
    is("the member is let go and its buyers told, the store still held", [await daily(0), sub.metadata.store_hold, await kept(), told], [HELD, undefined, DRAFT, [HANDLE]]);
    is("the next daily run makes it go on, and lets the store go", [await daily(1), advancing(), calls], [FREE, [true], [ASKED, ON]]);
  }

  part("A draft Stripe refuses every day: tried in DRAFT_TRIES runs, then left a draft, and the store let go");
  {
    const { daily } = await setup();
    refusals.set(DRAFT, Array.from({ length: 200 }, () => "refused" as const));
    const days: unknown[] = [];
    for (let day = 0; day < DRAFT_TRIES; day += 1) days.push(await daily(day));
    is("held on every day of them", days, Array.from({ length: DRAFT_TRIES }, () => HELD));
    is("three calls a day", calls, [ASKED, ON, READ]);
    const said: string[] = [];
    console.error = (...words: unknown[]) => said.push(words.map(String).join(" "));
    is("past them the store is let go, nothing asked and the draft as it was", [await daily(DRAFT_TRIES), calls, advancing()], [FREE, [], [false]]);
    console.error = () => {};
    is("and the log names the draft", said.filter((line) => line.includes(DRAFT)).length, 1);
  }

  part("Two drafts of a member, the second one failing");
  {
    const { run } = await setup([DRAFT, SECOND]);
    refusals.set(SECOND, ["refused", "refused"]);
    is("it waits", [await run(), advancing()], [WAITS, [true, false]]);
    invoices.get(DRAFT)!.status = "paid";
    refusals.set(DRAFT, ["refused"]);
    is("then it goes on, the first one paid by then", [await run(), invoices.get(SECOND)!.auto_advance], [{ ...GONE, released: 0 }, true]);
  }

  part("The drafts of two members: one that fails keeps nothing of the other");
  {
    const OTHER = "sub_ClosingMember02";
    const { run, folder, kept } = await setup([DRAFT, SECOND]);
    later = [{ ...sub, id: OTHER, metadata: { ...sub.metadata }, pause_collection: { behavior: "void" } }];
    await redis.pipeline([["HSET", workKey(folder), `d:${SUB}`, DRAFT, `d:${OTHER}`, SECOND]]);
    refusals.set(DRAFT, ["refused", "refused"]);
    is("one waits, the other is on", [await run(), advancing(), await kept(), await redis.pipeline([["HEXISTS", workKey(folder), `d:${OTHER}`]])], [{ ...WAITS, released: 2 }, [false, true], DRAFT, [0]]);
  }

  part("Both wait, and one goes on the next day: only the other's is tried after that");
  {
    const OTHER = "sub_ClosingMember02";
    const { daily, folder } = await setup([DRAFT, SECOND]);
    later = [{ ...sub, id: OTHER, metadata: { ...sub.metadata }, pause_collection: { behavior: "void" } }];
    await redis.pipeline([["HSET", workKey(folder), `d:${SUB}`, DRAFT, `d:${OTHER}`, SECOND]]);
    refusals.set(DRAFT, Array.from({ length: 4 }, () => "refused" as const));
    refusals.set(SECOND, ["refused", "refused"]);
    is("both wait", [await daily(0), advancing()], [HELD, [false, false]]);
    is("one goes on", [await daily(1), advancing()], [HELD, [false, true]]);
    is("and is asked about no more", [await daily(2), calls], [HELD, [ASKED, ON, READ]]);
    is("the other goes on in the end", [await daily(3), advancing()], [FREE, [true, true]]);
  }

  part("A draft its creator deleted waits for nothing");
  {
    const { run, kept } = await setup();
    refusals.set(DRAFT, ["missing"]);
    is("done", [await run(), await kept(), calls], [GONE, null, [LET_GO, ON]]);
  }
  for (const status of ["open", "paid", "void", "uncollectible"]) {
    part(`An invoice already ${status} waits for nothing, whatever its write answers`);
    const { run, kept } = await setup();
    invoices.get(DRAFT)!.status = status;
    refusals.set(DRAFT, ["refused"]);
    is("done", [await run(), await kept()], [GONE, null]);
  }
  for (const [name, answer] of [["another invoice, paid", { id: SECOND, status: "paid" }], ["no id", { status: "paid" }], ["a status not known", { id: DRAFT, status: "settled", auto_advance: true }], ["no status", { id: DRAFT, auto_advance: true }], ["nothing", null]] as const) {
    part(`A refused draft whose read answers ${name} is still waiting`);
    const { run, kept } = await setup();
    refusals.set(DRAFT, ["refused", "refused"]);
    readAs = answer;
    is("it stays written down", [await run(), await kept()], [WAITS, DRAFT]);
  }
  for (const [name, body] of [["nothing", {}], ["another invoice", { id: SECOND, object: "invoice", status: "draft", auto_advance: true }], ["the draft still held", { id: DRAFT, object: "invoice", status: "draft", auto_advance: false }]] as const) {
    part(`A write answered 200 with ${name} is no proof (GPT-6.1 Terra)`);
    const first = await setup();
    wroteAs = { body, made: false };
    is("not made: the draft is read, and waits", [await first.run(), await first.kept(), calls.filter((c) => c === READ).length], [WAITS, DRAFT, 2]);
    const second = await setup();
    wroteAs = { body, made: true };
    is("made: the read says so", [await second.run(), await second.kept(), advancing(), calls], [GONE, null, [true], [LET_GO, ON, READ]]);
  }

  for (const status of ["canceled", "incomplete_expired", "deleted"]) {
    part(`A member whose subscription ended (${status}) before the draft went on is never charged by it`);
    const { daily } = await setup();
    refusals.set(DRAFT, ["refused", "refused"]);
    await daily(0);
    if (status === "deleted") subAs = { status: 404, body: { error: { code: "resource_missing", message: "No such subscription" } } };
    else sub.status = status;
    is("the draft is left as it is, nothing written and nothing left to try", [await daily(1), advancing(), calls], [FREE, [false], [ASKED]]);
  }
  for (const [what, answer] of [["another subscription", { status: 200, body: { id: "sub_SomebodyElse1", status: "active", metadata: {} } }], ["a refusal", { status: 403, body: { error: { message: "no access" } } }], ["one with no status (GPT-6.1 Terra)", { status: 200, body: { id: SUB, metadata: {} } }], ["one in a status not known", { status: 200, body: { id: SUB, status: "settled", metadata: {} } }], ["one still held", { status: 200, body: { id: SUB, status: "active", metadata: { store_hold: ENDED_AT } } }]] as const) {
    part(`The member's subscription read as ${what}: the draft waits`);
    const { daily } = await setup();
    refusals.set(DRAFT, ["refused", "refused"]);
    await daily(0);
    subAs = answer;
    is("nothing written", [await daily(1), calls], [HELD, [ASKED]]);
    subAs = undefined;
    is("and it goes on the day it reads", [await daily(2), advancing()], [FREE, [true]]);
  }

  part("The member's release fails: it stays held, and so does its draft, until it is let go");
  {
    const { daily } = await setup();
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
      init?.method === "POST" && String(input).endsWith(`/subscriptions/${SUB}`) ? new Response(JSON.stringify({ error: { message: "Synthetic refusal" } }), { status: 400 }) : real(input, init)) as typeof fetch;
    is("held, the draft not touched", [await daily(0), calls, advancing()], [HELD, [], [false]]);
    globalThis.fetch = real;
    is("both go on the next day", [await daily(1), advancing()], [FREE, [true]]);
  }

  part("Was RED (GPT-6.1 Terra): the plan ends again while a draft waits: it is left to the new hold, never let go in the new closing");
  {
    const { store, folder, daily, kept, run } = await setup();
    refusals.set(DRAFT, ["refused", "refused"]);
    await daily(0);
    const ended = Number(ENDED_AT) + 10 * DAY;
    await setSubscription(EMAIL, { customerId: "cus_closingdraftback1", subscriptionId: "sub_closingdraftback1", active: false, tier: "creator", cycle: "month", trialEnds: 0 });
    is("control: the plan has ended", standingOf((await storeForEmail(EMAIL))!, (NOW + DAY) / 1000), "ended");
    is("the draft is not touched, and nothing is asked of its member", [await daily(1), advancing(), calls], [FREE, [false], []]);
    await redis.pipeline([["DEL", workKey(folder)], ["HSET", workKey(folder), "calls", 100]]);
    Object.assign(sub, { customer: { id: "cus_ClosingDraft01", email: "member@example.com" } });
    Object.assign(invoices.get(DRAFT)!, { subscription: SUB, customer: "cus_ClosingDraft01", metadata: { closing_draft: ENDED_AT } });
    is("held again, the draft written down", [(await holdCharges(store, ended, Date.now() + 60_000)).failed, await kept(), advancing()], [0, DRAFT, [false]]);
    is("and it goes on with the next release", [await run(), advancing()], [GONE, [true]]);
  }

  part("A member with no hold and no draft written down is left alone");
  {
    const { run, folder } = await setup();
    delete sub.metadata.store_hold;
    await redis.pipeline([["HDEL", workKey(folder), `d:${SUB}`]]);
    is("done, nothing asked", [await run(), calls], [{ ...GONE, released: 0 }, []]);
  }

  part("What is written down is not read, or the tries are not counted: the store stays held");
  {
    const { daily, folder } = await setup();
    refusals.set(DRAFT, ["refused", "refused"]);
    await daily(0);
    const pipeline = redis.pipeline.bind(redis);
    for (const [command, reply] of [["HGETALL", "OK"], ["HGETALL", [`d:${SUB}`, ""]], ["HINCRBY", "OK"]] as const) {
      redis.pipeline = (async (commands: (string | number)[][]) => (commands[0][0] === command && commands[0][1] === workKey(folder) ? [reply] : pipeline(commands))) as typeof redis.pipeline;
      is(`${command} answers ${JSON.stringify(reply)}`, [await daily(1), calls], [HELD, []]);
    }
    redis.pipeline = pipeline;
    is("the next run is done", [await daily(2), advancing()], [FREE, [true]]);
  }

  part("The time of the step is over (GPT-6.1 Terra): no call begins after it, and none is given more than is left");
  {
    const { store, kept } = await setup();
    let clock = NOW;
    Date.now = () => clock;
    const real = globalThis.fetch, timer = globalThis.setTimeout;
    const given: number[] = [];
    globalThis.setTimeout = ((work: () => void, ms?: number) => { given.push(ms ?? 0); return timer(work, ms); }) as typeof setTimeout;
    refusals.set(DRAFT, ["refused"]);
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const answer = await real(input, init);
      // The draft's write takes 3 of the 4 seconds, and its read the rest.
      if (String(input).includes(`/invoices/${DRAFT}`)) clock += init?.method === "POST" ? 3_000 : 2_000;
      return answer;
    }) as typeof fetch;
    is("the draft waits", [await releaseHolds(store, NOW + 4_000), await kept(), calls], [WAITS, DRAFT, [LET_GO, ON, READ]]);
    is("its write was given 4 seconds, its read 1", given.slice(-2), [4_000, 1_000]);
    // The write takes all of it: the draft is not read.
    sub.metadata.store_hold = ENDED_AT;
    clock = NOW;
    Date.now = () => clock;
    calls = [];
    refusals.set(DRAFT, ["refused"]);
    is("a write that takes it all: the read is not begun", [await releaseHolds(store, NOW + 3_000), calls], [WAITS, [LET_GO, ON]]);
    globalThis.fetch = real;
    globalThis.setTimeout = timer;
  }

  part("A draft is written down before it is kept, so no hold cut short loses one (read before review)");
  for (const how of ["the note", "the note's answer", "a count the note cannot give", "the second draft", "the pause"] as const) {
    const { store, folder, kept, run } = await setup([DRAFT, SECOND]);
    await redis.pipeline([["DEL", workKey(folder)], ["HSET", workKey(folder), "calls", 100]]);
    delete sub.metadata.store_hold;
    sub.pause_collection = null;
    Object.assign(sub, { customer: { id: "cus_ClosingDraft01", email: "member@example.com" } });
    for (const invoice of invoices.values()) Object.assign(invoice, { auto_advance: true, subscription: SUB, customer: "cus_ClosingDraft01" });
    const pipeline = redis.pipeline;
    if (how === "the note" || how === "the note's answer" || how === "a count the note cannot give") {
      redis.pipeline = (async (commands: (string | number)[][]) => {
        if (commands.some((c) => c[0] === "HSET" && c[2] === `d:${SUB}`)) {
          redis.pipeline = pipeline;
          if (how === "the note's answer") return commands.map(() => null);
          if (how === "a count the note cannot give") return commands.map(() => 2);
          throw new Error("the database did not answer");
        }
        return pipeline.call(redis, commands);
      }) as typeof redis.pipeline;
    }
    if (how === "the second draft") refusals.set(SECOND, ["outage"]);
    const real = globalThis.fetch;
    if (how === "the pause") {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        if (init?.method !== "POST" || !String(input).endsWith(`/subscriptions/${SUB}`)) return real(input, init);
        globalThis.fetch = real;
        throw new TypeError("fetch failed");
      }) as typeof fetch;
    }
    const until = Date.now() + 60_000;
    const first = await holdCharges(store, Number(ENDED_AT), until);
    redis.pipeline = pipeline;
    const stopped = [...invoices.values()].filter((i) => !i.auto_advance).map((i) => i.id);
    const noted = String((await kept()) ?? "").split(",");
    is(`${how} failed: every draft kept is written down`, [first.failed, stopped.every((id) => noted.includes(id))], [1, true]);
    is("tried again: held, both kept and both written down", [(await retryHolds(store, Number(ENDED_AT), until)).failed, advancing(), String(await kept()).split(",").sort()], [0, [false, false], [DRAFT, SECOND]]);
    is("and both go on when the store runs again", [(await run()).done, advancing()], [true, [true, true]]);
  }

  part("The hold itself failed after its draft was kept, and the plan runs again before it is tried again");
  {
    const { store, folder, daily } = await setup();
    await redis.pipeline([["DEL", workKey(folder)], ["HSET", workKey(folder), "calls", 100, "of", ENDED_AT]]);
    delete sub.metadata.store_hold;
    sub.pause_collection = null;
    Object.assign(sub, { customer: { id: "cus_ClosingDraft01", email: "member@example.com" } });
    Object.assign(invoices.get(DRAFT)!, { auto_advance: true, subscription: SUB, customer: "cus_ClosingDraft01" });
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST" && String(input).endsWith(`/subscriptions/${SUB}`)) throw new TypeError("fetch failed");
      return real(input, init);
    }) as typeof fetch;
    is("the draft is kept, the member not held", [(await holdCharges(store, Number(ENDED_AT), Date.now() + 60_000)).failed, advancing(), sub.metadata.store_hold], [1, [false], undefined]);
    globalThis.fetch = real;
    is("the draft goes on, and the store is let go", [await daily(1), advancing(), calls.slice(-2)], [FREE, [true], [ASKED, ON]]);
  }

  part("The calls a hold takes count what each draft still costs");
  {
    const spent = async (draft: Partial<Invoice> | null) => {
      const { store, folder } = await setup(draft ? [DRAFT] : []);
      await redis.pipeline([["DEL", workKey(folder)], ["HSET", workKey(folder), "calls", 100]]);
      delete sub.metadata.store_hold;
      sub.pause_collection = null;
      Object.assign(sub, { customer: { id: "cus_ClosingDraft01", email: "member@example.com" } });
      if (draft) Object.assign(invoices.get(DRAFT)!, { ...draft, subscription: SUB, customer: "cus_ClosingDraft01" });
      await holdCharges(store, Number(ENDED_AT), Date.now() + 60_000);
      return 100 - Number((await redis.pipeline([["HGET", workKey(folder), "calls"]]))[0]);
    };
    const none = await spent(null);
    is("one to keep and let go: two; one an earlier closing kept: its letting go; one its creator keeps: none; one marked before that goes on by itself: two, as any", [(await spent({ auto_advance: true })) - none, (await spent({ metadata: { closing_draft: "1" } })) - none, (await spent({})) - none, (await spent({ auto_advance: true, metadata: { closing_draft: "1" } })) - none], [2, 1, 0, 2]);
  }

  part("A draft its creator keeps is never let go by a closing");
  {
    const { store, folder, kept, run } = await setup([DRAFT, SECOND]);
    await redis.pipeline([["DEL", workKey(folder)], ["HSET", workKey(folder), "calls", 100]]);
    delete sub.metadata.store_hold;
    sub.pause_collection = null;
    Object.assign(sub, { customer: { id: "cus_ClosingDraft01", email: "member@example.com" } });
    for (const invoice of invoices.values()) Object.assign(invoice, { auto_advance: invoice.id === SECOND, subscription: SUB, customer: "cus_ClosingDraft01" });
    is("only the other is written down", [(await holdCharges(store, Number(ENDED_AT), Date.now() + 60_000)).failed, await kept()], [0, SECOND]);
    is("and only it goes on", [(await run()).done, advancing()], [true, [false, true]]);
  }

  Date.now = realNow;
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
