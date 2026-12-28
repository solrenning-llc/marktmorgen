/**
 * Issue #3969: Stripe may have made a discount code although its answer never arrived or could not be read. The API
 * and the studio said "could not be made, try again"; trying again then met "taken", and the checkout never showed its
 * code box. Now that is "not confirmed": the box is shown and the creator is sent to look first. "Could not be made"
 * is kept for a code Stripe refused, or was never asked for.
 *
 * The studio's half of #4076 and #4294 is here too: a make or a stop Stripe did is not answered as failed because the
 * code box could not be written, and the studio's own screen says so in words. Synthetic Stripe and Redis only.
 */
import { NextRequest } from "next/server";
import { DiscountEditor } from "@/components/discount-editor";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
import { find, mount, texts } from "./client-hooks";
import { done, is, part } from "./check";

const BASE = "http://127.0.0.1:4996";
process.env.STRIPE_SECRET_KEY = "sk_test_local_discount_unconfirmed_only";
process.env.STRIPE_CONNECT_API_BASE = BASE;
const OWNER = "unconfirmed-code@example.com";
const ACCOUNT = "acct_TestCodes01";

type Promo = { id: string; code: string; active: boolean };
const promos: Promo[] = [];
let n = 0;
type Fault = "none" | "lost" | "server-error" | "unreadable" | "refused" | "coupon-lost" | "taken" | "stop-lost";
let fault: Fault = "none";
/** What the store does, and from which of Stripe's answers on. */
let storeIs: "fine" | "down" | "unread" = "fine";
let listing: "whole" | "more" | "fails" = "whole";
let breakAt: { on: "made" | "listed"; as: "down" | "unread" } | null = null;
const row = (p: Promo) => ({ ...p, object: "promotion_code", times_redeemed: 0, max_redemptions: null, expires_at: null, promotion: { coupon: { percent_off: 20, duration: "once" } } });
const refusal = (status: number, message: string) => Response.json({ error: { type: "invalid_request_error", message } }, { status });

const stripe = (url: URL, init?: RequestInit): Response => {
  const form = new URLSearchParams(init?.body ? String(init.body) : "");
  const at = url.pathname.replace(/^\/v1/, "");
  if (init?.method === "POST" && at === "/coupons") {
    if (fault === "coupon-lost") throw new TypeError("synthetic: no answer");
    return Response.json({ id: `co_${++n}`, object: "coupon" });
  }
  if (init?.method === "POST" && at === "/promotion_codes") {
    if (fault === "refused") return refusal(400, "The coupon cannot be used here");
    if (fault === "taken") return refusal(400, "An active promotion code with this code already exists");
    const made = { id: `promo_Made${++n}`, code: form.get("code") ?? "", active: form.get("active") !== "false" };
    promos.push(made);
    if (breakAt?.on === "made") storeIs = breakAt.as;
    if (fault === "lost") throw new TypeError("synthetic: no answer");
    if (fault === "server-error") return refusal(500, "Something went wrong");
    return Response.json(fault === "unreadable" ? { object: "promotion_code" } : row(made));
  }
  if (at === "/promotion_codes") {
    storeIs = breakAt?.on === "listed" ? breakAt.as : "fine";
    if (listing === "fails") return refusal(500, "Something went wrong");
    return Response.json({ object: "list", has_more: listing === "more", data: promos.map(row) });
  }
  const one = promos.find((p) => at === `/promotion_codes/${p.id}`);
  if (one && init?.method === "POST") {
    one.active = false;
    if (fault === "stop-lost") throw new TypeError("synthetic: no answer");
  }
  return one ? Response.json(row(one)) : refusal(404, "No such promotion code");
};

let studio: ((init: RequestInit) => Promise<Response>) | null = null;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  if (input === "/api/store/discount" && studio && init) return studio(init);
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.origin !== BASE) throw new Error(`Unexpected external provider request: ${url}`);
  return stripe(url, init);
}) as typeof fetch;

const pipeline = redis.pipeline.bind(redis);
redis.pipeline = (async (batch: (string | number)[][]) => {
  // The codes waiting for their start stay readable: only the store's own record is in question.
  if (storeIs === "fine" || batch[0]?.[0] === "HGETALL") return pipeline(batch);
  if (storeIs === "down") throw new Error("synthetic: the store could not be reached");
  return batch.map(() => "{not a store record");
}) as typeof redis.pipeline;

async function main(): Promise<void> {
  const { claimHandle, ensureStatsId, ensureStoreId, setHasDiscounts, setStripeAccount, setSubscription, storeForEmail } = await import("@/lib/store");
  const { SESSION_COOKIE, openSession } = await import("@/lib/auth");
  const { POST: discountRoute } = await import("@/app/api/store/discount/route");
  const { POST: apiMake, DELETE: apiStop } = await import("@/app/api/v1/codes/route");
  const { makeKey } = await import("@/lib/api-keys");
  const { scheduleCode } = await import("@/lib/discount-schedule");
  redis.clear();
  await claimHandle(OWNER, "unconfirmed-code", "Unconfirmed Code", "Synthetic.");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await setStripeAccount(OWNER, ACCOUNT, true);
  await setSubscription(OWNER, { customerId: "cus_unconfirmed1", subscriptionId: "sub_unconfirmed1", active: true, tier: "pro", period: paidPeriod() });
  const session = await openSession(OWNER);
  const shop = (await storeForEmail(OWNER))!;
  const key = await makeKey(shop.sid, "Synthetic writer", Date.now(), true);
  if (!key.ok) throw new Error("no synthetic key");
  const box = async () => {
    storeIs = "fine";
    return (await storeForEmail(OWNER))?.hasDiscounts;
  };
  const quiet = console.error;
  console.error = () => {};

  type Told = { status: number; body: Record<string, unknown> };
  const told = async (response: Response): Promise<Told> => ({ status: response.status, body: (await response.json()) as Record<string, unknown> });
  const api = async (body: unknown) => told(await apiMake(new Request("https://marktmorgen.com/api/v1/codes", { method: "POST", headers: { Authorization: `Bearer ${key.key}`, "Content-Type": "application/json" }, body: JSON.stringify(body) })));
  studio = async (init) => {
    storeIs = "fine";
    return discountRoute(new NextRequest("https://marktmorgen.com/api/store/discount", { method: "POST", headers: { "content-type": "application/json", cookie: `${SESSION_COOKIE}=${session}` }, body: String(init.body) }));
  };
  const route = studio;
  const ask = async (body: unknown) => told(await studio!({ body: JSON.stringify(body) }));
  const add = (code: string) => ({ action: "add", code, kind: "percent", percent: "20" });
  const fresh = async () => {
    storeIs = "fine";
    breakAt = null;
    fault = "none";
    listing = "whole";
    promos.length = 0;
    await setHasDiscounts(OWNER, false);
  };

  part("Stripe did not confirm whether it made the code: never 'could not be made', and the checkout takes it");
  for (const how of ["lost", "server-error", "unreadable"] as const) {
    await fresh();
    fault = how;
    const viaApi = await api({ code: "MAYBE20", percent: 20 });
    is(`${how}, API: not confirmed, sent to look first`, [viaApi.status, viaApi.body.error, /GET \/api\/v1\/codes before you try again/.test(String(viaApi.body.message))], [502, "unconfirmed", true]);
    is(`${how}, API: the code box is shown, and nothing is said of it`, [promos.length, await box(), "checkout_box" in viaApi.body], [1, true, false]);
    await fresh();
    fault = how;
    breakAt = { on: "made", as: "down" };
    const unboxed = await api({ code: "MAYBE20", percent: 20 });
    is(`${how}, API: the code box could not be switched on either, and it says so`, [unboxed.status, unboxed.body.error, unboxed.body.checkout_box, await box()], [502, "unconfirmed", "not_confirmed", false]);
    await fresh();
    fault = how;
    const viaStudio = await ask(add("MAYBE20"));
    is(`${how}, studio: not confirmed`, [viaStudio.status, viaStudio.body.error], [502, "unconfirmed"]);
    is(`${how}, studio: the code box is shown`, [promos.length, await box()], [1, true]);
    await fresh();
    fault = how;
    const now = Math.floor(Date.now() / 1000);
    is(`${how}, scheduled: not confirmed`, await scheduleCode((await storeForEmail(OWNER))!, { code: "LATER20", off: { kind: "percent", percent: 20 }, maxRedemptions: null, minimum: null }, { start: now + 3600, end: now + 7200 }, now), { ok: false, reason: "unscheduled" });
    await fresh();
    fault = how;
    const planned = await ask({ ...add("LATER20"), action: "schedule", start: now + 3600, end: now + 7200 });
    is(`${how}, scheduled in the studio: not scheduled, and nothing is kept to start it`, [planned.status, planned.body.error, promos.map((p) => p.active), (await ask({ action: "list" })).body.schedules], [502, "unscheduled", [false], []]);
  }

  part("Controls: a code Stripe refused, or was never asked for, is said as not made and changes nothing");
  for (const [how, status, api502, studio502] of [["refused", 502, "unavailable", "stripe"], ["coupon-lost", 502, "unavailable", "stripe"], ["taken", 409, "taken", "taken"]] as const) {
    await fresh();
    fault = how;
    const viaApi = await api({ code: "NOPE20", percent: 20 });
    const viaStudio = await ask(add("NOPE20"));
    is(how, [viaApi.status, viaApi.body.error, viaStudio.status, viaStudio.body.error], [status, api502, status, studio502]);
    is(`${how}: nothing made, the code box as it was`, [promos.length, await box()], [0, false]);
    const start = Math.floor(Date.now() / 1000) + 3600;
    is(`${how}, scheduled: said as what it is`, await scheduleCode((await storeForEmail(OWNER))!, { code: "NOPE20", off: { kind: "percent", percent: 20 }, maxRedemptions: null, minimum: null }, { start, end: start + 3600 }, start - 3600), { ok: false, reason: studio502 });
  }

  part("The studio: a code Stripe made is answered as made although the code box could not be written then");
  for (const as of ["down", "unread"] as const) {
    await fresh();
    breakAt = { on: "made", as };
    const made = await ask(add("LAUNCH20"));
    is(`${as} until the codes are read: made, with the codes`, [made.status, (made.body.codes as Promo[] | undefined)?.map((c) => c.code), "box" in made.body], [200, ["LAUNCH20"], false]);
    is(`${as}: the box is written with the codes`, await box(), true);
    await fresh();
    breakAt = { on: "listed", as };
    const later = await ask({ action: "list" });
    is(`${as} with nothing to change`, [later.status, later.body.box], [200, "not_updated"]);
    promos.push({ id: "promo_Old1", code: "OLD10", active: true });
    const stopped = await ask({ action: "stop", id: "promo_Old1" });
    is(`${as} after a stop: said as off, and that the box was not updated`, [stopped.status, (stopped.body.codes as Promo[] | undefined)?.[0]?.active, stopped.body.box], [200, false, "not_updated"]);
  }

  part("The codes cannot be read back, or not all of them");
  await fresh();
  listing = "fails";
  const unlisted = await ask(add("LAUNCH20"));
  is("made, and the code box is on although no list says so", [unlisted.status, unlisted.body.done, await box()], [200, "add", true]);
  await fresh();
  await setHasDiscounts(OWNER, true);
  promos.push({ id: "promo_Old2", code: "OLD20", active: true });
  listing = "more";
  const partly = await told(await apiStop(new Request("https://marktmorgen.com/api/v1/codes?id=promo_Old2", { method: "DELETE", headers: { Authorization: `Bearer ${key.key}` } })));
  is("API: off, older codes not read: the box stays as it was, and that is said", [partly.status, partly.body.has_more, partly.body.checkout_box, await box()], [200, true, "not_confirmed", true]);

  await fresh();
  await setHasDiscounts(OWNER, true);
  promos.push({ id: "promo_Old4", code: "OLD40", active: false });
  listing = "more";
  const seen = await ask({ action: "list" });
  is("the studio: none on among those read, older ones not read: the box stays as it was", [seen.status, seen.body.complete, "box" in seen.body, await box()], [200, false, false, true]);
  await fresh();
  promos.push({ id: "promo_Old5", code: "OLD50", active: true });
  listing = "more";
  const some = await ask({ action: "list" });
  is("the studio: one on among those read is enough for the box", [some.status, some.body.complete, await box()], [200, false, true]);
  is("and nothing is said of a start that was not asked to stop", "canceled" in some.body, false);

  await fresh();
  promos.push({ id: "promo_Old6", code: "OLD60", active: true }, { id: "promo_Old7", code: "OLD70", active: true });
  listing = "more";
  await told(await apiStop(new Request("https://marktmorgen.com/api/v1/codes?id=promo_Old6", { method: "DELETE", headers: { Authorization: `Bearer ${key.key}` } })));
  is("API: one off and another on, older codes not read: the box is on for the one that is", await box(), true);

  part("Switching a code off with no answer from Stripe is said as not confirmed, never as not done");
  for (const [as, run] of [
    ["API", (id: string) => apiStop(new Request(`https://marktmorgen.com/api/v1/codes?id=${id}`, { method: "DELETE", headers: { Authorization: `Bearer ${key.key}` } })).then(told)],
    ["the studio", (id: string) => ask({ action: "stop", id })],
    ["the studio, canceling a start", (id: string) => ask({ action: "unschedule", id })],
  ] as const) {
    await fresh();
    promos.push({ id: "promo_Old8", code: "OLD80", active: true });
    fault = "stop-lost";
    const lost = await run("promo_Old8");
    is(`${as}: off at Stripe, and answered as not confirmed`, [promos[0].active, lost.status, lost.body.error], [false, 502, as === "API" ? "unconfirmed" : "stop_unconfirmed"]);
    if (as === "API") is("with what is safe to do next", String(lost.body.message).includes("did not confirm") && String(lost.body.message).includes("GET /api/v1/codes"), true);
    fault = "none";
    is(`${as}: asked again, it is done`, (await run("promo_Old8")).status, 200);
  }

  part("The studio's screen says each in words");
  await fresh();
  const screen = await mount(DiscountEditor, { selling: true });
  type Host = { type?: unknown; props?: Record<string, unknown> };
  const button = (words: RegExp) => find(screen.tree(), (h) => h.type === "button" && words.test(texts(h).join("")))[0] as Host;
  const alerts = () => find(screen.tree(), (h) => h.props?.role === "alert").map((h) => texts(h).join(""));
  const press = async (host: Host) => {
    (host.props!.onClick as () => void)();
    for (let i = 0; i < 40; i += 1) await screen.settle();
  };
  await press(button(/Load discount codes/));
  is("the codes are read, nothing to say", alerts(), []);
  breakAt = { on: "listed", as: "unread" };
  await press(button(/Refresh discount codes/));
  is("the box could not be written", alerts(), ["Your codes are saved as shown here. We could not confirm that the code box on your checkout was updated. Press “Refresh discount codes” to try again."]);
  promos.push({ id: "promo_Old3", code: "OLD30", active: true });
  breakAt = null;
  await press(button(/Refresh discount codes/));
  is("and once it is, the message goes", alerts(), []);
  breakAt = { on: "listed", as: "unread" };
  await press(button(/Switch it off/));
  is("a code switched off, the box not written", [promos[0].active, alerts().length], [false, 1]);
  breakAt = null;
  promos[0].active = true;
  await press(button(/Refresh discount codes/));
  fault = "stop-lost";
  await press(button(/Switch it off/));
  is("a code Stripe did not confirm off", alerts(), ["Stripe did not confirm that the code is off. Load your discount codes again: if it is still live, switch it off again. If it is not in the list, look for it in your Stripe dashboard."]);
  fault = "none";
  promos.length = 0;
  await press(button(/Refresh discount codes/));
  await press(button(/^Make a code$/));
  fault = "lost";
  const field = find(screen.tree(), (h) => h.type === "input" && h.props?.value === "" && h.props?.type !== "datetime-local")[0] as Host;
  (field.props!.onChange as (e: unknown) => void)({ target: { value: "MAYBE20" } });
  await screen.settle();
  const form = find(screen.tree(), (h) => h.type === "form")[0] as Host;
  (form.props!.onSubmit as (e: unknown) => void)({ preventDefault() {} });
  for (let i = 0; i < 40; i += 1) await screen.settle();
  is("a code Stripe did not confirm", [promos.map((p) => p.code), alerts()], [["MAYBE20"], ["Stripe did not confirm whether the code was made. Load your discount codes again and look for it before you try again."]]);
  studio = async () => Response.json({ ok: false, error: "unscheduled" }, { status: 502 });
  await press(button(/Refresh discount codes/));
  is("a scheduled code Stripe did not confirm: it was not scheduled, and what to do", alerts(), ["Stripe did not confirm the code, so it was not scheduled. Load your discount codes again and look for it: if it is live, switch it off. Then schedule it again."]);
  studio = route;
  fault = "none";
  await press(button(/Refresh discount codes/));
  is("looking for it finds it, with the box on", [texts(screen.tree()).includes("MAYBE20"), alerts(), await box()], [true, [], true]);
  screen.unmount();
  console.error = quiet;
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
