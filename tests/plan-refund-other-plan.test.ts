/**
 * A plan's refund finished when the creator has started another plan since (endPlanNow, lib/plan-refund-flow.ts). The
 * Store assistant add-on goes on with the new plan, so the refund is not left waiting for it to stop (#6310); and a new
 * plan written down while the old one is being ended is never written down as ended (#6309).
 *
 * The stand-in Stripe and email service of tests/plan-refund-stripe-world.ts; nothing real is reached.
 */
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { finishPlanRefunds, refundAndEndPlan } from "@/lib/plan-refund-flow";
import { setSubscription } from "@/lib/store";
import { DAY, NOW, n, paidShop, setAssistantPlan, world } from "./plan-refund-stripe-world";

type Shop = Awaited<ReturnType<typeof paidShop>>;
const daily = () => finishPlanRefunds(Date.now() + 10_000, NOW + 60);

/** A shop with the add-on, whose plan was asked back. */
async function asked(status: string): Promise<{ shop: Shop; addOn: string; next: string; another: (trialEnds?: number) => Promise<unknown> }> {
  const shop = await paidShop();
  const [addOn, next] = [`sub_asst${n}0001`, `sub_next${n}0001`];
  const row = (id: string, metadata: Record<string, string>) => ({ id, customer: `cus_flow${n}0001`, status: "active", cancel_at: null, cancel_at_period_end: false, metadata, items: { object: "list", data: [{ quantity: 1, price: { unit_amount: 6_900, currency: "usd", recurring: { interval: "month", interval_count: 1 } } }] } });
  world.subs.set(addOn, row(addOn, { addon: "assistant", assistant_for: `flow${n}` }));
  const { email } = await shop.store();
  await setAssistantPlan(email, { subscriptionId: addOn, active: true, period: null, cancelsAtEnd: false, disputedAt: "" });
  const metadata = { store: `flow${n}` };
  const another = async (trialEnds = 0) => {
    world.subs.set(next, row(next, metadata));
    return setSubscription(email, { subscriptionId: next, active: true, tier: "pro", cycle: "month", trialEnds });
  };
  world.emails = [];
  world.refundStatus = status;
  await refundAndEndPlan(await shop.store(), NOW);
  world.refundStatus = "succeeded";
  return { shop, addOn, next, another };
}
const plan = async (shop: Shop) => { const store = await shop.store(); return [store.subscriptionId, store.subscriptionActive]; };
const told = () => world.emails.map((mail) => [mail.subject.includes("was refunded"), mail.text.includes("The plan this refund is for has ended"), mail.text.includes("Store assistant")]);

async function main(): Promise<void> {
  redis.clear();
  process.env.STRIPE_SECRET_KEY = "sk_test_a_stand_in_key_for_tests_only";
  process.env.RESEND_API_KEY = "re_a_stand_in_key_for_tests_only";

  part("Another plan started while the refund was pending, with the add-on kept");
  for (const [what, stops] of [["the add-on goes on", false], ["the creator had set the add-on to stop", true]] as const) {
    const { shop, addOn, next, another } = await asked("pending");
    is(`${what}: (control) the refund waits, and nothing was said`, [(await shop.note()) !== null, world.emails.length], [true, 0]);
    await another();
    world.subs.get(addOn)!.cancel_at_period_end = stops;
    for (const refund of shop.refunds()) refund.status = "succeeded";
    await daily();
    is(`${what}: the creator is told of the refund, and the note goes`, [told(), await shop.note()], [[[true, true, stops]], null]);
    is(`${what}: the add-on and the new plan are as they were`, [world.subs.get(addOn)!.cancel_at_period_end, await plan(shop)], [stops, [next, true]]);
    await daily();
    is(`${what}: once`, world.emails.length, 1);
  }

  part("Another plan that is still a free trial, which has no add-on");
  const trial = await asked("pending");
  await trial.another(NOW + 7 * DAY);
  for (const refund of trial.shop.refunds()) refund.status = "succeeded";
  world.postDownFor.add(trial.addOn);
  await daily();
  is("the add-on's stop was refused: nothing is said, and the note stays", [told(), (await trial.shop.note()) !== null], [[], true]);
  world.postDownFor.delete(trial.addOn);
  await daily();
  is("the add-on is set to stop, the creator is told so, and the note goes", [world.subs.get(trial.addOn)!.cancel_at_period_end, told(), await trial.shop.note()], [true, [[true, true, true]], null]);

  part("The store written down between the read of the old plan and its end");
  const pipe = redis.pipeline.bind(redis);
  /** One daily run with `instead` done just there, the first `times`: what was told, whether the note went, and the plan. */
  const between = async (instead: (one: Awaited<ReturnType<typeof asked>>, count: number) => Promise<unknown>, times = 1) => {
    const race = await asked("pending");
    for (const refund of race.shop.refunds()) refund.status = "succeeded";
    let raced = 0;
    let busy = false;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      // The store's lock, asked for once the old plan's last invoice is gone: the store was read just before.
      if (raced < times && !busy && world.calls.includes(`DELETE /invoices/in_flow${n}draft`) && commands.some((command) => command[0] === "SET" && command.includes("NX") && String(command[1]).includes("lock"))) {
        raced += 1;
        busy = true;
        await instead(race, raced);
        busy = false;
      }
      return pipe(commands);
    }) as typeof redis.pipeline;
    await daily();
    redis.pipeline = pipe as typeof redis.pipeline;
    return { race, raced, said: [told(), (await race.shop.note()) === null, await plan(race.shop)] };
  };
  const other = await between((one) => one.another());
  is("another plan: it stays, and the refund is finished", [other.raced, other.said], [1, [[[true, true, false]], true, [other.race.next, true]]]);
  const old = (one: Awaited<ReturnType<typeof asked>>) => `sub_flow${/(\d+)0001$/.exec(one.next)![1]}0001`;
  const write = async (one: Awaited<ReturnType<typeof asked>>, state: Parameters<typeof setSubscription>[1]) => setSubscription((await one.shop.store()).email, state);
  const synced = await between((one) => write(one, { active: false }));
  is("the same plan, as ended (a sync with Stripe): the refund is finished, and the add-on set to stop", [synced.raced, synced.said, world.subs.get(synced.race.addOn)!.cancel_at_period_end], [1, [[[true, false, true]], true, [old(synced.race), false]], true]);
  const cycles = ["year", "month"] as const;
  const changed = await between((one, count) => write(one, { active: true, cycle: cycles[count - 1] }));
  is("the same plan, still active: ended all the same", [changed.raced, changed.said], [1, [[[true, false, true]], true, [old(changed.race), false]]]);
  const twice = await between((one, count) => write(one, { active: true, cycle: cycles[count - 1] }), 2);
  is("that twice: left for the next run, and nothing is said", [twice.raced, twice.said], [2, [[], false, [old(twice.race), true]]]);
  await daily();
  is("the next run finishes it", [told(), await twice.race.shop.note(), await plan(twice.race.shop)], [[[true, false, true]], null, [old(twice.race), false]]);

  part("After the old plan is written down as ended");
  /** What the daily job does when `instead` comes before the store is read again. */
  const after = async (instead: (shop: Awaited<ReturnType<typeof asked>>) => Promise<unknown>, answer?: unknown) => {
    const one = await asked("pending");
    for (const refund of one.shop.refunds()) refund.status = "succeeded";
    const { sid } = await one.shop.store();
    let once = false;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (!once && commands[0][0] === "GET" && commands[0][1] === `nl:store:id:${sid}` && !(await one.shop.store()).subscriptionActive) {
        once = true;
        await instead(one);
        if (answer !== undefined) return [answer];
      }
      return pipe(commands);
    }) as typeof redis.pipeline;
    await daily();
    redis.pipeline = pipe as typeof redis.pipeline;
    return { ...one, once };
  };
  const unread = await after(async () => undefined, null);
  is("the store does not come back: the add-on is not left running with the note gone", [unread.once, world.subs.get(unread.addOn)!.cancel_at_period_end || (await unread.shop.note()) !== null], [true, true]);
  await daily();
  is("the next run stops it, and finishes", [world.subs.get(unread.addOn)!.cancel_at_period_end, await unread.shop.note()], [true, null]);
  const late = await after((one) => one.another());
  is("another plan came: the email does not say that the store's plan ends today", [late.once, told(), world.emails[0]?.text.includes("ends today"), await late.shop.note(), await plan(late.shop)], [true, [[true, true, false]], false, null, [late.next, true]]);
  done();
}
main().catch((error) => { console.error(error); process.exit(1); });
