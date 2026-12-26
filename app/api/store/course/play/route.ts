import type { NextRequest } from "next/server";
import { cookies } from "next/headers";
import { originFrom } from "@/lib/request-origin";
import { fromAnotherSite } from "@/lib/studio-route";
import { normaliseHandle, storeForHandle } from "@/lib/store";
import { ITEM_ID_PATTERN, findLesson, isOpen, readCourse } from "@/lib/course";
import { courseAccess, emailKey, lessonVideo } from "@/lib/learn";
import { heldBack, passedForGate } from "@/lib/quiz";
import { clientAddress, essentialLimitState, limited } from "@/lib/request-guard";
import { readCourseListing } from "@/lib/catalog";
import { restingAway } from "@/lib/buyer-actions";
import { takePublicRequest } from "@/lib/traffic";
import { SESSION_COOKIE } from "@/lib/auth";
import { seesDrafts } from "@/lib/draft-view";
import { folderFromPathname } from "@/lib/delivery";
import { videoLimitFor } from "@/lib/plan-standing";
import { windowId } from "@/lib/allowance-window";
import { type LivePlayer, claimPlaying, dropPlayingClaim, keepPlayTicket, keepPlaying } from "@/lib/lesson-play";
import { PLAYS_PER_CONNECTION_WINDOW, PLAYS_PER_LEARNER_WINDOW, PLAY_REQUEST_UNITS, PLAY_REUSE_MIN_SECONDS, PLAY_WINDOW_SECONDS, PREVIEW_PLAYS_PER_STORE_WINDOW } from "@/lib/lesson-play-rules";

/**
 * A press of Play on a lesson video. The lesson page holds nothing when it is drawn (lib/learn.ts, lessonPageVideo).
 * The press is a plain form, so it works with no script; in this order it:
 *
 *   1. paces the connection, before anything of the store is read for it;
 *   2. checks the lesson is open to the one pressing, as the page does;
 *   3. paces the signed-in person or, for anybody else, the store's anonymous previews;
 *   4. takes PLAY_REQUEST_UNITS of the store's public requests;
 *   5. gives a signed-in person their live token again, or claims their place, holds the playback and signs one;
 *   6. sends the browser back to the lesson with a ticket for the player, or with what kept it from playing.
 *
 * A count that cannot be read refuses, and says the video could not be loaded rather than to slow down.
 */
export async function POST(request: NextRequest) {
  const origin = originFrom(request);
  if (fromAnotherSite(request)) return new Response("forbidden", { status: 403 });

  let handle = "";
  let productId = "";
  let lessonId = "";
  try {
    const form = await (await limited(request, 4_000)).formData();
    handle = normaliseHandle(String(form.get("handle") ?? ""));
    productId = String(form.get("product") ?? "").slice(0, 40);
    lessonId = String(form.get("lesson") ?? "").slice(0, 20);
  } catch {
    return new Response("Bad request", { status: 400 });
  }
  if (!ITEM_ID_PATTERN.test(lessonId)) return new Response("Not found.", { status: 404 });

  const paced = await essentialLimitState("lesson-play-ip", clientAddress(request), PLAYS_PER_CONNECTION_WINDOW, PLAY_WINDOW_SECONDS);
  // Refused before the store is read: back to the lesson asked for, its parts encoded.
  if (paced !== "within") {
    const asked = `${origin}/@${encodeURIComponent(handle)}/course/${encodeURIComponent(productId)}/${lessonId}`;
    return new Response(null, { status: 303, headers: { Location: `${asked}?play=${paced === "exceeded" ? "many" : "error"}#video`, "Cache-Control": "no-store" } });
  }
  const store = handle ? await storeForHandle(handle) : null;
  if (!store) return new Response("Not found.", { status: 404 });
  const product = await readCourseListing(store, productId);
  if (!product?.course) return new Response(null, { status: 303, headers: { Location: `${origin}/@${store.handle}`, "Cache-Control": "no-store" } });
  const base = `${origin}/@${store.handle}/course/${product.id}`;
  const lessonAt = `${base}/${lessonId}`;
  const back = (play: string) => new Response(null, { status: 303, headers: { Location: `${lessonAt}?play=${play}#video`, "Cache-Control": "no-store" } });

  const jar = await cookies();
  const access = await courseAccess(store, product, jar);
  // A draft is shown to its students and the store's owner and team only, a free preview included (MM-SA-30).
  if (product.hidden && access.state !== "open" && !(await seesDrafts(store, jar.get(SESSION_COOKIE)?.value))) {
    return new Response(null, { status: 303, headers: { Location: `${origin}/@${store.handle}`, "Cache-Control": "no-store" } });
  }
  const course = await readCourse(product.course.id);
  const found = course ? findLesson(course, lessonId) : null;
  const video = found?.lesson.video ?? null;
  if (!course || !found || !video) return new Response(null, { status: 303, headers: { Location: base, "Cache-Control": "no-store" } });
  const anonymous = access.state !== "open";
  const open = access.state === "open" && isOpen(course, found.unit, access.start);
  // Nor a preview of a store switched off after a report, except to its students (lib/takedown.ts), as on the page.
  if (!open && (!found.lesson.preview || (store.suspended && anonymous))) return new Response(null, { status: 303, headers: { Location: base, "Cache-Control": "no-store" } });
  const student = access.state === "open" && !access.learner.owner ? access.learner : null;
  if (student && !found.lesson.preview) {
    const blocker = heldBack(course, await passedForGate(course.id, emailKey(student.email))).get(found.lesson.id);
    if (blocker) return new Response(null, { status: 303, headers: { Location: `${base}/${blocker}?held=1#${findLesson(course, blocker)?.lesson.task ? "task" : "quiz"}`, "Cache-Control": "no-store" } });
  }

  const folder = folderFromPathname(video.pathname);
  const who = anonymous ? "" : `learner:${emailKey(access.learner.email)}`;
  const person = anonymous
    ? await essentialLimitState("lesson-play-preview", folder ?? store.handle, PREVIEW_PLAYS_PER_STORE_WINDOW, PLAY_WINDOW_SECONDS)
    : await essentialLimitState("lesson-play-learner", `${store.handle}:${who}`, PLAYS_PER_LEARNER_WINDOW, PLAY_WINDOW_SECONDS);
  if (person !== "within") return back(person === "exceeded" ? (anonymous ? "previews" : "many") : "error");
  // Public requests: on the buyers' side, or the public's for a preview pressed by somebody else (lib/buyer-actions.ts).
  if (!(await takePublicRequest(store, anonymous ? "public" : "buyer", Date.now(), PLAY_REQUEST_UNITS))) return restingAway(origin, store);

  let live: LivePlayer | null = null;
  let claim: string | null = null;
  if (who) {
    const place = folder ? await claimPlaying(who, folder) : null;
    if (!place) return back("error");
    if ("live" in place) live = place.live;
    else claim = place.claim;
  }
  const same = live !== null && live.pathname === video.pathname;
  // Another lesson while one of theirs may be playing: nothing is signed (the owner's decision of 11 November 2026),
  // and the page says in how many minutes that one's token leaves their place.
  if (live && !same) return back(`playing-${Math.min(30, Math.max(1, Math.ceil((live.expires - PLAY_REUSE_MIN_SECONDS - Date.now() / 1000) / 60)))}`);
  const got = live
    ? { kind: "stream" as const, ...live.player }
    : await lessonVideo(video, videoLimitFor(store), windowId(store), store, { anonymous, free: anonymous });
  if (claim && got?.kind !== "stream") await dropPlayingClaim(who, folder ?? "", claim);
  switch (got?.kind) {
    case "stream": {
      const player = { src: got.src, width: got.width, height: got.height };
      // Their live token is now this one, in place of their claim; a token too short to keep lets the claim go.
      if (who && folder && claim) await keepPlaying(who, folder, claim, video.pathname, player);
      const ticket = await keepPlayTicket(video.pathname, player);
      return back(ticket ?? "error");
    }
    case "busy":
      return back(`busy-${Math.min(24, Math.max(1, Math.ceil((got.until - Date.now()) / 3_600_000)))}`);
    case "kept":
    case "paused":
    case "preparing":
    case "failed":
      return back(got.kind);
    default:
      return back("error");
  }
}
