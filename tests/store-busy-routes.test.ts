/**
 * Every studio route that writes through guardStoreWrite answers a store busy past its lock wait as "busy", to try again
 * (lib/store-request.ts storeWriteFailed, issue #5954), or is on the list below of those not moved yet. The routes move
 * in batches of at most 20; this list may only shrink. A new route that calls guardStoreWrite uses storeWriteFailed
 * from its first day, and a route moved off the list fails here until its line is taken out.
 *
 * Every studio page that sends to a moved route shows the route's words for "busy": its map of messages names
 * STORE_BUSY_MESSAGE (lib/store-busy-words.ts), or it shows the message the route sends before its own words. Either
 * way it reads the answer by its error, not its status: a 409 "busy" is never taken for another 409.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { done, is, part } from "./check";

/** The routes that call guardStoreWrite and do not yet answer a busy store with storeWriteFailed. */
const NOT_YET = new Set([
  "app/api/integrations/meetings/route.ts",
  "app/api/store/ads-server/route.ts",
  "app/api/store/affiliates/payout-batch/route.ts",
  "app/api/store/affiliates/paypal/route.ts",
  "app/api/store/affiliates/route.ts",
  "app/api/store/agent/route.ts",
  "app/api/store/agreements/route.ts",
  "app/api/store/ai-file/route.ts",
  "app/api/store/ai/route.ts",
  "app/api/store/announcement/route.ts",
  "app/api/store/answers/route.ts",
  "app/api/store/api-keys/route.ts",
  "app/api/store/assistant-memory/route.ts",
  "app/api/store/assistant-settings/route.ts",
  "app/api/store/attribution/route.ts",
  "app/api/store/automation-draft/route.ts",
  "app/api/store/blog/route.ts",
  "app/api/store/calendar/route.ts",
  "app/api/store/call-package/route.ts",
  "app/api/store/call-team/route.ts",
  "app/api/store/campaign-landing/route.ts",
  "app/api/store/cart-deal/route.ts",
  "app/api/store/chat-summary/route.ts",
  "app/api/store/check-in/route.ts",
  "app/api/store/closing-refunds/route.ts",
  "app/api/store/collections/route.ts",
  "app/api/store/come-back/route.ts",
  "app/api/store/community/approval/route.ts",
  "app/api/store/community/challenges/route.ts",
  "app/api/store/community/events/route.ts",
  "app/api/store/community/manage/route.ts",
  "app/api/store/community/space-view/route.ts",
  "app/api/store/companies/route.ts",
  "app/api/store/contact-box/route.ts",
  "app/api/store/contact-labels/route.ts",
  "app/api/store/course/route.ts",
  "app/api/store/course/submissions/route.ts",
  "app/api/store/creator-card/route.ts",
  "app/api/store/crm/route.ts",
  "app/api/store/currency/route.ts",
  "app/api/store/delivery-check/route.ts",
  "app/api/store/disputes/route.ts",
  "app/api/store/domain/route.ts",
  "app/api/store/exit-offer/route.ts",
  "app/api/store/exit/route.ts",
  "app/api/store/extras/route.ts",
  "app/api/store/fair/route.ts",
  "app/api/store/faq/route.ts",
  "app/api/store/fields/route.ts",
  "app/api/store/form-opportunity/route.ts",
  "app/api/store/forms/route.ts",
  "app/api/store/funnel-explain/route.ts",
  "app/api/store/funnel-share/route.ts",
  "app/api/store/funnel/route.ts",
  "app/api/store/goal/route.ts",
  "app/api/store/heard-ask/route.ts",
  "app/api/store/help/route.ts",
  "app/api/store/help/support/route.ts",
  "app/api/store/image/route.ts",
  "app/api/store/import-columns/route.ts",
  "app/api/store/import/funnel/route.ts",
  "app/api/store/import/route.ts",
  "app/api/store/inbox/route.ts",
  "app/api/store/intro/route.ts",
  "app/api/store/keys/route.ts",
  "app/api/store/kit/route.ts",
  "app/api/store/language/route.ts",
  "app/api/store/learning-paths/route.ts",
  "app/api/store/letters/route.ts",
  "app/api/store/link-image/route.ts",
  "app/api/store/links/route.ts",
  "app/api/store/mail/links/route.ts",
  "app/api/store/mail/picture/route.ts",
  "app/api/store/mail/route.ts",
  "app/api/store/member-discount/route.ts",
  "app/api/store/meta-ads/route.ts",
  "app/api/store/next-actions/draft/route.ts",
  "app/api/store/next-offer/route.ts",
  "app/api/store/no-count/route.ts",
  "app/api/store/notes/route.ts",
  "app/api/store/notify-prefs/route.ts",
  "app/api/store/nudge/route.ts",
  "app/api/store/numbers/ask/route.ts",
  "app/api/store/option/route.ts",
  "app/api/store/order/route.ts",
  "app/api/store/outreach/route.ts",
  "app/api/store/page-funnels/route.ts",
  "app/api/store/page/route.ts",
  "app/api/store/pairs/route.ts",
  "app/api/store/path/route.ts",
  "app/api/store/payment-requests/route.ts",
  "app/api/store/person-refund/route.ts",
  "app/api/store/person-tasks/route.ts",
  "app/api/store/person/route.ts",
  "app/api/store/physical-legal/route.ts",
  "app/api/store/pipeline-access/route.ts",
  "app/api/store/podcast/public-settings/route.ts",
  "app/api/store/podcast/route.ts",
  "app/api/store/preorder/route.ts",
  "app/api/store/preview/route.ts",
  "app/api/store/product-update/route.ts",
  "app/api/store/product/route.ts",
  "app/api/store/publication/route.ts",
  "app/api/store/recent-sales/route.ts",
  "app/api/store/resend/route.ts",
  "app/api/store/review-summary/route.ts",
  "app/api/store/reviews/route.ts",
  "app/api/store/sale/route.ts",
  "app/api/store/sales-bulk/route.ts",
  "app/api/store/sales-filters/route.ts",
  "app/api/store/save-offer/route.ts",
  "app/api/store/saved-blocks/route.ts",
  "app/api/store/sections/route.ts",
  "app/api/store/setup/route.ts",
  "app/api/store/shipped/route.ts",
  "app/api/store/shipping/route.ts",
  "app/api/store/short-links/route.ts",
  "app/api/store/signup-box/route.ts",
  "app/api/store/site-page/route.ts",
  "app/api/store/socials/route.ts",
  "app/api/store/spend/route.ts",
  "app/api/store/stamp/route.ts",
  "app/api/store/store-copy/route.ts",
  "app/api/store/stream/captions/route.ts",
  "app/api/store/stream/route.ts",
  "app/api/store/students/route.ts",
  "app/api/store/team/route.ts",
  "app/api/store/thanks-note/route.ts",
  "app/api/store/tier-benefits/route.ts",
  "app/api/store/tiers/route.ts",
  "app/api/store/tips/route.ts",
  "app/api/store/vault/route.ts",
  "app/api/store/visit-us/route.ts",
  "app/api/store/voice/route.ts",
  "app/api/store/waitlist/route.ts",
  "app/api/store/webhooks/route.ts",
  "app/api/store/weekly-ai/route.ts",
  "app/api/store/weekly-team/route.ts",
  "app/api/store/welcome-offer/route.ts",
  "app/api/store/why-not-ask/route.ts",
]);
/** How many it held when the list was made (#5954, the first slice): it may only go down. */
const AT_FIRST = 160;

function routes(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? routes(path) : name === "route.ts" ? [path] : [];
  });
}

part("Studio routes and a busy store");
const writing = routes("app").filter((path) => readFileSync(path, "utf8").includes("guardStoreWrite("));
// In the handler that writes, never only in another one of the same file (the bundle route's GET once hid its POST).
const moved = writing.filter((path) => {
  const text = readFileSync(path, "utf8");
  return text.slice(text.lastIndexOf("guardStoreWrite(")).split(/\nexport (?:async )?function /)[0].includes("storeWriteFailed(");
});
is("every route that writes through guardStoreWrite is moved, or on the list", writing.filter((path) => !moved.includes(path) && !NOT_YET.has(path)), []);
is("no route on the list is moved already (take its line out)", [...NOT_YET].filter((path) => moved.includes(path)), []);
is("no route on the list is gone or no longer writes through guardStoreWrite", [...NOT_YET].filter((path) => !writing.includes(path)), []);
is(`the list only shrinks (${NOT_YET.size} of ${AT_FIRST})`, NOT_YET.size <= AT_FIRST, true);
is("the route of the first slice is moved", moved.includes("app/api/store/file/attach/route.ts"), true);

part("The studio pages of the moved routes show the route's words for 'busy'");
/** Every page and component of the studio, read once. */
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith(".tsx") ? [path] : [];
  });
}
const pages = [...files("components"), ...files("app")].map((path) => ({ path, text: readFileSync(path, "utf8") }));
const showsBusy = (text: string) =>
  (/import \{[^}]*\bSTORE_BUSY_MESSAGE\b[^}]*\} from "@\/lib\/store-busy-words";/.test(text) && /\n\s*busy: STORE_BUSY_MESSAGE,\n/.test(text))
  || /data\.message \?\? MESSAGES\[/.test(text);
const unshown: string[] = [];
const byStatus: string[] = [];
let pagesSeen = 0;
for (const route of moved) {
  const url = `"/${route.slice("app/".length, -"/route.ts".length)}"`;
  for (const page of pages.filter((one) => one.text.includes(url))) {
    pagesSeen += 1;
    if (!showsBusy(page.text)) unshown.push(`${page.path} (${url})`);
    if (/status === 409|status == 409/.test(page.text)) byStatus.push(`${page.path} (${url})`);
  }
}
is("the moved routes' pages are found", pagesSeen >= moved.length, true);
is("every one of them shows STORE_BUSY_MESSAGE, or the message the route sends", unshown, []);
is("and none reads a 409 by its status", byStatus, []);
done();
