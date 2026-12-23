/**
 * The buyer's library and the affiliate's own page email a link to an address somebody types (#5949). Whether the
 * address is known here must not be told by the answer nor by its time: the email used to go first, so a known address
 * waited for the provider and heard "error" when it failed, and an unknown one was answered "sent" at once. Now what
 * depends on the address runs after the answer (lib/after-answer.ts), and what fails goes to the server's log.
 *
 * So the words both forms show, and the deletion form's (#5946), promise no email and say what to do when none comes.
 */
import { isValidElement, type ReactNode } from "react";
import { NextRequest } from "next/server";
import { rememberAffiliate } from "@/lib/affiliate-hub";
import { rememberBuyers } from "@/lib/buyer-library";
import { claimHandle, ensureListId, ensureStatsId, ensureStoreId, setStripeAccount, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { allowanceUsed, takeAllowance } from "@/lib/store-allowance";
import { allowanceFor } from "@/lib/store-allowance-rules";
import { POST as libraryRoute } from "@/app/api/library/route";
import { POST as affiliateRoute } from "@/app/api/affiliate/route";
import AffiliatePage from "@/app/affiliate/page";
import LibraryPage from "@/app/library/page";
import DeletePage from "@/app/privacy/delete/page";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { afterEnded } from "./erasure-timing-after-world";
import { done, is, part } from "./check";
import { COMMAND, PER_EMAIL, UNIT_COST } from "./plan-cost-registry";

const sent: { to: string; text: string }[] = [];
let fails = false;
// The email provider holds every send until the test lets it go: whether an answer waits for the email is read from
// the order of events, never from a clock.
let hold: Promise<void> = Promise.resolve();
let arrived: () => void = () => {};
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.hostname === "api.resend.com") {
    const body = JSON.parse(String(init?.body)) as { to?: unknown; text?: string };
    arrived();
    await hold;
    if (fails) return new Response(JSON.stringify({ message: "down" }), { status: 500 });
    sent.push({ to: String([body.to].flat()[0]), text: String(body.text ?? "") });
    return new Response(JSON.stringify({ id: `email_${sent.length}` }), { status: 200 });
  }
  throw new Error(`no network in this test: ${url.hostname}`);
}) as typeof fetch;

const logged: string[] = [];
const consoleError = console.error.bind(console);
console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));

async function paidStore(handle: string): Promise<Store> {
  const owner = `owner@${handle}.example`;
  await claimHandle(owner, handle, handle, "");
  await ensureStatsId(owner);
  await ensureStoreId(owner);
  await ensureListId(owner);
  await setStripeAccount(owner, `acct_1${handle.replace(/[^a-z]/g, "").padEnd(14, "x").slice(0, 14)}`, true);
  await setSubscription(owner, { customerId: `cus_${handle}`, subscriptionId: `sub_${handle}`, active: true, tier: "creator", period: paidPeriod() });
  return (await storeForEmail(owner))!;
}

type Route = (request: NextRequest) => Promise<Response>;
let ip = 0;
/** One ask, each from its own network address, so the hourly limits never decide it: everything a visitor sees of the answer. */
async function answerOf(route: Route, path: string, email: string): Promise<{ status: number; body: string; headers: string[][] }> {
  ip += 1;
  const response = await route(new NextRequest(`https://marktmorgen.com/api/${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": `198.51.100.${ip}` },
    body: new URLSearchParams({ email }),
  }));
  return { status: response.status, body: await response.text(), headers: [...response.headers].sort() };
}
async function ask(route: Route, path: string, email: string): Promise<Awaited<ReturnType<typeof answerOf>>> {
  const answer = await answerOf(route, path, email);
  await afterEnded();
  return answer;
}

/** The text of a page's chosen branch, without running its client parts. */
function textOf(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "string" || typeof node === "number") return String(node);
  return isValidElement<{ children?: ReactNode }>(node) ? textOf(node.props.children) : "";
}

const STRANGER = "nobody-anywhere@example.com";

async function form(route: Route, path: string, what: string, remember: (store: Store, email: string) => Promise<void>): Promise<void> {
  redis.clear();
  const shop = await paidStore(`${path}-shop`);
  const KNOWN = `known-by-${path}@example.com`;
  await remember(shop, KNOWN);
  const SENT = `https://marktmorgen.com/${path}?status=sent`;

  part(`${what}: the known address gets its link, and both get the same answer`);
  let from = sent.length;
  const known = await ask(route, path, KNOWN);
  is("the same response for both (status, body, headers)", known, await ask(route, path, STRANGER));
  is("and that answer is 'sent'", known.headers.find(([name]) => name === "location")?.[1], SENT);
  is("only the known address was emailed, with its link", sent.slice(from).map((m) => [m.to, new RegExp(`/${path}\\?token=[0-9a-f]{64}`).test(m.text)]), [[KNOWN, true]]);

  part(`${what}: the answer does not wait for the email`);
  from = sent.length;
  let letGo: () => void = () => {};
  hold = new Promise((resolve) => (letGo = resolve));
  const reached = new Promise<void>((resolve) => (arrived = resolve));
  let answered = false;
  const answer = answerOf(route, path, KNOWN).then(() => void (answered = true));
  // The email is at the provider, which holds it: once every callback has run, the answer has come unless it waits for it.
  await reached;
  await new Promise<void>((resolve) => setImmediate(resolve));
  is("it came while the provider held the email", [answered, sent.length - from], [true, 0]);
  letGo();
  hold = Promise.resolve();
  await answer;
  await afterEnded();
  is("which then went", sent.length - from, 1);

  part(`${what}: the email provider fails`);
  fails = true;
  let lines = logged.length;
  const down = await ask(route, path, KNOWN);
  fails = false;
  is("the known address gets the same answer as any other", down, known);
  is("and the log says it, without the address", [logged.slice(lines).some((line) => line.startsWith(`sending ${path === "library" ? "a library" : "an affiliate's page"} link failed`)), logged.slice(lines).some((line) => line.includes(KNOWN))], [true, false]);

  part(`${what}: the store has no email left`);
  const left = allowanceFor(shop, "transactional") - (await allowanceUsed(shop, "transactional"));
  is("its emails are spent", (await takeAllowance(shop, "transactional", left)).ok, true);
  for (const key of redis.keys().filter((k) => k.startsWith("nl:rl:"))) await redis.pipeline([["DEL", key]]);
  from = sent.length;
  lines = logged.length;
  is("the known address gets the same answer as any other", await ask(route, path, KNOWN), known);
  is("nothing was sent, and the log says it", [sent.length - from, logged.slice(lines).some((line) => line.includes("link failed"))], [0, true]);
}

async function main(): Promise<void> {
  process.env.NIMBUS_DATA_KEY ??= "tests-only-not-a-real-deployment-secret";
  process.env.RESEND_API_KEY = "re_test_erasure_scope_all_only_a_stand_in";

  await form(libraryRoute, "library", "The buyer's library", (store, email) => rememberBuyers(store.sid, [email]));
  await form(affiliateRoute, "affiliate", "The affiliate's page", (store, email) => rememberAffiliate(store.sid, email));

  part("The affiliate's page: one of its stores is gone");
  redis.clear();
  const open = await paidStore("still-open");
  // Read first in the list, whichever order the list gives: a store on each side of the open one.
  for (const gone of ["0".repeat(32), "f".repeat(32)]) await rememberAffiliate(gone, "moved@example.com");
  await rememberAffiliate(open.sid, "moved@example.com");
  let from = sent.length;
  await ask(affiliateRoute, "affiliate", "moved@example.com");
  is("the link is emailed from the store still open", [sent.slice(from).map((m) => m.to), await allowanceUsed(open, "transactional")], [["moved@example.com"], 1]);
  is("and the email says no number of stores, since the page shows only the open ones", /\d+ stores?/.test(sent.at(-1)?.text ?? "1 store"), false);

  part("The affiliate's page: what an ask costs does not grow with the stores that closed");
  const asIs = redis.pipeline.bind(redis);
  /** The commands one ask sends to Redis. */
  const commandsOf = async (email: string): Promise<string[]> => {
    const seen: string[] = [];
    redis.pipeline = (async (commands: (string | number)[][]) => {
      seen.push(...commands.map(([name]) => String(name)));
      return asIs(commands);
    }) as typeof redis.pipeline;
    await ask(affiliateRoute, "affiliate", email);
    redis.pipeline = asIs as typeof redis.pipeline;
    return seen;
  };
  await rememberAffiliate(open.sid, "one-store@example.com");
  for (let n = 0; n < 99; n += 1) await rememberAffiliate(n.toString(16).padStart(32, "0"), "many-closed@example.com");
  from = logged.length;
  const closed = await commandsOf("many-closed@example.com");
  is("and with no store left open, that is no failure for the log", logged.slice(from), []);
  await rememberAffiliate(open.sid, "many-closed@example.com");
  is("99 closed stores and an open one cost what the open one costs", await commandsOf("many-closed@example.com"), await commandsOf("one-store@example.com"));
  is("99 closed ones alone send two commands after the list's, and no email", [closed.slice(closed.indexOf("SUNION")), sent.filter((m) => m.to === "many-closed@example.com").length], [["SUNION", "MGET", "EXISTS"], 1]);
  // An id left with no store's record behind it, as a closing that stopped halfway would leave it.
  for (let n = 0; n < 12; n += 1) {
    const sid = n.toString(16).padStart(32, "e");
    await redis.pipeline([["SET", `nl:store:id:${sid}`, `gone-${n}@example.com`]]);
    await rememberAffiliate(sid, "half-closed@example.com");
  }
  from = logged.length;
  const half = await commandsOf("half-closed@example.com");
  is("of 12 ids with no store behind them, two are read, nothing is sent, and the log says it",
    [half.slice(half.indexOf("MGET")), logged.slice(from).filter((line) => line.includes("none of its stores could be read")).length], [["MGET", "GET", "GET"], 1]);
  const freed = async () => {
    for (const key of redis.keys().filter((k) => k.startsWith("nl:rl:"))) await asIs([["DEL", key]]);
  };
  await rememberAffiliate((await paidStore("one-of-two")).sid, "one-of-two@example.com");
  await rememberAffiliate("e".repeat(31) + "0", "one-of-two@example.com");
  await redis.pipeline([["SET", `nl:store:id:${"e".repeat(31)}0`, "gone-two@example.com"]]);
  from = sent.length;
  for (let n = 0; n < 12; n += 1) {
    await freed();
    await commandsOf("one-of-two@example.com");
  }
  is("with one of those and an open store, every ask sends the link, wherever it starts", sent.length - from, 12);
  // The open one is noted last. Each ask starts anywhere in the 13, so 400 in a row that never reach it are not chance.
  await rememberAffiliate(open.sid, "half-closed@example.com");
  let asks = 0;
  let dearest = 0;
  for (from = sent.length; asks < 400 && sent.length === from; asks += 1) {
    await freed();
    const inner = redis.scriptCalls;
    dearest = Math.max(dearest, (await commandsOf("half-closed@example.com")).length + redis.scriptCalls - inner);
  }
  is("an open store behind 12 of those is reached by asking again", sent.slice(from).map((m) => m.to), ["half-closed@example.com"]);
  // The dearest ask that sends: the forms' limits, the list, the ids, two stores read, the link and the email's own count.
  const priced = Math.round((UNIT_COST.transactional - PER_EMAIL) / COMMAND);
  is(`an ask that sends the link is inside the commands priced with its email (${dearest} of ${priced})`, [dearest > 0, dearest <= priced], [true, true]);
  await rememberAffiliate("d".repeat(32), "other-kind@example.com");
  await redis.pipeline([["SADD", `nl:store:id:${"d".repeat(32)}`, "x"]]);
  [from, asks] = [logged.length, sent.length];
  await commandsOf("other-kind@example.com");
  is("an id whose key is of another kind is not taken for a store that closed: no email, and the log says it", [sent.length - asks, logged.slice(from).filter((line) => line.includes("the stores behind an affiliate's ids")).length], [0, 1]);
  for (const [what, reply] of [["no reply", [null]], ["a short list", [["x"]]], ["a pipeline cut short", []]] as const) {
    redis.pipeline = (async (commands: (string | number)[][]) => (commands[0]?.[0] === "MGET" ? reply : asIs(commands))) as typeof redis.pipeline;
    from = logged.length;
    const mails = sent.length;
    const answer = await ask(affiliateRoute, "affiliate", "many-closed@example.com");
    redis.pipeline = asIs as typeof redis.pipeline;
    is(`the ids answered ${what}: no email, and the log says it`, [answer.status, sent.length - mails, logged.slice(from).filter((line) => line.includes("the stores behind an affiliate's ids")).length], [303, 0, 1]);
  }

  part("The library: none of its stores can be read");
  redis.clear();
  await rememberBuyers((await paidStore("unread-shop")).sid, ["unread@example.com"]);
  const pipeline = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands.some(([name, key]) => name === "HGETALL" || name === "HGET" || (name === "GET" && !String(key).startsWith("nl:rl:")))) throw new Error("synthetic Redis error");
    return pipeline(commands);
  }) as typeof redis.pipeline;
  const lines = logged.length;
  const unread = await ask(libraryRoute, "library", "unread@example.com");
  redis.pipeline = pipeline as typeof redis.pipeline;
  is("the answer is the same as any other, and the log says why no email went", [unread, logged.slice(lines).filter((line) => line.includes("none of its stores could be read (1 not read)")).length], [await ask(libraryRoute, "library", STRANGER), 1]);

  part("The words each form shows promise no email, and say what to do when none comes");
  for (const [name, page] of [["library", LibraryPage], ["affiliate", AffiliatePage], ["deletion", DeletePage]] as const) {
    const text = textOf(await page({ searchParams: Promise.resolve({ status: "sent" }) }));
    is(name, [/look in its inbox for a link/.test(text), /If nothing comes, look in the spam folder, then ask again\./.test(text), /on its way|we (email|send|sent) /i.test(text.split("look in its inbox")[1]?.split("ask again")[0] ?? "on its way")], [true, true, false]);
  }

  done();
}

main().catch((error: unknown) => {
  consoleError(error);
  process.exit(1);
});
