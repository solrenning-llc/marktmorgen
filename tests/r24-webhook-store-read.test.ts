/**
 * A webhook delivery whose store cannot be read just now (lib/webhooks.ts, runClaimed; CX-123 rule 24).
 *
 * Before: the store was read with `storeForHandle(...).catch(() => null)`, so a Redis call that timed out or failed
 * was taken for "the store could not be found", and the delivery (a paid sale.completed among them) was marked
 * failed for good and taken off the queue: never tried again, though nothing was wrong with the store or the
 * endpoint. Now a store that cannot be read is unknown: the delivery stays on the queue under its lease, is tried
 * again when the lease ends, and is delivered once the store reads. A store that is really gone is still failed.
 *
 * Synthetic only: the in-memory Redis (tests/redis-stub.ts), a local HTTP server behind lib/safe-fetch.ts.
 */
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { RETRY_MINUTES, addEndpoint, deliverDue, emitEvent, forgetStoreWebhooks, keepHandle, resendDelivery, setEndpointEvents, setSendHooksForTests, webhooksView } from "@/lib/webhooks";
import { claimHandle, ensureStatsId, moveAccount, ownerKey, releaseHandle, renameHandle, setSubscription, storeForEmail, storeRef } from "@/lib/store";
import { allowanceUsed } from "@/lib/store-allowance";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const received: string[] = [];
const answers: number[] = [];
const server = http.createServer((request, response) => {
  let body = "";
  request.on("data", (chunk: Buffer) => (body += chunk.toString()));
  request.on("end", async () => {
    received.push(body);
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

/** The queue's lease (LEASE_SCRIPT), as Redis runs it; and, while `failHandleReads` is above zero, the store's handle read fails as a timeout would. */
const original = redis.pipeline.bind(redis);
let failHandleReads = 0;
/** Run once, right after the store's public address is read and before its record is. */
let afterHandleRead: (() => Promise<void>) | null = null;
/** Run once while the endpoint is answering. */
let whileAnswering: (() => Promise<void>) | null = null;
redis.pipeline = async (commands: (string | number)[][]) => {
  const [only] = commands;
  if (commands.length === 1 && only[0] === "EVAL" && String(only[1]).includes('redis.call("ZSCORE", KEYS[1], ARGV[1])')) {
    const [, , , key, member, now, until] = only.map(String);
    const [due] = await original([["ZSCORE", key, member]]);
    if (due === null || due === undefined || Number(due) > Number(now)) return [0];
    await original([["ZADD", key, Number(until), member]]);
    return [1];
  }
  if (failHandleReads > 0 && commands.length === 1 && only[0] === "GET" && String(only[1]).startsWith("nl:store:handle:")) {
    failHandleReads -= 1;
    throw new Error("Redis request timed out");
  }
  if (afterHandleRead && commands.length === 1 && only[0] === "GET" && String(only[1]).startsWith("nl:store:handle:")) {
    const then = afterHandleRead;
    afterHandleRead = null;
    const replies = await original(commands);
    await then();
    return replies;
  }
  return original(commands);
};

const LEASE_MS = 10 * 60 * 1000;

async function main(): Promise<void> {
  redis.clear();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  setSendHooksForTests({ fetch: { resolve: async () => [{ address: "93.184.216.34", family: 4 }], agent: new LocalAgent(port) as never } });

  await claimHandle("hook-read@example.com", "hook-read-shop", "Hook Read Shop", "");
  await ensureStatsId("hook-read@example.com");
  await setSubscription("hook-read@example.com", { customerId: "cus_HookRead0001", subscriptionId: "sub_HookRead0001", active: true, period: paidPeriod() });
  let store = (await storeForEmail("hook-read@example.com"))!;
  const added = await addEndpoint(store, "https://hooks.example.com/sales", ["sale.completed"]);
  if (!added.ok) throw new Error("not added");
  const line = async () => (await webhooksView(store)).log[0];
  const queued = async () => ((await original([["ZRANGEBYSCORE", "nl:hooks:q", "-inf", "+inf"]]))[0] as string[]).length;

  part("A retry whose store read times out is not failed for good");
  answers.push(500);
  const t0 = Date.now();
  is("the first try is made and answered 500", [await emitEvent(store, "sale.completed", "cs_test_storeread01", { amount_cents: 6900 }, t0), received.length], [1, 1]);
  is("it waits for its retry", (await line())?.state, "retrying");
  const usedBefore = await allowanceUsed(store, "webhook");

  const retryAt = t0 + RETRY_MINUTES[0] * 60_000 + 1000;
  failHandleReads = 1;
  await deliverDue(Date.now() + 10_000, retryAt);
  is("the store's read failed once", failHandleReads, 0);
  const afterBlip = await line();
  is("the delivery is not marked failed on an unknown store read", afterBlip?.state, "retrying");
  is("nor given the words of a store that is gone", afterBlip?.lastError === "The store could not be found.", false);
  is("it stays on the queue", await queued(), 1);
  is("nothing was sent and no delivery of the month taken", [received.length, await allowanceUsed(store, "webhook")], [1, usedBefore]);

  is("not tried again before its lease ends", (await deliverDue(Date.now() + 10_000, retryAt + 1000)).tried, 0);
  const later = retryAt + LEASE_MS + 1000;
  is("once the store reads, it is tried and delivered", await deliverDue(Date.now() + 10_000, later), { tried: 1, delivered: 1 });
  is("delivered once", [(await line())?.state, received.length, await queued()], ["delivered", 2, 0]);

  part("The first try, made at once, whose store read times out");
  const t1 = Date.now();
  failHandleReads = 1;
  await emitEvent(store, "sale.completed", "cs_test_storeread02", { amount_cents: 6900 }, t1);
  is("the store's read failed once", failHandleReads, 0);
  is("not marked failed: still queued", [(await line())?.state, await queued(), received.length], ["queued", 1, 2]);
  is("tried again when the lease ends, and delivered", await deliverDue(Date.now() + 10_000, Date.now() + LEASE_MS + 1000), { tried: 1, delivered: 1 });
  is("delivered", [(await line())?.state, received.length], ["delivered", 3]);

  /** A new sale whose first try is answered 500, and when its retry is due. */
  const waiting = async (session: string) => {
    answers.push(500);
    const at = Date.now();
    await emitEvent(store, "sale.completed", session, { amount_cents: 6900 }, at);
    return at + RETRY_MINUTES[0] * 60_000 + 1000;
  };
  const kept = async (id: string) => String((await original([["GET", `nl:hooks:d:${id}`]]))[0]);

  part("The store's sign-in address changes between the read of its public address and of its record");
  {
    const due = await waiting("cs_test_storeread11");
    let moved = false;
    afterHandleRead = async () => { moved = (await moveAccount("hook-read@example.com", "hook-moved@example.com")).ok; };
    const tried = await deliverDue(Date.now() + 10_000, due);
    const held = await line();
    is("the store is alive: the message waits, its text kept", [moved, tried, held?.state, (await kept(held!.id)).includes("amount_cents")], [true, { tried: 1, delivered: 0 }, "retrying", true]);
    is("and is delivered at its next try", [await deliverDue(Date.now() + 10_000, held!.next + 1000), (await line())?.state], [{ tried: 1, delivered: 1 }, "delivered"]);
  }
  store = (await storeForEmail("hook-moved@example.com"))!;

  part("A record that does not parse is not a closed store");
  {
    const due = await waiting("cs_test_storeread12");
    const key = await ownerKey(storeRef(store));
    const [record] = await original([["GET", key]]);
    await original([["SET", key, "{"]]);
    let at = due;
    let tries = 0;
    while ((await original([["ZRANGE", "nl:hooks:q", 0, -1]]).then(([rows]) => (rows as string[]).length)) > 0 && tries < 20) {
      await deliverDue(Date.now() + 10_000, at);
      tries += 1;
      at += 2 * 24 * 60 * 60_000;
    }
    await original([["SET", key, String(record)]]);
    const held = await line();
    is("tried on the schedule only, then failed, with its message kept", [tries, held?.state, held?.givenUp ?? false, (await kept(held!.id)).includes("amount_cents")], [RETRY_MINUTES.length, "failed", false, true]);
    is("never called on it", received.length, 6);
    is("and it can be sent again by hand", [(await resendDelivery(store, held!.id)).ok, received.length], [true, 7]);
  }

  part("The store is closed while the endpoint is answering");
  {
    const due = await waiting("cs_test_storeread13");
    const id = (await line())!.id;
    const config = String((await original([["GET", `nl:hooks:cfg:${store.statsId}`]]))[0]);
    whileAnswering = () => forgetStoreWebhooks(store.statsId);
    answers.push(500);
    await deliverDue(Date.now() + 10_000, due);
    is("the message is not written back", [whileAnswering, (await original([["GET", `nl:hooks:d:${id}`]]))[0]], [null, null]);
    await deliverDue(Date.now() + 10_000, due + 3 * 24 * 60 * 60_000);
    is("nor waits in the queue", await queued(), 0);
    await original([["SET", `nl:hooks:cfg:${store.statsId}`, config]]);
  }

  part("The store's address was renamed and given up, and its webhook settings still hold it");
  {
    const due = await waiting("cs_test_storeread15");
    const owner = "hook-moved@example.com";
    is("renamed", (await renameHandle(owner, "hook-new-name")).ok, true);
    store = (await storeForEmail(owner))!;
    await releaseHandle(owner, "hook-read-shop");
    await deliverDue(Date.now() + 10_000, due);
    const held = (await line())!;
    is("not failed, its text kept: it waits on the schedule", [held.state, held.givenUp ?? false, (await kept(held.id)).includes("amount_cents")], ["retrying", false, true]);
    // The settings are given the new address (keepHandle), as opening the studio does.
    await keepHandle(store);
    is("delivered once the settings hold the new one", [await deliverDue(Date.now() + 10_000, held.next + 1000), (await line())?.state], [{ tried: 1, delivered: 1 }, "delivered"]);
  }

  part("Another store has the address the settings hold: nothing goes out in its name");
  {
    const due = await waiting("cs_test_storeread16");
    const [owner] = await original([["GET", "nl:store:handle:hook-new-name"]]);
    await claimHandle("other@example.com", "hook-other", "Other", "");
    const [other] = await original([["GET", "nl:store:handle:hook-other"]]);
    await original([["SET", "nl:store:handle:hook-new-name", String(other)]]);
    const before = received.length;
    await deliverDue(Date.now() + 10_000, due);
    is("not sent, and it waits", [received.length - before, (await line())?.state], [0, "retrying"]);
    await original([["SET", "nl:store:handle:hook-new-name", String(owner)]]);
    await deliverDue(Date.now() + 10_000, (await line())!.next + 1000);
    is("(delivered when it is the store's own again)", (await line())?.state, "delivered");
  }

  part("A store that is really gone, its webhooks forgotten with it");
  for (const heard of [true, false]) {
    const due = await waiting(`cs_test_storeread${heard ? "03" : "14"}`);
    const id = (await line())!.id;
    if (!heard) await setEndpointEvents(store, (await webhooksView(store)).endpoints[0].id, ["refund.issued"]);
    const [owner] = await original([["GET", "nl:store:handle:hook-new-name"]]);
    await original([["DEL", "nl:store:handle:hook-new-name"]]);
    // Its address goes first; a try between the two waits.
    await deliverDue(Date.now() + 10_000, due);
    is(`${heard ? "heard" : "no longer heard"}: before its webhooks are forgotten it waits`, [(await line())?.state, await queued()], ["retrying", 1]);
    const next = (await line())!.next;
    // The settings gone and the log no longer naming the delivery, as an older one than the log keeps.
    const config = String((await original([["GET", `nl:hooks:cfg:${store.statsId}`]]))[0]);
    await original([["DEL", `nl:hooks:cfg:${store.statsId}`]]);
    await deliverDue(Date.now() + 10_000, next + 1000);
    const text = await kept(id);
    is("then its next try fails it, off the queue, with nothing of the sale left", [await queued(), text.includes("amount_cents"), (JSON.parse(text) as { body?: unknown; givenUp?: unknown }).body, (JSON.parse(text) as { givenUp?: unknown }).givenUp], [0, false, "", true]);
    await original([["SET", "nl:store:handle:hook-new-name", String(owner)], ["SET", `nl:hooks:cfg:${store.statsId}`, config]]);
  }

  server.close();
  done();
}

main().catch((error) => {
  console.error(error);
  server.close();
  process.exit(1);
});
