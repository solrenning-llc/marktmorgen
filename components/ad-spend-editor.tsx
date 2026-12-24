"use client";

import { useRef, useState } from "react";
import { toast } from "@/components/toast";
import { type AdSpend, typedOverlap } from "@/lib/ad-spend-rules";
import { formatMoney } from "@/lib/money";
import type { MetaAdsView } from "@/lib/meta-ads";
import { channelName } from "@/lib/channel-names";

/** The same as META_READ_PAUSED in lib/integration-pause.ts (232 [CA1] 4b3), written here so this browser file stays free of server code. */
const READ_PAUSED = "Reading it waits while your plan's renewal is unpaid or a payment for it is disputed, and starts again on its own once the payment is recorded or the dispute is won.";

function shortDay(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

/** The smallest units of an amount typed in the store's currency: "12.50" is 1250 cents, "¥500" in yen is 500. */
function toCents(raw: string, currency: string): number {
  const digits = raw.replace(/[^0-9.,]/g, "").replace(/,(?=\d{3}(\D|$))/g, "").replace(",", ".");
  const value = Number(digits);
  if (!Number.isFinite(value) || value <= 0) return 0;
  const decimals = new Intl.NumberFormat("en-US", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  return Math.round(value * 10 ** decimals);
}

/** A new operation id for one add (OP in lib/ad-spend.ts): 32 hex characters from the browser's random source. */
function newOperation(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The operation of an add (Codex Z on #2924): the one before while the add is tried again unchanged (`body`), so a
 * try that did land is never counted twice (lib/ad-spend.ts), and a new one for a new add.
 */
export function addOperation(before: { op: string; body: string } | null, body: string): { op: string; body: string } {
  return before?.body === body ? before : { op: newOperation(), body };
}

/** The same as META_SPEND_UNREAD in lib/ad-spend.ts, written here so this browser file stays free of server code. */
const META_UNREAD = "Ad spend from your Meta ad account could not be read just now, so the figures that use ad spend are not shown. Reload to try again.";

const REASONS: Record<string, string> = {
  unread: "That could not be confirmed just now. Try again without changing anything: nothing is ever added twice.",
  channel: "Choose where the ad ran.",
  amount: "Type what you spent, more than zero.",
  days: "Check the days: the first before the last, not in the future, and no more than 400 days apart.",
  currency: "Your store's currency changed. Reload this page, then add it again.",
  // A removal the server could not confirm: the line may still be saved and counted.
  unconfirmed: "We could not confirm this line was removed. It may still count. Try again.",
};

/** What the editor says while saved entries cannot be read (lib/ad-spend.ts, UnreadableSpendsError): never a guessed amount. */
function unreadableWords(count: number): string {
  return count === 1
    ? "1 saved entry could not be read, so its amount is unknown. Until it is removed, nothing new can be added and the figures that use ad spend are incomplete."
    : `${count} saved entries could not be read, so their amounts are unknown. Until they are removed, nothing new can be added and the figures that use ad spend are incomplete.`;
}

/** "October 13", for a day in UTC. */
function longDay(seconds: number): string {
  return new Date(seconds * 1000).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
}

/**
 * The store's Meta ad account (lib/meta-ads.ts): connect it, choose which
 * account is read, see when it was last read, disconnect. Shown only where
 * the deployment has a Meta app.
 */
function MetaAds({
  meta,
  lines,
  canConnect,
  pin,
  onChosen,
}: {
  meta: MetaAdsView;
  lines: AdSpend[];
  canConnect: boolean;
  pin: string;
  onChosen: (meta: MetaAdsView, spends: AdSpend[], metaUnread: boolean) => void;
}) {
  const [pick, setPick] = useState(meta.account?.id ?? meta.accounts.find((a) => a.currency === meta.currency)?.id ?? meta.accounts[0]?.id ?? "");
  const [busy, setBusy] = useState(false);
  const read = meta.read;
  // Only the lines in the store's currency are counted with what the creator types (#4704).
  const counted = lines.filter((line) => line.currency === meta.currency.toLowerCase());
  const soon = meta.expires > 0 && meta.expires * 1000 - nowMs() < 10 * 86_400_000;
  const connectForm = (label: string) =>
    canConnect ? (
      <form method="post" action={`/api/integrations/meta/start${pin}`} className="mt-2">
        <button type="submit" className="btn btn-secondary btn-sm">{label}</button>
      </form>
    ) : (
      <p className="mt-1 text-xs text-ink-soft">The store&apos;s owner or an Admin can connect it.</p>
    );

  async function choose() {
    setBusy(true);
    try {
      const response = await fetch("/api/store/meta-ads", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "account", id: pick }) });
      const answer = (await response.json().catch(() => ({}))) as { ok?: boolean; meta?: MetaAdsView; spends?: AdSpend[]; spendsUnread?: boolean };
      if (answer.ok && answer.meta && answer.spends) {
        onChosen(answer.meta, answer.spends, answer.spendsUnread === true);
        toast(answer.meta.readPaused ? `Chosen. ${READ_PAUSED}` : answer.meta.read?.day ? "Read from Meta." : "Chosen. It is read within the hour.");
      } else toast("That did not save. Try again.");
    } catch {
      toast("That did not save. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="mt-3 rounded-[10px] bg-white px-3 py-3 ring-1 ring-line" aria-labelledby="meta-ads-title" data-meta-ads>
      <h4 id="meta-ads-title" className="font-semibold text-ink">Read from your Meta ad account</h4>
      {!meta.connected ? (
        <>
          <p className="mt-1 text-xs text-ink-soft">
            Connect it and your numbers read what each campaign spent on Facebook, Instagram and Threads, day by day, once a
            day, instead of you typing it. Only what was spent is read: nothing about who saw or clicked your ads.
          </p>
          {connectForm("Connect Meta ads")}
        </>
      ) : meta.broken ? (
        <>
          <p className="mt-1 text-xs text-ink" role="status">{`Not read any more: ${meta.broken}. What was read before stays in your numbers.`}</p>
          {connectForm("Connect Meta ads again")}
        </>
      ) : !meta.account ? (
        <>
          <p className="mt-1 text-xs text-ink-soft">Your Meta login can read more than one ad account. Choose the one to read.</p>
          {canConnect ? (
            <div className="mt-2 flex flex-wrap items-end gap-2">
              <label className="min-w-0">
                <span className="field-label">Ad account</span>
                <select className="field mt-1 min-w-0 max-w-full py-2" value={pick} onChange={(e) => setPick(e.target.value)}>
                  {meta.accounts.map((a) => (
                    <option key={a.id} value={a.id}>{`${a.name || a.id} (${a.currency.toUpperCase()})`}</option>
                  ))}
                </select>
              </label>
              <button type="button" className="btn btn-secondary btn-sm" disabled={busy || !pick} onClick={() => void choose()}>
                Read this account
              </button>
            </div>
          ) : (
            <p className="mt-1 text-xs text-ink-soft">The store&apos;s owner or an Admin chooses it.</p>
          )}
        </>
      ) : (
        <>
          <p className="mt-1 text-xs text-ink">
            {`${meta.account.name || meta.account.id} (${meta.account.currency.toUpperCase()}). `}
            {read?.problem === "currency"
              ? `Not read: this ad account pays in ${meta.account.currency.toUpperCase()} and your store sells in ${meta.currency.toUpperCase()}, and no exchange rate is guessed.${meta.accounts.length > 1 ? " Choose an account in your store's currency below." : ""}`
              : read?.day
                ? `Read ${longDay(read.at)}: ${formatMoney(read.cents, meta.account.currency)} over the last 30 days${read.campaigns ? `, ${read.campaigns === 1 ? "1 campaign" : `${read.campaigns} campaigns`}` : ""}.${meta.readPaused ? ` ${READ_PAUSED}` : " Read again once a day."}${!meta.readPaused && read.problem === "big" ? " The last try found more ad lines over 30 days than one reading can take; it tries again tomorrow." : !meta.readPaused && read.problem ? " The last try did not reach Meta; it tries again within a few hours." : ""}`
                : meta.readPaused
                  ? READ_PAUSED
                  : read?.problem === "big"
                    ? "Not read yet: this ad account has more ad lines over 30 days than one reading can take. It tries again tomorrow."
                    : read?.problem
                    ? "Meta could not be read yet; it tries again within a few hours."
                    : "Read for the first time within the hour."}
          </p>
          {counted.length ? (
            <p className="mt-1 text-xs text-ink-soft">
              {`Its lines are counted with what you type, on ${together([...new Set(counted.map((l) => channelName(l.channel)))])}. Each campaign's name is matched to your posts and campaigns as a utm_campaign is: tag your ads' links in Ads Manager with `}
              <code className="text-[11px]">{"utm_source={{site_source_name}}&utm_campaign={{campaign.name}}"}</code>
              {" and each campaign gets its own row."}
            </p>
          ) : null}
          {soon ? <p className="mt-1 text-xs text-ink" role="status">{`Meta asks for the permission again every 60 days or so: connect again before ${longDay(meta.expires)} to keep it read.`}</p> : null}
          {canConnect ? (
            <div className="mt-2 flex flex-wrap items-end gap-2">
              {meta.accounts.length > 1 ? (
                <>
                  <label className="min-w-0">
                    <span className="field-label">Ad account</span>
                    <select className="field mt-1 min-w-0 max-w-full py-2" value={pick} onChange={(e) => setPick(e.target.value)}>
                      {meta.accounts.map((a) => (
                        <option key={a.id} value={a.id}>{`${a.name || a.id} (${a.currency.toUpperCase()})`}</option>
                      ))}
                    </select>
                  </label>
                  <button type="button" className="btn btn-ghost btn-sm" disabled={busy || pick === meta.account.id} onClick={() => void choose()}>
                    Read this one instead
                  </button>
                </>
              ) : null}
              {soon ? (
                <form method="post" action={`/api/integrations/meta/start${pin}`}>
                  <button type="submit" className="btn btn-secondary btn-sm">Connect again</button>
                </form>
              ) : null}
            </div>
          ) : null}
        </>
      )}
      {meta.connected && canConnect ? (
        <form method="post" action={`/api/integrations/meta/disconnect${pin}`} className="mt-2">
          <button type="submit" className="btn btn-ghost btn-sm">Disconnect Meta ads</button>
          <span className="ml-2 text-xs text-ink-soft">Gives the permission back to Meta and deletes what was read.</span>
        </form>
      ) : null}
    </section>
  );
}

/** "Facebook", "Facebook and Instagram", "Facebook, Instagram and Threads". */
function together(names: string[]): string {
  return names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The time now, read outside rendering's rules. */
function nowMs(): number {
  return Date.now();
}

/**
 * What the creator spent on ads (lib/ad-spend-rules.ts), typed in by them:
 * where it ran, the post or campaign if they want it on that row too, the
 * amount and the days; and, where the store connected its Meta ad account,
 * what that account spent, read once a day (lib/meta-ads.ts). Each
 * channel's row then says what was left.
 */
export function AdSpendEditor({
  spends,
  onChange,
  channels,
  currency,
  today,
  meta: metaGiven = null,
  canConnectMeta = false,
  pin = "",
  spendsUnread = false,
}: {
  spends: AdSpend[];
  /** Meta's lines could not be read when `spends` was: they are left out, and the editor says so. */
  spendsUnread?: boolean;
  /** Every line as the server answered it, and whether Meta's were unread then (the panel leaves out the figures). */
  onChange: (spends: AdSpend[], metaUnread: boolean) => void;
  /** The channels the numbers know, offered first. */
  channels: { value: string; label: string }[];
  currency: string;
  today: string;
  /** The store's Meta ad account; null where the deployment has no Meta app. */
  meta?: MetaAdsView | null;
  canConnectMeta?: boolean;
  pin?: string;
}) {
  const [meta, setMeta] = useState(metaGiven);
  const [metaUnread, setMetaUnread] = useState(spendsUnread);
  /** The add being tried and its operation id: the same id while it is tried again unchanged, a new one for a new add. */
  const adding = useRef<{ op: string; body: string } | null>(null);
  const typed = spends.filter((s) => s.source !== "meta");
  const fromMeta = spends.filter((s) => s.source === "meta");
  const overlap = typedOverlap(typed, fromMeta);
  const [open, setOpen] = useState(Boolean(metaGiven?.connected && !metaGiven.account && !metaGiven.broken));
  const [channel, setChannel] = useState(channels[0]?.value ?? "instagram");
  const [other, setOther] = useState("");
  const [campaign, setCampaign] = useState("");
  const [amount, setAmount] = useState("");
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState(today);
  const [busy, setBusy] = useState(false);
  // Saved entries that could not be read, as the server counted them; removed only by their keys, on the creator's word.
  const [unreadable, setUnreadable] = useState(0);
  const money = (cents: number) => formatMoney(cents, currency);
  // A line kept in another currency is written in its own; one kept before currencies were is only a number, never a
  // guess (#4704): not even its decimals are known, so both readings of what was typed are written. Neither is counted with this store's money, and the row says so.
  const plain = (cents: number, like: string) => formatMoney(cents, like).replace(/[^\d.,]/g, "");
  const written = (spend: AdSpend) => (spend.currency ? formatMoney(spend.cents, spend.currency) : `${plain(spend.cents, "usd")}, or ${plain(spend.cents, "jpy")} in a currency without cents (currency not saved)`);
  const counts = (spend: AdSpend) => spend.currency === currency.toLowerCase();
  const others = [...new Set(fromMeta.filter((s) => !counts(s)).map((s) => (s.currency ? s.currency.toUpperCase() : "a currency we did not save")))];

  async function send(body: Record<string, unknown>, done: string) {
    setBusy(true);
    try {
      const response = await fetch("/api/store/spend", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const answer = (await response.json().catch(() => ({}))) as { ok?: boolean; spends?: AdSpend[]; spendsUnread?: boolean; error?: string; unreadable?: unknown };
      if (answer.ok && answer.spends) {
        onChange(answer.spends, answer.spendsUnread === true);
        setMetaUnread(answer.spendsUnread === true);
        setUnreadable(0);
        toast(done);
        return true;
      }
      const count = typeof answer.unreadable === "number" && Number.isSafeInteger(answer.unreadable) && answer.unreadable > 0 ? answer.unreadable : 0;
      setUnreadable(count);
      toast(count ? "That did not save, because a saved entry could not be read. See the note in this section." : (REASONS[answer.error ?? ""] ?? "That did not save. Try again."));
    } catch {
      toast("That could not be confirmed. Check your connection and try again without changing anything.");
    } finally {
      setBusy(false);
    }
    return false;
  }

  return (
    <details className="mt-3 rounded-[12px] bg-paper px-4 py-3 text-sm ring-1 ring-line" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="cursor-pointer py-3 font-semibold text-ink">
        {typed.length ? `What you spent on ads (${typed.length})` : meta?.connected ? "What you spent on ads" : "Add what you spent on ads"}
        {meta?.connected && !meta.broken && meta.account ? <span className="ml-1.5 font-normal text-ink-soft">· read from Meta</span> : null}
      </summary>
      <p className="mt-2 text-xs text-ink-soft">
        Type what an ad, a sponsored post or a promotion cost, and the days it ran. Each channel&apos;s row then shows what was
        left after it and what came back for every {money(100)}. An amount over several days is spread evenly over them.
        Only you and your team see these.
      </p>
      {meta ? (
        <MetaAds
          meta={meta}
          lines={fromMeta}
          canConnect={canConnectMeta}
          pin={pin}
          onChosen={(next, all, unread) => {
            setMeta(next);
            onChange(all, unread);
            setMetaUnread(unread);
          }}
        />
      ) : null}
      {metaUnread ? (
        <p className="mt-2 text-xs text-ink" role="status" data-meta-unread>
          {META_UNREAD}
        </p>
      ) : null}
      {unreadable ? (
        <div className="mt-2 text-xs text-ink" role="status" data-spend-unreadable>
          <p>{unreadableWords(unreadable)}</p>
          <button type="button" className="btn btn-secondary btn-sm mt-2" disabled={busy} onClick={() => void send({ action: "remove-unreadable" }, "Removed.")}>
            {unreadable === 1 ? "Remove the entry that could not be read" : "Remove the entries that could not be read"}
          </button>
        </div>
      ) : null}
      {overlap.length ? (
        <p className="mt-2 text-xs text-ink" role="status">
          {`${overlap.length === 1 ? "1 line you typed falls" : `${overlap.length} lines you typed fall`} on ${together([...new Set(overlap.map((l) => channelName(l.channel)))])} on days Meta was read. If ${overlap.length === 1 ? "it is" : "they are"} the same ads, remove ${overlap.length === 1 ? "it" : "them"}, or the spend is counted twice.`}
        </p>
      ) : null}
      {typed.some((spend) => !counts(spend)) ? (
        <p className="mt-2 text-xs text-ink" role="status">
          {`Lines marked “not counted” are not in ${currency.toUpperCase()}, or were saved before we kept their currency. To count one, remove it and add it again in ${currency.toUpperCase()}.`}
        </p>
      ) : null}
      {others.length ? (
        <p className="mt-2 text-xs text-ink" role="status" data-meta-uncounted>
          {`Some of what Meta reported is in ${together(others)}, so it is not counted with your ${currency.toUpperCase()} sales.`}
        </p>
      ) : null}
      {typed.length ? (
        <ul className="mt-2 divide-y divide-line">
          {[...typed].reverse().map((spend) => (
            <li key={spend.id} className="flex items-baseline justify-between gap-3 py-1.5">
              <span className="min-w-0">
                <span className="font-semibold text-ink">{spend.channel}</span>
                {spend.campaign ? <span className="ml-1.5 text-ink-soft">{spend.campaign}</span> : null}
                <span className="ml-2 tabular-nums text-ink-soft">{`${written(spend)} · ${shortDay(spend.from)}${spend.to !== spend.from ? ` to ${shortDay(spend.to)}` : ""}`}</span>
                {counts(spend) ? null : <span className="ml-2 text-ink" data-spend-uncounted>not counted</span>}
              </span>
              <button
                type="button"
                className="btn btn-ghost btn-sm shrink-0"
                disabled={busy}
                onClick={() => void send({ action: "remove", id: spend.id }, "Removed.")}
                aria-label={`Remove ${written(spend)} on ${spend.channel}`}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <form
        className="mt-3 grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2"
        onSubmit={async (event) => {
          event.preventDefault();
          const where = channel === "~other" ? other : channel;
          const fields = { action: "add", channel: where, campaign, cents: toCents(amount, currency), currency: currency.toLowerCase(), from, to };
          adding.current = addOperation(adding.current, JSON.stringify(fields));
          const ok = await send({ ...fields, op: adding.current.op }, "Added.");
          if (ok) {
            adding.current = null;
            setAmount("");
            setCampaign("");
          }
        }}
      >
        <label className="min-w-0">
          <span className="field-label">Where it ran</span>
          <select className="field mt-1 min-w-0 max-w-full py-2" value={channel} onChange={(e) => setChannel(e.target.value)}>
            {channels.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
            <option value="~other">Somewhere else…</option>
          </select>
        </label>
        {channel === "~other" ? (
          <label className="min-w-0">
            <span className="field-label">Its name, as in your links&apos; utm_source</span>
            <input required className="field mt-1 min-w-0 max-w-full py-2" maxLength={30} value={other} onChange={(e) => setOther(e.target.value)} placeholder="podcast-sponsor" />
          </label>
        ) : (
          <label className="min-w-0">
            <span className="field-label">Post or campaign (optional)</span>
            <input className="field mt-1 min-w-0 max-w-full py-2" maxLength={40} value={campaign} onChange={(e) => setCampaign(e.target.value)} placeholder="october-reel" />
          </label>
        )}
        <label className="min-w-0">
          <span className="field-label">{`Amount (${currency.toUpperCase()})`}</span>
          <input required inputMode="decimal" className="field mt-1 min-w-0 max-w-full py-2" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="120.00" />
        </label>
        <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2">
          <label className="min-w-0 flex-1">
            <span className="field-label">First day</span>
            <input type="date" required className="field mt-1 min-w-0 max-w-full py-2" value={from} max={today} onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label className="min-w-0 flex-1">
            <span className="field-label">Last day</span>
            <input type="date" required className="field mt-1 min-w-0 max-w-full py-2" value={to} max={today} onChange={(e) => setTo(e.target.value)} />
          </label>
        </div>
        <div className="sm:col-span-2">
          <button type="submit" className="btn btn-secondary btn-sm" disabled={busy}>
            Add spend
          </button>
        </div>
      </form>
    </details>
  );
}
