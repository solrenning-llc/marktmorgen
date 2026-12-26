/**
 * A store on the creator's own domain: shop.theirname.com instead of
 * marktmorgen.com/@theirname. Part of Pro.
 *
 * The domain is added to this site's project at Vercel, which checks the
 * creator's DNS and issues the certificate; this file asks Vercel what it sees
 * and turns that into the one or two records the creator has to add, in
 * words. Nothing here touches the creator's DNS: they add the records at
 * whoever sells them the domain, and we look again when they say they have.
 *
 *   nl:domain:<name>   the store handle a domain serves (read by proxy.ts);
 *                      "?<handle>" while the creator has not yet proved
 *                      the domain is theirs, which serves nothing and lapses
 *                      after three days (lib/domain-proof.ts);
 *                      ".<random>" for the moment a closed store's domain
 *                      is taken off Vercel (takeLeftDomainsOff), nobody's
 *   nl:domain:left     the domains closed stores left at Vercel, each with
 *                      when it was last tried, until it is taken off there
 *
 * The marktmorgen.com address keeps working either way, so a link already
 * printed somewhere never breaks because a domain was added or removed.
 */
import { createHash } from "node:crypto";
import { DOMAINS_TIMEOUT_MS, timed } from "@/lib/fetch-timeout";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { claimMark, claimValue, releaseMark } from "@/lib/claim-mark";
import { type Held, RELEASE } from "@/lib/redis-lock";
import { UnknownReplyError, countOf, repliesFor, stringList } from "@/lib/redis-reply";
import { canUse } from "@/lib/plan";
import { SITE_URL } from "@/lib/site-url";
import type { Store } from "@/lib/store";

// Local tests may point this at a mock on 127.0.0.1; nothing else is accepted.
const API = /^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.VERCEL_API_BASE ?? "")
  ? `${process.env.VERCEL_API_BASE}`
  : "https://api.vercel.com";

// The project's id when the host gives it (VERCEL_PROJECT_ID, a system
// variable), because an id survives a rename and a name does not: the project
// was renamed from nimbus-labs to marktmorgen on 12 Oct 2026, and every call
// by the old name has answered "not found" since.
function vercelProject(): string {
  return process.env.VERCEL_DOMAINS_PROJECT?.trim() || process.env.VERCEL_PROJECT_ID?.trim() || "marktmorgen";
}
const TEAM = process.env.VERCEL_DOMAINS_TEAM?.trim() || "viniciussucupira";

function token(): string | null {
  const value = process.env.VERCEL_API_TOKEN?.trim();
  return value ? value : null;
}

/** Whether this deployment can add domains at all. */
export function isDomainsConfigured(): boolean {
  return token() !== null && isRedisConfigured();
}

/** Whether this store may use its own domain right now. */
export function canUseDomain(store: Pick<Store, "subscriptionActive" | "tier">): boolean {
  return canUse(store, "domain");
}

export const MAX_DOMAIN_LENGTH = 253;
const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const DOMAIN_PATTERN = new RegExp(`^(?:${LABEL}\\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$`);
const PLATFORM = new URL(SITE_URL).hostname;

/** Names that can never be a creator's: ours, the host's, and nothing local. */
function forbidden(name: string): boolean {
  return (
    name === PLATFORM ||
    name.endsWith(`.${PLATFORM}`) ||
    name.endsWith(".vercel.app") ||
    name === "vercel.app" ||
    name.endsWith(".vercel.com") ||
    name === "vercel.com" ||
    name.endsWith(".localhost") ||
    name.endsWith(".local") ||
    name.endsWith(".internal") ||
    name.endsWith(".test") ||
    name.endsWith(".example")
  );
}

/**
 * The domain as typed, reduced to a bare host name: no scheme, no path, no
 * port, lower case. Null when what is left is not one.
 */
export function cleanDomain(raw: string): string | null {
  let value = raw.trim().toLowerCase();
  value = value.replace(/^[a-z]+:\/\//, "").replace(/[/?#].*$/, "").replace(/:\d+$/, "").replace(/\.$/, "");
  if (!value || value.length > MAX_DOMAIN_LENGTH) return null;
  if (!DOMAIN_PATTERN.test(value)) return null;
  if (/^\d+(\.\d+){3}$/.test(value)) return null;
  if (forbidden(value)) return null;
  return value;
}

export const domainKey = (name: string) => `nl:domain:${name}`;

/** How long a domain may stay claimed without being proved. */
export const UNPROVED_SECONDS = 3 * 24 * 60 * 60;

/** A claim not proved yet: kept apart from a proved one by its first character. */
export const UNPROVED = "?";

/** What the domain's key begins with while it is being taken off Vercel (takeLeftDomainsOff): no handle has a point. */
export const LEAVING = ".";

/**
 * The TXT record that proves a domain is this store's: its value is made
 * from the store's own id, so a record one creator adds for their store
 * proves nothing for anyone else's.
 */
export function proofRecord(store: Pick<Store, "sid">, name: string): { host: string; value: string } {
  const digest = createHash("sha256").update(`nimbus-domain-proof:${store.sid}:${name}`).digest("hex").slice(0, 32);
  return { host: `_marktmorgen.${name}`, value: `marktmorgen-verify=${digest}` };
}

/** Which store a domain serves. For the proxy; cached for a minute per instance. */
const cache = new Map<string, { handle: string | null; at: number }>();
export async function handleForDomain(name: string): Promise<string | null> {
  const hit = cache.get(name);
  if (hit && Date.now() - hit.at < 60_000) return hit.handle;
  if (!isRedisConfigured()) return null;
  const [raw] = await redisPipeline([["GET", domainKey(name)]]);
  // A domain nobody has proved is theirs serves nothing.
  const handle = typeof raw === "string" && raw && !raw.startsWith(UNPROVED) && !raw.startsWith(LEAVING) ? raw : null;
  cache.set(name, { handle, at: Date.now() });
  if (cache.size > 5_000) cache.clear();
  return handle;
}

/**
 * Points the domain at the store's new address after a rename, when it
 * still points at its old one; one not proved stays not proved. True when it
 * is known to follow (or had nothing to follow); false when that is not known
 * (Claude 4 on #2859, 6728179008: the read and the swap's reply are read
 * exactly, CX-123 rule 24), so the creator is told, and Check again
 * (proveDomain) moves it from the old address.
 */
export async function pointDomain(name: string, from: string[], handle: string): Promise<boolean> {
  try {
    const raw = await domainHolder(name);
    const holder = raw === null ? "" : raw.replace(/^\?/, "");
    if (raw === null || !holder || !from.includes(holder)) return true;
    const value = raw.startsWith(UNPROVED) ? `${UNPROVED}${handle}` : handle;
    // Written only if nobody changed it since it was read; 0 (changed meanwhile) is not known to follow either.
    const replies = repliesFor(await redisPipeline([["EVAL", SWAP_KEEPING_TTL, 1, domainKey(name), raw, value]]), 1);
    return replies !== null && replies[0] === 1;
  } catch {
    return false;
  } finally {
    cache.delete(name);
  }
}

/** Sets the key only while it still holds the value read, keeping its time to live. */
const SWAP_KEEPING_TTL = [
  'if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end',
  'redis.call("SET", KEYS[1], ARGV[2], "KEEPTTL")',
  "return 1",
].join("\n");

/**
 * What the domain's key holds, read exactly (CX-123 rule 24): the value, or null when nobody holds it. A reply in any
 * other shape throws UnknownReplyError, so nothing that depends on who holds a domain (asking Vercel to drop it,
 * deleting its key, telling the creator it is taken) is done on a guess.
 */
export async function domainHolder(name: string): Promise<string | null> {
  const replies = repliesFor(await redisPipeline([["GET", domainKey(name)]]), 1);
  const raw = replies?.[0];
  if (!replies || (raw !== null && typeof raw !== "string")) throw new UnknownReplyError("who holds a domain");
  return raw;
}

/**
 * Whether the domain is proved to be the store's: always for one connected before proofs were asked for. Throws
 * UnknownReplyError when that cannot be read, never "not proved".
 */
export async function domainProved(name: string): Promise<boolean> {
  const raw = await domainHolder(name);
  return typeof raw === "string" && raw !== "" && !raw.startsWith(UNPROVED) && !raw.startsWith(LEAVING);
}

/**
 * Deletes the domain's key only while it still holds `value` (one script, lib/redis-lock.ts RELEASE): true when that
 * is known to be done or the key holds something else now (not ours to delete), false when the answer is not known.
 */
async function letGoOf(name: string, value: string): Promise<boolean> {
  try {
    const replies = repliesFor(await redisPipeline([["EVAL", RELEASE, 1, domainKey(name), value]]), 1);
    return replies !== null && (replies[0] === 0 || replies[0] === 1);
  } catch {
    return false;
  }
}

/**
 * A closing store's domain let go of (#4109), only while the walk still holds the store's lock and the domain is still
 * under one of its addresses, proved or not: another store may have proved it since. Its own, or nobody's by now (a claim
 * that lapsed), is still on the project at Vercel: its name is listed in the same step for the job that takes it off
 * there (takeLeftDomainsOff, #6059). 1 done or not its own, 0 the lock is not the walk's any more and nothing is
 * changed. Billed 1 + 4.
 */
const DROP_DOMAIN_IF_HELD = `-- marktmorgen:closing-domain-drop:v2
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
local holder = redis.call("GET", KEYS[2])
local own = not holder
for i = 3, #ARGV do
  if holder == ARGV[i] or holder == "?" .. ARGV[i] then own = true end
end
if not own then return 1 end
redis.call("ZADD", KEYS[3], 0, ARGV[2])
if holder then redis.call("DEL", KEYS[2]) end
return 1`;

/** The domains closed stores left at Vercel, by when each was last tried (seconds; 0 not yet). */
const LEFT_KEY = "nl:domain:left";

/** Lets a closing store's domain go: false when the walk's lock ran out first. Throws when the answer is not known. */
export async function dropClosingDomain(held: Held, name: string, handles: string[]): Promise<boolean> {
  const reply = repliesFor(await redisPipeline([["EVAL", DROP_DOMAIN_IF_HELD, 3, held.key, domainKey(name), LEFT_KEY, held.token, name, ...handles]]), 1)?.[0];
  if (reply !== 0 && reply !== 1) throw new UnknownReplyError("a closing store's domain let go of");
  cache.delete(name);
  return reply === 1;
}

type VercelAnswer = { status: number; body: Record<string, unknown> };

async function vercel(method: string, path: string, body?: unknown): Promise<VercelAnswer> {
  const key = token();
  if (!key) return { status: 503, body: {} };
  const separator = path.includes("?") ? "&" : "?";
  const url = `${API}${path}${separator}slug=${encodeURIComponent(TEAM)}`;
  try {
    // Given up after DOMAINS_TIMEOUT_MS (lib/fetch-timeout.ts), answered as "did not answer".
    return await timed(DOMAINS_TIMEOUT_MS, async (signal) => {
      const response = await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        cache: "no-store",
        signal,
      });
      const parsed = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      return { status: response.status, body: parsed };
    });
  } catch (error) {
    console.error("the domain service did not answer", error);
    return { status: 502, body: {} };
  }
}

/** One record the creator adds at their domain provider, in the words providers use. */
export type DnsRecord = { type: "A" | "CNAME" | "TXT"; name: string; value: string; why: string };

export type DomainStatus = {
  name: string;
  /** Vercel sees the records and has the certificate: the domain serves the store. */
  live: boolean;
  records: DnsRecord[];
};

/** The part of a domain in front of its apex, as a DNS panel wants it: "@" for the apex itself. */
function hostPart(name: string, apex: string): string {
  if (name === apex) return "@";
  return name.slice(0, name.length - apex.length - 1);
}

/**
 * What Vercel sees for a domain, and what is still missing; null when it
 * could not be told. Read as strictly as the checkup (CX-123 rule 24): the
 * studio's check takes a live domain off when this says it is not live, so
 * an answer that did not come, or came without Vercel's verdicts, is never
 * read as records that are wrong.
 */
export async function domainStatus(name: string, store: Pick<Store, "sid" | "handle" | "previousHandles">): Promise<DomainStatus | null> {
  // "Gone" and not known are the same null here, so the checkup's second request is not made (review of Codex P).
  const read = await readDomain(name, store, false);
  return read === "gone" ? null : read;
}

/**
 * The same, read strictly for the studio's checkup (491 [PP2]): "gone" when
 * Vercel says the domain is not on the project any more (a problem to tell
 * the creator, not a failure to read), and null whenever either answer did
 * not come, so a missing answer is never taken for records that are wrong.
 */
export async function domainCheckup(name: string, store: Pick<Store, "sid" | "handle" | "previousHandles">): Promise<DomainStatus | "gone" | null> {
  return readDomain(name, store, true);
}

async function readDomain(name: string, store: Pick<Store, "sid" | "handle" | "previousHandles">, tellGone: boolean): Promise<DomainStatus | "gone" | null> {
  const project = await vercel("GET", `/v9/projects/${vercelProject()}/domains/${name}`);
  if (project.status === 404) {
    if (!tellGone) return null;
    // "Not found" is also every answer while the project's own name is wrong (see vercelProject):
    // the domain is gone only when the project itself is there.
    const own = await vercel("GET", `/v9/projects/${vercelProject()}`);
    return own.status === 200 ? "gone" : null;
  }
  if (project.status !== 200) return null;
  // Not known whether it is proved: not known whether it is live (the studio's check would take a live domain off).
  // Proved for this store only: another store's proof on the key is not this store's (LOW on #4248), so a store that
  // only claimed a domain someone else proved is never told it is set up.
  const holder = await domainHolder(name).catch(() => undefined);
  if (holder === undefined) return null;
  const proved = typeof holder === "string" && holder !== "" && !holder.startsWith(UNPROVED) && [store.handle, ...(store.previousHandles ?? [])].includes(holder);
  if (proved === null) return null;
  const config = await vercel("GET", `/v6/domains/${name}/config?projectIdOrName=${vercelProject()}`);
  // An answer whose verdicts are not there is not read as records that are wrong.
  if (config.status !== 200 || typeof config.body.misconfigured !== "boolean" || typeof project.body.verified !== "boolean") return null;
  const apex = typeof project.body.apexName === "string" ? project.body.apexName : name;
  const verified = project.body.verified === true;
  const misconfigured = config.status !== 200 || config.body.misconfigured !== false;

  const records: DnsRecord[] = [];
  if (name === apex) {
    const list = Array.isArray(config.body.recommendedIPv4) ? (config.body.recommendedIPv4 as { rank: number; value: string[] }[]) : [];
    const best = [...list].sort((a, b) => a.rank - b.rank)[0];
    const ip = best && Array.isArray(best.value) && typeof best.value[0] === "string" ? best.value[0] : "76.76.21.21";
    records.push({ type: "A", name: "@", value: ip, why: "Points your domain to your store." });
  } else {
    const list = Array.isArray(config.body.recommendedCNAME) ? (config.body.recommendedCNAME as { rank: number; value: string }[]) : [];
    const best = [...list].sort((a, b) => a.rank - b.rank)[0];
    const target = best && typeof best.value === "string" ? best.value.replace(/\.$/, "") : "cname.vercel-dns.com";
    records.push({ type: "CNAME", name: hostPart(name, apex), value: target, why: "Points this address to your store." });
  }
  if (!verified && Array.isArray(project.body.verification)) {
    for (const item of project.body.verification as { type?: string; domain?: string; value?: string }[]) {
      if (item.type === "TXT" && typeof item.domain === "string" && typeof item.value === "string") {
        records.push({
          type: "TXT",
          name: hostPart(item.domain, apex),
          value: item.value,
          why: "Proves the domain is yours. It is in use somewhere else at the moment, so this is needed once.",
        });
      }
    }
  }
  if (!proved) {
    const proof = proofRecord(store, name);
    records.push({
      type: "TXT",
      name: hostPart(proof.host, apex),
      value: proof.value,
      why: "Proves the domain is yours, so no other store can use it. It can stay there.",
    });
  }
  return { name, live: proved && verified && !misconfigured, records };
}

export type ConnectResult =
  | { ok: true; name: string }
  | { ok: false; reason: "shape" | "taken" | "elsewhere" | "has_one" | "unavailable" | "plan" }
  /**
   * Not known whether Vercel added it, or whether the store's own write landed: `name` stays, or may be, on the store.
   * `asked`: Vercel may have added it, so it may go live.
   */
  | { ok: false; reason: "unsure"; name: string; asked: boolean };

/** Longer than everything one request about a domain waits for: Vercel's answers (15 s each) and the DNS. */
const DOMAIN_BUSY_SECONDS = 180;

/**
 * Runs one change to a store's domain at a time: "busy" while another tab's is still going. A change waits for Vercel
 * between reading the store and writing it, so two at once could leave a domain at Vercel with no store, or on a store
 * that let it go. Throws, with nothing done, when it cannot be told whether another is going.
 */
export async function oneDomainChange<T>(sid: string, change: () => Promise<T>): Promise<T | "busy"> {
  const key = `nl:domain:busy:${sid}`;
  const mine = claimValue();
  const got = await claimMark(key, DOMAIN_BUSY_SECONDS, mine);
  if (got === "unknown") throw new UnknownReplyError("whether a domain is being changed");
  if (got === "taken") return "busy";
  try {
    return await change();
  } finally {
    await releaseMark(key, mine);
  }
}

/**
 * How connectDomain writes the domain into the store before the provider is asked, and takes it off again if the
 * provider refuses (app/api/store/domain/route.ts passes lib/store.ts replaceDomainIf): each answers true only once
 * the store's write is confirmed (Codex L-20261120-0152).
 */
export type PendingDomain = {
  /** True once written; "has_one" when not written because the store already holds a domain (another press's). */
  keep(name: string): Promise<boolean | "has_one">;
  clear(name: string): Promise<boolean>;
  /** Whether the store still holds it, read after the provider answered; throws when that cannot be told. */
  held(name: string): Promise<boolean>;
};

/**
 * Adds a domain to a store: claims it here first, so two stores cannot both
 * have it, writes it into the store as pending (`pending.keep`), then asks
 * Vercel to serve it. A claim Vercel refuses is let go once the store no
 * longer holds it. Another store's claim not proved yet does not keep this
 * store out: the store that adds its TXT record proves it (#4108).
 */
export async function connectDomain(store: Store, raw: string, pending: PendingDomain): Promise<ConnectResult> {
  if (!canUseDomain(store)) return { ok: false, reason: "plan" };
  if (!isDomainsConfigured()) return { ok: false, reason: "unavailable" };
  if (store.domain) return { ok: false, reason: "has_one" };
  const name = cleanDomain(raw);
  if (!name) return { ok: false, reason: "shape" };

  // Claimed as not proved yet: it serves nothing, and lapses, until the
  // creator adds the TXT record that proves it is theirs. Read exactly
  // (CX-123 rule 24, claimMark): "OK" is ours, nil is taken, any other reply
  // is read back; one that cannot be read asks Vercel nothing.
  const claim = `${UNPROVED}${store.handle}`;
  const claimed = await claimMark(domainKey(name), UNPROVED_SECONDS, claim);
  if (claimed === "unknown") throw new UnknownReplyError("a domain's claim");
  // A nil is not always another store (Claude 4 on #2859, 6728179008): this store's own claim may be left from a press
  // whose answer was not known, or whose write to the store failed after the claim, and it would read as "taken" for
  // up to UNPROVED_SECONDS. Who holds it is read exactly (it throws when that cannot be told, before Vercel is asked):
  // this store's own value, under an address it still owns (as proveDomain reads it), goes on. Another store's claim
  // not proved yet serves nothing and keeps nobody out (#4108): this store connects it too, leaving that claim as it
  // is, and the TXT record decides (lib/domain-proof.ts). Anything else (a proof, an address this store let go of
  // included) stays taken. Only the exact `claim` is ever let go below, never another store's claim or a proof.
  if (claimed === "taken") {
    const holder = await domainHolder(name);
    const ours = [store.handle, ...store.previousHandles];
    const ownValue = holder !== null && ours.includes(holder.replace(/^\?/, ""));
    const othersUnproved = holder !== null && !ownValue && holder.startsWith(UNPROVED) && holder.length > UNPROVED.length;
    if (!ownValue && !othersUnproved) return { ok: false, reason: "taken" };
  }

  // Written into the store before the provider is asked (Codex L-20261120-0152): a delete of the store is refused while
  // it holds a domain (lib/store.ts deleteStore), so it can no longer win while this request waits and leave the domain
  // on the provider with no record to take it off. Not confirmed written: the provider is asked nothing.
  // A write whose answer was lost may have landed: the store is read, and holding the domain it goes on as written. Not
  // read either, nothing is let go and it is said as not known; Remove or a new try finishes it.
  let kept: boolean | "has_one";
  try {
    kept = await pending.keep(name);
  } catch {
    try {
      kept = await pending.held(name);
    } catch {
      cache.delete(name);
      return { ok: false, reason: "unsure", name, asked: false };
    }
  }
  if (kept !== true) {
    // Only a claim this very call took is let go: a claim that was already this store's (claimed "taken" above) may
    // be a first press's, whose pending domain is what refused this one, and it stays with it (Claude 1 on #5108). The
    // other way round, a second press that wrote this same domain first leans on this call's claim: it stays too.
    if (claimed === "ours" && !(await pending.held(name).catch(() => true))) await releaseMark(domainKey(name), claim);
    cache.delete(name);
    // A store that already holds a domain by now (a first press's, written while this one ran) is told so, as one
    // that held it before this press is, never "unavailable" (Claude 1 f9afa7's NIT on #5108).
    return { ok: false, reason: kept === "has_one" ? "has_one" : "unavailable" };
  }

  const added = await vercel("POST", `/v10/projects/${vercelProject()}/domains`, { name });
  // Already on this project (a second press, or added by hand) is fine;
  // on somebody else's is not. Which of the two is asked, and only a 404 says "not on this project".
  const here = added.status === 409 ? (await vercel("GET", `/v9/projects/${vercelProject()}/domains/${name}`)).status : 0;
  const alreadyHere = here === 200;
  if (added.status !== 200 && !alreadyHere) {
    // Only a refusal Vercel gave (a 4xx: the request was not taken) proves the domain was not added. An answer that is
    // not known (a 5xx, or the wrapper's own 502 when Vercel did not answer in time) may have added it (rule 24): the
    // pending domain and the claim stay on the store, and the studio's Remove takes it off at Vercel and here (Claude 1
    // on #5108). On a refusal, only this store's own claim is let go of, never a key another store holds by now (an
    // unproved claim this store connected beside included), and only once the pending domain is confirmed off the
    // store; otherwise both stay, and Remove finishes it.
    const refused = added.status === 409 ? here === 404 : added.status >= 400 && added.status < 500;
    const cleared = refused && ((await pending.clear(name).catch(() => false)) || !(await pending.held(name).catch(() => true)));
    if (cleared) await releaseMark(domainKey(name), claim);
    // A refusal like "too many requests" does not say that the domain is not there: one a closed store left may be, and
    // the hourly job took it for this store's while the claim stood (takeLeftDomainsOff). It is listed for it again,
    // when nobody else had a claim; one that is not there only leaves the list.
    if (cleared && claimed === "ours" && added.status !== 409 && added.status !== 400) {
      await redisPipeline([["ZADD", LEFT_KEY, "NX", 0, name]]).catch((error: unknown) => console.error("listing a refused domain for the hourly job failed", error));
    }
    cache.delete(name);
    // Still on the store, or not known to be off it: never said as "nothing was changed".
    if (!cleared && (refused || !(await droppedMeanwhile(store, name, pending)))) return { ok: false, reason: "unsure", name, asked: !refused };
    if (added.status === 409) return { ok: false, reason: "elsewhere" };
    if (added.status === 400) return { ok: false, reason: "shape" };
    return { ok: false, reason: "unavailable" };
  }
  cache.delete(name);
  if (await droppedMeanwhile(store, name, pending)) return { ok: false, reason: "unavailable" };
  return { ok: true, name };
}

/**
 * Whether the store no longer holds the domain once the provider was asked to add it (its data was deleted meanwhile):
 * it would stay there with no store, so it is taken off as Remove does it. Not known, it stays as added.
 */
async function droppedMeanwhile(store: Store, name: string, pending: PendingDomain): Promise<boolean> {
  if (await pending.held(name).catch(() => true)) return false;
  const removed = await disconnectDomain(name, [store.handle, ...store.previousHandles]).catch(() => "unavailable" as const);
  if (removed !== "removed") console.error("a domain dropped while it was being added may still be at the provider", name, removed);
  return true;
}

/** Asks Vercel to check the proving record again, for a domain in use elsewhere. */
export async function verifyDomain(name: string): Promise<void> {
  await vercel("POST", `/v9/projects/${vercelProject()}/domains/${name}/verify`);
}

/**
 * What taking a domain off came to: "removed";
 * "unavailable" when nothing was changed (Vercel did not drop it);
 * "unfinished" when Vercel has already dropped it, so it no longer serves the store, but letting its key go here
 * could not be confirmed (review L1 on #2859): never said as "nothing was changed", and the next press finishes it.
 */
export type DisconnectResult = "removed" | "unavailable" | "unfinished";

/** Takes a domain off a store. The marktmorgen.com address carries on as before. */
export async function disconnectDomain(name: string, handles: string[]): Promise<DisconnectResult> {
  // A claim that lapsed and was taken by another store is theirs now: only
  // this store's side of it is let go of. Who holds it is read exactly: one
  // that cannot be read throws before Vercel is asked or anything deleted.
  const raw = await domainHolder(name);
  const holder = raw === null ? "" : raw.replace(/^\?/, "");
  if (holder && !handles.includes(holder)) return "removed";
  const removed = await vercel("DELETE", `/v9/projects/${vercelProject()}/domains/${name}`);
  if (removed.status !== 200 && removed.status !== 404) return "unavailable";
  // The key is deleted only while it holds what was read; a let-go not known to be done is not said as done, and
  // the next press finds Vercel's side already gone (404) and lets the key go again.
  const letGo = raw === null || (await letGoOf(name, raw));
  cache.delete(name);
  return letGo ? "removed" : "unfinished";
}

/** The most domains one run asks Vercel to take off. */
export const DOMAINS_LEFT_PER_RUN = 10;
/** How long after a try that did not finish a domain is tried again. */
const LEFT_AGAIN_SECONDS = 20 * 60 * 60;
/** How long the domain's key is held while Vercel is asked: past the longest wait for it (two asks). */
const LEAVING_SECONDS = 60;
/** The most Redis commands one try of one domain sends: its key taken (and read back), its place in the list, its key let go (EVAL, GET, DEL). */
export const DOMAIN_LEFT_TRY_COMMANDS = 2 + 1 + 3;

/**
 * Takes off Vercel the domains that closed stores left there (dropClosingDomain, #6059), those not tried yet first. Each
 * leaves the list only once Vercel says it is off, or once a store holds it: it is that store's then. A claim not
 * proved yet counts only while its store has the domain on its record (`holds`): one left by a press that did not end
 * lapses, and nothing else would take the domain off. Its key is taken
 * for the moment Vercel is asked, so a store that connects it just then is told it is taken, never cut off after. One
 * that fails is tried again a day later and never holds the others. Stops when `until` leaves no time for another.
 * Throws UnknownReplyError when the list does not read.
 */
export async function takeLeftDomainsOff(until: number, holds: (handle: string, name: string) => Promise<boolean>, now = Date.now()): Promise<{ off: number; failed: number }> {
  const report = { off: 0, failed: 0 };
  if (!isRedisConfigured() || !isDomainsConfigured()) return report;
  const seconds = Math.floor(now / 1000);
  const names = stringList(repliesFor(await redisPipeline([["ZRANGEBYSCORE", LEFT_KEY, 0, seconds - LEFT_AGAIN_SECONDS, "LIMIT", 0, DOMAINS_LEFT_PER_RUN]]), 1)?.[0]);
  if (!names) throw new UnknownReplyError("the domains closed stores left");
  for (const name of names) {
    if (Date.now() + 2 * DOMAINS_TIMEOUT_MS > until) break;
    const done = await takeLeftDomainOff(name, holds).catch((error: unknown) => (console.error("taking a closed store's domain off Vercel failed", error), "failed" as const));
    const command = done === "failed" ? ["ZADD", LEFT_KEY, "XX", seconds, name] : ["ZREM", LEFT_KEY, name];
    const kept = await redisPipeline([command]).then((replies) => countOf(repliesFor(replies, 1)?.[0]) !== null, () => false);
    // Not known out of the list, it is only tried again: Vercel then says it is not there, or a store holds it.
    if (!kept) console.error("a closed store's domain: its place in the list of those left at Vercel was not confirmed");
    if (done === "off") report.off += 1;
    else if (done === "failed" || !kept) report.failed += 1;
  }
  return report;
}

/** One domain of takeLeftDomainsOff: "off" at Vercel, "held" by a store by now, or "failed", to be tried again. */
async function takeLeftDomainOff(name: string, holds: (handle: string, name: string) => Promise<boolean>): Promise<"off" | "held" | "failed"> {
  const mark = `${LEAVING}${claimValue()}`;
  const claimed = await claimMark(domainKey(name), LEAVING_SECONDS, mark);
  if (claimed === "taken") {
    const holder = await domainHolder(name);
    if (!holder || holder.startsWith(LEAVING)) return "failed";
    return !holder.startsWith(UNPROVED) || (await holds(holder.slice(UNPROVED.length), name)) ? "held" : "failed";
  }
  if (claimed !== "ours") return "failed";
  const { status } = await vercel("DELETE", `/v9/projects/${vercelProject()}/domains/${name}`);
  // "Not found" is also every answer while the project's own name is wrong (readDomain): off only when the project is there.
  const off = status === 200 || (status === 404 && (await vercel("GET", `/v9/projects/${vercelProject()}`)).status === 200);
  // An answer that did not come may still land: the key is then left to lapse, so no store connects the domain before.
  if (status < 500) await letGoOf(name, mark);
  if (!off) console.error(`a closed store's domain was not taken off Vercel (${status}); it is tried again in a day`);
  return off ? "off" : "failed";
}
