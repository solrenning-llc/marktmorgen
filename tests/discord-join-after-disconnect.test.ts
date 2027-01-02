/**
 * A buyer who joins while the creator disconnects Discord is not left behind (#4669). The join reads the server, then
 * waits on Discord to let the buyer in; a Disconnect that was over by then had nobody to forget, and the join wrote the
 * buyer's row and the link from their address with no server, for good. It is written now only while the store is still
 * connected as it was (lib/discord-store.ts keepMember). So is what a check writes. Synthetic store, buyer and Discord ids, on the in-memory Redis.
 */
import { normaliseEmail } from "@/lib/auth";
import { checkMember, joinServer } from "@/lib/discord-access";
import { forgetServer } from "@/lib/discord-store";
import { emailKey, storeKey } from "@/lib/learn";
import { makeWorld } from "./erasure-world";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

/** What happens while Discord lets the buyer in. */
let meanwhile: (() => Promise<unknown>) | null = null;
/** What happens while Discord refuses to take a role back from somebody. */
let refuses: (() => Promise<unknown>) | null = null;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  if (!url.hostname.includes("discord")) return Response.json({ object: "list", data: [], has_more: false });
  if (init?.method === "PUT" && /\/members\/\d+$/.test(url.pathname)) {
    const run = meanwhile;
    meanwhile = null;
    await run?.();
    return Response.json({}, { status: 201 });
  }
  if (refuses && init?.method === "DELETE") {
    const run = refuses;
    refuses = null;
    await run();
    return new Response(null, { status: 500 });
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
  const connect = (id: string, at = 1) => {
    redis.run(["SET", `nl:dc:srv:${room}`, JSON.stringify({ id, name: "Server", at, kick: false })]);
    redis.run(["HSET", `nl:dc:prod:${room}`, productId, JSON.stringify([ROLE])]);
    redis.run(["SET", `nl:dc:ok:${room}:${emailKey(EMAIL)}:${productId}`, JSON.stringify({ v: "1", ok: true })]);
  };
  /** The address as Stripe may give it: not in lower case. */
  const join = (name = "buyer") => joinServer({ store, email: "Late-Join@Example.test", accessToken: "synthetic-access", user: { id: USER, name } });
  /** The buyer's row, the link from their address and their place in the line. */
  const left = () => [redis.run(["HEXISTS", `nl:dc:mem:${room}`, USER]), redis.run(["GET", `nl:dc:addr:${room}:${emailKey(EMAIL)}`]), redis.run(["ZSCORE", "nl:dc:due", due]) !== null];
  const clean = [0, null, false];
  const kept = [1, USER, true];

  part("Nothing in between: the buyer is in, and kept");
  connect(SERVER);
  is("in", await join(), { ok: true, serverId: SERVER, added: true, roles: 1 });
  is("kept", left(), kept);
  is("their check keeps them", [await checkMember(store.sid, USER), left()], ["kept", kept]);

  part("Disconnected while Discord lets them in: nothing of theirs is kept");
  await forgetServer(room, store.sid);
  connect(SERVER);
  meanwhile = () => forgetServer(room, store.sid);
  is("it says that they are in, which they are", await join(), { ok: true, serverId: SERVER, added: true, roles: 1 });
  is("nothing is left", left(), clean);
  is("pressed again, it says that the store has no server", await join(), { ok: false, reason: "off" });

  part("Connected again meanwhile, to another server or to the same one: the same, and the button lets them into that one");
  for (const [id, at] of [[OTHER, 1], [SERVER, 2]] as const) {
    connect(SERVER);
    meanwhile = async () => {
      await forgetServer(room, store.sid);
      connect(id, at);
    };
    is("nothing is left", [(await join()).ok, left()], [true, clean]);
    is("pressed again", [await join(), left()], [{ ok: true, serverId: id, added: true, roles: 1 }, kept]);
    await forgetServer(room, store.sid);
  }

  part("They joined the other server in another tab meanwhile: what that tab wrote stays as it is");
  connect(SERVER);
  let second = "";
  meanwhile = async () => {
    await forgetServer(room, store.sid);
    connect(OTHER);
    await join();
    second = String(redis.run(["HGET", `nl:dc:mem:${room}`, USER]));
  };
  const first = await join("the first tab");
  is("the first tab writes nothing over it", [first.ok, redis.run(["HGET", `nl:dc:mem:${room}`, USER]), left()], [true, second, kept]);
  is("which was the second tab's own", JSON.parse(second).n, "buyer");

  part("Only the server's name or option changed meanwhile: they are in, and kept");
  connect(SERVER);
  const option = (kick: boolean) => void redis.run(["SET", `nl:dc:srv:${room}`, JSON.stringify({ id: SERVER, name: "Server", at: 1, kick })]);
  meanwhile = async () => option(true);
  is("once", [(await join()).ok, left()], [true, kept]);
  await forgetServer(room, store.sid);
  connect(SERVER);
  /** Changes it again each time that the join has just read it, so no write ever finds it as read. */
  const busy = (on: () => void) => {
    redis.pipeline = (async (commands: Command[]) => {
      const out = await real(commands);
      if (commands[0][0] === "GET" && commands[0][1] === `nl:dc:srv:${room}`) on();
      return out;
    }) as typeof redis.pipeline;
  };
  let looks = 0;
  busy(() => option((looks += 1) % 2 === 1));
  const never = await join().then(() => "answered", (error: Error) => error.name);
  redis.pipeline = real;
  is("at each look: it stops, and says that it is not known", [never, looks, left()], ["UnknownReplyError", 4, clean]);

  part("An earlier account whose role Discord would not take back, and a disconnect meanwhile: its row is not written back");
  const EARLIER = "123456789012345679";
  connect(SERVER);
  redis.run(["HSET", `nl:dc:mem:${room}`, EARLIER, JSON.stringify({ e: EMAIL, n: "earlier", p: [productId], r: [ROLE], at: 1, checked: 1 })]);
  redis.run(["SET", `nl:dc:addr:${room}:${emailKey(EMAIL)}`, EARLIER]);
  refuses = () => forgetServer(room, store.sid);
  is("nothing is left of it", [(await join()).ok, redis.run(["HEXISTS", `nl:dc:mem:${room}`, EARLIER]), left()], [false, 0, clean]);

  part("Their check waits on Discord while the store disconnects: it does not write them back");
  const ROLE2 = "323456789012345679";
  for (const then of ["nothing else", "another server, which they joined"]) {
    connect(SERVER);
    redis.run(["HSET", `nl:dc:mem:${room}`, USER, JSON.stringify({ e: EMAIL, n: "before", p: [productId], r: [ROLE, ROLE2], at: 1, checked: 1 })]);
    redis.run(["SET", `nl:dc:addr:${room}:${emailKey(EMAIL)}`, USER]);
    redis.run(["ZADD", "nl:dc:due", 1, due]);
    let wrote = null as unknown;
    refuses = async () => {
      await forgetServer(room, store.sid);
      if (then === "nothing else") return;
      connect(OTHER);
      await join();
      wrote = redis.run(["HGET", `nl:dc:mem:${room}`, USER]);
    };
    await checkMember(store.sid, USER);
    is(`then ${then}`, [redis.run(["HGET", `nl:dc:mem:${room}`, USER]), left()], [wrote, wrote ? kept : clean]);
    await forgetServer(room, store.sid);
  }

  part("The server cannot be read, or reads as something else, after a write that was refused: not known, and nothing is written");
  for (const answer of [new Error("synthetic: no answer"), ["{"], [7]]) {
    connect(SERVER);
    let gone = false;
    meanwhile = async () => {
      await forgetServer(room, store.sid);
      gone = true;
    };
    redis.pipeline = (async (commands: Command[]) => {
      if (!gone || commands[0][0] !== "GET" || commands[0][1] !== `nl:dc:srv:${room}`) return real(commands);
      if (answer instanceof Error) throw answer;
      return answer;
    }) as typeof redis.pipeline;
    const said = await join().then(() => "answered", () => "failed");
    redis.pipeline = real;
    is("nothing is left", [said, left()], ["failed", clean]);
  }

  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
