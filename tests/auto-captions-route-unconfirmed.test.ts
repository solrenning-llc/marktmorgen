/**
 * Ordering AI captions from the studio (app/api/store/stream/captions): an order the video service did not confirm is
 * said as such, so the editor never says those captions are being written. The real route, a real session and a real
 * course; the order itself is stood in for (tests/auto-captions-transcribe-unknown.test.ts has it). Synthetic data only.
 */
import { NextRequest } from "next/server";
import { POST } from "@/app/api/store/stream/captions/route";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { emptyCourse, saveCourse } from "@/lib/course";
import { addProduct, claimHandle, ensureStatsId, setProductCourse, setSubscription, storeFolder } from "@/lib/store";
import { streamPath } from "@/lib/stream-rules";
import { world } from "./auto-captions-route-world";
import { paidPeriod } from "./billing-period-fixture";
import { ROOM } from "./data-room";
import { done, is, part } from "./check";

const OWNER = "captions-owner@example.com";
const LESSON = "lesson000007";
Object.assign(process.env, { BUNNY_STREAM_LIBRARY_ID: "123456", BUNNY_STREAM_API_KEY: "bunny-api-key-only-a-stand-in", BUNNY_STREAM_TOKEN_KEY: "bunny-token-key-only-a-stand-in" });

async function main(): Promise<void> {
  await claimHandle(OWNER, "captionshop", "Caption Shop", "");
  await ensureStatsId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_captionshop01", subscriptionId: "sub_captionshop01", active: true, tier: "creator", period: paidPeriod() });
  const added = await addProduct(OWNER, "Knife skills", "", "19", null);
  if (!added.ok) throw new Error("no product");
  const course = emptyCourse();
  await setProductCourse(OWNER, added.product.id, { id: course.id, lessons: 1 });
  const pathname = streamPath((await storeFolder(OWNER))!, LESSON, "4e7c1d2e-3f40-4a5b-8c6d-7e8f9a0b1c2e");
  course.modules = [{ id: "module000007", title: "One", dripDays: 0, lessons: [{ id: LESSON, title: "Dice", preview: false, video: { pathname, name: "dice.mp4", bytes: 1, contentType: "video/mp4", addedAt: "" }, files: [], text: "" }] }] as unknown as typeof course.modules;
  await saveCourse(course, ROOM);
  const cookie = `${SESSION_COOKIE}=${await openSession(OWNER)}`;
  const order = async () => {
    const answer = await POST(new NextRequest("https://marktmorgen.com/api/store/stream/captions", { method: "POST", headers: { "content-type": "application/json", origin: "https://marktmorgen.com", host: "marktmorgen.com", cookie }, body: JSON.stringify({ action: "auto", lessonId: LESSON, spoken: "en", also: ["es"] }) }));
    return [answer.status, await answer.json()];
  };

  part("An order the video service did not confirm");
  world.answer = { ok: true, writing: ["en", "es"], cents: 12000, unconfirmed: true };
  is("is said so to the editor, with what was charged", await order(), [200, { ok: true, writing: ["en", "es"], cents: 12000, unconfirmed: true }]);
  part("One it did confirm");
  world.answer = { ok: true, writing: ["en", "es"], cents: 12000 };
  is("is not", await order(), [200, { ok: true, writing: ["en", "es"], cents: 12000 }]);
  is("each asked for the lesson's own video", world.asked, [[pathname, "en", ["es"]], [pathname, "en", ["es"]]]);
  done();
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
