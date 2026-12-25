/**
 * A link opened while its person is deleted from the store lets nobody in, and what they bought is not kept again.
 * The way into the courses, the community and the store's emails kept a pass with the person's address for 90 days
 * after the deletion had already taken their passes (#4470, Codex P), and a course lookup that was waiting on Stripe
 * kept what they bought (#4478, Codex L). Each is now written in one step with the check that they were not just
 * deleted (lib/suppression.ts, KEEP_UNLESS_JUST_ERASED).
 *
 * The real routes, the real deletion, the stand-in Redis. Controls: another person, and one deleted long ago. Every
 * person here is synthetic, and nothing outside is reached.
 */
import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { GET as openCommunity } from "@/app/api/store/community/open/route";
import { GET as openCourse } from "@/app/api/store/course/open/route";
import { POST as startCourse } from "@/app/api/store/course/start/route";
import { GET as openLetter } from "@/app/api/store/letters/open/route";
import { BUYER_COOKIE, buyerFingerprint, emailKey, forgetLearnerPerson, paidCourses, storeKey } from "@/lib/learn";
import { boughtSince } from "@/lib/erasure-fence";
import { erasePerson } from "@/lib/person-erasure";
import { type Store, addProduct, claimHandle, ensureListId, ensureStatsId, ensureStoreId, setProductCourse, setStripeAccount, setSubscription, ownerKey, storeForEmail, storeRef } from "@/lib/store";
import { DELETION_RUN_SECONDS, KEEP_UNLESS_JUST_ERASED, keepUnlessJustErased, suppressedKey, suppressionPrint } from "@/lib/suppression";
import { UnknownReplyError } from "@/lib/redis-reply";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";

const ORIGIN = "https://marktmorgen.test";
const DANA = "dana.gone@example.com";
const HAL = "hal.stays@example.com";
const TOKEN = "a".repeat(64);
const SECRET = "b".repeat(48);
/** A new order each time: one order is started only a few times an hour. */
let orders = 0;
/** How many seconds ago an order was opened. */
let boughtAgo = 0;
const nextOrder = () => `cs_test_passKeptAfterErasure${String((orders += 1)).padStart(2, "0")}`;
type Batch = (string | number)[][];
type World = { store: Store; product: string };
const real = redis.pipeline.bind(redis);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

process.env.STRIPE_SECRET_KEY = "sk_test_pass_kept_after_erasure";
let sessions: Record<string, unknown>[] = [];
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.hostname !== "api.stripe.com") return Response.json({}, { status: 404 });
  const one = sessions.find((session) => url.pathname === `/v1/checkout/sessions/${session.id}`);
  if (one) return Response.json(one);
  return Response.json({ object: "list", has_more: false, data: url.pathname === "/v1/checkout/sessions" ? sessions : [] });
}) as typeof fetch;

async function world(): Promise<World> {
  redis.clear();
  const owner = "passschool@example.com";
  await claimHandle(owner, "passschool", "Pass School", "");
  await ensureStatsId(owner);
  await ensureStoreId(owner);
  await ensureListId(owner);
  await setStripeAccount(owner, "acct_TestPassKept1", true);
  await setSubscription(owner, { customerId: "cus_passschool001", subscriptionId: "sub_passschool001", active: true, tier: "creator", period: paidPeriod() });
  const made = await addProduct(owner, "Kiln safety", "", "49", null);
  if (!made.ok) throw new Error("no product");
  if (!(await setProductCourse(owner, made.product.id, { id: crypto.randomUUID().replace(/-/g, ""), lessons: 1 })).ok) throw new Error("no course");
  sessions = [];
  return { store: (await storeForEmail(owner))!, product: made.product.id };
}

/** Runs `act`, with `during` run once just before a person's record is kept. */
async function between<T>(during: () => Promise<unknown>, act: () => Promise<T>): Promise<T> {
  let ran = false;
  redis.pipeline = (async (commands: Batch) => {
    // The record itself: the pass, or what was bought. In one script now, in a plain SET before.
    if (!ran && commands.some((c) => (c[0] === "SET" || c[0] === "EVAL") && c.some((word) => /^nl:learn:(pass|paid):/.test(String(word))))) {
      ran = true;
      await during();
    }
    return real(commands);
  }) as typeof redis.pipeline;
  try {
    return await act();
  } finally {
    redis.pipeline = real as typeof redis.pipeline;
    if (!ran) throw new Error("the moment never came, so nothing was tested");
  }
}
let deletedWhole = false;
const deletion = (w: World) => async () => { deletedWhole = (await erasePerson(w.store, DANA, { kind: "person" })).ok; };
/** Redis answering `reply` to the script. */
async function answering<T>(reply: unknown, act: () => Promise<T>): Promise<T> {
  redis.pipeline = (async (commands: Batch) => (await real(commands)).map((out, i) => (commands[i][1] === KEEP_UNLESS_JUST_ERASED ? reply : out))) as typeof redis.pipeline;
  try {
    return await act();
  } finally {
    redis.pipeline = real as typeof redis.pipeline;
  }
}
/** What is kept of somebody's passes and purchases: the number of passes, whether they can be found, and what they bought. */
const keptOf = (w: World, email: string) => {
  const at = `${storeKey(w.store)}:${emailKey(email)}`;
  return [redis.keys().filter((key) => key.startsWith("nl:learn:pass:") && String(redis.run(["GET", key])).includes(email)).length, redis.run(["EXISTS", `nl:learn:passes:${at}`]), redis.keys().filter((key) => key.startsWith("nl:learn:paid:") && key.includes(emailKey(email))).length];
};

type Way = { name: string; press: (w: World, email: string, asked?: object) => Promise<Response>; refused: string; unread: string };
const link = async (key: string, grant: object, open: (request: NextRequest) => Promise<Response>, path: string) => {
  redis.run(["SET", key, JSON.stringify(grant), "EX", 3_600]);
  return open(new NextRequest(`${ORIGIN}${path}?token=${TOKEN}`));
};
const grantOf = (w: World, email: string) => ({ e: email, k: storeKey(w.store), h: w.store.handle });
const WAYS: Way[] = [
  { name: "a course's link", refused: "410", unread: "503", press: (w, email, asked = { t: Date.now() }) => link(`nl:learn:link:${sha(TOKEN)}`, { ...grantOf(w, email), p: w.product, ...asked }, openCourse, "/api/store/course/open") },
  { name: "the community's link", refused: "410", unread: "503", press: (w, email, asked = { t: Date.now() }) => link(`nl:cm:link:${sha(`nimbus-community:${TOKEN}`).slice(0, 40)}`, { ...grantOf(w, email), ...asked }, openCommunity, "/api/store/community/open") },
  { name: "an email's link", refused: "410", unread: "503", press: (w, email, asked = { t: Date.now() }) => link(`nl:letters:link:${sha(`nimbus-letter:${TOKEN}`).slice(0, 40)}`, { ...grantOf(w, email), l: "c".repeat(20), ...asked }, openLetter, "/api/store/letters/open") },
  {
    name: "the browser that paid", refused: "303 ?link=ask", unread: "303 ?link=error",
    press: async (w, email) => {
      const id = nextOrder();
      sessions = [{
        id, object: "checkout.session", status: "complete", payment_status: "paid", mode: "payment", created: Math.floor(Date.now() / 1000) - boughtAgo, amount_total: 4900, currency: "usd",
        metadata: { store: w.store.handle, product: w.product, buyer_key: buyerFingerprint(SECRET) }, customer_details: { email }, payment_intent: null, subscription: null,
      }];
      return startCourse(new NextRequest(`${ORIGIN}/api/store/course/start`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", host: "marktmorgen.test", origin: ORIGIN, cookie: `${BUYER_COOKIE}=${SECRET}`, "x-forwarded-for": "203.0.113.20" },
        body: new URLSearchParams({ handle: w.store.handle, session_id: id, product: w.product }).toString(),
      }));
    },
  },
];
/** The answer, and whether it lets the browser in. */
const said = (response: Response) => [`${response.status} ${response.status === 303 ? new URL(response.headers.get("location")!).search : ""}`.trim(), response.headers.has("set-cookie")];

async function main(): Promise<void> {
  console.error = () => {};
  for (const way of WAYS) {
    part(`Somebody deleted while they open the store by ${way.name}`);
    const w = await world();
    is("not let in", said(await between(deletion(w), () => way.press(w, DANA))), [way.refused, false]);
    is("nothing of theirs is kept", [deletedWhole, keptOf(w, DANA)], [true, [0, 0, 0]]);
    is("control: somebody else is let in, and a deletion can find their pass", [said(await way.press(w, HAL)), keptOf(w, HAL).slice(0, 2)], [["303", true], [1, 1]]);
    for (const reply of [null, 0, 2, "1", -2]) is(`Redis answering ${JSON.stringify(reply)}: not let in, and told to try again`, said(await answering(reply, () => way.press(w, HAL))), [way.unread, false]);
    redis.run(["HSET", suppressedKey(w.store.listId!), suppressionPrint(w.store.listId!, DANA), Math.floor(Date.now() / 1000) - DELETION_RUN_SECONDS - 60]);
    is("control: deleted long ago and back since, they are let in", said(await way.press(w, DANA)), ["303", true]);
  }

  part("A link asked for before its person was deleted, and opened after");
  for (const way of WAYS.slice(0, 3)) {
    const w = await world();
    const minutes = (ago: number) => Date.now() - ago * 60_000;
    const deleted = (ago: number) => redis.run(["HSET", suppressedKey(w.store.listId!), suppressionPrint(w.store.listId!, DANA), Math.floor(minutes(ago) / 1000)]);
    deleted(40);
    is(`${way.name}: asked 50 minutes ago, deleted 40 ago`, [said(await way.press(w, DANA, { t: minutes(50) })), keptOf(w, DANA)], [[way.refused, false], [0, 0, 0]]);
    for (const t of [undefined, null, 0, -1, "1", 1.5, Date.now() + 9e9]) is(`${way.name}: ${String(t)} for when it was asked`, said(await way.press(w, DANA, { t })), [way.refused, false]);
    is(`control: ${way.name}: asked again since`, said(await way.press(w, DANA, { t: minutes(10) })), ["303", true]);
    deleted(90);
    is(`control: ${way.name}: no time said, and deleted before any link that still opens`, said(await way.press(w, DANA, {})), ["303", true]);
    // An order just paid counts a deletion only from the order on (boughtSince), so its link may say up to 15 minutes ahead.
    const paid = { t: boughtSince(Date.now(), Math.floor(minutes(2) / 1000)) };
    // One link opens only so many times.
    for (const key of redis.keys()) if (key.endsWith(":opens")) redis.run(["DEL", key]);
    deleted(5);
    is(`${way.name}: made for an order of two minutes ago, by somebody deleted three before it`, said(await way.press(w, DANA, paid)), ["303", true]);
    deleted(1);
    is(`${way.name}: and deleted since that order`, said(await way.press(w, DANA, paid)), [way.refused, false]);
  }

  part("The browser that paid, and the course's place");
  {
    const start = WAYS[WAYS.length - 1];
    const w = await world();
    const ledger = () => redis.keys().filter((key) => key.startsWith("nl:learn:enr:")).length;
    const stripe = globalThis.fetch;
    let held: (() => Promise<unknown>) | null = deletion(w);
    globalThis.fetch = (async (input: RequestInfo | URL) => { const run = held; held = null; if (run) await run(); return stripe(input); }) as typeof fetch;
    try {
      is("deleted while Stripe was answering: not let in, and the place is not kept again", [said(await start.press(w, DANA)), deletedWhole, ledger(), keptOf(w, DANA)], [[start.refused, false], true, 0, [0, 0, 0]]);
    } finally {
      globalThis.fetch = stripe;
    }
    is("control: somebody else's place is kept", [said(await start.press(w, HAL)), ledger()], [["303", true], 1]);
    const print = (ago: number) => redis.run(["HSET", suppressedKey(w.store.listId!), suppressionPrint(w.store.listId!, DANA), Math.floor(Date.now() / 1000) - ago]);
    print(300);
    is("deleted five minutes ago and bought again since: let into what they paid for", [said(await start.press(w, DANA)), ledger(), keptOf(w, DANA).slice(0, 2)], [["303", true], 2, [1, 1]]);
    boughtAgo = 600;
    is("deleted five minutes ago, for an order of ten: not let in, and the place goes", [said(await start.press(w, DANA)), redis.keys().filter((key) => key.startsWith("nl:learn:enr:") && key.includes(emailKey(DANA)) && Number(redis.run(["HGET", key, w.product])) <= Math.floor(Date.now() / 1000) - 600)], [[start.refused, false], []]);
    boughtAgo = 0;
    const real2 = redis.pipeline;
    redis.pipeline = (async (commands: Batch) => { const out = await real(commands); return commands.map((c, i) => (c[0] === "EVAL" && String(c[1]).startsWith("-- marktmorgen:erased-within") ? null : out[i])); }) as typeof redis.pipeline;
    const unknown = await start.press(w, HAL).finally(() => { redis.pipeline = real2; });
    is("whether they were deleted does not read: not let in, and told to try again", said(unknown), [start.unread, false]);
  }

  part("A store with no list of deleted people whose one try of the day is used: a buyer is still let in");
  for (const way of WAYS) {
    const w = await world();
    const key = await ownerKey(storeRef(w.store));
    const without = JSON.parse(String(redis.run(["GET", key]))) as Record<string, unknown>;
    delete without.listId;
    const off = () => { redis.run(["SET", key, JSON.stringify(without)]); redis.run(["SET", `nl:list:try:${w.store.statsId}:${new Date().toISOString().slice(0, 10)}`, "1"]); };
    off();
    is(way.name, [said(await way.press(w, HAL)), keptOf(w, HAL).slice(0, 2)], [["303", true], [1, 1]]);
    off();
    is(`${way.name}: somebody deleted meanwhile is not`, said(await between(async () => { await erasePerson((await storeForEmail("passschool@example.com"))!, DANA, { kind: "person" }); }, () => way.press(w, DANA))), [way.refused, false]);
  }

  part("A course lookup that was waiting on Stripe when its person was deleted");
  {
    const w = await world();
    const bought = (email: string) => {
      sessions = [{ id: nextOrder(), object: "checkout.session", status: "complete", payment_status: "paid", mode: "payment", created: 1_700_000_000, metadata: { store: w.store.handle, product: w.product }, customer_details: { email }, payment_intent: null, subscription: null }];
      return paidCourses(w.store, email);
    };
    is("the lookup is answered", [...(await between(deletion(w), () => bought(DANA))).keys()], [w.product]);
    is("and nothing of it is kept", [deletedWhole, keptOf(w, DANA)], [true, [0, 0, 0]]);
    is("control: somebody else's is kept", [(await bought(HAL)).size, keptOf(w, HAL)], [1, [0, 0, 1]]);
    is("which their own deletion takes", [await forgetLearnerPerson(w.store, HAL, []) > 0, keptOf(w, HAL)], [true, [0, 0, 0]]);
    is("not known to be kept: answered all the same", (await answering(null, () => bought(HAL))).size, 1);
  }

  part("The step itself");
  {
    const w = await world();
    const fence = { listId: w.store.listId!, emails: [DANA], ranSeconds: 0 };
    is("kept", [await keepUnlessJustErased(fence, "nl:test:record", "text", 60), redis.run(["GET", "nl:test:record"]), redis.run(["TTL", "nl:test:record"])], [true, "text", 60]);
    for (const reply of [null, 0, 2, "1", -2, "OK"]) is(`answered ${JSON.stringify(reply)}`, await answering(reply, () => keepUnlessJustErased(fence, "nl:test:record", "text", 60).then(String, (error) => String(error instanceof UnknownReplyError))), "true");
  }
  done();
}

main().catch((error) => {
  console.log(error);
  process.exit(1);
});
