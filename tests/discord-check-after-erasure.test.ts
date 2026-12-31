/**
 * #4660 (Codex L, HIGH, erasure; reproduced by Claude 2 on main e4dbb5e9bf): the scheduled Discord check
 * (lib/discord-access.ts checkMember) reads a member, then asks whether they still hold what gives their roles.
 * A person's erasure that lands in between takes their roles back and deletes their row, the link from their
 * address and their place in the line; the check, still holding the old member, then wrote all three back with
 * no expiry (keepMember). A join, a check and a deletion of one account now wait for each other (withMembers), and the
 * check writes only over the row it read (lib/discord-store.ts keepCheckedMember, ORDER_WRITE_IF_SAME), for a
 * Disconnect, which waits for nobody. Control: a check with nothing in between still keeps the member and puts them back in line.
 * Synthetic store, person and Discord ids; in-memory Redis; the pause stands for the request being in flight.
 */
import { emailKey, storeKey } from "@/lib/learn";
import * as access from "@/lib/discord-access";
import { checkMember, forgetDiscordPerson, joinServer, sweepDiscord } from "@/lib/discord-access";
import { forgetServer } from "@/lib/discord-store";
import { MAX_DISCORD_PRODUCTS } from "@/lib/discord-rules";
import { erasePerson } from "@/lib/person-erasure";
import { addProduct } from "@/lib/store";
import { normaliseEmail } from "@/lib/auth";
import { ownerKey, storeForEmail, storeRef, type Store } from "@/lib/store";
import { suppressCommand, suppressedKey } from "@/lib/suppression";
import { UnknownReplyError } from "@/lib/redis-reply";
import { store as redis } from "./redis-stub";
import { OWNER, makeWorld } from "./erasure-world";
import { RELEASE } from "@/lib/redis-lock";
import { done, is, part } from "./check";
import { DISCORD_CHECK_COMMANDS } from "./plan-cost-registry";
import { DISCORD_LOCK_BYTES } from "./store-data-registry";

/** Every role given (PUT) or taken back (DELETE), and what happens while one is being given. */
const roles: string[] = [];
let whileGiven: (() => Promise<void>) | null = null;
let whileTaken: (() => Promise<void>) | null = null;
/** The role Discord refuses to take back. */
let refused = "";
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.hostname.includes("discord")) {
    const role = /\/members\/\d+\/roles\/(\d+)$/.exec(url.pathname)?.[1];
    if (role) roles.push(`${init?.method} ${role}`);
    if (role && init?.method === "PUT") await whileGiven?.();
    if (role && init?.method === "DELETE") await whileTaken?.();
    if (role && role === refused && init?.method === "DELETE") return new Response(null, { status: 403 });
    return new Response(null, { status: 204 });
  }
  return new Response(JSON.stringify({ object: "list", data: [], has_more: false }), { status: 200 });
}) as typeof fetch;

// Read by name, so that this file also runs over the code before them.
const { MEMBER_LOCK_SECONDS = 0, memberLockKey = () => "no lock" } = access as Partial<typeof access>;
const USER = "123456789012345678";
const SERVER = "223456789012345678";
const ROLE = "323456789012345678";
type Command = (string | number)[];

async function main(): Promise<void> {
  process.env.DISCORD_CLIENT_ID = "400000000000000001";
  process.env.DISCORD_CLIENT_SECRET = "synthetic-secret";
  process.env.DISCORD_BOT_TOKEN = "synthetic-token";
  process.env.STRIPE_SECRET_KEY = "sk_test_d2_stand_in";
  redis.clear();
  const world = await makeWorld();
  const store = world.store;
  // The store sells as many products as may give a role at the most; one does, unless a part says more.
  const more: string[] = [];
  while (more.length < MAX_DISCORD_PRODUCTS - 1) {
    const made = await addProduct(OWNER, `Guide ${more.length + 1}`, "A file.", "9", null);
    if (!made.ok) throw new Error("a product of the synthetic store was not made");
    more.push(made.product.id);
  }
  const EMAIL = normaliseEmail("d2-discord@example.test");
  const productId = world.courseProduct;
  const room = storeKey(store);
  const memberKey = `nl:dc:mem:${room}`;
  const addressKey = `nl:dc:addr:${room}:${emailKey(EMAIL)}`;
  const heldKey = `nl:dc:ok:${room}:${emailKey(EMAIL)}:${productId}`;
  const original = redis.pipeline.bind(redis);

  let reached!: () => void;
  const cachedEligibilityRead = new Promise<void>((r) => (reached = r));
  let release!: () => void;
  const hold = new Promise<void>((r) => (release = r));
  let paused = false;
  let asked = 0;
  redis.pipeline = (async (commands: Command[]) => {
    asked += commands.filter((c) => c[0] === "SET" && String(c[1]).startsWith("nl:dc:mlock:")).length;
    const out = await original(commands);
    if (!paused && commands.length === 1 && commands[0][0] === "GET" && commands[0][1] === heldKey) {
      paused = true;
      reached();
      await hold;
    }
    return out;
  }) as typeof redis.pipeline;

  await original([
    ["SET", `nl:dc:srv:${room}`, JSON.stringify({ id: SERVER, name: "Server", at: 1, kick: false })],
    ["HSET", `nl:dc:prod:${room}`, productId, JSON.stringify([ROLE])],
    ["HSET", memberKey, USER, JSON.stringify({ e: EMAIL, n: "buyer", p: [productId], r: [ROLE], at: 1, checked: 1 })],
    ["SET", addressKey, USER],
    ["SET", heldKey, JSON.stringify({ v: "1", ok: true })],
    ["ZADD", "nl:dc:due", 1, `${store.sid}|${USER}`],
  ]);
  const kept = async () => {
    const [member, link] = await original([["HGET", memberKey, USER], ["GET", addressKey]]);
    return { member: member !== null, link };
  };

  part("a person deleted while a check of them is running: the deletion waits for it, and nothing of theirs is left");
  const checking = checkMember(store.sid, USER);
  await cachedEligibilityRead;
  asked = 0;
  const late = await erasePerson(store, EMAIL, { kind: "person" });
  is("the deletion asks for the lock three times, as lib/erasure-rules.ts counts it", asked, 3);
  is("a check that stays running: the deletion says that it did not finish, and what it would delete is kept", [late.ok, await kept()], [false, { member: true, link: USER }]);
  const erasing = erasePerson(store, EMAIL, { kind: "person" });
  release();
  is("the check ends, then the deletion", [await checking, (await erasing).ok], ["kept", true]);
  is("member and link gone", await kept(), { member: false, link: null });
  const [next] = await original([["ZSCORE", "nl:dc:due", `${store.sid}|${USER}`]]);
  is("and their place in the line", next, null);

  part("control: a check with nothing in between keeps the member and puts them back in line");
  redis.pipeline = original as typeof redis.pipeline;
  await original([
    ["HSET", memberKey, USER, JSON.stringify({ e: EMAIL, n: "buyer", p: [productId], r: [ROLE], at: 1, checked: 1 })],
    ["SET", addressKey, USER],
    ["SET", heldKey, JSON.stringify({ v: "1", ok: true })],
    ["ZADD", "nl:dc:due", 1, `${store.sid}|${USER}`],
  ]);
  const outcome = await checkMember(store.sid, USER);
  is("the check answers kept", outcome, "kept");
  is("the member and their link stay", await kept(), { member: true, link: USER });
  const [again] = await original([["ZSCORE", "nl:dc:due", `${store.sid}|${USER}`]]);
  is("they are back in line for the next check", Number(again) > 1, true);

  part("a role being given while the person is deleted, and while they join again");
  const without = JSON.stringify({ e: EMAIL, n: "buyer", p: [], r: [], at: 1, checked: 1 });
  const ready = () => original([["DEL", suppressedKey(store.listId as string)], ["SET", `nl:dc:srv:${room}`, JSON.stringify({ id: SERVER, name: "Server", at: 1, kick: false })], ["HSET", `nl:dc:prod:${room}`, productId, JSON.stringify([ROLE])], ["HSET", memberKey, USER, without], ["SET", addressKey, USER], ["SET", heldKey, JSON.stringify({ v: "1", ok: true })]]);
  await ready();
  roles.length = 0;
  let after: Promise<unknown> = Promise.resolve();
  whileGiven = async () => { whileGiven = null; after = erasePerson(store, EMAIL, { kind: "person" }).then((done) => done.ok); };
  is("deleted meanwhile: the check ends first, then the deletion", [await checkMember(store.sid, USER), await after], ["changed", true]);
  is("nothing kept of them, and the role is taken back", [await kept(), roles], [{ member: false, link: null }, [`PUT ${ROLE}`, `DELETE ${ROLE}`]]);
  await ready();
  roles.length = 0;
  whileGiven = async () => { whileGiven = null; refused = ROLE; after = erasePerson(store, EMAIL, { kind: "person" }).then((done) => (done.ok ? done.notes : done)); };
  await checkMember(store.sid, USER);
  is("Discord refuses to take it back: the deletion says so to the creator", [await after, roles.at(-1)], [["discord-roles"], `DELETE ${ROLE}`]);
  refused = "";
  await ready();
  const join = () => joinServer({ store, email: EMAIL, accessToken: "t", user: { id: USER, name: "buyer again" } });
  whileGiven = async () => { whileGiven = null; after = join().then((done) => done.ok); };
  is("joined again meanwhile: the check ends first, then the join", [await checkMember(store.sid, USER), await after], ["changed", true]);
  const row = JSON.parse(String((await original([["HGET", memberKey, USER]]))[0])) as { n: string; r: string[] };
  is("their row is the join's, and names the role", [row.n, row.r], ["buyer again", [ROLE]]);
  await ready();
  roles.length = 0;
  let meanwhile = "";
  whileGiven = async () => { whileGiven = null; meanwhile = await checkMember(store.sid, USER); };
  is("a check while they join: later, with nothing given or taken", [(await join()).ok, meanwhile, roles], [true, "later", [`PUT ${ROLE}`]]);
  const [mark] = await original([["PTTL", memberLockKey(room, USER)]]);
  is("the lock is let go", mark, -2);
  is("and outlasts any request here", MEMBER_LOCK_SECONDS > 300, true);

  part("a first join, while the person is deleted: the deletion has no account to wait for yet");
  const nobody = async () => { await ready(); await original([["HDEL", memberKey, USER], ["DEL", addressKey], ["DEL", "nl:dc:due"]]); roles.length = 0; };
  const line = async () => (await original([["EXISTS", "nl:dc:due"]]))[0];
  await nobody();
  let deleted: unknown;
  whileGiven = async () => { whileGiven = null; deleted = (await erasePerson(store, EMAIL, { kind: "person" })).ok; };
  is("the join asks to try again", [await join(), deleted], [{ ok: false, reason: "failed" }, true]);
  is("nothing is kept of them, and the role is taken back", [await kept(), await line(), roles], [{ member: false, link: null }, 0, [`PUT ${ROLE}`, `DELETE ${ROLE}`]]);
  // A role that stays with them is said in the log, by how many and with nobody named: the deletion is over by then.
  let stays: string[] = [];
  const leftOver = async (work: () => Promise<unknown>) => {
    const quiet = console.error, said: string[] = [];
    console.error = (...words: unknown[]) => void said.push(words.map(String).join(" "));
    try { await work(); } finally { console.error = quiet; }
    const line = said.filter((words) => words.includes("could not be taken back"));
    stays = said.filter((words) => words.includes("could not be taken away: it stays"));
    return [line.length, line[0]?.match(/^\d+/)?.[0] ?? "", line.some((words) => words.includes(EMAIL) || words.includes(USER)), await kept()];
  };
  const erasedMeanwhile = async () => { whileGiven = null; deleted = (await erasePerson(store, EMAIL, { kind: "person" })).ok; };
  await nobody();
  refused = ROLE;
  whileGiven = erasedMeanwhile;
  is("Discord does not take the role back: said, and nothing is kept of them", await leftOver(join), [1, "1", false, { member: false, link: null }]);
  refused = "";
  const withAll = (await storeForEmail(OWNER))!;
  // Four products more, three roles each: thirteen with the first one's, where a deletion makes ten calls at the most.
  const four = more.slice(0, 4), many = (i: number) => [0, 1, 2].map((n) => `6${String(i * 3 + n).padStart(17, "0")}`);
  await nobody();
  await original([["HSET", `nl:dc:prod:${room}`, ...four.flatMap((id, i) => [id, JSON.stringify(many(i))])], ...four.map((id) => ["SET", `nl:dc:ok:${room}:${emailKey(EMAIL)}:${id}`, JSON.stringify({ v: "1", ok: true })])]);
  whileGiven = erasedMeanwhile;
  is("thirteen roles, of which ten are taken back: the other three are said", await leftOver(() => joinServer({ store: withAll, email: EMAIL, accessToken: "t", user: { id: USER, name: "buyer again" } })), [1, "3", false, { member: false, link: null }]);
  await original([["HDEL", `nl:dc:prod:${room}`, ...four]]);
  whileGiven = erasedMeanwhile;
  await nobody();
  is("control: every role taken back, and nothing is said", await leftOver(join), [0, "", false, { member: false, link: null }]);
  await nobody();
  whileGiven = erasedMeanwhile;
  const before = redis.pipeline;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands.some((c) => c[0] === "HDEL" && c[1] === memberKey)) throw new Error("synthetic: no answer");
    return before(commands);
  }) as typeof redis.pipeline;
  const failedToForget = await leftOver(async () => is("they cannot be forgotten just then: asked to try again", (await join()).ok, false));
  redis.pipeline = before;
  is("and their row still names the role, which is not taken: a later try finds both", [failedToForget[0], (await kept()).member, roles], [0, true, [`PUT ${ROLE}`]]);
  is("which the log says, with nobody named", [stays.length, stays.some((words) => words.includes(EMAIL))], [1, false]);
  await nobody();
  whileGiven = erasedMeanwhile;
  let once = false;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (!once && commands.some((c) => c[0] === "HDEL" && c[1] === memberKey)) { once = true; throw new Error("synthetic: no answer"); }
    return before(commands);
  }) as typeof redis.pipeline;
  const retried = await leftOver(join);
  redis.pipeline = before;
  is("only the first try has no answer: they are forgotten at the second, and the role taken back", [once, retried, roles], [true, [0, "", false, { member: false, link: null }], [`PUT ${ROLE}`, `DELETE ${ROLE}`]]);
  await nobody();
  whileGiven = erasedMeanwhile;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    const replies = await before(commands);
    if (commands.some((c) => c[0] === "HDEL" && c[1] === memberKey)) throw new Error("synthetic: deleted, and the answer lost");
    return replies;
  }) as typeof redis.pipeline;
  const forgotten = await leftOver(async () => is("they are forgotten, and the answer to it is lost: asked to try again", (await join()).ok, false));
  redis.pipeline = before;
  is("the row is gone, so its role is taken back now", [forgotten, roles], [[0, "", false, { member: false, link: null }], [`PUT ${ROLE}`, `DELETE ${ROLE}`]]);
  // The row goes at the first try and its answer is lost; the link from their address goes only with a try that ends.
  await nobody();
  whileGiven = erasedMeanwhile;
  let tries = 0;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (!commands.some((c) => c[0] === "HDEL" && c[1] === memberKey)) return before(commands);
    tries += 1;
    if (tries > 1) return before(commands);
    await before([["HDEL", memberKey, USER]]);
    throw new Error("synthetic: only the row deleted, and the answer lost");
  }) as typeof redis.pipeline;
  const rowOnly = await leftOver(join);
  redis.pipeline = before;
  is("the row is gone after the first try, and it is asked again until it answers: the link goes too", [tries, rowOnly], [2, [0, "", false, { member: false, link: null }]]);
  await nobody();
  whileGiven = erasedMeanwhile;
  let lostOnce = false;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    const replies = await before(commands);
    if (!lostOnce && commands.some((c) => c[0] === "EVAL" && c.includes(memberKey) && c.includes("HSET"))) {
      lostOnce = true;
      throw new Error("synthetic: they are kept, and the answer lost");
    }
    return replies;
  }) as typeof redis.pipeline;
  const unheard = await join().then((got) => got.ok, () => "threw");
  redis.pipeline = before;
  is("deleted meanwhile, and the answer to the write that kept them is lost: they are forgotten all the same", [lostOnce, unheard, await kept(), roles], [true, false, { member: false, link: null }, [`PUT ${ROLE}`, `DELETE ${ROLE}`]]);
  // Known to be gone after the first try; the second does not answer at all.
  const drowned = async (landed: boolean) => {
    await nobody();
    whileGiven = erasedMeanwhile;
    let deaf = false;
    const lines: string[] = [];
    const loud = console.error;
    console.error = (...said: unknown[]) => void lines.push(String(said[0]));
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (deaf && commands.some((c) => c.includes(memberKey))) throw new Error("synthetic: no answer");
      if (!commands.some((c) => c[0] === "HDEL" && c[1] === memberKey)) {
        const replies = await before(commands);
        if (landed && commands.some((c) => c[0] === "HGET" && c[1] === memberKey) && gone) deaf = true;
        return replies;
      }
      gone = true;
      if (landed) await before([["HDEL", memberKey, USER]]);
      throw new Error("synthetic: the answer lost");
    }) as typeof redis.pipeline;
    let gone = false;
    const got = await join().then((said) => said.ok, () => "threw");
    redis.pipeline = before;
    console.error = loud;
    return [got, [...roles], lines.filter((line) => line.includes("The Discord record of a buyer")).map((line) => (line.includes("is gone") ? "gone" : "stays"))];
  };
  is("read as gone at the first try, and nothing answers at the second: the role is taken back, and the log says that the link may be left", await drowned(true), [false, [`PUT ${ROLE}`, `DELETE ${ROLE}`], ["gone"]]);
  is("the row still there each time: no role is taken that a check would give back, and the log says that it stays", await drowned(false), [false, [`PUT ${ROLE}`], ["stays"]]);
  // Nobody was deleted: a join whose record is not known to be kept is never told as done.
  await nobody();
  let unheardOnce = false;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    const replies = await before(commands);
    if (!unheardOnce && commands.some((c) => c[0] === "EVAL" && c.includes(memberKey) && c.includes("HSET"))) {
      unheardOnce = true;
      throw new Error("synthetic: the answer lost");
    }
    return replies;
  }) as typeof redis.pipeline;
  const unsure = await join().then((got) => got.ok, () => "threw");
  redis.pipeline = before;
  is("nobody deleted, and the answer to the write that kept them is lost: never told as joined", [unheardOnce, unsure === true], [true, false]);
  await nobody();
  whileGiven = erasedMeanwhile;
  let cut = false;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (cut && commands[0][1] === memberKey) throw new Error("synthetic: no answer");
    const replies = await before(commands);
    if (!commands.some((c) => c[0] === "HDEL" && c[1] === memberKey)) return replies;
    cut = true;
    throw new UnknownReplyError("synthetic: the deletion of a Discord member");
  }) as typeof redis.pipeline;
  const quiet = console.error, said: string[] = [];
  console.error = (...words: unknown[]) => void said.push(words.map(String).join(" "));
  const blind = await join().finally(() => { console.error = quiet; redis.pipeline = before; });
  is("nor does the row read after it: that a role may be left is said, with nobody named", [blind.ok, said.filter((words) => words.includes("may have no record left") && words.includes("1 Discord role") && !words.includes(EMAIL) && !words.includes(USER)).length], [false, 1]);
  await nobody();
  await original([suppressCommand(store.listId as string, EMAIL, Math.floor(Date.now() / 1000) - 600)]);
  is("a deletion that began ten minutes ago may still run: the same", [(await join()).ok, await kept()], [false, { member: false, link: null }]);
  await nobody();
  await original([suppressCommand(store.listId as string, EMAIL, Math.floor(Date.now() / 1000) - 3_600)]);
  is("control: deleted an hour ago, and bought again: they are in, and kept", [(await join()).ok, await kept()], [true, { member: true, link: USER }]);
  await nobody();
  whileGiven = async () => { whileGiven = null; deleted = (await erasePerson(store, EMAIL, { kind: "person" })).ok; };
  const { listId: _made, ...older } = store;
  const joinOlder = async (from: Store) => (await joinServer({ store: from, email: EMAIL, accessToken: "t", user: { id: USER, name: "buyer again" } })).ok;
  is("deleted meanwhile, by a store read before it had a list: the same", [await joinOlder(older as Store), deleted, await kept()], [false, true, { member: false, link: null }]);
  await nobody();
  is("control: nobody was deleted from it, and they are kept", [await joinOlder(older as Store), await kept()], [true, { member: true, link: USER }]);
  await nobody();
  redis.pipeline = (async (commands: Command[]) => {
    if (commands[0][0] === "GET" && commands[0][1] === (await ownerKey(storeRef(store)))) throw new Error("Redis request timed out");
    return original(commands);
  }) as typeof redis.pipeline;
  is("whether it has a list does not read: they are asked to try again, and nothing is kept", [await joinOlder(older as Store), await kept()], [false, { member: false, link: null }]);
  redis.pipeline = original as typeof redis.pipeline;
  for (const reply of [null, -1, "0", []]) {
    await nobody();
    redis.pipeline = (async (commands: Command[]) => (await original(commands)).map((said, i) => (String(commands[i][1]).startsWith("-- marktmorgen:erased-within:") ? reply : said))) as typeof redis.pipeline;
    const unsure = (await join()).ok;
    redis.pipeline = original as typeof redis.pipeline;
    is(`whether they were deleted reads as ${JSON.stringify(reply)}: not kept, and to try again`, [unsure, await kept()], [false, { member: false, link: null }]);
  }

  part("a buyer already in joins again: a deletion finds their account and waits for it, so nothing is taken for an answer that did not come");
  const there = async (r: string[]) => { await ready(); await original([["HSET", memberKey, USER, JSON.stringify({ e: EMAIL, n: "buyer", p: [productId], r, at: 1, checked: 1 })]]); roles.length = 0; };
  /** Whether they were deleted does not read, however often it is asked. */
  let looks = 0;
  const unreadable = async <T,>(work: () => Promise<T>): Promise<T> => {
    looks = 0;
    redis.pipeline = (async (commands: Command[]) => {
      if (!commands.some((c) => String(c[1]).startsWith("-- marktmorgen:erased-within:"))) return original(commands);
      looks += 1;
      throw new Error("synthetic: no answer");
    }) as typeof redis.pipeline;
    try { return await work(); } finally { redis.pipeline = original as typeof redis.pipeline; }
  };
  await there([ROLE]);
  is("with the same account: they stay, with their role", [(await unreadable(join)).ok, looks, await kept(), roles], [true, 1, { member: true, link: USER }, [`PUT ${ROLE}`]]);
  await there([ROLE]);
  refused = ROLE;
  is("with another, and Discord does not take the earlier one's role: that one stays, with its role, for the next check", [(await unreadable(() => joinServer({ store, email: EMAIL, accessToken: "t", user: { id: "523456789012345678", name: "other" } }))).ok, looks, await kept(), roles], [false, 1, { member: true, link: USER }, [`DELETE ${ROLE}`]]);
  refused = "";
  await there([ROLE]);
  const listKey = await ownerKey(storeRef(store));
  redis.pipeline = (async (commands: Command[]) => {
    if (commands[0][0] === "GET" && commands[0][1] === listKey) throw new Error("synthetic: no answer");
    return original(commands);
  }) as typeof redis.pipeline;
  is("nor for a list of the store that does not read", [await joinOlder(older as Store), await kept()], [true, { member: true, link: USER }]);
  redis.pipeline = original as typeof redis.pipeline;
  await there([ROLE]);
  whileGiven = async () => { whileGiven = null; after = erasePerson(store, EMAIL, { kind: "person" }).then((done) => done.ok); };
  is("deleted while they do: the deletion waits for the join, and nothing of them is left", [(await join()).ok, await after, await kept(), roles], [false, true, { member: false, link: null }, [`PUT ${ROLE}`, `DELETE ${ROLE}`]]);
  await there([ROLE]);
  whileGiven = erasedMeanwhile;
  is("and one that gave up waiting, and said that it did not finish: the join forgets them", [(await join()).ok, deleted, await kept(), roles], [false, false, { member: false, link: null }, [`PUT ${ROLE}`, `DELETE ${ROLE}`]]);

  part("another account comes in for the address before its lock is taken: nothing is done on the one read before");
  const OTHER = "523456789012345678";
  // The earlier account's role is taken back inside the join; a check of it asked for then is told to come later.
  const swappedJoin = async () => {
    await ready();
    await original([["HSET", memberKey, USER, JSON.stringify({ e: EMAIL, n: "buyer", p: [productId], r: [ROLE], at: 1, checked: 1 })]]);
    let earlier = "";
    whileTaken = async () => { whileTaken = null; earlier = await checkMember(store.sid, USER); };
    const joined = await joinServer({ store, email: EMAIL, accessToken: "t", user: { id: OTHER, name: "other" } });
    await original([["HDEL", memberKey, OTHER]]);
    return [joined.ok, earlier];
  };
  const swapped = async (work: () => Promise<unknown>) => {
    await ready();
    await original([["HSET", memberKey, USER, JSON.stringify({ e: EMAIL, n: "buyer", p: [productId], r: [ROLE], at: 1, checked: 1 })]]);
    roles.length = 0;
    let once = false;
    redis.pipeline = (async (commands: Command[]) => {
      const out = await original(commands);
      if (!once && commands.some((c) => c[0] === "GET" && c[1] === addressKey)) { once = true; await original([["SET", addressKey, OTHER]]); }
      return out;
    }) as typeof redis.pipeline;
    try { return [await work(), [...roles], (await kept()).member]; } finally { redis.pipeline = original as typeof redis.pipeline; }
  };
  is("a deletion does not finish", await swapped(async () => (await erasePerson(store, EMAIL, { kind: "person" })).ok), [false, [], true]);
  is("a join does not finish", await swapped(async () => (await join()).ok), [false, [], true]);
  is("a join from another account holds the earlier one too", await swappedJoin(), [true, "later"]);

  part("forgotten by a check while the deletion waits for it: the deletion ends, with nothing of theirs left");
  // Their access is over: the check forgets them, and the answer kept about what they hold is the deletion's to delete.
  const ended = async () => {
    await ready();
    await original([["HSET", memberKey, USER, JSON.stringify({ e: EMAIL, n: "buyer", p: [productId], r: [ROLE], at: 1, checked: 1 })], ["SET", heldKey, JSON.stringify({ v: "1", ok: false })]]);
  };
  const heldAnswer = async () => (await original([["EXISTS", heldKey]]))[0];
  await ended();
  /** The deletion asked for while the check takes the role back, which goes on only once the deletion found the lock taken. */
  let refusals = 0;
  whileTaken = async () => {
    whileTaken = null;
    let found!: () => void;
    const waiting = new Promise<void>((r) => (found = r));
    redis.pipeline = (async (commands: Command[]) => {
      const out = await original(commands);
      commands.forEach((c, i) => { if (c[0] === "SET" && String(c[1]).startsWith("nl:dc:mlock:") && out[i] === null) { refusals += 1; found(); } });
      return out;
    }) as typeof redis.pipeline;
    after = erasePerson(store, EMAIL, { kind: "person" }).then((done) => done.ok);
    await Promise.race([waiting, after]);
  };
  try {
    is("the check ends, then the deletion", [await checkMember(store.sid, USER), await after], ["ended", true]);
  } finally {
    redis.pipeline = original as typeof redis.pipeline;
  }
  is("it had read their account, and found it held by the check", refusals, 1);
  is("nothing kept of them, nor the answer about what they hold", [await kept(), await heldAnswer()], [{ member: false, link: null }, 0]);
  // Between, somebody else comes in with that Discord account: their row is not the deleted person's.
  const NEIGHBOR = JSON.stringify({ e: "neighbor@example.test", n: "neighbor", p: [productId], r: [ROLE], at: 2, checked: 2 });
  const unlinked = async (row: string | null) => {
    await ended();
    roles.length = 0;
    let once = false;
    redis.pipeline = (async (commands: Command[]) => {
      const out = await original(commands);
      if (!once && commands.some((c) => c[0] === "GET" && c[1] === addressKey)) { once = true; await original([["DEL", addressKey], ...(row === null ? [] : [["HSET", memberKey, USER, row]])]); }
      return out;
    }) as typeof redis.pipeline;
    try { const said = await forgetDiscordPerson(store, EMAIL, [productId]); return [said.records, said.rolesLeft, [...roles], (await original([["HGET", memberKey, USER]]))[0], await heldAnswer()]; } finally { redis.pipeline = original as typeof redis.pipeline; }
  };
  is("the account is somebody else's now: their row and their role stay, and only the answer kept is counted as deleted", await unlinked(NEIGHBOR), [1, false, [], NEIGHBOR, 0]);
  is("the link alone is gone: the row is still the deleted person's, and goes with its role", await unlinked(null), [2, false, [`DELETE ${ROLE}`], null, 0]);

  part("a lock whose letting go fails names nobody, and is counted in the store's records");
  const unreleased = async (work: () => Promise<unknown>) => {
    const locks = new Map<string, number>();
    redis.pipeline = (async (commands: Command[]) => {
      if (commands[0][1] === RELEASE) throw new Error("synthetic: no answer");
      const out = await original(commands);
      commands.forEach((c, i) => { if (c[0] === "SET" && String(c[1]).startsWith("nl:dc:mlock:") && out[i] === "OK") locks.set(String(c[1]), String(c[1]).length + String(c[2]).length); });
      return out;
    }) as typeof redis.pipeline;
    try { await work(); } finally { redis.pipeline = original as typeof redis.pipeline; }
    const left = (await original([...locks.keys()].map((key) => ["EXISTS", key]))).filter((there) => there === 1).length;
    await original([["DEL", ...locks.keys()]]);
    return { left, named: [...locks.keys()].some((key) => key.includes(USER) || key.includes(OTHER)), fits: [...locks.values()].every((bytes) => bytes <= DISCORD_LOCK_BYTES) };
  };
  await ready();
  is("a deletion's: one", await unreleased(async () => is("it says that it is done", (await erasePerson(store, EMAIL, { kind: "person" })).ok, true)), { left: 1, named: false, fits: true });
  await ready();
  is("a check's: one", await unreleased(() => checkMember(store.sid, USER)), { left: 1, named: false, fits: true });
  await ready();
  is("a join's that brings in another account: two", await unreleased(async () => is("it is done", (await joinServer({ store, email: EMAIL, accessToken: "t", user: { id: OTHER, name: "other" } })).ok, true)), { left: 2, named: false, fits: true });
  await original([["HDEL", memberKey, OTHER]]);

  part("what one check bills, as the cost registry says (DISCORD_DUE_PER_RUN)");
  /** With `products` that give the role, each answer kept; `linked`, whether their address and their place in the line are there. */
  const billed = async (row: string, meanwhile: (() => Promise<unknown>) | null, products = 1, linked = true) => {
    await original([["DEL", addressKey, "nl:dc:due", `nl:dc:prod:${room}`]]);
    await ready();
    await original([
      ["HSET", memberKey, USER, row], ["SET", heldKey, JSON.stringify({ v: "1", ok: true })],
      ...more.slice(0, products - 1).flatMap((id): Command[] => [["HSET", `nl:dc:prod:${room}`, id, JSON.stringify([ROLE])], ["SET", `nl:dc:ok:${room}:${emailKey(EMAIL)}:${id}`, JSON.stringify({ v: "1", ok: true })]]),
      ...(linked ? [["ZADD", "nl:dc:due", 1, `${store.sid}|${USER}`]] : [["DEL", addressKey, "nl:dc:due"]]),
    ]);
    const count = { all: 0, keep: 0 };
    redis.pipeline = (async (commands: Command[]) => {
      const keep = String(commands[0][1]).startsWith("-- marktmorgen:order-write-if-same:");
      if (keep) await meanwhile?.();
      const before = redis.scriptCalls;
      const out = await original(commands);
      // The stand-in counts a write's calls, held to a real Redis in tests/redis-memory-script-billing.test.ts, and not
      // the two of the lock's release.
      const made = commands.length + redis.scriptCalls - before + (commands[0][1] === RELEASE ? 2 : 0);
      count.all += made;
      if (keep) count.keep += made;
      return out;
    }) as typeof redis.pipeline;
    try { return [await checkMember(store.sid, USER), count.all, count.keep]; } finally { redis.pipeline = original as typeof redis.pipeline; }
  };
  const holds = JSON.stringify({ e: EMAIL, n: "buyer", p: [productId], r: [ROLE], at: 1, checked: 1 });
  const gone = () => original([["HDEL", memberKey, USER]]);
  const { kept: most, product: each, keep, lost } = DISCORD_CHECK_COMMANDS;
  const long = JSON.stringify({ e: EMAIL, n: "buyer", p: [productId, ...more], r: [ROLE], at: 1_700_000_000, checked: 1_700_000_000 });
  is("a person still held, one record new: the most", await billed(holds, null, 1, false), ["kept", most + each, keep]);
  is("the row only grows: one less", await billed(holds, null), ["kept", most + each - 1, keep - 1]);
  is("nothing new, and nothing grows: four less", await billed(long, null), ["kept", most + each - 4, keep - 4]);
  is("with as many products as give roles at the most: one more for each", await billed(holds, null, MAX_DISCORD_PRODUCTS, false), ["kept", most + each * MAX_DISCORD_PRODUCTS, keep]);
  is("one whose row changed meanwhile", await billed(holds, gone), ["gone", lost + each, 2]);
  is("and with a role given: the row read once more", await billed(without, gone), ["gone", lost + each + 1, 2]);
  await original([["DEL", `nl:dc:prod:${room}`]]);

  part("one Discord account, two buyers: what is the second one's stays theirs");
  const SECOND = normaliseEmail("d2-second@example.test");
  const secondLink = `nl:dc:addr:${room}:${emailKey(SECOND)}`;
  const theirs = JSON.stringify({ e: SECOND, n: "second", p: [productId], r: [ROLE], at: 2, checked: 2 });
  const shared = async () => {
    await ready();
    await original([["HSET", memberKey, USER, theirs], ["SET", secondLink, USER], ["DEL", "nl:dc:due"], ["ZADD", "nl:dc:due", 1, `${store.sid}|${USER}`]]);
    roles.length = 0;
  };
  const second = async () => original([["HGET", memberKey, USER], ["GET", secondLink], ["ZSCORE", "nl:dc:due", `${store.sid}|${USER}`], ["GET", addressKey]]);
  await shared();
  is("the first is deleted: only their own link goes, and no role is taken", [(await forgetDiscordPerson(store, EMAIL, [])).rolesLeft, (await second()).map(String), roles], [false, [theirs, USER, "1", "null"], []]);
  await shared();
  const ANOTHER = "523456789012345678";
  is("the first joins with another account of theirs", (await joinServer({ store, email: EMAIL, accessToken: "t", user: { id: ANOTHER, name: "first" } })).ok, true);
  is("the second keeps the row, the link, the line and the role", [(await second()).map(String), roles], [[theirs, USER, "1", ANOTHER], [`PUT ${ROLE}`]]);
  await original([["HDEL", memberKey, ANOTHER], ["ZREM", "nl:dc:due", `${store.sid}|${ANOTHER}`]]);
  await shared();
  await original([["HSET", memberKey, USER, holds, ANOTHER, theirs], ["SET", secondLink, ANOTHER], ["SET", `nl:dc:ok:${room}:${emailKey(SECOND)}:${productId}`, JSON.stringify({ v: "1", ok: true })]]);
  const swap = await Promise.all([[EMAIL, ANOTHER], [SECOND, USER]].map(async ([email, id]) => (await joinServer({ store, email, accessToken: "t", user: { id, name: "swapped" } })).ok));
  is("each joins with the other's account at once: one is in, and only the other, whose account it changed, is asked to try again", swap, [true, false]);
  await original([["HDEL", memberKey, ANOTHER], ["ZREM", "nl:dc:due", `${store.sid}|${ANOTHER}`]]);
  await shared();
  await original([["HSET", memberKey, USER, holds], ["DEL", secondLink], ["SET", `nl:dc:ok:${room}:${emailKey(SECOND)}:${productId}`, JSON.stringify({ v: "1", ok: true })]]);
  is("the second joins with the first one's account: the first one's link goes", [(await joinServer({ store, email: SECOND, accessToken: "t", user: { id: USER, name: "second" } })).ok, (JSON.parse(String((await second())[0])) as { e?: string } | null)?.e, (await second()).slice(1).filter((_, i) => i !== 1), await line()], [true, SECOND, [USER, null], 1]);
  // The first, deleted ten minutes ago, joins with the second's account, and their record is not written: the second's was never replaced.
  for (const [how, wrote] of [["not written: the second's record and role stay", false], ["written, and its answer lost: the first's record goes", true]] as const) {
    await shared();
    await original([["DEL", addressKey], suppressCommand(store.listId as string, EMAIL, Math.floor(Date.now() / 1000) - 600)]);
    redis.pipeline = (async (commands: Command[]) => {
      if (!commands.some((c) => c[0] === "EVAL" && c.includes(memberKey) && c.includes("HSET"))) return original(commands);
      if (wrote) await original(commands);
      throw new UnknownReplyError("synthetic: no answer to the record");
    }) as typeof redis.pipeline;
    const ok = (await join().finally(() => { redis.pipeline = original as typeof redis.pipeline; })).ok;
    is(how, [ok, (await second())[0], roles], [false, wrote ? null : theirs, [`PUT ${ROLE}`, ...(wrote ? [`DELETE ${ROLE}`] : [])]]);
  }
  for (const [how, unread, takes] of [["and a role that only the first was given is taken back", false, true], ["and when what is there does not read either, nothing is taken away", true, false]] as const) {
    await shared();
    const without = JSON.stringify({ ...JSON.parse(theirs), r: [] });
    await original([["HSET", memberKey, USER, without], ["DEL", addressKey], suppressCommand(store.listId as string, EMAIL, Math.floor(Date.now() / 1000) - 600)]);
    let refusedOnce = false;
    const said = console.error;
    console.error = () => {};
    redis.pipeline = (async (commands: Command[]) => {
      if (refusedOnce && unread && commands.some((c) => c[0] === "HGET" && c[1] === memberKey)) throw new UnknownReplyError("synthetic: no answer");
      if (!commands.some((c) => c[0] === "EVAL" && c.includes(memberKey) && c.includes("HSET"))) return original(commands);
      refusedOnce = true;
      throw new TypeError("synthetic: no answer to the record");
    }) as typeof redis.pipeline;
    const ok = (await join().finally(() => { redis.pipeline = original as typeof redis.pipeline; console.error = said; })).ok;
    is(how, [ok, (await second())[0], roles], [false, without, [`PUT ${ROLE}`, ...(takes ? [`DELETE ${ROLE}`] : [])]]);
  }

  part("the same buyer joins with the same account twice at once");
  await ready();
  await original([["DEL", addressKey], ["HDEL", memberKey, USER], ["SET", heldKey, JSON.stringify({ v: "1", ok: true })]]);
  is("both are told that they are in, and are kept once", [(await Promise.all([join(), join()])).map((one) => one.ok), (await second())[3], await original([["HLEN", memberKey]])], [[true, true], USER, [1]]);
  await ready();
  await original([["DEL", memberKey], ["HSET", memberKey, ANOTHER, JSON.stringify({ e: EMAIL, n: "buyer", p: [productId], r: [ROLE], at: 1, checked: 1 })], ["SET", addressKey, ANOTHER], ["SET", heldKey, JSON.stringify({ v: "1", ok: true })]]);
  let lookedUp = 0;
  redis.pipeline = (async (commands: Command[]) => {
    if (commands.some((c) => String(c[1]).startsWith("-- marktmorgen:erased-within:")) && (lookedUp += 1) === 2) throw new Error("synthetic: no answer");
    return original(commands);
  }) as typeof redis.pipeline;
  const both = (await Promise.all([join(), join()]).finally(() => { redis.pipeline = original as typeof redis.pipeline; })).map((one) => one.ok);
  is("the same from an earlier account, also when the second cannot read whether they were deleted: it is the account a deletion finds by then", [both, lookedUp, (await second())[3], await original([["HKEYS", memberKey]])], [[true, true], 2, USER, [[USER]]]);
  await original([["DEL", secondLink]]);

  part("a run that puts back who it did not check: never somebody deleted since it read the line");
  for (const [how, late] of [["it is out of time", true], ["the check fails", false]] as const) for (const deletedNow of [true, false]) {
    await ready();
    await original([["DEL", "nl:dc:due"], ["ZADD", "nl:dc:due", 1, `${store.sid}|${USER}`]]);
    const said = console.error;
    console.error = () => {};
    let read = false;
    redis.pipeline = (async (commands: Command[]) => {
      if (read && !late && commands.some((c) => c[0] === "SET" && String(c[1]).startsWith("nl:dc:mlock:"))) throw new Error("synthetic: no answer");
      const out = await original(commands);
      if (!read && commands.some((c) => c[0] === "ZADD" && c.includes("XX"))) {
        read = true;
        if (deletedNow) await original([["HDEL", memberKey, USER], ["DEL", addressKey], ["ZREM", "nl:dc:due", `${store.sid}|${USER}`]]);
      }
      return out;
    }) as typeof redis.pipeline;
    await sweepDiscord(late ? Date.now() - 1 : Date.now() + 60_000);
    redis.pipeline = original as typeof redis.pipeline;
    console.error = said;
    is(`${how}, ${deletedNow ? "deleted: not put back" : "still there: first in line again"}`, (await original([["ZSCORE", "nl:dc:due", `${store.sid}|${USER}`]])).map(String), [deletedNow ? "null" : "0"]);
  }

  part("a role being given while the store disconnects the server, which waits for nobody");
  await ready();
  roles.length = 0;
  whileGiven = async () => { await forgetServer(room, store.sid); };
  is("the check answers gone", await checkMember(store.sid, USER), "gone");
  is("nothing kept of them, and the role is taken back", [await kept(), roles], [{ member: false, link: null }, [`PUT ${ROLE}`, `DELETE ${ROLE}`]]);
  await ready();
  roles.length = 0;
  const joined = JSON.stringify({ e: EMAIL, n: "buyer again", p: [productId], r: [ROLE], at: 2, checked: 2 });
  whileGiven = async () => { await original([["HSET", memberKey, USER, joined]]); };
  is("a row written over it meanwhile: the check answers gone", await checkMember(store.sid, USER), "gone");
  is("the new row stays as it was written, and the role with it", [(await original([["HGET", memberKey, USER]]))[0], roles], [joined, [`PUT ${ROLE}`]]);
  await ready();
  roles.length = 0;
  const joinedWithout = JSON.stringify({ e: EMAIL, n: "buyer again", p: [], r: [], at: 2, checked: 2 });
  whileGiven = async () => { await original([["HSET", memberKey, USER, joinedWithout]]); };
  is("one that does not name the role: the check answers gone", await checkMember(store.sid, USER), "gone");
  is("the new row stays, and the role it does not name is taken back", [(await original([["HGET", memberKey, USER]]))[0], roles], [joinedWithout, [`PUT ${ROLE}`, `DELETE ${ROLE}`]]);

  part("the sweep, when the row cannot be read again: the forgotten person's Discord id does not go back in the line");
  const swept = async (row: string, unread: boolean) => {
    await ready();
    await original([["HSET", memberKey, USER, row], ["DEL", "nl:dc:due"], ["ZADD", "nl:dc:due", 1, `${store.sid}|${USER}`]]);
    roles.length = 0;
    let erased = false;
    let reads = 0;
    const erase = async () => { erased = true; await forgetServer(room, store.sid); };
    whileGiven = erase;
    redis.pipeline = (async (commands: Command[]) => {
      if (erased && commands.some((c) => c[0] === "HGET" && c[1] === memberKey)) {
        reads += 1;
        if (unread) throw new Error("synthetic: no answer");
      }
      const out = await original(commands);
      if (row !== without && !erased && commands.some((c) => c[1] === heldKey)) await erase();
      return out;
    }) as typeof redis.pipeline;
    const said = console.error;
    const errors: string[] = [];
    console.error = (...words: unknown[]) => { errors.push(String(words[0])); };
    try {
      const counts = await sweepDiscord(Date.now() + 60_000);
      return { gone: counts.gone, erased, reads, errors: errors.map((e) => e.replace(/ \(store .*/, "")), due: (await original([["ZSCORE", "nl:dc:due", `${store.sid}|${USER}`]]))[0], roles: [...roles] };
    } finally {
      console.error = said;
      redis.pipeline = original as typeof redis.pipeline;
      whileGiven = null;
    }
  };
  is("a role was given: said in the log, and nothing of theirs is kept", await swept(without, true),
    { gone: 1, erased: true, reads: 1, errors: ["a Discord role given while its member was deleted or joined again was not checked"], due: null, roles: [`PUT ${ROLE}`] });
  is("no role was given: the row is not read again", await swept(JSON.stringify({ e: EMAIL, n: "buyer", p: [productId], r: [ROLE], at: 1, checked: 1 }), true),
    { gone: 1, erased: true, reads: 0, errors: [], due: null, roles: [] });
  whileGiven = null;
  done();
}
main().catch((e) => { console.error(e); process.exit(1); });
