/**
 * "Where the money came from" is a table of what was kept, channel by channel, in 90 days. It had a row only for a
 * channel with a sale or a renewal in them, so what was given back or disputed under another one, of something sold
 * earlier, was in no row and no note, and the totals added up to more than was kept.
 *
 * The real panel, drawn on the server from synthetic figures; nothing outside is reached.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StatsPanel } from "@/components/stats-panel";
import { type StatsData, readStats, studioStats } from "@/lib/stats";
import { claimHandle, ensureStatsId, storeForEmail } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const OWNER = "refund-row@example.com";
type Row = StatsData["revenueBySource"][number];
const row = (source: string, cents: number, sales: number): Row => ({ source, cents, sales, renewalCents: 0, renewals: 0 });
const back = (source: string, cents: number) => ({ source, cents, refunds: 1, disputes: 1, count: 1 });

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "refund-row", "Refund Row Shop", "");
  await ensureStatsId(OWNER);
  const store = (await storeForEmail(OWNER))!;
  const stats = await readStats(store, Date.now());
  if (!stats) throw new Error("no stats");
  const base = studioStats(store, stats, null, "none", []);
  /** Each row of the table: its channel, and its total for 90 days. */
  let shown = "";
  const table = (own: Row[], refunds: unknown[], disputes: unknown[], whole = true) => {
    const none = { today: [], d7: [], d30: [], d90: [] };
    const data = { ...base, sales: "ok", salesFigures: "complete", salesComplete: true, cashflowComplete: whole, disputesComplete: true, revenueBySource: own, refunds: { ...none, d90: refunds }, disputes: { ...none, d90: disputes } } as unknown as StatsData;
    const html = renderToStaticMarkup(createElement(StatsPanel, { data, currency: "usd" } as never));
    shown = html;
    const at = html.indexOf("Refunds given in these 90 days") < 0 ? html.indexOf("Disputes opened in these 90 days") : html.indexOf("Refunds given in these 90 days");
    if (at < 0) return null;
    const body = html.slice(html.indexOf("<tbody>", at), html.indexOf("</tbody>", at));
    return body.split("<tr").slice(1).map((line) => {
      const cells = [...line.matchAll(/<t[hd][^>]*>(.*?)<\/t[hd]>/g)].map((cell) => cell[1].split(/<[^>]+>/).join(""));
      return [cells[0].toLowerCase(), cells[1], cells[cells.length - 2]];
    });
  };

  part("A channel with nothing sold in the 90 days");
  is("control: a refund under a channel that sold is in its row", table([row("instagram", 9000, 2)], [back("instagram", 500)], []), [["instagram", "2", "$85"]]);
  is("a refund has a row of its own", table([row("instagram", 9000, 2)], [back("instagram", 500), back("podcast", 900)], []), [["instagram", "2", "$85"], ["podcast", "0", "-$9"]]);
  is("a dispute too", table([row("instagram", 9000, 2)], [], [back("podcast", 700)]), [["instagram", "2", "$90"], ["podcast", "0", "-$7"]]);
  is("both under one channel are one row", table([row("instagram", 9000, 2)], [back("podcast", 900)], [back("podcast", 700)]), [["instagram", "2", "$90"], ["podcast", "0", "-$16"]]);
  is("with no sale at all, the table is still there", table([], [back("podcast", 900)], []), [["podcast", "0", "-$9"]]);
  is("a channel that sold keeps its place", table([row("instagram", 9000, 2), row("direct", 1000, 1)], [back("", 200)], [back("instagram", 300)]), [["instagram", "2", "$87"], ["direct or unknown", "1", "$8"]]);

  table([], [back("podcast", 900)], [], false);
  is("and when the readings are not whole, it is said that the table waits", shown.includes("The 90-day money-by-source table waits"), true);

  part("A dispute that matched no channel");
  const note = () => /Disputes we could not match to a channel are in no row: (\$[0-9]+) in these 90 days\./.exec(shown)?.[1] ?? null;
  is("is in no row, and the note says how much", [table([row("instagram", 9000, 2)], [], [back("unrecorded", 700)]), note()], [[["instagram", "2", "$90"]], "$7"]);
  const old = { ...row("unrecorded", 0, 0), renewalCents: 5000, renewals: 1 };
  is("is in the row of what was renewed with no channel, when there is one", [table([old], [], [back("unrecorded", 700)]), note()], [[["sold before channels were recorded", "0", "$43"]], null]);
  is("nothing unmatched: nothing said", [table([row("instagram", 9000, 2)], [back("instagram", 500)], []), note()], [[["instagram", "2", "$85"]], null]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
