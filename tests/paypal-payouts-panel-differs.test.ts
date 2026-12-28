/**
 * The studio's two warnings about PayPal payments are not one (review of #6038): a payment whose batch PayPal never
 * named may be paid by hand, and one whose answer could not be matched to what was sent must not be, since an answer
 * for its own amount and receiver may still have it owed again here.
 */
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PayPalPayouts, PayPalUnread } from "@/components/paypal-payouts";
import { done, is, part } from "./check";

type Counts = { manualCheck?: number; differs?: number };
const drawn = (panel: ReactElement) => renderToStaticMarkup(createElement(AppRouterContext.Provider, { value: {} as never }, panel)).replace(/<!-- -->/g, "");
const view = (counts: Counts, initial: unknown = { live: true }) =>
  drawn(createElement(PayPalPayouts, { initial: initial as never, people: 0, cents: 0, currency: "usd", onTheirWay: 3, checking: 0, payday: 0, ...counts } as never));
const PAY = "pay anyone PayPal did not pay from there";
const said = (html: string, words: string[]) => words.map((text) => html.includes(text));

part("PayPal's answer does not match what was sent");
const one = view({ differs: 1 });
is("one payment: what happened, that it is read again, and not to pay again", said(one, [
  "We could not match PayPal&#x27;s answer for 1 payment to the amount and PayPal address we sent. It stays on the way, and we ask PayPal again once a day.",
  "Please do not pay this person again.",
  "It counts as paid, or is owed again here, once PayPal says whether it made the payment we sent.",
  "If this note is still here after a few days, write to",
  "You can compare the payment in",
]), [true, true, true, true, true]);
is("Was RED (Terra on #6038): an answer without them is never called a different one", said(one, ["with a different"]), [false]);
is("Was RED (Terra on #6038): a batch PayPal refused as a whole has the payment owed again too", said(one, ["It is also owed again if PayPal says it refused or canceled all the payments sent together."]), [true]);
is("Was RED (read before the conference): it never promises that a failure PayPal says puts the money back", said(one, ["if PayPal says a payment did not go through"]), [false]);
is("nothing says to pay by hand", said(one, [PAY]), [false]);
const two = view({ differs: 2 });
is("two payments, in the plural", said(two, ["for 2 payments to", "They stay on the way", "do not pay these people again", "They count as paid, or are owed again here, once PayPal says whether it made the payments we sent.", "They are also owed again if", "compare the payments in"]), [true, true, true, true, true, true]);

part("Said in every state of the connection");
const NOTICE = "We could not match PayPal&#x27;s answer for 1 payment";
for (const [state, html, again] of [
  ["PayPal disconnected", view({ differs: 1 }, null), "we ask PayPal again once the same PayPal app is connected."],
  ["its Secret not readable any more", view({ differs: 1 }, { live: true, broken: true }), "we ask PayPal again once the same PayPal app is connected."],
  ["the connection not read", drawn(createElement(PayPalUnread, { differs: 1 })), "we ask PayPal again once your connection can be read."],
])
  is(`Was RED (Terra on #6038): ${state}: the note, and when PayPal is asked again`, said(html, [NOTICE, again, "once a day"]), [true, true, false]);
is("and none with nothing to say", [view({}, null), drawn(createElement(PayPalUnread, {}))].map((html) => html.includes("We could not match")), [false, false]);

part("PayPal never named the batch");
const manual = view({ manualCheck: 1 });
is("its own words, to pay by hand", said(manual, ["PayPal could not confirm 1 payment", PAY, "Please do not pay"]), [true, true, false]);

part("Neither");
is("no warning", said(view({}), ["We could not match", "could not confirm"]), [false, false]);

done();
