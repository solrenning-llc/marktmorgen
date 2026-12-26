/**
 * The studio's invite page says what credit the creator has at Stripe right now. A balance in no known currency was
 * read as dollars, and a balance of another customer as this one's (#4720): $42 of credit that nobody had proven. Now
 * the amount is shown only for this customer and in a known currency; a balance that could not be read is said to be
 * so, and no longer as credit that waits for the day the plan starts. The real page is drawn here, signed in.
 * Every service and identifier is a local synthetic stand-in.
 */
import { renderToStaticMarkup } from "react-dom/server";
import InvitePage from "@/app/studio/invite/page";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { creditOnPlan, settleInvites } from "@/lib/creator-invite-credit";
import { OWED_KEY, creditKey, mineKey } from "@/lib/creator-invites";
import { claimHandle, createStore, ownerKey, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";
import { answering } from "./security/next-headers";

const OWNER = "balance@example.com";
const CUSTOMER = "cus_Balance0001";
let reply: () => Response = () => Response.json({});
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  if (url.href !== `https://api.stripe.com/v1/customers/${CUSTOMER}`) throw new Error(`unexpected synthetic request ${url.href}`);
  return reply();
}) as typeof fetch;
const customer = (extra: Record<string, unknown> = {}) => ({ id: CUSTOMER, object: "customer", balance: -4_200, currency: "eur", ...extra });

const SHOWN = "Credit on your account at Stripe right now";
const UNREAD = "We could not read the credit on your account at Stripe just now. Nothing was changed. Try again in a moment.";
const WAITS = "Your credit is kept for you and goes on your plan the day you start it.";

/** The page as the creator sees it: which of its three sentences about the balance it says, whole. */
async function page(): Promise<string[]> {
  const quiet = console.error;
  console.error = () => {};
  try {
    const session = await openSession(OWNER);
    answering(new Request("https://marktmorgen.com/studio/invite", { headers: { cookie: `${SESSION_COOKIE}=${session}` } }));
    const html = renderToStaticMarkup(await InvitePage({ searchParams: Promise.resolve({}) }));
    return [...html.matchAll(/<p[^>]*>([^<]*)<\/p>/g)].map((found) => found[1]).filter((text) => text.startsWith(SHOWN) || text === UNREAD || text === WAITS);
  } finally {
    answering(null);
    console.error = quiet;
  }
}

async function shop(paying: boolean): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "balance", "Balance House", "");
  if (paying) await setSubscription(OWNER, { customerId: CUSTOMER, subscriptionId: "sub_Balance0001", active: true, period: paidPeriod() });
  // One credit still on its way, so the page has something to say of it.
  const { sid } = (await storeForEmail(OWNER))!;
  redis.run(["SET", creditKey("in_Balance001"), JSON.stringify({ id: "in_Balance001", kind: "share", to: sid, from: "f".repeat(32), cents: 900, cur: "usd", at: 1_790_000_000, state: "owed" })]);
  redis.run(["ZADD", mineKey(sid), 1_790_000_000, "in_Balance001"]);
}

async function main(): Promise<void> {
  process.env.STRIPE_SECRET_KEY = "sk_test_invite_balance_only";
  const shown = (amount: string) => [`${SHOWN}, from invites and anything else: ${amount}. Stripe takes it off your next bills until it is used up.`];

  part("A creator with a plan");
  await shop(true);
  const store = (await storeForEmail(OWNER))!;
  for (const [label, answer, read, said] of [
    ["their own balance", customer(), { cents: 4_200, currency: "eur" }, shown("€42")],
    ["money they owe is no credit", customer({ balance: 700 }), { cents: 0, currency: "eur" }, shown("€0")],
    ["no currency yet, and nothing on it", customer({ balance: 0, currency: null }), { cents: 0, currency: "usd" }, shown("$0")],
    ["an amount in no known currency", customer({ currency: null }), null, [UNREAD]],
    ["an amount owed in no known currency", customer({ balance: 700, currency: null }), null, [UNREAD]],
    ["another customer's balance", customer({ id: "cus_Another0001" }), null, [UNREAD]],
    ["something that is not a customer", customer({ object: "invoice" }), null, [UNREAD]],
    ["a balance that is text", customer({ balance: "-4200" }), null, [UNREAD]],
    ["another customer, deleted", { id: "cus_Another0001", object: "customer", deleted: true }, null, [UNREAD]],
    ["their customer deleted at Stripe", { id: CUSTOMER, object: "customer", deleted: true }, "none", [WAITS]],
  ] as const) {
    reply = () => Response.json(answer);
    is(label, [await creditOnPlan(store), await page()], [read, said]);
  }
  reply = () => new Response("{}", { status: 500 });
  is("Stripe does not answer", await page(), [UNREAD]);
  delete process.env.STRIPE_SECRET_KEY;
  is("Stripe cannot be asked: never said to have no plan yet", [await creditOnPlan(store), await page()], [null, [UNREAD]]);
  process.env.STRIPE_SECRET_KEY = "sk_test_invite_balance_only";

  part("A creator with no plan yet");
  await shop(false);
  reply = () => {
    throw new Error("Stripe is not asked");
  };
  is("their credit waits for the day it starts", [await creditOnPlan((await storeForEmail(OWNER))!), await page()], ["none", [WAITS]]);

  part("Another store of an account whose first store pays");
  await shop(true);
  const made = await createStore(OWNER, "balancetwo", "Balance Two", "");
  if (!made.ok) throw new Error("no second store");
  const extra = made.store;
  redis.run(["SET", creditKey("in_Balance002"), JSON.stringify({ id: "in_Balance002", kind: "share", to: extra.sid, from: "e".repeat(32), cents: 900, cur: "usd", at: 1_790_000_000, state: "owed" })]);
  redis.run(["SADD", OWED_KEY, "in_Balance002"]);
  reply = () => Response.json(customer());
  is("the balance is the first store's customer's", await creditOnPlan(extra), { cents: 4_200, currency: "eur" });
  const key = await ownerKey(OWNER), record = redis.run(["GET", key]) as string;
  redis.run(["SET", key, "{"]);
  const quiet = console.error;
  console.error = () => {};
  const read = await creditOnPlan(extra).then(() => "read", (error: Error) => error.name);
  const run = await settleInvites(Date.now() + 10_000);
  console.error = quiet;
  is("the first store does not read: not known, never \"no plan yet\"", read, "UnknownReplyError");
  is("nor is the day's run complete: the credit is counted as failed, and still owed", [run.failed > 0, run.complete, redis.run(["SISMEMBER", OWED_KEY, "in_Balance002"])], [true, false, 1]);
  redis.run(["DEL", key]);
  is("no first store at all: none", await creditOnPlan(extra), "none");
  redis.run(["SET", key, record]);
  done();
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
