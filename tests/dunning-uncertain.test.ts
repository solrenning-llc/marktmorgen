/**
 * A member's failed-payment email whose send came back unknown is not sent
 * again a day or two later (lib/payment-recovery.ts, remindFailed).
 *
 * Amazon SES answering a 5xx, or its reply lost after the request, may follow
 * acceptance. sendEmail answers false for it as for a refusal, and the job let
 * its once-only mark go on any false. The email's idempotency key was kept only
 * a day (viaAmazon's once mark, EX 86400; Resend's key, 24 hours), while the
 * job runs daily (app/api/cron/plans, 09:00) and an unpaid invoice stays open
 * for weeks: the first run after it ran out sent the same "your payment didn't
 * go through" email a second time, from the store's email room. A known refusal
 * still lets the mark go, so the email is tried again on the next run rather
 * than never. The job's own mark now does all of it: no key is passed, so a
 * database that fails right before the sender is asked never reads as "it may
 * have gone".
 *
 * Synthetic only: the in-memory Redis (tests/redis-stub.ts), the synthetic SES
 * (tests/ses-mail-fixture.ts) and a Stripe stand-in; nothing leaves. The
 * in-memory Redis reads the same moved clock, so the once mark runs out after
 * 86,400 seconds as it would in Redis.
 */
import { recoverFailedPayments } from "@/lib/payment-recovery";
import { addProduct, claimHandle, ensureListId, ensureStatsId, setProductLink, setStripeAccount, setSubscription } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { installSesMailFixture } from "./ses-mail-fixture";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";

const DAY = 86_400_000;
const realNow = Date.now;
let shift = 0;
Date.now = () => realNow() + shift;

const state = { pastDue: [] as Record<string, unknown>[], active: [] as Record<string, unknown>[], busy: false };
const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const mail = installSesMailFixture({
  fallback: async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/v1/, "");
    const method = init?.method ?? "GET";
    if (path === "/subscriptions" && method === "GET") {
      return answer({ object: "list", data: url.searchParams.get("status") === "past_due" ? state.pastDue : url.searchParams.get("status") === "active" ? state.active : [], has_more: false });
    }
    if (/^\/subscriptions\/sub_\w+$/.test(path) && method === "POST") return state.busy ? answer({ error: { message: "try again" } }, 500) : answer({ id: path.split("/").pop() });
    if (path === "/invoices" && method === "GET") return answer({ object: "list", data: [], has_more: false });
    return answer({ error: { message: `no stand-in for ${method} ${path}` } }, 404);
  },
});

const ACCOUNT = "acct_1TestUnknown0001";
const run = () => recoverFailedPayments(Date.now() + 20_000);

async function main(): Promise<void> {
  process.env.STRIPE_SECRET_KEY = "sk_test_recovery_only_a_stand_in";
  process.env.RESEND_API_KEY = "re_test_recovery_only_a_stand_in";
  redis.clear();
  mail.configure();

  const OWNER = "unknown-owner@example.com";
  const made = await claimHandle(OWNER, "unknown-harbor", "Unknown Harbor", "");
  if (!made.ok) throw new Error("no store");
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setStripeAccount(OWNER, ACCOUNT, true);
  await setSubscription(OWNER, { customerId: "cus_UnkOwner0001", subscriptionId: "sub_UnkOwner0001", active: true, period: paidPeriod(Date.now(), { behind: 1, ahead: 60 }) });
  const club = await addProduct(OWNER, "The Inner Circle", "", "29", { interval: "month", trialDays: 0, payments: 0 });
  if (!club.ok) throw new Error("no product");
  await setProductLink(OWNER, club.product.id, "https://example.com/club");
  const meta = { store: "unknown-harbor", product: club.product.id };
  const failing = (n: string) => ({
    id: `sub_Unknown${n}00001`, status: "past_due", metadata: meta,
    customer: { id: `cus_Unknown${n}0001`, email: `member-${n}@example.com` },
    latest_invoice: { id: `in_Unknown${n}00001`, status: "open", amount_due: 2900, currency: "usd", hosted_invoice_url: `https://invoice.stripe.com/i/${n}`, next_payment_attempt: 0 },
  });
  const asked = (n: string) => mail.sesAttempts.filter((m) => m.to.includes(`member-${n}@example.com`)).length;

  part("SES's reply lost after the request: the member is not written to again");
  state.pastDue = [failing("aa")];
  mail.setSesOutcome(["lost"]);
  await run();
  is("SES was asked once", asked("aa"), 1);
  shift += DAY / 2;
  await run();
  is("half a day on, nothing more", asked("aa"), 1);
  // The next daily run, after a sender's key of a day would have run out.
  shift += DAY;
  await run();
  is("a day on, the same email is not sent a second time", asked("aa"), 1);
  shift += DAY;
  await run();
  is("nor the day after", asked("aa"), 1);

  part("A known refusal is still tried again on the next run, once");
  state.pastDue = [failing("bb")];
  mail.setSesOutcome(["refused"]);
  await run();
  is("SES refused it once", asked("bb"), 1);
  shift += 2 * DAY;
  await run();
  is("a later run asks again, and it goes", asked("bb"), 2);
  shift += 2 * DAY;
  await run();
  is("and never a third time", asked("bb"), 2);

  part("Stripe failing before the sender is asked: nothing was sent, and the next run sends it");
  state.pastDue = [failing("gg")];
  state.busy = true;
  is("none is counted, and SES is not asked", [(await run()).sent, asked("gg")], [0, 0]);
  state.busy = false;
  is("the next run sends it, and counts it", [(await run()).sent, asked("gg")], [1, 1]);

  part("The database failing on what is read and counted before SES is asked: SES is not asked, and the next run sends it");
  const whole = redis.pipeline;
  for (const [n, start] of [["hh", "nl:allow:email:"], ["ii", "nl:ses:state"]] as const) {
    state.pastDue = [failing(n)];
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands.some((c) => String(c[1]).startsWith(start))) throw new Error("Redis request timed out");
      return whole.call(redis, commands);
    }) as typeof redis.pipeline;
    const now = [(await run()).sent, asked(n)];
    redis.pipeline = whole;
    is(`${start}: then, and at the next run`, [now, (await run()).sent, asked(n)], [[0, 0], 1, 1]);
  }

  part("The database failing on a sender's own once mark does not stop an email nobody was asked to send");
  const pipeline = redis.pipeline;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands.some((c) => String(c[1]).startsWith("nl:ses:once:"))) throw new Error("Redis request timed out");
    return pipeline.call(redis, commands);
  }) as typeof redis.pipeline;
  state.pastDue = [failing("ee")];
  await run();
  is("the failed payment is written about", asked("ee"), 1);

  part("The notice about a card that ends before the next payment: the same");
  state.pastDue = [];
  const expiring = (n: string) => {
    const payAt = Math.floor(Date.now() / 1000) + 9 * 86_400;
    const day = new Date(payAt * 1000);
    const lastMonth = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() - 1, 1));
    return {
      id: `sub_Card${n}0000001`, status: "active", metadata: meta, cancel_at_period_end: false, cancel_at: null, pause_collection: null,
      customer: { id: `cus_Card${n}000001`, email: `member-${n}@example.com`, invoice_settings: { default_payment_method: null } },
      items: { data: [{ current_period_end: payAt }] },
      default_payment_method: { id: `pm_Card${n}0000001`, type: "card", card: { brand: "visa", last4: "4242", exp_month: lastMonth.getUTCMonth() + 1, exp_year: lastMonth.getUTCFullYear() } },
    };
  };
  state.active = [expiring("ff")];
  await run();
  is("with that mark failing, it goes too", asked("ff"), 1);
  redis.pipeline = pipeline;
  for (const [n, outcome, later] of [["cc", "lost", 1], ["dd", "refused", 2]] as const) {
    state.active = [expiring(n)];
    mail.setSesOutcome([outcome]);
    const cards = () => redis.keys().filter((key) => key.startsWith("nl:dun:count:")).reduce((sum, key) => sum + Number(redis.run(["HGET", key, "cards"]) ?? 0), 0);
    const before = cards();
    is(`${outcome}: SES was asked once, and none is counted as sent`, [(await run()).sent, asked(n), cards() - before], [0, 1, 0]);
    shift += 2 * DAY;
    const { sent } = await run();
    is(outcome === "lost" ? "two days on, it is not sent a second time" : "a known refusal goes on a later run, and is counted", [asked(n), sent, cards() - before], [later, later - 1, later - 1]);
    shift += 2 * DAY;
    await run();
    is("and nothing more after", asked(n), later);
  }

  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
