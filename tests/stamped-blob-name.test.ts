/**
 * A buyer's stamped copy of a file kept in the host's own store (Vercel Blob) is kept under a plain name.
 *
 * The defect (uploads audit, 12 November 2026; issue #4199): lib/pdf-stamp.ts made the copy's path from the creator's
 * own name for the file when the original sits in Blob (only the vault's took keyName). A name with "#" or "?" (both
 * kept by safeFileName: "Workbook #2?.pdf") is written whole, because the SDK sends a put's path as a query value,
 * but read back from https://<store>.private.blob.vercel-storage.com/<path> unescaped (@vercel/blob constructBlobUrl),
 * where "#" starts a fragment and "?" a query: the read asks for another path and answers 404, and the copy's record
 * is reused for 400 days, so every download of that sale failed. The name the buyer saves it under is kept beside.
 */
import { MockAgent, setGlobalDispatcher } from "undici";
import { PDFDocument } from "pdf-lib";
import { copyKey, stampedDelivery } from "@/lib/pdf-stamp";
import { get } from "@/lib/blob";
import type { ProductFile } from "@/lib/product-file";
import { claimHandle, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const STORE_ID = "AbCdEf0123456789";
process.env.BLOB_READ_WRITE_TOKEN = `vercel_blob_rw_${STORE_ID}_aStandInSecretForTestsOnly0123456789`;
const FOLDER = "0123456789abcdef0123456789abcdef";

/** What the Blob service keeps, by the path it was given. */
const kept = new Map<string, Uint8Array>();
/** How many files it was sent. */
let puts = 0;

// The SDK's calls go through undici's own fetch: answered by a stand-in of the service that keeps a put under the path
// it was sent as a query value, and reads a get from the path of the address asked, as a web server does.
const agent = new MockAgent();
agent.disableNetConnect();
setGlobalDispatcher(agent);
agent
  .get("https://vercel.com")
  .intercept({ path: (path: string) => path.startsWith("/api/blob"), method: "PUT" })
  .reply(200, (options: { path: string; body?: unknown }) => {
    const pathname = new URL(options.path, "https://vercel.com").searchParams.get("pathname") ?? "";
    puts += 1;
    const body = options.body;
    kept.set(pathname, body instanceof Uint8Array ? new Uint8Array(body) : typeof body === "string" ? new TextEncoder().encode(body) : new Uint8Array(0));
    const at = `https://${STORE_ID}.private.blob.vercel-storage.com/${pathname}`;
    return { url: at, downloadUrl: `${at}?download=1`, pathname, contentType: "application/pdf", contentDisposition: "attachment" };
  })
  .persist();
// A head names its file by `url`, a list by `prefix`: both query values, as the put's path is.
agent
  .get("https://vercel.com")
  .intercept({ path: (path: string) => path.startsWith("/api/blob"), method: "GET" })
  .reply((options: { path: string }) => {
    const asked = new URL(options.path, "https://vercel.com").searchParams;
    const row = (pathname: string, bytes: Uint8Array) => {
      const url = `https://${STORE_ID}.private.blob.vercel-storage.com/${pathname}`;
      return { url, downloadUrl: `${url}?download=1`, pathname, size: bytes.byteLength, contentType: "application/pdf", contentDisposition: "attachment", cacheControl: "", uploadedAt: "2026-11-03T12:00:00.000Z", etag: "e" };
    };
    const named = asked.get("url");
    if (named === null) {
      const blobs = [...kept].filter(([pathname]) => pathname.startsWith(asked.get("prefix") ?? "")).map(([pathname, bytes]) => row(pathname, bytes));
      return { statusCode: 200, data: JSON.stringify({ blobs, hasMore: false }), responseOptions: { headers: { "content-type": "application/json" } } };
    }
    const found = kept.get(named);
    return found
      ? { statusCode: 200, data: JSON.stringify(row(named, found)), responseOptions: { headers: { "content-type": "application/json" } } }
      : { statusCode: 404, data: JSON.stringify({ error: { code: "not_found", message: "not found" } }), responseOptions: { headers: { "content-type": "application/json" } } };
  })
  .persist();
agent
  .get(`https://${STORE_ID.toLowerCase()}.private.blob.vercel-storage.com`)
  .intercept({ path: () => true, method: "GET" })
  .reply((options: { path: string }) => {
    const found = kept.get(decodeURIComponent(new URL(options.path, "https://x").pathname.slice(1)));
    return found ? { statusCode: 200, data: Buffer.from(found), responseOptions: { headers: { "content-type": "application/pdf", "content-length": String(found.byteLength) } } } : { statusCode: 404, data: "Not found" };
  })
  .persist();

async function main() {
  redis.clear();
  const pdf = await PDFDocument.create();
  pdf.addPage([200, 200]);
  const bytes = await pdf.save();
  const original = `stores/${FOLDER}/p1/workbook-2.pdf`;
  kept.set(original, bytes);
  const file: ProductFile = { pathname: original, name: "Workbook #2?.pdf", bytes: bytes.byteLength, contentType: "application/pdf", addedAt: "2026-11-03T12:00:00.000Z" };
  await claimHandle("creator@example.com", "stampname", "Stamp Name", "");
  await setSubscription("creator@example.com", { customerId: "cus_StampName0001", subscriptionId: "sub_StampName0001", active: true, tier: "creator", cycle: "month", period: paidPeriod() });
  const store = (await storeForEmail("creator@example.com"))!;
  const sale = { reference: "cs_test_a1B2c3D4e5F6", email: "maya@example.com", paidAt: Date.UTC(2026, 10, 3) / 1000 };
  const download = async () => {
    const answer = await stampedDelivery(file, sale, store, { take: async () => true, give: async () => {} });
    return answer.kind === "kept" ? answer.copy : null;
  };
  const readable = async (copy: ProductFile | null) => (copy ? (await get(copy.pathname, { access: "private" }))?.statusCode : undefined);

  part("A copy of a file in the host's own store");
  const copy = await download();
  is("a copy is made, saved by the buyer under the creator's own name", copy?.name, "Workbook #2?.pdf");
  is("kept under plain characters only, so its address never needs escaping", copy?.pathname.split("/").pop(), "Workbook-2.pdf");
  is("and it can be read back, as a download does", await readable(copy), 200);
  is("the same sale is handed the same copy", (await download())?.pathname, copy?.pathname);

  part("With its record gone, the copy already there is found and not made again");
  const record = copyKey(sale.reference, file);
  await redis.pipeline([["DEL", record]]);
  const written = puts;
  is("the same copy, asked about by its own path", [(await download())?.pathname, puts], [copy?.pathname, written]);

  part("A record from before, whose copy was kept under the creator's own name");
  const folder = copy!.pathname.slice(0, copy!.pathname.lastIndexOf("/"));
  for (const name of ["Workbook #2.pdf", "Workbook 2?.pdf", "Workbook 100%.pdf"]) {
    await redis.pipeline([["SET", record, JSON.stringify({ ...copy, pathname: `${folder}/${name}` }), "EX", 1000]]);
    const now = await download();
    is(`${name}: never handed over, since it cannot be read back`, [now?.pathname, await readable(now)], [copy?.pathname, 200]);
  }
  await redis.pipeline([["SET", record, JSON.stringify({ ...copy, pathname: `${folder}/My workbook.pdf` }), "EX", 1000]]);
  is("a name with a space reads back, so its copy is still the one handed over", (await download())?.pathname, `${folder}/My workbook.pdf`);

  done();
}

void main();
