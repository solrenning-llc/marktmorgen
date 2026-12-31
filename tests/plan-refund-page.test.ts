/**
 * The plan refund's review page (305 [SY1] unit 2b2, app/studio/refund),
 * rendered with the real reading, pass and words against the stand-in Stripe
 * of tests/plan-refund-stripe-world.ts; only the session and the studio's
 * header are stand-ins (tests/test-config.mjs). Nothing real is reached.
 *
 * What fails here: a confirm button for anyone but the owner, for a refusal,
 * or while an earlier refund is still being settled; an amount other than the
 * one the pass carries; a page that does not name the store; words saying the
 * creator's own Stripe account is untouched (closing stops its renewals).
 */
import { renderToStaticMarkup } from "react-dom/server";
import { store as redis } from "./redis-stub";
import { saidQuery } from "./said-query";
import { done, is, part } from "./check";
import StudioRefundPage from "@/app/studio/refund/page";
import { ENDING_KEY, GIVE_UP_DAYS, reviewKeyOf } from "@/lib/plan-refund-flow";
import { REFUND_CHECK_DAYS, REFUND_DONE } from "@/lib/plan-refund-words";
import { answerId, HELP_SECTIONS } from "@/lib/help-content";
import { redisPipeline } from "@/lib/redis";
import { who } from "./plan-refund-route-world";
import { NOW, paidShop } from "./plan-refund-stripe-world";

const page = async (query: Record<string, string> = {}) => renderToStaticMarkup(await StudioRefundPage({ searchParams: Promise.resolve(query) }));
const pass = async (sid: string) => (await redisPipeline([["GET", reviewKeyOf(sid)]]))[0];

async function main() {
  redis.clear();
  process.env.STRIPE_SECRET_KEY = "sk_test_a_stand_in_key_for_tests_only";

  part("The owner, a refund owed");
  const a = await paidShop();
  who.store = await a.store();
  who.role = "owner";
  const html = await page();
  is("names the store", html.includes(`Refund your payment for ${who.store.name}`), true);
  is("the amount, on the button and in the review", [html.includes("Refund $69 and end the plan for"), html.includes('data-refund-amount="6900"')], [true, true]);
  // The listed part may be a renewal (the first already given back, or in a dispute): the sentence names the list,
  // never "your first payment" (independent review, 31/10/2026).
  is("the amount's sentence names the payments listed, not which one they are", [html.includes("the plan payment listed below, in full"), html.includes("your first payment, in full")], [true, false]);
  is("the pass carries the amount shown", String(await pass(who.store.sid)).endsWith(":6900"), true);
  is("what closing does to the store's data and to its renewals is said", [html.includes("its files are removed"), html.includes("stopped at Stripe"), html.includes("deleted")], [true, true, true]);
  is("never that the creator's own Stripe account is untouched", /not touched/.test(html), false);
  is("a way back of the same weight", html.includes("Go back without changing anything"), true);
  is("the shared studio layout remains the only skip-link owner", html.includes('href="#content"'), false);
  is("the Help answer it links exists", HELP_SECTIONS.some((s) => s.items.some((item) => answerId(item.q) === "what-happens-when-my-plan-ends")) && html.includes("/help#what-happens-when-my-plan-ends"), true);

  part("Not the owner");
  who.role = "admin";
  await redisPipeline([["DEL", reviewKeyOf(who.store.sid)]]);
  const admin = await page();
  is("told only the owner can, with no button and no pass", [admin.includes(REFUND_DONE.owner.title.replace(/'/g, "&#x27;")), admin.includes("and end the plan"), await pass(who.store.sid)], [true, false, null]);
  who.role = "owner";

  part("Not owed");
  const late = await paidShop({ at: NOW - 400 * 86_400 });
  who.store = await late.store();
  const refused = await page();
  is("the reason, and no button", [refused.includes("data-refund-refused"), refused.includes("and end the plan")], [true, false]);

  part("An earlier refund still being settled");
  const b = await paidShop();
  who.store = await b.store();
  await redisPipeline([["HSET", ENDING_KEY, who.store.sid, JSON.stringify({ s: b.subId, at: NOW, t: NOW, m: 1 })]]);
  const settling = await page();
  is("told it is being handled, with no button and no new pass", [settling.includes(REFUND_DONE.busy.title), settling.includes("and end the plan"), await pass(who.store.sid)], [true, false, null]);

  part("The answers");
  // A third outcome is real now (nothing refunded, and our stop already ended the plan): the pages for an undecided
  // refund never promise the plan goes on (Claude 1 on #3190, LEVE).
  is("an undecided refund never promises the plan goes on", ["unsure", "error-stop", "busy"].every((k) => !/plan goes on/.test(REFUND_DONE[k].body) && /ended/.test(REFUND_DONE[k].body)), true);
  is("a refund that may have been made is never 'Nothing was refunded'", ["unsure", "error-stop", "busy", "review", "changed", "ending"].every((k) => !REFUND_DONE[k].title.startsWith("Nothing was refunded")), true);
  const c = await paidShop();
  who.store = await c.store();
  const made = await page(saidQuery({ done: "made" }, who.store.sid));
  const own = `/studio?store=${who.store.sid}`;
  is("a refund that was made: the page is this and nothing else, but for its class names", made.replace(/ class="[^"]*"/g, ""), [
    '<div><main id="content" tabindex="-1"><div><nav aria-label="Breadcrumb"><ol>',
    `<li><a href="${own}">Studio</a><span aria-hidden="true">/</span></li>`,
    `<li><a href="${own}#billing">What you pay us</a><span aria-hidden="true">/</span></li>`,
    '<li aria-current="page">Refund your payment</li></ol></nav></div>',
    `<div><h1>Refund your payment for ${who.store.name}</h1>`,
    '<div role="status" data-refund-done="made"><p>A refund was made</p>',
    "<p>Your plan has ended. Something went wrong on our side as we finished, so our email with the amount may not reach you. Your bank may take a few days to show the refund. If more than one payment was to be refunded, another refund may still be on its way. Questions: support@marktmorgen.com.</p></div>",
    `<p><a href="${own}#billing">Back to the studio</a></p></div></main></div>`,
  ].join(""));
  is("and no new pass", await pass(who.store.sid), null);
  is("a pending refund is not called refunded", REFUND_DONE.ending.title, "Your refund is on its way");
  is("the days said are the daily job's", REFUND_CHECK_DAYS, GIVE_UP_DAYS);
  done();
}

void main();
