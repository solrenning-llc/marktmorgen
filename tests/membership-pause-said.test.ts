/**
 * A member is told their membership was paused, or is on again, only when Stripe's answer shows it (#4708;
 * lib/membership-pause.ts answersFor). The answer's status alone was taken for the change: a subscription answered with
 * no pause, with another day to resume, or still paused, was told as done and emailed with dates nobody had confirmed.
 *
 * The real route and lib on the in-memory Redis, with a stand-in Stripe whose answer to a change is chosen here.
 * Every service, address and identifier is synthetic.
 */
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/store/manage/pause/route";
import { LANGUAGE_CODES } from "@/lib/store-language";
import { membershipWords } from "@/lib/buyer-words/membership";
import { requestManageLink } from "@/lib/membership-manage";
import { pauseMembership, resumeMembership } from "@/lib/membership-pause";
import { addMonths } from "@/lib/membership-pause-rules";
import { claimHandle, ensureStatsId, setPauseMonths, setStripeAccount, storeForEmail } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const DAY = 86_400;
const NOW = Math.floor(Date.now() / 1000);
const PERIOD_END = NOW + 20 * DAY;
const SUB = "sub_Member0000001";
type Sub = Record<string, unknown>;
const fresh = (): Sub => ({
  id: SUB,
  object: "subscription",
  status: "active",
  customer: "cus_Member000001",
  metadata: { store: "club", product: "prod000001" },
  pause_collection: null,
  items: { data: [{ current_period_end: PERIOD_END, price: { unit_amount: 900, currency: "usd", recurring: { interval: "month", interval_count: 1 } } }] },
});
const pausedSub = (from = PERIOD_END): Sub => ({ ...fresh(), pause_collection: { behavior: "void", resumes_at: addMonths(from, 1) }, metadata: { store: "club", product: "prod000001", pause_from: String(from), paused_at: String(NOW - DAY) } });

let sub: Sub = fresh();
/** What Stripe answers a change with, from the subscription as the change leaves it. */
let answer: (applied: Sub) => unknown = (applied) => applied;
let status = 200;
let changes = 0;
const emails: string[] = [];

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const method = init?.method ?? "GET";
  const json = (body: unknown, code = 200) => new Response(JSON.stringify(body), { status: code });
  if (url.hostname === "api.resend.com") {
    emails.push((JSON.parse(String(init?.body)) as { text: string }).text);
    return json({ id: `email_${emails.length}` });
  }
  const path = url.pathname.replace(/^\/v1/, "");
  if (path === "/customers" && method === "GET") return json({ data: [{ id: "cus_Member000001" }], has_more: false });
  if (path === "/customers/cus_Member000001") return json({ id: "cus_Member000001", email: "member@example.com" });
  if (path === "/subscriptions" && method === "GET") return json({ data: [sub], has_more: false });
  if (path === `/subscriptions/${SUB}` && method === "POST") {
    changes += 1;
    const body = new URLSearchParams(String(init?.body));
    const until = body.get("pause_collection[resumes_at]");
    const applied = { ...sub, metadata: { ...(sub.metadata as object), pause_from: body.get("metadata[pause_from]") ?? "" }, pause_collection: until ? { behavior: "void", resumes_at: Number(until) } : null };
    return json(answer(applied), status);
  }
  return json({ data: [], has_more: false });
}) as typeof fetch;

async function main(): Promise<void> {
  process.env.STRIPE_SECRET_KEY = "sk_test_pause_only_a_stand_in";
  process.env.RESEND_API_KEY = "re_test_pause_only_a_stand_in";
  const world = async (state: Sub) => {
    redis.clear();
    emails.length = 0;
    changes = 0;
    status = 200;
    answer = (applied) => applied;
    sub = state;
    const owner = "club@example.com";
    await claimHandle(owner, "club", "Supper Club", "");
    await ensureStatsId(owner);
    await setStripeAccount(owner, "acct_1TestClub000001", true);
    await setPauseMonths(owner, 2);
    const store = (await storeForEmail(owner))!;
    await requestManageLink({ store, email: "member@example.com", ip: "203.0.113.9", origin: "https://marktmorgen.com" });
    const token = emails.at(-1)?.match(/token=([0-9a-f]{64})/)?.[1] ?? "";
    emails.length = 0;
    return { store, token };
  };
  const press = async (token: string, action: "pause" | "resume") => {
    const form = new URLSearchParams({ handle: "club", token, subscription: SUB, action, months: "1" });
    const response = await POST(new NextRequest("https://marktmorgen.com/api/store/manage/pause", { method: "POST", body: form, headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://marktmorgen.com", host: "marktmorgen.com", "x-forwarded-for": "203.0.113.9" } }));
    return new URL(response.headers.get("location") ?? "", "https://marktmorgen.com").searchParams.get("status");
  };

  part("A pause");
  const oddPauses: [string, (applied: Sub) => unknown][] = [
    ["no pause at all", (applied) => ({ ...applied, pause_collection: null })],
    ["another day to resume", (applied) => ({ ...applied, pause_collection: { behavior: "void", resumes_at: addMonths(PERIOD_END, 2) } })],
    ["another day to start", (applied) => ({ ...applied, metadata: { ...(applied.metadata as object), pause_from: String(PERIOD_END - DAY) } })],
    ["another kind of pause", (applied) => ({ ...applied, pause_collection: { behavior: "keep_as_draft", resumes_at: addMonths(PERIOD_END, 1) } })],
    ["another subscription", (applied) => ({ ...applied, id: "sub_Other00000001" })],
    ["nothing that reads", () => []],
  ];
  for (const [what, odd] of oddPauses) {
    const { store, token } = await world(fresh());
    answer = odd;
    is(`answered with ${what}: not known to be done, and no dates emailed`, [await pauseMembership(store, token, SUB, 1, NOW), changes, emails.length], [{ ok: false, reason: "unconfirmed" }, 1, 0]);
  }
  {
    const { token } = await world(fresh());
    is("answered with the pause asked for: paused, and the dates are emailed", [await press(token, "pause"), emails.length], ["paused", 1]);
  }

  part("A resume");
  const oddResumes: [string, (applied: Sub) => unknown][] = [
    ["the pause still in place", () => pausedSub()],
    ["no word of a pause", (applied) => ({ id: applied.id, status: "active" })],
    ["another subscription", (applied) => ({ ...applied, id: "sub_Other00000001" })],
  ];
  for (const [what, odd] of oddResumes) {
    const { store, token } = await world(pausedSub());
    answer = odd;
    is(`answered with ${what}: not known to be done`, [await resumeMembership(store, token, SUB, NOW), changes], [{ ok: false, reason: "unconfirmed" }, 1]);
  }
  {
    const { token } = await world(pausedSub());
    is("answered with no pause: on again", await press(token, "resume"), "resumed");
  }

  part("What the member is told when it is not known");
  for (const action of ["pause", "resume"] as const) {
    const { token } = await world(action === "pause" ? fresh() : pausedSub());
    status = 500;
    is(`${action}, Stripe's answer lost: that it could not be confirmed, never that nothing changed`, await press(token, action), "pause-unconfirmed");
    const refused = await world(action === "pause" ? fresh() : pausedSub());
    status = 400;
    is(`${action}, refused by Stripe: that nothing changed`, await press(refused.token, action), "error");
  }
  is("the page draws that notice for it", readFileSync("app/[handle]/manage/page.tsx", "utf8").includes('"pause-unconfirmed": "unconfirmed"'), true);
  for (const language of LANGUAGE_CODES) {
    const notice = membershipWords(language).pauseNotices.unconfirmed;
    is(`${language}: its own words`, [Boolean(notice?.title && notice.body), language === "en" || notice?.title !== membershipWords("en").pauseNotices.unconfirmed.title], [true, true]);
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
