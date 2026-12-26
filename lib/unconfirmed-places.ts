/**
 * Places on a list nobody confirmed (a waitlist, lib/waitlist.ts; a sold-out product's back-in-stock list,
 * lib/stock-alerts.ts). A place takes a line of the list, and its room, from the moment an address is typed, and
 * counts only once the button in the email is pressed. The button's link ends after CONFIRM_SECONDS, but the place
 * stayed for as long as the list: a full list turned people away while part of it was addresses nobody can confirm
 * any more. So a list that is full lets a few of those go first.
 */
import { redisPipeline } from "@/lib/redis";
import { HDEL_IF_EQUAL, repliesFor, stringList } from "@/lib/redis-reply";
import { type DataStore, giveData } from "@/lib/store-data";
import { CONFIRM_SECONDS } from "@/lib/waitlist-rules";

/** Places of a full list read for one new address, chosen by the database at random, and the most let go for it. */
export const PLACES_READ = 100;
export const PLACES_FREED = 2;

/** One place as it is kept: when it was asked for last, whether it is confirmed, what it gives back, and its links. */
export type KeptPlace = { at: number; ok: number; bytes: number; links: string[] };

/**
 * Lets go of up to PLACES_FREED places of the full list at `key` whose link to confirm ended, each only while it is
 * still as it was read, so one asked for again or confirmed meanwhile stays. Answers how many went. A reply that cannot
 * be read lets nobody in: 0.
 */
export async function freeUnconfirmed(store: DataStore, key: string, slot: string, place: (email: string, raw: string) => KeptPlace | null, now = Date.now()): Promise<number> {
  const flat = stringList(repliesFor(await redisPipeline([["HRANDFIELD", key, PLACES_READ, "WITHVALUES"]]), 1)?.[0]);
  if (!flat || flat.length % 2 !== 0) return 0;
  const ended: { email: string; raw: string; kept: KeptPlace }[] = [];
  for (let i = 0; i < flat.length && ended.length < PLACES_FREED; i += 2) {
    const kept = place(flat[i], flat[i + 1]);
    if (kept && !kept.ok && kept.at + CONFIRM_SECONDS <= now / 1000) ended.push({ email: flat[i], raw: flat[i + 1], kept });
  }
  if (!ended.length) return 0;
  const replies = repliesFor(await redisPipeline(ended.map(({ email, raw }) => ["EVAL", HDEL_IF_EQUAL, 1, key, email, raw])), ended.length);
  const gone = ended.filter((_, i) => replies?.[i] === 1);
  if (!gone.length) return 0;
  // Best effort: a link left leads nowhere and ends on its own, and room not given back only errs fuller.
  await redisPipeline([["DEL", ...gone.flatMap(({ kept }) => kept.links)]]).catch((error: unknown) => console.error("the links of places let go could not be deleted; they expire on their own", error));
  await giveData(store, [{ slot, bytes: gone.reduce((sum, { kept }) => sum + kept.bytes, 0) }], now);
  return gone.length;
}
