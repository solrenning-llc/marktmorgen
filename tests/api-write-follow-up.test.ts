/**
 * Defects #3979, #4035 and #4077 (Codex C2): an API write whose follow-up was lost after the write itself went
 * through. A contact added, or a label added, through the API starts the sequences that moment starts; a product
 * given with `notify: true` sends the one access email. When the write was kept but its follow-up failed (the
 * workflows could not be read, the grant's reply was lost, the store's record could not be marked), a retry of the
 * same request found the contact, the label or the gift already there and skipped the follow-up for good.
 *
 * Now a contact's or label's write keeps a short-lived note of what it still has to start (lib/api-write.ts, oweKey),
 * and a gift keeps in its own record that its email was asked for; a retry reads it and finishes the follow-up, once:
 *
 *   - a contact added, then the sequences' start failed: the API says to try again, and the retry starts the
 *     "joined" and "tagged" sequences once each;
 *   - a label added, then the start failed: the same;
 *   - a product given whose reply was lost, or whose store record could not be marked after it: the retry answers
 *     "already" and sends the access email once; a further retry sends nothing more.
 *
 * Synthetic: in-memory Redis, the email provider a stand-in, no real store or person.
 */
import { addProduct, claimHandle, ensureListId, ensureStatsId, setMailSettings, setProductLink, setSubscription, storeForEmail } from "@/lib/store";
import { makeKey } from "@/lib/api-keys";
import { MAX_CONTACT_TAGS, leadsKey, parseContact, upsertContact } from "@/lib/contacts";
import { flowsStartedFor, readFlows, saveFlow, setFlowActive } from "@/lib/flows";
import { importedFor } from "@/lib/imported-purchases";
import { allowanceUsed } from "@/lib/store-allowance";
import { POST as postLead } from "@/app/api/v1/leads/route";
import { POST as postLabels } from "@/app/api/v1/leads/labels/route";
import { DELETE as deleteAccess, POST as postAccess } from "@/app/api/v1/access/route";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";
import { ROOM } from "./data-room";

type Commands = (string | number)[][];
/** Whether the email service refuses what it is asked to send. */
let refuse = false;
const emails: { to: string | string[]; subject: string }[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.hostname === "api.resend.com") {
    if (refuse) return new Response(JSON.stringify({ name: "validation_error", message: "synthetic: not accepted" }), { status: 422 });
    emails.push(JSON.parse(String(init?.body)) as { to: string; subject: string });
    return new Response(JSON.stringify({ id: "email_1" }));
  }
  return new Response(JSON.stringify({ error: { message: `no stand-in for ${url}` } }), { status: 404 });
}) as typeof fetch;

const real = redis.pipeline.bind(redis);
/** The next pipeline `match` picks fails: before it runs ("before"), or after it ran, its reply lost ("after") or unreadable ("odd"). */
let fault: { match: (commands: Commands) => boolean; when: "before" | "after" | "odd" } | null = null;
/** Holds the next request that reaches its gift until it is let go (once), and runs one thing after the next note is kept. */
let odd: { command: string; reply: unknown } | null = null;
let hold: (() => Promise<void>) | null = null;
/** The contact whose row changes right before each write of it, and the list it is on. */
let changing = "";
/** The contact taken off the list right before the next write of it. */
let leaving = "";
let changingList = "";
let moments = 0;
/** The answer of the next mark that takes an email is lost after it was written; with "both", so is the read after it. */
let lostMark: "set" | "both" | "read" | null = null;
let between: (() => Promise<void>) | null = null;
redis.pipeline = (async (commands: Commands) => {
  if (hold && grantsGift(commands)) {
    const wait = hold;
    hold = null;
    await wait();
  }
  if (between && commands[0]?.[0] === "SADD" && String(commands[0][1]).startsWith("nl:api:owe:")) {
    const run = between;
    between = null;
    const kept = await real(commands);
    await run();
    return kept;
  }
  if (lostMark && commands[0]?.[0] === (lostMark === "read" ? "GET" : "SET") && String(commands[0][1]).startsWith("nl:api:told:")) {
    const kept = lostMark;
    lostMark = kept === "both" ? "read" : null;
    if (kept !== "read") await real(commands);
    throw new Error("synthetic: the mark's answer was lost");
  }
  const hit = fault && fault.match(commands) ? fault : null;
  if (hit) fault = null;
  if (hit?.when === "before") throw new Error("synthetic: the database did not answer");
  if (leaving && commands.some((c) => c[0] === "EVAL" && c.includes(changingList) && c.includes(leaving))) {
    // Taken off the list in the same moment.
    await real([["HDEL", changingList, leaving]]);
  }
  if (changing && commands.some((c) => c[0] === "EVAL" && c.includes(changingList) && c.includes(changing))) {
    // A visit noted in the same moment: the row is not the one that was read.
    const row = parseContact((await real([["HGET", changingList, changing]]))[0])!;
    await real([["HSET", changingList, changing, JSON.stringify({ ...row, lastAt: new Date(Date.now() + ++moments).toISOString() })]]);
  }
  const replies = await real(commands);
  if (odd && commands.some((c) => String(c[1]).startsWith("nl:api:owe:"))) {
    const { command, reply } = odd;
    return commands.map((c, i) => (c[0] === command ? reply : replies[i]));
  }
  if (hit?.when === "after") throw new Error("synthetic: the reply was lost");
  if (hit?.when === "odd") return commands.map(() => "?");
  return replies;
}) as typeof redis.pipeline;

const readsFlows = (commands: Commands) => commands.some((c) => String(c[0]).toUpperCase() === "GET" && String(c[1]).startsWith("nl:mail:flows:"));
const grantsGift = (commands: Commands) => commands.some((c) => String(c[0]).toUpperCase() === "EVAL" && String(c[1]).startsWith("-- marktmorgen:grant-unless-erased:"));

const readContact = async (list: string, email: string) => parseContact((await real([["HGET", leadsKey(list), email]]))[0]);
/** Whether any note holds this label. */
const noteOf = async (tag: string) => {
  const keys = ((await real([["SCAN", "0", "MATCH", "nl:api:owe:*", "COUNT", 1000]]))[0] as [string, string[]])[1];
  return (await Promise.all(keys.map(async (k) => (await real([["SISMEMBER", k, `t:${tag}`]]))[0]))).includes(1);
};

const call = async (handler: (r: Request) => Promise<Response>, key: string, body: unknown) => {
  const response = await handler(new Request("https://marktmorgen.com/api/v1/x", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify(body) }));
  return { status: response.status, json: (await response.json()) as { error?: string; data?: Record<string, unknown> } };
};

async function main(): Promise<void> {
  process.env.RESEND_API_KEY = "re_test_api_write_only_a_stand_in";
  // The company's day is counted only when it has a ceiling.
  process.env.MARKETING_DAILY_CAP = "1000";
  redis.clear();
  const OWNER = "follow-up@example.com";
  await claimHandle(OWNER, "followup", "Follow Up Studio", "");
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_FollowUp01", subscriptionId: "sub_FollowUp01", active: true, tier: "pro", period: paidPeriod() });
  await setMailSettings(OWNER, { fromName: "Follow Up Studio", address: "1 Main St, Portland, OR 97201" });
  const guide = await addProduct(OWNER, "The Guide", "", "12", null);
  if (!guide.ok) throw new Error("no product");
  await setProductLink(OWNER, guide.product.id, "https://example.com/guide");
  let store = (await storeForEmail(OWNER))!;
  const list = store.listId!;
  changingList = leadsKey(list);
  for (const flow of [
    { name: "Welcome", trigger: "joined" },
    { name: "VIP", trigger: "tagged", tag: "vip" },
    { name: "Warm", trigger: "tagged", tag: "warm" },
  ]) {
    const saved = await saveFlow(store, { ...flow, steps: [{ delayHours: 1, subject: `${flow.name} one`, body: "Hello." }] });
    if (!saved.ok) throw new Error(`no workflow: ${JSON.stringify(saved)}`);
    await setFlowActive(store, saved.flows.find((f) => f.name === flow.name)!.id, true);
  }
  const flows = await readFlows(list);
  const ten = Array.from({ length: MAX_CONTACT_TAGS }, (_, i) => `full-${i}`);
  const id = (name: string) => flows.find((f) => f.name === name)!.id;
  store = (await storeForEmail(OWNER))!;
  const writer = await makeKey(store.sid!, "Sync", Date.now(), true);
  if (!writer.ok) throw new Error("no key");

  part("#3979, #4077: a contact added, its sequences' start lost");
  fault = { match: readsFlows, when: "before" };
  const first = await call(postLead, writer.key, { email: "ana@example.com", tags: ["vip"], agreed: true });
  is("the contact is kept, and the API says to try again instead of a success with nothing started", [first.status, first.json.error], [503, "unavailable"]);
  is("the welcome has not started", (await flowsStartedFor(flows, "ana@example.com")).includes(id("Welcome")), false);
  const used = await allowanceUsed(store, "api");
  const retried = await call(postLead, writer.key, { email: "ana@example.com", tags: ["vip"], agreed: true });
  is("the retry says the contact is there", [retried.status, retried.json.data?.status], [200, "already"]);
  is("and starts the welcome and the label's sequence, once each", (await flowsStartedFor(flows, "ana@example.com")).sort(), [id("Welcome"), id("VIP")].sort());
  is("the retry takes one request, as any request on a contact already there", await allowanceUsed(store, "api"), used + 1);
  await call(postLead, writer.key, { email: "ana@example.com", tags: ["vip"], agreed: true });
  is("a later request starts nothing more", (await flowsStartedFor(flows, "ana@example.com")).sort(), [id("Welcome"), id("VIP")].sort());

  part("#3979, #4077: a sequence's place in the day, or its room, could not be read");
  const day = (c: Commands) => c.some((one) => one[0] === "HINCRBY" && String(one[1]).startsWith("nl:wf:day:") && one[2] === "started");
  // The room of the run, taken after its place in the day: never the contact's own, before it.
  let placed = false;
  const space = (c: Commands) => {
    if (placed) return c.some((one) => one.some((arg) => String(arg).startsWith("nl:data:")));
    placed = day(c);
    return false;
  };
  for (const [who, match, when] of [["paz", day, "before"], ["pia", day, "odd"], ["quo", space, "before"]] as const) {
    const to = `${who}@example.com`;
    await upsertContact(list, to, { agreed: true, explicit: true, source: "free" }, ROOM);
    placed = false;
    fault = { match, when };
    const short = await call(postLabels, writer.key, { email: to, add: ["warm"] });
    is(`${who}: the API says to try again, and nothing started`, [short.status, short.json.error, await flowsStartedFor(flows, to), fault], [503, "unavailable", [], null]);
    const next = await call(postLabels, writer.key, { email: to, add: ["warm"] });
    is("the retry starts it", [next.status, await flowsStartedFor(flows, to)], [200, [id("Warm")]]);
  }

  part("#3979, #4077: a label added, its sequence's start lost");
  await upsertContact(list, "ben@example.com", { agreed: true, explicit: true, source: "free" }, ROOM);
  fault = { match: readsFlows, when: "before" };
  const labeled = await call(postLabels, writer.key, { email: "ben@example.com", add: ["warm"] });
  is("the label is kept, and the API says to try again", [labeled.status, labeled.json.error], [503, "unavailable"]);
  is("nothing started yet", await flowsStartedFor(flows, "ben@example.com"), []);
  const relabeled = await call(postLabels, writer.key, { email: "ben@example.com", add: ["warm"] });
  is("the retry answers the labels", [relabeled.status, relabeled.json.data?.labels], [200, ["warm"]]);
  is("and starts the label's sequence, once", await flowsStartedFor(flows, "ben@example.com"), [id("Warm")]);
  is("never the welcome of somebody who was already on the list", (await flowsStartedFor(flows, "ben@example.com")).includes(id("Welcome")), false);

  part("#4035: a product given, its reply lost, with the email asked for");
  fault = { match: grantsGift, when: "after" };
  const lost = await call(postAccess, writer.key, { email: "cy@example.com", product: guide.product.id, notify: true });
  is("the API could not confirm it", lost.status >= 500, true);
  is("the gift went through, and no email yet", [(await importedFor({ ...store, pastBuyers: true }, "cy@example.com")).length, emails.length], [1, 0]);
  const again = await call(postAccess, writer.key, { email: "cy@example.com", product: guide.product.id, notify: true });
  is("the retry says it was given already, and sends the email asked for", [again.status, again.json.data?.status, again.json.data?.emailed], [200, "already", true]);
  is("one email, to the buyer", [emails.length, [emails[0]?.to].flat()[0]], [1, "cy@example.com"]);
  const third = await call(postAccess, writer.key, { email: "cy@example.com", product: guide.product.id, notify: true });
  is("a further retry sends nothing more", [third.json.data?.status, third.json.data?.emailed, emails.length], ["already", false, 1]);
  is("given once", (await importedFor({ ...store, pastBuyers: true }, "cy@example.com")).length, 1);

  part("#4035: a product given, the store's record not marked after it");
  const OTHER = "follow-up-two@example.com";
  await claimHandle(OTHER, "followtwo", "Follow Two", "");
  await ensureStatsId(OTHER);
  await ensureListId(OTHER);
  await setSubscription(OTHER, { customerId: "cus_FollowUp02", subscriptionId: "sub_FollowUp02", active: true, tier: "pro", period: paidPeriod() });
  const book = await addProduct(OTHER, "The Book", "", "12", null);
  if (!book.ok) throw new Error("no product");
  await setProductLink(OTHER, book.product.id, "https://example.com/book");
  const two = (await storeForEmail(OTHER))!;
  const twoKey = await makeKey(two.sid!, "Sync", Date.now(), true);
  if (!twoKey.ok) throw new Error("no key");
  is("a store that never gave a product before", two.pastBuyers ?? false, false);
  let granted = false;
  fault = {
    match: (commands) => {
      if (grantsGift(commands)) granted = true;
      // The first write after the gift: marking the store as one with past buyers.
      return granted && !grantsGift(commands) && commands.some((c) => ["EVAL", "SET", "HSET"].includes(String(c[0]).toUpperCase()));
    },
    when: "before",
  };
  const before = emails.length;
  const unmarked = await call(postAccess, twoKey.key, { email: "dee@example.com", product: book.product.id, notify: true });
  is("the API could not finish it", unmarked.status >= 500, true);
  is("the gift went through, and no email yet", [(await importedFor({ ...two, pastBuyers: true }, "dee@example.com")).length, emails.length], [1, before]);
  const finished = await call(postAccess, twoKey.key, { email: "dee@example.com", product: book.product.id, notify: true });
  is("the retry sends the email asked for", [finished.json.data?.status, finished.json.data?.emailed, emails.length], ["already", true, before + 1]);

  is("and marks the store as one that gives products, so the buyer sees it", (await storeForEmail(OTHER))?.pastBuyers, true);

  part("#4035: a retry racing the first request for one product");
  // The retry has looked and found nothing given; the first request gives it before the retry does.
  const race = async (email: string, firstDies: boolean) => {
    let reached: () => void = () => {};
    let free: () => void = () => {};
    const waiting = new Promise<void>((resolve) => (reached = resolve));
    const freed = new Promise<void>((resolve) => (free = resolve));
    hold = async () => {
      reached();
      await freed;
    };
    const slow = call(postAccess, twoKey.key, { email, product: book.product.id, notify: true });
    await waiting;
    if (firstDies) fault = { match: grantsGift, when: "after" };
    const quick = await call(postAccess, twoKey.key, { email, product: book.product.id, notify: true });
    free();
    return [quick, await slow];
  };
  const sent = (to: string) => emails.filter((e) => [e.to].flat()[0] === to).length;
  const [quick, slow] = await race("fay@example.com", false);
  is("the one that gave it sends the email, the other sends none", [quick.json.data?.emailed, slow.status, slow.json.data?.status, slow.json.data?.emailed, sent("fay@example.com")], [true, 200, "already", false, 1]);
  const [dead, alive] = await race("gus@example.com", true);
  is("the one that gave it lost its answer: the other sends it", [dead.status >= 500, alive.json.data?.status, alive.json.data?.emailed, sent("gus@example.com")], [true, "already", true, 1]);
  await call(postAccess, twoKey.key, { email: "gus@example.com", product: book.product.id, notify: true });
  is("and it is never sent again", sent("gus@example.com"), 1);

  part("#4035: an email is owed only when the gift was asked to send one, and for a day");
  await call(postAccess, twoKey.key, { email: "hal@example.com", product: book.product.id });
  const late = await call(postAccess, twoKey.key, { email: "hal@example.com", product: book.product.id, notify: true });
  is("given without one, asked later: none, as before", [late.json.data?.status, late.json.data?.emailed, sent("hal@example.com")], ["already", false, 0]);
  const clock = Date.now;
  fault = { match: grantsGift, when: "after" };
  await call(postAccess, twoKey.key, { email: "ivy@example.com", product: book.product.id, notify: true });
  const quietly = await call(postAccess, twoKey.key, { email: "ivy@example.com", product: book.product.id });
  is("asked again without it: none", [quietly.json.data?.emailed, sent("ivy@example.com")], [false, 0]);
  Date.now = () => clock() + 86_400_000;
  const nextDay = await call(postAccess, twoKey.key, { email: "ivy@example.com", product: book.product.id, notify: true });
  Date.now = clock;
  is("a day later: none", [nextDay.status, nextDay.json.data?.emailed, sent("ivy@example.com")], [200, false, 0]);
  const takeBack = await deleteAccess(new Request("https://marktmorgen.com/api/v1/access", { method: "DELETE", headers: { Authorization: `Bearer ${twoKey.key}`, "Content-Type": "application/json" }, body: JSON.stringify({ email: "fay@example.com", product: book.product.id }) }));
  Date.now = () => clock() + 2_000;
  const anew = await call(postAccess, twoKey.key, { email: "fay@example.com", product: book.product.id, notify: true });
  Date.now = clock;
  is("taken back and given again: its own email", [takeBack.status, anew.json.data?.status, anew.json.data?.emailed, sent("fay@example.com")], [200, "given", true, 2]);

  part("#4035: the mark that takes the email, its answer lost");
  lostMark = "set";
  const kept = await call(postAccess, twoKey.key, { email: "kit@example.com", product: book.product.id, notify: true });
  is("read back as its own, the email goes", [kept.json.data?.status, kept.json.data?.emailed, sent("kit@example.com")], ["given", true, 1]);
  lostMark = "both";
  const unknown = await call(postAccess, twoKey.key, { email: "lou@example.com", product: book.product.id, notify: true });
  is("not read back either: nothing is sent, and the API says to try again", [unknown.status, unknown.json.error, sent("lou@example.com"), lostMark], [502, "unavailable", 0, null]);
  const louAgain = await call(postAccess, twoKey.key, { email: "lou@example.com", product: book.product.id, notify: true });
  is("and the same request sends it, once", [louAgain.status, louAgain.json.data?.status, louAgain.json.data?.emailed, sent("lou@example.com")], [200, "already", true, 1]);

  part("#4035: an email that did not go can go with a retry");
  /** Every count of emails sent: the company's day and the store's month. */
  const counts = async () => {
    const keys = ((await real([["SCAN", "0", "MATCH", "nl:mail:*", "COUNT", 100_000]]))[0] as [string, string[]])[1].filter((k) => /^nl:mail:(day|used):/.test(k)).sort();
    return await Promise.all(keys.map(async (k) => [k, Number((await real([["GET", k]]))[0])]));
  };
  const placesBefore = await counts();
  refuse = true;
  const turned = await call(postAccess, twoKey.key, { email: "moe@example.com", product: book.product.id, notify: true });
  refuse = false;
  is("the email service refused it: given, no email said", [turned.status, turned.json.data?.status, turned.json.data?.emailed], [200, "given", false]);
  is("its place in the day and in the store's month is given back", [placesBefore.length >= 2, await counts()], [true, placesBefore]);
  const later = await call(postAccess, twoKey.key, { email: "moe@example.com", product: book.product.id, notify: true });
  is("the same request sends it, once", [later.json.data?.status, later.json.data?.emailed, sent("moe@example.com")], ["already", true, 1]);
  await call(postAccess, twoKey.key, { email: "moe@example.com", product: book.product.id, notify: true });
  is("and never again", sent("moe@example.com"), 1);

  let paused = false;
  fault = {
    match: (commands) => {
      // The read right after the pause's: whether the buyer was deleted since.
      if (paused) return true;
      paused = commands.some((c) => String(c[1]).startsWith("nl:mail:pause"));
      return false;
    },
    when: "before",
  };
  const stopped = await call(postAccess, twoKey.key, { email: "rae@example.com", product: book.product.id, notify: true });
  is("whether they were deleted since could not be read: given, and no email", [stopped.status, stopped.json.data?.status, stopped.json.data?.emailed, sent("rae@example.com"), fault], [200, "given", false, 0, null]);
  const resumed = await call(postAccess, twoKey.key, { email: "rae@example.com", product: book.product.id, notify: true });
  is("the same request sends it", [resumed.json.data?.status, resumed.json.data?.emailed, sent("rae@example.com")], ["already", true, 1]);

  // Each read or count before the email fails in turn, its answer lost or never made: nothing is sent, and a retry sends it.
  for (const [who, what, match] of [
    ["una", "the store's pause", (c: Commands) => c.some((one) => String(one[1]).startsWith("nl:mail:pause"))],
    ["vic", "the company's day", (c: Commands) => c.some((one) => String(one[1]).startsWith("nl:mail:day:"))],
    ["wes", "the store's month", (c: Commands) => c.some((one) => /^nl:mail:used:/.test(String(one[1])))],
  ] as const) {
    for (const when of ["before", "after"] as const) {
      const to = `${who}-${when}@example.com`;
      fault = { match, when };
      const short = await call(postAccess, twoKey.key, { email: to, product: book.product.id, notify: true });
      is(`${what} not answered (${when}): given, and no email`, [short.status, short.json.data?.emailed, sent(to), fault], [200, false, 0, null]);
      const next = await call(postAccess, twoKey.key, { email: to, product: book.product.id, notify: true });
      is("the same request sends it, once", [next.json.data?.status, next.json.data?.emailed, sent(to)], ["already", true, 1]);
    }
  }

  // The Store plan counts these emails on their own figure, whose failure is not one the count answers itself.
  await setSubscription(OTHER, { customerId: "cus_FollowUp02", subscriptionId: "sub_FollowUp02", active: true, tier: "creator", period: paidPeriod() });
  fault = { match: (c) => c.some((one) => String(one[1]).startsWith("nl:imports:moved:")), when: "after" };
  const own = await call(postAccess, twoKey.key, { email: "xan@example.com", product: book.product.id, notify: true });
  is("the Store plan's own figure not answered: given, and no email", [own.status, own.json.data?.emailed, sent("xan@example.com"), fault], [200, false, 0, null]);
  const ownNext = await call(postAccess, twoKey.key, { email: "xan@example.com", product: book.product.id, notify: true });
  is("the same request sends it, once", [ownNext.json.data?.status, ownNext.json.data?.emailed, sent("xan@example.com")], ["already", true, 1]);
  await setSubscription(OTHER, { customerId: "cus_FollowUp02", subscriptionId: "sub_FollowUp02", active: true, tier: "pro", period: paidPeriod() });

  // Out of the month's emails, and what was taken past it could not be put back: it stops before the service is asked.
  const month = ((await real([["SCAN", "0", "MATCH", "nl:mail:used:*", "COUNT", 100_000]]))[0] as [string, string[]])[1].find((k) => k.includes(`:${two.listId}:`))!;
  const [spent] = await real([["GET", month]]);
  await real([["SET", month, "100000000"]]);
  fault = { match: (commands) => commands.length === 1 && commands[0][0] === "DECRBY" && commands[0][1] === month, when: "before" };
  const broke = await call(postAccess, twoKey.key, { email: "sol@example.com", product: book.product.id, notify: true });
  is("given, and no email", [broke.status, broke.json.data?.emailed ?? broke.json.error, sent("sol@example.com"), fault], [200, false, 0, null]);
  await real([["SET", month, String(spent)]]);
  const freed = await call(postAccess, twoKey.key, { email: "sol@example.com", product: book.product.id, notify: true });
  is("the same request sends it once there is room", [freed.json.data?.status, freed.json.data?.emailed, sent("sol@example.com")], ["already", true, 1]);

  part("Somebody on the list who had not agreed joins as somebody new does");
  await upsertContact(list, "ned@example.com", { agreed: false, explicit: true, source: "free" }, ROOM);
  is("there, not agreeing", (await readContact(list, "ned@example.com"))?.agreed, false);
  const agrees = await call(postLead, writer.key, { email: "ned@example.com", agreed: true });
  is("added, and the welcome starts", [agrees.json.data?.status, await flowsStartedFor(flows, "ned@example.com")], ["added", [id("Welcome")]]);

  part("A label the write did not keep starts nothing, and the API says to try again");
  await upsertContact(list, "oda@example.com", { agreed: true, explicit: true, source: "free" }, ROOM);
  for (const [what, path, body] of [
    ["adding them again", postLead, { email: "oda@example.com", tags: ["vip"], agreed: true }],
    ["adding a label", postLabels, { email: "oda@example.com", add: ["vip"] }],
  ] as const) {
    changing = "oda@example.com";
    const lostRace = await call(path, writer.key, body);
    changing = "";
    is(`${what}, the contact changed at each try: not said done`, [lostRace.status, lostRace.json.error, await flowsStartedFor(flows, "oda@example.com")], [503, "unavailable", []]);
  }
  const settled = await call(postLabels, writer.key, { email: "oda@example.com", add: ["vip"] });
  is("the same request writes it and starts its sequence", [settled.status, settled.json.data?.labels, await flowsStartedFor(flows, "oda@example.com")], [200, ["vip"], [id("VIP")]]);

  fault = { match: (commands) => commands.length === 1 && commands[0][0] === "HMGET" && commands[0][1] === leadsKey(list), when: "odd" };
  const unread = await call(postLabels, writer.key, { email: "oda@example.com", add: ["warm"] });
  is("their row answered with something that is no list: try again, never that they are not on the list", [fault, unread.status, unread.json.error], [null, 502, "unavailable"]);
  is("and the same request then goes through", [(await call(postLabels, writer.key, { email: "oda@example.com", add: ["warm"] })).json.data?.labels], [["vip", "warm"]]);

  await upsertContact(list, "quinn@example.com", { agreed: true, explicit: true, source: "free" }, ROOM);
  leaving = "quinn@example.com";
  const left = await call(postLabels, writer.key, { email: "quinn@example.com", add: ["vip"] });
  leaving = "";
  is("taken off the list meanwhile: said so, and nothing starts", [left.status, left.json.error, await flowsStartedFor(flows, "quinn@example.com")], [404, "not_on_list", []]);

  part("A label written in other letters, or past the most a contact keeps, is not owed twice");
  await call(postLead, writer.key, { email: "pam@example.com", tags: ten.slice(1), agreed: true });
  fault = { match: readsFlows, when: "before" };
  await call(postLabels, writer.key, { email: "pam@example.com", add: ["Warm"] });
  is("noted once, in small letters", [await noteOf("warm"), await noteOf("Warm")], [true, false]);
  await call(postLabels, writer.key, { email: "pam@example.com", add: ["over"] });
  is("a label that does not fit is not noted", await noteOf("over"), false);
  is("and the one owed started", (await flowsStartedFor(flows, "pam@example.com")).includes(id("Warm")), true);

  part("#3979, #4077: two requests for one person never clear what the other still owes");
  await upsertContact(list, "jo@example.com", { agreed: true, explicit: true, source: "free" }, ROOM);
  let other: { status: number } = { status: 0 };
  hold = null;
  fault = { match: readsFlows, when: "before" };
  between = async () => {
    // The first has noted "vip"; a whole request for "warm" runs and finishes before the first starts anything.
    const saved = fault;
    fault = null;
    other = await call(postLabels, writer.key, { email: "jo@example.com", add: ["warm"] });
    fault = saved;
  };
  const vip = await call(postLabels, writer.key, { email: "jo@example.com", add: ["vip"] });
  is("one starts its own, the other says to try again", [other.status, vip.status], [200, 503]);
  await call(postLabels, writer.key, { email: "jo@example.com", add: ["vip"] });
  is("and its retry starts it", (await flowsStartedFor(flows, "jo@example.com")).sort(), [id("VIP"), id("Warm")].sort());

  part("Only a label the contact keeps starts its sequence");
  await call(postLead, writer.key, { email: "kim@example.com", tags: ten, agreed: true });
  const past = await call(postLead, writer.key, { email: "kim@example.com", tags: ["warm"], agreed: true });
  is("a label past the most a contact keeps starts nothing", [past.status, (await flowsStartedFor(flows, "kim@example.com")).includes(id("Warm"))], [200, false]);
  await upsertContact(list, "lee@example.com", { agreed: true, explicit: true, source: "free" }, ROOM);
  fault = { match: readsFlows, when: "before" };
  await call(postLabels, writer.key, { email: "lee@example.com", add: ["vip"] });
  await call(postLabels, writer.key, { email: "lee@example.com", remove: ["vip"] });
  await call(postLabels, writer.key, { email: "lee@example.com", add: ["warm"] });
  is("a label owed and taken off since is dropped", await flowsStartedFor(flows, "lee@example.com"), [id("Warm")]);

  part("A note that cannot be read or kept stops the write; one of a write refused is taken away");
  const notes = async () => ((await real([["SCAN", "0", "MATCH", "nl:api:owe:*", "COUNT", 1000]]))[0] as [string, string[]])[1].length;
  for (const [what, command, reply] of [
    ["an unreadable note", "SMEMBERS", "x"],
    ["a note answered as not added", "SADD", "x"],
    ["a note with no end set", "EXPIRE", 0],
  ] as const) {
    odd = { command, reply };
    const refused = await call(postLead, writer.key, { email: "mia@example.com", agreed: true });
    odd = null;
    is(`${what}: nobody is added, and the API says to try again`, [refused.status, refused.json.error, await readContact(list, "mia@example.com")], [503, "unavailable", null]);
    if (command !== "SADD") continue;
    odd = { command, reply };
    const relabel = await call(postLabels, writer.key, { email: "jo@example.com", add: ["new"] });
    odd = null;
    is(`${what}: no label is added`, [relabel.status, (await readContact(list, "jo@example.com"))?.tags.includes("new")], [503, false]);
  }
  await call(postLabels, writer.key, { email: "jo@example.com", add: ["new"] });
  const went = await call(postLead, writer.key, { email: "mia@example.com", agreed: true });
  is("and the retry adds them and starts the welcome", [went.status, await flowsStartedFor(flows, "mia@example.com")], [200, [id("Welcome")]]);
  await real([["HSET", leadsKey(list), "lee@example.com", JSON.stringify({ ...(await readContact(list, "lee@example.com")), unsub: true })]]);
  const had = await notes();
  const gone = await call(postLead, writer.key, { email: "lee@example.com", tags: ["other"], agreed: true });
  is("somebody who unsubscribed: refused, with no note added", [gone.status, gone.json.error, await noteOf("other")], [409, "unsubscribed", false]);
  is("and no other note touched", await notes(), had);

  part("Nothing changes for a request that went through");
  const beforePlain = emails.length;
  const plain = await call(postAccess, twoKey.key, { email: "eve@example.com", product: book.product.id, notify: true });
  is("given, emailed once", [plain.json.data?.status, plain.json.data?.emailed, emails.length], ["given", true, beforePlain + 1]);
  const plainAgain = await call(postAccess, twoKey.key, { email: "eve@example.com", product: book.product.id, notify: true });
  is("asked again: already, and no second email", [plainAgain.json.data?.status, plainAgain.json.data?.emailed, emails.length], ["already", false, beforePlain + 1]);
  const owed = ((await real([["SCAN", "0", "MATCH", "nl:api:owe:*", "COUNT", 1000]]))[0] as [string, string[]])[1];
  const [ttl] = await real([["TTL", owed[0]]]);
  is("no note is left behind but the one of the label taken off and of the contact taken off, and they end by themselves", [owed.length, (ttl as number) > 0 && (ttl as number) <= 86_400], [2, true]);

  done();
}

void main();
