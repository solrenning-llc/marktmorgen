/**
 * A deletion that stopped part way leaves the person able to ask again (#4601).
 *
 * A deletion link is emailed only for a store that knows the address: its row on the store's list, or the store in the
 * person's library. Both were deleted even when another part could not finish. Once the link's hour ran out the person
 * asked again, no link came, and what was left stayed for good. The library now waits for all the rest. The row still
 * goes, so nothing writes to them, exports them or advertises to them by it, and the store keeps, from before anything is
 * deleted until all of it is, the note that it owes the person a deletion, beside their fingerprint (lib/suppression.ts).
 *
 * On the in-memory Redis, with the real form, link and deletion; one Redis request of the deletion fails.
 */
import { claimHandle, ensureListId, ensureStatsId, ensureStoreId, setJoin, setStripeAccount, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { askToJoin, confirmJoin } from "@/lib/store-join";
import { MAX_LIBRARY_STORES, rememberBuyers, storesBoughtFrom, storesKnownFor } from "@/lib/buyer-library";
import { importContacts, leadsKey, tokensFor } from "@/lib/contacts";
import { grantImported, importedKey } from "@/lib/imported-purchases";
import { listAsCsv } from "@/lib/free";
import { fileContact } from "@/lib/inbox";
import { confirmErasure, requestErasureLink } from "@/lib/erasure-request";
import { erasePerson, erasureScope, filesKeyOf } from "@/lib/person-erasure";
import { ALSO_COPIERS } from "@/lib/person-copy";
import { OWED_SLOT, liftCommand, owedErasureBytes, owedErasureMark, suppressedKey, suppressionPrint } from "@/lib/suppression";
import { roomSlots } from "@/lib/store-data";
import { paidPeriod } from "./billing-period-fixture";
import { afterEnded } from "./erasure-timing-after-world";
import { advance, store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const ORIGIN = "https://marktmorgen.com";
const HANDLE = "asks-again";
const sent: { to: string; text: string }[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.hostname === "api.resend.com") {
    const body = JSON.parse(String(init?.body)) as { to?: unknown; text?: string };
    sent.push({ to: String(body.to), text: String(body.text ?? "") });
    return new Response(JSON.stringify({ id: `email_${sent.length}` }), { status: 200 });
  }
  if (url.hostname === "api.stripe.com") return new Response(JSON.stringify({ object: "list", data: [], has_more: false }), { status: 200 });
  throw new Error(`no network in this test: ${url.hostname}`);
}) as typeof fetch;

type Which = (command: (string | number)[]) => boolean;
/** The Redis request that fails, while it is set: any that holds a command it names. */
let fails: Which | null = null;
/** Every command sent. */
const told: (string | number)[][] = [];
/** The command whose answer comes back as another one, a text if none is said, while it is set. */
let bends: Which | null = null;
let bentTo: unknown = "1";
const answer = redis.pipeline.bind(redis);
redis.pipeline = async (commands: (string | number)[][]) => {
  if (fails && commands.some(fails)) throw new Error("synthetic Redis timeout");
  told.push(...commands);
  const replies = await answer(commands);
  return bends ? replies.map((reply, i) => (bends?.(commands[i]) ? bentTo : reply)) : replies;
};
const quiet = console.error;

let asked = 0;
/** Asks the public form for a link, from the store's page or for every store: the link's token, or "" when none came. */
async function ask(email: string, handle?: string): Promise<string> {
  const from = sent.length;
  asked += 1;
  await requestErasureLink({ email, ip: `203.0.113.${asked}`, origin: ORIGIN, ...(handle ? { handle } : {}) });
  await afterEnded();   // the answer never waits for the email: a link that must not be sent has had its time
  return sent.slice(from).map((s) => (s.to.includes(email) ? /privacy\/delete\?token=([0-9a-f]+)/.exec(s.text)?.[1] : "")).find(Boolean) ?? "";
}

let joins = 0;
async function joinList(store: Store, email: string): Promise<void> {
  const from = sent.length;
  joins += 1;
  await askToJoin({ store, email, ip: `198.18.0.${joins}`, origin: ORIGIN });
  const token = sent.slice(from).map((s) => /token=([0-9a-f]{48})/.exec(s.text)?.[1]).find(Boolean);
  is(`${email} is on the list`, Boolean(token && (await confirmJoin(token, store)).ok), true);
}

const onList = async (store: Store, email: string) => (await answer([["HEXISTS", leadsKey(store.listId as string), email]]))[0] === 1;
const exported = async (store: Store, email: string) => (await listAsCsv(store, true)).includes(email);
const inLibrary = async (store: Store, email: string) => (await storesKnownFor(email)).includes(store.sid as string);
/** How many keys of the store's inbox still name the address. */
async function inbox(email: string): Promise<number> {
  const reads: Record<string, (key: string) => (string | number)[]> = {
    string: (key) => ["GET", key], hash: (key) => ["HGETALL", key], list: (key) => ["LRANGE", key, 0, -1], set: (key) => ["SMEMBERS", key], zset: (key) => ["ZRANGE", key, 0, -1],
  };
  let naming = 0;
  for (const key of redis.keys().filter((k) => k.startsWith("nl:inbox:"))) {
    const [type] = await answer([["TYPE", key]]);
    if (type === "none") continue;   // ended
    const [value] = await answer([reads[String(type)](key)]);
    if (JSON.stringify(value).includes(email)) naming += 1;
  }
  return naming;
}

async function main(): Promise<void> {
  redis.clear();
  process.env.NIMBUS_DATA_KEY ??= "tests-only-not-a-real-deployment-secret";
  process.env.RESEND_API_KEY = "re_test_erasure_asked_only_a_stand_in";
  console.error = () => {};
  const owner = "owner@asks-again.example";
  await claimHandle(owner, HANDLE, "Asks Again", "");
  await ensureStatsId(owner);
  await ensureStoreId(owner);
  await ensureListId(owner);
  await setStripeAccount(owner, "acct_1AsksAgainXXXX", true);
  await setSubscription(owner, { customerId: "cus_asksagain", subscriptionId: "sub_asksagain", active: true, tier: "creator", period: paidPeriod() });
  await setJoin(owner, { on: true });
  const store = (await storeForEmail(owner))!;
  const inboxDelete = (command: (string | number)[]) => (command[0] === "DEL" || command[0] === "EVAL") && command.slice(1).some((word) => String(word).startsWith("nl:inbox:"));

  // By their names in Redis, not by the code's own words, so that this file reads the code before it too.
  const notesOf = async (email: string) => {
    const [fields] = await answer([["HKEYS", suppressedKey(store.listId as string)]]);
    const print = suppressionPrint(store.listId as string, email);
    return (fields as string[]).filter((field) => field.startsWith("owed:") && field.endsWith(print));
  };
  const note = async (email: string) => (await notesOf(email)).length;
  const isNote: Which = (command) => command[0] === "HSET" && String(command[2]).startsWith("owed:");
  const isNoteGone: Which = (command) => (command[0] === "HDEL" && String(command[2]).startsWith("owed:")) || (command[0] === "EVAL" && String(command[1]).startsWith("-- marktmorgen:hdel-if-equal:") && String(command[4]).startsWith("owed:"));

  part("On the list, and the inbox could not be deleted");
  const dana = "dana@example.com";
  await joinList(store, dana);
  is("dana agreed to its emails, and goes out with those who did", await exported(store, dana), true);
  is("dana wrote to the store", [await fileContact({ store, email: dana, name: "Dana", text: "Where is my order?" }), (await inbox(dana)) > 0], [true, true]);
  const first = await ask(dana, HANDLE);
  fails = inboxDelete;
  is("the deletion is not finished", [Boolean(first), (await confirmErasure(first)).state, (await inbox(dana)) > 0], [true, "more", true]);
  fails = null;
  is("dana is off the list, and exported to nobody, and the store still knows the address", [await onList(store, dana), await exported(store, dana), await inLibrary(store, dana)], [false, false, true]);
  advance(3_601_000);
  is("the link's hour is over", (await confirmErasure(first)).state, "gone");
  const second = await ask(dana, HANDLE);
  is("asked again from the store, a new link is emailed", Boolean(second), true);
  is("and it finishes the deletion", [(await confirmErasure(second)).state, await inbox(dana), await onList(store, dana), await inLibrary(store, dana)], ["done", 0, false, false]);
  is("after which no link is emailed", [await ask(dana, HANDLE), await ask(dana)], ["", ""]);

  part("Only a buyer, asking for every store");
  const bea = "bea@example.com";
  await rememberBuyers(store.sid as string, [bea]);
  await fileContact({ store, email: bea, name: "Bea", text: "Hello" });
  const all = await ask(bea);
  fails = inboxDelete;
  is("the deletion is not finished", [Boolean(all), (await confirmErasure(all)).state], [true, "more"]);
  fails = null;
  advance(3_601_000);
  const again = await ask(bea);
  is("asked again for every store, a new link finishes it", [Boolean(again), (await confirmErasure(again)).state, await inbox(bea), await inLibrary(store, bea)], [true, "done", 0, false]);

  part("Only on the list, put there by the creator");
  const eve = "eve@example.com";
  await importContacts(store.listId as string, [eve], store);
  await fileContact({ store, email: eve, name: "Eve", text: "Who are you?" });
  is("no note of the store is kept of them", [await onList(store, eve), await inLibrary(store, eve)], [true, false]);
  const theirs = await ask(eve, HANDLE);
  fails = inboxDelete;
  is("the deletion is not finished", [Boolean(theirs), (await confirmErasure(theirs)).state], [true, "more"]);
  is("eve is off the list, a request for every store finds it, and the store has noted that it owes her a deletion", [await onList(store, eve), await inLibrary(store, eve), await note(eve)], [false, true, 1]);
  is("pressed again, it is noted still", [(await confirmErasure(theirs)).state, await note(eve)], ["more", 1]);
  fails = null;
  // After the second it was deleted in, and by one clock: this one of Redis's has been moved on, the app's has not.
  advance(2_000);
  const Real = Date;
  globalThis.Date = class extends Real {
    constructor(at?: number | string | Date) {
      super(at ?? redis.now());
    }
    static override now() {
      return redis.now();
    }
  } as DateConstructor;
  await joinList(store, eve);
  globalThis.Date = Real;
  is("her own yes, given again meanwhile, does not say that the deletion is finished", [await onList(store, eve), await note(eve)], [true, 1]);
  is("nor does the one given with an order", liftCommand(store.listId as string, eve).filter((part) => String(part).startsWith("owed:")), []);
  fails = null;
  advance(3_601_000);
  const anew = await ask(eve, HANDLE);
  is("asked again, a new link finishes it, and the note goes too", [Boolean(anew), (await confirmErasure(anew)).state, await inbox(eve), await note(eve)], [true, "done", 0, 0]);
  is("after which no link is emailed", await ask(eve, HANDLE), "");

  part("Known by more stores than a library lists");
  const ivy = "ivy@example.com";
  await importContacts(store.listId as string, [ivy], store);
  // As many others as one library lists: this store is not among them, as she never joined it herself.
  for (let n = 0; n < MAX_LIBRARY_STORES; n += 1) await rememberBuyers(n.toString(16).padStart(32, "0"), [ivy]);
  await fileContact({ store, email: ivy, name: "Ivy", text: "Hello" });
  is("control: her library is full without this store, and she is on its list", [(await storesKnownFor(ivy)).length, await inLibrary(store, ivy), await onList(store, ivy)], [MAX_LIBRARY_STORES, false, true]);
  const many = await ask(ivy, HANDLE);
  fails = inboxDelete;
  is("the deletion is not finished", [Boolean(many), (await confirmErasure(many)).state], [true, "more"]);
  fails = null;
  advance(3_601_000);
  const later = await ask(ivy, HANDLE);
  is("Was RED (GPT-6.1 Terra on #6011): asked again from the store, a new link finishes it", [await onList(store, ivy), Boolean(later), (await confirmErasure(later)).state, await inbox(ivy)], [false, true, "done", 0]);

  part("Two deletions of the same person at once");
  const kit = "kit@example.com";
  await importContacts(store.listId as string, [kit], store);
  await fileContact({ store, email: kit, name: "Kit", text: "Hello" });
  let other = "";
  fails = (command) => {
    if (!inboxDelete(command) || other) return false;
    other = "started";
    return true;
  };
  const sending = redis.pipeline;
  redis.pipeline = async (commands: (string | number)[][]) => {
    // The first one reads the row to delete it: the other runs whole before it goes on.
    if (other === "started" && commands.some((c) => c[0] === "HGET" && c[1] === leadsKey(store.listId as string) && c[2] === kit)) {
      other = "running";
      const read = await sending(commands);
      other = String((await erasePerson(store, kit, { kind: "person" })).ok);
      return read;
    }
    return sending(commands);
  };
  const slow = await erasePerson(store, kit, { kind: "person" });
  redis.pipeline = sending;
  fails = null;
  is("Was RED (Gemini 4 Neon on #6011): the one that finished leaves nothing, and the other writes nothing back", [other, slow.ok, await onList(store, kit), await inLibrary(store, kit), await note(kit), await inbox(kit)], ["true", false, false, false, 0, 0]);

  part("Nothing left");
  const gil = "gil@example.com";
  await joinList(store, gil);
  told.length = 0;
  is("the deletion is done, and its note let go", [(await erasePerson(store, gil, { kind: "person" })).ok, told.filter(isNote).length, told.filter(isNoteGone).length, await note(gil)], [true, 1, 1, 0]);
  const before = told.findIndex(isNote);
  is("noted before anything of the person's is deleted", told.slice(0, before).filter(([name]) => ["DEL", "HDEL", "SREM", "ZREM"].includes(String(name))), []);

  part("The note is not confirmed as written");
  const team = { kind: "team", who: owner, role: "owner" } as const;
  for (const by of [{ kind: "person" }, team] as const) {
    const lea = `lea-${by.kind}@example.com`;
    await joinList(store, lea);
    await fileContact({ store, email: lea, name: "Lea", text: "Hi" });
    told.length = 0;
    bends = isNote;
    fails = inboxDelete;
    const bent = await erasePerson(store, lea, by);
    bends = null;
    fails = null;
    is(`${by.kind}: nothing is begun, and it says so`, [bent.ok, !bent.ok && bent.reason], [false, "unavailable"]);
    is(`${by.kind}: nothing of theirs was deleted, so the store still knows them`, [told.filter(([name]) => ["DEL", "HDEL", "SREM", "ZREM"].includes(String(name))), await onList(store, lea), await inLibrary(store, lea), (await inbox(lea)) > 0], [[], true, true, true]);
    is(`${by.kind}: tried again, all of theirs goes`, [(await erasePerson(store, lea, by)).ok, await onList(store, lea), await inLibrary(store, lea), await inbox(lea), await note(lea)], [true, false, false, 0, 0]);
  }

  part("The note is not confirmed as let go");
  const max = "max@example.com";
  await joinList(store, max);
  const last = await ask(max, HANDLE);
  const mails = sent.length;
  bends = isNoteGone;
  is("Was RED (GPT-6.1 Terra on #6011): all of theirs is deleted, so it is done", [(await confirmErasure(last)).state, await onList(store, max), await inLibrary(store, max)], ["done", false, false]);
  bends = null;
  is("and the store's owner is told, to delete them from their own tools", sent.slice(mails).map((mail) => [mail.to, mail.text.includes(max)]), [[owner, true]]);
  const nia = "nia@example.com";
  await joinList(store, nia);
  const lastOfNia = await ask(nia, HANDLE);
  fails = isNoteGone;
  is("the same when its request fails", [(await confirmErasure(lastOfNia)).state, await note(nia)], ["done", 1]);
  fails = null;
  const more = await ask(nia, HANDLE);
  is("the note that stayed has a link sent if she asks again, and goes with it", [Boolean(more), (await confirmErasure(more)).state, await note(nia), await ask(nia, HANDLE)], [true, "done", 0, ""]);

  part("A deletion that ends lets go only of its own note, never of one begun since");
  for (const [what, late, next, left] of [["a person's own, and another of theirs begun since", { kind: "person" }, { kind: "person" }, "owed:"], ["a person's own, and a team's begun since", { kind: "person" }, team, "owed:team:"], ["a team's, and another of the team's begun since", team, team, "owed:team:"]] as const) {
    const ann = `ann-${late.kind}-${next.kind}@example.com`;
    await importContacts(store.listId as string, [ann], store);
    const goingOn = redis.pipeline;
    let since: unknown = "";
    redis.pipeline = async (commands: (string | number)[][]) => {
      // All of theirs is deleted, and the first is about to let its note go: they write to the store, and a second deletion cannot finish.
      if (since === "" && commands.some(isNoteGone)) {
        since = "running";
        await fileContact({ store, email: ann, name: "Ann", text: "Hi again" });
        fails = inboxDelete;
        since = (await erasePerson(store, ann, next)).ok;
        fails = null;
      }
      return goingOn(commands);
    };
    const ended = (await erasePerson(store, ann, late)).ok;
    redis.pipeline = goingOn;
    is(`Was RED (Gemini 4 Neon on #6072): ${what}: what is still owed is noted`, [ended, since, await onList(store, ann), (await inbox(ann)) > 0, (await notesOf(ann)).map((field) => field.slice(0, -32))], [true, false, false, true, [left]]);
    const link = await ask(ann, HANDLE);
    is(`${what}: so a link is sent, and it finishes`, [Boolean(link), (await confirmErasure(link)).state, await inbox(ann), await note(ann)], [true, "done", 0, 0]);
    await answer([["DEL", ...redis.keys().filter((key) => key.startsWith("nl:rl:") || key.startsWith("nl:allow:"))]]);
  }

  part("The notes there before do not read as a deletion begins");
  const una = "una@example.com";
  await joinList(store, una);
  bends = (command) => command[0] === "HMGET" && String(command[2]).startsWith("owed:");
  for (const [shape, reply] of [["a text", "1"], ["one for the two", [null]], ["a number", [null, 7]], ["a hole", new Array(2)]] as const) {
    bentTo = reply;
    const begun = await erasePerson(store, una, { kind: "person" });
    is(`${shape}: nothing is begun, and it says so`, [begun.ok, !begun.ok && begun.reason, await onList(store, una)], [false, "unavailable", true]);
  }
  bentTo = "1";
  bends = null;

  part("The copy of their data says that a deletion is not finished");
  const zoe = "zoe@example.com";
  const said = async (email: string) => {
    const scope = await erasureScope(store, email);
    return (await ALSO_COPIERS["lib/suppression.ts"](scope!, Date.now())).records.map((record) => {
      const { since, ...rest } = record as Record<string, unknown>;
      return [...Object.entries(rest).flat(), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.000Z$/.test(String(since))];
    });
  };
  await joinList(store, zoe);
  await fileContact({ store, email: zoe, name: "Zoe", text: "Hi" });
  fails = inboxDelete;
  await erasePerson(store, zoe, { kind: "person" });
  await erasePerson(store, zoe, team);
  fails = null;
  is("Was RED (Gemini 4 Neon on #6072): both of the deletions that are owed, and that they asked for it themselves", await said(zoe), [
    ["yourNo", "On the store's do-not-email list", true],
    ["deletionOfYourData", "Asked for by you", true],
    ["deletionOfYourData", "Asked for by you, not finished yet", true],
    ["deletionOfYourData", "Begun by the store's team, not finished yet", true],
  ]);
  await erasePerson(store, zoe, { kind: "person" });
  is("once one is finished, only what is kept for good", await said(zoe), [["yourNo", "On the store's do-not-email list", true], ["deletionOfYourData", "Asked for by you", true]]);
  await answer([["DEL", ...redis.keys().filter((key) => key.startsWith("nl:rl:") || key.startsWith("nl:allow:"))]]);

  part("The team's deletion ends while the person's own is not finished");
  const oli = "oli@example.com";
  await importContacts(store.listId as string, [oli], store);
  is("oli bought elsewhere, and an import brought it over", await grantImported(store.statsId as string, "0123456789abcdef", [{ email: oli, productId: "p1", items: null }], undefined, store.sid as string), [true]);
  const bought = async () => (await answer([["EXISTS", importedKey(store.statsId as string, oli)]]))[0];
  const own = await ask(oli, HANDLE);
  let beside = "";
  fails = (command) => command.includes(importedKey(store.statsId as string, oli)) && command[0] === "EVAL";
  const going = redis.pipeline;
  redis.pipeline = async (commands: (string | number)[][]) => {
    // The person's own could not take the purchase, and goes on to their row: the team's runs whole before that.
    if (!beside && commands.some((c) => c[0] === "HGET" && c[1] === leadsKey(store.listId as string) && c[2] === oli)) {
      beside = "running";
      beside = String((await erasePerson(store, oli, team)).ok);
    }
    return going(commands);
  };
  const theirsOwn = (await confirmErasure(own)).state;
  redis.pipeline = going;
  fails = null;
  is("the team's is done, the person's own is not, and what they bought is still there", [beside, theirsOwn, await bought()], ["true", "more", 1]);
  is("Was RED (GPT-6.1 Terra on #6011): what the person is owed is still noted", await note(oli), 1);
  advance(3_601_000);
  const renewed = await ask(oli, HANDLE);
  is("so asked again, a new link finishes it", [Boolean(renewed), (await confirmErasure(renewed)).state, await bought(), await note(oli)], [true, "done", 0, 0]);

  part("The team's deletion finished, and what it leaves is still the person's to delete");
  const quinn = "quinn@example.com";
  await importContacts(store.listId as string, [quinn], store);
  await grantImported(store.statsId as string, "0123456789abcdef", [{ email: quinn, productId: "p1", items: null }], undefined, store.sid as string);
  const quinns = async () => (await answer([["EXISTS", importedKey(store.statsId as string, quinn)]]))[0];
  is("it is done, its note gone; what they bought elsewhere stays, as designed", [(await erasePerson(store, quinn, team)).ok, await onList(store, quinn), await note(quinn), await quinns()], [true, false, 0, 1]);
  const mine = await ask(quinn, HANDLE);
  is("quinn asks, and is sent the link that takes it", [Boolean(mine), (await confirmErasure(mine)).state, await quinns()], [true, "done", 0]);
  is("asked once more, nothing is left and nothing is sent", await ask(quinn, HANDLE), "");

  part("A slow file store does not keep the person on the list");
  const ivor = "ivor@example.com";
  await importContacts(store.listId as string, [ivor], store);
  const seenRow: unknown[] = [];
  const through = redis.pipeline;
  redis.pipeline = async (commands: (string | number)[][]) => {
    if (commands.some((c) => c[0] === "SMEMBERS" && String(c[1]).startsWith("nl:erase:files:"))) seenRow.push((await through([["HEXISTS", leadsKey(store.listId as string), ivor]]))[0]);
    return through(commands);
  };
  const quick = await erasePerson(store, ivor, { kind: "person" });
  redis.pipeline = through;
  is("their row is gone before the files are asked for", [quick.ok, seenRow], [true, [0]]);

  part("The team's deletion could not finish");
  const pam = "pam@example.com";
  await importContacts(store.listId as string, [pam], store);
  await fileContact({ store, email: pam, name: "Pam", text: "Hi" });
  fails = inboxDelete;
  is("it is not finished, and pam is off the list", [(await erasePerson(store, pam, team)).ok, await onList(store, pam), await note(pam)], [false, false, 1]);
  fails = null;
  const hers = await ask(pam, HANDLE);
  is("pam asks for it herself: a link is sent, and her own deletion lets go of the team's note too", [Boolean(hers), (await confirmErasure(hers)).state, await inbox(pam), await note(pam)], [true, "done", 0, 0]);

  part("Whether the store owes one");
  const mia = "mia@example.com";
  await importContacts(store.listId as string, [mia], store);
  bends = (command) => command[0] === "HMGET" && command.length === 6 && String(command[3]).startsWith("own:");
  for (const [shape, reply] of [["a text", "1"], ["three answers for the four", [null, null, null]], ["five", [null, null, null, null, null]], ["a number for one", [7, null, null, null]], ["a hole for one", Object.assign(new Array(4), { 1: null, 2: null, 3: null })]] as const) {
    bentTo = reply;
    is(`${shape}: it does not read, so no link, never taken for no`, await ask(mia, HANDLE), "");
    // The address may ask three times an hour.
    await answer([["DEL", ...redis.keys().filter((key) => key.startsWith("nl:rl:"))]]);
  }
  bentTo = "1";
  bends = null;
  is("read, the link comes", Boolean(await ask(mia, HANDLE)), true);

  part("The answer about the token of their links does not read");
  const hal = "hal@example.com";
  await joinList(store, hal);
  await tokensFor(store.listId as string, [hal], HANDLE);
  await fileContact({ store, email: hal, name: "Hal", text: "Hi" });
  fails = inboxDelete;
  bends = (command) => command[0] === "DEL" && String(command[1]).startsWith("nl:mail:unsub:");
  const token = await erasePerson(store, hal, { kind: "person" });
  is("the list is not said done", !token.ok && token.reason === "incomplete" && token.failed, ["lib/inbox.ts", "lib/contacts.ts"]);
  bends = null;
  fails = null;

  part("What else can be left");
  // More deletions than the store's plan takes in a month were asked by here: its count begins again.
  await answer([["DEL", ...redis.keys().filter((key) => key.startsWith("nl:allow:"))]]);
  const cy = "cy@example.com";
  await joinList(store, cy);
  await tokensFor(store.listId as string, [cy], HANDLE);
  fails = (command) => command[0] === "SMEMBERS" && String(command[1]).startsWith("nl:erase:files:");
  const files = await erasePerson(store, cy, { kind: "person" });
  is("the row and the token of their links are what went of the list", !files.ok && files.reason === "incomplete" && files.parts.find((part) => part.module === "lib/contacts.ts")?.records, 2);
  is("their files not read: the library stays, and is said not done", [!files.ok && files.reason === "incomplete" && [files.failed, files.waiting], await onList(store, cy), await inLibrary(store, cy)], [[["lib/person-erasure.ts#files"], ["lib/buyer-library.ts"]], false, true]);
  const flo = "flo@example.com";
  await importContacts(store.listId as string, [flo], store);
  fails = (command) => command[0] === "EVAL" && command.includes(leadsKey(store.listId as string));
  const row = await erasePerson(store, flo, { kind: "person" });
  is("the row not deleted: it stays, and they are found by it", [!row.ok && row.reason === "incomplete" && [row.failed, row.waiting], await onList(store, flo)], [[["lib/contacts.ts"], ["lib/buyer-library.ts"]], true]);
  fails = null;
  await fileContact({ store, email: flo, name: "Flo", text: "Hi" });
  is("tried again, all of theirs goes", [(await erasePerson(store, flo, { kind: "person" })).ok, await inbox(flo), await inLibrary(store, flo)], [true, 0, false]);
  fails = (command) => command[0] === "SREM" && command[2] === store.sid;
  const gus = "gus@example.com";
  await joinList(store, gus);
  const library = await erasePerson(store, gus, { kind: "team", who: owner, role: "owner" });
  is("the library not deleted: it stays, and says so", [!library.ok && library.reason === "incomplete" && [library.failed, library.waiting], await onList(store, gus), await inLibrary(store, gus)], [[["lib/buyer-library.ts"], []], false, true]);
  fails = null;
  const all3 = await erasePerson(store, gus, { kind: "team", who: owner, role: "owner" });
  is("tried again, all of it goes", [all3.ok, await onList(store, gus), await inLibrary(store, gus)], [true, false, false]);

  part("The store's team deletes somebody whose own deletion is not finished");
  const byTeam = () => erasePerson(store, cy, { kind: "team", who: owner, role: "owner" });
  const isHeld: Which = (command) => command[0] === "HMGET" && command.length === 4 && String(command[2]).startsWith("owed:");
  for (const [what, reply] of [["an answer that is not one", [["odd"]]], ["no answer", []]] as [string, unknown[]][]) {
    // The first read of the notes is the deletion's own, in one batch with its print; the second, alone, is the library's.
    const line = redis.pipeline;
    redis.pipeline = (async (batch: (string | number)[][]) => (batch.length === 1 && isHeld(batch[0]) ? reply : line.call(redis, batch))) as typeof redis.pipeline;
    const unread = await byTeam();
    redis.pipeline = line;
    is(`whether they asked too, ${what}: not finished, and their library waits`, [!unread.ok && unread.reason === "incomplete" && [unread.failed, unread.waiting], await inLibrary(store, cy)], [[["lib/suppression.ts"], ["lib/buyer-library.ts"]], true]);
  }
  is("the team's is done, and their library keeps the store", [(await byTeam()).ok, await onList(store, cy), await inLibrary(store, cy), await note(cy)], [true, false, true, 1]);
  const every = await ask(cy);
  is("so asked again for every store, a new link finishes theirs, and the library lets go", [Boolean(every), (await confirmErasure(every)).state, await inLibrary(store, cy), await note(cy)], [true, "done", false, 0]);

  part("The library while a deletion is not finished (GPT-6.1 Terra on #6072)");
  await answer([["DEL", ...redis.keys().filter((key) => key.startsWith("nl:allow:"))]]);
  const sid = store.sid as string;
  const shown = async (email: string) => (await storesBoughtFrom(email)).includes(sid);
  const byHand = (email: string) => erasePerson(store, email, { kind: "person" });
  const zed = "zed@example.com";
  const buys = async () => {
    await rememberBuyers(sid, [zed]);
    await fileContact({ store, email: zed, name: "Zed", text: "Hi" });
  };
  await buys();
  fails = inboxDelete;
  is("Was RED: not finished, the library does not show the store, and asking for every store finds it", [(await byHand(zed)).ok, await shown(zed), await inLibrary(store, zed)], [false, false, true]);
  fails = null;
  await rememberBuyers(sid, [zed]);
  is("nor after a purchase since, and a deletion by the store's team", [(await erasePerson(store, zed, { kind: "team", who: owner, role: "owner" })).ok, await shown(zed), await inLibrary(store, zed)], [true, false, true]);
  is("finished, none does", [(await byHand(zed)).ok, await shown(zed), await inLibrary(store, zed)], [true, false, false]);
  const joinedNote: Which = (command) => command[0] === "SADD" && String(command[1]).startsWith("nl:lib:joined:");
  for (const [what, reply] of [["is lost", undefined], ["is not one", "1"]] as [string, unknown][]) {
    await buys();
    fails = inboxDelete;
    const line = redis.pipeline;
    redis.pipeline = (async (batch: (string | number)[][]) => (batch.some(joinedNote) ? [reply, 1] : line.call(redis, batch))) as typeof redis.pipeline;
    const unsure = await byHand(zed);
    redis.pipeline = line;
    fails = null;
    is(`the answer that it is noted ${what}: it stays in the library, so it is found, and that is said`, [!unsure.ok && unsure.reason === "incomplete" && unsure.failed, await shown(zed)], [["lib/buyer-library.ts", "lib/inbox.ts"], true]);
    is("and the next one finishes", [(await byHand(zed)).ok, await inLibrary(store, zed)], [true, false]);
  }
  await buys();
  {
    // Another deletion of theirs begins and finishes just before this one notes the store.
    fails = inboxDelete;
    let inside: boolean | null = null;
    const line = redis.pipeline;
    redis.pipeline = (async (batch: (string | number)[][]) => {
      if (inside === null && batch.some(joinedNote)) {
        inside = false;
        fails = null;
        inside = (await byHand(zed)).ok;
      }
      return line.call(redis, batch);
    }) as typeof redis.pipeline;
    const late = await byHand(zed);
    redis.pipeline = line;
    is("one that finished meanwhile leaves nothing, nor does the late one", [inside, late.ok, await shown(zed), await inLibrary(store, zed)], [true, true, false, false]);
  }
  await buys();
  {
    // Another of theirs, not finished either, runs between this one's note of the store and its look into the library.
    fails = inboxDelete;
    let inside: boolean | null = null;
    const line = redis.pipeline;
    redis.pipeline = (async (batch: (string | number)[][]) => {
      const reply = await line.call(redis, batch);
      if (inside === null && batch.some(joinedNote)) {
        inside = true;
        inside = (await byHand(zed)).ok;
      }
      return reply;
    }) as typeof redis.pipeline;
    const late = await byHand(zed);
    redis.pipeline = line;
    is("two at once, neither finished: not shown, and still found", [inside, late.ok, await shown(zed), await inLibrary(store, zed)], [false, false, false, true]);
    fails = null;
    is("and the next one finishes", [(await byHand(zed)).ok, await inLibrary(store, zed)], [true, false]);
  }
  await buys();
  {
    // Seen from inside: what is slow has not begun yet.
    let seen: boolean | null = null;
    const line = redis.pipeline;
    redis.pipeline = (async (batch: (string | number)[][]) => {
      if (seen === null && batch.some((command) => command[0] === "SMEMBERS" && String(command[1]).startsWith("nl:erase:files:"))) {
        seen = true;
        seen = await shown(zed);
      }
      return line.call(redis, batch);
    }) as typeof redis.pipeline;
    const done = await byHand(zed);
    redis.pipeline = line;
    is("cut off as it reaches the files, the library shows it no more", [done.ok, seen], [true, false]);
  }

  part("The room of the notes");
  const roomOf = async () => (await roomSlots(store, [OWED_SLOT]))?.[0];
  await answer([["DEL", ...redis.keys().filter((key) => key.startsWith("nl:allow:"))]]);
  const start = (await roomOf()) as number;
  const uma = "uma@example.com";
  await fileContact({ store, email: uma, name: "Uma", text: "Hi" });
  const bytes = (by: "person" | "team") => owedErasureBytes(store.listId as string, uma, by, owedErasureMark());
  const byStore = () => erasePerson(store, uma, { kind: "team", who: owner, role: "owner" });
  fails = inboxDelete;
  const [t1, t2] = [(await byStore()).ok, await roomOf()];
  await byStore();
  is("Was RED: counted while it is kept, and once however often it is tried", [t1, t2, await roomOf()], [false, start + bytes("team"), start + bytes("team")]);
  await byHand(uma);
  is("the person's own beside it", await roomOf(), start + bytes("team") + bytes("person"));
  fails = null;
  is("given back once both are let go", [(await byHand(uma)).ok, await roomOf(), await note(uma)], [true, start, 0]);
  fails = isNoteGone;
  await byHand(uma);
  is("one that is not let go stays counted", [await roomOf(), await note(uma)], [start + bytes("person"), 1]);
  fails = null;
  await byHand(uma);
  is("until it is", [await roomOf(), await note(uma)], [start, 0]);
  await fileContact({ store, email: uma, name: "Uma", text: "Hi" });
  await answer([["HDEL", suppressedKey(store.listId as string), suppressionPrint(store.listId as string, uma)]]);
  fails = (command) => command[0] === "EVAL" && command.includes(OWED_SLOT);
  is("not counted: nothing is noted nor deleted", [await byHand(uma), await note(uma), (await inbox(uma)) > 0], [{ ok: false, reason: "unavailable" }, 0, true]);
  is("and they are still never written to again", (await answer([["HEXISTS", suppressedKey(store.listId as string), suppressionPrint(store.listId as string, uma)]]))[0], 1);
  fails = null;
  await byHand(uma);

  // Last: the library's keys end by this clock, thirteen quarters on.
  part("Four years later");
  const noa = "noa@example.com";
  await importContacts(store.listId as string, [noa], store);
  // A file of theirs that no record leads to any more: only the list of what is still to delete names it, with no end.
  const pending = filesKeyOf(store.listId as string, noa);
  await answer([["SADD", pending, "store/asks-again/left.jpg"]]);
  const files4 = async () => (await answer([["SCARD", pending]]))[0];
  fails = (command) => command[0] === "SMEMBERS" && command[1] === pending;
  is("the deletion is not finished", (await erasePerson(store, noa, { kind: "person" })).ok, false);
  fails = null;
  advance(4 * 366 * 86_400_000);
  is("the file is there still, and so is the note", [await files4(), await onList(store, noa), await inLibrary(store, noa), await note(noa)], [1, false, false, 1]);
  const years = await ask(noa, HANDLE);
  is("Was RED (GPT-6.1 Terra on #6011): asked again, a new link finishes it", [Boolean(years), (await confirmErasure(years)).state, await files4(), await note(noa)], [true, "done", 0, 0]);

  console.error = quiet;
  done();
}

main().catch((error: unknown) => {
  console.error = quiet;
  console.error(error);
  process.exit(1);
});
