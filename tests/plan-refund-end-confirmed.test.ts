/**
 * A refunded plan is taken as ended only once Stripe confirms every invoice of it that could still be paid void (#4689,
 * Codex X8). endPlanNow dropped the answers, so an invoice still open, or another invoice's void, let the plan be
 * written down as ended while the one it should have voided stayed payable. It also deleted drafts, which Stripe does
 * only for one-off invoices (a plan's must be finalized and voided), so a plan with one never ended; and never looked
 * at one marked uncollectible, which can still be paid. Synthetic provider and Redis.
 */
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { endPlanNow } from "@/lib/plan-refund-flow";
import { PAYABLE_STATUSES, voidPlanInvoice } from "@/lib/plan-invoice-void";
import type { Store } from "@/lib/store";

const SUB = "sub_M0EndPlan00001";
const IDS = { open: "in_M0Open000001", uncollectible: "in_M0Lost000001", draft: "in_M0Draft00001" };
const OTHER = "in_M0Other00001";
/** What Stripe holds, and what it answers instead when a case says so. */
let held: Record<string, string> = {};
let instead: Record<string, unknown> = {};
const calls: string[] = [];
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const method = init?.method ?? "GET";
  if (url.pathname === `/v1/subscriptions/${SUB}`) return json({ id: SUB, object: "subscription", status: "canceled" });
  if (url.pathname === "/v1/invoices" && method === "GET") {
    const status = url.searchParams.get("status");
    return json({ object: "list", data: Object.entries(held).filter(([, now]) => now === status).map(([id]) => ({ id, object: "invoice", status })), has_more: false });
  }
  const [, id, act] = /^\/v1\/invoices\/(in_\w+)(?:\/(void|finalize))?$/.exec(url.pathname) ?? [];
  if (id && method === "DELETE") return json({ error: { message: "You can only delete draft invoices that are not for a subscription." } }, 400);
  if (id && method === "POST" && act) {
    const auto = new URLSearchParams(String(init?.body ?? "")).get("auto_advance");
    calls.push(`${act} ${id}${auto === null ? "" : ` auto_advance=${auto}`}`);
    if (`${act} ${id}` in instead) return json(instead[`${act} ${id}`]);
    // Only a draft is finalized, and only a finalized invoice is voided.
    if ((act === "finalize") !== (held[id] === "draft")) return json({ error: { message: "synthetic: not in that status" } }, 400);
    held[id] = act === "void" ? "void" : "open";
    return json({ id, object: "invoice", status: held[id], amount_paid: 0 });
  }
  return json({ error: { message: `no stand-in for ${method} ${url.pathname}` } }, 404);
}) as typeof fetch;

async function main(): Promise<void> {
  redis.clear();
  console.error = () => {};
  process.env.STRIPE_SECRET_KEY = "sk_test_a_stand_in_key_for_tests_only";
  const store = { sid: "m0-endplan-store", email: "owner@example.com", extra: false, subscriptionId: "sub_Another0000001", subscriptionActive: false, assistantPlan: null } as unknown as Store;
  const whole = () => { held = { [IDS.open]: "open", [IDS.uncollectible]: "uncollectible", [IDS.draft]: "draft" }; instead = {}; calls.length = 0; };
  part("Every invoice of the plan that could still be paid is voided");
  whole();
  is("ended", await endPlanNow(store, SUB), true);
  is("nothing of it is left payable", Object.values(held), ["void", "void", "void"]);
  is("and nothing is collected on the way", calls, [`void ${IDS.open}`, `void ${IDS.uncollectible}`, `finalize ${IDS.draft} auto_advance=false`, `void ${IDS.draft}`]);
  part("An answer that does not confirm the invoice asked about");
  const cases: [string, string, unknown][] = [
    ["the open one still open", `void ${IDS.open}`, { id: IDS.open, object: "invoice", status: "open" }],
    ["another invoice's void", `void ${IDS.open}`, { id: OTHER, object: "invoice", status: "void" }],
    ["the uncollectible one still so", `void ${IDS.uncollectible}`, { id: IDS.uncollectible, object: "invoice", status: "uncollectible" }],
    ["the draft still a draft", `finalize ${IDS.draft}`, { id: IDS.draft, object: "invoice", status: "draft" }],
    ["another draft finalized", `finalize ${IDS.draft}`, { id: OTHER, object: "invoice", status: "open" }],
    ["another draft paid, with nothing taken", `finalize ${IDS.draft}`, { id: OTHER, object: "invoice", status: "paid", amount_paid: 0 }],
    ["the draft paid, with money taken", `finalize ${IDS.draft}`, { id: IDS.draft, object: "invoice", status: "paid", amount_paid: 6_900 }],
    ["the draft finalized but not void", `void ${IDS.draft}`, { id: IDS.draft, object: "invoice", status: "open" }],
  ];
  for (const [what, at, answer] of cases) {
    whole();
    instead = { [at]: answer };
    is(`${what}: not taken as ended (false, left for the daily job)`, await endPlanNow(store, SUB), false);
    instead = {};
    is(`${what}: the next run ends it`, [await endPlanNow(store, SUB), Object.values(held)], [true, ["void", "void", "void"]]);
  }
  part("(control) a draft of nothing, which Stripe takes as paid at once");
  whole();
  instead = { [`finalize ${IDS.draft}`]: { id: IDS.draft, object: "invoice", status: "paid", amount_paid: 0 } };
  is("nothing to void", [await voidPlanInvoice(IDS.draft, "draft", "test", "2026-01-01"), calls], [true, [`finalize ${IDS.draft} auto_advance=false`]]);
  is("the statuses looked at", [...PAYABLE_STATUSES], ["open", "uncollectible", "draft"]);
  done();
}
main().catch((e) => { console.error(e); process.exit(1); });
