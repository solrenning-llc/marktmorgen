/**
 * The studio's two warnings about PayPal payments are not one (review of #6038): a payment whose batch PayPal never
 * named may be paid by hand, and one PayPal answered for with another amount or receiver must not be, since an answer
 * for its own amount and receiver may still have it owed again here.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PayPalPayouts } from "@/components/paypal-payouts";
import { done, is, part } from "./check";

const view = (counts: { manualCheck?: number; differs?: number }) =>
  renderToStaticMarkup(
    createElement(
      AppRouterContext.Provider,
      { value: {} as never },
      createElement(PayPalPayouts, { initial: { live: true } as never, people: 0, cents: 0, currency: "usd", onTheirWay: 3, checking: 0, payday: 0, ...counts } as never),
    ),
  ).replace(/<!-- -->/g, "");
const PAY = "pay anyone PayPal did not pay from there";
const said = (html: string, words: string[]) => words.map((text) => html.includes(text));

part("PayPal answered with another amount or address");
const one = view({ differs: 1 });
is("one payment: what happened, that it is read again, and not to pay again", said(one, [
  "PayPal answered for 1 payment with a different amount or PayPal address than the one we sent. It stays on the way",
  "Please do not pay this person again",
  "It counts as paid, or is owed again here, only when PayPal answers for the amount and address we sent.",
  "If this note is still here after a few days, write to",
  "You can compare the payment in",
]), [true, true, true, true, true]);
is("Was RED (read before the conference): it never promises that a failure PayPal says puts the money back", said(one, ["if PayPal says a payment did not go through"]), [false]);
is("nothing says to pay by hand", said(one, [PAY]), [false]);
const two = view({ differs: 2 });
is("two payments, in the plural", said(two, ["for 2 payments with", "They stay on the way", "do not pay these people again", "They count as paid, or are owed again here, only when", "compare the payments in"]), [true, true, true, true, true]);

part("PayPal never named the batch");
const manual = view({ manualCheck: 1 });
is("its own words, to pay by hand", said(manual, ["PayPal could not confirm 1 payment", PAY, "Please do not pay"]), [true, true, false]);

part("Neither");
is("no warning", said(view({}), ["PayPal answered for", "could not confirm"]), [false, false]);

done();
