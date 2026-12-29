/**
 * Telling a creator, once, that a payment plan's end could not be saved
 * (the review of claude5/plans-stuck-entries, M2, 9 November 2026).
 *
 * The daily plans job (lib/plans.ts, settlePlans) gives every payment plan
 * its end at Stripe, on the creator's own account. When that account refuses
 * us for PLAN_GIVE_UP_DAYS (access revoked, the account closed), or answers with
 * something that does not read (another object, a plan's dates missing), the job keeps
 * trying once a week, and the creator is told once by this email: what could
 * not be done, what it means for the buyer, what they can do in their own
 * Stripe dashboard, and what the job does by itself. It promises only what
 * is real: the studio cannot reconnect an account already connected (it can
 * only ask Stripe again or disconnect it), so the email never says to
 * reconnect (Claude 6 on #3367, VR 2). Nothing about the buyer is in it.
 *
 * tellPlanOwed is the same door for a payment taken after a plan's end that
 * could not be refunded for PLAN_OWED_TELL_DAYS (lib/plans.ts): the
 * creator's balance does not cover it, or Stripe refused the refund. It names
 * the invoices to refund, never the buyer.
 *
 * It is the store's own email, as the one about a checkout Stripe would not
 * open is (lib/checkout-trouble.ts): taken from the store's email figure
 * before it is sent, at most once per plan about its end, and once per invoice
 * about what is still to refund (the caller keeps the marks, and lets one go
 * when this answers "unsent").
 */
import { createHash } from "node:crypto";
import { NIMBUS_FROM, isSenderConfigured, sendEmailOutcome } from "@/lib/email";
import { storeForId } from "@/lib/store";
import { readListing } from "@/lib/catalog";

/** Two things that refundLatePayments (lib/plan-late-refunds.ts) never does by itself, said in every email that says what we do. */
const NOT_AGAIN = "We do not try again a refund that failed twice, nor refund the rest of a payment that the buyer's bank took back in part.";

/** `owed`: the plan has ended, and a payment Stripe took after its end may still have to be refunded: one was found, or the list of them could not be read. */
export type StuckPlan = { sid: string; product: string; account: string; session: string; days: number; owed: boolean };

/**
 * The idempotency key of a plan's notice: one per plan and kind, so an email Resend accepted whose answer was lost is
 * not sent again on the next try (the review of #3367 at 9489992283, Claude 6 LEVE 2). A payment owed carries when it
 * was first owed, the invoices it names and the day of the notice: a plan refunded, then owed anew because that refund
 * failed, is a notice of its own, also while another payment kept the plan owed all along, and so is another payment
 * found later. So the next day's try is another key: an owed notice whose answer was lost is not sent again because it is
 * taken for told (toldBy).
 */
export const noticeKey = (kind: "plan-stuck" | "plan-owed" | "plan-unlisted", account: string, session: string, owed = 0, invoices: string[] = [], now = 0): string =>
  `${kind}:${createHash("sha256").update(`${account}|${session}${owed ? `|${owed}|${Math.floor(now / 86_400)}` : ""}${invoices.map((invoice) => `|${invoice}`).join("")}`).digest("hex").slice(0, 32)}`;

/**
 * The words of the email, for one store and one product (null: the product is no longer in the store). The plan is
 * named by the checkout that started it, which the creator can search for in their Stripe dashboard to reach the
 * buyer's subscription; never by anything about the buyer (Claude 6 A1 on #3367).
 */
export function stuckPlanWords(storeName: string, product: string | null, account: string, session: string, days: number, owed = false): { subject: string; text: string } {
  const what = product ? `"${product}"` : "one of your products";
  if (owed) {
    return {
      subject: `${storeName}: please check a buyer's payments after their plan ended`.slice(0, 180),
      text: [
        `A buyer's payment plan for ${what} has ended. The plan's end was promised to the buyer, so we refund in full, from your Stripe balance, any payment Stripe took after the buyer's last one.`,
        "",
        `One may still be waiting for its refund: for ${days} days the Stripe account ${account} has refused our access or not answered us clearly, so we can neither check nor refund.`,
        "",
        `The plan started with this checkout: ${session}`,
        "",
        "What to do:",
        `- In your Stripe dashboard for the account ${account}, search for the checkout above and open the subscription it started. If a payment was taken after the buyer's last one and is not refunded yet, refund it in full.`,
        "",
        "What we do by ourselves:",
        `- We try again once a week. When Stripe answers us for this account, we refund what is still to refund and email the buyer. ${NOT_AGAIN} A payment you refund yourself in Stripe is not refunded again.`,
        "",
        "We send this email once for this plan.",
      ].join("\n"),
    };
  }
  return {
    subject: `${storeName}: a payment plan's end could not be saved`.slice(0, 180),
    text: [
      `A buyer is paying for ${what} on a payment plan. When a plan starts, we tell Stripe when it ends, so the buyer is never charged after their last payment.`,
      "",
      `For ${days} days, the Stripe account ${account} has refused our access or not answered us clearly, so we could not tell Stripe when this plan ends. Until we can, Stripe may charge the buyer after their last payment, if the subscription still runs.`,
      "",
      `The plan started with this checkout: ${session}`,
      "",
      "What to do:",
      `- In your Stripe dashboard for the account ${account}, search for the checkout above and open the subscription it started. If it still runs, set it to cancel after the buyer's last payment: then Stripe never charges past it.`,
      "- If it has ended already, check that no payment was taken after the buyer's last one. If one was and is not refunded yet, refund it in full.",
      "",
      "What we do by ourselves:",
      `- We try again once a week. As soon as Stripe gives us a clear answer for this account, we save the plan's end. If that end has already passed, we end the subscription at once and refund in full, from your Stripe balance, every payment Stripe took after it. ${NOT_AGAIN}`,
      "",
      "We send this email once for this plan.",
    ].join("\n"),
  };
}

/** `days`: how long the plan has owed something; 0 when its creator was told before, and how long is not known of this part. The days are the plan's, never one payment's: one can have come later. */
export type OwedPlan = { sid: string; product: string; account: string; session: string; days: number; owed: number; now: number; invoices: string[] };

/** The words of the email about a payment after a plan's end still to refund (null product: no longer in the store). */
export function owedPlanWords(storeName: string, product: string | null, session: string, invoices: string[], days: number): { subject: string; text: string } {
  const what = product ? `"${product}"` : "one of your products";
  // None named: Stripe's list of the plan's payments after its end could not be read whole (more than one page of
  // them, or an answer that does not read), so nothing was refunded on a part of it (#3367, LOW 2 of 6938631896).
  if (!invoices.length) {
    return {
      subject: `${storeName}: please check a buyer's payments after their plan ended`.slice(0, 180),
      text: [
        `A buyer's payment plan for ${what} has ended. The plan's end was promised to the buyer, so we end the subscription and refund in full, from your Stripe balance, any payment Stripe took after the buyer's last one.`,
        "",
        `${days ? `We have been trying to settle this plan for ${days} days. ` : ""}Now we cannot read from Stripe the whole list of payments it took after its end (there are too many of them, or Stripe's answer could not be read), so we do not know whether one is still to refund, and we refund nothing more until we can. Payments we already refunded stay refunded.`,
        "",
        `The plan started with this checkout: ${session}`,
        "",
        "What to do:",
        "- Check them yourself now: in your Stripe dashboard, search for the checkout above and open the subscription it started. If a payment was taken after the buyer's last one and is not refunded yet, refund it in full.",
        "- If Stripe says a payment can no longer be refunded (it is too old, or the buyer's card is closed), we cannot give it back from here either: contact the buyer and pay them back another way.",
        "",
        "What we do by ourselves:",
        `- We try again every day. When Stripe gives us the whole list, we refund what is still to refund and email the buyer. ${NOT_AGAIN} A payment you refund yourself in Stripe is not refunded again.`,
        "",
        "We send this email once. We write again only if we find a payment that we cannot refund, or if a refund fails later.",
      ].join("\n"),
    };
  }
  const one = invoices.length === 1;
  return {
    subject: `${storeName}: a payment to refund to a buyer is waiting`.slice(0, 180),
    text: [
      `A buyer paying for ${what} on a payment plan was charged after their last payment. The plan's end was promised to the buyer, so we end the subscription and refund such a payment in full, from your Stripe balance.`,
      "",
      `${days ? `We have been trying to settle this plan for ${days} days. ` : ""}We could not refund ${one ? "it" : "them"} yet: your Stripe balance does not cover ${one ? "it" : "them"}, Stripe refused the refund, the refund failed twice after Stripe accepted it, or the buyer's bank took back only part of the payment.`,
      "",
      `The plan started with this checkout: ${session}`,
      `${one ? "The payment" : "The payments"} to refund (Stripe invoice${one ? "" : "s"}):`,
      ...invoices.map((invoice) => `- ${invoice}`),
      "",
      "What to do:",
      `- Refund ${one ? "it" : "them"} yourself now: in your Stripe dashboard, search for ${one ? "the invoice" : "each invoice"} above and refund all that is left of ${one ? "its payment" : "the payment"}.`,
      "- If Stripe says a payment can no longer be refunded (it is too old, the buyer's card is closed, or their bank took part of it back, for example), we cannot give it back from here either: contact the buyer and pay them back another way.",
      "",
      "What we do by ourselves:",
      `- We try again every day. When your balance covers it and Stripe accepts the refund, we refund it and email the buyer. ${NOT_AGAIN} A payment you refund yourself in Stripe is not refunded again.`,
      "",
      "We send this email once. We write again only if there is another payment that we cannot refund, if a refund fails later, or if we can no longer read from Stripe which payments to refund.",
    ].join("\n"),
  };
}

/**
 * What a notice's send outcome means for its plan. A 5xx may have delivered it, and the sender never posts the same
 * key and body again (lib/email.ts, sendEmailOutcome; #3387), so an uncertain send is "told", said in the log, and
 * never retried (Claude 1 cloud on #3367, MEDIUM 1). Only a certain refusal, or a throw before anything was posted,
 * is "unsent" and tried again.
 */
function toldBy(outcome: "sent" | "refused" | "uncertain", what: string, session: string): "told" | "unsent" {
  if (outcome === "uncertain") console.error(`a ${what} notice may have been sent (the email service's answer is not known); not sent again`, session);
  return outcome === "refused" ? "unsent" : "told";
}

/**
 * Emails the store's owner, once an invoice, about a payment after the plan's end still to refund: "told", "unsent" or
 * "nobody", as tellPlanStuck answers.
 */
export async function tellPlanOwed(plan: OwedPlan): Promise<"told" | "unsent" | "nobody"> {
  if (!plan.sid) return "nobody";
  const store = await storeForId(plan.sid);
  if (!store) return "nobody";
  if (!isSenderConfigured()) return "unsent";
  const listing = plan.product ? await readListing(store, plan.product).catch(() => null) : null;
  const words = owedPlanWords(store.name, listing?.title ?? null, plan.session, plan.invoices, plan.days);
  const outcome = await sendEmailOutcome({ meter: { by: "store", store, kind: "email" }, from: NIMBUS_FROM, to: store.email, subject: words.subject, text: words.text, idempotencyKey: noticeKey(plan.invoices.length ? "plan-owed" : "plan-unlisted", plan.account, plan.session, plan.owed, plan.invoices, plan.now) }).catch(() => "refused" as const);
  return toldBy(outcome, "plan-owed", plan.session);
}

/**
 * Emails the store's owner about one stuck plan. "told" when sent; "unsent"
 * when it could not be sent now (no sender, the store's email figure spent,
 * the provider down), so the caller tries again at the plan's next try;
 * "nobody" when there is no store to tell (no store named, or the store is
 * gone), which is final.
 */
export async function tellPlanStuck(plan: StuckPlan): Promise<"told" | "unsent" | "nobody"> {
  if (!plan.sid) return "nobody";
  const store = await storeForId(plan.sid);
  if (!store) return "nobody";
  if (!isSenderConfigured()) return "unsent";
  const listing = plan.product ? await readListing(store, plan.product).catch(() => null) : null;
  const words = stuckPlanWords(store.name, listing?.title ?? null, plan.account, plan.session, plan.days, plan.owed);
  const outcome = await sendEmailOutcome({ meter: { by: "store", store, kind: "email" }, from: NIMBUS_FROM, to: store.email, subject: words.subject, text: words.text, idempotencyKey: noticeKey("plan-stuck", plan.account, plan.session) }).catch(() => "refused" as const);
  return toldBy(outcome, "plan-stuck", plan.session);
}
