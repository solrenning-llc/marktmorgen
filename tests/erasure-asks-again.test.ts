/**
 * A deletion that stopped part way can be finished by the person (#4601).
 *
 * A deletion link is emailed only for a store that knows the address. A deletion that could not finish had already taken
 * the person's row on the list and the store in their library, so once the link's hour ran out they asked again, no link
 * came, and what was left stayed for good. Now the store stays noted for them until a deletion finishes.
 *
 * On the in-memory Redis, with the real form, link and deletion; one Redis request of the deletion fails.
 */
import { createHash } from "node:crypto";
import { claimHandle, ensureListId, ensureStatsId, ensureStoreId, setJoin, setStripeAccount, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { askToJoin, confirmJoin } from "@/lib/store-join";
import { rememberBuyers, storesKnownFor } from "@/lib/buyer-library";
import { importContacts, leadsKey } from "@/lib/contacts";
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
const answer = redis.pipeline.bind(redis);
redis.pipeline = async (commands: (string | number)[][]) => {
  if (fails && commands.some(fails)) throw new Error("synthetic Redis timeout");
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

  const noting: Which = (command) => command[0] === "SADD" && String(command[1]).startsWith("nl:lib:joined:");
  const HOUR = 3_600_000;
  const wrote = async (email: string) => is(`${email} wrote to the store`, [await fileContact({ store, email, name: "A person", text: "Where is my order?" }), (await inbox(email)) > 0], [true, true]);
  /** One press that leaves the inbox behind. */
  const stops = async (token: string, email: string, also: Which = () => false) => {
    fails = (command) => inboxDelete(command) || also(command);
    is(`${email}: the deletion is not finished`, [Boolean(token), (await confirmErasure(token)).state, (await inbox(email)) > 0], [true, "more", true]);
    fails = null;
    is(`${email}: off the list, and the store still noted for them`, [await onList(store, email), await inLibrary(store, email)], [false, true]);
  };

  part("On the list: the link's hour is over, and they ask the store again");
  const dana = "dana@example.com";
  await joinList(store, dana);
  await wrote(dana);
  await stops(await ask(dana, HANDLE), dana);
  advance(HOUR + 1_000);
  const second = await ask(dana, HANDLE);
  is("a new link is emailed, and finishes it", [Boolean(second), (await confirmErasure(second)).state, await inbox(dana), await inLibrary(store, dana)], [true, "done", 0, false]);

  part("A buyer, stopped twice: each new link is another try, and the earlier one ends with its hour");
  const bea = "bea@example.com";
  await rememberBuyers(store.sid as string, [bea]);
  await wrote(bea);
  const first = await ask(bea);
  await stops(first, bea);
  advance(HOUR + 1_000);
  is("the link's hour is over", (await confirmErasure(first)).state, "gone");
  await stops(await ask(bea), bea, noting);   // asked for every store; the note fails too, and the purchase still finds them
  advance(HOUR + 1_000);
  const third = await ask(bea, HANDLE);
  is("the third finishes it", [Boolean(third), (await confirmErasure(third)).state, await inbox(bea)], [true, "done", 0]);

  part("Put on the list by the creator, who then deletes them: they can still ask");
  const eve = "eve@example.com";
  await importContacts(store.listId as string, [eve], store);
  await wrote(eve);
  const byTeam = async () => (await erasePerson(store, eve, { kind: "team", who: owner, role: "owner" })).ok;
  fails = (command) => inboxDelete(command) || noting(command);
  is("the team's deletion is not finished, and answers although the store cannot be noted", [await byTeam(), await inLibrary(store, eve)], [false, false]);
  fails = inboxDelete;
  is("pressed again: not finished, and the store is noted", [await byTeam(), await inLibrary(store, eve)], [false, true]);
  fails = null;
  const theirs = await ask(eve, HANDLE);
  is("their own link finishes it", [Boolean(theirs), (await confirmErasure(theirs)).state, await inbox(eve)], [true, "done", 0]);

  part("Who is emailed");
  is("somebody the store never knew: nobody", await ask("stranger@example.com", HANDLE), "");
  is("somebody it deleted who asks again: nobody, from the store's page and for every store", [await ask(eve, HANDLE), await ask(eve)], ["", ""]);
  const hugo = "hugo@example.com";
  await importContacts(store.listId as string, [hugo], store);
  is("control: on the list only, put there by the creator, a link", [await inLibrary(store, hugo), Boolean(await ask(hugo, HANDLE))], [false, true]);

  part("What is left is the list's row, after the note was deleted");
  const kim = "kim@example.com";
  await joinList(store, kim);
  const row: Which = (command) => (command[0] === "HDEL" || command[0] === "EVAL") && command.includes(leadsKey(store.listId as string));
  fails = row;
  is("it is not finished, and the store is noted again", [(await confirmErasure(await ask(kim, HANDLE))).state, await inLibrary(store, kim)], ["more", true]);
  fails = (command) => row(command) || noting(command);
  is("the note fails as well: still said as not finished", [(await confirmErasure(await ask(kim))).state, await inLibrary(store, kim)], ["more", false]);
  fails = null;
  is("still on the list, they can ask the store", [await onList(store, kim), (await confirmErasure(await ask(kim, HANDLE))).state], [true, "done"]);

  part("Somebody who buys while they are being deleted keeps what they bought");
  const lou = "lou@example.com";
  await rememberBuyers(store.sid as string, [lou]);
  const lous = await ask(lou, HANDLE);
  let bought = false;
  fails = (command) => {
    if (!bought && command[0] === "SMEMBERS" && String(command[1]).startsWith("nl:erase:files:")) {
      bought = true;
      redis.run(["SADD", "nl:lib:" + createHash("sha256").update(`nimbus-lib:${lou}`).digest("hex").slice(0, 40), store.sid as string]);
    }
    return false;
  };
  is("the store is in their library", [(await confirmErasure(lous)).state, bought, await inLibrary(store, lou)], ["done", true, true]);
  fails = null;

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
  done();
}

void main().catch((error) => { console.log(error); process.exit(1); });
