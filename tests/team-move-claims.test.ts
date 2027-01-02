/**
 * A team booking being moved: whose time is whose, on every store (#5990, #5999).
 *
 * A team booking had one claim on its hosts' time, for life, under one id, and a move wrote the new time over the one
 * that was paid for before the move itself was written. A move then refused, or whose writing was not known, left the
 * booking at a time that another store could sell, and a late confirmation wrote the old time over the new one. Now the
 * new time is claimed under an id of its own (moveClaimId, as the owner's own calls since #3490) beside the time that
 * the booking has, which its hosts keep until the move is written.
 *
 * Synthetic only: the in-memory Redis, and a stand-in for Stripe that lists what was bought, through the real
 * lib/calls.ts, lib/team-booking.ts, lib/host-claims.ts and lib/call-meetings.ts.
 */
import { addProduct, claimHandle, ensureStatsId, setProductCall, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import type { Product, Store } from "@/lib/store";
import { readListing, readProduct } from "@/lib/catalog";
import { type CallListing, confirmBooking, holdAndCheckout, moveBooking, slotsForMove } from "@/lib/calls";
import type { CallSetup } from "@/lib/call-setup";
import { syncMeetings } from "@/lib/call-meetings";
import { MEET_STORES } from "@/lib/meet-links";
import { putMember } from "@/lib/team";
import type { TeamSetup } from "@/lib/team-scheduling-rules";
import { writeTeam } from "@/lib/team-booking";
import { CLAIM_HOST_TIMES, CONFIRM_HOST_COMMANDS_MOST, claimHosts, claimsKey, hostId, newClaimId, readClaims } from "@/lib/host-claims";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { weekdayAt } from "./weekday";
import { paidPeriod } from "./billing-period-fixture";
import { told } from "./team-move-claims-email";
import { TEAM_MOVES_ASKED, TEAM_MOVE_KEEP_COMMANDS_PER_HOST } from "./plan-cost-registry";
import { bookTimesUnits } from "@/lib/book-page-rules";
import { requestLimitFor } from "@/lib/traffic-rules";

process.env.STRIPE_SECRET_KEY = "sk_test_team_move_claims_only";
process.env.RESEND_API_KEY = "re_test_team_move_claims_only";
const HOUR = 3_600_000;
const NY = "America/New_York";
const ORIGIN = "https://marktmorgen.com";

// ---- Stripe: the checkouts opened, those paid for, and the refunds of each --------------------------------------------

type Sale = { id: string; metadata: Record<string, string>; paid: boolean; refunded: boolean };
const sales: Sale[] = [];
const payOf = (sale: Sale) => `pi_${sale.id.replace(/\W|_/g, "")}`;
const row = (sale: Sale) => ({
  id: sale.id, object: "checkout.session", status: "complete", payment_status: "paid", created: Math.floor(Date.now() / 1000), amount_total: 5_000, currency: "usd",
  metadata: sale.metadata, customer_details: { email: "buyer@example.com", name: "Bo" },
  payment_intent: { id: payOf(sale), latest_charge: { object: "charge", refunded: sale.refunded, amount: 5_000, amount_refunded: sale.refunded ? 5_000 : 0, disputed: false } },
});
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const answer = (body: unknown) => new Response(JSON.stringify(body));
  if (url.hostname === "api.resend.com") return answer({ id: "e" });
  const path = url.pathname.replace(/^\/v1/, "");
  if (init?.method === "POST" && path === "/checkout/sessions") {
    const metadata = Object.fromEntries([...new URLSearchParams(String(init.body))].flatMap(([k, v]) => (/^metadata\[(\w+)\]$/.test(k) ? [[k.slice(9, -1), v]] : [])));
    const id = `cs_test_teammove${String(sales.length + 1).padStart(10, "0")}`;
    sales.push({ id, metadata, paid: false, refunded: false });
    return answer({ id, url: `https://checkout.stripe.com/c/pay/${id}` });
  }
  const list = (data: unknown[]) => answer({ object: "list", data, has_more: false });
  if (path === "/checkout/sessions") {
    const of = url.searchParams.get("payment_intent");
    return list(sales.filter((s) => s.paid && (!of || of === payOf(s))).map((s) => (of ? { ...row(s), payment_intent: of } : row(s))));
  }
  const one = sales.find((s) => path === `/checkout/sessions/${s.id}`);
  if (one) return answer(row(one));
  if (path === "/refunds") {
    return list(sales.filter((s) => s.refunded).map((s) => ({ id: `re_${s.id}`, object: "refund", status: "succeeded", amount: 5_000, created: Math.floor(Date.now() / 1000) - 60, payment_intent: payOf(s), charge: row(s).payment_intent.latest_charge })));
  }
  return list([]);
}) as typeof fetch;

// ---- Redis: what becomes of a step ------------------------------------------------------------------------------------

/** How a step ends: run, run with its answer lost, or never run. */
type Fate = "lost" | "never";
type Step = "claim" | "keep" | "move" | "diary" | "go";
/** The fate of the next command of each kind, and what another store does just before it. */
const fate: { [K in Step]?: Fate } = {};
const before: { [K in Step]?: () => Promise<void> } = {};
/** What happens just after the next command of a kind, before its answer is read. */
const after: { [K in Step]?: () => Promise<void> } = {};
/** What reads a move back answers something else while it is set, so that nobody knows whether it is written. */
let unread = false;
/** No host's list of claims is answered while it is set. */
let lists = false;
const run = redis.pipeline.bind(redis);
const kindOf = (c: (string | number)[]): Step | null => {
  if (c[1] === CLAIM_HOST_TIMES) return "claim";
  // The claim kept for good, and what reads it back.
  if ((c[0] === "EVAL" && String(c[1]).startsWith("-- marktmorgen:host-confirm:")) || (c[0] === "HGET" && String(c[1]).startsWith("nl:host:claims:"))) return "keep";
  if (c[0] === "HDEL" && String(c[1]).startsWith("nl:host:claims:")) return "go";
  if (c[0] === "SET" && String(c[1]).startsWith("nl:call:moved:")) return "move";
  return JSON.stringify(c).includes('nl:call:busy:') && JSON.stringify(c).includes('"HSET"') ? "diary" : null;
};
/** What was asked of the hosts' lists, besides reading them whole. */
const asked: string[] = [];
redis.pipeline = (async (commands: (string | number)[][]) => {
  for (const c of commands) {
    const kind = kindOf(c);
    if (kind === "claim" || kind === "keep") asked.push(kind);
    if (c[0] === "HDEL" && String(c[1]).startsWith("nl:host:claims:")) asked.push("let go");
  }
  const step = commands.map(kindOf).find((k) => k !== null) ?? null;
  if (step && before[step]) {
    const act = before[step] as () => Promise<void>;
    delete before[step];
    await act();
  }
  const how = step ? fate[step] : undefined;
  if (step && how) {
    if (how === "lost") await run(commands);
    return [];
  }
  const replies = await run(commands);
  if (step && after[step]) {
    const act = after[step] as () => Promise<void>;
    delete after[step];
    await act();
  }
  if (lists && commands.some((c) => c[0] === "HGETALL" && String(c[1]).startsWith("nl:host:claims:"))) return [];
  return unread ? replies.map((r, i) => (commands[i][0] === "GET" && String(commands[i][1]).startsWith("nl:call:moved:") ? ["x"] : r)) : replies;
}) as typeof redis.pipeline;
function healthy(): void {
  for (const k of Object.keys(fate) as Step[]) delete fate[k];
  for (const k of Object.keys(before) as Step[]) delete before[k];
  for (const k of Object.keys(after) as Step[]) delete after[k];
  unread = false;
  lists = false;
}

// ---- The store, its hosts and another store that has them too ---------------------------------------------------------

const WEEK: [number, number][][] = [[], [[540, 1020]], [[540, 1020]], [[540, 1020]], [[540, 1020]], [[540, 1020]], []];
const ANA = "ana@example.com";
const BEN = "ben@example.com";
let store: Store;
let call: CallListing;

async function open(): Promise<void> {
  await claimHandle(ANA, "ana-studio", "Ana studio", "");
  await ensureStatsId(ANA);
  await setStripeAccount(ANA, "acct_1TeamMoveClaim", true);
  await setSubscription(ANA, { customerId: "cus_TeamMove0001", subscriptionId: "sub_TeamMove0001", active: true, tier: "pro", period: paidPeriod() });
  const made = await addProduct(ANA, "Strategy call", "", "50", null);
  if (!made.ok) throw new Error("no product");
  await setProductCall(ANA, made.product.id, { kind: "weekly", minutes: 60, tz: NY, weekly: WEEK, noticeHours: 1, horizonDays: 30, bufferMinutes: 0, room: "https://example.com/room", video: false, meet: null, seats: 1, sessions: [] } as unknown as CallSetup);
  store = (await storeForEmail(ANA)) as Store;
  await putMember(store, BEN, "editor");
  call = (await readListing(store, made.product.id)) as CallListing;
}
/** Both hosts at once, each one team call a day: a booking's own time never counts against its move. */
const team = (dailyCap = 1): TeamSetup => ({ mode: "collective", hosts: [ANA, BEN].map((email) => ({ email, tz: NY, weekly: WEEK, bufferMinutes: 0, noticeHours: 1, dailyCap })), createdAt: "2026-10-05T00:00:00.000Z" });

const unlock = () => run([["DEL", `nl:call:lock:${store.callsId}`]]);
const listOf = async (email: string) => (await readClaims([hostId(email)])).get(hostId(email)) ?? [];
/** The times that each host is taken for, as hours after `at`, and "held" beside one that is not kept for good. */
const times = async (at: number) =>
  Promise.all([ANA, BEN].map(async (email) => (await listOf(email)).map((c) => `${(c.start - at) / HOUR}${c.until ? " held" : ""}`).sort()));
/** Whether another store that has this person may sell that hour of theirs: asked, and given back. */
async function sellable(email: string, at: number): Promise<boolean> {
  const claim = newClaimId();
  const { ok } = await claimHosts({ hosts: [{ id: hostId(email), gapMs: 0, day: [0, 0], cap: 1 }], start: at, end: at + HOUR, claim, until: 0, ref: "callsB:p9" });
  if (ok) await run([["HDEL", claimsKey(hostId(email)), claim]]);
  return ok;
}
const bothSellable = async (at: number) => [await sellable(ANA, at), await sellable(BEN, at)];

const confirm = (session: string, start: number) =>
  confirmBooking({ store, product: call, session, start, end: start + HOUR, buyerEmail: "buyer@example.com", buyerTz: NY, origin: ORIGIN });
/** One that a move overtook says so, and is finished by the next. */
const confirmLate = (session: string, start: number) => confirm(session, start).then(() => "done", (error: Error) => error.message.split(";")[0]);
/** A booking bought, paid for and, unless told not to, confirmed. */
async function book(start: number, confirmed = true): Promise<string> {
  const held = await holdAndCheckout({ store, product: (await readProduct(store, call.id)) as Product & { call: CallSetup }, start, buyerTz: NY, origin: ORIGIN });
  if (!held.ok) throw new Error(`no checkout: ${held.reason}`);
  sales.find((s) => s.id === held.session)!.paid = true;
  if (confirmed) await confirm(held.session, start);
  return held.session;
}
/** The move, as the buyer asks for it; its answer, as the time and count it ends with, or why not. */
async function move(session: string, from: number, to: number): Promise<[number, number] | string> {
  const log = console.error;
  console.error = () => {};
  const done = await moveBooking({ store, product: call, session, booked: { start: from, end: from + HOUR, email: "buyer@example.com", buyerTz: NY }, start: to, origin: ORIGIN });
  console.error = log;
  healthy();
  await unlock();
  return done.ok ? [(done.start - from) / HOUR, done.moves] : done.reason;
}
/** The refund's own job, as it runs every five minutes. */
async function refund(session: string): Promise<void> {
  sales.find((s) => s.id === session)!.refunded = true;
  await run([["ZADD", MEET_STORES, Date.now() + 86_400_000, `${store.callsId}|${store.handle}`]]);
  await syncMeetings(async (handle) => (handle === store.handle ? store : null), Date.now() + 60_000, ORIGIN);
}
async function fresh(at: number, confirmed = true): Promise<string> {
  for (const s of sales) s.paid = false;
  await run([["DEL", claimsKey(hostId(ANA)), claimsKey(hostId(BEN)), `nl:call:busy:${store.callsId}`]]);
  await unlock();
  return book(at, confirmed);
}

async function main(): Promise<void> {
  await open();
  await writeTeam(store, call.id, team());
  const M = weekdayAt(6, 600);

  part("A move that is written: its hosts have the new time, and the old one goes");
  let session = await fresh(M);
  is("control: bought, both hosts are taken for it", await times(M), [["0"], ["0"]]);
  is("two hours later on the same day, though each host takes one call a day", await move(session, M, M + 2 * HOUR), [2, 1]);
  is("they are taken for the new time alone", [await times(M), await bothSellable(M), await bothSellable(M + 2 * HOUR)], [[["2"], ["2"]], [true, true], [false, false]]);
  is("again, half an hour into the time that it has", await move(session, M, M + 2.5 * HOUR), [2.5, 2]);
  is("they are taken for that one alone", await times(M), [["2.5"], ["2.5"]]);
  session = await fresh(M);
  asked.length = 0;
  await move(session, M, M + 2 * HOUR);
  is("what it asks of the hosts' lists: the time taken in one step, then for each host kept, and the old one let go", asked, ["claim", "keep", "keep", "let go", "let go"]);
  is("which the cost registry counts, answers lost, for each host", TEAM_MOVE_KEEP_COMMANDS_PER_HOST, CONFIRM_HOST_COMMANDS_MOST + 2);
  is("and for every move that the store's requests can pay for, refused or not: the most a window holds, eight each", (["pro", "scale"] as const).map((tier) => TEAM_MOVES_ASKED(tier)), (["pro", "scale"] as const).map((tier) => Math.floor(requestLimitFor({ ...store, tier }) / bookTimesUnits(1))));
  is("moved, and back to the time it was bought at", [await move(session, M, M), await times(M)], [[0, 2], [["0"], ["0"]]]);

  session = await fresh(M);
  sales.find((s) => s.id === session)!.paid = false;
  is("one that Stripe's list does not show yet moves the same way", [await move(session, M, M + 2 * HOUR), await times(M)], [[2, 1], [["2"], ["2"]]]);

  part("Who is told of a move, and an entry of the booking's own that its hold left in the diary");
  session = await fresh(M);
  const [kept] = await run([["HGET", `nl:call:busy:${store.callsId}`, session]]);
  const { session: _whose, ...held } = JSON.parse(String(kept)) as Record<string, unknown>;
  await run([["HSET", `nl:call:busy:${store.callsId}`, "left-by-its-hold", JSON.stringify(held)]]);
  told.length = 0;
  is("the hold's entry never refuses the move, though each host takes one call a day", [await move(session, M, M + 2 * HOUR), await times(M)], [[2, 1], [["2"], ["2"]]]);
  is("the buyer and one of the creator's side are told: the owner, who is one of its hosts", [...new Set(told)].sort(), [ANA, "buyer@example.com"]);
  await writeTeam(store, call.id, { ...team(), hosts: team().hosts.filter((host) => host.email === BEN) });
  session = await fresh(M);
  told.length = 0;
  is("control: a booking of the other host's alone, moved", [await move(session, M, M + 2 * HOUR), await times(M)], [[2, 1], [[], ["2"]]]);
  is("the buyer and that host are told", [...new Set(told)].sort(), [BEN, "buyer@example.com"]);
  await writeTeam(store, call.id, null);
  told.length = 0;
  await move(session, M + 2 * HOUR, M + 4 * HOUR);
  is("a team's no more: the buyer and the owner alone", [...new Set(told)].sort(), [ANA, "buyer@example.com"]);
  await writeTeam(store, call.id, team());

  part("Another booking that only the diary has, its claim on the hosts gone");
  await writeTeam(store, call.id, team(4));
  session = await fresh(M);
  await book(M + 2 * HOUR);
  for (const email of [ANA, BEN]) for (const c of await listOf(email)) if (c.start !== M) await run([["HDEL", claimsKey(hostId(email)), c.claim]]);
  is("control: the hosts' lists have the first alone", await times(M), [["0"], ["0"]]);
  is("a move to the other's time is refused", [await move(session, M, M + 2 * HOUR), await times(M)], ["taken", [["0"], ["0"]]]);
  await writeTeam(store, call.id, team());

  part("A moved booking counts once for its host when the next call is given to the one with fewer");
  await writeTeam(store, call.id, { ...team(4), mode: "round_robin" });
  const hostOf = () => (sales[sales.length - 1].metadata.hosts === hostId(ANA) ? "Ana" : sales[sales.length - 1].metadata.hosts === hostId(BEN) ? "Ben" : "?");
  for (const left of [false, true]) {
    await run([["DEL", `nl:callteam:rr:${store.callsId}:${call.id}`]]);
    session = await fresh(M);
    const given = [hostOf()];
    const [entry] = await run([["HGET", `nl:call:busy:${store.callsId}`, session]]);
    is("control: the first is moved", await move(session, M, M + 2 * HOUR), [2, 1]);
    if (left) await run([["HSET", `nl:call:busy:${store.callsId}`, "left-by-its-hold", String(entry)]]);
    for (const at of [M + 4 * HOUR, M + 6 * HOUR]) {
      await book(at);
      given.push(hostOf());
    }
    is(`one call each, so the third is the first host's again${left ? ", also beside an entry that the hold left in the diary" : ""}`, given, ["Ana", "Ben", "Ana"]);
  }
  await writeTeam(store, call.id, team());

  part("A move that is surely not written: its hosts never lose the time that was paid for");
  session = await fresh(M);
  for (const [what, set] of [
    ["the move's own step never run", () => (fate.move = "never")],
    ["the new time not known to be kept", () => (fate.keep = "never")],
  ] as [string, () => void][]) {
    set();
    const seen: boolean[][] = [];
    before.move = async () => void seen.push(await bothSellable(M), await bothSellable(M + 2 * HOUR));
    is(`${what}: refused`, await move(session, M, M + 2 * HOUR), "error");
    is(`${what}: the hosts are at the paid time alone`, await times(M), [["0"], ["0"]]);
    is(`${what}: at no moment is either time another store's to sell`, seen, what.startsWith("the move") ? [[false, false], [false, false]] : []);
  }
  fate.claim = "lost";
  is("the new time taken, its answer lost: refused, and it is held only as long as a checkout", [await move(session, M, M + 2 * HOUR), await times(M)], ["taken", [["0", "2 held"], ["0", "2 held"]]]);
  is("asked again, it is moved", [await move(session, M, M + 2 * HOUR), await times(M)], [[2, 1], [["2"], ["2"]]]);

  part("The hosts' other bookings stay, whatever becomes of this one");
  await writeTeam(store, call.id, team(4));
  session = await fresh(M);
  await book(M + 2 * HOUR);
  await claimHosts({ hosts: [ANA, BEN].map((email) => ({ id: hostId(email), gapMs: 0, day: [0, 0] as [number, number], cap: 1 })), start: M + 6 * HOUR, end: M + 7 * HOUR, claim: newClaimId(), until: 0, ref: "callsB:p9" });
  is("moved beside them", [await move(session, M, M + 4 * HOUR), await times(M)], [[4, 1], [["2", "4", "6"], ["2", "4", "6"]]]);
  await refund(session);
  is("and refunded", await times(M), [["2", "6"], ["2", "6"]]);
  session = await fresh(M);
  fate.go = "never";
  is("the old time not let go: moved all the same", [await move(session, M, M + 2 * HOUR), await times(M)], [[2, 1], [["0", "2"], ["0", "2"]]]);
  is("and the next move lets it go", [await move(session, M, M + 4 * HOUR), await times(M)], [[4, 2], [["4"], ["4"]]]);
  await writeTeam(store, call.id, team());

  part("The new time is one host's no more: refused, and nothing changes for the other");
  session = await fresh(M);
  const theirs = newClaimId();
  await claimHosts({ hosts: [{ id: hostId(BEN), gapMs: 0, day: [0, 0], cap: 1 }], start: M + 2 * HOUR, end: M + 3 * HOUR, claim: theirs, until: 0, ref: "callsB:p9" });
  is("refused as taken", await move(session, M, M + 2 * HOUR), "taken");
  is("each host as before", await times(M), [["0"], ["0", "2"]]);
  await writeTeam(store, call.id, team(4));
  before.claim = async () => void (await claimHosts({ hosts: [{ id: hostId(BEN), gapMs: 0, day: [0, 0], cap: 1 }], start: M + 4 * HOUR, end: M + 5 * HOUR, claim: newClaimId(), until: 0, ref: "callsB:p9" }));
  is("taken just before the step: refused too, for every host", [await move(session, M, M + 4 * HOUR), await times(M)], ["taken", [["0"], ["0", "2", "4"]]]);
  await writeTeam(store, call.id, team());

  part("A move that nobody knows to be written: both times stay its hosts', until it is asked for again");
  for (const [what, how] of [["it was not", "never"], ["it was", "lost"]] as [string, Fate][]) {
    session = await fresh(M);
    fate.move = how;
    unread = true;
    is(`${what}: refused`, await move(session, M, M + 2 * HOUR), "error");
    is(`${what}: neither time is another store's to sell`, [await times(M), await bothSellable(M), await bothSellable(M + 2 * HOUR)], [[["0", "2"], ["0", "2"]], [false, false], [false, false]]);
    const at = how === "never" ? M : M + 2 * HOUR;
    const offered = (await slotsForMove(store, call, session, at, HOUR))!.days.flatMap((d) => d.starts);
    is(`${what}: the buyer is offered the times that only their own booking has`, [offered.includes(M + 2 * HOUR), offered.includes(M), offered.includes(M + 4 * HOUR)], [how === "never", how === "lost", true]);
    is(`${what}: asked again, the move is made, counted once`, [await move(session, M, M + 2 * HOUR), await times(M)], [[2, 1], [["2"], ["2"]]]);
  }
  session = await fresh(M);
  fate.move = "never";
  unread = true;
  await move(session, M, M + 2 * HOUR);
  is("not written, and another time is asked for, half an hour from the one not known: moved, and both are let go", [await move(session, M, M + 2.5 * HOUR), await times(M)], [[2.5, 1], [["2.5"], ["2.5"]]]);

  part("A move written, and the diary not: the hosts are at the new time, and the same move finishes it");
  session = await fresh(M);
  fate.diary = "never";
  is("refused", await move(session, M, M + 2 * HOUR), "error");
  is("both times are theirs", await times(M), [["0", "2"], ["0", "2"]]);
  fate.keep = "never";
  is("asked again, with the new time not known to be kept: refused, and it is not given back, for the move is written", [await move(session, M, M + 2 * HOUR), await times(M)], ["error", [["0", "2"], ["0", "2"]]]);
  is("asked again: moved, counted once, and the old time goes", [await move(session, M, M + 2 * HOUR), await times(M)], [[2, 1], [["2"], ["2"]]]);

  part("A move that outlasts its order, overtaken by the booking's next one");
  session = await fresh(M);
  let second: unknown;
  after.diary = async () => {
    await unlock();
    second = await move(session, M + 2 * HOUR, M + 4 * HOUR);
  };
  is("control: both are made", [await move(session, M, M + 2 * HOUR), second], [[2, 1], [2, 2]]);
  is("the hosts keep the time that the booking has now, and it alone", [await times(M), await bothSellable(M + 4 * HOUR)], [[["4"], ["4"]], [false, false]]);
  session = await fresh(M);
  fate.move = "never";
  unread = true;
  is("control: a move that nobody knows to be written", await move(session, M, M + 2 * HOUR), "error");
  after.diary = async () => {
    await unlock();
    second = await move(session, M + 4 * HOUR, M + 2 * HOUR);
  };
  is("the next one to a time that the booking had before: both are made", [await move(session, M, M + 4 * HOUR), second], [[4, 1], [-2, 2]]);
  is("and the hosts keep that time", await bothSellable(M + 2 * HOUR), [false, false]);

  for (const [what, setup] of [["a team's", team()], ["the owner's alone", null]] as [string, TeamSetup | null][]) {
    await writeTeam(store, call.id, setup);
    session = await fresh(M);
    before.keep = async () => {
      await unlock();
      second = await move(session, M, M + 2 * HOUR);
      fate.keep = "never";
    };
    is(`${what}: its new time not known to be kept, and the same move made meanwhile: that one is made`, [await move(session, M, M + 2 * HOUR), second], ["error", [2, 1]]);
    is(`${what}: and its time stays`, await times(M), [["2"], setup ? ["2"] : []]);
  }
  await writeTeam(store, call.id, team());

  part("A confirmation that comes late never frees the time that the booking has");
  for (const [what, moment, says] of [["before it writes the diary", "diary", "done"], ["before it keeps the hosts' time", "keep", "a booking moved while it was being confirmed"]] as [string, Step, string][]) {
    session = await fresh(M, false);
    let moved: unknown;
    before[moment] = async () => {
      moved = await move(session, M, M + 2 * HOUR);
    };
    const late = await confirmLate(session, M);
    is(`moved ${what}: control, the move was made`, [moved, late], [[2, 1], says]);
    is(`moved ${what}: the new time is no other store's to sell`, await bothSellable(M + 2 * HOUR), [false, false]);
    await confirmLate(session, M);
    is(`moved ${what}: nor once it is confirmed again`, await bothSellable(M + 2 * HOUR), [false, false]);
    is(`moved ${what}: and it is claimed once`, (await times(M)).map((own) => own.filter((t) => t === "2").length), [1, 1]);
    is(`moved ${what}: the buyer is offered the old time, which only their own booking has`, (await slotsForMove(store, call, session, M + 2 * HOUR, HOUR))!.days.flatMap((d) => d.starts).includes(M), true);
    is(`moved ${what}: a later move leaves the one time alone`, [await move(session, M, M + 4 * HOUR), await times(M)], [[4, 2], [["4"], ["4"]]]);
  }

  part("A booking moved, then refunded in full: every time of its hosts goes back");
  session = await fresh(M);
  await move(session, M, M + 2 * HOUR);
  await refund(session);
  is("by the job that reads the store's refunds", await times(M), [[], []]);
  session = await fresh(M);
  await move(session, M, M + 2 * HOUR);
  sales.find((s) => s.id === session)!.refunded = true;
  await slotsForMove(store, call, session, M, HOUR);
  is("by a reading of the store's times", await times(M), [[], []]);
  for (const [how, run] of [["by the job", () => refund(session)], ["by a reading", () => slotsForMove(store, call, session, M, HOUR)]] as [string, () => Promise<unknown>][]) {
    session = await fresh(M);
    fate.move = "never";
    unread = true;
    is(`${how}, control: a move that nobody knows to be written`, [await move(session, M, M + 2 * HOUR), await times(M)], ["error", [["0", "2"], ["0", "2"]]]);
    sales.find((s) => s.id === session)!.refunded = true;
    await run();
    is(`${how}: the time of that move goes too`, await times(M), [[], []]);
  }
  session = await fresh(M);
  await refund(session);
  is("control: one never moved", await times(M), [[], []]);
  const quietly = async (act: () => Promise<unknown>) => {
    const log = console.error;
    console.error = () => {};
    await act();
    console.error = log;
    healthy();
  };
  session = await fresh(M);
  await move(session, M, M + 2 * HOUR);
  fate.go = "never";
  await quietly(() => refund(session));
  is("by the job, nothing let go: every time stays", await times(M), [["2"], ["2"]]);
  await refund(session);
  is("and its next run lets them go", await times(M), [[], []]);
  session = await fresh(M);
  await move(session, M, M + 2 * HOUR);
  fate.move = "never";
  unread = true;
  is("control: and a move that nobody knows to be written", await move(session, M + 2 * HOUR, M + 4 * HOUR), "error");
  await run([["HSET", claimsKey(hostId(ANA)), "knot-a-claim", "?"]]);
  await refund(session);
  await run([["HDEL", claimsKey(hostId(ANA)), "knot-a-claim"]]);
  is("by the job, an entry of one host's list that does not read: every time goes at once", await times(M), [[], []]);
  session = await fresh(M);
  await move(session, M, M + 2 * HOUR);
  lists = true;
  await quietly(() => refund(session));
  is("by the job, no list read: the time it was sold at and the one it has go at once", await times(M), [[], []]);
  session = await fresh(M);
  fate.move = "never";
  unread = true;
  await move(session, M, M + 2 * HOUR);
  lists = true;
  await quietly(() => refund(session));
  is("by the job, no list read, after a move that nobody knows to be written: that one's time stays", await times(M), [["2"], ["2"]]);
  await refund(session);
  is("and goes at the job's next run", await times(M), [[], []]);
  session = await fresh(M, false);
  before.keep = async () => void (await move(session, M, M + 2 * HOUR));
  await confirmLate(session, M);
  is("control: moved, and confirmed late at the time it was sold at", await times(M), [["0", "2"], ["0", "2"]]);
  sales.find((s) => s.id === session)!.refunded = true;
  await slotsForMove(store, call, session, M, HOUR);
  is("by a reading: the time it was sold at goes too", await times(M), [[], []]);

  part("A booking whose call is a team's no more: its move lets every time of its hosts go");
  session = await fresh(M);
  await move(session, M, M + 2 * HOUR);
  fate.move = "never";
  unread = true;
  is("control: moved, and then a move that nobody knows to be written", [await move(session, M + 2 * HOUR, M + 4 * HOUR), await times(M)], ["error", [["2", "4"], ["2", "4"]]]);
  await writeTeam(store, call.id, null);
  is("moved again: the owner has its time alone, and the other host none", [await move(session, M + 2 * HOUR, M + 6 * HOUR), await times(M)], [[4, 2], [["6"], []]]);

  // Its earlier try at the very time asked for now left the claim it takes on both hosts (review of #6034).
  for (const [what, moves] of [["the try made while it was a team's", 0], ["one made since, after a move", 1]] as [string, number][]) {
    await writeTeam(store, call.id, team());
    session = await fresh(M);
    const at = (n: number) => M + 2 * n * HOUR;
    if (moves) {
      await writeTeam(store, call.id, null);
      await move(session, at(0), at(1));
      fate.diary = "never";
    } else {
      fate.move = "never";
      unread = true;
    }
    is(`${what}: control, refused`, await move(session, at(moves), at(moves + 1)), "error");
    await writeTeam(store, call.id, null);
    is(`${what}: asked again, moved, and its new time is the owner's alone`, [await move(session, at(moves), at(moves + 1)), await times(at(moves + 1)), await bothSellable(at(moves + 1))], [[2, moves + 1], [["0"], []], [false, true]]);
  }

  part("A call that was never a team's: its new time, not known to be kept, is given back");
  await writeTeam(store, call.id, null);
  session = await fresh(M);
  fate.keep = "never";
  is("refused, and the owner has the paid time alone", [await move(session, M, M + 2 * HOUR), await times(M)], ["error", [["0"], []]]);
  is("asked again, moved", [await move(session, M, M + 2 * HOUR), await times(M)], [[2, 1], [["2"], []]]);

  done();
}

void main();
