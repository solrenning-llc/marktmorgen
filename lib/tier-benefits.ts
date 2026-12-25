/**
 * Benefits handed over by hand on a membership, who is still owed each one,
 * and the creator's marks of what they gave (422 [PT2], unit 1; the rules
 * are in lib/tier-benefit-rules.ts).
 *
 *   nl:tben:<statsId>                  hash: benefit id -> JSON { product, text, cadence, since, retired }
 *   nl:tben:given:<statsId>:<person>   hash: "<benefit>:<sub>:<period>" -> JSON { at, by }
 *   nl:tben:who:<statsId>              set of the people with marks, so a deleted store's go with it
 *
 * <person> is lib/person-key.ts personKey, never the address. The benefits
 * are bounded in the code (MAX_BENEFITS_KEPT); the marks are counted in the
 * store's data room (lib/store-data.ts, slot "tb") before they are written,
 * and refused past it.
 *
 * Who is owed what is read, every time, from the running memberships on the
 * creator's own Stripe account: at most BENEFIT_STRIPE_PAGES pages of 100, each read in
 * its exact shape (lib/stripe-list.ts). Stripe down, a page in another shape,
 * a membership that cannot be read or one page too many is said as such:
 * the list is "unknown" or "incomplete", never "nobody waiting". A person's
 * marks that cannot be read (lib/redis-reply.ts) are "unknown" on each of
 * their rows, never "given" and never "waiting", and nothing is written for
 * them until they can be read.
 *
 * Unit 1 lists what is owed for the memberships running now. A benefit owed
 * for an earlier month, or to a member who has since left or switched to
 * another membership, is not listed yet (the next unit keeps each owed
 * benefit as it falls due); nor are reminders or emails.
 */
import { randomBytes } from "node:crypto";
import { isRedisConfigured, redisPipeline, redisPipelineBase64 } from "@/lib/redis";
import { onAccount } from "@/lib/stripe-account";
import { STRIPE_LIST_VERSION, StripeListUnreadable, ownField, plainObject, readStripePage } from "@/lib/stripe-list";
import { countOf, repliesFor, stringList, UnknownReplyError } from "@/lib/redis-reply";
import { type Store, STORE_ID_PATTERN, ensureListId, saleHandles } from "@/lib/store";
import { storeForIdExactly } from "@/lib/store-exact";
import { storeLiveFence } from "@/lib/store-live-cache";
import { cameBackSince, deletedAt, suppressedKey, suppressionPrint } from "@/lib/suppression";
import { readListings } from "@/lib/catalog";
import { productOfSub } from "@/lib/tier-rules";
import { type PauseSub, pausedNow } from "@/lib/membership-pause-rules";
import { normaliseEmail } from "@/lib/auth";
import { personKey } from "@/lib/person-key";
import { dataKey, giveData, takeData } from "@/lib/store-data";
import { dataBytes } from "@/lib/store-data-rules";
import { countStudio } from "@/lib/studio-route";
import {
  BENEFIT_ID,
  BENEFIT_STRIPE_PAGES,
  BENEFIT_PAGE_UNITS,
  MAX_BENEFITS_KEPT,
  MAX_BENEFITS_PER_TIER,
  MAX_GIVE_AT_ONCE,
  PERIOD,
  type Benefit,
  type MemberLike,
  benefitJson,
  benefitMarkUnits,
  benefitText,
  isCadence,
  markableBy,
  owedNow,
  parseBenefit,
} from "@/lib/tier-benefit-rules";

/** Takes `units` of the store's studio requests; false, with the figure's own words, when it may not. */
export type BenefitsCharge = (units: number) => Promise<{ ok: true } | { ok: false; message: string }>;
const chargeStudio = (store: Store): BenefitsCharge => async (units) => {
  const counted = await countStudio(store, null, units).catch(() => null);
  if (counted?.ok) return { ok: true };
  return { ok: false, message: counted ? counted.message : "" };
};
/** Where the marks are counted in the store's data room. */
const SLOT = "tb";
const SUB_ID = /^sub_[A-Za-z0-9]{6,64}$/;
const PERSON = /^[0-9a-f]{32}$/;
/** What a running membership can be in on Stripe; the rules decide which of them are owed anything. */
const RUNNING = new Set(["active", "trialing", "past_due", "unpaid", "paused"]);

const benefitsKey = (statsId: string) => `nl:tben:${statsId}`;
const marksKey = (statsId: string, person: string) => `nl:tben:given:${statsId}:${person}`;
const whoKey = (statsId: string) => `nl:tben:who:${statsId}`;
const field = (benefit: string, sub: string, period: string) => `${benefit}:${sub}:${period}`;

// ------------------------------------------------------------------ the benefits

/** The store's benefits, retired ones included, oldest first; null when they cannot be read. */
export async function readBenefits(store: Store): Promise<Benefit[] | null> {
  if (!store.statsId || !isRedisConfigured()) return [];
  const replies = repliesFor(await redisPipeline([["HGETALL", benefitsKey(store.statsId)]]).catch(() => null), 1);
  const flat = replies ? stringList(replies[0]) : null;
  if (!flat || flat.length % 2 !== 0) return null;
  const out: Benefit[] = [];
  for (let i = 0; i < flat.length; i += 2) {
    const benefit = parseBenefit(flat[i], flat[i + 1]);
    if (!benefit) return null;
    out.push(benefit);
  }
  return out.sort((a, b) => a.since - b.since || a.id.localeCompare(b.id));
}

export type AddResult = { ok: true; benefit: Benefit } | { ok: false; reason: "product" | "text" | "cadence" | "full_tier" | "full_store" | "unknown" };

/** Adds a benefit to one of the store's memberships. */
export async function addBenefit(store: Store, input: { product: unknown; text: unknown; cadence: unknown }, now = Date.now()): Promise<AddResult> {
  const text = benefitText(input.text);
  if (text === null) return { ok: false, reason: "text" };
  if (!isCadence(input.cadence)) return { ok: false, reason: "cadence" };
  if (typeof input.product !== "string" || !store.statsId || !isRedisConfigured()) return { ok: false, reason: "product" };
  const [listing] = await readListings(store, [input.product]).catch(() => []);
  if (!listing || listing.id !== input.product || !listing.recurring) return { ok: false, reason: "product" };
  const kept = await readBenefits(store);
  if (kept === null) return { ok: false, reason: "unknown" };
  const live = (list: Benefit[]) => list.filter((b) => b.product === listing.id && !b.retired).length;
  if (live(kept) >= MAX_BENEFITS_PER_TIER) return { ok: false, reason: "full_tier" };
  if (kept.length >= MAX_BENEFITS_KEPT) return { ok: false, reason: "full_store" };
  const benefit: Benefit = { id: `b${randomBytes(6).toString("hex")}`, product: listing.id, text, cadence: input.cadence, since: Math.floor(now / 1000), retired: 0 };
  const written = repliesFor(await redisPipeline([["HSET", benefitsKey(store.statsId), benefit.id, benefitJson(benefit)]]).catch(() => null), 1);
  if (!written || countOf(written[0]) !== 1) return { ok: false, reason: "unknown" };
  // Two added at once could pass the count together: the one past it is taken back.
  const after = await readBenefits(store);
  if (after === null || live(after) > MAX_BENEFITS_PER_TIER || after.length > MAX_BENEFITS_KEPT) {
    await redisPipeline([["HDEL", benefitsKey(store.statsId), benefit.id]]).catch(() => undefined);
    return { ok: false, reason: after === null ? "unknown" : live(after) > MAX_BENEFITS_PER_TIER ? "full_tier" : "full_store" };
  }
  return { ok: true, benefit };
}

/** Retires a benefit: it is owed no more from now on, and still owed for what was owed before. Once only. */
export async function retireBenefit(store: Store, id: unknown, now = Date.now()): Promise<{ ok: true } | { ok: false; reason: "missing" | "unknown" }> {
  if (typeof id !== "string" || !BENEFIT_ID.test(id) || !store.statsId) return { ok: false, reason: "missing" };
  const kept = await readBenefits(store);
  if (kept === null) return { ok: false, reason: "unknown" };
  const benefit = kept.find((b) => b.id === id);
  if (!benefit) return { ok: false, reason: "missing" };
  if (benefit.retired) return { ok: true };
  const replies = repliesFor(await redisPipeline([["HSET", benefitsKey(store.statsId), id, benefitJson({ ...benefit, retired: Math.floor(now / 1000) })]]).catch(() => null), 1);
  return replies && countOf(replies[0]) !== null ? { ok: true } : { ok: false, reason: "unknown" };
}

// ------------------------------------------------------------------ the members

type Member = MemberLike & { email: string; person: string };

/** The parts of a subscription row read here; a row without them is unreadable. */
function legible(row: Record<string, unknown>): boolean {
  const meta = ownField(row, "metadata");
  return typeof ownField(row, "status") === "string" && (meta === null || meta === undefined || plainObject(meta));
}

/** The store's running memberships on its Stripe account, at most BENEFIT_STRIPE_PAGES pages; null when Stripe could not be read. */
async function runningMemberships(
  store: Store,
  statsId: string,
  nowSeconds: number,
  charge: BenefitsCharge,
): Promise<{ members: Member[]; complete: boolean; unreadable: number } | { used: string } | null> {
  const account = store.stripeAccountId;
  if (!account) return { members: [], complete: true, unreadable: 0 };
  const handles = saleHandles(store);
  const members: Member[] = [];
  let unreadable = 0;
  let after = "";
  try {
    for (let page = 0; page < BENEFIT_STRIPE_PAGES; page += 1) {
      // Each page's studio requests counted before it is read (BENEFIT_PAGE_UNITS): past the figure, nothing more is
      // read and nothing is shown, never a list cut short as if it were whole.
      const taken = await charge(BENEFIT_PAGE_UNITS);
      if (!taken.ok) return { used: taken.message };
      const query = new URLSearchParams({ limit: "100" });
      query.append("expand[]", "data.customer");
      if (after) query.set("starting_after", after);
      const read = readStripePage(await onAccount("GET", account, `/subscriptions?${query}`, undefined, STRIPE_LIST_VERSION), legible, SUB_ID);
      unreadable += read.unreadable;
      for (const row of read.rows) {
        const meta = (ownField(row, "metadata") ?? {}) as Record<string, unknown>;
        const status = String(ownField(row, "status"));
        if (!handles.has(String(meta.store ?? "")) || meta.kind === "plan" || !RUNNING.has(status)) continue;
        const customer = ownField(row, "customer");
        const email = plainObject(customer) && typeof ownField(customer, "email") === "string" ? normaliseEmail(String(ownField(customer, "email"))) : "";
        const startRaw = ownField(row, "start_date");
        const anchorRaw = ownField(row, "billing_cycle_anchor");
        const trialRaw = ownField(row, "trial_end");
        const start = typeof startRaw === "number" && Number.isSafeInteger(startRaw) ? startRaw : 0;
        const anchor = typeof anchorRaw === "number" && Number.isSafeInteger(anchorRaw) ? anchorRaw : start;
        // No trial is null on Stripe, which always sends the field: a row without it, or with anything that is not
        // a whole second, is not read as "no trial" (Claude 3's focal return on #3014).
        const trialEnd = trialRaw === null ? 0 : typeof trialRaw === "number" && Number.isSafeInteger(trialRaw) && trialRaw > 0 ? trialRaw : -1;
        const product = productOfSub(row);
        // A running membership of this store that cannot be placed proves nothing: counted, so the list says it is not whole.
        if (!email || !start || !anchor || !product || trialEnd < 0) {
          unreadable += 1;
          continue;
        }
        members.push({ sub: row.id, status, product, anchor, start, trialEnd, paused: pausedNow(row as PauseSub, nowSeconds), email, person: personKey(statsId, email) });
      }
      if (!read.hasMore) return { members, complete: true, unreadable };
      // The last row unreadable: the next page cannot be found from it.
      if (!read.lastId) return { members, complete: false, unreadable };
      after = read.lastId;
    }
    return { members, complete: false, unreadable };
  } catch (error) {
    if (!(error instanceof StripeListUnreadable)) console.error("reading memberships for benefits failed", error);
    return null;
  }
}

type Given = { at: number; by: string };

/**
 * A string as redisPipelineBase64 answers it, decoded; null for anything that is not base64 text (it fails closed:
 * the person's marks are then "unknown"). The marks are read in base64 (audit cd8d, coordinator 6800), as
 * lib/lesson-notes.ts reads a student's notes, so what crosses the wire is 4 bytes for every 3 kept, however the
 * reply's text could otherwise be escaped (BENEFIT_MARK_VALUE_BYTES, tests/plan-cost-registry.ts).
 */
export function fromBase64(value: unknown): string | null {
  if (typeof value !== "string" || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return null;
  return Buffer.from(value, "base64").toString("utf8");
}

/** Each person's marks, by field; "unknown" for a person whose marks could not be read in their exact shape. */
async function readMarks(statsId: string, people: string[]): Promise<Map<string, Map<string, Given> | "unknown">> {
  const out = new Map<string, Map<string, Given> | "unknown">();
  for (let i = 0; i < people.length; i += 200) {
    const slice = people.slice(i, i + 200);
    const replies = repliesFor(await redisPipelineBase64(slice.map((p) => ["HGETALL", marksKey(statsId, p)])).catch(() => null), slice.length);
    slice.forEach((person, n) => {
      const coded = replies ? stringList(replies[n]) : null;
      const decoded = coded ? coded.map(fromBase64) : null;
      const flat = decoded && decoded.every((v): v is string => v !== null) ? decoded : null;
      if (!flat || flat.length % 2 !== 0) return out.set(person, "unknown");
      const marks = new Map<string, Given>();
      for (let j = 0; j < flat.length; j += 2) {
        const given = parseGiven(flat[j + 1]);
        if (!given) return out.set(person, "unknown");
        marks.set(flat[j], given);
      }
      out.set(person, marks);
    });
  }
  return out;
}

/**
 * The marks of the rows owed, and only those (Claude 7's cost MEDIUM on #3014): one HMGET a person, of the exact
 * fields of their rows owed now, so a reading never grows with the months a person was marked before; a person's
 * whole hash is read only for their copy (readMarks). A reply in another shape, or a mark that does not read, makes
 * that person's marks "unknown".
 */
async function readOwedMarks(statsId: string, wanted: Map<string, string[]>): Promise<Map<string, Map<string, Given> | "unknown">> {
  const out = new Map<string, Map<string, Given> | "unknown">();
  const people = [...wanted.keys()];
  for (let i = 0; i < people.length; i += 200) {
    const slice = people.slice(i, i + 200);
    const replies = repliesFor(await redisPipelineBase64(slice.map((p) => ["HMGET", marksKey(statsId, p), ...(wanted.get(p) ?? [])])).catch(() => null), slice.length);
    slice.forEach((person, n) => {
      const fields = wanted.get(person) ?? [];
      const values: unknown = replies ? replies[n] : null;
      if (!Array.isArray(values) || values.length !== fields.length) return out.set(person, "unknown");
      const marks = new Map<string, Given>();
      for (let j = 0; j < fields.length; j += 1) {
        const value: unknown = values[j];
        if (value === null) continue;
        const text = fromBase64(value);
        const given = text === null ? null : parseGiven(text);
        if (!given) return out.set(person, "unknown");
        marks.set(fields[j], given);
      }
      out.set(person, marks);
    });
  }
  return out;
}

function parseGiven(raw: string): Given | null {
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const { at, by } = value as Record<string, unknown>;
    return typeof at === "number" && Number.isSafeInteger(at) && at > 0 && typeof by === "string" && by.length <= 320 ? { at, by } : null;
  } catch {
    return null;
  }
}

const givenJson = (g: Given) => JSON.stringify({ at: g.at, by: g.by });
const markBytes = (f: string, g: Given) => dataBytes([f, givenJson(g)], 1);
/** A person's place in nl:tben:who, as the room counts it. */
const whoBytes = (person: string) => dataBytes([person], 1);

export type DueRow = {
  benefit: string;
  sub: string;
  email: string;
  person: string;
  period: string;
  /** When it fell due: the membership's start for a one-time benefit, the month's start for a monthly one. */
  from: number;
  /** The end of the month it belongs to; null for a one-time benefit, whose creator promised no date. */
  until: number | null;
  /** The creator's mark; null while waiting; "unknown" when the marks could not be read. */
  given: Given | null | "unknown";
};

export type Waiting = { trial: number; unpaid: number; paused: number };

export type DueView =
  | { state: "none" }
  | { state: "unknown"; why: "benefits" | "stripe" | "erased" }
  /** The studio requests a page of Stripe takes (BENEFIT_PAGE_UNITS) could not be taken: nothing is shown; the figure's words. */
  | { state: "used"; message: string }
  | {
      state: "ok";
      benefits: Benefit[];
      rows: DueRow[];
      /** By address: the print of who was deleted from the store before the membership here, as it was read (BENEFIT_MARK). */
      cameBack: Map<string, string>;
      /** By benefit: members on its membership not owed it yet, and why. */
      waiting: Record<string, Waiting>;
      /** Every running membership was read to the end. */
      complete: boolean;
      /** Rows Stripe gave that could not be read: they keep the list from being called whole. */
      unreadable: number;
    };

/** Who is owed each benefit right now, read from Stripe and the marks. */
export async function benefitsDue(store: Store, now = Date.now(), charge: BenefitsCharge = chargeStudio(store)): Promise<DueView> {
  const benefits = await readBenefits(store);
  if (benefits === null) return { state: "unknown", why: "benefits" };
  if (!benefits.length || !store.statsId) return { state: "none" };
  const nowSeconds = Math.floor(now / 1000);
  const read = await runningMemberships(store, store.statsId, nowSeconds, charge);
  if (read === null) return { state: "unknown", why: "stripe" };
  if ("used" in read) return { state: "used", message: read.used };
  // A person deleted from the store keeps their membership on the creator's Stripe: never listed here by address
  // again (Claude 1 on #3014), as lib/membership-numbers.ts leaves them out. A list of the deleted that cannot be read
  // is unknown, never "nobody deleted".
  // The list is read again when the store was read without one (Codex G on #3014): an erasure gives the store its list
  // before it writes the print, so a stale store with none would skip a person deleted during the Stripe read. Not
  // known: unknown, never listed.
  const listId = store.listId ?? (await ensureListId(store.email).catch(() => null))?.listId ?? null;
  if (!listId) return { state: "unknown", why: "erased" };
  // A membership started after the deletion is a new one, by somebody who came back: they pay for it, so what they are
  // owed is listed (issue #6018).
  const deleted = await deletedAt(listId, [...new Set(read.members.map((m) => m.email))]).catch(() => null);
  if (deleted === null) return { state: "unknown", why: "erased" };
  const members = read.members.filter((m) => {
    const print = deleted.get(m.email);
    return print === undefined || cameBackSince(print, m.start);
  });
  const waiting: Record<string, Waiting> = {};
  const owed: Omit<DueRow, "given">[] = [];
  for (const benefit of benefits) {
    waiting[benefit.id] = { trial: 0, unpaid: 0, paused: 0 };
    for (const member of members) {
      const due = owedNow(benefit, member, nowSeconds);
      if (due.owed) owed.push({ benefit: benefit.id, sub: member.sub, email: member.email, person: member.person, period: due.period, from: due.from, until: due.until });
      else if (due.why === "trial" || due.why === "unpaid" || due.why === "paused") waiting[benefit.id][due.why] += 1;
    }
  }
  const wanted = new Map<string, string[]>();
  for (const r of owed) wanted.set(r.person, [...(wanted.get(r.person) ?? []), field(r.benefit, r.sub, r.period)]);
  const marks = await readOwedMarks(store.statsId, wanted);
  const rows: DueRow[] = owed.map((r) => {
    const held = marks.get(r.person);
    return { ...r, given: held === undefined || held === "unknown" ? "unknown" : (held.get(field(r.benefit, r.sub, r.period)) ?? null) };
  });
  rows.sort((a, b) => (a.until ?? Number.MAX_SAFE_INTEGER) - (b.until ?? Number.MAX_SAFE_INTEGER) || a.from - b.from || a.sub.localeCompare(b.sub));
  return { state: "ok", benefits, rows, cameBack: deleted, waiting, complete: read.complete, unreadable: read.unreadable };
}

// ------------------------------------------------------------------ the marks

export type GiveResult =
  | { ok: true; given: number; already: number; notOwed: number; unknown: number }
  | { ok: false; reason: "too_many" | "missing" | "who" | "benefits" | "stripe" | "erased" | "gone" | "used" | "full" | "room" | "unknown"; message?: string };


/**
 * Marks one benefit given to the members named, each read again first: only
 * a row owed right now is marked, the first mark kept (HSETNX), so pressing
 * twice, or two people pressing at once, marks it once. Says exactly how
 * many were marked, were already, were not owed, or could not be read.
 */
export async function giveBenefit(store: Store, by: string, benefit: unknown, items: unknown, now = Date.now(), charge: BenefitsCharge = chargeStudio(store)): Promise<GiveResult> {
  if (!Array.isArray(items) || items.length > MAX_GIVE_AT_ONCE) return { ok: false, reason: "too_many" };
  if (typeof benefit !== "string" || !BENEFIT_ID.test(benefit) || !store.statsId) return { ok: false, reason: "missing" };
  const statsId = store.statsId;
  // Who gave it is written on the mark only as an address its reading can afford (markableBy; audit cd8d): checked
  // before anything is read or counted, so a refused press costs nothing.
  const who = normaliseEmail(by);
  if (!markableBy(who)) return { ok: false, reason: "who" };
  const due = await benefitsDue(store, now, charge);
  if (due.state === "unknown") return { ok: false, reason: due.why };
  if (due.state === "used") return { ok: false, reason: "used", message: due.message };
  if (due.state === "none" || !due.benefits.some((b) => b.id === benefit)) return { ok: false, reason: "missing" };
  const rows = new Map(due.rows.filter((r) => r.benefit === benefit).map((r) => [`${r.sub}:${r.period}`, r]));
  const seen = new Set<string>();
  const result = { ok: true as const, given: 0, already: 0, notOwed: 0, unknown: 0 };
  const mark: Given = { at: Math.floor(now / 1000), by: who };
  const writes: { row: DueRow; field: string; bytes: number }[] = [];
  for (const item of items) {
    const sub = item && typeof item === "object" ? (item as Record<string, unknown>).sub : undefined;
    const period = item && typeof item === "object" ? (item as Record<string, unknown>).period : undefined;
    if (typeof sub !== "string" || !SUB_ID.test(sub) || typeof period !== "string" || !PERIOD.test(period)) {
      result.notOwed += 1;
      continue;
    }
    if (seen.has(`${sub}:${period}`)) continue;
    seen.add(`${sub}:${period}`);
    const row = rows.get(`${sub}:${period}`);
    if (!row) result.notOwed += 1;
    else if (row.given === "unknown") result.unknown += 1;
    else if (row.given) result.already += 1;
    else {
      const f = field(benefit, sub, period);
      writes.push({ row, field: f, bytes: markBytes(f, mark) });
    }
  }
  if (!writes.length) return result;
  // The store's list of the deleted: a store without one when the page was read is read again, since an erasure gives
  // it one before it writes the print (lib/person-erasure.ts). Not known: nothing is written.
  const listId = store.listId ?? (await ensureListId(store.email).catch(() => null))?.listId ?? null;
  if (!listId) return { ok: false, reason: "unknown" };
  const people = [...new Set(writes.map((w) => w.row.person))];
  const markWork = await charge(benefitMarkUnits(writes.length));
  if (!markWork.ok) return { ok: false, reason: "used", message: markWork.message };
  // Each person's place in the list is counted before it is known whether it is already there; given back below when it was.
  const bytes = writes.reduce((sum, w) => sum + w.bytes, 0) + people.reduce((sum, p) => sum + whoBytes(p), 0);
  // Its room first; nothing is written when it does not fit or cannot be counted.
  const taken = await takeData(store, [{ slot: SLOT, bytes }], now);
  if (!taken.ok) return taken.reason === "full" ? { ok: false, reason: "full", message: taken.message } : { ok: false, reason: "room" };
  const byPerson = people.map((person) => ({ person, writes: writes.filter((w) => w.row.person === person) }));
  const fence = await storeLiveFence(store);
  const commands: (string | number)[][] = byPerson.map(({ person, writes: own }) => [
    "EVAL",
    BENEFIT_MARK,
    5,
    marksKey(statsId, person),
    whoKey(statsId),
    suppressedKey(listId),
    fence.live,
    fence.erasing,
    suppressionPrint(listId, own[0].row.email),
    due.cameBack.get(own[0].row.email) ?? "",
    person,
    fence.field,
    fence.statsId ?? statsId,
    fence.ref,
    ...own.flatMap((w) => [w.field, givenJson(mark)]),
  ]);
  const replies = repliesFor(await redisPipeline(commands).catch(() => null), commands.length);
  if (replies?.some((reply) => reply === -2)) {
    // Not where this press read it: erased, or its owner changed the address they sign in with. Read again by its id.
    // One that goes on gets back the room of what was not written. One that is gone keeps no counter: the reservation
    // above may have made it again after the closing walk deleted it. Anything else changes nothing.
    const found = STORE_ID_PATTERN.test(store.sid) ? await storeForIdExactly(store.sid).catch(() => "unknown" as const) : "unknown";
    const room = dataKey(store);
    if (found === "none" && room) await redisPipeline([["DEL", room]]).catch(() => {});
    else if (typeof found !== "string") {
      const unwritten = byPerson.filter((_, i) => replies[i] === -2).reduce((sum, { person, writes: own }) => sum + whoBytes(person) + own.reduce((n, w) => n + w.bytes, 0), 0);
      await giveData(store, [{ slot: SLOT, bytes: unwritten }], now);
    }
    return { ok: false, reason: "gone" };
  }
  // The owner's record could not be read: not known whether this store is still its own. Nothing was written; the room
  // is kept (errs fuller, never short).
  if (replies?.some((reply) => reply === -3)) return { ok: false, reason: "unknown" };
  let giveBack = 0;
  byPerson.forEach(({ person, writes: own }, i) => {
    const reply: unknown = replies ? replies[i] : null;
    if (reply === -1) {
      // Deleted from the store since the page was read: nothing written, nothing owed to them here, and their room back.
      result.notOwed += own.length;
      giveBack += own.reduce((sum, w) => sum + w.bytes, 0) + whoBytes(person);
      return;
    }
    const each = Array.isArray(reply) && reply.length === own.length + 1 ? reply.map(countOf) : null;
    own.forEach((w, j) => {
      const n = each ? each[j] : null;
      if (n === 1) result.given += 1;
      else if (n === 0) {
        // Marked by someone else in the meantime: theirs is kept, and so is its room.
        result.already += 1;
        giveBack += w.bytes;
      } else result.unknown += 1;
    });
    // Already in the list: its place was counted when it was added. An unknown reply keeps its room (errs fuller, never short).
    if (each && each[own.length] === 0) giveBack += whoBytes(person);
  });
  if (giveBack) await giveData(store, [{ slot: SLOT, bytes: giveBack }], now);
  return result;
}

/**
 * One person's marks written only while their print is the one the page read, or none (Codex G on #3014): a person's
 * erasure writes their print (lib/suppression.ts) before it deletes their marks, so a mark written in the same step as
 * this look is either deleted by that erasure or refused here, never left behind it. KEYS[1] their marks, KEYS[2] the
 * list of people with marks, KEYS[3] the store's prints; ARGV[1] their print, ARGV[2] its value as it was read ("" for
 * none), ARGV[3] the person, ARGV[7..] field and mark pairs. -1 when they were deleted since (nothing written); otherwise
 * each HSETNX's reply, then the SADD's.
 * And only while the store is live, in the same step: KEYS[4] and KEYS[5], ARGV[4] to ARGV[6] are its fence, the identity
 * rule of SET_IF_STORE_LIVE (lib/live-fence.ts, lib/store-live-cache.ts storeLiveFence). -2 when it is gone, no longer
 * this one or being erased (nothing written); -3 when the record of a store from before ids does not read, a list
 * included, which cjson would decode to a table (unknown, never erased). lib/redis-memory.ts runs it the same way.
 */
export const BENEFIT_MARK = `-- marktmorgen:benefit-mark:v3
if redis.call("HGET", KEYS[5], ARGV[4]) then return -2 end
local raw = redis.call("GET", KEYS[4])
if ARGV[5] == "" then
  if raw ~= ARGV[6] then return -2 end
else
  if not raw then return -2 end
  if not string.find(raw, "^%s*{") then return -3 end
  local ok, record = pcall(cjson.decode, raw)
  if not ok or type(record) ~= "table" then return -3 end
  if record["statsId"] ~= ARGV[5] then return -2 end
end
local print = redis.call("HGET", KEYS[3], ARGV[1])
if print and print ~= ARGV[2] then return -1 end
local out = {}
for i = 7, #ARGV, 2 do out[#out + 1] = redis.call("HSETNX", KEYS[1], ARGV[i], ARGV[i + 1]) end
out[#out + 1] = redis.call("SADD", KEYS[2], ARGV[3])
return out`;

/** Takes one mark back, for a row owed right now; says whether there was one. */
export async function undoGiven(
  store: Store,
  benefit: unknown,
  sub: unknown,
  period: unknown,
  now = Date.now(),
  charge: BenefitsCharge = chargeStudio(store),
): Promise<{ ok: true; undone: boolean } | { ok: false; reason: "missing" | "not_owed" | "benefits" | "stripe" | "erased" | "unknown" } | { ok: false; reason: "used"; message: string }> {
  if (typeof benefit !== "string" || !BENEFIT_ID.test(benefit) || !store.statsId) return { ok: false, reason: "missing" };
  if (typeof sub !== "string" || !SUB_ID.test(sub) || typeof period !== "string" || !PERIOD.test(period)) return { ok: false, reason: "not_owed" };
  const due = await benefitsDue(store, now, charge);
  if (due.state === "unknown") return { ok: false, reason: due.why };
  if (due.state === "used") return { ok: false, reason: "used", message: due.message };
  const row = due.state === "ok" ? due.rows.find((r) => r.benefit === benefit && r.sub === sub && r.period === period) : undefined;
  if (!row) return { ok: false, reason: "not_owed" };
  const f = field(benefit, sub, period);
  const replies = repliesFor(await redisPipeline([["HDEL", marksKey(store.statsId, row.person), f]]).catch(() => null), 1);
  const removed = replies ? countOf(replies[0]) : null;
  if (removed === null) return { ok: false, reason: "unknown" };
  if (removed === 1 && row.given && row.given !== "unknown") await giveData(store, [{ slot: SLOT, bytes: markBytes(f, row.given) }], now);
  return { ok: true, undone: removed === 1 };
}

// ------------------------------------------------------------------ the copy

/** "once" as it is; a month as the date it began ("m<seconds>" is only the key it is kept under). */
const periodCopy = (period: string) => (period === "once" ? period : new Date(Number(period.slice(1)) * 1000).toISOString());

/**
 * What a person's copy holds of their marks (lib/person-copy.ts): which
 * benefit, which period, when it was marked given. Only reading. The
 * teammate who pressed the button is theirs and left out. Throws when the
 * marks, or the benefits their words come from, cannot be read in their exact
 * shape: a copy that leaves marks out is not the copy.
 */
export async function benefitMarksOf(store: Store, person: string): Promise<{ benefit: string; period: string; at: number }[]> {
  if (!store.statsId || !PERSON.test(person) || !isRedisConfigured()) return [];
  const marks = (await readMarks(store.statsId, [person])).get(person);
  if (!marks) return [];
  if (marks === "unknown") throw new UnknownReplyError("a person's benefit marks");
  if (marks.size === 0) return [];
  const benefits = await readBenefits(store);
  if (!benefits) throw new UnknownReplyError("the membership benefits");
  const text = new Map(benefits.map((b) => [b.id, b.text]));
  const out: { benefit: string; period: string; at: number }[] = [];
  for (const [f, given] of marks) {
    const parts = f.split(":");
    const [benefit = "", sub = "", period = ""] = parts;
    // Read in its exact shape or not at all: an odd key is never copied raw (Claude 1 on #3014; Claude 6, 2befe4b1f).
    if (parts.length !== 3 || !BENEFIT_ID.test(benefit) || !SUB_ID.test(sub) || !PERIOD.test(period)) throw new UnknownReplyError("a person's benefit mark, for their copy");
    out.push({ benefit: text.get(benefit) ?? benefit, period: periodCopy(period), at: given.at });
  }
  return out.sort((a, b) => a.at - b.at || a.benefit.localeCompare(b.benefit));
}

// ------------------------------------------------------------------ erasure

/** Removes the marks and returns only the bytes this erasure actually removed. */
export const FORGET_BENEFIT_PERSON = `-- marktmorgen:forget-benefit-person:v1
local flat = redis.call("HGETALL", KEYS[1])
local listed = redis.call("SREM", KEYS[2], ARGV[1])
return {redis.call("DEL", KEYS[1]), listed, flat}`;

/** A deleted person's marks (lib/person-erasure.ts): how many keys went. Throws when the answer cannot be read. */
export async function forgetBenefitPerson(store: Store, person: string): Promise<number> {
  if (!store.statsId || !PERSON.test(person) || !isRedisConfigured()) return 0;
  const reply = repliesFor(await redisPipeline([["EVAL", FORGET_BENEFIT_PERSON, 2, marksKey(store.statsId, person), whoKey(store.statsId), person]]), 1);
  const replies = repliesFor(reply?.[0], 3);
  const gone = replies ? countOf(replies[0]) : null;
  const unlisted = replies ? countOf(replies[1]) : null;
  const flat = stringList(replies?.[2]);
  // One key and one member: keep #4880's exact counts, and read the atomic snapshot whole.
  if ((gone !== 0 && gone !== 1) || (unlisted !== 0 && unlisted !== 1) || !flat || flat.length % 2 !== 0 ||
      (gone === 0 && flat.length !== 0)) throw new UnknownReplyError("deleting a person's benefit marks");
  let bytes = 0;
  for (let i = 0; i < flat.length; i += 2) bytes += dataBytes([flat[i], flat[i + 1]], 1);
  if (unlisted === 1) bytes += whoBytes(person);
  if (bytes) await giveData(store, [{ slot: SLOT, bytes }]);
  return gone;
}

/** Everything a deleted store kept here. */
export async function forgetStoreBenefits(statsId: string | null): Promise<void> {
  if (!statsId || !isRedisConfigured()) return;
  const [raw] = await redisPipeline([["SMEMBERS", whoKey(statsId)]]);
  const listed = stringList(raw);
  // Who has marks unread: nothing is deleted blind, so the marks are not left without their list.
  if (!listed) throw new UnknownReplyError("the people with benefit marks");
  const people = listed.filter((p) => PERSON.test(p));
  // Each DEL confirms only a count from 0 up to the keys it named (as forgetRecentSales, #4752): anything else leaves
  // the store's deletion step unconfirmed.
  const deleted = async (keys: string[]) => {
    const gone = countOf(repliesFor(await redisPipeline([["DEL", ...keys]]), 1)?.[0]);
    if (gone === null || gone > keys.length) throw new UnknownReplyError("the deletion of a store's benefit marks");
  };
  for (let i = 0; i < people.length; i += 500) await deleted(people.slice(i, i + 500).map((p) => marksKey(statsId, p)));
  await deleted([whoKey(statsId), benefitsKey(statsId)]);
}
