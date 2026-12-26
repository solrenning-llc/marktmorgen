"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Icon } from "@/components/icons";
import { NewTab } from "@/components/new-tab";
import { toast } from "@/components/toast";
import { STUDIO_MESSAGES } from "@/lib/studio-messages";
import { formatMoney } from "@/lib/money";
import { ordinal } from "@/lib/affiliate-setting";

type View = { client: string; at: number; auto: boolean; broken: boolean };

const MESSAGES: Record<string, string> = {
  ...STUDIO_MESSAGES,
  format: "That does not look like a PayPal Client ID and Secret. Copy both again from your app in PayPal's developer dashboard.",
  refused: "PayPal did not accept that Client ID and Secret. Check they are the Live ones, not Sandbox, and copy them again.",
  "no-payouts": "PayPal says Payouts is not switched on for that app. Turn on Payouts for the app (PayPal may ask you to request it first), then connect again.",
  seal: "Secrets cannot be stored safely on this deployment right now, so nothing was kept.",
  "not-connected": "Connect your PayPal first.",
  reconnect: "Connect your PayPal app again: its Secret has to be entered once more.",
  nothing: "Nobody is owed anything that has cleared right now.",
  refunds: "We could not check every refund on your Stripe account just now, so nothing was sent. Try again in a minute.",
  invoices: "We could not check every membership and plan payment on your Stripe account just now, so what is owed is not known and nothing was sent. Try again in a minute.",
  invoices_ceiling: "Your store has more membership and plan payments from affiliate links than we can keep track of, so what is owed is not known and nothing was sent. Trying again will not change that: pay each affiliate yourself and write it down with Mark as paid.",
  invoices_unlinked: "Some membership or plan payments from affiliate links were paid in parts or outside Stripe, so their commission cannot be worked out here and nothing was sent. Trying again will not change that: pay each affiliate yourself and write it down with Mark as paid.",
  funds: "Your PayPal balance does not cover this batch. Nothing was sent. Add money to your PayPal balance and try again.",
  busy: "A payment is being sent right now. Wait a moment and reload.",
  off: "Switch your affiliate program on first.",
  slow: "Too many tries for now. Try again in an hour.",
  error: "PayPal could not be reached. Nothing was sent. Try again in a moment.",
  unknown: "We sent the batch to PayPal, but its answer did not reach us, so we do not know whether it was paid. Nobody in it will be sent again: they show as on their way. Look at your PayPal activity to see whether it went.",
  pending: "Nobody was paid just now. But we could not confirm that this payment was cleared from our records, so our daily check may still send it from your PayPal, to the same people for the same amounts. Until then, they show as on their way. Do not pay them another way, or they could be paid twice.",
};

async function send(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await fetch("/api/store/affiliates/paypal", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
  return (await response.json().catch(() => ({ ok: false, error: "error" }))) as Record<string, unknown>;
}

/** Payments PayPal answered for otherwise, or could not confirm: said while there are any, connected or not (#6049). */
function PaymentNotices({ again, manualCheck, differs }: { again: string; manualCheck: number; differs: number }) {
  return (
    <>
      {differs > 0 ? (
        <p className="notice notice-warn mt-3 text-sm" role="status">
          {`PayPal answered for ${differs} ${differs === 1 ? "payment" : "payments"} with a different amount or PayPal address than the one we sent. ${differs === 1 ? "It stays" : "They stay"} on the way, and we ask PayPal again ${again}. Please do not pay ${differs === 1 ? "this person" : "these people"} again: if PayPal says a payment did not go through, the money shows here as owed again. You can compare ${differs === 1 ? "the payment" : "the payments"} in `}
          <a className="underline underline-offset-2" href="https://www.paypal.com/myaccount/activities/" target="_blank" rel="noreferrer">
            your PayPal activity
            <NewTab />
          </a>
          .
        </p>
      ) : null}
      {manualCheck > 0 ? (
        <p className="notice notice-warn mt-3 text-sm" role="status">
          {`PayPal could not confirm ${manualCheck} ${manualCheck === 1 ? "payment" : "payments"}, so we will not send ${manualCheck === 1 ? "it" : "them"} again. Please check them in your PayPal activity, and pay anyone PayPal did not pay from there: `}
          <a className="underline underline-offset-2" href="https://www.paypal.com/myaccount/activities/" target="_blank" rel="noreferrer">
            your PayPal activity
            <NewTab />
          </a>
          .
        </p>
      ) : null}
    </>
  );
}

const SAME_APP = "once the same PayPal app is connected";
/** Why PayPal's answers cannot be read, and what the creator does about it. An unread connection has its own notice, with its own way out. */
const UNREADABLE = {
  off: { why: "PayPal is not connected", then: " Connect the same PayPal app again below, with the same Client ID, and we check with PayPal." },
  broken: { why: "our connection to your PayPal no longer works", then: " Disconnect PayPal below, connect the same app again, with the same Client ID, and we check with PayPal." },
  unread: { why: "your PayPal connection could not be read just now", then: "" },
};

/**
 * Payments still on the way while nothing of ours can read PayPal's answer: PayPal disconnected, its Secret not
 * readable any more, or its connection not read. Those people are left out of every payout meanwhile, which the page has
 * to say (#6049). `checking` of them never had an answer to the payment itself: only the app that sent them can ask
 * again, for the days lib/paypal-payouts.ts (UNKNOWN_MANUAL_AFTER_MS) allows less the one the daily run may take, and
 * then the creator checks by hand.
 */
function UnreadableNotice({ state, waiting, checking }: { state: keyof typeof UNREADABLE; waiting: number; checking: number }) {
  if (waiting <= 0) return null;
  const one = waiting === 1;
  const { why, then } = UNREADABLE[state];
  return (
    <p className="notice notice-warn mt-3 text-sm" role="status">
      {`${waiting} ${one ? "payment is" : "payments are"} still on the way through PayPal, but ${why}, so we cannot read its answer. Until then, we leave ${one ? "this person" : "these people"} out of your payouts. Please do not pay ${one ? "this person" : "these people"} another way: PayPal may have paid them already.${then}`}
      {checking > 0
        ? ` PayPal never answered for ${one ? "it" : `${checking} of them`}. With the same app connected within 6 days of the payment, we send PayPal the same request again within a day, and nobody is paid twice. After that, or with another app, we ask you to check ${checking === 1 ? "it" : "them"} in PayPal yourself.`
        : ""}
    </p>
  );
}

/**
 * Paying affiliates from the creator's own PayPal (lib/paypal-payouts.ts):
 * connect the app once, then one press — or payday by itself.
 */
export function PayPalPayouts({
  initial,
  people,
  cents,
  leftOutNote = "",
  currency,
  onTheirWay,
  checking = 0,
  manualCheck = 0,
  differs = 0,
  payday,
}: {
  initial: View | null;
  /** Who can be paid right now, and how much in all. */
  people: number;
  cents: number;
  /**
   * Said when anyone owed is left out of every PayPal batch because PayPal cannot take their address (Claude 7 on
   * #4318); empty when nobody is. Written by the server (paypalLeftOutText).
   */
  leftOutNote?: string;
  currency: string;
  /** Payments sent through PayPal and not yet confirmed. */
  onTheirWay: number;
  /** Of those, the ones whose answer from PayPal did not reach us, asked again once a day (lib/paypal-payouts.ts). */
  checking?: number;
  /** Of those, the ones PayPal could not confirm after a week, or said exist without saying which: not sent again. */
  manualCheck?: number;
  /** Of those, the ones PayPal answered for with another amount or address: asked again once a day, never sent again. */
  differs?: number;
  /** The day of the month the creator pays; 0 when none is set. */
  payday: number;
}) {
  const router = useRouter();
  const [view, setView] = useState(initial);
  const [client, setClient] = useState("");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [sure, setSure] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const amount = formatMoney(cents, currency);

  async function act(op: string, extra: Record<string, unknown> = {}) {
    setBusy(op);
    setError(null);
    const data = await send({ op, ...extra });
    setBusy(null);
    setSure(false);
    if (!data.ok) {
      // The server's own words first, where it gave them (a figure used, no place this month: lib/metered-limits.ts).
      setError((typeof (data as { message?: unknown }).message === "string" && (data as { message: string }).message) || (MESSAGES[String(data.error)] ?? MESSAGES.error));
      return null;
    }
    return data;
  }

  return (
    <div className="mt-5 rounded-2xl border border-line bg-paper p-4">
      <h3 className="flex items-center gap-2 font-semibold text-ink">
        <Icon name="bank" size={18} />
        Pay from your own PayPal, in one press
      </h3>
      {!view ? (
        <>
          <UnreadableNotice state="off" waiting={onTheirWay - manualCheck - differs} checking={checking} />
          <PaymentNotices again={SAME_APP} manualCheck={manualCheck} differs={differs} />
          <p className="mt-1 text-sm leading-relaxed text-ink-soft">
            Connect an app from your PayPal Business account and we tell PayPal who to pay. Every payment goes from your PayPal
            balance to your affiliate&rsquo;s PayPal: it never passes through us, and you can take the connection away at any time.
          </p>
          <ol className="mt-3 list-decimal space-y-1 pl-5 text-sm text-ink-soft">
            <li>Sign in at developer.paypal.com with your PayPal Business account.</li>
            <li>Under Apps &amp; Credentials, choose Live, then Create App.</li>
            <li>Keep Payouts switched on for the app. PayPal may ask you to request Payouts first; it usually answers within days.</li>
            <li>Copy the app&rsquo;s Client ID and Secret into the two boxes below.</li>
          </ol>
          <form
            className="mt-4 grid gap-3 sm:grid-cols-2"
            onSubmit={async (e) => {
              e.preventDefault();
              const data = await act("connect", { client, secret });
              if (data) {
                setView(data.paypal as View);
                setClient("");
                setSecret("");
                toast("PayPal connected.");
              }
            }}
          >
            <label className="block">
              <span className="field-label">Client ID</span>
              <input className="field mt-1" value={client} onChange={(e) => setClient(e.target.value)} autoComplete="off" spellCheck={false} required />
            </label>
            <label className="block">
              <span className="field-label">Secret</span>
              <input className="field mt-1" type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="off" required />
            </label>
            <div className="sm:col-span-2">
              <button type="submit" className="btn btn-primary btn-sm" disabled={busy !== null}>
                {busy === "connect" ? "Checking with PayPal…" : "Connect PayPal"}
              </button>
              <p className="mt-2 text-xs text-ink-soft">
                We check it with PayPal, keep the Secret encrypted and never show it again. PayPal charges you its own fee on
                each payment, from your PayPal.
              </p>
            </div>
          </form>
        </>
      ) : (
        <>
          <p className="mt-1 text-sm text-ink-soft">
            {`Connected: app ${view.client}, since ${new Date(view.at).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" })}.`}
          </p>
          {view.broken ? <p className="notice notice-warn mt-3 text-sm">{MESSAGES.reconnect}</p> : null}
          {people > 0 ? (
            <div className="mt-3 flex flex-wrap items-center gap-3">
              {!sure ? (
                <button type="button" className="btn btn-primary btn-sm" disabled={busy !== null || view.broken} onClick={() => setSure(true)}>
                  {`Pay ${people} ${people === 1 ? "affiliate" : "affiliates"} ${amount} from my PayPal`}
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={busy !== null}
                    onClick={async () => {
                      const data = await act("pay");
                      if (data) {
                        toast(`${formatMoney(Number(data.cents), currency)} sent to PayPal for ${data.people} ${Number(data.people) === 1 ? "affiliate" : "affiliates"}.`);
                        router.refresh();
                      }
                    }}
                  >
                    {busy === "pay" ? "Sending…" : `Yes, send ${amount} now`}
                  </button>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => setSure(false)}>
                    Not now
                  </button>
                </>
              )}
            </div>
          ) : leftOutNote ? null : (
            <p className="mt-3 text-sm text-ink-soft">Nobody is owed anything that has cleared right now.</p>
          )}
          {leftOutNote ? <p className="notice notice-warn mt-3 text-sm">{leftOutNote}</p> : null}
          {onTheirWay > 0 && !view.broken ? (
            <div className="mt-3 flex flex-wrap items-center gap-3 text-sm text-ink-soft">
              <span>{`${onTheirWay} ${onTheirWay === 1 ? "payment is" : "payments are"} on the way through PayPal. Each shows as paid once PayPal confirms it; anyone PayPal cannot pay stays owed.`}</span>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={busy !== null}
                onClick={async () => {
                  const data = await act("settle");
                  if (data) {
                    toast(
                      data.unavailable
                        ? data.limit
                          ? "Your studio's requests left this month are not enough for this check. Nothing was asked of PayPal. We still check these payments with PayPal once a day on our own."
                          : data.retryNow
                          ? "We could not check these payments with PayPal just now. Nothing was asked of PayPal, so you can try again right away."
                          : "We could not check these payments with PayPal just now. Nothing was asked of PayPal. Try again in a minute."
                        : data.asked === false
                          ? "PayPal was asked less than a minute ago. Try again in a minute."
                          : Number(data.paid)
                            ? `${data.paid} confirmed as paid.`
                            : "Nothing new from PayPal yet.",
                    );
                    router.refresh();
                  }
                }}
              >
                Check with PayPal
              </button>
            </div>
          ) : null}
          {view.broken ? <UnreadableNotice state="broken" waiting={onTheirWay - manualCheck - differs} checking={checking} /> : null}
          {checking > 0 && !view.broken ? (
            <p className="mt-3 text-sm text-ink-soft" role="status">
              {`${checking} of these ${checking === 1 ? "is" : "are"} being checked with PayPal: its answer to the payment did not reach us, so the same payment request is sent to PayPal once a day until it answers. Nobody is paid twice.`}
            </p>
          ) : null}
          <PaymentNotices again={view.broken ? SAME_APP : "once a day"} manualCheck={manualCheck} differs={differs} />
          <label className="mt-4 flex min-h-[44px] items-center gap-3 text-sm text-ink">
            <input
              type="checkbox"
              className="h-4 w-4"
              checked={view.auto}
              disabled={busy !== null || payday === 0}
              onChange={async (e) => {
                const data = await act("auto", { on: e.target.checked });
                if (data) setView(data.paypal as View);
              }}
            />
            <span>
              {payday
                ? `Pay by itself on the ${ordinal(payday)} of each month, your payday, and email me what was sent`
                : "Pay by itself on your payday: set a payday in your program's terms first"}
            </span>
          </label>
          <button
            type="button"
            className="btn btn-ghost btn-sm mt-2"
            disabled={busy !== null}
            onClick={async () => {
              const data = await act("disconnect");
              if (data) {
                setView(null);
                toast("PayPal disconnected. Its Secret is deleted.");
              }
            }}
          >
            Disconnect PayPal
          </button>
        </>
      )}
      {error ? (
        <p className="notice notice-error mt-3 text-sm" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Shown instead of the panel when the creator's PayPal connection could not be read (lib/paypal-payouts.ts readLink,
 * rule 24): paying from PayPal is unavailable, and Disconnect is the way out of a connection in an unknown shape, so
 * the creator is never stuck. Disconnecting deletes the connection whatever it holds; nothing is paid.
 */
export function PayPalUnread({ onTheirWay = 0, checking = 0, manualCheck = 0, differs = 0 }: { onTheirWay?: number; checking?: number; manualCheck?: number; differs?: number }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <div className="notice notice-warn mt-5">
        {/* Plain text: it is drawn with the page, so an alert would interrupt on every load (AX274 2.2.4). */}
        <p>
          Your PayPal connection could not be read just now, so paying from PayPal is unavailable here. Nothing was changed.
          Reload the page to try again. If this keeps happening, disconnect PayPal and connect it again.
        </p>
        <button
          type="button"
          className="btn btn-ghost btn-sm mt-2"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setError(null);
            const data = await send({ op: "disconnect" });
            setBusy(false);
            if (!data.ok) {
              setError(MESSAGES[String(data.error)] ?? MESSAGES.error);
              return;
            }
            toast("PayPal disconnected. Its Secret is deleted.");
            router.refresh();
          }}
        >
          Disconnect PayPal
        </button>
        {error ? (
          <p className="notice notice-error mt-3 text-sm" role="alert">
            {error}
          </p>
        ) : null}
      </div>
      <UnreadableNotice state="unread" waiting={onTheirWay - manualCheck - differs} checking={checking} />
      <PaymentNotices again="once your connection can be read" manualCheck={manualCheck} differs={differs} />
    </>
  );
}
