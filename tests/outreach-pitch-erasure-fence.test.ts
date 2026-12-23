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
import { type PageReader, editPitch, listPitches, saveSender, setPitchStatus, startPitch } from "@/lib/outreach";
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
