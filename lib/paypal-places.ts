/**
 * The places in a store's monthly orders held by PayPal orders nobody has paid yet (#3970).
 *
 * Opening a PayPal order takes one place (lib/order-admission.ts), and a PayPal order never closes by itself while its
 * place is held: left unpaid, each kept its place for 25 hours, so orders opened and abandoned could pause every sale of
 * a small plan. PayPal takes a payment only when this site asks it to (captureOrder, lib/paypal-sales.ts), so letting go
 * of our own record of an order is enough to close it: a buyer who comes back later is told that nothing was charged.
 *
 *   nl:ppsell:places:<statsId>   order -> when it was admitted, in unix seconds; the list is gone two days after the store's last PayPal order
 *
 *   nl:ppsell:shut:<order>       an order let go of, for as long as its buyer could still come back; three days
 *
 * An entry is what gives its place back, and whoever takes it out does, so a place is given back once.
 */
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { UnknownReplyError, repliesFor, stringList } from "@/lib/redis-reply";

const HOUR = 3_600;
const KEPT_SECONDS = 2 * 86_400;
const placesKey = (statsId: string) => `nl:ppsell:places:${statsId}`;
// lib/paypal-sales.ts writes these: the order as opened, the orders PayPal may hold a payment for, and one paid.
const openedKey = (order: string) => `nl:ppsell:o:${order}`;
const pendingKey = (statsId: string) => `nl:ppsell:pending:${statsId}`;
const paidKey = (order: string) => `nl:ppsell:paid:${order}`;
const shutKey = (order: string) => `nl:ppsell:shut:${order}`;
const SHUT_SECONDS = 3 * 86_400;

/** An admission's time as the list keeps it: `now`, or the last second of the hour it was admitted in when that has passed since. */
const admittedAt = (hour: number, now: number) => Math.min(now, hour * HOUR + HOUR - 1);
const hourOfScore = (score: unknown): number => {
  if (typeof score !== "string" || !/^\d{1,12}$/.test(score)) throw new UnknownReplyError("when a PayPal order was admitted");
  return Math.floor(Number(score) / HOUR);
};

/** The commands that write down that `order` holds a place taken in `hour`, and drop those of days ago; run in the step that keeps the order itself. */
export const notePlace = (statsId: string, order: string, hour: number, now: number): (string | number)[][] => [
  ["ZADD", placesKey(statsId), admittedAt(hour, now), order],
  ["ZREMRANGEBYSCORE", placesKey(statsId), "-inf", now - KEPT_SECONDS],
  ["EXPIRE", placesKey(statsId), KEPT_SECONDS],
];

/**
 * KEYS[1] the store's places, KEYS[2] the order's record, KEYS[3] the orders PayPal may hold a payment for, KEYS[4] the
 * record of its payment, KEYS[5] the mark of an order let go of; ARGV: the order, and the seconds that mark is kept.
 * Lets go of an unpaid order: its record and its place go together, and the answer is when it was admitted. 0 when it
 * holds no place here, when it is paid, or when PayPal may hold its payment: every payment is asked for only once the
 * order is among KEYS[3] and its record is still there (watchFirst, lib/paypal-sales.ts), and one PayPal refused for
 * certain has left them. So a buyer coming back at this moment either keeps the order or finds it gone, uncharged.
 */
export const LET_GO = `-- marktmorgen:paypal-let-go:v1
if redis.call('ZSCORE', KEYS[3], ARGV[1]) or redis.call('EXISTS', KEYS[4]) == 1 then return 0 end
local at = redis.call('ZSCORE', KEYS[1], ARGV[1])
if not at then return 0 end
redis.call('DEL', KEYS[2])
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('SET', KEYS[5], '1', 'EX', ARGV[2])
return at`;

/** Lets go of these orders, and answers the hours of the places given back. Throws on an answer that does not read. */
async function letGo(statsId: string, orders: string[]): Promise<number[]> {
  if (!orders.length) return [];
  const replies = repliesFor(await redisPipeline(orders.map((order) => ["EVAL", LET_GO, 5, placesKey(statsId), openedKey(order), pendingKey(statsId), paidKey(order), shutKey(order), order, SHUT_SECONDS])), orders.length);
  if (!replies) throw new UnknownReplyError("letting go of PayPal orders");
  return replies.filter((at) => at !== 0).map(hourOfScore);
}

/** Lets go of one order this site could not hand to its buyer. The hour of its place, or null when none was written down. */
export async function letGoOrder(statsId: string, order: string): Promise<number | null> {
  const [hour] = await letGo(statsId, [order]);
  return hour ?? null;
}

/**
 * Lets go of the orders admitted by `before` (unix seconds) that nobody came back from PayPal for, the oldest first, at
 * most `most`; answers the hours of their places. One PayPal may hold a payment for, or paid, is left alone. Three reads
 * and a script an order. An hour out of the window is not among them (`since`, unix seconds): its place is free already.
 */
export async function letGoAbandoned(statsId: string, since: number, before: number, most: number): Promise<number[]> {
  const [listed] = repliesFor(await redisPipeline([["ZRANGEBYSCORE", placesKey(statsId), since, before, "LIMIT", 0, 5 * most]]), 1) ?? [];
  const orders = stringList(listed);
  if (!orders) throw new UnknownReplyError("a store's unpaid PayPal orders");
  if (!orders.length) return [];
  const [pending, paid] = repliesFor(await redisPipeline([["ZMSCORE", pendingKey(statsId), ...orders], ["MGET", ...orders.map(paidKey)]]), 2) ?? [];
  if (![pending, paid].every((list) => Array.isArray(list) && list.length === orders.length)) throw new UnknownReplyError("a store's unpaid PayPal orders");
  return letGo(statsId, orders.filter((_, i) => (pending as unknown[])[i] === null && (paid as unknown[])[i] === null).slice(0, most));
}

/** Whether an order without a record was let go of here: then PayPal holds no payment for it, so nothing was charged. */
export async function wasLetGo(order: string): Promise<boolean> {
  const read = repliesFor(await redisPipeline([["GET", shutKey(order)]]), 1);
  if (!read || (read[0] !== null && read[0] !== "1")) throw new UnknownReplyError("whether a PayPal order was let go of");
  return read[0] === "1";
}

/** Takes a paid order's place out of the list: the hour to give back, or null when it holds none (any more). */
export async function takePlace(statsId: string, order: string): Promise<number | null> {
  if (!isRedisConfigured()) return null;
  const read = repliesFor(await redisPipeline([["ZSCORE", placesKey(statsId), order], ["ZREM", placesKey(statsId), order]]), 2);
  if (!read || (read[1] !== 0 && read[1] !== 1)) throw new UnknownReplyError("a paid PayPal order's place");
  return read[1] === 1 ? hourOfScore(read[0]) : null;
}
