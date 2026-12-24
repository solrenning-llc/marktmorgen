/**
 * A deletion that stopped part way leaves the person able to ask again (#4601).
 *
 * A deletion link is emailed only for a store that knows the address: its row on the store's list, or the store in the
 * person's library. Both were deleted even when another part could not finish. Once the link's hour ran out the person
 * asked again, no link came, and what was left stayed for good. The library now waits for all the rest. The row still
 * goes, so nothing writes to them, exports them or advertises to them by it, and in its place, in the same request, goes
 * the note that a store is found by for everybody who joined it, a one-way hash of the address.
 *
 * On the in-memory Redis, with the real form, link and deletion; one Redis request of the deletion fails.
 */
import { claimHandle, ensureListId, ensureStatsId, ensureStoreId, setJoin, setStripeAccount, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { askToJoin, confirmJoin } from "@/lib/store-join";
import { rememberBuyers, storesKnownFor } from "@/lib/buyer-library";
import { importContacts, leadsKey, tokensFor } from "@/lib/contacts";
import { listAsCsv } from "@/lib/free";
import { fileContact } from "@/lib/inbox";
import { confirmErasure, requestErasureLink } from "@/lib/erasure-request";
import { erasePerson } from "@/lib/person-erasure";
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
/** The command whose answer comes back as text, while it is set. */
let bends: Which | null = null;
const answer = redis.pipeline.bind(redis);
redis.pipeline = async (commands: (string | number)[][]) => {
  if (fails && commands.some(fails)) throw new Error("synthetic Redis timeout");
  told.push(...commands);
  const replies = await answer(commands);
  return bends ? replies.map((reply, i) => (bends?.(commands[i]) ? "1" : reply)) : replies;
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

  const isNote: Which = (command) => command[0] === "SADD" && command[2] === store.sid;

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
  is("eve is off the list, and the store is noted instead", [await onList(store, eve), await inLibrary(store, eve)], [false, true]);
  is("pressed again, it is noted still", [(await confirmErasure(theirs)).state, await inLibrary(store, eve)], ["more", true]);
  fails = null;
  advance(3_601_000);
  const anew = await ask(eve, HANDLE);
  is("asked again, a new link finishes it, and the note goes too", [Boolean(anew), (await confirmErasure(anew)).state, await inbox(eve), await inLibrary(store, eve)], [true, "done", 0, false]);

  part("Nothing left");
  const gil = "gil@example.com";
  await joinList(store, gil);
  told.length = 0;
  is("the deletion is done, with no note written", [(await erasePerson(store, gil, { kind: "person" })).ok, told.some(isNote)], [true, false]);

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
  fails = inboxDelete;
  bends = isNote;
  const bent = await erasePerson(store, flo, { kind: "person" });
  is("the note's answer does not read: the row is not said deleted", !bent.ok && bent.reason === "incomplete" && bent.failed, ["lib/inbox.ts", "lib/contacts.ts"]);
  bends = null;
  fails = null;
  is("tried again, all of theirs goes", [(await erasePerson(store, flo, { kind: "person" })).ok, await inbox(flo), await inLibrary(store, flo)], [true, 0, false]);
  fails = (command) => command[0] === "SREM" && command[2] === store.sid;
  const library = await erasePerson(store, cy, { kind: "team", who: owner, role: "owner" });
  is("the library not deleted: it stays, and says so", [!library.ok && library.reason === "incomplete" && [library.failed, library.waiting], await onList(store, cy), await inLibrary(store, cy)], [[["lib/buyer-library.ts"], []], false, true]);
  fails = null;
  const all3 = await erasePerson(store, cy, { kind: "team", who: owner, role: "owner" });
  is("tried again, all of it goes", [all3.ok, await onList(store, cy), await inLibrary(store, cy)], [true, false, false]);

  console.error = quiet;
  done();
}

main().catch((error: unknown) => {
  console.error = quiet;
  console.error(error);
  process.exit(1);
});
