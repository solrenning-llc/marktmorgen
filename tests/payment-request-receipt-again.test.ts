/**
 * A payment request's receipt the sender refused is sent by a later run of the five-minute sweep, for a store that takes
 * payment only through requests (#4728).
 *
 * Such a store is swept only while it is on the list of stores with requests. Its one request paid, the receipt was
 * refused, and the same pass took the store off the list, since a paid request is not open: no later run looked at it
 * again. Now it leaves only once the day's checkouts were read whole and none was for a request.
 *
 * Checked against stand-ins for Stripe, the mail and Redis; nothing real is reached.
 */
import { sweepCheckouts } from "@/lib/checkout-sweep";
import { readDraft } from "@/lib/payment-request-rules";
import { createRequest, storesWithRequests } from "@/lib/payment-request-store";
import { claimHandle, ensureListId, ensureStatsId, ensureStoreId, setMailSettings, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";
import { installSesMailFixture } from "./ses-mail-fixture";

const OWNER = "request-receipt@example.com";
const BUYER = "buyer@example.com";
type Row = Record<string, unknown>;
/** The day's completed checkouts, by page, and whether Stripe answers. */
let pages: Row[][] = [[]];
let down = false;
const mail = installSesMailFixture({
  fallback: (input) => {
    const url = new URL(String(input));
    if (url.pathname !== "/v1/checkout/sessions" || url.searchParams.get("status") !== "complete") return new Response(JSON.stringify({ object: "list", data: [], has_more: false }));
    if (down) return new Response(JSON.stringify({ error: { type: "api_error", message: "synthetic outage" } }), { status: 500 });
    const after = url.searchParams.get("starting_after");
    const at = after ? pages.findIndex((page) => page.at(-1)?.id === after) + 1 : 0;
    return new Response(JSON.stringify({ object: "list", data: pages[at] ?? [], has_more: at < pages.length - 1 }));
  },
});

const quietly = async <T>(run: () => Promise<T>): Promise<T> => {
  const log = console.error;
  console.error = () => {};
  try {
    return await run();
  } finally {
    console.error = log;
  }
};
const receipts = () => mail.sent.filter((sent) => JSON.stringify(sent).includes(BUYER)).length;
const run = () => quietly(() => sweepCheckouts(Date.now() + 20_000));
const listed = async () => (await storesWithRequests()).size;

async function main(): Promise<void> {
  /** A store that sells nothing but one open request, and the paid checkout of that request. */
  const world = async (): Promise<Row> => {
    redis.clear();
    pages = [[]];
    down = false;
    mail.configure();
    mail.clearCaptured();
    mail.setSesOutcome("ok");
    await mail.setReady(true, { max24: 50_000, rate: 100 });
    process.env.STRIPE_SECRET_KEY = "sk_test_request_receipt_only_a_stand_in";
    await claimHandle(OWNER, "requestreceipt", "Harbor", "");
    await ensureStatsId(OWNER);
    await ensureListId(OWNER);
    await ensureStoreId(OWNER);
    await setStripeAccount(OWNER, "acct_1TestReqReceipt", true);
    await setSubscription(OWNER, { customerId: "cus_RequestRcpt1", subscriptionId: "sub_RequestRcpt1", active: true, tier: "pro", period: paidPeriod() });
    await setMailSettings(OWNER, { fromName: "Harbor", address: "1 Main St, Portland, OR 97201" });
    const store = (await storeForEmail(OWNER))!;
    const draft = readDraft({ name: "Ana Buyer", email: BUYER, note: "", lines: [{ text: "Coaching, October (4 sessions)", quantity: 1, amount: "480" }], dueDate: "", autoReminders: 0, consent: true }, "usd", Date.now());
    if (!draft.ok) throw new Error(JSON.stringify(draft));
    const made = await createRequest(store, draft.draft);
    if (!made.ok) throw new Error(made.message);
    return {
      id: "cs_test_requestreceipt00001", object: "checkout.session", status: "complete", payment_status: "paid", mode: "payment", amount_total: 48_000, currency: "usd",
      created: Math.floor(Date.now() / 1000) - 60, customer_details: { email: BUYER }, payment_intent: "pi_requestreceipt01", total_details: { amount_discount: 0, amount_tax: 0 },
      metadata: { kind: "request", request: made.request.id, store: "requestreceipt" },
    };
  };

  part("The receipt is refused once, the buyer gone");
  {
    const paid = await world();
    pages = [[paid]];
    mail.setSesOutcome("refused");
    const first = await run();
    is("the run says it failed, and the store stays to be swept", [first.failed, receipts() === 0, await listed()], [1, true, 1]);
    mail.setSesOutcome("ok");
    mail.clearCaptured();
    // Past the pause a refused sender is given.
    const now = Date.now;
    Date.now = () => now() + 20 * 60_000;
    try {
      const second = await run();
      is("a later run sends it", [second.confirmed, receipts()], [1, 1]);
      await run();
      is("and only once", receipts(), 1);
      pages = [[]];
      await run();
      is("the store leaves once the day holds no request's checkout", await listed(), 0);
    } finally {
      Date.now = now;
    }
  }

  part("A day not read whole takes no store off the list");
  const other = (n: number): Row => ({ id: `cs_test_othercheckout${String(n).padStart(6, "0")}`, object: "checkout.session", status: "complete", payment_status: "unpaid", created: Math.floor(Date.now() / 1000) - 90, metadata: {} });
  const closed = async () => redis.pipeline([["DEL", `nl:payreq:o:${(await storeForEmail(OWNER))!.sid}`]]);
  {
    await world();
    await closed();
    down = true;
    await run();
    is("Stripe did not answer", await listed(), 1);
    down = false;
    pages = [1, 2, 3, 4].map((n) => [other(n)]);
    await run();
    is("more pages than one run reads", await listed(), 1);
    await run();
    is("the run that reads the last of them did not read the first", await listed(), 1);
    pages = [[other(1)]];
    await run();
    is("read whole, with no request in it: the store leaves", await listed(), 0);
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
