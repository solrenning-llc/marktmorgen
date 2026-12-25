import { createHash } from "node:crypto";

/** The folder a file's stamped copies and its preview are kept in, beside it (lib/pdf-stamp.ts, copyFolder). */
export function copiesOf(pathname: string): string {
  return createHash("sha256").update(pathname).digest("hex").slice(0, 24);
}

const COPY = /^[^/]+\/[^/]+\/stamped\/([0-9a-f]{24})\//;

/** Which file's copy this path is, as copiesOf names it; "" when it is no copy. */
export function copyOf(pathname: string): string {
  return COPY.exec(pathname)?.[1] ?? "";
}
