/**
 * A deletion that stopped part way can be finished by the person (#4601).
 *
 * A deletion link is emailed only for a store that knows the address. A deletion that could not finish had already taken
 * the person's row on the list and the store in their library, so once the link's hour ran out they asked again, no link
 * came, and what was left stayed for good. Now the link goes on working for 30 days from its last press, and the store
 * knows an address by the fingerprint that it keeps of one it deleted.
 *
 * On the in-memory Redis, with the real form, link and deletion; one Redis request of the deletion fails.
 */
import { claimHandle, ensureListId, ensureStatsId, ensureStoreId, setJoin, setStripeAccount, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { askToJoin, confirmJoin } from "@/lib/store-join";
import { rememberBuyers, storesKnownFor } from "@/lib/buyer-library";
import { importContacts, leadsKey } from "@/lib/contacts";
import { fileContact } from "@/lib/inbox";
import { confirmErasure, requestErasureLink } from "@/lib/erasure-request";
import { erasePerson } from "@/lib/person-erasure";
import { ERASE_UNFINISHED_DAYS } from "@/lib/erasure-rules";
import { suppressedKey } from "@/lib/suppression";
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
/** The command whose answer comes back as another one, a text if none is said, while it is set. */
let bends: Which | null = null;
let bentTo: unknown = "1";
const answer = redis.pipeline.bind(redis);
redis.pipeline = async (commands: (string | number)[][]) => {
  if (fails && commands.some(fails)) throw new Error("synthetic Redis timeout");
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

  const HOUR = 3_600_000, DAY = 24 * HOUR;
  const wrote = async (email: string) => is(`${email} wrote to the store`, [await fileContact({ store, email, name: "A person", text: "Where is my order?" }), (await inbox(email)) > 0], [true, true]);
  /** One press that leaves the inbox behind. */
  const stops = async (token: string, email: string) => {
    fails = inboxDelete;
    is(`${email}: the deletion is not finished`, [Boolean(token), (await confirmErasure(token)).state, (await inbox(email)) > 0], [true, "more", true]);
    fails = null;
    is(`${email}: neither the list nor the library knows them any more`, [await onList(store, email), await inLibrary(store, email)], [false, false]);
  };

  part("On the list: the link's hour is over, and they ask the store again");
  const dana = "dana@example.com";
  await joinList(store, dana);
  await wrote(dana);
  await stops(await ask(dana, HANDLE), dana);
  advance(HOUR + 1_000);
  const second = await ask(dana, HANDLE);
  is("a new link is emailed, and finishes it", [Boolean(second), (await confirmErasure(second)).state, await inbox(dana)], [true, "done", 0]);

  part("The link that was pressed goes on working, for one store and for every store");
  for (const [email, from] of [["bea@example.com", undefined], ["cleo@example.com", HANDLE]] as const) {
    await rememberBuyers(store.sid as string, [email]);
    await wrote(email);
    const token = await ask(email, from);
    await stops(token, email);
    advance(ERASE_UNFINISHED_DAYS * DAY - HOUR);
    await stops(token, email);
    advance(ERASE_UNFINISHED_DAYS * DAY - HOUR);
    is(`${email}: each press gives it its days again, and one finishes it`, [(await confirmErasure(token)).state, await inbox(email)], ["done", 0]);
    is(`${email}: then it is gone`, (await confirmErasure(token)).state, "gone");
  }
  const finn = "finn@example.com";
  await joinList(store, finn);
  const unpressed = await ask(finn, HANDLE);
  advance(HOUR + 1_000);
  is("control: one never pressed works for its hour only", (await confirmErasure(unpressed)).state, "gone");
  const late = await ask(finn, HANDLE);
  await wrote(finn);
  await stops(late, finn);
  advance(ERASE_UNFINISHED_DAYS * DAY + 1_000);
  is("and one that did not finish, for its days", (await confirmErasure(late)).state, "gone");

  part("Put on the list by the creator, who then deletes them: they can still ask");
  const eve = "eve@example.com";
  await importContacts(store.listId as string, [eve], store);
  await wrote(eve);
  fails = inboxDelete;
  is("the team's deletion is not finished", (await erasePerson(store, eve, { kind: "team", who: owner, role: "owner" })).ok, false);
  fails = null;
  const theirs = await ask(eve, HANDLE);
  is("their own link finishes it", [Boolean(theirs), (await confirmErasure(theirs)).state, await inbox(eve)], [true, "done", 0]);

  part("Who is emailed");
  is("somebody the store never knew: nobody", await ask("stranger@example.com", HANDLE), "");
  const after = await ask(eve, HANDLE);
  is("somebody it deleted who asks again: a link, which finds nothing more", [Boolean(after), (await confirmErasure(after)).state], [true, "done"]);
  const gail = "gail@example.com";
  await joinList(store, gail);
  for (const [what, key] of [["list", leadsKey(store.listId as string)], ["fingerprints", suppressedKey(store.listId as string)]] as const) {
    for (const odd of [null, "1", 2]) {
      bends = (command) => command[0] === "HEXISTS" && command[1] === key;
      bentTo = odd;
      let logged = 0;
      console.error = () => void (logged += 1);
      is(`the answer about its ${what} does not read (${JSON.stringify(odd)}): no email on a guess, and it is logged`, [await ask(`gail${what}${String(odd)}@example.com`, HANDLE), logged], ["", 1]);
      console.error = () => {};
      bends = null;
    }
  }
  is("control: on the list, a link", Boolean(await ask(gail, HANDLE)), true);
  const hugo = "hugo@example.com";
  await importContacts(store.listId as string, [hugo], store);
  is("control: on the list only, put there by the creator, a link", [await inLibrary(store, hugo), Boolean(await ask(hugo, HANDLE))], [false, true]);

  console.error = quiet;
  done();
}

void main().catch((error) => { console.log(error); process.exit(1); });
