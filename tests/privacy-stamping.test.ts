/**
 * The privacy policy's paragraph on stamping (issue #5849) says which
 * downloads carry the buyer's email: a PDF or EPUB up to the stamp limit,
 * bought, not locked, signed or damaged. It said every page of the PDF a buyer
 * downloads; a bigger file, a locked or damaged one and every free download
 * are handed over as uploaded (lib/pdf-stamp.ts, lib/epub-stamp.ts,
 * app/api/store/free/download/route.ts).
 */
import { readFileSync } from "node:fs";
import { MAX_STAMP_BYTES } from "@/lib/product-file";
import { MAX_EPUB_BYTES } from "@/lib/epub-stamp";
import { done, is, part } from "./check";

const page = readFileSync("app/privacy/page.tsx", "utf8");
const start = page.indexOf('<p id="stamping">');
const paragraph = start < 0 ? "" : page.slice(start, page.indexOf("</p>", start)).replace(/\{" "\}/g, " ").replace(/\s+/g, " ");

part("The privacy policy says which downloads are stamped");
is("the paragraph is there once", [start >= 0, page.indexOf('<p id="stamping">', start + 1)], [true, -1]);
is("the limit comes from the stamp's own constant, imported", [paragraph.includes("each page of a PDF up to {readableSize(MAX_STAMP_BYTES)}"), /import \{[^}]*\bMAX_STAMP_BYTES\b[^}]*\breadableSize\b[^}]*\} from "@\/lib\/product-file";/.test(page)], [true, true]);
is("one limit for both: an EPUB is stamped up to the same size as a PDF", [MAX_EPUB_BYTES === MAX_STAMP_BYTES, paragraph.includes("an EPUB up to the same size")], [true, true]);
is("only a download after paying, and every free download goes out as uploaded", [paragraph.includes("downloads after paying"), paragraph.includes("every free download are handed over as uploaded")], [true, true]);
is("a larger file, a locked PDF, an EPUB under DRM or signed, and a damaged file go out as uploaded", ["A larger file", "a PDF locked with a password", "an EPUB under DRM or with a digital signature", "a damaged file"].map((w) => paragraph.includes(w)), [true, true, true, true]);
is("it no longer promises every page of every PDF", /every page of the PDF a buyer downloads/.test(paragraph), false);
done();
