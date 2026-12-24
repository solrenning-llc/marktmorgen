import type { NextRequest } from "next/server";
import { cronAllowed } from "@/lib/request-guard";
import { claimMark, claimValue, releaseMark } from "@/lib/claim-mark";
import { withCutoff } from "@/lib/fetch-timeout";
import { type WalkedOn, walkOn } from "@/lib/walk-on";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { UnknownReplyError, repliesFor, stringList } from "@/lib/redis-reply";
import { NIMBUS_FROM, isSenderConfigured, sendEmail, sendEmailOutcome } from "@/lib/email";
import {
  DELIVERY_ALLOWANCE_BYTES,
  FREE_PAUSE_ABOVE_BYTES,
  bytesWords,
  monthKey,
  ownersOf,
  storesOverAllowance,
} from "@/lib/delivery";
import { SUPPORT_EMAIL } from "@/lib/creator-research";
import { PLANS_ON_SALE } from "@/lib/opening";
import { largerPlanFor } from "@/lib/larger-plan";
import { SITE_URL } from "@/lib/site-url";
import { SETUP_VIDEO_SECONDS, costsPaused, standingOf, videoLimitFor } from "@/lib/plan-standing";
import { watchedFolders, watchedIn } from "@/lib/watch";
import { giveVideoWordBack, settleAllWithin, storeOf, takeVideoWord } from "@/lib/watch-billing";
import { allowanceWindow, calendarWindow, resetWords } from "@/lib/allowance-window";

import { centsWords } from "@/lib/watch-rules";
import { videoUsageNotice } from "@/lib/video-usage-notice";
import { visitedFolders, visitsIn } from "@/lib/traffic";
import { giveVisitsWordBack, takeVisitsWord } from "@/lib/traffic-billing";
import { SETUP_VISITS, countWords, publicVisitLimit, visitLimitFor, visitsWords } from "@/lib/traffic-rules";
import { giveOrdersWordBack, takeOrdersWord } from "@/lib/orders-billing";
import { orderedFolders, ordersIn } from "@/lib/orders";
import { ORDERS_INCLUDED, ordersWords, paidOrdersLimitFor } from "@/lib/order-rules";
import { runStoreJob } from "@/lib/store-lock-wait";

/** The folders a calendar-month index lists this month and the last, once each. */
async function foldersOfTwoMonths(read: (month: string) => Promise<string[]>): Promise<string[]> {
  const now = Date.now();
  const last = calendarWindow(calendarWindow(now).start - 1).id;
  return [...new Set([...(await read(calendarWindow(now).id)), ...(await read(last))])].sort();
}

/**
 * The daily run that writes to a creator who has gone past the allowance.
 *
 * Section 5 of the Terms promises that a store far above the published
 * limits is written to first, with the figures, and given time to answer,
 * before anything is limited. That promise was the last thing in this system
 * that needed a person: everything else — the pause on free downloads, the
 * brake on storage — acts by itself, while the letter sat waiting for
 * somebody to notice and write it.
 *
 * A promise that depends on somebody noticing is not a promise. So the
 * letter is sent from here, to the creator, by name, with their own number
 * in it, the morning after they cross. Nobody has to be watching, and the
 * clause in the Terms is kept by the machine that made it necessary.
 *
 * Once per store per calendar month. A store that is over stays over until
 * the counter rolls, and a mail every morning for three weeks is how a
 * notice stops being read.
 *
 * Nothing in here blocks or limits anything. It writes.
 *
 * It also settles lesson video watched past the hours a plan covers
 * (lib/watch-billing.ts). Since 31 October 2026 (232 [CA1] unit 3) that
 * meter owes nothing, so nothing is ever put on an invoice after use; each
 * creator is written to the first time a month's videos are paused
 * (lib/learn.ts).
 *
 * Visits and orders are not billed (since 17 October 2026, when their prices
 * past a plan no longer kept the owner's 60% after tax). Each creator is
 * written to once a month instead: when a month's visits rest the store's
 * public pages (lib/traffic-rules.ts), and when a paid store's orders reach
 * its plan's figure and new orders stop (lib/order-admission.ts).
 */
export const maxDuration = 60;

/**
 * Who was told about the delivery allowance, one list per calendar month (TOLD followed by the month, YYYY-MM, the month of the
 * over list it answers, lib/delivery.ts overKey). It was one key for all months, rewritten with every notice and its
 * expiry renewed each time, so a store told in one month was not told the next while another store was told within
 * 40 days (webhooks/cron audit, Claude 1, 12/11/2026).
 */
const TOLD = "nl:usage-watch:told:";
const toldKey = (month: string) => `${TOLD}${month}`;
const TOLD_SECONDS = 40 * 86_400;
/**
 * The one told list of all months the watch wrote before the lists were per month. It says nothing of the month a
 * store was told in, so a store it names may already have been told this month: the first run after the change
 * copies it into the month's own list, confirms that write, and only then deletes it (readTold). Nothing writes it
 * any more; left alone it expires 40 days after its last write.
 */
const LEGACY_TOLD = "nl:usage-watch:told";
/** One run at a time; kept past the function's time limit (maxDuration) and let go at the end. */
const LOCK = "nl:usage-watch:lock";
const LOCK_SECONDS = 120;

/**
 * The run's own end, inside the function's time limit (#4583): each part walks its stores until its share of the run
 * has gone, and a share left unused passes to the parts after it. Until 23 December 2026 the parts walked every store
 * with no end, so with enough stores the run met maxDuration and was stopped; the next day began again from the top in
 * the same order, and the same last stores were never settled or written to. The rest after the last share is kept
 * for the delivery part. Past CUTOFF_MS, counted from the request, nothing more is asked of anyone (withCutoff).
 */
const ENDS = { settle: 8_000, video: 15_000, visits: 28_000, orders: 41_000, delivery: 50_000 } as const;
const CUTOFF_MS = 57_000;
type Part = Exclude<keyof typeof ENDS, "delivery">;

/** Where each part's walk goes on from: the last place a run reached, kept across days (lib/walk-on.ts wraps round). */
const AT = "nl:usage-watch:at:";
const AT_SECONDS = 40 * 86_400;

/** How far a part's walk went this run; "unknown" when its stores or where it goes on from could not be read. */
type Walked = { reached: number; of: number; done: boolean } | "unknown";

/**
 * One part's walk, from the place kept to its end. The place is read exactly (CX-123 rule 24): nil is the start, a
 * place this job wrote is the place, and anything else throws, so the part walks nothing on it and leaves it as it
 * was. A place that could not be kept only means the next run repeats this one's stores, each written to once a month.
 */
async function walkPart(part: Part, walk: (after: string | null) => Promise<WalkedOn>): Promise<Walked> {
  const place = repliesFor(await redisPipeline([["GET", `${AT}${part}`]]), 1)?.[0];
  if (place !== null && (typeof place !== "string" || !place || place.length > 200)) throw new UnknownReplyError(`where the ${part} walk goes on from`);
  const { reached, of, last } = await walk(place);
  if (last !== null) {
    const kept = await redisPipeline([["SET", `${AT}${part}`, last, "EX", AT_SECONDS]]).catch(() => null);
    if (repliesFor(kept, 1)?.[0] !== "OK") console.error(`usage-watch: where the ${part} walk reached could not be kept; the next run repeats its stores`);
  }
  if (reached < of) console.error(`usage-watch: the ${part} walk reached ${reached} of ${of} stores in its time; the next run goes on from there`);
  return { reached, of, done: reached === of };
}

/** `unread`: an inventory of this part could not be read; never said as zero stores (issue #4145). */
type VideoRun = {
  stores: number; billed: number; cents: number; paused: number; failed: number; told: number;
  settled: Walked; walked: Walked; unread?: true; unreadParts?: ("settlement" | "notices")[];
};

/** Bills video past the plan's hours, and writes to each creator the first time a month passes them. */
async function videoRun(started: number): Promise<VideoRun> {
  const out: VideoRun = { stores: 0, billed: 0, cents: 0, paused: 0, failed: 0, told: 0, settled: "unknown", walked: "unknown" };
  let settled: Awaited<ReturnType<typeof settleAllWithin>>["results"] = [];
  try {
    // settleAll, walked from where the last run reached and stopped at its share (lib/watch-billing.ts).
    out.settled = await walkPart("settle", async (after) => {
      const walk = await settleAllWithin(started + ENDS.settle, after);
      settled = walk.results;
      return walk;
    });
  } catch (error) {
    // Unknown, never "nothing to settle" (issue #4145); the notices below are their own part and still run.
    console.error("settling video hours failed", error);
    out.unread = true;
    out.unreadParts = [...(out.unreadParts ?? []), "settlement"];
  }
  for (const row of settled) {
    out.stores += 1;
    if (row.added > 0) {
      out.billed += 1;
      out.cents += row.added;
    }
    if (row.state === "failed") out.failed += 1;
  }

  // Each creator is written to once about the month that is running: the
  // first time their hours pass what a plan covers, or, where there is no
  // plan to charge, the first time their videos are paused. A store with no
  // plan has far fewer hours than one in a trial (lib/plan-standing.ts), so
  // every store watched for at least the smallest figure is looked at.
  // The stores are found by the calendar month (this one and the last, where
  // a billing month may have begun); each is read in its own window
  // (lib/allowance-window.ts), and written to once a window.
  const visit = async (folder: string) => {
    try {
      const store = await storeOf(folder);
      const month = store ? allowanceWindow(store)?.id : null;
      if (!store || !month) return;
      const seconds = await watchedIn(folder, month);
      if (seconds < SETUP_VIDEO_SECONDS) return;
      const limit = videoLimitFor(store);
      const paused = limit !== null && seconds >= limit;
      if (!paused) return;
      if (paused) out.paused += 1;
      // A renewal Stripe could not collect pauses video for its own reason, and the
      // creator is told that one (232 [CA1] unit 4): not a plan's hours used up.
      if (costsPaused(store)) return;
      if (!isSenderConfigured()) return;
      // The month's mark, kept with this run's value: given back only on a certain refusal (lib/usage-billing.ts).
      const word = await takeVideoWord(folder, month);
      if (word === null) return;
      const notice = videoUsageNotice({ seconds, limit, standing: standingOf(store),
        studioUrl: `${SITE_URL}/studio`, supportEmail: SUPPORT_EMAIL });
      const outcome = await sendEmailOutcome({ meter: { by: "company" },
        from: NIMBUS_FROM,
        to: store.email,
        replyTo: SUPPORT_EMAIL,
        ...notice,
      }).catch((error) => {
        console.error("sending the video hours notice failed", error);
        return "uncertain" as const;
      });
      if (outcome === "refused") await giveVideoWordBack(folder, month, word);
      if (outcome === "sent") out.told += 1;
    } catch (error) {
      console.error("writing to a creator about video hours failed", error);
    }
  };
  try {
    const watched = await foldersOfTwoMonths(watchedFolders);
    out.walked = await walkPart("video", (after) => walkOn(watched, after, started + ENDS.video, visit));
  } catch (error) {
    console.error("could not read the stores whose video was watched", error);
    out.unread = true;
    out.unreadParts = [...(out.unreadParts ?? []), "notices"];
  }
  // An inventory that could not be read is never logged as "every store inside" (Claude 3 ivvh and Claude 5 id8Ws on
  // #5466): said as unread, naming which of the two reads failed, and only the counts of the part that did read
  // (Claude 5 ichw on #5466): the settlement's when the notices' read failed, the notices' when the settlement's did.
  const settlementWords = `${out.stores} past a plan's hours, ${out.billed} billed ${centsWords(out.cents)}, ${out.failed} failed`;
  const noticeWords = `${out.paused} playback paused, ${out.told} written to`;
  const unreadWords = (parts: ("settlement" | "notices")[]) =>
    parts.length === 2
      ? "video-watch: unread, the settlement's and the notices' stores are unknown; what was settled today is unknown, and nobody was written to"
      : parts[0] === "settlement"
      ? `video-watch: unread, the settlement's stores are unknown, so what it settled today is unknown; the notices read theirs: ${noticeWords}`
      : `video-watch: unread, the notices' stores are unknown; the settlement read its own: ${settlementWords}`;
  console.log(
    out.unread
      ? unreadWords(out.unreadParts ?? ["settlement", "notices"])
      : out.stores === 0 && out.paused === 0
      ? "video-watch: every store inside its hours"
      : `video-watch: ${out.stores} past a plan's hours, ${out.billed} billed ${centsWords(out.cents)}, ${out.paused} playback paused, ${out.failed} failed, ${out.told} written to`,
  );
  return out;
}

type VisitsRun = { stores: number; resting: number; failed: number; told: number; walked: Walked; unread?: true };

/**
 * Writes to each creator the first time a month's visits rest their public
 * pages. Nothing is billed: since 17 October 2026 visits past a plan's figure
 * are not sold (lib/traffic-rules.ts); the pages rest instead, for every
 * standing, and what buyers already have goes on until the whole figure.
 */
async function visitsRun(started: number): Promise<VisitsRun> {
  const out: VisitsRun = { stores: 0, resting: 0, failed: 0, told: 0, walked: "unknown" };
  const visit = async (folder: string) => {
    try {
      const store = await storeOf(folder);
      const month = store ? allowanceWindow(store)?.id : null;
      if (!store || !month) return;
      const visits = await visitsIn(folder, month);
      if (visits < publicVisitLimit(SETUP_VISITS)) return;
      const limit = visitLimitFor(store);
      const shown = publicVisitLimit(limit);
      if (visits < shown) return;
      out.stores += 1;
      out.resting += 1;
      if (!isSenderConfigured()) return;
      // The month's mark, kept with this run's value: given back only on a certain refusal (lib/usage-billing.ts).
      const word = await takeVisitsWord(folder, month);
      if (word === null) return;
      const standing = standingOf(store);
      const outcome = await sendEmailOutcome({ meter: { by: "company" },
        from: NIMBUS_FROM,
        to: store.email,
        replyTo: SUPPORT_EMAIL,
        subject: "Your store's pages are resting",
        text: [
          `Your store has had ${visitsWords(visits)} ${standing === "paid" ? "this billing month" : standing === "trial" ? "in its free trial" : "this month"}. ${standing === "paid" ? "Your plan covers" : standing === "trial" ? "A free trial has" : "A store without a paid plan has"}`,
          `${countWords(limit)}${standing === "trial" ? "" : " a month"}: its public pages rest at ${countWords(shown)}, and the last`,
          `${countWords(limit - shown)} are kept for what your buyers already have.`,
          "",
          "So your store's page, products and blog are resting: a visitor is told the",
          "page will be open again soon. Your buyers' courses, lessons, community and",
          "podcasts stay open until all of these visits are used, and then rest",
          "too, with a page that says their access is kept. Nothing is charged for",
          "visits, and nothing anyone bought is taken away.",
          "",
          ...(standing === "paid"
            ? [resetWords(store), ...(largerPlanFor(store) ? ["Moving to a larger plan opens them at once."] : [])]
            : PLANS_ON_SALE || standing === "trial"
              ? ["Your pages open again as soon as your plan is paid, or when the month", "turns, whichever comes first."]
              : ["Your pages open again when the month turns. Plans are not on sale yet."]),
          "",
          "A visit is one person opening your store on one day, however many of its",
          "pages they look at. You are never counted, and neither is a robot that",
          "says it is one. Your studio shows the count as it grows:",
          `${SITE_URL}/studio`,
          "",
          `If the figure surprises you, reply to this email or write to ${SUPPORT_EMAIL}.`,
        ].join("\n"),
      }).catch((error) => {
        console.error("sending the visits notice failed", error);
        return "uncertain" as const;
      });
      if (outcome === "refused") await giveVisitsWordBack(folder, month, word);
      if (outcome === "sent") out.told += 1;
    } catch (error) {
      out.failed += 1;
      console.error("writing to a creator about visits failed", error);
    }
  };
  try {
    const visited = await foldersOfTwoMonths(visitedFolders);
    out.walked = await walkPart("visits", (after) => walkOn(visited, after, started + ENDS.visits, visit));
  } catch (error) {
    console.error("could not read the stores that were visited", error);
    out.unread = true;
  }
  console.log(
    out.unread
      ? `visits-watch: unread, the stores to look at are unknown; of those read, ${out.resting} resting, ${out.failed} failed, ${out.told} written to`
      : out.resting === 0
      ? "visits-watch: every store inside its visits"
      : `visits-watch: ${out.resting} resting, ${out.failed} failed, ${out.told} written to`,
  );
  return out;
}

export async function GET(request: NextRequest) {
  // A scheduled job: every store write inside it waits the job's wait, not a person's (lib/store-lock-wait.ts, #5010 row 182).
  return runStoreJob(() => runJob(request));
}

const runJob = (request: NextRequest) => withCutoff(Date.now() + CUTOFF_MS, () => oneRun(request));

async function oneRun(request: NextRequest) {
  if (!(await cronAllowed(request))) {
    return new Response("Unauthorized", { status: 401, headers: { "Cache-Control": "no-store" } });
  }
  if (!isRedisConfigured()) {
    return Response.json({ ok: false, error: "unavailable" }, { status: 503 });
  }
  // One run at a time, on an exact claim (lib/claim-mark.ts, CX-123 rule 24), as the other scheduled jobs (Claude 7's
  // cron hunt): two runs at once (a retried invocation, a manual run beside the scheduled one) both read nobody told
  // and both wrote to every owner past the allowance. Held by another run is busy; an unknown answer runs nothing.
  // The lock outlives the function's time limit and is let go only while it still holds this run's own value.
  const lock = claimValue();
  const got = await claimMark(LOCK, LOCK_SECONDS, lock);
  if (got === "taken") return Response.json({ ok: true, busy: true }, { headers: { "Cache-Control": "no-store" } });
  if (got !== "ours") return Response.json({ ok: false, error: "lock_unknown" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  try {
    return await watchUsage();
  } finally {
    await releaseMark(LOCK, lock);
  }
}

async function watchUsage(): Promise<Response> {
  const started = Date.now();
  const video = await videoRun(started);
  const visits = await visitsRun(started);
  const orders = await ordersRun(started);
  // The parts whose inventory could not be read (issue #4145): the run still does everything else, then answers an
  // error that names them, never ok over a zero it did not read.
  const unreadParts = (["video", "visits", "orders"] as const).filter((name) => ({ video, visits, orders })[name].unread);
  const answer = (body: Record<string, unknown>) =>
    unreadParts.length
      ? Response.json({ ...body, ok: false, unread: unreadParts }, { status: 503, headers: { "Cache-Control": "no-store" } })
      : Response.json(body, { headers: { "Cache-Control": "no-store" } });

  // The delivery part on its own: a list or total Redis answered in an unknown shape (CX-123 rule 24) is never
  // "nobody is over". It is said as unknown, nobody is written to on it and its told list is left as it was; the
  // other parts above have run whatever it does, and the run answers an error naming it, with any unread inventory
  // above. An unread inventory alone makes every other answer below an error too (answer, above).
  // One date for the month's over list and the month's told list, so a run across midnight UTC reads both alike.
  const today = new Date();
  const toldList = toldKey(monthKey(today));
  let over: Awaited<ReturnType<typeof storesOverAllowance>>;
  try {
    over = await storesOverAllowance(today);
  } catch (error) {
    console.error("usage-watch: the stores over the delivery allowance are unknown today; nobody was written to about it", error);
    return Response.json(
      { ok: false, unread: ["delivery", ...unreadParts], video, visits, orders },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
  const allowance = bytesWords(DELIVERY_ALLOWANCE_BYTES);

  console.log(
    over.length === 0
      ? "usage-watch: every store inside the delivery allowance"
      : `usage-watch: ${over.length} over ${allowance} — ${over.map((s) => `${s.folder} ${bytesWords(s.bytes)}`).join(", ")}`,
  );

  // Who was already told, read exactly (CX-123 rule 24): nil is nobody yet; anything but a JSON list of names is
  // unknown, and is never "nobody told yet". Then nobody is written to about the allowance, the list is left as it
  // was, and the part is said as unknown, as above.
  let seen: Set<string>;
  try {
    seen = await readTold(toldList);
  } catch (error) {
    console.error("usage-watch: who was already told about the delivery allowance is unknown today; nobody was written to about it", error);
    return Response.json(
      { ok: false, unread: ["delivery", ...unreadParts], video, visits, orders },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
  const fresh = over.filter((s) => !seen.has(s.folder));
  if (fresh.length === 0) {
    return answer({ ok: true, over: over.length, told: 0, video, visits, orders });
  }

  // Whose these stores are, read exactly (lib/delivery.ts): unknown is never "no address on file". A read unknown as
  // a whole: nobody is written to about the allowance, support is told nothing, the told list is left as it was, and
  // the part is unknown. One store's owner unknown (undefined): that store only is postponed, below.
  let owners: (string | null | undefined)[];
  try {
    owners = await ownersOf(fresh.map((s) => s.folder));
  } catch (error) {
    console.error("usage-watch: who the stores over the delivery allowance belong to is unknown today; nobody was written to about it", error);
    return Response.json(
      { ok: false, unread: ["delivery", ...unreadParts], video, visits, orders },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
  let told = 0;
  const unknown: string[] = [];
  // Stores whose owner could not be read today: not written to, support not told, not recorded; tried next run.
  let unreadOwners = 0;
  // Stores over the allowance left for the next run because the run's own end came first.
  let notReached = 0;
  // Only a notice that went out is recorded as given: a refused send, a store left because no sender is configured,
  // or an ownerless store support could not be told about stays off the told list and is tried again next run.
  const given: string[] = [];
  // Kept as each notice goes out, not only at the end (Claude 7's cron hunt): a run stopped partway (the function's
  // time limit, a crash) wrote to some owners and recorded none, so the next day wrote to them again. Under the lock.
  // True only on exactly "OK" (CX-123 rule 24).
  const record = async (): Promise<boolean> => {
    const replies = await redisPipeline([["SET", toldList, JSON.stringify([...new Set([...seen, ...given])]), "EX", TOLD_SECONDS]]).catch(() => null);
    return repliesFor(replies, 1)?.[0] === "OK";
  };
  // Stores not written to today because their place on the told list could not be written first: tried next run.
  let unrecorded = 0;

  for (let i = 0; i < fresh.length; i += 1) {
    const store = fresh[i];
    const email = owners[i];
    if (email === undefined) {
      unreadOwners += 1;
      continue;
    }
    if (!email) {
      unknown.push(store.folder);
      continue;
    }
    if (!isSenderConfigured()) break;
    // The run's own end (#4583): the owners not reached are not on the told list, and are written to next run.
    if (Date.now() >= started + ENDS.delivery) {
      notReached = fresh.length - i;
      break;
    }
    // The store goes on the told list before its notice, for the list's own period, and comes off only on a certain
    // refusal (Codex L on #4529): a notice the provider may have accepted with its answer lost, or a run stopped
    // right after the send, never writes to the same owner again. A list not written exactly sends nothing to this
    // store today; the list is put back as it was, and the store is tried next run.
    given.push(store.folder);
    if (!(await record())) {
      given.pop();
      unrecorded += 1;
      if (!(await record())) console.error("usage-watch: the told list could not be put back after an unconfirmed write; a store may wait a period for its notice");
      continue;
    }
    const outcome = await sendEmailOutcome({ meter: { by: "company" },
      from: NIMBUS_FROM,
      to: email,
      replyTo: SUPPORT_EMAIL,
      subject: `Your store has sent out ${bytesWords(store.bytes)} this month`,
      text: [
        `Your store has handed out ${bytesWords(store.bytes)} of files so far this month. The`,
        `subscription covers ${allowance} a month, so you are past it.`,
        "",
        "Nothing has been stopped, and nothing will be stopped for this. Your buyers",
        "are getting what they paid for, at any number — we do not take money for a",
        "sale and then not complete it.",
        "",
        "Two things are worth knowing.",
        "",
        `Free downloads — copies given away rather than bought — pause on their own if a`,
        `store passes ${bytesWords(FREE_PAUSE_ABOVE_BYTES)} in a month, and start again when the month turns.`,
        "Anything anyone has bought is never affected by that.",
        "",
        "And if your store stays far above the allowance month after month, we will",
        "want to talk about a plan that fits what you are doing. This email is that",
        "conversation starting, which is what our Terms say we do before anything",
        "else happens. You have time, and you have a person to answer: reply to this",
        `email, or write to ${SUPPORT_EMAIL}.`,
        "",
        "If this is a surprise, it is worth checking whether a free product of yours",
        "has been shared somewhere you did not expect. Your studio shows the month's",
        "total under your plan.",
        "",
        `${SITE_URL}/studio`,
      ].join("\n"),
    }).catch((error) => {
      console.error("sending the allowance notice failed", error);
      return "uncertain" as const;
    });
    if (outcome === "sent") told += 1;
    if (outcome === "refused") {
      given.pop();
      // Off the list again, so the next run writes to the owner. Not confirmed, it may stay held: a notice that was
      // certainly not sent then waits for the list's period, never a second notice.
      if (!(await record())) console.error("usage-watch: a refused allowance notice could not be taken off the told list; it may wait a period");
    }
  }

  /*
    A store whose owner we cannot name is the one case left that a person has
    to look at — and it can only happen to a store that has delivered files
    without ever uploading one through the studio, which should not occur.
    It is said out loud rather than passed over in silence.
  */
  if (unknown.length > 0 && isSenderConfigured()) {
    const supportTold = await sendEmail({ meter: { by: "company" },
      from: NIMBUS_FROM,
      to: SUPPORT_EMAIL,
      subject: `${unknown.length} store(s) over the allowance could not be written to`,
      text: [
        "These folders are past the delivery allowance, and we have no address on",
        "file for whoever owns them, so the notice our Terms promise could not be",
        "sent automatically:",
        "",
        ...unknown.map((f) => `  ${f}`),
      ].join("\n"),
    }).catch((error) => {
      console.error("sending the unknown-owner notice failed", error);
      return false;
    });
    if (supportTold === true) given.push(...unknown);
  }


  await record();

  if (unrecorded > 0) {
    console.error(`usage-watch: ${unrecorded} store(s) over the delivery allowance could not be put on the told list before their notice; they were not written to and are tried again next run`);
  }
  if (unreadOwners > 0) {
    console.error(`usage-watch: ${unreadOwners} store(s) over the delivery allowance have an owner that could not be read today; they were not written to and are tried again next run`);
  }

  return answer({ ok: true, over: over.length, told, unknown: unknown.length, unreadOwners, unrecorded, notReached, video, visits, orders });
}

/**
 * The stores already told about the delivery allowance this month: the month's own list, joined with the old list of
 * all months while that one is still there (LEGACY_TOLD), each read in its own call. The join is written to the month's list and that write is
 * confirmed before the old list is deleted, each in its own call, and before anyone is written to: an unconfirmed
 * write or delete throws, so the delivery part sends nothing that run and the old list is still read the next run
 * (Codex X4 and N4 on #4502). There is no separate "migrated" mark that could be kept while the copy was lost.
 * Nil is none; any other shape throws.
 */
async function readTold(key: string): Promise<Set<string>> {
  const replies = repliesFor(await redisPipeline([["GET", key]]), 1);
  if (!replies) throw new UnknownReplyError("the stores told about the delivery allowance");
  const month = toldNames(replies[0]);
  const legacy = repliesFor(await redisPipeline([["GET", LEGACY_TOLD]]), 1);
  if (!legacy) throw new UnknownReplyError("the old told list of all months");
  if (legacy[0] === null) return month;
  const joined = new Set([...month, ...toldNames(legacy[0])]);
  const wrote = repliesFor(await redisPipeline([["SET", key, JSON.stringify([...joined]), "EX", TOLD_SECONDS]]), 1);
  if (!wrote || wrote[0] !== "OK") throw new UnknownReplyError("the copy of the old told list into this month's");
  const removed = repliesFor(await redisPipeline([["DEL", LEGACY_TOLD]]), 1);
  if (!removed || (removed[0] !== 0 && removed[0] !== 1)) throw new UnknownReplyError("the removal of the old told list");
  return joined;
}

/** One told list as Redis answered it: nil is none; any other shape than a JSON list of strings throws. */
function toldNames(raw: unknown): Set<string> {
  if (raw === null) return new Set();
  if (typeof raw !== "string") throw new UnknownReplyError("the stores told about the delivery allowance");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new UnknownReplyError("the stores told about the delivery allowance");
  }
  const names = stringList(parsed);
  if (!names) throw new UnknownReplyError("the stores told about the delivery allowance");
  return new Set(names);
}

type OrdersRun = { stores: number; failed: number; told: number; walked: Walked; unread?: true };

/**
 * Writes to each creator the first time a month's orders reach their plan's
 * figure, where new orders stop (lib/order-admission.ts). Nothing is billed:
 * since 17 October 2026 orders past a plan's figure are not sold.
 */
async function ordersRun(started: number): Promise<OrdersRun> {
  const out: OrdersRun = { stores: 0, failed: 0, told: 0, walked: "unknown" };
  const visit = async (folder: string) => {
    try {
      const store = await storeOf(folder);
      const month = store ? allowanceWindow(store)?.id : null;
      if (!store || !month) return;
      const orders = await ordersIn(folder, month);
      if (orders < Math.min(...Object.values(ORDERS_INCLUDED))) return;
      const limit = paidOrdersLimitFor(store);
      if (limit === null || orders < limit) return;
      out.stores += 1;
      if (!isSenderConfigured()) return;
      // The month's mark, kept with this run's value: given back only on a certain refusal (lib/usage-billing.ts).
      const word = await takeOrdersWord(folder, month);
      if (word === null) return;
      const outcome = await sendEmailOutcome({ meter: { by: "company" },
        from: NIMBUS_FROM,
        to: store.email,
        replyTo: SUPPORT_EMAIL,
        subject: `Your store has had ${ordersWords(orders)} ${standingOf(store) === "trial" ? "in its free trial" : "this billing month"}`,
        text: [
          `Your store has had ${ordersWords(orders)} ${standingOf(store) === "trial" ? "in its free trial" : "this billing month"}, which is the ${countWords(limit)} ${standingOf(store) === "trial" ? "a free trial" : "your plan"}`,
          "covers, so new orders are paused.",
          resetWords(store),
          ...(largerPlanFor(store) ? ["Moving to a larger plan opens them at once."] : []),
          "",
          "A buyer who presses buy now is told plainly that the store is not taking new",
          "orders right now, and nothing is charged. Anybody who was already paying",
          "finishes and gets everything they bought. Nothing is billed for orders, and",
          "nothing is asked of you.",
          "",
          "An order is a purchase confirmed, an offer taken after paying, a place in a",
          "purchase for several people, or a free copy sent; a call booked counts as two. An order whose sale paid",
          "your plan's share is not counted. Your studio shows the count as it grows,",
          `under your plan: ${SITE_URL}/studio`,
          "",
          `If the figure surprises you, reply to this email or write to ${SUPPORT_EMAIL}.`,
        ].join("\n"),
      }).catch((error) => {
        console.error("sending the orders notice failed", error);
        return "uncertain" as const;
      });
      if (outcome === "refused") await giveOrdersWordBack(folder, month, word);
      if (outcome === "sent") out.told += 1;
    } catch (error) {
      out.failed += 1;
      console.error("writing to a creator about orders failed", error);
    }
  };
  try {
    const ordered = await foldersOfTwoMonths(orderedFolders);
    out.walked = await walkPart("orders", (after) => walkOn(ordered, after, started + ENDS.orders, visit));
  } catch (error) {
    console.error("could not read the stores with orders", error);
    out.unread = true;
    // Its own summary line too, never only the error (Claude 5 ichw on #5466): no store was looked at.
    console.log("orders-watch: unread, the stores to look at are unknown; none was looked at");
    return out;
  }
  console.log(
    out.stores === 0
      ? "orders-watch: every store inside its orders"
      : `orders-watch: ${out.stores} at a plan's orders, ${out.failed} failed, ${out.told} written to`,
  );
  return out;
}
