/**
 * Issue #3994 (Codex P, webhooks; Claude 6 block of the coordinator's split, 5437): a press of "send again" marked the
 * original (resentAs = A) and only wrote resend A's own record after calling the endpoint. A second press in that gap
 * read the original naming A, found no record for A, took A as gone, marked the original again and called the
 * endpoint too: one failed event delivered twice.
 *
 * Now the mark also keeps when it was made (resentAt), and a resend it names that has no record yet is in flight, not
 * gone, while RESEND_IN_FLIGHT_MS has not passed. Nothing that can refuse a press comes after the mark any more (the
 * minute's limit, the paid window and the month's delivery are taken first; a press that then loses the mark gives
 * its delivery back), so a mark is left only by a press that went on to call the endpoint, or stopped while it did.
 *
 * Checked: a press during another's call is refused and the endpoint hears once; a mark whose resend never got a
 * record is taken as gone once RESEND_IN_FLIGHT_MS has passed, and not before; a press refused by the minute's limit
 * leaves the original unmarked; two presses at once send once, and the one that lost keeps no delivery of the month.
 * Synthetic store and endpoint (a local HTTP server through lib/safe-fetch.ts); in-memory Redis; no network.
 */
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { MAX_ATTEMPTS, RESEND_IN_FLIGHT_MS, RESEND_MARK, RETRY_MINUTES, addEndpoint, deliverDue, emitEvent, forgetStoreWebhooks, resendDelivery, sendTest, setSendHooksForTests, webhooksView } from "@/lib/webhooks";
import { ERASING_KEY, claimHandle, createStore, ensureStatsId, ensureStoreId, erasingField, moveAccount, ownerKey, setSubscription, storeForEmail, storeForHandle, storeRef } from "@/lib/store";
import { allowanceUsed } from "@/lib/store-allowance";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

let calls = 0;
const answers: number[] = [];
/** While set, the endpoint holds its answer until it is released: a resend paused inside its call. */
let hold: Promise<void> | null = null;
let entered: () => void = () => {};
/** Run once while the endpoint is answering. */
let whileAnswering: (() => Promise<void>) | null = null;
const server = http.createServer((request, response) => {
  request.on("data", () => {});
  request.on("end", async () => {
    calls += 1;
    entered();
    if (hold) await hold;
    const during = whileAnswering;
    whileAnswering = null;
    await during?.();
    response.writeHead(answers.shift() ?? 200);
    response.end("ok");
  });
});
class LocalAgent extends https.Agent {
  constructor(private port: number) {
    super({ keepAlive: false });
  }
  createConnection(): net.Socket {
    return net.connect(this.port, "127.0.0.1");
  }
}

// The webhook queue's lease script, modelled as Redis runs it (as in tests/webhook-resend.test.ts).
const original = redis.pipeline.bind(redis);
redis.pipeline = async (commands: (string | number)[][]) => {
  const [only] = commands;
  if (commands.length === 1 && only[0] === "EVAL" && String(only[1]).includes('redis.call("ZSCORE", KEYS[1], ARGV[1])')) {
    const [, , , key, member, now, until] = only.map(String);
    const [due] = await original([["ZSCORE", key, member]]);
    if (due === null || due === undefined || Number(due) > Number(now)) return [0];
    await original([["ZADD", key, Number(until), member]]);
    return [1];
  }
  return original(commands);
};

async function main(): Promise<void> {
  redis.clear();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  setSendHooksForTests({ fetch: { resolve: async () => [{ address: "93.184.216.34", family: 4 }], agent: new LocalAgent(port) as never } });
  await claimHandle("inflight@example.com", "in-flight", "In Flight", "");
  await ensureStatsId("inflight@example.com");
  await setSubscription("inflight@example.com", { customerId: "cus_InFlight00001", subscriptionId: "sub_InFlight00001", active: true, period: paidPeriod() });
  await ensureStoreId("inflight@example.com");
  const one = (await storeForEmail("inflight@example.com"))!;
  if (!(await addEndpoint(one, "https://hooks.example.com/sales", ["sale.completed"])).ok) throw new Error("not added");

  const seen = new Set<string>();
  const failAll = async (seed: string, whose = one) => {
    answers.push(...Array.from({ length: MAX_ATTEMPTS }, () => 500));
    await emitEvent(whose, "sale.completed", seed, { amount_cents: 200 });
    let at = Date.now();
    for (const minutes of RETRY_MINUTES) {
      at += minutes * 60_000 + 1000;
      await deliverDue(Date.now() + 10_000, at);
    }
    const found = (await webhooksView(whose)).log.find((d) => d.state === "failed" && d.attempts === MAX_ATTEMPTS && !d.resentFrom && !seen.has(d.id))!;
    seen.add(found.id);
    return found;
  };
  const readOriginal = async (id: string) => JSON.parse(String(redis.run(["GET", `nl:hooks:d:${id}`]))) as { resentAs?: string; resentAt?: number };

  part("A press during another press's call to the endpoint is refused, and the endpoint hears once");
  {
    const failed = await failAll("cs_fl_0001");
    let release: () => void = () => {};
    hold = new Promise<void>((resolve) => (release = resolve));
    const inside = new Promise<void>((resolve) => (entered = resolve));
    const before = calls;
    const first = resendDelivery(one, failed.id);
    await inside;
    // The first press has marked the original and is waiting on the endpoint; its own record is not written yet.
    is("the original names the resend under way, and when it was marked", typeof (await readOriginal(failed.id)).resentAt, "number");
    const second = await resendDelivery(one, failed.id);
    is("the second press is told it was sent again, and never calls the endpoint", [second.ok ? "sent" : second.reason, calls - before], ["resent", 1]);
    release();
    hold = null;
    entered = () => {};
    const done1 = await first;
    is("the first press is delivered", done1.ok && done1.delivery.state, "delivered");
    is("the endpoint heard this event once", calls - before, 1);
  }

  part("A press the store's paid month has no room for: nothing is sent, marked or counted");
  {
    const failed = await failAll("cs_fl_0020");
    const month = await allowanceUsed(one, "webhook");
    const before = calls;
    // No contract is reviewed here, so a period said to be funded has no window to reserve in.
    const pressed = await resendDelivery({ ...one, period: { ...one.period!, funded: true } }, failed.id);
    is("it could not be sent just now", pressed.ok ? "sent" : pressed.reason, "unavailable");
    is("the endpoint was not called, the month and the original are as before", [calls - before, await allowanceUsed(one, "webhook"), (await readOriginal(failed.id)).resentAs ?? null], [0, month, null]);
  }

  part("A mark whose resend never got a record is gone only once RESEND_IN_FLIGHT_MS has passed");
  is("a quarter of an hour", RESEND_IN_FLIGHT_MS, 900_000);
  {
    const failed = await failAll("cs_fl_0002");
    const key = `nl:hooks:d:${failed.id}`;
    const left = JSON.parse(String(redis.run(["GET", key])));
    // A press that stopped while it called the endpoint: the mark landed, its record never did.
    redis.run(["SET", key, JSON.stringify({ ...left, resentAs: "dlv_000000000000000000000000", resentAt: Date.now() }), "KEEPTTL"]);
    is("inside the window: refused, nothing sent", (await resendDelivery(one, failed.id)).ok ? "sent" : "refused", "refused");
    redis.run(["SET", key, JSON.stringify({ ...left, resentAs: "dlv_000000000000000000000000", resentAt: Date.now() - RESEND_IN_FLIGHT_MS - 1 }), "KEEPTTL"]);
    const after = await resendDelivery(one, failed.id);
    is("past it: sent again", after.ok && after.delivery.state, "delivered");
    redis.run(["SET", `nl:hooks:d:${failed.id}`, JSON.stringify({ ...left, resentAs: "dlv_111111111111111111111111" }), "KEEPTTL"]);
    const old = await resendDelivery(one, failed.id);
    is("a mark from before resentAt (none kept) whose resend is gone: sent again, as before", old.ok && old.delivery.state, "delivered");
  }

  part("The answer to the mark is lost");
  for (const [n, landed, shape] of [[5, true, "lost"], [6, true, "odd"], [7, false, "lost"], [8, false, "odd"]] as const) {
    const failed = await failAll(`cs_fl_000${n}`);
    // Each case in a fresh minute: the limit is held below.
    redis.run(["DEL", `nl:rl:hooks:test:${one.statsId}`]);
    const used = await allowanceUsed(one, "webhook");
    const before = calls;
    const line = redis.pipeline;
    let times = 0;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands[0][0] !== "EVAL" || commands[0][1] !== RESEND_MARK) return line(commands);
      times += 1;
      if (times > 1) return line(commands);
      if (landed) await line(commands);
      if (shape === "lost") throw new Error("synthetic: the answer was lost");
      return [{ odd: true }];
    }) as typeof redis.pipeline;
    const said = await resendDelivery(one, failed.id).then((r) => (r.ok ? r.delivery.state : r.reason), () => "threw");
    redis.pipeline = line;
    is(`${landed ? "written" : "not written"}, ${shape}: nothing is sent, and the month's count is given back`,
      [said, calls - before, (await allowanceUsed(one, "webhook")) - used], [shape === "lost" ? "threw" : "unavailable", 0, 0]);
    is("the original is as it was, with no mark", (await readOriginal(failed.id)).resentAs, undefined);
    is("and can be sent again at once", await resendDelivery(one, failed.id).then((r) => (r.ok ? r.delivery.state : r.reason)), "delivered");
  }

  redis.run(["DEL", `nl:rl:hooks:test:${one.statsId}`]);
  part("Two presses at once send once; the one that lost keeps no delivery of the month");
  {
    const failed = await failAll("cs_fl_0003");
    const used = await allowanceUsed(one, "webhook");
    const before = calls;
    const both = await Promise.all([resendDelivery(one, failed.id), resendDelivery(one, failed.id)]);
    is("one goes, the other is told it was sent again", [both.filter((r) => r.ok).length, both.filter((r) => !r.ok && r.reason === "resent").length, calls - before], [1, 1, 1]);
    is("one delivery of the month taken, not two", await allowanceUsed(one, "webhook"), used + 1);
  }

  part("The store's webhooks are forgotten, or it is being closed, while the endpoint answers a press");
  for (const how of ["being closed", "closed and gone"]) {
    redis.run(["DEL", `nl:rl:hooks:test:${one.statsId}`]);
    const failed = await failAll(`cs_inflight_closing_${how.length}`);
    const [idKey, field] = [`nl:store:id:${one.sid}`, await erasingField(storeRef(one))];
    const held = String(redis.run(["GET", idKey]));
    const recordKey = await ownerKey(one.email), record = String(redis.run(["GET", recordKey]));
    const config = String(redis.run(["GET", `nl:hooks:cfg:${one.statsId}`]));
    whileAnswering = async () => {
      if (how === "being closed") redis.run(["HSET", ERASING_KEY, field, "1"]);
      else redis.run(["DEL", idKey, recordKey]);
      await forgetStoreWebhooks(one.statsId);
    };
    const before = calls;
    const old = new Set(redis.keys());
    const said = await resendDelivery(one, failed.id);
    const left = redis.keys().filter((key) => key.startsWith("nl:hooks:d:") && String(redis.run(["GET", key])).includes("amount_cents") && !old.has(key));
    is(`${how}: it went out, and nothing of it is written back`, [calls - before, said.ok, left.length, redis.run(["EXISTS", `nl:hooks:log:${one.statsId}`])], [1, false, 0, 0]);
    redis.run(["HDEL", ERASING_KEY, field]);
    redis.run(["SET", idKey, held]);
    redis.run(["SET", recordKey, record]);
    redis.run(["SET", `nl:hooks:cfg:${one.statsId}`, config]);
  }
  {
    redis.run(["DEL", `nl:rl:hooks:test:${one.statsId}`]);
    const failed = await failAll("cs_inflight_moved_owner");
    const from = one.email, to = "moved-while-it-answers@example.com";
    let moved: unknown = null;
    whileAnswering = async () => { moved = (await moveAccount(from, to)).ok; };
    const before = calls;
    const said = await resendDelivery(one, failed.id);
    const now = (await storeForEmail(to))!;
    is("the owner changed their sign-in address meanwhile: the same store, elsewhere", [moved, now.sid === one.sid, await storeForEmail(from)], [true, true, null]);
    is("it went out, is told so, and its record is kept in the store's list", [calls - before, said.ok && said.delivery.state, said.ok && (await webhooksView(now)).log.find((line) => line.id === said.delivery.id)?.state], [1, "delivered", "delivered"]);
    // And where its id does not read, it is not known: never told that there was no such delivery.
    redis.run(["DEL", `nl:rl:hooks:test:${one.statsId}`]);
    const next = await failAll("cs_inflight_id_unread", now);
    const real = redis.pipeline.bind(redis);
    whileAnswering = async () => {
      redis.run(["SET", `nl:store:id:${one.sid}`, from]);
      redis.pipeline = (async (commands: Parameters<typeof real>[0]) => {
        if (commands[0]?.[0] === "GET" && commands[0][1] === `nl:store:id:${one.sid}`) throw new Error("the database did not answer");
        return real(commands);
      }) as typeof redis.pipeline;
    };
    const quiet = console.error;
    console.error = () => {};
    const unread = await resendDelivery(now, next.id);
    console.error = quiet;
    redis.pipeline = real;
    is("its id does not read: told that it went out", unread.ok && unread.delivery.state, "delivered");
    redis.run(["SET", `nl:store:id:${one.sid}`, to]);
    // The endpoint has it, and then nothing answers: neither the list, nor the record's write, nor what the page shows.
    for (const [what, from] of [["the list", 0], ["the record's write", 1], ["what the page shows", 2]] as const) {
      redis.run(["DEL", `nl:rl:hooks:test:${one.statsId}`]);
      const last = await failAll(`cs_inflight_outage_${from}`, now);
      whileAnswering = async () => {
        let asked = 0;
        redis.pipeline = (async (commands: Parameters<typeof real>[0]) => {
          asked += 1;
          if (asked > from) throw new Error("the database did not answer");
          return real(commands);
        }) as typeof redis.pipeline;
      };
      console.error = () => {};
      const dark = await resendDelivery(now, last.id).catch(() => null);
      console.error = quiet;
      redis.pipeline = real;
      is(`${what} does not answer once it was sent: told that it went out`, dark?.ok && dark.delivery.state, "delivered");
    }
    redis.run(["SET", `nl:store:id:${one.sid}`, to]);
    is("and back", (await moveAccount(to, from)).ok, true);
  }
  for (const [how, during, kept] of [
    ["open, without its id's key", [], true],
    ["without its id's key, and being closed", [["HSET", ERASING_KEY, await erasingField(storeRef(one)), "1"]], false],
  ] as const) {
    redis.run(["DEL", `nl:rl:hooks:test:${one.statsId}`]);
    const failed = await failAll(`cs_inflight_no_id_key_${kept}`);
    const idKey = `nl:store:id:${one.sid}`, held = String(redis.run(["GET", idKey]));
    whileAnswering = async () => {
      redis.run(["DEL", idKey]);
      for (const command of during) redis.run([...command]);
    };
    const said = await resendDelivery(one, failed.id);
    redis.run(["SET", idKey, held]);
    redis.run(["HDEL", ERASING_KEY, await erasingField(storeRef(one))]);
    is(`a store ${how}: its record is ${kept ? "kept and listed" : "not kept"}`, [said.ok, (await webhooksView(one)).log.filter((line) => line.resentFrom === failed.id && line.state === "delivered").length], [kept, kept ? 1 : 0]);
  }
  {
    // A second store of the same account: its record is under its own id, never under the owner's address.
    const made = await createStore("inflight@example.com", "in-flight-two", "In Flight Two", "");
    if (!made.ok) throw new Error(made.reason);
    await setSubscription(storeRef(made.store), { customerId: "cus_InFlight00002", subscriptionId: "sub_InFlight00002", active: true, period: paidPeriod() });
    const two = (await storeForHandle("in-flight-two"))!;
    if (!(await addEndpoint(two, "https://hooks.example.com/sales", ["sale.completed"])).ok) throw new Error("not added");
    const idKey = `nl:store:id:${two.sid}`, held = String(redis.run(["GET", idKey]));
    whileAnswering = async () => void redis.run(["DEL", idKey]);
    const said = await sendTest(two, (await webhooksView(two)).endpoints[0].id);
    redis.run(["SET", idKey, held]);
    is("a second store without its id's key: a test's record is kept and listed", [two.extra, said.ok, (await webhooksView(two)).log[0]?.type], [true, true, "test"]);
  }
  {
    redis.run(["DEL", `nl:rl:hooks:test:${one.statsId}`]);
    const said = await sendTest(one, (await webhooksView(one)).endpoints[0].id);
    is("a test of a live store is kept and listed, as before", [said.ok, (await webhooksView(one)).log[0]?.type], [true, "test"]);
  }
  for (const how of ["is refused", "has no readable answer"]) {
    redis.run(["DEL", `nl:rl:hooks:test:${one.statsId}`]);
    const failed = await failAll(`cs_inflight_no_line_${how.length}`);
    const quiet = console.error;
    const logged: string[] = [];
    console.error = (...words: unknown[]) => { logged.push(String(words[0])); };
    const whole = redis.pipeline;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands[0]?.[0] !== "LPUSH" || commands.length !== 2) return whole(commands);
      if (how === "is refused") throw new Error("synthetic: the line is not written");
      return ["odd", "OK"];
    }) as typeof redis.pipeline;
    const said = await resendDelivery(one, failed.id);
    redis.pipeline = whole;
    console.error = quiet;
    const kept = said.ok ? JSON.parse(String(redis.run(["GET", `nl:hooks:d:${said.delivery.id}`]))) as { state?: string; body?: string } : {};
    is(`the line of a message that went out ${how}: its record keeps no name or email, where no closing would find it, and the log says so`, [kept.state, kept.body, logged], ["delivered", "", ["keeping the record of a webhook sent by hand failed"]]);
    const again = await resendDelivery(one, failed.id);
    is("and it still stops a second one", again.ok ? "sent" : again.reason, "resent");
  }

  part("A press refused by the minute's limit leaves the original unmarked");
  {
    const failed = await failAll("cs_fl_0004");
    let limited = false;
    for (let i = 0; i < 30 && !limited; i += 1) {
      answers.push(500);
      const r = await resendDelivery(one, failed.id);
      if (!r.ok && r.reason === "limited") limited = true;
    }
    const markBefore = (await readOriginal(failed.id)).resentAs;
    const refused = await resendDelivery(one, failed.id);
    is("refused by the limit", refused.ok ? "sent" : refused.reason, "limited");
    is("and its mark is the one before it, not a new one", (await readOriginal(failed.id)).resentAs, markBefore);
  }

  server.close();
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
