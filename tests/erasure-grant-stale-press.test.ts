/**
 * A press of an erasure link that read the grant, and wrote what was left of it back after another press finished
 * the same link, revived a used link, up to 60 s past its expiry (#4281, Codex L, transcribed by Claude 1).
 *
 * What is checked:
 *   - press A reads the grant, leaves its stores for later; press B runs to the end and deletes the link in between;
 *     A's write-back then finds the grant changed: the link stays used (nothing written back), and A does not say "more";
 *   - a single press that leaves stores for later keeps exactly them, under the grant's own expiry, never extended to 60 s.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { isValidElement, type ReactNode } from "react";
import { NextRequest } from "next/server";
import DeletePage from "@/app/privacy/delete/page";
import { POST } from "@/app/api/privacy/erase/route";
import { confirmErasure, readErasureLink } from "@/lib/erasure-request";
import { claimHandle, ensureListId, ensureStatsId, ensureStoreId, storeForEmail, type Store } from "@/lib/store";
import { store as redis } from "./redis-stub";

globalThis.fetch = (async () => new Response(JSON.stringify({ object: "list", data: [], has_more: false }), { status: 200 })) as typeof fetch;

const PERSON = "stale-press-person@example.test";
const keyOf = (token: string) => "nl:erase:link:" + createHash("sha256").update("nimbus-erase-link:" + token).digest("hex").slice(0, 40);
/** A press whose clock is already past the press's 40 s: every store is left for later, nothing erased. */
const late = () => Date.now() - 41_000;

async function storeNamed(handle: string): Promise<Store> {
  const owner = `owner@${handle}.example.test`;
  await claimHandle(owner, handle, handle, "");
  await ensureStoreId(owner); await ensureStatsId(owner); await ensureListId(owner);
  return (await storeForEmail(owner))!;
}

/** Whether a command writes the link's key: a plain SET or DEL, or a script naming it as its first key. */
const writes = (key: string) => (c: (string | number)[]) =>
  (["SET", "DEL"].includes(String(c[0]).toUpperCase()) && c[1] === key) || (String(c[0]).toUpperCase() === "EVAL" && c[3] === key);

test("a press that finds its grant changed writes nothing back and does not revive the link", async () => {
  redis.clear();
  const x = await storeNamed("staleprx");
  const y = await storeNamed("staleprey");
  const token = "a".repeat(64);
  const key = keyOf(token);
  const grant = JSON.stringify({ e: PERSON, s: [x.sid, y.sid] });
  redis.run(["SET", key, grant, "EX", 3600]);
  const original = redis.pipeline.bind(redis);
  let other: Awaited<ReturnType<typeof confirmErasure>> | null = null;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (!other && commands.some(writes(key))) {
      // Press B, in another tab, runs to the end before press A's write lands.
      redis.pipeline = original;
      other = await confirmErasure(token);
      redis.pipeline = hook;
    }
    return original(commands);
  }) as typeof redis.pipeline;
  const hook = redis.pipeline;
  let first;
  try {
    first = await confirmErasure(token, late());
  } finally {
    redis.pipeline = original;
  }
  assert.ok(other, "press B ran in between");
  assert.equal((other as { state: string }).state, "done", "press B finished the link");
  assert.equal(redis.run(["GET", key]), null, "the used link is not written back");
  assert.equal(await readErasureLink(token), null, "the used link opens nothing");
  assert.notEqual(first.state, "more", "press A does not say there is more for stores press B finished");
});

test("a single press keeps exactly the stores left, under the grant's own expiry", async () => {
  redis.clear();
  const x = await storeNamed("stalesolox");
  const y = await storeNamed("stalesoloy");
  const token = "b".repeat(64);
  const key = keyOf(token);
  redis.run(["SET", key, JSON.stringify({ e: PERSON, s: [x.sid, y.sid] }), "EX", 30]);
  const result = await confirmErasure(token, late());
  assert.equal(result.state, "more");
  assert.deepEqual(result.later, [x.sid, y.sid]);
  assert.deepEqual((JSON.parse(String(redis.run(["GET", key]))) as { s: string[] }).s, [x.sid, y.sid]);
  const ttl = Number(redis.run(["TTL", key]));
  assert.ok(ttl > 0 && ttl <= 30, `the expiry is the grant's own (30 s), never extended: ${ttl}`);
});

test("a press that finds the link changed, not gone, says what the link holds now and writes nothing", async () => {
  redis.clear();
  const x = await storeNamed("stalehalfx");
  const y = await storeNamed("stalehalfy");
  const token = "c".repeat(64);
  const key = keyOf(token);
  const half = JSON.stringify({ e: PERSON, s: [y.sid] });
  redis.run(["SET", key, JSON.stringify({ e: PERSON, s: [x.sid, y.sid] }), "EX", 3600]);
  const original = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands.some(writes(key))) redis.run(["SET", key, half, "EX", 3000]);
    return original(commands);
  }) as typeof redis.pipeline;
  try {
    assert.deepEqual(await confirmErasure(token, late()), { state: "more", deleted: [], later: [y.sid] });
  } finally {
    redis.pipeline = original;
  }
  assert.equal(redis.run(["GET", key]), half);
});

for (const [label, reply] of [["lost on the way", "lost"], ["no reply", []], ["not a list", null], ["OK", ["OK"]], ["two", [2]], ["two replies", [1, 1]]] as const) {
  test(`a link not known to be kept is "more", never "nothing was deleted" (#4803): ${label}`, async () => {
    redis.clear();
    const x = await storeNamed("staleunknown");
    const token = "d".repeat(64);
    const key = keyOf(token);
    const grant = JSON.stringify({ e: PERSON, s: [x.sid] });
    redis.run(["SET", key, grant, "EX", 3600]);
    const original = redis.pipeline.bind(redis);
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (!commands.some(writes(key))) return original(commands);
      if (reply === "lost") throw new Error("the answer was lost");
      return reply;
    }) as typeof redis.pipeline;
    const asked = redis.pipeline;
    const loud = console.error;
    console.error = () => {};
    try {
      assert.deepEqual(await confirmErasure(token, late()), { state: "more", deleted: [], later: [x.sid] });
      // One store done, the other not reached, and the link's own write not confirmed.
      const there = await storeNamed("stalekeptone");
      const two = "e".repeat(64);
      const missing = "f".repeat(32);
      await original([["SET", keyOf(two), JSON.stringify({ e: PERSON, s: [there.sid, missing] }), "EX", 3600]]);
      redis.pipeline = (async (commands: (string | number)[][]) => {
        if (!commands.some(writes(keyOf(two)))) return original(commands);
        if (reply === "lost") throw new Error("the answer was lost");
        return reply;
      }) as typeof redis.pipeline;
      assert.deepEqual(await confirmErasure(two), { state: "more", deleted: [there.name], later: [missing] });
      redis.pipeline = asked;
      assert.equal((await original([["GET", key]]))[0], grant, "the link still works");
      // Every store done, only the link itself not known to be let go: done is still what happened.
      assert.equal((await confirmErasure(token)).state, "done");
    } finally {
      console.error = loud;
      redis.pipeline = original;
    }
  });
}

test("a link changed under a press, then not read: more, never an error", async () => {
  redis.clear();
  const there = await storeNamed("stalereread");
  const token = "9".repeat(64);
  const key = keyOf(token);
  redis.run(["SET", key, JSON.stringify({ e: PERSON, s: [there.sid, "f".repeat(32)] }), "EX", 3600]);
  const original = redis.pipeline.bind(redis);
  let changed = false;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (changed && commands.some((c) => c[0] === "GET" && c[1] === key)) throw new Error("down");
    if (commands.some(writes(key))) {
      changed = true;
      redis.run(["SET", key, JSON.stringify({ e: PERSON, s: ["f".repeat(32)] }), "EX", 3000]);
    }
    return original(commands);
  }) as typeof redis.pipeline;
  try {
    assert.deepEqual(await confirmErasure(token), { state: "more", deleted: [there.name], later: [] });
  } finally {
    redis.pipeline = original;
  }
});

/** Runs `press` with the link written, by another tab, right before its first write of it. */
async function meanwhile<T>(key: string, act: () => void, press: () => Promise<T>): Promise<T> {
  const original = redis.pipeline.bind(redis);
  let done = false;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (!done && commands.some(writes(key))) {
      done = true;
      act();
    }
    return original(commands);
  }) as typeof redis.pipeline;
  try {
    return await press();
  } finally {
    redis.pipeline = original;
    assert.ok(done, "the link was written meanwhile");
  }
}

test("a press that finished every store lets go of the link another press wrote again meanwhile", async () => {
  redis.clear();
  const x = await storeNamed("stalebothx");
  const y = await storeNamed("stalebothy");
  const token = "1".repeat(64);
  const key = keyOf(token);
  redis.run(["SET", key, JSON.stringify({ e: PERSON, s: [x.sid, y.sid] }), "EX", 3600]);
  const done = await meanwhile(key, () => redis.run(["SET", key, JSON.stringify({ e: PERSON, s: [y.sid] }), "EX", 3000]), () => confirmErasure(token));
  assert.deepEqual(done, { state: "done", deleted: [x.name, y.name], later: [] });
  assert.equal(redis.run(["GET", key]), null, "nothing is left to press again");
});

test("but never a link that names a store it did not finish", async () => {
  redis.clear();
  const x = await storeNamed("staleotherx");
  const y = await storeNamed("staleothery");
  const token = "2".repeat(64);
  const key = keyOf(token);
  const other = JSON.stringify({ e: PERSON, s: [y.sid] });
  redis.run(["SET", key, JSON.stringify({ e: PERSON, s: [x.sid] }), "EX", 3600]);
  await meanwhile(key, () => redis.run(["SET", key, other, "EX", 3000]), () => confirmErasure(token));
  assert.equal(redis.run(["GET", key]), other);
});

test("two presses that finished one store each: done, and the link is let go", async () => {
  redis.clear();
  const x = await storeNamed("stalehalvesx");
  const y = "e".repeat(32);
  const token = "3".repeat(64);
  const key = keyOf(token);
  redis.run(["SET", key, JSON.stringify({ e: PERSON, s: [x.sid, y] }), "EX", 3600]);
  const done = await meanwhile(key, () => redis.run(["SET", key, JSON.stringify({ e: PERSON, s: [x.sid] }), "EX", 3000]), () => confirmErasure(token));
  assert.deepEqual(done, { state: "done", deleted: [x.name], later: [] });
  assert.equal(redis.run(["GET", key]), null);
});

test("a store this press finished is never said to be left", async () => {
  redis.clear();
  const x = await storeNamed("stalesaidx");
  const y = "e".repeat(32);
  const z = "f".repeat(32);
  const token = "4".repeat(64);
  const key = keyOf(token);
  redis.run(["SET", key, JSON.stringify({ e: PERSON, s: [x.sid, y, z] }), "EX", 3600]);
  const left = JSON.stringify({ e: PERSON, s: [x.sid, z] });
  assert.deepEqual(await meanwhile(key, () => redis.run(["SET", key, left, "EX", 3000]), () => confirmErasure(token)), { state: "more", deleted: [x.name], later: [z] });
  assert.deepEqual(JSON.parse(String(redis.run(["GET", key]))), { e: PERSON, s: [z] }, "nor listed by the page, which reads the link");
  const ends = Number(redis.run(["TTL", key]));
  assert.ok(ends > 2900 && ends <= 3000, `the link ends when it did: ${ends}`);
});

const textOf = (node: ReactNode): string =>
  Array.isArray(node) ? node.map(textOf).join("") : typeof node === "string" || typeof node === "number" ? String(node) : isValidElement<{ children?: ReactNode }>(node) ? textOf(node.props.children) : "";

test("a link used up meanwhile: the page still says from how many stores this press deleted", async () => {
  process.env.NIMBUS_DATA_KEY ??= "erasure-render-key-32-characters-long";
  redis.clear();
  const x = await storeNamed("stalepagex");
  const token = "5".repeat(64);
  const key = keyOf(token);
  const press = () => POST(new NextRequest("https://marktmorgen.com/api/privacy/erase", { method: "POST", headers: { host: "marktmorgen.com", origin: "https://marktmorgen.com", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ action: "confirm", token }).toString() }));
  redis.run(["SET", key, JSON.stringify({ e: PERSON, s: [x.sid, "f".repeat(32)] }), "EX", 3600]);
  const answered = await meanwhile(key, () => redis.run(["DEL", key]), press);
  const shown = async (at: Response) => textOf(await DeletePage({ searchParams: Promise.resolve(Object.fromEntries(new URL(at.headers.get("location")!).searchParams)) }));
  const said = await shown(answered);
  assert.ok(said.includes("You were deleted from 1 store. That store will not email you again."), said.slice(0, 600));
  assert.ok(said.includes("That link has run out or was already used."));
  assert.equal(new URL((await press()).headers.get("location")!).searchParams.get("status"), "expired", "pressed again, with nothing deleted: only that it was used");
});
