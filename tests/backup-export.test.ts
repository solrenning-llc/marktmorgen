/**
 * 273 [BK1]: the daily export of the store's database (lib/backup-export.ts)
 * and a restore of it into an empty database, against the in-memory
 * stand-in (lib/redis-memory.ts), synthetic data only. Nothing real is read
 * or written, and nothing schedules it: the export is built and tested, off.
 *
 * What fails here:
 *   - a key of ours left out, or a key that is not ours taken;
 *   - a type, a value or an expiry that does not come back the same;
 *   - a snapshot handed back when the command budget or the row cap ran out
 *     (never a partial copy that looks whole);
 *   - a restore that writes over a key the target already has;
 *   - a restored contract ledger whose terms are missing, changed or not read taken as good, or one told as another;
 *   - the commands spent not counted (each SCAN, and a DUMP and a PEXPIRETIME
 *     per key), or a DUMP sent when the budget was already short;
 *   - a walk that stops at its first page, or loops on a cursor that does not
 *     move; a key deleted between the walk and its copy copied, or refused;
 *   - a copy heavier than the backup format seals let through.
 * The stand-in is wrapped so the test sees every command it is sent, and its
 * SCAN can be made to answer in small pages (independent review, 31/10/2026).
 */
import { MemoryRedis } from "@/lib/redis-memory";
import { BACKUP_MAX_BYTES, exportSnapshot, restoreSnapshot, type RestoreTarget } from "@/lib/backup-export";
import { COMMERCIAL_TERMS_LEDGER, LEDGER_COPY_BYTES_MOST, citedBy, commercialTermsDigest } from "@/lib/commercial-terms-digest";
import { openBackup, sealBackup } from "@/lib/backup-codec";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const T0 = 1_792_640_000_000;

/** Everything a key holds, as a test can compare it. */
function look(db: MemoryRedis, key: string): unknown {
  const type = db.run(["TYPE", key]);
  const value =
    type === "string" ? db.run(["GET", key])
    : type === "hash" ? db.run(["HGETALL", key])
    : type === "set" ? (db.run(["SMEMBERS", key]) as string[]).sort()
    : type === "zset" ? db.run(["ZSCAN", key, 0])
    : type === "list" ? db.run(["LRANGE", key, 0, -1])
    : null;
  return { type, value, pttl: db.run(["PTTL", key]) };
}

function into(db: MemoryRedis): RestoreTarget {
  return {
    exists: async (keys) => keys.map((key) => Number(db.run(["EXISTS", key]))),
    restore: async (key, expiresAt, dump) => db.run(["RESTORE", key, expiresAt ?? 0, Buffer.from(dump, "base64").toString("utf8"), ...(expiresAt ? ["ABSTTL"] : [])]) === "OK",
    read: async (command) => db.run(command),
  };
}

/** Every command the stand-in was sent, in order. */
const sent: string[][] = [];
/** When set, SCAN answers this many keys a page: an empty first page with a non-zero cursor, then pages that repeat the key before. */
let page: number | null = null;
/** When set, SCAN always answers this same non-zero cursor. */
let stuck = false;
/** A key deleted just before the first DUMP request reaches the stand-in. */
let dropBeforeDump: string | null = null;
/** When set, every PEXPIRETIME reply is replaced by this value, one the code cannot read as a time. */
let oddExpiry: { value: unknown } | null = null;
const real = redis.pipeline.bind(redis);
(redis as unknown as { pipeline: typeof redis.pipeline }).pipeline = (async (list: (string | number)[][]) => {
  for (const command of list) sent.push(command.map(String));
  const [first] = list;
  if (list.length === 1 && first[0] === "SCAN" && stuck) return [["7", []]];
  if (list.length === 1 && first[0] === "SCAN" && page) {
    const all = ((await real([["SCAN", "0", "MATCH", "*"]]))[0] as [string, string[]])[1].sort();
    const cursor = String(first[1]);
    if (cursor === "0") return [["p0", []]];
    const from = Number(cursor.slice(1));
    const next = from + page >= all.length ? "0" : `p${from + page}`;
    return [[next, [...(from > 0 ? [all[from - 1]] : []), ...all.slice(from, from + page)]]];
  }
  if (dropBeforeDump && list.some((command) => command[0] === "DUMP")) {
    redis.run(["DEL", dropBeforeDump]);
    dropBeforeDump = null;
  }
  if (oddExpiry && list.some((command) => command[0] === "PEXPIRETIME")) {
    const replies = await real(list);
    return replies.map((reply, i) => (list[i][0] === "PEXPIRETIME" ? oddExpiry!.value : reply));
  }
  return real(list);
}) as typeof redis.pipeline;
const sentKinds = (from: number) => sent.slice(from).map((command) => command[0]);

async function main(): Promise<void> {
  redis.clear();
  redis.now = () => T0;
  redis.run(["SET", "nl:store:one", "a shop with ü and 🙂"]);
  redis.run(["HSET", "nl:stats:x:2026-10-31", "v", "3", "r:direct", "2"]);
  redis.run(["PEXPIRE", "nl:stats:x:2026-10-31", 86_400_000]);
  redis.run(["SADD", "nl:traffic:day:x", "a", "b", "c"]);
  redis.run(["ZADD", "nl:live:x", 5, "one", 7, "two"]);
  redis.run(["RPUSH", "nl:queue:x", "first", "second"]);
  redis.run(["SET", "other:product:key", "not ours"]);
  for (let i = 0; i < 40; i += 1) redis.run(["SET", `nl:many:${String(i).padStart(2, "0")}`, String(i)]);

  part("Everything of ours, and nothing else");
  const made = await exportSnapshot({ maxRows: 1_000, maxCommands: 10_000, batch: 16, maxBytes: 4_000_000, now: T0 });
  if (!made.ok) throw new Error(`export refused: ${made.reason}`);
  const keys = made.snapshot.rows.map((r) => r.key);
  is("every nl: key, each once, in order", [keys.length, new Set(keys).size, keys.includes("other:product:key"), keys.join() === [...keys].sort().join()], [45, 45, false, true]);
  is("an expiry is kept as the moment it ends, a key without one as none", [made.snapshot.rows.find((r) => r.key === "nl:stats:x:2026-10-31")?.expiresAt, made.snapshot.rows.find((r) => r.key === "nl:store:one")?.expiresAt], [T0 + 86_400_000, null]);
  is("the commands spent are counted: each SCAN, a DUMP and a PEXPIRETIME a key", made.commands === made.scans + 2 * 45 && made.scans >= 1, true);
  is("and they are what the stand-in was sent", [sent.filter((c) => c[0] === "DUMP").length, sent.filter((c) => c[0] === "PEXPIRETIME").length, sent.filter((c) => c[0] === "SCAN").length], [45, 45, made.scans]);

  part("It comes back the same, into an empty database");
  const key = Buffer.alloc(32, 9);
  const sealed = sealBackup(made.snapshot, key);
  const opened = openBackup(sealed, key);
  const fresh = new MemoryRedis();
  fresh.now = () => T0 + 1_000;
  const restored = await restoreSnapshot(opened, into(fresh), T0 + 1_000);
  is("restored, every key", restored, { ok: true, keys: 45 });
  is("each type, value and expiry the same", keys.every((k) => {
    const a = look(redis, k) as { type: string; value: unknown; pttl: number };
    const b = look(fresh, k) as { type: string; value: unknown; pttl: number };
    return a.type === b.type && JSON.stringify(a.value) === JSON.stringify(b.value) && (a.pttl === -1 ? b.pttl === -1 : Math.abs(a.pttl - 1_000 - b.pttl) <= 1);
  }), true);
  is("and nothing that is not ours", fresh.run(["EXISTS", "other:product:key"]), 0);

  part("Never over a key the target already has");
  const busy = new MemoryRedis();
  busy.now = () => T0 + 1_000;
  busy.run(["SET", "nl:store:one", "newer"]);
  is("refused before anything is written", [await restoreSnapshot(opened, into(busy), T0 + 1_000), busy.run(["GET", "nl:store:one"]), busy.run(["EXISTS", "nl:queue:x"])], [{ ok: false, reason: "exists", keys: 1 }, "newer", 0]);

  part("A cap reached is a refusal, never part of a copy");
  const before = sent.length;
  const budget = await exportSnapshot({ maxRows: 1_000, maxCommands: 50, batch: 16, maxBytes: 4_000_000, now: T0 });
  is("the command budget: refused, and not one DUMP was sent", [budget.ok, !budget.ok && budget.reason, sentKinds(before).includes("DUMP")], [false, "budget", false]);
  const heavyFrom = sent.length;
  const heavy = await exportSnapshot({ maxRows: 1_000, maxCommands: 10_000, batch: 16, maxBytes: 2_000, now: T0 });
  is("the size: refused as soon as it is passed, and no batch sent after", [heavy.ok, !heavy.ok && heavy.reason, ((n) => n < 45 && n % 16 === 0)(sentKinds(heavyFrom).filter((k) => k === "DUMP").length)], [false, "too_big", true]);
  is("more than the format seals is not a limit", (await exportSnapshot({ maxRows: 1_000, maxCommands: 10_000, batch: 16, maxBytes: 5_000_000, now: T0 })).ok, false);
  const rows = await exportSnapshot({ maxRows: 10, maxCommands: 10_000, batch: 16, maxBytes: 4_000_000, now: T0 });
  is("the row cap", [rows.ok, !rows.ok && rows.reason], [false, "too_many"]);
  is("bad limits refused", (await exportSnapshot({ maxRows: 0, maxCommands: 10, batch: 16, maxBytes: 4_000_000, now: T0 })).ok, false);

  part("A walk in pages, as a real server answers");
  page = 7;
  const paged = await exportSnapshot({ maxRows: 1_000, maxCommands: 10_000, batch: 16, maxBytes: 4_000_000, now: T0 });
  page = null;
  is("an empty first page and repeated keys: every key, each once, over every page", [paged.ok && paged.snapshot.rows.length, paged.ok && new Set(paged.snapshot.rows.map((r) => r.key)).size, paged.ok && paged.scans > 5], [45, 45, true]);
  stuck = true;
  const loop = await exportSnapshot({ maxRows: 1_000, maxCommands: 10_000, batch: 16, maxBytes: 4_000_000, now: T0 });
  stuck = false;
  is("a cursor that does not move: refused, not walked until the budget is spent", [loop.ok, !loop.ok && loop.reason, !loop.ok && loop.commands], [false, "unreadable", 2]);
  for (const value of [true, "01", [1], "1792640000000"]) {
    oddExpiry = { value };
    const odd = await exportSnapshot({ maxRows: 1_000, maxCommands: 10_000, batch: 16, maxBytes: 4_000_000, now: T0 });
    oddExpiry = null;
    is(`an expiry answered as ${JSON.stringify(value)}: unreadable, never a key left out as already ended (CX-123 rule 24)`, [odd.ok, !odd.ok && odd.reason], [false, "unreadable"]);
  }
  dropBeforeDump = "nl:queue:x";
  const dropped = await exportSnapshot({ maxRows: 1_000, maxCommands: 10_000, batch: 16, maxBytes: 4_000_000, now: T0 });
  is("a key deleted between the walk and its copy: the copy is made, without it", [dropped.ok, dropped.ok && dropped.snapshot.rows.length, dropped.ok && dropped.snapshot.rows.some((r) => r.key === "nl:queue:x")], [true, 44, false]);
  redis.run(["RPUSH", "nl:queue:x", "first", "second"]);

  part("A key gone between the scan and its copy is left out, not copied empty");
  redis.run(["PEXPIRE", "nl:many:00", 1]);
  redis.now = () => T0 + 5;
  const later = await exportSnapshot({ maxRows: 1_000, maxCommands: 10_000, batch: 16, maxBytes: 4_000_000, now: T0 + 5 });
  is("gone, so not in the copy, which is still made", [later.ok, later.ok && later.snapshot.rows.some((r) => r.key === "nl:many:00")], [true, false]);
  is("a restore of nothing writes nothing and asks nothing", await restoreSnapshot({ version: 1, capturedAt: T0, rows: [] }, { exists: async () => { throw new Error("asked"); }, restore: async () => false, read: async () => null }, T0), { ok: true, keys: 0 });

  part("The commercial terms the contract ledger keeps are read back after a restore, each digest recomputed");
  const terms = JSON.stringify({ schemaVersion: 7, words: "ação — | ".repeat(2_000) });
  const digest = commercialTermsDigest(terms)!;
  /** The ledger of one contract, with these fields over it, copied, sealed, opened and restored. */
  const drill = async (fields: Record<string, string | null>, read?: RestoreTarget["read"]) => {
    redis.clear();
    const ledger = { reserved: "50", carried: "0", "pending:one": "ctr_one", "grant:ctr_one": "receipt", "cites:ctr_one": citedBy("ctr_one", digest), terms: `${digest} `, [`terms:${digest}`]: terms, ...fields };
    redis.run(["HSET", COMMERCIAL_TERMS_LEDGER, ...Object.entries(ledger).filter(([, value]) => value !== null).flat() as string[]]);
    const copy = await exportSnapshot({ maxRows: 10, maxCommands: 100, batch: 1, maxBytes: 4_000_000, now: T0 + 5 });
    if (!copy.ok) throw new Error(copy.reason);
    const empty = new MemoryRedis();
    empty.now = () => T0 + 5;
    const target = into(empty);
    return restoreSnapshot(openBackup(sealBackup(copy.snapshot, key), key), read ? { ...target, read } : target, T0 + 5);
  };
  const refused = (reason: string, cited = true) => ({ ok: false, reason, ...(cited ? { digest } : {}), keys: 1 });
  is("the text whole: restored", await drill({}), { ok: true, keys: 1 });
  is("a citation that is another contract's: refused", await drill({ "cites:ctr_one": citedBy("ctr_two", digest) }), refused("terms_digest_mismatch"));
  is("a full ledger is over what one run copies while its review sets neither maxRunBytes nor maxParts, as the registry says", LEDGER_COPY_BYTES_MOST > BACKUP_MAX_BYTES, true);
  let asked = 0;
  const gone = { version: 1 as const, capturedAt: T0, rows: [{ key: COMMERCIAL_TERMS_LEDGER, expiresAt: T0 + 10, dump: "AA==" }] };
  is("a ledger whose end passed while the restore ran: skipped as any other key, and not read", [await restoreSnapshot(gone, { exists: async () => [0], restore: async () => "skipped", read: async () => { asked += 1; return null; } }, T0), asked], [{ ok: true, keys: 0, skipped: 1 }, 0]);
  for (const [what, ends, answer] of [
    ["a ledger whose end passed after it was written and before it was read: counted as skipped", T0 + 10, { ok: true, keys: 0, skipped: 1 }],
    ["one with no end, not there any more: refused", null, { ok: false, reason: "terms_unknown", keys: 1 }],
  ] as const) {
    is(what, await restoreSnapshot({ ...gone, rows: [{ ...gone.rows[0], expiresAt: ends }] }, { exists: async () => [0], restore: async () => true, read: async () => ["0", []] }, T0), answer);
  }
  is("one with an end, still there without its terms: refused", await restoreSnapshot(gone, { exists: async () => [(asked += 1) > 1 ? 1 : 0], restore: async () => true, read: async () => ["0", []] }, T0), { ok: false, reason: "terms_unknown", keys: 1 });
  asked = 0;
  is("and when the database does not say whether it is there: refused", await restoreSnapshot(gone, { exists: async () => { if ((asked += 1) > 1) throw new Error("no answer"); return [0]; }, restore: async () => true, read: async () => ["0", []] }, T0), { ok: false, reason: "terms_unknown", keys: 1 });
  is("a ledger with no contract yet, so no terms: restored", await drill({ "grant:ctr_one": null, "cites:ctr_one": null, terms: null, [`terms:${digest}`]: null, reserved: "0" }), { ok: true, keys: 1 });
  is("only money carried from before, so no contract and no terms: restored", await drill({ "grant:ctr_one": null, "cites:ctr_one": null, terms: null, [`terms:${digest}`]: null, reserved: "100", carried: "100" }), { ok: true, keys: 1 });
  is("carried money and one contract over it, no terms: refused", await drill({ "grant:ctr_one": null, "cites:ctr_one": null, terms: null, [`terms:${digest}`]: null, reserved: "150", carried: "100" }), refused("terms_unknown", false));
  is("one letter of the text changed: refused", await drill({ [`terms:${digest}`]: terms.replace("ação", "acão") }), refused("terms_digest_mismatch"));
  is("the same with only money carried from before: a listed text is still checked", await drill({ [`terms:${digest}`]: terms.replace("ação", "acão"), reserved: "100", carried: "100" }), refused("terms_digest_mismatch"));
  is("the text missing: refused", await drill({ [`terms:${digest}`]: null }), refused("terms_unknown"));
  is("the text and its place in the list missing, with a contract: refused", await drill({ [`terms:${digest}`]: null, terms: null }), refused("terms_unknown", false));
  is("a version lost whole while another is kept, and a contract cites it: refused", await drill({ "cites:ctr_two": digest.replace("v7", "v6") }), { ...refused("terms_unknown"), digest: digest.replace("v7", "v6") });
  is("the list cut short: refused", await drill({ terms: digest }), refused("terms_digest_invalid", false));
  is("the list holds words, not a digest: refused, and the words are not repeated", await drill({ terms: "words " }), refused("terms_digest_invalid", false));
  is("the database gives no answer to the read: refused as not read, not as changed", await drill({}, async () => { throw new Error("no answer"); }), refused("terms_unread", false));
  let reads = 0;
  is("no answer to the second read: the same", await drill({}, async () => { if (reads++) throw new Error("no answer"); return ["7", ["terms", `${digest} `]]; }), refused("terms_unread", false));
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
