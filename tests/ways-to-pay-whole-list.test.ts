/**
 * The studio's "Ways to pay" names what the store's checkouts offer. Which of the account's settings the checkouts use
 * is told only by all of them: from one page of several the default was taken for the one linked to the platform, and
 * its ways shown as the buyers' (#4714). Run by tests/run.mjs.
 */
import { readWaysToPay } from "@/lib/payment-methods";
import type { Store } from "@/lib/store";
import { done, is, part } from "./check";

process.env.STRIPE_SECRET_KEY = "sk_test_ways_whole_list";
let reply: unknown = null;
const asked: string[] = [];
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  asked.push(url.pathname + url.search);
  return new Response(JSON.stringify(reply), { status: 200 });
}) as typeof fetch;

const store = { stripeAccountId: "acct_fixture" } as unknown as Store;
const config = (id: string, more: Record<string, unknown>) => ({
  id, object: "payment_method_configuration", active: true, is_default: false, application: null, parent: null, ...more,
});
const own = config("pmc_own_default", { is_default: true, card: { available: true } });
const linked = config("pmc_linked", { is_default: true, application: "ca_fixture", card: { available: true }, link: { available: true } });
const old = config("pmc_old", { active: false, card: { available: true } });
const list = (data: unknown[], more: Record<string, unknown> = { has_more: false }) => ({ object: "list", data, ...more });
async function ways(answer: unknown): Promise<string> {
  reply = answer;
  const read = await readWaysToPay(store);
  return read.state === "ok" ? read.on.map((way) => way.type).join(" ") : read.state;
}

async function main(): Promise<void> {
  part("A whole list");
  is("the account's own settings when it has no others", await ways(list([own])), "card");
  is("the ones linked to the platform when it has them, wherever they stand", [await ways(list([own, old, linked])), await ways(list([linked, own]))], ["card link", "card link"]);
  is("a link Stripe leaves out is no link", await ways(list([{ id: "pmc_bare", active: true, is_default: true, card: { available: true } }])), "card");
  is("none at all: not known", await ways(list([])), "unknown");
  is("one request each, for as many as Stripe gives at once", [asked.length, new Set(asked).size, asked[0]?.split("?")[1]], [5, 1, "limit=100"]);

  part("Not a whole list: not known, never the default's ways");
  is("more to come", await ways(list([own], { has_more: true })), "unknown");
  is("nothing said about more", await ways(list([own], {})), "unknown");
  is("no list", [await ways({ object: "list", has_more: false }), await ways(null)], ["unknown", "unknown"]);
  is(
    "one that cannot be read: it may be the linked one",
    [
      await ways(list([own, null])),
      await ways(list([own, { ...linked, id: 7 }])),
      await ways(list([own, { ...linked, active: "true" }])),
      await ways(list([own, { ...linked, is_default: 1 }])),
      await ways(list([own, { ...linked, application: { id: "ca_fixture" } }])),
      await ways(list([own, { ...linked, application: null, parent: 5 }])),
    ],
    ["unknown", "unknown", "unknown", "unknown", "unknown", "unknown"],
  );
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
