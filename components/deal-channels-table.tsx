import type { Deal, Stage } from "@/lib/crm-rules";
import { StudioEmptyState } from "@/components/empty-state";
import { type DealChannels, dealTotals, dealsByChannel } from "@/lib/deal-channels";
import { formatMoney } from "@/lib/money";
import { buyerLedger } from "@/lib/segments";
import { countLedger } from "@/lib/person-agenda-read";
import type { Store } from "@/lib/store";

/**
 * Reads the buyers' ledger (lib/segments.ts: its copy, when one can be kept,
 * lasts an hour, and reading it again from the creator's Stripe account can
 * take half a minute) and draws the table. The deals page puts it in a Suspense boundary, so the
 * board does not wait for it. A ledger that cannot be read shows a plain line
 * in the table's place, with the studio requests the try took, which are not
 * given back.
 */
export async function DealChannelsLoader({ store, deals, stages }: { store: Store; deals: readonly Deal[]; stages: readonly Stage[] }) {
  // Counted as studio requests before anything big is read, as every other reader of the ledger does (board #5285,
  // row #2270): when they cannot be counted, Stripe is not read and the table says why.
  // Only for a deal that names somebody: with none, no buyer is looked up and every row is the same. Only the line
  // about sales that could not all be read is left out, and it says nothing about these deals.
  if (!deals.some((deal) => deal.email.trim())) return <DealChannelsTable result={dealsByChannel(deals, stages, () => null)} currency={store.currency} />;
  const counting = countLedger(store);
  const took = { units: 0 };
  const count = async (units: number) => {
    const counted = await counting.count(units);
    if (counted) took.units += units;
    return counted;
  };
  const ledger = await buyerLedger(store, count).catch(() => null);
  const result = ledger ? dealsByChannel(deals, stages, (email) => ledger.buyers.get(email)?.channel ?? null, ledger.partial) : null;
  return <DealChannelsTable result={result} currency={store.currency} note={counting.said.message} took={took.units} unsure={counting.said.unsure} />;
}

/** What the page shows while the ledger is read. */
export function DealChannelsWaiting() {
  return (
    <section aria-labelledby="deal-channels-title" className="mt-10">
      <h2 id="deal-channels-title" className="t-h3">
        What your deals are worth, by where people came from
      </h2>
      <p className="mt-4 text-ink-soft" role="status">
        Reading your sales to see where each person first came from…
      </p>
    </section>
  );
}

/**
 * What the store's deals are worth by where their person first came from
 * (639 [GL7](9), lib/deal-channels.ts), drawn on the server under the deals
 * board. A table with a caption and row and column headers, so a screen
 * reader says each figure with its channel and its kind; the words say what
 * the numbers are and are not.
 */
export function DealChannelsTable({ result, currency, note, took = 0, unsure = false }: { result: DealChannels | null; currency: string; note?: string; took?: number; unsure?: boolean }) {
  // After a count that was refused or not confirmed (`note`), more than `took` may have stayed counted.
  const used = took > 0
    ? ` This try used ${note ? "at least " : ""}${took} of your studio requests, and opening this page again can use as many or more.`
    : unsure ? " This try may still have used some of your studio requests." : "";
  return (
    <section aria-labelledby="deal-channels-title" className="mt-10">
      <h2 id="deal-channels-title" className="t-h3">
        What your deals are worth, by where people came from
      </h2>
      <p className="mt-2 max-w-2xl text-ink-soft">
        Each deal counts under the channel its person first bought from here. Someone who has not bought yet is never given a channel.
      </p>
      {result === null ? (
        <p className="mt-4 text-ink-soft" role="status">
          {note
            ? `${note} This table is not shown; your deals are all still here.${used}`
            : `Your sales could not be read just now, so this table is not shown. ${took > 0 ? "Your deals are all still here." : "Your deals are all still here; open this page again in a few minutes."}${used}`}
        </p>
      ) : result.rows.length === 0 ? (
        <StudioEmptyState title="No deals yet" body="Once you add some, this shows which channels bring the people your deals are with." className="mt-4" />
      ) : (
        <ChannelRows result={result} currency={currency} />
      )}
    </section>
  );
}

function ChannelRows({ result, currency }: { result: DealChannels; currency: string }) {
  const money = (cents: number) => formatMoney(cents, currency);
  const total = dealTotals(result);
  const cell = (tally: { deals: number; cents: number }) => `${tally.deals} · ${money(tally.cents)}`;
  return (
    <>
      <div className="mt-4 overflow-x-auto" tabIndex={0} role="region" aria-label="Deals by channel, as a table">
        <table className="w-full min-w-[32rem] text-left text-sm">
          <caption className="sr-only">Your deals&apos; count and value by the channel their person first came from</caption>
          <thead>
            <tr className="text-ink-soft">
              {["Where they came from", "Open", "Won", "Lost"].map((label) => (
                <th key={label} scope="col" className="py-2 pr-4 font-semibold">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {result.rows.map((row) => (
              <tr key={row.key} className="border-t border-line">
                <th scope="row" className="py-2 pr-4 font-semibold text-ink [overflow-wrap:anywhere]">
                  {row.name}
                </th>
                {(["open", "won", "lost"] as const).map((kind) => (
                  <td key={kind} className="py-2 pr-4 tabular-nums text-ink-soft">
                    {cell(row[kind])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t-2 border-line">
              <th scope="row" className="py-2 pr-4 font-semibold text-ink">
                All deals
              </th>
              {(["open", "won", "lost"] as const).map((kind) => (
                <td key={kind} className="py-2 pr-4 font-semibold tabular-nums text-ink">
                  {cell(total[kind])}
                </td>
              ))}
            </tr>
          </tfoot>
        </table>
      </div>
      <p className="mt-2 text-sm text-ink-soft">
        {`Each figure is the number of deals, then the values recorded on them, in ${currency.toUpperCase()}. Nothing is weighted or forecast. A buyer's channel is the tag on the page of their first checkout, not every visit before it.`}
        {result.unplaced > 0 ? ` ${result.unplaced} ${result.unplaced === 1 ? "deal is" : "deals are"} on a stage that no longer exists and ${result.unplaced === 1 ? "is" : "are"} not counted.` : ""}
        {result.partial ? " Some of your sales could not be read, so a buyer's channel may be missing here, and someone not found among them is counted under \u201cNot known yet\u201d, not as not having bought." : ""}
      </p>
    </>
  );
}
