/**
 * A person known to more stores than one deletion link covers is told so, and can finish on their own (#5183, Codex T's
 * T-20261119-1120). The list was cut at 60 without a word: the link covered 60 stores, the page said "Done", and the
 * 61st kept everything. The cut also hid the 61st store from a deletion asked of that store alone, and from the copy
 * of what it keeps. The real ask, page and deletion run on the memory Redis; nothing is sent.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { rememberBuyers, storesKnownFor } from "@/lib/buyer-library";
import { askErasureLink, confirmErasure, readErasureLink } from "@/lib/erasure-request";
import { makeErasureReceipt, readErasureReceipt } from "@/lib/erasure-receipt";
import { POST } from "@/app/api/privacy/erase/route";
import DeletePage from "@/app/privacy/delete/page";
import { NextRequest } from "next/server";
import { isValidElement, type ReactNode } from "react";
import { MAX_ERASE_READS, MAX_ERASE_STORES } from "@/lib/erasure-rules";
import { claimHandle, ensureListId, ensureStatsId, ensureStoreId, ownerKey, setStripeAccount, setSubscription, storeForEmail, storeRef, type Store } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";

/** One person a test: an address may ask only a few times an hour. */
let PERSON = "";
/** What was emailed to the person, in order. */
const emails: string[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.hostname === "api.resend.com") {
    const body = JSON.parse(String(init?.body ?? "{}")) as { to?: string | string[]; text?: string };
    if (String(body.to) === PERSON) emails.push(String(body.text));
    return new Response(JSON.stringify({ id: "email_1" }), { status: 200 });
  }
  if (url.hostname === "api.stripe.com") return new Response(JSON.stringify({ object: "list", data: [], has_more: false }), { status: 200 });
  throw new Error(`no network in this test: ${url.hostname}`);
}) as typeof fetch;

process.env.NIMBUS_DATA_KEY ??= "tests-only-not-a-real-deployment-secret";
process.env.RESEND_API_KEY = "re_test_a_stand_in_key_for_tests_only";

async function paidStore(n: number): Promise<Store> {
  const handle = `overflow-${n}`;
  const owner = `owner@${handle}.example`;
  await claimHandle(owner, handle, handle, "");
  await ensureStatsId(owner);
  await ensureStoreId(owner);
  await ensureListId(owner);
  await setStripeAccount(owner, `acct_1ovf${String(n).padStart(10, "0")}`, true);
  await setSubscription(owner, { customerId: `cus_Overflow${String(n).padStart(6, "0")}`, subscriptionId: `sub_Overflow${String(n).padStart(6, "0")}`, active: true, tier: "creator", period: paidPeriod() });
  return (await storeForEmail(owner))!;
}

let ip = 0;
function fresh(): void {
  redis.clear();
  emails.length = 0;
  PERSON = `person-${++ip}@example.com`;
}
/** Asks for a link and answers the email it brought: its words and its token ("" when none came). */
async function ask(handle?: string): Promise<{ text: string; token: string }> {
  const before = emails.length;
  await askErasureLink({ email: PERSON, ip: `198.51.100.${++ip}`, origin: "https://marktmorgen.com", handle });
  for (let i = 0; i < 100 && emails.length === before; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  const text = emails[before] ?? "";
  return { text, token: /token=([0-9a-f]{64})/.exec(text)?.[1] ?? "" };
}
function words(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(words).join(" ");
  if (typeof node === "string" || typeof node === "number") return String(node);
  return isValidElement<{ children?: ReactNode }>(node) ? words(node.props.children) : "";
}
const page = async (query: Record<string, string>) => words(await DeletePage({ searchParams: Promise.resolve(query) }));
/** Presses the page's button, through the route, and answers the page it leads to. */
async function press(token: string): Promise<string> {
  const form = new URLSearchParams({ action: "confirm", token });
  const answer = await POST(new NextRequest("https://marktmorgen.com/api/privacy/erase", {
    method: "POST", body: form.toString(), headers: { host: "marktmorgen.com", origin: "https://marktmorgen.com", "content-type": "application/x-www-form-urlencoded" },
  }));
  return page(Object.fromEntries(new URL(answer.headers.get("location")!).searchParams));
}
const MORE = `One link covers ${MAX_ERASE_STORES} stores at most`;

test("past what one link covers, the person is told and finishes with a second link", async () => {
  fresh();
  const stores: Store[] = [];
  for (let n = 1; n <= MAX_ERASE_STORES + 1; n += 1) stores.push(await paidStore(n));
  for (const store of stores) await rememberBuyers(store.sid, [PERSON]);
  assert.equal((await storesKnownFor(PERSON)).length, MAX_ERASE_STORES + 1, "every store that knows them is seen");

  const first = await ask();
  assert.ok(first.text.includes(MORE) && first.text.includes("ask again at https://marktmorgen.com/privacy/delete for the rest"), "the email says so");
  const link = (await readErasureLink(first.token))!;
  assert.deepEqual([link.stores.length, link.more], [MAX_ERASE_STORES, true]);
  assert.match(await page({ token: first.token }), /More stores than these know your address/);
  const after = await press(first.token);
  assert.ok(after.includes(`You were deleted from ${MAX_ERASE_STORES} stores`) && after.includes("Other stores still keep your data"), after);
  assert.ok(!after.includes("Done."), "never said to be done");

  const left = stores.filter((store) => !link.stores.some((s) => s.sid === store.sid));
  const second = await ask();
  assert.ok(second.token && !second.text.includes(MORE), "the second link covers the rest, and says nothing more is left");
  const rest = (await readErasureLink(second.token))!;
  assert.deepEqual([rest.stores.map((s) => s.sid), rest.more], [left.map((s) => s.sid), false]);
  assert.ok(!(await page({ token: second.token })).includes("More stores than these"));
  assert.match(await press(second.token), /Done\. You were deleted from 1 store\./);
  assert.deepEqual(await storesKnownFor(PERSON), []);
});

test("a store past the first 60 still knows the person when it is asked alone", async () => {
  fresh();
  const one = await paidStore(1);
  for (let n = 1; n <= MAX_ERASE_STORES * 2; n += 1) await rememberBuyers(n.toString(16).padStart(32, "0"), [PERSON]);
  await rememberBuyers(one.sid, [PERSON]);
  // Wherever the reply puts it: last.
  const original = redis.pipeline;
  redis.pipeline = (async (commands: (string | number)[][]) =>
    (await original.call(redis, commands)).map((reply: unknown, i: number) =>
      commands[i][0] === "SUNION" ? [...(reply as string[]).filter((id) => id !== one.sid), one.sid] : reply)) as typeof redis.pipeline;
  const { token } = await ask(one.handle);
  redis.pipeline = original;
  assert.deepEqual((await readErasureLink(token))?.stores.map((s) => s.sid), [one.sid]);
});

test("a link that could not finish keeps saying more stores are left", async () => {
  fresh();
  const two = [await paidStore(1), await paidStore(2)];
  for (const store of two) await rememberBuyers(store.sid, [PERSON]);
  const { token } = await ask();
  await rememberBuyers((await paidStore(3)).sid, [PERSON]);
  const key = redis.keys().find((name) => redis.run(["TYPE", name]) === "string" && String(redis.run(["GET", name])).startsWith(`{"e":"${PERSON}"`))!;
  redis.run(["SET", key, JSON.stringify({ e: PERSON, s: two.map((s) => s.sid), m: true }), "EX", 600]);
  // The first press has no time left after its start: every store stays on the link.
  assert.deepEqual(await confirmErasure(token, Date.now() - 60_000), { state: "more", deleted: [], later: two.map((s) => s.sid) });
  assert.equal((await readErasureLink(token))?.more, true);
  assert.deepEqual(await confirmErasure(token), { state: "done", deleted: two.map((s) => s.name), later: [], rest: true });
});

const closed = async (from: number, to: number) => {
  for (let n = from; n <= to; n += 1) await rememberBuyers(n.toString(16).padStart(32, "0"), [PERSON]);
};

test("closed stores take no place on a link, and are never said to keep anything", async () => {
  fresh();
  // Listed before the open ones: more closed stores than a link covers.
  await closed(1, MAX_ERASE_STORES + 1);
  const two = [await paidStore(1), await paidStore(2)];
  for (const store of two) await rememberBuyers(store.sid, [PERSON]);
  const { text, token } = await ask();
  assert.deepEqual((await readErasureLink(token))?.stores.map((s) => s.sid).sort(), two.map((s) => s.sid).sort());
  assert.ok(!text.includes(MORE), "no other store is there");
  assert.match(await press(token), /Done\. You were deleted from 2 stores\./);
});

test("an older link pressed once nothing is left says it is done", async () => {
  fresh();
  const store = await paidStore(1);
  await rememberBuyers(store.sid, [PERSON]);
  await closed(1, 2);
  const { token } = await ask();
  const key = redis.keys().find((name) => redis.run(["TYPE", name]) === "string" && String(redis.run(["GET", name])).startsWith(`{"e":"${PERSON}"`))!;
  redis.run(["SET", key, JSON.stringify({ e: PERSON, s: [store.sid], m: true }), "EX", 600]);
  assert.match(await press(token), /Done\. You were deleted from 1 store\./);
});

for (const marked of [true, false]) test(marked ? "whether another store is left did not read: it is said to be left" : "a link that covered every store reads no list again", async () => {
  fresh();
  const store = await paidStore(1);
  await rememberBuyers(store.sid, [PERSON]);
  const { token } = await ask();
  const key = redis.keys().find((name) => redis.run(["TYPE", name]) === "string" && String(redis.run(["GET", name])).startsWith(`{"e":"${PERSON}"`))!;
  redis.run(["SET", key, JSON.stringify({ e: PERSON, s: [store.sid], ...(marked ? { m: true } : {}) }), "EX", 600]);
  const original = redis.pipeline;
  redis.pipeline = (async (commands: (string | number)[][]) =>
    (await original.call(redis, commands)).map((reply: unknown, i: number) => (commands[i][0] === "SUNION" ? "unread" : reply))) as typeof redis.pipeline;
  const after = await press(token);
  redis.pipeline = original;
  assert.ok(after.includes(marked ? "Other stores still keep your data" : "Done. You were deleted from 1 store."), after);
});

test("a store whose record does not read: no link to part of the stores, and the log says it", async () => {
  fresh();
  const logged: string[] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  const [one, two] = [await paidStore(1), await paidStore(2)];
  for (const store of [one, two]) await rememberBuyers(store.sid, [PERSON]);
  redis.run(["SET", await ownerKey(storeRef(two)), "{"]);
  await askErasureLink({ email: PERSON, ip: "198.51.100.201", origin: "https://marktmorgen.com" });
  await new Promise((resolve) => setTimeout(resolve, 300));
  console.error = error;
  assert.deepEqual([emails.length, logged.some((line) => line.includes("emailing a deletion link failed"))], [0, true]);
});

test("more stores than one ask looks up, none of the first there: no email, and the log says it", async () => {
  fresh();
  const logged: string[] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  await closed(1, MAX_ERASE_READS + 1);
  await askErasureLink({ email: PERSON, ip: "198.51.100.200", origin: "https://marktmorgen.com" });
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  console.error = error;
  assert.deepEqual([emails.length, logged.some((line) => line.includes("more know it"))], [0, true]);
});

test("the receipt of a link's part is read as one, and only as signed", async () => {
  const token = "a".repeat(64);
  const receipt = makeErasureReceipt("part", MAX_ERASE_STORES, token);
  assert.deepEqual(readErasureReceipt(receipt), { state: "part", count: MAX_ERASE_STORES });
  assert.ok(!(await page({ status: "part" })).includes("You were deleted"), "nothing is said without it");
  assert.match(await page({ status: "part" }), /cannot confirm the deletion result/);
  assert.ok(!(await page({ status: "done", receipt })).includes("You were deleted"), "nor under another status");
});
