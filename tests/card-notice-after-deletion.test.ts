/**
 * A member is told that their card stops working before the next payment. The daily job reads whom to tell at Stripe,
 * which still has the address of somebody the store deleted: they were sent a new link and an email (#4766).
 *
 * The real job on the in-memory Redis, with a stand-in for Stripe's list. Synthetic: no email leaves the test.
 */
import { suppressCommand, suppressedKey, suppressionPrint } from "@/lib/suppression";
import { recoverFailedPayments } from "@/lib/payment-recovery";
import { addProduct, claimHandle, ensureListId, ensureStatsId, setProductLink, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";
import { installSesMailFixture } from "./ses-mail-fixture";

const OWNER = "owner@cardgone.example";
const MEMBER = "member@cardgone.example";
const DAY = 86_400;
process.env.STRIPE_SECRET_KEY = "sk_test_card_gone_only_a_stand_in";
const mail = installSesMailFixture();
let members: Record<string, unknown>[] = [];
const sending = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.hostname !== "api.stripe.com") return sending(input, init);
  const list = url.pathname === "/v1/subscriptions" && url.searchParams.get("status") === "active" ? members : [];
  return new Response(JSON.stringify({ object: "list", data: list, has_more: false }));
}) as typeof fetch;

async function main(): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const payAt = now + 5 * DAY;
  /** One run for one member, with the store's mark of their deletion as `mark` says. How many emails and links. */
  const run = async (start: unknown, mark: string | null, answer?: unknown) => {
    redis.clear();
    mail.configure();
    mail.clearCaptured();
    await claimHandle(OWNER, "cardgone", "Card Gone", "");
    await ensureStatsId(OWNER);
    await ensureListId(OWNER);
    await setStripeAccount(OWNER, "acct_1TestCardGone01", true);
    await setSubscription(OWNER, { customerId: "cus_CardGone0001", subscriptionId: "sub_CardGone0001", active: true, period: paidPeriod() });
    const club = await addProduct(OWNER, "The Club", "", "29", { interval: "month", trialDays: 0, payments: 0 });
    if (!club.ok) throw new Error("no product");
    await setProductLink(OWNER, club.product.id, "https://example.com/club");
    const store = (await storeForEmail(OWNER))!;
    const past = new Date((now - 40 * DAY) * 1000);
    members = [{
      id: "sub_MemberGone001", object: "subscription", status: "active", start_date: start,
      metadata: { store: "cardgone", product: club.product.id },
      cancel_at_period_end: false, cancel_at: null, pause_collection: null,
      customer: { id: "cus_MemberGone001", email: MEMBER, invoice_settings: { default_payment_method: null } },
      items: { data: [{ current_period_end: payAt }] },
      default_payment_method: { id: "pm_MemberGone001", type: "card", card: { brand: "visa", last4: "4242", exp_month: past.getUTCMonth() + 1, exp_year: past.getUTCFullYear() } },
    }];
    if (mark === "now") await redis.pipeline([suppressCommand(store.listId!, MEMBER)]);
    else if (mark !== null) redis.run(["HSET", suppressedKey(store.listId!), suppressionPrint(store.listId!, MEMBER), mark]);
    const real = redis.pipeline;
    if (answer !== undefined) {
      redis.pipeline = (async (commands: (string | number)[][]) => (commands[0]?.[0] === "HGET" && commands[0][1] === suppressedKey(store.listId!) ? answer : real.call(redis, commands))) as typeof redis.pipeline;
    }
    await recoverFailedPayments(Date.now() + 20_000);
    redis.pipeline = real;
    return [mail.sent.length, (redis.run(["SCAN", 0, "MATCH", "nl:card:link:*", "COUNT", 10_000]) as [string, string[]])[1].length];
  };

  part("nobody deleted");
  is("told, with a link", await run(now - 90 * DAY, null), [1, 1]);

  part("deleted since the membership began");
  is("no email and no link", await run(now - 90 * DAY, "now"), [0, 0]);
  is("the same when Stripe does not say when it began", await run(undefined, "now"), [0, 0]);
  is("and when it began in that very second", await run(now - DAY, String(now - DAY)), [0, 0]);

  part("deleted, and a member again since");
  is("told, with a link", await run(now - 30 * DAY, String(now - 90 * DAY)), [1, 1]);

  part("whether they were deleted does not read");
  for (const mark of ["", "soon", "-5", "1e3"]) is(`a mark of ${JSON.stringify(mark)}: no email and no link`, await run(now, mark), [0, 0]);
  for (const answer of [[], [null, null], [{}], [[]], [["1000"]], [1000]]) is(`an answer of ${JSON.stringify(answer)}: no email and no link`, await run(now, null, answer), [0, 0]);
  done();
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
