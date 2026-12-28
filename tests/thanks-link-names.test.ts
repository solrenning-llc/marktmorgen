/**
 * On the page after paying, every link that opens or downloads something says which product it is (#4593, WCAG 2.4.9).
 * A cart with several products drew "Open it" and "Download it" once for each: heard one after another in a screen
 * reader's list of links, or said aloud to press one, nothing told them apart.
 *
 * The real page over the in-memory store of the tests; only what was bought is answered by the test instead of Stripe
 * (tests/i18n-thanks-bundle-heading-world.ts, tests/thanks-link-names-world.ts). Every name and address is synthetic.
 */
import { renderToReadableStream } from "react-dom/server";
import ThanksPage from "@/app/[handle]/thanks/page";
import { answerOrder } from "./i18n-thanks-bundle-heading-world";
import { answerFunnel, NOTHING_TAKEN } from "./thanks-link-names-world";
import { ordersWords } from "@/lib/buyer-words/orders";
import type { Listing } from "@/lib/catalog";
import { readListing } from "@/lib/catalog";
import { addProduct, claimHandle, ensureStatsId, ensureStoreId, setLanguage, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { LANGUAGE_CODES, type LanguageCode } from "@/lib/store-language";
import { answering } from "./security/next-headers";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";

/** The words of a piece of a page: what stands after each tag, or React's empty comment, closes. */
const words = (html: string) =>
  html.split("<").map((piece, at) => (at === 0 ? piece : piece.slice(piece.indexOf(">") + 1))).join("").replace(/\s+/g, " ").trim();

const OWNER = "kiln@example.com";
const SESSION = "cs_test_linknames000000000000000";
const BASE = "https://marktmorgen.com";
const FILE = { pathname: "products/synthetic/file.pdf", name: "file.pdf", bytes: 1000, contentType: "application/pdf", addedAt: "2026-12-01T00:00:00.000Z" };
const TITLES = ["Glaze Book", "Kiln Log", "Clay Chart", "Studio Bundle", "Tile Guide", "Brush Notes", "Late Offer", "Late File"] as const;

globalThis.fetch = (async () => new Response(JSON.stringify({ id: "e" }), { status: 200 })) as typeof fetch;

type Link = { href: string; name: string; tag: string };

/** The page's main part, drawn. */
async function drawnMain(): Promise<string> {
  answering(new Request(`${BASE}/@kiln/thanks?session_id=${SESSION}`, { headers: { "x-forwarded-for": "203.0.113.9" } }));
  const tree = (await ThanksPage({ params: Promise.resolve({ handle: "@kiln" }), searchParams: Promise.resolve({ session_id: SESSION }) })) as React.ReactElement;
  const stream = await renderToReadableStream(tree, { onError: () => {} });
  await stream.allReady;
  const html = await new Response(stream).text();
  return html.slice(html.indexOf("<main"), html.indexOf("</main>"));
}

/** The buttons that start a course, with their text as a screen reader reads it. */
const starts = async (): Promise<string[]> =>
  [...(await drawnMain()).matchAll(/<form\b[^>]*action="\/api\/store\/course\/start"[^>]*>([\s\S]*?)<\/form>/g)].map(([, inner]) => words(/<button\b[^>]*>[\s\S]*?<\/button>/.exec(inner)?.[0] ?? ""));

/** Every link inside the page's main part that hands something over, with its text as a screen reader reads it. */
async function links(): Promise<Link[]> {
  const main = await drawnMain();
  return [...main.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)]
    .map(([, tag, inner]) => ({ tag, href: /href="([^"]*)"/.exec(tag)?.[1] ?? "", name: words(inner) }))
    .filter((link) => link.href.includes("/api/store/download") || link.href.startsWith("https://files.example.com/"));
}

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "kiln", "Kiln", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_kiln00000001", subscriptionId: "sub_kiln00000001", active: true, tier: "creator", period: paidPeriod() });
  const ids: string[] = [];
  for (const title of TITLES) {
    const made = await addProduct(OWNER, title, "", "29", null);
    if (!made.ok) throw new Error("no product");
    ids.push(made.product.id);
  }

  const world = async (language: LanguageCode) => {
    await setLanguage(OWNER, language);
    const store = (await storeForEmail(OWNER)) as Store;
    const read = async (at: number, more: Partial<Listing> = {}): Promise<Listing> => {
      const listing = await readListing(store, ids[at]);
      if (!listing) throw new Error("no listing");
      return { ...listing, ...more };
    };
    return { read, link: (name: string) => `https://files.example.com/${name}` };
  };
  const order = (product: Listing, more: object) =>
    answerOrder({
      state: "paid", product, option: null, file: null, link: null, amount: 2900, email: "buyer@example.com", secondsLeft: 86_400, call: null,
      bumps: [], items: null, created: Math.floor(Date.now() / 1000), upsellKey: null, plan: null, buyerKey: null, news: false, clicks: false,
      trialDays: 0, firstChargeAt: 0, endsAfter: 0, answers: [], record: { id: SESSION, metadata: {} }, membership: null, reference: SESSION,
      gift: null, group: null, preorder: false, currency: "usd", reusable: false, ...more,
    } as never);

  part("A cart with files, links and a bundle, and two products added after paying");
  for (const language of LANGUAGE_CODES) {
    const { read, link } = await world(language);
    const words = ordersWords(language);
    order(await read(0), {
      file: FILE,
      bumps: [
        { key: "bump", product: await read(1), file: null, link: link("log"), items: null },
        { key: "bump2", product: await read(2), file: FILE, link: null, items: null },
        { key: "bump3", product: await read(3), file: null, link: null, items: { items: [await read(4, { file: FILE }), await read(5, { link: link("brush") })], missing: 0 } },
      ],
    });
    answerFunnel({ ...NOTHING_TAKEN, taken: [
      { slot: "", product: await read(6, { link: link("offer") }), reference: "pi_late1", items: null },
      { slot: "2", product: await read(7, { file: FILE }), reference: "pi_late2", items: null },
    ] });
    const drawn = await links();
    const want = [
      words.downloadTitle(TITLES[0]), words.openTitle(TITLES[1]), words.downloadTitle(TITLES[2]), words.downloadTitle(TITLES[4]),
      words.openTitle(TITLES[5]), words.openTitle(TITLES[6]), words.downloadTitle(TITLES[7]),
    ];
    is(`${language}: each link names its own product`, drawn.map((l, i) => l.name.startsWith(want[i] ?? "?")), want.map(() => true));
    is(`${language}: a long name breaks onto another line, never past the card`, drawn.filter((l) => /class="btn /.test(l.tag)).map((l) => / btn-wrap[ "]/.test(l.tag)), want.map(() => true));
    is(`${language}: no two links share a name`, [new Set(drawn.map((l) => l.name)).size, new Set(drawn.map((l) => l.href)).size], [want.length, want.length]);
  }

  part("What was bought is a link");
  answerFunnel(NOTHING_TAKEN);
  {
    const { read, link } = await world("en");
    order(await read(0), { link: link("glaze") });
    is("the button keeps its words, and says the product after them", (await links()).map((l) => l.name.startsWith("Open what you bought: Glaze Book")), [true]);
  }

  part("Read before review: courses, each with a button that starts it");
  for (const language of LANGUAGE_CODES) {
    const { read } = await world(language);
    const course = { course: { lessons: 1 } } as never;
    order(await read(0, course), {
      bumps: [
        { key: "bump", product: await read(1, course), file: null, link: null, items: null },
        { key: "bump3", product: await read(3), file: null, link: null, items: { items: [await read(4, course), await read(5, course)], missing: 0 } },
      ],
    });
    is(`${language}: each button names its own course`, await starts(), [0, 1, 4, 5].map((at) => `${ordersWords(language).startCourse}: ${TITLES[at]}`));
  }

  part("What one price of a course includes besides it");
  for (const [what, given, name] of [["a link", { link: "https://files.example.com/extra" }, "Open With the workbook"], ["a file", { file: FILE }, "Download With the workbook"]] as const) {
    const { read } = await world("en");
    order(await read(0, { course: { lessons: 1 } } as never), { ...given, option: { id: "opt1", label: "With the workbook", cents: 2900 } });
    const [extra, ...rest] = await links();
    is(`${what}: named by that price, and tall enough to press`, [extra?.name.startsWith(name), /min-h-11/.test(extra?.tag ?? ""), rest.length], [true, true, 0]);
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
