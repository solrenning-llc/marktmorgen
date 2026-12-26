/**
 * The notices about PayPal payments stay on the studio's Affiliates page once the creator disconnects PayPal (#6049):
 * the payments are still open in the store's records, and their people are left out of every payout meanwhile. The
 * connection is made and taken away with the page's own component, its form and its button.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PayPalPayouts, PayPalUnread } from "@/components/paypal-payouts";
import { UNKNOWN_MANUAL_AFTER_MS } from "@/lib/paypal-payouts";
import { done, is, part } from "./check";

type Counts = { onTheirWay?: number; checking?: number; manualCheck?: number; differs?: number };
const view = (connected: boolean, counts: Counts, broken = false) =>
  renderToStaticMarkup(
    createElement(
      AppRouterContext.Provider,
      { value: {} as never },
      createElement(PayPalPayouts, { initial: connected ? { client: "A1b2", at: 1_790_000_000_000, auto: false, broken } : null, people: 0, cents: 0, currency: "usd", onTheirWay: 0, payday: 0, ...counts } as never),
    ),
  ).replace(/<!-- -->/g, "");
const unread = (counts: Counts) =>
  renderToStaticMarkup(createElement(AppRouterContext.Provider, { value: {} as never }, createElement(PayPalUnread, counts))).replace(/<!-- -->/g, "");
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
  "Connect the same PayPal app again below, with the same Client ID",
]), [true, true, true, true, true]);
is("of the one PayPal never answered for: what the same app does, for how long, and what is left to the creator", said(two, [
  "PayPal never answered for 1 of them",
  // The daily run may take a day to come.
  `connected within ${UNKNOWN_MANUAL_AFTER_MS / 86_400_000 - 1} days of the payment, we send PayPal the same request again within a day`,
  "After that, or with another app, we ask you to check it in PayPal yourself",
]), [true, true, true]);
is("alone, in the singular; none, nothing of it", [...said(view(false, { onTheirWay: 1, checking: 1 }), ["PayPal never answered for it."]), ...said(view(false, { onTheirWay: 1 }), ["never answered"])], [true, false]);
is("nothing says that PayPal is asked meanwhile, and no button asks it", said(two, [DAILY, CHECK]), [false, false]);
is("the form to connect comes after the notice", two.indexOf(OFF) < two.indexOf("Client ID"), true);
is("one payment, in the singular", said(view(false, { onTheirWay: 1 }), ["1 payment is still on the way", "leave this person out", "do not pay this person another way"]), [true, true, true]);

part("Disconnected, with payments PayPal could not confirm");
const manual = view(false, { onTheirWay: 1, manualCheck: 1 });
is("the creator is still asked to check it", said(manual, ["PayPal could not confirm 1 payment", BY_HAND]), [true, true]);
is("and nothing says that connecting again would read it, since nothing does", said(manual, [OFF]), [false]);

part("Disconnected, with payments PayPal answered for otherwise");
const other = view(false, { onTheirWay: 1, differs: 1 });
is("said, not to pay again, and read again only once connected", said(other, ["PayPal answered for 1 payment", "Please do not pay this person again", "we ask PayPal again once the same PayPal app is connected", DAILY]), [true, true, true, false]);
is("the same payment is not said twice", said(other, [OFF]), [false]);

part("All three at once");
const all = view(false, { onTheirWay: 6, manualCheck: 2, differs: 1, checking: 1 });
is("each payment is counted in one notice", said(all, ["3 payments are still on the way", "could not confirm 2 payments", "answered for 1 payment"]), [true, true, true]);

part("Nothing open");
is("no notice", said(view(false, {}), ["still on the way", "could not confirm", "PayPal answered for", "notice-warn"]), [false, false, false, false]);

part("Connected, as before");
const on = view(true, { onTheirWay: 6, manualCheck: 2, differs: 1, checking: 1 });
is("each notice and the button, and nothing about a connection that is gone", said(on, ["6 payments are on the way through PayPal", CHECK, "1 of these is being checked with PayPal", "could not confirm 2 payments", "we ask PayPal again once a day", OFF]), [true, true, true, true, true, false]);

part("Connected, but its Secret can no longer be read");
const broken = view(true, { onTheirWay: 6, manualCheck: 2, differs: 1, checking: 1 }, true);
is("each notice, and how to connect the same app again", said(broken, [
  "3 payments are still on the way", "our connection to your PayPal no longer works", "Disconnect PayPal below, connect the same app again, with the same Client ID",
  "could not confirm 2 payments", "we ask PayPal again once the same PayPal app is connected",
]), [true, true, true, true, true]);
is("nothing says that PayPal is asked meanwhile, and no button asks it", said(broken, [DAILY, CHECK, "is being checked with PayPal"]), [false, false, false]);

part("The connection not read just now");
const gone = unread({ onTheirWay: 6, manualCheck: 2, differs: 1, checking: 1 });
is("each notice beside its own", said(gone, [
  "could not be read just now, so paying from PayPal is unavailable", "3 payments are still on the way", "could not be read just now, so we cannot read its answer",
  "could not confirm 2 payments", "we ask PayPal again once your connection can be read", "PayPal never answered for 1 of them",
]), [true, true, true, true, true, true]);
is("nothing open: only its own", said(unread({}), ["paying from PayPal is unavailable", "still on the way", "could not confirm", "answered for"]), [true, false, false, false]);

done();
