/**
 * Two-step login (added 13 October 2026): after the emailed link, a six-digit
 * code from an authenticator app (lib/totp.ts), for a creator who turns it on.
 * Off until they do, because the emailed link alone is how everybody here has
 * always logged in, and a second step somebody did not ask for is a door they
 * can be locked out of.
 *
 * What it protects against: somebody who gets into the creator's inbox, or
 * finds a login link in it, still cannot open the studio without the phone.
 *
 * What counts as the second step:
 *
 *   - the code the app shows now, or one step either side for a phone clock a
 *     little off, used once: a code already used does not open anything again;
 *   - one of ten recovery codes, shown once when it is turned on, each good
 *     once and kept only as a hash. Using one emails the account;
 *   - a passkey (lib/passkeys.ts), which already asks the device for its own
 *     check — a fingerprint, a face, a PIN — so it is never asked for a code.
 *
 * Turning it on needs a login from the last fifteen minutes and a right code
 * from the app; turning it off, or making new recovery codes, needs a right
 * code. Each of the three emails the account. Five wrong codes end a waiting
 * login, and an account answers ten codes an hour at most, so six digits
 * cannot be guessed by trying.
 *
 * Nobody is locked out, and nobody here has to unlock anybody by hand. Turning
 * it on asks for a recovery address — a second inbox, confirmed with a code
 * sent to it — and a creator who has lost the phone, the recovery codes and
 * every passkey has a link sent there from the code page: opening it turns
 * two-step login off and logs them in at once. Somebody who got into the
 * sign-in inbox alone cannot, because the link goes to the other one.
 *
 * When the recovery inbox is lost as well (or for an account set up before
 * there was one), the creator still gets in at once, from the same page, with
 * the emailed link alone — into a studio where what could take money, data or
 * the account itself away is locked for RESET_DAYS (LOCKED_NEEDS and
 * LOCKED_ACTIONS, said in the words of lib/locked-words.ts: payments, the
 * plan, the team, exports, imports, settings, email to the list or the
 * members, anything deleted for good, the sign-in address, passkeys,
 * two-step login). They can sell, edit
 * their products and pages, answer buyers and read their numbers meanwhile.
 * After those days two-step login turns off and nothing is locked. In that
 * time the account is emailed, every browser still logged in shows it, and any
 * login with a right code or a passkey — or one press of Cancel in the studio —
 * calls it off and logs the locked sessions out. So somebody who only has the
 * inbox gets nothing that matters before the owner can see it, and the owner
 * who really lost everything is back at work the same minute, without writing
 * to anyone. Exchanges and banks hold withdrawals after a recovery the same
 * way; NIST SP 800-63B-4 asks for the notices.
 *
 * The app's secret is sealed at rest (lib/secret-box.ts), bound to the
 * account's address, so a copy of the database alone opens nothing. If the
 * deployment's root secret were ever rolled the app's codes could no longer be
 * checked; the recovery codes and passkeys still let the creator in, and the
 * page says so.
 *
 *   nl:2fa:<hash>         the account's record: the sealed secret, when it was
 *                         turned on, the recovery codes' hashes, the last step used
 *   nl:2fa:setup:<hash>   a secret being set up, 10 minutes, tied to the session
 *   nl:2fa:hold:<hash>    a login that has passed the emailed link and waits
 *                         for its code, 10 minutes, tied to a cookie of that browser
 *   nl:2fa:rescue:<hash>  a link sent to the recovery address, 15 minutes, spent once
 *   nl:2fa:locked:<hash>  a session opened without the second step: until when it is locked, and when it
 *                         opened; kept as long as the session can last
 *   nl:2fa:lockedset:<hash> the account's locked sessions, to log them out on Cancel
 *   nl:2fa:lockedset:<hash>:kept when they last could not be logged out: those opened before stay locked
 *                         (the same mark under the name "any account": which accounts have one now, by tag)
 */
import { createHash, randomBytes, randomInt } from "node:crypto";
import { EMAIL_PATTERN, MAX_EMAIL_LENGTH, SESSION_COOKIE, SESSION_TTL_SECONDS, SessionsUnknownError, dropSecondStep, endSession, isMoving, normaliseEmail, openSession, sessionKeyOf } from "@/lib/auth";
import { UnknownReplyError, countOf, repliesFor, stringList } from "@/lib/redis-reply";
import { NIMBUS_FROM, isSenderConfigured, sendEmail } from "@/lib/email";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { type Held, deleteIfHeldOnly, setIfHeldOnly, withLock } from "@/lib/redis-lock";
import { essentialLimitState, withinLimit } from "@/lib/request-guard";
import { LOCKED_LIST } from "@/lib/locked-words";
import { seal, unseal } from "@/lib/secret-box";
import { SITE_URL } from "@/lib/site-url";
import { newSecret, otpauthUri, stepOf } from "@/lib/totp";
import { alignRecoveryLock, bindLink, endRecoveryLock, hideAddress, keepRecoveryAddress, linkStillBound, recoveryAddress } from "@/lib/recovery-address";

export { hideAddress };

export const TWO_STEP_COOKIE = "nl_2fa";
export const HOLD_SECONDS = 10 * 60;
const SETUP_SECONDS = 10 * 60;
const TRIES = 5;
const CODES_PER_HOUR = 10;
export const RECOVERY_CODES = 10;
const CODE_LETTERS = "abcdefghjkmnpqrstuvwxyz23456789";
/** How long a request to turn it off without a code waits before it does. */
export const RESET_DAYS = 7;
const ISSUER = "Marktmorgen";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const recordKey = (email: string) => `nl:2fa:${sha(`nimbus-2fa:${normaliseEmail(email)}`).slice(0, 40)}`;
const setupKey = (session: string) => `nl:2fa:setup:${sha(`nimbus-2fa-setup:${session}`).slice(0, 40)}`;
const lockedKey = (session: string) => `nl:2fa:locked:${sha(`nimbus-2fa-locked:${session}`).slice(0, 40)}`;
const lockedSetKey = (email: string) => `nl:2fa:lockedset:${sha(`nimbus-2fa-lockedset:${normaliseEmail(email)}`).slice(0, 40)}`;
/** When the account's locked sessions last could not be logged out (endLocked): those opened before stay locked until they end. */
const keptLockedKey = (email: string) => `${lockedSetKey(email)}:kept`;
/**
 * The accounts whose locked sessions are kept locked now, by accountTag, space-separated: only a session of one
 * of them with no lock of its own asks more. Kept as the mark of a name no address can be ("any account" has a
 * space), in the same family. Each account once, at most KEPT_ANY_MAX of them (KEPT_ANY_MAX × 41 bytes, read by
 * every lockedUntil); past that it is "*" (KEEP_ANY), the safe side: every session with no lock of its own then
 * asks whether it is in its account's kept set (keptListed, three commands more), so none that was is set free,
 * until the list lapses SESSION_TTL_SECONDS and a day after the last failed read.
 */
const KEPT_ANY_KEY = keptLockedKey("any account");
export const KEPT_ANY_MAX = 100;
/** In one command: the account's tag added once (never twice), "*" past KEPT_ANY_MAX, and the expiry set. */
export const KEEP_ANY = `-- marktmorgen:kept-any:v1
local v = redis.call('GET', KEYS[1]) or ''
if v ~= '*' and not string.find(' ' .. v .. ' ', ' ' .. ARGV[1] .. ' ', 1, true) then
  local n = 0
  for _ in string.gmatch(v, '%S+') do n = n + 1 end
  if n >= tonumber(ARGV[2]) then v = '*' elseif v == '' then v = ARGV[1] else v = v .. ' ' .. ARGV[1] end
end
redis.call('SET', KEYS[1], v, 'EX', ARGV[3])
return v == '*' and 0 or 1`;
/** How many times in a month the list was found past its ceiling (endLocked): a count, no account. */
const keptStarKey = (month: string) => `nl:2fa:keptstar:${month}`;

/** For the owner's report: how many times in `month` the list was past its ceiling; null when it cannot be read. */
export async function keptStarMonth(month: string): Promise<number | null> {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !isRedisConfigured()) return null;
  const [raw] = await redisPipeline([["GET", keptStarKey(month)]]);
  if (raw === null) return 0;
  return typeof raw === "string" && /^(0|[1-9][0-9]*)$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
}

/**
 * The owner's words for it, beside lib/store-forget-retry.ts storeForgetLine (Portuguese, numbers only; to be
 * wired into the monthly owner report with it: lib/company-margin-report.ts, 465 [MR2], Codex E). Empty when none.
 */
export function keptStarLine(month: string, times: number | null): string {
  if (times === null) return "Sessões travadas mantidas: não foi possível ler a contagem deste mês; o estado é desconhecido.";
  if (!times) return "";
  return `Sessões travadas mantidas em ${month}: em ${times} leituras ilegíveis, a lista de contas passou do teto de ${KEPT_ANY_MAX}. Enquanto isso durar, cada verificação de sessão sem trava própria custa 3 comandos Redis a mais, até ${SESSION_TTL_SECONDS / 86_400 + 1} dias depois da última dessas leituras.`;
}

/** A one-way tag of an account: its locked set's own hash, never the address. */
const accountTag = (email: string) => lockedSetKey(email).slice("nl:2fa:lockedset:".length);
const rescueKey = (token: string) => `nl:2fa:rescue:${sha(`nimbus-2fa-rescue:${token}`).slice(0, 40)}`;
/**
 * A code used once: the app's step, or a recovery code, taken with SET NX so
 * two logins that send the same code at the same moment never both pass.
 * Minutes for a step (it is past its window by then), a day for a recovery
 * code (it is gone from the record by then).
 */
const onceKey = (email: string, what: string) => `nl:2fa:once:${sha(`nimbus-2fa-once:${normaliseEmail(email)}:${what}`).slice(0, 40)}`;

async function spendOnce(email: string, what: string, seconds: number): Promise<boolean> {
  // Fresh only on SET NX's own "OK"; already there only on its null. Anything else is unknown (CX-123 rule 24):
  // it may have landed for another login, so the code is never taken as fresh on it.
  const replies = repliesFor(await redisPipeline([["SET", onceKey(email, what), "1", "NX", "EX", seconds]]), 1);
  if (replies?.[0] === "OK") return true;
  if (replies && replies[0] === null) return false;
  throw new UnknownReplyError("a code's once-mark");
}

/**
 * Every read-change-write of an account's two-step record holds its lock, and
 * every write under it is fenced (lib/redis-lock.ts): checking a code,
 * turning it off, new recovery codes, a request to turn it off without a
 * code and calling that off, turning it on, the recovery address's link and
 * a move. Two of them at the same moment never write back what the other
 * changed (an app code and recovery code A checked together never bring A
 * back), and nothing recreates a record turned off meanwhile. Emails go
 * after the lock is let go.
 */
const lockKey = (email: string) => `nl:2fa:lock:${sha(`nimbus-2fa-lock:${normaliseEmail(email)}`).slice(0, 40)}`;

function withTwoStep<T>(email: string, work: (held: Held) => Promise<T>): Promise<T> {
  return withLock(lockKey(email), 5, 4_000, work);
}

async function writeHeld(held: Held, email: string, record: TwoStep, options: { absent?: boolean } = {}): Promise<boolean> {
  return setIfHeldOnly(held, recordKey(email), JSON.stringify(record), options);
}

/**
 * The same, for a change that something else must follow (who is logged out, who is told): one whose answer was lost is
 * read back, under the same lock, and is made when the record says so. Read as not made, the retry would find it done
 * already and what follows would never happen.
 */
async function changedHeld(held: Held, email: string, record: TwoStep, made: (now: TwoStep) => boolean): Promise<boolean> {
  if (await writeHeld(held, email, record)) return true;
  const now = await read(email);
  return now !== null && made(now);
}

async function deleteHeld(held: Held, keys: string[]): Promise<boolean> {
  return deleteIfHeldOnly(held, keys);
}

const holdKey = (token: string) => `nl:2fa:hold:${sha(`nimbus-2fa-hold:${token}`).slice(0, 40)}`;
const context = (email: string) => `two-step|${normaliseEmail(email)}`;
// Not bound to the address, so a move of the sign-in address keeps them; each code is random enough on its own.
const codeHash = (code: string) => sha(`nimbus-2fa-code:${code.toLowerCase().replace(/[^a-z0-9]/g, "")}`);

/**
 * `reset`: when a request to turn it off without a code takes effect, in ms; 0 for none.
 * `backup`: the recovery address, confirmed when it was turned on; "" on a record from before.
 */
type TwoStep = { s: string; since: number; codes: string[]; last: number; reset: number; backup: string };

/**
 * Which app a record is (#4179): a print of its sealed secret, which a new setup always replaces. A code checked
 * against one generation proves nothing about another, so a login keeps its session only while it is the same.
 */
const generationOf = (record: TwoStep) => sha(`nimbus-2fa-generation:${record.s}`).slice(0, 32);

/**
 * The record as read: null only when Redis says there is none (GET null). A reply in any other shape, or a
 * record that does not parse, is unknown and throws (CX-123 rule 24): it is never read as "two-step login is
 * off", which would open a session on the emailed link alone.
 */
function parse(raw: unknown): TwoStep | null {
  if (raw === null) return null;
  if (typeof raw !== "string") throw new UnknownReplyError("the two-step record");
  let v: Partial<TwoStep>;
  try {
    v = JSON.parse(raw) as Partial<TwoStep>;
  } catch {
    throw new UnknownReplyError("the two-step record");
  }
  if (!v || typeof v !== "object" || typeof v.s !== "string") throw new UnknownReplyError("the two-step record");
  return {
    s: v.s,
    since: typeof v.since === "number" ? v.since : 0,
    codes: Array.isArray(v.codes) ? v.codes.filter((c): c is string => typeof c === "string" && /^[0-9a-f]{64}$/.test(c)) : [],
    last: typeof v.last === "number" ? v.last : -1,
    reset: resetOf(v.reset, v.since),
    backup: typeof v.backup === "string" && EMAIL_PATTERN.test(v.backup) ? v.backup : "",
  };
}

/**
 * The earliest moment a record of this code can say it was turned on: the repository was created on 15 August 2026
 * and two-step login shipped on 13 October 2026 (#318), and finishSetup writes `since: now`. A turn-on time before it
 * was never written here, so it is no floor for a turn-off day (Claude 1 on #2896).
 */
const TURNED_ON_FROM = Date.UTC(2026, 7, 15);

/**
 * The day two-step login turns off by itself, read only in a shape this code writes (Claude 5 on #2896): 0 (none
 * asked; an older record with no day reads so too), or a whole millisecond at least RESET_DAYS after it was turned
 * on (enterLocked writes the moment of the first request plus RESET_DAYS). Any other value is unknown and throws,
 * never a day already past that turns the second step off and opens a session on the emailed link alone. Once a
 * day is set, `since` is its floor, so it too must be the whole millisecond finishSetup writes (Claude 1 on #2896):
 * missing, text, null, a fraction, or a moment before this code existed (TURNED_ON_FROM; 1970 and zero included) is
 * unknown and throws, never a floor at 1970.
 */
function resetOf(reset: unknown, since: unknown): number {
  if (reset === undefined || reset === 0) return 0;
  if (typeof since !== "number" || !Number.isSafeInteger(since) || since < TURNED_ON_FROM) throw new UnknownReplyError("the two-step record's turn-on time");
  // An hour of room for one server's clock behind another's between turning it on and the first request.
  if (typeof reset === "number" && Number.isSafeInteger(reset) && reset > 0 && reset >= since + RESET_DAYS * 86_400_000 - 3_600_000) return reset;
  throw new UnknownReplyError("the two-step record's turn-off day");
}

async function read(email: string): Promise<TwoStep | null> {
  if (!isRedisConfigured()) return null;
  const replies = repliesFor(await redisPipeline([["GET", recordKey(email)]]), 1);
  if (!replies) throw new UnknownReplyError("the two-step record");
  return parse(replies[0]);
}


/** Ten recovery codes, "abcd-efgh", each from 31 letters and digits nobody misreads. */
function newCodes(): string[] {
  return Array.from({ length: RECOVERY_CODES }, () => {
    // randomInt draws each letter evenly; a byte taken modulo 31 would favour the first eight.
    const text = Array.from({ length: 8 }, () => CODE_LETTERS[randomInt(CODE_LETTERS.length)]).join("");
    return `${text.slice(0, 4)}-${text.slice(4)}`;
  });
}

/**
 * A short plain notice to the account's address when its second step changes
 * or is used. `backup`: the confirmed recovery address, told the same (in
 * `backupLine`'s words when they differ), for what happens on the path that
 * assumes somebody else may hold the sign-in inbox (MM-SA-19). Never twice to
 * one inbox.
 */
async function tell(email: string, subject: string, line: string, backup = "", backupLine = line): Promise<void> {
  if (!isSenderConfigured()) return;
  const address = normaliseEmail(email);
  await notice(address, subject, line);
  if (backup && normaliseEmail(backup) !== address) {
    await notice(normaliseEmail(backup), subject, `This is the recovery address for the Marktmorgen account ${address}, so you get this notice too.\n\n${backupLine}`);
  }
}

async function notice(to: string, subject: string, line: string): Promise<void> {
  const when = new Date().toISOString().replace("T", " ").slice(0, 16);
  await sendEmail({ meter: { by: "company" },
    from: NIMBUS_FROM,
    to,
    replyTo: "support@marktmorgen.com",
    subject,
    text: [
      line,
      "",
      `When: ${when} UTC`,
      "",
      "If this was you, there is nothing to do.",
      "",
      "If it was not you: log in at",
      `${SITE_URL}/signin`,
      "choose “Log out of all devices” at the bottom of your studio, make new recovery codes under Two-step login, and reply to this email so we can help.",
    ].join("\n"),
  }).catch(() => false);
}

/**
 * `reset`: when a pending request to turn it off without a code takes effect, in ms; 0 for none.
 * `backup`: the recovery address, partly hidden ("v•••@g•••.com"), or "" when there is none.
 */
export type TwoStepStatus = { on: boolean; since: number; codesLeft: number; reset: number; backup: string };


/** The account's recovery address (lib/recovery-address.ts); a record from before kept its own. */
async function backupOf(email: string, record: TwoStep): Promise<string> {
  return (await recoveryAddress(email)) || record.backup;
}

/**
 * Takes the address that a two-step record made in the login's first hours (October 13, 2026: the account's own
 * recovery address came that afternoon) keeps as its own, when the account's recovery address is removed or replaced (#4262): left there, it would come back as
 * the recovery address (backupOf), and rescue links would go on being emailed to an inbox the owner took away. Answers that address, or "" when the record holds none.
 * A write that is not confirmed throws, so the caller never says that it went.
 */
export async function takeOldBackup(email: string): Promise<string> {
  return withTwoStep(email, async (held) => {
    const record = await read(email);
    if (!record || !record.backup) return "";
    if (!(await changedHeld(held, email, { ...record, backup: "" }, (now) => !now.backup))) throw new UnknownReplyError("taking the recovery address out of the two-step record");
    return record.backup;
  });
}

/** The same for an address, read whether or not two-step login is on: what lib/passkeys.ts tells as well. */
export async function recoveryAddressOf(email: string): Promise<string> {
  const record = await read(email);
  return record ? backupOf(email, record) : recoveryAddress(email);
}

export async function twoStepStatus(email: string): Promise<TwoStepStatus> {
  // A request whose days are over turns it off here too, so the studio never shows it as pending.
  await resetIfDue(email);
  const record = await read(email);
  return record
    ? { on: true, since: record.since, codesLeft: record.codes.length, reset: record.reset, backup: await backupOf(email, record).then((b) => (b ? hideAddress(b) : "")) }
    : { on: false, since: 0, codesLeft: 0, reset: 0, backup: "" };
}

const day = (ms: number) => new Date(ms).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });

/**
 * What a session opened without the second step may not do until its days
 * are over (lib/studio-route.ts studioAccess): everything that moves money or
 * data out, changes who can get in, or cannot be undone. "erase" (deleting a
 * person and everything the store keeps about them, lib/person-erasure.ts)
 * cannot be undone, so it waits too (4 November 2026, C2-76).
 */
export const LOCKED_NEEDS: readonly string[] = ["billing", "payments", "team", "delete", "export", "settings", "send", "import", "erase"];

/**
 * Single actions under a permission the locked session otherwise keeps, that
 * cannot be undone, keyed by permission. Each is matched under every route
 * of that permission, so a name used by one route only ("lesson-remove") is
 * unique to it and never read from the request's path. Adding and editing
 * stay open; what deletes something for good, or emails many people at once,
 * waits (4 November 2026, C2-76, after a review found the same harm through
 * other doors):
 *
 *   - products: "remove" (a product with its files, picture, course and page:
 *     app/api/store/product; a price option and its file: option; a podcast
 *     episode and its audio: podcast; a page funnel: page-funnels; a lesson
 *     video's captions: stream/captions; the product picture: image),
 *     "clear" (every license key: keys; a bundle's list: bundle), "detach"
 *     (the product's file and the buyers' stamped copies: file/attach),
 *     "replace" (a new file, picture, video or audio that deletes the old one,
 *     or a page saved without pictures it showed), and in a course
 *     (app/api/store/course) a lesson, a module or a lesson file taken out
 *     ("lesson-remove", "module-remove", "media-remove"), an assignment taken
 *     off with the work handed in ("task-remove"), a quiz taken off
 *     ("quiz-remove"), a student's certificate withdrawn ("withdraw") and a
 *     lesson comment deleted ("cm-delete"). A waitlist's "launch" (one email,
 *     in the creator's own words, to everyone on it) needs "send" since the
 *     audit of 11 November 2026, so it is held by LOCKED_NEEDS above;
 *   - page: "remove" (a form with its answers, a site page, a saved block, a
 *     link, a short link, the store photo), "delete" (a blog post), "clear"
 *     (the questions the answers and the assistant missed) and "replace";
 *   - events: "cancel" and "delete" (an event, emailing everyone coming) and
 *     "move" (an edit that changes the time, emailing everyone coming);
 *   - community: "report-delete" (a reported post or comment), "held-remove"
 *     (a member's post or comment waiting for approval, not published:
 *     app/api/store/community/approval), and, for the
 *     creator inside their own community (app/api/store/community, chat and
 *     the lesson comments, where the owner is known by the address and not
 *     by studioAccess), "email" (an announcement emailed to every member),
 *     "delete", "delete-comment", "unsay" and "clear" (the chat room);
 *   - orders: "remove" (a task on a person), "unnote" (a note on a person),
 *     "undeal" (a deal), "fields-remove" (the store's own fields saved without
 *     one it had, which takes that field's answers off every person: crm),
 *     "unpipeline" (a whole pipeline taken away: its stages go and every deal
 *     in it loses the stage it was in), "resend" (a buyer's purchase email sent again, which carries the
 *     product's thank-you note: a note rewritten in that session would go to
 *     every buyer listed);
 *     stats: "remove" (a note or a spend on the numbers);
 *     draft: "drop" (an outreach pitch), "segment-remove", "draft-remove";
 *     reviews: "photo" (a buyer's photo taken off a review).
 *
 * A route whose action is not its body's `action` names it to
 * guardStoreWrite (lib/store-request.ts); one that learns only from what is
 * kept that a write would delete (a replacement) asks lockedFor first.
 * tests/locked-deletes.test.ts holds every route that deletes to one of them.
 */
export const LOCKED_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  products: ["remove", "clear", "detach", "replace", "lesson-remove", "module-remove", "media-remove", "task-remove", "quiz-remove", "withdraw", "cm-delete"],
  page: ["remove", "delete", "clear", "replace"],
  events: ["cancel", "delete", "move"],
  community: ["report-delete", "held-remove", "email", "delete", "delete-comment", "unsay", "clear"],
  orders: ["remove", "unnote", "undeal", "unpipeline", "fields-remove", "resend"],
  stats: ["remove"],
  draft: ["drop", "segment-remove", "draft-remove"],
  reviews: ["photo"],
};

/** Whether a locked session may not do `need` (with `action`, when the route names one). */
export function lockedOut(need: string, action = ""): boolean {
  if (LOCKED_NEEDS.includes(need)) return true;
  if (!action || !Object.hasOwn(LOCKED_ACTIONS, need)) return false;
  return LOCKED_ACTIONS[need].includes(action);
}

/**
 * The same question for a route that does not go through studioAccess, or
 * learns only from what is kept that a write deletes something: whether the
 * session in these cookies is locked and may not do it. Asks Redis only when
 * the action is one that waits.
 */
export async function lockedFor(
  request: { cookies: { get(name: string): { value: string } | undefined } },
  need: string,
  action: string,
): Promise<boolean> {
  return lockedOut(need, action) && (await lockedUntil(request.cookies.get(SESSION_COOKIE)?.value)) > 0;
}

/** A time in ms as this code writes it: digits only, no sign, space, exponent or leading zero, and safe; else null. */
function timeOf(text: unknown): number | null {
  if (typeof text !== "string" || !/^(0|[1-9][0-9]*)$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * Until when a session is locked, in ms, or 0 for a session that is not.
 *
 * Past its day, a session let in without the second step is still locked,
 * until it ends, when the account's locked sessions could not be logged out
 * after it was opened (keptLockedKey, review of #2556): Cancel or a full
 * login said it must go, so the day never sets it free.
 */
export async function lockedUntil(session: string | undefined, now = Date.now()): Promise<number> {
  if (!session || !/^[0-9a-f]{64}$/.test(session) || !isRedisConfigured()) return 0;
  // One command (MGET): the session's lock, the accounts whose locked sessions are kept locked now, and the
  // session's owner. Every session of every other account stops here (review of #2556 at df8030300: one command).
  const replies = repliesFor(await redisPipeline([["MGET", lockedKey(session), KEPT_ANY_KEY, await sessionKeyOf(session)]]), 1);
  const values = repliesFor(replies?.[0], 3);
  // An answer in any other shape is unknown (CX-123 rule 24): locked, never read as a session with no lock.
  const unknown = () => now + SESSION_TTL_SECONDS * 1000;
  if (!values || values.some((value) => value !== null && typeof value !== "string")) return unknown();
  const [raw, anyKept, ownerRaw] = values;
  const owner = typeof ownerRaw === "string" && ownerRaw ? ownerRaw : null;
  if (typeof raw !== "string") {
    // No lock of its own: a lock written before 5 November 2026 lapsed on its day (review of #2556 at
    // 47161b86e). A session of an account whose locked sessions are kept locked (listed in KEPT_ANY_KEY,
    // or that list in another shape) asks whether it is still in its account's kept set (keptListed).
    if (!owner || anyKept === null) return 0;
    // "*": more accounts than KEPT_ANY_MAX, so every such session asks (the safe side).
    if (typeof anyKept === "string" && anyKept !== "*" && !anyKept.split(" ").includes(accountTag(owner))) return 0;
    return keptListed(session, owner, now);
  }
  // "<until>|<opened>"; a value written before 5 November 2026 is "<until>" alone, opened at an unknown time.
  const parts = raw.split("|");
  const [untilText, openedText] = parts;
  // A lock this code did not write is unknown too: locked, never set free.
  const until = timeOf(untilText);
  if (parts.length > 2 || until === null) return unknown();
  if (until > now) return until;
  if (!owner) return 0;
  const second = repliesFor(await redisPipeline([["GET", keptLockedKey(owner)], ["PTTL", lockedKey(session)]]), 2);
  if (!second) return unknown();
  const [kept, left] = second;
  if (kept === null) return 0;
  // The mark and the opening time are read in the grammar this code writes them in (Codex J at f0399d65, Claude 5
  // at 24ea9aa1): "", " ", "1e2" or "0x10" are no time, and a mark or an opening in another shape counts as kept
  // (CX-123 rule 24): locked, never set free. An old lock with no opening time was not opened after any mark.
  const since = timeOf(kept);
  const opened = openedText === undefined ? null : timeOf(openedText);
  if (since !== null && opened !== null && opened > since) return 0;
  const ms = countOf(left);
  return now + (ms !== null && ms > 0 ? ms : SESSION_TTL_SECONDS * 1000);
}

/**
 * A session whose own lock is gone, of an account whose locked sessions are
 * kept locked (endLocked could not read them): locked, until the account's
 * set ends, when the session is still in it. The set is not read whole: only
 * whether this session is a member; an answer of another shape counts as one.
 * Three commands, only for the sessions of such an account, for as long as its
 * mark lasts (at most SESSION_TTL_SECONDS and a day after the failed read).
 * The three replies are read only in their exact shape (CX-123 rule 24): a
 * pipeline cut short, with a reply too many, a hole, a getter or a Proxy is
 * unknown, and an unknown lock is locked, never set free by a stray zero.
 */
async function keptListed(session: string, owner: string, now: number): Promise<number> {
  const replies = repliesFor(await redisPipeline([["EXISTS", keptLockedKey(owner)], ["SISMEMBER", lockedSetKey(owner), session], ["PTTL", lockedSetKey(owner)]]), 3);
  if (!replies) return now + SESSION_TTL_SECONDS * 1000;
  const [kept, member, left] = replies;
  if (countOf(kept) === 0 || countOf(member) === 0) return 0;
  const ms = countOf(left);
  return now + (ms !== null && ms > 0 ? ms : SESSION_TTL_SECONDS * 1000);
}

/**
 * Asked from the code page by somebody who has just opened an emailed link and
 * has neither a code, a passkey nor their recovery inbox: a session opens at
 * once, locked (LOCKED_NEEDS) until two-step login turns off by itself
 * RESET_DAYS after the first such request, unless the owner calls it off.
 * Asking again does not move the day. Answers the session to set.
 */
export async function enterLocked(token: string, now = Date.now()): Promise<{ session: string; email: string; until: number } | null> {
  const held = await heldInfo(token);
  const email = held?.email ?? null;
  const record = email ? await read(email) : null;
  if (!email || !record) return null;
  // Who is told, and everything else the notice needs, is read before anything is written (review of #2883; Claude 6
  // on #2948): an unknown recovery address (rule 24) throws here, with the waiting login not spent, no reset day set
  // and nothing opened, so two-step login never turns off on a login the owner was not told of.
  const backup = await backupOf(email, record);
  const through = (to: "sign-in" | "recovery") =>
    held?.viaRecovery ? "a login link sent to your recovery address" : to === "sign-in" ? "a login link sent to this address" : "a login link sent to the sign-in address";
  // Spent, as a right code spends it: one waiting login, one session.
  const [removed] = await redisPipeline([["DEL", holdKey(token)]]);
  if (countOf(removed) !== 1) return null;
  const marked = await withTwoStep(email, async (held) => {
    const current = await read(email);
    if (!current) return null;
    const first = current.reset === 0;
    const until = first ? now + RESET_DAYS * 86_400_000 : current.reset;
    if (first && !(await writeHeld(held, email, { ...current, reset: until }))) return null;
    return { first, until };
  });
  if (!marked) return null;
  const { first, until } = marked;
  // Nobody is let in and nobody told until the session opens and the recovery lock holds the same day. Short of that,
  // the day this login set is taken back (Claude 5 on #2948): two-step login never turns off by itself on a login that
  // never happened, of which the owner was never told. A day an earlier login set is left as it was.
  let session = "";
  try {
    session = await openLockedSession(email, until, now);
    // The same day for a later login through the recovery address, which then opens everything once it has passed.
    await alignRecoveryLock(email, until, now);
    // Called off while this session was being opened (cancelReset): who called it off read the list without it, and it
    // would have been let in after the owner was told that everybody had been logged out.
    const still = await read(email);
    if (still && still.reset !== until) {
      if (!(await endSession(session))) console.error("logging out a session let in while its reset day was called off was not confirmed");
      await endRecoveryLock(email);
      return null;
    }
  } catch (error) {
    if (session && !(await endSession(session).catch(() => false))) console.error("taking back a locked session whose recovery lock was not aligned failed");
    if (first) await takeBackReset(email, until);
    throw error;
  }
  const opened = (to: "sign-in" | "recovery") => `Somebody who opened ${through(to)} said they no longer have your authenticator app, your recovery codes, a passkey or your recovery address, and was let in. Until ${day(until)}, ${LOCKED_LIST} are locked for them; after that, two-step login turns off.

If that was you, keep working: everything else is open.

If it was not you, somebody can read your email: log in with your app's code or a passkey, or open your studio in a browser that is still logged in and press Cancel. That logs them out and keeps two-step login on. Then change your email password.`;
  // Told to the recovery address too (MM-SA-19), read above before the login was spent.
  await tell(
    email,
    first ? "Your Marktmorgen account was opened without two-step login" : "Your Marktmorgen account was opened again without two-step login",
    opened("sign-in"),
    backup,
    opened("recovery"),
  );
  return { session, email, until };
}

/**
 * Takes back the reset day a login without the second step set, when that login never opened: only while the record
 * still holds that very day, under the record's lock. A failure here is logged, never thrown over the login's own.
 */
async function takeBackReset(email: string, until: number): Promise<void> {
  try {
    const undone = await withTwoStep(email, async (held) => {
      const current = await read(email);
      if (!current || current.reset !== until) return true;
      return writeHeld(held, email, { ...current, reset: 0 });
    });
    if (!undone) console.error("taking back the reset day of a login without two-step that never opened failed");
  } catch (error) {
    console.error("taking back the reset day of a login without two-step that never opened failed");
  }
}

/** Opens a session locked (LOCKED_NEEDS) until `until`, logged out by Cancel or a full login. */
export async function openLockedSession(email: string, until: number, now = Date.now()): Promise<string> {
  const session = await openSession(email);
  const seconds = Math.max(60, Math.ceil((until - now) / 1000));
  // Without its lock it is a full session: one whose lock is not confirmed is taken back, never handed out.
  const takeBack = async () => {
    if (!(await endSession(session))) console.error("taking back a locked session whose lock was not confirmed failed");
  };
  let replies: unknown[] | null;
  try {
    replies = repliesFor(await redisPipeline([
      // Kept as long as the session can last, with when it opened: past its day it says whether the session
      // was opened before its account's locked sessions could not be logged out (lockedUntil).
      ["SET", lockedKey(session), `${until}|${now}`, "EX", Math.max(seconds, SESSION_TTL_SECONDS)],
      ["SADD", lockedSetKey(email), session],
      ["EXPIRE", lockedSetKey(email), seconds + 86_400],
    ]), 3);
  } catch (error) {
    await takeBack();
    throw error;
  }
  // The lock's SET answered "OK" and the account's locked set its 0 or 1 twice (CX-123 rule 24), as openSession
  // reads its own writes; anything else fails the login, said by the callers as a failed login, and the session's
  // id is never given out (review of #2948 at 929dec4d; tests/auth-sessions-exact.test.ts).
  const counted = (reply: unknown) => countOf(reply) === 0 || countOf(reply) === 1;
  if (!replies || replies[0] !== "OK" || !counted(replies[1]) || !counted(replies[2])) {
    await takeBack();
    throw new UnknownReplyError("a locked session's lock");
  }
  return session;
}

/**
 * A full login — the sign-in inbox without two-step login, a right code or a
 * passkey — ends what the recovery address opened (lib/recovery-address.ts):
 * its locked sessions are logged out, and the account is told when there were any.
 */
export async function endRecoveryAccess(email: string): Promise<void> {
  if (!(await endRecoveryLock(email))) return;
  const ended = await endLocked(email);
  if (ended === "ended") {
    await tell(email, "What your recovery address opened was closed", "Your account was just logged in with your sign-in email, a code or a passkey, so the browsers that got in through your recovery address were logged out.");
    return;
  }
  await tell(email, "Log out of all devices to close what your recovery address opened", `Your account was just logged in with your sign-in email, a code or a passkey, but the browsers that got in through your recovery address could not be logged out just now. ${ended === "kept" ? STILL_LOCKED : NOT_KEPT}`);
}

/**
 * Said when the locked sessions could not be read (audit SG2, finding 5):
 * they stay locked, as their own marks are kept, and the owner can end them.
 */
export const STILL_LOCKED = `Until they are logged out, ${LOCKED_LIST} stay locked for them. Log them out now: choose “Log out of all devices” at the bottom of your studio.`;

/**
 * Said instead when they could not be logged out and the account's mark that keeps them locked past their day
 * could not be confirmed either (review of #4491): never that they stay locked.
 */
export const NOT_KEPT = "We also could not confirm that they are still locked. Log them out now: choose “Log out of all devices” at the bottom of your studio.";

/**
 * Logs out every session opened without the second step: "ended". "kept",
 * with nothing logged out or deleted, when they could not be read in their exact
 * shape or the read failed (audit SG2, finding 5; review of #4491): the set is
 * the only way to them, so it is kept, and the account is marked with the
 * moment, so that every locked session opened before it stays locked until it
 * ends, past its day too (lockedUntil; review of #2556: the day alone would set
 * them free). "unkept" when that mark could not be confirmed either: they are
 * never said to stay locked then. Never throws once the reset day is called
 * off before it (cancelReset), so a failure never leaves them unmarked unsaid.
 */
async function endLocked(email: string, now = Date.now()): Promise<"ended" | "kept" | "unkept"> {
  // A read that fails is a read not done (review of #4491): kept locked as one in another shape, never thrown past
  // the mark, as the reset day is already called off.
  const members = await redisPipeline([["SMEMBERS", lockedSetKey(email)]]).then(
    ([reply]) => reply,
    () => {
      console.error("reading the sessions let in without a second step failed");
      return undefined;
    },
  );
  const sessions = stringList(members);
  if (!sessions) {
    console.error("logging out the sessions let in without a second step failed");
    return (await keepLocked(email, now)) ? "kept" : "unkept";
  }
  // Each logout read as endSession answers it (CX-123 rule 24; issue #4364): only one confirmed loses its lock and its
  // place in the list. One not confirmed (a delete answering in another shape, or a failure) may still be open: its
  // lock and its place stay, and the account is kept locked as when the list cannot be read, so it stays locked past
  // its day and the owner is never told it was logged out.
  const open: string[] = [];
  for (const session of sessions) if ((await endSession(session)) !== true) open.push(session);
  if (open.length) {
    const ended = sessions.filter((session) => !open.includes(session));
    console.error("logging out the sessions let in without a second step was not confirmed for every one of them; those stay locked");
    // The mark first, then the clearing of those logged out (review of #4491): a clearing that fails leaves a lock
    // on a session that is gone, which opens nothing; one that threw before the mark would set the others free.
    const kept = await keepLocked(email, now);
    if (ended.length) {
      await redisPipeline([["DEL", ...ended.map((session) => lockedKey(session))], ["SREM", lockedSetKey(email), ...ended]]).catch(() =>
        console.error("clearing the locks of the sessions logged out failed"),
      );
    }
    return kept ? "kept" : "unkept";
  }
  // Only the sessions read leave the set, with their locks (Codex X6's LOW on #4491): one let in after the read keeps its
  // place, the only way to it. A clean-up that fails is said and passed over, as the other path's: every session read
  // was logged out, so the call-off says so (a lock left on a session that is gone opens nothing).
  if (sessions.length) {
    await redisPipeline([["DEL", ...sessions.map((session) => lockedKey(session))], ["SREM", lockedSetKey(email), ...sessions]]).catch(() =>
      console.error("clearing the locks of the sessions logged out failed"),
    );
  }
  // A passkey removal one of them asked for stays: only "Keep it" calls one off (lib/passkeys.ts).
  return "ended";
}

/**
 * Keeps an account's locked sessions locked when they could not all be logged out (endLocked): the list is kept
 * and the account is marked with the moment, so that every locked session opened before it stays locked until it
 * ends, past its day too (lockedUntil, keptListed). True only when all three replies are confirmed in their exact
 * shape: the mark "OK", the account listed (KEEP_ANY: 1, or 0 for "*") and the set's expiry (0 when it is gone, 1).
 * Answered in another shape, or failed, the same three commands are sent once more (each is idempotent), and false
 * when they are not confirmed either (review of #4491, CX-123 rule 24): whoever says so to the owner then never says
 * they stay locked. Never throws: it runs after the reset day is called off (cancelReset).
 */
async function keepLocked(email: string, now: number): Promise<boolean> {
  const keep = () =>
    redisPipeline([
      // Not read, only kept: the set outlives every session in it, so a lock that lapses on its day (one written
      // before 5 November 2026) still finds its session listed (lockedUntil, keptListed).
      ["SET", keptLockedKey(email), String(now), "EX", SESSION_TTL_SECONDS + 86_400],
      // Listed by a one-way tag of the account, never its address: once, at most KEPT_ANY_MAX (KEEP_ANY).
      ["EVAL", KEEP_ANY, 1, KEPT_ANY_KEY, accountTag(email), KEPT_ANY_MAX, SESSION_TTL_SECONDS + 86_400],
      ["EXPIRE", lockedSetKey(email), SESSION_TTL_SECONDS + 86_400],
    ]).then(
      // A pipeline in another shape (cut short, a reply too many, a hole) is answered but unknown: [].
      (replies): unknown[] => repliesFor(replies, 3) ?? [],
      () => {
        console.error("marking the account's locked sessions as kept locked failed");
        return null;
      },
    );
  const zeroOrOne = (reply: unknown) => countOf(reply) === 0 || countOf(reply) === 1;
  const confirmed = (replies: unknown[] | null) => replies !== null && replies.length === 3 && replies[0] === "OK" && zeroOrOne(replies[1]) && zeroOrOne(replies[2]);
  let replies = await keep();
  if (!confirmed(replies)) replies = await keep();
  const kept = confirmed(replies);
  if (!kept) console.error("the mark that keeps an account's locked sessions locked past their day was not confirmed");
  // The list past its ceiling ("*", or an answer of another shape): every session with no lock of its own now
  // pays LOCKED_UNTIL_STAR_EXTRA (tests/plan-cost-registry.ts) on each lockedUntil. Said, and counted for the
  // owner's report (keptStarMonth, keptStarLine; review of #2556 at 4d8ac350e), never only kept. Not counted when
  // nothing answered, nor when the replies as a whole are in another shape (Codex X6's LOW on #4491): nothing says the
  // list was written then.
  if (replies && replies.length === 3 && countOf(replies[1]) !== 1) {
    console.error("too many accounts' locked sessions could not be logged out: every session with no lock of its own is checked, three commands more a load, until the sessions' last day");
    const month = new Date(now).toISOString().slice(0, 7);
    await redisPipeline([["INCR", keptStarKey(month)], ["EXPIRE", keptStarKey(month), 400 * 86_400]]).catch(() =>
      console.error("counting the list past its ceiling failed"),
    );
  }
  return kept;
}

/** Whether browsers let in without the second step are still on the account's list; not known is said and taken for none, so it never stops a login. */
async function anyLetIn(email: string): Promise<boolean> {
  try {
    return (countOf(repliesFor(await redisPipeline([["SCARD", lockedSetKey(email)]]), 1)?.[0]) ?? 0) > 0;
  } catch {
    console.error("counting the sessions let in without a second step failed");
    return false;
  }
}

/**
 * Calls off a pending request: the owner logged in with a code or a passkey,
 * or pressed Cancel. The locked sessions are logged out: true. "kept-locked"
 * when they could not be read, so they were not logged out and stay locked
 * until they end (endLocked); whoever says so to the owner never says they
 * were logged out (review of #2556). "not-kept" when, besides, the mark that
 * keeps them locked could not be confirmed: never said to stay locked (review
 * of #4491). False only when no request waits. A call-off whose write is not
 * confirmed throws (#4355): the day may still stand, and would turn two-step
 * login off behind the owner's back, so nobody is told it was called off and
 * no login succeeds on it. Asked again, it is called off then.
 *
 * With no request waiting, browsers still on the list are ones an earlier call-off did not log out (its answer was lost,
 * or their logout was not confirmed): they are logged out now, and the owner is told that alone.
 */
export async function cancelReset(email: string, why: "login" | "studio" | "recovery"): Promise<boolean | "kept-locked" | "not-kept"> {
  const called = await withTwoStep(email, async (held) => {
    const record = await read(email);
    if (!record) return false;
    if (record.reset === 0) return (await anyLetIn(email)) ? "before" : false;
    if (!(await changedHeld(held, email, { ...record, reset: 0 }, (now) => now.reset === 0))) throw new UnknownReplyError("calling off the request to turn off two-step login");
    return true;
  });
  if (!called) return false;
  const ended = await endLocked(email);
  await endRecoveryLock(email);
  if (called === "before") {
    const now = why === "login" ? "Your account was just logged in with a code or a passkey" : "Somebody with your second step just asked for it from your studio";
    await tell(
      email,
      ended === "ended" ? "Browsers let in without your second step were logged out" : "Log out of all devices to close browsers let in without your second step",
      ended === "ended" ? `${now}, so the browsers that had been let in without it were logged out.` : `${now}, but the browsers that had been let in without it could not be logged out just now. ${ended === "kept" ? STILL_LOCKED : NOT_KEPT}`,
    );
    return ended === "ended" ? true : ended === "kept" ? "kept-locked" : "not-kept";
  }
  const canceled =
    why === "login"
      ? "Your account was just logged in with a code or a passkey, so the request to turn off two-step login was canceled"
      : why === "recovery"
        ? "The recovery address was changed from your studio, so the request to turn off two-step login was canceled"
        : "The request to turn off two-step login was canceled from your studio";
  await tell(
    email,
    "Two-step login stays on for your Marktmorgen account",
    ended === "ended"
      ? `${canceled}, and the browsers let in without it were logged out.`
      : `${canceled}, but the browsers let in without it could not be logged out just now. ${ended === "kept" ? STILL_LOCKED : NOT_KEPT}`,
  );
  return ended === "ended" ? true : ended === "kept" ? "kept-locked" : "not-kept";
}

/**
 * For the emailed link: whether a request to turn it off has waited its days.
 * When it has, two-step login is turned off here, and the link logs in alone.
 */
export async function resetIfDue(email: string, now = Date.now()): Promise<boolean> {
  // Never during a move, or while one is left broken (lib/auth.ts isMoving): the app is one of the ways in
  // being carried, and the owner's way back in while the move cannot be read.
  if (await isMoving(email)) return false;
  const backup = await withTwoStep(email, async (held) => {
    const record = await read(email);
    if (!record || record.reset === 0 || now < record.reset) return null;
    // Read before the record goes: an account from before kept its recovery address on it. One that cannot be read
    // (UnknownReplyError) is never taken for none: two-step login stays on and the day waits for a read that
    // answers, so the turn-off is never told only to the sign-in inbox (MM-SA-19; VR2 audit).
    const kept = await backupOf(email, record).catch((error: unknown) => {
      if (!(error instanceof UnknownReplyError)) throw error;
      console.error("reading the recovery address before turning two-step login off failed");
      return null;
    });
    if (kept === null) return null;
    return (await deleteHeld(held, [recordKey(email), lockedSetKey(email)])) ? kept : null;
  });
  if (backup === null) return false;
  // What the app opened goes with it (lib/auth.ts dropSecondStep). Sessions that could not be read keep marks that
  // hold nothing while no app is on, and that turning one on again takes first (finishSetup); the account is told all the same.
  await dropAppSessions(email);
  await tell(email, "Two-step login is off for your Marktmorgen account", `Two-step login was turned off ${RESET_DAYS} days after you got in without it, and nothing in your studio is locked any more. You can turn it on again in your studio, with a new app setup and new recovery codes.`, backup);
  return true;
}

/**
 * Logs out what the app opened, once it is off. Sessions that could not be
 * read (lib/auth.ts SessionsUnknownError) are logged as an error and not said
 * as logged out; the notices that follow say only that the app is off. Their
 * marks hold nothing while no app is on (lib/second-step-gate.ts), and
 * turning an app on again takes them first (finishSetup), or refuses.
 */
async function dropAppSessions(email: string): Promise<void> {
  try {
    await dropSecondStep(email, (mark) => mark === "app" || mark === "recovery");
  } catch (error) {
    if (!(error instanceof SessionsUnknownError)) throw error;
    console.error("logging out what the app opened failed");
  }
}

export async function twoStepOn(email: string): Promise<boolean> {
  return (await read(email)) !== null;
}

/** A six-digit code for confirming the recovery address, and its hash. */
function confirmCode(): { code: string; hash: string } {
  const code = String(randomInt(1_000_000)).padStart(6, "0");
  return { code, hash: sha(`nimbus-2fa-backup:${code}`) };
}

export type SetupStart = { secret: string; uri: string } | "already" | "backup" | "same" | "limited" | "unsent";

/**
 * A new secret for the app, kept against the session setting it up, and a
 * code sent to the recovery address to confirm it is one the creator reads.
 */
export async function startSetup(email: string, session: string, backupRaw: string): Promise<SetupStart> {
  if (await twoStepOn(email)) return "already";
  // An account that already has a confirmed recovery address uses it, with no new code.
  const existing = await recoveryAddress(email);
  if (existing) {
    const secret = newSecret();
    await redisPipeline([["SET", setupKey(session), JSON.stringify({ e: normaliseEmail(email), s: seal(secret, context(email)), b: existing, c: "" }), "EX", SETUP_SECONDS]]);
    return { secret, uri: otpauthUri(secret, normaliseEmail(email), ISSUER) };
  }
  const backup = normaliseEmail(backupRaw);
  if (!backup || backup.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(backup)) return "backup";
  if (backup === normaliseEmail(email)) return "same";
  // A company-paid email to an address the person typed: past the hour's codes "limited"; a count that cannot be read
  // sends nothing and says so ("unsent"), never "limited" and never sent uncounted (Claude 6 on #2674).
  const codes = await essentialLimitState("two-step-backup", normaliseEmail(email), 5, 60 * 60);
  if (codes !== "within") return codes === "exceeded" ? "limited" : "unsent";
  const secret = newSecret();
  const confirm = confirmCode();
  const sent = isSenderConfigured()
    ? await sendEmail({ meter: { by: "company" },
        from: NIMBUS_FROM,
        to: backup,
        replyTo: "support@marktmorgen.com",
        subject: `${confirm.code} is your code to confirm a recovery address`,
        text: [
          `The Marktmorgen account ${normaliseEmail(email)} is choosing this address to recover it, if its owner ever loses their phone.`,
          "",
          `Your code: ${confirm.code}`,
          "",
          "It works for ten minutes. If you did not expect this, ignore it: nothing happens unless the code is typed in.",
        ].join("\n"),
      }).catch(() => false)
    : false;
  if (!sent) return "unsent";
  await redisPipeline([["SET", setupKey(session), JSON.stringify({ e: normaliseEmail(email), s: seal(secret, context(email)), b: backup, c: confirm.hash }), "EX", SETUP_SECONDS]]);
  return { secret, uri: otpauthUri(secret, normaliseEmail(email), ISSUER) };
}

/** Turns it on once the app shows a right code and the recovery address's code is right; returns the recovery codes, shown this once. */
export async function finishSetup(
  email: string,
  session: string,
  typed: string,
  backupCode: string,
  now = Date.now(),
  /** Asked again under the record's lock, just before it is written (review of 8b4ddf6ee); it must take no lock. */
  mayAdd: () => Promise<boolean> = async () => true,
): Promise<{ codes: string[] } | "expired" | "wrong" | "backup-wrong" | "already" | "second_step" | "sessions"> {
  if (await twoStepOn(email)) return "already";
  const [raw] = await redisPipeline([["GET", setupKey(session)]]);
  let pending: { e?: unknown; s?: unknown; b?: unknown; c?: unknown } = {};
  try {
    pending = typeof raw === "string" ? (JSON.parse(raw) as typeof pending) : {};
  } catch {
    pending = {};
  }
  if (pending.e !== normaliseEmail(email) || typeof pending.s !== "string" || typeof pending.b !== "string" || typeof pending.c !== "string") return "expired";
  // "" for an address the account had already confirmed (startSetup).
  if (pending.c !== "" && sha(`nimbus-2fa-backup:${backupCode.replace(/\D/g, "")}`) !== pending.c) return "backup-wrong";
  const opened = unseal(pending.s, context(email));
  if (!opened.ok) return "expired";
  const step = stepOf(opened.value, typed, now);
  if (step === null) return "wrong";
  const codes = newCodes();
  // Only where none is there yet, under the lock: turning it on twice at once makes one record, never two sets of codes.
  const made = await withTwoStep(email, async (held) => {
    if (!(await mayAdd())) return "second_step" as const;
    // What an app turned on before opened goes before a new one is on (review of #2556): a mark "app" or
    // "recovery" left on a session whose logout could not be read (resetIfDue, spendRescue) would otherwise hold
    // again for the new app. This session only loses its mark. Unread: the app is not turned on.
    try {
      await dropSecondStep(email, (mark) => mark === "app" || mark === "recovery", session);
    } catch (error) {
      if (!(error instanceof SessionsUnknownError)) throw error;
      console.error("logging out what an earlier app opened failed");
      return "sessions" as const;
    }
    return (await writeHeld(held, email, { s: pending.s as string, since: now, codes: codes.map((c) => codeHash(c)), last: step, reset: 0, backup: "" }, { absent: true })) ? ("made" as const) : ("already" as const);
  });
  if (made !== "made") return made;
  // The account's recovery address from now on, for losing the email too (lib/recovery-address.ts).
  // Two-step login is on either way, and its codes are answered once: a keep Redis did not confirm is said as not
  // kept, never as a way back in (review of #2883).
  const keptBackup = await keepRecoveryAddress(email, pending.b);
  await redisPipeline([["DEL", setupKey(session)]]);
  const way = keptBackup
    ? `If you ever lose your phone and your recovery codes, a link sent to your recovery address (${hideAddress(pending.b)}) lets you back in.`
    : `Your recovery address (${hideAddress(pending.b)}) could not be saved just now: add it again under Account in your studio, so a link sent there can let you back in if you ever lose your phone and your recovery codes.`;
  await tell(email, "Two-step login is on for your Marktmorgen account", `Two-step login was turned on for your Marktmorgen account. From now on, logging in with the emailed link also asks for the code in your authenticator app. ${way}`);
  return { codes };
}

/**
 * From the code page, for somebody with neither a code nor a passkey: a link
 * to the recovery address that turns two-step login off and logs in. Three
 * an hour. False when the account has no recovery address.
 */
export async function sendRescue(token: string, origin: string): Promise<"sent" | "none" | "limited" | "expired" | "unsent"> {
  const held = await heldInfo(token);
  const email = held?.email ?? null;
  const record = email ? await read(email) : null;
  if (!email || !record) return "expired";
  // A login that came through the recovery address cannot be rescued by it again.
  if (held?.viaRecovery) return "none";
  const backup = await backupOf(email, record);
  if (!backup) return "none";
  // As the backup code above: an unreadable count sends no link ("unsent"), never "limited" (Claude 6 on #2674).
  const links = await essentialLimitState("two-step-rescue", normaliseEmail(email), 3, 60 * 60);
  if (links !== "within") return links === "exceeded" ? "limited" : "unsent";
  const rescue = randomBytes(32).toString("hex");
  // Tied to the address it goes to first: once the owner takes that address away or replaces it, it turns nothing off.
  if (!(await bindLink("rescue", rescue, backup, 15 * 60))) return "unsent";
  await redisPipeline([["SET", rescueKey(rescue), normaliseEmail(email), "EX", 15 * 60]]);
  const sent = isSenderConfigured()
    ? await sendEmail({ meter: { by: "company" },
        from: NIMBUS_FROM,
        to: backup,
        replyTo: "support@marktmorgen.com",
        subject: "Get back into your Marktmorgen account",
        text: [
          `This is the recovery address of the Marktmorgen account ${normaliseEmail(email)}. Somebody logging in to it said the phone, the recovery codes and the passkeys are lost.`,
          "",
          "This link turns two-step login off and logs you in. It works once, for 15 minutes:",
          `${origin}/signin/rescue?token=${rescue}`,
          "",
          "If you did not ask for this, ignore it: nothing changes unless the link is used.",
        ].join("\n"),
      }).catch(() => false)
    : false;
  return sent ? "sent" : "unsent";
}

/** Spends a link sent to the recovery address: two-step login is turned off, and the account's address is told. */
export async function spendRescue(token: string): Promise<string | null> {
  if (!/^[0-9a-f]{64}$/.test(token) || !isRedisConfigured()) return null;
  let email: unknown;
  try {
    [email] = await redisPipeline([["GETDEL", rescueKey(token)]]);
  } catch {
    const [readBack] = await redisPipeline([["GET", rescueKey(token)]]);
    const [removed] = await redisPipeline([["DEL", rescueKey(token)]]);
    email = countOf(removed) === 1 ? readBack : null;
  }
  if (typeof email !== "string" || !email) return null;
  const address = email;
  // Mailed to a recovery address the owner has since taken away or replaced: it turns nothing off.
  const record = await read(address);
  if (!record || !(await linkStillBound("rescue", token, await backupOf(address, record)))) return null;
  // Never for an address in a move, or left by one that broke (lib/auth.ts isMoving): its two-step login stays.
  const off = await withTwoStep(address, async (held) => !(await isMoving(address)) && (await twoStepOn(address)) && deleteHeld(held, [recordKey(address)]));
  if (!off) return null;
  // What the app opened goes with it (lib/auth.ts dropSecondStep), as in resetIfDue.
  await dropAppSessions(email);
  await tell(email, "Two-step login is off for your Marktmorgen account", "Two-step login was turned off with a link sent to your recovery address, and your account was logged in. Turn it on again in your studio, with your phone, to get new recovery codes.");
  return email;
}

export type CodeCheck = "app" | "recovery" | "wrong" | "unreadable" | "limited";

/**
 * Checks a code for an account that has it on: the app's code for now, used
 * once, or a recovery code, spent. Ten tries an hour per account. With the
 * record's lock already held (withTwoStep): what it writes is fenced, read
 * under the same lock.
 */
async function checkHeld(held: Held, email: string, typed: string, now: number): Promise<{ check: CodeCheck; left?: number; generation?: string }> {
  const record = await read(email);
  if (!record) return { check: "wrong" };
  if (!(await withinLimit("two-step", normaliseEmail(email), CODES_PER_HOUR, 60 * 60))) return { check: "limited" };
  const cleaned = typed.trim();
  if (/^\d[\d\s]{4,8}$/.test(cleaned)) {
    const opened = unseal(record.s, context(email));
    if (!opened.ok) return { check: "unreadable" };
    const step = stepOf(opened.value, cleaned, now, record.last);
    if (step === null) return { check: "wrong" };
    if (!(await spendOnce(email, `step:${step}`, 5 * 60))) return { check: "wrong" };
    if (!(await writeHeld(held, email, { ...record, last: step }))) return { check: "wrong" };
    return { check: "app", generation: generationOf(record) };
  }
  const hash = codeHash(cleaned);
  if (!record.codes.includes(hash)) return { check: "wrong" };
  if (!(await spendOnce(email, `code:${hash}`, 86_400))) return { check: "wrong" };
  const left = record.codes.filter((c) => c !== hash);
  if (!(await writeHeld(held, email, { ...record, codes: left }))) return { check: "wrong" };
  return { check: "recovery", left: left.length, generation: generationOf(record) };
}

async function toldCodeUsed(email: string, left: number): Promise<void> {
  await tell(email, "A recovery code was used on your Marktmorgen account", `One of your recovery codes was used to log in to your Marktmorgen account. ${left} ${left === 1 ? "is" : "are"} left; you can make new ones under Two-step login in your studio.`);
}

/** Checks a code (checkHeld), under the record's lock. */
export async function checkCode(email: string, typed: string, now = Date.now()): Promise<CodeCheck> {
  return (await checkCodeOf(email, typed, now)).check;
}

/** checkCode, and the generation of the record a right code was checked against (generationOf). */
async function checkCodeOf(email: string, typed: string, now: number): Promise<{ check: CodeCheck; generation?: string }> {
  const out = await withTwoStep(email, (held) => checkHeld(held, email, typed, now));
  if (out.check === "recovery") await toldCodeUsed(email, out.left ?? 0);
  return { check: out.check, generation: out.generation };
}

/**
 * The generation of this account's record now (generationOf), or null when two-step login is off. The code route
 * keeps a session it opened only while this is still the generation its code was checked against (#4179). Throws
 * when the record does not read (rule 24), never read as "off" or as the same.
 */
export async function twoStepGeneration(email: string): Promise<string | null> {
  const record = await read(email);
  return record ? generationOf(record) : null;
}

/** Turns it off, with a right code, in one hold of the lock. */
export async function turnOff(email: string, typed: string): Promise<CodeCheck> {
  const out = await withTwoStep(email, async (held) => {
    const checked = await checkHeld(held, email, typed, Date.now());
    if (checked.check !== "app" && checked.check !== "recovery") return checked;
    return (await deleteHeld(held, [recordKey(email)])) ? checked : { check: "wrong" as CodeCheck };
  });
  if (out.check !== "app" && out.check !== "recovery") return out.check;
  if (out.check === "recovery") await toldCodeUsed(email, out.left ?? 0);
  await tell(email, "Two-step login is off for your Marktmorgen account", "Two-step login was turned off for your Marktmorgen account. Logging in now needs only the emailed link or a passkey.");
  return out.check;
}

/** Ten new recovery codes in place of the old ones, with a right code, in one hold of the lock. */
export async function replaceCodes(email: string, typed: string): Promise<{ codes: string[] } | CodeCheck> {
  const out = await withTwoStep(email, async (held) => {
    const checked = await checkHeld(held, email, typed, Date.now());
    if (checked.check !== "app" && checked.check !== "recovery") return { checked, codes: null };
    const record = await read(email);
    if (!record) return { checked: { check: "wrong" as CodeCheck }, codes: null };
    const codes = newCodes();
    if (!(await writeHeld(held, email, { ...record, codes: codes.map((c) => codeHash(c)) }))) return { checked: { check: "wrong" as CodeCheck }, codes: null };
    return { checked, codes };
  });
  if (!out.codes) return out.checked.check;
  await tell(email, "New recovery codes for your Marktmorgen account", "New recovery codes were made for your Marktmorgen account. The old ones no longer work.");
  return { codes: out.codes };
}

/** A login that has passed the emailed link and now waits for its code: the token for the browser's cookie. */
export async function holdSignIn(email: string, viaRecovery = false, byGoogle = false): Promise<string> {
  const token = randomBytes(32).toString("hex");
  // `g`: the first step was Google (lib/google-signin.ts), so the new-browser email says so.
  await redisPipeline([["SET", holdKey(token), JSON.stringify({ e: normaliseEmail(email), n: 0, ...(viaRecovery ? { v: 1 } : {}), ...(byGoogle ? { g: 1 } : {}) }), "EX", HOLD_SECONDS]]);
  return token;
}

export type HoldAnswer = { ok: true; email: string; how: "app" | "recovery"; byGoogle: boolean; generation: string } | { ok: false; reason: "expired" | "wrong" | "unreadable" | "limited" };

/** Finishes a waiting login with its code. Five wrong codes end it. */
export async function finishSignIn(token: string, typed: string, now = Date.now()): Promise<HoldAnswer> {
  if (!/^[0-9a-f]{64}$/.test(token) || !isRedisConfigured()) return { ok: false, reason: "expired" };
  const key = holdKey(token);
  const [raw] = await redisPipeline([["GET", key]]);
  let hold: { e?: unknown; n?: unknown; v?: unknown; g?: unknown } = {};
  try {
    hold = typeof raw === "string" ? (JSON.parse(raw) as typeof hold) : {};
  } catch {
    hold = {};
  }
  if (typeof hold.e !== "string") return { ok: false, reason: "expired" };
  // The count of wrong codes, read only as the whole number this code writes (Claude 5 on #2896): any other shape
  // spends the wait, never counts from zero again.
  const tries = typeof hold.n === "number" && Number.isSafeInteger(hold.n) && hold.n >= 0 ? hold.n : TRIES;
  if (tries >= TRIES) {
    await redisPipeline([["DEL", key]]);
    return { ok: false, reason: "expired" };
  }
  const proved = await checkCodeOf(hold.e, typed, now);
  const checked = proved.check;
  if (checked === "app" || checked === "recovery") {
    // A right code always names the record it was checked against; without it nothing is proved.
    const generation = proved.generation;
    if (!generation) return { ok: false, reason: "expired" };
    // The owner has the second step after all: anything opened without it is called off. Before the wait is spent, so
    // one that could not be called off (it throws, #4355) leaves the wait, and the app's next code tries again.
    await cancelReset(hold.e, "login");
    // Spent: only the caller whose delete removed it opens the session.
    const [removed] = await redisPipeline([["DEL", key]]);
    if (countOf(removed) !== 1) return { ok: false, reason: "expired" };
    await endRecoveryAccess(hold.e);
    return { ok: true, email: hold.e, how: checked, byGoogle: hold.g === 1, generation };
  }
  if (checked === "wrong") await redisPipeline([["SET", key, JSON.stringify({ e: hold.e, n: tries + 1, ...(hold.v === 1 ? { v: 1 } : {}), ...(hold.g === 1 ? { g: 1 } : {}) }), "EX", HOLD_SECONDS]]);
  return { ok: false, reason: checked };
}

/** Whose login is waiting behind a token, for the page that asks for the code. */
export async function heldInfo(token: string): Promise<{ email: string; viaRecovery: boolean } | null> {
  if (!/^[0-9a-f]{64}$/.test(token) || !isRedisConfigured()) return null;
  const [raw] = await redisPipeline([["GET", holdKey(token)]]);
  try {
    const hold = typeof raw === "string" ? (JSON.parse(raw) as { e?: unknown; v?: unknown }) : {};
    return typeof hold.e === "string" ? { email: hold.e, viaRecovery: hold.v === 1 } : null;
  } catch {
    return null;
  }
}

export async function heldFor(token: string): Promise<string | null> {
  if (!/^[0-9a-f]{64}$/.test(token) || !isRedisConfigured()) return null;
  const [raw] = await redisPipeline([["GET", holdKey(token)]]);
  try {
    const hold = typeof raw === "string" ? (JSON.parse(raw) as { e?: unknown }) : {};
    return typeof hold.e === "string" ? hold.e : null;
  } catch {
    return null;
  }
}

/** Carries the second step to a new sign-in address (app/api/auth/move), sealed again for it. */
/**
 * Forgets an address's two-step record: only for a move that has to be
 * undone, where whatever the address gained in the meantime must not stay
 * (app/api/auth/move). True when there was one.
 */
export async function discardTwoStep(email: string): Promise<boolean> {
  return withTwoStep(email, async (held) => (await read(email)) !== null && deleteHeld(held, [recordKey(email)]));
}

export async function moveTwoStep(from: string, to: string): Promise<void> {
  await withTwoStep(from, (heldFrom) =>
    withTwoStep(to, async (heldTo) => {
      const record = await read(from);
      if (!record) return;
      // Never onto an address with a two-step record of its own: two accounts' codes are never merged (app/api/auth/move refuses it first).
      if (await read(to)) throw new Error("the new address has two-step login of its own");
      // As finishSetup does (review of #2556): a mark "app" or "recovery" an earlier app of `to` left on one of its
      // sessions would hold again once this app is there, so those sessions go first. Unread
      // (SessionsUnknownError), nothing moves: the move is refused, or the repair waits (lib/move-repair.ts).
      await dropSecondStep(to, (mark) => mark === "app" || mark === "recovery");
      const opened = unseal(record.s, context(from));
      // The app's secret is sealed again for the new address. One that no longer
      // opens (the root secret was rolled) still moves, so its recovery codes go
      // on letting the person in rather than the second step quietly ending.
      if (!(await writeHeld(heldTo, to, opened.ok ? { ...record, s: seal(opened.value, context(to)) } : record, { absent: true }))) throw new Error("moving two-step login lost its lock");
      if (!(await deleteHeld(heldFrom, [recordKey(from)]))) {
        // Never on both addresses: the copy goes again, and the move is refused.
        await deleteHeld(heldTo, [recordKey(to)]);
        throw new Error("moving two-step login lost its lock");
      }
    }),
  );
}
