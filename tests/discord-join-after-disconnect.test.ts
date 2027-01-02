/**
 * A buyer who joins while the creator disconnects Discord is not left behind (#4669). The join reads the server, then
 * waits on Discord to let the buyer in; a Disconnect that was over by then had nobody to forget, and the join wrote the
 * buyer's row and the link from their address with no server, for good: the next check took them off the line only.
 * Synthetic store, buyer and Discord ids, on the in-memory Redis.
 */
import { normaliseEmail } from "@/lib/auth";
import { checkMember, joinServer } from "@/lib/discord-access";
import { FORGET_IF_SAME_COMMANDS, forgetMemberIfSame, forgetServer } from "@/lib/discord-store";
import { emailKey, storeKey } from "@/lib/learn";
import { makeWorld } from "./erasure-world";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

/** What happens while Discord lets the buyer in. */
let meanwhile: (() => Promise<unknown>) | null = null;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  if (!url.hostname.includes("discord")) return Response.json({ object: "list", data: [], has_more: false });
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
  /** The address as Stripe may give it: not in lower case. */
  const join = () => joinServer({ store, email: "Late-Join@Example.test", accessToken: "synthetic-access", user: { id: USER, name: "buyer" } });
  /** The buyer's row, the link from their address and their place in the line. */
  const left = () => [redis.run(["HEXISTS", `nl:dc:mem:${room}`, USER]), redis.run(["GET", `nl:dc:addr:${room}:${emailKey(EMAIL)}`]), redis.run(["ZSCORE", "nl:dc:due", due]) !== null];
  const clean = [0, null, false];
  const kept = [1, USER, true];

  part("Nothing in between: the buyer is in, and kept");
  connect(SERVER);
  is("in", await join(), { ok: true, serverId: SERVER, added: true, roles: 1 });
  is("kept", left(), kept);
  is("their check keeps them", [await checkMember(store.sid, USER), left()], ["kept", kept]);

  part("Disconnected while Discord lets them in: they are in, as everybody let in before, and nothing of theirs is kept");
  await forgetServer(room, store.sid);
  connect(SERVER);
  meanwhile = () => forgetServer(room, store.sid);
  is("it says that they are in", (await join()).ok, true);
  is("nothing is left", left(), clean);

  part("Disconnected and connected to another server: the same, and the button lets them into that one");
  connect(SERVER);
  meanwhile = async () => {
    await forgetServer(room, store.sid);
    connect(OTHER);
  };
  is("nothing is left", [(await join()).ok, left()], [true, clean]);
  is("pressed again", [await join(), left()], [{ ok: true, serverId: OTHER, added: true, roles: 1 }, kept]);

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

  part("Forgetting them fails: what the page says stays, and their next check forgets them");
  connect(SERVER);
  meanwhile = () => forgetServer(room, store.sid);
  let refusals = 0;
  redis.pipeline = (async (commands: Command[]) => {
    if (String(commands[0][1]).startsWith("-- marktmorgen:discord-forget-if-same:") && (refusals += 1)) return [null];
    return real(commands);
  }) as typeof redis.pipeline;
  is("they are in, and still kept", [(await join()).ok, refusals, left()], [true, 1, kept]);
  is("a check that cannot forget them is not done", [await checkMember(store.sid, USER).then(() => "answered", () => "failed"), left()], ["failed", kept]);
  redis.pipeline = real;
  is("the next one is", [await checkMember(store.sid, USER), left()], ["gone", clean]);

  part("Joined again meanwhile, in another tab or after the store connected again: the new row stays");
  const anew = () => JSON.stringify({ e: EMAIL, n: "anew", p: [productId], r: [ROLE], at: 1, checked: 1 });
  const rejoin = () => void (redis.run(["HSET", `nl:dc:mem:${room}`, USER, anew()]), redis.run(["SET", `nl:dc:addr:${room}:${emailKey(EMAIL)}`, USER]), connect(OTHER));
  const held = (wait: (c: Command) => boolean) => {
    redis.pipeline = (async (commands: Command[]) => {
      const out = await real(commands);
      if (commands.some(wait)) {
        redis.pipeline = real;
        rejoin();
      }
      return out;
    }) as typeof redis.pipeline;
  };
  connect(SERVER);
  meanwhile = async () => {
    await forgetServer(room, store.sid);
    held((c) => String(c[1]).startsWith("-- marktmorgen:order-write"));
  };
  is("while the first tab's join looks at the server", [(await join()).ok, redis.run(["HGET", `nl:dc:mem:${room}`, USER]), left()[1]], [true, anew(), USER]);
  /** A check that found no server reads the row, and `first` comes before it forgets anybody. */
  const checkWhile = async (first: () => unknown) => {
    redis.run(["DEL", `nl:dc:srv:${room}`]);
    redis.run(["ZADD", "nl:dc:due", 1, due]);
    redis.run(["HSET", `nl:dc:mem:${room}`, USER, JSON.stringify({ e: EMAIL, n: "before", p: [productId], r: [ROLE], at: 1, checked: 1 })]);
    redis.run(["SET", `nl:dc:addr:${room}:${emailKey(EMAIL)}`, USER]);
    redis.pipeline = (async (commands: Command[]) => {
      if (String(commands[0][1]).startsWith("-- marktmorgen:discord-forget-if-same:")) {
        redis.pipeline = real;
        first();
      }
      return real(commands);
    }) as typeof redis.pipeline;
    return checkMember(store.sid, USER);
  };
  is("while a check that found no server forgets them, they keep their place in line too", [await checkWhile(rejoin), redis.run(["HGET", `nl:dc:mem:${room}`, USER]), left()], ["gone", anew(), kept]);
  redis.run(["DEL", `nl:dc:srv:${room}`]);
  redis.run(["ZADD", "nl:dc:due", 1, due]);
  redis.run(["HSET", `nl:dc:mem:${room}`, USER, JSON.stringify({ e: EMAIL, n: "before", p: [productId], r: [ROLE], at: 1, checked: 1 })]);
  // A row asked for beside the server, not before it, would be read after they joined again: held back until then here.
  let asked = false;
  redis.pipeline = (async (commands: Command[]) => {
    if (commands[0][0] === "GET" && commands[0][1] === `nl:dc:srv:${room}`) {
      asked = true;
      const out = await real(commands);
      rejoin();
      return out;
    }
    if (asked && commands[0][0] === "HGET") await new Promise((go) => setTimeout(go, 5));
    return real(commands);
  }) as typeof redis.pipeline;
  is("the store connects and they join again just after the check saw no server", [await checkMember(store.sid, USER), redis.run(["HGET", `nl:dc:mem:${room}`, USER]), left()], ["gone", anew(), kept]);
  redis.pipeline = real;
  const SECOND = "123456789012345679";
  is("their address brought another account in meanwhile: its link is not touched", [await checkWhile(() => redis.run(["SET", `nl:dc:addr:${room}:${emailKey(EMAIL)}`, SECOND])), left()], ["gone", [0, SECOND, false]]);
  redis.run(["DEL", `nl:dc:addr:${room}:${emailKey(EMAIL)}`]);

  part("Two joins in one second write the same of the buyer, yet the first never forgets what the second wrote");
  const rows: string[] = [];
  for (let i = 0; i < 2; i += 1) {
    connect(SERVER);
    await joinServer({ store, email: EMAIL, accessToken: "synthetic-access", user: { id: USER, name: "buyer" }, now: 1_800_000_000_000 });
    rows.push(String(redis.run(["HGET", `nl:dc:mem:${room}`, USER])));
  }
  const bare = rows.map((row) => ({ ...JSON.parse(row), j: null }));
  is("the same but for the mark of the join", [bare[0], rows[0] === rows[1]], [bare[1], false]);
  await forgetMemberIfSame(room, store.sid, USER, rows[0], EMAIL);
  is("the older row forgets nobody", left(), kept);

  part("The address's link is another account's by now: it is not touched");
  redis.run(["SET", `nl:dc:addr:${room}:${emailKey(EMAIL)}`, "123456789012345679"]);
  await forgetMemberIfSame(room, store.sid, USER, rows[1], EMAIL);
  is("the row and the place in line go, the link stays", left(), [0, "123456789012345679", false]);

  part("Stopped halfway, or with a link that is no Discord id, they are still found by the line");
  const address = `nl:dc:addr:${room}:${emailKey(EMAIL)}`;
  const again = () => {
    redis.run(["SET", address, USER]);
    redis.run(["HSET", `nl:dc:mem:${room}`, USER, rows[1]]);
    redis.run(["ZADD", "nl:dc:due", 1, due]);
  };
  const run = redis.run.bind(redis);
  for (const [stops, rest] of [["GET", [1, USER, true]], ["DEL", [1, USER, true]], ["HDEL", [1, null, true]], ["ZREM", [0, null, true]]] as const) {
    again();
    redis.run = ((command: Command) => {
      if (command[0] === stops && [address, `nl:dc:mem:${room}`, "nl:dc:due"].includes(String(command[1]))) throw new Error("synthetic: refused");
      return run(command);
    }) as typeof redis.run;
    await forgetMemberIfSame(room, store.sid, USER, rows[1], EMAIL).catch(() => undefined);
    redis.run = run as typeof redis.run;
    is(`its ${stops} refused`, left(), rest);
    redis.run(["DEL", `nl:dc:srv:${room}`]);
    await checkMember(store.sid, USER);
    is("and the next check finishes it", left(), clean);
  }
  again();
  redis.run(["DEL", address]);
  await forgetMemberIfSame(room, store.sid, USER, rows[1], EMAIL);
  is("one whose link is gone already is forgotten all the same", left(), clean);
  again();
  redis.run(["SET", address, "not-a-discord-id"]);
  is("a link that is no Discord id is unknown: nothing goes", [await forgetMemberIfSame(room, store.sid, USER, rows[1], EMAIL).then(() => "done", (error: Error) => error.name), left()], ["UnknownReplyError", [1, "not-a-discord-id", true]]);

  part("What it costs to forget somebody left behind");
  redis.run(["DEL", `nl:dc:mem:${room}`]);
  redis.run(["SET", `nl:dc:addr:${room}:${emailKey(EMAIL)}`, USER]);
  redis.run(["HSET", `nl:dc:mem:${room}`, USER, rows[1]]);
  redis.run(["ZADD", "nl:dc:due", 1, due]);
  let sent = 0;
  redis.pipeline = (async (commands: Command[]) => {
    sent += commands.length;
    return real(commands);
  }) as typeof redis.pipeline;
  const before = redis.scriptCalls;
  await forgetMemberIfSame(room, store.sid, USER, rows[1], EMAIL);
  redis.pipeline = real;
  is("the commands that the registry counts, as Upstash bills them", [sent + redis.scriptCalls - before, left()], [FORGET_IF_SAME_COMMANDS, clean]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
