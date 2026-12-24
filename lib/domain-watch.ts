/**
 * Looking again, every day, for the TXT record that proves a store's own domain is its creator's (#4110).
 *
 * It was looked for once, when the domain was added. A domain that then ran out and was bought by somebody else stayed
 * the store's here: its links with one-time tokens (orders, course doors, subscriptions) went on being made on that
 * domain, whose new owner could point it at a server of their own and receive them.
 *
 * The first day the record is not there, no link is made on the domain any more (liveAt is emptied, which
 * lib/request-origin.ts and every email read) and the creator is told. The store goes on opening there meanwhile, as
 * the record may have been taken out by mistake. Once the day the creator was given is over (DOMAIN_GRACE_DAYS on), the
 * domain becomes a claim that is not proved, which serves nothing and lapses (lib/domain-proof.ts, UNPROVE). The record
 * found again at any time settles it, on the next day or at once with "Check again". A DNS that could not say changes
 * nothing. A store whose plan opens no domain of its own is looked at the same, with no email: its visitors already go
 * to its marktmorgen.com address, so there is nothing to tell.
 */
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { noticeCreator } from "@/lib/account-notice";
import { canUseDomain, domainHolder, domainStatus } from "@/lib/domains";
import { claimMark, claimValue, releaseMark } from "@/lib/claim-mark";
import { hasProof, unprove } from "@/lib/domain-proof";
import { type Store, noteDomain, storeRef, storesAfter } from "@/lib/store";

const DAY_MS = 86_400_000;
/** How long the creator has to add the record back, from the email that says it is gone. */
export const DOMAIN_GRACE_DAYS = 7;
/** The same, from the day it was found gone, when no email about it could be sent. */
export const DOMAIN_GRACE_UNTOLD_DAYS = 30;
/** How long, from the day it was found gone, the email that the store stopped opening there is tried again. */
export const DOMAIN_STOP_TOLD_DAYS = 60;
/** How many domains are looked at together. */
const TOGETHER = 10;
const CURSOR_KEY = "nl:domain-watch:cursor";
const CURSOR_SECONDS = 7 * 86_400;
/** One walk at a time: two together would each write to the same creators. It lapses with the longest the job may run. */
const RUN_KEY = "nl:domain-watch:run";
const RUN_SECONDS = 300;

export type DomainWatch = "none" | "found" | "unread" | "gone" | "waiting" | "stopped" | "back";

/** The first moment after the UTC day `at` falls in: a date given to the creator is theirs whole. */
const dayAfter = (at: number) => (Math.floor(at / DAY_MS) + 1) * DAY_MS;
const day = (at: number) => new Date(at).toLocaleDateString("en-US", { timeZone: "UTC", month: "long", day: "numeric", year: "numeric" });

/**
 * The domain stopped being the store's, and its creator is told; the dates go only once that was sent, so a run cut
 * short or an email refused is made up for on the next days.
 */
async function sayStopped(store: Store, name: string, goneAt: number, now: number): Promise<void> {
  const owed = canUseDomain(store) && now - goneAt < DOMAIN_STOP_TOLD_DAYS * DAY_MS;
  if (owed && !(await noticeCreator(store, { kind: "domain-unproved", name }))) return;
  await noteDomain(storeRef(store), name, { proofGoneAt: undefined, proofToldAt: undefined });
}

/** One store's domain, looked at once. Throws when what it needs cannot be read or written; nothing is taken for gone on that. */
export async function watchDomain(store: Store, now = Date.now()): Promise<DomainWatch> {
  const domain = store.domain;
  if (!domain) return "none";
  const { name } = domain;
  const holder = await domainHolder(name);
  const goneAt = Date.parse(domain.proofGoneAt ?? "") || now;
  // A claim not proved ("?" and the handle), or not this store's any more: it serves nothing for it, and lapses by
  // itself. With the dates still there, its creator was not told yet.
  if (!holder || ![store.handle, ...store.previousHandles].includes(holder)) {
    if (domain.proofGoneAt) await sayStopped(store, name, goneAt, now);
    return "none";
  }
  const there = await hasProof(store, name);
  if (there === null) return "unread";
  if (there) {
    if (!domain.proofGoneAt) return "found";
    // Whether it opens the store again is Vercel's to say, and links go back on it with that: without an answer the dates
    // stay, so the next day asks again. The dates gone, nothing would.
    const status = await domainStatus(name, { ...store, domain: null });
    if (!status) return "unread";
    await noteDomain(storeRef(store), name, { proofGoneAt: undefined, proofToldAt: undefined, ...(status.live ? { liveAt: new Date(now).toISOString() } : {}) });
    return "back";
  }
  const toldAt = Date.parse(domain.proofToldAt ?? "") || 0;
  if (now >= (toldAt ? dayAfter(toldAt + DOMAIN_GRACE_DAYS * DAY_MS) : goneAt + DOMAIN_GRACE_UNTOLD_DAYS * DAY_MS)) {
    // The key first: a run cut short after it finds a claim that is not proved, and tells the creator then.
    if (!(await unprove(name, holder))) return "waiting";
    await sayStopped(store, name, goneAt, now);
    return "stopped";
  }
  if (!domain.proofGoneAt || domain.liveAt) await noteDomain(storeRef(store), name, { proofGoneAt: new Date(goneAt).toISOString(), liveAt: "" });
  // Sent first and written down after: if the writing fails, it is sent again with a later day, which takes nothing from
  // the creator. The other way around, a run cut short would count the days of an email nobody got.
  if (!toldAt && canUseDomain(store) && (await noticeCreator(store, { kind: "domain-proof-gone", name, until: day(now + DOMAIN_GRACE_DAYS * DAY_MS) }))) {
    await noteDomain(storeRef(store), name, { proofToldAt: new Date(now).toISOString() });
  }
  return domain.proofGoneAt ? "waiting" : "gone";
}

export type DomainWatchCounts = Record<Exclude<DomainWatch, "none">, number> & { failed: number; complete: boolean; busy?: true };

/** Where a run stopped: Redis's cursor of the page in hand, and the last store looked at in it, if any (its stats id). */
const PLACE = /^(\d+)(?:\|([\w-]{1,80}))?$/;

const NONE_YET: DomainWatchCounts = { found: 0, unread: 0, gone: 0, waiting: 0, stopped: 0, back: 0, failed: 0, complete: false };

/** Every store's domain, until `deadline`; what is left is looked at first the next day. One run at a time ("busy"). */
export async function watchDomains(deadline: number): Promise<DomainWatchCounts> {
  if (!isRedisConfigured()) return { ...NONE_YET };
  const run = claimValue();
  const got = await claimMark(RUN_KEY, RUN_SECONDS, run);
  if (got === "taken") return { ...NONE_YET, busy: true };
  if (got !== "ours") return { ...NONE_YET, failed: 1 };
  try {
    return await walkDomains(deadline);
  } finally {
    await releaseMark(RUN_KEY, run);
  }
}

async function walkDomains(deadline: number): Promise<DomainWatchCounts> {
  const counts: DomainWatchCounts = { ...NONE_YET };
  const [saved] = await redisPipeline([["GET", CURSOR_KEY]]);
  const place = typeof saved === "string" ? PLACE.exec(saved) : null;
  let cursor = place?.[1] ?? "0";
  let last = place?.[2] ?? "";
  do {
    const { stores, next } = await storesAfter(cursor);
    const withDomain = stores.filter((store) => store.domain);
    // After the last one looked at; a page it is no longer in is looked at whole, and a domain looked at twice is safe.
    for (let i = last ? withDomain.findIndex((store) => store.statsId === last) + 1 : 0; i < withDomain.length; i += TOGETHER) {
      if (Date.now() >= deadline) {
        const before = withDomain[i - 1]?.statsId;
        await redisPipeline([["SET", CURSOR_KEY, before ? `${cursor}|${before}` : cursor, "EX", CURSOR_SECONDS]]);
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
    last = "";
    if (cursor !== "0" && Date.now() >= deadline) {
      await redisPipeline([["SET", CURSOR_KEY, cursor, "EX", CURSOR_SECONDS]]);
      return counts;
    }
  } while (cursor !== "0");
  await redisPipeline([["DEL", CURSOR_KEY]]);
  counts.complete = true;
  return counts;
}
