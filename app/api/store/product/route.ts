import { runningSubscriptions } from "@/lib/payment-methods";
import { dropPublicShow } from "@/lib/podcast-public-show";
import { withLock } from "@/lib/redis-lock";
import { applyCourseTaskDrops, noteTaskUpload, readCourseTaskDrops } from "@/lib/assignment";
import { noteRemovedCourse } from "@/lib/removed-courses";
import { courseIndexes } from "@/lib/certificate";
import { handsOver, takesLastDelivery } from "@/lib/product-option";
import { storeKey } from "@/lib/learn";
import { imagePaths } from "@/lib/product-image";
import { dropMirroredPicture } from "@/lib/picture-r2-copy";
import { waitingCount } from "@/lib/preorders";
import type { NextRequest } from "next/server";
import { deleteFile as del } from "@/lib/file-store";
import { deleteOrSweep } from "@/lib/file-drop";
import {
  MAX_SUMMARY_LENGTH,
  MAX_TITLE_LENGTH,
  StoreFullError,
  addProduct,
  afterEdit,
  editProduct,
  filesOnProduct,
  moveProduct,
  readEditBase,
  removeProduct,
  setProductAbout,
  setProductHidden,
  setProductIntro,
  setProductLink,
  setProductYearly,
  storeForEmail,
  type Product,
  type ProductEditBase,
} from "@/lib/store";
import { MAX_LINK_LENGTH, readLink } from "@/lib/product-link";
import { everyOf, readRecurring } from "@/lib/product-recurring";
import { everyProblem } from "@/lib/recurring-every-rules";
import { type Intro, introProblem } from "@/lib/intro-price";
import { type Yearly, yearlyProblem } from "@/lib/yearly-price";
import { priceBounds, readMoney } from "@/lib/money";
import { MAX_ABOUT_LENGTH, cleanAbout, dropAbout, readAbout } from "@/lib/product-about";
import { writeStoreAbout } from "@/lib/product-about-live";
import { countStudio, jsonAccess, refusedJson } from "@/lib/studio-route";
import { lockedFor } from "@/lib/two-step";
import { lockRead } from "@/lib/two-step-unknown";
import { dropPage, picturesOfFailedDrop } from "@/lib/sales-page-store";
import { finishLandingsDrop } from "@/lib/campaign-landing-store";

/** A product's id, as the catalog makes it (lib/sales-page.ts PRODUCT_ID_PATTERN). */
const PRODUCT_ID = /^[a-z0-9]{6,40}$/;
/** The studio request a removal's invitations' first page takes (lib/move-members.ts notePendingInvites, or
 * dropProductInvites when the removal is asked again), admitted with the removal itself (#4462). */
const REMOVE_INVITES_FIRST_UNITS = 1;
import { dropThanksNote } from "@/lib/thanks-note-store";
import { dropReviews } from "@/lib/reviews";
import { WAITLIST_DROP_UNITS, dropWaitlist, finishWaitlistDrop, holdWaitlistDrop } from "@/lib/waitlist";
import { guardStoreWrite, text } from "@/lib/store-request";
import { giveAllowance } from "@/lib/store-allowance";
import { dropCourse, filesInCourse, lessonsInOrder, readCourse, readCourseExact } from "@/lib/course";
import { dropComments, dropCommentsAfterCourseGone } from "@/lib/lesson-comments";
import { exampleTitlesLeft } from "@/lib/course-templates";
import { dropStream } from "@/lib/stream";
import { dropStamped } from "@/lib/pdf-stamp";
import { InvitesPendingFullError, InvitesUnpaidError, dropProductInvites, notePendingInvites } from "@/lib/move-members";
import { studioRefusal } from "@/lib/person-tasks";
import { deliveredFile, idsOfKind, readAllListings, readDelivery, readListing, readProducts } from "@/lib/catalog";
import { fastMoneyOnPage, fastMoneyRefusal } from "@/lib/terms-check-rules";
import { productPromptsLeft } from "@/lib/product-outline";
import { pageWords } from "@/lib/page-translate";
import { templateLeft } from "@/lib/template-text";
import { keptPageBytes, readPage } from "@/lib/sales-page-store";
import { publishPageUnits } from "@/lib/sales-page";
import { quietedBy } from "@/lib/extras-notes";

/**
 * Takes the studio units of a draft's two sales-page reads before its publish makes either (the check, then again
 * under the store lock), by the kept record's own bytes (publishPageUnits; Claude 7 and Claude 6 on #3693), and says
 * how many bytes were paid for. No page: nothing read or taken. A size that does not read: page_unread (503), never
 * "unknown", which this route answers for a product that is gone (Claude 6 on #3693, rule 24); nothing is read.
 * Units refused: the studio's own "used" answer, and nothing is read.
 */
async function payPageReads(store: Parameters<typeof countStudio>[0], draft: { id: string; page?: unknown }): Promise<{ paid: number } | Response> {
  if (!draft.page || !store.statsId) return { paid: 0 };
  const bytes = await keptPageBytes(store.statsId, draft.id);
  if (bytes === null) return Response.json({ ok: false, error: "page_unread" }, { status: 503 });
  const units = publishPageUnits(bytes);
  if (units === 0) return { paid: 0 };
  const paid = await countStudio(store, null, units);
  return paid.ok ? { paid: bytes } : Response.json({ ok: false, error: "studio_used", message: paid.message }, { status: 429 });
}

const ACTIONS = new Set(["add", "edit", "remove", "move", "link", "unlink", "visibility"]);

/** What one change came to: the product as saved, when there is one to show. */
type Outcome =
  | { ok: true; product: Product | null }
  | { ok: false; reason: string; limit?: number; pwyw?: string };

/**
 * What a saved change has just stopped buyers being shown.
 *
 * A price cut on one product silences every checkout box and after-paying offer
 * that charged more for it than it now costs, on products the creator is not
 * looking at. Raise a price and the payment plan that used to cover it stops
 * being offered. All of that was already true and none of it was said; the
 * creator found out from the takings. Now the save says it.
 *
 * Only the products that carry a funnel are read in full — the catalog knows
 * which those are — so a store with two thousand products does not read two
 * thousand records to answer one price change.
 */
async function silenced(email: string, changedId: string): Promise<string[]> {
  try {
    const store = await storeForEmail(email);
    if (!store) return [];
    /*
     * This one still reads the catalogue, and deliberately.
     *
     * Which products a change has silenced can only be answered by looking at
     * every product that could refer to the changed one, and "has a bump" and
     * "has a payment plan" are not in the index. Narrowing it would mean
     * sometimes failing to tell a creator that their change just turned
     * something off — a correctness answer traded for a cost that is not
     * really there, because unlike a page this runs when a product is saved,
     * which happens a few times a day rather than a few times a minute.
     */
    const all = await readAllListings(store);
    const deep = new Set([...idsOfKind(store, "funnel"), changedId]);
    const full = await readProducts(store, deep);
    // Every product as something with a funnel field: the ones read in full as
    // they are, the rest as their listing with no funnel on it.
    const byId = new Map(full.map((p) => [p.id, p]));
    const products: Product[] = all.map(
      (listing) => byId.get(listing.id) ?? ({ ...listing, fields: [], funnel: null } as Product),
    );
    return quietedBy(changedId, products, all, store.currency);
  } catch (error) {
    // A change is never refused because this could not be worked out.
    console.error("could not work out what a change silenced", error);
    return [];
  }
}

/** How firmly to answer when a change is refused. */
const STATUS: Record<string, number> = {
  too_many: 409,
  unknown: 404,
  unavailable: 503,
};

/**
 * The file setters can also fail with "invalid", which describes a pathname
 * rather than a product. Nothing on this path can produce it, and answering
 * with a word the caller has never seen would be worse than "unknown".
 */
function asProductReason(
  reason: "none" | "unknown" | "invalid" | "call" | "course" | "bundle" | "shipped" | "changed",
): "none" | "unknown" | "call" | "course" | "bundle" | "shipped" {
  // "changed" comes only from a save that asked for a check of the product (lib/ai-file.ts attachDraftFile), never here.
  return reason === "invalid" || reason === "changed" ? "unknown" : reason;
}

/**
 * The long description of one of the signed-in creator's products, read when
 * they open it to edit. `?about=<product id>`.
 */
export async function GET(request: NextRequest) {
  const access = await jsonAccess(request, "products");
  if (access instanceof Response) return access;
  const id = request.nextUrl.searchParams.get("about") ?? "";
  try {
    const store = access.store;
    const product = await readListing(store, id);
    if (!store || !product) return Response.json({ ok: false, error: "unknown" }, { status: 404 });
    const about = product.about ? await readAbout(store.statsId, product.id) : "";
    return Response.json({ ok: true, about }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    console.error("reading a description failed", error);
    return Response.json({ ok: false, error: "server_error" }, { status: 500 });
  }
}

/** Adds, changes, reorders or removes one thing on the creator's store. */
export async function POST(request: NextRequest) {
  // Room for the long description, which is the one big thing sent here.
  // A removal's fixed studio units are admitted together: its ordinary request, its waitlist's (WAITLIST_DROP_UNITS)
  // and its invitations' first page (REMOVE_INVITES_FIRST_UNITS). With room for fewer, none is consumed (Codex U and P
  // on #4462). Other product writes keep their one ordinary request.
  // The moment before the admission: a give-back below goes to the window the units were taken in (or the one before,
  // if a window turned during the admission: the new one then stays counted higher, never lower).
  const tookAt = Date.now();
  const guarded = await guardStoreWrite(request, "products", 40_000, undefined,
    (body) => (text(body.action, 10) === "remove" ? 1 + WAITLIST_DROP_UNITS + REMOVE_INVITES_FIRST_UNITS : 1));
  if (!guarded.ok) return guarded.response;

  const { ref, body } = guarded;
  const action = text(body.action, 10);
  if (!ACTIONS.has(action)) {
    return Response.json({ ok: false, error: "invalid" }, { status: 400 });
  }

  const id = text(body.id, 40);
  const title = text(body.title, MAX_TITLE_LENGTH);
  const summary = text(body.summary, MAX_SUMMARY_LENGTH);
  const price = text(body.price, 20);
  // One past the length kept, so a longer link is refused as too long rather than cut and kept broken.
  const link = text(body.link, MAX_LINK_LENGTH + 1);
  // Absent or unrecognised means a single sale, which is what a product is
  // unless the creator says otherwise. A trial or a payment count that was
  // typed and is not a whole number in range is said, not dropped.
  // How often it charges (609 [WP8]): `everyCount`, absent or 1 for every interval; only a listed choice is kept.
  const recurring = readRecurring(text(body.every, 10), body.trial, body.payments, body.everyCount);
  if (recurring === "trial" || recurring === "payments" || recurring === "every") {
    return Response.json({ ok: false, error: recurring }, { status: 400 });
  }
  // The suggested price, when the buyer chooses what to pay, as typed: it is
  // read in the store's own currency when the product is saved. Absent means
  // the price is the price.
  const suggested =
    body.pwyw !== undefined && body.pwyw !== null && body.pwyw !== false ? text(body.pwyw, 20) : null;
  // Only written when it was sent, so an older screen never wipes it.
  let about = typeof body.about === "string" ? cleanAbout(body.about.slice(0, MAX_ABOUT_LENGTH * 2)) : null;
  // What the studio's form showed when it was opened (issue #4165), in the same shape as the fields: on an edit, a
  // field sent exactly as it was opened was not changed in this tab, so what is saved now for it is kept, never the
  // copy the tab opened with (lib/store.ts editProduct, under the store's lock, for the title, summary, price,
  // membership and suggested price; here, for the introductory and yearly prices and the description, which are then
  // simply not written). A base that does not read is no base: every field sent is written, as before.
  const sent = body.base && typeof body.base === "object" && !Array.isArray(body.base) ? (body.base as Record<string, unknown>) : null;
  const baseRecurring = sent ? readRecurring(text(sent.every, 10), sent.trial, sent.payments, sent.everyCount) : null;
  const sentBase: ProductEditBase | undefined =
    action === "edit" && sent && baseRecurring !== "trial" && baseRecurring !== "payments" && baseRecurring !== "every"
      ? {
          title: text(sent.title, MAX_TITLE_LENGTH),
          summary: text(sent.summary, MAX_SUMMARY_LENGTH),
          price: text(sent.price, 20),
          recurring: baseRecurring,
          suggested: sent.pwyw !== undefined && sent.pwyw !== null && sent.pwyw !== false ? text(sent.pwyw, 20) : null,
          tried: Array.isArray(sent.tried) ? sent.tried.slice(0, 20).filter((field): field is string => typeof field === "string") : [],
        }
      : undefined;
  // Read by the same test as afterEdit's, so the route and editProduct agree on whether there is a base (Claude 5
  // ibuF's LEVE on #5468): one that does not read keeps no field here either.
  const base = readEditBase(sentBase, guarded.store.currency);
  const untouched = (field: "intro" | "yearly" | "about") => base !== undefined && sent !== null && field in body && !base.tried?.includes(field) && JSON.stringify(body[field]) === JSON.stringify(sent[field]);
  if (untouched("about")) about = null;

  if (action !== "add" && !id) {
    return Response.json({ ok: false, error: "invalid" }, { status: 400 });
  }

  // What the Terms forbid ("anything that promises fast or easy money, or income
  // for little effort") is not published (567 [GD1] (d)): a new product, which
  // is on the store at once, and a published one, are refused with the passage,
  // why and the fix. A draft may be saved with it; it is checked again when it
  // is published, below. The creator's words are never changed for them.
  if (action === "add" || action === "edit") {
    // A product that cannot be read is taken as published: a failed read never lets words through.
    const published = action === "add" || (await readListing(guarded.store, id).catch(() => null))?.hidden !== true;
    const refused = published ? fastMoneyRefusal({ title, summary, about: about ?? "" }) : null;
    if (refused) return Response.json({ ok: false, error: "fast_money", passage: refused }, { status: 409 });
    // Nor with a prompt of the ready outline still in it (lib/product-outline.ts); a draft may keep them.
    const promptLeft = published ? productPromptsLeft({ title, summary, about: about ?? "" })[0] : undefined;
    if (promptLeft) return Response.json({ ok: false, error: "outline_left", left: promptLeft }, { status: 409 });
  }

  // A membership's introductory price (lib/intro-price.ts) and its yearly
  // price (lib/yearly-price.ts), each only written when it was sent, so an
  // older screen never wipes it. Checked before anything is saved, against the
  // product as this save will leave it — both together, since only one of the
  // two may be offered — so a product is never saved with half of what the
  // creator asked for.
  let intro: Intro | null | undefined;
  let yearly: Yearly | null | undefined;
  // The schedule this save leaves (afterEdit, below): the typed one, or what is saved now when this tab did not change it.
  let schedule = recurring;
  // The product as saved now, read once for both checks below (an edit only).
  const current = action === "edit" ? await readListing(guarded.store, id) : null;
  // A saved offer the product already cannot carry (a save cut short left it) is shown empty in the form, and goes with
  // this save: kept, it would refuse every later one with nothing on the form to say why.
  const left = (field: "intro" | "yearly", unfit: () => unknown) => untouched(field) && !(body[field] === null && unfit());
  const introSent = "intro" in body && !left("intro", () => current?.intro && introProblem(current, current.intro, 1, guarded.store.tiers));
  const yearlySent = "yearly" in body && !left("yearly", () => current?.yearly && yearlyProblem(current, current.yearly, 1, guarded.store.tiers));
  if (action === "add" || action === "edit") {
    const store = guarded.store;
    const typedOf = (raw: unknown) => (raw && typeof raw === "object" ? text((raw as Record<string, unknown>).price, 20).trim() : "");
    if (introSent) {
      const typed = typedOf(body.intro);
      if (!typed) intro = null;
      else {
        const cents = readMoney(typed, store.currency);
        const count = Number((body.intro as Record<string, unknown>).count ?? 1);
        if (cents === null || !recurring) return Response.json({ ok: false, error: recurring ? "intro_price" : "intro_membership" }, { status: 400 });
        intro = { cents, count: Number.isInteger(count) ? count : 0 };
      }
    }
    if (yearlySent) {
      const typed = typedOf(body.yearly);
      if (!typed) yearly = null;
      else {
        const cents = readMoney(typed, store.currency);
        if (cents === null || !recurring) return Response.json({ ok: false, error: recurring ? "yearly_price" : "yearly_membership" }, { status: 400 });
        yearly = { cents };
      }
    }
    // Checked on every save, not only one that changed them (Claude 3 K9t's MEDIUM on #5468): a tab that lowers the
    // price under a saved introductory price, or under a saved yearly one, is refused as before, never saved with an
    // offer that then silently stops. Each field is the one this save leaves, by afterEdit (lib/store.ts), the very
    // rule editProduct applies under the lock (Claude 5 iYzLs's LEVE on #5468). A typed title, price or suggested price
    // that does not read is refused by editProduct; the check then reads the typed values as they are.
    const edited = action === "edit" && current ? afterEdit(current, { title, summary, price, recurring, suggested }, base, store.currency) : null;
    const leftOk = edited && typeof edited !== "string" && edited.pwywCents !== "bad" ? edited : null;
    const after = {
      id: current?.id ?? "",
      priceCents: leftOk ? leftOk.priceCents : (readMoney(price, store.currency) ?? 0),
      recurring: leftOk ? leftOk.recurring : recurring,
      options: current?.options ?? [],
      pwyw: leftOk ? (leftOk.pwywCents === null ? null : { suggestedCents: leftOk.pwywCents }) : suggested,
      intro: intro === undefined ? (current?.intro ?? null) : intro,
      yearly: yearly === undefined ? (current?.yearly ?? null) : yearly,
    };
    schedule = after.recurring;
    const min = priceBounds(store.currency).min;
    if (after.intro) {
      const problem = introProblem(after, after.intro, min, store.tiers);
      if (problem) return Response.json({ ok: false, error: `intro_${problem}` }, { status: 400 });
    }
    if (after.yearly) {
      const problem = yearlyProblem(after, after.yearly, min, store.tiers);
      if (problem) return Response.json({ ok: false, error: `yearly_${problem}` }, { status: 400 });
    }
  }

  // Charged every N (609 [WP8]): what is still counted in single weeks or months is refused with its reason, against
  // the product as this save leaves it, so nothing is ever charged on a schedule its page does not say. The schedule
  // is the one the save leaves, never a stale tab's copy of it (Claude 3 K9t's LEVE on #5468).
  if ((action === "add" || action === "edit") && schedule && everyOf(schedule) > 1) {
    const problem = everyProblem(everyOf(schedule), {
      intro: intro === undefined ? current?.intro : intro,
      yearly: yearly === undefined ? current?.yearly : yearly,
      inTiers: action === "edit" && guarded.store.tiers.includes(id),
      payments: schedule.payments,
    });
    if (problem) return Response.json({ ok: false, error: `every_${problem}` }, { status: 400 });
  }

  // An edit is several writes: the product first, then its offers and its description. Once the first is made, a refusal
  // says so (`partly`), or the form would take it that nothing was written (lib/product-edit-base.ts, saveEnd).
  let wrote = false;
  try {
    let result: Outcome;
    // A removal whose campaign landings could not be confirmed gone (lib/sales-page-store.ts PageDropIncomplete).
    let cleanupPending = false;
    if (action === "add" || action === "edit") {
      const done =
        action === "add"
          ? await addProduct(ref, title, summary, price, recurring, suggested)
          : await editProduct(ref, id, title, summary, price, recurring, suggested, base, { intro: intro !== undefined, yearly: yearly !== undefined });
      result = done.ok ? { ok: true, product: done.product } : done;
      wrote = done.ok;
      // What is taken off goes first, so the one put on in its place is never refused for the other.
      const steps: (() => Promise<{ ok: true; product: Product } | { ok: false; reason: string }>)[] = [];
      if (done.ok) {
        const productId = done.product.id;
        const introStep = intro !== undefined && (intro !== null || done.product.intro) ? () => setProductIntro(ref, productId, intro ?? null) : null;
        const yearlyStep = yearly !== undefined && (yearly !== null || done.product.yearly) ? () => setProductYearly(ref, productId, yearly ?? null) : null;
        if (introStep && intro === null) steps.push(introStep);
        if (yearlyStep && yearly === null) steps.push(yearlyStep);
        if (introStep && intro !== null) steps.push(introStep);
        if (yearlyStep && yearly !== null) steps.push(yearlyStep);
      }
      for (const step of steps) {
        if (!result.ok) break;
        const priced = await step();
        result = priced.ok ? { ok: true, product: priced.product } : { ok: false, reason: priced.reason };
      }
      if (result.ok && result.product && about !== null) {
        const saved = result.product;
        if (about !== "" || saved.about) {
          const marked = await setProductAbout(ref, saved.id, about !== "");
          if (marked.ok && marked.store.statsId) {
            await writeStoreAbout(marked.store, saved.id, about);
            result = { ok: true, product: marked.product };
          }
        }
      }
    } else if (action === "remove") {
      // Refused before anything is held or dropped: the units taken for the waitlist's and the invitations' fixed work
      // are given back, so a creator who tries again pays only each request itself (Claude 5's LOW on #4462). Best
      // effort: a give-back that fails leaves the figure counted higher, never lower.
      const early = async (response: Response): Promise<Response> => {
        await giveAllowance(guarded.store, "studio", WAITLIST_DROP_UNITS + REMOVE_INVITES_FIRST_UNITS, tookAt);
        return response;
      };
      // Paid pre-orders wait for it (lib/preorders.ts): it stays until they
      // are handed over or refunded, so nobody paid for something deleted.
      // A count that cannot be read is unknown, never "nobody waits" (sweep APP3): 503, and the product is kept.
      let waiting: number;
      try {
        waiting = await waitingCount(guarded.store, id);
      } catch (error) {
        console.error("could not read a product's pre-orders before removing it", error);
        return early(Response.json({ ok: false, error: "unavailable" }, { status: 503 }));
      }
      if (waiting > 0) {
        return early(Response.json({ ok: false, error: "preorders" }, { status: 409 }));
      }
      // The product comes back as it was, so the storage its files used can
      // be released once the removal is safely written. A product with price
      // options holds one file per option as well as its own.
      // A course's handed-in work is read before the product goes (Revisor 1 on #2810): a read that fails answers 503
      // and removes nothing, so the work, its files and the room they take stay findable for the next try.
      let before: Awaited<ReturnType<typeof readListing>>;
      let preparedCourse: Awaited<ReturnType<typeof readCourseExact>> = null;
      let taskDrops: Awaited<ReturnType<typeof readCourseTaskDrops>> = [];
      try {
        before = await readListing(guarded.store, id);
        if (before?.course) {
          preparedCourse = await readCourseExact(before.course.id);
          if (preparedCourse) taskDrops = await readCourseTaskDrops(preparedCourse);
        }
      } catch (error) {
        console.error("could not read a product or its course before removing it", error);
        return early(Response.json({ ok: false, error: "unavailable" }, { status: 503 }));
      }
      // Members and payment plans charge again on the creator's Stripe account whatever this store says: a product
      // is not removed while any of them still runs for it, so nobody keeps paying for something deleted. Asked for
      // every product, not only one paid now: a membership edited to free first still charges its members (#4074).
      // Not known (Stripe did not answer, or had more than could be read) is "some", never "none" (as for a currency).
      if (before && guarded.store.stripeAccountId) {
        const running = await runningSubscriptions(guarded.store, id);
        if (running === null) return early(Response.json({ ok: false, error: "stripe" }, { status: 502 }));
        if (running > 0) return early(Response.json({ ok: false, error: "memberships", running }, { status: 409 }));
      }
      // guardStoreWrite admitted this request and its WAITLIST_DROP_UNITS together before anything went (#4462).
      // Noted as dropping its waitlist before the product goes (lib/waitlist.ts holdWaitlistDrop): whatever its coming-soon
      // mark, a person's deletion reaches the addresses until their drop is confirmed. Not noted, nothing is removed.
      if (before) {
        try {
          await holdWaitlistDrop(guarded.store.statsId, id);
        } catch (error) {
          console.error("could not note a product's waitlist as dropping before removing it", error);
          return Response.json({ ok: false, error: "unavailable" }, { status: 503 });
        }
      }
      // The waitlist first (#4462): its hold only notes the addresses for a person's deletion until the drop is
      // confirmed, so a removal refused below leaves nothing wrong; main's invitations come next (#3473).
      // The invitations an import gave members to keep it here (lib/move-members.ts), with their links and reminders:
      // kept under its id, a person's erasure would never reach them once it is gone. Main's refusal while a membership
      // or payment plan still runs comes first (above), so a removal it refuses deletes no invitation. Each page is paid
      // for in studio requests first; not finished (a reply not known, the studio's requests used up): nothing is
      // removed, and the same removal asked again goes on where this stopped.
      const refusal: { reason?: string; message?: string } = {};
      // The invitations' first page was admitted with the request (REMOVE_INVITES_FIRST_UNITS, above): notePendingInvites,
      // or dropProductInvites when asked again for a product already removed, spends it first; only more is counted here.
      let prepaid = REMOVE_INVITES_FIRST_UNITS;
      const pay = async (asked: number): Promise<boolean> => {
        const fromPrepaid = Math.min(prepaid, asked);
        prepaid -= fromPrepaid;
        const units = asked - fromPrepaid;
        if (units === 0) return true;
        const counted = await countStudio(guarded.store, null, units);
        if (!counted.ok) Object.assign(refusal, { reason: counted.reason, message: counted.message });
        return counted.ok;
      };
      // Deleted only once the product is (below): a removal that does not go through keeps every invitation and its
      // emailed link (Claude 7, MEDIUM on #3473). Asked again for a product already removed, what an earlier removal
      // left is deleted now.
      if (!before && id && PRODUCT_ID.test(id)) {
        try {
          await dropProductInvites(guarded.store, id, pay);
        } catch (error) {
          if (error instanceof InvitesUnpaidError) {
            const refused = studioRefusal(refusal.reason ?? "unknown", refusal.message ?? "");
            return Response.json(refused.body, { status: refused.status });
          }
          console.error("could not delete the invitations to a removed membership", error);
          return Response.json({ ok: false, error: "unavailable" }, { status: 503 });
        }
      }
      // A product still here is noted first among the memberships whose invitations wait to be deleted (Claude 3, MEDIUM
      // on #3473), in the studio request that also pays for their deletion's first page below: that one deletion runs
      // after the product is gone, when the studio can no longer ask for it again, so if it does not finish, a person's
      // erasure and the copy of their data still reach every invitation through the note. Not noted (refused, a reply
      // not known, the note full): nothing is removed.
      if (before) {
        try {
          await notePendingInvites(guarded.store, id, pay);
        } catch (error) {
          if (error instanceof InvitesUnpaidError) {
            const refused = studioRefusal(refusal.reason ?? "unknown", refusal.message ?? "");
            return Response.json(refused.body, { status: refused.status });
          }
          if (error instanceof InvitesPendingFullError) return Response.json({ ok: false, error: "member_invites" }, { status: 409 });
          console.error("could not note a membership's invitations before removing it", error);
          return Response.json({ ok: false, error: "unavailable" }, { status: 503 });
        }
      }
      let course: Awaited<ReturnType<typeof readCourseExact>> = null;
      const removed = await removeProduct(ref, id, async (going, store) => {
        if (!going.course) return true;
        try {
          const found = await readCourseExact(going.course.id);
          if (found) {
            if (!preparedCourse || JSON.stringify(found) !== JSON.stringify(preparedCourse)) return false;
            course = found;
            // Noted as dropped before anything goes (lib/removed-courses.ts), so its learners' records stay reachable
            // by their erasure; a list that is full or a note not confirmed keeps the product.
            if ((await noteRemovedCourse(store.statsId, { productId: going.id, courseId: found.id, lessonIds: lessonsInOrder(found).map(({ lesson }) => lesson.id), moduleIds: found.modules.map((m) => m.id) }, store, courseIndexes)) !== "noted") return false;
            await dropComments(found.id, lessonsInOrder(found).map(({ lesson }) => lesson.id), store);
          } else {
            if (preparedCourse) return false;
            await dropCommentsAfterCourseGone(going.course.id, store);
          }
          return true;
        } catch {
          return false;
        }
      });
      result = removed.ok ? { ok: true, product: null } : removed;
      // Asked again for a product already removed whose campaign landings were not confirmed gone then (Codex G,
      // #1947): they are deleted now; not confirmed again, it is said, and can be asked again.
      // Only a product's own id (never "<product>:gone" or any other key of the family: Codex G, #1947).
      if (!removed.ok && removed.reason === "unknown" && id && PRODUCT_ID.test(id)) {
        const finished = await finishLandingsDrop(guarded.store.statsId, id, guarded.store).catch(() => null);
        if (finished === null) return Response.json({ ok: false, error: "unavailable", cleanupPending: true }, { status: 503 });
        // And its waitlist, still noted as dropping when its drop was not confirmed then (lib/waitlist.ts, #4462).
        const waited = await finishWaitlistDrop(guarded.store.statsId, id, guarded.store).catch((error: unknown) => {
          console.error("could not finish dropping a removed product's waitlist", error);
          return null;
        });
        if (waited === null) return Response.json({ ok: false, error: "unavailable", cleanupPending: true }, { status: 503 });
        if (finished === "dropped" || waited === "dropped") result = { ok: true, product: null };
      }
      if (removed.ok) {
        const going = removed.product;
        // Its invitations, now that it is gone (above): not finished (a reply not known, the studio's requests used up),
        // it is said to the caller (cleanupPending), and the same removal asked again deletes what is left. Until then the
        // note made before the removal keeps them within a person's erasure and data copy. Its first page is paid for by
        // the request that made the note.
        await dropProductInvites(removed.store, id, pay, !!before).catch((error: unknown) => {
          console.error("could not delete the invitations to a removed membership", error);
          cleanupPending = true;
        });
        const removedCourse = course as Awaited<ReturnType<typeof readCourseExact>>;
        const had: { pathname: string }[] = filesOnProduct(going);
        // Its picture goes with it, and so does its long description.
        had.push(...imagePaths(going.image).map((pathname) => ({ pathname })));
        // And its copy in the pictures' own bucket, when it was copied there (#4237, item 4).
        if (going.image?.r2) await dropMirroredPicture(imagePaths(going.image));
        // A course takes its lessons with it: their records, and their files.
        if (removedCourse) had.push(...filesInCourse(removedCourse));
        // And the work its students handed in for its assignments (lib/assignment.ts).
        if (removedCourse) {
          // Prepared from the same exact course snapshot that removal accepted,
          // before that course identity can be detached.
          const handed = await applyCourseTaskDrops(removedCourse, taskDrops, storeKey(removed.store), removed.store);
          had.push(...handed.map((pathname) => ({ pathname })));
        }
        // A podcast's public feed settings, and their room in the store's data (lib/podcast-public-show.ts): best
        // effort, as the others; one not confirmed gone is erased with the store's closing. Under the podcast's lock,
        // the one the settings route writes under (app/api/store/podcast/public-settings): a write that read the
        // listing before this removal lands before this drop, and one that waited reads the listing gone and writes
        // nothing, so no record is left behind with its room counted.
        if (going.podcast) {
          const podcastId = going.podcast.id;
          await withLock(`nl:pod:${podcastId}:lock`, 60, 15_000, () => dropPublicShow(removed.store, podcastId)).catch((error: unknown) => {
            console.error("could not drop a removed podcast's public feed settings", error);
          });
        }
        if (going.about) await dropAbout(removed.store.statsId, id, removed.store).catch(() => {});
        if (going.note) await dropThanksNote(removed.store.statsId, id, removed.store).catch(() => {});
        // Its page of blocks, and the reviews of a product nobody can buy any more. Dropped whether or not the
        // product still shows a page: one emptied first keeps its versions and its campaigns' landings, which are
        // kept by the product, not by its page (Claude 5 on #1947).
        {
          // And the pictures on that page (lib/sales-page-store.ts).
          // Anything not confirmed gone is said to the caller (cleanupPending), never a removal finished: the same
          // removal asked again finishes its landings (finishLandingsDrop below), and a closed store's walk erases them.
          const pictures = await dropPage(removed.store.statsId, id, removed.store).catch((error: unknown) => {
            cleanupPending = true;
            return picturesOfFailedDrop(error);
          });
          had.push(...pictures.map((pathname) => ({ pathname })));
        }
        // And the photos buyers added to them (lib/reviews.ts).
        // The deletion tried again up to three times when Redis fails, so the reviews and their AI summary go at
        // once; said in the log if they cannot (the product is already gone, so nothing shows them).
        const reviewPhotos = await dropReviews(removed.store.statsId, id, 3).catch((error: unknown) => {
          console.error("could not drop a removed product's reviews", error);
          return [] as string[];
        });
        had.push(...reviewPhotos.map((pathname) => ({ pathname })));
        // And its waitlist, whose addresses are kept in plain text with no expiry (lib/waitlist.ts). One not confirmed
        // gone is said (cleanupPending) and stays noted as dropping, so a person's deletion still reaches it and the
        // same removal asked again finishes it (finishWaitlistDrop above).
        await dropWaitlist(removed.store.statsId, id, removed.store).catch((error: unknown) => {
          cleanupPending = true;
          console.error("could not drop a removed product's waitlist", error);
        });
        if (removedCourse) {
          await dropCourse(removedCourse, removed.store, id, courseIndexes).catch((error: unknown) => console.error("could not drop a removed course", error));
        }
        for (const file of had) {
          // A lesson video the video service keeps is taken away there (lib/stream.ts).
          if (await dropStream(file.pathname, removed.store).catch(() => false)) continue;
          // A delete that fails is not lost: nothing points at the file any more, so the creator could never delete it
          // and it would count against the store's storage for good. It goes to the daily job that deletes uploads
          // nobody keeps (sweepTaskUploads, app/api/cron/courses), as a deleted person's files do (lib/person-erasure.ts).
          await del(file.pathname).catch(async (error: unknown) => {
            console.error("could not delete the file of a removed product; it goes to the daily job", error);
            await noteTaskUpload(file.pathname, 0).catch((noteError: unknown) =>
              console.error("could not hand a removed product's file to the daily job; it is kept until the store closes", noteError),
            );
          });
        }
        for (const file of filesOnProduct(going)) await dropStamped(file);
      }
    } else if (action === "link") {
      // The link is checked before anything is written, so a product is never
      // left pointing at something a buyer could not open.
      // A link over the file deletes the file and the buyers' stamped copies: a session let in
      // without its second step waits (lib/two-step.ts). The id may name a price option, whose file
      // is its own, so the file is read where the id points (readDelivery), not on a product only.
      const lock = await lockRead(lockedFor(request, "products", "replace"));
      if (lock instanceof Response) return lock;
      if (lock && deliveredFile(await readDelivery(guarded.store, id))) return refusedJson("locked");
      const read = readLink(link);
      if (!read.ok) {
        return Response.json(
          { ok: false, error: "link", reason: read.reason },
          { status: 400 },
        );
      }
      // Pointing at a link displaces any file that was there. The storage is
      // released only after the record that pointed at it is written.
      const linked = await setProductLink(ref, id, read.url);
      if (linked.ok && linked.removed) {
        await deleteOrSweep(linked.removed.pathname, "a file replaced by a link");
        await dropStamped(linked.removed);
      }
      result = linked.ok ? { ok: true, product: null } : { ok: false, reason: asProductReason(linked.reason) };
    } else if (action === "visibility") {
      // A draft published, or a product taken off the store and kept.
      if (typeof body.hidden !== "boolean") return Response.json({ ok: false, error: "invalid" }, { status: 400 });
      // A publish reads its sales page twice (the check, then under the lock), by the kept record's own bytes: those reads
      // are paid for in studio units before either is made, or nothing is read (payPageReads; Claude 7 on #3693).
      let pagePaid = 0;
      if (body.hidden === false) {
        // Published only when nothing a buyer reads promises fast or easy money (the Terms; 567 [GD1] (d)).
        const draft = await readListing(guarded.store, id);
        if (draft) {
          const pay = await payPageReads(guarded.store, draft);
          if (pay instanceof Response) return pay;
          const words = draft.about && guarded.store.statsId ? await readAbout(guarded.store.statsId, draft.id) : "";
          const shownPage = draft.page && guarded.store.statsId ? await readPage(guarded.store.statsId, draft.id) : null;
          const refused = fastMoneyRefusal({ title: draft.title, summary: draft.summary, about: words }) ?? (shownPage ? fastMoneyOnPage(pageWords(shownPage)) : null);
          if (refused) return Response.json({ ok: false, error: "fast_money", passage: { ...refused, product: draft.title } }, { status: 409 });
          pagePaid = pay.paid;
          const promptLeft = productPromptsLeft({ title: draft.title, summary: draft.summary, about: words })[0];
          if (promptLeft) return Response.json({ ok: false, error: "outline_left", left: promptLeft, product: draft.title }, { status: 409 });
          // Nor while its sales page, in either version, still holds a part a template left to write: saving it
          // is refused once the product is on the store, so publishing never takes it there (754 [STN1], Revisor 2 on #3593).
          const pageLeft = shownPage ? templateLeft(shownPage) : null;
          if (pageLeft) return Response.json({ ok: false, error: "placeholder", ...pageLeft, product: draft.title }, { status: 409 });
          // A course from a ready structure is published only once its example titles are replaced (540 [CU1]).
          if (draft.course) {
            const course = await readCourse(draft.course.id);
            if (!course) return Response.json({ ok: false, error: "unknown" }, { status: 404 });
            if (exampleTitlesLeft(course) > 0) return Response.json({ ok: false, error: "course_examples" }, { status: 409 });
          }
          // Published only once it hands something over by the checkout's own rule (754 [STN1]).
          if (!handsOver(draft)) return Response.json({ ok: false, error: "nothing_to_hand_over", product: draft.title }, { status: 409 });
        }
      }
      // The sales page read again under the lock its saves are written under, so a part saved since the read above
      // is never published with it (754 [STN1], Codex P on #3693). A page that cannot be read publishes nothing.
      let pageChanged = false;
      let pageUnread = false;
      let heldBy: { fast: ReturnType<typeof fastMoneyOnPage>; left: ReturnType<typeof templateLeft>; title: string } | null = null;
      const done = await setProductHidden(ref, id, body.hidden, async (store, now) => {
        if (!now.page || !store.statsId) return true;
        // A page added since the read above was not paid for: nothing is published, and the creator is told to try again.
        // As one grown past the bytes paid for: read only once its size, read exactly, is still within them.
        const keptBytes = await keptPageBytes(store.statsId, now.id);
        if (keptBytes === null) {
          pageUnread = true;
          return false;
        }
        if (keptBytes > pagePaid) {
          pageChanged = true;
          return false;
        }
        const page = await readPage(store.statsId, now.id);
        const fast = fastMoneyOnPage(pageWords(page));
        const left = templateLeft(page);
        heldBy = { fast, left, title: now.title };
        return !fast && !left;
      });
      if (!done.ok && done.reason === "held" && pageUnread) return Response.json({ ok: false, error: "page_unread" }, { status: 503 });
      if (!done.ok && done.reason === "held" && pageChanged) return Response.json({ ok: false, error: "page_changed" }, { status: 409 });
      if (!done.ok && done.reason === "held" && heldBy) {
        const { fast, left, title } = heldBy as { fast: ReturnType<typeof fastMoneyOnPage>; left: ReturnType<typeof templateLeft>; title: string };
        if (fast) return Response.json({ ok: false, error: "fast_money", passage: { ...fast, product: title } }, { status: 409 });
        if (left) return Response.json({ ok: false, error: "placeholder", ...left, product: title }, { status: 409 });
      }
      result = done.ok ? { ok: true, product: done.product } : { ok: false, reason: done.reason === "held" ? "unknown" : done.reason };
    } else if (action === "unlink") {
      // The last thing a product on the store hands over is not taken off: it is replaced, or the product unpublished
      // first (754 [STN1]; Claude 6 on #3432). Read like the publish check above, from the store record the guard loaded.
      const found = await readDelivery(guarded.store, id);
      if (found && takesLastDelivery(found.product, id, "link")) return Response.json({ ok: false, error: "last_delivery", product: found.product.title }, { status: 409 });
      const cleared = await setProductLink(ref, id, null);
      result = cleared.ok ? { ok: true, product: null } : { ok: false, reason: asProductReason(cleared.reason) };
    } else {
      const direction =
        body.direction === "up" || body.direction === "top" || body.direction === "bottom" ? body.direction : "down";
      const moved = await moveProduct(ref, id, direction);
      result = moved.ok ? { ok: true, product: null } : moved;
    }

    if (!result.ok) {
      return Response.json(
        { ok: false, error: result.reason, limit: result.limit, pwyw: result.pwyw, partly: wrote || undefined },
        { status: STATUS[result.reason] ?? 400 },
      );
    }
    // Said only where something can actually have been silenced: a price, a
    // shape, or a product going off the store (its own id changes nothing, but
    // everything that offered it does).
    const quiet =
      (action === "edit" || action === "visibility" || action === "remove") && id ? await silenced(ref, id) : [];
    return Response.json({ ok: true, product: result.product, quiet: quiet.length ? quiet : undefined, cleanupPending: cleanupPending || undefined });
  } catch (error) {
    if (error instanceof StoreFullError) {
      return Response.json({ ok: false, error: "store_full", partly: wrote || undefined }, { status: 409 });
    }
    console.error("changing a product failed", error);
    return Response.json({ ok: false, error: "server_error" }, { status: 500 });
  }
}
