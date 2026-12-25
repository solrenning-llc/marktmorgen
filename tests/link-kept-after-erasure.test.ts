/**
 * A link asked for just before its person is deleted from the store is not made, and no email goes to them. The
 * links a store emails (into a course, the community, an email kept for members #4772, a returning buyer's code #4769,
 * Codex L, and to the list of what an address bought) looked the address up first, often after the page had answered, and then kept a record with the
 * address and emailed the link, also when the deletion had finished in between. The record is now kept only while the
 * address was not just deleted, in one step (lib/erasure-fence.ts, keepLink).
 *
 * The real functions, the real deletion, the stand-in Redis. Every person here is synthetic, and nothing outside is
 * reached.
 */
import { readFileSync } from "node:fs";
import { freshConfig, saveConfig } from "@/lib/community";
import { requestOrdersLink } from "@/lib/buyer-orders";
import { requestCommunityLink } from "@/lib/community-access";
import { NoDeletedList, keepLink } from "@/lib/erasure-fence";
import { requestCourseLink, sendCourseLink } from "@/lib/learn";
import { requestLetterLink } from "@/lib/letter-access";
import type { Letter } from "@/lib/letter-rules";
import { erasePerson } from "@/lib/person-erasure";
import { readProduct } from "@/lib/catalog";
import { sendReturningLink } from "@/lib/returning-code";
import { addProduct, claimHandle, ensureListId, ensureStatsId, ensureStoreId, setCommunity, setProductCourse, setStripeAccount, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { DELETION_RUN_SECONDS, suppressedKey, suppressionPrint } from "@/lib/suppression";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";

const DANA = "dana.gone@example.com";
const HAL = "hal.stays@example.com";
const ORIGIN = "https://marktmorgen.test";
type Batch = (string | number)[][];
type World = { store: Store; product: string };
const real = redis.pipeline.bind(redis);

process.env.STRIPE_SECRET_KEY = "sk_test_link_kept_after_erasure";
process.env.RESEND_API_KEY = "re_test_a_stand_in_key_for_tests_only";
let product = "";
const mails: string[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.hostname === "api.resend.com") {
    mails.push([(JSON.parse(String(init?.body)) as { to: string | string[] }).to].flat()[0]);
    return Response.json({ id: `email_${mails.length}` });
  }
  if (url.hostname !== "api.stripe.com") return Response.json({}, { status: 404 });
  const email = url.searchParams.get("customer_details[email]");
  const paid = url.pathname === "/v1/checkout/sessions" && email
    ? [{ id: "cs_test_linkKeptAfterErasure1", object: "checkout.session", mode: "payment", status: "complete", payment_status: "paid", created: Math.floor(Date.now() / 1000) - 86_400, amount_total: 4900, currency: "usd", metadata: { store: "linkschool", product }, customer_details: { email }, customer: null, payment_intent: { id: "pi_linkKept000001", object: "payment_intent", status: "succeeded", latest_charge: { id: "ch_linkKept000001", object: "charge", refunded: false, amount_refunded: 0, disputed: false } } }]
    : [];
  return Response.json({ object: "list", data: paid, has_more: false });
}) as typeof fetch;

async function world(): Promise<World> {
  redis.clear();
  mails.length = 0;
  const owner = "linkschool@example.com";
  await claimHandle(owner, "linkschool", "Link School", "");
  await ensureStatsId(owner);
  await ensureStoreId(owner);
  await ensureListId(owner);
  await setStripeAccount(owner, "acct_TestLinkKept1", true);
  await setSubscription(owner, { customerId: "cus_linkschool001", subscriptionId: "sub_linkschool001", active: true, tier: "pro", period: paidPeriod() });
  const made = await addProduct(owner, "Kiln safety", "", "49", null);
  if (!made.ok) throw new Error("no product");
  product = made.product.id;
  if (!(await setProductCourse(owner, product, { id: crypto.randomUUID().replace(/-/g, ""), lessons: 1 })).ok) throw new Error("no course");
  await setCommunity(owner, true);
  const store = (await storeForEmail(owner))!;
  await saveConfig(store.community!.id, { ...freshConfig(store.name), access: [product] });
  return { store, product };
}

const LINK = /^nl:(learn:link|cm:link|letters:link|rcode:link|orders:link):/;
const writesLink = (command: (string | number)[]) => ["SET", "EVAL"].includes(String(command[0])) && command.some((word) => LINK.test(String(word)) && !String(word).endsWith(":opens"));
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
/** Asks for a link with `during` done just before it is written, or Redis answering `reply` to that write. */
async function asked(act: () => Promise<unknown>, during: () => Promise<unknown>, reply?: unknown): Promise<{ said: unknown; links: number; mails: number }> {
  let ran = false;
  const before = mails.length;
  const links = () => redis.keys().filter((key) => LINK.test(key) && !key.endsWith(":opens")).length;
  const kept = links();
  redis.pipeline = (async (commands: Batch) => {
    if (ran || !commands.some(writesLink)) return real(commands);
    ran = true;
    await during();
    return reply === undefined ? real(commands) : [reply];
  }) as typeof redis.pipeline;
  try {
    const said = await act().catch(() => "threw");
    await settle();
    if (!ran) throw new Error("the moment never came, so nothing was tested");
    return { said, links: links() - kept, mails: mails.length - before };
  } finally {
    redis.pipeline = real as typeof redis.pipeline;
  }
}
const nothing = async () => undefined;

let n = 0;
const ip = () => `203.0.113.${(n += 1)}`;
const letterOf = (w: World): Letter => ({ id: "c".repeat(20), subject: "October", products: [w.product] }) as unknown as Letter;
const LINKS: [string, (w: World, email: string) => Promise<unknown>, unknown, unknown, unknown][] = [
  ["a course", async (w, email) => sendCourseLink(w.store, (await readProduct(w.store, w.product))!, email, ORIGIN), true, "erased", "threw"],
  ["a course, from its page", async (w, email) => requestCourseLink({ store: w.store, product: (await readProduct(w.store, w.product))!, email, ip: ip(), origin: ORIGIN }), "sent", "sent", "threw"],
  ["the community", (w, email) => requestCommunityLink({ store: w.store, email, ip: ip(), origin: ORIGIN }), "sent", "sent", "threw"],
  ["an email kept for members", (w, email) => requestLetterLink({ store: w.store, letter: letterOf(w), email, ip: ip(), origin: ORIGIN }), "sent", "sent", "sent"],
  ["the list of what they bought", (w, email) => requestOrdersLink({ store: w.store, email, ip: ip(), origin: ORIGIN }), "sent", "sent", "sent"],
  ["a returning buyer's code", (w, email) => sendReturningLink(w.store, w.product, "Kiln safety", { code: "THANKS", coupon: "cpn_LinkKept01", off: { kind: "percent", percent: 20 }, endsAt: null, createdAt: 1_790_000_000 }, email, ORIGIN), undefined, undefined, "threw"],
];

async function main(): Promise<void> {
  console.error = () => {};
  for (const [name, ask, sent, erased, unknown] of LINKS) {
    part(`A link into ${name}, asked for just before its person is deleted`);
    const w = await world();
    let whole = false;
    is("no link and no email", await asked(() => ask(w, DANA), async () => { whole = (await erasePerson(w.store, DANA, { kind: "person" })).ok; mails.length = 0; }).then((got) => ({ ...got, mails: mails.length })), { said: erased, links: 0, mails: 0 });
    is("control: the deletion completed", whole, true);
    is("control: somebody else gets theirs", await asked(() => ask(w, HAL), nothing), { said: sent, links: 1, mails: 1 });
    for (const reply of [null, 0, "1", -2]) is(`Redis answering ${JSON.stringify(reply)}: no email`, await asked(() => ask(w, HAL), nothing, reply), { said: unknown, links: 0, mails: 0 });
    redis.run(["HSET", suppressedKey(w.store.listId!), suppressionPrint(w.store.listId!, DANA), Math.floor(Date.now() / 1000) - DELETION_RUN_SECONDS - 60]);
    const grants = redis.keys().filter((key) => /^nl:(learn|cm|letters):link:/.test(key) && !key.endsWith(":opens")).map((key) => JSON.parse(String(redis.run(["GET", key]))) as { t?: number });
    if (/course|community|kept for/.test(name)) is("the link says when it was asked for", grants.length > 0 && grants.every((grant) => Math.abs(Date.now() - Number(grant.t)) < 60_000), true);
    is("control: deleted long ago and asking again, they get theirs", await asked(() => ask(w, DANA), nothing), { said: sent, links: 1, mails: 1 });
  }

  part("The time a request already ran counts");
  {
    const w = await world();
    redis.run(["HSET", suppressedKey(w.store.listId!), suppressionPrint(w.store.listId!, DANA), Math.floor(Date.now() / 1000) - DELETION_RUN_SECONDS - 30]);
    is("one that began a minute ago", await keepLink(w.store, DANA, Date.now() - 60_000, "nl:test:link", {}, 60), false);
    is("one that begins now", await keepLink(w.store, "Dana.Gone@example.com", Date.now(), "nl:test:link", { e: DANA }, 60), true);
    is("control: a store with no list to ask keeps none", await keepLink({ ...w.store, email: "nobody@example.com", sid: null, listId: null, statsId: null } as unknown as Store, DANA, Date.now(), "nl:test:other", {}, 60).then(String, (error) => String(error instanceof NoDeletedList)), "true");
  }
  for (const [file, call] of [
    ["lib/letter-access.ts", /const startedAt = Date\.now\(\);\s*afterAnswer\(\(\) => sendLetterLink\([^;]*, startedAt\)\)/],
    ["lib/buyer-orders.ts", /async function sendLink\([^)]*\): Promise<void> \{\s*const startedAt = Date\.now\(\);/],
    ["lib/returning-code.ts", /const startedAt = Date\.now\(\);\s*later\(\(\) => sendReturningLink\([^;]*, startedAt\)\)/],
    ["app/api/store/course/start/route.ts", /const since = boughtSince\(startedAt, order\.created\);[^]*sendCourseLink\([^;]*, since\)/],
  ] as const) is(`${file} says when the request began`, call.test(readFileSync(file, "utf8")), true);
  done();
}

main().catch((error) => {
  console.log(error);
  process.exit(1);
});
