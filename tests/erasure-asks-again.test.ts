/**
 * A deletion that stopped part way leaves the person able to ask again (#4601).
 *
 * A deletion link is emailed only for a store that knows the address: its row on the store's list, or the store in the
 * person's library. Both were deleted even when another part could not finish. Once the link's hour ran out the person
 * asked again, no link came, and what was left stayed for good. They now go last, and only when all the rest is done.
 *
 * On the in-memory Redis, with the real form, link and deletion; one Redis request of the deletion fails.
 */
import { claimHandle, ensureListId, ensureStatsId, ensureStoreId, setJoin, setStripeAccount, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { askToJoin, confirmJoin } from "@/lib/store-join";
import { rememberBuyers, storesKnownFor } from "@/lib/buyer-library";
import { leadsKey } from "@/lib/contacts";
import { fileContact } from "@/lib/inbox";
import { confirmErasure, requestErasureLink } from "@/lib/erasure-request";
import { erasePerson } from "@/lib/person-erasure";
import { paidPeriod } from "./billing-period-fixture";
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

/** The Redis request that fails, while it is set: any that holds a command it names. */
let fails: ((command: (string | number)[]) => boolean) | null = null;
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
  for (let i = 0; i < 50 && sent.length === from; i += 1) await new Promise((next) => setTimeout(next, 2));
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

  part("On the list, and the inbox could not be deleted");
  const dana = "dana@example.com";
  await joinList(store, dana);
  is("dana wrote to the store", [await fileContact({ store, email: dana, name: "Dana", text: "Where is my order?" }), (await inbox(dana)) > 0], [true, true]);
  const first = await ask(dana, HANDLE);
  fails = inboxDelete;
  is("the deletion is not finished", [Boolean(first), (await confirmErasure(first)).state, (await inbox(dana)) > 0], [true, "more", true]);
  fails = null;
  is("dana is still on the list, and in the library", [await onList(store, dana), await inLibrary(store, dana)], [true, true]);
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

  part("What else can be left");
  const cy = "cy@example.com";
  await joinList(store, cy);
  fails = (command) => command[0] === "SMEMBERS" && String(command[1]).startsWith("nl:erase:files:");
  const files = await erasePerson(store, cy, { kind: "person" });
  is("their files not read: the row and the library stay, and are said not done", [!files.ok && files.reason === "incomplete" && [files.failed, files.waiting], await onList(store, cy), await inLibrary(store, cy)], [[["lib/person-erasure.ts#files"], ["lib/contacts.ts", "lib/buyer-library.ts"]], true, true]);
  fails = (command) => command[0] === "EVAL" && command.includes(leadsKey(store.listId as string));
  const row = await erasePerson(store, cy, { kind: "person" });
  is("the row not deleted: the library stays", [!row.ok && row.reason === "incomplete" && [row.failed, row.waiting], await onList(store, cy), await inLibrary(store, cy)], [[["lib/contacts.ts"], ["lib/buyer-library.ts"]], true, true]);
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
