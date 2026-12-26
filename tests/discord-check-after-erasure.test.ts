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
import { MEMBER_LOCK_SECONDS, checkMember, joinServer, sweepDiscord } from "@/lib/discord-access";
import { forgetServer } from "@/lib/discord-store";
import { erasePerson } from "@/lib/person-erasure";
import { normaliseEmail } from "@/lib/auth";
import { ownerKey, storeRef, type Store } from "@/lib/store";
import { suppressCommand, suppressedKey } from "@/lib/suppression";
import { store as redis } from "./redis-stub";
import { makeWorld } from "./erasure-world";
import { done, is, part } from "./check";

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
  const [mark] = await original([["PTTL", `nl:dc:mlock:${room}:${USER}`]]);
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
