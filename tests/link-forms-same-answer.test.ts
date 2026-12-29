/**
 * The buyer's library emails a link to an address somebody types (#5949). Whether the address is known here must not be
 * told by the answer nor by its time: the email used to go first, so a known address waited for the provider and heard
 * "error" when it failed, and an unknown one was answered "sent" at once. Now what depends on the address runs after the
 * answer (lib/after-answer.ts), and what fails goes to the server's log.
 *
 * So the words it shows, and the deletion form's (#5946), promise no email and say what to do when none comes.
 */
import { isValidElement, type ReactNode } from "react";
import { NextRequest } from "next/server";
import { afterAnswer } from "@/lib/after-answer";
import { rememberBuyers } from "@/lib/buyer-library";
import { claimHandle, ensureListId, ensureStatsId, ensureStoreId, setStripeAccount, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { allowanceUsed, takeAllowance } from "@/lib/store-allowance";
import { allowanceFor } from "@/lib/store-allowance-rules";
import { POST as libraryRoute } from "@/app/api/library/route";
import LibraryPage from "@/app/library/page";
import DeletePage from "@/app/privacy/delete/page";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { afterEnded, holdAfter } from "./erasure-timing-after-world";
import { done, is, part } from "./check";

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

  part(`${what}: nothing is asked about the address before the answer`);
  // What after() is handed is kept back, as it is until the answer is sent, so whatever ran by then ran before it.
  // Each command is kept whole: one that begins at a limit's key may go on to another, and one that differs in its time
  // or its number alone tells the two addresses apart too.
  const before: string[][][] = [];
  const pipeline = redis.pipeline.bind(redis);
  for (const email of [KNOWN, STRANGER]) {
    const asked: string[][] = [];
    redis.pipeline = (async (commands: (string | number)[][]) => {
      asked.push(...commands.map((command) => command.map(String)));
      return pipeline(commands);
    }) as typeof redis.pipeline;
    from = sent.length;
    const release = holdAfter();
    is("the answer is the same", await answerOf(route, path, email), known);
    redis.pipeline = pipeline as typeof redis.pipeline;
    before.push(asked);
    is("and the rest was left for after it", [sent.length - from, release()], [0, 1]);
    await afterEnded();
    is("where the link goes to the known address alone", sent.length - from, email === KNOWN ? 1 : 0);
  }
  const keys = (command: string[]) => command.filter((one) => one.startsWith("nl:"));
  is("Redis was asked for the limits alone, by every key of every command",
    before.map((asked) => asked.length > 0 && asked.every((command) => keys(command).length > 0 && keys(command).every((key) => key.startsWith("nl:rl:")))), [true, true]);
  // A limit's key ends with the hash of the machine or of the address, which is all that may differ.
  const unnamed = (asked: string[][]) => asked.map((command) => command.map((one) => one.replace(/^(nl:rl:.*:)[0-9a-f]{32}$/, "$1")));
  is("and by the same commands for both, word for word", unnamed(before[1]), unnamed(before[0]));

  part(`${what}: the email provider fails`);
  fails = true;
  let lines = logged.length;
  const down = await ask(route, path, KNOWN);
  fails = false;
  is("the known address gets the same answer as any other", down, known);
  is("and the log says it, without the address", [logged.slice(lines).some((line) => line.startsWith(`sending a ${path} link failed`)), logged.slice(lines).some((line) => line.includes(KNOWN))], [true, false]);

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

  part("What the answer leaves behind: a task that throws before it answers a promise");
  const begun = logged.length;
  afterAnswer("a synthetic task", () => {
    throw new Error("synthetic, at once");
  });
  is("nothing of it gets out, and the log says it", [await afterEnded().then(() => "ended", String), logged.slice(begun).filter((line) => line.startsWith("a synthetic task failed")).length], ["ended", 1]);

  part("The words each form shows promise no email, and say what to do when none comes");
  for (const [name, page] of [["library", LibraryPage], ["deletion", DeletePage]] as const) {
    const text = textOf(await page({ searchParams: Promise.resolve({ status: "sent" }) }));
    is(name, [/look in its inbox for a link/.test(text), /If nothing comes, look in the spam folder, then ask again\./.test(text), /on its way|we (email|send|sent) /i.test(text.split("look in its inbox")[1]?.split("ask again")[0] ?? "on its way")], [true, true, false]);
  }

  done();
}

main().catch((error: unknown) => {
  consoleError(error);
  process.exit(1);
});
