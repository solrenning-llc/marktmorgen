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
const emails: { to: string | string[]; subject: string }[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.hostname === "api.resend.com") {
    emails.push(JSON.parse(String(init?.body)) as { to: string; subject: string });
    return new Response(JSON.stringify({ id: "email_1" }));
  }
  return new Response(JSON.stringify({ error: { message: `no stand-in for ${url}` } }), { status: 404 });
}) as typeof fetch;

const real = redis.pipeline.bind(redis);
/** The next pipeline `match` picks fails: before it runs ("before"), or after it ran, its reply lost ("after"). */
let fault: { match: (commands: Commands) => boolean; when: "before" | "after" } | null = null;
/** Holds the next request that reaches its gift until it is let go (once), and runs one thing after the next note is kept. */
let odd: { command: string; reply: unknown } | null = null;
let hold: (() => Promise<void>) | null = null;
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
  const hit = fault && fault.match(commands) ? fault : null;
  if (hit) fault = null;
  if (hit?.when === "before") throw new Error("synthetic: the database did not answer");
  const replies = await real(commands);
  if (odd && commands.some((c) => String(c[1]).startsWith("nl:api:owe:"))) {
    const { command, reply } = odd;
    return commands.map((c, i) => (c[0] === command ? reply : replies[i]));
  }
  if (hit?.when === "after") throw new Error("synthetic: the reply was lost");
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
  const ten = Array.from({ length: MAX_CONTACT_TAGS }, (_, i) => `full-${i}`);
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
  is("no note is left behind but the one of the label taken off, and that one ends by itself", [owed.length, (ttl as number) > 0 && (ttl as number) <= 86_400], [1, true]);

  done();
}

void main();
