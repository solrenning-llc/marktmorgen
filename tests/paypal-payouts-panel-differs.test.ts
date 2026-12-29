/**
 * The studio's two warnings about PayPal payments are not one (review of #6038): a payment whose batch PayPal never
 * named may be paid by hand, and one whose answer could not be matched to what was sent must not be, since an answer
 * for its own amount and receiver may still have it owed again here.
 */
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PayPalPayouts, PayPalUnread } from "@/components/paypal-payouts";
import { SUPPORT_EMAIL } from "@/lib/creator-research";
import { done, is, part } from "./check";

type Counts = { manualCheck?: number; differs?: number };
const drawn = (panel: ReactElement) => renderToStaticMarkup(createElement(AppRouterContext.Provider, { value: {} as never }, panel)).replace(/<!-- -->/g, "");
const view = (counts: Counts, initial: unknown = { live: true }) =>
  drawn(createElement(PayPalPayouts, { initial: initial as never, people: 0, cents: 0, currency: "usd", onTheirWay: 3, checking: 0, payday: 0, ...counts } as never));
const PAY = "pay anyone PayPal did not pay from there";
const said = (html: string, words: string[]) => words.map((text) => html.includes(text));

/** What markup says, its tags left out: each piece from where its tag ends. */
const textOf = (html: string) => html.split("<").map((piece) => piece.slice(piece.indexOf(">") + 1)).join("");
const note = (html: string) => textOf(html.match(/<p class="notice notice-warn mt-3 text-sm" role="status">(We could not match.*?)<\/p>/)?.[1] ?? "").replaceAll("&#x27;", "'") || null;
const ONE =
  "We could not match PayPal's answer for 1 payment to the amount and PayPal address we sent. Please do not pay this person again. " +
  "The payment stays on the way until PayPal's answer is clear. We can ask PayPal again only while the PayPal app that sent it is connected here and working. " +
  `If this note is still here after a few days, write to ${SUPPORT_EMAIL}. You can compare the payment in your PayPal activity.`;

part("PayPal's answer does not match what was sent");
const one = view({ differs: 1 });
// Whole: what it says of when PayPal is asked again, and of what then happens, was corrected three times on #6038.
is("one payment", note(one), ONE);
is("nothing says to pay by hand", said(one, [PAY]), [false]);
is("two payments, in the plural", note(view({ differs: 2 })), ONE.replace("1 payment", "2 payments").replace("this person", "these people").replace("The payment stays", "The payments stay").replace("sent it is", "sent them is").replace("compare the payment", "compare the payments"));

part("The same words in every state of the connection");
for (const [state, html] of [
  ["PayPal disconnected", view({ differs: 1 }, null)],
  ["its Secret not readable any more", view({ differs: 1 }, { live: true, broken: true })],
  ["the connection not read", drawn(createElement(PayPalUnread, { differs: 1 }))],
] as const)
  is(state, note(html), ONE);
is("and none with nothing to say", [view({}, null), drawn(createElement(PayPalUnread, {}))].map(note), [null, null]);

part("PayPal never named the batch");
const manual = view({ manualCheck: 1 });
is("its own words, to pay by hand", said(manual, ["PayPal could not confirm 1 payment", PAY, "Please do not pay"]), [true, true, false]);

part("Neither");
is("no warning", said(view({}), ["We could not match", "could not confirm"]), [false, false]);

done();
