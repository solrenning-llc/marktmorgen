/**
 * A refunded plan is taken as ended only once Stripe confirms every invoice of it that could still be paid void (#4689,
 * Codex X8). endPlanNow dropped the answers, so an invoice still open, or another invoice's void, let the plan be
 * written down as ended while the one it should have voided stayed payable. It also deleted drafts, which Stripe does
 * only for one-off invoices, so a plan with one never ended: a draft is told never to advance, which takes no credit
 * balance as finalizing it would. It never looked at one marked uncollectible, which can still be paid. One paid in
 * part, which Stripe voids for nobody, does not keep the plan from ending. Synthetic provider and Redis.
 */
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { endPlanNow } from "@/lib/plan-refund-flow";
import { PAYABLE_STATUSES } from "@/lib/plan-invoice-void";
import type { Store } from "@/lib/store";

const SUB = "sub_M0EndPlan00001";
const IDS = { open: "in_M0Open000001", uncollectible: "in_M0Lost000001", draft: "in_M0Draft00001" };
const OTHER = "in_M0Other00001";
/** What Stripe holds, and what it answers instead when a case says so. */
let held: Record<string, string> = {};
/** The drafts that still advance by themselves, and what was paid on an invoice (nothing, when not said). */
let advancing: Record<string, boolean> = {};
let paid: Record<string, number> = {};
let instead: Record<string, unknown> = {};
/** The reading after which Stripe finalizes the draft, if it still advances. */
let finalizeAfter = "";
const calls: string[] = [];
/** The key each call was sent under. */
const keys = new Map<string, string | null>();
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const method = init?.method ?? "GET";
  if (url.pathname === `/v1/subscriptions/${SUB}`) return json({ id: SUB, object: "subscription", status: "canceled" });
  if (url.pathname === "/v1/invoices" && method === "GET") {
    const status = url.searchParams.get("status");
    const all = Object.entries(held).filter(([, now]) => now === status).map(([id]) => ({ id, object: "invoice", status, amount_paid: paid[id] ?? 0, auto_advance: advancing[id] ?? false }));
    if (status === finalizeAfter && held[IDS.draft] === "draft" && advancing[IDS.draft]) held[IDS.draft] = "open";
    return json({ object: "list", data: all.slice(0, Number(url.searchParams.get("limit"))), has_more: all.length > Number(url.searchParams.get("limit")) });
  }
  const [, id, act] = /^\/v1\/invoices\/(in_\w+)(?:\/(void))?$/.exec(url.pathname) ?? [];
  if (id && method === "DELETE") return json({ error: { message: "You can only delete draft invoices that are not for a subscription." } }, 400);
  if (id && method === "POST") {
    const auto = new URLSearchParams(String(init?.body ?? "")).get("auto_advance");
    const call = `${act ?? "hold"} ${id}`;
    keys.set(call, new Headers(init?.headers).get("Idempotency-Key"));
    calls.push(`${call}${auto === null ? "" : ` auto_advance=${auto}`}`);
    if (call in instead) return json(instead[call]);
    // Only a finalized invoice with nothing paid on it is voided.
    if (act && (held[id] === "draft" || paid[id])) return json({ error: { message: "synthetic: cannot be voided" } }, 400);
    if (act) held[id] = "void";
    else advancing[id] = auto !== "false";
    return json({ id, object: "invoice", status: held[id], amount_paid: 0, auto_advance: advancing[id] ?? false });
  }
  return json({ error: { message: `no stand-in for ${method} ${url.pathname}` } }, 404);
}) as typeof fetch;

async function main(): Promise<void> {
  redis.clear();
  console.error = () => {};
  process.env.STRIPE_SECRET_KEY = "sk_test_a_stand_in_key_for_tests_only";
  const store = { sid: "m0-endplan-store", email: "owner@example.com", extra: false, subscriptionId: "sub_Another0000001", subscriptionActive: false, assistantPlan: null } as unknown as Store;
  const whole = () => { held = { [IDS.open]: "open", [IDS.uncollectible]: "uncollectible", [IDS.draft]: "draft" }; advancing = { [IDS.draft]: true }; paid = {}; instead = {}; calls.length = 0; };
  const closed = [["void", "void", "draft"], false];
  part("Every invoice of the plan that could still be paid is voided, and its draft never advances");
  whole();
  is("ended", (await endPlanNow(store, SUB)) !== null, true);
  is("nothing of it is left payable", [Object.values(held), advancing[IDS.draft]], closed);
  is("and nothing is collected on the way", calls, [`hold ${IDS.draft} auto_advance=false`, `void ${IDS.open}`, `void ${IDS.uncollectible}`]);
  is("a draft is held under a key that is not its void's, which Stripe would refuse if it is an open invoice the next day", keys.get(`hold ${IDS.draft}`) === `plan-refund-void:${IDS.draft}`, false);
  calls.length = 0;
  is("a draft that already never advances is asked nothing", [(await endPlanNow(store, SUB)) !== null, calls], [true, []]);
  part("An invoice paid in part, which Stripe voids for nobody");
  for (const id of [IDS.uncollectible, IDS.open]) {
    whole();
    paid = { [id]: 2_000 };
    is(`${id}: the plan ends, and its void is not asked for`, [(await endPlanNow(store, SUB)) !== null, calls.includes(`void ${id}`), calls.length], [true, false, 2]);
  }
  part("Eleven unpaid invoices");
  whole();
  held = Object.fromEntries(Array.from({ length: 11 }, (_, n) => [`in_M0Many${n + 10}0001`, "uncollectible"]));
  paid.in_M0Many100001 = 2_000;
  is("are all read at once: the ten with nothing paid are voided, and the plan ends", [(await endPlanNow(store, SUB)) !== null, calls.length], [true, 10]);
  delete paid.in_M0Many100001;
  part("An answer that does not confirm the invoice asked about");
  const cases: [string, string, unknown][] = [
    ["the open one still open", `void ${IDS.open}`, { id: IDS.open, object: "invoice", status: "open" }],
    ["another invoice's void", `void ${IDS.open}`, { id: OTHER, object: "invoice", status: "void" }],
    ["the uncollectible one still so", `void ${IDS.uncollectible}`, { id: IDS.uncollectible, object: "invoice", status: "uncollectible" }],
    ["the draft still advancing", `hold ${IDS.draft}`, { id: IDS.draft, object: "invoice", status: "draft", auto_advance: true }],
    ["the draft not saying whether it does", `hold ${IDS.draft}`, { id: IDS.draft, object: "invoice", status: "draft" }],
    ["another draft held", `hold ${IDS.draft}`, { id: OTHER, object: "invoice", status: "draft", auto_advance: false }],
    ["the draft finalized meanwhile", `hold ${IDS.draft}`, { id: IDS.draft, object: "invoice", status: "open", auto_advance: false }],
  ];
  for (const [what, at, answer] of cases) {
    whole();
    instead = { [at]: answer };
    is(`${what}: not taken as ended (left for the daily job)`, await endPlanNow(store, SUB), null);
    instead = {};
    is(`${what}: the next run ends it`, [(await endPlanNow(store, SUB)) !== null, [Object.values(held), advancing[IDS.draft]]], [true, closed]);
  }
  part("A draft that Stripe finalizes between two of the readings");
  for (const after of ["draft", "open", "uncollectible"]) {
    whole();
    finalizeAfter = after;
    const ended = (await endPlanNow(store, SUB)) !== null;
    finalizeAfter = "";
    is(`after the ${after} ones were read: never taken as ended with it open`, ended && held[IDS.draft] === "open", false);
    is("and the next run ends it", [(await endPlanNow(store, SUB)) !== null, Object.values(held).includes("open")], [true, false]);
  }
  is("the statuses looked at", [...PAYABLE_STATUSES], ["draft", "open", "uncollectible"]);
  done();
}
main().catch((e) => { console.error(e); process.exit(1); });
