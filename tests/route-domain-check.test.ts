/**
 * The routes under a store's address that a creator's own domain also serves
 * (issue #4111): the funnel link (go/[funnel]), a certificate's file
 * (certificate/[id]/pdf), the business card file (contact/vcard) and the
 * store's map and crawler rules (store-sitemap, store-robots, answered there
 * as /sitemap.xml and /robots.txt). Next's layouts do not wrap route
 * handlers, so each one makes the store layout's own check itself, through
 * the same helper (lib/domain-gate.ts). What is checked:
 *
 *   - reached on a domain that is not the store's, or on its own domain once
 *     the store is off Pro, a route answers the way the layout does: the
 *     funnel, the certificate and the card send the visitor to the same
 *     address on marktmorgen.com; the map, which a crawler reads for that
 *     host only, is not there (404); the rules let crawlers follow that
 *     host's addresses to marktmorgen.com; neither is ever cached;
 *   - nothing is written or paid for before that answer;
 *   - on the store's own proven domain, on Pro, each is served as before;
 *   - on marktmorgen.com nothing changes, and the store's map there does not
 *     carry the domain headers a visitor sent (proxy.ts);
 *   - what a shared cache may keep of the map and the rules is the same
 *     bytes on marktmorgen.com and on the store's own domain, every answer
 *     that depends on the host is never cached, and a domain's crawler files
 *     are rewritten only to its own store's address (CDN keying by host);
 *   - the blog's feed, whose address the proxy leaves alone, is sent to its
 *     one address on marktmorgen.com from any creator's domain (#4138, item 2);
 *   - the proxy takes the domain headers' names from lib/domain-gate.ts;
 *   - the layout answers exactly as before.
 */
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { NextRequest } from "next/server";
import ProductImage from "@/app/[handle]/p/[product]/opengraph-image";
import CertificateImage from "@/app/[handle]/certificate/[id]/opengraph-image";
import StoreLayout from "@/app/[handle]/layout";
import { GET as goRoute } from "@/app/[handle]/go/[funnel]/route";
import { GET as certificateRoute } from "@/app/[handle]/certificate/[id]/pdf/route";
import { GET as vcardRoute } from "@/app/[handle]/contact/vcard/route";
import { GET as sitemapRoute } from "@/app/[handle]/store-sitemap/route";
import { GET as feedRoute } from "@/app/[handle]/blog/feed.xml/route";
import { GET as robotsRoute } from "@/app/[handle]/store-robots/route";
import { type CreatorCard, saveCreatorCard } from "@/lib/creator-card";
import { storeLiveFence } from "@/lib/store-live-cache";
import { SITE_URL } from "@/lib/site-url";
import { domainKey } from "@/lib/domains";
import { claimHandle, ensureStatsId, ensureStoreId, setDomain, setSubscription, storeForEmail } from "@/lib/store";
import { proxy } from "@/proxy";
import { answering } from "./security/next-headers";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const PRO_OWNER = "routes-pro@example.com";
const LOST_OWNER = "routes-lost@example.com";
const PRO_DOMAIN = "shop.example.com";
const LOST_DOMAIN = "lost.example.com";
const CERT = "a1b2c3d4e5f6a7b8";

/** A request as the proxy hands it on after a creator's domain was reached (proxy.ts). */
function asked(url: string, reachedOn: string | null, path: string): NextRequest {
  const headers = new Headers();
  if (reachedOn) {
    headers.set("x-nimbus-domain", reachedOn);
    headers.set("x-nimbus-path", path);
  }
  return new NextRequest(url, { headers });
}

type Seen = { status: number; location: string | null; cache: string | null; body?: string };
const seen = (response: Response): Seen => ({ status: response.status, location: response.headers.get("location"), cache: response.headers.get("cache-control") });
/** The answer with its text, for the rules a crawler reads. */
const read = async (response: Response): Promise<Seen> => ({ ...seen(response), body: await response.text() });

/** Commands that change something in Redis: a public request taken, a mark written. */
const WRITES = /^(SET|SETEX|SETNX|INCR|INCRBY|DECR|DECRBY|HSET|HINCRBY|HDEL|EXPIRE|PEXPIRE|EVAL|EVALSHA|DEL|ZADD|ZREM|SADD|SREM|LPUSH|RPUSH|LTRIM)$/i;

async function main(): Promise<void> {
  redis.clear();
  process.env.UPSTASH_REDIS_REST_URL ??= "http://stub";
  const card: CreatorCard = { on: true, name: "Route Tester", title: "Creator", email: "card@example.com", phone: "", website: "", note: "" };
  for (const [owner, handle, tier, domain] of [
    [PRO_OWNER, "proshop", "pro", PRO_DOMAIN],
    [LOST_OWNER, "lostshop", "creator", LOST_DOMAIN],
  ] as const) {
    await claimHandle(owner, handle, "Route Shop", "");
    await ensureStatsId(owner);
    await ensureStoreId(owner);
    await setSubscription(owner, { customerId: `cus_${handle}`, subscriptionId: `sub_${handle}`, active: true, tier, period: paidPeriod() });
    await setDomain(owner, { name: domain, addedAt: "2026-10-01", liveAt: "2026-10-02" });
    const store = (await storeForEmail(owner))!;
    await saveCreatorCard(store.statsId!, card, store, await storeLiveFence(store));
  }

  /** A link picture, asked for as Next does: the request is read through next/headers. */
  const pictureOf = async (url: string, reachedOn: string | null, path: string, draw: () => Promise<unknown>): Promise<Seen> => {
    answering(asked(url, reachedOn, path));
    try {
      const answer = await draw();
      return answer instanceof Response && answer.status !== 200 ? seen(answer) : { status: 200, location: null, cache: null };
    } finally {
      answering(null);
    }
  };
  const routes = (handle: string, host: string, reachedOn: string | null) => {
    const base = reachedOn ? `https://${host}` : `https://${host}/@${handle}`;
    const params = <T extends object>(more: T) => ({ params: Promise.resolve({ handle: `@${handle}`, ...more }) });
    return {
      go: async () => seen(await goRoute(asked(`${base}/go/launch?utm_source=x`, reachedOn, "/go/launch?utm_source=x"), params({ funnel: "launch" }))),
      certificate: async () => seen(await certificateRoute(asked(`${base}/certificate/${CERT}/pdf`, reachedOn, `/certificate/${CERT}/pdf`), params({ id: CERT }))),
      picture: async () => pictureOf(`${base}/p/guide1/opengraph-image`, reachedOn, "/p/guide1/opengraph-image", () => ProductImage(params({ product: "guide1" }))),
      sheet: async () => pictureOf(`${base}/certificate/${CERT}/opengraph-image`, reachedOn, `/certificate/${CERT}/opengraph-image`, () => CertificateImage(params({ id: CERT }))),
      vcard: async () => seen(await vcardRoute(asked(`${base}/contact/vcard`, reachedOn, "/contact/vcard"), params({}))),
      sitemap: async () => seen(await sitemapRoute(asked(`${base}/sitemap.xml`, reachedOn, "/sitemap.xml"), params({}))),
      robots: async () => read(await robotsRoute(asked(`${base}/robots.txt`, reachedOn, "/robots.txt"), params({}))),
    };
  };

  const away = (path: string): Seen => ({ status: 307, location: `${SITE_URL}${path}`, cache: "no-store" });
  const gone: Seen = { status: 404, location: null, cache: "no-store" };
  // The rules on a host that does not serve the store: every address there sends the visitor to marktmorgen.com, so
  // crawlers are told, in so many words, that they may follow those addresses and see where they went; never cached.
  const followAway: Seen = { status: 200, location: null, cache: "no-store", body: "User-agent: *\nAllow: /\n" };

  part("Off Pro, reached on its own domain: the layout's answer, nothing written or paid");
  const lost = routes("lostshop", LOST_DOMAIN, LOST_DOMAIN);
  const written: string[] = [];
  const run = redis.run.bind(redis);
  redis.run = (command) => {
    if (WRITES.test(String(command[0]))) written.push(`${command[0]} ${command[1]}`);
    return run(command);
  };
  try {
    is("the funnel link goes to the same address on marktmorgen.com, with what it carried", await lost.go(), away("/@lostshop/go/launch?utm_source=x"));
    is("the certificate's file too", await lost.certificate(), away(`/@lostshop/certificate/${CERT}/pdf`));
    is("the card's file too", await lost.vcard(), away("/@lostshop/contact/vcard"));
    is("a product's link picture too", await lost.picture(), away("/@lostshop/p/guide1/opengraph-image"));
    is("and a certificate's", await lost.sheet(), away(`/@lostshop/certificate/${CERT}/opengraph-image`));
    is("the map is not there for that host, and no cache keeps the answer", await lost.sitemap(), gone);
    is("its rules let crawlers follow the addresses there to marktmorgen.com, and no cache keeps them", await lost.robots(), followAway);
  } finally {
    redis.run = run;
  }
  is("no public request spent and nothing written on the way", written, []);

  part("On Pro, reached on a domain that is not its own");
  const stranger = routes("proshop", "other.example.com", "other.example.com");
  is("the funnel link is sent to marktmorgen.com", await stranger.go(), away("/@proshop/go/launch?utm_source=x"));
  is("the certificate's file too", await stranger.certificate(), away(`/@proshop/certificate/${CERT}/pdf`));
  is("the card's file too", await stranger.vcard(), away("/@proshop/contact/vcard"));
  is("the two link pictures too", [await stranger.picture(), await stranger.sheet()], [away("/@proshop/p/guide1/opengraph-image"), away(`/@proshop/certificate/${CERT}/opengraph-image`)]);
  is("the map is not there", await stranger.sitemap(), gone);
  is("its rules let crawlers follow the addresses there to marktmorgen.com", await stranger.robots(), followAway);

  part("On Pro, reached on its own proven domain: served as before");
  const own = routes("proshop", PRO_DOMAIN, PRO_DOMAIN);
  is("the funnel link, with no such funnel, goes to the store on the domain", await own.go(), { status: 307, location: `https://${PRO_DOMAIN}/@proshop`, cache: "no-store" });
  is("a certificate that does not exist is not found, as before", (await own.certificate()).status, 404);
  is("the card's file is given", (await own.vcard()).status, 200);
  is("the two link pictures are drawn", [(await own.picture()).status, (await own.sheet()).status], [200, 200]);
  is("the map is given", (await own.sitemap()).status, 200);
  is("the rules are given", (await own.robots()).status, 200);

  part("On marktmorgen.com: nothing changes, Pro or not");
  const home = routes("lostshop", "marktmorgen.com", null);
  is("the funnel link, with no such funnel, goes to the store", await home.go(), { status: 307, location: "https://marktmorgen.com/@lostshop", cache: "no-store" });
  is("a certificate that does not exist is not found", (await home.certificate()).status, 404);
  is("the card's file is given", (await home.vcard()).status, 200);
  is("the two link pictures are drawn", [(await home.picture()).status, (await home.sheet()).status], [200, 200]);
  is("the map is given", (await home.sitemap()).status, 200);
  is("the rules are given", (await home.robots()).status, 200);
  const spoofed = await proxy(new NextRequest("https://marktmorgen.com/@lostshop/sitemap.xml", { headers: { "x-nimbus-domain": LOST_DOMAIN, "x-nimbus-path": "/x" } }));
  const passed = (spoofed.headers.get("x-middleware-override-headers") ?? "").split(",");
  is("the store's map here is reached with the request's headers rewritten", spoofed.headers.has("x-middleware-override-headers"), true);
  is("and without the domain headers a visitor sent", [passed.includes("x-nimbus-domain"), passed.includes("x-nimbus-path")], [false, false]);
  is("still served from the store's map", spoofed.headers.get("x-middleware-rewrite"), "https://marktmorgen.com/@lostshop/store-sitemap");

  part("What a shared cache may keep is the same on every host that reaches it (CDN keying, Codex X6 LOW 3)");
  // Whether the CDN keys the rewritten /@x/store-robots and /@x/store-sitemap by host is not something a synthetic
  // test can see. What these hold is what keeps a cache that did not key by host from mixing hosts up: an answer a
  // cache may keep (public, s-maxage) is the same bytes on marktmorgen.com and on the store's own domain; every
  // answer that depends on the host is no-store; and a domain's /robots.txt and /sitemap.xml are rewritten only to
  // its own store's address, so a kept answer under one store's address is only ever reached from that store's
  // domain or from marktmorgen.com. Left to a check on the real CDN: within the hour a kept answer lives, a domain
  // whose store has just left Pro could be given that store's kept answer.
  const kept = async (call: () => Promise<Response>) => {
    const response = await call();
    return { cache: response.headers.get("cache-control") ?? "", body: await response.text() };
  };
  const files = {
    robots: (handle: string, host: string, reachedOn: string | null) => robotsRoute(asked(reachedOn ? `https://${host}/robots.txt` : `https://${host}/@${handle}/store-robots`, reachedOn, "/robots.txt"), { params: Promise.resolve({ handle: `@${handle}` }) }),
    sitemap: (handle: string, host: string, reachedOn: string | null) => sitemapRoute(asked(reachedOn ? `https://${host}/sitemap.xml` : `https://${host}/@${handle}/sitemap.xml`, reachedOn, "/sitemap.xml"), { params: Promise.resolve({ handle: `@${handle}` }) }),
  };
  for (const [name, file] of Object.entries(files)) {
    const here = await kept(() => file("proshop", "marktmorgen.com", null));
    const onDomain = await kept(() => file("proshop", PRO_DOMAIN, PRO_DOMAIN));
    is(`the ${name} a cache may keep is the same bytes on marktmorgen.com and on the store's own domain`, [/s-maxage=/.test(here.cache), /s-maxage=/.test(onDomain.cache), here.body === onDomain.body], [true, true, true]);
    const elsewhere = [await kept(() => file("proshop", "other.example.com", "other.example.com")), await kept(() => file("lostshop", LOST_DOMAIN, LOST_DOMAIN))];
    is(`the ${name} answered on a host that does not serve the store is never kept by a cache`, elsewhere.map((answer) => answer.cache), ["no-store", "no-store"]);
  }
  for (const [host, handle] of [[PRO_DOMAIN, "proshop"], [LOST_DOMAIN, "lostshop"]] as const) {
    // A proven domain points at its store (lib/domains.ts, handleForDomain), as connecting and proving it leaves it.
    await redis.pipeline([["SET", domainKey(host), handle]]);
    const robots = await proxy(new NextRequest(`https://${host}/robots.txt`, { headers: { host } }));
    const sitemap = await proxy(new NextRequest(`https://${host}/sitemap.xml`, { headers: { host } }));
    is(`${host}'s crawler files are rewritten only to its own store's address`, [new URL(robots.headers.get("x-middleware-rewrite") ?? "https://x/").pathname, new URL(sitemap.headers.get("x-middleware-rewrite") ?? "https://x/").pathname], [`/@${handle}/store-robots`, `/@${handle}/store-sitemap`]);
  }

  part("The blog's feed has one address");
  const feed = async (host: string, handle = "@proshop") => {
    const response = await feedRoute(new Request(`https://${host}/${handle}/blog/feed.xml`, { headers: { host } }), { params: Promise.resolve({ handle }) });
    return seen(response);
  };
  is("on a creator's domain, its own or another: sent to marktmorgen.com", [await feed(PRO_DOMAIN), await feed("other.example.com", "%40ProShop")], [away("/@proshop/blog/feed.xml"), away("/@proshop/blog/feed.xml")]);
  is("on marktmorgen.com: answered there (no post yet, so none)", await feed("marktmorgen.com"), { status: 404, location: null, cache: null });
  is("an address that is no store's is not sent anywhere", await feed(PRO_DOMAIN, "proshop"), { status: 404, location: null, cache: null });

  part("One source for the domain headers' names (Claude 1 and Codex G/X6 LOW 1)");
  const proxySource = readFileSync("proxy.ts", "utf8");
  is("the proxy, which sets them, takes their names from lib/domain-gate.ts, which reads them", [
    /import \{[^}]*\bDOMAIN_HEADER\b[^}]*\bPATH_HEADER\b[^}]*\} from "@\/lib\/domain-gate";/.test(proxySource),
    proxySource.includes('"x-nimbus-domain"'),
    proxySource.includes('"x-nimbus-path"'),
  ], [true, false, false]);

  part("The layout answers as before");
  const layout = async (handle: string, reachedOn: string | null, path: string): Promise<string> => {
    answering(asked(reachedOn ? `https://${reachedOn}${path}` : `https://marktmorgen.com/@${handle}`, reachedOn, path));
    try {
      await StoreLayout({ children: createElement("div", null, "PAGE"), params: Promise.resolve({ handle: `@${handle}` }) } as never);
      return "drawn";
    } catch (error) {
      const digest = (error as { digest?: string }).digest ?? "";
      if (digest.startsWith("NEXT_REDIRECT")) return digest.split(";")[2] ?? "";
      throw error;
    } finally {
      answering(null);
    }
  };
  is("off Pro on its own domain: sent to the same page here", await layout("lostshop", LOST_DOMAIN, "/about"), `${SITE_URL}/@lostshop/about`);
  is("its front page: to the store here", await layout("lostshop", LOST_DOMAIN, "/"), `${SITE_URL}/@lostshop`);
  is("its long address on the domain: kept as it is", await layout("lostshop", LOST_DOMAIN, "/@lostshop/p/x"), `${SITE_URL}/@lostshop/p/x`);
  is("on Pro on another domain: sent here", await layout("proshop", "other.example.com", "/?a=1"), `${SITE_URL}/@proshop?a=1`);
  is("on Pro on its own domain: drawn", await layout("proshop", PRO_DOMAIN, "/about"), "drawn");
  is("on marktmorgen.com: drawn", await layout("lostshop", null, "/"), "drawn");
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
