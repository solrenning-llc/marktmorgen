import { onPlatform } from "@/lib/billing";

/**
 * The statuses an unpaid invoice of an ended plan can still be paid from, or become one that can. In the order an
 * invoice goes through them, so that one that moves on between two readings is seen in the later one (docs.stripe.com/invoicing/integration/workflow-transitions,
 * read 25 December 2026).
 */
export const PAYABLE_STATUSES = ["draft", "open", "uncollectible"] as const;

/**
 * Leaves one unpaid invoice of an ended plan with no way to be paid. An open one is voided, and so is one marked
 * uncollectible, which can still be paid. A draft is told never to advance: Stripe deletes only the drafts of one-off
 * invoices (docs.stripe.com/api/invoices/delete), an invoice "must be transitioned to `open` to accept a payment", and
 * with `auto_advance` false that is "Not enabled" (docs.stripe.com/invoicing/integration/automatic-advancement-collection,
 * read 25 December 2026). It is not finalized to be voided, since finalizing would take the creator's credit balance
 * for it. True only once Stripe answers that very invoice void, or a draft that does not advance (#4689); an answer
 * that says anything else is false, and the caller tries again later. A request Stripe refuses is thrown.
 */
export async function voidPlanInvoice(invoice: { id: string; auto_advance?: unknown }, status: (typeof PAYABLE_STATUSES)[number], key: string, version: string): Promise<boolean> {
  const at = `/invoices/${encodeURIComponent(invoice.id)}`;
  if (status === "draft") {
    if (invoice.auto_advance === false) return true;
    const held = await onPlatform("POST", at, new URLSearchParams({ auto_advance: "false" }), { version, idempotencyKey: `${key}-hold:${invoice.id}` });
    return Boolean(held) && held.id === invoice.id && held.status === "draft" && held.auto_advance === false;
  }
  const voided = await onPlatform("POST", `${at}/void`, new URLSearchParams(), { version, idempotencyKey: `${key}:${invoice.id}` });
  return Boolean(voided) && voided.id === invoice.id && voided.status === "void";
}
