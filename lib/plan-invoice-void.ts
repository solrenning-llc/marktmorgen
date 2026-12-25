import { onPlatform } from "@/lib/billing";

/** The statuses an unpaid invoice of an ended plan can still be paid from (docs.stripe.com/invoicing/integration/workflow-transitions, read 25 December 2026). */
export const PAYABLE_STATUSES = ["open", "uncollectible", "draft"] as const;

/**
 * Makes one unpaid invoice of an ended plan impossible to pay: voided, whatever it was. One marked uncollectible can
 * still be paid, so it is voided too. A draft is finalized first, with nothing collected: Stripe deletes only the
 * drafts of one-off invoices ("if an invoice is for a subscription, it must be voided", docs.stripe.com/api/invoices/delete,
 * read 25 December 2026). True only once Stripe answers that very invoice void, or, for a draft of nothing, paid with
 * nothing taken (#4689); an answer that says anything else is false, and the caller tries again later. A request
 * Stripe refuses is thrown.
 */
export async function voidPlanInvoice(id: string, status: (typeof PAYABLE_STATUSES)[number], key: string, version: string): Promise<boolean> {
  const at = `/invoices/${encodeURIComponent(id)}`;
  if (status === "draft") {
    const made = await onPlatform("POST", `${at}/finalize`, new URLSearchParams({ auto_advance: "false" }), { version, idempotencyKey: `${key}-finalize:${id}` });
    if (!made || made.id !== id) return false;
    if (made.status === "paid") return made.amount_paid === 0;
    if (made.status !== "open") return false;
  }
  const voided = await onPlatform("POST", `${at}/void`, new URLSearchParams(), { version, idempotencyKey: `${key}:${id}` });
  return Boolean(voided) && voided.id === id && voided.status === "void";
}
