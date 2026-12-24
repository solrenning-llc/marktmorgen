/**
 * The file store for tests/review-photo-limit.test.ts: the in-memory one of tests/failure-cleanup-world.ts, with
 * every put written down (each one is a paid Advanced Operation on Vercel Blob, retried by the SDK) and a switch
 * that makes the next puts fail, as a provider error would.
 */
import { del as delHere, files } from "./failure-cleanup-world";

export * from "./failure-cleanup-world";

/** `failDel`: the next deletes fail. `lost`: a put keeps the file and does not answer. */
export const blobControl = { puts: [] as string[], fail: false, failDel: false, lost: false };

export async function del(pathnames: string | string[]): Promise<void> {
  if (blobControl.failDel) throw new Error("the file store did not delete (test)");
  await delHere(pathnames);
}

export async function put(pathname: string, body: Uint8Array, options: { contentType?: string } = {}) {
  blobControl.puts.push(pathname);
  if (blobControl.fail) throw new Error("the file store did not answer (test)");
  files.set(pathname, { bytes: body, contentType: options.contentType ?? "application/octet-stream", at: Date.now() });
  if (blobControl.lost) throw new Error("the file store kept it and did not answer (test)");
  return { pathname, url: `https://blob.test/${pathname}` };
}
