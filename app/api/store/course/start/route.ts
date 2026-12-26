import { NoDeletedList, boughtSince, membersFence } from "@/lib/erasure-fence";
import { withinStore } from "@/lib/metered-limits";
import type { NextRequest } from "next/server";
import { linkOrigin, originFrom } from "@/lib/request-origin";
import { fromAnotherSite } from "@/lib/studio-route";
import { normaliseHandle, storeForHandle } from "@/lib/store";
import { readOrder } from "@/lib/store-checkout";
import { takePublicRequest } from "@/lib/traffic";
import {
  BUYER_COOKIE,
  buyerFingerprint,
  enrollUnlessErased,
  PassErased,
  mintPass,
  noteStudentStamp,
  passCookie,
  purchaseStamp,
  sendCourseLink,
  touchStudent,
} from "@/lib/learn";
import { clientAddress, essentialLimitState, limited } from "@/lib/request-guard";
import { courseToStart } from "@/lib/order-courses";

/**
 * The thanks page's "Start the course" button.
 *
 * In the browser that paid, the course opens at once: the checkout left a
 * secret here and its fingerprint is on the charge, so this browser is the
 * buyer's. Anywhere else — a thanks link opened on another device — the way
 * in goes to the address that paid instead, because a link can be forwarded
 * and an inbox cannot.
 */
export async function POST(request: NextRequest) {
  // When this request began: nothing of a student deleted from the store in the last minutes or since is kept (lib/erasure-fence.ts).
  const startedAt = Date.now();
  const origin = originFrom(request);
  if (fromAnotherSite(request)) return new Response("forbidden", { status: 403 });
  const away = (path: string, cookie?: string) => {
    const headers = new Headers({ Location: `${origin}${path}`, "Cache-Control": "no-store" });
    if (cookie) headers.append("Set-Cookie", cookie);
    return new Response(null, { status: 303, headers });
  };

  let handle = "";
  let sessionId = "";
  let asked = "";
  try {
    const form = await (await limited(request, 8_000)).formData();
    handle = normaliseHandle(String(form.get("handle") ?? ""));
    sessionId = String(form.get("session_id") ?? "");
    // A course named by its id: only one this order hands over (lib/order-courses.ts).
    asked = String(form.get("product") ?? "").slice(0, 64);
  } catch {
    return new Response("Bad request", { status: 400 });
  }
  const store = handle ? await storeForHandle(handle) : null;
  if (!store) return new Response("No such store.", { status: 404 });
  // A press may email the buyer a link, so it is counted like the other
  // forms that send one: per connection, and per order.
  if (!(await withinStore("course-start", `${clientAddress(request)}|${store.handle}`, 10, 3600, store, "buyer"))) {
    return away(`/@${store.handle}`);
  }
  // Per order, read once and before the order is read from Stripe or anything written (Revisor 2 LEVE):
  // past it, back to the store, as before. A count that cannot be read stops only the email below
  // (Claude 5 LOW 2 on #2608): an instant start sends none.
  const tries = await essentialLimitState("course-start-order", sessionId.slice(0, 220), 5, 3600);
  if (tries === "exceeded") return away(`/@${store.handle}`);

  const order = await readOrder(store, sessionId);
  if (order.state !== "paid" || order.gift || order.group || order.preorder) return away(`/@${store.handle}`);
  // The course named, when this order hands it over (lib/order-courses.ts): in a bundle, or a cart's product after its first.
  const product = courseToStart(order, asked);
  if (!product?.course) return away(`/@${store.handle}`);
  const course = product.course!;
  const path = `/@${store.handle}/course/${product.id}`;
  if (!order.email) return away(`${path}?link=ask`);

  const email = order.email;
  // Nothing of a buyer deleted from the store since this order is kept, their course's place included.
  const since = boughtSince(startedAt, order.created);
  try {
    if (!(await enrollUnlessErased(store, email, product.id, order.created, since))) return away(`${path}?link=ask`);
  } catch (error) {
    console.error("a course's place was not confirmed kept", error);
    return away(`${path}?link=error`);
  }
  // The end the gate now holds for this learner (24 [E7]), kept on their student row so the drip emails follow it at
  // once, without waiting for a visit to the course page.
  const stampNow = () => purchaseStamp(store, email, product.id).catch(() => "unknown" as const);
  const secret = request.cookies.get(BUYER_COOKIE)?.value ?? "";
  if (secret && order.buyerKey && buyerFingerprint(secret) === order.buyerKey) {
    // This browser goes to the course page next, which reads the same answer, then cached.
    const stamp = await stampNow();
    try {
      await touchStudent(course.id, order.email, order.created, store, stamp === "unknown" ? undefined : stamp, undefined, await membersFence(store, [order.email], since));
    } catch (error) {
      // No list of deleted people to ask today: the buyer still gets their course, and its page writes the row later.
      if (!(error instanceof NoDeletedList)) throw error;
      console.error("a student's row is left for a later visit", error);
    }
    let token: string;
    try {
      token = await mintPass(store, order.email, [course.id], since);
    } catch (error) {
      // Deleted from the store since: its page asks for the way in by email. Not known: said on that page, never let in.
      if (error instanceof PassErased) return away(`${path}?link=ask`);
      console.error("letting the browser that paid into its course failed", error);
      return away(`${path}?link=error`);
    }
    return away(path, passCookie(store, token, origin.startsWith("https://")));
  }
  // Elsewhere: only a student row that already exists is updated, and the courses are read only then (C2's L-1 on
  // #3445), paid first as one more public request: a reading the press's own one does not cover. Refused, the row is
  // left as it is and the course page sets it on the next visit.
  const paidStampNow = async () => ((await takePublicRequest(store, "buyer").catch(() => false)) ? stampNow() : ("unknown" as const));
  await noteStudentStamp(course.id, order.email, paidStampNow, store).catch((error) => console.error("keeping a student's end failed", error));
  // An unreadable count is said as a link that could not go, on the course's own page, never a silent trip back.
  if (tries === "unknown") return away(`${path}?link=error`);
  const sent = await sendCourseLink(store, product, order.email, linkOrigin(request, store), since).catch((error) => {
    console.error("a course link was not confirmed kept, and was not sent", error);
    return false;
  });
  return away(`${path}?link=${sent === "erased" ? "ask" : sent ? "sent" : "error"}`);
}
