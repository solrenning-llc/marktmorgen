/**
 * #4712 (Codex X8): when Stripe said a coupon of ours was made already, it was used, and noted as ours for good, although
 * it was for another product, for another time, or did not say it was valid. Synthetic account; no real call.
 */
import { fairCoupon, memberCoupon } from "@/lib/fair-coupon";
import { introCoupon } from "@/lib/intro-coupon";
import { fairCouponId } from "@/lib/fair-price";
import { introCouponId } from "@/lib/intro-price";
import { memberCouponId } from "@/lib/member-price-rules";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.STRIPE_SECRET_KEY = "sk_test_coupon_terms_only";
let existing: Record<string, unknown> = {};
/** What stands in for Stripe's answer to a coupon's POST or GET, when a case sets one. */
let instead: Partial<Record<string, () => Response>> = {};
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const path = url.pathname.replace(/^\/v1/, "");
  const method = init?.method ?? "GET";
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const other = path.startsWith("/coupons") ? instead[method] : undefined;
  if (other) return other();
  if (path === "/coupons" && method === "POST") return answer({ error: { code: "resource_already_exists", message: "exists" } }, 400);
  if (path.startsWith("/coupons/") && method === "GET") {
    // Stripe leaves applies_to out unless it is asked for.
    if (!existing || Array.isArray(existing)) return answer(existing);
    const { applies_to: _left, ...plain } = existing;
    return answer(url.searchParams.getAll("expand[]").includes("applies_to") ? existing : plain);
  }
  return answer({ error: { message: "no stand-in" } }, 404);
}) as typeof fetch;

async function tried(run: () => Promise<string>): Promise<{ id: string | null; mark: boolean }> {
  redis.clear();
  let id: string | null = null;
  try { id = await run(); } catch { id = null; }
  return { id, mark: redis.keys().some((key) => /^nl:(fair|member|intro):c:/.test(key)) };
}
const REFUSED = { id: null, mark: false };

async function main(): Promise<void> {
  const fair = { id: fairCouponId(20), percent_off: 20, amount_off: null, currency: null, duration: "once", duration_in_months: null, valid: true, applies_to: null, max_redemptions: null, redeem_by: null };
  const once = { id: introCouponId("usd", 1000, 1), percent_off: null, amount_off: 1000, currency: "usd", duration: "once", duration_in_months: null, valid: true, applies_to: null, max_redemptions: null, redeem_by: null };
  const months = { ...once, id: introCouponId("usd", 1000, 2), duration: "repeating", duration_in_months: 2 };
  const offers: [string, Record<string, unknown>, () => Promise<string>, [string, Record<string, unknown>][]][] = [
    ["a country's price", fair, () => fairCoupon("acct_fixture", 20), [
      ["another percentage", { percent_off: 30 }],
      ["the percentage as text", { percent_off: "20" }],
      ["an amount as well", { amount_off: 500, currency: "usd" }],
      ["for good", { duration: "forever" }],
    ]],
    ["a member's price", { ...fair, id: memberCouponId(20) }, () => memberCoupon("acct_fixture", 20), [["for months", { duration: "repeating", duration_in_months: 3 }]]],
    ["a first payment's price", once, () => introCoupon("acct_fixture", "usd", 1000, 1), [
      ["another amount", { amount_off: 900 }],
      ["a percentage as well", { percent_off: 10 }],
      ["another currency", { currency: "eur" }],
      ["no currency", { currency: null }],
      ["for good", { duration: "forever" }],
    ]],
    ["a first months' price", months, () => introCoupon("acct_fixture", "usd", 1000, 2), [
      ["other months", { duration_in_months: 3 }],
      ["the first payment only", { duration: "once", duration_in_months: null }],
    ]],
  ];
  for (const [name, kept, ask, own] of offers) {
    part(name);
    existing = kept;
    is("the coupon it should be is used, and noted", await tried(ask), { id: kept.id, mark: true });
    const { applies_to: _products, ...forAll } = kept;
    existing = forAll;
    is("so it is when Stripe, asked which products it is for, names none by leaving that out", (await tried(ask)).id, kept.id);
    const { valid: _valid, ...unsaid } = kept;
    for (const [what, found] of [
      ["not valid any more", { ...kept, valid: false }],
      ["not said to be valid", unsaid],
      ["only for another product", { ...kept, applies_to: { products: ["prod_other"] } }],
      ["another coupon's", { ...kept, id: "mm_other" }],
      ["for a number of uses", { ...kept, max_redemptions: 5 }],
      ["until a day", { ...kept, redeem_by: 4_102_444_800 }],
      ...own.map(([label, change]): [string, Record<string, unknown>] => [label, { ...kept, ...change }]),
    ] as [string, Record<string, unknown>][]) {
      existing = found;
      is(`${what}: not used, not noted`, await tried(ask), REFUSED);
    }
  }
  part("noted as made before 25 December 2026, when a coupon that was not ours was noted too");
  for (const [name, kept, ask, key] of [
    ["a country's price", fair, offers[0][2], "nl:fair:c:acct_fixture:20"],
    ["a member's price", { ...fair, id: memberCouponId(20) }, offers[1][2], "nl:member:c:acct_fixture:20"],
    ["a first payment's price", once, offers[2][2], `nl:intro:c:acct_fixture:${once.id}`],
  ] as [string, Record<string, unknown>, () => Promise<string>, string][]) {
    const noted = async (found: Record<string, unknown>) => {
      existing = found;
      redis.clear();
      redis.run(["SET", key, "1"]);
      const id = await ask().catch(() => null);
      return [id, redis.run(["GET", key])];
    };
    is(`${name}: for another product, it is not used`, await noted({ ...kept, applies_to: { products: ["prod_other"] } }), [null, "1"]);
    is(`${name}: the one it should be is read once, and noted`, await noted(kept), [kept.id, "2"]);
    existing = { ...kept, valid: false };
    is(`${name}: and not read again`, await ask(), kept.id);
  }

  part("the same old note, and Stripe gives no answer about the coupon");
  const said = (status: number, code: string) => () => new Response(JSON.stringify({ error: { code, message: "synthetic" } }), { status });
  const network = () => {
    throw new TypeError("fetch failed");
  };
  const silent: [string, () => Response][] = [
    ["too many requests", said(429, "rate_limit")],
    ["an error of its own", said(500, "api_error")],
    ["a page that is not JSON", () => new Response("<html>502</html>", { status: 502 })],
    ["no network", network],
  ];
  const answered: [string, "GET" | "POST", () => Response][] = [
    ["a refusal to make it", "POST", said(403, "account_invalid")],
    ["a coupon made that is another", "POST", () => new Response(JSON.stringify({ id: "mm_other" }))],
    ["no such coupon", "GET", said(404, "resource_missing")],
    ["an empty answer", "GET", () => new Response("{}")],
  ];
  for (const [name, kept, ask, again, key] of [
    ["a country's price", fair, offers[0][2], () => fairCoupon("acct_fixture", 20, true), "nl:fair:c:acct_fixture:20"],
    ["a member's price", { ...fair, id: memberCouponId(20) }, offers[1][2], () => memberCoupon("acct_fixture", 20, true), "nl:member:c:acct_fixture:20"],
    ["a first payment's price", once, offers[2][2], () => introCoupon("acct_fixture", "usd", 1000, 1, true), `nl:intro:c:acct_fixture:${once.id}`],
  ] as [string, Record<string, unknown>, () => Promise<string>, () => Promise<string>, string][]) {
    const asked = async (note: string | null, run: () => Promise<string>) => {
      redis.clear();
      if (note) redis.run(["SET", key, note]);
      const id = await run().catch(() => null);
      return [id, redis.run(["GET", key])];
    };
    existing = kept;
    for (const method of ["POST", "GET"] as const) {
      for (const [what, reply] of silent) {
        instead = { [method]: reply };
        is(`${name}, ${method}, ${what}: used as before, and the note is left as it was`, await asked("1", ask), [kept.id, "1"]);
        is(`${name}, ${method}, ${what}: with no note it is not used`, await asked(null, ask), [null, null]);
        is(`${name}, ${method}, ${what}: nor when Stripe just said it has no such coupon`, await asked("1", again), [null, "1"]);
      }
    }
    for (const [what, method, reply] of answered) {
      instead = { [method]: reply };
      is(`${name}, ${what}: that is an answer, and it is not used`, await asked("1", ask), [null, "1"]);
    }
    instead = { GET: silent[0][1] };
    await asked("1", ask);
    instead = {};
    is(`${name}: the next checkout reads it, and notes it`, [await ask(), redis.run(["GET", key])], [kept.id, "2"]);
  }

  part("an answer that is no coupon");
  for (const answer of [[], null] as unknown[]) {
    existing = answer as Record<string, unknown>;
    is(`${JSON.stringify(answer)}: not used, not noted`, await tried(() => fairCoupon("acct_fixture", 20)), REFUSED);
  }

  part("A store deleted while Stripe was asked: the note that went with it does not come back");
  const notes: [string, (again: boolean) => Promise<string>, string][] = [
    [`nl:fair:c:acct_fixture:20`, (again) => fairCoupon("acct_fixture", 20, again), fairCouponId(20)],
    [`nl:member:c:acct_fixture:20`, (again) => memberCoupon("acct_fixture", 20, again), memberCouponId(20)],
    [`nl:intro:c:acct_fixture:${introCouponId("usd", 1000, 2)}`, (again) => introCoupon("acct_fixture", "usd", 1000, 2, again), introCouponId("usd", 1000, 2)],
  ];
  for (const [key, make, id] of notes) {
    for (const [what, note, again] of [["an older note", "1", false], ["its coupon made again", "2", true]] as const) {
      for (const gone of [true, false]) {
        redis.clear();
        redis.run(["SET", key, note]);
        instead = { POST: () => { if (gone) redis.run(["DEL", key]); return new Response(JSON.stringify({ id }), { status: 200 }); } };
        is(`${key.split(":")[1]}, ${what}, ${gone ? "the store deleted meanwhile: no note" : "control: noted as ours"}`, [await make(again), redis.run(["GET", key])], [id, gone ? null : "2"]);
      }
    }
  }
  for (const [key, make, id] of notes) {
    for (const [what, note] of [["a store deleted since, whose note did not read: no note", null], ["control: the note that did not read is written over", "1"]] as const) {
      redis.clear();
      if (note) redis.run(["SET", key, note]);
      instead = { POST: () => new Response(JSON.stringify({ id }), { status: 200 }) };
      const real = redis.pipeline;
      redis.pipeline = (async (commands: (string | number)[][]) => {
        if (commands[0]?.[0] === "GET" && commands[0][1] === key) throw new Error("synthetic Redis timeout");
        return real.call(redis, commands);
      }) as typeof redis.pipeline;
      const made = await make(false).finally(() => { redis.pipeline = real; });
      is(`${key.split(":")[1]}, ${what}`, [made, redis.run(["GET", key])], [id, note && "2"]);
    }
  }
  instead = {};
  done();
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
