/**
 * A deletion that stopped part way can be finished by the person (#4601).
 *
 * A deletion link is emailed only for a store that knows the address. A deletion that could not finish had already taken
 * the person's row on the list and the store in their library, so once the link's hour ran out they asked again, no link
 * came, and what was left stayed for good. Now the store in their library is kept while a part before it is left.
 *
 * On the in-memory Redis, with the real form, link and deletion; one Redis request of the deletion fails.
 */
import { claimHandle, ensureListId, ensureStatsId, ensureStoreId, setJoin, setStripeAccount, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { askToJoin, confirmJoin } from "@/lib/store-join";
import { rememberBuyers, storesKnownFor } from "@/lib/buyer-library";
import { importContacts, leadsKey } from "@/lib/contacts";
import { fileContact } from "@/lib/inbox";
import { confirmErasure, requestErasureLink } from "@/lib/erasure-request";
import { readFileSync } from "node:fs";
import { PERSON_RECORD_MONTHS } from "@/lib/joined-stores";
import { keptLines } from "@/lib/person-data";
import { erasePerson } from "@/lib/person-erasure";
import { ownErasureCommand } from "@/lib/suppression";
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
/** What happens just before a Redis request, while it is set. */
let meanwhile: ((commands: (string | number)[][]) => Promise<void>) | null = null;
const answer = redis.pipeline.bind(redis);
redis.pipeline = async (commands: (string | number)[][]) => {
  if (fails && commands.some(fails)) throw new Error("synthetic Redis timeout");
  await meanwhile?.(commands);
  return answer(commands);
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

  const HOUR = 3_600_000;
  const wrote = async (email: string) => is(`${email} wrote to the store`, [await fileContact({ store, email, name: "A person", text: "Where is my order?" }), (await inbox(email)) > 0], [true, true]);
  /** What a request finds them by: their row on the list, and the note of which stores know them. */
  const found = async (email: string) => [await onList(store, email), await inLibrary(store, email)];
  /** One press that leaves the inbox behind. */
  const stops = async (token: string, email: string) => {
    fails = inboxDelete;
    is(`${email}: the deletion is not finished`, [Boolean(token), (await confirmErasure(token)).state, (await inbox(email)) > 0], [true, "more", true]);
    fails = null;
    is(`${email}: off the list, and the store still knows them`, await found(email), [false, true]);
  };

  part("On the list: the link's hour is over, and they ask the store again");
  const dana = "dana@example.com";
  await joinList(store, dana);
  await wrote(dana);
  await stops(await ask(dana, HANDLE), dana);
  advance(HOUR + 1_000);
  const second = await ask(dana, HANDLE);
  is("a new link is emailed, and finishes it", [Boolean(second), (await confirmErasure(second)).state, await inbox(dana), await found(dana)], [true, "done", 0, [false, false]]);

  part("A buyer, stopped twice: each new link is another try, and the earlier one ends with its hour");
  const bea = "bea@example.com";
  await rememberBuyers(store.sid as string, [bea]);
  await wrote(bea);
  const first = await ask(bea);
  await stops(first, bea);
  advance(HOUR + 1_000);
  is("the link's hour is over", (await confirmErasure(first)).state, "gone");
  await stops(await ask(bea), bea);   // asked for every store
  advance(HOUR + 1_000);
  const third = await ask(bea, HANDLE);
  is("the third finishes it", [Boolean(third), (await confirmErasure(third)).state, await inbox(bea)], [true, "done", 0]);

  part("The team deletes somebody who joined the list, and cannot finish: they can still ask");
  const eve = "eve@example.com";
  await joinList(store, eve);
  await wrote(eve);
  fails = inboxDelete;
  const team = await erasePerson(store, eve, { kind: "team", who: owner, role: "owner" });
  is("the team's deletion is not finished, by the inbox alone", ["failed" in team && team.failed, await found(eve)], [["lib/inbox.ts"], [false, true]]);
  fails = null;
  const theirs = await ask(eve, HANDLE);
  is("their own link finishes it", [Boolean(theirs), (await confirmErasure(theirs)).state, await inbox(eve)], [true, "done", 0]);

  part("Who is emailed");
  is("somebody the store never knew: nobody", await ask("stranger@example.com", HANDLE), "");
  is("somebody it deleted who asks again: nobody, from the store's page and for every store", [await ask(eve, HANDLE), await ask(eve)], ["", ""]);
  const hugo = "hugo@example.com";
  await importContacts(store.listId as string, [hugo], store);
  is("control: on the list only, put there by the creator, a link", [await inLibrary(store, hugo), Boolean(await ask(hugo, HANDLE))], [false, true]);

  part("Only the mark that the deletion is their own could not be written: still found, and a new link finishes it");
  const lou = "lou@example.com";
  await joinList(store, lou);
  const own = ownErasureCommand(store.listId as string, lou);
  const lous = await ask(lou, HANDLE);
  fails = (command) => command[0] === own[0] && command[1] === own[1] && command[2] === own[2];
  is("it is not finished, and the store still knows them", [(await confirmErasure(lous)).state, await found(lou)], ["more", [false, true]]);
  fails = null;
  is("asked for every store, a new link finishes it", [(await confirmErasure(await ask(lou))).state, await found(lou)], ["done", [false, false]]);

  part("They buy again while the deletion runs, after the note of the stores was taken: that purchase keeps its note, as before");
  const kim = "kim@example.com";
  await joinList(store, kim);
  const kims = await ask(kim, HANDLE);
  let bought = false;
  meanwhile = async (commands) => {
    if (bought || !commands.some((command) => command.includes(leadsKey(store.listId as string)) && command[0] === "HGET")) return;
    if (await inLibrary(store, kim)) return;
    bought = true;
    await rememberBuyers(store.sid as string, [kim]);
  };
  is("the deletion is finished, and the new purchase is in their library", [(await confirmErasure(kims)).state, bought, await found(kim)], ["done", true, [false, true]]);
  meanwhile = null;

  part("Which stores know them cannot be deleted: not finished, and they can ask again");
  const ivy = "ivy@example.com";
  await rememberBuyers(store.sid as string, [ivy]);
  fails = (command) => command[0] === "SREM" && String(command[1]).startsWith("nl:lib:");
  const ivys = await ask(ivy, HANDLE);
  is("it is said as not finished", (await confirmErasure(ivys)).state, "more");
  fails = null;
  const again = await ask(ivy, HANDLE);
  is("and the next link finishes it", [Boolean(again), (await confirmErasure(again)).state, await inLibrary(store, ivy)], [true, "done", false]);

  console.error = quiet;
  part("What is kept until then is said, with its end");
  const end = `It runs out by itself, at most ${PERSON_RECORD_MONTHS} months after a store last added to it, such as with a purchase or a sign-up. If no new link comes,`;
  is("to the store's team", keptLines("team").filter((line) => line.what.includes("If a part of a deletion could not finish, in most cases: the note that your store knows them") && line.why.includes(end)).length, 1);
  const page = (path: string) => readFileSync(path, "utf8").replace(/\s+/g, " ");
  is("to the person, on the page where they delete", page("app/privacy/delete/page.tsx").includes(end), true);
  is("and by the privacy policy", page("app/privacy/page.tsx").includes(end), true);

  done();
}

void main().catch((error) => { console.log(error); process.exit(1); });
