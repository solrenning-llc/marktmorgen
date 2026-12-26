/**
 * A meeting's record, its place in the retry queue, the store's place among those with meetings to come and the
 * studio's list of problems are never written back for a store erased while Google or Zoom was answering, or right
 * before the write reached Redis (issue #5230, Codex L). They hold the guests' addresses, the title (which names the
 * buyer) and the link. The real functions run with a synthetic Zoom.
 */
import { claimHandle, closeStoreRecord, ensureStatsId, ERASING_KEY, erasingField, moveAccount, storeForEmail, storeRef, type Store } from "@/lib/store";
import { logProblem } from "@/lib/meet-connect";
import { finishConsent } from "@/lib/meet-connect";
import { MEET_STORES, cancelMeeting, keepLiveMeetStore, leaveMeeting, meetingFor, moveMeeting, retryRecord, type MeetingAsk } from "@/lib/meet-links";
import { MEET_QUEUE, readRecord, recordKey, writeRecord, type MeetRecord } from "@/lib/meet-records";
import { storeLiveFence } from "@/lib/store-live-cache";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.NIMBUS_DATA_KEY = "synthetic-meeting-record-erasure-key-not-for-production";
process.env.ZOOM_CLIENT_ID = "synthetic-client";
process.env.ZOOM_CLIENT_SECRET = "synthetic-secret";
process.env.ZOOM_WEBHOOK_SECRET_TOKEN = "synthetic-webhook-secret";

type Command = (string | number)[];
const OWNER = "meeting-record-erasure@example.com";
const GUEST = "guest.meeting-record@example.com";
const SCOPE = "c:meeting-record:b:cs_test_meeting_record";
const DAY = 86_400_000;
const real = redis.pipeline.bind(redis);
const PRIVATE = ["nl:meet:r:", "nl:meet:q", "nl:meet:log:", "nl:meet:stores"];
const held = () => redis.keys().filter((k) => PRIVATE.some((p) => k.startsWith(p)));
let atProvider: (() => Promise<void>) | null = null;
let atCommit: (() => Promise<void>) | null = null;
let failing = false;

redis.pipeline = (async (commands: Command[]) => {
  const writing = commands.some((c) => ["SET", "ZADD", "EVAL", "LPUSH"].includes(String(c[0])) && c.some((v) => PRIVATE.some((p) => String(v).startsWith(p))));
  if (writing && atCommit) {
    const hook = atCommit;
    atCommit = null;
    await hook();
  }
  return real(commands);
}) as typeof redis.pipeline;

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const method = init?.method ?? "GET";
  const json = (status: number, value: unknown) => new Response(status === 204 ? null : JSON.stringify(value), { status });
  if (url.hostname === "zoom.us" && url.pathname === "/oauth/token") {
    return json(200, { access_token: "access", refresh_token: "refresh", expires_in: 3600, scope: "meeting:write:meeting meeting:read:meeting user:read:user" });
  }
  if (url.hostname === "api.zoom.us" && url.pathname === "/v2/users/me") {
    return json(200, { id: "synthetic-user", email: "provider@example.com", first_name: "Synthetic", last_name: "Owner" });
  }
  if (url.hostname === "api.zoom.us") {
    if (atProvider) {
      const hook = atProvider;
      atProvider = null;
      await hook();
    }
    if (failing) return json(500, { message: "down" });
    return method === "POST" ? json(201, { id: 86_000_000_001, join_url: "https://us05web.zoom.us/j/86000000001?pwd=synthetic" }) : json(204, null);
  }
  throw new Error("Unexpected request in a synthetic test: " + url.hostname + url.pathname);
}) as typeof fetch;

async function fixture(): Promise<Store> {
  redis.clear();
  atProvider = atCommit = null;
  failing = false;
  if (!(await claimHandle(OWNER, "meet-record-erasure", "Synthetic", "")).ok) throw new Error("claim failed");
  await ensureStatsId(OWNER);
  const store: Store = { ...(await storeForEmail(OWNER))!, callsId: "d".repeat(32) };
  const connected = await finishConsent("zoom", {
    statsId: store.statsId!, store, code: "synthetic", verifier: "v".repeat(43), by: OWNER, owner: { email: OWNER, handle: store.handle }, startedAt: Date.now(),
  });
  if (!connected.ok) throw new Error("set-up failed");
  return store;
}

const ask = (store: Store): MeetingAsk => ({
  store, provider: "zoom", scope: SCOPE, group: false, product: "call", session: "cs_test_meeting_record", title: `Call with ${GUEST}`, description: "",
  start: Date.now() + 5 * DAY, end: Date.now() + 5 * DAY + 1_800_000, tz: "UTC", guest: GUEST, fallback: async () => "https://example.com/room",
});

type State = "closed" | "erasing" | "legacy-replaced";
async function erase(store: Store, state: State): Promise<void> {
  if (held().length) await real([["DEL", ...held()]]);
  if (state === "erasing") {
    await real([["HSET", ERASING_KEY, await erasingField(storeRef(store)), "1"]]);
    return;
  }
  if (!(await closeStoreRecord(store))) throw new Error("close failed");
  if (state === "legacy-replaced") {
    if (!(await claimHandle(OWNER, "meet-record-next", "Next", "")).ok) throw new Error("next store failed");
    await ensureStatsId(OWNER);
  }
}

const put = async (store: Store, over: Partial<MeetRecord>): Promise<void> => {
  const base = await meetingFor(ask(store));
  if ((await writeRecord({ ...base, ...over }, await storeLiveFence(store))) !== "kept") throw new Error("set-up record failed");
};
/** What is written of the record: what it holds without its times, whether it waits for another try, and the store's place. */
const seenNow = async () => {
  const r = await readRecord(SCOPE);
  return [r && [r.link, r.made, r.gone, r.todo, r.guests, r.end - r.start], redis.run(["ZSCORE", MEET_QUEUE, SCOPE]) !== null, redis.run(["ZCARD", MEET_STORES])];
};
const at = () => Date.now() + 6 * DAY;

/** Each way a record is written, what is there before it, and what it answers for a store that is gone. */
const WAYS: { name: string; phases: ("provider" | "commit")[]; before?: (store: Store) => Promise<void>; fails?: boolean; run: (store: Store) => Promise<unknown>; gone: (outcome: unknown) => unknown }[] = [
  { name: "a booking's meeting made", phases: ["provider", "commit"], run: (s) => meetingFor(ask(s)), gone: (o) => (o as MeetRecord).link.startsWith("https://us05web.zoom.us/") },
  { name: "a booking's meeting that could not be made", phases: ["provider", "commit"], fails: true, run: (s) => meetingFor(ask(s)), gone: (o) => (o as MeetRecord).link === "https://example.com/room" },
  {
    name: "a guest added to a group's record", phases: ["commit"], before: (s) => put(s, { provider: "google", made: false, todo: "create", next: Date.now() }),
    run: (s) => meetingFor({ ...ask(s), provider: "google", guest: `second.${GUEST}` }), gone: (o) => (o as MeetRecord).guests.length === 2,
  },
  { name: "a guest who left", phases: ["commit"], before: (s) => put(s, {}), run: (s) => leaveMeeting(s, SCOPE, GUEST), gone: (o) => o === null },
  { name: "a move", phases: ["provider", "commit"], before: (s) => put(s, {}), run: (s) => moveMeeting(s, SCOPE, at(), at() + 1_800_000, "UTC"), gone: (o) => o === null },
  { name: "a move Zoom refused", phases: ["provider", "commit"], before: (s) => put(s, {}), fails: true, run: (s) => moveMeeting(s, SCOPE, at(), at() + 1_800_000, "UTC"), gone: (o) => o === null },
  { name: "a refund's removal", phases: ["provider", "commit"], before: (s) => put(s, {}), run: (s) => cancelMeeting(s, SCOPE), gone: (o) => o === null },
  { name: "a refund's removal Zoom refused", phases: ["provider", "commit"], before: (s) => put(s, {}), fails: true, run: (s) => cancelMeeting(s, SCOPE), gone: (o) => o === null },
  {
    name: "a late try that makes the meeting", phases: ["provider", "commit"], before: (s) => put(s, { made: false, id: "", account: "", link: "https://example.com/room", todo: "create", next: Date.now() - 1 }),
    run: (s) => retryRecord(s, SCOPE, async () => 1), gone: (o) => o === null,
  },
  { name: "the store's place among those with meetings to come", phases: ["commit"], run: (s) => keepLiveMeetStore(s, at()), gone: (o) => o === undefined },
];

async function main(): Promise<void> {
  console.error = () => {};
  for (const way of WAYS) {
    part(`${way.name}: a live store`);
    const live = await fixture();
    await way.before?.(live);
    failing = way.fails === true;
    await way.run(live);
    is("written", held().length > 0, true);
    for (const phase of way.phases)
      for (const state of ["closed", "erasing", "legacy-replaced"] as const) {
        const store = await fixture();
        await way.before?.(store);
        failing = way.fails === true;
        // A store from before ids is told from its owner's next one by its statsId alone.
        const seen: Store = state === "legacy-replaced" ? { ...store, sid: "" } : store;
        const land = () => erase(store, state);
        if (phase === "provider") atProvider = land;
        else atCommit = land;
        const outcome = await way.run(seen).catch((error) => error);
        is(`${state} at the ${phase}: the erasure landed`, [atProvider, atCommit], [null, null]);
        is(`${state} at the ${phase}: nothing is written back`, held(), []);
        is(`${state} at the ${phase}: the answer`, way.gone(outcome), true);
      }
    // The owner's address changed instead: the store is the same one, under another ref, and its record is kept.
    for (const phase of way.phases) {
      const still = await fixture();
      await way.before?.(still);
      failing = way.fails === true;
      await way.run(still);
      const usual = await seenNow();
      const store = await fixture();
      await way.before?.(store);
      failing = way.fails === true;
      const move = async () => { if (!(await moveAccount(OWNER, "meeting-record-moved@example.com")).ok) throw new Error("the move failed"); };
      if (phase === "provider") atProvider = move;
      else atCommit = move;
      await way.run(store).catch((error) => error);
      is(`the owner's address changed at the ${phase}: written as for a store that stays`, [atProvider, atCommit, await seenNow()], [null, null, usual]);
    }
  }

  part("A live store's record, queue and list, as before");
  {
    const store = await fixture();
    failing = true;
    const made = await meetingFor(ask(store));
    is("the record reads back whole", await readRecord(SCOPE), made);
    is("it ends 60 days after the call", Math.round(Number(redis.run(["TTL", recordKey(SCOPE)])) / 86_400), 65);
    is("it is queued for its next try", redis.run(["ZSCORE", MEET_QUEUE, SCOPE]), String(made.next));
    is("the problem is listed once", redis.run(["LLEN", `nl:meet:log:${store.statsId}`]), 1);
    failing = false;
    is("the late try makes it", (await retryRecord(store, SCOPE, async () => 1))?.kind, "skipped");
    await writeRecord({ ...made, next: Date.now() - 1 }, await storeLiveFence(store));
    is("once it is due", (await retryRecord(store, SCOPE, async () => 1))?.kind, "switched");
    is("and it leaves the queue", redis.run(["ZSCORE", MEET_QUEUE, SCOPE]), null);
    const member = `${store.callsId}|${store.handle}`;
    await keepLiveMeetStore(store, 9_000);
    await keepLiveMeetStore(store, 5_000);
    is("an earlier booking never lowers the store's place", redis.run(["ZSCORE", MEET_STORES, member]), "9000");
  }

  part("The owner's address changes just before a problem is written down");
  {
    const store = await fixture();
    if (!(await moveAccount(OWNER, "meeting-record-moved@example.com")).ok) throw new Error("the move failed");
    await logProblem(store, "zoom", "Making the meeting", "Zoom did not answer");
    is("it is listed all the same", redis.run(["LLEN", `nl:meet:log:${store.statsId}`]), 1);
  }

  part("An answer that is not known is never taken as written");
  for (const reply of [-1, null, "1", undefined]) {
    const store = await fixture();
    const made = await meetingFor(ask(store));
    const usual = redis.pipeline;
    redis.pipeline = (async (commands: Command[]) => (commands.some((c) => c[0] === "EVAL" && c.includes(recordKey(SCOPE))) ? [reply] : usual(commands))) as typeof redis.pipeline;
    const outcome = await writeRecord(made, await storeLiveFence(store)).catch((error) => error);
    redis.pipeline = usual;
    is(`${String(reply)} throws`, outcome instanceof Error, true);
  }
  {
    const store = await fixture();
    const made = await meetingFor(ask(store));
    const outcome = await writeRecord(made, await storeLiveFence({ ...store, sid: "", statsId: null })).catch((error) => error);
    is("a store that cannot be told from another throws", outcome instanceof Error, true);
  }
}

main().then(done, (error) => { console.log(error); process.exit(1); });
