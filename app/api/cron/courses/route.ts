import type { NextRequest } from "next/server";
import { cronAllowed } from "@/lib/request-guard";
import { isRedisConfigured } from "@/lib/redis";
import { claimMark, claimValue, releaseMark } from "@/lib/claim-mark";
import { isSenderConfigured } from "@/lib/email";
import { storeForHandle } from "@/lib/store";
import { readCourse } from "@/lib/course";
import { sendDripEmails } from "@/lib/learn";
import { SITE_URL } from "@/lib/site-url";
import { sweepTaskUploads } from "@/lib/assignment";
import { deleteFile } from "@/lib/file-store";
import { sweepCommunityUploads } from "@/lib/community-files";
import { noticeHeldStores } from "@/lib/community-held-notice";
import { settleSubmissionSlots, sweepSubmissions } from "@/lib/submission-store";
import { runStoreJob } from "@/lib/store-lock-wait";

/**
 * Run on a schedule by Vercel: tells each student when a module of their
 * course opens for them. Once per student and module, one run at a time.
 * And deletes files students uploaded for an assignment and never handed
 * in (lib/assignment.ts), and community pictures never put in a post
 * (lib/community-files.ts), a day on. And deletes the files buyers sent for
 * review whose keeping time ended, and their records (lib/submission-store.ts), and sets back the room a buyer's
 * upload opened and left still held, once its day is over (settleSubmissionSlots). And tells each creator
 * whose community has posts or comments waiting for approval, once a day
 * (lib/community-held-notice.ts, 543 [CM2]).
 */
export async function GET(request: NextRequest) {
  // A scheduled job: every store write inside it waits the job's wait, not a person's (lib/store-lock-wait.ts, #5010 row 182).
  return runStoreJob(() => runJob(request));
}

async function runJob(request: NextRequest) {
  // Vercel sends the secret with every scheduled run, compared here in
  // constant time. Without one set, only a local development server runs the
  // job on request; in production that is a closed door, not an open one.
  if (!(await cronAllowed(request))) {
    return new Response("Unauthorized", { status: 401, headers: { "Cache-Control": "no-store" } });
  }
  if (!isRedisConfigured() || !isSenderConfigured()) {
    return Response.json({ ok: false, error: "unavailable" }, { status: 503 });
  }
  // One run at a time, on an exact claim (lib/claim-mark.ts): held by another run is busy; an unknown answer
  // runs nothing this time, and the lock is let go at the end only while it still holds this run's own value.
  const lock = claimValue();
  const got = await claimMark("nl:courses:lock", 300, lock);
  if (got === "taken") return Response.json({ ok: true, busy: true });
  if (got !== "ours") return Response.json({ ok: false, error: "lock_unknown" }, { status: 503 });
  // Every pass that threw is named, the ones after it still run, and the run answers ok only when none did, as the
  // import job does (#4091).
  const failedPasses: string[] = [];
  try {
    const counts = await sendDripEmails(storeForHandle, readCourse, SITE_URL).catch((error: unknown) => {
      failedPasses.push("sendDripEmails");
      console.error("sending course emails failed", error);
      return null;
    });
    // Not swept (the list could not be read, or a reply was in an unknown shape): said in the log and the answer,
    // never "0 swept", as the pictures below (#4279); the uploads stay on the list and the next run sweeps them.
    const stale = await sweepTaskUploads((paths) => deleteFile(paths, "site_cleanup")).catch((error: unknown) => {
      failedPasses.push("sweepTaskUploads");
      console.error("could not sweep unused assignment uploads", error);
      return null;
    });
    // Not swept (the list could not be read exactly): said in the log and the answer, never "0 swept"; the next run sweeps.
    const pictures = await sweepCommunityUploads().catch((error: unknown) => {
      failedPasses.push("sweepCommunityUploads");
      console.error("could not sweep unused community pictures", error);
      return null;
    });
    // Not swept (the list could not be read exactly): said, never "0 deleted"; the next run sweeps.
    const submissions = await sweepSubmissions(Math.floor(Date.now() / 1000)).catch((error: unknown) => {
      failedPasses.push("sweepSubmissions");
      console.error("could not sweep submissions past their keeping time", error);
      return null;
    });
    // Not read exactly: said, never "0 settled"; every slot keeps its turn for the next run.
    const slots = await settleSubmissionSlots(Math.floor(Date.now() / 1000)).then(
      (done) => done.settled,
      (error: unknown) => {
        failedPasses.push("settleSubmissionSlots");
        console.error("could not set back the room of buyer uploads left open", error);
        return null;
      },
    );
    const held = await noticeHeldStores({ until: Date.now() + 20_000 }).catch((error) => {
      failedPasses.push("noticeHeldStores");
      console.error("telling creators about held community items failed", error);
      return null;
    });
    const ok = failedPasses.length === 0;
    return Response.json(
      {
        ok,
        ...counts,
        unusedUploads: stale === null ? null : stale.length,
        ...(stale === null ? { uploadsFailed: true } : {}),
        unusedPictures: pictures,
        ...(pictures === null ? { picturesFailed: true } : {}),
        expiredSubmissions: submissions,
        ...(submissions === null ? { submissionsFailed: true } : {}),
        submissionSlots: slots,
        ...(slots === null ? { submissionSlotsFailed: true } : {}),
        heldNotices: held,
        failedPasses,
      },
      { status: ok ? 200 : 500, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("sending course emails failed", error);
    return Response.json({ ok: false, error: "server_error", failedPasses }, { status: 500 });
  } finally {
    await releaseMark("nl:courses:lock", lock);
  }
}
