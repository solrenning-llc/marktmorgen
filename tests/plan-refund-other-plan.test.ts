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
import { NOW, n, paidShop, setAssistantPlan, world } from "./plan-refund-stripe-world";

type Shop = Awaited<ReturnType<typeof paidShop>>;
const daily = () => finishPlanRefunds(Date.now() + 10_000, NOW + 60);

/** A shop with the add-on, whose plan was asked back. */
async function asked(status: string): Promise<{ shop: Shop; addOn: string; next: string; another: () => Promise<unknown> }> {
  const shop = await paidShop();
  const [addOn, next] = [`sub_asst${n}0001`, `sub_next${n}0001`];
  const row = (id: string, metadata: Record<string, string>) => ({ id, customer: `cus_flow${n}0001`, status: "active", cancel_at: null, cancel_at_period_end: false, metadata, items: { object: "list", data: [] } });
  world.subs.set(addOn, row(addOn, { addon: "assistant", assistant_for: `flow${n}` }));
  const { email } = await shop.store();
  await setAssistantPlan(email, { subscriptionId: addOn, active: true, period: null, cancelsAtEnd: false, disputedAt: "" });
  const metadata = { store: `flow${n}` };
  const another = async () => {
    world.subs.set(next, row(next, metadata));
    return setSubscription(email, { subscriptionId: next, active: true, tier: "pro", cycle: "month", trialEnds: 0 });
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

  part("A new plan written down between the read of the old one and its end");
  const pipe = redis.pipeline.bind(redis);
  const race = await asked("pending");
  for (const refund of race.shop.refunds()) refund.status = "succeeded";
  let raced = false;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    // The store's lock, asked for once the old plan's last invoice is gone: the store was read just before.
    if (!raced && world.calls.includes(`DELETE /invoices/in_flow${n}draft`) && commands.some((command) => command[0] === "SET" && command.includes("NX") && String(command[1]).includes("lock"))) {
      raced = true;
      await race.another();
    }
    return pipe(commands);
  }) as typeof redis.pipeline;
  await daily();
  redis.pipeline = pipe as typeof redis.pipeline;
  is("the new plan stays", [raced, await plan(race.shop)], [true, [race.next, true]]);
  await daily();
  is("the next run finishes the refund, tells the creator, and leaves the new plan", [told(), await race.shop.note(), await plan(race.shop)], [[[true, true, false]], null, [race.next, true]]);
  done();
}
main().catch((error) => { console.error(error); process.exit(1); });
