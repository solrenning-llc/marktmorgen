import { CourseCommentsStudio, type StudioComment } from "@/components/course-comments-studio";
import { commentsOn, markSeen, recentComments } from "@/lib/lesson-comments";
import { CREATOR_AUTHOR, commentClock } from "@/lib/lesson-comments-rules";
import type { Metadata } from "next";
import { aiAvailableFor, aiLeft } from "@/lib/ai";
import { aiOnValue } from "@/lib/ai-on-value";
import Link from "next/link";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { storeFolder } from "@/lib/store";
import { countStudio, studioPath, studioView } from "@/lib/studio-route";
import { StudioHeader } from "@/components/studio-header";
import { StudioTrail } from "@/components/breadcrumb";
import { StudioStorePin } from "@/components/studio-store-pin";
import { StudioEmptyState } from "@/components/empty-state";
import { productSegment } from "@/lib/product-slug";
import { activePlan } from "@/lib/product-extras";
import { accessEndAhead, lessonCount, lessonsInOrder, readCourse } from "@/lib/course";
import { captionsAnchor, lessonCaptionCheck } from "@/lib/course-access-check";
import { CourseAccessCheck } from "@/components/course-access-check";
import { emailKey, studentEmail } from "@/lib/learn";
import { canSellProduct } from "@/lib/store-checkout";
import { passedFor } from "@/lib/quiz";
import { CERT_BACKFILL_PER_DRAW, certificatesFor } from "@/lib/certificate";
import { certsHref, certsPageOf } from "@/lib/certificate-pages";
import { OnceInAddress } from "@/components/once-in-address";
import { progressHref, studentsAsked, studentsHref, studentsShown } from "@/lib/student-pages";
import { CertificateValidity } from "@/components/certificate-validity";
import {
  CertificateSwitch, CourseAccessEnd, CourseStart,
  CourseEditor,
  GiveTriesBack,
  StudentAccess,
  WithdrawCertificate,
} from "@/components/course-editor";
import { readListing, readTitles, visibleIds } from "@/lib/catalog";
import { CourseShelfStudio } from "@/components/course-shelf-studio";
import { CourseNextStep } from "@/components/course-next-step";
import { MAX_NEXT_STEP_LINE } from "@/lib/course-next-step-rules";
import { templateById } from "@/lib/course-templates";
import { isStreamConfigured, streamCaptions, streamStates } from "@/lib/stream";
import { autoCaptionStates, autoCaptionsMoney } from "@/lib/auto-captions";
import { CaptionsRefundsOwed } from "@/components/captions-refunds-owed";
import { SUPPORT_EMAIL } from "@/lib/creator-research";
import { isBillingConfigured } from "@/lib/billing";
import { can } from "@/lib/team-roles";
import { NO_BUYER_ADDRESSES, seesBuyerAddresses } from "@/lib/buyer-addresses";
import { parseLanguage } from "@/lib/store-language";
import { CourseWorkStudio, type StudioWork } from "@/components/course-work-studio";
import { SubmissionReview } from "@/components/submission-review";
import { SUBMISSIONS_READY } from "@/lib/submission-switch";
import { isUnreadSubmission, submissionsOf, waitingWork } from "@/lib/assignment";


export const metadata: Metadata = {
  title: "Your course — Marktmorgen",
  robots: { index: false, follow: false },
};

function day(seconds: number): string {
  if (!seconds) return "—";
  return new Date(seconds * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

/** Where a creator builds a course: modules, lessons, and who is taking it. */
export default async function StudioCoursePage({
  params,
  searchParams,
}: {
  params: Promise<{ product: string }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { product: productId } = await params;
  const query = await searchParams;
  const initialTemplate = typeof query.template === "string" ? templateById(query.template) : null;
  // Which store, and whether this person's role there has "products" (lib/studio-route.ts).
  const found = await studioView(await cookies(), typeof query.store === "string" ? query.store : undefined, "products");
  if (!found.ok) {
    if (found.reason === "signed_out") redirect("/signin");
    redirect(found.store ? studioPath(found.store, "team=forbidden") : "/studio");
  }
  const { view } = found;
  const { store } = view;
  // Students' email addresses are orders data (ALL-160): a role without "orders", such as an Editor, sees the
  // course and its students' progress without them, and is told why (lib/buyer-addresses.ts).
  const seesBuyers = seesBuyerAddresses(view.role);
  const product = await readListing(store, productId);
  if (!product?.course) redirect(studioPath(store));
  const course = await readCourse(product.course.id);
  if (!course) redirect(studioPath(store));
  const folder = await storeFolder(view.ref);
  // Where each lesson video kept by the video service stands (lib/stream.ts).
  const videoPaths = lessonsInOrder(course).flatMap(({ lesson }) => (lesson.video ? [lesson.video.pathname] : []));
  const streams = await streamStates(videoPaths).catch(() => ({}));
  // And the languages each one has captions in.
  const captions = await streamCaptions(videoPaths).catch(() => null);
  // And those being written by AI (lib/auto-captions.ts), which only somebody
  // who may spend on the plan's card, on a store with a plan, may ask for; and
  // those whose captions could not be confirmed, kept for a person (`held`).
  // Null when it could not be read (rule 24): said as unknown, never as none.
  const captionStates = await autoCaptionStates(videoPaths).catch(() => null);
  const writing = captionStates ? captionStates.writing : null;
  const held = captionStates ? captionStates.held : [];
  // AI captions money not settled, shown to whoever may see the plan's card: refunds Stripe has not confirmed yet
  // (main's CaptionsRefundsOwed), and charges kept for a person, apart. One exact read for both (autoCaptionsMoney):
  // null when it could not be read (rule 24), so the page says so instead of hiding as if nothing were owed.
  const captionsMoney: Awaited<ReturnType<typeof autoCaptionsMoney>> | null = can(view.role, "billing") ? await autoCaptionsMoney(folder).catch(() => null) : { owed: [], unconfirmed: [] };
  const owedRows = captionsMoney ? captionsMoney.owed : null;
  const unconfirmedRows = captionsMoney ? captionsMoney.unconfirmed : [];
  const autoCan =
    can(view.role, "billing") && store.subscriptionActive && Boolean(store.subscriptionId && store.stripeCustomerId) && isBillingConfigured() && isStreamConfigured();
  // Null when the students could not be read (rule 24): the page says so instead of "No students yet" or counts of 0.
  // One page of them (#4304); counting everybody's progress takes studio requests of its own, when it is asked for.
  const asked = studentsAsked(query);
  const studentsRead = await studentsShown(course, asked, async (units) => (await countStudio(store, null, units).catch(() => null))?.ok === true).catch(() => null);
  const students = studentsRead?.students ?? [];
  const total = studentsRead?.total ?? 0;
  const lessons = lessonCount(course);
  const progress = studentsRead?.progress ?? null;
  const selling = canSellProduct(store, product);
  const quizLessons = lessonsInOrder(course).filter(({ lesson }) => lesson.quiz).map(({ lesson }) => lesson.id);
  const passed = quizLessons.length ? await passedFor(course.id, students.map((s) => emailKey(s.email))) : [];
  // One page of the course's certificates, newest first (#4304): a draw reads a bounded page whatever the course holds.
  const certsPage = certsPageOf(query.certs);
  // A page of the certificates, keeping the page's other choices (lib/certificate-pages.ts).
  const certsHrefTo = (to: number) => certsHref(store, product.id, query, to);
  // The empty state only when none was ever issued (certificates.total === 0); a page that lists none of many says so
  // (Claude 3 wSUb3's and Claude 5 iYnra's MEDIUM on #5481).
  const certificates = await certificatesFor(course.id, { room: store, page: certsPage }).catch(() => null);
  const standing = certificates ? certificates.standing : null;
  // The newest comments under the lessons, marked new since this page last showed them. Null when they could not be
  // read (rule 24): the page says so instead of "No comments yet", and what it did not show is not marked seen.
  const [talking, recent] = await Promise.all([commentsOn(course.id).catch(() => null), recentComments(course.id, 50).catch(() => null)]);
  if (recent) await markSeen(course.id);
  const titles = new Map(lessonsInOrder(course).map(({ lesson }) => [lesson.id, lesson.title]));
  // The store's products by title, read once for both pickers below, the "Next step" (560 [AS1]) and the "More from"
  // shelf (628 [HN4](b)) (lib/catalog.ts readTitles). Null when they could not be read: each section says so, never
  // offering an empty list as if the store sold nothing else (rule 24).
  const storeTitles = await readTitles(store).catch(() => null);
  const nextChoices = storeTitles
    ? [...storeTitles].filter(([pid]) => pid !== product.id).map(([pid, title]) => ({ id: pid, title })).sort((a, b) => a.title.localeCompare(b.title, "en"))
    : null;
  // An unread allowance is said as unknown by every AiOn reader, never as 0 left (rule 24; lib/ai-on-value.ts).
  const aiState = aiAvailableFor(store) ? aiOnValue(true, await aiLeft(store).catch(() => null)) : aiOnValue(false, null);
  // Work handed in for the course's assignments (lib/assignment.ts): what is waiting, or everything.
  const hasTasks = lessonsInOrder(course).some(({ lesson }) => lesson.task);
  const showingWork = query.work === "all" ? "all" : "waiting";
  const work = hasTasks ? await waitingWork(course.id, 50, showingWork === "all") : { rows: [], total: 0 };
  const [handed, addresses] = await Promise.all([
    submissionsOf(course.id, work.rows),
    seesBuyers ? Promise.all(work.rows.map((row) => studentEmail(course.id, row.who).catch(() => null))) : work.rows.map(() => null),
  ]);
  const workRows: StudioWork[] = work.rows.flatMap((row, i) => {
    const submission = handed[i];
    const title = titles.get(row.lessonId);
    return submission && !isUnreadSubmission(submission) && title !== undefined ? [{ lessonId: row.lessonId, lessonTitle: title, who: row.who, email: addresses[i] ?? "", submission }] : [];
  });
  // Work that is there but whose record does not read is said in the list, never left out of it (CX-123 rule 24).
  const unreadWork = work.rows.filter((row, i) => isUnreadSubmission(handed[i]) && titles.has(row.lessonId)).length;
  // The "More from" shelf (628 [HN4](b)): the store's listed products to pick from, the course left out, by name.
  // Null when the names could not be read: the section says so instead of an empty list (rule 24).
  const shelfTitles = storeTitles;
  const shelfOptions = shelfTitles ? visibleIds(store).filter((pid) => pid !== product.id && shelfTitles.has(pid)).map((pid) => ({ id: pid, title: shelfTitles.get(pid)! })) : [];
  const shelfSaved = shelfTitles ? (course.shelf ?? []).filter((pid) => shelfTitles.has(pid)).map((pid) => ({ id: pid, title: shelfTitles.get(pid)! })) : [];
  const byId = new Map((recent?.comments ?? []).map((c) => [c.id, c]));
  const shownComments: StudioComment[] = (recent?.comments ?? [])
    .filter((c) => titles.has(c.lesson))
    .map((c) => {
      const parent = c.parent ? byId.get(c.parent) : undefined;
      return {
        id: c.id,
        lessonId: c.lesson,
        lessonTitle: titles.get(c.lesson) ?? "",
        name: c.name,
        fromCreator: c.by === CREATOR_AUTHOR,
        text: c.text,
        at: c.at,
        hidden: c.hidden,
        answerTo: c.parent ? (parent ? (parent.by === CREATOR_AUTHOR ? store.name : parent.name) : "") : null,
        parentId: c.parent,
        fresh: c.at > (recent?.seen ?? 0) && c.by !== CREATOR_AUTHOR,
      };
    });

  return (
    <div className="min-h-screen bg-paper text-ink">
      <StudioHeader
        current={store}
        role={view.role}
        stores={view.stores}
        owned={view.owned}
        action={{ href: `${studioPath(store)}#products`, label: "Back to the studio", short: "Studio" }}
      />
      <StudioStorePin sid={store.sid}>

      <main id="content" className="container-page pb-20 pt-10 sm:pt-14">
        <StudioTrail store={store} path={[{ label: "Products", href: `${studioPath(store)}#products` }]} here="Course" />
        <h1 className="t-h2 mt-3 break-words">{product.title}</h1>
        <p className="mt-3 max-w-2xl text-ink-soft">
          Modules hold lessons. A lesson can have a video, text, downloads, a link, and a quiz or an assignment, and any lesson can be a
          free preview on your store. A module can open a number of days after each student joins, and they get an
          email the day it does.
        </p>
        <div className="mt-5 flex flex-wrap items-center gap-4 text-sm font-bold">
          {/* The course opens whole only for the store's owner (lib/learn.ts); a team member would be asked to buy it. */}
          {view.role === "owner" ? (
            <Link href={`/@${store.handle}/course/${product.id}`} className="text-ink-soft underline underline-offset-4 hover:text-violet-deep">
              See it as a student does
            </Link>
          ) : null}
          <span className="text-ink-mute">
            {selling
              ? "On sale on your store."
              : product.hidden
                ? "Hidden from your store. Publish it from your products in the studio when it is ready."
                : lessons === 0
                ? "Add the first lesson and it can go on sale."
                : "Not on sale yet: your store needs Stripe connected and a running subscription."}
          </span>
        </div>

        {owedRows === null ? (
          <section aria-labelledby="captions-refunds-unread" className="mt-5 rounded-2xl border border-line bg-paper p-4" data-captions-refunds-unread data-captions-money-unread>
            <h2 id="captions-refunds-unread" className="text-base font-bold text-ink">
              Refunds and charges for AI captions could not be checked
            </h2>
            <p className="mt-2 text-sm text-ink">
              We could not read whether a refund for AI captions is still waiting for Stripe, or whether a charge for AI captions is still waiting for a person to confirm it. Reload this page to try again. If this keeps happening, write to {SUPPORT_EMAIL}.
            </p>
          </section>
        ) : (
          <CaptionsRefundsOwed rows={owedRows} />
        )}
        {unconfirmedRows.length ? (
          <section aria-labelledby="captions-unconfirmed" className="mt-5 rounded-2xl border border-line bg-paper p-4" data-captions-unconfirmed>
            <h2 id="captions-unconfirmed" className="text-base font-bold text-ink">
              AI captions charges not confirmed yet
            </h2>
            <ul className="mt-2 max-w-[80ch] space-y-1 text-sm text-ink">
              {unconfirmedRows.map((row) => (
                <li key={row.id}>
                  {`We could not confirm with our video provider which AI captions were written for a charge of $${(row.cents / 100).toFixed(2)}. That charge is not final, and any refund for it is not decided yet. We have stopped checking on our own. Write to ${SUPPORT_EMAIL} about it.`}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        <CourseAccessCheck
          check={lessonCaptionCheck(course, streams, captions, writing)}
          productId={product.id}
          hrefOf={(id) => `${studioPath(store, `lesson=${encodeURIComponent(id)}`, `course/${product.id}`)}#${captionsAnchor(id)}`}
          canWrite={autoCan}
          canReupload={isStreamConfigured()}
        />
        <CourseEditor
          productId={product.id}
          initialTemplate={initialTemplate?.id ?? null}
          openFirst={typeof query.lesson === "string" && lessonsInOrder(course).some(({ lesson }) => lesson.id === query.lesson) ? query.lesson : null}
          initial={course}
          draft={product.hidden === true}
          folder={folder}
          streams={streams}
          // The editor's own lesson Captions part still reads a missing entry as none (a leftover; the check above says unknown).
          captions={captions ?? {}}
          writing={writing ?? {}}
          held={held}
          auto={{ can: autoCan, spoken: parseLanguage(store.language) }}
          title={product.title}
          ai={aiState}
          look={store.look}
          language={parseLanguage(store.language)}
        />

        {hasTasks ? (
          <CourseWorkStudio
            productId={product.id}
            rows={workRows}
            unread={unreadWork}
            total={work.total}
            showing={showingWork}
            hrefs={{ waiting: `${studioPath(store, "", `course/${product.id}`)}#work`, all: `${studioPath(store, "work=all", `course/${product.id}`)}#work` }}
            ai={aiState}
          />
        ) : null}

        {/* Files buyers sent for review (750 [CD1]): shown only once the buyer's side works (lib/submission-switch.ts). */}
        {SUBMISSIONS_READY ? <SubmissionReview productId={product.id} showBuyerAddresses={seesBuyers} /> : null}

        <CourseCommentsStudio
          productId={product.id}
          storeName={store.name}
          initialOn={talking}
          initial={shownComments}
          unread={recent === null}
          lessonHref={view.role === "owner" ? `/@${store.handle}/course/${product.id}` : null}
          now={commentClock()}
        />

        <section className="card mt-8 p-6 sm:p-8" aria-labelledby="shelf-title">
          <h2 id="shelf-title" className="text-lg font-semibold tracking-[-0.02em] text-ink">More from your store</h2>
          <p className="mt-2 max-w-2xl text-ink-soft">
            Pick up to six of your other products to show your students on this course&apos;s front page, under the
            lessons. Each one shows its name, its short description and the price on its card, and links to its page.
            A student never sees what they already have from you, and sees nothing at all when that cannot be checked.
            Nothing shows inside a lesson.
          </p>
          {shelfTitles === null ? (
            <p role="status" className="notice mt-3">
              Your products could not be read just now. Reload this page in a moment; your shelf is unchanged.
            </p>
          ) : shelfOptions.length === 0 && shelfSaved.length === 0 ? (
            <p className="mt-3 text-sm text-ink-soft">Publish another product first; then you can add it here.</p>
          ) : (
            <CourseShelfStudio productId={product.id} saved={shelfSaved} options={shelfOptions} />
          )}
        </section>

        <section className="card mt-8 p-6 sm:p-8" aria-labelledby="certificate-title">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="certificate-title" className="text-lg font-semibold tracking-[-0.02em] text-ink">Certificate of completion</h2>
            <span className={`tag ${course.certificate ? "tag-live" : ""}`}>{course.certificate ? "On" : "Off"}</span>
          </div>
          <p className="mt-2 max-w-2xl text-ink-soft">
            A student who has marked every lesson done, and passed every quiz that has to be passed, types their name and
            gets a certificate they can print or save as a PDF. It carries the name as they typed it, the course title,
            your name and the date, and it has an address of its own that anyone can open to check it is real.
          </p>
          <div className="mt-4 flex flex-wrap items-center gap-x-6 gap-y-3">
            <CourseStart productId={product.id} startsAt={course.startsAt} />
            <CourseAccessEnd productId={product.id} endsAt={course.accessEndsAt ?? null} passed={course.accessEndsAt !== undefined && accessEndAhead(course) === null} membership={product.recurring !== null} planOffered={activePlan(product) !== null} />
            <CertificateSwitch productId={product.id} on={course.certificate} />
            {course.certificate ? <CertificateValidity productId={product.id} months={course.certificateMonths ?? null} /> : null}
            {course.certificate ? (
              <Link
                href={`/@${store.handle}/certificate/sample?product=${product.id}`}
                className="text-sm font-bold text-ink-soft underline underline-offset-4 hover:text-violet-deep"
              >
                See a sample
              </Link>
            ) : null}
          </div>

          <h3 id="certificates" className="mt-7 scroll-mt-24 font-semibold text-ink">{standing === null ? "Completions" : `Completions \u00b7 ${standing} ${standing === 1 ? "certificate" : "certificates"} issued`}</h3>
          {certificates === null ? (
            <p role="status" className="notice mt-3">
              The certificates could not be read just now. Reload this page in a moment; this does not mean none were issued.
            </p>
          ) : certificates.total === 0 ? (
            <StudioEmptyState
              level={4}
              compact
              className="mt-3"
              title={course.certificate ? "No certificates yet" : "Certificates are off"}
              body={course.certificate ? "Nobody has finished yet. When a student does and asks for their certificate, it is listed here." : "Switch certificates on above and each student who finishes is listed here with theirs."}
            />
          ) : (
            <>
            {certificates.list.length === 0 ? (
              // On the first page with none listed and some waiting, only the note below speaks, once (Claude 5 ic5y3's
              // LEVE 4 on #5481).
              certsPage === 0 && certificates.unlisted > 0 ? null : (
                <p className="mt-3 text-sm text-ink-soft" role="status">
                  {certsPage > 0
                    ? "No certificates on this page. Go back to the newer ones."
                    : "None of this course's certificates can be shown here. Their records are missing or can't be read."}
                </p>
              )
            ) : (
            <>
            {seesBuyers ? null : <p className="mt-3 text-sm text-ink-soft">{NO_BUYER_ADDRESSES}</p>}
            <div className="mt-3 overflow-x-auto" tabIndex={0} role="region" aria-label="Certificates issued, one row each">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="text-ink-mute">
                    <th scope="col" className="py-2 pr-3 font-semibold">Name on it</th>
                    {seesBuyers ? <th scope="col" className="py-2 pr-3 font-semibold">Student</th> : null}
                    <th scope="col" className="py-2 pr-3 font-semibold">Issued</th>
                    <th scope="col" className="py-2 font-semibold"><span className="sr-only">Actions</span></th>
                  </tr>
                </thead>
                <tbody>
                  {certificates.list.map((certificate) => (
                    <tr key={certificate.id} className="border-t border-line align-top">
                      <td className={`max-w-[14rem] break-words py-2 pr-3 font-semibold ${certificate.withdrawnAt ? "text-ink-mute line-through" : "text-ink"}`}>
                        {certificate.name}
                      </td>
                      {seesBuyers ? <td className="max-w-[14rem] break-all py-2 pr-3">{certificate.email}</td> : null}
                      <td className="whitespace-nowrap py-2 pr-3">
                        {day(certificate.issuedAt)}
                        {certificate.withdrawnAt ? <span className="block text-xs text-ink-mute">{`Withdrawn ${day(certificate.withdrawnAt)}`}</span> : null}
                      </td>
                      <td className="py-2">
                        <span className="flex flex-wrap items-center gap-x-4 gap-y-1">
                          <Link
                            href={`/@${store.handle}/certificate/${certificate.id}`}
                            className="whitespace-nowrap text-sm font-bold text-ink-soft underline underline-offset-4 hover:text-violet-deep"
                          >
                            Open
                          </Link>
                          {certificate.withdrawnAt ? null : <WithdrawCertificate productId={product.id} certificate={certificate.id} />}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            </>
            )}
            {certificates.unlisted > 0 ? (
              // Said as it is (#5481): stopped (its place does not read), failed on this visit and tried again on the next,
              // held by a full room, or added a few each visit.
              <p className="mt-3 text-sm text-ink-soft" role="status">
                {/* "older" only beside newer ones shown, or on a later page. */}
                {`${certificates.unlisted}${certificates.list.length === 0 && certsPage === 0 ? "" : " older"} ${certificates.unlisted === 1 ? "certificate is" : "certificates are"} not in this list yet. `}
                {certificates.walkProblem === "place"
                  ? "They can't be added for now. Your students' certificates stay valid."
                  : certificates.walkProblem === "step"
                  ? "They could not be added on this visit. Opening this page again tries again."
                  : certificates.roomFull
                    ? "Your store's data room is full, so none could be added now. Free some room and open this page again."
                    : `Up to ${CERT_BACKFILL_PER_DRAW} more are added each time this page opens.`}
              </p>
            ) : null}
            {certsPage > 0 || certificates.more ? (
              <nav aria-label="Pages of certificates" className="mt-3 flex flex-wrap gap-x-6 gap-y-2 text-sm">
                {certsPage > 0 ? (
                  <Link href={certsHrefTo(certsPage - 1)} className="inline-flex min-h-11 items-center font-bold text-ink-soft underline underline-offset-4 hover:text-violet-deep">
                    Newer certificates
                  </Link>
                ) : null}
                {certificates.more ? (
                  <Link href={certsHrefTo(certsPage + 1)} className="inline-flex min-h-11 items-center font-bold text-ink-soft underline underline-offset-4 hover:text-violet-deep">
                    Older certificates
                  </Link>
                ) : null}
              </nav>
            ) : null}
            </>
          )}
        </section>

        <section className="card mt-8 p-6 sm:p-8" aria-labelledby="next-step-title" data-next-step="">
          <h2 id="next-step-title" className="text-lg font-semibold tracking-[-0.02em] text-ink">Next step</h2>
          <p className="mt-2 max-w-2xl text-ink-soft">
            Suggest one of your products for students who are ready for more. They see it on the course&apos;s page and right after
            they finish the last lesson, with its price and your line, and can say &quot;No thanks&quot;.
          </p>
          {nextChoices === null ? (
            <p className="notice notice-error mt-4" role="status">
              Your products could not be read just now, so the next step cannot be changed. Reload this page in a moment.
            </p>
          ) : nextChoices.length === 0 && !course.nextStep ? (
            <p className="mt-4 text-sm text-ink-soft">Add another product to your store to suggest it here.</p>
          ) : (
            <CourseNextStep productId={product.id} current={course.nextStep ?? null} choices={nextChoices} maxLine={MAX_NEXT_STEP_LINE} />
          )}
        </section>

        <section className="card mt-8 p-6 sm:p-8" aria-labelledby="students-title">
          <h2 id="students-title" className="scroll-mt-24 text-lg font-semibold tracking-[-0.02em] text-ink">Students</h2>
          <p className="mt-2 text-ink-soft">
            Everyone who has opened the course since buying it, with how many lessons they marked done. Buyers are
            read from your own Stripe account; this list is what they did here.
          </p>
          {seesBuyers ? (
            <p className="mt-2 text-sm">
              <Link href={studioPath(store, `product=${encodeURIComponent(product.id)}`, "students")} className="inline-flex min-h-11 items-center underline">
                Filter students and change many at once
              </Link>
            </p>
          ) : (
            <p className="mt-2 text-sm text-ink-soft">{NO_BUYER_ADDRESSES}</p>
          )}
          {studentsRead === null ? null : (
            <div className={`mt-5 grid gap-3 text-center ${progress ? "grid-cols-3" : "grid-cols-1"}`}>
              <div className="rounded-[var(--r-sm)] bg-sand p-4">
                <p className="text-2xl font-semibold tabular-nums">{total}</p>
                <p className="text-sm text-ink-soft">opened it</p>
              </div>
              {progress ? (
                <>
                  <div className="rounded-[var(--r-sm)] bg-sand p-4">
                    <p className="text-2xl font-semibold tabular-nums">{progress.started}</p>
                    <p className="text-sm text-ink-soft">finished a lesson</p>
                  </div>
                  <div className="rounded-[var(--r-sm)] bg-sand p-4">
                    <p className="text-2xl font-semibold tabular-nums">{progress.finished}</p>
                    <p className="text-sm text-ink-soft">finished it all</p>
                  </div>
                </>
              ) : null}
            </div>
          )}
          {asked.counted ? <OnceInAddress name="progress" /> : null}
          {studentsRead && studentsRead.progressUnits !== null ? (
            <p className="mt-3 text-sm" role={asked.counted ? "status" : undefined}>
              {asked.counted ? "Who finished could not be counted just now. " : null}
              <Link href={progressHref(store, product.id, query)} prefetch={false} className="inline-flex min-h-11 items-center underline">
                {`Count how many finished (uses ${studentsRead.progressUnits} ${studentsRead.progressUnits === 1 ? "studio request" : "studio requests"})`}
              </Link>
            </p>
          ) : null}
          {studentsRead === null ? (
            <p role="status" className="notice mt-5">
              The students could not be read just now. Reload this page in a moment; this does not mean nobody has opened the course.
            </p>
          ) : total === 0 ? (
            <StudioEmptyState
              level={3}
              compact
              className="mt-5"
              title="No students yet"
              body="Each student who opens the course is listed here, with the lessons they marked done."
              action={selling ? { href: `/@${store.handle}/p/${productSegment(product)}`, label: "Open the sale page to share it" } : undefined}
            />
          ) : students.length === 0 ? (
            <p className="mt-5 text-ink-soft">{studentsRead.unread || studentsRead.after !== undefined ? "No students to show on this page." : "No students on this page. Go back to the ones before."}</p>
          ) : (
            <div className="mt-5 overflow-x-auto" tabIndex={0} role="region" aria-label="Students, one row each">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="text-ink-mute">
                    {seesBuyers ? <th scope="col" className="py-2 pr-3 font-semibold">Student</th> : null}
                    <th scope="col" className="py-2 pr-3 font-semibold">Joined</th>
                    <th scope="col" className="py-2 pr-3 font-semibold">Done</th>
                    <th scope="col" className="py-2 pr-3 font-semibold">Last here</th>
                    {quizLessons.length ? <th scope="col" className="py-2 pr-3 font-semibold">Quizzes passed</th> : null}
                    {seesBuyers ? <th scope="col" className="py-2 font-semibold"><span className="sr-only">Access</span></th> : null}
                  </tr>
                </thead>
                <tbody>
                  {students.map((student, i) => (
                    <tr key={seesBuyers ? student.email : i} className="border-t border-line align-top">
                      {seesBuyers ? <td className="max-w-[14rem] break-all py-2 pr-3">{student.email}</td> : null}
                      <td className="whitespace-nowrap py-2 pr-3">{day(student.since)}</td>
                      <td className="whitespace-nowrap py-2 pr-3 tabular-nums">{`${Math.min(student.done, lessons)} of ${lessons}`}</td>
                      <td className="whitespace-nowrap py-2 pr-3">{day(student.lastSeen)}</td>
                      {quizLessons.length ? (
                        <td className="whitespace-nowrap py-2 pr-3 tabular-nums">
                          {/* Null: this student's passes could not be read just now (rule 24), never shown as 0. */}
                          {passed[i] === null ? "Could not be read" : `${quizLessons.filter((id) => passed[i]?.has(id)).length} of ${quizLessons.length}`}
                        </td>
                      ) : null}
                      {seesBuyers ? (
                        <td className="py-2">
                          <span className="flex flex-wrap items-center gap-x-4 gap-y-1">
                            <StudentAccess productId={product.id} email={student.email} blocked={student.blocked} />
                            {passed[i] !== null && quizLessons.some((id) => !passed[i]?.has(id)) ? <GiveTriesBack productId={product.id} email={student.email} /> : null}
                          </span>
                        </td>
                      ) : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {studentsRead?.unread ? (
            <p role="status" className="notice mt-3">
              {studentsRead.unread === 1 ? "One student could not be shown here: their record could not be read." : `${studentsRead.unread} students could not be shown here: their records could not be read.`}
              {studentsRead.from === null ? null : " So who finished is not counted."}
            </p>
          ) : null}
          {studentsRead && (studentsRead.before !== undefined || studentsRead.after !== undefined) ? (
            <>
              {students.length ? (
                <p className="mt-3 text-sm text-ink-soft">
                  {studentsRead.from !== null
                    ? `Students ${studentsRead.from} to ${studentsRead.from + students.length - 1} of ${total}, the last here first.`
                    : `${students.length} of ${total.toLocaleString("en-US")} students. With this many, the pages are in no order.`}
                </p>
              ) : null}
              <nav aria-label="Pages of students" className="mt-2 flex flex-wrap gap-x-6 gap-y-2 text-sm">
                {studentsRead.before !== undefined ? (
                  <Link href={studentsHref(store, product.id, query, studentsRead.before)} className="inline-flex min-h-11 items-center underline">
                    {studentsRead.from === null ? "First page of students" : "Students before these"}
                  </Link>
                ) : null}
                {studentsRead.after !== undefined ? (
                  <Link href={studentsHref(store, product.id, query, studentsRead.after)} className="inline-flex min-h-11 items-center underline">
                    More students
                  </Link>
                ) : null}
              </nav>
            </>
          ) : null}
        </section>
      </main>
      </StudioStorePin>
    </div>
  );
}
