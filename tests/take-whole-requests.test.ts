/**
 * takeWholePublicRequests (lib/traffic.ts, GPT-6.1 Terra on #6055): many of a store's public requests, taken whole or not
 * at all. Refused, neither the store's window nor the connection's share is touched, so the next buyer's one request
 * that still fits is answered; a store erased meanwhile gets no count below zero; and an answer that is not the count is
 * "unknown". The script is the product's own, run here by the stand-in and on a real Redis by
 * scripts/test_take_whole_redis.py. Synthetic stores only.
 */
import { store as redis } from "./redis-stub";
import { answering } from "./security/next-headers";
import { claimHandle, ensureStatsId, setSubscription, storeForEmail } from "@/lib/store";
import { takePublicRequestRefusal, takeWholePublicRequests } from "@/lib/traffic";
import { clientDayShare, publicVisitLimit, requestLimitFor } from "@/lib/traffic-rules";
import { allowanceWindow } from "@/lib/allowance-window";
import { markCount } from "@/lib/traffic-spike";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";

/** Runs `work` as part of a request from this address, whose share of the day it then takes from. */
async function asAddress<T>(address: string, work: () => Promise<T>): Promise<T> {
  answering(new Request("https://store.example.test/", { headers: { "x-forwarded-for": address } }));
  try { return await work(); } finally { answering(null); }
}

async function main(): Promise<void> {
  const owner = "whole@example.test";
  const now = Date.now();
  is("a store", (await claimHandle(owner, "whole-take", "Whole Take", "")).ok, true);
  await ensureStatsId(owner);
  await setSubscription(owner, { customerId: "cus_WholeOwner0001", subscriptionId: "sub_WholeOwner0001", active: true, period: paidPeriod() });
  const store = (await storeForEmail(owner))!;
  const real = redis.pipeline.bind(redis);
  const one = async (...command: (string | number)[]) => (await real([command]))[0];
  const named = (prefix: string) => redis.keys().filter((key) => key.startsWith(prefix));
  const take = (units: number, who: "public" | "buyer" = "buyer") => takeWholePublicRequests(store, who, now, units);
  const figure = requestLimitFor(store, now / 1000), share = clientDayShare(figure);

  part("counted whole");
  is("the first units are taken", await asAddress("203.0.113.9", () => take(17)), "ok");
  const [window] = named("nl:traffic:r:"), [shares] = named("nl:traffic:c:");
  const [field] = (await one("HKEYS", shares)) as string[];
  const counts = async () => [Number(await one("GET", window)), Number(await one("HGET", shares, field))];
  is("in the window and in the connection's share", await counts(), [17, 17]);
  is("both with an end", [Number(await one("TTL", window)) > 0, Number(await one("TTL", shares)) > 0], [true, true]);
  is("the share is the one a page's requests are added to", [await asAddress("203.0.113.9", () => takePublicRequestRefusal(store, "buyer", now, 10)), await counts()], ["ok", [27, 27]]);

  part("refused, nothing is counted");
  await one("SET", window, figure - 16, "KEEPTTL");
  is("one unit short of room in the window", [await asAddress("203.0.113.9", () => take(17)), await counts()], ["store", [figure - 16, 27]]);
  is("and the next buyer's one request, which fits, is answered", [await asAddress("203.0.113.10", () => takePublicRequestRefusal(store, "buyer", now, 1)), await counts()], ["ok", [figure - 15, 27]]);
  is("what still fits whole is taken, to the last unit", [await asAddress("203.0.113.9", () => take(15)), await counts()], ["ok", [figure, 42]]);
  await one("SET", window, publicVisitLimit(figure) - 1, "KEEPTTL");
  is("the public side stops at its own share of the window", [await take(2, "public"), await take(1, "public")], ["store", "ok"]);
  await one("SET", window, 100, "KEEPTTL");
  await one("HSET", shares, field, share - 16);
  is("one unit short of room in the connection's share", [await asAddress("203.0.113.9", () => take(17)), await counts()], ["connection", [100, share - 16]]);
  is("which another connection does not have", await asAddress("203.0.113.11", () => take(17)), "ok");

  part("the alarm of a window used up fast, as for a page's requests");
  const early = allowanceWindow(store, now)!.start + 1_000, half = markCount(figure, 0.5);
  const claims = async () => { await new Promise((resolve) => setTimeout(resolve, 50)); return named("nl:traffic:spike:").length; };
  await one("SET", window, half - 18, "KEEPTTL");
  is("one unit short of the mark: none", [await takeWholePublicRequests(store, "buyer", early, 17), await claims()], ["ok", 0]);
  is("the units that cross it: one", [(await takeWholePublicRequests(store, "buyer", early, 17)), (await claims()) > 0], ["ok", true]);

  part("a store that may not take any: nothing is counted");
  await one("DEL", window, shares);
  const none = async (what: string, of: typeof store, said: string) => {
    is(what, [await takeWholePublicRequests(of, "buyer", now, 17), named("nl:traffic:r:"), named("nl:traffic:c:")], [said, [], []]);
  };
  await none("its paid period is not known", { ...store, period: null }, "unknown");
  await none("its paid month was not set aside", { ...store, period: { ...store.period!, funded: true } }, "unknown");
  const free = { ...store, subscriptionActive: false, subscriptionId: null, period: null };
  for (const [held, said] of [["0", "store"], ["?", "unknown"]] as const) {
    redis.pipeline = (async (batch: Parameters<typeof real>[0]) => {
      if (held === "?" && batch[0]?.[0] === "INCR") return ["1", 1, 0];
      return String(batch[0]?.[1]).startsWith("nl:free:in:") && held === "0" ? [held] : real(batch);
    }) as typeof redis.pipeline;
    await none(held === "0" ? "it pays nothing, and the month's free places are taken" : "it pays nothing, and its free place is not known", free, said);
  }
  redis.pipeline = real;

  is("the connection not known: the window's count alone", [await take(17), await one("GET", window), named("nl:traffic:c:")], ["ok", "17", []]);

  part("a store erased in between, and a count that is not one");
  await one("DEL", window, shares);
  await one("SET", window, 5);
  is("refused with no count of the connection: none is made", [await asAddress("203.0.113.9", () => take(figure)), named("nl:traffic:c:")], ["store", []]);
  await one("DEL", window);
  is("refused with no count of the window: none is made, below zero or not", [await asAddress("203.0.113.9", () => take(figure + 1)), named("nl:traffic:r:")], ["store", []]);
  await one("SET", window, "a text");
  is("a window that is not a number: not known, and left as it is", [await take(1), await one("GET", window)], ["unknown", "a text"]);
  await one("SET", window, 5);
  await one("HSET", shares, field, "a text");
  is("a share that is not a number: not known, and the window left as it is", [await asAddress("203.0.113.9", () => take(1)), await one("GET", window)], ["unknown", "5"]);

  part("an answer that is not the count");
  for (const answered of [null, true, "17", 16, -3, [17]]) {
    redis.pipeline = (async (batch: Parameters<typeof real>[0]) => (String(batch[0]?.[0]) === "EVAL" ? [answered] : real(batch))) as typeof redis.pipeline;
    is(`${JSON.stringify(answered)} is not known`, await take(17), "unknown");
  }
  redis.pipeline = (async () => { throw new Error("Redis request timed out"); }) as typeof redis.pipeline;
  is("nor is one that never came", await take(17), "unknown");
  redis.pipeline = real;
  is("units that are not a whole number of them", [await take(0), await take(-1), await take(1.5)], ["unknown", "unknown", "unknown"]);
  done();
}
main().catch((error) => { console.error(error); process.exit(1); });
