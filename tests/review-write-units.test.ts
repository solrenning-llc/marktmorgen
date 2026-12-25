/**
 * What a buyer's review costs the store's month (#6040; synthetic only: store, buyer, order and files are stand-ins).
 * The route took one public request, priced at 18 Redis commands, for a write, a rewrite or a deletion that sends far
 * more. It now takes REVIEW_WRITE_UNITS of them. Every way through the route is measured here at its worst, the work
 * left for after the answer included, and held under that many requests; and the store's own count is read.
 */
import { NextRequest } from "next/server";
import { POST } from "@/app/api/store/review/route";
import { VOICE_KEEP, keptMonths, quotedReviewMarks, voiceMark, type VoiceSummary } from "@/lib/customer-voice";
import { REVIEW_WRITE_UNITS } from "@/lib/review-summary";
import { readReview, reviewId, saveReview, setReviewPhoto } from "@/lib/reviews";
import { addProduct, claimHandle, ensureStatsId, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { publicVisitLimit, requestLimitFor } from "@/lib/traffic-rules";
import { paidPeriod } from "./billing-period-fixture";
import { COMMANDS } from "./traffic-cost";
import { store as redis } from "./redis-stub";
import { afterTasks } from "./next-server-after-world";
import { blobControl, files, put } from "./review-photo-limit-blob";
import { done, is, part } from "./check";

process.env.STRIPE_SECRET_KEY = "sk_test_review_write_units_only";

const OWNER = "review-units@example.com";
const HANDLE = "review-units-shop";
const SESSION = "cs_test_reviewwriteunits00001";
const BUYER = "buyer-units@example.com";

let productId = "";
let refunded = false;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.hostname === "api.stripe.com" && url.pathname === `/v1/checkout/sessions/${SESSION}`) {
    return Response.json({
      id: SESSION,
      status: "complete",
      payment_status: "paid",
      amount_total: 1000,
      created: Math.floor(Date.now() / 1000) - 3600,
      mode: "payment",
      metadata: { store: HANDLE, product: productId },
      customer_details: { email: BUYER },
      payment_intent: { id: "pi_ReviewWriteUnits01", latest_charge: { refunded, amount_refunded: refunded ? 1000 : 0 } },
    });
  }
  return Response.json({ error: { message: "not in this test" } }, { status: 404 });
}) as typeof fetch;

/** A JPEG's first bytes, enough to be read (as in tests/review-photo.test.ts). */
const jpeg = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 3, 132, 4, 176, 3, ...new Array(12).fill(0)]).toString("base64")}`;

/** Billed commands: each command sent, and a script as 1 plus every redis.call in its text (its loops as they ran, when they ran more). */
let billed = 0;
const original = redis.pipeline.bind(redis);
redis.pipeline = (async (sent: (string | number)[][]) => {
  const before = redis.scriptCalls;
  const written = sent.reduce((sum, [name, text]) => sum + (String(name).toUpperCase() === "EVAL" ? (String(text).match(/redis\.p?call\(/g) ?? []).length : 0), 0);
  const answer = await original(sent);
  billed += sent.length + Math.max(written, redis.scriptCalls - before);
  return answer;
}) as typeof redis.pipeline;

/** The store's public requests so far, as its own count says. */
const taken = () => redis.keys().filter((key) => key.startsWith("nl:traffic:r:")).reduce((sum, key) => sum + Number(redis.run(["GET", key])), 0);

/** One public request's commands (tests/traffic-cost.ts), as the store's figure is priced. */
const PER_REQUEST = COMMANDS.laterPage + COMMANDS.laterCount;
/** A connection's share of the day, where there is one: two commands more at each of the two counts (lib/traffic.ts, overShare). */
const SHARES = 2 * 2;

/** One form sent, with what it left for after the answer done too. */
async function send(fields: Record<string, string>): Promise<string | null> {
  for (const key of redis.keys()) if (key.includes("review-order")) redis.run(["DEL", key]);
  const form = new FormData();
  for (const [k, v] of Object.entries({ handle: HANDLE, product: productId, session_id: SESSION, back: "review", rating: "4", ...fields })) form.set(k, v);
  billed = 0;
  afterTasks.length = 0;
  const res = await POST(new NextRequest("https://marktmorgen.com/api/store/review", { method: "POST", body: form, headers: { origin: "https://marktmorgen.com", host: "marktmorgen.com" } }));
  for (const task of afterTasks.splice(0)) await (typeof task === "function" ? task() : task);
  return new URL(res.headers.get("location") ?? "https://x/").searchParams.get("status");
}

async function main() {
  redis.clear();
  await claimHandle(OWNER, HANDLE, "Units Shop", "");
  await ensureStatsId(OWNER);
  const linked = await setStripeAccount(OWNER, "acct_1TestUnits0001", true);
  if (!linked.ok) throw new Error(`no account: ${linked.reason}`);
  const added = await addProduct(OWNER, "Pottery course", "Clay in a week.", "10");
  if (!("product" in added) || !added.product) throw new Error("no product");
  productId = (added as { product: { id: string } }).product.id;
  await setSubscription(OWNER, { customerId: "cus_ReviewUnits0001", subscriptionId: "sub_ReviewUnits0001", active: true, tier: "pro", cycle: "month", period: paidPeriod() });
  const statsId = (await storeForEmail(OWNER))!.statsId as string;
  /** The studio's summary quoting the words, in every month that is kept. */
  const quoted = (text: string) => {
    for (const month of keptMonths(Date.now())) {
      const theme = { title: "Teacher", count: 2, sources: { review: 2 }, examples: [{ source: "review", text, n: 1, stars: 4 }] };
      redis.run(["SET", `nl:voice:${statsId}:${month}`, JSON.stringify({ at: Math.floor(Date.now() / 1000), month, read: { review: 9 }, themes: [theme], reviewThemes: [theme], other: 0 }), "EX", 3600]);
    }
  };
  // Forty newer ones on as many products, too short to quote: the quotes read all they ever look at (lib/store-quotes.ts).
  for (let i = 0; i < 40; i += 1) {
    const other = { productId: String(i).padStart(10, "a"), email: BUYER, reference: `cs_test_${String(i).padStart(20, "0")}`, pi: "pi_AnotherReview0001", rating: 5, text: "Fine", name: "", paidAt: 1, photo: false };
    const made = await saveReview(statsId, other, (await storeForEmail(OWNER))!);
    if (made.state !== "created") throw new Error(`no review: ${made.state}`);
  }
  const id = reviewId(statsId, productId, BUYER);
  const words = async () => (await readReview(statsId, productId, id))?.text ?? null;

  /** The way through the route: its answer, what it took from the store's figure, and what it sent. */
  const costs = async (name: string, fields: Record<string, string>, status: string) => {
    const before = taken();
    is(name, await send(fields), status);
    is(`${name}: ${REVIEW_WRITE_UNITS} of the store's requests`, taken() - before, REVIEW_WRITE_UNITS);
    is(`${name}: its commands are within them (${billed} + ${SHARES} of ${REVIEW_WRITE_UNITS * PER_REQUEST})`, billed + SHARES <= REVIEW_WRITE_UNITS * PER_REQUEST, true);
  };

  part("What each way through the route costs, at its worst");
  await costs("the store's first review, with a photo", { text: "Words number one, long enough", photo: jpeg }, "saved");
  quoted("Words number one, long enough");
  await costs("the words rewritten", { text: "Words number two, long enough" }, "updated");
  quoted("Words number two, long enough");
  await costs("the words and the photo changed", { text: "Words number three, long enough", photo: jpeg }, "updated");
  quoted("Words number three, long enough");
  await costs("the photo taken off", { text: "Words number four, long enough", photo_remove: "yes" }, "updated");
  quoted("Words number four, long enough");
  await costs("a third photo", { text: "Words number five, long enough", photo: jpeg }, "updated");
  quoted("Words number five, long enough");
  await costs("a photo past the most a review takes", { text: "Words number six, long enough", photo: jpeg }, "photoLimit");
  quoted("Words number six, long enough");
  await costs("deleted", { action: "delete", confirm: "yes" }, "deleted");
  await costs("written again", { text: "Words number seven, long enough" }, "saved");

  part("The quotes do not ask which reviews the creator has seen");
  const flags: unknown[] = [];
  const counted = redis.pipeline;
  redis.pipeline = (async (sent: (string | number)[][]) => {
    flags.push(...sent.filter(([name]) => name === "ZSCORE"));
    return counted.call(redis, sent);
  }) as typeof redis.pipeline;
  is("a rewrite", await send({ text: "Words number eight, long enough" }), "updated");
  is("no question of that kind is sent", flags.length, 0);
  redis.pipeline = counted;
  const quotes = async () => ((await storeForEmail(OWNER))!.quotes ?? []).map((q) => q.t);
  is("and the store still quotes it", await quotes(), ["Words number eight, long enough"]);
  await new Promise((later) => setTimeout(later, 5));
  const newer = { productId: "b".repeat(10), email: BUYER, reference: "cs_test_newer000000000001", pi: "pi_AnotherReview0001", rating: 5, text: "A newer one, on another product", name: "", paidAt: 1, photo: false };
  is("set-up: a newer review of another product", (await saveReview(statsId, newer, (await storeForEmail(OWNER))!)).state, "created");
  is("the words are saved again", await send({ text: "Words number eight, long enough" }), "updated");
  is("the newest is quoted first", await quotes(), ["A newer one, on another product", "Words number eight, long enough"]);

  part("Nothing is written unless all of them fit");
  const [key] = redis.keys().filter((k) => k.startsWith("nl:traffic:r:"));
  const window = requestLimitFor((await storeForEmail(OWNER))!, Date.now() / 1000);
  const most = publicVisitLimit(window);
  const held = String(redis.run(["GET", key]));
  redis.run(["SET", key, most - REVIEW_WRITE_UNITS + 1]);
  is("room for one fewer: told to try later", await send({ text: "Words that must not be kept" }), "slow");
  is("and only the one at the door is counted, so the next visitor still gets in", taken(), most - REVIEW_WRITE_UNITS + 2);
  is("the review is as it was", await words(), "Words number eight, long enough");
  redis.run(["SET", key, most - REVIEW_WRITE_UNITS]);
  is("room for exactly that many: kept", await send({ text: "Words number nine, long enough" }), "updated");
  redis.run(["SET", key, held]);

  redis.pipeline = (async (sent: (string | number)[][]) =>
    sent[0]?.[0] === "INCRBY" && sent[0][1] === key && sent[0][2] === REVIEW_WRITE_UNITS - 1 ? ["unreadable"] : counted.call(redis, sent)) as typeof redis.pipeline;
  is("a count that cannot be read is said as an error, not as too many", await send({ text: "Words that must not be kept" }), "error");
  redis.pipeline = counted;
  is("and nothing is written", await words(), "Words number nine, long enough");

  part("A form that cannot be used, or an order that is not proved, takes the one at the door");
  const form = taken();
  is("no stars", await send({ text: "Words that must not be kept", rating: "" }), "rating");
  is("a photo that is no picture", await send({ text: "Words that must not be kept", photo: "data:image/jpeg;base64,AAAA" }), "photo");
  is("one request each, and nothing is written", [taken() - form, await words()], [2, "Words number nine, long enough"]);
  const before = taken();
  is("another order's page", await send({ session_id: "cs_test_nobodysorder0000001" }), "no");
  is("one request", taken() - before, 1);

  part("Words rewritten from another tab just before: the words that went are the ones no summary may keep");
  const lock = `nl:voice:lock:${statsId}`;
  const turn = `nl:rev:lock:${statsId}:${productId}`;
  const sentLast = blobControl.puts.at(-1)!;
  const other = sentLast.replace(/[0-9a-f](?=[^/]*$)/, (c) => (c === "0" ? "1" : "0"));
  /** Just before the form's own write or deletion takes the product's lock, another tab saves `text`; and a summary of it is being read. */
  const meanwhile = async (text: string, fields: Record<string, string>) => {
    let done = false;
    redis.pipeline = (async (sent: (string | number)[][]) => {
      if (!done && sent.some(([name, at]) => name === "SET" && at === turn)) {
        done = true;
        await saveReview(statsId, { productId, email: BUYER, reference: SESSION, pi: "pi_ReviewWriteUnits01", rating: 4, text, name: "", paidAt: 1 }, (await storeForEmail(OWNER))!);
        // Before a deletion, a photo of its own too: that is the file that must go.
        if (fields.action === "delete") {
          await put(other, new Uint8Array(3));
          const on = await setReviewPhoto(statsId, productId, reviewId(statsId, productId, BUYER), { path: other, width: 1200, height: 900 });
          if (typeof on !== "object" || !on?.review.photo) throw new Error("the other tab's photo was not put");
        }
        redis.run(["SET", lock, "reader", "EX", 600]);
      }
      return counted.call(redis, sent);
    }) as typeof redis.pipeline;
    const status = await send(fields);
    redis.pipeline = counted;
    const theme = { title: "Teacher", count: 2, sources: { review: 2 }, examples: [{ source: "review", text, n: 1, stars: 4 }] };
    const summary = { at: 1, month: keptMonths(Date.now())[0], read: { review: 1 }, themes: [theme], reviewThemes: [theme], other: 0 } as unknown as VoiceSummary;
    const [kept] = await redis.pipeline([["EVAL", VOICE_KEEP, 2, lock, "nl:voice:test:kept", "reader", JSON.stringify(summary), 3600, ...quotedReviewMarks(summary)]]);
    return [done, status, kept];
  };
  is("set-up: the mark is of the words themselves", quotedReviewMarks({ themes: [{ examples: [{ source: "review", text: "One" }] }] } as unknown as VoiceSummary), [voiceMark("One")]);
  is("rewritten: the other tab's words are not kept in a summary", await meanwhile("The other tab's words, long enough", { text: "Words number ten, long enough" }), [true, "updated", 0]);
  is("deleted: nor are they", [await meanwhile("The other tab's newer words", { action: "delete", confirm: "yes" }), await words()], [[true, "deleted", 0], null]);
  is("nor is the photo the other tab had just put on it", [other !== sentLast, files.has(other)], [true, false]);
  is("set-up: written again", await send({ text: "Words number eleven, long enough" }), "saved");

  part("The order was refunded since");
  refunded = true;
  await costs("the review stops counting", { text: "Words that must not be kept" }, "refunded");
  done();
}
void main();
