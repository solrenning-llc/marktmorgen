/**
 * Deleting one person from one store, everywhere the store keeps them
 * (added 17 October 2026; ClickFunnels audit F64 and F28).
 *
 * Two doors lead here, and both do the same thing: a creator, or a teammate
 * whose role may delete people (lib/team-roles.ts, "erase"), presses
 * "Delete this person" on the buyer's page in the studio; or the person
 * proves their address by an emailed link and asks for it themselves
 * (lib/erasure-request.ts). Nobody is asked to do anything by hand.
 *
 * In order:
 *
 *   1. A one-way fingerprint of the address goes on the store's list of the
 *      deleted (lib/suppression.ts) before anything is taken away, so even
 *      an erasure cut short half-way never lets them be emailed again.
 *   2. Every module that keeps something about a person of a store forgets
 *      it, through the function it exports for that (lib/person-data.ts
 *      names each one, and tests/person-data-registry.test.ts fails when a
 *      module keeps something per person and is not there).
 *   3. The files they handed in and the photos on their reviews are deleted
 *      from the file store, or, when it does not answer, by the daily job
 *      that deletes uploads nobody kept, within a day.
 *   4. From the studio, the store's activity log notes that a person was
 *      deleted, by whom and how many records went, never the address; a
 *      person's own deletion is told to the store's owner by email instead.
 *
 * What is kept, and why, is the registry's "kept" entries: the payments on
 * the creator's own Stripe account, which are the creator's sales and tax
 * records and never stored here, and the few order records of ours a sale
 * or a refund still needs (lib/person-data.ts says which, field by field).
 *
 * Each step can be run again: an erasure that stopped half-way (a database
 * that did not answer) is finished by pressing again, and an erasure of
 * somebody already gone deletes nothing more.
 *
 * What it costs is counted before it is incurred, from the store's studio
 * figure (lib/store-allowance-rules.ts), whichever door it came through: the
 * part its record says (products, courses) before anything is read, the rest
 * once the courses are read and a few counts taken (lib/erasure-rules.ts,
 * erasureUnits), sized in tests/person-erasure.test.ts to cover what it sends.
 */
import { EMAIL_PATTERN, MAX_EMAIL_LENGTH, normaliseEmail } from "@/lib/auth";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { type Store, ensureListId, ensureStatsId, storeFolder, storeRef } from "@/lib/store";
import { readKindExact } from "@/lib/catalog";
import { readCoursesExact } from "@/lib/course";
import { emailKey, forgetLearnerPerson, learnerProbes, storeKey } from "@/lib/learn";
import { personKey } from "@/lib/person-key";
import { OWED_SLOT, owedErasureBytes, owedErasureCommand, owedErasureDoneCommand, owedErasureHeldCommand, owedErasureMark, ownErasureCommand, suppressCommand, suppressionPrint } from "@/lib/suppression";
import { UnknownReplyError, countOf, repliesFor, stringList } from "@/lib/redis-reply";
import { countData, giveData } from "@/lib/store-data";
import { takeAllowance } from "@/lib/store-allowance";
import { logTeam } from "@/lib/team";
import type { Role } from "@/lib/team-roles";
import { deleteFile } from "@/lib/file-store";
import { noteTaskUpload } from "@/lib/assignment";
import { type ErasedPart, type ErasureBy, type ErasureScope, type ErasureSize, erasureUnits } from "@/lib/erasure-rules";
import { idsOfKind } from "@/lib/catalog";
import { dealCount } from "@/lib/crm";
import { conversationCount } from "@/lib/inbox";
import { dmCount } from "@/lib/community-dm";
import { roomSize } from "@/lib/community-chat";
import { eventCount } from "@/lib/community-events";
import { certificateCount } from "@/lib/certificate";
import { forgetContactPerson } from "@/lib/contacts";
import { forgetClicksPerson } from "@/lib/mail-clicks";
import { forgetHealthPerson } from "@/lib/mail-health";
import { forgetWorkflowPerson } from "@/lib/flows";
import { forgetCrmPerson } from "@/lib/crm";
import { forgetCompanyPerson } from "@/lib/crm-companies";
import { forgetNotesPerson } from "@/lib/buyer-profile";
import { forgetFormsPerson } from "@/lib/form-store";
import { finishMarkProbes, forgetFinishPerson } from "@/lib/course-finish";
import { forgetQuizPerson, passedProbe } from "@/lib/quiz";
import { forgetTasksPerson } from "@/lib/assignment";
import { forgetSubmissionsPerson } from "@/lib/submission-store";
import { certificateProbe, forgetCertificatesPerson } from "@/lib/certificate";
import { forgetLessonCommentsPerson } from "@/lib/lesson-comments";
import { forgetLessonNotesPerson } from "@/lib/lesson-notes";
import { forgetCommunityPerson } from "@/lib/community-erasure";
import { forgetWaitlistPerson, waitlistMarks } from "@/lib/waitlist";
import { forgetStockAlertPerson } from "@/lib/stock-alerts";
import { DROPPED_PROBES, type RemovedCourse, droppedCourseIds, droppedCourseRecords } from "@/lib/removed-courses";
import { forgetBondPerson } from "@/lib/affiliate-bond";
import { forgetLeadPerson } from "@/lib/affiliate-leads";
import { forgetImportedPerson } from "@/lib/imported-purchases";
import { forgetPodcastPerson, podcastProductCount } from "@/lib/podcast-access";
import { forgetWelcomePerson } from "@/lib/welcome-offer-send";
import { forgetWinbackPerson } from "@/lib/winback-send";
import { forgetRecoveryPerson } from "@/lib/checkout-recovery";
import { checkoutAskCount, forgetAskPerson } from "@/lib/checkout-ask";
import { forgetAssistReminderPerson } from "@/lib/assistant-reminder";
import { forgetInvitesPerson } from "@/lib/move-members";
import { forgetInboxPerson } from "@/lib/inbox";
import { forgetDiscordPerson } from "@/lib/discord-access";
import { forgetSyncPerson } from "@/lib/email-sync";
import { forgetLedgerCopy } from "@/lib/segments";
import { forgetReadingsPerson } from "@/lib/store-readings";
import { forgetFeedCopyPerson } from "@/lib/calendar-sync";
import { forgetHealthCopy } from "@/lib/member-health";
import { forgetBenefitPerson } from "@/lib/tier-benefits";
import { forgetReviewsPerson } from "@/lib/reviews";
import { dropReviewQuotes, keepStoreQuotes } from "@/lib/store-quotes";
import { forgetVoicePerson } from "@/lib/customer-voice";
import { forgetLibraryPerson, hideLibraryPerson } from "@/lib/buyer-library";
import { forgetNoted } from "@/lib/erasure-index";
import { forgetRequestsPerson } from "@/lib/payment-request-store";
import { forgetAgreementsPerson } from "@/lib/agreement-store";
import { forgetShipmentMail } from "@/lib/shipment-mail-outbox";
import { forgetOrderConfirmationMail } from "@/lib/order-confirmation-outbox";


/**
 * One module's part of an erasure: its name, as lib/person-data.ts gives it,
 * and what it forgets. `only` is the one door it runs for, when it is not
 * both: a store's team cannot delete a buyer's review by deleting the buyer
 * (the FTC's rule on consumer reviews forbids suppressing them, lib/reviews.ts),
 * nor take away what an import gave a buyer for a purchase made elsewhere.
 */
type Eraser = { module: string; only?: ErasureBy; waits?: string[] | "all"; run: (scope: ErasureScope, files: string[], notes: Set<ErasureNote>) => Promise<number> };

/** Something the creator should know, said with the result. */
export type ErasureNote = "discord-roles" | "email-platform";

/**
 * Every eraser, in the order they run. The last two are what a person's
 * deletion link is sent by, their row on the store's list and the store in
 * their library (`knows` and storesKnownFor, lib/erasure-request.ts). The
 * store in the library, a one-way hash of the address that nothing writes to
 * them by, waits for everything else and for the files, and for a deletion
 * that they asked for themselves and is not finished, so one asking for
 * every store is sent a link again; from the start of the first, they are
 * not shown it (hideLibraryPerson). The row does not: it would go on being
 * written to, exported and advertised to. It waits only for the module that
 * finds the key of their links by it. Once it is gone, a new link from the
 * store is sent by the note that the deletion is not finished
 * (lib/suppression.ts owedErasureCommand), without which none begins (#4601).
 */
export const ERASERS: Eraser[] = [
  { module: "lib/order-confirmation-outbox.ts", run: (s) => forgetOrderConfirmationMail(s.statsId, s.email) },
  { module: "lib/shipment-mail-outbox.ts", run: (s) => forgetShipmentMail(s.statsId, s.email) },
  { module: "lib/flows.ts", run: async (s) => (await forgetWorkflowPerson(s.store, s.email)).flows },
  { module: "lib/mail-clicks.ts", run: (s) => forgetClicksPerson(s.listId, s.email) },
  { module: "lib/mail-health.ts", run: (s) => forgetHealthPerson(s.store, s.email) },
  { module: "lib/crm.ts", run: (s) => forgetCrmPerson(s.statsId, s.person, s.email, s.store) },
  // Taken off any company they were linked to, the room it took given back (639 [GL7](4)).
  { module: "lib/crm-companies.ts", run: (s) => forgetCompanyPerson(s.statsId, s.person, undefined, s.store) },
  { module: "lib/payment-request-store.ts", run: (s) => forgetRequestsPerson(s.sid, s.email) },
  { module: "lib/agreement-store.ts", run: (s) => forgetAgreementsPerson(s.sid, s.email) },
  { module: "lib/buyer-profile.ts", run: (s) => forgetNotesPerson(s.statsId, s.person, s.store) },
  { module: "lib/form-store.ts", run: (s) => forgetFormsPerson(s.statsId, s.email, s.store) },
  {
    module: "lib/learn.ts",
    run: (s) => forgetLearnerPerson(s.store, s.email, s.courses.map((c) => ({ courseId: c.courseId, moduleIds: c.moduleIds }))),
  },
  { module: "lib/course-finish.ts", run: (s) => forgetFinishPerson(s.courses.map((c) => c.courseId), s.email) },
  { module: "lib/quiz.ts", run: (s) => forgetQuizPerson(s.courses.map((c) => ({ courseId: c.courseId, lessonIds: c.lessonIds })), s.learner, s.store) },
  {
    module: "lib/assignment.ts",
    run: async (s, files) => {
      let records = 0;
      for (const c of s.courses) {
        // The files handed in are kept for a repeat before their records go (#4808): once deleted, nothing else leads
        // to them. Kept from the eraser's own read, so a record that does not read, whose file only forgetTasksPerson
        // finds in the assignment's files hash, is kept too (Codex X4). Not kept: nothing is deleted and this part fails.
        const done = await forgetTasksPerson(c.courseId, c.lessonIds, s.learner, storeKey(s.store), async (paths) => {
          if (!(await keepFiles(s.listId as string, s.email, paths))) throw new Error("the paths of a student's files could not be kept before their records are deleted");
        });
        records += done.records;
        files.push(...done.files);
      }
      return records;
    },
  },
  // Files they sent for review (750 [CD1]): open uploads given up, records deleted, files deleted with the rest below.
  { module: "lib/submission-store.ts", run: async (s, files) => forgetSubmissionsPerson(await storeFolder(storeRef(s.store)), s.learner, files, undefined, s.store) },
  { module: "lib/certificate.ts", run: (s) => forgetCertificatesPerson(s.courses.map((c) => c.courseId), s.email, s.store) },
  {
    module: "lib/lesson-comments.ts",
    run: async (s) => {
      let records = 0;
      for (const c of s.courses) records += await forgetLessonCommentsPerson(c.courseId, c.lessonIds, s.learner, s.store);
      return records;
    },
  },
  { module: "lib/lesson-notes.ts", run: (s) => forgetLessonNotesPerson(s.statsId, s.learner, s.store) },
  { module: "lib/community-erasure.ts", run: (s) => (s.communityId ? forgetCommunityPerson(s.communityId, s.learner, s.email, s.productIds, s.store) : Promise.resolve(0)) },
  { module: "lib/waitlist.ts", run: (s) => forgetWaitlistPerson(s.statsId, [...s.productIds, ...(s.waitlistIds ?? [])], s.email, s.store) },
  { module: "lib/stock-alerts.ts", run: (s) => forgetStockAlertPerson(s.statsId, s.productIds, s.email) },
  { module: "lib/affiliate-bond.ts", run: (s) => forgetBondPerson(s.statsId, s.email) },
  { module: "lib/affiliate-leads.ts", run: (s) => forgetLeadPerson(s.store, s.email) },
  { module: "lib/imported-purchases.ts", only: "person", run: (s) => forgetImportedPerson(s.statsId, s.email, s.store) },
  { module: "lib/podcast-access.ts", run: (s) => forgetPodcastPerson(s.store, s.productIds, s.email) },
  { module: "lib/welcome-offer-send.ts", run: (s) => forgetWelcomePerson(s.statsId, s.email) },
  { module: "lib/winback-send.ts", run: (s) => forgetWinbackPerson(s.statsId, s.productIds, s.email) },
  { module: "lib/checkout-recovery.ts", run: (s) => forgetRecoveryPerson(s.statsId, s.productIds, s.email) },
  { module: "lib/checkout-ask.ts", run: (s) => forgetAskPerson(s.statsId, s.email, s.checkoutAsks) },
  { module: "lib/assistant-reminder.ts", run: (s) => forgetAssistReminderPerson(s.statsId, s.email) },
  { module: "lib/move-members.ts", run: (s) => forgetInvitesPerson(s.store, s.productIds, s.email) },
  { module: "lib/inbox.ts", run: (s) => forgetInboxPerson(s.statsId, s.email) },
  {
    module: "lib/discord-access.ts",
    run: async (s, _files, notes) => {
      const done = await forgetDiscordPerson(s.store, s.email, s.productIds);
      if (done.rolesLeft) notes.add("discord-roles");
      return done.records;
    },
  },
  {
    module: "lib/email-sync.ts",
    run: async (s, _files, notes) => {
      if (s.store.emailSync) notes.add("email-platform");
      return forgetSyncPerson(s.statsId, s.email);
    },
  },
  { module: "lib/segments.ts", run: (s) => forgetLedgerCopy(s.statsId) },
  // The studio's kept reading of the sales names the biggest buyers by address (inbox C4-48): it goes, and is read again.
  { module: "lib/store-readings.ts", run: (s) => forgetReadingsPerson(s.statsId) },
  // The private calendar feed's kept file names who booked (review of #2111): it goes, and is made again.
  { module: "lib/calendar-sync.ts", run: (s) => forgetFeedCopyPerson(s.statsId) },
  { module: "lib/member-health.ts", run: (s) => forgetHealthCopy(s.store) },
  { module: "lib/tier-benefits.ts", run: (s) => forgetBenefitPerson(s.store, s.person) },
  {
    module: "lib/reviews.ts",
    only: "person",
    run: async (s, files) => {
      // Each photo goes into `files` before its review's delete is tried, so a run that throws still deletes it. Their
      // name and words leave the store page's quotes before the reviews go (lib/store-quotes.ts); when that fails, this
      // part fails and the reviews are kept for the retry.
      // Their photos' paths are kept for a repeat first, before any review goes (#4808, 3rjdf): once a review is deleted
      // nothing else leads to its photo. Not kept: nothing is deleted and this part fails, the reviews kept for the retry.
      const done = await forgetReviewsPerson(s.statsId, s.productIds, s.email, s.store, files, async (reviews) => {
        const photos = reviews.flatMap((review) => (review.photo?.path ? [review.photo.path] : []));
        if (!(await keepFiles(s.listId as string, s.email, photos))) throw new Error("the paths of a person's review photos could not be kept before their reviews are deleted");
        await dropReviewQuotes(s.store, reviews);
      });
      // Then the quotes are kept again from the reviews as they now stand, under the store's lock, even when this run
      // found none: a review an earlier run deleted is not found again, a refresh that read one before its delete has
      // written by now, and other buyers' quotes taken off above come back. When they cannot be kept, they are all
      // taken off; this part fails only when that is not confirmed either.
      await keepStoreQuotes(s.store);
      return done.records;
    },
  },
  // The month's summary of what customers say quotes their reviews (rule 28): it goes after them, and a reading under way is not kept.
  { module: "lib/customer-voice.ts", run: (s) => forgetVoicePerson(s.statsId) },
  { module: "lib/erasure-index.ts", run: (s) => forgetNoted(s.statsId, s.email) },
  {
    module: "lib/contacts.ts",
    waits: ["lib/mail-clicks.ts"],
    run: (s) => forgetContactPerson(s.listId, s.email, s.store),
  },
  { module: "lib/buyer-library.ts", waits: "all", run: (s) => forgetLibraryPerson(s.sid, s.email) },
];

export type ErasureResult =
  | { ok: true; parts: ErasedPart[]; records: number; notes: ErasureNote[] }
  | { ok: false; reason: "email" | "unavailable" | "limit"; message?: string }
  /** `failed` is what could not be deleted; `waiting`, what was left for the next try because of it (`waits`, ERASERS). */
  | { ok: false; reason: "incomplete"; parts: ErasedPart[]; failed: string[]; waiting: string[] };

/** Works out where one person may be found in one store. */
/**
 * The dropped courses (lib/removed-courses.ts) where this learner has a record, and how many were looked at: their
 * student row, lessons done, quizzes passed or a certificate, asked of the modules that keep them. Every reply read
 * exactly: anything but a 0 or a 1 throws, never "no record".
 */
async function droppedCoursesOf(statsId: string, learner: string, skip: ReadonlySet<string>): Promise<{ courses: RemovedCourse[]; probed: number }> {
  // The list holds each dropped course's id and product only; a course's lessons and modules are read only where the
  // person has something (#4542 review: reading every course's ids cost more than the erasure counted).
  const dropped = (await droppedCourseIds(statsId)).filter((c) => !skip.has(c.courseId));
  if (!dropped.length) return { courses: [], probed: 0 };
  const probes = dropped.flatMap((c) => [...learnerProbes(c.courseId, learner), passedProbe(c.courseId, learner), certificateProbe(c.courseId, learner), ...finishMarkProbes(c.courseId, learner)]);
  if (probes.length !== dropped.length * DROPPED_PROBES) throw new Error("a dropped course's probes are not DROPPED_PROBES");
  const replies = repliesFor(await redisPipeline(probes), probes.length);
  if (!replies || !replies.every((r) => r === 0 || r === 1)) throw new UnknownReplyError("a person's records in a store's dropped courses");
  const hit = dropped.filter((_, i) => replies.slice(i * DROPPED_PROBES, (i + 1) * DROPPED_PROBES).some((r) => r === 1));
  return { courses: await droppedCourseRecords(statsId, hit), probed: dropped.length };
}

export async function erasureScope(store: Store, email: string): Promise<ErasureScope | null> {
  const ref = storeRef(store);
  let current: Store | null = store;
  if (!current.statsId) current = await ensureStatsId(ref);
  if (current && !current.listId) current = await ensureListId(ref);
  if (!current?.statsId || !current.listId) return null;
  const listings = await readKindExact(current, "course");
  const courseOf = new Map(listings.flatMap((l) => (l.course?.id ? [[l.course.id, l.id] as const] : [])));
  // Read exactly (rule 24): an outline kept but unreadable throws, so the deletion answers "unavailable" and is
  // pressed again, never done with the person's records in that course still kept; only a confirmed absent one is left out.
  const courses = await readCoursesExact([...courseOf.keys()]);
  // And the courses the store dropped where this person has a record (lib/removed-courses.ts): their records kept under
  // one are still reached. Read exactly: a list or a probe that cannot be read throws, so the erasure is pressed again.
  const dropped = await droppedCoursesOf(current.statsId, emailKey(email), new Set(courses.keys()));
  // And the waitlists of products no longer in the catalog: marked coming soon or still being dropped (lib/waitlist.ts,
  // #4462). Counted and capped before they are read, every mark read counted in the size; unknown throws.
  const catalogIds = current.catalog.items.map((item) => item.id);
  const inCatalog = new Set(catalogIds);
  const marks = await waitlistMarks(current.statsId);
  return {
    store: current,
    sid: current.sid,
    statsId: current.statsId,
    listId: current.listId,
    email,
    person: personKey(current.statsId, email),
    learner: emailKey(email),
    courses: [...courses.values()].map((course) => ({
      productId: courseOf.get(course.id) ?? "",
      courseId: course.id,
      lessonIds: course.modules.flatMap((m) => m.lessons.map((l) => l.id)),
      moduleIds: course.modules.map((m) => m.id),
    })).concat(dropped.courses),
    productIds: catalogIds,
    waitlistIds: marks.ids.filter((id) => !inCatalog.has(id)),
    waitlistMarks: marks.read,
    communityId: current.community?.id ?? null,
    droppedCourses: dropped.probed,
    droppedRecords: dropped.courses.length,
  };
}

/** How big this erasure is: the store's catalogue and courses, and the few things counted to know it. */
export async function erasureSize(scope: ErasureScope): Promise<ErasureSize> {
  const id = scope.communityId;
  const [deals, conversations, dmConversations, roomMessages, events, certificates, podcastProducts, checkoutAsks] = await Promise.all([
    dealCount(scope.statsId),
    conversationCount(scope.statsId),
    id ? dmCount(id, scope.learner) : 0,
    id ? roomSize(id) : 0,
    id ? eventCount(id) : 0,
    certificateCount(scope.courses.map((c) => c.courseId)),
    podcastProductCount(scope.statsId),
    checkoutAskCount(scope.statsId, scope.email),
  ]);
  return {
    products: scope.productIds.length,
    courses: scope.courses.length,
    lessons: scope.courses.reduce((sum, c) => sum + c.lessonIds.length, 0),
    deals,
    conversations,
    dmConversations,
    roomMessages,
    events,
    certificates,
    droppedCourses: scope.droppedCourses ?? 0,
    droppedRecords: scope.droppedRecords ?? 0,
    podcastProducts,
    checkoutAsks,
    waitlists: scope.waitlistMarks ?? 0,
  };
}

/** The part an erasure names when the person's files could be neither deleted nor queued, or their kept paths read. */
const FILES_PART = "lib/person-erasure.ts#files";
/**
 * Where the paths of a person's files not yet deleted are kept for a repeat (#4808): under the person's deletion print
 * for the store, never the address. With no expiry (Codex L on #4871): once the records that named the files are gone,
 * these paths are the last reference to them, so each stays until its file is deleted or queued for the daily cleanup,
 * and only then is it let go (SREM). The person's copy reads them (lib/person-copy.ts).
 */
export const filesKeyOf = (listId: string, email: string) => `nl:erase:files:${listId}:${suppressionPrint(listId, email)}`;

/**
 * Keeps these paths for a repeat erasure, confirmed exactly (an SADD of at most their count), before anything that leads
 * to them is deleted (#4808): false when that is not confirmed, and then nothing is deleted. No expiry (filesKeyOf).
 */
async function keepFiles(listId: string, email: string, paths: string[]): Promise<boolean> {
  if (!paths.length) return true;
  const key = filesKeyOf(listId, email);
  const replies = await redisPipeline([["SADD", key, ...paths]]).then((r) => repliesFor(r, 1), () => null);
  const added = replies ? countOf(replies[0]) : null;
  return added !== null && added <= paths.length;
}

/**
 * Deletes one person from one store. `by` says which door: the team, with
 * who pressed it and their role for the activity log, or the person.
 */
export async function erasePerson(
  store: Store,
  rawEmail: string,
  by: { kind: Extract<ErasureBy, "team">; who: string; role: Role } | { kind: Extract<ErasureBy, "person"> },
): Promise<ErasureResult> {
  const email = normaliseEmail(typeof rawEmail === "string" ? rawEmail : "");
  if (!email || email.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(email)) return { ok: false, reason: "email" };
  if (!isRedisConfigured()) return { ok: false, reason: "unavailable" };
  // What the store's record says, before anything is read.
  const first = erasureUnits({ products: store.catalog.items.length, courses: idsOfKind(store, "course").length });
  const taken = await takeAllowance(store, "studio", first);
  if (!taken.ok) return { ok: false, reason: taken.reason === "used" ? "limit" : "unavailable", message: taken.message };
  const scope = await erasureScope(store, email).catch(() => null);
  if (!scope) return { ok: false, reason: "unavailable" };
  // Then the rest, once the courses are read and the counts taken.
  const size = await erasureSize(scope).catch(() => null);
  if (!size) return { ok: false, reason: "unavailable" };
  const rest = erasureUnits(size) - first;
  if (rest > 0) {
    const more = await takeAllowance(store, "studio", rest);
    if (!more.ok) return { ok: false, reason: more.reason === "used" ? "limit" : "unavailable", message: more.message };
  }

  scope.checkoutAsks = size.checkoutAsks;
  // First, and on its own: whatever happens next, they are never written to again. Its second is Redis's (ERASED_PRINT).
  // With it, the note that this deletion is not finished (#4601): whatever stops it, the store still knows whom it owes
  // one. Its reply read exactly: not confirmed, nothing is deleted, so what a new link is sent by never goes without it.
  // The notes there before are read first: a person's own deletion, once done, lets go of the team's that it found.
  // Its room is counted first, and given back when it was there already or is let go: a note is never kept uncounted.
  const mark = owedErasureMark();
  const noteRoom = [{ slot: OWED_SLOT, bytes: owedErasureBytes(scope.listId as string, email, by.kind, mark) }];
  if (!(await countData(store, noteRoom)).ok) {
    // Not counted, nothing is deleted; they are still never written to again.
    await redisPipeline([suppressCommand(scope.listId as string, email)]);
    return { ok: false, reason: "unavailable" };
  }
  const begun = repliesFor(await redisPipeline([suppressCommand(scope.listId as string, email), owedErasureHeldCommand(scope.listId as string, email), owedErasureCommand(scope.listId as string, email, by.kind, mark)]), 3);
  const owedBefore = repliesFor(begun?.[1], 2);
  const teams = owedBefore?.[1];
  if ((begun?.[2] !== 0 && begun?.[2] !== 1) || (teams !== null && typeof teams !== "string")) return { ok: false, reason: "unavailable" };
  if (begun?.[2] === 0) await giveData(store, noteRoom);
  // A person's own deletion is noted as theirs too, before anything is deleted (lib/suppression.ts ownErasureCommand):
  // it takes their purchases and a team's does not, so a PayPal order still owed to them is then not handed over
  // (lib/paypal-delivery.ts). Its reply read exactly (CX-123 rule 24): not confirmed, the deletion still runs and
  // answers "incomplete", so the person's link presses it again (lib/erasure-request.ts).
  let ownNoted = by.kind !== "person";
  if (!ownNoted) {
    const noted = await redisPipeline([ownErasureCommand(scope.listId as string, email)]).then((replies) => repliesFor(replies, 1), () => null);
    ownNoted = noted?.[0] === 0 || noted?.[0] === 1;
  }

  const parts: ErasedPart[] = [];
  const failed: string[] = ownNoted ? [] : ["lib/suppression.ts"];
  const waiting: string[] = [];
  const files: string[] = [];
  const notes = new Set<ErasureNote>();
  const erase = async (eraser: Eraser) => {
    if (eraser.only && eraser.only !== by.kind) return;
    if (eraser.waits === "all" ? failed.length : eraser.waits?.some((module) => failed.includes(module))) {
      if (!failed.includes(eraser.module)) waiting.push(eraser.module);
      return;
    }
    try {
      parts.push({ module: eraser.module, records: await eraser.run(scope, files, notes) });
    } catch (error) {
      console.error(`deleting a person: ${eraser.module} could not finish`, error);
      failed.push(eraser.module);
    }
  };
  // The store leaves the library that they are shown before anything slow: opened while this runs, or after a run cut
  // off, it would make them new links to a store that is deleting them. A request for every store still finds it.
  try {
    await hideLibraryPerson(scope.sid, email);
  } catch (error) {
    console.error("deleting a person: the store could not be taken out of their library", error);
    failed.push("lib/buyer-library.ts");
  }
  for (const eraser of ERASERS) if (!eraser.waits) await erase(eraser);
  // Before the files, whose store may take longer than this run has: nobody stays on the list for a slow one.
  for (const eraser of ERASERS) if (eraser.waits && eraser.waits !== "all") await erase(eraser);
  // The person's files (#4808). The paths a step found are kept, under the person's deletion print (never the address),
  // until each is deleted or queued for the daily job: a repeat erasure finds nothing more through the records already
  // deleted, so it reads them from there first. Deleted now; if the file store does not answer, handed to the daily
  // job that deletes uploads nobody kept (app/api/cron/courses), each path on its own and a failed one tried again at
  // once. Any path neither deleted nor queued, or kept paths that cannot be read, say the erasure is incomplete (never
  // thrown, so the team's log says "not complete"), and the paths stay kept for the next try.
  const pendingKey = filesKeyOf(scope.listId as string, email);
  const keptReply = await redisPipeline([["SMEMBERS", pendingKey]]).then((replies) => repliesFor(replies, 1), () => null);
  const kept = keptReply ? stringList(keptReply[0]) : null;
  if (!kept) failed.push(FILES_PART);
  const unique = [...new Set([...files, ...(kept ?? [])])];
  if (unique.length) {
    // Paths found this run and not kept yet (a review's photo, a file a record did not say): kept before the file store
    // is asked, so a repeat finds them if neither the deletion nor the queue takes them.
    const fresh = files.filter((path) => !(kept ?? []).includes(path));
    const keptNow = await keepFiles(scope.listId as string, email, [...new Set(fresh)]);
    let lost = 0;
    await deleteFile(unique, "privacy_request").catch(async (error: unknown) => {
      console.error("deleting a person: their files go with the daily job instead", error);
      const queue = (paths: string[]) => Promise.allSettled(paths.map((path) => noteTaskUpload(path, 0)));
      const first = await queue(unique);
      const again = unique.filter((_, i) => first[i].status === "rejected");
      const second = again.length ? await queue(again) : [];
      lost = again.filter((_, i) => second[i].status === "rejected").length;
    });
    if (lost) {
      console.error(`deleting a person: ${lost} of their files could be neither deleted nor queued for deletion${keptNow ? "; kept for a repeat" : ""}`);
      if (!failed.includes(FILES_PART)) failed.push(FILES_PART);
    } else {
      // Every path deleted or queued: only those are let go (SREM), so a deletion of the same person running at the
      // same time keeps what it added. Read exactly.
      const gone = await redisPipeline([["SREM", pendingKey, ...unique]]).then((replies) => repliesFor(replies, 1), () => null);
      const count = gone ? countOf(gone[0]) : null;
      if ((count === null || count > unique.length) && !failed.includes(FILES_PART)) failed.push(FILES_PART);
    }
  }
  // The store stays among those they joined while a deletion they asked for themselves is not finished: one for every store, asked
  // for again, finds this one by it (lib/erasure-request.ts), and a team's leaves what only theirs takes. Theirs, once
  // done, takes it. Read here, not as this began, so one they asked for since counts; not known, this waits.
  let theirsOwed = false;
  if (by.kind === "team" && !failed.length) {
    const held = await redisPipeline([owedErasureHeldCommand(scope.listId as string, email)]).then((replies) => repliesFor(repliesFor(replies, 1)?.[0], 2)?.[0], () => undefined);
    if (held !== null && typeof held !== "string") failed.push("lib/suppression.ts");
    theirsOwed = typeof held === "string";
  }
  if (!theirsOwed) for (const eraser of ERASERS) if (eraser.waits === "all") await erase(eraser);
  // All of it done: the note that it is not goes last. The deletion is finished whether or not that is confirmed: nothing
  // of theirs is left, and a note that stays only has a new link sent when they ask again, which lets it go. Each lets go
  // only what it wrote itself: one begun since has written its own, and may not finish. A person's own takes all that a
  // team's takes, so it lets go of the team's too, the one it found as it began; a team's leaves what the person bought
  // elsewhere (lib/imported-purchases.ts), so it never lets go of what a person's own still owes.
  if (!failed.length) {
    const letGo: ["person" | "team", string][] = [[by.kind, mark]];
    if (by.kind === "person" && teams !== null) letGo.push(["team", teams]);
    const gone = await redisPipeline(letGo.map(([whose, held]) => owedErasureDoneCommand(scope.listId as string, email, whose, held))).catch(() => null);
    if (!gone) console.error("the note of a finished deletion could not be let go");
    const freed = letGo.reduce((sum, [whose, held], i) => sum + (gone?.[i] === 1 ? owedErasureBytes(scope.listId as string, email, whose, held) : 0), 0);
    if (freed) await giveData(store, [{ slot: OWED_SLOT, bytes: freed }]);
  }
  const records = parts.reduce((sum, p) => sum + p.records, 0);
  // The team's own deletions go in its activity log; a person's own is told to the owner by email (lib/erasure-request.ts).
  // What really happened, never more (#4333): a deletion with a part that could not finish says it is not complete, how
  // many parts are left and how to finish, so the owner and the team reading it later know one is owed. In plain words
  // on a screen the creator reads: a count, never the parts' source file names (Claude 3 and Claude 7 on #4336), so
  // the line also stays whole within the log's 200 characters. Never the address.
  if (scope.sid && by.kind === "team") {
    const counted = `${records} ${records === 1 ? "record" : "records"}`;
    const owed = failed.length + waiting.length;
    const left = `${owed} ${owed === 1 ? "part" : "parts"}`;
    const what = failed.length
      ? `People: deleting a person is not complete (${counted} deleted; ${left} could not be deleted yet). Delete the same person again to finish.`
      : `People: deleted a person and everything kept about them (${counted})`;
    await logTeam(scope.sid, { who: by.who, role: by.role, what });
  }
  if (failed.length) return { ok: false, reason: "incomplete", parts, failed, waiting };
  return { ok: true, parts, records, notes: [...notes] };
}
