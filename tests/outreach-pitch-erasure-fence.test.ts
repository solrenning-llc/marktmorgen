/**
 * A pitch that was being written, edited or marked while its store was erased is never put back (#5238, #5239, Codex
 * X5). It carries the business's address, the creator's private words and their postal address, and it was written by a
 * plain HSET after a read, seconds later for a new one: the writing job runs in between.
 *
 * Synthetic store, Redis and model only.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { ERASING_KEY, claimHandle, ensureStatsId, ensureStoreId, erasingField, setSubscription, storeForEmail, storeIdCommand, storeRef } from "@/lib/store";
import { type PageReader, dropPitch, editPitch, linkKey, listPitches, saveSender, setPitchStatus, startPitch, stopFromLink } from "@/lib/outreach";
import { MAX_PITCHES } from "@/lib/outreach-rules";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";

process.env.ANTHROPIC_API_KEY = `sk-ant-api03-${"x".repeat(40)}`;
const NOW = Math.floor(Date.now() / 1000) - 86_400;
const OWNER = "pitch-fence@example.com";
const INPUT = { goal: "sponsor" as const, country: "US", isCompany: false, page: "https://copperoak.com/partners", email: "partnerships@copperoak.com", company: "Copper & Oak", about: "Pans.", notes: "Recipes." };
const reader = (async (url: string) => (url === INPUT.page ? { url, html: "<p>Creators: write to partnerships@copperoak.com</p>" } : null)) as PageReader;

/** Run while the model writes, which is when an erasure has its seconds. */
let whileWriting: () => void | Promise<void> = () => {};
globalThis.fetch = (async (input: string | URL | Request) => {
  if (new URL(String(input)).hostname !== "api.anthropic.com") return new Response("{}", { status: 404 });
  await whileWriting();
  const text = '{"subject": "A recipe video with your pans", "body": "Hi,\\n\\nI post three family recipes a week.\\n\\nWould a recipe video with your pans be of interest?"}';
  return new Response(JSON.stringify({ content: [{ type: "text", text }] }), { status: 200 });
}) as typeof fetch;

async function fresh() {
  whileWriting = () => {};
  redis.clear();
  if (!(await claimHandle(OWNER, "pitch-fence", "Harbor Kitchen", "")).ok) throw new Error("no store");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_PitchFence01", subscriptionId: "sub_PitchFence01", active: true, tier: "pro", trialEnds: 0, period: paidPeriod(Date.now(), { behind: 30, ahead: 300 }) });
  const store = (await storeForEmail(OWNER))!;
  await saveSender(store, { name: "Jenny Park", address: "PO Box 12, Columbus, OH 43004, USA" });
  return store;
}
type Shop = Awaited<ReturnType<typeof fresh>>;

const outreachKeys = () => [...(redis as unknown as { data: Map<string, unknown> }).data.keys()].filter((key) => key.startsWith("nl:outreach:")).sort();
/** The store's erasure: begun (its mark) or done (its id gone), and its outreach keys removed. */
async function erase(store: Shop, how: "gone" | "erasing") {
  if (how === "gone") redis.run(["DEL", storeIdCommand(store.sid)[1]]);
  else redis.run(["HSET", ERASING_KEY, await erasingField(storeRef(store)), "1"]);
  for (const key of outreachKeys()) redis.run(["DEL", key]);
}
/** Runs `then` once, just before the first command that writes a pitch. */
async function beforeTheWrite<T>(then: () => void | Promise<void>, work: () => Promise<T>): Promise<T> {
  const real = redis.pipeline;
  let armed = true;
  redis.pipeline = async (commands) => {
    if (armed && commands.some((c) => c[0] === "HSET" || (c[0] === "EVAL" && String(c[1]).startsWith("-- marktmorgen:outreach-pitch-")))) {
      armed = false;
      await then();
    }
    return real.call(redis, commands);
  };
  try {
    return await work();
  } finally {
    redis.pipeline = real;
  }
}
async function drafted(store: Shop) {
  const made = await startPitch(store, INPUT, { reader, now: NOW });
  if (!made.ok) throw new Error(`not written: ${made.reason}`);
  return made.pitch;
}

for (const how of ["gone", "erasing"] as const) {
  test(`a draft being written when its store is ${how} is not kept, nor its stop link, nor the day's count`, async () => {
    const store = await fresh();
    whileWriting = () => erase(store, how);
    assert.deepEqual(await startPitch(store, INPUT, { reader, now: NOW }), { ok: false, reason: "unavailable" });
    assert.deepEqual(outreachKeys(), []);
  });

  test(`an edit read before its store is ${how} does not put the draft back`, async () => {
    const store = await fresh();
    const { id } = await drafted(store);
    assert.equal(await beforeTheWrite(() => erase(store, how), () => editPitch(store, id, "New subject", "New body")), null);
    assert.deepEqual(outreachKeys(), []);
  });

  for (const status of ["stopped", "sent"] as const) {
    test(`a mark "${status}" read before its store is ${how} does not put the draft back`, async () => {
      const store = await fresh();
      const { id } = await drafted(store);
      assert.equal(await beforeTheWrite(() => erase(store, how), () => setPitchStatus(store, id, status)), null);
      assert.deepEqual(outreachKeys(), []);
    });
  }
}

test("a store from before ids: its own record is the fence, and another store's under the same key is not", async () => {
  const store = await fresh();
  const old = { ...store, sid: "" };
  const made = await startPitch(old, INPUT, { reader, now: NOW });
  assert.equal(made.ok, true);
  whileWriting = async () => {
    await erase(store, "gone");
    const { ownerKey } = await import("@/lib/store");
    redis.run(["SET", await ownerKey(storeRef(old)), JSON.stringify({ statsId: "f".repeat(32) })]);
  };
  assert.deepEqual(await startPitch(old, INPUT, { reader, now: NOW + 60 }), { ok: false, reason: "unavailable" });
  assert.deepEqual(outreachKeys(), []);
});

test("an edit over a pitch marked sent meanwhile leaves it sent", async () => {
  const store = await fresh();
  const { id, subject } = await drafted(store);
  const sent = () => setPitchStatus(store, id, "sent", NOW + 10).then(() => undefined);
  assert.equal(await beforeTheWrite(sent, () => editPitch(store, id, "New subject", "New body")), null);
  assert.deepEqual((await listPitches(store)).map((p) => [p.status, p.subject]), [["sent", subject]]);
});

test("two edits at once: the later one is kept, and neither is said saved over a change it did not read", async () => {
  const store = await fresh();
  const { id } = await drafted(store);
  const first = () => editPitch(store, id, "First subject", "").then(() => undefined);
  const next = await beforeTheWrite(first, () => editPitch(store, id, "", "Second body"));
  assert.deepEqual([next?.subject, next?.body], ["First subject", "Second body"]);
  assert.deepEqual((await listPitches(store)).map((p) => [p.subject, p.body]), [["First subject", "Second body"]]);
});

test("a pitch that changes before every write is not said edited", async () => {
  const store = await fresh();
  const { id } = await drafted(store);
  const real = redis.pipeline;
  let n = 0;
  redis.pipeline = async (commands) => {
    if (commands[0]?.[0] === "EVAL" && String(commands[0][1]).startsWith("-- marktmorgen:outreach-pitch-if-read:")) {
      const key = `nl:outreach:${store.statsId}:pitches`;
      redis.run(["HSET", key, id, JSON.stringify({ ...JSON.parse(String(redis.run(["HGET", key, id]))), foundAt: NOW + ++n })]);
    }
    return real.call(redis, commands);
  };
  try {
    await assert.rejects(() => editPitch(store, id, "New subject", ""));
  } finally {
    redis.pipeline = real;
  }
  assert.equal(n, 3);
});

test("a live store: a second draft takes the first one's place, with the first one's stop link closed", async () => {
  const store = await fresh();
  const first = await drafted(store);
  const second = await startPitch(store, INPUT, { reader, now: NOW + 60 });
  if (!second.ok) throw new Error(second.reason);
  assert.deepEqual((await listPitches(store)).map((p) => p.id), [second.pitch.id]);
  const day = new Date(NOW * 1000).toISOString().slice(0, 10);
  const later = new Date((NOW + 60) * 1000).toISOString().slice(0, 10);
  const links = outreachKeys().filter((key) => key.startsWith("nl:outreach:stoplink:"));
  assert.deepEqual(links, [`nl:outreach:stoplink:${second.pitch.stop}`]);
  assert.notEqual(second.pitch.stop, first.stop);
  const counts = outreachKeys().filter((key) => key.includes(":day:"));
  assert.equal(counts.reduce((sum, key) => sum + Number(redis.run(["GET", key])), 0), 2);
  assert.equal(counts.length, day === later ? 1 : 2);
  assert.ok(Number(redis.run(["TTL", counts[0]])) > 0);
});

const pitchesKey = (store: Shop) => `nl:outreach:${store.statsId}:pitches`;
/** Everything the store keeps of its pitches, read as it is. */
const kept = (store: Shop) => [redis.run(["HGETALL", pitchesKey(store)]), outreachKeys()];
const roomUsed = (store: Shop) => redis.run(["HGETALL", `nl:data:${store.sid}`]);

for (const change of ["marked sent", "edited"] as const) {
  test(`a draft ${change} while the one that would take its place is written stays, with its stop link`, async () => {
    const store = await fresh();
    const { id, stop } = await drafted(store);
    let then: unknown;
    whileWriting = async () => {
      await (change === "edited" ? editPitch(store, id, "My own subject", "") : setPitchStatus(store, id, "sent", NOW + 10));
      then = kept(store);
    };
    assert.deepEqual(await startPitch(store, INPUT, { reader, now: NOW + 60 }), { ok: false, reason: "unavailable" });
    assert.deepEqual(kept(store), then);
    assert.equal(typeof redis.run(["GET", linkKey(stop)]), "string");
  });
}

test("the oldest of a full list, answered while a new one is written, is not pushed out", async () => {
  const store = await fresh();
  const { id } = await drafted(store);
  await setPitchStatus(store, id, "sent", NOW + 10);
  const old = JSON.parse(String(redis.run(["HGET", pitchesKey(store), id]))) as Record<string, unknown>;
  for (let i = 1; i < MAX_PITCHES; i += 1) redis.run(["HSET", pitchesKey(store), `other${i}`, JSON.stringify({ ...old, id: `other${i}`, domain: `other${i}.com`, status: "replied" })]);
  redis.run(["HSET", pitchesKey(store), id, JSON.stringify({ ...old, domain: "first.com" })]);
  whileWriting = () => setPitchStatus(store, id, "deal", NOW + 20).then(() => undefined);
  assert.deepEqual(await startPitch(store, INPUT, { reader, now: NOW + 60 }), { ok: false, reason: "unavailable" });
  const now = await listPitches(store);
  assert.deepEqual([now.length, now.find((p) => p.id === id)?.status], [MAX_PITCHES, "deal"]);
});

for (const everyone of [false, true]) {
  test(`a business that asks ${everyone ? "every store" : "this store"} to stop while a new pitch to it is written gets none`, async () => {
    const store = await fresh();
    const { id } = await drafted(store);
    await dropPitch(store, id);
    const before = [roomUsed(store), outreachKeys()];
    const stops = everyone ? "nl:outreach:stop:all" : `nl:outreach:${store.statsId}:stop`;
    whileWriting = () => void redis.run(["SADD", stops, "copperoak.com"]);
    assert.deepEqual(await startPitch(store, INPUT, { reader, now: NOW }), { ok: false, reason: "stopped" });
    redis.run(["DEL", stops]);
    assert.deepEqual([await listPitches(store), roomUsed(store), outreachKeys()], [[], ...before]);
  });
}

test("a draft marked sent while it is taken away stays, with its stop link", async () => {
  const store = await fresh();
  const { id, stop } = await drafted(store);
  assert.equal(await beforeTheWrite(() => setPitchStatus(store, id, "sent", NOW + 10).then(() => undefined), () => dropPitch(store, id)), false);
  assert.deepEqual([(await listPitches(store)).map((p) => p.status), typeof redis.run(["GET", linkKey(stop)])], [["sent"], "string"]);
});

test("a draft edited while it is taken away goes, with its stop link", async () => {
  const store = await fresh();
  const { id, stop } = await drafted(store);
  assert.equal(await beforeTheWrite(() => editPitch(store, id, "My own subject", "").then(() => undefined), () => dropPitch(store, id)), true);
  assert.deepEqual([await listPitches(store), redis.run(["GET", linkKey(stop)])], [[], null]);
  assert.equal(await dropPitch(store, id), false);
});

for (const everyone of [false, true]) {
  test(`a stop pressed as the store is erased leaves nothing of the store${everyone ? ", and still closes the business to every other" : ""}`, async () => {
    const store = await fresh();
    const { stop } = await drafted(store);
    const real = redis.pipeline;
    // Erased just before the stop is written, after the link and the pitch were read.
    redis.pipeline = async (commands) => {
      if (commands.some((c) => c[0] === "SADD" || String(c[1]).startsWith("-- marktmorgen:outreach-stop-live:"))) await erase(store, "gone");
      return real.call(redis, commands);
    };
    try {
      assert.equal(await stopFromLink(stop, everyone), true);
    } finally {
      redis.pipeline = real;
    }
    assert.deepEqual(outreachKeys(), everyone ? ["nl:outreach:stop:all"] : []);
  });
}

for (const old of ["a store from before ids", "a link written before it kept the store's id"]) {
  test(`${old}: a stop is kept and said done`, async () => {
    const store = await fresh();
    const made = await startPitch(old.startsWith("a store") ? { ...store, sid: "" } : store, INPUT, { reader, now: NOW });
    if (!made.ok) throw new Error(made.reason);
    const link = JSON.parse(String(redis.run(["GET", linkKey(made.pitch.stop)]))) as Record<string, unknown>;
    if (old.startsWith("a store")) assert.equal(link.i, "");
    else redis.run(["SET", linkKey(made.pitch.stop), JSON.stringify({ ...link, i: undefined })]);
    assert.equal(await stopFromLink(made.pitch.stop, false), true);
    assert.equal(redis.run(["SISMEMBER", `nl:outreach:${store.statsId}:stop`, "copperoak.com"]), 1);
  });
}
