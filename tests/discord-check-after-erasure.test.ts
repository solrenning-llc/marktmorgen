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
import { DISCORD_DUE_PER_RUN, forgetServer } from "@/lib/discord-store";
import { ORDER_KEY_BYTES } from "@/lib/order-data";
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
import { FAMILIES, type Part } from "./store-data-registry";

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
  is("the deletion asks once for the person, whom nobody holds, and three times for their account, as lib/erasure-rules.ts counts one lock at the most", asked, 4);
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

  // Nobody of this address yet, and then a buyer already in with this account.
  const nobody = async () => { await ready(); await original([["HDEL", memberKey, USER], ["DEL", addressKey], ["DEL", "nl:dc:due"]]); roles.length = 0; };
  const there = async () => { await ready(); await original([["HSET", memberKey, USER, JSON.stringify({ e: EMAIL, n: "buyer", p: [productId], r: [ROLE], at: 1, checked: 1 })]]); roles.length = 0; };
  const line = async () => (await original([["EXISTS", "nl:dc:due"]]))[0];
  const erase = () => erasePerson(store, EMAIL, { kind: "person" }).then((done) => (done.ok ? done.notes : done.reason));
  const NONE = { member: false, link: null };
  for (const [who, begin] of [["a first join", nobody], ["a buyer already in who joins again", there]] as const) {
    part(`${who}, and the person deleted meanwhile: the deletion waits for the join, and takes back what it gave`);
    await begin();
    whileGiven = async () => { whileGiven = null; after = erase(); };
    is("they are in, and then deleted", [(await join()).ok, await after], [true, []]);
    is("nothing is kept of them, and the role is taken back", [await kept(), await line(), roles], [NONE, 0, [`PUT ${ROLE}`, `DELETE ${ROLE}`]]);
    await begin();
    refused = ROLE;
    whileGiven = async () => { whileGiven = null; after = erase(); };
    is("Discord does not take it back: the deletion says so to the creator", [(await join()).ok, await after, await kept(), roles], [true, ["discord-roles"], NONE, [`PUT ${ROLE}`, `DELETE ${ROLE}`]]);
    refused = "";
    await begin();
    whileGiven = async () => { whileGiven = null; after = Promise.resolve(await erase()); };
    is("a join that outlasts the wait: the deletion says that it did not finish, and what it would delete is kept", [(await join()).ok, await after, await kept()], [true, "incomplete", { member: true, link: USER }]);
    is("pressed again, it finishes", [await erase(), await kept(), roles], [[], NONE, [`PUT ${ROLE}`, `DELETE ${ROLE}`]]);
  }

  part("a join after a deletion that may still run: nothing is given, and they are asked to try again");
  await there();
  whileTaken = async () => { whileTaken = null; after = join(); };
  is("asked for while the deletion takes the role back", [await erase(), await after, await kept(), roles], [[], { ok: false, reason: "failed" }, NONE, [`DELETE ${ROLE}`]]);
  const ago = (seconds: number) => original([suppressCommand(store.listId as string, EMAIL, Math.floor(Date.now() / 1000) - seconds)]);
  await nobody();
  await ago(600);
  is("one that began ten minutes ago", [(await join()).ok, await kept(), roles], [false, NONE, []]);
  await nobody();
  await ago(3_600);
  is("control: an hour ago, and bought again: they are in, and kept", [(await join()).ok, await kept()], [true, { member: true, link: USER }]);
  const { listId: _made, ...older } = store;
  const joinOlder = async () => (await joinServer({ store: older as Store, email: EMAIL, accessToken: "t", user: { id: USER, name: "buyer again" } })).ok;
  await nobody();
  await ago(600);
  is("by a store read before it had a list: the same", [await joinOlder(), await kept(), roles], [false, NONE, []]);
  await nobody();
  is("control: nobody was deleted from it, and they are kept", [await joinOlder(), await kept()], [true, { member: true, link: USER }]);
  const listKey = await ownerKey(storeRef(store));
  /** The join with one answer that does not come, or comes as `reply`. */
  const unread = async (which: (command: Command) => boolean, reply?: unknown, work: () => Promise<unknown> = async () => (await join()).ok) => {
    await nobody();
    redis.pipeline = (async (commands: Command[]) => {
      if (reply === undefined && commands.some(which)) throw new Error("synthetic: no answer");
      return (await original(commands)).map((said, i) => (which(commands[i]) ? reply : said));
    }) as typeof redis.pipeline;
    try { return [await work(), await kept(), [...roles]]; } finally { redis.pipeline = original as typeof redis.pipeline; }
  };
  is("whether it has a list does not read", await unread((c) => c[0] === "GET" && c[1] === listKey, undefined, joinOlder), [false, NONE, []]);
  for (const reply of [undefined, null, -1, "0", []]) {
    is(`whether they were deleted reads as ${JSON.stringify(reply) ?? "no answer"}`, await unread((c) => String(c[1]).startsWith("-- marktmorgen:erased-within:"), reply), [false, NONE, []]);
  }
  // A join whose record is not known to be kept is never told as done; a deletion finds the record by its link.
  await nobody();
  redis.pipeline = (async (commands: Command[]) => {
    const replies = await original(commands);
    if (commands.some((c) => c[0] === "EVAL" && c.includes(memberKey) && c.includes("HSET"))) throw new UnknownReplyError("synthetic: they are kept, and the answer lost");
    return replies;
  }) as typeof redis.pipeline;
  const unsure = await join().finally(() => { redis.pipeline = original as typeof redis.pipeline; });
  is("the answer to the write that kept them is lost: to try again, and a deletion finds them", [unsure.ok, await erase(), await kept(), roles], [false, [], NONE, [`PUT ${ROLE}`, `DELETE ${ROLE}`]]);

  part("a role given by a join whose record does not reach the store goes back, while the deletion waits");
  /** The join with its record's first `fails` writes never made, and the person deleted while the role is given. */
  const unkept = async (fails: number, refuses = false) => {
    await nobody();
    if (refuses) refused = ROLE;
    let left = fails;
    redis.pipeline = (async (commands: Command[]) => {
      if (left && commands.some((c) => c[0] === "EVAL" && c.includes(memberKey) && c.includes("HSET"))) {
        left -= 1;
        throw new Error("synthetic: it never got there");
      }
      return original(commands);
    }) as typeof redis.pipeline;
    whileGiven = async () => { whileGiven = null; after = erase(); };
    try { return [await join(), await after, await kept(), [...roles]]; } finally { redis.pipeline = original as typeof redis.pipeline; refused = ""; }
  };
  const retry = { ok: false, reason: "failed" };
  is("they are asked to try again, and the deletion finds nothing of theirs", await unkept(1), [retry, [], NONE, [`PUT ${ROLE}`, `DELETE ${ROLE}`]]);
  is("Discord does not take it back: it is written then, and the deletion says so to the creator", await unkept(1, true), [retry, ["discord-roles"], NONE, [`PUT ${ROLE}`, `DELETE ${ROLE}`, `DELETE ${ROLE}`]]);
  is("nor can that be written: to try again all the same", (await unkept(2, true))[0], retry);
  await there();
  redis.pipeline = (async (commands: Command[]) => {
    if (commands.some((c) => c[0] === "EVAL" && c.includes(memberKey) && c.includes("HSET"))) throw new Error("synthetic: it never got there");
    return original(commands);
  }) as typeof redis.pipeline;
  const back = await join().finally(() => { redis.pipeline = original as typeof redis.pipeline; });
  is("a role that the record already names stays theirs", [back, roles, (await kept()).member], [retry, [`PUT ${ROLE}`], true]);
  // Two roles, and Discord keeps the second one when it is taken back.
  const BESIDE = "423456789012345678";
  for (const before of [true, false]) {
    await (before ? there() : nobody());
    await original([["HSET", `nl:dc:prod:${room}`, productId, JSON.stringify([ROLE, BESIDE])]]);
    refused = BESIDE;
    let once = true;
    redis.pipeline = (async (commands: Command[]) => {
      if (once && commands.some((c) => c[0] === "EVAL" && c.includes(memberKey) && c.includes("HSET"))) { once = false; throw new Error("synthetic: it never got there"); }
      return original(commands);
    }) as typeof redis.pipeline;
    const answer = await join().finally(() => { redis.pipeline = original as typeof redis.pipeline; refused = ""; });
    const written = JSON.parse(String((await original([["HGET", memberKey, USER]]))[0])) as { r: string[] };
    const given = [`PUT ${ROLE}`, `PUT ${BESIDE}`];
    if (before) is("beside one that Discord keeps, a role that the record named: both are written", [answer, written.r, roles], [retry, [ROLE, BESIDE], [...given, `DELETE ${BESIDE}`]]);
    else {
      is("beside one that Discord keeps, a role that it takes back: only the one kept is written", [answer, written.r, roles], [retry, [BESIDE], [...given, `DELETE ${ROLE}`, `DELETE ${BESIDE}`]]);
      const more = await join();
      is("and joining again, as they are asked to, gives it", [more.ok, (JSON.parse(String((await original([["HGET", memberKey, USER]]))[0])) as { r: string[] }).r.sort(), roles.slice(4).includes(`PUT ${ROLE}`)], [true, [ROLE, BESIDE].sort(), true]);
    }
  }
  await original([["HSET", `nl:dc:prod:${room}`, productId, JSON.stringify([ROLE])]]);

  part("a join that brings in another account holds the earlier one too");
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
  is("a check of the earlier one is told to come later", await swappedJoin(), [true, "later"]);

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
    return { left, named: [...locks.keys()].some((key) => key.includes(USER) || key.includes(OTHER) || key.includes(EMAIL)), bytes: [...locks.values()].reduce((sum, bytes) => sum + bytes + ORDER_KEY_BYTES, 0) };
  };
  const parts = (FAMILIES["nl:dc:mlock:@lib/discord-access.ts"] as { parts: Part[] }).parts;
  const [joins, deletions, checks] = parts.map((one) => ("capped" in one ? one.capped("creator") : "per" in one ? one.bytes : 0));
  const counted = async (most: number, work: () => Promise<unknown>) => { const { bytes, ...rest } = await unreleased(work); return { ...rest, fits: bytes <= most }; };
  await ready();
  is("a deletion's: two", await counted(deletions, async () => is("it says that it is done", (await erasePerson(store, EMAIL, { kind: "person" })).ok, true)), { left: 2, named: false, fits: true });
  await ready();
  is("a check's: one", await counted(checks / DISCORD_DUE_PER_RUN, () => checkMember(store.sid, USER)), { left: 1, named: false, fits: true });
  await ready();
  is("a join's that brings in another account: three", await counted(joins, async () => is("it is done", (await joinServer({ store, email: EMAIL, accessToken: "t", user: { id: OTHER, name: "other" } })).ok, true)), { left: 3, named: false, fits: true });
  await original([["HDEL", memberKey, OTHER]]);
  await nobody();
  is("the deletion of somebody who never joined: one", await counted(deletions, erase), { left: 1, named: false, fits: true });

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
  is("each joins with the other's account at once: both are in", swap, [true, true]);
  await original([["HDEL", memberKey, ANOTHER], ["ZREM", "nl:dc:due", `${store.sid}|${ANOTHER}`]]);
  await shared();
  await original([["HSET", memberKey, USER, holds], ["DEL", secondLink], ["SET", `nl:dc:ok:${room}:${emailKey(SECOND)}:${productId}`, JSON.stringify({ v: "1", ok: true })]]);
  is("the second joins with the first one's account: the first one's link goes", [(await joinServer({ store, email: SECOND, accessToken: "t", user: { id: USER, name: "second" } })).ok, (JSON.parse(String((await second())[0])) as { e?: string } | null)?.e, (await second()).slice(1).filter((_, i) => i !== 1), await line()], [true, SECOND, [USER, null], 1]);
  part("joining with an account that is another buyer's, whose record is not written, while Discord keeps the role it gave");
  const SECOND_ROLE = "623456789012345678";
  await shared();
  await original([["HSET", `nl:dc:prod:${room}`, productId, JSON.stringify([ROLE, SECOND_ROLE])], ["SET", `nl:dc:ok:${room}:${emailKey(SECOND)}:${productId}`, JSON.stringify({ v: "1", ok: true })]]);
  await original([["DEL", addressKey]]);
  let first = true;
  refused = SECOND_ROLE;
  redis.pipeline = (async (commands: Command[]) => {
    if (first && commands.some((c) => c[0] === "EVAL" && c.includes(memberKey) && c.includes("HSET"))) { first = false; throw new Error("synthetic: it never got there"); }
    return original(commands);
  }) as typeof redis.pipeline;
  const failed = await join().finally(() => { redis.pipeline = original as typeof redis.pipeline; refused = ""; });
  const stillTheirs = async () => { const [raw, link, , mineTo] = await second(); return [raw === null ? null : { ...(JSON.parse(String(raw)) as object), checked: 0 }, link, mineTo]; };
  const asItWas = [{ ...(JSON.parse(theirs) as object), checked: 0, r: [ROLE, SECOND_ROLE] }, USER, null];
  is("the row stays the other buyer's, with the role that Discord kept, and nothing leads to it from this one", [failed, await stillTheirs()], [retry, asItWas]);
  roles.length = 0;
  is("this one deleted: nothing of the other's is touched", [await erase(), await stillTheirs(), roles], [[], asItWas, []]);
  await original([["HSET", `nl:dc:prod:${room}`, productId, JSON.stringify([ROLE])]]);
  is("and the other's next check takes that role back", [await checkMember(store.sid, USER), roles, (JSON.parse(String((await second())[0])) as { r: string[] }).r], ["changed", [`DELETE ${SECOND_ROLE}`], [ROLE]]);

  part("the same buyer joins with the same account twice at once");
  await ready();
  await original([["DEL", addressKey], ["HDEL", memberKey, USER], ["SET", heldKey, JSON.stringify({ v: "1", ok: true })]]);
  is("both are told that they are in, and are kept once", [(await Promise.all([join(), join()])).map((one) => one.ok), (await second())[3], await original([["HLEN", memberKey]])], [[true, true], USER, [1]]);
  await ready();
  await original([["DEL", memberKey], ["HSET", memberKey, ANOTHER, JSON.stringify({ e: EMAIL, n: "buyer", p: [productId], r: [ROLE], at: 1, checked: 1 })], ["SET", addressKey, ANOTHER], ["SET", heldKey, JSON.stringify({ v: "1", ok: true })]]);
  const both = (await Promise.all([join(), join()])).map((one) => one.ok);
  is("the same from an earlier account", [both, (await second())[3], await original([["HKEYS", memberKey]])], [[true, true], USER, [[USER]]]);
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
