/**
 * A purchase's confirmation begins by reading whether it was sent already. Any answer that was not "nothing" was taken
 * for "already sent", so an answer that did not read ended it: a checkout waited for the next pass, and an offer taken
 * after paying, which nothing asks for again, was never confirmed (#5682).
 *
 * The real confirmations on the in-memory Redis, with a stand-in for the email provider. Synthetic.
 */
import { readListing } from "@/lib/catalog";
import { confirmOffer, confirmPurchase, confirmationKey } from "@/lib/purchase-email";
import { addProduct, claimHandle, ensureStatsId, setProductLink, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";
import { installSesMailFixture } from "./ses-mail-fixture";

const OWNER = "owner@firstread.example";
const BUYER = "buyer@firstread.example";
const mail = installSesMailFixture();
const sending = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  return url.hostname === "api.stripe.com" ? new Response(JSON.stringify({ object: "list", data: [], has_more: false })) : sending(input, init);
}) as typeof fetch;

async function main(): Promise<void> {
  redis.clear();
  process.env.STRIPE_SECRET_KEY = "sk_test_first_read_only_a_stand_in";
  mail.configure();
  await claimHandle(OWNER, "firstread", "First Read", "");
  await ensureStatsId(OWNER);
  await setStripeAccount(OWNER, "acct_1TestFirstRead1", true);
  await setSubscription(OWNER, { customerId: "cus_FirstRead001", subscriptionId: "sub_FirstRead001", active: true, period: paidPeriod() });
  const made = await addProduct(OWNER, "The Guide", "", "49", null);
  if (!made.ok) throw new Error("no product");
  await setProductLink(OWNER, made.product.id, "https://example.com/guide");
  const store = (await storeForEmail(OWNER))!;
  const product = (await readListing(store, made.product.id))!;
  const created = Math.floor(Date.now() / 1000);
  const checkout = (id: string) => confirmPurchase(store, id, {
    id, object: "checkout.session", status: "complete", payment_status: "paid", mode: "payment", currency: "usd", amount_total: 4900, created,
    customer_details: { email: BUYER }, metadata: { store: "firstread", product: made.product.id },
  } as never);
  const offer = (reference: string) => confirmOffer(store, { reference, parent: "cs_test_parent00001", product, email: BUYER, amountCents: 1900, currency: "usd" });
  const real = redis.pipeline.bind(redis);
  /** One confirmation with the first read of its mark answered with `answer`, and the claim with `claim`: what it says, its emails and the mark it leaves. */
  const reading = async (answer: unknown[], key: string, confirm: () => Promise<string>, claim?: unknown[]) => {
    const before = mail.sent.length;
    let asked = 0;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (claim && commands[0][0] === "SET" && commands[0][1] === key && commands[0].includes("NX")) return claim;
      if (commands.length !== 1 || commands[0][0] !== "GET" || commands[0][1] !== key || (asked += 1) > 1) return real(commands);
      return answer;
    }) as typeof redis.pipeline;
    const said = await confirm();
    redis.pipeline = real;
    return [said, mail.sent.length - before, redis.run(["GET", key]), asked > 0];
  };

  const odd: unknown[][] = [["QUEUED"], [""], [1], [true], [{}]];
  let n = 0;
  const next = (kind: string) => `${kind}_firstread${String((n += 1)).padStart(6, "0")}`;
  part("A checkout");
  for (const answer of odd) {
    const id = next("cs_test");
    is(`answered ${JSON.stringify(answer)}: not done, with nothing sent or marked`, await reading(answer, confirmationKey(id), () => checkout(id)), ["failed", 0, null, true]);
    is("the next pass sends it", await reading([null], confirmationKey(id), () => checkout(id)), ["sent", 1, "sent", true]);
  }

  part("An offer taken after paying");
  for (const answer of odd) {
    const id = next("pi");
    is(`answered ${JSON.stringify(answer)}: sent, as the claim says it was not`, await reading(answer, confirmationKey(id), () => offer(id)), ["sent", 1, "sent", true]);
    is("answered so again: not sent twice", await reading(answer, confirmationKey(id), () => offer(id)), ["already", 0, "sent", true]);
    is("and the claim answered so too: nothing is sent, and it stays marked as sent", await reading(answer, confirmationKey(id), () => offer(id), answer), ["failed", 0, "sent", true]);
  }

  part("The two words kept there are still enough");
  for (const word of ["sent", "sending"]) {
    const [a, b] = [next("cs_test"), next("pi")];
    is(`"${word}": a checkout`, await reading([word], confirmationKey(a), () => checkout(a)), ["already", 0, null, true]);
    is(`"${word}": an offer`, await reading([word], confirmationKey(b), () => offer(b)), ["already", 0, null, true]);
  }
  done();
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
