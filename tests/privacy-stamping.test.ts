/**
 * The privacy policy's paragraph on stamping (issue #5849) says, in short
 * sentences, only what the code does, and never that a file has no line when
 * the code can put one in it. It said every page of the PDF a buyer downloads
 * carries the buyer's email.
 *
 * What it says now, each proved below on the real code:
 *   - a buyer's download may get the line, also when they paid nothing (a $0
 *     order), when the creator gave them the product through the API, and when
 *     the creator imported them from another platform (review of #5871, Gemini
 *     4 Neon), and also from an earlier order of a product now free (#5862 N3);
 *   - we only add it to a file uploaded at up to the stamp limit (the limit is
 *     on the uploaded file, #5862 N7), and never to a file from a store's free
 *     download page (app/api/store/free/download/route.ts stamps nothing);
 *   - we "never add" it there: we do not say the file has no line, since a
 *     creator can upload a file that already holds one (review of #5871, GPT-6.1
 *     Terra), and a file left as uploaded is exactly what the creator uploaded;
 *   - a file only partly locked or damaged may still get it (#5862 A2);
 *   - the paragraph reads at grade 9 or below (AX274, 3.1.5; lib/reading-level.ts).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { crc32, inflateRawSync } from "node:zlib";
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, decodePDFRawStream } from "pdf-lib";
import { NextRequest } from "next/server";
import { GET } from "@/app/api/store/download/route";
import { readOrder } from "@/lib/store-checkout";
import { addProduct, claimHandle, editProduct, ensureListId, ensureStatsId, setPastBuyers, setProductFile, setProductStamp, setStripeAccount, setSubscription, storeFolder, storeForEmail, storeRef } from "@/lib/store";
import { giveAccess } from "@/lib/api-write";
import { ordersLinkWithToken } from "@/lib/buyer-orders";
import { grantImported, importedReference } from "@/lib/imported-purchases";
import { plainText, readingLevel } from "@/lib/reading-level";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import PrivacyPage from "@/app/privacy/page";
import { MAX_STAMP_BYTES } from "@/lib/product-file";
import { copyFolder, copyKey, dropStamped, noRoomKey, stampedDelivery } from "@/lib/pdf-stamp";
import { store as redis } from "./redis-stub";
import { MAX_EPUB_BYTES, stampEpub } from "@/lib/epub-stamp";
import { paidPeriod } from "./billing-period-fixture";
import * as blob from "./stamped-drop-retry-world";
import { done, is, part } from "./check";

const page = readFileSync("app/privacy/page.tsx", "utf8");
const start = page.indexOf('<p id="stamping">');
const paragraph = start < 0 ? "" : page.slice(start, page.indexOf("</p>", start)).replace(/\{" "\}/g, " ").replace(/\s+/g, " ").replace(/&apos;/g, "'");

/** A tiny EPUB, stored with no compression, so one byte of a part can be flipped. */
function epub(files: [string, string][]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let at = 0;
  for (const [name, text] of files) {
    const n = Buffer.from(name);
    const d = Buffer.from(text);
    const local = Buffer.alloc(30);
    const entry = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc32(d), 14); local.writeUInt32LE(d.length, 18); local.writeUInt32LE(d.length, 22); local.writeUInt16LE(n.length, 26);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt32LE(crc32(d), 16); entry.writeUInt32LE(d.length, 20); entry.writeUInt32LE(d.length, 24); entry.writeUInt16LE(n.length, 28); entry.writeUInt32LE(at, 42);
    parts.push(local, n, d);
    central.push(entry, n);
    at += 30 + n.length + d.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, dir, end]);
}

/** The text drawn on a PDF's first page, read back through each font's ToUnicode map (the stamp uses an embedded font). */
function pdfText(doc: PDFDocument): string {
  const page = doc.getPage(0);
  const contents = page.node.Contents();
  const streams = contents instanceof PDFArray ? contents.asArray() : contents ? [contents] : [];
  const fonts = page.node.Resources()?.lookupMaybe(PDFName.of("Font"), PDFDict);
  const latin = (stream: PDFRawStream) => new TextDecoder("latin1").decode(decodePDFRawStream(stream).decode());
  const maps = new Map<string, Map<string, string>>();
  const unicode = (hex: string) => String.fromCharCode(...(hex.match(/.{4}/g) ?? []).map((h) => parseInt(h, 16)));
  for (const [name, ref] of fonts?.entries() ?? []) {
    const found = (doc.context.lookup(ref) as PDFDict).lookup(PDFName.of("ToUnicode"));
    const cmap = found instanceof PDFRawStream ? found : undefined;
    const map = new Map<string, string>();
    if (cmap) {
      const text = latin(cmap);
      for (const [, block] of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
        for (const [, src, dst] of block.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) map.set(src.toUpperCase(), unicode(dst));
      }
      for (const [, block] of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
        for (const [, lo, hi, dst] of block.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
          for (let c = parseInt(lo, 16), d = parseInt(dst, 16); c <= parseInt(hi, 16); c++, d++) map.set(c.toString(16).toUpperCase().padStart(lo.length, "0"), String.fromCharCode(d));
        }
      }
    }
    maps.set(name.asString().slice(1), map);
  }
  let out = "";
  for (const ref of streams) {
    const stream = doc.context.lookup(ref);
    if (!(stream instanceof PDFRawStream)) continue;
    let map = new Map<string, string>();
    for (const [, font, hex] of latin(stream).matchAll(/\/(\S+)\s+[\d.]+\s+Tf|<([0-9A-Fa-f]+)>\s*Tj/g)) {
      if (font) map = maps.get(font) ?? new Map();
      else out += (hex.match(/.{4}/g) ?? []).map((g) => map.get(g.toUpperCase()) ?? "?").join("");
    }
  }
  return out;
}

/** One part of an EPUB (a ZIP), read back from its central directory. */
function epubPart(bytes: Uint8Array, name: string): string {
  const b = Buffer.from(bytes);
  const end = b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  for (let at = b.readUInt32LE(end + 16); at < end; ) {
    const nameLength = b.readUInt16LE(at + 28);
    const offset = b.readUInt32LE(at + 42);
    if (b.subarray(at + 46, at + 46 + nameLength).toString() === name) {
      const start = offset + 30 + b.readUInt16LE(offset + 26) + b.readUInt16LE(offset + 28);
      const data = b.subarray(start, start + b.readUInt32LE(at + 20));
      return (b.readUInt16LE(at + 10) === 8 ? inflateRawSync(data) : data).toString();
    }
    at += 46 + nameLength + b.readUInt16LE(at + 30) + b.readUInt16LE(at + 32);
  }
  return "";
}

async function main(): Promise<void> {
  part("The privacy policy says, in short sentences, only what the code does");
  is("the paragraph is there once", [start >= 0, page.indexOf('<p id="stamping">', start + 1)], [true, -1]);
  is("a buyer's download may get the line, with their address, the date and the end of the order number, or of an internal reference when there is no order or the order came through PayPal, a pre-order, a gift or a group buy (review of #5871, N3; issue #5875)", [paragraph.includes("when someone downloads a PDF or EPUB of that product as a buyer, we may add a short line to it."), paragraph.includes("The line has their email address, the date and the end of the order number."), paragraph.includes("Some lines have the end of an internal reference instead: when there is no order, or when the order was paid with PayPal, was a pre-order, a gift or a place in a group buy."), paragraph.includes("When there is no order, it has the end of an internal reference instead.")], [true, true, true, false]);
  is("those four hand over the product the way an import does, so their download's reference is the internal one (issue #5875)", [
    /await grantImported\(store\.statsId, `paypal:\$\{paid\.order\}`/.test(readFileSync("lib/paypal-sales.ts", "utf8")),
    /await grantImported\(sid, preorderJob\(/.test(readFileSync("lib/preorders.ts", "utf8")),
    /await grantImported\(gift\.s, `gift:\$\{gift\.id\}`/.test(readFileSync("lib/gifts.ts", "utf8")),
    /await grantImported\(group\.s, groupJob\(group\.id\)/.test(readFileSync("lib/group-buy.ts", "utf8")),
  ], [true, true, true, true]);
  is("the limit comes from the stamp's own constant, imported, and is on the file the creator uploaded", [paragraph.includes("We only add the line to a file the creator uploaded at up to {readableSize(MAX_STAMP_BYTES)}."), /import \{[^}]*\bMAX_STAMP_BYTES\b[^}]*\breadableSize\b[^}]*\} from "@\/lib\/product-file";/.test(page)], [true, true]);
  is("one limit for both: an EPUB is stamped up to the same size as a PDF", MAX_EPUB_BYTES === MAX_STAMP_BYTES, true);
  is("where we never add it: a larger file and a store's free download page, which stamps nothing", [paragraph.includes("We never add it to a larger file."), paragraph.includes("We also never add it to a file someone gets from a store's free download page."), /stampedDelivery|stampedCopy|wantsStamp|pdf-stamp|epub-stamp/.test(readFileSync("app/api/store/free/download/route.ts", "utf8"))], [true, true, false]);
  is("it never says a file has no line (a creator can upload one that already holds one); a file left as uploaded is the creator's own", [/never (carries|carry) it|with no line/.test(paragraph), paragraph.includes("When we leave a file as it was uploaded, you get exactly the file the creator uploaded.")], [false, true]);
  is("it no longer promises every page of every PDF", /every page of the PDF a buyer downloads/.test(paragraph), false);
  const html = renderToStaticMarkup(createElement(PrivacyPage));
  const shown = html.slice(html.indexOf('<p id="stamping">'), html.indexOf("</p>", html.indexOf('<p id="stamping">')) + 4);
  const level = readingLevel(plainText(shown));
  is("the paragraph, as the page shows it, reads at grade 9 or below (AX274, 3.1.5)", [shown.includes("50.0 MB"), level.grade <= 9], [true, true]);

  part("A buyer who paid nothing may get it: a $0 order (review of #5862, A1)");
  is("the policy says so", paragraph.includes("This can happen even if they paid nothing, or if the creator gave them the product or brought them over from another platform."), true);
  process.env.STRIPE_SECRET_KEY = "sk_test_standin";
  const owner = "privacy-stamp@example.test";
  const handle = "privacystamp";
  const sid = "cs_test_PrivacyStampZero000000001";
  await claimHandle(owner, handle, "Privacy Stamp", "");
  await ensureStatsId(owner);
  await setStripeAccount(owner, "acct_1TestOlive00001", true);
  await setSubscription(owner, { customerId: "cus_test123", subscriptionId: "sub_test123", active: true, tier: "creator", period: paidPeriod() });
  const made = await addProduct(owner, "Book", "", "10", null);
  if (!made.ok) throw new Error(`add product: ${made.reason}`);
  const folder = await storeFolder(owner);
  const pdf = await PDFDocument.create();
  pdf.addPage([300, 400]);
  const bytes = await pdf.save();
  const pathname = `stores/${folder}/${made.product.id}/book.pdf`;
  blob.files.set(pathname, bytes);
  await setProductFile(owner, made.product.id, { pathname, name: "book.pdf", bytes: bytes.length, contentType: "application/pdf", addedAt: "2026-11-11T00:00:00Z" });
  await setProductStamp(owner, made.product.id, true);
  const session = { id: sid, object: "checkout.session", status: "complete", payment_status: "no_payment_required", amount_total: 0, currency: "usd", mode: "payment", created: Math.floor(Date.now() / 1000), payment_intent: null, customer_details: { email: "buyer@example.test" }, metadata: { store: handle, product: made.product.id } };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === "api.stripe.com" && url.pathname === `/v1/checkout/sessions/${sid}`) return new Response(JSON.stringify(session));
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  const order = await readOrder((await storeForEmail(owner))!, sid);
  is("a $10 product bought with a 100% discount is a paid order of $0", [order.state, order.state === "paid" ? order.amount : null], ["paid", 0]);
  const response = await GET(new NextRequest(`https://marktmorgen.com/api/store/download?handle=${handle}&session_id=${sid}`, { headers: { host: "marktmorgen.com", "x-forwarded-for": "203.0.113.8" } }));
  const body = new Uint8Array(await response.arrayBuffer());
  is("its download carries the buyer's line: the address and the order", [response.status, pdfText(await PDFDocument.load(bytes)).includes("buyer@example.test"), /Sold to buyer@example\.test on .* order …\S+/.test(pdfText(await PDFDocument.load(body)))], [200, false, true]);

  part("The limit is on the file the creator uploaded (review of #5862, N7)");
  const sale = { reference: sid, email: "buyer@example.test", paidAt: Date.now() };
  const meter = { take: async () => true, give: async () => {} };
  const shop = (await storeForEmail(owner))!;
  const over = await stampedDelivery({ pathname, name: "book.pdf", bytes: MAX_STAMP_BYTES + 1, contentType: "application/pdf", addedAt: "2026-11-11T00:00:00Z" }, sale, shop, meter);
  const at = await stampedDelivery({ pathname, name: "book.pdf", bytes: bytes.length, contentType: "application/pdf", addedAt: "2026-11-11T00:00:00Z" }, sale, shop, meter);
  is("a file uploaded one byte over the limit is handed over as uploaded; one under it is stamped", [over.kind, at.kind === "kept" || at.kind === "fly"], ["original", true]);

  part("An earlier order of a product now free may still get it (review of #5862, N3)");
  is("the policy never promises that a product given away free has no line", /gives away[^.]*never|free[^.]*never (carries|carry)/.test(paragraph), false);
  const free = await editProduct(owner, made.product.id, "Book", "", "0", null);
  is("the creator gives the product away now", free.ok && free.product.priceCents === 0, true);
  const again = await GET(new NextRequest(`https://marktmorgen.com/api/store/download?handle=${handle}&session_id=${sid}`, { headers: { host: "marktmorgen.com", "x-forwarded-for": "203.0.113.8" } }));
  is("the earlier order's download still carries the buyer's line", [again.status, pdfText(await PDFDocument.load(new Uint8Array(await again.arrayBuffer()))).includes("Sold to buyer@example.test")], [200, true]);

  part("A file only partly locked or damaged may still get it (review of #5862, A2)");
  is("the policy says we may leave such files as uploaded, never that we always do", [paragraph.includes("We may leave a file as it was uploaded if the line would break it."), paragraph.includes("A file with only some parts locked or damaged may still get the line."), /(DRM|signature|damaged file)[^.]*\b(are|is) (handed over|left) as uploaded/.test(paragraph)], [true, true, false]);
  const book: [string, string][] = [
    ["mimetype", "application/epub+zip"],
    ["META-INF/container.xml", '<container><rootfiles><rootfile full-path="OEBPS/book.opf"/></rootfiles></container>'],
    ["OEBPS/book.opf", '<package><metadata></metadata><manifest><item href="ch.xhtml" media-type="application/xhtml+xml"/><item href="cover.jpg" media-type="image/jpeg"/></manifest></package>'],
    ["OEBPS/ch.xhtml", "<html><body>chapter</body></html>"],
    ["OEBPS/cover.jpg", "synthetic-image"],
  ];
  const line = "Sold to buyer@example.test";
  const drm = stampEpub(epub([...book, ["META-INF/encryption.xml", '<encryption><EncryptedData><CipherData><CipherReference URI="OEBPS/cover.jpg"/></CipherData></EncryptedData></encryption>']]), line);
  const damaged = epub(book);
  damaged[damaged.indexOf(Buffer.from("synthetic-image"))] ^= 1;
  const broken = stampEpub(damaged, line);
  is("an EPUB with only its picture under DRM, and one with a damaged picture, both carry the buyer's line", [drm.ok && epubPart(drm.bytes, "OEBPS/book.opf").includes(line), broken.ok && epubPart(broken.bytes, "OEBPS/book.opf").includes(line), drm.ok && epubPart(drm.bytes, "OEBPS/ch.xhtml").includes(line)], [true, true, true]);

  part("Someone the creator gave the product to, or imported, may get it (review of #5871, Gemini 4 Neon)");
  await ensureListId(owner);
  let store = (await storeForEmail(owner))!;
  const given = await giveAccess(store, "key_test1", { email: "api-given@example.test", product: made.product.id, notify: false });
  is("the creator gives the product through the API, with no order", given.ok, true);
  await grantImported(store.statsId!, "imp_job_1", [{ email: "imported@example.test", productId: made.product.id, items: null }], Math.floor(Date.now() / 1000), store.sid);
  // A PayPal order is granted as lib/paypal-sales.ts grants it (issue #5875).
  await grantImported(store.statsId!, "paypal:5O190127TN364715T", [{ email: "paypal@example.test", productId: made.product.id, items: null }], Math.floor(Date.now() / 1000), store.sid);
  await setPastBuyers(storeRef(store));
  store = (await storeForEmail(owner))!;
  const read = async (email: string, token: string, ip: string) => {
    await ordersLinkWithToken(store, email, "https://marktmorgen.com", token);
    const ref = importedReference(store.statsId!, email, made.product.id);
    const got = await GET(new NextRequest(`https://marktmorgen.com/api/store/download?handle=${handle}&token=${token}&ref=${ref}`, { headers: { host: "marktmorgen.com", "x-forwarded-for": ip } }));
    const text = pdfText(await PDFDocument.load(new Uint8Array(await got.arrayBuffer())));
    return [got.status, text.includes(`Sold to ${email}`), ref.startsWith("imp_") && text.includes(`order …${ref.slice(-6).toUpperCase()}`)];
  };
  is("the download of someone given the product through the API carries their line, ending in the internal reference (there is no order)", await read("api-given@example.test", "a".repeat(64), "203.0.113.10"), [200, true, true]);
  is("the download of someone imported from another platform carries their line, ending in the internal reference (there is no order)", await read("imported@example.test", "c".repeat(64), "203.0.113.12"), [200, true, true]);
  is("the download of a PayPal order carries their line, ending in the internal reference, not the PayPal order number (issue #5875)", await read("paypal@example.test", "d".repeat(64), "203.0.113.14"), [200, true, true]);

  part("A copy is kept only when the store has room, and every kept copy goes with the file (issue #5866; review of #5882)");
  is("the policy says so, never that nothing is kept, and keeps the note only 'up to' its time", [
    paragraph.includes("When the store has room, we keep it privately beside the creator's file, so a later download gets the same copy."),
    paragraph.includes("A copy kept before the store filled up is still used."),
    paragraph.includes("If there is no such copy, and the store has no room or we cannot confirm a copy was saved, we make a new one for that download."),
    paragraph.includes("A copy whose saving we could not confirm may still be kept."),
    paragraph.includes("We delete every kept copy with that file."),
    paragraph.includes("We may keep a note of which copy belongs to which sale for up to about 400 days after the last time someone tried to download that sale's file."),
    /keep nothing|nothing is kept/.test(paragraph),
    // A new copy is promised only where no earlier copy can be used (review of #5882, A1, round 2).
    /(?:^|\. )(?:When|If) the store has no room[^.]*we make a new one/.test(paragraph),
  ], [true, true, true, true, true, true, false, false]);
  const fileNow = { pathname, name: "book.pdf", bytes: bytes.length, contentType: "application/pdf", addedAt: "2026-11-11T00:00:00Z" };
  const earlier = await stampedDelivery(fileNow, { reference: "cs_test_PrivacyEarlier000000000001", email: "earlier@example.test", paidAt: Date.now() }, (await storeForEmail(owner))!, meter);
  await redis.pipeline([["SET", noRoomKey(folder), "1", "EX", 3600]]);
  const tight = await stampedDelivery(fileNow, { reference: "cs_test_PrivacyNoRoom0000000001", email: "tight@example.test", paidAt: Date.now() }, (await storeForEmail(owner))!, meter);
  is("a store with no room: a new sale's copy is sent, not kept", [tight.kind, tight.kind === "fly" && pdfText(await PDFDocument.load(tight.bytes)).includes("Sold to tight@example.test")], ["fly", true]);
  const reused = await stampedDelivery(fileNow, { reference: "cs_test_PrivacyEarlier000000000001", email: "earlier@example.test", paidAt: Date.now() }, (await storeForEmail(owner))!, meter);
  is("a copy kept before the store filled up is still used (review of #5882, A1)", [earlier.kind, reused.kind, reused.kind === "kept" && earlier.kind === "kept" && reused.copy.pathname === earlier.copy.pathname], ["kept", "kept", true]);
  // Issue #5888, and its review: the note is written for 400 days when a copy is first kept. While it lives, a download
  // reads it and does not renew it. Once it has expired, the next try to download that finds the copy writes it again
  // for 400 days, before anything is handed over, so even a try whose download then fails renews it. Its time runs
  // from the last try to download, at most.
  const earlierNote = copyKey("cs_test_PrivacyEarlier000000000001", fileNow);
  const earlierSale = { reference: "cs_test_PrivacyEarlier000000000001", email: "earlier@example.test", paidAt: Date.now() };
  const ttl = async () => ((await redis.pipeline([["TTL", earlierNote]])) as number[])[0];
  const days = 24 * 60 * 60;
  const firstTtl = await ttl();
  // A live note with 100 seconds left; 10 seconds pass; a download then must leave it exactly as it was, 90 seconds
  // from its end: not renewed (100, or 400 days), not made permanent (-1), not deleted (-2) (review of #5899, N10 of
  // GPT-6.1 Terra = N1 of Gemini 4 Neon). The stand-in's clock is held still before the EXPIRE and only then moved on,
  // so time the test itself takes between the two never counts (review of #5899, N21).
  redis.advance(0);
  await redis.pipeline([["EXPIRE", earlierNote, 100]]);
  redis.advance(10_000);
  const whileLive = await stampedDelivery(fileNow, earlierSale, (await storeForEmail(owner))!, meter);
  const liveTtl = await ttl();
  redis.now = () => Date.now();
  await redis.pipeline([["DEL", earlierNote]]);
  // stampedDelivery alone, with nothing then handed over: a try to download whose download never reaches the buyer.
  const afterExpiry = await stampedDelivery(fileNow, earlierSale, (await storeForEmail(owner))!, meter);
  const againTtl = await ttl();
  is("the note lasts about 400 days; a download while it lives does not renew it; a try after it expired, even one never handed over, writes it again for about 400 more (issue #5888; review of #5899, A1 and A2)", [firstTtl > 399 * days && firstTtl <= 400 * days, whileLive.kind, liveTtl <= 100, afterExpiry.kind, againTtl > 399 * days && againTtl <= 400 * days], [true, "kept", true, "kept", true]);
  is("the live note keeps its own end: 90 seconds left, as before the download (review of #5899, N10 = N1)", liveTtl, 90);
  await redis.pipeline([["DEL", noRoomKey(folder)]]);
  const lostSale = "cs_test_PrivacyLost00000000000001";
  const lostKey = `${copyFolder(fileNow)}${createHash("sha256").update(`${lostSale}|${fileNow.addedAt}`).digest("hex").slice(0, 24)}/book.pdf`;
  const before = new Set([...blob.files.keys()].filter((key) => key.includes("/stamped/")));
  const set = blob.files.set.bind(blob.files);
  blob.files.set = (key: string, value: Uint8Array) => {
    set(key, value);
    if (key.includes("/stamped/")) throw new Error("the answer was lost after the write (timeout)");
    return blob.files;
  };
  const lost = await stampedDelivery(fileNow, { reference: lostSale, email: "lost@example.test", paidAt: Date.now() }, (await storeForEmail(owner))!, meter);
  blob.files.set = set;
  const added = [...blob.files.keys()].filter((key) => key.includes("/stamped/") && !before.has(key));
  is("a write whose answer was lost: the copy is sent, and exactly that sale's copy is still kept (review of #5882, A2; N12/N1)", [lost.kind, before.has(lostKey), added], ["fly", false, [lostKey]]);
  await dropStamped(fileNow);
  is("every kept copy, the lost write's too, goes with the file (review of #5882, N12/N1)", [blob.files.has(lostKey), [...blob.files.keys()].filter((key) => key.includes("/stamped/")).length], [false, 0]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
