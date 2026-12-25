/**
 * The notices about PayPal payments stay on the studio's Affiliates page once the creator disconnects PayPal (#6049):
 * the payments are still open in the store's records, and their people are left out of every payout meanwhile. The
 * connection is made and taken away with the page's own component, its form and its button.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PayPalPayouts } from "@/components/paypal-payouts";
import { done, is, part } from "./check";

type Counts = { onTheirWay?: number; checking?: number; manualCheck?: number; differs?: number };
const view = (connected: boolean, counts: Counts) =>
  renderToStaticMarkup(
    createElement(
      AppRouterContext.Provider,
      { value: {} as never },
      createElement(PayPalPayouts, { initial: connected ? { client: "A1b2", at: 1_790_000_000_000, auto: false, broken: false } : null, people: 0, cents: 0, currency: "usd", onTheirWay: 0, payday: 0, ...counts } as never),
    ),
  ).replace(/<!-- -->/g, "");
const said = (html: string, words: string[]) => words.map((text) => html.includes(text));

const OFF = "PayPal is not connected, so we cannot read its answer";
const BY_HAND = "pay anyone PayPal did not pay from there";
const DAILY = "once a day";
const CHECK = "Check with PayPal";

part("Disconnected, with payments on the way");
const two = view(false, { onTheirWay: 2, checking: 1 });
is("what is open, who is left out, not to pay again, and the way out", said(two, [
  "2 payments are still on the way through PayPal",
  OFF,
  "we leave these people out of your payouts",
  "Please do not pay these people another way",
  "Connect the same PayPal account again below",
]), [true, true, true, true, true]);
is("nothing says that PayPal is asked meanwhile, and no button asks it", said(two, [DAILY, CHECK]), [false, false]);
is("the form to connect comes after the notice", two.indexOf(OFF) < two.indexOf("Client ID"), true);
is("one payment, in the singular", said(view(false, { onTheirWay: 1 }), ["1 payment is still on the way", "leave this person out", "do not pay this person another way"]), [true, true, true]);

part("Disconnected, with payments PayPal could not confirm");
const manual = view(false, { onTheirWay: 1, manualCheck: 1 });
is("the creator is still asked to check it", said(manual, ["PayPal could not confirm 1 payment", BY_HAND]), [true, true]);
is("and nothing says that connecting again would read it, since nothing does", said(manual, [OFF]), [false]);

part("Disconnected, with payments PayPal answered for otherwise");
const other = view(false, { onTheirWay: 1, differs: 1 });
is("said, not to pay again, and read again only once connected", said(other, ["PayPal answered for 1 payment", "Please do not pay this person again", "we ask PayPal again once it is connected", DAILY]), [true, true, true, false]);
is("the same payment is not said twice", said(other, [OFF]), [false]);

part("All three at once");
const all = view(false, { onTheirWay: 6, manualCheck: 2, differs: 1, checking: 1 });
is("each payment is counted in one notice", said(all, ["3 payments are still on the way", "could not confirm 2 payments", "answered for 1 payment"]), [true, true, true]);

part("Nothing open");
is("no notice", said(view(false, {}), ["still on the way", "could not confirm", "PayPal answered for", "notice-warn"]), [false, false, false, false]);

part("Connected, as before");
const on = view(true, { onTheirWay: 6, manualCheck: 2, differs: 1, checking: 1 });
is("each notice and the button, and nothing about a connection that is gone", said(on, ["6 payments are on the way through PayPal", CHECK, "1 of these is being checked with PayPal", "could not confirm 2 payments", "we ask PayPal again once a day", OFF]), [true, true, true, true, true, false]);

done();
