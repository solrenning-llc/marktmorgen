import type { NextRequest } from "next/server";
import { StoreFullError, setAffiliateSetting, storeForEmail, storeForId, storeForRefExact, storeIdGone } from "@/lib/store";
import { readMoney } from "@/lib/money";
import { UnknownReplyError } from "@/lib/redis-reply";
import { guardStoreWrite, text } from "@/lib/store-request";
import { MAX_COMMISSION, MIN_COMMISSION, parseAffiliateSetting, readBonuses } from "@/lib/affiliate-setting";
import { parsePartnerShare, sharesTooMany } from "@/lib/partner-share";
import { readTermEnd } from "@/lib/partner-terms-rules";
import { LockBusyError, holdLock } from "@/lib/redis-lock";
import { readListings } from "@/lib/catalog";
import { answerInvite, waitingOne } from "@/lib/partner-invites";
import {
  MAX_REFERENCE_LENGTH,
  idleRemovalAllowed,
  acceptPartnership,
  addPayout,
  approveUnconfirmed,
  MAX_BULK_DECISIONS,
  decideWhy,
  decideMany,
  setRatesMany,
  undoMany,
  undoRates,
  invitePartner,
  partnerShareProblem,
  commissionProblem,
  commissionRaised,
  readAffiliate,
  releaseHold,
  removePayout,
  setAffiliateRate,
  proposePartnerShare,
  ShareCapError,
  UnknownWriteError,
  StudioNotPaidError,
  type Charge,
  withPartnerLock,
} from "@/lib/affiliates";
import { holdStudio } from "@/lib/studio-route";
import { PROMO_ID_PATTERN, giveCode, takeCodeBack } from "@/lib/affiliate-codes";
import { leadProblem } from "@/lib/affiliate-lead-rules";
import { planTerms, readNoticeDays } from "@/lib/affiliate-notice";
import { idleProblem, readIdleDays } from "@/lib/affiliate-idle-rules";
import { MAX_LEAD_DECISIONS, decideLeads } from "@/lib/affiliate-leads";

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The creator running their affiliate programme, one action at a time:
 *
 * `{ action: "settings", enabled, percent, days, rule, payday, hold, rates: { <product>: 0-90 } }`,
 *   where `payday` is the day of the month they pay (1-28, or 0 for no promised
 *   day), `hold` is how many days a sale waits before it can be paid, and
 *   `rule` is "last" or "first": which of two links a buyer followed earns it,
 *   and `lifetime` keeps a buyer with the affiliate who brought them, for good;
 *   `idle` removes an approved affiliate with no sale and no lead for that
 *   many days (0, or 90 to 730), always after a warning (630 [HN6](3));
 *   `contacts` credits a sale nothing else credits to the affiliate whose
 *   confirmed lead the buyer is (lib/affiliate-leads.ts contactFor), only
 *   while the program pays per lead (creditsContacts);
 * `{ action: "code", promo, id }`, giving one of the creator's own discount
 *   codes to one affiliate so a sale that used it earns them their share with
 *   no click at all; an empty `id` takes the code back;
 * `{ action: "approve" | "decline" | "remove" | "restore", id }`;
 * `{ action: "payout", id, amount: "25.50", date: "2026-09-26", reference }`,
 *   which only writes down a payment the creator made themselves;
 * `{ action: "tier-confirm", ref }`, the creator vouching for the buyer of one second-tier line shown as "buyer not confirmed",
 *   which puts it in the next payment batch;
 * `{ action: "unpay", payout }`, to take back one written down by mistake;
 * `{ action: "rate", id, rate: 1-90 | null }`, a share for this affiliate
 *   alone, or back to the program's own shares;
 * `{ action: "share", id, percent, products: [<product>], ends: "YYYY-MM-DD" | "" }`, a standing share
 *   of every sale of those products — what Hotmart calls co-production — or
 *   `{ action: "share", id, percent: null }` to end it. Refused when
 *   everything promised on one product, affiliate commission included, would
 *   pass the cap in lib/partner-share.ts;
 * `{ action: "invite", email, percent, products }`, the same thing for
 *   somebody not in the programme at all: they are emailed the terms and the
 *   record is made, already approved, when they open the link — unless that
 *   address already has a store here, in which case the offer waits in their
 *   own studio instead of their inbox;
 * `{ action: "answer", invite, accept: true | false }`, that creator
 *   answering one. Only the address it was left for can answer it;
 * `lead: { kind, cents, hold, daily, budget }` on "settings", pay per lead
 *   (lib/affiliate-lead-rules.ts), refused when any number is out of range;
 * `{ action: "leads", ids: [<lead>], decision: "approve" | "reverse" | "reopen", why }`,
 *   the creator's decision on confirmed leads (lib/affiliate-leads.ts decideLeads).
 */
export async function POST(request: NextRequest) {
  const guarded = await guardStoreWrite(request, "settings", 16_000);
  if (!guarded.ok) return guarded.response;
  const body = guarded.body;
  const action = text(body.action, 20);
  const fail = (error: string, status = 400) => Response.json({ ok: false, error }, { status });
  // What reads the whole program (the 90% cap's checks, a change in bulk) takes, before each read, the studio
  // requests it costs at its worst (lib/affiliates.ts bulkUnits), on top of the one this press took, and once read
  // gives back what it did not need (rule 30; coordinator, 2026-11-07). Not taken: nothing read, the press refused
  // (StudioNotPaidError, 429), or in bulk that part left out and named.
  const charge: Charge = async (units) => {
    const held = await holdStudio(guarded.store, units);
    return held.ok ? { give: held.give, force: held.force } : null;
  };

  try {
    if (action === "settings") {
      // A pending cut is never taken from the request: it is worked out below.
      const setting = parseAffiliateSetting({ ...body, enabled: body.enabled === true, pending: null });
      // Out-of-range numbers are refused, not quietly replaced by the defaults.
      if (Number(body.percent) !== setting.percent) return fail("percent");
      if (Number(body.days) !== setting.days) return fail("days");
      // A rule we do not have is refused rather than quietly becoming "last".
      if (body.rule !== undefined && body.rule !== setting.rule) return fail("rule");
      if (Number(body.payday) !== setting.payday) return fail("payday");
      if (Number(body.hold) !== setting.hold) return fail("hold");
      if (body.recurring !== undefined && Number(body.recurring) !== setting.recurring) return fail("recurring");
      if (readBonuses(body.bonuses) === null) return fail("bonus");
      if (body.secondTier !== undefined && Number(body.secondTier) !== setting.secondTier) return fail("tier");
      const leadRefused = leadProblem(body.lead);
      if (leadRefused) return fail(leadRefused);
      const asked = body.rates && typeof body.rates === "object" ? Object.keys(body.rates as object).length : 0;
      if (asked !== Object.keys(setting.rates).length) return fail("rate");
      // Notice before a cut (630 [HN6](2), lib/affiliate-notice.ts): none, or 3 to 90 days, refused otherwise.
      const notice = readNoticeDays(body.notice);
      if (body.notice !== undefined && body.notice !== null && body.notice !== "" && Number(body.notice) !== 0 && notice === 0) return fail("notice");
      // Removing affiliates who bring nothing (630 [HN6](3)): 0, or 90 to 730 days, refused otherwise.
      const idleRefused = idleProblem(body.idle);
      if (idleRefused) return fail(idleRefused);
      // Read again for the terms as they are this moment. The guard found the store, so a read that comes back
      // empty is not "no program yet": a cut would skip the notice its affiliates were promised. Nothing is saved.
      const fresh = await storeForEmail(guarded.ref);
      if (!fresh) return fail("unavailable", 503);
      const terms = (s: { percent: number; rates: Record<string, number>; days: number }) => ({ percent: s.percent, rates: s.rates, days: s.days });
      // What is saved, worked out from the store as read: the same whether it is read once, or again under the lock.
      const nextOf = (now: NonNullable<typeof fresh>) => {
        const before = now.affiliates;
        // A cut waits the longer of the notice the program had, as its affiliates were told, and the one chosen now;
        // and never ends before a notice already running.
        const plan = before
          ? planTerms(terms(before), terms(setting), Math.max(notice, before.notice ?? 0), Math.floor(Date.now() / 1000), before.pending ?? null)
          : { current: terms(setting), pending: null };
        // Not sent: kept as it was. Switched on or changed: a warning given before now is set aside (idleStep).
        // Never while the program credits memberships, whose sales are not written down (idleRemovalAllowed).
        const idle = !idleRemovalAllowed(setting) ? 0 : body.idle === undefined ? (before?.idle ?? 0) : readIdleDays(body.idle);
        // Switched on, changed, or the program switched back on after a pause (when no link could earn): the count starts now.
        const restart = idle !== (before?.idle ?? 0) || (setting.enabled && before?.enabled === false);
        const idleOn = idle > 0 ? (restart ? Math.floor(Date.now() / 1000) : (before?.idleOn ?? 0)) : 0;
        // Never taken from the request: a payday is this store's from when it was chosen (lib/affiliate-payday.ts).
        const paydayMoved = setting.payday !== (before?.payday ?? 0) || (setting.enabled && before?.enabled === false);
        const paydayOn = setting.payday < 1 ? undefined : paydayMoved ? Math.floor(Date.now() / 1000) : before?.paydayOn;
        return { ...setting, paydayOn, ...plan.current, notice, pending: plan.pending, idle, idleOn };
      };
      const save = async (next: ReturnType<typeof nextOf>) => {
        const result = await setAffiliateSetting(guarded.ref, next);
        return result.ok ? Response.json({ ok: true }) : fail(result.reason, result.reason === "listing" ? 503 : 400);
      };
      // A program with no records yet has no partners to check, and nothing a partner could rely on.
      if (!fresh.statsId) return save(nextOf(fresh));
      // Every save is worked out and written under the program's partner lock, from the store read again exactly now
      // (pre-review L3): judged against what the request read, a commission lowered meanwhile, and the room it left
      // taken by a partner, would be put back by a save that "raises nothing". A commission that goes up anywhere (the
      // program's, or a product's) over the terms as they are now is checked against the 90% cap on every product with
      // partners, its people read exactly now (#2995 follow-up). Over it: 409, nothing saved.
      return await withPartnerLock(fresh, async (held) => {
        const now = await storeForEmail(guarded.ref);
        if (!now || now.statsId !== fresh.statsId) return fail("unavailable", 503);
        const again = nextOf(now);
        if (commissionRaised(now.affiliates, again)) {
          const problem = await commissionProblem(now, { terms: again }, charge);
          if (problem) return fail(`share_${problem}`, 409);
        }
        if (!(await holdLock(held))) return fail("unavailable", 503);
        return save(again);
      });
    }

    const store = await storeForEmail(guarded.ref);
    if (!store) return fail("none");
    if (!store.statsId) return fail("unknown");

    // The creator looked at what was held (lib/affiliates.ts holdFlags) and lets it through.
    if (action === "release") {
      const done = await releaseHold(store, text(body.id, 20));
      return done ? Response.json({ ok: true }) : fail("unknown");
    }
    // The creator vouches for the buyer of one sale whose second tier waited as "buyer not confirmed" (lib/affiliates.ts
    // approveUnconfirmed): the studio asks them to confirm before it sends this.
    if (action === "tier-confirm") {
      const done = await approveUnconfirmed(store, text(body.ref, 300));
      if (done === "approved") return Response.json({ ok: true });
      if (done === "not-waiting") return fail("not_waiting", 409);
      if (done === "gone") return fail("gone", 404);
      return fail("unknown");
    }
    if (action === "leads") {
      const ids = Array.isArray(body.ids) ? body.ids.slice(0, MAX_LEAD_DECISIONS).map((id) => text(id, 30)) : [];
      const decision = body.decision === "approve" || body.decision === "reverse" || body.decision === "reopen" ? body.decision : null;
      if (!decision || !ids.length) return fail("unknown");
      const done = await decideLeads(store, ids, decision, text(body.why, 20));
      if (done.ok) return Response.json({ ok: true, changed: done.changed });
      // Another decision on this program's leads is being written this moment (MM-SA-09): the studio says to reload and try again.
      if (done.reason === "busy") return fail("busy", 409);
      return fail(done.reason === "reason" ? "lead_reason" : done.reason === "not_ready" ? "lead_not_ready" : "unknown");
    }
    // Several applications at once, and their undo (630 [HN6](4); lib/affiliates.ts decideMany, undoMany).
    if (action === "bulk" || action === "bulk-undo") {
      const decision = body.decision === "approve" || body.decision === "decline" ? body.decision : null;
      if (!decision) return fail("unknown");
      if (action === "bulk") {
        const ids = Array.isArray(body.ids) ? body.ids.slice(0, MAX_BULK_DECISIONS).map((id) => text(id, 20)).filter(Boolean) : [];
        if (!ids.length) return fail("unknown");
        // Those left waiting (over the cap, or not checked just now) are named, so the studio can say who and why.
        const { before, held } = await decideMany(store, ids, decision, charge);
        return Response.json({ ok: true, before, held });
      }
      const sent = Array.isArray(body.before) ? body.before.slice(0, MAX_BULK_DECISIONS) : [];
      const before = sent.flatMap((raw: unknown) => {
        const v = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        const id = text(v.id, 20);
        const decidedAt = Number(v.decidedAt);
        // Only a pending application goes back: nothing else was decided in bulk.
        return id && v.status === "pending" && Number.isSafeInteger(decidedAt) && decidedAt >= 0 ? [{ id, status: "pending" as const, decidedAt }] : [];
      });
      // With the studio requests not taken nothing was put back: said as such (429), and the undo stays on the screen.
      const undone = await undoMany(store, before, decision, Date.now(), charge);
      if (undone.used) return fail("studio_used", 429);
      return Response.json({ ok: true, undone: undone.undone, left: undone.left });
    }
    // The share of several affiliates at once, and its undo (630 [HN6](4) unit 2).
    if (action === "bulk-rate" || action === "bulk-rate-undo") {
      const rate = body.rate === null || body.rate === "" ? null : Number(body.rate);
      if (rate !== null && (!Number.isInteger(rate) || rate < MIN_COMMISSION || rate > MAX_COMMISSION)) return fail("rate");
      if (action === "bulk-rate") {
        const ids = Array.isArray(body.ids) ? body.ids.slice(0, MAX_BULK_DECISIONS).map((id) => text(id, 20)).filter(Boolean) : [];
        if (!ids.length) return fail("unknown");
        // Those whose new share would pass the cap, or could not be checked just now, keep theirs and are named.
        const changed = await setRatesMany(store, ids, rate, charge);
        return changed ? Response.json({ ok: true, before: changed.before, refused: changed.refused }) : fail("rate");
      }
      const sent = Array.isArray(body.before) ? body.before.slice(0, MAX_BULK_DECISIONS) : [];
      const before = sent.flatMap((raw: unknown) => {
        const v = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        const id = text(v.id, 20);
        const was = v.rate === null ? null : Number(v.rate);
        return id && (was === null || (Number.isInteger(was) && was >= MIN_COMMISSION && was <= MAX_COMMISSION)) ? [{ id, rate: was }] : [];
      });
      const undone = await undoRates(store, before, rate, charge);
      if (undone.used) return fail("studio_used", 429);
      return Response.json({ ok: true, undone: undone.undone, left: undone.left });
    }
    if (action === "approve" || action === "decline" || action === "remove" || action === "restore") {
      // A share that would pass the cap once its holder is approved again: refused, nothing written (lib/affiliates.ts).
      // A partner whose dated share still runs is not taken out by the store alone (630 [HN6](39)): the studio says to
      // ask them to end it early, or to wait for the end date. Checked on the record as it is written.
      const done = await decideWhy(store, text(body.id, 20), action, undefined, charge);
      if (done.ok) return Response.json({ ok: true });
      if (done.reason === "cap") return fail(`share_${done.problem}`, 409);
      return fail(done.reason === "term" ? "share_term_held" : "unknown", done.reason === "term" ? 409 : 400);
    }
    if (action === "payout") {
      // In the store's currency, which is what the payout is written down in.
      const cents = readMoney(text(body.amount, 12), store.currency);
      if (cents === null || cents < 1) return fail("amount");
      const date = text(body.date, 10);
      if (!DATE.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) return fail("date");
      const payout = await addPayout(store, {
        aff: text(body.id, 20),
        cents,
        currency: store.currency,
        date,
        reference: text(body.reference, MAX_REFERENCE_LENGTH * 2),
      });
      return payout ? Response.json({ ok: true }) : fail("unknown");
    }
    if (action === "rate") {
      const rate = body.rate === null || body.rate === "" ? null : Number(body.rate);
      if (rate !== null && !Number.isInteger(rate)) return fail("rate");
      if (rate !== null && (rate < MIN_COMMISSION || rate > MAX_COMMISSION)) return fail("rate");
      const done = await setAffiliateRate(store, text(body.id, 20), rate, charge);
      return done ? Response.json({ ok: true, rate: done.rate }) : fail("unknown");
    }
    if (action === "answer") {
      // The invited creator answering, from their own studio. `guarded.email`
      // is the person signed in — not `guarded.ref`, which is a store — so an
      // offer can only ever be answered by the address it was left for.
      const invite = await waitingOne(guarded.email, text(body.invite, 20));
      if (!invite) return fail("gone");
      if (body.accept !== true) {
        await answerInvite(guarded.email, invite.id);
        return Response.json({ ok: true, accepted: false });
      }
      // A store that could not be read is not gone: the offer is kept and the answer can be sent again. Only an
      // exact answer that no store has this id takes the offer out.
      const from = await storeForId(invite.sid).catch(() => undefined);
      if (from === undefined) return fail("unavailable", 503);
      if (!from) {
        if (!(await storeIdGone(invite.sid))) return fail("unavailable", 503);
        await answerInvite(guarded.email, invite.id);
        return fail("gone");
      }
      // The cap is checked again at acceptance (lib/affiliates.ts recordFromLink): over it, refused with the offer kept,
      // so it can be accepted once the store lowers a share. An unknown read or a busy lock throws: 503, offer kept.
      // Reading the inviting program's people for the cap is paid from the answering creator's own studio requests
      // (`charge`, guarded.store), taken at its worst first and given back down to what was read. Not taken: 429,
      // nothing read or written, the offer kept.
      const made = await acceptPartnership(from, guarded.email, invite.share, charge, invite.at);
      if (!made.ok && made.reason === "resting") return fail("studio_used", 429);
      // Declined or removed by that store after this offer was made (#4045): the offer no longer stands, taken out.
      if (!made.ok && made.reason === "withdrawn") {
        await answerInvite(guarded.email, invite.id);
        return fail("gone");
      }
      if (!made.ok && (made.reason === "committed" || made.reason === "crowded")) return fail(`offer_${made.reason}`, 409);
      if (!made.ok) return fail(made.reason === "full" ? "full" : "unavailable");
      await answerInvite(guarded.email, invite.id);
      return Response.json({ ok: true, accepted: true });
    }
    if (action === "invite") {
      // A partner the creator brings from outside: they need no account here,
      // only an address that can receive PayPal. Checked against the same cap
      // as any other share, before the email goes out.
      // A store switched off after notices about its content takes nobody new (lib/affiliates.ts takesNewAffiliates):
      // said in its own words, before the cap is read or paid for; nothing is sent.
      if (store.suspended) return fail("suspended");
      // An end date, when the creator chose one (630 [HN6](39)); empty is until revoked.
      const end = readTermEnd(body.ends, Math.floor(Date.now() / 1000));
      if (!end.ok) return fail("share_ends");
      // Over the cap is refused whole, never saved as its first products (lib/partner-share.ts MAX_SHARED_PRODUCTS).
      if (sharesTooMany(body.products)) return fail("share_many");
      const share = parsePartnerShare({ percent: body.percent, products: body.products, until: end.until ?? undefined });
      if (!share) return fail(Array.isArray(body.products) && body.products.length ? "share_percent" : "share_products");
      // Checked again, under the partner lock, when the invitation is accepted.
      const problem = await partnerShareProblem(store, share, null, charge);
      if (problem) return fail(`share_${problem}`);

      // Only the products being shared in, never the whole catalogue: a store
      // at the 2,000 ceiling would otherwise cost 2,000 reads to send one
      // invitation, and Upstash bills by the command.
      const titles = new Map((await readListings(store, share.products)).map((p) => [p.id, p.title]));
      const origin = new URL(request.url).origin;
      const to = text(body.email, 254);
      // Somebody who already has a store here is asked in their own studio
      // instead of an inbox (lib/partner-invites.ts). The agreement moves; it
      // is not skipped. Their own store is never offered a partnership.
      // Read exactly (storeForRefExact): only Redis's nil is "no store here". A record that cannot be read is not
      // (rule 24): nothing is sent, and the creator is asked to try again, rather than the offer going to an inbox
      // that has a studio.
      const theirs = to ? await storeForRefExact(to).catch(() => undefined) : null;
      if (theirs === undefined) return fail("server_error", 503);
      const alreadyHere = Boolean(theirs && theirs.sid !== store.sid);
      const sent = await invitePartner({ store, email: to, share, titles, origin, alreadyHere });
      if (sent === "sent" || sent === "waiting") return Response.json({ ok: true, waiting: sent === "waiting" });
      return fail(sent === "email" ? "invite_email" : sent);
    }
    if (action === "share") {
      // A partner's share changes only under lib/partner-terms-rules.ts (630 [HN6](39)): a new one starts at once,
      // ending one that runs until revoked applies at once (it ends now, its end kept), anything else waits for the
      // partner's yes on their own page. Nothing already earned is touched either way.
      const id = text(body.id, 20);
      const affiliate = await readAffiliate(store, id);
      if (!affiliate) return fail("unknown");
      const now = Math.floor(Date.now() / 1000);
      // The cap counts everything promised on each of these products at once: the other partners' shares still
      // running and the affiliate commission, which rides on the same sale (lib/partner-share.ts). Checked and written
      // under the program's partner lock (proposePartnerShare), the same one an accepted partnership takes; checked
      // again when the partner says yes to a change that waits. A write whose answer was lost (UnknownWriteError) is
      // said as "unsure": it may have landed. Any other unknown reply came before a write: "unavailable", below.
      const saved = async (share: Parameters<typeof proposePartnerShare>[2]) => {
        try {
          return await proposePartnerShare(store, id, share, now, charge);
        } catch (error) {
          if (error instanceof UnknownWriteError) {
            console.error("a partner's share stopped on an unknown reply", error);
            return "unsure" as const;
          }
          throw error;
        }
      };
      if (body.share === null || body.percent === "" || body.percent === null) {
        const ended = await saved(null);
        if (ended === "unsure") return fail("unsure", 503);
        return ended.ok ? Response.json({ ok: true, state: ended.state }) : fail("unknown");
      }
      // The end of the share in force may be saved again as it is, even on its own last day (review of #1924).
      const end = readTermEnd(body.ends, now, affiliate.share?.until ?? null);
      if (!end.ok) return fail("share_ends");
      // Over the cap is refused whole, never saved as its first products (lib/partner-share.ts MAX_SHARED_PRODUCTS).
      if (sharesTooMany(body.products)) return fail("share_many");
      const share = parsePartnerShare({ percent: body.percent, products: body.products, until: end.until ?? undefined });
      if (!share) return fail(Array.isArray(body.products) && body.products.length ? "share_percent" : "share_products");
      const done = await saved(share);
      if (done === "unsure") return fail("unsure", 503);
      if (done.ok) return Response.json({ ok: true, state: done.state });
      return fail(done.reason === "cap" ? `share_${done.problem}` : "unknown");
    }
    if (action === "code") {
      const promo = text(body.promo, 90);
      if (!PROMO_ID_PATTERN.test(promo)) return fail("promo");
      const id = text(body.id, 20);
      if (!id) return (await takeCodeBack(store, promo)) ? Response.json({ ok: true }) : fail("unknown");
      // Only somebody already in the programme, so a code cannot be handed to
      // an address nobody has approved.
      const affiliate = await readAffiliate(store, id);
      if (affiliate?.status !== "approved") return fail("unknown");
      return (await giveCode(store, promo, id)) ? Response.json({ ok: true }) : fail("unknown");
    }
    if (action === "unpay") {
      // A payout PayPal sent stays on the book (#4606): undoing it would pay the affiliate twice.
      const removed = await removePayout(store, text(body.payout, 20));
      if (removed === "sent") return fail("sent", 409);
      return removed ? Response.json({ ok: true }) : fail("unknown");
    }
    return fail("unknown");
  } catch (error) {
    if (error instanceof StoreFullError) return fail("store_full", 409);
    // The studio requests a read of the whole program needs were not taken: nothing was read or saved.
    if (error instanceof StudioNotPaidError) return fail("studio_used", 429);
    // A reply that could not be read exactly (the program's people, for the partner-share cap): nothing was saved.
    if (error instanceof UnknownReplyError) {
      console.error("changing the affiliate programme stopped on an unknown reply", error);
      return fail("unavailable", 503);
    }
    // The partner lock stayed taken, or was lost before a share was written: nothing was saved, an offer is kept.
    if (error instanceof LockBusyError) return fail("unavailable", 503);
    // A commission or a share that would pass the 90% cap once written (lib/affiliates.ts): nothing was saved.
    if (error instanceof ShareCapError) return fail(`share_${error.problem}`, 409);
    console.error("changing the affiliate programme failed", error);
    return fail("server_error", 500);
  }
}
