/**
 * Preparing an affiliate payout: the file the creator uploads to their own
 * PayPal or Wise, and the record of having paid.
 *
 * The rule from lib/affiliates.ts does not bend here. Marktmorgen never holds,
 * moves or pays out any of this money. What this file does is turn what the
 * book says is owed into a batch file shaped the way the creator's own
 * provider reads it, so paying twenty affiliates is one upload instead of
 * twenty transfers typed by hand. The money leaves the creator's own account,
 * the creator confirms it in their own provider, and only then is it written
 * down here as paid.
 *
 * That is the whole difference from a platform that pays affiliates "for
 * you": those pay out of money they are already holding, which is why their
 * creators have to wait for a payout in the first place. Here the money never
 * left the creator, so there is nothing to wait for — only a file to hand to
 * the provider they already use.
 *
 * Two files are built, because the two providers do not read the same shape:
 *
 *   - PayPal Payouts, exactly as PayPal's own documentation writes it: no
 *     header row, the columns in their order, one currency per file, a
 *     period for the decimal in USD, CAD and GBP and a comma inside quotes
 *     for the rest, and at most 5000 rows. Uploaded to PayPal as it is.
 *   - a payout worksheet, with a header, for Wise and for a bank transfer.
 *     Wise will only read a file built from the template it gives you, so
 *     this one is for pasting into that template — and it leaves the
 *     recipient's name blank, because Marktmorgen never asks an affiliate for the
 *     name on their bank account and will not invent one.
 *
 * Nothing here decides what is owed: that is lib/affiliates.ts readBook, which
 * works it out against the refunds on the creator's Stripe account. Only
 * affiliates owed more than nothing, in the store's own currency, are in a
 * file — an affiliate whose sales were in a currency the store has since
 * changed away from is left out of the totals there, and so is left out here.
 */
import { createHash, randomBytes } from "node:crypto";
import { MAX_REFERENCE_LENGTH, type Affiliate, type Book, type Row, addPayoutOnce, payAddress } from "@/lib/affiliates";
import { csvCell, parseCsv } from "@/lib/csv";
import { decimalsOf, plainAmount } from "@/lib/money";
import type { Store } from "@/lib/store";
import { DataRoomError } from "@/lib/store-data";

/** PayPal reads at most this many rows from one file. */
export const MAX_BATCH_ROWS = 5000;

/** The providers a batch file can be built for. */
export type BatchProvider = "paypal" | "worksheet";

export type BatchLine = {
  affiliate: Affiliate;
  /** In the currency's smallest unit; always above zero. */
  cents: number;
};

/**
 * Who can be paid today, most owed first, capped at what one file holds.
 *
 * `payable`, not `owed`: a sale still inside the creator's wait is owed but
 * not yet payable, so that their refund window passes before the money leaves
 * them. A store that set no wait has the two equal, and this is the same list
 * it always was. `payable` can be below zero when refunds landed after a
 * payout; that is money to come back, not a payment, and is left out.
 */
export function owedLines(book: Book): BatchLine[] {
  return owedLinesWhere(book, () => true);
}

/**
 * The same, among the affiliates a batch can take (`include`), with the 5,000-row ceiling applied last (Codex X5 on
 * #4318): otherwise 5,000 larger balances nobody can send this time (on their way, or an address PayPal cannot take)
 * would fill the ceiling, and the next affiliate who can be paid would never be.
 */
export function owedLinesWhere(book: Book, include: (affiliate: Affiliate) => boolean): BatchLine[] {
  return book.rows
    .filter((row: Row) => row.payable > 0 && row.affiliate.status === "approved" && include(row.affiliate))
    .sort((a, b) => b.payable - a.payable)
    .slice(0, MAX_BATCH_ROWS)
    .map((row) => ({ affiliate: row.affiliate, cents: row.payable }));
}

/** What the whole batch comes to, in the currency's smallest unit. */
export function batchTotal(lines: BatchLine[]): number {
  return lines.reduce((sum, line) => sum + line.cents, 0);
}

/**
 * An amount the way PayPal's uploader reads it: "100.5" for the currencies
 * its documentation writes with a period, and "100,50" in quotes for the
 * rest. Following the documentation rather than guessing is the point — a
 * file it cannot read is worse than no file.
 */
function paypalAmount(cents: number, currency: string): string {
  const plain = plainAmount(cents, currency);
  const period = new Set(["USD", "CAD", "GBP"]);
  if (period.has(currency.toUpperCase())) return plain;
  return `"${plain.replace(".", ",")}"`;
}

/**
 * A cell a spreadsheet reads back as text, never as a formula: the platform's
 * one cell rule (lib/csv.ts csvCell), always quoted. The PayPal amount is built
 * apart (paypalAmount), and the currency and wallet columns are fixed words.
 */
function cell(value: string): string {
  return csvCell(value);
}

/**
 * The note that travels with each payment, so an affiliate opening their
 * PayPal knows what it is for without asking.
 */
export function payoutNote(store: Store): string {
  return `Affiliate commission from ${store.name}`.slice(0, 120);
}

/**
 * The PayPal Payouts file, exactly as PayPal documents it: recipient, amount,
 * currency, an id of the creator's own, the note, and the wallet. No header
 * row, because PayPal's own sample has none.
 */
export function paypalCsv(lines: BatchLine[], currency: string, note: string | ((line: BatchLine) => string)): string {
  const code = currency.toUpperCase();
  return (
    lines
      .map((line) =>
        [
          cell(payAddress(line.affiliate)),
          paypalAmount(line.cents, currency),
          code,
          cell(line.affiliate.code),
          cell(typeof note === "string" ? note : note(line)),
          "PAYPAL",
        ].join(","),
      )
      .join("\r\n") + "\r\n"
  );
}

/**
 * The worksheet, for Wise's own template and for a bank transfer. The name
 * column is deliberately empty: Wise wants the name on the recipient's bank
 * account, and Marktmorgen never asked the affiliate for it.
 */
export function worksheetCsv(lines: BatchLine[], currency: string, note: string | ((line: BatchLine) => string)): string {
  const code = currency.toUpperCase();
  const header = [
    "name",
    "email",
    "amount",
    "sourceCurrency",
    "targetCurrency",
    "amountCurrency",
    "paymentReference",
    "affiliate_code",
  ];
  const rows = lines.map((line) => [
    "",
    line.affiliate.email,
    plainAmount(line.cents, currency),
    code,
    code,
    "source",
    typeof note === "string" ? note : note(line),
    line.affiliate.code,
  ]);
  return [header, ...rows].map((row) => row.map(cell).join(",")).join("\r\n") + "\r\n";
}

/** The file for one provider, with the name it should be saved under. */
export function batchFile(
  provider: BatchProvider,
  lines: BatchLine[],
  store: Store,
  day: string,
): { body: string; filename: string } {
  // Each line's note ends with this file's own eight characters and the line's mark: what tells this payment from any other.
  const file = randomBytes(4).toString("hex");
  const paypal = provider === "paypal";
  const note = ({ affiliate, cents }: BatchLine) => `${payoutNote(store).slice(0, 90)}, payment ${file}${lineMark(store, file, affiliate.code, paypal ? payAddress(affiliate) : affiliate.email, cents)}`;
  return {
    body: (paypal ? paypalCsv : worksheetCsv)(lines, store.currency, note),
    filename: `${paypal ? "paypal" : "affiliate"}-payouts-${store.handle}-${day}.csv`,
  };
}

/**
 * Twelve hex characters that only a line of this store's, in its currency now, with these values has. The address counts
 * without an apostrophe before it: a cell gets one when its address starts with "+" or "-" (csvCell).
 */
function lineMark(store: Store, file: string, code: string, to: string, cents: number): string {
  return createHash("sha256").update(["payout-line", store.statsId, store.currency.toUpperCase(), file, code, to.replace(/^'+/, ""), cents].join("\n")).digest("hex").slice(0, 12);
}

/** One line of a file the creator says they paid: whose, how much, and the id its payout is written under. */
type PaidLine = { aff: string; cents: number; id: string };

/**
 * The lines of a file batchFile made for this store, either shape, as the creator chose it after paying (#4479): all of
 * them, or those left in it when the provider did not pay every one. Null when it has none, or any is not one of this
 * store's: another store's, one in a currency that the store has left, one whose amount, address or code was changed (a
 * spreadsheet that wrote "1,001" for 1001 yen), or one from before lines had a mark, which nothing tells from a payment
 * that is written down already. A payout's id is its line's mark, so the same line written down again writes nothing
 * (addPayoutOnce).
 */
export function readPaidFile(text: string, book: Book, store: Store): PaidLine[] | null {
  const { header, rows } = parseCsv(text, MAX_BATCH_ROWS + 1);
  const worksheet = header.includes("affiliate_code");
  if (rows.length > MAX_BATCH_ROWS) return null;
  const digits = decimalsOf(store.currency);
  const amountOf = new RegExp(digits ? `^\\d+(?:[.,]\\d{1,${digits}})?$` : "^\\d+$");
  const ids = new Map(book.rows.map((row) => [row.affiliate.code, row.affiliate.id]));
  const out = new Map<string, PaidLine>();
  for (const row of worksheet ? rows : [header, ...rows]) {
    const [to = "", amount = "", currency = "", code = "", note = ""] = worksheet ? [row[1], row[2], row[3], row[7], row[6]] : row;
    const aff = ids.get(code);
    if (!aff || currency !== store.currency.toUpperCase() || !amountOf.test(amount)) return null;
    const cents = Math.round(Number(amount.replace(",", ".")) * 10 ** digits);
    const [, file = "", mark] = /, payment ([0-9a-f]{8})([0-9a-f]{12})$/.exec(note) ?? [];
    const id = lineMark(store, file, code, to, cents);
    if (mark !== id) return null;
    out.set(id, { aff, cents, id });
  }
  return out.size ? [...out.values()] : null;
}

/**
 * Writes down a file the creator has just paid in their own provider: exactly its lines, never what the book owes at
 * this moment, which may be more (#4479). It is deliberately a second step, after the upload, and never automatic:
 * the file being downloaded proves nothing about money having moved, and a book that says "paid" when nobody was paid
 * is worse than one that says nothing.
 *
 * "already" when every line is in the book; "differs", with nothing written, when the lines are more than is owed now
 * (a refund, or a payout written down since) or a PayPal payment to that affiliate is on its way (`away`).
 */
export async function recordBatch(
  store: Store,
  book: Book,
  lines: PaidLine[],
  input: { date: string; reference: string },
  away: Set<string> = new Set(),
): Promise<{ written: number; cents: number } | "already" | "differs"> {
  const there = new Set(book.payouts.map((payout) => payout.id));
  const left = lines.filter((line) => !there.has(line.id));
  if (!left.length) return "already";
  const owed = new Map(book.rows.map((row) => [row.affiliate.id, row.owed]));
  for (const line of left) {
    const after = (owed.get(line.aff) ?? 0) - line.cents;
    if (after < 0 || away.has(line.aff)) return "differs";
    owed.set(line.aff, after);
  }
  const reference = input.reference.replace(/\s+/g, " ").trim().slice(0, MAX_REFERENCE_LENGTH);
  let [written, cents, held] = [0, 0, 0];
  for (const line of left) {
    const payout = { ...line, currency: store.currency, date: input.date, reference };
    // With the room full, the payout may be in the book since it was read, by another press: asked before it is refused.
    const got = await addPayoutOnce(store, payout, true).catch((error) => {
      if (error instanceof DataRoomError) return addPayoutOnce(store, payout);
      throw error;
    });
    if (got === "held") held += 1;
    if (got !== "written") continue;
    written += 1;
    cents += line.cents;
  }
  return held === left.length ? "already" : { written, cents };
}
