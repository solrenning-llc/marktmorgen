import type { NextRequest } from "next/server";
import { creatorFrom } from "@/lib/studio-route";
import { storeForEmail } from "@/lib/store";
import { guardStoreWrite, text } from "@/lib/store-request";
import { MAX_REFERENCE_LENGTH, readBook } from "@/lib/affiliates";
import { type BatchProvider, batchFile, readPaidFile, recordBatch } from "@/lib/affiliate-payouts";
import { onTheirWay, payableLines, unsettledBook } from "@/lib/paypal-payouts";

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Why no file is made, in the words the studio gives the confirmation's same refusal (components/affiliate-studio.tsx,
 * MESSAGES): the download is a page the browser shows, not JSON.
 */
const UNSETTLED_TEXT: Record<NonNullable<ReturnType<typeof unsettledBook>>, string> = {
  refunds:
    "Stripe could not be asked about every refund just now, so what is owed is not settled and no batch file was made. Try again in a moment rather than pay against a guess.",
  invoices:
    "Not every membership and plan payment could be read from Stripe just now, so what is owed is not settled and no batch file was made. Try again in a moment rather than pay against a guess.",
  invoices_ceiling:
    "Your store has more membership and plan payments from affiliate links than this page can keep track of, so the amounts owed here may be short and no batch file was made. Reloading will not change that. You can still pay each affiliate yourself and write it down with Mark as paid; check their membership payments in your Stripe dashboard first.",
  invoices_unlinked:
    "Some membership or plan payments from affiliate links were paid in parts or outside Stripe, so their commission cannot be worked out here and no batch file was made. Reloading will not change that. Pay each affiliate yourself and write it down with Mark as paid; check those payments in your Stripe dashboard first.",
};

/**
 * The batch file for everyone the book says is owed something today, in the
 * shape the creator's own provider reads: `?provider=paypal` for PayPal
 * Payouts, anything else for the worksheet that goes into Wise's template or
 * a bank transfer.
 *
 * It carries every affiliate's address, so it is for the owner and an Admin
 * only, like the rest of the export (lib/team-roles.ts, "export"). Nothing is
 * written down by downloading it: a file on disk is not a payment, and the
 * book only says "paid" once the creator confirms they paid.
 */
export async function GET(request: NextRequest) {
  const creator = await creatorFrom(request, "export");
  if (creator instanceof Response) return creator;
  const { store } = creator;
  try {
    // The file names no product (batchFile), so nothing is read for the names.
    const book = await readBook(store, undefined, { titles: false });
    // The file is paid from as it is: while refunds or chargebacks could not
    // be read from Stripe in full, what is owed is not known, so no file is
    // handed out, as "Mark as paid" below and payWithPayPal refuse too.
    if (!book.refundsChecked) {
      return new Response(
        "We could not check every refund and chargeback on your Stripe account just now, so what each affiliate is owed is not settled yet. Reload the affiliates page in a minute and download the file again.",
        { status: 409, headers: { "Cache-Control": "no-store" } },
      );
    }
    // Never a file its confirmation (POST below) would refuse, on the same test, before any line is written: paid in
    // the creator's own PayPal and then not recorded, the same lines would come back in the next file and be paid
    // twice (review of #3378 by Claude 2, HIGH).
    const unsettled = unsettledBook(book);
    if (unsettled) return new Response(UNSETTLED_TEXT[unsettled], { status: 409, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
    // Anyone with a PayPal payment on its way is left out, so nobody is paid twice.
    const lines = payableLines(book, await onTheirWay(store));
    if (!lines.length) {
      return new Response("Nobody is owed anything right now.", { status: 409, headers: { "Cache-Control": "no-store" } });
    }
    const asked = new URL(request.url).searchParams.get("provider");
    const provider: BatchProvider = asked === "paypal" ? "paypal" : "worksheet";
    const day = new Date().toISOString().slice(0, 10);
    const { body, filename } = batchFile(provider, lines, store, day);
    return new Response(body, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    console.error("building the affiliate payout batch failed", error);
    return new Response("Something went wrong on our side. Try again in a moment.", { status: 500 });
  }
}

/** The most a payout file sent back may hold, in bytes: MAX_BATCH_ROWS rows of some 300 bytes, and its JSON. */
const PAID_FILE_BYTES = 2_000_000;

/**
 * `{ file, date: "2026-09-30", reference: "PayPal batch 4821" }` — the creator
 * confirming they have just paid a file in their own provider, which writes
 * down that file's lines (recordBatch), never what is owed at this moment.
 */
export async function POST(request: NextRequest) {
  const guarded = await guardStoreWrite(request, "settings", PAID_FILE_BYTES);
  // Too large to be one of these files: said as any other file that is not one.
  if (!guarded.ok) return guarded.response.status === 413 ? Response.json({ ok: false, error: "file" }, { status: 413 }) : guarded.response;
  const body = guarded.body;
  const fail = (error: string, status = 400) => Response.json({ ok: false, error }, { status });

  try {
    const store = await storeForEmail(guarded.ref);
    if (!store) return fail("none");
    if (!store.statsId) return fail("unknown");

    const date = text(body.date, 10);
    if (!DATE.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) return fail("date");

    const book = await readBook(store);
    // Refunds are read from Stripe: when that failed, what is owed is not yet
    // known, and writing payouts against a guess is how a book starts lying.
    // Nor while the membership and plan payments were not all read (audit A1): a payment left out is owed and unpaid.
    // The same test as the file (GET above), with the same reason.
    const unsettled = unsettledBook(book);
    if (unsettled) return fail(unsettled, 409);

    const lines = readPaidFile(typeof body.file === "string" ? body.file : "", book, store);
    if (!lines) return fail("file");
    const done = await recordBatch(store, book, lines, { date, reference: text(body.reference, MAX_REFERENCE_LENGTH * 2) }, await onTheirWay(store));
    if (typeof done === "string") return fail(done === "already" ? "file_already" : "file_differs", 409);
    return Response.json({ ok: true, ...done });
  } catch (error) {
    console.error("writing down the affiliate payout batch failed", error);
    return fail("server_error", 500);
  }
}
