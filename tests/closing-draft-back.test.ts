/**
 * A store that runs again lets its held members go (lib/closing-holds.ts, releaseHolds), and the drafts their hold
 * kept go on as they were (#4394, Codex G). The subscription is let go first, so when the draft then failed, the next
 * run found no hold of ours on Stripe, passed the member over, answered done, and the record of the draft was deleted:
 * the invoice stayed a draft for good and was never collected. A member whose draft still waits is now found by that
 * record, and the store is done only once the draft went on, or waits for nothing any more.
 *
 * Checked against a stand-in for Stripe; nothing real is reached.
 */
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { claimHandle, setStripeAccount, setSubscription, storeFolder, storeForEmail, storeRef } from "@/lib/store";
import { HELD_INDEX, holdCharges, releaseHolds, releaseRestarted, retryHolds, workKey } from "@/lib/closing-holds";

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
/** Whether the last run let every member go, its draft gone on or not. */
let freed: boolean | undefined;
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
  if (method === "GET" && path === `/subscriptions/${SUB}`) return json(sub);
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
  const run = async () => {
    const { free, ...rest } = await releaseHolds(store, Date.now() + 60_000);
    freed = free;
    return rest;
  };
  return { store, folder, kept, run };
}
const advancing = () => [...invoices.values()].map((i) => i.auto_advance);

async function main() {
  console.error = () => {};

  part("Control: the member is let go and its draft goes on, in one run");
  {
    const { run, kept } = await setup();
    is("done", await run(), { done: true, released: 1, failed: 0 });
    is("the draft goes on, and its record is gone", [advancing(), await kept()], [[true], null]);
    is("the subscription first, then the draft", calls, [`POST /subscriptions/${SUB}`, `POST /invoices/${DRAFT}`]);
    is("the draft's write has a key of its own for this closing", keys, [`closing-draft-back:${DRAFT}:${ENDED_AT}`]);
  }

  for (const how of ["refused", "outage", "lost"] as const) {
    part(`Was RED: the draft's write fails after the member was let go (${how})`);
    const { run, kept } = await setup();
    refusals.set(DRAFT, [how]);
    is("the first run is not done", await run(), { done: false, released: 0, failed: 1 });
    is("the member is let go, and the draft's record is kept", [sub.metadata.store_hold, await kept()], [undefined, DRAFT]);
    is("the draft is read only when Stripe refused it, not when no answer came", calls.filter((c) => c === `GET /invoices/${DRAFT}`).length, how === "refused" ? 1 : 0);
    calls = [];
    is("the next run is done only after the draft went on", [await run(), advancing()], [{ done: true, released: 0, failed: 0 }, [true]]);
    is("it writes the draft alone, never the member's subscription again", calls, [`POST /invoices/${DRAFT}`]);
    is("with no key, so Stripe never answers with the first run's result", keys.at(-1), null);
    is("and the draft's record is gone", await kept(), null);
  }

  part("A draft that keeps failing keeps the store from being done, day after day");
  {
    const { run, kept } = await setup();
    refusals.set(DRAFT, ["refused", "refused", "refused"]);
    for (let day = 1; day <= 3; day += 1) is(`day ${day}: not done, the record kept`, [(await run()).done, await kept()], [false, DRAFT]);
    is("the day it works: done", [(await run()).done, advancing()], [true, [true]]);
  }

  part("A draft Stripe refuses every day holds nobody else: the next pages' members are let go and the buyers told");
  {
    const { store, run, kept, folder } = await setup();
    later = ["sub_ClosingMember02", "sub_ClosingMember03"].map((id) => ({ ...sub, id, metadata: { ...sub.metadata }, pause_collection: { behavior: "void" } }));
    refusals.set(DRAFT, ["refused", "refused", "refused", "refused"]);
    is("the first day: not done, and every member let go", [await run(), freed, later.map((s) => s.pause_collection)], [{ done: false, released: 2, failed: 1 }, true, [null, null]]);
    is("the draft is still to go on", [await kept(), advancing()], [DRAFT, [false]]);
    is("the second day tries it again, from the first page, and passes it again", [await run(), freed, await kept()], [{ done: false, released: 0, failed: 1 }, true, DRAFT]);
    const told: string[] = [];
    await redis.pipeline([["ZADD", HELD_INDEX, Number(ENDED_AT), storeRef(store)]]);
    await setSubscription(EMAIL, { customerId: "cus_closingdraftback1", subscriptionId: "sub_closingdraftback1", active: true, tier: "creator", cycle: "month", trialEnds: 0 });
    const walk = () => releaseRestarted(Date.now() + 60_000, async (s) => told.push(s.handle) > 0);
    is("the buyers are told, and the store stays in the line for its draft", [(await walk()).map((r) => r.state), told, await kept()], [["held"], [HANDLE], DRAFT]);
    refusals.clear();
    is("the day it goes on, the store leaves the line", [(await walk()).map((r) => r.state), advancing(), (await redis.pipeline([["ZSCORE", HELD_INDEX, storeRef(store)], ["EXISTS", workKey(folder)]]))], [["released"], [true], [null, 0]]);
  }

  part("A walk that takes two days does not forget the draft it passed on the first");
  {
    const { store, run, kept, folder } = await setup([DRAFT]);
    invoices.set(SECOND, { id: SECOND, object: "invoice", status: "draft", auto_advance: false });
    const member = { ...sub, id: "sub_ClosingMember02", metadata: { ...sub.metadata }, pause_collection: { behavior: "void" } };
    later = [member];
    refusals.set(DRAFT, ["refused"]);
    // The second page's member is refused on the first day, so the walk stops there.
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (init?.method === "POST" && url.pathname.endsWith(member.id)) return new Response(JSON.stringify({ error: { type: "invalid_request_error", message: "Synthetic refusal" } }), { status: 400 });
      return real(input, init);
    }) as typeof fetch;
    is("the first day stops at the second page", [await run(), freed, member.pause_collection], [{ done: false, released: 0, failed: 2 }, false, { behavior: "void" }]);
    const told: string[] = [];
    await redis.pipeline([["ZADD", HELD_INDEX, Number(ENDED_AT), storeRef(store)]]);
    await setSubscription(EMAIL, { customerId: "cus_closingdraftback1", subscriptionId: "sub_closingdraftback1", active: true, tier: "creator", cycle: "month", trialEnds: 0 });
    is("and tells no buyer that the store goes on, with a member still held", [(await releaseRestarted(Date.now() + 60_000, async (s) => told.push(s.handle) > 0)).map((r) => r.state), told], [["held"], []]);
    globalThis.fetch = real;
    await redis.pipeline([["HSET", workKey(folder), `d:${member.id}`, SECOND]]);
    refusals.set(SECOND, ["refused"]);
    is("the second day ends the walk with a draft refused there too, and is not done", [await run(), freed, member.pause_collection, await kept()], [{ done: false, released: 0, failed: 1 }, true, null, DRAFT]);
    is("the third day both drafts go on: done", [await run(), advancing(), await kept()], [{ done: true, released: 0, failed: 0 }, [true, true], null]);
    is("and nothing is left written down", await redis.pipeline([["HGET", workKey(folder), "dw"]]), [null]);
  }

  part("Two drafts, the second one failing");
  {
    const { run, kept } = await setup([DRAFT, SECOND]);
    refusals.set(SECOND, ["refused"]);
    is("not done", (await run()).done, false);
    is("then done, both on", [(await run()).done, advancing(), await kept()], [true, [true, true], null]);
  }

  part("A draft its creator deleted waits for nothing");
  {
    const { run, kept } = await setup();
    refusals.set(DRAFT, ["missing"]);
    is("done", [await run(), await kept()], [{ done: true, released: 1, failed: 0 }, null]);
  }
  for (const status of ["open", "paid", "void", "uncollectible"]) {
    part(`An invoice already ${status} waits for nothing, whatever its write answers`);
    const { run, kept } = await setup();
    invoices.get(DRAFT)!.status = status;
    refusals.set(DRAFT, ["refused"]);
    is("done", [(await run()).done, await kept()], [true, null]);
  }
  for (const [name, answer] of [["another invoice, paid", { id: SECOND, status: "paid" }], ["no id", { status: "paid" }], ["a status not known", { id: DRAFT, status: "settled" }], ["nothing", null]] as const) {
    part(`A refused draft whose read answers ${name} is still waiting`);
    const { run, kept } = await setup();
    refusals.set(DRAFT, ["refused"]);
    readAs = answer;
    is("not done, the record kept", [(await run()).done, await kept()], [false, DRAFT]);
  }

  for (const status of ["canceled", "incomplete_expired"]) {
    part(`A member whose subscription ended (${status}) before the draft went on is never charged by it`);
    const { run } = await setup();
    refusals.set(DRAFT, ["refused"]);
    is("control: not done on the first run", (await run()).done, false);
    sub.status = status;
    calls = [];
    is("done, with the draft left as it is and nothing written", [(await run()).done, advancing(), calls], [true, [false], []]);
  }

  part("A member with no hold and no draft waiting is left alone");
  {
    const { run, folder } = await setup();
    delete sub.metadata.store_hold;
    await redis.pipeline([["HDEL", workKey(folder), `d:${SUB}`]]);
    const pipeline = redis.pipeline;
    const asked: string[] = [];
    redis.pipeline = (async (commands: (string | number)[][]) => {
      asked.push(...commands.map((command) => String(command[0])));
      return pipeline.call(redis, commands);
    }) as typeof redis.pipeline;
    is("done, nothing written", [await run(), calls], [{ done: true, released: 0, failed: 0 }, []]);
    redis.pipeline = pipeline;
    is("and its drafts not asked for", asked.filter((command) => command === "HGET").length, 1);
  }

  part("The list of waiting drafts not read: nothing is let go on it");
  {
    const { run } = await setup();
    const pipeline = redis.pipeline.bind(redis);
    redis.pipeline = (async (commands: (string | number)[][]) => (commands[0][0] === "HKEYS" ? ["OK"] : pipeline(commands))) as typeof redis.pipeline;
    is("the run stops", await run().then(() => "went on", () => "stopped"), "stopped");
    redis.pipeline = pipeline;
    is("nothing written to Stripe", calls, []);
  }
  for (const [what, command, refuse] of [["written down", "HSET", true], ["taken back", "HDEL", false]] as const) {
    part(`That a draft waits, ${what} with an answer not known: the walk stops, and is not said done`);
    const { run } = await setup();
    if (refuse) refusals.set(DRAFT, ["refused"]);
    const pipeline = redis.pipeline;
    redis.pipeline = (async (commands: (string | number)[][]) => (commands[0][0] === command && commands[0][2] === "dw" ? ["OK"] : pipeline.call(redis, commands))) as typeof redis.pipeline;
    is("stopped", await run().then(() => "went on", () => "stopped"), "stopped");
    redis.pipeline = pipeline;
    is("the next run is done", (await run()).done, true);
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
    is("and both go on when the store runs again", [(await run()).done, advancing(), await kept()], [true, [true, true], null]);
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

  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
