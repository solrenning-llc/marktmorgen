/**
 * The notices about PayPal payments still open stay on the studio's Affiliates page when PayPal cannot be asked about
 * them (#6049): once the creator disconnects it, once its Secret can no longer be read, and while the connection could
 * not be read. Their people are left out of every payout meanwhile, which the page has to say.
 */
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PayPalPayouts, PayPalUnread } from "@/components/paypal-payouts";
import { done, is, part } from "./check";

type Counts = { onTheirWay: number; checking?: number; manualCheck: number; differs: number };
const drawn = (panel: ReactElement) => renderToStaticMarkup(createElement(AppRouterContext.Provider, { value: {} as never }, panel)).replace(/<!-- -->/g, "").replaceAll("&#x27;", "'");
const view = (initial: { broken: boolean } | null, counts: Counts) =>
  drawn(createElement(PayPalPayouts, { initial: initial && { client: "A1b2", at: 1_790_000_000_000, auto: false, ...initial }, people: 0, cents: 0, currency: "usd", payday: 0, ...counts } as never));
/** Every notice of the panel, as text. */
const notices = (html: string) =>
  [...html.matchAll(/<p class="[^"]*" role="status">(.*?)<\/p>/g)].map((found) => found[1].replace(/<[^>]*>/g, ""));

const OPEN =
  "3 payments are still on the way through PayPal. We can ask PayPal about them only while the PayPal app that sent them is connected here and working. " +
  "We leave these people out of your payouts meanwhile. Please do not pay these people another way: PayPal may have paid already.";
const DIFFERS = "We could not match PayPal's answer for 1 payment";
const MANUAL = "PayPal could not confirm 2 payments, so we will not send them again. Please check them in your PayPal activity, and pay anyone PayPal did not pay from there:";
const all: Counts = { onTheirWay: 6, checking: 1, manualCheck: 2, differs: 1 };

part("PayPal cannot be asked: each open payment is in one notice, the same in every state");
for (const [state, html] of [
  ["not connected", view(null, all)],
  ["its Secret not readable any more", view({ broken: true }, all)],
  ["the connection not read", drawn(createElement(PayPalUnread, { open: all }))],
] as const) {
  const said = notices(html);
  is(`${state}: those on the way, those with another answer, and the creator's own check`, [said.length, said[0], said[1].startsWith(DIFFERS), said[2].startsWith(MANUAL)], [3, OPEN, true, true]);
  is(`${state}: nothing says that PayPal is asked meanwhile, and no button asks it`, ["once a day", "Check with PayPal"].map((text) => html.includes(text)), [false, false]);
}
is("said before the form to connect", view(null, all).indexOf("still on the way") < view(null, all).indexOf("Client ID"), true);
is("one payment, in the singular", notices(view(null, { onTheirWay: 1, manualCheck: 0, differs: 0 })), [
  "1 payment is still on the way through PayPal. We can ask PayPal about it only while the PayPal app that sent it is connected here and working. " +
    "We leave this person out of your payouts meanwhile. Please do not pay this person another way: PayPal may have paid already.",
]);

part("Nothing is said twice, nor when there is nothing to say");
is("only the creator's own check", notices(view(null, { onTheirWay: 2, manualCheck: 2, differs: 0 })).length, 1);
is("only another answer", notices(view(null, { onTheirWay: 1, manualCheck: 0, differs: 1 })).length, 1);
is("those on the way not read: the others are still said", notices(drawn(createElement(PayPalUnread, { open: { ...all, onTheirWay: 0 } }))).length, 2);
is("nothing open, and nothing read", [view(null, { onTheirWay: 0, manualCheck: 0, differs: 0 }), drawn(createElement(PayPalUnread, { open: null }))].map((html) => notices(html)), [[], []]);

part("Connected and working, as before");
const on = view({ broken: false }, all);
is("the count of all of them, with the button that asks", ["6 payments are on the way through PayPal.", "Check with PayPal", "still on the way"].map((text) => on.includes(text)), [true, true, false]);
const said = notices(on);
is("the one asked again every day, and the two notices", [said.length, said[0].startsWith("1 of these is being checked with PayPal"), said[1].startsWith(DIFFERS), said[2].startsWith(MANUAL)], [3, true, true, true]);

done();
