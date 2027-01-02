/**
 * Two studio routes whose work is more than one studio request prices, measured whole and held under the units they take
 * (issues #5884 and #5894). One studio request (tests/plan-cost-registry.ts UNIT_COST.studio) prices 20 commands of
 * the route's own, the take and lockedUntil's three, and 50 kB through the database.
 *
 * - POST /api/store/file/attach replacing, or taking off, a stamped file whose deletion and whose copies' deletion fail,
 *   with two folders of copies already waiting on the list to be deleted (lib/pdf-stamp.ts retryStampDrops): it takes
 *   FILE_ATTACH_UNITS (lib/product-file.ts).
 * - POST /api/store/meta-ads choosing another of the connected ad accounts, whose spend is read at once: it takes
 *   META_ACCOUNT_UNITS (lib/studio-allowance-rules.ts).
 *
 * Counted as tests/test-meeting-after-store-erasure.test.ts counts a route: every command sent, every call a script
 * runs inside (as Upstash bills them), and the take and lockedUntil's commands a studio request carries. The stand-in
 * counts the calls inside the scripts it mirrors call by call (scriptCalls); for the others, the Lua's own worst path is
 * written below (INSIDE), and a script this test does not price fails it. The file store and Meta are played in memory;
 * every store, address and account is synthetic.
 *
 * Both are measured again pressed by someone on the team, whose press writes a line in the store's activity log, with
 * the store named by the page and found by the address alone, against what the registry prices for that too.
 *
 * The file's routes are measured again with the store's lock held by another write for the longest a studio write
 * waits: each taking of the lock sends every try the wait holds (measured, 7), the lock found free only at the last.
 * The Meta route takes no store lock, and the test holds it to that.
 */
import { createHash, createHmac } from "node:crypto";
import { NextRequest } from "next/server";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { addProduct, claimHandle, ensureStatsId, ensureStoreId, setProductHidden, setProductStamp, storeFolder, storeForEmail } from "@/lib/store";
import { closeVaultUpload, openVaultUpload, signPieces } from "@/lib/vault";
import { copyFolder, DROP_QUEUE } from "@/lib/pdf-stamp";
import { TEAM_LOG_FENCE_COMMANDS, putMember } from "@/lib/team";
import { FILE_ATTACH_UNITS } from "@/lib/product-file";
import { finishMeta } from "@/lib/meta-ads";
import { META_ACCOUNT_UNITS } from "@/lib/studio-allowance-rules";
import { helpAnswer } from "@/lib/help-content";
import { readFileSync } from "node:fs";
import { POST as attach } from "@/app/api/store/file/attach/route";
import { POST as metaAds } from "@/app/api/store/meta-ads/route";
import { LOCKED_UNTIL_STAR_COMMANDS, TAKE_COMMANDS, TEAM_LOG_LINES_PER_STUDIO_REQUEST, UNIT_COST, request } from "./plan-cost-registry";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.NIMBUS_DATA_KEY ??= "tests-only-not-a-real-deployment-secret";
process.env.UPSTASH_REDIS_REST_URL ??= "http://stub";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const BUCKET = "test-files";
process.env.R2_ACCOUNT_ID = ACCOUNT;
process.env.R2_ACCESS_KEY_ID = "1234567890123456";
process.env.R2_SECRET_ACCESS_KEY = "x".repeat(32);
process.env.R2_BUCKET = BUCKET;
const SECRET = "meta-app-secret-for-tests-0123456789";
process.env.META_APP_ID = "123456789012345";
process.env.META_APP_SECRET = SECRET;
delete process.env.META_GRAPH_BASE;
delete process.env.META_GRAPH_VERSION;
console.error = () => {};

/** The commands and bytes one studio request prices, tied to the registry. */
const STUDIO_COMMANDS = 20 + TAKE_COMMANDS + LOCKED_UNTIL_STAR_COMMANDS;
const STUDIO_BYTES = 50_000;
/** The same with what is priced on every studio request beside it for the team's activity log (teamLogFenceUsd): what one pressed by someone on the team, whose line is written, may bill. */
const MATE_COMMANDS = STUDIO_COMMANDS + TEAM_LOG_LINES_PER_STUDIO_REQUEST * TEAM_LOG_FENCE_COMMANDS;
/** The commands of a take itself (lib/allowance.ts), counted at TAKE_COMMANDS whichever way it went. */
const TAKE_KEY = /^nl:(allow:studio|free:in):/;

/** Calls a script runs inside at its worst, for the scripts these routes send whose mirror does not count them. */
const INSIDE: Record<string, (command: (string | number)[]) => number> = {
  // HGET "#", HGET "~", the months over (HMGET, HDEL), the slots (HMGET, HSET, HDEL), "~" kept and "#" kept.
  "-- marktmorgen:store-data:v1": () => 9,
  "-- marktmorgen:extend:v1": () => 2,
  "-- marktmorgen:fenced-set:v1": () => 2,
  "-- marktmorgen:release:v1": () => 2,
  // A GET, a SET, and a DEL for each key after the first two.
  "-- marktmorgen:meta-if-connected:v1": (command) => 2 + Number(command[2]) - 2,
  // Counted by the stand-in itself (scriptCalls).
  "-- marktmorgen:meta-choose:v1": () => 0,
  "-- marktmorgen:team-log-live:v1": () => 0,
};

// The file store (R2) and Meta, in memory.
const R2 = `https://${ACCOUNT}.r2.cloudflarestorage.com`;
const objects = new Map<string, Uint8Array>();
const uploads = new Map<string, { key: string; parts: Map<number, Uint8Array> }>();
let made = 0;
let failDeletes: (key: string) => boolean = () => false;
const md5 = (bytes: Uint8Array) => createHash("md5").update(bytes).digest("hex");
const xml = (body: string, status = 200) => new Response(`<?xml version="1.0" encoding="UTF-8"?>${body}`, { status, headers: { "content-type": "application/xml" } });
const today = new Date().toISOString().slice(0, 10);
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const method = init?.method ?? "GET";
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
  if (url.hostname === "graph.facebook.com") {
    const path = url.pathname.replace(/^\/v\d+\.\d+/, "");
    const token = url.searchParams.get("access_token");
    if (token && url.searchParams.get("appsecret_proof") !== createHmac("sha256", SECRET).update(token).digest("hex")) return json({ error: { code: 190 } }, 400);
    if (path === "/oauth/access_token") return url.searchParams.get("grant_type") === "fb_exchange_token" ? json({ access_token: "EAAlong", expires_in: 5_184_000 }) : json({ access_token: "EAAshort" });
    if (path === "/me/permissions") return json({ data: [{ permission: "ads_read", status: "granted" }] });
    if (path === "/me") return json({ id: "10150000000000044" });
    if (path === "/me/adaccounts") return json({ data: [{ id: "act_333", account_id: "333", name: "Reads Ads", currency: "USD", account_status: 1 }, { id: "act_444", account_id: "444", name: "Other Ads", currency: "USD", account_status: 1 }] });
    if (path === "/act_333/insights" || path === "/act_444/insights") return json({ data: [{ campaign_id: "1", campaign_name: "Reel", spend: "30.00", date_start: today, publisher_platform: "instagram" }] });
    return json({ error: { code: 803, message: "unknown" } }, 404);
  }
  if (url.origin !== R2) return new Response(null, { status: 404 });
  const key = decodeURIComponent(url.pathname.slice(`/${BUCKET}/`.length));
  const body = init?.body == null ? new Uint8Array() : typeof init.body === "string" ? new TextEncoder().encode(init.body) : new Uint8Array(init.body as ArrayBuffer);
  if (!key) {
    if (method === "POST" && url.searchParams.has("delete")) {
      const keys = [...new TextDecoder().decode(body).matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) => m[1]);
      if (keys.some(failDeletes)) return xml("<Error><Code>InternalError</Code></Error>", 500);
      for (const k of keys) objects.delete(k);
      return xml(`<DeleteResult>${keys.map((k) => `<Deleted><Key>${k}</Key></Deleted>`).join("")}</DeleteResult>`);
    }
    const all = [...objects.keys()].filter((k) => k.startsWith(url.searchParams.get("prefix") ?? "")).sort();
    return xml(`<ListBucketResult><IsTruncated>false</IsTruncated>${all.map((k) => `<Contents><Key>${k}</Key><Size>${objects.get(k)!.byteLength}</Size></Contents>`).join("")}</ListBucketResult>`);
  }
  if (method === "POST" && url.searchParams.has("uploads")) {
    made += 1;
    uploads.set(`upload-${made}`, { key, parts: new Map() });
    return xml(`<InitiateMultipartUploadResult><Bucket>${BUCKET}</Bucket><Key>${key}</Key><UploadId>upload-${made}</UploadId></InitiateMultipartUploadResult>`);
  }
  const uploadId = url.searchParams.get("uploadId");
  if (uploadId) {
    const upload = uploads.get(uploadId)!;
    if (method === "PUT") {
      upload.parts.set(Number(url.searchParams.get("partNumber")), body);
      return new Response(null, { status: 200, headers: { ETag: `"${md5(body)}"` } });
    }
    if (method === "POST") {
      objects.set(key, upload.parts.get(1) ?? new Uint8Array());
      uploads.delete(uploadId);
      return xml(`<CompleteMultipartUploadResult><Key>${key}</Key></CompleteMultipartUploadResult>`);
    }
  }
  if (method === "DELETE") {
    if (failDeletes(key)) return xml("<Error><Code>InternalError</Code></Error>", 500);
    objects.delete(key);
    return new Response(null, { status: 204 });
  }
  const found = objects.get(key);
  if (!found) return method === "HEAD" ? new Response(null, { status: 404 }) : xml("<Error><Code>NoSuchKey</Code></Error>", 404);
  const about = { "content-length": String(found.byteLength), "content-type": "application/pdf" };
  return method === "HEAD" ? new Response(null, { status: 200, headers: about }) : new Response(found as BodyInit, { status: 200, headers: about });
}) as typeof fetch;

type Command = (string | number)[];
const post = (path: string, session: string, body: unknown) =>
  new NextRequest(`https://marktmorgen.com${path}`, { method: "POST", headers: { host: "marktmorgen.com", origin: "https://marktmorgen.com", "content-type": "application/json", cookie: `${SESSION_COOKIE}=${session}` }, body: JSON.stringify(body) });
const studioTaken = () => redis.keys().filter((k) => k.startsWith("nl:allow:studio:")).reduce((n, k) => n + Number(redis.run(["GET", k]) ?? 0), 0);

/**
 * The store's lock held by another write, for the longest a studio write waits (lib/store-lock-wait.ts
 * STUDIO_STORE_LOCK_WAIT_MS): `refuse` tries of each taking of the lock (lib/redis-lock.ts takeLock) find it held, every
 * one sent and billed; Infinity for a lock held past the wait. The clock moves only by takeLock's sleeps, each at its
 * shortest (no jitter), so the wait holds as many tries as it can.
 */
type Held = { refuse: number };
const STORE_LOCK = /^nl:store:lock:/;

/** Runs `send` and answers what it billed: commands sent, calls inside scripts, bytes, the studio units it took, and the tries of each taking of the store's lock. */
async function measure(send: () => Promise<Response>, held?: Held): Promise<{ status: number; billed: number; bytes: number; units: number; storeReads: number; tries: number[] }> {
  const real = redis.pipeline.bind(redis);
  let sent = 0, inside = 0, bytes = 0, storeReads = 0;
  let takes = 0;
  const calls = redis.scriptCalls;
  const taken = studioTaken();
  const tries = new Map<string, number>();
  const clock = { now: Date.now() };
  const [realNow, realTimeout, realRandom] = [Date.now, globalThis.setTimeout, Math.random];
  if (held) {
    Date.now = () => clock.now;
    Math.random = () => 0;
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      clock.now += ms ?? 0;
      return realTimeout(fn, 0);
    }) as typeof setTimeout;
  }
  redis.pipeline = (async (commands: Command[]) => {
    sent += commands.length;
    const refused = new Set<number>();
    commands.forEach((command, at) => {
      if (TAKE_KEY.test(String(command[1]))) takes += 1;
      if (command[0] === "GET" && String(command[1]).startsWith("nl:store:owner:")) storeReads += 1;
      if (command[0] === "SET" && STORE_LOCK.test(String(command[1])) && command.includes("NX")) {
        const token = String(command[2]);
        const n = (tries.get(token) ?? 0) + 1;
        tries.set(token, n);
        if (held && n <= held.refuse) refused.add(at);
      }
      if (command[0] !== "EVAL") return;
      const head = String(command[1]).split("\n")[0];
      const price = INSIDE[head];
      if (!price) throw new Error(`a script this test does not price: ${head}`);
      inside += price(command);
    });
    const ran = await real(commands.filter((_, at) => !refused.has(at)));
    const reply: unknown[] = [];
    let next = 0;
    commands.forEach((_, at) => reply.push(refused.has(at) ? null : ran[next++]));
    bytes += JSON.stringify(commands).length + JSON.stringify(reply).length;
    return reply;
  }) as typeof redis.pipeline;
  let status = 0;
  try {
    status = (await send()).status;
  } finally {
    redis.pipeline = real;
    [Date.now, globalThis.setTimeout, Math.random] = [realNow, realTimeout, realRandom];
  }
  return { status, billed: sent - takes + inside + (redis.scriptCalls - calls) + TAKE_COMMANDS + LOCKED_UNTIL_STAR_COMMANDS, bytes, units: studioTaken() - taken, storeReads, tries: [...tries.values()] };
}

/**
 * The most tries one taking of the store's lock makes before it gives up, measured: a lock held past the wait (the
 * write is refused as busy, nothing written).
 */
async function mostTries(send: () => Promise<Response>): Promise<number> {
  const got = await measure(send, { refuse: Infinity });
  // The route answers a store busy past the wait as its other failures (500, "server_error"): what this needs is that it was refused.
  if (got.status === 200) throw new Error("a lock held past the wait was not refused");
  if (got.tries.length !== 1) throw new Error(`the lock was taken ${got.tries.length} times before giving up`);
  return got.tries[0];
}

const OWNER = "studio-route-units@example.com";
const MATE = "studio-route-mate@example.com";

async function upload(folder: string, ownerId: string, name: string): Promise<string> {
  const bytes = new TextEncoder().encode(`%PDF ${name}`);
  const opened = await openVaultUpload({ folder, ownerId, name, bytes: bytes.byteLength, type: "application/pdf", multipart: true });
  if (!opened.ok) throw new Error(`not opened: ${opened.reason}`);
  const [piece] = (await signPieces(opened.upload.pathname, [1])) ?? [];
  const sent = await fetch(piece!.url, { method: "PUT", body: bytes as BodyInit });
  const closed = await closeVaultUpload(opened.upload.pathname, [sent.headers.get("ETag") ?? ""]);
  if (!closed.ok) throw new Error(`not closed: ${closed.reason}`);
  return opened.upload.pathname;
}

/** A store with a stamped PDF on a product, two folders of copies waiting to be deleted, and a second PDF uploaded. */
async function attachWorld(hidden: boolean) {
  redis.clear();
  objects.clear();
  failDeletes = () => false;
  await claimHandle(OWNER, "studio-route-units", "Studio Route Units", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  const product = await addProduct(OWNER, "Guide", "", "20", null);
  if (!product.ok) throw new Error("no product");
  const id = product.product.id;
  const folder = await storeFolder(OWNER);
  const session = await openSession(OWNER);
  const first = await upload(folder, id, "first.pdf");
  if ((await attach(post("/api/store/file/attach", session, { id, pathname: first, name: "first.pdf" }))).status !== 200) throw new Error("first attach");
  await setProductStamp(OWNER, id, true);
  // Taking the only file off a product on the store is refused (the last delivery): the product is a draft for that case.
  if (hidden) await setProductHidden(OWNER, id, true);
  const own = copyFolder({ pathname: first });
  objects.set(`${own}${"a".repeat(24)}/first.pdf`, new Uint8Array(3));
  for (let i = 0; i < 2; i += 1) {
    const other = own.replace(/[0-9a-f]{24}\/$/, `${String(i).repeat(24)}/`);
    objects.set(`${other}${"b".repeat(24)}/x.pdf`, new Uint8Array(3));
    redis.run(["SADD", DROP_QUEUE, other]);
  }
  const second = await upload(folder, id, "second.pdf");
  const store = (await storeForEmail(OWNER))!;
  if (!(await putMember(store, MATE, "admin"))) throw new Error("no team member");
  return { id, session, mate: await openSession(MATE), sid: store.sid!, first, own, second };
}

async function main(): Promise<void> {
  part("One studio request, as the registry prices it");
  is("the studio unit is priced at these commands and bytes", request("studio", STUDIO_COMMANDS, STUDIO_BYTES), UNIT_COST.studio);

  part("A file put on a product, or taken off, stays inside the units it takes (issue #5884)");
  const fails = { none: () => false, file: (first: string) => (key: string) => key === first, copies: (own: string) => (key: string) => key.startsWith(own) };
  for (const detach of [false, true]) {
    for (const failing of ["none", "file", "copies", "both"] as const) {
      const world = await attachWorld(detach);
      failDeletes = (key) =>
        failing === "both" ? fails.file(world.first)(key) || fails.copies(world.own)(key) : failing === "file" ? fails.file(world.first)(key) : failing === "copies" ? fails.copies(world.own)(key) : false;
      const name = `${detach ? "taking the stamped file off" : "replacing the stamped file"}, ${failing === "none" ? "every deletion done" : failing === "both" ? "both deletions failing" : `the ${failing === "file" ? "file's" : "copies'"} deletion failing`}`;
      const got = await measure(() => attach(post("/api/store/file/attach", world.session, detach ? { id: world.id, detach: true } : { id: world.id, pathname: world.second, name: "second.pdf" })));
      is(`${name}: done`, got.status, 200);
      is(`${name}: takes FILE_ATTACH_UNITS studio requests`, got.units, FILE_ATTACH_UNITS);
      // The guard's read, and the write's own under the store's lock: the route no longer reads it a third time.
      is(`${name}: reads the store's record twice`, got.storeReads, 2);
      is(`${name}: bills no more commands than they price (${got.billed} of ${FILE_ATTACH_UNITS * STUDIO_COMMANDS})`, got.billed <= FILE_ATTACH_UNITS * STUDIO_COMMANDS, true);
      is(`${name}: nor moves more bytes (${got.bytes} of ${FILE_ATTACH_UNITS * STUDIO_BYTES})`, got.bytes <= FILE_ATTACH_UNITS * STUDIO_BYTES, true);
    }
  }

  part("And with the store's lock held by another write for the longest a studio write waits");
  for (const detach of [false, true]) {
    const name = detach ? "taking the stamped file off" : "replacing the stamped file";
    const send = (world: Awaited<ReturnType<typeof attachWorld>>) => () =>
      attach(post("/api/store/file/attach", world.session, detach ? { id: world.id, detach: true } : { id: world.id, pathname: world.second, name: "second.pdf" }));
    const most = await mostTries(send(await attachWorld(detach)));
    is(`${name}: the wait holds more than one try (${most})`, most > 1, true);
    const world = await attachWorld(detach);
    failDeletes = (key) => fails.file(world.first)(key) || fails.copies(world.own)(key);
    const got = await measure(send(world), { refuse: most - 1 });
    is(`${name}, both deletions failing, the lock free only at the last try: done`, got.status, 200);
    is(`${name}: every taking of the lock waited its whole wait`, got.tries.length > 0 && got.tries.every((n) => n === most), true);
    is(`${name}: takes FILE_ATTACH_UNITS studio requests`, got.units, FILE_ATTACH_UNITS);
    is(`${name}: bills no more commands than they price, the wait's tries inside (${got.billed} of ${FILE_ATTACH_UNITS * STUDIO_COMMANDS})`, got.billed <= FILE_ATTACH_UNITS * STUDIO_COMMANDS, true);
    is(`${name}: nor moves more bytes (${got.bytes} of ${FILE_ATTACH_UNITS * STUDIO_BYTES})`, got.bytes <= FILE_ATTACH_UNITS * STUDIO_BYTES, true);
  }

  part("And pressed by someone on the team, whose press writes a line in the activity log");
  for (const detach of [false, true]) {
    for (const named of [true, false]) {
      const world = await attachWorld(detach);
      failDeletes = (key) => fails.file(world.first)(key) || fails.copies(world.own)(key);
      const send = () => attach(post(`/api/store/file/attach${named ? `?store=${world.sid}` : ""}`, world.mate, detach ? { id: world.id, detach: true } : { id: world.id, pathname: world.second, name: "second.pdf" }));
      const most = await mostTries(send);
      const lines = () => Number(redis.run(["LLEN", `nl:team:log:${world.sid}`]));
      const before = lines();
      const got = await measure(send, { refuse: most - 1 });
      const name = `${detach ? "taking the stamped file off" : "replacing the stamped file"}, the store ${named ? "named by the page" : "found by the address"}, both deletions failing, after the longest wait`;
      is(`${name}: done, one line written`, [got.status, lines() - before], [200, 1]);
      is(`${name}: bills no more commands than are priced (${got.billed} of ${FILE_ATTACH_UNITS * MATE_COMMANDS})`, got.billed <= got.units * MATE_COMMANDS && got.units === FILE_ATTACH_UNITS, true);
      is(`${name}: nor moves more bytes (${got.bytes} of ${FILE_ATTACH_UNITS * STUDIO_BYTES})`, got.bytes <= FILE_ATTACH_UNITS * STUDIO_BYTES, true);
    }
  }

  part("Choosing a Meta ad account stays inside the units it takes (issue #5894)");
  redis.clear();
  await claimHandle(OWNER, "studio-route-units", "Studio Route Units", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  const store = (await storeForEmail(OWNER))!;
  const connected = await finishMeta({ statsId: store.statsId!, sid: store.sid, code: "good-code", redirect: "https://marktmorgen.com/api/integrations/meta/callback", by: OWNER, owner: { email: store.email, handle: store.handle }, currency: store.currency, startedAt: Date.now() });
  if (!connected.ok) throw new Error("not connected");
  const connKey = `nl:metaads:conn:${store.statsId}`;
  redis.run(["SET", connKey, JSON.stringify({ ...(JSON.parse(String(redis.run(["GET", connKey]))) as object), account: "act_333" })]);
  const session = await openSession(OWNER);
  const got = await measure(() => metaAds(post("/api/store/meta-ads", session, { action: "account", id: "act_444" })));
  is("the account is chosen", got.status, 200);
  is("it takes META_ACCOUNT_UNITS studio requests", got.units, META_ACCOUNT_UNITS);
  is(`it bills no more commands than they price (${got.billed} of ${META_ACCOUNT_UNITS * STUDIO_COMMANDS})`, got.billed <= META_ACCOUNT_UNITS * STUDIO_COMMANDS, true);
  is(`nor moves more bytes (${got.bytes} of ${META_ACCOUNT_UNITS * STUDIO_BYTES})`, got.bytes <= META_ACCOUNT_UNITS * STUDIO_BYTES, true);
  is("it takes no store lock, so no lock's wait is left out", got.tries.length, 0);
  if (!(await putMember(store, MATE, "admin"))) throw new Error("no team member");
  const mate = await openSession(MATE);
  const byMate = await measure(() => metaAds(post("/api/store/meta-ads", mate, { action: "account", id: "act_333" })));
  is(`pressed by someone on the team, it bills no more than is priced (${byMate.billed} of ${META_ACCOUNT_UNITS * MATE_COMMANDS})`, [byMate.status, byMate.billed <= META_ACCOUNT_UNITS * MATE_COMMANDS], [200, true]);

  part("Read before review: where the figures are explained, both are named with their counts");
  is("in the help answer", helpAnswer("What else does my plan cover each month?").includes(`Putting an uploaded file on a product, or taking a file off, counts as ${FILE_ATTACH_UNITS} besides the upload itself, and choosing a Meta ad account as ${META_ACCOUNT_UNITS}.`), true);
  is("and under the studio's own figures", readFileSync("app/studio/page.tsx", "utf8").includes("putting an uploaded file on a product, or taking a file off, as ${FILE_ATTACH_UNITS} besides the upload itself, choosing a Meta ad account as ${META_ACCOUNT_UNITS},"), true);
  done();
}

main().catch((error) => {
  console.log(error);
  process.exit(1);
});
