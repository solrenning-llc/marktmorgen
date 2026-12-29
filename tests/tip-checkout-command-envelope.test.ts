/**
 * The commands of a tip checkout, held inside the envelope of one public request (Claude 1 coord 16c2, #5010 row 84).
 *
 * A tip checkout is the "tip" public request (tests/plan-cost-registry.ts, `tip: PUBLIC`). Its Redis work is measured
 * here on the real route, POST /api/store/tip, and must stay within the dearest public request of the model, a later
 * page (tests/traffic-cost.ts, COMMANDS.laterPage + COMMANDS.laterCount, 18), for every store that has its ids. Every command is billed as Upstash bills
 * it, by the registry's rule (tests/plan-cost-registry.ts, rule 964c): one a plain command, and an EVAL as one plus
 * the calls its script makes. Both the buyer's first checkout in the window, the worst case (its counters also get
 * their expiry), and a later one are measured. Measured on 23 November 2026: 11 and 10, the tip mark written by
 * setWhileStoreLive (Codex L-20261119-1636). (Counted as max(1, calls) before the coordinator's triple audit
 * 7091737647, which gave 10 and 9.) A store from before ids with no statistics id is given one by its first tip
 * checkout, under the store's lock: 23 commands when its lock is free and it is also the first public request of the store's
 * period, and one more for each try that finds the lock taken; once in that store's life. A store whose id key is missing gets it back from one tip: 26, counted the same way.
 * Both figures are for a store whose products are in records of their own. One that still keeps them inside its record
 * has them moved by that same tip, once: 32 and 35 with none inside, 47 and 49 with one, 104 and 106 with 20, 3 more for
 * each product. The daily job moves such stores too (lib/store.ts, moveAllStores). A store whose id key names another
 * address is refused each time, at 26, and nothing is repaired.
 *
 * Synthetic store, Redis stand-in and Stripe stub only; nothing real is called.
 */
import { NextRequest } from "next/server";
import { claimHandle, ensureStatsId, ensureStoreId, ownerKey, setStripeAccount, setSubscription, setTips, storeForEmail, storeRef } from "@/lib/store";
import { POST } from "@/app/api/store/tip/route";
import { BILLING_COUNTRY_FIELD } from "@/lib/eu-vat-evidence";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
import { COMMANDS } from "./traffic-cost";
import { done, is, part } from "./check";

process.env.STRIPE_SECRET_KEY = "sk_test_tip_envelope_only";
const OPENED = `cs_test_${"v".repeat(24)}`;
const ENVELOPE = COMMANDS.laterPage + COMMANDS.laterCount;
/** What giving a store its statistics id adds, once: its lock, its record read and written, and the id's own writes. */
const GIVES_ID = 12;
/** What writing a store's missing id key back adds, once: its lock, its record and erasing mark read, the key, and the tip's mark again. */
const KEY_BACK = 15;
/** What moving the products kept inside the store's record to records of their own adds to either, once: 9 with none inside, or 20 and 3 a product. */
const MOVED = (products: number) => (products ? 20 + 3 * products : 9);

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const path = url.pathname.replace(/^\/v1/, "");
  if (path === "/checkout/sessions" && (init?.method ?? "GET") === "POST") {
    return new Response(JSON.stringify({ id: OPENED, url: "https://checkout.stripe.com/c/pay/test" }), { status: 200 });
  }
  return new Response(JSON.stringify({ object: "list", data: [], has_more: false }), { status: 200 });
}) as typeof fetch;

/** The registry's rule (964c): a plain command is one; an EVAL is one plus the calls its script makes. */
const billed = (command: (string | number)[]): number =>
  command[0] === "EVAL" ? 1 + (String(command[1]).match(/redis\.call\(/g) ?? []).length : 1;

let sent = 0;
/** Tries at the store's lock still to find it taken by another save. */
let taken = 0;
const pipeline = redis.pipeline.bind(redis);
redis.pipeline = (async (commands: (string | number)[][]) => {
  for (const command of commands) sent += billed(command);
  if (taken > 0 && commands.length === 1 && commands[0][0] === "SET" && String(commands[0][1]).startsWith("nl:store:lock:")) {
    taken -= 1;
    return [null];
  }
  return pipeline(commands);
}) as typeof redis.pipeline;

async function checkout(): Promise<{ status: number; location: string | null; commands: number }> {
  const form = new FormData();
  form.set("handle", "tipenvelope");
  form.set("amount", "other");
  form.set("other", "5");
  form.set(BILLING_COUNTRY_FIELD, "US");
  sent = 0;
  const response = await POST(new NextRequest("https://marktmorgen.com/api/store/tip", {
    method: "POST",
    body: form,
    headers: { host: "marktmorgen.com", origin: "https://marktmorgen.com", "x-forwarded-for": "203.0.113.9", "x-vercel-ip-country": "US" },
  }));
  return { status: response.status, location: response.headers.get("location"), commands: sent };
}

async function main() {
  const OWNER = "tip-envelope@example.com";
  await claimHandle(OWNER, "tipenvelope", "Tip Envelope", "Pots.");
  await ensureStatsId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_tipenvelope01", subscriptionId: "sub_tipenvelope01", active: true, tier: "creator", period: paidPeriod() });
  await setStripeAccount(OWNER, "acct_tipenvelope001", true);
  await setTips(OWNER, { on: true, heading: "", line: "", amounts: [] });
  await storeForEmail(OWNER);

  part("A buyer's first tip checkout in the window, the worst case");
  const first = await checkout();
  is("it opens Stripe's page", [first.status, first.location], [303, "https://checkout.stripe.com/c/pay/test"]);
  is(`its ${first.commands} commands stay within one public request's ${ENVELOPE}`, first.commands > 0 && first.commands <= ENVELOPE, true);

  part("A later one in the same window");
  const later = await checkout();
  is("it opens Stripe's page", [later.status, later.location], [303, "https://checkout.stripe.com/c/pay/test"]);
  is(`its ${later.commands} commands stay within one public request's ${ENVELOPE}`, later.commands > 0 && later.commands <= ENVELOPE, true);
  is("and are no more than the first's", later.commands <= first.commands, true);

  part("A store from before ids: its first tip checkout ever gives it its statistics id");
  const key = await ownerKey(storeRef((await storeForEmail(OWNER))!));
  const record = JSON.parse(String(redis.run(["GET", key]))) as Record<string, unknown>;
  delete record.sid;
  delete record.statsId;
  redis.run(["SET", key, JSON.stringify(record)]);
  // The first public request of the store's period as well, whose count gets its term: the dearest there is.
  for (const counted of redis.keys().filter((name) => name.startsWith("nl:traffic:r:"))) redis.run(["DEL", counted]);
  taken = 3;
  const old = await checkout();
  is("it opens Stripe's page", [old.status, old.location], [303, "https://checkout.stripe.com/c/pay/test"]);
  is(`its ${old.commands} commands: ${GIVES_ID} more than the first of a period, and one for each of 3 tries at a taken lock`, [old.commands > ENVELOPE, old.commands], [true, first.commands + GIVES_ID + 3]);
  const next = await checkout();
  is(`the next one's ${next.commands} are any store's`, [next.location, next.commands], ["https://checkout.stripe.com/c/pay/test", later.commands]);

  part("A live store whose id key is missing: its next tip checkout writes the key back");
  const named = (await ensureStoreId(OWNER))!;
  redis.run(["DEL", `nl:store:id:${named.sid}`]);
  for (const counted of redis.keys().filter((name) => name.startsWith("nl:traffic:r:"))) redis.run(["DEL", counted]);
  const keyless = await checkout();
  is(`its ${keyless.commands} commands, ${KEY_BACK} more than the first of a period`, [keyless.location, keyless.commands], ["https://checkout.stripe.com/c/pay/test", first.commands + KEY_BACK]);
  const after = await checkout();
  is(`the next one's ${after.commands} are any store's`, [after.location, after.commands], ["https://checkout.stripe.com/c/pay/test", later.commands]);

  part("The products still inside the store's record, as before they had records of their own: the first tip that repairs it moves them too");
  const bare = JSON.parse(String(redis.run(["GET", key]))) as Record<string, unknown>;
  for (const field of ["catalog", "items", "head"]) delete bare[field];
  const outside = redis.keys().filter((name) => name.startsWith("nl:catalog") || name.startsWith("nl:product"));
  // Giving the statistics id saves the record a second time, which reads the first page's products back: one more when there are some.
  for (const count of [0, 1, 20]) {
    for (const [what, adds] of [["with no statistics id", GIVES_ID], ["with its id key missing", KEY_BACK]] as const) {
      const products = Array.from({ length: count }, (_, i) => ({ id: `prodx${String(i).padStart(7, "0")}`, title: `Pot ${i}`, priceCents: 500, createdAt: "2026-01-01T00:00:00.000Z" }));
      const inside: Record<string, unknown> = { ...bare, products };
      if (adds === GIVES_ID) { delete inside.sid; delete inside.statsId; }
      for (const name of redis.keys().filter((k) => !outside.includes(k) && (k.startsWith("nl:catalog") || k.startsWith("nl:product")))) redis.run(["DEL", name]);
      redis.run(["SET", key, JSON.stringify(inside)]);
      if (adds === KEY_BACK) redis.run(["DEL", `nl:store:id:${named.sid}`]);
      for (const counted of redis.keys().filter((name) => name.startsWith("nl:traffic:r:"))) redis.run(["DEL", counted]);
      is(`${count} inside, ${what}: read as inside the record`, (await storeForEmail(OWNER))?.catalog.inline?.length, count);
      const moved = await checkout();
      is(`its ${moved.commands} commands`, [moved.location, moved.commands], ["https://checkout.stripe.com/c/pay/test", first.commands + adds + MOVED(count) + (count && adds === GIVES_ID ? 1 : 0)]);
      const kept = (await storeForEmail(OWNER))!;
      is("every product now in a record of its own", [kept.catalog.inline?.length ?? 0, kept.catalog.items.length], [0, count]);
      const next = await checkout();
      is(`the next one's ${next.commands} are any store's`, [next.location, next.commands], ["https://checkout.stripe.com/c/pay/test", later.commands]);
    }
  }

  part("A store whose id key names another address: refused each time, and nothing is repaired");
  const last = (await ensureStoreId(OWNER))!;
  redis.run(["SET", `nl:store:id:${last.sid}`, "another@example.com"]);
  for (const time of ["the first", "the second"]) {
    for (const counted of redis.keys().filter((name) => name.startsWith("nl:traffic:r:"))) redis.run(["DEL", counted]);
    const refused = await checkout();
    is(`${time}: ${refused.commands} commands, the same as a repair`, [refused.location?.includes("tip=error"), refused.commands], [true, first.commands + KEY_BACK]);
    is("the key is left as it was", redis.run(["GET", `nl:store:id:${last.sid}`]), "another@example.com");
  }
  done();
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
