/**
 * A store that runs again lets its held members go (lib/closing-holds.ts, releaseHolds), and the drafts their hold
 * kept go on as they were (#4394, Codex G). The subscription is let go first, so when the draft then failed, the next
 * run found no hold of ours on Stripe, passed the member over, answered done, and the record of the draft was deleted:
 * the invoice stayed a draft for good and was never collected. Each draft is now in a line of its own before its member
 * is let go, and tried every day until it goes on (draftsBack). The store waits for none: it is free as soon as its
 * members are (read before review: waiting, it could neither move to another sign-in address nor be deleted).
 *
 * Checked against a stand-in for Stripe; nothing real is reached.
 */
import { readFileSync } from "node:fs";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { claimHandle, moveAccount, setStripeAccount, setSubscription, storeFolder, storeForEmail, storeRef } from "@/lib/store";
import { DRAFTS_LINE, DRAFTS_PER_RUN, DRAFT_TRY_DAYS, HELD_INDEX, draftsBack, holdCharges, releaseHolds, releaseRestarted, retryHolds, workKey } from "@/lib/closing-holds";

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
    invoice.auto_advance = body.get("auto_advance") === "true";
    invoice.metadata = body.get("metadata[closing_draft]") ? { closing_draft: body.get("metadata[closing_draft]")! } : {};
    if (how === "lost") throw new TypeError("the answer was lost");
    return json(invoice);
  }
  return json({ error: { message: `no stand-in for ${method} ${path}` } }, 404);
}) as typeof fetch;

async function setup(drafts: string[] = [DRAFT]) {
  redis.clear();
  calls = [];
  keys = [];
  readAs = undefined;
  subAs = undefined;
  Date.now = () => NOW;
  later = [];
  refusals = new Map();
  sub = { id: SUB, status: "active", metadata: { store: HANDLE, store_hold: ENDED_AT }, pause_collection: { behavior: "void" }, customer: { email: "member@example.com" } };
  invoices = new Map(drafts.map((id) => [id, { id, object: "invoice", status: "draft", auto_advance: false }]));
  await claimHandle(EMAIL, HANDLE, "Closing draft back", "");
  await setStripeAccount(EMAIL, "acct_1ClosingDraftBk", true);
  const store = (await storeForEmail(EMAIL))!;
  const folder = await storeFolder(storeRef(store));
  await redis.pipeline([["HSET", workKey(folder), "calls", 100, `d:${SUB}`, drafts.join(",")]]);
  const kept = async () => (await redis.pipeline([["HGET", workKey(folder), `d:${SUB}`]]))[0];
  const run = () => releaseHolds(store, Date.now() + 60_000);
  /** The drafts still in their line, and what the try of `day` days later did. */
  const lined = async () => ((await redis.pipeline([["ZRANGE", DRAFTS_LINE, 0, -1]]))[0] as string[]).map((member) => member.split("|").at(-1));
  const again = async (day: number) => {
    Date.now = () => NOW + day * DAY;
    calls = [];
    return draftsBack(Date.now() + 60_000);
  };
  return { store, folder, kept, run, lined, again };
}
const advancing = () => [...invoices.values()].map((i) => i.auto_advance);

async function main() {
  console.error = () => {};

  const GONE = { done: true, released: 1, failed: 0 };
  const LET_GO = `POST /subscriptions/${SUB}`;
  const ON = `POST /invoices/${DRAFT}`;
  const ASKED = `GET /subscriptions/${SUB}`;

  part("Control: the member is let go and its draft goes on, in one run");
  {
    const { run, lined, again } = await setup();
    is("done", await run(), GONE);
    is("the draft goes on, and nothing of it is left to try", [advancing(), await lined()], [[true], []]);
    is("the subscription first, then the draft", calls, [LET_GO, ON]);
    is("the draft's write has a key of its own for this closing", keys, [`closing-draft-back:${DRAFT}:${ENDED_AT}`]);
    is("the next day asks Stripe for nothing", [await again(1), calls], [{ on: 0, left: 0 }, []]);
  }

  for (const how of ["refused", "outage", "lost"] as const) {
    part(`Was RED: the draft's write fails after the member was let go (${how})`);
    const { run, lined, again } = await setup();
    refusals.set(DRAFT, [how]);
    is("the store is done, its member let go", [await run(), sub.metadata.store_hold], [GONE, undefined]);
    is("the draft is in its line", await lined(), [DRAFT]);
    is("the draft is read only when Stripe refused it, not when no answer came", calls.filter((c) => c === `GET /invoices/${DRAFT}`).length, how === "refused" ? 1 : 0);
    is("not tried again the same day", [await again(0.8), calls], [{ on: 0, left: 0 }, []]);
    is("the next daily run, a little early, makes it go on", [await again(1 - 1 / 24), advancing(), await lined()], [{ on: 1, left: 0 }, [true], []]);
    is("it asks for the member, then writes the draft alone", calls, [ASKED, ON]);
    is("with no key, so Stripe never answers with the first run's result", keys.at(-1), null);
  }

  part("A draft Stripe refuses every day: tried once a day, then left a draft");
  {
    const { run, lined, again } = await setup();
    refusals.set(DRAFT, Array.from({ length: 200 }, () => "refused" as const));
    await run();
    const last = DRAFT_TRY_DAYS - 10;
    const left: number[] = [];
    for (let day = 1; day <= last; day += 1) left.push((await again(day)).left);
    is("still in its line on every day of them", [left.length, left.every((n) => n === 1), await lined()], [last, true, [DRAFT]]);
    is("three calls a day", calls, [ASKED, ON, `GET /invoices/${DRAFT}`]);
    is("past them it is let be", [(await again(last + 1)).left, await lined(), advancing()], [0, [], [false]]);
  }

  part("Was RED (read before review): a store waits for no draft; it leaves the line of held stores and may move");
  {
    const { store, folder, lined, again } = await setup();
    later = ["sub_ClosingMember02", "sub_ClosingMember03"].map((id) => ({ ...sub, id, metadata: { ...sub.metadata }, pause_collection: { behavior: "void" } }));
    refusals.set(DRAFT, ["refused"]);
    const told: string[] = [];
    await redis.pipeline([["ZADD", HELD_INDEX, Number(ENDED_AT), storeRef(store)]]);
    await setSubscription(EMAIL, { customerId: "cus_closingdraftback1", subscriptionId: "sub_closingdraftback1", active: true, tier: "creator", cycle: "month", trialEnds: 0 });
    const released = await releaseRestarted(Date.now() + 60_000, async (s) => told.push(s.handle) > 0);
    is("every member let go, the buyers told, the store released", [released.map((r) => r.state), later.map((s) => s.pause_collection), told], [["released"], [null, null], [HANDLE]]);
    is("nothing of its closing is left but the draft", [await redis.pipeline([["ZSCORE", HELD_INDEX, storeRef(store)], ["EXISTS", workKey(folder)]]), await lined()], [[null, 0], [DRAFT]]);
    const moved = await moveAccount(EMAIL, "closing-draft-moved@example.com");
    is("it moves to another sign-in address", moved.ok, true);
    is("and its draft goes on all the same", [await again(1), advancing()], [{ on: 1, left: 0 }, [true]]);
  }

  part("Two drafts, the second one failing");
  {
    const { run, lined, again } = await setup([DRAFT, SECOND]);
    refusals.set(SECOND, ["refused"]);
    is("only the second waits", [await run(), await lined()], [GONE, [SECOND]]);
    is("then both are on", [await again(1), advancing()], [{ on: 1, left: 0 }, [true, true]]);
  }

  part("A draft its creator deleted waits for nothing");
  {
    const { run, lined } = await setup();
    refusals.set(DRAFT, ["missing"]);
    is("done", [await run(), await lined()], [GONE, []]);
  }
  for (const status of ["open", "paid", "void", "uncollectible"]) {
    part(`An invoice already ${status} waits for nothing, whatever its write answers`);
    const { run, lined } = await setup();
    invoices.get(DRAFT)!.status = status;
    refusals.set(DRAFT, ["refused"]);
    is("done", [await run(), await lined()], [GONE, []]);
  }
  for (const [name, answer] of [["another invoice, paid", { id: SECOND, status: "paid" }], ["no id", { status: "paid" }], ["a status not known", { id: DRAFT, status: "settled" }], ["nothing", null]] as const) {
    part(`A refused draft whose read answers ${name} is still waiting`);
    const { run, lined } = await setup();
    refusals.set(DRAFT, ["refused"]);
    readAs = answer;
    is("it stays in its line", [await run(), await lined()], [GONE, [DRAFT]]);
  }

  for (const status of ["canceled", "incomplete_expired", "deleted"]) {
    part(`A member whose subscription ended (${status}) before the draft went on is never charged by it`);
    const { run, lined, again } = await setup();
    refusals.set(DRAFT, ["refused"]);
    await run();
    if (status === "deleted") subAs = { status: 404, body: { error: { code: "resource_missing", message: "No such subscription" } } };
    else sub.status = status;
    is("the draft is left as it is, nothing written and nothing left to try", [await again(1), advancing(), calls, await lined()], [{ on: 0, left: 0 }, [false], [ASKED], []]);
  }
  for (const [what, answer] of [["another subscription", { status: 200, body: { id: "sub_SomebodyElse1", status: "active", metadata: {} } }], ["a refusal", { status: 403, body: { error: { message: "no access" } } }]] as const) {
    part(`The member's subscription read as ${what}: the draft waits`);
    const { run, lined, again } = await setup();
    refusals.set(DRAFT, ["refused"]);
    await run();
    subAs = answer;
    is("nothing written", [await again(1), calls, await lined()], [{ on: 0, left: 1 }, [ASKED], [DRAFT]]);
    subAs = undefined;
    is("and it goes on the day it reads", [await again(2), advancing()], [{ on: 1, left: 0 }, [true]]);
  }

  part("The member's release fails: it stays held, and so does its draft, until it is let go");
  {
    const { run, lined, again } = await setup();
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
      init?.method === "POST" && String(input).endsWith(`/subscriptions/${SUB}`) ? new Response(JSON.stringify({ error: { message: "Synthetic refusal" } }), { status: 400 }) : real(input, init)) as typeof fetch;
    is("not done", await run(), { done: false, released: 0, failed: 1 });
    globalThis.fetch = real;
    is("the draft of a member held is not let go", [await again(1), calls, advancing()], [{ on: 0, left: 1 }, [ASKED], [false]]);
    is("both go on with the next release, once each", [await run(), advancing(), await lined()], [GONE, [true], []]);
  }

  part("Read before review: one member's release fails, day after day; the draft of another, whose own hold had failed, waits for nobody");
  {
    const OTHER = "sub_ClosingDraftOther01", THEIRS = "in_ClosingDraftOther01";
    const { folder, run, lined, again, kept } = await setup();
    invoices.set(THEIRS, { id: THEIRS, object: "invoice", status: "draft", auto_advance: false });
    await redis.pipeline([["HSET", workKey(folder), "of", ENDED_AT, `d:${OTHER}`, THEIRS]]);
    const real = globalThis.fetch;
    let refusing = true;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (refusing && init?.method === "POST" && String(input).endsWith(`/subscriptions/${SUB}`)) return Response.json({ error: { message: "Synthetic refusal" } }, { status: 400 });
      return String(input).endsWith(`/subscriptions/${OTHER}`) ? Response.json({ ...sub, id: OTHER, metadata: {}, pause_collection: null }) : real(input, init);
    }) as typeof fetch;
    is("not done, both drafts in the line", [await run(), (await lined()).sort()], [{ done: false, released: 0, failed: 1 }, [DRAFT, THEIRS].sort()]);
    is("the held one's stays written down, the other's does not", [await kept(), await redis.pipeline([["HEXISTS", workKey(folder), `d:${OTHER}`]])], [DRAFT, [0]]);
    // The release is tried again each day, just before the drafts: it must not push their day on.
    Date.now = () => NOW + 0.8 * DAY;
    await run();
    is("the next day it goes on, and the held one's waits", [await again(1), invoices.get(THEIRS)!.auto_advance, invoices.get(DRAFT)!.auto_advance, await lined()], [{ on: 1, left: 1 }, true, false, [DRAFT]]);
    await run();
    is("a release tried again brings no settled draft back", await lined(), [DRAFT]);
    refusing = false;
    is("the held one's goes on with its release", [await run(), invoices.get(DRAFT)!.auto_advance, await lined()], [GONE, true, []]);
    globalThis.fetch = real;
  }

  part("Read before review: the day the plan ended is not written down: its days are counted from now, never taken as over");
  {
    const { folder, run, lined, again } = await setup();
    sub.metadata = { store: HANDLE };
    sub.pause_collection = null;
    await redis.pipeline([["HSET", workKey(folder), "calls", 100]]);
    await run();
    is("in the line", await lined(), [DRAFT]);
    refusals.set(DRAFT, ["refused"]);
    is("refused the next day, it still waits", [await again(1), await lined()], [{ on: 0, left: 1 }, [DRAFT]]);
    is("and it goes on the day after", [await again(2), advancing()], [{ on: 1, left: 0 }, [true]]);
  }

  part("The plan ends again while a draft waits: the new hold keeps it, and the next release lets it go");
  {
    const { store, folder, run, kept, lined } = await setup();
    refusals.set(DRAFT, ["refused"]);
    await run();
    await redis.pipeline([["DEL", workKey(folder)], ["HSET", workKey(folder), "calls", 100]]);
    Object.assign(sub, { customer: { id: "cus_ClosingDraft01", email: "member@example.com" } });
    Object.assign(invoices.get(DRAFT)!, { subscription: SUB, customer: "cus_ClosingDraft01", metadata: { closing_draft: ENDED_AT } });
    const ended = Number(ENDED_AT) + 9 * DAY;
    is("held again, the draft written down", [(await holdCharges(store, ended, Date.now() + 60_000)).failed, await kept()], [0, DRAFT]);
    is("and it goes on", [await run(), advancing(), (await lined()).length], [GONE, [true], 1]);
  }

  part("At most DRAFTS_PER_RUN a run, the longest due first");
  {
    const { again } = await setup();
    delete sub.metadata.store_hold;
    const many = Array.from({ length: DRAFTS_PER_RUN + 1 }, (_, i) => [NOW + i, `acct_1ClosingDraftBk|${SUB}|${ENDED_AT}|in_ClosingMany${1000 + i}`]);
    await redis.pipeline([["ZADD", DRAFTS_LINE, ...many.flat()]]);
    is("the last one waits for the next run", [(await again(1)).on, (await redis.pipeline([["ZRANGE", DRAFTS_LINE, 0, -1]]))[0]], [DRAFTS_PER_RUN, [many.at(-1)![1]]]);
  }

  part("A member with no hold is left alone");
  {
    const { run } = await setup();
    delete sub.metadata.store_hold;
    is("done, nothing written", [await run(), calls], [{ done: true, released: 0, failed: 0 }, []]);
  }

  part("The drafts' line not written, or not read: nothing is let go on it");
  {
    const { run, again } = await setup();
    const pipeline = redis.pipeline.bind(redis);
    redis.pipeline = (async (commands: (string | number)[][]) => (commands[0][0] === "ZADD" && commands[0][1] === DRAFTS_LINE ? ["OK"] : pipeline(commands))) as typeof redis.pipeline;
    is("the member stays held", [await run(), calls], [{ done: false, released: 0, failed: 1 }, []]);
    redis.pipeline = (async (commands: (string | number)[][]) => (commands[0][0] === "ZRANGEBYSCORE" ? ["OK"] : pipeline(commands))) as typeof redis.pipeline;
    is("the daily try stops", await again(1).then(() => "went on", () => "stopped"), "stopped");
    redis.pipeline = pipeline;
    is("the next run is done", [await run(), advancing()], [GONE, [true]]);
  }

  part("A draft is written down before it is kept, so no hold cut short loses one (read before review)");
  for (const how of ["the note", "the note's answer", "the second draft", "the pause"] as const) {
    const { store, folder, kept, run } = await setup([DRAFT, SECOND]);
    await redis.pipeline([["DEL", workKey(folder)], ["HSET", workKey(folder), "calls", 100]]);
    delete sub.metadata.store_hold;
    sub.pause_collection = null;
    Object.assign(sub, { customer: { id: "cus_ClosingDraft01", email: "member@example.com" } });
    for (const invoice of invoices.values()) Object.assign(invoice, { auto_advance: true, subscription: SUB, customer: "cus_ClosingDraft01" });
    const pipeline = redis.pipeline;
    if (how === "the note" || how === "the note's answer") {
      redis.pipeline = (async (commands: (string | number)[][]) => {
        if (commands.some((c) => c[0] === "HSET" && c[2] === `d:${SUB}`)) {
          redis.pipeline = pipeline;
          if (how === "the note's answer") return commands.map(() => null);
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

  part("Read before review: the hold itself failed after its draft was kept, and the plan runs again before it is tried again");
  {
    const { store, folder, lined, again } = await setup();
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
    await setSubscription(EMAIL, { customerId: "cus_closingdraftback1", subscriptionId: "sub_closingdraftback1", active: true, tier: "creator", cycle: "month", trialEnds: 0 });
    const pipeline = redis.pipeline;
    redis.pipeline = (async (commands: Parameters<typeof pipeline>[0]) => {
      const replies = await pipeline(commands);
      return commands[0][0] === "ZADD" && commands[0][1] === DRAFTS_LINE ? [null] : replies;
    }) as typeof pipeline;
    const unsaid = await releaseRestarted(Date.now() + 60_000, async () => true).catch(() => []);
    redis.pipeline = pipeline;
    is("a write that does not answer keeps the store in its line, with what is written of its drafts", [unsaid.map((r) => r.state), await redis.pipeline([["EXISTS", workKey(folder)]])], [["held"], [1]]);
    is("the store is released, its draft in the line", [(await releaseRestarted(Date.now() + 60_000, async () => true)).map((r) => r.state), await redis.pipeline([["EXISTS", workKey(folder)]]), await lined()], [["released"], [0], [DRAFT]]);
    is("and the draft goes on the next day", [await again(1), advancing(), await lined()], [{ on: 1, left: 0 }, [true], []]);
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
    is("one to keep and let go: two; one an earlier closing kept: its letting go; one its creator keeps: none", [(await spent({ auto_advance: true })) - none, (await spent({ metadata: { closing_draft: "1" } })) - none, (await spent({})) - none], [2, 1, 0]);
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

  part("The daily job tries them");
  is("draftsBack in the closing job", readFileSync("app/api/cron/closing/route.ts", "utf8").includes("await draftsBack(start + 16_000)"), true);

  Date.now = realNow;
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
