/**
 * "Where did you hear about us?" (added 11 October 2026): one question on the
 * page a buyer lands on after paying, answered with a tap or not at all.
 *
 * What it is for. Every count in the studio sees a click: a link, a site, an
 * app. None of them sees a friend who said "you should buy this", a voice
 * note, a podcast, a group chat — what marketers call dark social, and for a
 * creator often the biggest channel there is. The only way to know is to ask
 * the buyer, which is what Hotjar's and PostHog's surveys are bought for. So
 * the store asks, once, after the money has been paid and nothing depends on
 * the answer.
 *
 * What is kept: a count of each answer, and the money of the sales it was
 * given for, on the day's record of the store's numbers — not the buyer, not
 * the order, not the time. The order is looked up once, to check it is a
 * paid order of this store, and marked answered so it is counted once.
 *
 * A creator who would rather not ask switches it off; it is on otherwise,
 * because it costs the buyer one tap they can skip.
 *
 *   nl:heard:off              set of the ids of stores that do not ask (their addresses, before)
 *   nl:heard:done:<session>   an order whose answer was counted (30 days)
 *   day record h:<answer>     answers; hc:<answer> the money of their sales
 */
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { UnknownReplyError, countOf, countWithin, repliesFor } from "@/lib/redis-reply";
import { claimMark, claimValue, releaseMark } from "@/lib/claim-mark";
import { onAccount } from "@/lib/stripe-account";
import { type Store, saleHandles } from "@/lib/store";
import { countHeard, saleChannel } from "@/lib/stats";
import { isHeardAnswer } from "@/lib/heard-rules";

const OFF = "nl:heard:off";
const doneKey = (session: string) => `nl:heard:done:${session}`;
const SESSION = /^cs_(test|live)_[A-Za-z0-9]{10,200}$/;
/** An order is asked about on the page the buyer lands on; a month later it is not answered. */
const ANSWER_WITHIN_SECONDS = 30 * 86400;

/**
 * Whether the store does not ask: true when its creator switched it off, and
 * also when the answer is in any other shape than 0 or 1 (CX-123 rule 24, as
 * weeklyOff in lib/stats-report.ts): an unknown answer is never "not off", so
 * the buyer is not asked this time, and it is said in the log.
 */
export async function heardOff(store: AskStore): Promise<boolean> {
  if (!isRedisConfigured()) return true;
  const off = await readHeardOff(store);
  if (off !== "unknown") return off;
  console.error("heard-off: whether the store asks where buyers heard about it is unknown; not asked this time");
  return true;
}

type AskStore = Pick<Store, "sid" | "handle" | "previousHandles">;
/** The names a mark was kept under before it was the store's own id: every address the store has or had. */
const oldNames = (store: AskStore) => new Set([store.handle, ...store.previousHandles]);

/**
 * The mark read exactly: true or false only on answers of 1 or 0, "unknown" on any other shape. It is kept under the
 * store's own id, so the choice goes along when the store changes its address; one kept from before under the
 * address the store has now is read with it, until the creator next changes it. One under an address it had is an older
 * choice, and is not read (lib/release-address.ts).
 */
async function readHeardOff(store: AskStore): Promise<boolean | "unknown"> {
  const names = [...new Set([store.sid || store.handle, store.handle])];
  const reply = repliesFor(await redisPipeline([["SMISMEMBER", OFF, ...names]]), 1)?.[0];
  const members = Array.isArray(reply) && reply.length === names.length ? reply.map(countOf) : null;
  if (!members || members.some((member) => member !== 0 && member !== 1)) return "unknown";
  return members.includes(1);
}

export async function setHeardOff(store: AskStore, off: boolean): Promise<void> {
  if (!isRedisConfigured()) return;
  const name = store.sid || store.handle;
  await redisPipeline([off ? ["SADD", OFF, name] : ["SREM", OFF, ...new Set([name, ...oldNames(store)])]]);
}

/** Before a store leaves its address: a mark still kept under it goes to the store's own id. */
export async function carryHeardOff(store: Pick<Store, "sid">, handle: string): Promise<void> {
  if (!isRedisConfigured() || !store.sid) return;
  const kept = countOf(repliesFor(await redisPipeline([["SISMEMBER", OFF, handle]]), 1)?.[0]);
  if (kept !== 0 && kept !== 1) throw new UnknownReplyError("whether the store asks where buyers heard about it");
  if (kept === 1) await redisPipeline([["SADD", OFF, store.sid], ["SREM", OFF, handle]]); // An error in either throws.
}

/** Takes out a mark still kept under an address this store holds and is not at. Throws when that is not confirmed. */
export async function dropHeardOff(handle: string): Promise<void> {
  if (!isRedisConfigured()) return;
  const command = ["SREM", OFF, handle];
  if (countWithin(repliesFor(await redisPipeline([command]), 1)?.[0], command) === null) throw new UnknownReplyError("a mark from before under an address");
}

export type HeardResult = "counted" | "already" | "invalid" | "off" | "unavailable";

/**
 * Counts one buyer's answer, for an order of this store that was paid in the
 * last 30 days and has not been answered for yet.
 */
export async function recordHeard(store: Store, sessionId: unknown, answer: unknown, now = Date.now()): Promise<HeardResult> {
  if (!isHeardAnswer(answer) || typeof sessionId !== "string" || !SESSION.test(sessionId)) return "invalid";
  if (!store.stripeAccountId || !store.statsId || !isRedisConfigured()) return "unavailable";
  // A mark that cannot be read is not "off" (Claude 6 on #3115): nothing is counted now and the reply says so.
  const off = await readHeardOff(store);
  if (off === "unknown") {
    console.error("heard-off: whether the store asks where buyers heard about it is unknown; the answer is not counted now");
    return "unavailable";
  }
  if (off) return "off";
  let session: Record<string, unknown>;
  try {
    session = (await onAccount("GET", store.stripeAccountId, `/checkout/sessions/${encodeURIComponent(sessionId)}`)) as Record<string, unknown>;
  } catch {
    return "invalid";
  }
  const meta = (session.metadata ?? {}) as Record<string, string>;
  const created = typeof session.created === "number" ? session.created : 0;
  const paid = session.status === "complete" && (session.payment_status === "paid" || session.payment_status === "no_payment_required");
  if (!paid || !saleHandles(store).has(meta.store ?? "") || created < now / 1000 - ANSWER_WITHIN_SECONDS) return "invalid";
  // Read exactly (CX-123 rule 24): counted only on a mark that is ours; one that cannot be read is not counted now.
  const mine = claimValue();
  const claimed = await claimMark(doneKey(sessionId), ANSWER_WITHIN_SECONDS, mine);
  if (claimed === "taken") return "already";
  if (claimed === "unknown") {
    // A mark this run may have written is let go only while it holds this run's value, so the next try counts it
    // (Claude 3 on #2723); another's is never touched.
    await releaseMark(doneKey(sessionId), mine);
    return "unavailable";
  }
  const currency = typeof session.currency === "string" ? session.currency.toLowerCase() : "";
  const cents = currency === store.currency && typeof session.amount_total === "number" ? session.amount_total : 0;
  // With no channel on the sale, the answer is the only trace of where it came from (lib/attribution-rules.ts).
  await countHeard(store.statsId, answer, cents, now, !saleChannel(meta).source);
  return "counted";
}
