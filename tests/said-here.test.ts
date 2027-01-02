/**
 * What the studio says happened to money is believed only when one of our own routes said it a moment ago (#4399).
 *
 * An address such as /studio/refund?done=refunded, typed or sent by anybody, told a creator that their payment had been
 * refunded and hid the refund they were owed. Now the redirect of the route that acted signs the outcome for that store
 * and for ten minutes (lib/said-here.ts), and a page says it only with that signature. The real refund page is drawn
 * here against the stand-in Stripe of tests/plan-refund-stripe-world.ts. Nothing real is reached.
 */
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import StudioRefundPage, { generateMetadata } from "@/app/studio/refund/page";
import { ENDING_KEY } from "@/lib/plan-refund-flow";
import { REFUND_DONE } from "@/lib/plan-refund-words";
import { PLAN_WITHDRAW_WORDS } from "@/lib/plan-withdrawal-words";
import { SAID, SAID_SECONDS, saidHere, withSaid } from "@/lib/said-here";
import { away, studioPath } from "../lib/studio-route";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { who } from "./plan-refund-route-world";
import { NOW, paidShop } from "./plan-refund-stripe-world";

const queryOf = (location: string) => Object.fromEntries(new URL(location, "https://marktmorgen.com").searchParams);
const page = async (query: Record<string, string>) => renderToStaticMarkup(await StudioRefundPage({ searchParams: Promise.resolve(query) }));
const title = async (query: Record<string, string>) => String((await generateMetadata({ searchParams: Promise.resolve(query) })).title);

async function main(): Promise<void> {
  redis.clear();
  process.env.STRIPE_SECRET_KEY = "sk_test_a_stand_in_key_for_tests_only";
  const shop = await paidShop();
  who.store = await shop.store();
  who.role = "owner";
  const sid = who.store.sid;
  const words = REFUND_DONE.refunded.title;

  part("The refund page: an address alone says nothing happened, and still offers the refund that is owed");
  const typed = await page({ store: sid, done: "refunded" });
  is("no word of a refund", typed.includes(words), false);
  is("the refund owed is still offered", typed.includes("and end the plan"), true);
  is("nor in the tab's title", (await title({ store: sid, done: "refunded" })).includes(words), false);
  const withdrew = Object.keys(PLAN_WITHDRAW_WORDS.notices)[0];
  is("nor a withdrawal", [await page({ store: sid, withdraw: withdrew }), await title({ store: sid, withdraw: withdrew })].some((text) => text.includes(renderToStaticMarkup(PLAN_WITHDRAW_WORDS.notices[withdrew].title as never))), false);

  part("The same page, sent there by the route that acted");
  const location = away("https://marktmorgen.com", studioPath(who.store, "done=refunded", "refund")).headers.get("Location")!;
  const told = await page(queryOf(location));
  is("says so, and offers nothing more", [told.includes(words), told.includes('data-refund-done="refunded"'), told.includes("and end the plan")], [true, true, false]);
  is("in the tab's title too", (await title(queryOf(location))).includes(words), true);
  const gone = away("https://marktmorgen.com", `${studioPath(who.store, `withdraw=${withdrew}`, "refund")}#withdraw`).headers.get("Location")!;
  is("a withdrawal's too, with its place on the page kept", [gone.endsWith("#withdraw"), (await page(queryOf(gone))).includes(`data-withdraw-done="${withdrew}"`), (await page(queryOf(gone))).includes(renderToStaticMarkup(PLAN_WITHDRAW_WORDS.notices[withdrew].title as never))], [true, true, true]);

  part("Each outcome with the look of what it says: done, or something to look at");
  const drawn = (html: string, kind: string) => new RegExp(`notice (notice-\\w+)"[^>]*data-${kind}-done="([^"]*)"`).exec(html)?.slice(1);
  const sent = async (query: string) => page(queryOf(withSaid(studioPath(who.store!, query, "refund"))));
  const [ending, changed] = [await sent("done=ending"), await sent("done=changed")];
  is("a refund on its way: done, and none offered again", [drawn(ending, "refund"), ending.includes("and end the plan")], [["notice-success", "ending"], false]);
  const made = await sent("done=made");
  is("a refund made whose email may not come: done, and none offered again", [drawn(made, "refund"), made.includes("and end the plan")], [["notice-success", "made"], false]);
  is("an amount that changed: to look at, with the new one offered", [drawn(changed, "refund"), changed.includes("and end the plan")], [["notice-warn", "changed"], true]);
  for (const [outcome, { tone }] of Object.entries(PLAN_WITHDRAW_WORDS.notices)) is(`a withdrawal, ${outcome}`, drawn(await sent(`withdraw=${outcome}`), "withdraw"), [tone === "success" ? "notice-success" : "notice-warn", outcome]);
  who.role = "admin";
  is("to somebody who is not the owner, that only the owner can, whatever was sent", drawn(await sent("done=refunded"), "refund"), ["notice-warn", "owner"]);
  who.role = "owner";
  await redis.pipeline([["HSET", ENDING_KEY, sid, JSON.stringify({ s: shop.subId, at: NOW, t: NOW, m: 1 })]]);
  is("an earlier refund not settled yet: to look at", drawn(await page({ store: sid }), "refund"), ["notice-warn", "busy"]);
  is("a tab opened with no store in its address, and one signed", [(await title(queryOf(withSaid("/studio/refund?done=refunded")))).includes(words), (await title({ done: "refunded" })).includes(words)], [true, false]);

  part("With no key to sign with, nothing is signed, and nothing that says something happened is believed");
  const signedNow = queryOf(withSaid(`/studio?store=${sid}&billing=on`));
  const secrets = ["NIMBUS_DATA_KEY", "STRIPE_SECRET_KEY"].map((name) => [name, process.env[name]] as const);
  for (const [name] of secrets) delete process.env[name];
  is("the address goes out as it was, and a signature is not one", [withSaid(`/studio?store=${sid}&billing=on`), saidHere(signedNow, sid)], [`/studio?store=${sid}&billing=on`, {}]);
  const alone = (path: string, store: string) => saidHere(queryOf(withSaid(path)), store);
  is("Was RED: only that something is not switched on is said by the address alone", ["billing", "stripe", "assistant", "paypal"].map((name) => [alone(`/studio?store=${sid}&${name}=unavailable`, sid), alone(`/studio?store=${sid}&${name}=on`, sid)]), ["billing", "stripe", "assistant", "paypal"].map((name) => [{ [name]: "unavailable" }, {}]));
  is("and that there is no store yet, on a page drawn with none", [alone("/studio?stripe=nostore", ""), alone(`/studio?store=${sid}&stripe=nostore`, sid), alone("/studio?billing=nostore", "")], [{ stripe: "nostore" }, {}, {}]);
  is("one that says something happened is left out from beside them", alone(`/studio?store=${sid}&billing=unavailable&paypal=ready`, sid), { billing: "unavailable" });
  part("PayPal set up before the site's own secrets are");
  const paypal = process.env.PAYPAL_PARTNER_SECRET;
  process.env.PAYPAL_PARTNER_SECRET = "a-stand-in-secret-for-tests-only";
  const left = withSaid(`/studio?store=${sid}&paypal=forgotten`);
  is("what its routes did is signed, and said", [left.includes("said="), saidHere(queryOf(left), sid)], [true, { paypal: "forgotten" }]);
  is("an address alone never says that it is not switched on, nor anything else", ["billing", "stripe", "assistant", "paypal"].map((name) => saidHere({ store: sid, [name]: "unavailable" }, sid)), [{}, {}, {}, {}]);
  is("the secret is not in the address", left.includes("stand-in"), false);
  process.env.PAYPAL_PARTNER_SECRET = "another-stand-in-secret";
  is("signed under another secret, it is not believed", saidHere(queryOf(left), sid), {});
  process.env.PAYPAL_PARTNER_SECRET = "  ";
  is("an empty one is none", [withSaid(`/studio?store=${sid}&paypal=forgotten`).includes("said="), saidHere({ store: sid, paypal: "unavailable" }, sid)], [false, { paypal: "unavailable" }]);
  if (paypal === undefined) delete process.env.PAYPAL_PARTNER_SECRET;
  else process.env.PAYPAL_PARTNER_SECRET = paypal;
  for (const [name, value] of secrets) if (value !== undefined) process.env[name] = value;
  is("with a key they are signed too, and never believed without it", [alone(`/studio?store=${sid}&billing=unavailable`, sid), saidHere({ store: sid, billing: "unavailable" }, sid), saidHere({ stripe: "nostore" }, "")], [{ billing: "unavailable" }, {}, {}]);
  is("(control) with it again, believed", saidHere(signedNow, sid), { billing: "on" });

  part("What a signature holds for");
  const now = Date.UTC(2026, 11, 23, 12);
  const A = "a".repeat(32);
  const B = "b".repeat(32);
  const on = withSaid(`/studio?store=${A}&billing=on#billing`, now);
  const q = queryOf(on);
  is("the outcome it was made for", saidHere(q, A, now), { billing: "on" });
  is("its place on the page kept, and none made up", [on.endsWith("#billing"), withSaid(`/studio?store=${A}&billing=on`, now).includes("#")], [true, false]);
  is("until its time is over", [saidHere(q, A, now + SAID_SECONDS * 1000), saidHere(q, A, now + (SAID_SECONDS + 1) * 1000)], [{ billing: "on" }, {}]);
  is("never another outcome", saidHere({ ...q, billing: "canceling" }, A, now), {});
  is("never one more beside it", saidHere({ ...q, stripe: "ready" }, A, now), {});
  is("never a second value of the same one", saidHere({ ...q, billing: ["on", "canceling"] }, A, now), {});
  is("never for another store, named in the address or drawn in its place", [saidHere({ ...q, store: B }, B, now), saidHere(q, B, now)], [{}, {}]);
  const [until, sign] = q.said.split(".");
  is("never for longer than it was made for", [saidHere({ ...q, said: `${Number(until) + 60}.${sign}` }, A, now + 60_000), saidHere({ ...q, said: `${Number(until) + 60}.${sign}` }, A, now)], [{}, {}]);
  is("never without it, or with one that is not a signature", [saidHere({ store: A, billing: "on" }, A, now), saidHere({ ...q, said: "x" }, A, now), saidHere({ ...q, said: `${until}.${"0".repeat(40)}` }, A, now)], [{}, {}, {}]);
  is("a person with no store yet is told what happened as well", saidHere(queryOf(withSaid("/studio?stripe=nostore", now)), "", now), { stripe: "nostore" });
  is("every outcome that speaks of money is signed", SAID.map((name) => Object.keys(saidHere(queryOf(withSaid(`/studio?store=${A}&${name}=x`, now)), A, now))[0]), [...SAID]);

  part("Any other address goes out as it was");
  for (const path of ["/studio", `/studio?store=${A}`, `/studio?store=${A}&team=left#team`, "/@dana?paypal=x", "/studios?billing=on"]) is(path, withSaid(path, now), path);

  part("The studio's own page reads the signed outcome, and never the address, for each of them");
  const studio = readFileSync("app/studio/page.tsx", "utf8");
  is("Stripe, PayPal, billing and the assistant", ["said.stripe", "said.paypal", "said.billing", "said.assistant"].map((read) => studio.includes(read)), [true, true, true, true]);
  is("the assistant's, by the address alone, only that they left Stripe's page", studio.includes('notice={said.assistant ?? (params.assistant === "canceled" ? "canceled" : "")}'), true);
  is("never a notice picked by the address", /(?:STRIPE|PAYPAL|BILLING)_NOTICES\[[^\]]*params\./.test(studio), false);
  const canceled = /canceled: \{\s*title: "([^"]+)",\s*body: "([^"]+)"/.exec(studio.slice(studio.indexOf("const BILLING_NOTICES")));
  is("Stripe's own way back, which nothing signs, claims nothing about a charge", canceled?.slice(1), ["You left the payment page", "If you did not pay there, no card was charged and nothing changed. Your plan as it stands now is below."]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
