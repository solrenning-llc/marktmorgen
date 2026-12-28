/**
 * Reading the spreadsheets creators bring from other platforms, and writing
 * the ones we hand back.
 *
 * A file exported by Stan, Gumroad, Kajabi, Mailchimp, Excel or Google Sheets
 * can arrive in any of a handful of shapes, and every one of them has to read
 * the same:
 *
 *   - a byte-order mark at the start (Excel's "CSV UTF-8" writes one), which
 *     is dropped rather than read as part of the first column's name;
 *   - commas, semicolons (Excel in much of Europe) or tabs between cells —
 *     whichever the first line uses outside quotes, unless the file starts
 *     with Excel's "sep=;" line naming it, which is then dropped (it is not
 *     the header, and not a row toward any limit);
 *   - cells in double quotes, holding the separator, line breaks, or a quote
 *     written twice ("") for one;
 *   - lines ending in \r\n, \n or \r, and blank lines, which are skipped.
 *
 * It reads text, not bytes: the page decodes the file's bytes first
 * (decodeCsvBytes: UTF-8, UTF-16 or Windows-1252, as the file was written),
 * so accented names and every alphabet come through as typed.
 *
 * A cell we write back into a spreadsheet — an error report, an export — is
 * always quoted, and one that begins with =, +, -, @ or a tab (after any
 * spaces) gets a ' in front, so a spreadsheet shows it as text instead of
 * running it as a formula. A name like "=HYPERLINK(...)" in a creator's own
 * file never becomes a link in the report we give them.
 *
 * Pure, so the studio's own screen and the server read a file the same way.
 */

export type Separator = "," | ";" | "\t";

export type ParsedCsv = {
  /** The first row, as the file names its columns. */
  header: string[];
  /** Every other row that has anything in it, in order. */
  rows: string[][];
  /** What the cells were separated by. */
  separator: Separator;
  /** The row number each row had in the file, counting the header as 1, for reports. */
  lines: number[];
  /** Whether rows past `maxRows` were left unread. */
  truncated: boolean;
  /**
   * The file's line where a quoted cell opened and never closed, or null. Such a
   * cell holds the rest of the file, or every row to the next quoted cell, whose own
   * opening mark ends it: rows are not whole, and a caller refuses the file.
   */
  unclosedQuote: number | null;
};

/**
 * A file's bytes as text, the way the spreadsheet that wrote them meant them:
 * UTF-16 when a byte-order mark says so (Excel's "Unicode Text"); UTF-8 when
 * the bytes are UTF-8, with or without Excel's byte-order mark; and otherwise
 * Windows-1252, the code page Excel's "CSV (Comma delimited)" is written in
 * across the Americas and Western Europe. Read as UTF-8, every accented
 * letter of such a file became the replacement character ("Jos� Concei��o").
 * A byte-order mark is dropped in each case.
 */
export function decodeCsvBytes(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

/**
 * How many of each separator the first `most` lines with anything in them have, outside quotes. A quote opens only at
 * a cell's start, as parseCsv reads it ("5\"" is an inch mark), and one that never closes still leaves its line counted.
 */
function separatorCounts(text: string, most: number): Record<Separator, number>[] {
  const lines: Record<Separator, number>[] = [];
  let counts: Record<Separator, number> = { ",": 0, ";": 0, "\t": 0 };
  let blank = true;
  let quoted = false;
  let start = true;
  for (let i = 0; i < text.length && lines.length < most; i += 1) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') continue;
      if (text[i + 1] === '"') i += 1;
      else quoted = false;
    } else if (c === "\n" || c === "\r") {
      if (!blank) lines.push(counts);
      counts = { ",": 0, ";": 0, "\t": 0 };
      blank = true;
      start = true;
    } else if (c === "," || c === ";" || c === "\t") {
      counts[c] += 1;
      blank = false;
      start = true;
    } else if (c.trim()) {
      blank = false;
      quoted = start && c === '"';
      start = false;
    }
  }
  if (!blank) lines.push(counts);
  return lines;
}

/**
 * The separator a file uses: the one its first line has most of, outside
 * quotes. A tie (a header such as "Email;Name, as typed")
 * is settled by the lines below: the one that gives as many cells on them as
 * on the first line, and the first of comma, semicolon and tab when they cannot tell.
 */
export function detectSeparator(text: string): Separator {
  const [first, ...below] = separatorCounts(text, 6);
  const counts = first ?? { ",": 0, ";": 0, "\t": 0 };
  const most = Math.max(counts[","], counts[";"], counts["\t"]);
  if (most === 0) return ",";
  const steady = (sep: Separator) => below.filter((line) => line[sep] === counts[sep]).length;
  const tied = ([",", ";", "\t"] as const).filter((sep) => counts[sep] === most);
  return tied.reduce((best, sep) => (steady(sep) > steady(best) ? sep : best));
}

/**
 * Reads a CSV file's text. `maxRows` stops reading after that many rows
 * below the header, so a file far past a limit is not held whole; a file
 * that is longer says so with `truncated`.
 */
export function parseCsv(input: string, maxRows = Number.POSITIVE_INFINITY): ParsedCsv {
  const unmarked = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  // Excel's "sep=;" first line names the separator; dropped, the file's own line numbers kept.
  const hint = /^sep=([,;\t])(?:\r\n|\r|\n|$)/i.exec(unmarked);
  const text = hint ? unmarked.slice(hint[0].length) : unmarked;
  const separator = hint ? (hint[1] as Separator) : detectSeparator(text);
  const all: string[][] = [];
  const lines: number[] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let line = hint ? 2 : 1;
  let rowLine = line;
  let truncated = false;
  let quoteLine = 0;
  let broken: number | null = null;
  const endRow = () => {
    row.push(cell);
    cell = "";
    // A line with nothing in any cell is not a row.
    if (row.some((value) => value.trim() !== "")) {
      all.push(row);
      lines.push(rowLine);
    }
    row = [];
  };
  let i = 0;
  for (; i < text.length; i += 1) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          quoted = false;
          // A cell over several lines whose mark has more text after it, past any blank but a separator: it was another
          // cell's first, or stands inside the words. Either way the cell does not close where it ends. One followed by
          // another separator, in a cell that holds none of the one read, may close there: the one read may be wrong.
          let next = i + 1;
          let other = false;
          for (; text[next] !== separator && (text[next] === " " || text[next] === "\t"); next += 1) other ||= text[next] === "\t";
          other ||= text[next] === "," || text[next] === ";";
          const closes = next >= text.length || [separator, "\n", "\r"].includes(text[next]) || (other && !cell.includes(separator));
          if (line > quoteLine && !closes) broken ??= quoteLine;
        }
      } else {
        if (c === "\n" || (c === "\r" && text[i + 1] !== "\n")) line += 1;
        cell += c;
      }
      continue;
    }
    if (c === '"' && cell.trim() === "") {
      // A quote opens a cell only at its start; spaces before it are dropped.
      cell = "";
      quoted = true;
      quoteLine = line;
    } else if (c === separator) {
      row.push(cell);
      cell = "";
    } else if (c === "\r" || c === "\n") {
      if (c === "\r" && text[i + 1] === "\n") i += 1;
      endRow();
      line += 1;
      rowLine = line;
      // One row past the limit is read, to know that there are more.
      if (all.length > maxRows + 1) break;
    } else {
      cell += c;
    }
  }
  if (!truncated && (cell !== "" || row.length > 0)) endRow();
  if (all.length > maxRows + 1) {
    all.length = maxRows + 1;
    lines.length = maxRows + 1;
    truncated = true;
  }
  const [header = [], ...rows] = all;
  const [, ...rowLines] = lines;
  // Still in quotes at the end of the text read: the rest of the file went into one cell.
  const unclosedQuote = broken ?? (quoted ? quoteLine : null);
  return { header: header.map((h) => h.trim()), rows, separator, lines: rowLines, truncated, unclosedQuote };
}

/** One cell as a spreadsheet will read it back: quoted, and never a formula. */
export function csvCell(value: string | number): string {
  const text = String(value);
  const safe = /^[\s]*[=+\-@]/.test(text) || /^[\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function csvLine(values: (string | number)[]): string {
  return values.map(csvCell).join(",");
}

/**
 * The column a file most likely means for one field, from its header: the
 * first whose name matches one of `names` exactly (ignoring case, spaces,
 * dashes and underscores), then the first that contains one. -1 for none.
 */
export function guessColumn(header: string[], names: string[]): number {
  const squash = (s: string) => s.toLowerCase().replace(/[\s_\-.]+/g, "");
  const heads = header.map(squash);
  const wanted = names.map(squash);
  for (const name of wanted) {
    const at = heads.indexOf(name);
    if (at >= 0) return at;
  }
  for (const name of wanted) {
    const at = heads.findIndex((h) => h.includes(name));
    if (at >= 0) return at;
  }
  return -1;
}

/**
 * What a consent column says, in the words the platforms write it in:
 * yes, no, or not understood. An empty cell is a no: nobody is written to
 * because a cell was left blank.
 */
export function readConsent(raw: string): "yes" | "no" | "unknown" {
  const value = raw.trim().toLowerCase().replace(/[\s_-]+/g, " ");
  if (value === "") return "no";
  const yes = ["yes", "y", "true", "1", "x", "✓", "✔", "opted in", "opt in", "optin", "subscribed", "agreed", "consented", "confirmed", "accepted", "granted", "marketing", "on"];
  const no = ["no", "n", "false", "0", "opted out", "opt out", "optout", "unsubscribed", "not subscribed", "declined", "refused", "denied", "off", "none", "pending", "cleaned", "bounced", "non subscribed", "nonsubscribed"];
  if (yes.includes(value)) return "yes";
  if (no.includes(value)) return "no";
  return "unknown";
}
