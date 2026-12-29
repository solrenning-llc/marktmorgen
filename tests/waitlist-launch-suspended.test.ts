/**
 * A store switched off after notices about its content (store.suspended,
 * lib/takedown.ts) sends no waitlist launch email and confirms no waitlist
 * spot, as its list takes no sign-up (lib/store-join.ts listOpen).
 *
 * - A launch started before the switch-off waits in the queue, nothing sent,
 *   and goes out once the store is back on (each address once).
 * - A switched-off store cannot start a launch: nothing is written.
 * - A spot confirmed after the switch-off is not counted and does not join
 *   the creator's list; the confirm button answers with the store's page.
 * - Its waitlist takes no address and sends no confirm email, also when
 *   called without the public route (lib/waitlist.ts joinWaitlist).
 * - A stored switch-off value that does not read as a day or as "on" (rule 24)
 *   is unknown: it is taken as switched off, never as on.
 * - A held launch keeps its send list and its record alive on each held run,
 *   so it still goes out months later; held 120 days from its start, it
 *   stops, says so, and keeps the addresses not yet emailed to send again.
 * - A switch-off during a run stops the rest of that run's batches.
 * - The studio panel says a held launch is paused, never "On sale... going
 *   out", and says a stopped launch stopped.
 *
 * Controls: a store that is on launches, sends and confirms exactly as before.
 * Synthetic data; no provider is called.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextRequest } from "next/server";
import { addProduct, claimHandle, ensureListId, ensureStatsId, noteTakedown, releaseHandle, renameHandle, setSubscription, storeForEmail, storeForHandle } from "@/lib/store";
import { readListing } from "@/lib/catalog";
import { dataUsed, noteData } from "@/lib/store-data";
import { dataBytes } from "@/lib/store-data-rules";
import { WAIT_SECONDS, parseJob } from "@/lib/waitlist-rules";
import { LONGEST_HANDLE, WAITLIST_LAUNCH_END, WAITLIST_LAUNCH_END_CALLS, confirmSpot, joinWaitlist, launch, openSoon, runLaunches, setSoon, waitlistViews } from "@/lib/waitlist";
import { waitlistTokenKey } from "@/lib/waitlist-tokens";
import { POST as confirmRoute } from "@/app/api/store/waitlist/confirm/route";
import { WaitlistPanel } from "@/components/waitlist-panel";
import { NOT_A_COST } from "./plan-cost-registry";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";

type Sent = { to: string[] };
const batches: Sent[][] = [];
let single = 0;
/** Runs once, while the provider takes a batch: a switch-off in the middle of a run. */
let duringBatch: (() => Promise<unknown>) | null = null;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.hostname === "api.resend.com" && url.pathname === "/emails/batch") {
    const batch = JSON.parse(String(init?.body)) as Sent[];
    batches.push(batch);
    const hook = duringBatch;
    duringBatch = null;
    if (hook) await hook();
    return Response.json({ data: batch.map((_, i) => ({ id: `synthetic_${i}` })) });
  }
  if (url.hostname === "api.resend.com") {
    single += 1;
    return Response.json({ id: "synthetic" });
  }
  return new Response("{}", { status: 404 });
}) as typeof fetch;

const ADDRESS = "1 Main St, Portland, OR 97201";
const JOBS = "nl:wl:jobs";
const people = ["dana@example.com", "hal@example.com"];
// A place as joinWaitlist writes it since #2576 (w: 1, its room counted at its join).
const place = (i: number, ok: number, c = false) => JSON.stringify({ at: 1, ok, c, t: String(i).repeat(48), w: 1 });
const ownerKey = (email: string) => `nl:store:owner:${createHash("sha256").update(`nimbus-store:${email.toLowerCase()}`).digest("hex").slice(0, 40)}`;

let stores = 0;
async function makeStore() {
  stores += 1;
  const owner = `owner${stores}@example.com`;
  const handle = `harbor${stores}`;
  await claimHandle(owner, handle, `Harbor ${stores}`, "");
  await ensureStatsId(owner);
  await ensureListId(owner);
  const added = await addProduct(owner, "The Bread Book", "", "39", null);
  if (!added.ok) throw new Error("no product");
  const store = (await storeForEmail(owner))!;
  const product = (await readListing(store, added.product.id))!;
  await setSoon(store, product.id, true);
  return { owner, handle, product, sid: store.statsId!, pid: product.id, current: async () => (await storeForEmail(owner))! };
}

/** Writes the store's switch-off value as it is, bypassing noteTakedown (a record no writer makes today). */
async function writeSuspended(owner: string, value: unknown) {
  const key = ownerKey(owner);
  const record = JSON.parse(String(redis.run(["GET", key]))) as Record<string, unknown>;
  record.suspended = value;
  redis.run(["SET", key, JSON.stringify(record)]);
}

// The test clock: the code's Date.now and the stand-in's expiries move together.
const realNow = Date.now.bind(Date);
let shift = 0;
Date.now = () => realNow() + shift;
const later = (days: number) => {
  shift += days * 86_400_000;
};
const DAY = 86_400;
const near = (value: unknown, want: number) => typeof value === "number" && Math.abs(value - want) <= 2;
const panelText = (view: unknown) =>
  renderToStaticMarkup(createElement(WaitlistPanel, { productId: "p1", initial: view as never, suggestedAddress: "", price: "$39.00" }))
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ");

const inJobs = (sid: string, pid: string) => redis.run(["SISMEMBER", JOBS, `${sid}|${pid}`]);
const run = () => runLaunches(storeForHandle, readListing, Date.now() + 10_000);

async function confirmPost(token: string) {
  return confirmRoute(
    new NextRequest("https://marktmorgen.com/api/store/waitlist/confirm", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin", host: "marktmorgen.com", origin: "https://marktmorgen.com" },
      body: new URLSearchParams({ token }).toString(),
    }),
  );
}

/** A spot joined but not confirmed yet, with its confirm link, as joinWaitlist leaves it. */
function joined(s: { sid: string; pid: string; handle: string }, email: string, n: number) {
  const token = String(n % 10).repeat(48);
  redis.run(["HSET", `nl:wl:${s.sid}:${s.pid}`, email, place(n, 0, true)]);
  redis.run(["SET", waitlistTokenKey(token), JSON.stringify({ s: s.sid, h: s.handle, p: s.pid, e: email, k: "confirm" })]);
  return token;
}
const leadsOf = async (s: { current: () => Promise<{ listId: string | null }> }) => {
  const listId = (await s.current()).listId!;
  return redis.keys().includes(`nl:store:leads:${listId}`) ? redis.run(["HKEYS", `nl:store:leads:${listId}`]) : [];
};

async function main(): Promise<void> {
  redis.clear();
  process.env.RESEND_API_KEY = "re_test_waitlist_only";

  part("Control: a store that is on launches and sends as before");
  {
    const s = await makeStore();
    for (const [i, email] of people.entries()) redis.run(["HSET", `nl:wl:${s.sid}:${s.pid}`, email, place(i, 1)]);
    const started = await launch(await s.current(), s.product, { note: "", address: ADDRESS });
    is("launched for both", started.ok && started.total, 2);
    batches.length = 0;
    is("the run sends to both", [await run(), batches.flat().map((m) => m.to[0]).sort()], [2, people]);
    is("and it is off the queue", inJobs(s.sid, s.pid), 0);
  }

  part("A launch started before the switch-off waits, then goes out once the store is back on");
  {
    const s = await makeStore();
    for (const [i, email] of people.entries()) redis.run(["HSET", `nl:wl:${s.sid}:${s.pid}`, email, place(i, 1)]);
    const started = await launch(await s.current(), s.product, { note: "", address: ADDRESS });
    is("launched for both", started.ok && started.total, 2);
    await noteTakedown(s.owner, null, true);
    is("the store is switched off", Boolean((await s.current()).suspended), true);
    batches.length = 0;
    const first = await run();
    is("nobody is emailed while it is off", [first, batches.flat().length], [0, 0]);
    const view = (await waitlistViews(await s.current(), [s.pid]))[s.pid];
    is("the launch stays queued, at the start, with its list", [inJobs(s.sid, s.pid), view?.launch?.cursor, Boolean(view?.launch?.finished), view?.confirmed], [1, 0, false, 2]);
    await noteTakedown(s.owner, null, false);
    batches.length = 0;
    is("back on: the next run sends to both, once", [await run(), batches.flat().map((m) => m.to[0]).sort()], [2, people]);
    is("and then it is off the queue", inJobs(s.sid, s.pid), 0);
  }

  part("A switched-off store cannot start a launch");
  {
    const s = await makeStore();
    for (const [i, email] of people.entries()) redis.run(["HSET", `nl:wl:${s.sid}:${s.pid}`, email, place(i, 1)]);
    await noteTakedown(s.owner, null, true);
    single = 0;
    const join = await joinWaitlist({ store: await s.current(), product: s.product, email: "new@example.com", consent: true, ip: "7.7.7.7", origin: "https://marktmorgen.com" });
    is("its waitlist takes no address", [join, redis.run(["HEXISTS", `nl:wl:${s.sid}:${s.pid}`, "new@example.com"])], ["closed", 0]);
    is("and sends no confirm email", single, 0);
    const refused = await launch(await s.current(), s.product, { note: "", address: ADDRESS });
    is("refused, as switched off", refused, { ok: false, reason: "switched_off" });
    is("still coming soon", redis.run(["SISMEMBER", `nl:wl:${s.sid}:soon`, s.pid]), 1);
    is("no launch job", redis.keys().includes(`nl:wl:${s.sid}:${s.pid}:job`), false);
    is("nothing queued", inJobs(s.sid, s.pid), 0);
    is("the list is kept", redis.run(["HLEN", `nl:wl:${s.sid}:${s.pid}`]), 2);
    batches.length = 0;
    is("the run sends nothing", [await run(), batches.flat().length], [0, 0]);
    const panel = readFileSync("components/waitlist-panel.tsx", "utf8");
    is("the studio says why, in words", /\bswitched_off: "/.test(panel), true);
  }

  part("A stored switch-off value that is not a day is unknown, never on (rule 24)");
  for (const [label, value] of [
    ["true", true],
    ["a word", "yes"],
    ["a number", 1],
    ["null", null],
  ] as [string, unknown][]) {
    const s = await makeStore();
    for (const [i, email] of people.entries()) redis.run(["HSET", `nl:wl:${s.sid}:${s.pid}`, email, place(i, 1)]);
    const started = await launch(await s.current(), s.product, { note: "", address: ADDRESS });
    is(`(${label}) launched for both while on`, started.ok && started.total, 2);
    await writeSuspended(s.owner, value);
    is(`(${label}) read as switched off`, Boolean((await s.current()).suspended), true);
    batches.length = 0;
    is(`(${label}) nobody is emailed`, [await run(), batches.flat().length], [0, 0]);
    is(`(${label}) the launch stays queued`, inJobs(s.sid, s.pid), 1);
    const other = await makeStore();
    await writeSuspended(other.owner, value);
    is(`(${label}) a new launch is refused`, await launch(await other.current(), other.product, { note: "", address: ADDRESS }), { ok: false, reason: "switched_off" });
    const token = joined(other, "late@example.com", stores);
    is(`(${label}) a spot is not confirmed`, await confirmSpot(token, await other.current()), { ok: false });
    is(`(${label}) and not added to the list`, await leadsOf(other), []);
  }
  {
    const s = await makeStore();
    await writeSuspended(s.owner, "");
    is("control: an empty value is on", (await s.current()).suspended, "");
    await writeSuspended(s.owner, undefined);
    is("control: no value at all (a store from before takedowns) is on", (await s.current()).suspended, "");
    await writeSuspended(s.owner, "2026-11-01T10:00:00.000Z");
    is("control: a day is that day", (await s.current()).suspended, "2026-11-01T10:00:00.000Z");
  }

  part("Control: a spot confirmed while the store is on counts and joins the list");
  {
    const s = await makeStore();
    const token = joined(s, "reader@example.com", 1);
    const answer = await confirmPost(token);
    is("303 to the waitlist page, confirmed", [answer.status, answer.headers.get("location")], [303, `https://marktmorgen.com/@${s.handle}/waitlist?product=${encodeURIComponent(s.pid)}&status=confirmed`]);
    const entry = JSON.parse(String(redis.run(["HGET", `nl:wl:${s.sid}:${s.pid}`, "reader@example.com"]))) as { ok: number };
    is("the spot counts", entry.ok > 0, true);
    is("and the address joined the creator's list", await leadsOf(s), ["reader@example.com"]);
  }

  part("A spot confirmed after the switch-off is not counted and joins no list");
  {
    const s = await makeStore();
    const token = joined(s, "reader@example.com", 2);
    await noteTakedown(s.owner, null, true);
    is("confirmSpot refuses", await confirmSpot(token, await s.current()), { ok: false });
    const answer = await confirmPost(token);
    is("the button answers with the store's page", [answer.status, answer.headers.get("location")], [303, `https://marktmorgen.com/@${s.handle}`]);
    const entry = JSON.parse(String(redis.run(["HGET", `nl:wl:${s.sid}:${s.pid}`, "reader@example.com"]))) as { ok: number };
    is("the spot does not count", entry.ok, 0);
    is("and the address is not on the creator's list", await leadsOf(s), []);
  }
  part("A held launch keeps its list alive while the store stays off, and goes out months later");
  {
    const s = await makeStore();
    for (const [i, email] of people.entries()) redis.run(["HSET", `nl:wl:${s.sid}:${s.pid}`, email, place(i, 1)]);
    is("launched for both", (await launch(await s.current(), s.product, { note: "", address: ADDRESS })).ok, true);
    await noteTakedown(s.owner, null, true);
    batches.length = 0;
    // The job runs every five minutes; a run every 25 days is enough to show the renewal.
    for (let day = 0; day <= 100; day += 25) {
      if (day) later(25);
      await run();
    }
    is("nobody is emailed while it is off", batches.flat().length, 0);
    const sendKey = `nl:wl:${s.sid}:${s.pid}:send`;
    const jobKey = `nl:wl:${s.sid}:${s.pid}:job`;
    is("after 100 days its send list is still whole", redis.run(["LLEN", sendKey]), 2);
    is("the held run renewed the send list for 120 days, as long as the record", near(redis.run(["TTL", sendKey]), 120 * DAY), true);
    is("and the launch's record for 120 days", near(redis.run(["TTL", jobKey]), 120 * DAY), true);
    is("still queued", inJobs(s.sid, s.pid), 1);
    const view = (await waitlistViews(await s.current(), [s.pid]))[s.pid];
    is("the studio view says the store is switched off", view?.switchedOff, true);
    await noteTakedown(s.owner, null, false);
    batches.length = 0;
    is("back on after 100 days: both are emailed, once", [await run(), batches.flat().map((m) => m.to[0]).sort()], [2, people]);
    is("and then it is off the queue", inJobs(s.sid, s.pid), 0);
    is("and the studio view says the store is on", (await waitlistViews(await s.current(), [s.pid]))[s.pid]?.switchedOff, false);
  }

  part("Held 120 days from its start, the launch stops, says so, and keeps who was not emailed");
  {
    const s = await makeStore();
    for (const [i, email] of people.entries()) redis.run(["HSET", `nl:wl:${s.sid}:${s.pid}`, email, place(i, 1)]);
    is("launched for both", (await launch(await s.current(), s.product, { note: "", address: ADDRESS }).then((r) => (r.ok ? r.total : r.reason))), 2);
    // The first address was emailed before the switch-off (the list is sorted: dana, then hal).
    const jobKey = `nl:wl:${s.sid}:${s.pid}:job`;
    const job = JSON.parse(String(redis.run(["GET", jobKey]))) as Record<string, number>;
    redis.run(["SET", jobKey, JSON.stringify({ ...job, cursor: 1, sent: 1 }), "EX", 120 * DAY]);
    await noteTakedown(s.owner, null, true);
    batches.length = 0;
    for (let day = 0; day <= 100; day += 25) {
      if (day) later(25);
      await run();
    }
    is("still held at 100 days", inJobs(s.sid, s.pid), 1);
    later(21);
    // The places' room, counted as joinWaitlist counts it (merge of main into #2576): the stop takes the emailed
    // address's place in one step and gives its room back, its link to leave kept counted until it lapses.
    await noteData(await s.current(), [{ slot: `wl:${s.pid}`, bytes: 4_000 }]);
    const roomBefore = (await dataUsed(await s.current()))?.used ?? null;
    await run();
    is("at 121 days it is off the queue", inJobs(s.sid, s.pid), 0);
    const view = (await waitlistViews(await s.current(), [s.pid]))[s.pid];
    is("its record says it stopped unfinished: 1 of 2", [Boolean(view?.launch?.finished), Boolean(view?.launch?.stopped), view?.launch?.sent, view?.launch?.total], [true, true, 1, 2]);
    is("its send list is gone", redis.keys().includes(`nl:wl:${s.sid}:${s.pid}:send`), false);
    is("whoever had it is off the waitlist; the other is kept, confirmed", [redis.run(["HKEYS", `nl:wl:${s.sid}:${s.pid}`]), view?.confirmed], [["hal@example.com"], 1]);
    const roomAfter = (await dataUsed(await s.current()))?.used ?? null;
    is("(control) the room was read before and after", [roomBefore !== null, roomAfter !== null], [true, true]);
    is("the emailed address's place gives its room back", roomBefore !== null && roomAfter !== null && roomAfter < roomBefore, true);
    is("nobody was emailed", batches.flat().length, 0);
    await noteTakedown(s.owner, null, false);
    is("back on: the stopped launch sends nothing by itself", [await run(), batches.flat().length], [0, 0]);
    await setSoon(await s.current(), s.pid, true);
    const again = await launch(await s.current(), s.product, { note: "", address: ADDRESS });
    is("it can be started again, for the one not emailed", again, { ok: true, total: 1 });
    is("and that one is emailed, once", [await run(), batches.flat().map((m) => m.to[0])], [1, ["hal@example.com"]]);
  }

  part("A switch-off in the middle of a run stops the rest of its batches");
  {
    const many = Array.from({ length: 101 }, (_, i) => `reader${String(i).padStart(3, "0")}@example.com`);
    // A paid plan, so the store's own email figure takes 101 in a day.
    const paid = (owner: string, n: number) =>
      setSubscription(owner, { customerId: `cus_Launch0000${n}`, subscriptionId: `sub_Launch0000${n}`, active: true, tier: "pro", period: paidPeriod() });
    const control = await makeStore();
    await paid(control.owner, 1);
    for (const [i, email] of many.entries()) redis.run(["HSET", `nl:wl:${control.sid}:${control.pid}`, email, place(i % 10, 1)]);
    is("control launched for 101", (await launch(await control.current(), control.product, { note: "", address: ADDRESS }).then((r) => (r.ok ? r.total : r.reason))), 101);
    batches.length = 0;
    await run();
    is("control: a store that stays on gets both batches in one run", batches.map((b) => b.length), [100, 1]);
    later(1);
    const s = await makeStore();
    await paid(s.owner, 2);
    for (const [i, email] of many.entries()) redis.run(["HSET", `nl:wl:${s.sid}:${s.pid}`, email, place(i % 10, 1)]);
    is("launched for 101", (await launch(await s.current(), s.product, { note: "", address: ADDRESS }).then((r) => (r.ok ? r.total : r.reason))), 101);
    batches.length = 0;
    duringBatch = () => noteTakedown(s.owner, null, true);
    await run();
    is("switched off during the first batch: the second does not go", batches.map((b) => b.length), [100]);
    const view = (await waitlistViews(await s.current(), [s.pid]))[s.pid];
    is("the launch waits after the first batch", [inJobs(s.sid, s.pid), view?.launch?.cursor, Boolean(view?.launch?.finished)], [1, 100, false]);
    await noteTakedown(s.owner, null, false);
    batches.length = 0;
    await run();
    is("back on: the one left is emailed", batches.flat().map((m) => m.to[0]), [many[100]]);
  }

  part("The studio panel says a held launch is paused and a stopped one stopped");
  {
    const started = Date.UTC(2026, 10, 1, 12) / 1000;
    const job = { handle: "harbor", note: "", address: ADDRESS, total: 2, cursor: 0, sent: 0, started, finished: 0 };
    const held = panelText({ soon: false, confirmed: 2, waiting: 0, launch: job, switchedOff: true });
    is("held: it says paused while the store is switched off", /paused while your store is switched off/i.test(held), true);
    is("held: never on sale, never going out", /On sale|is going out/.test(held), false);
    is("held: it says what was sent", /0 of 2/.test(held), true);
    is("held: it says the day it stops if the store is still off", held.includes("March 1, 2027"), true);
    const stopped = panelText({ soon: false, confirmed: 1, waiting: 0, launch: { ...job, cursor: 1, sent: 1, finished: started + 121 * DAY, stopped: started + 121 * DAY }, switchedOff: false });
    is("stopped: it says it stopped, with what went out", /stopped/i.test(stopped) && /1 of 2/.test(stopped), true);
    is("stopped: for either reason that ends one", stopped.includes("stayed switched off or let go of the address the launch began at"), true);
    is("stopped: never \"Launched\"", /Launched\./.test(stopped), false);
    is("stopped: it says how to send it again", /coming soon again/i.test(stopped), true);
    const sending = panelText({ soon: false, confirmed: 2, waiting: 0, launch: job, switchedOff: false });
    is("control: a store that is on still says it is going out", /On sale\. The waitlist email is going out: 0 of 2 so far/.test(sending), true);
    const finished = panelText({ soon: false, confirmed: 0, waiting: 0, launch: { ...job, cursor: 2, sent: 2, finished: started + 60 }, switchedOff: false });
    is("control: a finished launch still says launched", /Launched\. 2 of 2 waitlist emails went out\./.test(finished), true);
  }

  part("A gap of more than 30 days between held runs keeps the send list, so nobody is emailed twice");
  {
    const s = await makeStore();
    for (const [i, email] of people.entries()) redis.run(["HSET", `nl:wl:${s.sid}:${s.pid}`, email, place(i, 1)]);
    is("launched for both", (await launch(await s.current(), s.product, { note: "", address: ADDRESS }).then((r) => (r.ok ? r.total : r.reason))), 2);
    const sendKey = `nl:wl:${s.sid}:${s.pid}:send`;
    const jobKey = `nl:wl:${s.sid}:${s.pid}:job`;
    is("at the start, the send list lives as long as the launch's record", near(redis.run(["TTL", sendKey]), Number(redis.run(["TTL", jobKey]))), true);
    // The first address was emailed before the switch-off (the list is sorted: dana, then hal).
    const job = JSON.parse(String(redis.run(["GET", jobKey]))) as Record<string, number>;
    redis.run(["SET", jobKey, JSON.stringify({ ...job, cursor: 1, sent: 1 }), "EX", 120 * DAY]);
    await noteTakedown(s.owner, null, true);
    batches.length = 0;
    await run();
    // No held run reaches the launch for 45 days (the job not running, or its deadline spent before it).
    later(45);
    await run();
    is("after 45 days with no held run, its send list is still whole", redis.run(["LLEN", sendKey]), 2);
    const view = (await waitlistViews(await s.current(), [s.pid]))[s.pid];
    is("and the launch is still held, not stopped", [inJobs(s.sid, s.pid), Boolean(view?.launch?.stopped)], [1, false]);
    later(76);
    await run();
    is("stopped at 121 days: whoever had it is off the waitlist, the other kept", redis.run(["HKEYS", `nl:wl:${s.sid}:${s.pid}`]), ["hal@example.com"]);
    is("nobody was emailed while held", batches.flat().length, 0);
    await noteTakedown(s.owner, null, false);
    await setSoon(await s.current(), s.pid, true);
    is("started again: only the one not emailed", await launch(await s.current(), s.product, { note: "", address: ADDRESS }), { ok: true, total: 1 });
    is("and only that one is emailed, once", [await run(), batches.flat().map((m) => m.to[0])], [1, ["hal@example.com"]]);
  }

  part("Every batch keeps the send list alive as long as the launch's record");
  {
    const many = Array.from({ length: 101 }, (_, i) => `member${String(i).padStart(3, "0")}@example.com`);
    const s = await makeStore();
    for (const [i, email] of many.entries()) redis.run(["HSET", `nl:wl:${s.sid}:${s.pid}`, email, place(i % 10, 1)]);
    is("launched for 101", (await launch(await s.current(), s.product, { note: "", address: ADDRESS }).then((r) => (r.ok ? r.total : r.reason))), 101);
    later(10);
    await setSubscription(s.owner, { customerId: "cus_Launch00009", subscriptionId: "sub_Launch00009", active: true, tier: "pro", period: paidPeriod() });
    batches.length = 0;
    duringBatch = () => noteTakedown(s.owner, null, true);
    await run();
    is("one batch went, ten days after the start", batches.map((b) => b.length), [100]);
    const sendKey = `nl:wl:${s.sid}:${s.pid}:send`;
    const jobKey = `nl:wl:${s.sid}:${s.pid}:job`;
    is("the batch's record write renewed the send list as long as the record", [near(redis.run(["TTL", sendKey]), Number(redis.run(["TTL", jobKey]))), near(redis.run(["TTL", jobKey]), 120 * DAY)], [true, true]);
  }

  part("A renewal that keeps answering in an unknown shape stops the launch in its last week, before its record could lapse unseen");
  {
    const s = await makeStore();
    for (const [i, email] of people.entries()) redis.run(["HSET", `nl:wl:${s.sid}:${s.pid}`, email, place(i, 1)]);
    is("launched for both", (await launch(await s.current(), s.product, { note: "", address: ADDRESS }).then((r) => (r.ok ? r.total : r.reason))), 2);
    const jobKey = `nl:wl:${s.sid}:${s.pid}:job`;
    const job = JSON.parse(String(redis.run(["GET", jobKey]))) as Record<string, number>;
    redis.run(["SET", jobKey, JSON.stringify({ ...job, cursor: 1, sent: 1 }), "EX", 120 * DAY]);
    await noteTakedown(s.owner, null, true);
    batches.length = 0;
    const real = redis.pipeline.bind(redis);
    // Every renewal (a pipeline of EXPIRE) answers in a shape that is not a count.
    redis.pipeline = (async (commands: (string | number)[][]) =>
      commands[0]?.[0] === "EXPIRE" ? commands.map(() => "QUEUED") : real(commands)) as typeof redis.pipeline;
    try {
      for (let day = 0; day <= 100; day += 25) {
        if (day) later(25);
        await run();
      }
      later(12);
      await run();
      is("at 112 days, an unknown renewal waits: still held", inJobs(s.sid, s.pid), 1);
      later(3);
      await run();
      is("at 115 days, in the hold's last week, it stops", inJobs(s.sid, s.pid), 0);
    } finally {
      redis.pipeline = real;
    }
    const view = (await waitlistViews(await s.current(), [s.pid]))[s.pid];
    is("its record says it stopped unfinished: 1 of 2", [Boolean(view?.launch?.finished), Boolean(view?.launch?.stopped), view?.launch?.sent, view?.launch?.total], [true, true, 1, 2]);
    is("whoever had it is off the waitlist; the other is kept, confirmed", [redis.run(["HKEYS", `nl:wl:${s.sid}:${s.pid}`]), view?.confirmed], [["hal@example.com"], 1]);
    is("nobody was emailed while held", batches.flat().length, 0);
    await noteTakedown(s.owner, null, false);
    await setSoon(await s.current(), s.pid, true);
    is("started again: only the one not emailed", await launch(await s.current(), s.product, { note: "", address: ADDRESS }), { ok: true, total: 1 });
    is("and only that one is emailed, once", [await run(), batches.flat().map((m) => m.to[0])], [1, ["hal@example.com"]]);
  }

  part("Read before review: a launch with nothing left to send is never said paused, the store switched off or not");
  for (const [what, total] of [["nobody had confirmed", 0], ["every email went", 2]] as const) {
    const launching = { handle: "h", note: "", address: ADDRESS, total, cursor: total, sent: total, started: Math.floor(Date.now() / 1000), finished: 0, stopped: 0 };
    const text = panelText({ soon: false, confirmed: 0, waiting: 3, launch: launching, switchedOff: true });
    is(what, [text.includes("the waitlist is being deleted."), text.includes("Nobody on the waitlist had confirmed"), text.includes("Paused")], [true, total === 0, false]);
  }

  part("Read before review: a spot confirmed after the launch began is on no list to email, so it is not said confirmed");
  {
    const s = await makeStore();
    redis.run(["HSET", `nl:wl:${s.sid}:${s.pid}`, "dana@example.com", place(1, 5)]);
    const lateToken = joined(s, "late@example.com", 7);
    const earlyToken = String(8).repeat(48);
    redis.run(["SET", waitlistTokenKey(earlyToken), JSON.stringify({ s: s.sid, h: s.handle, p: s.pid, e: "dana@example.com", k: "confirm" })]);
    const jobAt = `nl:wl:${s.sid}:${s.pid}:job`;
    redis.run(["SET", jobAt, "{cut"]);
    is("not known whether it began: press the link again", await confirmSpot(lateToken, await s.current()), { ok: false, reason: "busy" });
    redis.run(["DEL", jobAt]);
    is("launched to the one confirmed", await launch(await s.current(), s.product, { note: "", address: ADDRESS }), { ok: true, total: 1 });
    is("the late press is refused, its place not confirmed", [await confirmSpot(lateToken, await s.current()), JSON.parse(String(redis.run(["HGET", `nl:wl:${s.sid}:${s.pid}`, "late@example.com"]))).ok], [{ ok: false }, 0]);
    is("the news they asked for is not lost with it: they are on the creator's list", await leadsOf(s), ["late@example.com"]);
    const plainToken = joined(s, "plain@example.com", 9);
    redis.run(["HSET", `nl:wl:${s.sid}:${s.pid}`, "plain@example.com", place(9, 0)]);
    const counted = () => redis.keys().filter((key) => key.startsWith("nl:traffic:r:")).map((key) => redis.run(["GET", key])).filter((n) => n !== null);
    const visitsAt = counted();
    is("one who asked for none is refused, on no list, and nothing of the store's requests is taken", [await confirmSpot(plainToken, await s.current()), await leadsOf(s), counted()], [{ ok: false }, ["late@example.com"], visitsAt]);
    is("somebody confirmed before it is still told so", (await confirmSpot(earlyToken, await s.current())).ok, true);
    redis.run(["SET", jobAt, JSON.stringify({ ...JSON.parse(String(redis.run(["GET", jobAt]))), finished: 9 })]);
    is("control: coming soon again after that launch, a press confirms", (await confirmSpot(lateToken, await s.current())).ok, true);
    // The launch begins between the first look and the write, which another change made miss.
    const other = await makeStore();
    const raced = joined(other, "raced@example.com", 6);
    const at = `nl:wl:${other.sid}:${other.pid}`;
    const pipeline = redis.pipeline;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (String(commands[0]?.[1]).startsWith("-- marktmorgen:waitlist-confirm")) {
        redis.pipeline = pipeline;
        redis.run(["HSET", at, "raced@example.com", place(5, 0, true)]);
        redis.run(["SET", `${at}:job`, JSON.stringify({ handle: other.handle, note: "", address: ADDRESS, total: 0, cursor: 0, sent: 0, started: 1, finished: 0, stopped: 0 })]);
      }
      return pipeline.call(redis, commands);
    }) as typeof redis.pipeline;
    is("nor one whose launch began meanwhile", await confirmSpot(raced, await other.current()), { ok: false });
    redis.pipeline = pipeline;
    // Pressed twice at once: the other press confirms between this one's look and its write.
    const twice = joined(other, "twice@example.com", 4);
    redis.run(["DEL", `${at}:job`]);
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (String(commands[0]?.[1]).startsWith("-- marktmorgen:waitlist-confirm")) {
        redis.pipeline = pipeline;
        redis.run(["HSET", at, "twice@example.com", place(4, 5)]);
      }
      return pipeline.call(redis, commands);
    }) as typeof redis.pipeline;
    is("the second of two presses at once is told that the spot is confirmed, and is not the first", await confirmSpot(twice, await other.current()), { ok: true, productId: other.pid, first: false });
    redis.pipeline = pipeline;
  }

  part("Read before review: a launch that starts while the product is marked coming soon takes the mark back");
  {
    const s = await makeStore();
    await setSoon(await s.current(), s.pid, false);
    const soonAt = `nl:wl:${s.sid}:soon`;
    const jobAt = `nl:wl:${s.sid}:${s.pid}:job`;
    for (const [what, value] of [["started", JSON.stringify({ handle: s.handle, note: "", address: ADDRESS, total: 0, cursor: 0, sent: 0, started: 1, finished: 0, stopped: 0 })], ["not known", "{cut"]] as const) {
      const pipeline = redis.pipeline;
      redis.pipeline = (async (commands: (string | number)[][]) => {
        const answers = await pipeline.call(redis, commands);
        if (commands[0]?.[0] === "SADD" && commands[0]?.[1] === soonAt) redis.run(["SET", jobAt, value]);
        return answers;
      }) as typeof redis.pipeline;
      const said = await openSoon(await s.current(), s.pid).catch(() => "threw");
      redis.pipeline = pipeline;
      is(what, [said, redis.run(["SISMEMBER", soonAt, s.pid])], [what === "started" ? "busy" : "threw", 0]);
      redis.run(["DEL", jobAt]);
    }
    // Marked before, and pressed again: the mark is the product's own, so what this press did not see takes nothing off.
    await setSoon(await s.current(), s.pid, true);
    const looking = redis.pipeline;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const answers = await looking.call(redis, commands);
      if (commands[0]?.[0] === "SADD" && commands[0]?.[1] === soonAt) redis.run(["SET", jobAt, "{cut"]);
      return answers;
    }) as typeof redis.pipeline;
    const again = await openSoon(await s.current(), s.pid).catch(() => "threw");
    redis.pipeline = looking;
    is("a product already coming soon stays so when the second look does not read", [again, redis.run(["SISMEMBER", soonAt, s.pid])], ["threw", 1]);
    await setSoon(await s.current(), s.pid, false);
    redis.run(["SET", jobAt, JSON.stringify({ handle: s.handle, note: "", address: ADDRESS, total: 0, cursor: 0, sent: 0, started: 1, finished: 0, stopped: 0 })]);
    const pipeline = redis.pipeline;
    let marks = 0;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      marks += commands.filter((command) => command[0] === "SADD" && command[1] === soonAt).length;
      return pipeline.call(redis, commands);
    }) as typeof redis.pipeline;
    is("one going on already: never marked, not even for a moment", [await openSoon(await s.current(), s.pid), marks], ["busy", 0]);
    redis.pipeline = pipeline;
    redis.run(["DEL", jobAt]);
    is("control: with no launch it is marked", [await openSoon(await s.current(), s.pid), redis.run(["SISMEMBER", soonAt, s.pid])], ["soon", 1]);
  }

  part("Read before review: a launch whose store is no longer at the address it began at ends, and the product is not refused for it");
  {
    const s = await makeStore();
    const at = `nl:wl:${s.sid}:${s.pid}`;
    for (const [i, email] of [...people, "still@example.com"].entries()) redis.run(["HSET", at, email, place(i, i < 2 ? 5 : 0)]);
    is("begun", await launch(await s.current(), s.product, { note: "", address: ADDRESS }), { ok: true, total: 2 });
    const job = JSON.parse(String(redis.run(["GET", `${at}:job`])));
    redis.run(["SET", `${at}:job`, JSON.stringify({ ...job, handle: "nobody-here", cursor: 1, sent: 1 })]);
    is("nothing is sent", [await run(), inJobs(s.sid, s.pid)], [0, 0]);
    const ended = JSON.parse(String(redis.run(["GET", `${at}:job`])));
    is("it is stopped, and who was not emailed still waits", [ended.finished > 0, ended.stopped === ended.finished, redis.run(["HKEYS", at])], [true, true, ["hal@example.com", "still@example.com"]]);
    is("the product can be marked coming soon again", await openSoon(await s.current(), s.pid), "soon");
    // Only its list's deletion was left: finished, with nobody said to be left out.
    redis.run(["SET", `${at}:job`, JSON.stringify({ ...job, handle: "nobody-here", total: 0 })]);
    redis.run(["SADD", JOBS, `${s.sid}|${s.pid}`]);
    await run();
    const done0 = JSON.parse(String(redis.run(["GET", `${at}:job`])));
    is("one with nobody to email is finished, not stopped, and its list is deleted, as the studio said", [done0.finished > 0, done0.stopped, redis.run(["EXISTS", at])], [true, 0, 0]);
    // Every email went, and the list's own deletion was still to be tried again.
    redis.run(["HSET", at, "hal@example.com", place(1, 5)]);
    redis.run(["SET", `${at}:job`, JSON.stringify({ ...job, handle: "nobody-here", cursor: 2, sent: 2 })]);
    redis.run(["SADD", JOBS, `${s.sid}|${s.pid}`]);
    await run();
    const all = JSON.parse(String(redis.run(["GET", `${at}:job`])));
    is("and one whose emails all went", [all.finished > 0, all.stopped, redis.run(["EXISTS", at]), inJobs(s.sid, s.pid)], [true, 0, 0, 0]);
    // The store's deletion took the record between the read and the write: it is not made again.
    redis.run(["SET", `${at}:job`, JSON.stringify({ ...job, handle: "nobody-here" })]);
    redis.run(["SADD", JOBS, `${s.sid}|${s.pid}`]);
    const pipeline = redis.pipeline;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands[0]?.[1] === WAITLIST_LAUNCH_END) redis.run(["DEL", `${at}:job`]);
      return pipeline.call(redis, commands);
    }) as typeof redis.pipeline;
    await run();
    redis.pipeline = pipeline;
    is("a record deleted meanwhile stays deleted", redis.run(["GET", `${at}:job`]), null);
  }

  type Command = (string | number)[];
  /**
   * Runs `work` with every trip to the database done one command at a time, as it can be: `after` is called after each,
   * and a command that `refuse` picks answers an error, which fails its trip once the others are done.
   */
  const oneByOne = async <T,>(work: () => Promise<T>, { refuse = () => false, after = async () => {} }: { refuse?: (command: Command) => boolean; after?: () => Promise<void> }): Promise<T> => {
    const pipeline = redis.pipeline;
    let looking = false;
    redis.pipeline = (async (commands: Command[]) => {
      if (looking) return pipeline.call(redis, commands);
      const answers: unknown[] = [];
      let failed = false;
      for (const command of commands) {
        if (refuse(command)) failed = true;
        else answers.push(...(await pipeline.call(redis, [command])));
        looking = true;
        await after();
        looking = false;
      }
      if (failed) throw new Error("Redis error: a stand-in for one command refused");
      return answers;
    }) as typeof redis.pipeline;
    try {
      return await work();
    } finally {
      redis.pipeline = pipeline;
    }
  };
  /** A launch begun at an address that its store has since let go of, `cursor` of its two people emailed, a third never confirmed. */
  const leftBehind = async (cursor: number, total = 2) => {
    const s = await makeStore();
    const at = `nl:wl:${s.sid}:${s.pid}`;
    const everyone = [...people, "still@example.com"].slice(0, total + 1);
    let bytes = 0;
    for (const [i, email] of everyone.entries()) {
      const raw = place(i, i < total ? 5 : 0);
      redis.run(["HSET", at, email, raw]);
      bytes += dataBytes([email, raw], 1) + linkBytes(s, email, i);
    }
    await noteData(await s.current(), [{ slot: `wl:${s.pid}`, bytes }]);
    is(`(begun with ${total} to email)`, await launch(await s.current(), s.product, { note: "", address: ADDRESS }), { ok: true, total });
    const job = JSON.parse(String(redis.run(["GET", `${at}:job`])));
    redis.run(["SET", `${at}:job`, JSON.stringify({ ...job, cursor, sent: cursor })]);
    is("(the store takes another address, and lets go of the one the launch began at)", [(await renameHandle(s.owner, `moved${stores}`)).ok, (await releaseHandle(s.owner, s.handle)).ok], [true, true]);
    const room = `nl:data:${(await s.current()).sid}`;
    return { ...s, at, room, job, slot: () => redis.run(["HGET", room, `wl:${s.pid}`]), ended: () => JSON.parse(String(redis.run(["GET", `${at}:job`]))) as { finished: number; stopped: number } };
  };
  /** What a place's link to leave is counted at (lib/waitlist.ts, leaveBytes). */
  const linkBytes = (s: { sid: string; pid: string }, email: string, i: number) =>
    dataBytes([waitlistTokenKey(String(i).repeat(48)), JSON.stringify({ s: s.sid, h: "x".repeat(LONGEST_HANDLE), p: s.pid, e: email, k: "leave" })], 1);

  part("Review of #6140, finding 1: whoever joins a product marked coming soon again is not deleted by the launch before");
  for (const [what, cursor, again] of [["every email went", 2, "new@example.com"], ["it stopped after the first, who joins again", 1, "dana@example.com"]] as const) {
    const s = await leftBehind(cursor);
    let joinedAgain = 0;
    let refused = 0;
    const back = place(7, 0);
    await oneByOne(run, {
      after: async () => {
        if (joinedAgain) return;
        if ((await openSoon(await s.current(), s.pid)) === "busy") {
          refused += 1;
          return;
        }
        joinedAgain += 1;
        redis.run(["HSET", s.at, again, back]);
      },
    });
    is(`${what}: refused until it ended, then marked, and the new place stays`, [refused > 0, joinedAgain, redis.run(["HGET", s.at, again])], [true, 1, back]);
  }

  part("Review of #6140, finding 2: a launch is not said ended until its addresses are confirmed gone");
  const takes = (command: Command) => command[0] === "EVAL" && String(command[1]).startsWith("-- marktmorgen:hash-take");
  for (const [what, cursor, left] of [["every email went", 2, []], ["it stopped after the first", 1, ["hal@example.com", "still@example.com"]]] as const) {
    for (const [how, refuse, shape] of [["refused", (command: Command) => takes(command) || (command[0] === "DEL" && command.length > 2), false], ["answered in another shape", () => false, true]] as const) {
      const s = await leftBehind(cursor);
      const pipeline = redis.pipeline;
      if (shape) redis.pipeline = (async (commands: Command[]) => (commands.some(takes) ? commands.map(() => 42) : pipeline.call(redis, commands))) as typeof redis.pipeline;
      is(`${what}, ${how}: the run goes on to the other launches`, await oneByOne(run, { refuse }).catch(() => "threw"), 0);
      redis.pipeline = pipeline;
      is("the launch still waits, its list whole, and the product cannot be marked coming soon", [inJobs(s.sid, s.pid), s.ended().finished, redis.run(["HLEN", s.at]), await openSoon(await s.current(), s.pid)], [1, 0, 3, "busy"]);
      await run();
      is("the next run ends it, and only who was not emailed is left", [inJobs(s.sid, s.pid), s.ended().finished > 0, redis.run(["HKEYS", s.at]), redis.run(["EXISTS", `${s.at}:send`])], [0, true, left, 0]);
      is("and the product can be marked again", await openSoon(await s.current(), s.pid), "soon");
    }
  }
  {
    // One of two places taken, the other refused: the first gives its room back once, and the launch waits for the second.
    const s = await leftBehind(2, 2);
    redis.run(["SET", `${s.at}:job`, JSON.stringify({ ...s.job, handle: "nobody-here", total: 3, cursor: 2, sent: 2 })]);
    redis.run(["RPUSH", `${s.at}:send`, "last@example.com"]);
    const before = Number(s.slot());
    const pipeline = redis.pipeline;
    redis.pipeline = (async (commands: Command[]) => {
      const answers = commands.some(takes) ? [...(await pipeline.call(redis, commands.slice(0, 1))), 42] : await pipeline.call(redis, commands);
      return answers;
    }) as typeof redis.pipeline;
    await run();
    redis.pipeline = pipeline;
    is("one of two gone: it waits, and that one's room is back", [inJobs(s.sid, s.pid), s.ended().finished, redis.run(["HKEYS", s.at]), before - Number(s.slot())], [1, 0, ["hal@example.com", "still@example.com"], dataBytes(["dana@example.com", place(0, 5)], 1) + linkBytes(s, "dana@example.com", 0)]);
    await run();
    is("the next run takes the other", [inJobs(s.sid, s.pid), s.ended().finished > 0, redis.run(["HKEYS", s.at])], [0, true, ["still@example.com"]]);
  }
  /** The one command that ends a launch: its script, for the record at `at`. */
  const ends = (at: string, command: Command) => command[0] === "EVAL" && command[1] === WAITLIST_LAUNCH_END && command[3] === `${at}:job`;
  const confirmedStore = async () => {
    const s = await makeStore();
    const at = `nl:wl:${s.sid}:${s.pid}`;
    for (const [i, email] of people.entries()) redis.run(["HSET", at, email, place(i, 1)]);
    return { ...s, at, member: `${s.sid}|${s.pid}`, job: () => JSON.parse(String(redis.run(["GET", `${at}:job`]) ?? "null")) as { started: number; finished: number; total: number } | null };
  };
  /** Runs `work` with the trip that ends the launch at `at` answered by `said`, which may ask the database first (`really`). */
  const endAnswers = async <T,>(at: string, said: (really: () => Promise<unknown[]>) => Promise<unknown[]>, work: () => Promise<T>): Promise<{ result: T; logged: number }> => {
    const pipeline = redis.pipeline;
    const error = console.error;
    let logged = 0;
    console.error = (...words: unknown[]) => {
      if (String(words[0]).startsWith("ending a waitlist launch")) logged += 1;
    };
    redis.pipeline = (async (commands: Command[]) => (commands.some((command) => ends(at, command)) ? said(() => pipeline.call(redis, commands)) : pipeline.call(redis, commands))) as typeof redis.pipeline;
    try {
      return { result: await work(), logged };
    } finally {
      redis.pipeline = pipeline;
      console.error = error;
    }
  };
  const lost = async (): Promise<unknown[]> => {
    throw new Error("Redis error: a stand-in for a trip with no answer");
  };
  for (const [what, said, ran] of [
    ["refused", lost, false],
    ["done, its answer lost", async (really: () => Promise<unknown[]>) => really().then(lost), true],
    ["answered with nothing", async () => [], false],
    ["answered with none", async () => [null], false],
    ["answered with a text", async () => ["1"], false],
    ["answered twice", async () => [1, 1], false],
    ["answered as another record's", async () => [0], false],
  ] as const) {
    // The end not confirmed, in a run with another launch after it, then asked again.
    const s = await confirmedStore();
    const other = await confirmedStore();
    // The first case sends its emails in this run; in the others they have gone, as the test's emails would run out.
    const emails = what === "refused" ? 4 : 0;
    for (const one of [s, other]) {
      await launch(await one.current(), one.product, { note: "", address: ADDRESS });
      if (!emails) redis.run(["SET", `${one.at}:job`, JSON.stringify({ ...one.job(), cursor: 2, sent: 2 })]);
    }
    batches.length = 0;
    const { result, logged } = await endAnswers(s.at, said, () => run().catch(() => "threw"));
    is(`its end ${what}: said in the log, and the run's other launch is sent and ended`, [result, logged, inJobs(other.sid, other.pid), Number(other.job()?.finished) > 0], [emails, 1, 0, true]);
    is(ran ? "it is ended" : "it waits on the queue, unfinished, and cannot be marked coming soon", [inJobs(s.sid, s.pid), Number(s.job()?.finished) > 0, await openSoon(await s.current(), s.pid)], ran ? [0, true, "soon"] : [1, false, "busy"]);
    await run();
    is("after the next run it is ended, with nothing sent again and nobody's address left", [inJobs(s.sid, s.pid), Number(s.job()?.finished) > 0, batches.flat().length, redis.run(["EXISTS", s.at]), redis.run(["EXISTS", `${s.at}:send`])], [0, true, emails, 0, 0]);
    is("its record is kept 90 days from its end", Math.abs(Number(redis.run(["TTL", `${s.at}:job`])) - 90 * 86_400) <= 60, true);
    is("and the product can be marked coming soon again", await openSoon(await s.current(), s.pid), "soon");
  }
  for (const [by, begin] of [
    ["the end of its emails", async () => {}],
    // A launch ended by the code before, in more than one step, and left on the queue; and one whose record is gone.
    ["a run that finds it ended", async (s: { at: string; member: string }) => {
      await run();
      redis.run(["SADD", JOBS, s.member]);
      redis.run(["RPUSH", `${s.at}:send`, "dana@example.com"]);
    }],
    ["a run that finds no record", async (s: { at: string; member: string }) => {
      await run();
      redis.run(["DEL", `${s.at}:job`]);
      redis.run(["SADD", JOBS, s.member]);
    }],
  ] as const) {
    // Launched again as soon as that is not refused, looked at after each command of the run.
    const s = await confirmedStore();
    await launch(await s.current(), s.product, { note: "", address: ADDRESS });
    await begin(s);
    let again: unknown = null;
    let refused = 0;
    await oneByOne(run, {
      after: async () => {
        if (again || refused > 50) return;
        // Only once the launch before it has read its record.
        if ((refused += 1) < 2) return;
        redis.run(["HSET", s.at, "new@example.com", place(8, 1)]);
        const said = await launch(await s.current(), s.product, { note: "", address: ADDRESS });
        if (said.ok) again = said;
        else redis.run(["HDEL", s.at, "new@example.com"]);
      },
    });
    is(`launched again during ${by}: the new one is whole, on the queue`, [again, s.job()?.finished, inJobs(s.sid, s.pid), redis.run(["LRANGE", `${s.at}:send`, 0, -1])], [{ ok: true, total: 1 }, 0, 1, ["new@example.com"]]);
    batches.length = 0;
    await run();
    is("and the next run sends it and ends it", [batches.flat().flatMap((message) => message.to), Number(s.job()?.finished) > 0, inJobs(s.sid, s.pid)], [["new@example.com"], true, 0]);
  }
  {
    // One left on the queue by the code before, with its send list: the next run takes what is left of it.
    const s = await confirmedStore();
    await launch(await s.current(), s.product, { note: "", address: ADDRESS });
    await run();
    const ended = redis.run(["GET", `${s.at}:job`]);
    redis.run(["RPUSH", `${s.at}:send`, ...people]);
    redis.run(["SADD", JOBS, s.member]);
    await run();
    is("found ended: its addresses go, its record as it was, off the queue", [redis.run(["EXISTS", `${s.at}:send`]), redis.run(["GET", `${s.at}:job`]) === ended, inJobs(s.sid, s.pid)], [0, true, 0]);
  }
  {
    // The same for a launch with nobody to email, ended at once.
    const s = await makeStore();
    const at = `nl:wl:${s.sid}:${s.pid}`;
    const ended = () => Number(JSON.parse(String(redis.run(["GET", `${at}:job`]))).finished) > 0;
    const go = async () => launch(await s.current(), s.product, { note: "", address: "" }).catch(() => "threw");
    redis.run(["HSET", at, "still@example.com", place(1, 0)]);
    is("nobody to email, and its end refused: launched, still on the queue", [(await endAnswers(at, lost, go)).result, inJobs(s.sid, s.pid), ended()], [{ ok: true, total: 0 }, 1, false]);
    await run();
    is("the next run finishes it", [inJobs(s.sid, s.pid), ended()], [0, true]);
    is("nobody to email: ended at once, off the queue", [await go(), inJobs(s.sid, s.pid), ended()], [{ ok: true, total: 0 }, 0, true]);
    // Its record gone while it was ending (the product was deleted): it is not made again, and it leaves the queue.
    const { logged } = await endAnswers(at, async (really) => {
      redis.run(["DEL", `${at}:job`]);
      return really();
    }, go);
    is("its record deleted while it ended: not made again, and off the queue", [redis.run(["EXISTS", `${at}:job`]), inJobs(s.sid, s.pid), logged], [0, 0, 0]);
  }
  {
    // The script by itself: what it answers, writes and bills, as scripts/test_waitlist_count_redis.py asks a real Redis.
    const keys = ["t:end:job", "t:end:send", "t:end:jobs"];
    for (const [what, held, answer, calls, left] of [
      ["the record as it was read", "was", 1, WAITLIST_LAUNCH_END_CALLS, ["ended", 0, ["b"]]],
      ["another record", "new", 0, 1, ["new", 1, ["a", "b"]]],
      ["no record", null, 1, WAITLIST_LAUNCH_END_CALLS - 1, [null, 0, ["b"]]],
    ] as const) {
      redis.run(["DEL", ...keys]);
      if (held) redis.run(["SET", keys[0], held]);
      redis.run(["RPUSH", keys[1], "one@example.com"]);
      redis.run(["SADD", keys[2], "a", "b"]);
      const before = redis.scriptCalls;
      is(`${what}: ${answer}`, [redis.run(["EVAL", WAITLIST_LAUNCH_END, 3, ...keys, "was", "ended", 60, "a"]), redis.scriptCalls - before], [answer, calls]);
      is("what is left", [redis.run(["GET", keys[0]]), redis.run(["EXISTS", keys[1]]), (redis.run(["SMEMBERS", keys[2]]) as string[]).sort()], left);
    }
    redis.run(["DEL", ...keys]);
    is("it makes at most WAITLIST_LAUNCH_END_CALLS calls", (WAITLIST_LAUNCH_END.match(/redis\.call\(/g) ?? []).length, WAITLIST_LAUNCH_END_CALLS);
  }

  part("Review of #6140, finding 4: a launch whose store let go of its address gives its places' room back");
  for (const [what, cursor, stays] of [["every email went", 2, []], ["it stopped after the first", 1, [1, 2]]] as const) {
    const s = await leftBehind(cursor);
    const everyone = [...people, "still@example.com"];
    const link = (i: number) => linkBytes(s, everyone[i], i);
    const held = (i: number) => dataBytes([everyone[i], place(i, i < 2 ? 5 : 0)], 1) + link(i);
    is("(their room is counted)", Number(s.slot()), held(0) + held(1) + held(2));
    await run();
    const gone = [0, 1, 2].filter((i) => !(stays as readonly number[]).includes(i));
    const month = `~${new Date(Date.now() + WAIT_SECONDS * 1000).toISOString().slice(0, 7)}`;
    is(`${what}: only the places left are counted`, Number(s.slot() ?? 0), stays.reduce<number>((sum, i) => sum + held(i), 0));
    is("the links to leave, still in their emails, are counted until they expire", Number(redis.run(["HGET", s.room, month])), gone.reduce((sum, i) => sum + link(i), 0));
  }
  {
    const s = await leftBehind(2);
    const other = await makeStore();
    redis.run(["SET", `${s.at}:job`, JSON.stringify({ ...s.job, handle: other.handle, cursor: 2, sent: 2 })]);
    const taken = JSON.stringify(redis.run(["HGETALL", `nl:data:${(await other.current()).sid}`]));
    await run();
    is("another store has the address now: the room given back is the launch's own store's", [s.slot(), JSON.stringify(redis.run(["HGETALL", `nl:data:${(await other.current()).sid}`])) === taken], [null, true]);
    // The id leads to a store with other lists: never that one's room.
    const wrong = await leftBehind(2);
    redis.run(["SET", `${wrong.at}:job`, JSON.stringify({ ...wrong.job, handle: "nobody-here", storeId: (await other.current()).sid, cursor: 2, sent: 2 })]);
    await run();
    is("an id of another store gives that one nothing", [wrong.ended().finished > 0, JSON.stringify(redis.run(["HGETALL", `nl:data:${(await other.current()).sid}`])) === taken], [true, true]);
  }
  {
    const s = await leftBehind(2);
    const pipeline = redis.pipeline;
    const id = `nl:store:id:${(await s.current()).sid}`;
    redis.pipeline = (async (commands: Command[]) => (commands[0]?.[0] === "GET" && commands[0][1] === id ? [42] : pipeline.call(redis, commands))) as typeof redis.pipeline;
    await run();
    redis.pipeline = pipeline;
    is("its store read in an unknown shape: it waits, with nothing deleted", [inJobs(s.sid, s.pid), s.ended().finished, redis.run(["HLEN", s.at])], [1, 0, 3]);
    // The store moves to another email between the two reads: its id leads to a record that is not there anymore.
    const owned = ownerKey(s.owner);
    let asked = false;
    redis.pipeline = (async (commands: Command[]) => {
      const answers = await pipeline.call(redis, commands);
      if (commands[0]?.[0] === "GET" && commands[0][1] === owned && asked) return [null];
      asked = asked || (commands[0]?.[0] === "GET" && commands[0][1] === id);
      return answers;
    }) as typeof redis.pipeline;
    await run();
    redis.pipeline = pipeline;
    is("its store moving between the two reads: it waits, its places and their room as they were", [asked, inJobs(s.sid, s.pid), s.ended().finished, redis.run(["HLEN", s.at]), Number(s.slot()) > 0], [true, 1, 0, 3, true]);
    // Deleted for good: its launch ends, and no room is made for it again.
    redis.run(["DEL", id]);
    redis.run(["DEL", s.room]);
    await run();
    is("its store gone: it ends, its addresses go, and no room is made again", [inJobs(s.sid, s.pid), s.ended().finished > 0, redis.run(["EXISTS", s.at]), redis.run(["EXISTS", s.room])], [0, true, 0, 0]);
    // A record from before the id was kept in it.
    const old = await leftBehind(2);
    const { storeId, ...before } = old.job;
    is("(the record keeps the store's id)", storeId, (await old.current()).sid);
    is("(anything but a text there is no id)", [parseJob(JSON.stringify({ ...before, storeId: 42 }))?.storeId, parseJob(JSON.stringify(before))?.storeId], ["", ""]);
    redis.run(["SET", `${old.at}:job`, JSON.stringify({ ...before, cursor: 2, sent: 2 })]);
    await run();
    is("a record without the id ends as well", [inJobs(old.sid, old.pid), old.ended().finished > 0, redis.run(["EXISTS", old.at])], [0, true, 0]);
  }

  part("The held runs' commands are in the cost registry");
  is("LAUNCH_HOLD_SECONDS is explained in NOT_A_COST", typeof NOT_A_COST.LAUNCH_HOLD_SECONDS, "string");
}

main()
  .then(done)
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
