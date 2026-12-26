import type { NextRequest } from "next/server";
import { creatorFrom } from "@/lib/studio-route";
import { storeForEmail } from "@/lib/store";
import { guardStoreWrite, text } from "@/lib/store-request";
import { MAX_REFERENCE_LENGTH, readBook } from "@/lib/affiliates";
import { type BatchProvider, batchFile, payFileName } from "@/lib/affiliate-payouts";
import { confirmPayFile, keepPayFileLocked, onTheirWay, payableLines, unsettledBook } from "@/lib/paypal-payouts";
import { LockBusyError } from "@/lib/redis-lock";
import { DataRoomError } from "@/lib/store-data";

const PAY_FILE_UNITS = 2; // The studio requests writing a file down takes, by its commands (tests/affiliate-payout-file-one-step.test.ts).
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Why no file is made: the download is a page the browser shows, not JSON. A file already paid is written down whatever the book says. */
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
 * book only says "paid" once the creator confirms they paid. What it pays is
 * kept under an id (keepPayFile) for that; not kept, no file is handed out.
 */
export async function GET(request: NextRequest) {
  const creator = await creatorFrom(request, "export");
  if (creator instanceof Response) return creator;
  const { store } = creator;
  try {
    // The file names no product (batchFile), so nothing is read for the names.
    const readAt = Date.now();
    const book = await readBook(store, undefined, { titles: false });
    // The file is paid from as it is: while refunds or chargebacks could not
    // be read from Stripe in full, what is owed is not known, so no file is
    // handed out, as payWithPayPal refuses too.
    if (!book.refundsChecked) {
      return new Response(
        "We could not check every refund and chargeback on your Stripe account just now, so what each affiliate is owed is not settled yet. Reload the affiliates page in a minute and download the file again.",
        { status: 409, headers: { "Cache-Control": "no-store" } },
      );
    }
    // Nor while a payment that earns was not read (review of #3378 by Claude 2, HIGH): the same test as the PayPal press.
    const unsettled = unsettledBook(book);
    if (unsettled) return new Response(UNSETTLED_TEXT[unsettled], { status: 409, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
    // Anyone with a PayPal payment on its way is left out, so nobody is paid twice.
    const lines = payableLines(book, await onTheirWay(store));
    if (!lines.length) {
      return new Response("Nobody is owed anything right now.", { status: 409, headers: { "Cache-Control": "no-store" } });
    }
    const asked = new URL(request.url).searchParams.get("provider");
    const provider: BatchProvider = asked === "paypal" ? "paypal" : "worksheet";
    let file: { id: string; at: number };
    try {
      file = await keepPayFileLocked(store, lines, readAt, book.payouts);
    } catch (error) {
      if (!(error instanceof LockBusyError)) throw error;
      return new Response("Payments to your affiliates are being written down right now. Download the file again in a minute.", { status: 409, headers: { "Cache-Control": "no-store" } });
    }
    const { body, filename } = batchFile(provider, lines, store, payFileName(file.id, file.at));
    return new Response(body, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store",
        "X-Payout-File": file.id,
      },
    });
  } catch (error) {
    console.error("building the affiliate payout batch failed", error);
    return new Response("Something went wrong on our side. Try again in a moment.", { status: 500 });
  }
}

/**
 * `{ date: "2026-09-30", reference: "PayPal batch 4821", file: "<id>" }` — the
 * creator confirming they have just paid a downloaded file in their own
 * provider: exactly what it paid is written down (confirmPayFile), never what
 * is owed now, and nothing is asked of Stripe: unwritten, it would be paid again.
 */
export async function POST(request: NextRequest) {
  const guarded = await guardStoreWrite(request, "settings", 8_000, undefined, PAY_FILE_UNITS);
  if (!guarded.ok) return guarded.response;
  const body = guarded.body;
  const fail = (error: string, status = 400) => Response.json({ ok: false, error }, { status });

  try {
    const store = await storeForEmail(guarded.ref);
    if (!store) return fail("none");
    if (!store.statsId) return fail("unknown");

    const date = text(body.date, 10);
    if (!DATE.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) return fail("date");

    const done = await confirmPayFile(store, text(body.file, 48), {
      date,
      reference: text(body.reference, MAX_REFERENCE_LENGTH * 2),
      shown: Array.isArray(body.shown) ? body.shown.filter((id): id is string => typeof id === "string") : [],
    });
    return done.ok ? Response.json(done) : fail(done.reason, 409);
  } catch (error) {
    if (error instanceof DataRoomError) return fail("store_full", 409);
    console.error("writing down the affiliate payout batch failed", error);
    return fail("server_error", 500);
  }
}
