/**
 * The Discord check's line (lib/discord-store.ts, dueMembers) when a run stops part-way (webhooks/cron audit,
 * Claude 1, 12/11/2026). The people due used to be taken off the line (ZREM) before any of them was checked, and
 * only a check that finished, or a catch that could still reach Redis, put them back. A run that died after the
 * ZREM (the function killed, or Redis failing for the put-back too, which throws out of sweepDiscord) dropped
 * everyone it had taken for good: nothing else puts a person back in line, so a buyer refunded or canceled later
 * kept the creator's paid roles forever. Now the people due are leased (moved a short while ahead, only if still
 * in line), so whoever a run did not finish comes due again on their own.
 * Synthetic only: an in-memory Redis, stand-ins for Stripe and Discord.
 */
import { addProduct, claimHandle, ensureStatsId, ensureStoreId, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { emailKey, storeKey } from "@/lib/learn";
import { CHECK_HOURS } from "@/lib/discord-rules";
import * as access from "@/lib/discord-access";
import { joinServer, sweepDiscord } from "@/lib/discord-access";
import { DISCORD_DUE_PER_RUN, DUE_LEASE_SECONDS, checkSoon, dueMembers, forgetMember, readMember, setProductRoles } from "@/lib/discord-store";
import { seedDiscordServer as saveServer } from "./discord-server-fixture";
import { store as redis } from "./redis-stub";
import { NOT_A_COST } from "./plan-cost-registry";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";

const SERVER = "100000000000000031";
const ROLE = "200000000000000031";
const ANA = "300000000000000031";
const BEA = "300000000000000032";
const OWNER = "owner-lease@example.com";
const ANA_MAIL = "ana-lease@example.com";
const BEA_MAIL = "bea-lease@example.com";

let stripe: "active" | "canceled" = "active";
let handle = "";
let productId = "";
const discord: string[] = [];

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const method = init?.method ?? "GET";
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  if (url.hostname === "discord.com") {
    const path = url.pathname.replace("/api/v10", "");
    discord.push(`${method} ${path}`);
    if (/^\/guilds\/\d+\/members\/\d+$/.test(path) && method === "PUT") return new Response("{}", { status: 201 });
    if (/^\/guilds\/\d+\/members\/\d+\/roles\/\d+$/.test(path)) return new Response(null, { status: 204 });
    return json({ message: "no stand-in" }, 404);
  }
  const path = url.pathname.replace(/^\/v1/, "");
  const email = url.searchParams.get("customer_details[email]");
  if (path === "/checkout/sessions" && (email === ANA_MAIL || email === BEA_MAIL)) {
    return json({
      object: "list",
      data: [
        {
          id: `cs_test_lease_${email === ANA_MAIL ? "ana" : "bea"}`,
          status: "complete",
          payment_status: "paid",
          mode: "subscription",
          customer: "cus_Lease00001",
          metadata: { store: handle, product: productId },
          subscription: { id: "sub_Lease00001", status: stripe },
          payment_intent: null,
        },
      ],
      has_more: false,
    });
  }
  return json({ object: "list", data: [], has_more: false });
}) as typeof fetch;

// Once `down` is set, every pipeline after the first one that takes people off or leases them fails, as Redis
// failing mid-run does: the store read of the first person and the put-back in the catch both throw.
const plain = redis.pipeline.bind(redis);
let down = false;
let linePassed = false;
redis.pipeline = (async (commands: (string | number)[][]) => {
  if (down && linePassed) throw new Error("redis is down (synthetic)");
  const answer = await plain(commands);
  if (down && commands.some((c) => (c[0] === "ZREM" || c[0] === "ZADD") && c[1] === "nl:dc:due")) linePassed = true;
  return answer;
}) as typeof redis.pipeline;

const score = async (member: string) => (await plain([["ZSCORE", "nl:dc:due", member]]))[0];

async function main(): Promise<void> {
  redis.clear();
  process.env.STRIPE_SECRET_KEY = "sk_test_discord_lease_stand_in";
  process.env.DISCORD_CLIENT_ID = "400000000000000031";
  process.env.DISCORD_CLIENT_SECRET = "secret";
  process.env.DISCORD_BOT_TOKEN = "bot";

  await claimHandle(OWNER, "leaseclub", "Lease Club", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await setStripeAccount(OWNER, "acct_1TestLease01", true);
  await setSubscription(OWNER, { customerId: "cus_OwnerLse001", subscriptionId: "sub_OwnerLse001", active: true, period: paidPeriod() });
  const made = await addProduct(OWNER, "The Club", "", "20", null);
  if (!made.ok) throw new Error("no product");
  productId = made.product.id;
  const store = (await storeForEmail(OWNER))!;
  handle = store.handle;
  const room = storeKey(store);
  await saveServer(room, { id: SERVER, name: "The Club", at: 1, kick: false });
  await setProductRoles(room, productId, [ROLE]);
  for (const [id, email] of [[ANA, ANA_MAIL], [BEA, BEA_MAIL]] as const) {
    const joined = await joinServer({ store, email, accessToken: "t", user: { id, name: id } });
    is(`set-up: ${email} is in the server with the product's role`, [joined.ok, (await readMember(room, id))?.r], [true, [ROLE]]);
  }
  const anaEntry = `${store.sid}|${ANA}`;
  const beaEntry = `${store.sid}|${BEA}`;
  let clock = Date.now() + CHECK_HOURS * 3_600_000 + 1_000;

  part("Redis failing mid-run: nobody the run took is dropped from the line");
  down = true;
  linePassed = false;
  let threw = false;
  try {
    await sweepDiscord(Date.now() + 30_000, clock);
  } catch {
    threw = true;
  }
  down = false;
  is("the run fails, as it does today", threw, true);
  is("the first person is still in line", (await score(anaEntry)) !== null, true);
  is("and so is the person the run never reached", (await score(beaEntry)) !== null, true);

  part("After the lease, both come due again, and a cancellation takes the paid roles back");
  stripe = "canceled";
  await plain([["DEL", `nl:dc:ok:${room}:${emailKey(ANA_MAIL)}:${productId}`], ["DEL", `nl:dc:ok:${room}:${emailKey(BEA_MAIL)}:${productId}`]]);
  is("not due again before the lease runs out", (await sweepDiscord(Date.now() + 30_000, clock + 1_000)).ended, 0);
  clock += DUE_LEASE_SECONDS * 1_000 + 2_000;
  discord.length = 0;
  const ended = await sweepDiscord(Date.now() + 30_000, clock);
  is("both are checked after the lease and their access ends", ended.ended, 2);
  is("each role given for the purchase is taken back in Discord", discord.sort(), [
    `DELETE /guilds/${SERVER}/members/${ANA}/roles/${ROLE}`,
    `DELETE /guilds/${SERVER}/members/${BEA}/roles/${ROLE}`,
  ].sort());
  is("and they are off the line", [await score(anaEntry), await score(beaEntry)], [null, null]);

  part("A lease never puts back somebody forgotten in between (an erasure)");
  stripe = "active";
  await plain([["DEL", `nl:dc:ok:${room}:${emailKey(ANA_MAIL)}:${productId}`]]);
  const back = await joinServer({ store, email: ANA_MAIL, accessToken: "t", user: { id: ANA, name: "Ana" } });
  is("set-up: back in the server", back.ok, true);
  await plain([["ZADD", "nl:dc:due", 0, anaEntry], ["ZADD", "nl:dc:due", 0, "sid-without-store|300000000000000033"]]);
  // Forgotten after the line was read: the lease must not add the entry back.
  const realPipeline = redis.pipeline;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands.some((c) => c[0] === "ZADD" && c[1] === "nl:dc:due" && c[2] === "XX")) {
      redis.pipeline = realPipeline;
      await forgetMember(room, store.sid, ANA, ANA_MAIL);
    }
    return realPipeline(commands);
  }) as typeof redis.pipeline;
  const line = await dueMembers(clock);
  redis.pipeline = realPipeline;
  is("the line read both", line.length, 2);
  is("the forgotten person is not added back by the lease", await score(anaEntry), null);

  part("A person whose store is gone leaves the line, never coming due again for ever");
  clock += DUE_LEASE_SECONDS * 1_000 + 2_000;
  const gone = await sweepDiscord(Date.now() + 30_000, clock);
  is("counted as gone", gone.gone, 1);
  is("and off the line", await score("sid-without-store|300000000000000033"), null);

  part("An entry that does not parse is taken off the line, not leased for ever (nuvem B's L1)");
  await plain([["ZADD", "nl:dc:due", 0, "junk"], ["ZADD", "nl:dc:due", 0, `${store.sid}|not-a-snowflake`]]);
  clock += DUE_LEASE_SECONDS * 1_000 + 2_000;
  const junkLine = await dueMembers(clock);
  is("never handed out", junkLine.some((d) => !/^\d+$/.test(d.userId)), false);
  is("and off the line, not leased", [await score("junk"), await score(`${store.sid}|not-a-snowflake`)], [null, null]);

  part("A rejoin between the member read and dropDue keeps its place in line (Claude 1 cloud's LOW)");
  // Bea's record is gone but her entry is still on the line (a check put her back while she was forgotten).
  await forgetMember(room, store.sid, BEA, BEA_MAIL);
  await checkSoon(store.sid, BEA);
  stripe = "active";
  await plain([["DEL", `nl:dc:ok:${room}:${emailKey(BEA_MAIL)}:${productId}`]]);
  const realLine = redis.pipeline;
  let rejoining: ReturnType<typeof joinServer> | null = null;
  let turnedAway: unknown = "never asked";
  let joinedMeanwhile = false;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands.some((c) => c[0] === "ZREM" && c[1] === "nl:dc:due" && c[2] === beaEntry)) {
      // She presses the button again just before the line is cleared for her: her join waits for the check to end.
      let asked!: () => void;
      const first = new Promise<void>((resolve) => (asked = resolve));
      redis.pipeline = (async (batch: (string | number)[][]) => {
        const out = await realLine(batch);
        if (batch[0][0] === "SET" && batch[0][1] === access.memberLockKey?.(room, BEA) && turnedAway === "never asked") {
          turnedAway = out[0];
          asked();
        }
        return out;
      }) as typeof redis.pipeline;
      rejoining = joinServer({ store, email: BEA_MAIL, accessToken: "t", user: { id: BEA, name: "Bea" } }).finally(() => (joinedMeanwhile = true));
      // The line is cleared only once her join has asked for the lock (or is done, where there is none).
      await Promise.race([first, rejoining]);
      const out = await realLine(commands);
      is("her join was turned away while the check holds her account, and is not done", [turnedAway, joinedMeanwhile, await readMember(room, BEA)], [null, false, null]);
      return out;
    }
    return realLine(commands);
  }) as typeof redis.pipeline;
  clock += DUE_LEASE_SECONDS * 1_000 + 2_000;
  await sweepDiscord(Date.now() + 30_000, clock);
  redis.pipeline = realLine;
  is("she is back in the server", (await rejoining!)?.ok, true);
  is("she holds the role", (await readMember(room, BEA))?.r, [ROLE]);
  is("and is still in line, so a later refund is checked", (await score(beaEntry)) !== null, true);
  part("What the line costs, counted (Claude 7 on #4239): a company fixed cost of the scheduled job, never zero");
  {
    const real = redis.pipeline.bind(redis);
    let sent = 0;
    let commands: (string | number)[][] = [];
    redis.pipeline = (async (batch: (string | number)[][]) => {
      sent += batch.length;
      commands.push(...batch);
      return real(batch);
    }) as typeof redis.pipeline;
    try {
      for (let i = 0; i < 3; i += 1) await checkSoon(`sid-count-${i}`, `30000000000000009${i}`);
      sent = 0;
      const line = await dueMembers(clock + 60_000, DISCORD_DUE_PER_RUN);
      is("the line handed out the three (and whoever else is due)", ["sid-count-0", "sid-count-1", "sid-count-2"].every((sid) => line.some((p) => p.sid === sid)), true);
      is("one read of the line and one lease, whatever its length (a third command only for entries that are nobody)", sent <= 3, true);
      // The registry's per-person claim (Claude 3 local's LOW 1 on #4239): besides the line's at most 3, at most three
      // commands more a person than the check's own work: a ZREM of dropDue and a ZADD of checkSoon on the line, and a
      // second readMember of a rejoin.
      commands = [];
      const swept = await sweepDiscord(Date.now() + 30_000, clock + DUE_LEASE_SECONDS * 1_000 + 120_000);
      const people = Object.values(swept).reduce((sum, n) => sum + n, 0);
      is("the sweep checked the people handed out", people >= 3, true);
      // Counted for each person, never summed (Claude 4 3Kc's LEVE on #5306): a person who reaches the member read
      // (Bea, a real member) must not hide extra reads behind the people who leave at the store read.
      const lease = commands.findIndex((c) => c[0] === "ZADD" && c[1] === "nl:dc:due" && c[2] === "XX");
      const after = commands.slice(lease + 1);
      const entries = new Set(after.filter((c) => c[1] === "nl:dc:due").map((c) => String(c[c.length - 1])));
      const reads = new Map<string, number>();
      for (const c of after) if (c[0] === "HGET" && String(c[1]).startsWith("nl:dc:mem:")) reads.set(String(c[2]), (reads.get(String(c[2])) ?? 0) + 1);
      const onLineEach = [...entries].map((entry) => after.filter((c) => c[1] === "nl:dc:due" && c.slice(2).map(String).includes(entry)).length);
      is("someone in the run reached the member read", reads.size >= 1, true);
      is("on the line, at most three commands a person: the check's own, a dropDue ZREM and a checkSoon ZADD", onLineEach.every((n) => n <= 3), true);
      is("at most two member reads a person (the check's and a rejoin's)", [...reads.values()].every((n) => n <= 2), true);
    } finally {
      redis.pipeline = real as typeof redis.pipeline;
    }
    is("a run hands out at most DISCORD_DUE_PER_RUN people by default", DISCORD_DUE_PER_RUN, 200);
    is("its line in the cost registry names the job's commands", /lib\/discord-store\.ts/.test(NOT_A_COST.DISCORD_DUE_PER_RUN ?? "") && /never zero/.test(NOT_A_COST.DISCORD_DUE_PER_RUN ?? ""), true);
  }

  part("The rejoin path, counted exactly (Claude 1's MEDIUM on #5306): gone at the first member read, back at the second");
  {
    // Cy is a member of a real store with a real server, in line. Her record is gone at the sweep's first member read
    // and back right after it, as a rejoin between that read and dropDue leaves it: the path that runs the second
    // readMember and checkSoon's ZADD (lib/discord-access.ts), which the registry says this test holds.
    const CY = "300000000000000034";
    const cyEntry = `${store.sid}|${CY}`;
    const membersOf = `nl:dc:mem:${room}`;
    const beaRecord = (await plain([["HGET", membersOf, BEA]]))[0];
    is("set-up: a member record to give Cy", typeof beaRecord, "string");
    await plain([["HSET", membersOf, CY, String(beaRecord)]]);
    await checkSoon(store.sid, CY);
    const real = redis.pipeline.bind(redis);
    const commands: (string | number)[][] = [];
    let firstRead = true;
    redis.pipeline = (async (batch: (string | number)[][]) => {
      commands.push(...batch);
      if (firstRead && batch.some((c) => c[0] === "HGET" && c[1] === membersOf && c[2] === CY)) {
        firstRead = false;
        const kept = (await plain([["HGET", membersOf, CY]]))[0];
        await plain([["HDEL", membersOf, CY]]);
        const answer = await real(batch);
        await plain([["HSET", membersOf, CY, String(kept)]]);
        return answer;
      }
      return real(batch);
    }) as typeof redis.pipeline;
    try {
      clock += DUE_LEASE_SECONDS * 1_000 + CHECK_HOURS * 3_600_000 + 2_000;
      const swept = await sweepDiscord(Date.now() + 30_000, clock);
      is("Cy counted as gone by this run", swept.gone >= 1, true);
    } finally {
      redis.pipeline = real as typeof redis.pipeline;
    }
    const lease = commands.findIndex((c) => c[0] === "ZADD" && c[1] === "nl:dc:due" && c[2] === "XX" && c.slice(3).map(String).includes(cyEntry));
    is("set-up: the run leased Cy", lease >= 0, true);
    const after = commands.slice(lease + 1);
    const forCy = (op: string) => after.filter((c) => c[0] === op && c[1] === "nl:dc:due" && c.slice(2).map(String).includes(cyEntry)).length;
    is("exactly two member reads for her: the check's and the rejoin's", after.filter((c) => c[0] === "HGET" && c[1] === membersOf && c[2] === CY).length, 2);
    is("exactly one ZREM of dropDue and one ZADD of checkSoon on the line", [forCy("ZREM"), forCy("ZADD")], [1, 1]);
    is("and she is back in line, so a later refund is checked", (await score(cyEntry)) !== null, true);
  }

  done();
}

main();
