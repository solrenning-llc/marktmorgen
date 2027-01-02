/**
 * Issue #4381 (HIGH, erasure): keepAssistReminder (lib/assistant-reminder.ts) wrote a buyer's yes to one checkout
 * reminder without asking whether the store had deleted that person. A deletion that finished between the daily
 * limit's count and those writes was followed by the yes with the deleted address, and nothing named it for a later
 * deletion that had already run.
 *
 * What is checked, with synthetic data, an in-memory Redis and stand-ins for Stripe and the email service:
 *   - the deletion after the daily count, and after each of the commands the yes is written with: no yes is left;
 *   - a yes kept first is taken by the deletion that follows;
 *   - a deletion, and then the person's own way back, between the note and the yes: the earlier yes is not written;
 *   - a note written some seconds before its yes does not end before it;
 *   - the person, or the store, erased while a checkout still open is read at Stripe: the yes is not written again, and
 *     the entry put back in the queue, which holds no address, sends nothing;
 *   - a note that fails: the yes is never sent to be written;
 *   - a deleted person who checks the box again: no email while the store's print of them stands, one once they lifted it;
 *   - an answer that does not read, for each command, and two failures in a row: not said to be kept, nothing thrown;
 *   - the same yes sent twice: one yes, one email; a store from before lists keeps one with no list;
 *   - what a kept yes is billed.
 */
import { ERASING_KEY, addProduct, claimHandle, ensureListId, ensureStatsId, erasingField, ownerKey, setAssistReminder, setAssistantPlan, setProductLink, setRecovery, setStripeAccount, setSubscription, storeForEmail, storeForHandle, storeRef, type Store } from "@/lib/store";
import { ASSIST_REMIND_VERSION } from "@/lib/assistant-reminder-rules";
import { LANGUAGES } from "@/lib/store-language";
import { assistReminderWords } from "@/lib/buyer-words/assistant-reminder";
import { MAX_EMAIL_LENGTH } from "@/lib/auth";
import { forgetAssistReminderPerson, keepAssistReminder, remindFromConsent, sendAssistReminders } from "@/lib/assistant-reminder";
import { erasePerson } from "@/lib/person-erasure";
import { liftCommand, suppressCommand } from "@/lib/suppression";
import { store as redis } from "./redis-stub";
import { assistantUnit, evaluate } from "./margin-alignment-table";
import { RESERVE_PAID_RESOURCE_WINDOW } from "@/lib/contract-resource-window";
import { CONTRACT_FUNDING_RULES, CONTRACT_KEYS } from "@/lib/contract-funding-rules";
import { COMMAND } from "./traffic-cost";
import { ADD_ON_ROOM_CENTS, ASSIST_REMIND_YES, STORE_RECORD_BYTES, assistRemindYesCents, assistantMonthWorst } from "@/lib/store-assistant-rules";
import { REMINDER_RETRIES } from "@/lib/reminder-retry";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";

process.env.STRIPE_SECRET_KEY = "sk_test_assist_race_only";
process.env.RESEND_API_KEY = "re_test_assist_reminder_only";
delete process.env.ANTHROPIC_API_KEY;

const OWNER = "owner-remind-race@example.com";
const BUYER = "ana-remind-race@example.com";
type Commands = (string | number)[][];
const emails: string[] = [];
const sessions: Record<string, unknown> = {};
/** What happens while a checkout is read at Stripe, once. */
let whileRead: (() => Promise<unknown>) | null = null;
/** How many times a checkout was read at Stripe. */
let checkoutReads = 0;

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  if (url.hostname === "api.resend.com") {
    emails.push([(JSON.parse(String(init?.body)) as { to: string | string[] }).to].flat()[0]);
    return answer({ id: `email_${emails.length}` });
  }
  const one = sessions[url.pathname.split("/").at(-1) ?? ""];
  if (one) {
    checkoutReads += 1;
    const during = whileRead;
    whileRead = null;
    await during?.();
    return answer(one);
  }
  if ((init?.method ?? "GET") === "GET") return answer({ object: "list", data: [], has_more: false });
  return answer({ error: { message: `no stand-in for ${url.pathname}` } }, 404);
}) as typeof fetch;

const real = redis.pipeline.bind(redis);
let n = 0;
const sessionId = () => `cs_test_remindrace${String((n += 1)).padStart(6, "0")}`;
/** The first pipeline that writes anything of a yes: its note. */
const writesNote = (commands: Commands) => commands.some((c) => c[0] === "SADD" && String(c[1]).startsWith("nl:assist:remindwho:"));
/** The pipeline the yes is written with, told by the consent's own key. */
const writesYes = (commands: Commands) => commands.some((c) => c.some((v) => String(v).startsWith("nl:assist:remind:cs_")) && (c[0] === "SET" || c[0] === "EVAL"));
/** Every key and every kept value that holds the address, and what is noted and queued. */
async function left(session: string): Promise<{ yes: unknown; noted: number; queued: number }> {
  const [yes, scan, queue] = await real([["GET", `nl:assist:remind:${session}`], ["SCAN", "0", "MATCH", "nl:assist:remindwho:*", "COUNT", 100_000], ["ZRANGEBYSCORE", "nl:assist:remindq", "-inf", "+inf"]]);
  return { yes, noted: (scan as [string, string[]])[1].length, queued: (queue as string[]).length };
}
const NOTHING = { yes: null, noted: 0, queued: 0 };

async function main(): Promise<void> {
  const now = Date.now();
  /** When a reminder is due: an hour for the checkout to close, an hour more. */
  const later = now + 2 * 3_600_000 + 60_000;
  let product = "";
  const shop = async (): Promise<Store> => {
    redis.clear();
    emails.length = 0;
    await claimHandle(OWNER, "racereminders", "Oven Shop", "Recipes for busy weeknights.");
    await setSubscription(OWNER, { customerId: "cus_RemindRace01", subscriptionId: "sub_RemindRace01", active: true, tier: "creator", trialEnds: 0, period: paidPeriod(now) });
    await setStripeAccount(OWNER, "acct_1RemindRace01", true);
    await ensureStatsId(OWNER);
    await ensureListId(OWNER);
    const made = await addProduct(OWNER, "Meal Planner", "A week of dinners.", "27", null);
    if (!made.ok) throw new Error("no product");
    product = made.product.id;
    await setProductLink(OWNER, product, "https://example.com/planner");
    await setAssistReminder(OWNER, { on: true });
    await setAssistantPlan(OWNER, { subscriptionId: "sub_AssistRace01", active: true, period: paidPeriod(now), cancelsAtEnd: false, disputedAt: "" });
    await setRecovery(OWNER, { enabled: false, address: "12 Oven Lane, Portland, OR 97201", asks: true });
    return (await storeForEmail(OWNER))!;
  };
  const keep = (store: Store, session: string, email = BUYER) => keepAssistReminder({ store, session, email, version: ASSIST_REMIND_VERSION, now });
  /** Runs `body` with every pipeline going through `via`. */
  const through = async <T>(via: (commands: Commands) => Promise<unknown[]>, body: () => Promise<T>): Promise<T> => {
    redis.pipeline = via as typeof redis.pipeline;
    try {
      return await body();
    } finally {
      redis.pipeline = real;
    }
  };
  /** The job's look at a checkout that closed unpaid, once its hour has come. */
  const due = async (store: Store, session: string) => {
    const opened = Math.floor(now / 1000);
    sessions[session] = { id: session, object: "checkout.session", status: "expired", payment_status: "unpaid", created: opened, expires_at: opened + 3_600, consent: null, customer_details: null, metadata: { store: "racereminders", product } };
    return remindFromConsent(store, session, later);
  };
  // The keep logs what it could not write; those lines are expected here.
  console.error = () => {};

  part("Control: a yes is kept, noted and queued, and its one email goes");
  {
    const store = await shop(), session = sessionId();
    is("kept", await keep(store, session), "kept");
    const held = await left(session);
    is("the yes with the address, its note and its place in the queue", [String(held.yes).includes(BUYER), held.noted, held.queued], [true, 1, 1]);
    is("one email", [await due(store, session), emails], ["sent", [BUYER]]);
  }

  part("The whole deletion between the daily count and the writes (issue #4381)");
  {
    const store = await shop(), session = sessionId();
    let erased: unknown = null;
    const outcome = await through(async (commands) => {
      if (erased === null && writesNote(commands)) {
        erased = "running";
        redis.pipeline = real;
        erased = (await erasePerson(store, BUYER, { kind: "team", who: OWNER, role: "owner" })).ok;
      }
      return real(commands);
    }, () => keep(store, session));
    is("the deletion ran and was complete", erased, true);
    is("not kept", outcome, "closed");
    is("no yes, no note and nothing queued", await left(session), NOTHING);
    is("and no email", [await due(store, session), emails], ["skip", []]);
  }

  part("The deletion between any two commands of the writes");
  for (let after = 1; after <= 3; after += 1) {
    const store = await shop(), session = sessionId();
    let ran = 0, sent = 0;
    await through(async (commands) => {
      if (!writesNote(commands) && !writesYes(commands)) return real(commands);
      const replies: unknown[] = [];
      for (const command of commands) {
        replies.push((await real([command]))[0]);
        if ((sent += 1) === after) {
          ran += 1;
          await real([suppressCommand(store.listId as string, BUYER)]);
          await forgetAssistReminderPerson(store.statsId, BUYER);
        }
      }
      return replies;
    }, () => keep(store, session));
    const held = await left(session);
    is(`after command ${after}: it ran, and no yes and no note is left`, [ran, held.yes, held.noted], [1, null, 0]);
  }

  part("Deleted and back between the note and the yes (the store's print lifted by a newer yes)");
  {
    const store = await shop(), session = sessionId(), newer = sessionId();
    let came = 0;
    const outcome = await through(async (commands) => {
      if (writesYes(commands) && !came) {
        came = 1;
        redis.pipeline = real;
        await erasePerson(store, BUYER, { kind: "team", who: OWNER, role: "owner" });
        await real([liftCommand(store.listId as string, BUYER)]);
        await keep(store, newer);
      }
      return real(commands);
    }, () => keep(store, session));
    is("it ran, and the yes from before the deletion is not kept", [came, outcome, (await left(session)).yes], [1, "closed", null]);
    is("the newer one is", String((await left(newer)).yes).includes(BUYER), true);
    await erasePerson(store, BUYER, { kind: "team", who: OWNER, role: "owner" });
    const held = await left(newer);
    is("and a second deletion finds it", [held.yes, held.noted], [null, 0]);
  }

  part("The same yes sent again while the deletion is on its way: its print written, the note not yet taken");
  {
    const store = await shop(), session = sessionId();
    await keep(store, session);
    await real([suppressCommand(store.listId as string, BUYER)]);
    is("not kept, and the earlier yes goes with its note; its entry, with no address, waits", [await keep(store, session), await left(session)], ["closed", { ...NOTHING, queued: 1 }]);
    is("and it sends nothing", [await due(store, session), emails], ["skip", []]);
  }

  part("The same checkout, before a deletion and after the person came back: the first, refused, takes nothing of the second's");
  {
    const store = await shop(), session = sessionId();
    let came = 0;
    const outcome = await through(async (commands) => {
      if (!writesYes(commands) || came) return real(commands);
      came = 1;
      await erasePerson(store, BUYER, { kind: "team", who: OWNER, role: "owner" });
      const refused = await real(commands);
      await real([liftCommand(store.listId as string, BUYER)]);
      is("the second is kept", await keep(store, session), "kept");
      return refused;
    }, () => keep(store, session));
    const held = await left(session);
    is("the first is not kept; the second's yes, note and entry stay", [outcome, String(held.yes).includes(BUYER), held.noted, held.queued], ["closed", true, 1, 1]);
    is("and its email goes", [await due(store, session), emails], ["sent", [BUYER]]);
  }

  part("Five seconds between the note and the yes");
  {
    const store = await shop(), session = sessionId();
    await through(async (commands) => {
      if (writesYes(commands)) redis.advance(5_000);
      return real(commands);
    }, () => keep(store, session));
    const who = ((await real([["SCAN", "0", "MATCH", "nl:assist:remindwho:*", "COUNT", 100_000]]))[0] as [string, string[]])[1][0];
    const ends = await real([["PEXPIRETIME", who], ["PEXPIRETIME", `nl:assist:remind:${session}`]]);
    is("the note ends no earlier than the yes", [Number(ends[1]) > 0, Number(ends[0]) >= Number(ends[1])], [true, true]);
  }

  part("A yes kept first is taken by the deletion that follows");
  {
    const store = await shop(), session = sessionId();
    is("kept", await keep(store, session), "kept");
    is("the deletion is complete", (await erasePerson(store, BUYER, { kind: "team", who: OWNER, role: "owner" })).ok, true);
    const held = await left(session);
    is("the yes and its note are gone", [held.yes, held.noted], [null, 0]);
  }

  part("A deleted person who comes back and checks the box at a new checkout");
  {
    const store = await shop();
    await erasePerson(store, BUYER, { kind: "team", who: OWNER, role: "owner" });
    const early = sessionId();
    await keep(store, early);
    is("while the store's print of them stands: no email", [await due(store, early), emails], ["skip", []]);
    is("and nothing of them is kept for it", await left(early), NOTHING);
    // Their own yes to the store lifts it (lib/contacts.ts upsertContact).
    await real([liftCommand(store.listId as string, BUYER)]);
    const back = sessionId();
    is("once they lifted it: kept", await keep(store, back), "kept");
    is("and the email goes", [await due(store, back), emails], ["sent", [BUYER]]);
  }

  part("The same yes sent twice");
  {
    const store = await shop(), session = sessionId();
    is("kept both times", [await keep(store, session), await keep(store, session)], ["kept", "kept"]);
    const held = await left(session);
    is("one note and one place in the queue", [held.noted, held.queued], [1, 1]);
    is("one email", [await due(store, session), await due(store, session), emails], ["sent", "skip", [BUYER]]);
  }

  part("An answer that does not read is not said to be kept, and nothing is thrown");
  {
    const store = await shop();
    const odd: [string, typeof writesNote, number, unknown[]][] = [
      ["the note", writesNote, 0, [null, "1", 2, "OK"]],
      ["its three days", writesNote, 1, [null, "1", 0, "OK"]],
      ["the yes and its entry", writesYes, 0, [null, "OK", 0, "1", 2, -1, [1], {}]],
    ];
    const sent: string[] = [];
    for (const [what, which, i, answers] of odd) {
      const got: string[] = [];
      for (const answer of answers) {
        sent.push(sessionId());
        got.push(await through(async (commands) => {
          const replies = await real(commands);
          return which(commands) ? replies.map((r, at) => (at === i ? answer : r)) : replies;
        }, () => keep(store, sent.at(-1) as string)));
      }
      is(`${what}: ${JSON.stringify(answers)}`, [...new Set(got)], ["closed"]);
    }
    await forgetAssistReminderPerson(store.statsId, BUYER);
    is("a yes that was written all the same is still noted, so a deletion takes it", (await real(sent.map((id) => ["EXISTS", `nl:assist:remind:${id}`]))).filter((v) => v !== 0), []);
    const whole: string[] = [];
    for (const which of [writesNote, writesYes]) {
      for (const cut of [(r: unknown[]) => r.slice(0, -1), (r: unknown[]) => [...r, 1], () => [], () => null as unknown as unknown[]]) {
        whole.push(await through(async (commands) => (which(commands) ? cut(await real(commands)) : real(commands)), () => keep(store, sessionId())));
      }
    }
    is("an answer missing, one too many, or none, of either trip", [whole.length, ...new Set(whole)], [8, "closed"]);
  }

  part("A note that fails, in a pipeline that runs on past it: the yes is never sent");
  for (const [what, fails, noted] of [["the note", "SADD", 0], ["its three days", "EXPIRE", 1]] as const) {
    const store = await shop(), session = sessionId();
    let yesSent = 0;
    const outcome = await through(async (commands) => {
      if (writesYes(commands)) yesSent += 1;
      if (!writesNote(commands)) return real(commands);
      for (const command of commands) if (command[0] !== fails) await real([command]);
      throw new Error("synthetic: one command of the pipeline failed");
    }, () => keep(store, session));
    is(`${what}: not kept, and the yes not sent`, [outcome, yesSent], ["closed", 0]);
    is(`${what}: no yes and nothing queued`, await left(session), { yes: null, noted, queued: 0 });
  }

  part("Erased while a checkout still open is read at Stripe");
  {
    const open = async () => {
      const store = await shop(), session = sessionId(), opened = Math.floor(now / 1000);
      is("kept", await keep(store, session), "kept");
      sessions[session] = { id: session, object: "checkout.session", status: "open", payment_status: "unpaid", created: opened, expires_at: opened + 14_400, consent: null, customer_details: null, metadata: { store: "racereminders", product } };
      await real([["ZREMRANGEBYSCORE", "nl:assist:remindq", "-inf", "+inf"]]);
      return { store, session };
    };
    /** The job's next look, an hour after the checkout closed unpaid. */
    const closes = later + 3 * 3_600_000;
    const next = (at: { store: Store; session: string }) => {
      sessions[at.session] = { ...(sessions[at.session] as Record<string, unknown>), status: "expired" };
      return remindFromConsent(at.store, at.session, closes);
    };
    const yesOf = async (session: string) => real([["GET", `nl:assist:remind:${session}`], ["PEXPIRETIME", `nl:assist:remind:${session}`]]);
    const still = await open();
    const before = await yesOf(still.session);
    whileRead = async () => redis.advance(3_000);
    is("control, nobody erased: once more, queued for an hour after it closes", [await remindFromConsent(still.store, still.session, later), await real([["ZRANGE", "nl:assist:remindq", 0, -1, "WITHSCORES"]])], ["open", [[JSON.stringify([still.store.statsId, "racereminders", still.session, Math.floor(now / 1000) + 18_000]), String(Math.floor(now / 1000) + 18_000)]]]);
    is("the yes and its end stay as they were", [String(before[0]).includes(BUYER), await yesOf(still.session)], [true, before]);
    await real([["ZREMRANGEBYSCORE", "nl:assist:remindq", "-inf", "+inf"]]);
    is("still open then: not put back a second time", [await remindFromConsent(still.store, still.session, closes), (await left(still.session)).queued], ["open", 0]);
    is("closed: its email goes", [await next(still), emails], ["sent", [BUYER]]);
    const gone = await open();
    whileRead = () => erasePerson(gone.store, BUYER, { kind: "team", who: OWNER, role: "owner" });
    await remindFromConsent(gone.store, gone.session, later);
    is("the person deleted: no yes and no note come back", await left(gone.session), { ...NOTHING, queued: 1 });
    is("and its entry sends nothing", [await next(gone), emails], ["skip", []]);
    const closed = await open();
    whileRead = async () => real([["HSET", ERASING_KEY, await erasingField(storeRef(closed.store)), "1"]]);
    await remindFromConsent(closed.store, closed.session, later);
    is("the store being erased, stopped before the yes: nothing is sent", [typeof (await left(closed.session)).yes, await next(closed), emails], ["string", "skip", []]);
    const odd = await open();
    const asked = checkoutReads;
    for (const cut of [(r: unknown[]) => r.slice(0, 2), (r: unknown[]) => [r[0], r[1], 0], () => null as unknown as unknown[]]) {
      is("what is kept does not read: tried again", await through(async (commands) => (commands[0][0] === "GET" && commands[1]?.[0] === "TTL" ? cut(await real(commands)) : real(commands)), () => remindFromConsent(odd.store, odd.session, later).catch(() => "thrown")), "thrown");
    }
    is("and Stripe was not asked, nothing was queued or sent", [checkoutReads - asked, (await left(odd.session)).queued, emails], [0, 0, []]);
    for (const lost of [false, true, "unread"] as const) {
      const failed = await open();
      let fell = 0;
      const first = await through(async (commands) => {
        if (fell || !commands.some((c) => c[0] === "ZADD")) return real(commands);
        fell += 1;
        if (lost) await real(commands);
        if (lost === "unread") return commands.map(() => "soon");
        throw new Error("no answer");
      }, () => remindFromConsent(failed.store, failed.session, later).catch(() => "thrown"));
      await remindFromConsent(failed.store, failed.session, later);
      is(`the queue fails once${lost === "unread" ? ", its answer unread" : lost ? ", its answer lost" : ""}: tried again, it is queued, once`, [first, fell, (await left(failed.session)).queued], ["thrown", 1, 1]);
    }
  }

  part("Two failures in a row: the deletion was found, and then the database does not answer");
  {
    const store = await shop(), session = sessionId();
    await real([suppressCommand(store.listId as string, BUYER)]);
    let down = false;
    const outcome = await through(async (commands) => {
      if (down) throw new Error("synthetic: the database does not answer");
      if (writesYes(commands)) down = true;
      return real(commands);
    }, () => keep(store, session));
    is("not kept", outcome, "closed");
    const held = await left(session);
    is("no yes, and what stays holds no address", [held.yes, JSON.stringify((await real([["ZRANGEBYSCORE", "nl:assist:remindq", "-inf", "+inf"]]))[0]).includes("@")], [null, false]);
  }

  part("A store from before lists");
  const before = async (): Promise<Store> => {
    const store = await shop();
    const record = await ownerKey(OWNER);
    const { listId, ...rest } = JSON.parse(String((await real([["GET", record]]))[0])) as Record<string, unknown>;
    if (listId !== store.listId) throw new Error("its record is not where this test looks for it");
    await real([["SET", record, JSON.stringify(rest)]]);
    const old = (await storeForEmail(OWNER))!;
    if (old.listId) throw new Error("it still has a list");
    return old;
  };
  {
    const store = await before(), session = sessionId();
    is("its yes is kept, and the store's record is not touched", [await keep(store, session), (await storeForEmail(OWNER))!.listId ?? null, String((await left(session)).yes).includes(BUYER)], ["kept", null, true]);
    const given = (await ensureListId(OWNER))!.listId as string;
    await real([suppressCommand(given, BUYER)]);
    await forgetAssistReminderPerson(store.statsId as string, BUYER);
    is("its first deletion, which gives it a list, finds that yes", (await left(session)).yes, null);
    const late = sessionId();
    const outcome = await through(async (commands) => {
      if (writesYes(commands)) await forgetAssistReminderPerson(store.statsId as string, BUYER);
      return real(commands);
    }, () => keep(store, late));
    is("and one that comes between the note and the yes takes the note: nothing is kept, though the checkout read no list", [outcome, (await left(late)).yes], ["closed", null]);
  }

  part("What a kept yes is billed");
  {
    const store = await shop();
    let billed = 0, trips = 0, moved = 0;
    await through(async (commands) => {
      const inside = redis.scriptCalls;
      const replies = await real(commands);
      trips += 1;
      moved += Buffer.byteLength(JSON.stringify([commands, replies]));
      billed += commands.length + redis.scriptCalls - inside;
      return replies;
    }, () => keep(store, sessionId()));
    is("three trips to the database: the daily count (2), the note (2) and the yes (6)", [trips, billed], [3, 10]);
    is("what the add-on prices for each (lib/store-assistant-rules.ts)", ASSIST_REMIND_YES.commands, billed);
    const longer = MAX_EMAIL_LENGTH - BUYER.length + Math.max(...(Object.keys(LANGUAGES) as (keyof typeof LANGUAGES)[]).map((lang) => Buffer.byteLength(assistReminderWords(lang).box))) - assistReminderWords(store.language).box.length;
    is(`and its bytes: ${moved}, and ${3 * longer} more for the longest address and sentence`, moved + 3 * longer <= ASSIST_REMIND_YES.bytes, true);
    // Switched off before it is due: nothing is sent, and the job still passes it.
    const passed = sessionId();
    await keep(await shop(), passed);
    await setAssistReminder(OWNER, { on: false });
    const [entry] = (await real([["ZRANGE", "nl:assist:remindq", 0, -1]]))[0] as string[];
    await real([["ZADD", "nl:assist:remindq", 1, entry]]);
    billed = 0;
    const pass = await through(async (commands) => {
      const inside = redis.scriptCalls;
      const replies = await real(commands);
      billed += commands.length + redis.scriptCalls - inside;
      return replies;
    }, () => sendAssistReminders(storeForHandle, Date.now() + 20_000));
    is(`a yes never sent, passed by the job (${billed})`, [pass, billed <= ASSIST_REMIND_YES.passCommands], [{ sent: 0, skipped: 1, retried: 0 }, true]);
    // The dearest yes: it cannot go on until one try is left, its checkout is then found still open, and after that it
    // cannot go on again until its tries run out.
    const shopOpen = await shop(), worst = sessionId();
    await keep(shopOpen, worst);
    const opened = Math.floor(now / 1000);
    sessions[worst] = { id: worst, object: "checkout.session", status: "open", payment_status: "unpaid", created: opened, expires_at: opened + 14_400, consent: null, customer_details: null, metadata: { store: "racereminders", product } };
    const billedEach: number[] = [];
    for (let at = 0; at < 20; at += 1) {
      const [next] = (await real([["ZRANGE", "nl:assist:remindq", 0, -1]]))[0] as string[];
      if (typeof next !== "string") break;
      await real([["ZADD", "nl:assist:remindq", 1, next]]);
      billed = 0;
      if (at !== REMINDER_RETRIES) whileRead = async () => { throw new Error("synthetic: Stripe did not answer"); };
      await through(async (commands) => {
        const inside = redis.scriptCalls;
        const replies = await real(commands);
        billed += commands.length + redis.scriptCalls - inside;
        return replies;
      }, () => sendAssistReminders(storeForHandle, Date.now() + 20_000));
      billedEach.push(billed);
    }
    is(`its passes (${billedEach.join(", ")})`, [billedEach.length, billedEach.length], [ASSIST_REMIND_YES.passes, 2 * (1 + REMINDER_RETRIES)]);
    is("and what each is billed at the most", Math.max(...billedEach), ASSIST_REMIND_YES.passCommands);
    // A plan with a paid contract has its window confirmed in each pass: every call of that script, its loop over the six
    // choices too, and the script's own command.
    const calls = (RESERVE_PAID_RESOURCE_WINDOW.match(/redis\.call\(/g) ?? []).length + CONTRACT_KEYS.length - 1;
    is("and the window of a paid contract, in each", [ASSIST_REMIND_YES.windowCommands, ASSIST_REMIND_YES.windowBytes], [1 + calls, CONTRACT_FUNDING_RULES.resourceCohortRequestBytes]);
    const parts = { ...ASSIST_REMIND_YES };
    const dollars = parts.aDay * parts.windowsAMonth * ((parts.commands + parts.passes * (parts.passCommands + parts.windowCommands)) * COMMAND + ((parts.bytes + parts.passes * (parts.passBytes + parts.windowBytes)) / 1e9) * 0.03);
    is("a pass reads a store's record at its longest, and a month of 31 days touches 32 of its day windows", [parts.passBytes >= STORE_RECORD_BYTES, parts.windowsAMonth], [true, 31 + 1]);
    is("the month is all of them", Math.ceil(dollars * 100), assistRemindYesCents());
    // In what the add-on costs at most, and its month still keeps the room under the floor.
    const unit = evaluate(assistantUnit(false));
    is(`a month of yeses (${assistRemindYesCents()} cents) is in the add-on's month`, assistantMonthWorst(0).review.costCeilings.infrastructure, assistRemindYesCents());
    is("which keeps its room", unit.usageRoomCents - unit.usageCents >= ADD_ON_ROOM_CENTS, true);
  }

  done();
}

void main().catch((error) => { console.log(error); process.exit(1); });
