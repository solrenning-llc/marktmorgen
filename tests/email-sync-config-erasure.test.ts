/**
 * Codex L-20261121-0237 (HIGH): connecting an email platform, or saving its settings, waits on the provider, then
 * writes the store's sealed key under nl:esync:cfg:<statsId> with a plain SET. If the store's erasure began, or ended,
 * while the provider answered, that SET put the sealed key back, with no expiry and outside any live store, after the
 * closing walk had deleted it. The key is written only while the store is live, in one fenced step, and the creator is
 * told nothing was saved. Synthetic store, transport and key only.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { connect, disconnect, saveSettings } from "@/lib/email-sync";
import { ERASING_KEY, claimHandle, ensureStatsId, erasingField, ownerKey, setEmailSyncRef, storeForEmail, storeRef } from "@/lib/store";
import { answerWith } from "./email-sync-config-erasure-world";
import { store as redis } from "./redis-stub";

const OWNER = "config-erasure@example.test";
const KEY = "synthetic-platform-target-key";
const ACCOUNT = JSON.stringify({ account: { id: 1 } });
const FORMS = JSON.stringify({ forms: [{ id: "chosen", name: "Synthetic form" }], pagination: { has_previous_page: false, has_next_page: false } });
/** Two forms, so a connect picks none and a save that picks one reads the list from the provider again. */
const TWO_FORMS = JSON.stringify({ forms: [{ id: "chosen", name: "Synthetic form" }, { id: "other", name: "Other form" }], pagination: { has_previous_page: false, has_next_page: false } });

async function liveStore() {
  redis.clear();
  await claimHandle(OWNER, "configerasure", "Synthetic config erasure", "");
  await ensureStatsId(OWNER);
  return (await storeForEmail(OWNER))!;
}

/** What the store's erasure leaves when it began: its erasing mark, and its email-platform settings deleted. */
async function eraseBegins(store: Awaited<ReturnType<typeof liveStore>>) {
  redis.run(["HSET", ERASING_KEY, await erasingField(storeRef(store)), String(Date.now())]);
  redis.run(["DEL", `nl:esync:cfg:${store.statsId}`]);
}

for (const [name, at] of [["the key check (ping)", 0], ["the list read", 1]] as const) {
  test(`the store's erasure during ${name} of a connect leaves no sealed key`, async () => {
    const store = await liveStore();
    answerWith([ACCOUNT, FORMS], at, () => eraseBegins(store));
    const result = await connect(store, "kit", KEY);
    assert.equal(result.ok, false, "the creator is not told it was saved");
    assert.match(result.ok ? "" : result.message, /The store changed/, "but why it was not");
    assert.equal(redis.run(["GET", `nl:esync:cfg:${store.statsId}`]), null, "no sealed key is written back");
  });
}

test("the store's erasure during a settings save's list read leaves no sealed key", async () => {
  const store = await liveStore();
  answerWith([ACCOUNT, TWO_FORMS]);
  assert.equal((await connect(store, "kit", KEY)).ok, true, "(connected while live, no form picked yet)");
  const connected = (await storeForEmail(OWNER))!;
  answerWith([TWO_FORMS], 0, () => eraseBegins(connected));
  const saved = await saveSettings(connected, { target: "chosen", free: true, buyers: "all", products: [], tags: {} } as never);
  assert.equal(saved.ok, false, "the creator is not told it was saved");
  assert.equal(redis.run(["GET", `nl:esync:cfg:${connected.statsId}`]), null, "no sealed key is written back");
});

test("a live store disconnects: its sealed key is deleted, and its reference says no platform", async () => {
  const store = await liveStore();
  answerWith([ACCOUNT, FORMS]);
  assert.equal((await connect(store, "kit", KEY)).ok, true);
  const connected = (await storeForEmail(OWNER))!;
  assert.notEqual(connected.emailSync, null, "(control) it is connected");
  await disconnect(connected);
  assert.deepEqual([redis.run(["GET", `nl:esync:cfg:${store.statsId}`]), (await storeForEmail(OWNER))!.emailSync], [null, null]);
});

/** The store deleted whole, as closeStoreRecord leaves it, and another made by the same owner under the same address. */
async function erasedAndMadeAgain(store: Awaited<ReturnType<typeof liveStore>>) {
  redis.run(["DEL", await ownerKey(storeRef(store)), `nl:store:id:${store.sid}`, `nl:esync:cfg:${store.statsId}`]);
  redis.run(["DEL", "nl:handle:configerasure"]);
  await claimHandle(OWNER, "configagain", "Synthetic second store", "");
  await ensureStatsId(OWNER);
}
const again = async (old: Awaited<ReturnType<typeof liveStore>>) => {
  const now = (await storeForEmail(OWNER))!;
  assert.notEqual(now.sid, old.sid, "control: another store, under the same address");
  return [now.emailSync, redis.run(["GET", `nl:esync:cfg:${old.statsId}`]), redis.run(["GET", `nl:esync:cfg:${now.statsId}`])];
};

test("a store deleted and another made under the same address during a connect: no key, and the new store is as it was", async () => {
  const store = await liveStore();
  answerWith([ACCOUNT, FORMS], 1, () => erasedAndMadeAgain(store));
  assert.equal((await connect(store, "kit", KEY)).ok, false);
  assert.deepEqual(await again(store), [null, null, null]);
});

test("the same during a settings save, and a disconnect asked by the old store", async () => {
  const store = await liveStore();
  answerWith([ACCOUNT, TWO_FORMS]);
  assert.equal((await connect(store, "kit", KEY)).ok, true);
  const connected = (await storeForEmail(OWNER))!;
  answerWith([TWO_FORMS], 0, () => erasedAndMadeAgain(connected));
  assert.equal((await saveSettings(connected, { target: "chosen", free: true, buyers: "all", products: [], tags: {} } as never)).ok, false);
  assert.deepEqual(await again(connected), [null, null, null]);
  await setEmailSyncRef(OWNER, { buyers: "all", products: [] });
  await disconnect(connected);
  assert.deepEqual((await storeForEmail(OWNER))!.emailSync, { buyers: "all", products: [] }, "the new store keeps its own");
});

for (const [landed, again] of [[true, false], [false, false], [true, true]]) {
  test(`the fenced write's answer is lost${again ? ", and the reading back too" : ""}, and it had ${landed ? "" : "not "}been made`, async () => {
    const store = await liveStore();
    const plain = redis.pipeline;
    let down = false;
    redis.pipeline = (async (batch: (string | number)[][]) => {
      if (down && batch[0]?.[0] === "GET") throw new Error("synthetic: nothing answers");
      if (!String(batch[0]?.[1]).startsWith("-- marktmorgen:store-keep-live:v1")) return plain(batch);
      if (landed) await plain(batch);
      down = again;
      throw new Error("synthetic: the answer was lost");
    }) as typeof redis.pipeline;
    const quiet = console.error;
    console.error = () => {};
    try {
      answerWith([ACCOUNT, FORMS]);
      const result = await connect(store, "kit", KEY);
      down = false;
      if (again) {
        assert.equal(result.ok, false, "not known is never said to be saved, nor thrown at the creator");
        assert.match(result.ok ? "" : result.message, /could not confirm[\s\S]*save or connect again, even if/, "nor said to be not saved, and saving again is asked for, since the store's own record may not follow the settings that show");
        assert.equal(result.ok ? "" : result.kept, undefined, "nor is the key known to be in place");
        return;
      }
      const now = (await storeForEmail(OWNER))!;
      const key = redis.run(["GET", `nl:esync:cfg:${store.statsId}`]);
      assert.deepEqual([result.ok, typeof key === "string", now.emailSync !== null], [landed, landed, landed], "the answer, the key and the store agree");
    } finally {
      redis.pipeline = plain;
      console.error = quiet;
    }
  });
}

test("the write never arrives and the first reading back fails too: the second one says nothing was saved, and nothing was", async () => {
  const store = await liveStore();
  answerWith([ACCOUNT, TWO_FORMS]);
  assert.equal((await connect(store, "kit", KEY)).ok, true);
  answerWith([TWO_FORMS]);
  assert.equal((await saveSettings((await storeForEmail(OWNER))!, { target: "chosen", free: true, buyers: "all", products: [], tags: {} } as never)).ok, true);
  const before = (await storeForEmail(OWNER))!;
  const kept = redis.run(["GET", `nl:esync:cfg:${store.statsId}`]);
  const plain = redis.pipeline;
  let failing = 0;
  redis.pipeline = (async (batch: (string | number)[][]) => {
    if (String(batch[0]?.[1]).startsWith("-- marktmorgen:store-keep-live:v1")) failing = 1;
    else if (failing !== 1 || batch[0]?.[0] !== "GET") return plain(batch);
    else failing = 2;
    throw new Error("synthetic: nothing answers");
  }) as typeof redis.pipeline;
  const quiet = console.error;
  console.error = () => {};
  try {
    answerWith([TWO_FORMS]);
    const result = await saveSettings(before, { target: "chosen", free: true, buyers: "none", products: [], tags: {} } as never);
    assert.equal(failing, 2, "control: both failed");
    assert.match(result.ok ? "" : result.message, /could not be saved/);
    assert.deepEqual([(await storeForEmail(OWNER))!.emailSync, redis.run(["GET", `nl:esync:cfg:${store.statsId}`])], [before.emailSync, kept]);
    assert.notEqual(before.emailSync, null, "control: buyers were sent before");
  } finally {
    redis.pipeline = plain;
    console.error = quiet;
  }
});

test("the answer does not read, and the store was deleted and another made meanwhile: the new store keeps its own", async () => {
  const store = await liveStore();
  const plain = redis.pipeline;
  redis.pipeline = (async (batch: (string | number)[][]) => {
    if (!String(batch[0]?.[1]).startsWith("-- marktmorgen:store-keep-live:v1")) return plain(batch);
    redis.pipeline = plain;
    await erasedAndMadeAgain(store);
    await setEmailSyncRef(OWNER, { buyers: "all", products: [] });
    return [null];
  }) as typeof redis.pipeline;
  try {
    answerWith([ACCOUNT, FORMS]);
    assert.equal((await connect(store, "kit", KEY)).ok, false);
    assert.deepEqual((await again(store))[0], { buyers: "all", products: [] });
  } finally {
    redis.pipeline = plain;
  }
});

test("a live store connects and keeps its sealed key (control)", async () => {
  const store = await liveStore();
  answerWith([ACCOUNT, FORMS]);
  const result = await connect(store, "kit", KEY);
  assert.equal(result.ok, true);
  const kept = redis.run(["GET", `nl:esync:cfg:${store.statsId}`]);
  assert.equal(typeof kept, "string", "the sealed key is kept");
  assert.equal(redis.run(["TTL", `nl:esync:cfg:${store.statsId}`]), -1, "with no expiry, as before");
});

test("a store whose id key now points to another store (its account moved) gets no sealed key", async () => {
  const store = await liveStore();
  answerWith([ACCOUNT, FORMS], 1, async () => {
    redis.run(["SET", `nl:store:id:${store.sid}`, "someone-else@example.test"]);
    redis.run(["DEL", `nl:esync:cfg:${store.statsId}`]);
  });
  const result = await connect(store, "kit", KEY);
  assert.equal(result.ok, false);
  assert.equal(redis.run(["GET", `nl:esync:cfg:${store.statsId}`]), null);
});

test("a fenced write whose answer does not read is never said to be saved", async () => {
  type Batch = (string | number)[][];
  for (const reply of ["1", "OK", 2, 0.5, null]) {
    const store = await liveStore();
    const plain = redis.pipeline;
    redis.pipeline = (async (batch: Batch) => {
      if (batch.length === 1 && batch[0]?.[0] === "EVAL" && String(batch[0][1]).startsWith("-- marktmorgen:store-keep-live:v1")) return [reply];
      return plain(batch);
    }) as typeof redis.pipeline;
    try {
      answerWith([ACCOUNT, FORMS]);
      const result = await connect(store, "kit", KEY);
      assert.equal(result.ok, false, `answer ${JSON.stringify(reply)} is not a save`);
    } finally {
      redis.pipeline = plain;
    }
  }
});

test("a connect and a settings save stay inside a call out's priced commands, the fence's included", async () => {
  // Each command sent, and the fence's inner calls (HGET, GET and SET) on top. The lock scripts' inner calls are not
  // counted here; the route test below counts every inner call against the units the route takes.
  const { STORE_KEEP_LIVE_COMMANDS } = await import("@/lib/live-fence");
  type Batch = (string | number)[][];
  let billed = 0;
  const plain = redis.pipeline;
  redis.pipeline = (async (batch: Batch) => {
    for (const command of batch) billed += command[0] === "EVAL" && String(command[1]).startsWith("-- marktmorgen:store-keep-live:v1") ? STORE_KEEP_LIVE_COMMANDS : 1;
    return plain(batch);
  }) as typeof redis.pipeline;
  try {
    const store = await liveStore();
    billed = 0;
    answerWith([ACCOUNT, TWO_FORMS]);
    assert.equal((await connect(store, "kit", KEY)).ok, true);
    // UNIT_COST.integration in tests/plan-cost-registry.ts: 10 commands of work plus the fence's extra.
    assert.ok(billed <= 10 + STORE_KEEP_LIVE_COMMANDS - 1, `a connect bills ${billed}`);
    const connected = (await storeForEmail(OWNER))!;
    billed = 0;
    answerWith([TWO_FORMS]);
    assert.equal((await saveSettings(connected, { target: "chosen", free: true, buyers: "all", products: [], tags: {} } as never)).ok, true);
    assert.ok(billed <= 10 + STORE_KEEP_LIVE_COMMANDS - 1, `a settings save bills ${billed}`);
  } finally {
    redis.pipeline = plain;
  }
});

test("a fenced answer that does not read never leaves the store's reference on settings that were not kept", async () => {
  // Claude 1 E's LEVE on #5185: when the key's answer does not read, it is read back, and the reference follows what is
  // kept.
  type Batch = (string | number)[][];
  const store = await liveStore();
  answerWith([ACCOUNT, TWO_FORMS]);
  assert.equal((await connect(store, "kit", KEY)).ok, true, "(connected, no form picked, so no reference)");
  const before = (await storeForEmail(OWNER))!.emailSync ?? null;
  const connected = (await storeForEmail(OWNER))!;
  const plain = redis.pipeline;
  redis.pipeline = (async (batch: Batch) => {
    if (batch.length === 1 && batch[0]?.[0] === "EVAL" && String(batch[0][1]).startsWith("-- marktmorgen:store-keep-live:v1")) return ["?"];
    return plain(batch);
  }) as typeof redis.pipeline;
  try {
    answerWith([TWO_FORMS]);
    const saved = await saveSettings(connected, { target: "chosen", free: true, buyers: "all", products: [], tags: {} } as never);
    assert.equal(saved.ok, false, "not said to be saved");
  } finally {
    redis.pipeline = plain;
  }
  assert.deepEqual((await storeForEmail(OWNER))!.emailSync ?? null, before, "the reference follows the settings that are kept");
});

test("after an answer that does not read, only the key as it is now says whether the save worked", async () => {
  type Batch = (string | number)[][];
  const settings = { target: "chosen", free: true, buyers: "all", products: [], tags: {} } as never;
  for (const [name, land, readBack, ok] of [
    ["the write landed and its answer was lost", true, undefined, true],
    ["the read back is not text", false, 5, false],
    ["the read back is not a configuration", false, "{", false],
  ] as const) {
    const store = await liveStore();
    answerWith([ACCOUNT, TWO_FORMS]);
    assert.equal((await connect(store, "kit", KEY)).ok, true);
    const connected = (await storeForEmail(OWNER))!;
    const plain = redis.pipeline;
    let asked = false;
    redis.pipeline = (async (batch: Batch) => {
      if (batch.length === 1 && batch[0]?.[0] === "EVAL" && String(batch[0][1]).startsWith("-- marktmorgen:store-keep-live:v1")) {
        if (land) await plain(batch);
        asked = true;
        return ["?"];
      }
      if (asked && readBack !== undefined && batch.length === 1 && batch[0]?.[0] === "GET" && batch[0][1] === `nl:esync:cfg:${store.statsId}`) return [readBack];
      return plain(batch);
    }) as typeof redis.pipeline;
    try {
      answerWith([TWO_FORMS]);
      const saved = await saveSettings(connected, settings);
      assert.equal(saved.ok, ok, name);
    } finally {
      redis.pipeline = plain;
    }
    // The reference follows the settings only once they are known to be kept.
    assert.equal(((await storeForEmail(OWNER))!.emailSync ?? null) !== null, ok, `${name}: the reference`);
  }
});

test("the store's own record cannot be changed after the key was kept: said as saved in part, never as nothing changed, and saving again puts both right", async () => {
  const store = await liveStore();
  answerWith([ACCOUNT, TWO_FORMS]);
  assert.equal((await connect(store, "kit", KEY)).ok, true);
  const connected = (await storeForEmail(OWNER))!;
  const settings = { target: "chosen", free: true, buyers: "all", products: [], tags: {} } as never;
  const plain = redis.pipeline;
  let kept = false;
  redis.pipeline = (async (batch: (string | number)[][]) => {
    if (kept) throw new Error("synthetic: nothing answers");
    kept = String(batch[0]?.[1]).startsWith("-- marktmorgen:store-keep-live:v1");
    return plain(batch);
  }) as typeof redis.pipeline;
  const quiet = console.error;
  console.error = () => {};
  try {
    answerWith([TWO_FORMS]);
    const lost = await saveSettings(connected, settings);
    assert.match(lost.ok ? "" : lost.message, /Only part of this was saved/);
    kept = false;
    answerWith([ACCOUNT, FORMS]);
    const cut = await connect(connected, "kit", KEY);
    assert.deepEqual(cut.ok ? null : [/Only part/.test(cut.message), cut.kept?.provider], [true, "kit"], "a connect too, and the new key is known to be in place");
  } finally {
    redis.pipeline = plain;
    console.error = quiet;
  }
  assert.equal((await storeForEmail(OWNER))!.emailSync ?? null, null, "control: the reference was not changed");
  assert.equal((await saveSettings((await storeForEmail(OWNER))!, settings)).ok, true);
  assert.deepEqual((await storeForEmail(OWNER))!.emailSync, { buyers: "all", products: [] });
});

test("a store whose erasure began while the platform answered keeps its own reference as it was", async () => {
  const store = await liveStore();
  answerWith([ACCOUNT, TWO_FORMS]);
  assert.equal((await connect(store, "kit", KEY)).ok, true);
  answerWith([TWO_FORMS]);
  assert.equal((await saveSettings((await storeForEmail(OWNER))!, { target: "chosen", free: true, buyers: "all", products: [], tags: {} } as never)).ok, true);
  const connected = (await storeForEmail(OWNER))!;
  answerWith([TWO_FORMS], 0, () => eraseBegins(connected));
  const late = await saveSettings(connected, { target: "other", free: true, buyers: "none", products: [], tags: {} } as never);
  assert.match(late.ok ? "" : late.message, /store changed/);
  assert.deepEqual((await storeForEmail(OWNER))!.emailSync, { buyers: "all", products: [] });
});

test("what is wrong with the key that is kept stays said when a new key could not be saved, and goes once it is", async () => {
  const store = await liveStore();
  answerWith([ACCOUNT, FORMS]);
  assert.equal((await connect(store, "kit", KEY)).ok, true);
  const bad = `nl:esync:bad:${store.statsId}`;
  redis.run(["SET", bad, JSON.stringify({ message: "The platform refused the key.", at: 1 })]);
  const plain = redis.pipeline;
  redis.pipeline = (async (batch: (string | number)[][]) => (String(batch[0]?.[1]).startsWith("-- marktmorgen:store-keep-live:v1") ? ["?"] : plain(batch))) as typeof redis.pipeline;
  try {
    answerWith([ACCOUNT, FORMS]);
    assert.equal((await connect((await storeForEmail(OWNER))!, "kit", `${KEY}2`)).ok, false);
  } finally {
    redis.pipeline = plain;
  }
  assert.notEqual(redis.run(["GET", bad]), null, "the old key is still the one in use, and still refused");
  // The new key is in place, and only the store's own record did not follow it: what was wrong with the old one goes too.
  let after = false;
  const quiet = console.error;
  console.error = () => {};
  redis.pipeline = (async (batch: (string | number)[][]) => {
    if (after && batch[0]?.[0] !== "DEL") throw new Error("synthetic: only a deletion answers");
    after = String(batch[0]?.[1]).startsWith("-- marktmorgen:store-keep-live:v1");
    return plain(batch);
  }) as typeof redis.pipeline;
  answerWith([ACCOUNT, FORMS]);
  const partly = await connect((await storeForEmail(OWNER))!, "kit", `${KEY}4`);
  redis.pipeline = plain;
  console.error = quiet;
  assert.deepEqual([partly.ok ? null : partly.kept, redis.run(["GET", bad])], [{ provider: "kit", last4: `${KEY}4`.slice(-4) }, null]);
  redis.run(["SET", bad, JSON.stringify({ message: "The platform refused the key.", at: 1 })]);
  answerWith([ACCOUNT, FORMS]);
  const tags = `nl:esync:tags:${store.statsId}`;
  redis.run(["HSET", tags, "kit|course", "1"]);
  let atWrite: unknown = null;
  redis.pipeline = (async (batch: (string | number)[][]) => {
    if (String(batch[0]?.[1]).startsWith("-- marktmorgen:store-keep-live:v1")) {
      atWrite = redis.run(["EXISTS", tags]);
      // Someone is sent with the old key at this very moment, which learns the old account's tag again.
      redis.run(["HSET", tags, "kit|course", "1"]);
    }
    return plain(batch);
  }) as typeof redis.pipeline;
  const again = await connect((await storeForEmail(OWNER))!, "kit", `${KEY}2`);
  redis.pipeline = plain;
  assert.deepEqual([again.ok, redis.run(["GET", bad]), atWrite, redis.run(["EXISTS", tags])], [true, null, 0, 0], "nor is a tag of the old account used, before or after");
});

test("the whole email-platform route, at its worst, stays inside the studio and integration units it takes", async () => {
  // Claude 1 coord's rule (mail 964c) and Claude 1 E (0260) on #5185: the route, not only connect and saveSettings. A
  // request here takes one studio unit (guardStoreWrite) and one integration unit (withinServiceWhy), so it is paid by
  // both. Counted as Upstash bills: every command the store runs, a script's inner calls included.
  const { NextRequest } = await import("next/server");
  const { POST } = await import("@/app/api/store/email-sync/route");
  const { openSession, SESSION_COOKIE } = await import("@/lib/auth");
  const { setSubscription } = await import("@/lib/store");
  const { paidPeriod } = await import("./billing-period-fixture");
  const { afterTasks } = await import("./next-server-after-world");
  const { allowanceUsed } = await import("@/lib/store-allowance");
  const { LOCKED_UNTIL_STAR_COMMANDS, TAKE_COMMANDS, UNIT_COST, request } = await import("./plan-cost-registry");
  const { STORE_KEEP_LIVE_COMMANDS } = await import("@/lib/live-fence");
  // The commands UNIT_COST prices in its studio and integration units, tied to it so they cannot drift apart.
  const studio = 20 + TAKE_COMMANDS + LOCKED_UNTIL_STAR_COMMANDS;
  const integration = 10 + TAKE_COMMANDS + STORE_KEEP_LIVE_COMMANDS - 1;
  assert.equal(request("studio", studio, 50_000), UNIT_COST.studio);
  assert.equal(request("wait", integration, 21_024), UNIT_COST.integration);
  await liveStore();
  await setSubscription(OWNER, { customerId: "cus_ConfigErasure01", subscriptionId: "sub_ConfigErasure01", active: true, tier: "creator", cycle: "month", period: paidPeriod() } as never);
  const token = await openSession(OWNER);
  const post = (body: object) => POST(new NextRequest("https://local.example/api/store/email-sync", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://local.example", Host: "local.example", Cookie: `${SESSION_COOKIE}=${token}` },
    body: JSON.stringify(body),
  }));
  let billed = 0;
  let unreadable = false;
  const plainRun = redis.run.bind(redis);
  const plainPipeline = redis.pipeline;
  (redis as { run: typeof plainRun }).run = (command) => { billed += 1; return plainRun(command); };
  redis.pipeline = (async (batch: (string | number)[][]) => {
    // The worst save: the fenced write is made and its answer is lost, so the key is read back before the reference (#5185).
    if (unreadable && batch.length === 1 && batch[0]?.[0] === "EVAL" && String(batch[0][1]).startsWith("-- marktmorgen:store-keep-live:v1")) {
      await plainPipeline(batch);
      return ["?"];
    }
    return plainPipeline(batch);
  }) as typeof redis.pipeline;
  try {
    for (const [name, body, replies, status] of [
      ["a connect", { action: "connect", provider: "kit", key: KEY }, [ACCOUNT, TWO_FORMS], 200],
      ["a settings save", { action: "save", target: "chosen", free: true, buyers: "all", products: [], tags: {} }, [TWO_FORMS], 200],
      ["a save whose fenced answer does not read", { action: "save", target: "other", free: true, buyers: "all", products: [], tags: {} }, [TWO_FORMS], 200],
    ] as const) {
      unreadable = name.includes("does not read");
      afterTasks.length = 0;
      // Claude 1 coord's rule (e931): the two units count only when both are taken before the provider is called, so
      // they are read at the platform's first request (not billed here).
      const units = async () => { const store = (await storeForEmail(OWNER))!; return [await allowanceUsed(store, "studio"), await allowanceUsed(store, "integration")]; };
      const before = await units();
      let atCall: number[] = [];
      answerWith([...replies], 0, async () => { const held = billed; atCall = await units(); billed = held; });
      billed = 0;
      assert.equal((await post(body)).status, status, name);
      assert.deepEqual(atCall, [before[0] + 1, before[1] + 1], `${name} took one studio and one integration unit before the platform was called`);
      // The creator's notice after a new connection is an inbox message, priced by UNIT_COST.inbox, not here.
      assert.ok(billed <= studio + integration, `${name} bills ${billed}, over the ${studio + integration} of its two units`);
    }
    // A new key kept with the store's own record left behind it is told to the creator as a finished connect is.
    unreadable = false;
    const counted = redis.pipeline;
    let kept = false;
    redis.pipeline = (async (batch: (string | number)[][]) => {
      if (kept) throw new Error("synthetic: nothing answers");
      kept = String(batch[0]?.[1]).startsWith("-- marktmorgen:store-keep-live:v1");
      return counted(batch);
    }) as typeof redis.pipeline;
    const quiet = console.error;
    console.error = () => {};
    afterTasks.length = 0;
    answerWith([ACCOUNT, TWO_FORMS]);
    const cut = await post({ action: "connect", provider: "kit", key: `${KEY}3` });
    console.error = quiet;
    assert.deepEqual([cut.status, kept, afterTasks.length], [400, true, 1]);
    // The same key once more is no new connection, whether the save finishes or not.
    kept = false;
    console.error = () => {};
    afterTasks.length = 0;
    answerWith([ACCOUNT, TWO_FORMS]);
    const again = await post({ action: "connect", provider: "kit", key: `${KEY}3` });
    console.error = quiet;
    assert.deepEqual([again.status, kept, afterTasks.length], [400, true, 0]);
  } finally {
    (redis as { run: typeof plainRun }).run = plainRun;
    redis.pipeline = plainPipeline;
  }
});
