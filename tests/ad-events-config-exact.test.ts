/**
 * The sealed setup of server-sent conversions (lib/ad-events.ts) is read
 * exactly before anything is written over it (CX-123 rule 24):
 *
 *   - setServerToken and setTestCode read the setup, change one field and
 *     write it all back. A reply that is not nil and not a JSON object of
 *     strings (cut short, not JSON, a list, a number) is unknown: they refuse
 *     and write nothing, so the other platforms' tokens and Pinterest's ad
 *     account are never wiped by a guess. Nil (nothing kept yet) stays a
 *     fresh, empty setup;
 *   - serverSetup reads the same way, `last` included (a JSON object other
 *     than { at, kind?, ...answers } is unknown), and the route
 *     (app/api/store/ads-server) answers 503 "unavailable" and writes neither
 *     the setup nor the store's own list of platforms when it cannot read it
 *     before a change; when only the read back after a change fails, it
 *     answers 503 "saved_unread" and the editor says the change was saved;
 *   - the studio shows that the setup could not be read rather than an empty
 *     one (and does not write an empty list on the store from it);
 *   - customerType: a Stripe list without its `data` list is unknown (null),
 *     never a "new" customer.
 */
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { customerType, serverSetup, setServerToken, setTestCode } from "@/lib/ad-events";
import { claimHandle, ensureStatsId, setAdsServer, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { POST as adsServerRoute } from "@/app/api/store/ads-server/route";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";

process.env.NIMBUS_DATA_KEY = "a-local-key-for-tests-only-0123456789abcdef";
process.env.STRIPE_SECRET_KEY = "sk_test_ad_config_stand_in";

const OWNER = "adconfig@example.com";
const TOKENS = { meta: "EAAB" + "m".repeat(60), tiktok: "t".repeat(40), google: "g".repeat(22), pinterest: "pina_" + "p".repeat(40) };

/** What Stripe's list of checkouts answers for the next customerType. */
let listed: unknown = { object: "list", data: [], has_more: false };
globalThis.fetch = (async () => new Response(JSON.stringify(listed), { status: 200 })) as typeof fetch;

/**
 * The reply the setup's GET gets instead of the real one: "drop" leaves it
 * out of the pipeline's replies. `where` says which reads: "all", or only
 * serverSetup's two-command read ("setup"), or only its `last` ("last").
 */
let reply: unknown = undefined;
let where: "all" | "setup" | "last" = "all";
let configKey = "";
/**
 * A transport failure instead of a reply (a Redis 5xx, an error entry, a
 * timeout: redisPipeline throws a plain Error). "setup" throws on
 * serverSetup's read; "after" lets that read through and throws on the
 * next call, the store's write of its list. "before" throws on the setter's
 * own read, before anything is written.
 */
let fail: "before" | "setup" | "after" | null = null;
let setupRead = false;
const pipeline = redis.pipeline.bind(redis);
/**
 * The setup's own write (#4457), fenced by its store: "applied" makes it, then loses its reply (the transport throws),
 * "not-applied" throws before making it, "dark" makes it, loses its reply and then fails the read back too, "odd" makes
 * it and answers what does not read, "gone" is refused by the fence, "blind" makes it, loses its reply and then reads back what does not read.
 */
let lost: "applied" | "not-applied" | "dark" | "odd" | "blind" | "gone" | null = null;
let darkReads: false | "throws" | "odd" = false;
redis.pipeline = (async (commands: (string | number)[][]) => {
  if (darkReads && commands.length === 1 && commands[0][0] === "GET" && commands[0][1] === configKey) {
    if (darkReads === "odd") return [...(await pipeline(commands)), "extra"];
    throw new Error("Redis answered 500");
  }
  if (lost && commands.length === 1 && String(commands[0][1]).startsWith("-- marktmorgen:store-keep-live:v1") && commands[0].includes(configKey)) {
    const how = lost;
    lost = null;
    if (how === "not-applied") throw new Error("Redis answered 500");
    if (how === "gone") return [0];
    const applied = await pipeline(commands);
    if (how === "odd") return [null];
    if (how === "dark" || how === "blind") darkReads = how === "dark" ? "throws" : "odd";
    void applied;
    throw new Error("the reply was lost");
  }
  const isSetupRead = commands.length === 2 && commands[0][0] === "GET" && commands[0][1] === configKey;
  if (fail === "setup" && isSetupRead) throw new Error("Redis answered 500");
  if (fail === "before" && commands.length === 1 && commands[0][0] === "GET" && commands[0][1] === configKey) throw new Error("Redis answered 500");
  if (fail === "after" && setupRead) throw new Error("Redis answered 500");
  if (fail === "after" && isSetupRead) setupRead = true;
  const real = await pipeline(commands);
  if (reply === undefined) return real;
  const at = where === "last" ? (commands.length === 2 ? 1 : -1) : commands.findIndex((c) => c[0] === "GET" && c[1] === configKey);
  if (at < 0 || commands[at][0] !== "GET") return real;
  if (where === "setup" && commands.length !== 2) return real;
  if (reply === "drop") return real.filter((_, i) => i !== at);
  return real.map((r, i) => (i === at ? reply : r));
}) as typeof redis.pipeline;

const rejects = async (work: () => Promise<unknown>): Promise<boolean> => {
  try {
    await work();
    return false;
  } catch {
    return true;
  }
};

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "adconfig", "Ad Config", "");
  const owned = (await ensureStatsId(OWNER))!;
  const statsId = owned.statsId!;
  await setStripeAccount(OWNER, "acct_1TestAdConf0001", true);
  await setSubscription(OWNER, { customerId: "cus_adc", subscriptionId: "sub_adc", active: true, tier: "creator", period: paidPeriod() });
  configKey = `nl:adsrv:${statsId}`;
  for (const p of ["meta", "tiktok", "google", "pinterest"] as const) await setServerToken(owned, p, TOKENS[p], { account: "549755885175" });
  await setTestCode(owned, "TEST111");
  await setAdsServer(OWNER, ["meta", "tiktok", "google", "pinterest"]);
  const kept = async () => (await pipeline([["GET", configKey]]))[0];
  const before = await kept();
  const adsServer = async () => (await storeForEmail(OWNER))!.adsServer;

  part("healthy: a change keeps every other field");
  is("all four on, the account and the code kept", await serverSetup(statsId).then((s) => [s.on, s.pinterestAccount, s.testCode]), [
    { meta: true, tiktok: true, google: true, pinterest: true },
    "549755885175",
    "TEST111",
  ]);

  part("the setters refuse an unknown setup and write nothing");
  const malformed: [string, unknown][] = [
    ["no reply", "drop"],
    ["not JSON", "{cut sh"],
    ["JSON null", "null"],
    ["a JSON list", "[1,2]"],
    ["a JSON string", '"meta"'],
    ["a field that is not a string", '{"meta":5}'],
    ["a number", 42],
    ["a list", ["{}"]],
  ];
  where = "all";
  for (const [label, bad] of malformed) {
    reply = bad;
    const code = await rejects(() => setTestCode(owned, "TEST123"));
    const token = await rejects(() => setServerToken(owned, "meta", "EAAB" + "n".repeat(60)));
    const remove = await rejects(() => setServerToken(owned, "tiktok", ""));
    const setup = await rejects(() => serverSetup(statsId));
    reply = undefined;
    is(`${label}: setTestCode, setServerToken (save and remove) and serverSetup refuse`, [code, token, remove, setup], [true, true, true, true]);
    is(`${label}: the setup is as it was`, (await kept()) === before, true);
  }

  part("serverSetup: an unknown `last` is not 'nothing answered yet'");
  where = "last";
  reply = "{cut sh";
  is("serverSetup refuses", await rejects(() => serverSetup(statsId)), true);
  // Each producer writes { at, kind, ...answers }: a JSON object of another shape is unknown too (Q-2845).
  for (const [label, bad] of [
    ["an empty object", "{}"],
    ["`at` not a number", '{"at":"yesterday","meta":"Received"}'],
    ["`at` an object", '{"at":{"toString":null,"valueOf":null},"meta":"Received"}'],
    ["`at` not a whole time", '{"at":1.5e400}'],
    ["a kind that is not one", '{"at":1700000000000,"kind":"refund"}'],
    ["an answer that is not text", '{"at":1700000000000,"meta":5}'],
    ["a field no producer writes", '{"at":1700000000000,"note":"x"}'],
  ] as const) {
    reply = bad;
    is(`last ${label}: serverSetup refuses`, await rejects(() => serverSetup(statsId)), true);
  }
  reply = '{"at":1700000000000,"kind":"lead","meta":"Received","pinterest":"Refused: bad"}';
  is("a last as written: read as it is", (await serverSetup(statsId)).last, { at: 1700000000000, kind: "lead", meta: "Received", pinterest: "Refused: bad" });
  reply = '{"at":1700000000000,"tiktok":"Did not answer"}';
  is("a last without its kind: read as it is", (await serverSetup(statsId)).last, { at: 1700000000000, tiktok: "Did not answer" });
  reply = null;
  is("no last kept: nothing answered yet", (await serverSetup(statsId)).last, null);
  reply = undefined;

  part("the route answers 503 and writes nothing");
  const session = await openSession(OWNER);
  const post = async (body: Record<string, unknown>) => {
    const response = await adsServerRoute(
      new NextRequest("https://marktmorgen.com/api/store/ads-server", { method: "POST", headers: { "content-type": "application/json", cookie: `${SESSION_COOKIE}=${session}` }, body: JSON.stringify(body) }),
    );
    return [response.status, ((await response.json()) as { error?: string }).error ?? "ok"];
  };
  where = "all";
  reply = "{cut sh";
  is("a test code: 503 unavailable", await post({ testCode: "TEST222" }), [503, "unavailable"]);
  is("a token: 503 unavailable", await post({ platform: "google", token: "g".repeat(30) }), [503, "unavailable"]);
  is("a removal: 503 unavailable", await post({ platform: "tiktok", token: "" }), [503, "unavailable"]);
  reply = undefined;
  is("the setup is as it was", (await kept()) === before, true);
  is("the store's list is as it was", await adsServer(), ["meta", "tiktok", "google", "pinterest"]);
  where = "setup";
  reply = "drop";
  // The change was written; only reading it back failed. Said so, never "did not save" (C6-2845).
  is("the setup cannot be read after a change: 503 saved_unread", await post({ testCode: "TEST333" }), [503, "saved_unread"]);
  reply = undefined;
  is("and the change is kept", JSON.parse(String(await kept())).testCode, "TEST333");
  is("and the store's list is not written empty", await adsServer(), ["meta", "tiktok", "google", "pinterest"]);
  // The read back or the store's list fails at the transport after the change was written (C6-2845, finding 2).
  fail = "setup";
  is("the read back throws after a change: 503 saved_unread", await post({ testCode: "TEST336" }), [503, "saved_unread"]);
  fail = null;
  is("and that change is kept", JSON.parse(String(await kept())).testCode, "TEST336");
  fail = "after";
  setupRead = false;
  is("the store's list throws after a change: 503 saved_unread", await post({ testCode: "TEST337" }), [503, "saved_unread"]);
  fail = null;
  is("and that change is kept too", JSON.parse(String(await kept())).testCode, "TEST337");
  is("the store's list is still as it was", await adsServer(), ["meta", "tiktok", "google", "pinterest"]);
  fail = "before";
  is("a read before the change that throws is still not said saved", (await post({ testCode: "" }))[1] === "saved_unread", false);
  fail = null;
  is("and nothing was written then", JSON.parse(String(await kept())).testCode, "TEST337");
  is("healthy: the route answers ok and keeps the tokens", [await post({ testCode: "TEST444" }), (await serverSetup(statsId)).on], [[200, "ok"], { meta: true, tiktok: true, google: true, pinterest: true }]);

  part("the setup's write kept, its reply lost (#4457): said as it is, the store's list written from it");
  await setAdsServer(OWNER, ["meta", "tiktok", "google", "pinterest"]);
  lost = "applied";
  is("a test code written, its reply lost: answered ok", await post({ testCode: "TEST601" }), [200, "ok"]);
  is("and the code is kept", JSON.parse(String(await kept())).testCode, "TEST601");
  lost = "applied";
  is("a removal written, its reply lost: answered ok", await post({ platform: "tiktok", token: "" }), [200, "ok"]);
  is("and the store's list follows the setup", await adsServer(), ["meta", "google", "pinterest"]);
  lost = "applied";
  is("a token written, its reply lost: answered ok", await post({ platform: "tiktok", token: TOKENS.tiktok }), [200, "ok"]);
  is("and the store's list has it again", await adsServer(), ["meta", "tiktok", "google", "pinterest"]);
  lost = "odd";
  is("a write whose answer does not read, yet made: answered ok", await post({ testCode: "TEST602" }), [200, "ok"]);
  is("and that code is kept", JSON.parse(String(await kept())).testCode, "TEST602");
  lost = "not-applied";
  // The write may still be on its way when the setup is read back: never "did not save".
  is("a write that failed before it was made: 503 unconfirmed, neither saved nor not", await post({ testCode: "TEST603" }), [503, "unconfirmed"]);
  is("and the code kept is the one before", JSON.parse(String(await kept())).testCode, "TEST602");
  lost = "dark";
  is("a write whose reply and read back are both lost: 503 unconfirmed, neither saved nor not", await post({ testCode: "TEST604" }), [503, "unconfirmed"]);
  darkReads = false;
  lost = "blind";
  is("a write whose reply is lost and whose read back does not read: 503 unconfirmed", await post({ testCode: "TEST605" }), [503, "unconfirmed"]);
  darkReads = false;
  lost = "gone";
  is("a write its store's fence refused, the store being erased: 503 unavailable, certainly not saved", await post({ testCode: "TEST606" }), [503, "unavailable"]);
  is("the editor says it could not confirm", readFileSync("components/server-events-editor.tsx", "utf8").includes('answer.error === "unconfirmed"'), true);

  part("confirmed absence: nothing kept yet is an empty setup");
  await claimHandle("adconfig-fresh@example.com", "adconfigfresh", "Ad Config Fresh", "");
  const freshStore = (await ensureStatsId("adconfig-fresh@example.com"))!;
  const fresh = freshStore.statsId!;
  is("nil: serverSetup is empty", (await serverSetup(fresh)).on, { meta: false, tiktok: false, google: false, pinterest: false });
  is("nil: a test code is kept on its own", [await setTestCode(freshStore, "TEST555"), JSON.parse(String((await pipeline([["GET", `nl:adsrv:${fresh}`]]))[0]))], [true, { testCode: "TEST555" }]);

  part("the studio does not show an unknown setup as empty");
  const studio = readFileSync("app/studio/page.tsx", "utf8");
  is("no fall back to an empty setup", studio.includes("serverSetup(store.statsId).catch(() => NO_SETUP)"), false);
  is("an honest notice instead", studio.includes("Server-sent conversions could not be read just now."), true);

  part("the editor says a change saved but not read back is saved");
  const editor = readFileSync("components/server-events-editor.tsx", "utf8");
  is("its own answer to saved_unread", editor.includes('answer.error === "saved_unread"'), true);
  is("in plain words", editor.includes("Saved. The setup could not be read back just now; reload the page."), true);

  part("customerType: a list without its data is unknown");
  const store = (await storeForEmail(OWNER))!;
  for (const [label, body] of [
    ["no data", { object: "list" }],
    ["data null", { object: "list", data: null }],
    ["data an object", { object: "list", data: {} }],
    ["data a string", { object: "list", data: "x" }],
  ] as const) {
    listed = body;
    is(`${label}: null, not new`, await customerType(store, "buyer@example.com", "cs_test_adc0000000001", 2_000_000_000), null);
  }
  listed = { object: "list", data: [], has_more: false };
  is("an empty list: new", await customerType(store, "buyer@example.com", "cs_test_adc0000000001", 2_000_000_000), "new");
  listed = { object: "list", data: [{ id: "cs_test_adc0000000000", payment_status: "paid", created: 1_000 }], has_more: false };
  is("an earlier paid checkout: returning", await customerType(store, "buyer@example.com", "cs_test_adc0000000001", 2_000_000_000), "returning");
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
