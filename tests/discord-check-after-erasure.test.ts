/**
 * #4660 (Codex L, HIGH, erasure): the scheduled Discord check (lib/discord-access.ts checkMember) reads a member, then
 * asks whether they still hold what gives their roles. A person's erasure that ends in between deletes their row, the
 * link from their address and their place in the line; the check, still holding the old member, wrote all three back
 * with no expiry. It writes only over the row it read now (lib/discord-store.ts keepCheckedMember). Synthetic store,
 * person and Discord ids; in-memory Redis.
 */
import { emailKey, storeKey } from "@/lib/learn";
import { checkMember } from "@/lib/discord-access";
import { forgetServer } from "@/lib/discord-store";
import { erasePerson } from "@/lib/person-erasure";
import { normaliseEmail } from "@/lib/auth";
import { store as redis } from "./redis-stub";
import { makeWorld } from "./erasure-world";
import { done, is, part } from "./check";

/** Every role given (PUT) or taken back (DELETE), and what happens while one is being given. */
const roles: string[] = [];
let whileGiven: (() => Promise<void>) | null = null;
let whileRemoved: (() => Promise<void>) | null = null;
/** The role Discord refuses to take back. */
let refused = "";
/** Whether Stripe answers, and what happens as the purchases are asked for. */
let stripeDown = false;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.hostname.includes("discord")) {
    const role = /\/members\/\d+\/roles\/(\d+)$/.exec(url.pathname)?.[1];
    // Leaving the server, which Discord refuses.
    if (!role && init?.method === "DELETE") {
      await whileRemoved?.();
      return new Response(null, { status: 403 });
    }
    if (role) roles.push(`${init?.method} ${role}`);
    if (role && init?.method === "PUT") await whileGiven?.();
    if (role && role === refused && init?.method === "DELETE") return new Response(null, { status: 403 });
    return new Response(null, { status: 204 });
  }
  // Nothing held: asked only when the answer kept is not there.
  return new Response(JSON.stringify(stripeDown ? { error: { message: "down" } } : { object: "list", data: [], has_more: false }), { status: stripeDown ? 500 : 200 });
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

  /** What ends while the check is under way, as the answer about what the person holds is read. */
  let meanwhile: (() => Promise<unknown>) | null = null;
  redis.pipeline = (async (commands: Command[]) => {
    const out = await original(commands);
    if (meanwhile && commands.length === 1 && commands[0][0] === "GET" && commands[0][1] === heldKey) {
      const run = meanwhile;
      meanwhile = null;
      await run();
    }
    return out;
  }) as typeof redis.pipeline;

  const row = (r: string[], n = "buyer") => JSON.stringify({ e: EMAIL, n, p: [productId], r, at: 1, checked: 1 });
  /** One member with `r`, due now, who holds the product that gives the role (or whose answer is not kept). */
  const ready = async (r: string[], held = true, kick = false) => {
    roles.length = 0;
    whileGiven = null;
    stripeDown = false;
    refused = "";
    await original([
      ["SET", `nl:dc:srv:${room}`, JSON.stringify({ id: SERVER, name: "Server", at: 1, kick })],
      ["HSET", `nl:dc:prod:${room}`, productId, JSON.stringify([ROLE])],
      ["HSET", memberKey, USER, row(r)],
      ["SET", addressKey, USER],
      held ? ["SET", heldKey, JSON.stringify({ v: "1", ok: true })] : ["DEL", heldKey],
      ["ZADD", "nl:dc:due", 1, `${store.sid}|${USER}`],
    ]);
  };
  const kept = async () => {
    const [member, link, due] = await original([["HGET", memberKey, USER], ["GET", addressKey], ["ZSCORE", "nl:dc:due", `${store.sid}|${USER}`]]);
    return [member === null ? null : (JSON.parse(String(member)) as { r: string[] }).r, link, due === null ? null : Number(due) > 1];
  };
  const erase = () => erasePerson(store, EMAIL, { kind: "person" });
  const NONE = [null, null, null];

  part("nothing in between: kept, and back in line");
  await ready([ROLE]);
  is("as before", [await checkMember(store.sid, USER), await kept(), roles], ["kept", [[ROLE], USER, true], []]);
  await ready([]);
  is("a role given is on their row", [await checkMember(store.sid, USER), await kept(), roles], ["changed", [[ROLE], USER, true], [`PUT ${ROLE}`]]);

  part("deleted while the check is under way: nothing of theirs comes back");
  await ready([ROLE]);
  meanwhile = erase;
  is("their row, the link and their place in the line stay deleted", [await checkMember(store.sid, USER), await kept(), roles], ["gone", NONE, [`DELETE ${ROLE}`]]);
  await ready([]);
  whileGiven = async () => void (await erase());
  is("while a role is being given: it is taken back, as nobody else is left to do it", [await checkMember(store.sid, USER), await kept(), roles], ["gone", NONE, [`PUT ${ROLE}`, `DELETE ${ROLE}`]]);
  await ready([]);
  whileGiven = async () => { refused = ROLE; await erase(); };
  const logged: unknown[] = [];
  const log = console.error;
  console.error = (...said) => void logged.push(said[0]);
  is("and when Discord keeps it, the log says so", [await checkMember(store.sid, USER), await kept(), logged.some((one) => String(one).includes("could not be taken back"))], ["gone", NONE, true]);
  console.error = log;
  await ready([ROLE], false);
  stripeDown = true;
  meanwhile = erase;
  is("when Stripe does not answer", [await checkMember(store.sid, USER), await kept()], ["later", NONE]);
  await ready([ROLE]);
  await original([["SET", heldKey, JSON.stringify({ v: "1", ok: false })]]);
  refused = ROLE;
  meanwhile = erase;
  is("when their access has ended and Discord keeps the role", [await checkMember(store.sid, USER), await kept()], ["later", NONE]);
  await ready([ROLE], true, true);
  await original([["SET", heldKey, JSON.stringify({ v: "1", ok: false })]]);
  whileRemoved = async () => void (await erase());
  is("when their access has ended and Discord does not remove them from the server", [await checkMember(store.sid, USER), await kept()], ["later", NONE]);

  part("the store disconnects the server meanwhile, or the person joins again");
  await ready([]);
  whileGiven = async () => void (await forgetServer(room, store.sid));
  is("disconnected: nothing comes back", [await checkMember(store.sid, USER), await kept(), roles], ["gone", NONE, [`PUT ${ROLE}`, `DELETE ${ROLE}`]]);
  await ready([]);
  whileGiven = async () => void (await original([["HSET", memberKey, USER, row([ROLE], "again")]]));
  is("joined again with the role: their new row stays, and the role", [await checkMember(store.sid, USER), (await original([["HGET", memberKey, USER]]))[0], roles], ["gone", row([ROLE], "again"), [`PUT ${ROLE}`]]);
  await ready([]);
  whileGiven = async () => void (await original([["HSET", memberKey, USER, row([], "again")]]));
  is("joined again without it: the new row stays, and the role is taken back", [await checkMember(store.sid, USER), (await original([["HGET", memberKey, USER]]))[0], roles], ["gone", row([], "again"), [`PUT ${ROLE}`, `DELETE ${ROLE}`]]);

  done();
}
main().catch((error) => { console.log(error); process.exit(1); });
