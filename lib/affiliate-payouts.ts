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
import { randomBytes } from "node:crypto";
import { AFFILIATE_ID_PATTERN, type Affiliate, type Book, type Row, payAddress } from "@/lib/affiliates";
import { csvCell } from "@/lib/csv";
import { redisPipeline } from "@/lib/redis";
import type { Held } from "@/lib/redis-lock";
import { UnknownReplyError, repliesFor, stringList } from "@/lib/redis-reply";
import { TAKE_DATA } from "@/lib/store-data";
import { storeLiveFence } from "@/lib/store-live-cache";
import { plainAmount } from "@/lib/money";
import type { Store } from "@/lib/store";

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
export function paypalCsv(lines: BatchLine[], currency: string, note: string): string {
  const code = currency.toUpperCase();
  return (
    lines
      .map((line) =>
        [
          cell(payAddress(line.affiliate)),
          paypalAmount(line.cents, currency),
          code,
          cell(line.affiliate.code),
          cell(note),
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
export function worksheetCsv(lines: BatchLine[], currency: string, note: string): string {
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
    note,
    line.affiliate.code,
  ]);
  return [header, ...rows].map((row) => row.map(cell).join(",")).join("\r\n") + "\r\n";
}

/** The file for one provider, with the name it should be saved under: `tail` (payFileName) is how the studio names it. */
export function batchFile(
  provider: BatchProvider,
  lines: BatchLine[],
  store: Store,
  tail: string,
): { body: string; filename: string } {
  const note = payoutNote(store);
  if (provider === "paypal") {
    return {
      body: paypalCsv(lines, store.currency, note),
      filename: `paypal-payouts-${store.handle}-${tail}.csv`,
    };
  }
  return {
    body: worksheetCsv(lines, store.currency, note),
    filename: `affiliate-payouts-${store.handle}-${tail}.csv`,
  };
}

/**
 * A payout file the creator downloaded, kept so that writing it down as paid writes exactly what it paid (#4479): a
 * sale made after the download was not in it, stays owed and goes in the next file.
 *
 * One hash a store, a field a file under a random id. The same lines downloaded again, the PayPal file and the
 * worksheet, take the place of the file before. At most MAX_PAY_FILES are kept, the oldest let go first, each for
 * PAY_FILE_SECONDS from its own download. Every write is made while the request still holds the store's payout lock
 * (lib/paypal-payouts.ts) and the store is live, checked in the same step: a late one leaves nothing behind.
 */
export const PAY_FILE_SECONDS = 30 * 86_400;
export const MAX_PAY_FILES = 3;
export const payFilesKey = (statsId: string) => `nl:affpay:${statsId}`;

/** One kept file: hand-out and book-read start (ms), currency and lines (affiliate id, amount in the smallest unit). */
export type KeptPayFile = { at: number; readAt: number; currency: string; lines: { a: string; c: number }[] };
/** A file as it is kept: its text, and what it reads as (null: run out, or not a file). */
export type StoredPayFile = { id: string; raw: string; file: KeptPayFile | null };
/** A kept file as the studio lists it: never its addresses, only how its name ends, how many it pays and how much. */
export type HeldPayFile = { id: string; name: string; currency: string; people: number; cents: number };

const payFileCode = (id: string) => id.slice(0, 6).toUpperCase();
/** How a file's own name ends, and how the studio lists it: the day it was made, and a code no other kept file has. */
export const payFileName = (id: string, at: number) => `${new Date(at).toISOString().slice(0, 10)}-${payFileCode(id)}`;

const positive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

/** A kept file read exactly; null when it does not read as one (then it is never confirmed). */
export function parsePayFile(raw: string): KeptPayFile | null {
  let value: Partial<KeptPayFile> | null;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  const { at, readAt, currency, lines } = value ?? {};
  if (!positive(at) || !positive(readAt) || readAt > at || typeof currency !== "string" || !/^[a-z]{3}$/.test(currency)) return null;
  if (!Array.isArray(lines) || lines.length === 0 || lines.length > MAX_BATCH_ROWS) return null;
  if (!lines.every((line) => typeof line?.a === "string" && AFFILIATE_ID_PATTERN.test(line.a) && positive(line.c))) return null;
  return new Set(lines.map((line) => line.a)).size === lines.length ? { at, readAt, currency, lines } : null;
}

/** Every kept file of a store, newest first; UnknownReplyError when the reply is not a hash's field and value pairs. */
export async function readPayFiles(statsId: string, nowMs = Date.now()): Promise<StoredPayFile[]> {
  const reply = repliesFor(await redisPipeline([["HGETALL", payFilesKey(statsId)]]), 1);
  const flat = reply ? stringList(reply[0]) : null;
  if (!flat || flat.length % 2 !== 0) throw new UnknownReplyError("the payout files kept");
  const kept: StoredPayFile[] = [];
  for (let i = 0; i < flat.length; i += 2) {
    const file = /^[0-9a-f]{24}$/.test(flat[i]) ? parsePayFile(flat[i + 1]) : null;
    kept.push({ id: flat[i], raw: flat[i + 1], file: file && nowMs - file.at < PAY_FILE_SECONDS * 1000 ? file : null });
  }
  return kept.sort((x, y) => (y.file?.at ?? 0) - (x.file?.at ?? 0));
}

// Checked by both scripts before they write. KEYS[1], KEYS[2]: the store's live key and the erasing hash; KEYS[3]: the
// kept files; KEYS[4]: the payout lock. ARGV[1] to ARGV[3]: the store's fence (lib/live-fence.ts); ARGV[4]: the lock's
// token. 0: the store is gone or being erased; -1: its record cannot be read; 2: the lock is not ours.
const PAY_FILE_GUARD = `if redis.call("HGET", KEYS[2], ARGV[1]) then return 0 end
local live = redis.call("GET", KEYS[1])
if ARGV[2] == "" then
  if live ~= ARGV[3] then return 0 end
else
  if not live then return 0 end
  local ok, record = pcall(cjson.decode, live)
  if not ok or type(record) ~= "table" then return -1 end
  if record["statsId"] ~= ARGV[2] then return 0 end
end
if redis.call("GET", KEYS[4]) ~= ARGV[4] then return 2 end`;

/** ARGV[5] to ARGV[7]: the file's id, its text and its seconds; then the ids let go. 1: kept. */
export const KEEP_PAY_FILE = `-- marktmorgen:pay-file-keep:v1
${PAY_FILE_GUARD}
redis.call("HSET", KEYS[3], ARGV[5], ARGV[6])
redis.call("EXPIRE", KEYS[3], ARGV[7])
for i = 8, #ARGV do redis.call("HDEL", KEYS[3], ARGV[i]) end
return 1`;

/**
 * Writes a file down, whole, and lets it go. KEYS[5] to KEYS[7]: the affiliates, the payouts and the store's data room.
 * ARGV[5], ARGV[6]: the file's id and text; ARGV[7]: how many payouts the book had when it was checked; ARGV[8] to
 * ARGV[11]: the room's limit, month, slot and what the lines take; ARGV[12]: how many files are let go, then their ids;
 * then each line's affiliate, payout id and payout. The room's own answer: {1, total} written, {0, total} full. Or, with
 * nothing written or taken, the guard's answers, 3: the file or the payouts changed, or 4: an affiliate's record, which
 * nothing deletes while the store is live, is not there or does not read.
 */
export const WRITE_PAY_FILE = `-- marktmorgen:pay-file-write:v1
local function payFileRoom(limit, month, slot, size)
  local KEYS = {KEYS[7]}
  local ARGV = {limit, '0', month, 'a', slot, size}
${TAKE_DATA}
end
${PAY_FILE_GUARD}
if redis.call("HGET", KEYS[3], ARGV[5]) ~= ARGV[6] or redis.call("HLEN", KEYS[6]) ~= tonumber(ARGV[7]) then return 3 end
local first = 13 + tonumber(ARGV[12])
local ids, lines = {}, {}
for i = first, #ARGV, 3 do ids[#ids + 1], lines[#lines + 1], lines[#lines + 2] = ARGV[i], ARGV[i + 1], ARGV[i + 2] end
for from = 1, #ids, 1000 do
  local there = redis.call("HMGET", KEYS[5], unpack(ids, from, math.min(from + 999, #ids)))
  for i = 1, #there do
    local ok, person = pcall(cjson.decode, there[i] or "")
    if not ok or type(person) ~= "table" or person["id"] ~= ids[from + i - 1] or type(person["email"]) ~= "string" or type(person["code"]) ~= "string" then return 4 end
  end
end
local taken = payFileRoom(ARGV[8], ARGV[9], ARGV[10], ARGV[11])
if taken[1] ~= 1 then return taken end
for from = 1, #lines, 1000 do redis.call("HSET", KEYS[6], unpack(lines, from, math.min(from + 999, #lines))) end
redis.call("HDEL", KEYS[3], unpack(ARGV, 13, first - 1))
return taken`;

/** The keys and first arguments of both scripts, for a store and the payout lock held. */
export async function payFileGuard(store: Store, held: Held): Promise<{ keys: string[]; args: string[] }> {
  const { live, erasing, field, statsId, ref } = await storeLiveFence(store);
  if (!store.statsId || statsId === null) throw new Error("a payout file needs a store that can be told from another");
  return { keys: [live, erasing, payFilesKey(store.statsId), held.key], args: [field, statsId, ref, held.token] };
}

/**
 * Keeps the lines of a file about to be handed out; null when the lock was lost, and then nothing is kept. Throws when
 * Redis does not confirm it: a file that could never be written down is not handed out.
 */
export async function keepPayFile(store: Store, held: Held, lines: BatchLine[], readAt: number, nowMs = Date.now()): Promise<{ id: string; at: number } | null> {
  if (!positive(readAt) || !positive(nowMs) || readAt > nowMs) throw new Error("a payout file needs a known book read time");
  const { keys, args } = await payFileGuard(store, held);
  const file: KeptPayFile = { at: nowMs, readAt, currency: store.currency, lines: lines.map((line) => ({ a: line.affiliate.id, c: line.cents })) };
  const paying = (one: KeptPayFile) => JSON.stringify([one.currency, one.lines]);
  const kept = await readPayFiles(store.statsId as string, nowMs);
  const stay = kept.filter((one) => one.file && paying(one.file) !== paying(file)).slice(0, MAX_PAY_FILES - 1);
  const drop = kept.filter((one) => !stay.includes(one)).map((one) => one.id);
  let id = "";
  do id = randomBytes(12).toString("hex");
  while (stay.some((one) => payFileCode(one.id) === payFileCode(id)));
  const answer = repliesFor(await redisPipeline([["EVAL", KEEP_PAY_FILE, keys.length, ...keys, ...args, id, JSON.stringify(file), PAY_FILE_SECONDS, ...drop]]), 1)?.[0];
  if (answer === 2) return null;
  if (answer !== 1) throw new UnknownReplyError("a payout file kept");
  return { id, at: nowMs };
}

/** The files a store downloaded and has not written down, newest first; null when they cannot be read. */
export async function heldPayFiles(store: Store): Promise<HeldPayFile[] | null> {
  if (!store.statsId) return [];
  const kept = await readPayFiles(store.statsId).catch((error) => console.error("reading the payout files kept failed", error));
  if (!kept) return null;
  return kept.flatMap(({ id, file }) => (file ? [{ id, name: payFileName(id, file.at), currency: file.currency, people: file.lines.length, cents: file.lines.reduce((sum, line) => sum + line.c, 0) }] : []));
}
