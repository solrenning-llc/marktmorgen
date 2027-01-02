/**
 * The sign-up box on a store page: an address joins the creator's list
 * (lib/contacts.ts) only once the button in the email it is sent has been
 * pressed. So every address on the list is one somebody holds, nobody is
 * signed up by a stranger, and a page that shows the button — not the link
 * itself — is what confirms, because mail scanners open links on their own.
 *
 *   nl:join:t:<sha(token)>  string  who asked to join which store, 7 days
 *
 * Asking is limited per connection and per inbox, as the free copies and the
 * waitlists are, so the form cannot be used to flood anybody's inbox. Nothing
 * is read or written on a plain visit to the store page.
 */
import { withinStore } from "@/lib/metered-limits";
import { createHash, randomBytes } from "node:crypto";
import { EMAIL_PATTERN, MAX_EMAIL_LENGTH, normaliseEmail } from "@/lib/auth";
import { NIMBUS_FROM, isSenderConfigured, sendEmail } from "@/lib/email";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { DataRoomError } from "@/lib/store-data";
import { withinLimit } from "@/lib/request-guard";
import { isPaidUp } from "@/lib/billing";
import { type AddResult, upsertContact } from "@/lib/contacts";
import { ERASING_KEY, STORE_ID_PATTERN, erasingField, ownerKey, storeIdCommand, storeRef, type Store } from "@/lib/store";
import { repliesFor } from "@/lib/redis-reply";
import { takePublicRequest } from "@/lib/traffic";
import { isHouseStore } from "@/lib/house-store";
import { joinWords } from "@/lib/buyer-words/join";
import { givingWords } from "@/lib/buyer-words/giving";
import { noteForErasure } from "@/lib/erasure-index";
import { personReturned } from "@/lib/crm";

export const JOIN_SECONDS = 7 * 24 * 60 * 60;
export const JOIN_TOKEN = /^[0-9a-f]{48}$/;

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const tokenKey = (token: string) => `nl:join:t:${sha(`nimbus-join:${token}`)}`;

/** The calls inside SAVE_GRANT_IF_LIVE at its worst (HGET, GET, TYPE, SET, ZADD, ZREMRANGEBYSCORE, EXPIRE):
 * with its EVAL, eight commands where the plain pipeline it replaced sent four (tests/plan-cost-registry.ts). The TYPE
 * is Codex L's on #4995: the notes' type is read before any write. */
export const JOIN_GRANT_CALLS = 7;

// The grant and its erasure note, written only while the store asked is still live (Codex L-20261120-2002): its
// erasing mark absent and its identity still its own, the same rule as lib/store-live-cache.ts. For a store with an id
// (ARGV[7] is "") its id key must hold this store's very ref (ARGV[8]), not only exist, since moveAccount repoints it
// (Codex L-20261121-0043); for one from before ids, its owner's record must decode and hold this store's
// statsId (ARGV[7]). 1: written; 0: erasing or gone, nothing written; -1: the record could not be read, or the person's
// erasure notes (KEYS[4]) hold another type than a sorted set, nothing written.
const SAVE_GRANT_IF_LIVE = `-- marktmorgen:join-grant-if-live:v1
if redis.call("HGET", KEYS[2], ARGV[1]) then return 0 end
if ARGV[7] == "" then
  if redis.call("GET", KEYS[1]) ~= ARGV[8] then return 0 end
else
  local raw = redis.call("GET", KEYS[1])
  if not raw then return 0 end
  local ok, record = pcall(cjson.decode, raw)
  if not ok or type(record) ~= "table" then return -1 end
  if record["statsId"] ~= ARGV[7] then return 0 end
end
local notes = redis.call("TYPE", KEYS[4]).ok
if notes ~= "none" and notes ~= "zset" then return -1 end
redis.call("SET", KEYS[3], ARGV[2], "EX", ARGV[3])
redis.call("ZADD", KEYS[4], ARGV[4], KEYS[3])
redis.call("ZREMRANGEBYSCORE", KEYS[4], "-inf", ARGV[5])
redis.call("EXPIRE", KEYS[4], ARGV[6])
return 1`;

/**
 * Saves a join grant and its erasure note in one step, only while `store` is live: "saved"; "closed" when its erasure
 * has begun or its identity is gone or another store's (nothing written); "unknown" for any other answer, a failed
 * request included (nothing known to be written). The note is lib/erasure-index.ts noteForErasure's own, unchanged.
 */
async function saveGrantIfLive(store: Store, key: string, grant: Grant): Promise<"saved" | "closed" | "unknown"> {
  const [add, prune, keep] = noteForErasure(store.statsId, grant.e, key);
  if (!add || !prune || !keep) return "unknown";
  const ref = storeRef(store);
  const withId = STORE_ID_PATTERN.test(store.sid);
  try {
    const live = withId ? storeIdCommand(store.sid)[1] : await ownerKey(ref);
    const answer = repliesFor(await redisPipeline([
      ["EVAL", SAVE_GRANT_IF_LIVE, 4, live, ERASING_KEY, key, add[1], await erasingField(ref), JSON.stringify(grant), JOIN_SECONDS, add[2], prune[3], keep[2], withId ? "" : store.statsId ?? "", ref],
    ]), 1)?.[0];
    return answer === 1 ? "saved" : answer === 0 ? "closed" : "unknown";
  } catch {
    return "unknown";
  }
}

/** `k`: they also allowed their link use in sequences to be seen (lib/mail-clicks.ts). */
/** `f`: the store's form it was asked from (lib/forms.ts), so a sequence that starts with that form starts on confirming. */
/** `w`: the creator's own site it was asked from, through the checkout script (lib/embed-sites.ts), for the list.joined webhook. */
/** `f`: the form it came from; `r`: that form's quiz result for them, so a workflow for one result starts on confirming. */
/** `a`: the affiliate the visit was credited to, when the store pays per sign-up (lib/affiliate-leads.ts): credited only on confirming. */
type Grant = { s: string; h: string; e: string; at: string; k?: boolean; f?: string; r?: string; w?: string; a?: string };

/**
 * Whether this store's page shows the box and takes sign-ups: switched on, a
 * list to join, a subscription in good standing and email to send with. Never
 * the demo store, which writes to nobody (lib/house-store.ts): a form anybody
 * can fill in must never be a way to send somebody an email.
 */
export function joinOpen(store: Store): boolean {
  return store.join.on && listOpen(store);
}

/**
 * Whether an address can be asked to join this store's list at all: a list
 * to join, a subscription in good standing and email to send with. The
 * sign-up box needs this and its switch; a form that offers the list
 * (lib/forms.ts) needs this alone, because offering it is the form's own
 * setting.
 */
export function listOpen(store: Store): boolean {
  return !isHouseStore(store) && !store.suspended && Boolean(store.listId) && Boolean(store.statsId) && isPaidUp(store) && isRedisConfigured() && isSenderConfigured();
}

function sender(store: Store): string {
  const match = NIMBUS_FROM.match(/<([^>]+)>/);
  const address = (match ? match[1] : NIMBUS_FROM).trim();
  const name = store.name.replace(/["\\<>\r\n]/g, "").trim().slice(0, 60) || "A store";
  return `"${name} via Marktmorgen" <${address}>`;
}

export type JoinResult = "sent" | "email" | "limited" | "closed" | "error";

/** Emails a button to confirm. Nothing is added to the list here. */
export async function askToJoin(input: { store: Store; email: string; clicks?: boolean; ip: string; origin: string; fromForm?: boolean; formId?: string; formOutcome?: string; site?: string; lead?: string | null }): Promise<JoinResult> {
  const { store, ip, origin } = input;
  const raw = input.email.trim();
  if (!raw || raw.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(raw)) return "email";
  if (!(input.fromForm ? listOpen(store) : joinOpen(store)) || !store.statsId) return "closed";
  const email = normaliseEmail(raw);
  if (!(await withinStore("join-ip", `${store.statsId}:${ip}`, 10, 3_600, store))) return "limited";
  if (!(await withinLimit("join-address", sha(email), 5, 3_600))) return "limited";

  const token = randomBytes(24).toString("hex");
  const grant: Grant = { s: store.statsId, h: store.handle, e: email, at: new Date().toISOString(), ...(input.clicks ? { k: true } : {}), ...(input.formId && /^[a-z0-9]{10}$/.test(input.formId) ? { f: input.formId, ...(input.formOutcome && /^[a-z0-9]{6}$/.test(input.formOutcome) ? { r: input.formOutcome } : {}) } : {}), ...(input.site && /^https:\/\/[^/\s]{1,300}$/.test(input.site) ? { w: input.site } : {}), ...(input.lead && /^[0-9a-f]{12}$/.test(input.lead) ? { a: input.lead } : {}) };
  const saved = await saveGrantIfLive(store, tokenKey(token), grant);
  // A store whose erasure began while this request waited makes no link and writes to nobody (Codex L-20261120-2002).
  if (saved === "closed") return "closed";
  // Never spend an email on a confirmation link whose grant was not saved.
  if (saved !== "saved") return "error";

  const w = joinWords(store.language);
  const sent = await sendEmail({ meter: { by: "store", store: store, kind: "transactional", asked: true },
    from: sender(store),
    to: email,
    subject: w.mailSubject(store.name).slice(0, 200),
    text: [
      w.mailAsked(store.name),
      "",
      w.mailOpen,
      `${origin}/@${store.handle}/join?token=${token}`,
      "",
      w.mailWorks,
      w.mailIgnore,
      "",
      givingWords(store.language).sentBy(store.name),
    ].join("\n"),
  });
  return sent ? "sent" : "error";
}

/** What a link is for, without using it: for the page that shows the button. */
export async function readJoinToken(token: string): Promise<Grant | null> {
  if (!JOIN_TOKEN.test(token) || !isRedisConfigured()) return null;
  const [raw] = await redisPipeline([["GET", tokenKey(token)]]);
  if (typeof raw !== "string") return null;
  try {
    const value = JSON.parse(raw) as Partial<Grant>;
    if (typeof value.s !== "string" || typeof value.h !== "string" || typeof value.e !== "string" || !EMAIL_PATTERN.test(value.e)) return null;
    return { s: value.s, h: value.h, e: value.e, at: typeof value.at === "string" ? value.at : "", ...(value.k === true ? { k: true } : {}), ...(typeof value.f === "string" && /^[a-z0-9]{10}$/.test(value.f) ? { f: value.f, ...(typeof value.r === "string" && /^[a-z0-9]{6}$/.test(value.r) ? { r: value.r } : {}) } : {}), ...(typeof value.w === "string" && /^https:\/\/[^/\s]{1,300}$/.test(value.w) ? { w: value.w } : {}), ...(typeof value.a === "string" && /^[0-9a-f]{12}$/.test(value.a) ? { a: value.a } : {}) };
  } catch {
    return null;
  }
}

export type ConfirmResult = { ok: true; grant: Grant; added: AddResult } | { ok: false; reason: "expired" | "full" | "busy" };

/**
 * Presses the button: the address joins the list as someone who asked to
 * hear from the creator. The link is used up, so a forwarded email cannot
 * sign anybody else up. `read` is the link as the route has just read it, which is not read again: the write below looks
 * at the link itself. "busy" is a press that the store has no public request left for: nothing is written, and the
 * link still works later.
 */
export async function confirmJoin(token: string, store: Store | null, read?: Grant): Promise<ConfirmResult> {
  const grant = read ?? (await readJoinToken(token));
  if (!grant || !store || store.statsId !== grant.s || !store.listId) return { ok: false, reason: "expired" };
  // Paid before it spends, as a waitlist's press (lib/waitlist.ts confirmSpot): however many presses read the link
  // before one used it up, each takes one of the store's public requests for its write, or writes nothing.
  if (!(await takePublicRequest(store, "public"))) return { ok: false, reason: "busy" };
  // The list's room in the store's data room is its room too: past it, the address is not added, as on a full list.
  // Fenced by its own link (#4268, as lib/waitlist.ts confirmSpot): the person's erasure deletes the link (its erasure
  // note) and writes the erasure print, so a confirmation whose link was read before the erasure and whose write lands
  // after it is refused in the same step as the write, never putting the erased address back on the list as agreed.
  const added = await upsertContact(store.listId, grant.e, { agreed: true, explicit: true, clicks: grant.k === true, source: "free", at: new Date().toISOString(), sid: store.sid, fence: { key: tokenKey(token), seconds: JOIN_SECONDS } }, store, () => takePublicRequest(store, "public")).catch((error): AddResult => {
    if (error instanceof DataRoomError) return { joined: false, gotProduct: false, full: true };
    throw error;
  });
  // The link went while it was being used (an erasure, its seven days, or another press that used it up), or the
  // person is being deleted: this press wrote nothing, so it says what a link already gone says.
  if (added.gone) return { ok: false, reason: "expired" };
  // A full list answers before the link is looked at, so it is looked at here: a link that went is never said as "full".
  if (added.full) return { ok: false, reason: (await readJoinToken(token)) ? "full" : "expired" };
  await redisPipeline([["DEL", tokenKey(token)]]);
  // A confirmed sign-up: they came back on their own, so the CRM may keep fields about them again (lib/crm.ts, personReturned; C3-125).
  // When they asked to join, not when the link was used: an old link used again is not a return (Codex D, #2287).
  await personReturned(store.statsId, grant.e, Date.parse(grant.at));
  return { ok: true, grant, added };
}
