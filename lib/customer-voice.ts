/**
 * What customers are saying (added 12 October 2026): the month's words from
 * a store's customers, sorted by a model into the few themes they repeat,
 * each with how many said it and their own words beside it.
 *
 * Read before it was built: ChartMogul AI pulls the reasons for cancelling
 * out of notes and emails; Contentsquare's Voice of Customer (Hotjar) writes
 * an AI summary of open answers with their sentiment; Baremetrics'
 * Cancellation Insights groups the reasons members give; Amplitude's
 * feedback agent groups feedback into themes and sends them on a schedule.
 * Here six lists the studio already keeps, each shown on its own, are read
 * together:
 *
 *   - what members wrote when canceling (lib/membership-numbers.ts);
 *   - questions a product page or the store's guide could not answer
 *     (lib/answers.ts);
 *   - the words of reviews (lib/reviews.ts);
 *   - what was searched for on the store and found nothing (lib/stats.ts);
 *   - questions the Store assistant could not answer (lib/store-assistant.ts);
 *   - how many are on the waitlist of each product coming soon so far,
 *     confirmed or not, never who (lib/waitlist.ts).
 *
 * What the last two read is paid for first, in VOICE_EXTRA_STUDIO_UNITS more
 * of the store's studio requests (app/api/store/voice; review of #3731).
 *
 * A list whose read failed is never taken for an empty one (rule 24): the
 * summary stands for the whole month, so it is made only from every list
 * read whole. With any list unread, nothing is asked, counted or kept, and
 * the creator is told which ("unread"), to try again for the complete report.
 *
 * From the last 90 days. The model only sorts: it is handed the texts by
 * number and returns a short name for each theme and the numbers that belong
 * to it. The counts are worked out here from those numbers, and the
 * examples shown are the texts themselves, so nothing a creator reads under
 * a theme was written by the model except its name.
 *
 * Nobody is named. The texts go without a name, and any email address, phone
 * number or web address in them is taken out before they are sent.
 *
 * A person's erasure (lib/person-erasure.ts; rule 28: an erased person's data
 * never comes back) deletes every summary of the store kept here
 * (forgetVoicePerson), after their reviews went at their source, so the
 * summary read again leaves them out. A reading already under way when they
 * are deleted is not kept: the erasure takes its lock too, and the summary is
 * written only while the lock is still the reading's own, in one step on the
 * Redis side (VOICE_KEEP), so the erasure cannot fall between the check and
 * the write. What members wrote when leaving comes from the creator's Stripe
 * account with nobody named beside it, so whether its writer was deleted
 * cannot be checked: it is sorted and counted, never kept as an example.
 *
 * One of the month's AI jobs (lib/ai.ts, counted), on the smaller model,
 * made only when the creator asks, at most once a calendar month, and only
 * when there are at least MIN_TEXTS texts to sort.
 *
 *   nl:voice:<statsId>:<yyyy-mm>   the month's summary, about two months
 *   nl:voice:lock:<statsId>         one reading at a time, two minutes, holding its own token
 */
import { createHash } from "node:crypto";
import { answerModel, askModel, counted, jsonIn } from "@/lib/ai";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { UnknownReplyError, countOf, repliesFor } from "@/lib/redis-reply";
import { membershipNumbers } from "@/lib/membership-numbers";
import { sellsMemberships } from "@/lib/membership-manage";
import { STORE_PAGE, missedQuestions } from "@/lib/answers";
import { assistantMissedExact } from "@/lib/store-assistant";
import { waitlistSizes, WAITLIST_VOICE_PRODUCTS } from "@/lib/waitlist";
import { studioReviews } from "@/lib/reviews";
import { readStats, studioStats } from "@/lib/stats";
import { productIds, readTitles } from "@/lib/catalog";
import { LockBusyError, takeLock } from "@/lib/redis-lock";
import { timeLeft } from "@/lib/fetch-timeout";
import { cleanReviewText } from "@/lib/review-ai-summary-rules";
import type { Store } from "@/lib/store";

export type VoiceSource = "cancel" | "question" | "review" | "search" | "assistant" | "waitlist";
export const VOICE_SOURCES: VoiceSource[] = ["cancel", "question", "review", "search", "assistant", "waitlist"];

/** One text from a customer, as the model is handed it, by its number. */
export type VoiceItem = {
  id: number;
  source: VoiceSource;
  text: string;
  /** How many it stands for: one, or how many times a search found nothing. */
  n: number;
  /** The product it is about, by title, when there is one. */
  product?: string;
  /** A review's stars. */
  stars?: number;
};

export type VoiceTheme = {
  title: string;
  /** How many said it: the texts sorted under it, a search counted as many times as it was made. */
  count: number;
  sources: Partial<Record<VoiceSource, number>>;
  /** Up to three of the texts themselves. */
  examples: { source: VoiceSource; text: string; n: number; product?: string; stars?: number }[];
};

export type VoiceSummary = {
  /** When it was read, in seconds. */
  at: number;
  month: string;
  /** How many texts were read, by where they came from. */
  read: Partial<Record<VoiceSource, number>>;
  themes: VoiceTheme[];
  /**
   * The themes reviews are part of, picked before the themes above are cut to
   * MAX_THEMES (searches, counted as many times as they were made, can take
   * every place there), with up to three reviews as their examples. The
   * reviews page reads these. Missing on a summary made before they were kept.
   */
  reviewThemes?: VoiceTheme[];
  /** Texts that fit no theme said by two or more. */
  other: number;
};

export const DAYS = 90;
/**
 * The studio requests one summary click takes beyond its own, before it reads: one SMEMBERS of the products coming
 * soon, a HLEN for each of up to WAITLIST_VOICE_PRODUCTS of them and one LRANGE of the assistant's unanswered
 * questions, against a studio request's twenty commands (UNIT_COST.studio, tests/plan-cost-registry.ts).
 */
export const VOICE_EXTRA_STUDIO_UNITS = Math.ceil((1 + WAITLIST_VOICE_PRODUCTS + 1) / 20);
/** Fewer texts than this, and there is nothing worth sorting. */
export const MIN_TEXTS = 8;
/**
 * Time kept, after the model answers, to save the summary (one Redis
 * script, given up after REDIS_TIMEOUT_MS), within the request's cutoff.
 */
export const VOICE_DEADLINE_MARGIN_MS = 5_000;
/**
 * The least time the model is given. With less than this left after the
 * reading, beyond the margin, makeVoice answers "late" before the month's
 * job is taken: the platform's cut would otherwise fall after counting,
 * and the creator would lose a job for nothing (Revisor 1's note on #2621).
 */
export const VOICE_MODEL_MIN_MS = 15_000;
/** The most texts sent: the newest of each list, so one month's job stays small. */
export const MAX_TEXTS = 160;
const MAX_TEXT = 300;
export const MAX_THEMES = 6;
const MAX_TITLE = 60;
export const KEEP_SECONDS = 70 * 86_400;
/** One reading at a time: long enough for the texts to be gathered and the model's answer (45 seconds at most, lib/ai.ts). */
export const LOCK_SECONDS = 120;

const monthOf = (ms: number) => new Date(ms).toISOString().slice(0, 7);
const voiceKey = (statsId: string, month: string) => `nl:voice:${statsId}:${month}`;
const lockKey = (statsId: string) => `nl:voice:lock:${statsId}`;

/** Where examples may come from: every source whose writer, once deleted, is gone at the source too or was never named. */
const QUOTED = (source: VoiceSource) => source !== "cancel";

/**
 * The months a summary kept now may be of, the newest first, at most four. A
 * summary's month is taken when its reading begins, and it is written up to
 * LOCK_SECONDS later (perhaps in the next month), then kept KEEP_SECONDS from
 * that write; a minute more covers the step before the lock and the clocks.
 * Pure.
 */
export function keptMonths(now: number): string[] {
  const out: string[] = [];
  const date = new Date(now);
  for (let back = 0; ; back += 1) {
    const first = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - back, 1);
    const end = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - back + 1, 1);
    if (end <= now - (KEEP_SECONDS + LOCK_SECONDS + 60) * 1000) break;
    out.push(monthOf(first));
  }
  return out;
}

/** The bytes the reader's lock may hold (tests/store-data-registry.ts, nl:voice:lock:): its token and the marks below. */
export const VOICE_LOCK_MAX_BYTES = 128;

/**
 * A deleted review's words as the reader's lock holds them: the first 16 hex characters of their SHA-256, never the
 * words. Two different words sharing a mark only refuse a reading that did not need refusing, never keep one.
 */
export function voiceMark(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

/**
 * A review's words deleted or rewritten (forgetReviewWords; #5285 row #5087, Claude 1's LOW on #5087): a reading under
 * way is told which words went, so it is refused only when it quotes them, and its month's AI job is not lost for a
 * review it does not hold. KEYS[1] the lock; ARGV[1..n-1] the words' marks, ARGV[n] VOICE_LOCK_MAX_BYTES. The marks
 * are added to the lock, keeping its expiry: 0 when no reading holds it, 1 when marked; with no room left for them the
 * lock is deleted, as before this rule, and 2 says so. lib/redis-memory.ts runs it the same way.
 */
export const VOICE_FORGET = `-- marktmorgen:voice-forget:v1
local held = redis.call("GET", KEYS[1])
if not held then return 0 end
local add = ""
for i = 1, #ARGV - 1 do
  if not string.find(held .. add, "|" .. ARGV[i], 1, true) then add = add .. "|" .. ARGV[i] end
end
if add == "" then return 1 end
if #held + #add > tonumber(ARGV[#ARGV]) then
  redis.call("DEL", KEYS[1])
  return 2
end
redis.call("SET", KEYS[1], held .. add, "KEEPTTL")
return 1`;

/**
 * VOICE_FORGET as Upstash bills it, an upper bound: the EVAL and the 3 redis.call in its text (GET, then DEL or SET).
 * It replaced one DEL, so a review's deletion or rewrite pays 3 more (tests/voice-review-route-commands.test.ts).
 */
export const VOICE_FORGET_COMMANDS = 4;

/**
 * The summary written only while the reading's lock is still its own, and the lock let go with it, in one step (a
 * person's erasure deletes the lock): KEYS[1] the lock, KEYS[2] the summary; ARGV[1] the token, ARGV[2] the summary,
 * ARGV[3] its seconds, ARGV[4..] the marks of the review words it quotes (voiceMark). A lock still the reading's but
 * marked by VOICE_FORGET keeps the summary only when it quotes none of the marked words; when it quotes one, nothing
 * is written and the lock is let go. 1 when written, 0 when not. lib/redis-memory.ts runs it the same way.
 */
export const VOICE_KEEP = `-- marktmorgen:voice-keep:v2
local held = redis.call("GET", KEYS[1])
if not held then return 0 end
if held ~= ARGV[1] then
  if string.sub(held, 1, #ARGV[1] + 1) ~= ARGV[1] .. "|" then return 0 end
  for i = 4, #ARGV do
    if string.find(held, "|" .. ARGV[i], #ARGV[1] + 1, true) then
      redis.call("DEL", KEYS[1])
      return 0
    end
  end
end
redis.call("SET", KEYS[2], ARGV[2], "EX", ARGV[3])
redis.call("DEL", KEYS[1])
return 1`;

/**
 * The reading's lock let go, marked or not (VOICE_FORGET): KEYS[1] the lock, ARGV[1] the token. 1 when deleted, 0 when
 * it is no longer the reading's. lib/redis-memory.ts runs it the same way.
 */
export const VOICE_RELEASE = `-- marktmorgen:voice-release:v1
local held = redis.call("GET", KEYS[1])
if held == ARGV[1] or (held and string.sub(held, 1, #ARGV[1] + 1) == ARGV[1] .. "|") then return redis.call("DEL", KEYS[1]) end
return 0`;

/** The marks of every review's words a summary quotes, for VOICE_KEEP. Pure. */
export function quotedReviewMarks(summary: VoiceSummary): string[] {
  const marks = new Set<string>();
  for (const theme of [...summary.themes, ...(summary.reviewThemes ?? [])]) {
    for (const example of theme.examples) if (example.source === "review") marks.add(voiceMark(example.text));
  }
  return [...marks].sort();
}

const VOICE_FAILURE_MESSAGES: Record<VoiceSource | "save", string> = {
  cancel: "reading cancellation feedback for the customer summary failed",
  question: "reading customer questions for the customer summary failed",
  review: "reading customer reviews for the customer summary failed",
  search: "reading customer searches for the customer summary failed",
  assistant: "reading the store assistant's unanswered questions for the customer summary failed",
  waitlist: "reading coming-soon waitlists for the customer summary failed",
  save: "keeping the customer summary failed",
};

/** Logs only a fixed operation label: provider errors may contain customer text or request data. */
export function logVoiceFailure(kind: VoiceSource | "save", _error: unknown): void {
  console.error(VOICE_FAILURE_MESSAGES[kind]);
}

/**
 * A text as it may be sent: one line, short, with addresses, handles, phone
 * numbers and links taken out. Pure. The same rule as the reviews' summary
 * (cleanReviewText), so a web address without "http" or "www"
 * ("janesmith.dev") is a link too, as the privacy policy says (663 [HF1]);
 * cut at whole characters, never inside an emoji.
 */
export function cleanVoice(value: string, max = MAX_TEXT): string {
  return Array.from(cleanReviewText(value)).slice(0, max).join("");
}

/**
 * The text a waitlist of a product no longer in the store stands under (Claude 7 on #3731): the store's own product
 * index no longer lists it, so its name is gone for good, not unread. Its people are still counted, never named.
 */
export const REMOVED_WAITLIST_TEXT = "A product no longer in your store";

/**
 * The texts of the last 90 days, newest first in each list, numbered from 1,
 * and the lists whose read failed (rule 24): those are named, never taken for
 * lists with nothing in them. A product's title that cannot be read only
 * leaves the text without it.
 */
export async function gatherVoice(store: Store, now = Date.now()): Promise<{ items: VoiceItem[]; unread: VoiceSource[] }> {
  const since = Math.floor(now / 1000) - DAYS * 86_400;
  const items: Omit<VoiceItem, "id">[] = [];
  const unread: VoiceSource[] = [];
  const failed = (source: VoiceSource) => (error: unknown) => {
    logVoiceFailure(source, error);
    unread.push(source);
    return null;
  };
  let titlesRead = true;
  const titles = await readTitles(store).catch(() => {
    titlesRead = false;
    return new Map<string, string>();
  });
  const titleOf = (id: string) => (id === STORE_PAGE ? "the store page" : titles.get(id));

  if (store.stripeAccountId && sellsMemberships(store)) {
    const numbers = await membershipNumbers(store).catch(failed("cancel"));
    for (const c of numbers?.leaving?.recent ?? []) {
      if (c.at >= since) items.push({ source: "cancel", text: c.text, n: 1 });
    }
  }
  for (const q of (await missedQuestions(store, 50).catch(failed("question"))) ?? []) {
    if (q.at >= since) items.push({ source: "question", text: q.question, n: 1, product: titleOf(q.productId) });
  }
  // The Store assistant's own unanswered questions (95 [D2-DEMAND-RADAR]), read exactly: never who asked.
  for (const q of (await assistantMissedExact(store).catch(failed("assistant"))) ?? []) {
    if (q.at >= since) items.push({ source: "assistant", text: q.question, n: 1 });
  }
  const reviews = await studioReviews(store.statsId, { queue: false, offset: 0, limit: 100 }).catch(failed("review"));
  for (const r of reviews?.rows ?? []) {
    if (r.createdAt / 1000 >= since && r.text.trim()) items.push({ source: "review", text: r.text, n: 1, product: titleOf(r.productId), stars: r.rating });
  }
  const stats = await readStats(store, now).catch(failed("search"));
  if (stats) {
    for (const row of studioStats(store, stats, null, "none", []).searchMisses?.d90 ?? []) {
      if (row.name.trim()) items.push({ source: "search", text: row.name, n: Math.max(1, row.visits) });
    }
  }

  // Products coming soon that people joined the waitlist for (95 [D2-DEMAND-RADAR]): the name and how many, never who.
  // The product's name is the text. A product the store's own index still lists but whose name could not be read
  // leaves the waitlists unread, never left out (Codex T on #3731). A product the index no longer lists was removed
  // while its waitlist stayed: its name is gone for good, not unread, so its people are counted under
  // REMOVED_WAITLIST_TEXT and the summary can still be made (Claude 7 on #3731; before, one such product kept the
  // waitlists unread for good, and every press paid its units for an answer that could not change).
  const sizes = await waitlistSizes(store).catch(failed("waitlist"));
  const listed = new Set(productIds(store));
  const nameless = (w: { productId: string }) => listed.has(w.productId) && (!titlesRead || !titles.get(w.productId));
  if (sizes && sizes.some((w) => w.people > 0 && nameless(w))) unread.push("waitlist");
  else {
    let gone = 0;
    for (const w of sizes ?? []) {
      if (w.people <= 0) continue;
      if (!listed.has(w.productId)) gone += w.people;
      else items.push({ source: "waitlist", text: titles.get(w.productId) as string, n: w.people });
    }
    if (gone > 0) items.push({ source: "waitlist", text: REMOVED_WAITLIST_TEXT, n: gone });
  }

  const out: VoiceItem[] = [];
  for (const item of items) {
    const text = cleanVoice(item.text);
    if (text.replace(/\[(email|handle|link|number)\]/g, "").trim().length < 2) continue;
    out.push({ ...item, text, id: out.length + 1 });
    if (out.length >= MAX_TEXTS) break;
  }
  return { items: out, unread };
}

/** What the model is handed: each text by its number, where it came from, and nothing else. Pure. */
export function voicePrompt(items: VoiceItem[]): string {
  const where: Record<VoiceSource, string> = {
    cancel: "a member, when canceling",
    question: "a visitor's question the page could not answer",
    review: "a buyer's review",
    search: "words searched for on the store that found nothing",
    assistant: "a buyer's question the Store assistant could not answer",
    waitlist: "a product coming soon people joined the waitlist for",
  };
  return items
    .map((i) => `[${i.id}] (${where[i.source]}${i.product ? `, about ${cleanVoice(i.product, 80)}` : ""}${i.stars ? `, ${i.stars} of 5 stars` : ""}${i.n > 1 ? `, ${i.source === "waitlist" ? "joined" : "searched"} ${i.n} times` : ""}) ${i.text}`)
    .join("\n");
}

/**
 * The themes, from what the model returned: each with a short name and the
 * numbers of its texts. A number not handed to it, or already in an earlier
 * theme, is dropped; a theme left with fewer than two texts, or a name with a
 * figure in it, is dropped too. Counts and examples come from the texts. Pure.
 */
export function themesFrom(raw: Record<string, unknown> | null, items: VoiceItem[]): { themes: VoiceTheme[]; reviewThemes: VoiceTheme[]; other: number } {
  const byId = new Map(items.map((i) => [i.id, i]));
  const used = new Set<number>();
  const themes: VoiceTheme[] = [];
  const reviewThemes: VoiceTheme[] = [];
  const examplesOf = (list: VoiceItem[]) =>
    [...list]
      .sort((a, b) => b.n - a.n || a.id - b.id)
      .filter((i) => QUOTED(i.source))
      .slice(0, 3)
      .map((i) => ({ source: i.source, text: i.text, n: i.n, ...(i.product ? { product: i.product } : {}), ...(i.stars ? { stars: i.stars } : {}) }));
  const listed = Array.isArray(raw?.themes) ? (raw.themes as unknown[]) : [];
  for (const entry of listed) {
    if (!entry || typeof entry !== "object") continue;
    const value = entry as { title?: unknown; ids?: unknown };
    const title = typeof value.title === "string" ? value.title.replace(/\s+/g, " ").trim().slice(0, MAX_TITLE) : "";
    if (!title || /\d/.test(title)) continue;
    const ids = (Array.isArray(value.ids) ? value.ids : []).map(Number).filter((id) => Number.isInteger(id) && byId.has(id) && !used.has(id));
    const mine = [...new Set(ids)].map((id) => byId.get(id)!);
    if (mine.length < 2) continue;
    for (const item of mine) used.add(item.id);
    const sources: Partial<Record<VoiceSource, number>> = {};
    for (const item of mine) sources[item.source] = (sources[item.source] ?? 0) + item.n;
    const count = mine.reduce((sum, item) => sum + item.n, 0);
    themes.push({ title, count, sources, examples: examplesOf(mine) });
    const reviews = mine.filter((item) => item.source === "review");
    if (reviews.length) reviewThemes.push({ title, count, sources, examples: examplesOf(reviews) });
  }
  themes.sort((a, b) => b.count - a.count);
  reviewThemes.sort((a, b) => (b.sources.review ?? 0) - (a.sources.review ?? 0) || b.count - a.count);
  const kept = themes.slice(0, MAX_THEMES);
  const inKept = kept.reduce((sum, t) => sum + t.count, 0);
  const all = items.reduce((sum, i) => sum + i.n, 0);
  return { themes: kept, reviewThemes: reviewThemes.slice(0, MAX_THEMES), other: Math.max(0, all - inKept) };
}

/** How many texts of each kind were read. Pure. */
export function readBySource(items: VoiceItem[]): Partial<Record<VoiceSource, number>> {
  const out: Partial<Record<VoiceSource, number>> = {};
  for (const item of items) out[item.source] = (out[item.source] ?? 0) + item.n;
  return out;
}

/** A theme without the examples that may not be shown (a summary kept before they were left out). Pure. */
const quotedOnly = (theme: VoiceTheme): VoiceTheme => ({ ...theme, examples: (Array.isArray(theme.examples) ? theme.examples : []).filter((e) => QUOTED(e.source)) });

function parseSummary(raw: unknown): VoiceSummary | null {
  if (typeof raw !== "string") return null;
  try {
    const value = JSON.parse(raw) as VoiceSummary;
    if (!value || !Array.isArray(value.themes) || typeof value.month !== "string") return null;
    return { ...value, themes: value.themes.map(quotedOnly), ...(Array.isArray(value.reviewThemes) ? { reviewThemes: value.reviewThemes.map(quotedOnly) } : {}) };
  } catch {
    return null;
  }
}

/**
 * A person's erasure (lib/person-erasure.ts): every summary of the store that
 * may still be kept, and the lock of a reading under way, so that reading is
 * not kept (VOICE_KEEP). Run after their reviews went at their source; the
 * summary read again is made without them. Returns how many summaries went.
 */
export async function forgetVoicePerson(statsId: string | null, now = Date.now()): Promise<number> {
  if (!statsId || !isRedisConfigured()) return 0;
  const replies = repliesFor(
    await redisPipeline([
      ["DEL", lockKey(statsId)],
      ["DEL", ...keptMonths(now).map((month) => voiceKey(statsId, month))],
    ]),
    2,
  );
  // Both DELs' own counts only: any other answer throws (CX-123 rule 24), so the erasure is never reported done on it.
  const locked = countOf(replies?.[0]);
  const gone = countOf(replies?.[1]);
  if (locked === null || gone === null) throw new UnknownReplyError("the customer voice summaries deleted");
  return gone;
}

/**
 * A review its buyer deleted (app/api/store/review/route.ts; Claude 7's reviews hunt, 14 November 2026): every summary
 * kept for the store that quotes its words goes, and a reading under way is marked with them on its lock, so it is
 * kept only when it does not quote them (VOICE_KEEP). A summary that does not read (another reply than text or nothing) goes too, never kept on a guess. One
 * GET of each kept month, then at most one DEL. Returns how many summaries went.
 */
export async function forgetReviewWords(statsId: string | null, text: string, now = Date.now()): Promise<number> {
  const words = text.trim();
  if (!statsId || !words || !isRedisConfigured()) return 0;
  const quoted = new Set([words, cleanVoice(words)]);
  const keys = keptMonths(now).map((month) => voiceKey(statsId, month));
  // The reader's lock is marked first, before the summaries are read (Codex L-20261120-0948): a summary still being
  // built may hold these words while no month's summary is kept yet, and its VOICE_KEEP must then refuse it. Marked,
  // not deleted, so a reading that does not quote them is still kept (#5285 row #5087); no room, deleted as before.
  const marks = [...new Set([...quoted].map(voiceMark))];
  const replies = repliesFor(
    await redisPipeline([["EVAL", VOICE_FORGET, 1, lockKey(statsId), ...marks, VOICE_LOCK_MAX_BYTES], ...keys.map((key) => ["GET", key])]),
    keys.length + 1,
  );
  const marked = countOf(replies?.[0]);
  if (marked === null || marked > 2) throw new UnknownReplyError("marking the customer summary's reader before deleting review words");
  const gone = keys.filter((key, i) => {
    const raw = replies ? replies[i + 1] : undefined;
    if (raw === null) return false;
    const summary = parseSummary(raw);
    if (!summary) return true;
    return [...summary.themes, ...(summary.reviewThemes ?? [])].some((theme) => theme.examples.some((example) => example.source === "review" && quoted.has(example.text)));
  });
  if (!gone.length) return 0;
  // The DEL read exactly (CX-123 rule 24; Codex U and T): these summaries can answer at most gone.length. Anything
  // else is unknown and throws, so the review route schedules the retry, never "forgotten".
  const deleted = repliesFor(await redisPipeline([["DEL", ...gone]]), 1);
  const summaries = countOf(deleted?.[0]);
  if (summaries === null || summaries > gone.length) {
    throw new UnknownReplyError("deleting the summaries that quote the deleted review words");
  }
  return summaries;
}

/** This month's summary, or last month's while this month has none yet. */
export async function readVoice(store: Store, now = Date.now()): Promise<VoiceSummary | null> {
  if (!store.statsId || !isRedisConfigured()) return null;
  const date = new Date(now);
  const last = monthOf(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 1, 1));
  const [mine, before] = await redisPipeline([
    ["GET", voiceKey(store.statsId, monthOf(now))],
    ["GET", voiceKey(store.statsId, last)],
  ]);
  return parseSummary(mine) ?? parseSummary(before);
}

export type VoiceResult =
  | { ok: true; summary: VoiceSummary; fresh: boolean; left: number | null }
  | { ok: false; reason: "few" | "unread" | "busy" | "off" | "used" | "failed" | "changed" | "late"; texts?: number; unread?: VoiceSource[] }
  // The studio requests the lists' reads are paid with could not be taken: their own refusal and words (review of #3731).
  | { ok: false; reason: "studio"; refused: string; message: string };

/** Takes what the lists' reads cost (the route's countStudio), just before they are read. */
export type VoicePay = () => Promise<{ ok: true } | { ok: false; reason: string; message: string }>;

/**
 * This month's summary: the one already made, or, when there is none and
 * enough to sort, made now as one of the month's AI jobs.
 */
export async function makeVoice(store: Store, now = Date.now(), pay?: VoicePay): Promise<VoiceResult> {
  if (!store.statsId || !isRedisConfigured()) return { ok: false, reason: "off" };
  const month = monthOf(now);
  const [kept] = await redisPipeline([["GET", voiceKey(store.statsId, month)]]);
  const already = parseSummary(kept);
  if (already) return { ok: true, summary: already, fresh: false, left: null };
  const held = await takeLock(lockKey(store.statsId), LOCK_SECONDS, 0).catch((error: unknown) => {
    if (error instanceof LockBusyError) return null;
    throw error;
  });
  if (!held) return { ok: false, reason: "busy" };
  try {
    // The lists' reads are paid for just before they are read: never for a summary already kept this month, nor
    // while another reading holds the lock (MR; Claude 1's LOW on #3731). Refused: nothing is read.
    if (pay) {
      const paid = await pay();
      if (!paid.ok) return { ok: false, reason: "studio", refused: paid.reason, message: paid.message };
    }
    const { items, unread } = await gatherVoice(store, now);
    // A list unread: no summary from part of what customers said, since it would stand for the whole month, and
    // too few is then not known to be few. Nothing is asked or counted, so the creator can try again.
    if (unread.length) return { ok: false, reason: "unread", unread, texts: items.length };
    if (items.length < MIN_TEXTS) return { ok: false, reason: "few", texts: items.length };
    // Inside the request's cutoff (the route's withCutoff), the model gets the time left less the
    // margin to save the summary; with too little left, nothing is counted (VOICE_MODEL_MIN_MS).
    const room = timeLeft() - VOICE_DEADLINE_MARGIN_MS;
    if (room < VOICE_MODEL_MIN_MS) return { ok: false, reason: "late" };
    // Never longer than askModel's own limit (45 s), which applies when the room is larger.
    const modelMs = room < 45_000 ? room : undefined;
    const done = await counted(store, now, async () => {
      const system = [
        "You sort what an online store's customers wrote into the few themes they repeat.",
        "You are given numbered texts: words members wrote when canceling, questions a product page or the store's assistant could not answer, reviews, words searched for on the store that found nothing, and products coming soon with how many are on their waitlists.",
        `Group texts that say the same thing into at most ${MAX_THEMES} themes. A theme needs at least two texts. Leave out texts that fit no theme. Each text goes in one theme at most.`,
        "Name each theme in plain American English, at most 8 words, saying what customers said or wanted (for example: \"Wants a printable version\", \"Price feels high for what is inside\"). No numbers in a name, no judgment of the customers, nothing that is not in the texts.",
        "Return only a JSON object: {\"themes\": [{\"title\": string, \"ids\": [numbers of its texts]}]}, the most repeated theme first.",
      ].join("\n\n");
      const reply = await askModel(store, system, voicePrompt(items), 900, answerModel(), modelMs);
      const json = reply ? jsonIn(reply) : null;
      if (!json) return null;
      const sorted = themesFrom(json, items);
      const summary: VoiceSummary = { at: Math.floor(now / 1000), month, read: readBySource(items), themes: sorted.themes, reviewThemes: sorted.reviewThemes, other: sorted.other };
      return summary;
    });
    if (!done.ok) return { ok: false, reason: done.reason === "notes" ? "failed" : done.reason };
    // Kept, and shown, only when nobody was deleted from the store while it was read (forgetVoicePerson took the lock).
    // The job is counted by now: a write that cannot be made says so with "changed", whose words say it counted.
    const kept = await redisPipeline([["EVAL", VOICE_KEEP, 2, held.key, voiceKey(store.statsId, month), held.token, JSON.stringify(done.value), KEEP_SECONDS, ...quotedReviewMarks(done.value)]]).catch((error: unknown) => {
      logVoiceFailure("save", error);
      return null;
    });
    if (!Array.isArray(kept) || kept[0] !== 1) return { ok: false, reason: "changed" };
    return { ok: true, summary: done.value, fresh: true, left: done.left };
  } finally {
    // Let go even when a deletion marked it (VOICE_FORGET), so the next reading is not left busy behind it.
    await redisPipeline([["EVAL", VOICE_RELEASE, 1, held.key, held.token]]).catch(() => undefined);
  }
}
