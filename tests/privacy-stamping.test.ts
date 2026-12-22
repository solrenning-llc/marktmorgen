/**
 * The privacy policy's paragraph on stamping (issue #5849) says which
 * downloads can carry the buyer's email, and never says a file is unstamped
 * when the code can stamp it. It said every page of the PDF a buyer downloads
 * carries it. Only two cases never carry it: a file the creator uploaded
 * larger than the stamp limit (the limit is on the uploaded file, so the
 * stamped copy may be a little larger), and a file handed over with no order,
 * as the free download route does (lib/pdf-stamp.ts stampedDelivery,
 * app/api/store/free/download/route.ts); a download from an earlier order of
 * a product now free can carry it (review of #5862, N3, N6 and N7).
 * Review of #5862 (GPT-6.1 Terra): an order a 100% discount made free goes
 * through the paid download and is stamped (A1), and an EPUB with only a
 * picture under DRM, or with a damaged picture, is stamped too (A2); both are
 * shown below on the real code, so the policy cannot promise them unstamped.
 */
import { readFileSync } from "node:fs";
import { crc32, inflateRawSync } from "node:zlib";
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, decodePDFRawStream } from "pdf-lib";
import { NextRequest } from "next/server";
import { GET } from "@/app/api/store/download/route";
import { readOrder } from "@/lib/store-checkout";
import { addProduct, claimHandle, editProduct, ensureStatsId, setProductFile, setProductStamp, setStripeAccount, setSubscription, storeFolder, storeForEmail } from "@/lib/store";
import { MAX_STAMP_BYTES } from "@/lib/product-file";
import { stampedDelivery } from "@/lib/pdf-stamp";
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
  part("The privacy policy says which downloads can carry the stamp");
  is("the paragraph is there once", [start >= 0, page.indexOf('<p id="stamping">', start + 1)], [true, -1]);
  is("the limit comes from the stamp's own constant, imported, and is on the file the creator uploaded", [paragraph.includes("a PDF or EPUB the creator uploaded at up to {readableSize(MAX_STAMP_BYTES)}"), /import \{[^}]*\bMAX_STAMP_BYTES\b[^}]*\breadableSize\b[^}]*\} from "@\/lib\/product-file";/.test(page)], [true, true]);
  is("one limit for both: an EPUB is stamped up to the same size as a PDF", MAX_EPUB_BYTES === MAX_STAMP_BYTES, true);
  is("what never carries it: a file uploaded larger than the limit and a file handed over with no order (the free route stamps nothing)", [paragraph.includes("A file uploaded larger than that never carries it, nor does a file handed over with no order, as a product the creator gives away is."), /stampedDelivery|stampedCopy|wantsStamp|pdf-stamp|epub-stamp/.test(readFileSync("app/api/store/free/download/route.ts", "utf8"))], [true, false]);
  is("it no longer promises every page of every PDF", /every page of the PDF a buyer downloads/.test(paragraph), false);

  part("An order a discount made free can carry it (review of #5862, A1)");
  is("the policy names that order, and never says every free download goes out as uploaded", [paragraph.includes("including an order a discount made free, can carry"), /every free download/i.test(paragraph)], [true, false]);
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
  const session = { id: sid, object: "checkout.session", status: "complete", payment_status: "no_payment_required", amount_total: 0, mode: "payment", created: Math.floor(Date.now() / 1000), payment_intent: null, customer_details: { email: "buyer@example.test" }, metadata: { store: handle, product: made.product.id } };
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
  const none = await stampedDelivery({ pathname, name: "book.pdf", bytes: bytes.length, contentType: "application/pdf", addedAt: "2026-11-11T00:00:00Z" }, { reference: "", email: "", paidAt: Date.now() }, shop, meter);
  is("a file handed over with no order is never stamped", none.kind, "original");

  part("A download from an order can carry it even if the product is free now (review of #5862, N3)");
  is("the policy says so, and never promises that a product given away free is never stamped", [paragraph.includes("A download from an order can carry it even if the product is free now."), /download of a product the creator gives away free, never/.test(paragraph)], [true, false]);
  const free = await editProduct(owner, made.product.id, "Book", "", "0", null);
  is("the creator gives the product away now", free.ok && free.product.priceCents === 0, true);
  const again = await GET(new NextRequest(`https://marktmorgen.com/api/store/download?handle=${handle}&session_id=${sid}`, { headers: { host: "marktmorgen.com", "x-forwarded-for": "203.0.113.8" } }));
  is("the earlier order's download still carries the buyer's line", [again.status, pdfText(await PDFDocument.load(new Uint8Array(await again.arrayBuffer()))).includes("Sold to buyer@example.test")], [200, true]);

  part("A file only partly protected or damaged can carry it (review of #5862, A2)");
  is("the policy says the code may hand such files over as uploaded, never that they always are", [paragraph.includes("Our code may also hand a file over as uploaded"), paragraph.includes("may still carry the line"), /(DRM|damaged file)[^.]*\bare handed over as uploaded/.test(paragraph)], [true, true, false]);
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
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
