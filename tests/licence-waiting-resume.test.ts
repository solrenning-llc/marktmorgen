/** U's #5490 recovery case, through the real upload route and real delivery helper. No supplier network. */
import { paidSale } from "./paid-sale-world";
import type { NextRequest } from "next/server";
import { POST } from "@/app/api/store/keys/route";
import { addProduct, claimHandle, ensureStatsId, setProductKeys, setProductLink, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { DEFAULT_KEYS } from "@/lib/key-setup";
import { readListing } from "@/lib/catalog";
import { checkKey, keyForSale } from "@/lib/licence-keys";
import { owner } from "./licence-waiting-resume-world";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const real = redis.pipeline.bind(redis);
const letters: string[] = [];
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  // The creator's Stripe account, with no refund and no lost dispute: read before anybody in line is served.
  if (new URL(String(input)).hostname === "api.stripe.com") return new Response(JSON.stringify(paidSale(new URL(String(input)).pathname) ?? { object: "list", data: [], has_more: false }), { status: 200 });
  if (new URL(String(input)).pathname !== "/emails") throw new Error("Only synthetic email requests are expected");
  letters.push(String(init?.body));
  return new Response(JSON.stringify({ id: "email_resume_fixture" }), { status: 200 });
}) as typeof fetch;

async function main() {
  process.env.RESEND_API_KEY = "re_test_only"; // Existing allowlisted synthetic account, never a supplier credential.
  process.env.STRIPE_SECRET_KEY = "sk_test_licence_sale_mark";
  redis.clear();
  await claimHandle(owner, "keysresume", "Keys Resume", "");
  await ensureStatsId(owner);
  await setSubscription(owner, { customerId: "cus_KeyResume001", subscriptionId: "sub_KeyResume001", active: true, tier: "scale", cycle: "month", period: paidPeriod() });
  await setStripeAccount(owner, "acct_1KeyResume0001", true);
  for (const [label, answer] of [["text", ["OK"]], ["odd", [["one field"]]], ["cut short", []], ["excess", [[], "extra"]], ["transport", null]] as const) {
    part(`An unread ${label} waiting list is retried with exactly the same upload`);
    const made = await addProduct(owner, `Resume ${label}`, "Synthetic app", "40", null);
    if (!made.ok) throw new Error("product fixture");
    await setProductLink(owner, made.product.id, "https://example.test/resume");
    await setProductKeys(owner, made.product.id, { ...DEFAULT_KEYS, source: "pool" });
    const store = (await storeForEmail(owner))!;
    const product = (await readListing(store, made.product.id))!;
    const buyer = `${product.id}@example.test`;
    const reference = `cs_test_${product.id}${"a".repeat(20)}`;
    is("a buyer who paid is waiting", (await keyForSale(store, product, reference, buyer))?.state, "waiting");
    const base = `nl:keys:${store.statsId}:${product.id}`;
    const key = "RESUME-AAAA-BBBB-CCCC";
    const request = () => new Request("https://example.test/api/store/keys", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "upload", id: product.id, text: key }),
    }) as NextRequest;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands.length === 1 && commands[0][0] === "HGETALL" && commands[0][1] === `${base}:waiting`) {
        if (answer === null) throw new Error("Synthetic waiting-read transport failure");
        return answer;
      }
      return real(commands);
    }) as typeof redis.pipeline;
    let first: Response;
    try { first = await POST(request()); } finally { redis.pipeline = real; }
    is("the upload asks for a retry, never final success", [first.status, await first.json()], [503, { ok: false, error: "waiting_unread", elsewhere: 0 }]);
    is("its key is kept once and the buyer still waits", await real([["LLEN", `${base}:pool`], ["HEXISTS", `${base}:waiting`, reference]]), [1, 1]);
    const again = await POST(request());
    const result = await again.json();
    is("the same key, already known, finishes the waiting sale", [again.status, result.ok, result.added, result.known, result.served, result.left], [200, true, 0, 1, 1, 0]);
    is("the wait is removed and the exact key belongs to this sale", await real([["HEXISTS", `${base}:waiting`, reference], ["HGET", `${base}:sale`, reference]]), [0, key]);
    is("the buyer's key is valid", await checkKey(store, product, key), "valid");
    const twice = await POST(request());
    const last = await twice.json();
    is("another repeat neither adds nor gives another key", [last.added, last.known, last.served, last.left], [0, 1, 0, 0]);
    is("only one delivery email is attempted for this buyer", letters.filter((letter) => (JSON.parse(letter).to as string[]).includes(buyer)).length, 1);
  }
  delete process.env.RESEND_API_KEY;
  done();
}
void main();
