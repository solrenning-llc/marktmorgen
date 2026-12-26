/**
 * A store's own Google Calendar or Zoom account, connected with OAuth, so a
 * meeting can be made on it for every booking (lib/meet-links.ts).
 *
 * Both are off, and nothing about them is shown anywhere, until the owner of
 * the deployment sets the keys of the Google and Zoom apps
 * (lib/meet-providers.ts, isConfigured). Only the store's owner and Admins
 * connect or disconnect one ("settings", lib/team-roles.ts), and each change
 * is reported to the owner's inbox (lib/account-notice.ts).
 *
 * Connecting, step by step:
 *
 *   1. The studio posts to /api/integrations/<provider>/start. A state value
 *      (32 random bytes) and a PKCE verifier are made and kept here for ten
 *      minutes, bound to the signed-in session (by a hash of its cookie),
 *      the person, and the store and its role check; the person is sent to
 *      the provider's consent page with the state and the verifier's hash.
 *   2. The provider sends them back to the fixed callback address with a
 *      code and the state. The state is taken (GETDEL: once only), and it
 *      must have been made for this very session and person, who must still
 *      be allowed "settings" on that same store. Only then is the code traded
 *      for tokens, with the verifier, and the connection written.
 *
 * Tokens are sealed at rest with lib/secret-box.ts, bound to the store and
 * the provider, and never leave the server: the studio sees the account's
 * address, when it was connected, and whether it still works. An access
 * token is renewed from the refresh token a minute before it runs out, under
 * a lock, since Zoom hands out a new refresh token each time and the old one
 * stops working. Connecting, disconnecting and Zoom's uninstall notice take
 * the same lock, and a renewal writes only while it still holds it, so a
 * renewal that was under way can never bring back a connection that was
 * just ended, nor write an old account over a new one. A refresh the provider refuses (the creator withdrew access
 * in their Google or Zoom account, or the app was removed) marks the
 * connection broken: bookings fall back to the creator's own link or a
 * private room, the studio says so, and the owner is emailed once.
 *
 * Disconnecting gives the refresh token back to the provider (revoke), so
 * access ends on their side too, and deletes everything kept here. Google's
 * and Zoom's revoke end the account's whole grant to us, so it is sent only
 * when no other store, and no team host's own calendar, is connected to that
 * account (grantUse, issue #4011). Meetings already made stay in the
 * creator's calendar and keep working.
 *
 *   nl:meet:conn:<statsId>:<provider>   the connection
 *   nl:meet:conn:hosts:google:h:<host id>   one team host's own Google
 *                                       Calendar (lib/host-calendar.ts): the
 *                                       same rules, connected by that person
 *                                       for themselves, with the scopes a
 *                                       host's sync needs (GOOGLE_HOST_SCOPES).
 *                                       It is the person's, not a store's: every
 *                                       store they host on uses the one connection,
 *                                       whatever `statsId` the caller passes.
 *   nl:meet:state:<hash>                one consent in progress, ten minutes
 *   nl:meet:user:<provider>:<hash>      who is connected to a Google or Zoom account: each store's stats id, and
 *                                       `h:<host id>` for a team host's own calendar. For Zoom's uninstall
 *                                       notice, and to know whether an account's grant is still used
 *   nl:meet:gone:<provider>:<hash>      when Zoom last told us a user removed the app, a day: a consent
 *                                       flow begun before it keeps nothing (KEEP_UNLESS_GONE)
 *   nl:meet:log:<statsId>               the store's last problems, newest first
 */
import { createHash, randomBytes } from "node:crypto";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { UnknownReplyError, countOf, repliesFor, stringList } from "@/lib/redis-reply";
import * as exactReply from "@/lib/redis-reply";
import { type Held, LockBusyError, holdLock, withLock } from "@/lib/redis-lock";
import { WRITE_LIVE } from "@/lib/storage-reservations";
import { StorePlaceUnknownError, storeLiveFence, whereStoreIs } from "@/lib/store-live-cache";
import { pushIfStoreLive, type StoreLiveFence } from "@/lib/live-fence";
import { canSeal, seal, unseal } from "@/lib/secret-box";
import { type MeetProvider, MEET_NAMES, isMeetProvider } from "@/lib/call-setup";
import {
  type Account,
  ProviderError,
  type Tokens,
  configuredProviders,
  offeredProviders,
  type OfferedTo,
  consentUrl,
  exchangeCode,
  isConfigured,
  pkcePair,
  lockWait,
  refreshTokens,
  revoke,
} from "@/lib/meet-providers";
import type { Store } from "@/lib/store";
import { type Member, readTeamMembers } from "@/lib/team";
import { can } from "@/lib/team-roles";
import { hostId } from "@/lib/host-claims";

/** What a provider is called in the studio: the account, not the meeting. */
export const ACCOUNT_NAMES: Record<MeetProvider, string> = { google: "Google Calendar", zoom: "Zoom" };
export { MEET_NAMES };

const STATE_SECONDS = 600;
/**
 * The longest a consent flow may run, from beginConsent to the write that keeps its connection: the state is taken
 * within STATE_SECONDS (takeConsent), and the calls to the provider after it are each bounded. A flow older than
 * this keeps nothing, so a deletion's mark, kept GONE_SECONDS, always outlasts every flow it has to stop.
 */
const FLOW_MS = 2 * STATE_SECONDS * 1000;
/** How long a deletion's mark is kept (forgetUser): far longer than any flow it has to stop (FLOW_MS). */
const GONE_SECONDS = 86_400;
/**
 * The room left for the clocks of two servers (the one that began the flow and the one Zoom's notice reached): a
 * flow is taken as begun before a deletion unless it began more than this after it. A reconnection begun within it
 * is refused, honestly ("removed"), and can simply be made again a few seconds later.
 */
const GONE_MARGIN_MS = 10_000;
const LOG_SIZE = 20;
const LOG_SECONDS = 30 * 86_400;

type Connection = {
  provider: MeetProvider;
  account: Account;
  /** Sealed. */
  access: string;
  expires: number;
  /** Sealed. */
  refresh: string;
  scope: string;
  connectedAt: number;
  /**
   * When its consent flow began (beginConsent), in milliseconds, our clock; 0 for a connection kept before this was
   * written. A removal notice keeps only a connection whose flow began after the removal (Claude 7 on #3333).
   */
  startedAt: number;
  /** Who connected it: their sign-in address. */
  by: string;
  /** The store's owner and address when it was connected, for a notice sent without the store at hand (Zoom's uninstall). */
  owner: { email: string; handle: string };
  /** Why it stopped working, in words; empty while it works. */
  broken: string;
  brokenAt: number;
};

/** A connection's place: the store's own (`host` empty), or one team host's own, shared by every store. */
const slot = (host: string) => (host ? `:h:${host}` : "");
const space = (statsId: string, host: string) => (host ? "hosts" : statsId);
const connKey = (statsId: string, provider: MeetProvider, host = "") => `nl:meet:conn:${space(statsId, host)}:${provider}${slot(host)}`;
/** The test meeting a creator made to check a connection (lib/meet-test.ts): forgotten with the connection it was made on. */
export const testKey = (statsId: string, provider: MeetProvider) => `nl:meet:test:${statsId}:${provider}`;
const refreshLockKey = (statsId: string, provider: MeetProvider, host = "") => `nl:meet:refresh:${space(statsId, host)}:${provider}${slot(host)}`;
const hash = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 40);
const stateKey = (state: string) => `nl:meet:state:${hash(`meet-state:${state}`)}`;
const userKey = (provider: MeetProvider, id: string) => `nl:meet:user:${provider}:${hash(`meet-user:${provider}:${id}`)}`;
/** When the provider last told us this account removed the app (forgetUser), a day: a consent flow begun before keeps nothing. */
const goneKey = (provider: MeetProvider, id: string) => `nl:meet:gone:${provider}:${hash(`meet-gone:${provider}:${id}`)}`;
const logKey = (statsId: string) => `nl:meet:log:${statsId}`;
const context = (statsId: string, provider: MeetProvider, part: "access" | "refresh", host = "") =>
  host ? `meet|hosts|${provider}|h:${host}|${part}` : `meet|${statsId}|${provider}|${part}`;

function parseConnection(raw: unknown, provider: MeetProvider): Connection | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<Connection>;
    if (v.provider !== provider || !v.account || typeof v.account.id !== "string" || typeof v.refresh !== "string") return null;
    return {
      provider,
      account: { id: v.account.id, email: String(v.account.email ?? ""), name: String(v.account.name ?? "") },
      access: typeof v.access === "string" ? v.access : "",
      expires: Number(v.expires) || 0,
      refresh: v.refresh,
      scope: typeof v.scope === "string" ? v.scope : "",
      connectedAt: Number(v.connectedAt) || 0,
      startedAt: Number.isSafeInteger(v.startedAt) && Number(v.startedAt) > 0 ? Number(v.startedAt) : 0,
      by: typeof v.by === "string" ? v.by : "",
      owner: { email: String(v.owner?.email ?? ""), handle: String(v.owner?.handle ?? "") },
      broken: typeof v.broken === "string" ? v.broken : "",
      brokenAt: Number(v.brokenAt) || 0,
    };
  } catch {
    return null;
  }
}

/**
 * A connection from what GET answered at its key (CX-123 rule 24): null for
 * a confirmed none (the slot answered null), and for text kept there that is
 * not a connection (damaged: nothing in it can be used, and connecting again
 * replaces it). Any other reply (a number, true, a list, an object, nothing)
 * is unknown and throws, so no screen asks to connect again, no booking is
 * refused as "not connected", and nothing is disconnected, forgotten or
 * written over a connection that may be there.
 */
function connectionFrom(reply: unknown, provider: MeetProvider): Connection | null {
  if (reply !== null && typeof reply !== "string") throw new exactReply.UnknownReplyError("a meeting connection");
  return parseConnection(reply, provider);
}

async function readConnection(statsId: string, provider: MeetProvider, host = ""): Promise<Connection | null> {
  if (!isRedisConfigured()) return null;
  // One reply for the one command, or unknown.
  const replies = exactReply.repliesFor(await redisPipeline([["GET", connKey(statsId, provider, host)]]), 1);
  if (!replies) throw new exactReply.UnknownReplyError("a meeting connection");
  return connectionFrom(replies[0], provider);
}

/** A team host's own Google Calendar connection, as their studio page shows it, with what it was granted. */
export async function hostConnectionView(statsId: string, host: string): Promise<(ConnectionView & { scope: string }) | null> {
  const c = await readConnection(statsId, "google", host);
  return c ? { ...viewOf(c), scope: c.scope } : null;
}

/** Where a host's own Google connection is kept, so a team's page can read every host's in one command (lib/host-calendar.ts, prefetchHosts). */
export function hostConnectionKey(statsId: string, host: string): string {
  return connKey(statsId, "google", host);
}

/** The same view as hostConnectionView, from what was read at hostConnectionKey. */
export function hostConnectionFrom(raw: unknown): (ConnectionView & { scope: string }) | null {
  const c = parseConnection(raw, "google");
  return c ? { ...viewOf(c), scope: c.scope } : null;
}

// ---- What the studio shows ---------------------------------------------------

export type ConnectionView = {
  provider: MeetProvider;
  /** The address, or the name, of the account connected. */
  account: string;
  connectedAt: number;
  by: string;
  /** Why it stopped working; empty while it works. */
  broken: string;
};

/**
 * What disconnect answers for a connection that read as one: its view, and
 * `providerAccessRemoved: false` only when the provider did not confirm that
 * it took the access back (refused, failed, or no token opened). Absent when
 * it confirmed, so nothing changes then.
 */
export type DisconnectedView = ConnectionView & { providerAccessRemoved?: false };

/**
 * Why a grant was kept at the provider on purpose, never asked back (issue #4011): "shared", another store or a team
 * host's own calendar is connected to the same account; "unchecked", whether one is could not be read;
 * "gone", nothing was connected any more (an earlier try may have stopped after forgetting it), so nobody was asked.
 */
export type GrantKept = "shared" | "unchecked" | "gone";

/**
 * What a disconnect request found, for the routes: the view (null when none
 * read as one), and `providerAccessRemoved`, true only when the provider
 * confirmed the give-back in this very request. False when it did not, when a
 * damaged record held no access to give back, and when nothing was there: an
 * earlier try may have stopped after forgetting it here with its answer lost,
 * so whether the provider took it back can no longer be known, and is never
 * said (G review 5815599962). `grantKept` only when the provider was not
 * asked at all, and why.
 */
export type DisconnectOutcome = { view: DisconnectedView | null; providerAccessRemoved: boolean; grantKept?: GrantKept };

export type MeetProblem = { at: number; provider: MeetProvider; what: string; error: string };

export type MeetView = {
  /** Configured providers, or retained connections in the settings-only view. */
  providers: MeetProvider[];
  connected: Partial<Record<MeetProvider, ConnectionView>>;
  problems: MeetProblem[];
};

function viewOf(c: Connection): ConnectionView {
  const view = { provider: c.provider, account: c.account.email || c.account.name || "your account", connectedAt: c.connectedAt, by: c.by, broken: c.broken };
  ownerWhenConnected.set(view, c.owner.email);
  return view;
}

/** The store owner's address a view's connection was made for (makerRefusal), kept off the view itself, so nothing more reaches the studio. */
const ownerWhenConnected = new WeakMap<ConnectionView, string>();

/** Which configured accounts can serve bookings. Disabled providers stay excluded. */
export async function meetView(statsId: string | null, sid?: OfferedTo, review = false): Promise<MeetView> {
  const configured = configuredProviders();
  const offered = sid === undefined ? configured : offeredProviders(sid, review);
  return withMakers(await readMeetingView(statsId, configured, offered), sid);
}

/** Settings alone also show retained disabled connections, so consent can be
 * withdrawn. Never use this view to select a provider for new bookings. */
export async function meetSettingsView(statsId: string | null, sid: OfferedTo, review = false): Promise<MeetView> {
  return withMakers(await readMeetingView(statsId, ["google", "zoom"], offeredProviders(sid, review)), sid);
}

/** At most two connection reads and one bounded problem-list read. */
async function readMeetingView(statsId: string | null, candidates: MeetProvider[], offered: MeetProvider[]): Promise<MeetView> {
  if (!candidates.length || !statsId || !isRedisConfigured()) return { providers: offered, connected: {}, problems: [] };
  // Read exactly (CX-123 rule 24): a reply of another shape throws, so the
  // studio says it could not check, never that nothing is connected.
  const replies = exactReply.repliesFor(
    await redisPipeline([...candidates.map((p) => ["GET", connKey(statsId, p)]), ["LRANGE", logKey(statsId), 0, LOG_SIZE - 1]]),
    candidates.length + 1,
  );
  if (!replies) throw new exactReply.UnknownReplyError("the meeting connections");
  const connected: MeetView["connected"] = {};
  candidates.forEach((p, i) => {
    const c = connectionFrom(replies[i], p);
    if (c) connected[p] = viewOf(c);
  });
  const log = exactReply.stringList(replies[candidates.length]);
  if (!log) throw new exactReply.UnknownReplyError("the meeting problems");
  const providers = candidates.filter((p) => offered.includes(p) || connected[p]);
  const problems: MeetProblem[] = [];
  for (const raw of log) {
    try {
      const v = JSON.parse(raw) as MeetProblem;
      if (isMeetProvider(v.provider) && typeof v.what === "string" && typeof v.error === "string") problems.push(v);
    } catch {
      // Skipped.
    }
  }
  return { providers, connected, problems };
}

/** Which providers a store can have meetings made on right now: switched on, connected, working. */
export async function usableProviders(statsId: string | null): Promise<MeetProvider[]> {
  const view = await meetView(statsId);
  return view.providers.filter((p) => view.connected[p] && !view.connected[p]?.broken);
}

/**
 * Writes down a problem for the studio's list, only while the store is live: `what` may name a buyer, and must not
 * come back after the store's erasure (#5230). Never throws.
 */
export async function logProblem(store: Pick<Store, "email" | "sid" | "extra" | "statsId">, provider: MeetProvider, what: string, error: string): Promise<void> {
  if (!store.statsId || !isRedisConfigured()) return;
  const entry: MeetProblem = { at: Date.now(), provider, what: what.slice(0, 200), error: error.slice(0, 300) };
  const list = logKey(store.statsId);
  await whereStoreIs(store, (fence) => pushIfStoreLive(fence, list, JSON.stringify(entry), LOG_SIZE, LOG_SECONDS)).catch(() => {});
}

// ---- Connecting --------------------------------------------------------------

type Pending = { provider: MeetProvider; statsId: string; sid: string; session: string; email: string; verifier: string; at: number; host?: string };

/**
 * Starts a consent: keeps the state and the verifier, bound to this session,
 * person and store, and says where to send the person.
 */
export async function beginConsent(
  provider: MeetProvider,
  input: { statsId: string; sid: string; sessionCookie: string; email: string; host?: string; scopes?: string[] },
): Promise<string> {
  const state = randomBytes(32).toString("base64url");
  const { verifier, challenge } = pkcePair();
  const pending: Pending = {
    provider,
    statsId: input.statsId,
    sid: input.sid,
    session: hash(`meet-session:${input.sessionCookie}`),
    email: input.email.toLowerCase(),
    verifier,
    at: Date.now(),
    ...(input.host ? { host: input.host } : {}),
  };
  await redisPipeline([["SET", stateKey(state), JSON.stringify(pending), "EX", STATE_SECONDS]]);
  return consentUrl(provider, state, challenge, input.scopes);
}

/**
 * Takes the consent a state names, once, if it was made for this session
 * and person and this provider. Null for anything else, and the state is
 * spent either way.
 */
export async function takeConsent(
  provider: MeetProvider,
  state: string,
  input: { sessionCookie: string; email: string },
): Promise<{ statsId: string; sid: string; verifier: string; host: string; at: number } | null> {
  if (!/^[A-Za-z0-9_-]{40,64}$/.test(state) || !isRedisConfigured()) return null;
  const [raw] = await redisPipeline([["GETDEL", stateKey(state)]]);
  if (typeof raw !== "string") return null;
  try {
    const p = JSON.parse(raw) as Pending;
    if (p.provider !== provider) return null;
    if (p.session !== hash(`meet-session:${input.sessionCookie}`)) return null;
    if (p.email !== input.email.toLowerCase()) return null;
    if (Date.now() - p.at > STATE_SECONDS * 1000) return null;
    if (!Number.isSafeInteger(p.at) || p.at <= 0) return null;
    return { statsId: p.statsId, sid: p.sid, verifier: p.verifier, host: typeof p.host === "string" && /^[0-9a-f]{24}$/.test(p.host) ? p.host : "", at: p.at };
  } catch {
    return null;
  }
}

export type ConnectResult =
  | { ok: true; view: ConnectionView; replaced: boolean }
  | { ok: false; error: "scope" | "refused" | "account" | "seal" | "expired" | "removed" };

/** Whether a flow begun at `startedAt` (milliseconds) is still young enough to keep its connection (FLOW_MS). */
const flowFresh = (startedAt: number): boolean => {
  const age = Date.now() - startedAt;
  return Number.isSafeInteger(startedAt) && startedAt > GONE_MARGIN_MS && age <= FLOW_MS && age >= -GONE_MARGIN_MS;
};

/**
 * Trades the code for tokens and keeps the connection, sealed.
 *
 * Zoom's notice that the person removed the app (forgetUser) may land at any moment of this flow. So a store's
 * connection is kept only in one step with a check of that account's deletion mark (KEEP_UNLESS_GONE): a deletion
 * confirmed at or after the flow began (`startedAt`, from beginConsent, less GONE_MARGIN_MS for the clocks of two
 * servers) keeps nothing, gives the access back and says so ("removed"). The flow's start, not the consent on the
 * provider's page, is the line, because the consent's own moment is not known here: a deletion between the two is
 * taken as the later word. A flow begun after the deletion (by more than the margin) is the person's new choice and
 * connects. A flow older than FLOW_MS keeps nothing ("expired"), so the mark, kept GONE_SECONDS, outlasts every
 * flow it has to stop.
 *
 * The store's erasure may land there too: nothing is kept for a store that is gone or being erased (`store`, checked in
 * the same step as the write; #5229, Codex L), the access goes back, and the answer is "expired".
 */
export async function finishConsent(
  provider: MeetProvider,
  input: {
    statsId: string;
    /** The store the consent was started for, whose connection it is. */
    store: Pick<Store, "email" | "sid" | "extra" | "statsId">;
    code: string;
    verifier: string;
    by: string;
    owner: { email: string; handle: string };
    host?: string;
    /** When the consent flow began (beginConsent; takeConsent's `at`), in milliseconds. */
    startedAt: number;
  },
): Promise<ConnectResult> {
  if (!canSeal()) return { ok: false, error: "seal" };
  if (!flowFresh(input.startedAt)) return { ok: false, error: "expired" };
  const traded = await exchangeCode(provider, input.code, input.verifier);
  if ("error" in traded) {
    if (traded.unkept) await giveUnkeptBack(provider, traded.unkept);
    return { ok: false, error: traded.error };
  }
  // Written under the renewal lock, so a renewal of the connection this
  // replaces cannot land over it a moment later.
  try {
    return await withLock(refreshLockKey(input.statsId, provider, input.host ?? ""), 20, 9_000, (held) => keepConnection(provider, input, traded, held));
  } catch (error) {
    // Not kept: what Google or Zoom just gave is given back rather than left
    // granted with nothing here that knows of it. An earlier connection that
    // could not be read (rule 24) stops the write before it, so that grant is
    // not kept either. An unknown acknowledgement after the keep may already
    // have stored the new grant: leave it live, rather than revoke what Redis may hold.
    if (error instanceof LockBusyError || error instanceof PriorConnectionUnreadError) {
      await giveUnkeptBack(provider, traded);
    }
    throw error;
  }
}

/**
 * KEYS[1] the renewal lock, KEYS[2] the store's connection, KEYS[3] the stores the provider account connected (its
 * index), KEYS[4] that account's deletion mark (forgetUser), KEYS[5] the store's live key and KEYS[6] the erasing
 * hash (lib/live-fence.ts); ARGV[1] the lock's token, ARGV[2] the new connection, ARGV[3] the cutoff: the time, in
 * milliseconds, at or after which a deletion of that account stops this flow, ARGV[4] the store, ARGV[5] its field in
 * the erasing hash, ARGV[6] the statsId its record must carry ("" for a store with an id) and ARGV[7] the ref its id
 * key must hold. 1 the store is indexed and the connection kept; 0 the lock is no longer ours and nothing is written;
 * 2 a deletion at or after the cutoff (or a mark that does not read as a time) and nothing is written; 3 the store is
 * gone or being erased and nothing is written; -2 its record could not be read and nothing is written; -1 a call of
 * any other shape, refused before anything is read or written. The index is written before the connection, so an
 * index Redis refuses (a key of another type) stops the script before any connection is kept outside it.
 * Mirrored for tests in lib/redis-memory.ts.
 */
const KEEP_UNLESS_GONE = `-- marktmorgen:meet-keep:v2
if #KEYS ~= 6 or #ARGV ~= 7 or ARGV[1] == "" or ARGV[2] == "" or #ARGV[3] > 16 or not string.match(ARGV[3], "^[1-9]%d*$") or ARGV[4] == "" or ARGV[5] == "" or ARGV[7] == "" then return -1 end
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
if redis.call("HGET", KEYS[6], ARGV[5]) then return 3 end
if ARGV[6] == "" then
  if redis.call("GET", KEYS[5]) ~= ARGV[7] then return 3 end
else
  local raw = redis.call("GET", KEYS[5])
  if not raw then return 3 end
  local ok, record = pcall(cjson.decode, raw)
  if not ok or type(record) ~= "table" then return -2 end
  if record["statsId"] ~= ARGV[6] then return 3 end
end
local gone = redis.call("GET", KEYS[4])
if gone and (#gone > 16 or not string.match(gone, "^%d+$") or tonumber(gone) >= tonumber(ARGV[3])) then return 2 end
redis.call("SADD", KEYS[3], ARGV[4])
redis.call("SET", KEYS[2], ARGV[2])
return 1`;

/**
 * forgetUser's mark of an account's deletion, kept GONE_SECONDS, that never goes down: 1 when it now holds the time
 * given, 2 when the mark already there is at or after it (or does not read as a time, which KEEP_UNLESS_GONE reads as
 * gone for every flow) and is kept, its expiry renewed; -1, before touching anything, for a call of any other shape.
 * A late retry of an older notice never lowers a newer removal's mark, so a flow begun between the two removals is
 * still refused (Claude 3's LEVE on #5368). EVAL, GET and SET.
 */
const MARK_GONE = `-- marktmorgen:meet-gone:v1
if #KEYS ~= 1 or #ARGV ~= 2 or #ARGV[1] > 16 or not string.match(ARGV[1], "^[1-9]%d*$") or #ARGV[2] > 16 or not string.match(ARGV[2], "^[1-9]%d*$") then return -1 end
local gone = redis.call("GET", KEYS[1])
if gone and (#gone > 16 or not string.match(gone, "^%d+$") or tonumber(gone) >= tonumber(ARGV[1])) then
  redis.call("SET", KEYS[1], gone, "EX", ARGV[2])
  return 2
end
redis.call("SET", KEYS[1], ARGV[1], "EX", ARGV[2])
return 1`;

/**
 * Lists a team host's own calendar in its account's index (grantUse), before it is kept and again at each renewal,
 * about hourly while it is used: one connected before hosts were listed is there from its first renewal. False when
 * that is not confirmed.
 */
async function listHost(provider: MeetProvider, accountId: string, host: string): Promise<boolean> {
  const replies = repliesFor(await redisPipeline([["SADD", userKey(provider, accountId), hostMember(host)]]).catch(() => []), 1);
  if (replies && countOf(replies[0]) !== null) return true;
  console.error("a host's calendar could not be listed under its account", provider);
  return false;
}

/**
 * Writes a connection only while the lock is ours and its store is there, in one step (lib/storage-reservations.ts,
 * WRITE_LIVE): a renewal answered after the store's erasure never puts its sealed tokens back (#5229). "lost" when the
 * lock is no longer ours or the answer is not known, as setIfHeld says; "gone" for a store erased or being erased;
 * "unread" when its record could not be read, and nothing was written.
 */
async function setConnection(held: Held, fence: StoreLiveFence, key: string, connection: Connection): Promise<"kept" | "lost" | "gone" | "unread"> {
  if (fence.statsId === null) return "lost";
  const command = ["EVAL", WRITE_LIVE, 4, held.key, key, fence.live, fence.erasing, held.token, JSON.stringify(connection), fence.field, fence.statsId, fence.ref];
  const written = repliesFor(await redisPipeline([command]).catch(() => []), 1)?.[0];
  return written === 1 ? "kept" : written === -1 ? "gone" : written === -2 ? "unread" : "lost";
}

/** A malformed prior read stops this attempt before the grant's write. */
class PriorConnectionUnreadError extends UnknownReplyError {}

async function keepConnection(
  provider: MeetProvider,
  input: { statsId: string; store: Pick<Store, "email" | "sid" | "extra" | "statsId">; by: string; owner: { email: string; handle: string }; host?: string; startedAt: number },
  traded: { tokens: Tokens; account: Account },
  held: Held,
): Promise<ConnectResult> {
  const host = input.host ?? "";
  let before: Connection | null;
  try {
    before = await readConnection(input.statsId, provider, host);
  } catch (error) {
    if (error instanceof UnknownReplyError) throw new PriorConnectionUnreadError("the prior meeting connection before keeping a new grant");
    throw error;
  }
  const connection: Connection = {
    provider,
    account: traded.account,
    access: seal(traded.tokens.access, context(input.statsId, provider, "access", host)),
    expires: traded.tokens.expires,
    refresh: seal(traded.tokens.refresh, context(input.statsId, provider, "refresh", host)),
    scope: traded.tokens.scope,
    connectedAt: Date.now(),
    startedAt: input.startedAt,
    by: input.by,
    owner: input.owner,
    broken: "",
    brokenAt: 0,
  };
  const fence = await storeLiveFence(input.store);
  // A store from before ids with no statsId cannot be told from its owner's next one: nothing is kept (lib/live-fence.ts).
  if (fence.statsId === null) throw new LockBusyError("the store of the connection is not known");
  /** Nothing was kept, and whether the store is gone is not known: the access goes back, as it does for one that is, unless it is still used here. */
  const placeless = async (error: unknown): Promise<never> => {
    if (error instanceof StorePlaceUnknownError) {
      await unlist();
      await giveUnkeptBack(provider, traded).catch(() => {});
    }
    throw error;
  };
  /** A host's place in the index, taken before a write that is known to have kept nothing. The one they had on this same account stays, and so does its place: they may serve another store with it. */
  const unlist = async (): Promise<void> => {
    if (host && before?.account.id !== traded.account.id) await redisPipeline([["SREM", userKey(provider, traded.account.id), hostMember(host)]]).catch(() => {});
  };
  if (host) {
    // Listed first, as a store's own is: a calendar kept outside the index would lose its access when a store on the
    // same account disconnects. A place in the index with no connection counts for nobody.
    if (!(await listHost(provider, traded.account.id, host))) throw new LockBusyError("the host's calendar could not be listed under its account");
    const kept = await whereStoreIs(input.store, (at) => setConnection(held, at, connKey(input.statsId, provider, host), connection), fence).catch(placeless);
    if (kept === "gone") {
      await unlist();
      await giveUnkeptBack(provider, traded);
      return { ok: false, error: "expired" };
    }
    if (kept === "unread") {
      await unlist();
      throw new LockBusyError("the store of the connection could not be read");
    }
    if (kept !== "kept") throw new LockBusyError("the connection changed while it was saved");
    // A different account connected in its place has its access given back.
    if (before && before.account.id !== traded.account.id) {
      await redisPipeline([["SREM", userKey(provider, before.account.id), hostMember(host)]]).catch(() => {});
      await giveBackUnlessUsed(input.statsId, before, host).catch(() => {});
    }
    return { ok: true, view: viewOf(connection), replaced: Boolean(before) };
  }
  // A store's own: kept and indexed in one step, and only while no deletion of that account was confirmed since the
  // flow began (KEEP_UNLESS_GONE). Before, the connection and its index were two writes and forgetUser read the index
  // between them, or before both, so a deletion confirmed to Zoom was undone by the write that followed.
  if (!flowFresh(input.startedAt)) {
    await giveUnkeptBack(provider, traded);
    return { ok: false, error: "expired" };
  }
  const reply = await whereStoreIs(input.store, async (at) => {
    const keys = [held.key, connKey(input.statsId, provider), userKey(provider, traded.account.id), goneKey(provider, traded.account.id), at.live, at.erasing];
    const replies = repliesFor(
      await redisPipeline([["EVAL", KEEP_UNLESS_GONE, keys.length, ...keys, held.token, JSON.stringify(connection), input.startedAt - GONE_MARGIN_MS, input.statsId, at.field, at.statsId ?? "", at.ref]]),
      1,
    );
    return replies?.[0] === 3 ? "gone" : replies?.[0];
  }, fence).catch(placeless);
  const keptAs = countOf(reply);
  if (keptAs === 0) throw new LockBusyError("the connection changed while it was saved");
  if (keptAs === 2) {
    // Deleted since the flow began: nothing is kept, and the access this flow was holding goes back.
    await giveUnkeptBack(provider, traded);
    return { ok: false, error: "removed" };
  }
  if (reply === "gone") {
    // The store was erased, or its erasure began, while the person was at the provider: the same.
    await giveUnkeptBack(provider, traded);
    return { ok: false, error: "expired" };
  }
  // The store's record could not be read, and nothing was written: the grant is given back (finishConsent).
  if (reply === -2) throw new LockBusyError("the store of the connection could not be read");
  if (keptAs !== 1) throw new UnknownReplyError("keeping a meeting connection only while its account was not deleted since");
  // A different account connected in its place: the old one's access is given back.
  if (before && before.account.id !== traded.account.id) {
    await redisPipeline([
      ["SREM", userKey(provider, before.account.id), input.statsId],
      ["DEL", testKey(input.statsId, provider)],
    ]).catch(() => {});
    await giveBackUnlessUsed(input.statsId, before).catch(() => {});
  }
  return { ok: true, view: viewOf(connection), replaced: Boolean(before) };
}

/**
 * The token that gives a connection's whole grant back, opened from its sealed
 * texts in their own context, or "" when none of them opens. Zoom takes back
 * the whole grant from its access token; Google from either, the refresh
 * token first.
 */
function grantToken(statsId: string, provider: MeetProvider, sealed: { refresh: unknown; access: unknown }, host = ""): string {
  const open = (part: "access" | "refresh") => {
    const text = sealed[part];
    if (typeof text !== "string" || !text) return "";
    const opened = unseal(text, context(statsId, provider, part, host));
    return opened.ok ? opened.value : "";
  };
  return provider === "zoom" ? open("access") : open("refresh") || open("access");
}

/**
 * The refresh token to renew a Zoom connection with before its grant is given back, or "" when that is not needed or it
 * does not open. Zoom ends a grant from a live access token only, and one lasts an hour: hardly ever still live when
 * somebody disconnects.
 */
function renewalFirst(statsId: string, c: Connection, host = ""): string {
  if (c.provider !== "zoom" || c.expires > Date.now() + 60_000) return "";
  const refresh = unseal(c.refresh, context(statsId, c.provider, "refresh", host));
  return refresh.ok ? refresh.value : "";
}

/**
 * The token to give a connection's grant back with, and whether it was renewed for it: a Zoom token that ran out is
 * (renewalFirst), and when that fails the one kept is still tried. The connection in hand takes the new tokens, since
 * the ones it had stopped working with them. `keep` makes the caller's lock last after the renewal.
 */
async function liveGrant(statsId: string, c: Connection, host: string, keep?: () => Promise<unknown>): Promise<{ token: string; renewed: boolean }> {
  const refresh = renewalFirst(statsId, c, host);
  if (refresh) {
    const tokens = await refreshTokens(c.provider, refresh).catch((error) => (console.error("renewing a meeting connection to give its access back failed", error), null));
    if (tokens) {
      c.access = seal(tokens.access, context(statsId, c.provider, "access", host));
      c.refresh = seal(tokens.refresh, context(statsId, c.provider, "refresh", host));
      c.expires = tokens.expires;
    }
    await keep?.().catch(() => {});
  }
  return { token: grantToken(statsId, c.provider, c, host), renewed: Boolean(refresh) };
}

/** How a team host's own calendar is listed in its account's index (userKey), beside the stores' stats ids. */
const HOST_MEMBER = "h:";
const hostMember = (host: string) => `${HOST_MEMBER}${host}`;

/**
 * Whether anything here is still connected to a provider account (issue #4011): Google's and Zoom's revoke end the
 * account's whole grant to us, for every store and every team host's own calendar connected to it, not one token.
 *
 * "used" when a listed store or host has a working connection to that account; "free" when exact replies show none
 * does; "unknown" when a connection in the index is damaged, there are more than are read, or the account is not known;
 * "unread" when the database did not answer in shape (rule 24), so asking again later may tell. Only
 * "free" gives a grant back: one kept costs nothing, and one ended breaks somebody else's meetings. A broken
 * connection is not a use: it only works again through a new consent. Nor is `leaving`, the one being disconnected,
 * which stays listed until its connection is deleted: a disconnect that stops halfway never leaves a working
 * connection out of the index, where the next to leave would end its access.
 *
 * Read USE_READ at a time in one command, stopping at the first use, so an account many stores share is one read; at
 * most USE_READS of them, with nobody found by then, past which it is not known.
 */
export const USE_READ = 50;
export const USE_READS = 2;
async function grantUse(provider: MeetProvider, accountId: string, leaving = ""): Promise<"used" | "free" | "unknown" | "unread"> {
  if (!accountId) return "unknown";
  try {
    const listed = stringList(repliesFor(await redisPipeline([["SMEMBERS", userKey(provider, accountId)]]), 1)?.[0])?.filter((m) => m !== leaving);
    if (!listed) return "unread";
    let unknown = listed.length > USE_READ * USE_READS;
    for (let at = 0; at < Math.min(listed.length, USE_READ * USE_READS); at += USE_READ) {
      const some = listed.slice(at, at + USE_READ);
      const keys = some.map((m) => (m.startsWith(HOST_MEMBER) ? connKey("", provider, m.slice(HOST_MEMBER.length)) : connKey(m, provider)));
      const read = repliesFor(repliesFor(await redisPipeline([["MGET", ...keys]]), 1)?.[0], keys.length);
      if (!read) return "unread";
      for (const raw of read) {
        if (raw === null) continue;
        const c = parseConnection(raw, provider);
        if (!c) unknown = true;
        else if (c.account.id === accountId && !c.broken) return "used";
      }
    }
    return unknown ? "unknown" : "free";
  } catch (error) {
    console.error("whether a meeting account is still used could not be read", error);
    return "unread";
  }
}

const keptFor = (use: "used" | "unknown" | "unread"): GrantKept => (use === "used" ? "shared" : "unchecked");

/** Gives a connection's grant back unless its account is still used here: whether the provider confirmed it, or why it was kept. */
async function giveBackUnlessUsed(statsId: string, c: Connection, host = "", leaving = "", keep?: () => Promise<unknown>): Promise<boolean | GrantKept> {
  let use = await grantUse(c.provider, c.account.id, leaving);
  if (use !== "free") return keptFor(use);
  const { token, renewed } = await liveGrant(statsId, c, host, keep);
  // Zoom may take seconds to renew it, and another store may have connected the account meanwhile: asked again.
  if (renewed) use = await grantUse(c.provider, c.account.id, leaving);
  if (use !== "free") return keptFor(use);
  return token ? await revoke(c.provider, token) : false;
}

/**
 * Gives back a grant a consent flow was just handed and does not keep, unless its account is still used here, or is
 * not known: nothing of it is stored either way.
 */
async function giveUnkeptBack(provider: MeetProvider, traded: { tokens: Tokens; account: Account | null }): Promise<void> {
  if ((await grantUse(provider, traded.account?.id ?? "")) !== "free") return;
  await revoke(provider, provider === "zoom" ? traded.tokens.access : traded.tokens.refresh).catch(() => {});
}

/**
 * What can still be given back from text kept as a connection that does not
 * read as one (damaged): the grant's token, if a sealed text in it still opens
 * in this connection's own context, and the account id it was listed under,
 * if one is still there.
 */
function salvage(raw: string, statsId: string, provider: MeetProvider, host: string): { token: string; accountId: string } {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { token: "", accountId: "" };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { token: "", accountId: "" };
  const v = value as { refresh?: unknown; access?: unknown; account?: unknown };
  const account = v.account && typeof v.account === "object" ? (v.account as { id?: unknown }).id : undefined;
  return { token: grantToken(statsId, provider, { refresh: v.refresh, access: v.access }, host), accountId: typeof account === "string" ? account : "" };
}

/** What forgets a connection here: its own keys, and its place in its account's index last. */
function forgotten(statsId: string, provider: MeetProvider, host: string, accountId: string, member: string): string[][] {
  return [
    ["DEL", connKey(statsId, provider, host)],
    ...(host ? [] : [["DEL", testKey(statsId, provider)]]),
    ...(accountId ? [["SREM", userKey(provider, accountId), member]] : []),
  ];
}

/** Each reply of a pipeline that deletes, confirmed by its own count (DEL, SREM), or UnknownReplyError: never taken as done unseen. */
function confirmCounts(replies: unknown, commands: number, what: string): void {
  const answered = repliesFor(replies, commands);
  if (!answered || answered.some((reply) => countOf(reply) === null)) throw new UnknownReplyError(what);
}

/**
 * Disconnects: gives the access back to the provider, then forgets it here.
 * Returns the account that was connected, or null when none was.
 *
 * Read exactly (CX-123 rule 24): null only for a confirmed none, the slot
 * answering null. A reply of another shape is unknown and throws, so the
 * creator is never told an account is gone while its tokens are still kept
 * (the route answers 500, "try again"). Text kept there that is not a
 * connection (damaged) is answered as null once it is gone: a token in it that
 * still opens is given back first, and the text is deleted only after the
 * provider confirmed it; a give-back that fails or is not confirmed keeps the
 * text and throws, so disconnecting can be tried again while the access may
 * still be live. Text with no token that opens is deleted at once, since the
 * creator asked to end it and nothing in it can be given back. Every deletion
 * is confirmed by its own count, or this throws.
 *
 * The provider is asked only when nothing else here uses the account
 * (grantUse, issue #4011); otherwise the grant is kept and the answer says
 * why (`grantKept`).
 *
 * A connection that reads as one is forgotten here whatever the provider
 * answers, since the creator asked to end it; when the provider did not
 * confirm the give-back, the view says so (`providerAccessRemoved: false`),
 * for the studio and the email to tell the creator how to remove it at the
 * provider, never that it was removed (G review 5815300198, disposition A).
 */
export async function disconnect(statsId: string, provider: MeetProvider, host = ""): Promise<DisconnectedView | null> {
  return (await disconnectFor(statsId, provider, host)).view;
}

/** Disconnects as `disconnect` does, and says whether the provider confirmed the give-back in this request. */
export async function disconnectFor(statsId: string, provider: MeetProvider, host = ""): Promise<DisconnectOutcome> {
  // Under the renewal lock: a renewal under way finishes first, and none can
  // write the connection back after it is gone.
  return withLock(refreshLockKey(statsId, provider, host), 20, 9_000, async (held: Held): Promise<DisconnectOutcome> => {
    const read = repliesFor(await redisPipeline([["GET", connKey(statsId, provider, host)]]), 1);
    if (!read || (read[0] !== null && typeof read[0] !== "string")) throw new UnknownReplyError("a meeting connection");
    if (read[0] === null) return { view: null, providerAccessRemoved: false, grantKept: "gone" };
    const member = host ? hostMember(host) : statsId;
    const c = parseConnection(read[0], provider);
    if (!c) {
      const left = salvage(read[0], statsId, provider, host);
      // A text that no longer names its account cannot be looked up, and nothing here would know of its access once it
      // is deleted: that access goes back.
      const use = left.token && left.accountId ? await grantUse(provider, left.accountId, member) : "free";
      if (use !== "free") {
        console.error("a damaged meeting connection was deleted and its access kept at the provider", provider, use);
      } else if (left.token) {
        // Not forgotten until the provider confirmed the access is back: a
        // failed or unconfirmed revoke throws (ProviderError included) and
        // keeps the text, so a retry can still give it back.
        if (!(await revoke(provider, left.token))) throw new Error("a damaged meeting connection's access could not be given back");
      } else {
        console.error("a damaged meeting connection was deleted with no access in it that could be given back", provider, host ? "host" : "store");
      }
      const gone = forgotten(statsId, provider, host, left.accountId, member);
      confirmCounts(await redisPipeline(gone), gone.length, "a meeting connection's deletion");
      if (use !== "free") return { view: null, providerAccessRemoved: false, grantKept: keptFor(use) };
      return { view: null, providerAccessRemoved: Boolean(left.token) };
    }
    // Forgotten here whatever the provider says: a revoke that fails must not
    // leave a connection the creator asked to end. One the provider did not
    // confirm is said in the answer, never taken as given back.
    const giving = (leaving: string) =>
      giveBackUnlessUsed(statsId, c, host, leaving, () => holdLock(held)).catch((error) => {
        console.error("giving a meeting connection back failed", error);
        return false;
      });
    let answer: boolean | GrantKept = await giving(member);
    const gone = forgotten(statsId, provider, host, c.account.id, member);
    confirmCounts(await redisPipeline(gone), gone.length, "a meeting connection's deletion");
    // Of two leaving at once each finds the other: asked again once this one is gone, so the later gives the grant back.
    if (answer === "shared") answer = await giving("");
    const removed = answer === true;
    if (answer === false) console.error("a meeting connection was disconnected here without the provider confirming its access was given back", provider, host ? "host" : "store");
    const view: DisconnectedView = removed ? viewOf(c) : { ...viewOf(c), providerAccessRemoved: false };
    if (typeof answer === "string") return { view, providerAccessRemoved: false, grantKept: answer };
    return { view, providerAccessRemoved: removed };
  });
}

/**
 * How a store that is going gives its access back (lib/closed-store-data.ts, giveAccessBack): how its deletes are made
 * and its lock kept, both throwing once the lock is gone, and `room`, which throws when the run has too little time
 * left to hear a provider out, so that no token is let go only because our own run was ending.
 */
export type ClosingHold = { apply: (commands: string[][]) => Promise<unknown>; keep: () => Promise<void>; room: () => void };

/**
 * A closing store's Google and Zoom grants given back before the walk deletes its connections (issue #4012,
 * lib/closed-store-data.ts giveAccessBack): once the keys are gone, nothing here can end that access.
 * As a disconnect does: out of the account's index first, then given back only when nothing else here uses the account.
 *
 * Nothing but the index changes here; the walk deletes the connections. A connection, or who else uses the account, whose
 * reply does not read throws, so the store is tried again later with its tokens still kept. A place left in the index by
 * a step that was not made counts for nobody once the connection is deleted. A provider that refuses or does not
 * answer is only logged: it never keeps a closed store's data. Not under the renewal lock: with the store's
 * erasing mark written, or its record gone, no renewal is kept any more. The store's lock is made to last after each call to a provider, each of which
 * ends well within it.
 */
export async function giveBackForClosing(statsId: string, hold: ClosingHold): Promise<void> {
  for (const provider of ["google", "zoom"] as const) {
    const read = repliesFor(await redisPipeline([["GET", connKey(statsId, provider)]]), 1);
    if (!read || (read[0] !== null && typeof read[0] !== "string")) throw new UnknownReplyError("a closing store's meeting connection");
    if (read[0] === null) continue;
    const c = parseConnection(read[0], provider);
    const left = c ? { token: grantToken(statsId, provider, c), accountId: c.account.id } : salvage(read[0], statsId, provider, "");
    if (left.accountId) await hold.apply([["SREM", userKey(provider, left.accountId), statsId]]);
    // Damaged text that no longer names its account cannot be looked up: its access goes back, as at a disconnect.
    if (!left.token) continue;
    // Itself apart, whatever the index answered: still listed there, its own connection would pass for another's use.
    const use = left.accountId ? await grantUse(provider, left.accountId, statsId) : "free";
    // Not known now, and nothing could end the access once the walk deletes its token: the store waits for a later run.
    if (use === "unread") throw new UnknownReplyError("who else uses a closing store's meeting account");
    if (use !== "free") continue;
    hold.room();
    let given = false;
    try {
      let token = left.token;
      // A closed store's Zoom token ran out long ago: a new one is asked for first.
      const refresh = c ? renewalFirst(statsId, c) : "";
      if (refresh) {
        token = (await refreshTokens(provider, refresh)).access;
        // The token kept here stopped working with that: with the lock gone, the new one is let go before stopping.
        await hold.keep().catch(async (lost) => {
          await revoke(provider, token).catch(() => false);
          throw lost;
        });
        // Another store may have connected the account while Zoom answered. A look that does not read keeps its access
        // too: the token this store had is spent, so a later run could not end it either.
        const now = await grantUse(provider, left.accountId, statsId);
        if (now !== "free") {
          if (now !== "used") console.error("whether a closed store's meeting account is still used was not known once its token was renewed; its access may stay open", provider, now);
          continue;
        }
      }
      given = await revoke(provider, token);
    } catch (error) {
      if (error instanceof LockBusyError) throw error;
      console.error("giving a closing store's meeting access back failed", provider, error);
    }
    if (!given) console.error("a store closed without the provider confirming its meeting access was given back", provider);
    await hold.keep();
  }
}

/**
 * A person's own Google connection ended because the last store they served is gone (#6026, lib/closed-store-data.ts
 * decideCalendars): given back as a disconnect does, only when nothing else here uses the account, then forgotten.
 *
 * A reply that does not read, a renewal under way or too little time left (`room`) throws, and the person is decided
 * again on a later run with the connection still kept. Only the second look, once it is gone, does not: one that does
 * not read is logged. What Google answers is only logged too: it never keeps the data of
 * somebody who has no store here any more.
 */
export async function endHostConnection(host: string, room: () => void): Promise<void> {
  await withLock(refreshLockKey("", "google", host), 20, 9_000, async () => {
    const read = repliesFor(await redisPipeline([["GET", connKey("", "google", host)]]), 1);
    if (!read || (read[0] !== null && typeof read[0] !== "string")) throw new UnknownReplyError("a host's own Google connection");
    if (read[0] === null) return;
    const c = parseConnection(read[0], "google");
    const left = c ? { token: grantToken("", "google", c, host), accountId: c.account.id } : salvage(read[0], "", "google", host);
    const use = left.token && left.accountId ? await grantUse("google", left.accountId, hostMember(host)) : "free";
    if (use === "unread") throw new UnknownReplyError("who else uses a host's own Google account");
    // Whoever else uses the account now may be gone at the second look, and Google is asked then.
    if (left.token) room();
    const giveBack = async () => {
      const given = left.token
        ? await revoke("google", left.token).catch((error) => {
            console.error("giving back a host's own Google access failed", error);
            return false;
          })
        : false;
      if (!given) console.error("a host's own Google connection was deleted without Google confirming that its access was given back");
    };
    if (use === "free") await giveBack();
    const gone = forgotten("", "google", host, left.accountId, hostMember(host));
    confirmCounts(await redisPipeline(gone), gone.length, "a host's own Google connection's deletion");
    // Of two leaving at once each finds the other: asked again once this one is gone, so the later gives the grant back.
    if (use === "free" || !left.token || !left.accountId) return;
    const now = await grantUse("google", left.accountId).catch(() => "unread" as const);
    if (now === "free") await giveBack();
    else if (now === "unread") console.error("who else uses a host's own Google account did not read once their connection was gone; its access may stay open at Google");
  });
}

/**
 * Zoom's notice that a user removed the app: every store that user connected
 * forgets the connection. Returns, for each store that did, who to tell.
 *
 * Read exactly (CX-123 rule 24): the user's stores, each connection and each
 * deletion. An unknown reply throws before the user's index is deleted, so
 * nothing they connected is left without a way to find it, and the notice is
 * not answered with a success (app/api/integrations/zoom/deauthorize), so
 * Zoom sends it again. Only a confirmed absence (no member, no connection)
 * counts as nothing to forget.
 *
 * One pass walks at most FORGET_PASS stores, each leaving the index under its
 * renewal lock with its connection. With more, the pass is not answered as
 * done, so the next notice walks the rest (Codex H2 on #2869). A pass that stops throws IncompleteForget with the
 * stores it already forgot, so their owners are still told: on the next
 * notice they read as gone (Claude 5 on #2869).
 */
export async function forgetUser(
  provider: MeetProvider,
  accountId: string,
  /**
   * When the person removed the app, in milliseconds, as the notice says (Zoom's `deauthorization_time`). A
   * connection made after it is a new grant, connected again since: kept, and kept in the account's index, so the
   * provider's notice for that grant still finds it. Without a time, every connection of the account goes, as before.
   */
  removedAt?: number,
): Promise<{ statsId: string; owner: { email: string; handle: string }; account: string }[]> {
  if (!isRedisConfigured() || !accountId) return [];
  const known = typeof removedAt === "number" && Number.isFinite(removedAt) && removedAt > 0;
  // The mark first, in the same pipeline as the read of the stores: a consent flow that kept its connection before
  // the mark is in the stores read here and forgotten with them; one that would keep it after is refused
  // (KEEP_UNLESS_GONE). A mark not confirmed written, or the stores in any shape but a list of text, is unknown.
  // The mark is when the person removed the app, when the notice says it, never later than now: a notice sent again
  // marks the same removal, so a grant begun since (connected again in between) is not refused by the resend's own
  // arrival time (Codex X6 on #3333, LOW); the line is the one the walk below draws for the stores it keeps. The mark
  // never goes down (MARK_GONE): a late retry of an older notice leaves a newer removal's mark where it is (Claude 3's
  // LEVE on #5368).
  const now = Date.now();
  const markedAt = known ? Math.min(Math.floor(removedAt as number), now) : now;
  const read = repliesFor(
    await redisPipeline([
      ["EVAL", MARK_GONE, 1, goneKey(provider, accountId), String(markedAt), GONE_SECONDS],
      ["SMEMBERS", userKey(provider, accountId)],
    ]),
    2,
  );
  if (!read || (read[0] !== 1 && read[0] !== 2)) throw new UnknownReplyError("the mark of a meeting account's deletion");
  const listed = stringList(read[1]);
  if (!listed) throw new UnknownReplyError("the stores a meeting account connected");
  // A team host's own calendar is no store: it stays, and stops at its next renewal when the provider refuses it.
  const stores = listed.filter((m) => !m.startsWith(HOST_MEMBER));
  const forgot: { statsId: string; owner: { email: string; handle: string }; account: string }[] = [];
  const pass = stores.slice(0, FORGET_PASS);
  // Stores connected again after the removal (a notice sent again by the provider after a first try failed, while
  // the creator connected anew in between; webhooks/cron audit, Claude 1, 12/11/2026): their new connection stays.
  try {
    for (const statsId of pass) {
      // Each store leaves the index under its renewal lock, with its connection: a store connected again since (a flow
      // begun after the mark, which keeps only holding this lock) keeps its place for the next notice to find. Before,
      // the whole index was deleted at the end, under any connection made meanwhile.
      const c = await withLock(refreshLockKey(statsId, provider), 20, 9_000, async () => {
        const got = repliesFor(await redisPipeline([["GET", connKey(statsId, provider)]]), 1);
        if (!got) throw new UnknownReplyError("a meeting connection");
        const found = got[0] === null ? null : parseConnection(got[0], provider);
        if (got[0] !== null && !found) throw new UnknownReplyError("a meeting connection");
        const unlist = ["SREM", userKey(provider, accountId), statsId];
        if (!found || found.account.id !== accountId) {
          confirmCounts(await redisPipeline([unlist]), 1, "a meeting account's store leaving its index");
          return null;
        }
        // Connected again after the removal: its new connection stays, and so does its place in the index. Read by
        // when its flow began, less GONE_MARGIN_MS for the two clocks, the same line KEEP_UNLESS_GONE draws: a flow
        // begun before the removal is not a new grant, however late its keep landed (Claude 7 on #3333). A connection
        // kept before its flow's start was written is taken as begun FLOW_MS before it was kept, the earliest it can.
        if (known && grantBegan(found) - GONE_MARGIN_MS > (removedAt as number)) return null;
        confirmCounts(await redisPipeline([["DEL", connKey(statsId, provider)], ["DEL", testKey(statsId, provider)], unlist]), 3, "a meeting connection's deletion");
        return found;
      });
      if (c) forgot.push({ statsId, owner: c.owner, account: viewOf(c).account });
    }
    // The stores of this pass left the index one by one; the rest wait for the next notice.
    if (stores.length > pass.length) throw new IncompleteForget(forgot, "more stores than one pass walks; the next notice walks the rest");
  } catch (error) {
    throw error instanceof IncompleteForget ? error : new IncompleteForget(forgot, error);
  }
  return forgot;
}

/** When a connection's consent flow began, or, for one kept before that was written, the earliest it can have. */
const grantBegan = (c: Connection): number => (c.startedAt > 0 ? c.startedAt : c.connectedAt - FLOW_MS);

/** The most stores one provider deletion notice walks; with more, the next notice walks the rest. */
export const FORGET_PASS = 50;

/**
 * A provider deletion pass that did not finish: not answered as done, so the provider asks again. `forgot` holds
 * the stores it did forget, whose owners are told now, since the next pass reads them as gone.
 */
export class IncompleteForget<T = { statsId: string; owner: { email: string; handle: string }; account: string }> extends Error {
  constructor(
    readonly forgot: T[],
    cause: unknown,
  ) {
    super("a provider deletion pass did not finish", { cause });
    this.name = "IncompleteForget";
  }
}

// ---- Using a connection --------------------------------------------------------

export type Access = { token: string; account: string };

/** Why a connection cannot be used right now, in words for the studio. */
export class NotConnected extends Error {
  readonly broken: boolean;
  constructor(message: string, broken = false) {
    super(message);
    this.broken = broken;
  }
}

/** Marks the connection broken, only while the renewal lock is still ours (it is only called holding it). */
async function markBroken(held: Held, store: Pick<Store, "email" | "sid" | "extra" | "statsId">, statsId: string, provider: MeetProvider, why: string, host = ""): Promise<boolean> {
  const c = await readConnection(statsId, provider, host);
  if (!c || c.broken) return false;
  return (await whereStoreIs(store, (fence) => setConnection(held, fence, connKey(statsId, provider, host), { ...c, broken: why, brokenAt: Date.now() }))) === "kept";
}

/** Hook for telling the owner once that a connection broke (set by the caller that knows the store). */
export type BrokenHook = (provider: MeetProvider) => Promise<void>;

/** The store a connection is used for: its stats id, its team's id and its owner's address now. */
export type MeetStore = Pick<Store, "statsId" | "sid" | "email" | "extra">;

/** Why a connection is not used when its maker may not use it now (issue #4010), after the account's name. */
const MAKER_GONE = "was connected by someone who is no longer on the team, or whose role no longer allows it";
const MAKER_UNRECORDED = "has nobody recorded as having connected it";

/**
 * Why a connection may not be used for this store now, or "" when it may
 * (issue #4010): each new booking puts the buyer's name and address in the
 * calendar of whoever connected it, so who that is gets read against the team
 * at every use, as for the inbox (R25) and API keys (lib/api-keys.ts pauseWhy).
 *
 * A store's connection: whoever connected it (`by`) is the store's owner now,
 * or the owner it was connected for (`ownerThen`: a store's owner changes only
 * when that same person moves their address, lib/store.ts moveAccount, and
 * nothing rewrites `by` then), or someone on the team now whose role allows
 * "settings" (lib/team-roles.ts), the same people who may connect one. A
 * teammate who moved their address is not matched (lib/team.ts
 * moveMemberships does not rewrite `by`): theirs needs connecting again, never
 * used for someone unknown. One with nobody recorded (every connection
 * written here records `by`; only a damaged one lacks it) cannot be told from
 * a former teammate's, so it is not used either, unlike an API key made before
 * makers were recorded (lib/api-key-rules.ts MAKER_UNRECORDED).
 *
 * A team host's own calendar (`host`): used for this store only while that
 * host is its owner or on its team now, whatever their role (any member may
 * connect their own, lib/meet-routes.ts startHostConnect).
 *
 * The team is read only when the owner is not the one who connected it: one
 * GET, exactly (lib/team.ts readTeamMembers), whose unknown reply throws
 * UnknownReplyError, never taken as allowed. Nothing is deleted or given back
 * here (#4011): the owner or a current Admin connects it again, or the person
 * is put back on the team and it works again.
 */
async function makerRefusal(store: Pick<MeetStore, "sid" | "email">, by: string, ownerThen: string, host: string, team: () => Promise<Member[]>): Promise<string> {
  const same = (a: string, b: string) => Boolean(a.trim()) && a.trim().toLowerCase() === b.trim().toLowerCase();
  if (host) {
    if (hostId(store.email) === host) return "";
    return (await team()).some((m) => hostId(m.email) === host) ? "" : MAKER_GONE;
  }
  if (!by.trim()) return MAKER_UNRECORDED;
  if (same(by, store.email) || same(by, ownerThen)) return "";
  return (await team()).some((m) => same(by, m.email) && can(m.role, "settings")) ? "" : MAKER_GONE;
}

/** The store's team, read at most once, and only when asked. */
function teamOnce(sid: string): () => Promise<Member[]> {
  let read: Promise<Member[]> | null = null;
  return () => (read ??= readTeamMembers(sid));
}

/**
 * The studio's view, with each connection whose maker may no longer use it
 * shown as needing connecting again (makerRefusal), when the store is at hand
 * (the studio's pages and routes pass it). The team is read once at most.
 */
async function withMakers(view: MeetView, store: OfferedTo): Promise<MeetView> {
  if (!store || typeof store !== "object") return view;
  const owner = { sid: store.sid ?? "", email: store.email ?? "" };
  const team = teamOnce(owner.sid);
  for (const provider of Object.keys(view.connected) as MeetProvider[]) {
    const c = view.connected[provider];
    if (!c || c.broken) continue;
    const why = await makerRefusal(owner, c.by, ownerWhenConnected.get(c) ?? "", "", team);
    if (why) view.connected[provider] = { ...c, broken: `${ACCOUNT_NAMES[provider]} ${why}` };
  }
  return view;
}

/**
 * An access token for the store's connection, renewed when it is within a
 * minute of running out. Throws NotConnected when there is none that works,
 * or when whoever connected it may not use it for `store` now (makerRefusal),
 * and UnknownReplyError when the team could not be read.
 */
export async function accessFor(statsId: string, provider: MeetProvider, onBroken: BrokenHook | undefined, host: string, store: MeetStore): Promise<Access> {
  if (!isConfigured(provider)) throw new NotConnected(`${ACCOUNT_NAMES[provider]} is not switched on`);
  if (store.statsId !== statsId) throw new NotConnected(`${ACCOUNT_NAMES[provider]} is not connected`);
  const c = await readConnection(statsId, provider, host);
  if (!c) throw new NotConnected(`${ACCOUNT_NAMES[provider]} is not connected`);
  if (c.broken) throw new NotConnected(`${ACCOUNT_NAMES[provider]} needs connecting again: ${c.broken}`, true);
  const why = await makerRefusal(store, c.by, c.owner.email, host, teamOnce(store.sid));
  if (why) throw new NotConnected(`${ACCOUNT_NAMES[provider]} needs connecting again: it ${why}`, true);
  if (c.expires > Date.now() + 60_000) {
    const open = unseal(c.access, context(statsId, provider, "access", host));
    if (open.ok) return { token: open.value, account: c.account.id };
  }
  try {
    return await withLock(refreshLockKey(statsId, provider, host), 20, lockWait(9_000), async (held: Held) => {
      // Read again inside the lock: another request may have renewed it.
      const now = await readConnection(statsId, provider, host);
      if (!now || now.account.id !== c.account.id) throw new NotConnected(`${ACCOUNT_NAMES[provider]} is not connected`);
      if (now.broken) throw new NotConnected(`${ACCOUNT_NAMES[provider]} needs connecting again: ${now.broken}`, true);
      if (now.expires > Date.now() + 60_000) {
        const open = unseal(now.access, context(statsId, provider, "access", host));
        if (open.ok) return { token: open.value, account: now.account.id };
      }
      const refresh = unseal(now.refresh, context(statsId, provider, "refresh", host));
      if (!refresh.ok) {
        const why = refresh.reason === "other-key" ? "the key that protects it was changed" : "what we kept could not be read";
        if (await markBroken(held, store, statsId, provider, why, host)) await onBroken?.(provider).catch(() => {});
        throw new NotConnected(`${ACCOUNT_NAMES[provider]} needs connecting again: ${why}`, true);
      }
      let tokens: Tokens;
      try {
        tokens = await refreshTokens(provider, refresh.value);
      } catch (error) {
        if (error instanceof ProviderError && error.kind === "auth") {
          const why = `${ACCOUNT_NAMES[provider]} no longer lets us in (access was withdrawn or ran out)`;
          if (await markBroken(held, store, statsId, provider, why, host)) await onBroken?.(provider).catch(() => {});
          throw new NotConnected(`${ACCOUNT_NAMES[provider]} needs connecting again`, true);
        }
        throw error;
      }
      const next: Connection = {
        ...now,
        access: seal(tokens.access, context(statsId, provider, "access", host)),
        expires: tokens.expires,
        // Zoom's new refresh token replaces the old one, which stops working.
        refresh: tokens.refresh ? seal(tokens.refresh, context(statsId, provider, "refresh", host)) : now.refresh,
        scope: tokens.scope || now.scope,
      };
      const kept = await whereStoreIs(store, (fence) => setConnection(held, fence, connKey(statsId, provider, host), next));
      if (kept === "gone") {
        // The store went while the provider answered: the token its closing had read stopped working with this renewal,
        // so the new one is given back here. A host's own connection serves their other stores and stays.
        if (!host) await giveBackUnlessUsed(statsId, next, "", statsId).catch((error) => console.error("giving back a renewed connection of a store that is gone failed", error));
        throw new NotConnected(`${ACCOUNT_NAMES[provider]} is not connected`);
      }
      if (kept !== "kept") throw new ProviderError("server", 0, "the connection changed while it was renewed");
      if (host) await listHost(provider, now.account.id, host);
      return { token: tokens.access, account: now.account.id };
    });
  } catch (error) {
    if (error instanceof LockBusyError) throw new ProviderError("server", 0, "the connection was busy being renewed");
    throw error;
  }
}
