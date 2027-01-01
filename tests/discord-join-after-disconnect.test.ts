/**
 * A buyer who joins while the creator disconnects Discord is not left behind (#4669). The join reads the server, then
 * waits on Discord to let the buyer in; a Disconnect that was over by then had nobody to forget, and the join wrote the
 * buyer's row and the link from their address with no server, for good: the next check took them off the line only.
 * Synthetic store, buyer and Discord ids, on the in-memory Redis.
 */
import { normaliseEmail } from "@/lib/auth";
import { MEMBER_LOCK_WAITS, checkMember, joinServer, memberLockKey } from "@/lib/discord-access";
import { forgetServer } from "@/lib/discord-store";
import { emailKey, storeKey } from "@/lib/learn";
import { makeWorld } from "./erasure-world";
import { closeStoreRecord } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

/** What happens while Discord lets the buyer in. */
let meanwhile: (() => Promise<unknown>) | null = null;
/** Discord does not take a role back. */
let refuseTake = false;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  if (!url.hostname.includes("discord")) return Response.json({ object: "list", data: [], has_more: false });
  if (refuseTake && init?.method === "DELETE") {
    const run = meanwhile;
    meanwhile = null;
    await run?.();
    return new Response("{}", { status: 500 });
  }
  if (init?.method === "PUT" && /\/members\/\d+$/.test(url.pathname)) {
    const run = meanwhile;
    meanwhile = null;
    await run?.();
    return Response.json({}, { status: 201 });
  }
  return new Response(null, { status: 204 });
}) as typeof fetch;

type Command = (string | number)[];
const real = redis.pipeline.bind(redis);
const USER = "123456789012345678";
const SERVER = "223456789012345678";
const OTHER = "223456789012345679";
const ROLE = "323456789012345678";

async function main(): Promise<void> {
  process.env.DISCORD_CLIENT_ID = "400000000000000001";
  process.env.DISCORD_CLIENT_SECRET = "synthetic-secret";
  process.env.DISCORD_BOT_TOKEN = "synthetic-token";
  process.env.STRIPE_SECRET_KEY = "sk_test_late_join_stand_in";
  redis.clear();
  const { store, courseProduct: productId } = await makeWorld();
  const EMAIL = normaliseEmail("late-join@example.test");
  const room = storeKey(store);
  const due = `${store.sid}|${USER}`;
  const connect = (id: string) => {
    redis.run(["SET", `nl:dc:srv:${room}`, JSON.stringify({ id, name: "Server", at: 1, kick: false })]);
    redis.run(["HSET", `nl:dc:prod:${room}`, productId, JSON.stringify([ROLE])]);
    redis.run(["SET", `nl:dc:ok:${room}:${emailKey(EMAIL)}:${productId}`, JSON.stringify({ v: "1", ok: true })]);
  };
  const join = () => joinServer({ store, email: EMAIL, accessToken: "synthetic-access", user: { id: USER, name: "buyer" } });
  /** The buyer's row, the link from their address and their place in the line. */
  const left = () => [redis.run(["HEXISTS", `nl:dc:mem:${room}`, USER]), redis.run(["GET", `nl:dc:addr:${room}:${emailKey(EMAIL)}`]), redis.run(["ZSCORE", "nl:dc:due", due]) !== null];
  const clean = [0, null, false];
  const kept = [1, USER, true];

  part("Nothing in between: the buyer is in, and kept");
  connect(SERVER);
  is("in", await join(), { ok: true, serverId: SERVER, added: true, roles: 1 });
  is("kept", left(), kept);
  is("their check keeps them", [await checkMember(store.sid, USER), left()], ["kept", kept]);

  part("Disconnected while Discord lets them in: said, and nothing of theirs is left");
  await forgetServer(room, store.sid);
  connect(SERVER);
  meanwhile = () => forgetServer(room, store.sid);
  is("it says Discord is off", await join(), { ok: false, reason: "off" });
  is("nothing is left", left(), clean);

  part("Disconnected and connected to another server: the same, to try again");
  connect(SERVER);
  meanwhile = async () => {
    await forgetServer(room, store.sid);
    connect(OTHER);
  };
  is("it asks to try again", await join(), { ok: false, reason: "failed" });
  is("nothing is left", left(), clean);
  is("and trying again works", [await join(), left()], [{ ok: true, serverId: OTHER, added: true, roles: 1 }, kept]);

  part("Only a setting of the server changed meanwhile: they stay");
  meanwhile = async () => redis.run(["SET", `nl:dc:srv:${room}`, JSON.stringify({ id: OTHER, name: "Server", at: 1, kick: true })]);
  is("in, and kept", [(await join()).ok, left()], [true, kept]);

  part("The server cannot be read after the write: they stay, and the next check forgets them");
  await forgetServer(room, store.sid);
  connect(SERVER);
  let gone = false;
  meanwhile = async () => {
    await forgetServer(room, store.sid);
    gone = true;
  };
  redis.pipeline = (async (commands: Command[]) => {
    if (gone && commands.some((c) => c[0] === "GET" && c[1] === `nl:dc:srv:${room}`)) throw new Error("the database did not answer (synthetic)");
    return real(commands);
  }) as typeof redis.pipeline;
  const said = await join();
  is("in, as far as anybody knows", [said.ok, left()], [true, kept]);
  const failed = await checkMember(store.sid, USER).then(() => "answered", () => "failed");
  is("a check that cannot read the server either changes nothing", [failed, left()], ["failed", kept]);
  redis.pipeline = real;
  is("the next one forgets them, link and all", [await checkMember(store.sid, USER), left()], ["gone", clean]);

  part("A buyer who comes back with another account, while the role of the first is not taken back");
  const SECOND = "123456789012345679";
  const again = () => joinServer({ store, email: EMAIL, accessToken: "synthetic-access", user: { id: SECOND, name: "buyer" } });
  connect(SERVER);
  await join();
  refuseTake = true;
  is("it asks to try again, and the first account stays", [await again(), left()], [{ ok: false, reason: "failed" }, kept]);
  meanwhile = () => forgetServer(room, store.sid);
  is("disconnected meanwhile: it says Discord is off, and nothing is left", [await again(), left()], [{ ok: false, reason: "off" }, clean]);
  connect(SERVER);
  await join();
  meanwhile = async () => {
    await forgetServer(room, store.sid);
    connect(OTHER);
  };
  is("another server meanwhile: it asks to try again, and nothing is left", [await again(), left()], [{ ok: false, reason: "failed" }, clean]);
  refuseTake = false;

  part("The account is held by a check or a deletion that does not end: asked again, then nothing is done");
  await forgetServer(room, store.sid);
  connect(SERVER);
  MEMBER_LOCK_WAITS.splice(0, MEMBER_LOCK_WAITS.length, 1, 1);
  const lock = memberLockKey(room, USER);
  let asked = 0;
  redis.pipeline = (async (commands: Command[]) => {
    if (commands.some((c) => c.includes(lock) && c.includes("NX"))) asked += 1;
    return real(commands);
  }) as typeof redis.pipeline;
  redis.run(["SET", lock, "another's"]);
  is("it asks to try again, after three asks", [await join(), asked, left()], [{ ok: false, reason: "failed" }, 3, clean]);
  redis.run(["DEL", lock]);
  asked = 0;
  redis.pipeline = (async (commands: Command[]) => {
    if (!commands.some((c) => c.includes(lock))) return real(commands);
    asked += 1;
    throw new Error("the database did not answer (synthetic)");
  }) as typeof redis.pipeline;
  const lost = await join().then(() => "answered", () => "failed");
  redis.pipeline = real;
  is("a database that does not answer is not asked again as if it were held", [lost, asked, left()], ["failed", 1, clean]);

  part("The store is deleted while Discord lets them in: nothing is written for it");
  connect(SERVER);
  // Its people are gone already, and its server's row not yet: only the look at the store itself can tell.
  meanwhile = () => closeStoreRecord(store);
  is("it says Discord is off", await join(), { ok: false, reason: "off" });
  is("nothing is left", left(), clean);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
