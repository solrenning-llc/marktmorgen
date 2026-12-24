/**
 * "Join the Discord" is finished only in the browser that pressed the button (#4602).
 *
 * The way back from Discord asked for nothing but the trip's own state: a buyer could send Discord's page to somebody
 * else within ten minutes, and that person's Discord account was put in the creator's server under the buyer's purchase.
 * The button now leaves a cookie at the address it was pressed on, the site's or the store's own domain, and the way
 * back looks for it there. The real routes, an in-memory Redis, stand-ins for Stripe and Discord; nothing real is reached.
 */
import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { GET as back } from "@/app/api/discord/callback/route";
import { POST as join } from "@/app/api/store/discord/join/route";
import { discordWords } from "@/lib/buyer-words/discord";
import { setProductRoles } from "@/lib/discord-store";
import { storeKey } from "@/lib/learn";
import { addProduct, claimHandle, ensureStatsId, ensureStoreId, setDomain, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { LANGUAGE_CODES } from "@/lib/store-language";
import { paidPeriod } from "./billing-period-fixture";
import { seedDiscordServer } from "./discord-server-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const SITE = "https://marktmorgen.com";
const OWN = "https://shop.clubhouse.example";
const OWNER = "owner@example.com";
const ACCOUNT = "acct_1TestClubhouse1";
const SERVER = "100000000000000001";
const ROLE = "200000000000000001";
const LINK = "a".repeat(64);
let productId = "";
const joined: string[] = [];
const asked: string[] = [];

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  if (url.hostname === "discord.com") {
    const path = url.pathname.replace("/api/v10", "");
    asked.push(`${init?.method ?? "GET"} ${path}`);
    if (path === "/oauth2/token") return json({ access_token: "synthetic" });
    if (path === "/users/@me") return json({ id: "300000000000000001", username: "whoever-agreed" });
    if (/^\/guilds\/\d+\/members\/\d+$/.test(path) && init?.method === "PUT") {
      joined.push(path.split("/").pop()!);
      return json({}, 201);
    }
    return json({ message: "no stand-in" }, 404);
  }
  if (url.pathname === "/v1/checkout/sessions" && url.searchParams.get("customer_details[email]") === "ana@example.com") {
    return json({
      object: "list",
      data: [{ id: "cs_test_ana", status: "complete", payment_status: "paid", mode: "subscription", customer: "cus_Ana0000001", metadata: { store: "clubhouse", product: productId }, subscription: { id: "sub_Ana0000001", status: "active" }, payment_intent: null }],
      has_more: false,
    });
  }
  return json({ object: "list", data: [], has_more: false });
}) as typeof fetch;

type Trip = { state: string; cookie: string; set: string };
/** Presses the button on the orders page at one address. */
async function press(origin: string): Promise<Trip> {
  const host = new URL(origin).host;
  const response = await join(new NextRequest(`${origin}/api/store/discord/join`, { method: "POST", headers: { host, origin, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ handle: "clubhouse", token: LINK }) }));
  const to = new URL(response.headers.get("location") ?? "https://none.invalid/");
  const set = response.headers.get("set-cookie") ?? "";
  if (to.hostname !== "discord.com") throw new Error(`not sent to Discord: ${to}`);
  is("(control) Discord sends back to this site's own address", to.searchParams.get("redirect_uri"), `${SITE}/api/discord/callback`);
  return { state: to.searchParams.get("state") ?? "", cookie: set.split(";")[0], set };
}
/** One request to the way back, with the cookies that browser keeps for that address. */
async function arrive(url: string, cookie = ""): Promise<{ to: string; set: string }> {
  const response = await back(new NextRequest(url, { headers: { host: new URL(url).host, ...(cookie ? { cookie } : {}) } }));
  return { to: response.headers.get("location") ?? `HTTP ${response.status}`, set: response.headers.get("set-cookie") ?? "" };
}
/** The name a trip's own cookie goes by. */
const named = (trip: Trip): string => `nl_dcj_${trip.state.slice(0, 12)}`;
const agreed = (state: string) => `${SITE}/api/discord/callback?code=synthetic_code&state=${state}`;
const page = (origin: string, status: string) => `${origin}/@clubhouse/discord?status=${status}`;

async function main(): Promise<void> {
  redis.clear();
  process.env.STRIPE_SECRET_KEY = "sk_test_discord_only_a_stand_in";
  process.env.DISCORD_CLIENT_ID = "400000000000000001";
  process.env.DISCORD_CLIENT_SECRET = "secret";
  process.env.DISCORD_BOT_TOKEN = "bot";
  await claimHandle(OWNER, "clubhouse", "Clubhouse", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await setStripeAccount(OWNER, ACCOUNT, true);
  await setSubscription(OWNER, { customerId: "cus_Owner00001", subscriptionId: "sub_Owner00001", active: true, period: paidPeriod() });
  const made = await addProduct(OWNER, "The Club", "", "20", null);
  if (!made.ok) throw new Error("no product");
  productId = made.product.id;
  await setDomain(OWNER, { name: new URL(OWN).host, addedAt: "2026-12-01", liveAt: "2026-12-01" });
  const room = storeKey((await storeForEmail(OWNER))!);
  await seedDiscordServer(room, { id: SERVER, name: "The Club", at: 1, kick: false });
  await setProductRoles(room, productId, [ROLE]);
  const linkKey = `nl:orders:link:${createHash("sha256").update(`nimbus-orders:${LINK}`).digest("hex").slice(0, 40)}`;
  await redis.pipeline([["SET", linkKey, JSON.stringify({ a: ACCOUNT, e: "ana@example.com" })]]);

  part("The same browser: in, as before");
  let trip = await press(SITE);
  is("the cookie is for the way back alone, out of the page's reach, ten minutes at most", trip.set, `${named(trip)}=${trip.state}; Path=/api/discord/callback; Max-Age=600; HttpOnly; SameSite=Lax`);
  let answer = await arrive(agreed(trip.state), `other=1; ${trip.cookie}`);
  is("the buyer is in", [answer.to, joined.length], [`${page(SITE, "joined")}&server=${SERVER}`, 1]);
  is("and the cookie is ended", answer.set, `${named(trip)}=; Path=/api/discord/callback; Max-Age=0; HttpOnly; SameSite=Lax`);
  is("the trip was for once", (await arrive(agreed(trip.state), trip.cookie)).to, `${SITE}/?discord=expired`);

  part("The button pressed twice, or in two tabs: either way back works");
  joined.length = 0;
  trip = await press(SITE);
  const second = await press(SITE);
  const both = `${trip.cookie}; ${second.cookie}`;
  is("the first one, though the second was pressed after it", [(await arrive(agreed(trip.state), both)).to, joined.length], [`${page(SITE, "joined")}&server=${SERVER}`, 1]);
  is("and the second", [(await arrive(agreed(second.state), both)).to, joined.length], [`${page(SITE, "joined")}&server=${SERVER}`, 2]);

  part("A trip begun before addresses were kept: the button is pressed again");
  trip = await press(SITE);
  const stateKey = `nl:dc:state:${createHash("sha256").update(`nimbus-discord:${trip.state}`).digest("hex").slice(0, 40)}`;
  const [raw] = await redis.pipeline([["GET", stateKey]]);
  const { at, ...old } = JSON.parse(String(raw)) as { at?: string };
  await redis.pipeline([["SET", stateKey, JSON.stringify(old)]]);
  is("(control) the address was there", at, SITE);
  is("never sent to an address that is not one", (await arrive(agreed(trip.state), trip.cookie)).to, `${SITE}/?discord=expired`);

  part("Discord's page sent to somebody else: their account is not put in");
  joined.length = 0;
  asked.length = 0;
  trip = await press(SITE);
  const other = await press(SITE);
  is("no cookie, an empty one, or another trip's", [(await arrive(agreed(trip.state))).to, (await arrive(agreed(trip.state), `${named(trip)}=`)).to, (await arrive(agreed(trip.state), other.cookie)).to], [page(SITE, "browser"), page(SITE, "browser"), page(SITE, "browser")]);
  is("Discord is asked nothing", [asked, joined], [[], []]);
  answer = await arrive(`${SITE}/api/discord/callback?error=access_denied&state=${trip.state}`, trip.cookie);
  is("the trip is still the buyer's: they can say no", answer.to, page(SITE, "declined"));

  part("The button on the store's own domain: the browser's cookie is there");
  trip = await press(OWN);
  answer = await arrive(agreed(trip.state));
  is("sent on to the address they came from, with what Discord said", answer.to, `${OWN}/api/discord/callback?state=${trip.state}&on=1&code=synthetic_code`);
  is("nothing done on the way", [asked, joined], [[], []]);
  is("in another browser it is refused there", [(await arrive(answer.to)).to, joined.length], [page(OWN, "browser"), 0]);
  is("in theirs they are in", [(await arrive(answer.to, trip.cookie)).to, joined.length], [`${page(OWN, "joined")}&server=${SERVER}`, 1]);
  trip = await press(OWN);
  answer = await arrive(`${SITE}/api/discord/callback?error=access_denied&state=${trip.state}`);
  is("a no is sent on too", [answer.to, (await arrive(answer.to, trip.cookie)).to], [`${OWN}/api/discord/callback?state=${trip.state}&on=1&error=access_denied`, page(OWN, "declined")]);

  part("An address that is not this store's is never sent to");
  joined.length = 0;
  trip = await press("https://elsewhere.example");
  is("the trip ends at this site, and the cookie is not here", [(await arrive(agreed(trip.state))).to, joined.length], [page(SITE, "browser"), 0]);
  is("sent on once at most", (await arrive(`https://elsewhere.example/api/discord/callback?state=${trip.state}&code=synthetic_code&on=1`, trip.cookie)).to, page("https://elsewhere.example", "browser"));

  part("Every language says to start again in this browser");
  const titles = LANGUAGE_CODES.map((code) => discordWords(code).notices.browser);
  is("a title and a way on, in its own words", [titles.every((notice) => notice.title && notice.body), new Set(titles.map((notice) => notice.title)).size], [true, new Set(LANGUAGE_CODES.map((code) => discordWords(code).notices.expired.title)).size]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
