/**
 * A payment request is never payable after its last moment (#4692). Stripe opens no checkout for less than half an hour,
 * so with less than 31 minutes left a new one was opened for 31 minutes all the same: up to half an hour of payments for
 * a request whose page said it had expired. Now none opens, and the buyer is told why; the one opened earlier, which
 * closes with the request, is still given.
 *
 * Synthetic only: the in-memory Redis and a stand-in for Stripe, through the real lib/payment-requests.ts.
 */
import { claimHandle, ensureStatsId, ensureStoreId, setStripeAccount, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { MIN_HOURS_BETWEEN_SENDS, OPEN_DAYS, REMIND_EVERY_DAYS, canSendAgain, nextReminderAt, readDraft } from "@/lib/payment-request-rules";
import { createRequest, requestOf } from "@/lib/payment-request-store";
import { openRequestCheckout } from "@/lib/payment-requests";
import { requestWords } from "@/lib/buyer-words/requests";
import { LANGUAGE_CODES } from "@/lib/store-language";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";

const checkouts: URLSearchParams[] = [];
const sessions = new Map<string, Record<string, unknown>>();
const accounts = new Map<string, string | null>();

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  if (url.hostname === "api.resend.com") return answer({ id: "email_1" });
  const path = url.pathname.replace(/^\/v1/, "");
  const method = init?.method ?? "GET";
  const account = new Headers(init?.headers).get("Stripe-Account");
  if (path === "/checkout/sessions" && method === "POST") {
    const body = new URLSearchParams(String(init?.body));
    checkouts.push(body);
    const id = `cs_test_${String(checkouts.length).padStart(24, "r")}`;
    const meta: Record<string, string> = {};
    for (const [key, value] of body) {
      const m = /^metadata\[(.+)\]$/.exec(key);
      if (m) meta[m[1]] = value;
    }
    sessions.set(id, { id, status: "open", payment_status: "unpaid", url: `https://checkout.stripe.com/c/pay/${id}`, metadata: meta, created: Math.floor(Date.now() / 1000) });
    accounts.set(id, account);
    return answer(sessions.get(id));
  }
  if (path.endsWith("/expire") && method === "POST") {
    const id = decodeURIComponent(path.slice("/checkout/sessions/".length, -"/expire".length));
    const found = sessions.get(id);
    if (!found) return answer({ error: { code: "resource_missing", message: "No such checkout" } }, 404);
    if (found.status === "open") sessions.set(id, { ...found, status: "expired" });
    return answer(sessions.get(id));
  }
  if (path.startsWith("/checkout/sessions/") && method === "GET") {
    const id = decodeURIComponent(path.slice("/checkout/sessions/".length));
    const found = accounts.get(id) === account ? sessions.get(id) : undefined;
    return found ? answer(found) : answer({ error: { code: "resource_missing", message: "No such checkout" } }, 404);
  }
  if (path === "/checkout/sessions" && method === "GET") return answer({ object: "list", data: [...sessions.values()], has_more: false });
  return answer({ object: "list", data: [], has_more: false });
}) as typeof fetch;

const LINE = { text: "Coaching, October (4 sessions)", quantity: 1, amount: "480" };
const draftBody = (over: Record<string, unknown> = {}) => ({ email: "client@example.com", name: "Dana", lines: [LINE], note: "Thank you for a good month.", dueDate: "", autoReminders: 2, consent: true, ...over });

async function paidStore(owner: string, handle: string, tier: "creator" | "pro" | "scale" = "creator"): Promise<Store> {
  await claimHandle(owner, handle, "Dana's Studio Coaching", "");
  await ensureStatsId(owner);
  await ensureStoreId(owner);
  await setStripeAccount(owner, `acct_1Req${handle.slice(0, 8).padEnd(8, "x")}`, true);
  await setSubscription(owner, { customerId: `cus_${handle}`, subscriptionId: `sub_${handle}`, active: true, tier, period: paidPeriod() });
  return (await storeForEmail(owner))!;
}

async function main(): Promise<void> {
  redis.clear();
  process.env.STRIPE_SECRET_KEY = "sk_test_payment_requests_only_a_stand_in";
  process.env.RESEND_API_KEY = "re_test_a_stand_in_key_for_tests_only";
  const now = Date.now();
  const origin = "https://marktmorgen.com";
  const MINUTE = 60_000;
  const store = await paidStore("coach@example.com", "danaends");
  /** A request made so long ago that it ends in an hour. */
  const made = async () => {
    const at = now - OPEN_DAYS * 24 * 60 * MINUTE + 60 * MINUTE;
    const draft = readDraft(draftBody(), store.currency, at);
    if (!draft.ok) throw new Error("no draft");
    const created = await createRequest(store, draft.draft, at);
    if (!created.ok) throw new Error("no request");
    return created.request;
  };
  const press = async (id: string, at: number) => {
    const before = checkouts.length;
    const answer = await openRequestCheckout(store, id, origin, at);
    return { answer: answer.ok ? "page" : answer.reason, opened: checkouts.length - before, closes: Number(checkouts.at(-1)?.get("expires_at")) };
  };

  part("The last hour of a request");
  {
    const request = await made();
    const end = request.expiresAt;
    is("ten minutes left: no page opens, and why is said", await press(request.id, end - 10 * MINUTE).then(({ answer, opened }) => [answer, opened]), ["ending", 0]);
    is("a second short of 31 minutes: the same", await press(request.id, end - 31 * MINUTE + 1000).then(({ answer, opened }) => [answer, opened]), ["ending", 0]);
    is("31 minutes left: it opens, and closes with the request", await press(request.id, end - 31 * MINUTE), { answer: "page", opened: 1, closes: Math.floor(end / 1000) });
    is("ten minutes left: the page opened earlier is given, no other", await press(request.id, end - 10 * MINUTE).then(({ answer, opened }) => [answer, opened]), ["page", 0]);
  }

  part("A page opened more than 23 hours before, with ten minutes left");
  {
    const request = await made();
    const end = request.expiresAt;
    await press(request.id, end - 10 * MINUTE - 23.5 * 60 * MINUTE);
    const kept = (await requestOf(store, request.id))!.session;
    is("it is given again, and left open on Stripe", [await press(request.id, end - 10 * MINUTE).then(({ answer, opened }) => [answer, opened]), sessions.get(kept)?.status], [["page", 0], "open"]);
    sessions.set(kept, { ...sessions.get(kept), status: "expired" });
    is("closed by Stripe meanwhile: no other opens", await press(request.id, end - 10 * MINUTE).then(({ answer, opened }) => [answer, opened]), ["ending", 0]);
    sessions.set(kept, { ...sessions.get(kept), status: "open", url: null });
    is("open with no page to give: no other opens, and it is left as it is", [await press(request.id, end - 10 * MINUTE).then(({ answer, opened }) => [answer, opened]), sessions.get(kept)?.status], [["ending", 0], "open"]);
  }

  part("No email asks for a payment that can no longer be started");
  {
    const HOUR = 60 * MINUTE;
    const request = await made();
    const end = request.expiresAt;
    const again = (at: number) => canSendAgain(request, at);
    is("by hand: 31 minutes left, it goes; a second less, it says why", [again(end - 31 * MINUTE), again(end - 31 * MINUTE + 1000)], [{ ok: true }, { ok: false, why: "It ends too soon to be paid now. Make a new request to ask again." }]);
    // Sent once, so long before that its first reminder falls due `left` before the end.
    const due = (left: number, now: number) => nextReminderAt({ ...request, sent: [end - left - REMIND_EVERY_DAYS * 24 * HOUR] }, now);
    is("by itself: due 31 minutes before the end", due(31 * MINUTE, end - 24 * HOUR), end - 31 * MINUTE);
    is("due a second later: none", due(31 * MINUTE - 1000, end - 24 * HOUR), null);
    is("due before, reached by the job with ten minutes left: none", due(2 * HOUR, end - 10 * MINUTE), null);
    is("(control) reached with an hour left: due", due(2 * HOUR, end - HOUR), end - 2 * HOUR);
    is("(setup) reminders are further apart than two emails may be", REMIND_EVERY_DAYS * 24 > MIN_HOURS_BETWEEN_SENDS, true);
  }

  part("The words");
  const english = requestWords("en").notices.ending.title;
  for (const language of LANGUAGE_CODES) {
    const notice = requestWords(language).notices.ending;
    is(`${language}: its own`, [Boolean(notice?.title && notice.body), language === "en" || notice?.title !== english], [true, true]);
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
