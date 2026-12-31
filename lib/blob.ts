/**
 * Vercel Blob, with a limit on how long we wait (lib/fetch-timeout.ts).
 *
 * The same functions as "@vercel/blob", taking the same arguments, for every
 * server file to import instead of it. Each call is given an abort signal:
 * BLOB_TIMEOUT_MS (15 s) to an answer — for `get`, until the download
 * starts, never cutting the file short once it is flowing to the buyer —
 * and BLOB_WRITE_TIMEOUT_MS (45 s) for `put`, which writes a stamped PDF of
 * up to 50 MB. The SDK tries a failed request again by itself (up to ten
 * times); the limit covers all of its tries together, so a store that keeps
 * failing cannot hold a page for minutes. Given up, a call fails as one that
 * could not reach Blob does, and every caller already handles that: a
 * download says it could not fetch the file, a removal is logged and left.
 *
 * Signing a URL (presignUrl) is worked out here without asking Blob, so it
 * has no limit.
 *
 * A file is read from an address made of its path. The SDK (2.8.0,
 * constructBlobUrl) puts the path there as it is, so a "#", a "?" or a "%" in
 * a creator's file name asked for another file, which is not there: here
 * those are escaped, for `get` and for a signed address (issue #4199). It
 * also reads the path a signed token names one byte at a time, so a name with
 * an accent was refused as another path (asciiToken).
 *
 * Every write into a store's folder (stores/<folder>/) is tallied before it
 * is sent (lib/blob-tally.ts), because that folder is listed only once a day
 * (owner, 16 November 2026): a put by its bytes, a put token at its maximum
 * size. A write whose size is not known first (a stream, a copy, a put token
 * with no maximum, a long-lived one or one for any path) is refused.
 */
import * as sdk from "@vercel/blob";
import { BLOB_TIMEOUT_MS, BLOB_WRITE_TIMEOUT_MS, timed } from "@/lib/fetch-timeout";
import { BLOB_PUT_TOKEN_MAX_MS, talliedFolder, tallyBlobWrite } from "@/lib/blob-tally";

type Options<F extends (...args: never[]) => unknown, I extends number> = NonNullable<Parameters<F>[I]>;

/**
 * The characters of a path that would change its meaning inside an address. An address escapes the others itself, but
 * not a tab, a line break, a space at the end or a "." or ".." part: a path with one leads to another, as before.
 */
const IN_ADDRESS = /[%#?\\]/g;
const isAddress = (path: string) => /^https?:\/\//.test(path);
const inAddress = (path: string) => (isAddress(path) ? path : path.replace(IN_ADDRESS, encodeURIComponent));

export function get(pathname: string, options: Options<typeof sdk.get, 1>): ReturnType<typeof sdk.get> {
  return timed(BLOB_TIMEOUT_MS, (abortSignal) => sdk.get(inAddress(pathname), { ...options, abortSignal }));
}

export function head(pathname: string, options: Options<typeof sdk.head, 1> = {}): ReturnType<typeof sdk.head> {
  return timed(BLOB_TIMEOUT_MS, (abortSignal) => sdk.head(pathname, { ...options, abortSignal }));
}

export function del(pathnames: string | string[], options: Options<typeof sdk.del, 1> = {}): ReturnType<typeof sdk.del> {
  return timed(BLOB_TIMEOUT_MS, (abortSignal) => sdk.del(pathnames, { ...options, abortSignal }));
}

/** A copy made inside the file store (nothing passes through us), BLOB_TIMEOUT_MS to an answer. Never into a store's folder: its size is not known before it. */
export async function copy(from: string, to: string, options: Options<typeof sdk.copy, 2>): ReturnType<typeof sdk.copy> {
  if (talliedFolder(to) !== null) throw new Error("blob_tally_unknown");
  return timed(BLOB_TIMEOUT_MS, (abortSignal) => sdk.copy(from, to, { ...options, abortSignal }));
}

export function list(options: Options<typeof sdk.list, 0> = {}): ReturnType<typeof sdk.list> {
  return timed(BLOB_TIMEOUT_MS, (abortSignal) => sdk.list({ ...options, abortSignal }));
}

/** The bytes a put's body holds, or NaN when they are not known before it is sent (a stream). */
function bodyBytes(body: Parameters<typeof sdk.put>[1]): number {
  if (typeof body === "string") return Buffer.byteLength(body);
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  if (typeof Blob !== "undefined" && body instanceof Blob) return body.size;
  return Number.NaN;
}

export async function put(
  pathname: string,
  body: Parameters<typeof sdk.put>[1],
  options: Options<typeof sdk.put, 2>,
): ReturnType<typeof sdk.put> {
  if (talliedFolder(pathname) !== null) await tallyBlobWrite(pathname, bodyBytes(body));
  return timed(BLOB_WRITE_TIMEOUT_MS, (abortSignal) => sdk.put(pathname, body, { ...options, abortSignal }));
}

export async function issueSignedToken(options: Options<typeof sdk.issueSignedToken, 0>): ReturnType<typeof sdk.issueSignedToken> {
  if (options.operations?.includes("put")) {
    // A put token is tallied at its maximum size before it is made; one that could reach a store's folder with no
    // known size or for longer than the tally's window is never made.
    const { pathname, maximumSizeInBytes, validUntil } = options;
    if (typeof pathname !== "string" || !pathname || pathname.includes("*")) throw new Error("blob_tally_unknown");
    if (talliedFolder(pathname) !== null) {
      if (typeof maximumSizeInBytes !== "number" || !Number.isSafeInteger(maximumSizeInBytes) || maximumSizeInBytes <= 0 ||
          typeof validUntil !== "number" || !Number.isFinite(validUntil) || validUntil > Date.now() + BLOB_PUT_TOKEN_MAX_MS) throw new Error("blob_tally_unknown");
      await tallyBlobWrite(pathname, maximumSizeInBytes);
    }
  }
  return timed(BLOB_TIMEOUT_MS, (abortSignal) => sdk.issueSignedToken({ ...options, abortSignal }));
}

/** The first part of a signed token, plain JSON. */
const tokenSays = (token: string) => Buffer.from(token.slice(0, Math.max(token.indexOf("."), 0)), "base64url").toString("utf8");
/** The same token with every character of that part said as ASCII: the SDK reads it as if each byte were one. */
const asciiToken = (token: string): string =>
  Buffer.from(tokenSays(token).replace(/[^\0-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)).toString("base64url") + token.slice(token.indexOf("."));

export const presignUrl: typeof sdk.presignUrl = async (token, options) => {
  const { pathname, operation } = options;
  if ((operation !== "get" && operation !== "head") || isAddress(pathname) || /^[^%#?\\\x80-\uffff]*$/.test(pathname)) return sdk.presignUrl(token, options);
  // Signed for the path itself, and put at its escaped address with what the SDK added, by name: what followed a "?" in
  // the path is in the SDK's address too, under any name it likes. The SDK says until when only when that is sooner than
  // the token's own end. The token sent is the one Blob gave.
  const made = await sdk.presignUrl({ ...token, delegationToken: asciiToken(token.delegationToken) }, options);
  const signed = new URL(made.presignedUrl);
  const sooner = options.validUntil !== undefined && Math.trunc(options.validUntil) < Math.trunc((JSON.parse(tokenSays(token.delegationToken)) as { validUntil: number }).validUntil);
  const added = [...("useCache" in options && options.useCache === false && options.access === "private" ? ["cache"] : []), ...(sooner ? ["vercel-blob-valid-until"] : []), "vercel-blob-signature"];
  const url = new URL(`${signed.origin}/${inAddress(pathname)}`);
  for (const key of added) url.searchParams.set(key, signed.searchParams.get(key) ?? "");
  url.searchParams.set("vercel-blob-delegation", token.delegationToken);
  return { ...made, presignedUrl: url.toString() };
};
