/**
 * What a press of Play on a lesson video leaves behind (app/api/store/course/play/route.ts), so that the frame is
 * drawn only after it, and a reload does not hold the time again:
 *
 *   nl:learn:play:<ticket>     the player a press got, for the page the browser is sent back to: taken once, and only
 *                              for the lesson video it was got for
 *   nl:learn:playing:<hash>    a signed-in person's live token in one store, or the claim of the press that is getting
 *                              one: the same lesson is given that token again, and another lesson is told one of
 *                              theirs is playing (the owner's decision of 11 November 2026)
 *
 * The token is the video service's, good until its own end whatever is kept here. A ticket in any other shape is
 * nothing kept; a person's place in any other shape is taken, and gives the press neither a token nor a claim.
 */
import { createHash, randomBytes } from "node:crypto";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { STREAM_PLAYER_ORIGIN } from "@/lib/stream-rules";
import { PLAY_CLAIM_POLL_MS, PLAY_CLAIM_READS, PLAY_CLAIM_SECONDS, PLAY_REUSE_MIN_SECONDS, PLAY_TICKET_SECONDS } from "@/lib/lesson-play-rules";

export type KeptPlayer = { src: string; width: number; height: number };
/** A person's live token in a store: the lesson video it is for, and the second it stops being good. */
export type LivePlayer = { pathname: string; expires: number; player: KeptPlayer };

const ticketKey = (ticket: string) => `nl:learn:play:${ticket}`;
// One a person a store: the store's video folder, not the lesson's video.
const playingKey = (who: string, folder: string) => `nl:learn:playing:${createHash("sha256").update(`${who}\n${folder}`).digest("hex").slice(0, 40)}`;
const TICKET = /^[0-9a-f]{24}$/;

/** Whether a ticket in a page's address has the shape of one. */
export const isPlayTicket = (value: unknown): value is string => typeof value === "string" && TICKET.test(value);

/** The second a player's token stops being good, from its own address; null for anything else. */
function expiresOf(src: string): number | null {
  try {
    const url = new URL(src);
    if (url.origin !== STREAM_PLAYER_ORIGIN || !url.pathname.startsWith("/embed/")) return null;
    const raw = url.searchParams.get("expires") ?? "";
    return /^[1-9][0-9]{0,11}$/.test(raw) ? Number(raw) : null;
  } catch {
    return null;
  }
}

/** A kept player, only in its exact shape, and only for `pathname` (any, when null), with at least `minLeft` seconds of its token left. */
function keptOf(raw: unknown, pathname: string | null, minLeft: number, now: number): LivePlayer | null {
  if (typeof raw !== "string" || raw.length > 4_096) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const { p, src, width, height } = value as Record<string, unknown>;
  if (typeof p !== "string" || (pathname !== null && p !== pathname) || typeof src !== "string") return null;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || (width as number) < 1 || (height as number) < 1) return null;
  const expires = expiresOf(src);
  if (expires === null || expires - Math.floor(now / 1000) < minLeft) return null;
  return { pathname: p, expires, player: { src, width: width as number, height: height as number } };
}

/**
 * Keeps a press's player for the page the browser is sent back to: a new ticket, or null when it could not be kept
 * for certain (the page then says the video could not be loaded; what was held goes back at a reading).
 */
export async function keepPlayTicket(pathname: string, player: KeptPlayer): Promise<string | null> {
  if (!isRedisConfigured()) return null;
  const ticket = randomBytes(12).toString("hex");
  try {
    const [reply] = await redisPipeline([["SET", ticketKey(ticket), JSON.stringify({ p: pathname, ...player }), "EX", PLAY_TICKET_SECONDS, "NX"]]);
    return reply === "OK" ? ticket : null;
  } catch (error) {
    console.error("could not keep a lesson video's ticket", error);
    return null;
  }
}

/** The player a ticket holds, taken once, only for `pathname`; null for anything else. */
export async function takePlayTicket(ticket: unknown, pathname: string, now = Date.now()): Promise<KeptPlayer | null> {
  if (!isRedisConfigured() || !isPlayTicket(ticket)) return null;
  try {
    const [raw] = await redisPipeline([["GETDEL", ticketKey(ticket)]]);
    return keptOf(raw, pathname, 1, now)?.player ?? null;
  } catch (error) {
    console.error("could not read a lesson video's ticket", error);
    return null;
  }
}

/**
 * A signed-in person's place to hold in a store, one at a time:
 *
 *   { live }   their token, still good for PLAY_REUSE_MIN_SECONDS: nothing is held for this press;
 *   { claim }  none, and the place is claimed for this press, which then calls keepPlaying or dropPlayingClaim;
 *   null       another press of theirs is getting one and gave none within PLAY_CLAIM_WAIT_MS, or it cannot be read.
 */
export async function claimPlaying(who: string, folder: string, now = Date.now()): Promise<{ live: LivePlayer } | { claim: string } | null> {
  if (!isRedisConfigured() || !who || !folder) return null;
  const key = playingKey(who, folder);
  const claim = `claim:${randomBytes(12).toString("hex")}`;
  try {
    for (let read = 0; read <= PLAY_CLAIM_READS; read += 1) {
      if (read > 0) await new Promise((resolve) => setTimeout(resolve, PLAY_CLAIM_POLL_MS));
      const [raw] = await redisPipeline([["GET", key]]);
      const live = keptOf(raw, null, PLAY_REUSE_MIN_SECONDS, now + read * PLAY_CLAIM_POLL_MS);
      if (live) return { live };
      if (raw !== null) continue;
      const [set] = await redisPipeline([["SET", key, claim, "EX", PLAY_CLAIM_SECONDS, "NX"]]);
      if (set === "OK") return { claim };
    }
  } catch (error) {
    console.error("could not read or claim a viewer's lesson video token", error);
  }
  return null;
}

/**
 * KEYS[1] a person's place in a store, ARGV[1] the claim a press holds it with, ARGV[2] its token ("" to let it go),
 * ARGV[3] the token's seconds: let go or replaced only while it still holds that claim, so a press whose claim ran
 * out never touches another press's. 1 when done, else 0.
 */
const PLAYING_IF = `-- marktmorgen:lesson-playing-if:v1
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
if ARGV[2] == "" then return redis.call("DEL", KEYS[1]) end
redis.call("SET", KEYS[1], ARGV[2], "EX", tonumber(ARGV[3]))
return 1`;

/** Lets a claim go when its press signed no token, only while it is still that claim. Best effort: it ends in PLAY_CLAIM_SECONDS. */
export async function dropPlayingClaim(who: string, folder: string, claim: string): Promise<void> {
  if (!isRedisConfigured() || !who || !folder || !claim.startsWith("claim:")) return;
  try {
    await redisPipeline([["EVAL", PLAYING_IF, 1, playingKey(who, folder), claim, "", 0]]);
  } catch (error) {
    console.error("could not let a viewer's claim to hold go; it ends on its own", error);
  }
}

/**
 * Keeps a signed-in person's live token in place of the claim its press holds, until it has PLAY_REUSE_MIN_SECONDS
 * left; a token too short to keep lets the claim go. Answers whether it was kept.
 */
export async function keepPlaying(who: string, folder: string, claim: string, pathname: string, player: KeptPlayer, now = Date.now()): Promise<boolean> {
  if (!isRedisConfigured() || !who || !folder || !claim.startsWith("claim:")) return false;
  const expires = expiresOf(player.src);
  const seconds = expires === null ? 0 : expires - Math.floor(now / 1000) - PLAY_REUSE_MIN_SECONDS;
  const next = seconds < 1 ? "" : JSON.stringify({ p: pathname, ...player });
  try {
    const [reply] = await redisPipeline([["EVAL", PLAYING_IF, 1, playingKey(who, folder), claim, next, Math.max(seconds, 0)]]);
    return next !== "" && reply === 1;
  } catch (error) {
    console.error("could not keep a lesson video's token for its viewer", error);
    return false;
  }
}
