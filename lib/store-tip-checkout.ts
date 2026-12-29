/**
 * The payment behind "Support my work" (lib/store-tips.ts): one Stripe
 * checkout on the creator's own account for the amount the visitor chose,
 * and the page they come back to.
 *
 * Built apart from a product's checkout (lib/store-checkout.ts) on purpose.
 * Nothing is sold, so none of a sale's machinery is on it — no discount box,
 * no sale or fair price, no offer to add something, no sales tax, no
 * affiliate's credit and no reminder if the visitor leaves. What it carries is
 * what a list of sales needs to say what it was: the store, `kind: "tip"`, a
 * title, and the message the visitor left on Stripe's page.
 */
import { createHash } from "node:crypto";
import type { Store } from "@/lib/store";
import { askBillingAddress } from "@/lib/billing-address";
import { STORE_ID_PATTERN, ensureStatsId, saleHandles, storeIdCommand, storeRef, withLiveStore } from "@/lib/store";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { setIfHeldOnly } from "@/lib/redis-lock";
import { UnknownReplyError, repliesFor } from "@/lib/redis-reply";
import { canSell } from "@/lib/store-checkout";
import { StripeError, onAccount } from "@/lib/stripe-account";
import { LANGUAGES } from "@/lib/store-language";
import { inTheCurrencyShown, isSettled, onlyInstantMethods } from "@/lib/instant-pay";
import { isHouseStore } from "@/lib/house-store";
import { tipsWords } from "@/lib/buyer-words/tips";
import { MAX_TIP_MESSAGE, tipInRange } from "@/lib/store-tips";
import { applyShare } from "@/lib/platform-share";
import { setWhileStoreLive } from "@/lib/store-live-cache";

/** What the creator's list of sales calls it, in the studio's English. */
export const TIP_TITLE = "Support";

const SESSION_ID_PATTERN = /^cs_(test|live)_[A-Za-z0-9]{10,200}$/;
const DISPLAY_NAME = "branding_settings[display_name]";

/**
 * How long the page a supporter comes back to may ask Stripe about a gift's
 * checkout this store opened (R20 finding 3): a Stripe checkout lives a day
 * at most and its page sends the supporter back at once, so two days covers
 * it, and a return after that says, as for any id, that nothing was confirmed.
 */
export const TIP_MARK_SECONDS = 2 * 86_400;

/**
 * The mark one gift's checkout leaves: named by a hash of the store's key and
 * the session id, so it is short, names neither, and another store's mark is
 * never this one's.
 */
function tipMarkKey(store: Store, sessionId: string): string {
  return `nl:tip:co:${createHash("sha256").update(`${storeRef(store)}|${sessionId}`).digest("hex")}`;
}

/**
 * Whether this store's own tip checkout opened this session, read exactly
 * (CX-123 rule 24): the one reply is the "1" written, true; a confirmed
 * absence (null), false; any other shape throws UnknownReplyError, which the
 * caller takes as not recorded, so an unknown never reaches Stripe.
 */
async function openedHere(store: Store, sessionId: string): Promise<boolean> {
  if (!isRedisConfigured()) return false;
  const reply = repliesFor(await redisPipeline([["GET", tipMarkKey(store, sessionId)]]), 1);
  if (reply && reply[0] === "1") return true;
  if (reply && reply[0] === null) return false;
  throw new UnknownReplyError("a gift's checkout mark");
}

/** Whether this store's page shows the box and can take what is given: switched on, and a till that works. */
export function tipsOpen(store: Store): boolean {
  return store.tips.on && canSell(store);
}

/**
 * Writes the mark while the store is live. A store whose own id key is missing reads as gone there, though it is not:
 * ensureStoreId (lib/store.ts) saves the record and writes that key in a second call, which can fail. So on "gone" the
 * record is read under the store's lock, the missing key is written back if this store is there and not being erased,
 * and the mark is tried once more.
 */
async function keepTipMark(store: Store, sessionId: string): Promise<boolean> {
  const write = () => setWhileStoreLive(store, tipMarkKey(store, sessionId), "1", TIP_MARK_SECONDS);
  const first = await write();
  if (first !== "gone" || !STORE_ID_PATTERN.test(store.sid)) return first === "kept";
  await withLiveStore(store, (current, held) => setIfHeldOnly(held, storeIdCommand(current.sid)[1], storeRef(current), { absent: true }));
  return (await write()) === "kept";
}

/** Opens the checkout for one gift and returns where to send the visitor. */
export async function createTipCheckout(
  store: Store,
  origin: string,
  amount: number,
  /** The channel this sale is credited to, as Stripe metadata (lib/visit-channel.ts channelOfRequest). */
  channel: Record<string, string> = {},
): Promise<{ url: string; id: string }> {
  if (!tipsOpen(store) || !store.stripeAccountId) throw new Error("This store takes no support");
  // A store from before ids is told from its owner's next store only by its statsId (lib/store-live-cache.ts,
  // storeLiveFence), so one without it could never have its mark written below. It is given one first, and the
  // record read back is used only while its handle is still this store's: otherwise the checkout is refused before
  // Stripe is asked (Claude 1's note in the triple audit of #5213).
  if (!STORE_ID_PATTERN.test(store.sid) && !store.statsId) {
    const kept = await ensureStatsId(store.email);
    if (!kept || kept.handle !== store.handle) throw new Error("This store takes no support");
    store = kept;
    if (!tipsOpen(store) || !store.stripeAccountId) throw new Error("This store takes no support");
  }
  // Checked again where the charge is built, whatever the route checked.
  if (!tipInRange(amount, store.currency)) throw new Error("An amount out of range");
  const w = tipsWords(store.language);
  const body = new URLSearchParams({
    mode: "payment",
    locale: LANGUAGES[store.language].stripe,
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": store.currency,
    "line_items[0][price_data][unit_amount]": String(amount),
    "line_items[0][price_data][product_data][name]": w.lineName(store.name).slice(0, 250),
    "metadata[store]": store.handle,
    "metadata[kind]": "tip",
    ...Object.fromEntries(Object.entries(channel).map(([key, value]) => [`metadata[${key}]`, value])),
    "metadata[title]": TIP_TITLE,
    "payment_intent_data[metadata][store]": store.handle,
    "payment_intent_data[metadata][kind]": "tip",
    // The visitor's own words to the creator, typed on Stripe's page and
    // listed with the sale (lib/checkout-fields.ts, readAnswers).
    "custom_fields[0][key]": "message",
    "custom_fields[0][label][type]": "custom",
    "custom_fields[0][label][custom]": w.message.slice(0, 50),
    "custom_fields[0][type]": "text",
    "custom_fields[0][optional]": "true",
    "custom_fields[0][text][maximum_length]": String(MAX_TIP_MESSAGE),
    success_url: `${origin}/@${store.handle}/tip?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/@${store.handle}#support`,
  });
  onlyInstantMethods(body);
  inTheCurrencyShown(body);
  // A gift is paid: the buyer's full billing address (790 [IV2]).
  askBillingAddress(body);
  // The share, when the store's plan has one (lib/platform-share.ts): a tip is
  // money paid through the store like any sale, and nothing comes off it.
  applyShare(body, store, { recurring: false, least: amount });
  // The demo store's test account cannot be renamed, so its page carries the store's name (lib/house-store.ts).
  let named = isHouseStore(store);
  if (named) body.set(DISPLAY_NAME, store.name);

  let session: Record<string, unknown> | null = null;
  while (session === null) {
    try {
      session = await onAccount("POST", store.stripeAccountId, "/checkout/sessions", body);
    } catch (error) {
      if (named && error instanceof StripeError && error.status === 400) {
        body.delete(DISPLAY_NAME);
        named = false;
        continue;
      }
      throw error;
    }
  }
  if (typeof session.url !== "string" || !session.url || typeof session.id !== "string") {
    throw new Error("Stripe did not return a checkout URL");
  }
  // Recorded before the visitor is sent, so the page they come back to asks
  // Stripe about this session and no other (readTip). A mark Redis does not
  // confirm is a checkout not handed out: the visitor is told it failed and
  // may try again, and the unpaid session expires on Stripe's side. Written
  // only while the store is still live, in one step (Codex L-20261119-1636):
  // a store whose erasure began while Stripe was answering gets no mark back
  // and hands out no payment page.
  if (!SESSION_ID_PATTERN.test(session.id) || !isRedisConfigured() || !(await keepTipMark(store, session.id))) throw new Error("The gift's checkout could not be recorded");
  return { url: session.url, id: session.id };
}

/**
 * Paid with what Stripe took, or paid with `amount` and `currency` both null
 * when Stripe did not answer them in their documented shape: an amount it did
 * not tell is unknown, never zero, and never in the store's currency instead.
 */
export type TipOutcome =
  | { state: "paid"; amount: number; currency: string }
  | { state: "paid"; amount: null; currency: null }
  | { state: "waiting" };

/**
 * What a settled tip's checkout says it took: a whole, safe, non-negative
 * amount in three lowercase letters of currency, as Stripe documents them.
 * Zero is kept only when Stripe says no payment was required; a paid
 * checkout of zero contradicts itself and is unknown, like any other shape.
 */
function chargedOf(session: { payment_status?: unknown; amount_total?: unknown; currency?: unknown }): { amount: number; currency: string } | null {
  const amount = session.amount_total;
  const currency = session.currency;
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 0) return null;
  if (typeof currency !== "string" || !/^[a-z]{3}$/.test(currency)) return null;
  if ((amount === 0) !== (session.payment_status === "no_payment_required")) return null;
  return { amount, currency };
}

/**
 * What the page a visitor comes back to says: paid, with the amount Stripe
 * took, only for a finished checkout of this store's that was a gift. Anything
 * else — an id that is not one, another store's, a product's, unpaid — is
 * "waiting", which says nothing was confirmed and promises nothing.
 *
 * Stripe is asked only about a session this store's tip checkout recorded
 * (createTipCheckout), so a made-up id in the address costs no call on the
 * creator's account (R20 finding 3); a mark that is missing, expired or not
 * read exactly is "waiting" too.
 */
export async function readTip(store: Store, sessionId: string): Promise<TipOutcome> {
  if (!store.stripeAccountId || !SESSION_ID_PATTERN.test(sessionId)) return { state: "waiting" };
  try {
    if (!(await openedHere(store, sessionId))) return { state: "waiting" };
  } catch (error) {
    console.error("reading a gift's checkout mark failed", error);
    return { state: "waiting" };
  }
  try {
    const session = (await onAccount("GET", store.stripeAccountId, `/checkout/sessions/${encodeURIComponent(sessionId)}`)) as {
      status?: unknown;
      payment_status?: unknown;
      amount_total?: unknown;
      currency?: unknown;
      metadata?: Record<string, string> | null;
    };
    const meta = session.metadata ?? {};
    if (meta.kind !== "tip" || !saleHandles(store).has(meta.store ?? "") || !isSettled(session)) return { state: "waiting" };
    const charged = chargedOf(session);
    return charged ? { state: "paid", ...charged } : { state: "paid", amount: null, currency: null };
  } catch (error) {
    if (!(error instanceof StripeError && error.status === 404)) console.error("reading a gift's checkout failed", error);
    return { state: "waiting" };
  }
}
