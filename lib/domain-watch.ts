/**
 * Looking again, every day, for the TXT record that proves a store's own domain is its creator's (#4110).
 *
 * It was looked for once, when the domain was added. A domain that then ran out and was bought by somebody else stayed
 * the store's here: its links with one-time tokens (orders, course doors, subscriptions) went on being made on that
 * domain, whose new owner could point it at a server of their own and receive them.
 *
 * The first day the record is not there, no link is made on the domain any more (liveAt is emptied, which
 * lib/request-origin.ts and every email read) and the creator is told. The store goes on opening there meanwhile, as
 * the record may have been taken out by mistake. DOMAIN_GRACE_DAYS after the creator was told, the domain becomes a
 * claim that is not proved, which serves nothing and lapses (lib/domain-proof.ts, UNPROVE). The record found again at
 * any time settles it, on the next day or at once with "Check again". A DNS that could not say changes nothing.
 */
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { noticeCreator } from "@/lib/account-notice";
import { domainHolder, domainStatus } from "@/lib/domains";
import { hasProof, unprove } from "@/lib/domain-proof";
import { type Store, noteDomain, storeRef, storesAfter } from "@/lib/store";

const DAY_MS = 86_400_000;
/** How long the creator has to add the record back, from the email that says it is gone. */
export const DOMAIN_GRACE_DAYS = 7;
/** The same, from the day it was found gone, when no email about it could be sent. */
export const DOMAIN_GRACE_UNTOLD_DAYS = 30;
/** How many domains are looked at together. */
const TOGETHER = 10;
const CURSOR_KEY = "nl:domain-watch:cursor";
const CURSOR_SECONDS = 7 * 86_400;

export type DomainWatch = "none" | "found" | "unread" | "gone" | "waiting" | "stopped" | "back";

const day = (at: number) => new Date(at).toLocaleDateString("en-US", { timeZone: "UTC", month: "long", day: "numeric", year: "numeric" });

/** One store's domain, looked at once. Throws when what it needs cannot be read or written; nothing is taken for gone on that. */
export async function watchDomain(store: Store, now = Date.now()): Promise<DomainWatch> {
  const domain = store.domain;
  if (!domain) return "none";
  const { name } = domain;
  const holder = await domainHolder(name);
  // A claim not proved ("?" and the handle), or not this store's any more: it serves nothing for it, and lapses by itself.
  if (!holder || ![store.handle, ...store.previousHandles].includes(holder)) return "none";
  const there = await hasProof(store, name);
  if (there === null) return "unread";
  if (there) {
    if (!domain.proofGoneAt) return "found";
    const status = await domainStatus(name, { ...store, domain: null });
    await noteDomain(storeRef(store), name, { proofGoneAt: undefined, proofToldAt: undefined, ...(status?.live ? { liveAt: new Date(now).toISOString() } : {}) });
    return "back";
  }
  const goneAt = Date.parse(domain.proofGoneAt ?? "") || now;
  const toldAt = Date.parse(domain.proofToldAt ?? "") || 0;
  if (toldAt ? now - toldAt >= DOMAIN_GRACE_DAYS * DAY_MS : now - goneAt >= DOMAIN_GRACE_UNTOLD_DAYS * DAY_MS) {
    // The key first: a run cut short after it finds a claim that is not proved, and leaves it to lapse.
    if (!(await unprove(name, holder))) return "waiting";
    await noteDomain(storeRef(store), name, { proofGoneAt: undefined, proofToldAt: undefined });
    await noticeCreator(store, { kind: "domain-unproved", name });
    return "stopped";
  }
  if (!domain.proofGoneAt || domain.liveAt) await noteDomain(storeRef(store), name, { proofGoneAt: new Date(goneAt).toISOString(), liveAt: "" });
  if (!toldAt && (await noticeCreator(store, { kind: "domain-proof-gone", name, until: day(now + DOMAIN_GRACE_DAYS * DAY_MS) }))) {
    await noteDomain(storeRef(store), name, { proofToldAt: new Date(now).toISOString() });
  }
  return domain.proofGoneAt ? "waiting" : "gone";
}

export type DomainWatchCounts = Record<Exclude<DomainWatch, "none">, number> & { failed: number; complete: boolean };

/** Every store's domain, until `deadline`; what is left is looked at first the next day. */
export async function watchDomains(deadline: number): Promise<DomainWatchCounts> {
  const counts: DomainWatchCounts = { found: 0, unread: 0, gone: 0, waiting: 0, stopped: 0, back: 0, failed: 0, complete: false };
  if (!isRedisConfigured()) return counts;
  const [saved] = await redisPipeline([["GET", CURSOR_KEY]]);
  let cursor = typeof saved === "string" && /^\d+$/.test(saved) ? saved : "0";
  do {
    const { stores, next } = await storesAfter(cursor);
    const withDomain = stores.filter((store) => store.domain);
    for (let i = 0; i < withDomain.length; i += TOGETHER) {
      if (Date.now() >= deadline) {
        // The page is read whole again the next day: a domain looked at twice is safe.
        await redisPipeline([["SET", CURSOR_KEY, cursor, "EX", CURSOR_SECONDS]]);
        return counts;
      }
      await Promise.all(withDomain.slice(i, i + TOGETHER).map(async (store) => {
        try {
          const came = await watchDomain(store);
          if (came !== "none") counts[came] += 1;
        } catch (error) {
          counts.failed += 1;
          console.error("a store's domain could not be looked at again", error);
        }
      }));
    }
    cursor = next;
    if (cursor !== "0" && Date.now() >= deadline) {
      await redisPipeline([["SET", CURSOR_KEY, cursor, "EX", CURSOR_SECONDS]]);
      return counts;
    }
  } while (cursor !== "0");
  await redisPipeline([["DEL", CURSOR_KEY]]);
  counts.complete = true;
  return counts;
}
