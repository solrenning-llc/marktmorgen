/**
 * A file kept in the host's own store (Vercel Blob) is read back whatever its creator named it (issue #4199).
 *
 * The browser's upload puts a sold file under its creator's own name (lib/sold-file-upload.ts, safeFileName keeps "#",
 * "?", "%" and accents), and lib/pdf-stamp.ts puts each buyer's stamped copy under it too. The SDK sends a put's path
 * as a query value but reads from https://<store>.private.blob.vercel-storage.com/<path> unescaped (constructBlobUrl):
 * "#" starts a fragment and "?" a query, so the read asked for another path and answered 404; no copy was made, and
 * the buyer could not download the file at all. A signed address, for a larger file, had the same fault, and was
 * refused for a name with an accent. lib/blob.ts escapes the path. The real client, against a stand-in of the service.
 */
import { createHmac } from "node:crypto";
import * as sdk from "@vercel/blob";
import { MockAgent, setGlobalDispatcher } from "undici";
import { PDFDocument } from "pdf-lib";
import { copyKey, stampedDelivery } from "@/lib/pdf-stamp";
import { get, presignUrl } from "@/lib/blob";
import { fileUrl } from "@/lib/file-store";
import { serveFile } from "@/lib/serve-file";
import { safeFileName } from "@/lib/product-file";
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
// A signed token: plain JSON naming the store and what may be done, a dot, and a signature.
const token = (scope: object) => ({ delegationToken: `${Buffer.from(JSON.stringify({ storeId: `store_${STORE_ID}`, ...scope })).toString("base64url")}.c2lnbmF0dXJl`, clientSigningToken: "c3ludGhldGljLXNpZ25pbmctdG9rZW4", validUntil: Date.now() + 600_000 });
agent
  .get("https://vercel.com")
  .intercept({ path: (path: string) => path.startsWith("/api/blob/signed-token"), method: "POST" })
  .reply(200, (options: { body?: unknown }) => token(JSON.parse(String(options.body)) as object), { headers: { "content-type": "application/json" } })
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
  const NAME = "Workbook #2? (100%) & más.pdf";
  const original = `stores/${FOLDER}/p1/${safeFileName(NAME).replace(/\.pdf$/, "-AbC123.pdf")}`;
  kept.set(original, bytes);
  const file: ProductFile = { pathname: original, name: NAME, bytes: bytes.byteLength, contentType: "application/pdf", addedAt: "2026-11-03T12:00:00.000Z" };
  await claimHandle("creator@example.com", "stampname", "Stamp Name", "");
  await setSubscription("creator@example.com", { customerId: "cus_StampName0001", subscriptionId: "sub_StampName0001", active: true, tier: "creator", cycle: "month", period: paidPeriod() });
  const store = (await storeForEmail("creator@example.com"))!;
  const sale = { reference: "cs_test_a1B2c3D4e5F6", email: "maya@example.com", paidAt: Date.UTC(2026, 10, 3) / 1000 };
  const download = async () => {
    const answer = await stampedDelivery(file, sale, store, { take: async () => true, give: async () => {} });
    return answer.kind === "kept" ? answer.copy : null;
  };
  const readable = async (copy: ProductFile | null) => (copy ? (await get(copy.pathname, { access: "private" }))?.statusCode : undefined);

  part("The file as its creator uploaded it");
  is("(control) it is kept under its own name", original.includes("#2? (100%) & más"), true);
  const whole = async (answer: { stream?: ReadableStream<Uint8Array> | null } | null) => (answer?.stream ? Buffer.from(await new Response(answer.stream).arrayBuffer()).equals(Buffer.from(bytes)) : false);
  is("it reads back, byte by byte", await whole(await get(original, { access: "private" })), true);
  const served = await serveFile(file, { paid: true });
  is("and a buyer who downloads it gets it", [served.status, Buffer.from(await served.arrayBuffer()).equals(Buffer.from(bytes))], [200, true]);

  part("A signed address, as a larger file is sent by");
  const names = ["plain.pdf", "My workbook.pdf", "Workbook #2.pdf", "Which one?.pdf", "Which?download=0&vercel-blob-signature=x.pdf", "100%.pdf", "50%20off.pdf", "Part 1\\2.pdf", "Lições de inglês.pdf", "本 #1.pdf"];
  for (const name of names) {
    const path = `stores/${FOLDER}/p1/${name}`;
    const url = new URL((await fileUrl(path, 300, name)) ?? "https://none.example");
    is(`${name}: leads to the file, signed, to be saved`, [decodeURIComponent(url.pathname.slice(1)), url.hash, Boolean(url.searchParams.get("vercel-blob-signature")?.length), url.searchParams.get("download")], [path, "", true, "1"]);
  }
  const scope = { pathname: `stores/${FOLDER}/p1/é?.pdf`, operations: ["get"], validUntil: Date.now() + 300_000 };
  const given = token(scope);
  const odd = new URL((await presignUrl(given, { operation: "get", pathname: scope.pathname, access: "private" })).presignedUrl);
  is("the token sent is the one that was given", odd.searchParams.get("vercel-blob-delegation"), given.delegationToken);
  const plainScope = token({ pathname: "*", operations: ["get"], validUntil: scope.validUntil });
  const at = Date.now() + 200_000;
  const keys = [...new URL((await presignUrl(plainScope, { operation: "get", pathname: "a.pdf", access: "private", validUntil: at })).presignedUrl).searchParams.keys()].sort();
  is("and nothing of the name is taken for a part of the signature", [...odd.searchParams.keys()].sort().filter((key) => !keys.includes(key)), []);

  // As Blob checks an address: the signature is of the operation, the path and every other word of the signing in it.
  const checks = (address: string, operation: string) => {
    const url = new URL(address);
    const words = [...url.searchParams].filter(([key]) => key.startsWith("vercel-blob-") && !["vercel-blob-signature", "vercel-blob-delegation"].includes(key)).map(([key, value]) => `${key}=${value}`);
    const said = [`operation=${operation}`, `pathname=${decodeURIComponent(url.pathname.slice(1))}`, ...words].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))).join("\n");
    return createHmac("sha256", plainScope.clientSigningToken).update(said).digest("base64url") === url.searchParams.get("vercel-blob-signature");
  };
  const end = scope.validUntil;
  for (const [when, validUntil] of [["the token's end", undefined], ["the token's own end, asked for", end], ["a time after it", end + 60_000], ["a time before it", end - 60_000]] as [string, number | undefined][]) {
    const asked = [`vercel-blob-valid-until=${validUntil ?? end}`, `vercel-blob-valid-until=${end}`, "vercel-blob-if-match=x", "vercel-blob-signature=x", "vercel-blob-delegation=x", "cache=0"];
    for (const name of ["plain.pdf", "Workbook #2? 100% más.pdf", "a?x=1&x=2.pdf", ...asked.map((word) => `a?${word}&x=.pdf`), `a?${asked.join("&")}`]) {
      for (const useCache of [undefined, false]) {
        const { presignedUrl } = await presignUrl(plainScope, { operation: "get", pathname: `stores/${FOLDER}/p1/${name}`, access: "private", ...(validUntil === undefined ? {} : { validUntil }), ...(useCache === undefined ? {} : { useCache }) });
        const words = [...new URL(presignedUrl).searchParams.keys()].sort();
        const wanted = [...(useCache === false ? ["cache"] : []), "vercel-blob-delegation", "vercel-blob-signature", ...(validUntil !== undefined && validUntil < end ? ["vercel-blob-valid-until"] : [])];
        is(`until ${when}${useCache === false ? ", past the cache" : ""}, ${name.slice(0, 60)}: the signature holds, and nothing of the name is beside it`, [checks(presignedUrl, "get"), words], [true, wanted]);
      }
    }
  }

  const open = new URL((await presignUrl(plainScope, { operation: "get", pathname: "a?cache=5&x=.pdf", access: "public", useCache: false })).presignedUrl);
  is("a public file has no word about the cache, as the client signs it, whatever its name says", [checks(open.toString(), "get"), open.searchParams.get("cache")], [true, null]);

  part("What needs no escaping goes to the host's client as it is");
  const address = `https://${STORE_ID}.private.blob.vercel-storage.com/${original.split("/").map(encodeURIComponent).join("/")}`;
  is("a whole address is read as it was given, never escaped twice", await whole(await get(address, { access: "private" })), true);
  const every = token({ pathname: "*", operations: ["get", "head", "put"], validUntil: scope.validUntil });
  const both = async (options: Parameters<typeof presignUrl>[1]) => [(await presignUrl(every, options)).presignedUrl, (await sdk.presignUrl(every, options)).presignedUrl];
  const until = Date.now() + 100_000;
  for (const [what, options] of [
    ["a plain name", { operation: "get", pathname: "stores/a/My workbook.pdf", access: "private", validUntil: until }],
    ["a whole address", { operation: "get", pathname: address, access: "private", validUntil: until }],
    ["an upload, whose path is a value of the address", { operation: "put", pathname: "stores/a/Workbook #2.pdf", access: "private", validUntil: until }],
  ] as [string, Parameters<typeof presignUrl>[1]][]) {
    const [here, client] = await both(options).catch((error: unknown) => [String(error), "refused"]);
    is(`${what}: signed as the client signs it`, here, client);
  }
  const looked = new URL((await presignUrl(every, { operation: "head", pathname: "stores/a/Workbook #2.pdf", access: "private", validUntil: until })).presignedUrl);
  is("a look at a file is signed at its escaped address too", [decodeURIComponent(looked.pathname.slice(1)), looked.hash], ["stores/a/Workbook #2.pdf", ""]);

  part("A buyer's marked copy of it");
  const copy = await download();
  is("a copy is made, saved under the creator's own name", [copy?.name, puts], [NAME, 1]);
  is("and it reads back, as a download does", await readable(copy), 200);
  is("the same sale is handed the same copy", [(await download())?.pathname, puts], [copy?.pathname, 1]);
  await redis.pipeline([["DEL", copyKey(sale.reference, file)]]);
  is("with its record gone, the copy already there is found and not made again", [(await download())?.pathname, puts], [copy?.pathname, 1]);

  done();
}

void main();
