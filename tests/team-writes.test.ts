/**
 * Somebody taken off a store's team, or given a smaller role, changes nothing of it once the owner is told so (#3985).
 * The real product and team routes over the in-memory Redis. Synthetic data only.
 */
import { NextRequest } from "next/server";
import { POST as productPost } from "@/app/api/store/product/route";
import { POST as phonePost } from "@/app/api/store/phone/route";
import { POST as teamPost } from "@/app/api/store/team/route";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { readListingsExact } from "@/lib/catalog";
import { PLAN_PRICES } from "@/lib/plan";
import { claimHandle, ensureStatsId, ensureStoreId, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { withinLimit } from "@/lib/request-guard";
import { studioAccess } from "@/lib/studio-route";
import { putMember, readLog, readTeam } from "@/lib/team";
import type { TeamRole } from "@/lib/team-roles";
import { TEAM_WAITS_PER_DAY, TEAM_WRITE_COMMANDS, TEAM_WRITE_SECONDS, WRITES_ENDED_WAITS, holdWrite, writesEnded } from "@/lib/team-writes";
import { STORE_ALLOWANCES } from "@/lib/store-allowance-rules";
import { afterTasks } from "./next-server-after-world";
import { store as redis } from "./redis-stub";
import { COMMAND, teamWriteUsd } from "./plan-cost-registry";
import { done, is, part } from "./check";

const OWNER = "owner@example.test";
const EDITOR = "editor@example.test";
const SITE = "https://marktmorgen.com";
type Batch = (string | number)[][];
const pipe = redis.pipeline.bind(redis);
let store: Store;
let boss = "";
let helper = "";

async function world(role: TeamRole = "editor"): Promise<void> {
  redis.clear();
  afterTasks.length = 0;
  await claimHandle(OWNER, "kiln", "Kiln", "");
  await ensureStoreId(OWNER);
  store = (await storeForEmail(OWNER))!;
  await putMember(store, EDITOR, role);
  boss = await openSession(OWNER);
  helper = await openSession(EDITOR);
}
async function send(post: (request: NextRequest) => Promise<Response>, path: string, session: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await post(new NextRequest(`${SITE}${path}?store=${store.sid}`, {
    method: "POST",
    headers: { origin: SITE, host: "marktmorgen.com", "Content-Type": "application/json", cookie: `${SESSION_COOKIE}=${session}` },
    body: JSON.stringify(body),
  }));
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}
const add = (session = helper) => send(productPost, "/api/store/product", session, { action: "add", title: "Glaze guide", price: "24", url: "https://example.com/guide" });
const team = (body: unknown) => send(teamPost, "/api/store/team", boss, body);
const products = async () => (await readListingsExact((await storeForEmail(OWNER))!)).length;
const notes = () => redis.keys().filter((key) => key.startsWith("nl:team:writes:"));
const answered = async () => { for (const task of afterTasks.splice(0)) await (task as () => Promise<unknown>)(); };
/** Runs `act` just before the first batch `when` picks. */
function before(when: (batch: Batch) => boolean, act: () => Promise<unknown>): () => boolean {
  let met = false;
  redis.pipeline = (async (batch: Batch) => {
    if (!met && when(batch)) {
      met = true;
      await act();
    }
    return pipe(batch);
  }) as typeof redis.pipeline;
  return () => {
    redis.pipeline = pipe as typeof redis.pipeline;
    return met;
  };
}
const noting = (batch: Batch) => batch.some((c) => c[0] === "ZADD" && String(c[1]).startsWith("nl:team:writes:"));
/** The waits between looks take no time here; what happens in one is `meanwhile`. */
const realTimeout = globalThis.setTimeout;
let waited: number[] = [];
function noWaits(meanwhile: () => Promise<unknown> = async () => undefined): void {
  waited = [];
  globalThis.setTimeout = ((run: () => void, ms = 0) => {
    if (!WRITES_ENDED_WAITS.includes(ms)) return realTimeout(run, ms);
    waited.push(ms);
    return realTimeout(() => void meanwhile().then(run), 0);
  }) as typeof setTimeout;
}

async function main(): Promise<void> {
  part("a teammate's write, let in and then taken off the team");
  await world();
  noWaits();
  is("control: an editor adds a product", [(await add()).status, await products()], [200, 1]);
  await answered();
  is("and nothing stays noted once it answered", notes(), []);

  await world();
  let removed: unknown;
  let restore = before(noting, async () => { removed = (await team({ action: "remove", email: EDITOR })).body; });
  const late = await add();
  is("taken off just before it writes: refused, and nothing is written", [restore(), removed, late.status, late.body.error, await products()], [true, { ok: true }, 409, "store_gone", 0]);
  await answered();
  is("with nothing left noted", notes(), []);

  await world();
  restore = before(noting, () => team({ action: "role", email: EDITOR, role: "support" }));
  const smaller = await add();
  is("given a role that may not do it: refused too", [restore(), smaller.status, smaller.body.error, await products()], [true, 403, "role", 0]);
  await world("support");
  restore = before(noting, () => team({ action: "role", email: EDITOR, role: "editor" }));
  is("control: a role that may not is refused before anything is noted", [(await add()).body.error, restore(), notes()], ["role", false, []]);
  // A device added for its own person is a write too: it would go on being told of the store's sales.
  await world();
  const phone = () => send(phonePost, "/api/store/phone", helper, { action: "add" });
  is("control: a request anyone on the team may send goes on to its own answer", (await phone()).body.error === "store_gone", false);
  restore = before(noting, () => team({ action: "remove", email: EDITOR }));
  is("taken off just before one of those: refused too", [(await phone()).body.error, restore()], ["store_gone", true]);
  await world();
  const own = redis.pipeline;
  let noted = false;
  redis.pipeline = (async (batch: Batch) => { noted ||= noting(batch); return own.call(redis, batch); }) as typeof redis.pipeline;
  const leaving = await send(teamPost, "/api/store/team", helper, { action: "leave" });
  redis.pipeline = own;
  is("leaving the team notes nothing, and waits for nobody", [leaving.body.ok, noted, (await readTeam(store.sid)).members.length], [true, false, 0]);
  await world("admin");
  restore = before(noting, () => team({ action: "role", email: EDITOR, role: "editor" }));
  is("another role that may do it goes on", [(await add()).status, restore(), await products()], [200, true, 1]);

  part("the owner's answer waits for a write already past that look");
  await world();
  await holdWrite(store, EDITOR, "editor");
  noWaits(async () => { if (waited.length === 2) await answered(); });
  is("told once it ended", [(await team({ action: "remove", email: EDITOR })).body, waited.length], [{ ok: true }, 2]);
  await world();
  await holdWrite(store, EDITOR, "editor");
  noWaits();
  is("one that does not end in time: they are off, and the answer says something may still finish", [(await team({ action: "remove", email: EDITOR })).body, waited, (await readTeam(store.sid)).members.length], [{ ok: true, writing: true }, [...WRITES_ENDED_WAITS], 0]);
  is("pressed again, it still says so", (await team({ action: "remove", email: EDITOR })).body, { ok: true, already: true, writing: true });
  redis.advance((TEAM_WRITE_SECONDS + 1) * 1000);
  is("one that was cut off runs out by itself", [(await team({ action: "remove", email: EDITOR })).body, notes()], [{ ok: true, already: true }, []]);
  await world();
  await holdWrite(store, EDITOR, "editor");
  is("a role changed waits as well", (await team({ action: "role", email: EDITOR, role: "support" })).body, { ok: true, writing: true });
  is("pressed again while it may still finish: said again, not that they already have the role", (await team({ action: "role", email: EDITOR, role: "support" })).body, { ok: true, writing: true });
  await answered();
  is("and that they already have it once nothing is left", (await team({ action: "role", email: EDITOR, role: "support" })).body.error, "same");

  part("a device they were adding when they were taken off");
  await world();
  const statsId = (await ensureStatsId(OWNER))!.statsId!;
  const saved = `nl:phone:cfg:${statsId}`;
  const adding = async () => {
    const device = (id: string, who: string) => ({ id, endpoint: `https://fcm.googleapis.com/fcm/send/${id}`, p256dh: "k", auth: "k", kid: "", label: "Phone", events: ["sale"], lv: 1, addedAt: 1, who });
    redis.run(["SET", saved, JSON.stringify({ handle: "kiln", devices: [device("pd_1111111111111111", EDITOR), device("pd_2222222222222222", "other@example.test")] })]);
  };
  const devices = () => (JSON.parse(redis.run(["GET", saved]) as string) as { devices: { who: string }[] }).devices.map((d) => d.who);
  store = (await storeForEmail(OWNER))!;
  await holdWrite(store, EDITOR, "editor");
  noWaits(async () => { if (waited.length === 1) { await adding(); await answered(); } });
  is("forgotten once their request ended, and nobody else's", [(await team({ action: "remove", email: EDITOR })).body, waited.length, devices()], [{ ok: true }, 1, ["other@example.test"]]);
  await adding();
  is("and by the removal pressed again", [(await team({ action: "remove", email: EDITOR })).body, devices()], [{ ok: true, already: true }, ["other@example.test"]]);

  part("the waits of a day are counted");
  await world();
  for (let i = 0; i < TEAM_WAITS_PER_DAY; i += 1) await withinLimit("team-wait", store.sid, TEAM_WAITS_PER_DAY, 86_400);
  await holdWrite(store, EDITOR, "editor");
  noWaits();
  is("past them the answer comes at once, and still says that something may finish", [(await team({ action: "remove", email: EDITOR })).body, waited.length], [{ ok: true, writing: true }, 0]);
  await world();
  await team({ action: "remove", email: EDITOR });
  is("an answer with nothing to wait for counts none", redis.keys().some((key) => key.includes("team-wait")), false);

  await world();
  await putMember(store, "other@example.test", "editor");
  await holdWrite(store, "other@example.test", "editor");
  waited = [];
  is("somebody else's write holds nobody up", [(await team({ action: "remove", email: EDITOR })).body, waited.length > 0], [{ ok: true }, false]);
  await world();
  await putMember(store, "other@example.test", "editor");
  await holdWrite(store, EDITOR, "editor");
  redis.advance(200_000);
  const realNow = Date.now;
  Date.now = () => realNow() + 200_000;
  await holdWrite(store, "other@example.test", "editor");
  redis.advance(140_000);
  Date.now = () => realNow() + 340_000;
  is("one cut off runs out while somebody else's keeps the list there", [notes().length, (await team({ action: "remove", email: EDITOR })).body], [1, { ok: true }]);
  Date.now = realNow;
  is("no address is in the notes", JSON.stringify(redis.run(["ZRANGEBYSCORE", notes()[0], "-inf", "+inf"])).includes("other"), false);

  part("what does not read is never taken as yes");
  for (const [slot, value] of [[0, null], [0, 0], [1, "OK"], [1, 0], [2, "{cut"], [2, 7]] as const) {
    await world();
    redis.pipeline = (async (batch: Batch) => { const replies = await pipe(batch); return noting(batch) ? replies.map((reply, i) => (i === slot ? value : reply)) : replies; }) as typeof redis.pipeline;
    const refused = await holdWrite(store, EDITOR, "editor").then((role) => role, () => "threw");
    redis.pipeline = pipe as typeof redis.pipeline;
    is(`the note's reply ${slot} as ${JSON.stringify(value)}`, refused, "threw");
  }
  for (const answer of [async () => [], async () => ["x"], async () => [[1]], async () => { throw new Error("Redis request timed out"); }] as (() => Promise<unknown[]>)[]) {
    await world();
    redis.pipeline = answer as typeof redis.pipeline;
    const ended = await writesEnded(store, EDITOR);
    redis.pipeline = pipe as typeof redis.pipeline;
    is("notes that do not read are not 'ended'", ended, false);
  }

  part("a store whose billing month is read again on the way in");
  await world("admin");
  await setSubscription(OWNER, { customerId: "cus_TeamWrites0001", subscriptionId: "sub_TeamWrites0001", active: true, tier: "creator", cycle: "month", period: null });
  store = (await storeForEmail(OWNER))!;
  process.env.STRIPE_SECRET_KEY = "sk_test_team_writes_only";
  const begins = Math.floor(Date.now() / 1000) - 86_400;
  let asked = 0;
  globalThis.fetch = (async () => {
    asked += 1;
    return Response.json({
      id: "sub_TeamWrites0001", object: "subscription", status: "active", customer: "cus_TeamWrites0001", metadata: { store: "kiln" },
      trial_end: null, cancel_at: null, cancel_at_period_end: false, pending_update: null,
      items: { object: "list", has_more: false, data: [{
        id: "si_TeamWrites0001", quantity: 1, current_period_start: begins, current_period_end: begins + 30 * 86_400,
        price: { id: "price_TeamWrites01", currency: "usd", unit_amount: PLAN_PRICES.creator.month, lookup_key: "nimbus_creator_month", recurring: { interval: "month", interval_count: 1 } },
      }] },
    });
  }) as typeof fetch;
  restore = before(noting, () => putMember(store, EDITOR, "editor"));
  const entered = await studioAccess(new NextRequest(`${SITE}/api/store/product?store=${store.sid}`, { method: "POST", headers: { cookie: `${SESSION_COOKIE}=${helper}` } }), "products");
  is("the role they have now is the one the route is told", [asked > 0, restore(), entered.ok && entered.access.role, entered.ok && Boolean(entered.access.store.period)], [true, true, "editor", true]);
  is("and the one the team's log says", (await readLog(store.sid!))?.at(-1)?.role, "editor");
  delete process.env.STRIPE_SECRET_KEY;

  part("what it costs");
  await world();
  let commands = 0;
  redis.pipeline = (async (batch: Batch) => { commands += batch.length; return pipe(batch); }) as typeof redis.pipeline;
  await holdWrite(store, EDITOR, "editor");
  await answered();
  const teammate = commands;
  await holdWrite(store, OWNER, "owner");
  redis.pipeline = pipe as typeof redis.pipeline;
  is("a teammate's write runs what is priced, the owner's nothing", [teammate, commands - teammate], [TEAM_WRITE_COMMANDS, 0]);
  is("the owner's looks are no more than that", WRITES_ENDED_WAITS.length + 1 <= TEAM_WRITE_COMMANDS, true);
  is("priced on every studio request", (Object.keys(STORE_ALLOWANCES) as (keyof typeof STORE_ALLOWANCES)[]).every((tier) => teamWriteUsd(tier) >= STORE_ALLOWANCES[tier].studio * TEAM_WRITE_COMMANDS * COMMAND), true);
  // Memory at US$0.0106 a GB-hour for 2 GB, the least a held second costs.
  is("and the owner's waits of a month, held to the end, are in it", teamWriteUsd("creator") > (31 * TEAM_WAITS_PER_DAY * WRITES_ENDED_WAITS.reduce((a, b) => a + b, 0) / 1000) * (2 * 0.0106 / 3600), true);
}

const quiet = console.error;
console.error = () => {};
main().then(() => { console.error = quiet; globalThis.setTimeout = realTimeout; done(); }, (error) => {
  console.error = quiet;
  console.error(error);
  process.exit(1);
});
