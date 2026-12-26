/**
 * CX-123 rule 24: a provider's deletion notice (Zoom's app_deauthorized, Meta's deauthorize / data deletion callback)
 * and the daily Meta pass never read an unknown reply as "this user connected no store" or "this store has no
 * connection". Before, an unknown SMEMBERS answered as an empty list: nothing was forgotten, the user's index was
 * deleted for good, and Meta was given a confirmation code. An unknown connection GET in the daily pass took the store
 * off the list of stores read. Synthetic data only.
 */
import { strict as assert } from "node:assert";
import { createHash, createHmac } from "node:crypto";
import { test } from "node:test";
import { NextRequest } from "next/server";
import { disconnect, forgetUser } from "@/lib/meet-connect";
import { disconnectMeta, forgetMetaUser, readMetaDue } from "@/lib/meta-ads";
import { POST as metaDeauthorize } from "@/app/api/integrations/meta/deauthorize/route";
import { store as redis } from "./redis-stub";

const SECRET = "meta-app-secret-for-tests-0123456789";
process.env.META_APP_ID = "123456789012345";
process.env.META_APP_SECRET = SECRET;

const hash = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 40);
const zoomUserKey = (id: string) => `nl:meet:user:zoom:${hash(`meet-user:zoom:${id}`)}`;
const zoomConnKey = (statsId: string) => `nl:meet:conn:${statsId}:zoom`;
const metaUserKey = (user: string) => `nl:metaads:user:${hash(`metaads-user:${user}`)}`;
const metaConnKey = (statsId: string) => `nl:metaads:conn:${statsId}`;
const META_STORES = "nl:metaads:stores";

type Command = (string | number)[];
const real = redis.pipeline.bind(redis);
const sent: Command[] = [];
/** Answers the first pipeline whose first command matches with `reply`; every command sent is recorded. */
function inject(match: (c: Command) => boolean, reply: unknown) {
  let used = false;
  redis.pipeline = (async (commands: Command[]) => {
    sent.push(...commands);
    if (!used && commands[0] && match(commands[0])) {
      used = true;
      return reply;
    }
    return real(commands);
  }) as typeof redis.pipeline;
}
/**
 * Changed with #3333's merge (rule 23): a meeting account's deletion marks it gone in the same pipeline as, and before,
 * the read of its stores (lib/meet-connect.ts forgetUser), so the mark is answered "OK" and the store list's reply is
 * the one bent, at its own place in that pipeline.
 */
function injectZoomStores(reply: unknown[]) {
  // The gone mark is now a script that never lowers it (MARK_GONE, Claude 3's LEVE on #5368), then SMEMBERS of the
  // stores: the mark gets its real reply, the store list the bent one.
  let used = false;
  redis.pipeline = (async (commands: Command[]) => {
    sent.push(...commands);
    if (!used && commands.length === 2 && commands[0][0] === "EVAL" && String(commands[0][1]).startsWith("-- marktmorgen:meet-gone:v1\n") && commands[1][0] === "SMEMBERS") {
      used = true;
      const [marked] = (await real([commands[0]])) as unknown[];
      return [marked, ...reply];
    }
    return real(commands);
  }) as typeof redis.pipeline;
}
/**
 * Changed with #3322's merge (rule 23): a Meta user's deletion now marks them gone in the same pipeline as, and before,
 * the read of their stores (lib/meta-ads.ts forgetMetaUser), so the mark is answered "OK" and the store list's reply is
 * the one bent, at its own place in that pipeline.
 */
function injectMetaStores(reply: unknown[]) {
  let used = false;
  redis.pipeline = (async (commands: Command[]) => {
    sent.push(...commands);
    if (!used && commands.length === 2 && commands[0][0] === "SET" && commands[1][0] === "SMEMBERS") {
      used = true;
      await real([commands[0]]);
      return ["OK", ...reply];
    }
    return real(commands);
  }) as typeof redis.pipeline;
}
function restore() {
  redis.pipeline = real;
  sent.length = 0;
}

function seedZoom(id: string, statsId: string) {
  redis.run(["SADD", zoomUserKey(id), statsId]);
  redis.run(["SET", zoomConnKey(statsId), JSON.stringify({ provider: "zoom", account: { id, email: "host@example.com", name: "Host" }, refresh: "sealed", access: "sealed", owner: { email: "owner@example.com", handle: "shop" } })]);
}
function seedMeta(user: string, statsId: string) {
  redis.run(["SADD", metaUserKey(user), statsId]);
  redis.run(["SADD", META_STORES, statsId]);
  redis.run(["SET", metaConnKey(statsId), JSON.stringify({ user, token: "sealed", accounts: [], account: "", sid: "sid-1", owner: { email: "owner@example.com", handle: "shop" } })]);
}

const UNKNOWN_LISTS: [string, unknown][] = [
  ["a missing envelope", []],
  ["a null result", [null]],
  ["a number", [7]],
  ["a list with a non-string member", [["store-a", 3]]],
];

for (const [label, reply] of UNKNOWN_LISTS) {
  test(`Zoom: a user's store list answered with ${label} is not "no store", and the index is kept`, async () => {
    redis.clear();
    seedZoom("zu-1", "zstats1");
    injectZoomStores(reply as unknown[]);
    try {
      await assert.rejects(() => forgetUser("zoom", "zu-1"));
      assert.equal(sent.some((c) => c[0] === "DEL"), false, "nothing deleted");
    } finally { restore(); }
    assert.equal(redis.run(["EXISTS", zoomUserKey("zu-1")]), 1);
    assert.equal(redis.run(["EXISTS", zoomConnKey("zstats1")]), 1);
  });

  test(`Meta: a user's store list answered with ${label} is not "no store"; the callback gives no confirmation`, async () => {
    redis.clear();
    seedMeta("10150000000000001", "mstats1");
    injectMetaStores(reply as unknown[]);
    try {
      await assert.rejects(() => forgetMetaUser("10150000000000001"));
      assert.equal(sent.some((c) => c[0] === "DEL" || c[0] === "SREM"), false, "nothing deleted");
    } finally { restore(); }
    assert.equal(redis.run(["EXISTS", metaUserKey("10150000000000001")]), 1);
  });
}

for (const [label, reply] of [["a missing envelope", []], ["a number", [5]], ["text that is not a connection", ["{"]]] as const) {
  test(`Zoom: a connection answered with ${label} is not "no connection"; the index is kept`, async () => {
    redis.clear();
    seedZoom("zu-2", "zstats2");
    inject((c) => c[0] === "GET" && String(c[1]).startsWith("nl:meet:conn:"), reply);
    try {
      await assert.rejects(() => forgetUser("zoom", "zu-2"));
    } finally { restore(); }
    assert.equal(redis.run(["EXISTS", zoomUserKey("zu-2")]), 1);
  });

  test(`Meta: a connection answered with ${label} is not "no connection"; the index is kept`, async () => {
    redis.clear();
    seedMeta("10150000000000002", "mstats2");
    inject((c) => c[0] === "GET" && String(c[1]).startsWith("nl:metaads:conn:"), reply);
    try {
      await assert.rejects(() => forgetMetaUser("10150000000000002"));
    } finally { restore(); }
    assert.equal(redis.run(["EXISTS", metaUserKey("10150000000000002")]), 1);
    assert.equal(redis.run(["EXISTS", metaConnKey("mstats2")]), 1);
  });

  test(`Meta daily pass: a connection answered with ${label} does not take the store off the list`, async () => {
    redis.clear();
    seedMeta("10150000000000003", "mstats3");
    inject((c) => c[0] === "GET" && String(c[1]).startsWith("nl:metaads:conn:"), [reply[0], null].slice(0, reply.length === 0 ? 0 : 2));
    try {
      await readMetaDue(Date.now() + 5_000, async () => null).catch(() => null);
      assert.equal(sent.some((c) => c[0] === "SREM"), false, "no SREM");
    } finally { restore(); }
    assert.equal(redis.run(["SISMEMBER", META_STORES, "mstats3"]), 1);
  });
}

/** Answers `reply` to every `op` on one key, as a database that answered something else would. */
function bend(op: string, key: string, reply: unknown) {
  redis.pipeline = (async (commands: Command[]) => {
    const out = (await real(commands)) as unknown[];
    return commands.map((c, i) => (c[0] === op && c[1] === key ? reply : out[i]));
  }) as typeof redis.pipeline;
}
/** #5234 (Codex G-20261119-2121): each deletion names one key or one member, so only 0 or 1 can be its own answer. */
const META = "10150000000000009";
const ZOOM = "zu-9";
const DELETIONS: [string, string, string, () => Promise<unknown>][] = [
  ...(["nl:metaads:conn:cstats", "nl:metaads:read:cstats", "nl:stats:cstats:spend:meta"].map((key) => ["DEL", key]).concat([["SREM", META_STORES], ["SREM", metaUserKey(META)]]) as [string, string][]).flatMap(
    ([op, key]): [string, string, string, () => Promise<unknown>][] => [
      ["Meta disconnected", op, key, () => disconnectMeta("cstats")],
      ["Meta's notice", op, key, () => forgetMetaUser(META)],
    ],
  ),
  ...([["DEL", zoomConnKey("cstats")], ["DEL", "nl:meet:test:cstats:zoom"], ["SREM", zoomUserKey(ZOOM)]] as [string, string][]).flatMap(
    ([op, key]): [string, string, string, () => Promise<unknown>][] => [
      ["Zoom disconnected", op, key, () => disconnect("cstats", "zoom")],
      ["Zoom's notice", op, key, () => forgetUser("zoom", ZOOM)],
    ],
  ),
];
for (const [who, op, key, run] of DELETIONS) {
  test(`${who}: ${op} ${key.replace(/[0-9a-f]{40}/, "…")} answered 2 is not a deletion done`, async () => {
    redis.clear();
    seedZoom(ZOOM, "cstats");
    seedMeta(META, "cstats");
    bend(op, key, 2);
    // What is left of a Meta connection is read before it is asked again: gone, it is done, so here that does not read either.
    const bent = redis.pipeline;
    redis.pipeline = (async (commands: Command[]) => (commands[1]?.[0] === "EXISTS" && commands[1][1] === "nl:metaads:read:cstats" ? [] : bent.call(redis, commands))) as typeof redis.pipeline;
    try {
      await assert.rejects(run);
    } finally { restore(); }
  });
}

/** Runs the first pipeline that deletes `key`, and answers it as `told` says; what follows is answered as it is. */
function once(key: string, told: () => unknown[], then: () => void = () => {}) {
  let used = false;
  redis.pipeline = (async (commands: Command[]) => {
    sent.push(...commands);
    const out = await real(commands);
    if (used || commands[0]?.[0] !== "DEL" || commands[0][1] !== key) return out;
    used = true;
    then();
    return told();
  }) as typeof redis.pipeline;
}
for (const [label, told] of [["lost", () => { throw new Error("no answer (test)"); }], ["2", () => [2, 0, 0, 1, 1]]] as [string, () => unknown[]][]) {
  test(`a deletion whose answer is ${label} is asked for once more, so the owner is still told of it`, async () => {
    for (const [conn, run, said] of [
      ["nl:metaads:conn:cstats", () => forgetMetaUser(META), (r: unknown) => (r as { statsId: string }[]).map((x) => x.statsId).join()],
      ["nl:metaads:conn:cstats", () => disconnectMeta("cstats"), (r: unknown) => (r === false ? "none" : "cstats")],
      [zoomConnKey("cstats"), () => forgetUser("zoom", ZOOM), (r: unknown) => (r as { statsId: string }[]).map((x) => x.statsId).join()],
      [zoomConnKey("cstats"), () => disconnect("cstats", "zoom"), (r: unknown) => (r ? "cstats" : "none")],
    ] as [string, () => Promise<unknown>, (r: unknown) => string][]) {
      redis.clear();
      seedZoom(ZOOM, "cstats");
      seedMeta(META, "cstats");
      once(conn, told);
      try {
        assert.equal(said(await run()), "cstats");
        // Meta's are read first, and all were gone: nothing is deleted again (a meeting's are, under its lock).
        assert.equal(sent.filter((c) => c[0] === "DEL" && c[1] === conn).length, conn.startsWith("nl:metaads:") ? 1 : 2);
      } finally { restore(); }
      assert.equal(redis.run(["EXISTS", conn]), 0);
    }
  });
}

test("Meta: connected again while the answer was on its way: the new connection is not taken away", async () => {
  redis.clear();
  seedMeta(META, "cstats");
  const key = metaConnKey("cstats");
  const again = JSON.stringify({ ...(JSON.parse(String(redis.run(["GET", key]))) as object), connectedAt: Date.now() });
  once(key, () => { throw new Error("no answer (test)"); }, () => { redis.run(["SET", key, again]); });
  try {
    await assert.rejects(() => forgetMetaUser(META));
  } finally { restore(); }
  assert.equal(redis.run(["GET", key]), again);
});

test("Meta's notice: a store listed with no connection leaves the user's index, on an answer that can be its own", async () => {
  redis.clear();
  seedMeta(META, "cstats");
  redis.run(["DEL", metaConnKey("cstats")]);
  bend("SREM", metaUserKey(META), 2);
  try {
    await assert.rejects(() => forgetMetaUser(META));
  } finally { restore(); }
  redis.run(["SADD", metaUserKey(META), "cstats"]);
  assert.deepEqual(await forgetMetaUser(META), []);
  assert.equal(redis.run(["EXISTS", metaUserKey(META)]), 0);
});

test("Meta: connected again once the first deletion is known to have landed: the new connection is not taken away", async () => {
  for (const run of [() => forgetMetaUser(META), () => disconnectMeta("cstats")]) {
    redis.clear();
    seedMeta(META, "cstats");
    const key = metaConnKey("cstats");
    const again = JSON.stringify({ ...(JSON.parse(String(redis.run(["GET", key]))) as object), connectedAt: Date.now() });
    let deleted = false;
    let back = false;
    redis.pipeline = (async (commands: Command[]) => {
      const out = await real(commands);
      if (!deleted && commands[0]?.[0] === "DEL" && commands[0][1] === key) {
        deleted = true;
        throw new Error("no answer (test)");
      }
      // Their new connection is kept just after the read that found the old one gone.
      if (deleted && !back && commands[0]?.[0] === "GET" && commands[0][1] === key) {
        back = true;
        redis.run(["SET", key, again]);
        redis.run(["SADD", META_STORES, "cstats"]);
        redis.run(["SADD", metaUserKey(META), "cstats"]);
      }
      return out;
    }) as typeof redis.pipeline;
    try {
      await run().catch(() => {});
    } finally { restore(); }
    assert.equal(back, true);
    assert.equal(redis.run(["GET", key]), again);
    // Still listed, so their next notice finds it.
    assert.equal(redis.run(["SISMEMBER", metaUserKey(META), "cstats"]), 1);
  }
});

test("Meta: a deletion that landed in part is asked for once more", async () => {
  for (const kept of ["nl:metaads:read:cstats", "nl:stats:cstats:spend:meta"]) {
    redis.clear();
    seedMeta(META, "cstats");
    once(metaConnKey("cstats"), () => { throw new Error("no answer (test)"); }, () => { redis.run(["SET", kept, "{}"]); });
    try {
      await disconnectMeta("cstats");
    } finally { restore(); }
    assert.equal(redis.run(["EXISTS", kept]), 0);
  }
});

test("Meta callback: an unknown store list answers 503 with no confirmation code, so Meta asks again", async () => {
  redis.clear();
  seedMeta("10150000000000004", "mstats4");
  const payload = Buffer.from(JSON.stringify({ algorithm: "HMAC-SHA256", user_id: "10150000000000004", issued_at: 1 })).toString("base64url");
  const signed = `${createHmac("sha256", SECRET).update(payload).digest("base64url")}.${payload}`;
  injectMetaStores([null]);
  let status = 0, body = "";
  try {
    const response = await metaDeauthorize(new NextRequest("https://marktmorgen.com/api/integrations/meta/deauthorize", { method: "POST", body: new URLSearchParams({ signed_request: signed }), headers: { "x-forwarded-for": "198.51.100.7" } }));
    status = response.status;
    body = await response.text();
  } finally { restore(); }
  assert.equal(status, 503);
  assert.equal(body.includes("confirmation_code"), false);
  assert.equal(redis.run(["EXISTS", metaUserKey("10150000000000004")]), 1);
});

test("healthy controls: a known user's stores are forgotten, and the index with them", async () => {
  redis.clear();
  seedZoom("zu-5", "zstats5");
  const zoom = await forgetUser("zoom", "zu-5");
  assert.deepEqual(zoom.map((f) => f.statsId), ["zstats5"]);
  assert.equal(redis.run(["EXISTS", zoomConnKey("zstats5")]), 0);
  // Changed with #3333's merge (rule 23): each store leaves the index on its own (SREM), so the index lists nothing
  // after; Redis drops a set left empty, which the in-memory double keeps, so it is read by how many it lists.
  assert.equal(redis.run(["SCARD", zoomUserKey("zu-5")]), 0);
  seedMeta("10150000000000005", "mstats5");
  const meta = await forgetMetaUser("10150000000000005");
  assert.deepEqual(meta.map((f) => f.statsId), ["mstats5"]);
  assert.equal(redis.run(["EXISTS", metaConnKey("mstats5")]), 0);
  assert.equal(redis.run(["EXISTS", metaUserKey("10150000000000005")]), 0);
});

test("confirmed absence: a user with no store, or a store whose connection is gone, is still settled", async () => {
  redis.clear();
  assert.deepEqual(await forgetUser("zoom", "zu-none"), []);
  assert.deepEqual(await forgetMetaUser("10150000000000006"), []);
  // The index names a store whose connection was already removed: nothing to forget there, and the index goes.
  redis.run(["SADD", zoomUserKey("zu-7"), "zstats7"]);
  assert.deepEqual(await forgetUser("zoom", "zu-7"), []);
  // Changed with #3333's merge (rule 23): each store leaves the index on its own (SREM), so the index lists nothing
  // after; Redis drops a set left empty, which the in-memory double keeps, so it is read by how many it lists.
  assert.equal(redis.run(["SCARD", zoomUserKey("zu-7")]), 0);
  redis.run(["SADD", metaUserKey("10150000000000007"), "mstats7"]);
  assert.deepEqual(await forgetMetaUser("10150000000000007"), []);
  assert.equal(redis.run(["EXISTS", metaUserKey("10150000000000007")]), 0);
  // The daily pass: a store on the list whose connection is confirmed gone leaves the list.
  redis.run(["SADD", META_STORES, "mstats8"]);
  await readMetaDue(Date.now() + 5_000, async () => null);
  assert.equal(redis.run(["SISMEMBER", META_STORES, "mstats8"]), 0);
});
