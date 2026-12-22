/**
 * Six places that say which files stamping hands over as uploaded named the size limit and a password-locked PDF,
 * but not a damaged PDF, which the stamper also hands over as uploaded when it cannot read it (lib/pdf-stamp.ts,
 * problem "unreadable"). Issue #5880, found in the review of #5876; replaces #5881.
 *
 * Each place now says, with "can", that a damaged file may go out as uploaded: never that it always does (a PDF
 * damaged only in part may still be stamped, lesson of #5862 A2), and never that the studio always says so.
 *
 * No guessing at meaning (review of #5881, C2): each place must be exactly its approved text, below, and no other
 * text on those pages may speak of a damaged file. Any change to these words fails here and goes back to review.
 */
import { readFileSync } from "node:fs";
import { CREATOR_PAGES, FEATURE_PAGES } from "@/lib/feature-pages";
import { HELP_SECTIONS } from "@/lib/help-content";
import { MAX_STAMP_BYTES, readableSize } from "@/lib/product-file";
import { done, is, part } from "./check";

const size = readableSize(MAX_STAMP_BYTES);

/** The approved words, one per place. */
const APPROVED = {
  "the delivery page's card": `Switch on stamping and every page of a PDF up to ${size} that a buyer downloads from their purchases carries their email, a date and a short reference. A bigger one, or one locked with a password, goes out as you uploaded it, and so can a damaged one. So does a copy from a free download page.`,
  "the delivery page's question": `The download is tied to their order and to a short window, and the file is fetched through a link that expires in minutes. A leaked link does not become a free copy for everyone. With stamping on, a PDF up to ${size} that is not locked with a password also carries the buyer's email on every page; a damaged one can go out as uploaded.`,
  "the creators' card": `The buyer's email on every page of a guide or a color book up to ${size}, so anyone thinking of sharing it thinks twice. A bigger or password-locked PDF goes out as uploaded, and so can a damaged one.`,
  "the help answer": "Yes. Switch on stamping for a product, and each page of a PDF up to 50 MB that a buyer downloads from their purchases carries one line along the bottom with their email, a date and the end of their order number, or of an internal reference when the product reached them another way. It discourages sharing; it does not stop it, and it is not copy protection. A bigger one, or one locked with a password, is handed over as uploaded, and a damaged one can be too. An EPUB up to 50 MB gets the same line hidden inside the book's files, where reading apps do not show it; one with a digital signature is handed over as uploaded, and one with digital rights management (DRM, a lock that limits which apps can open the book) or one that cannot be read can be too. A free download page adds no line: it hands over the file as you uploaded it. Say on the product that the buyer's email is in the file.",
  "the mission page's list": "`PDF stamping: the buyer's email, a date and a short reference on every page of a PDF up to ${readableSize(MAX_STAMP_BYTES)} that a buyer downloads from their purchases; a bigger or password-locked one goes out as uploaded, and so can a damaged one, and a free download page adds no line`",
  "the studio's note under the box": "{readableSize(MAX_STAMP_BYTES)}; a bigger one, or one locked with a password, is handed over as you uploaded it, and a damaged one can be too.",
};

/** The studio's notes about one file that could not be stamped: said only after it happened, to that file. */
const STUDIO_AFTER_THE_FACT = [
  `" could not be stamped — it is damaged, holds more inside than can be marked, or is built in a way the mark does not read — so buyers get it unstamped."`,
  `" could not be stamped — it is locked with a password or damaged — so buyers get it unstamped. Save it again without a password to stamp it."`,
];

const strings = (v: unknown): string[] => (typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(strings) : v && typeof v === "object" ? Object.values(v).flatMap(strings) : []);
const objects = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.flatMap(objects) : v && typeof v === "object" ? [v as Record<string, unknown>, ...Object.values(v).flatMap(objects)] : []);
const holding = (pages: readonly unknown[], test: (o: Record<string, unknown>) => boolean) => pages.filter((page) => objects(page).some(test));
const textOf = (pages: readonly unknown[], key: string, value: string, field: string) => objects(pages).filter((o) => o[key] === value).map((o) => (Array.isArray(o[field]) ? (o[field] as string[]).join(" ") : String(o[field])));

const delivery = holding(FEATURE_PAGES, (o) => o.title === "The buyer's email on their PDF");
const creators = holding(CREATOR_PAGES, (o) => o.title === "Stamped PDFs");
const mission = readFileSync("app/mission/page.tsx", "utf8");
const toggle = readFileSync("components/pdf-stamp-toggle.tsx", "utf8").replace(/\s+/g, " ");
const lines = (source: string) => source.split("\n").map((line) => line.trim());

const found: Record<keyof typeof APPROVED, string[]> = {
  "the delivery page's card": textOf(delivery, "title", "The buyer's email on their PDF", "body"),
  "the delivery page's question": textOf(delivery, "q", "Can a buyer pass the download around?", "a"),
  "the creators' card": textOf(creators, "title", "Stamped PDFs", "body"),
  "the help answer": textOf(HELP_SECTIONS, "q", "Can I put the buyer's email on a PDF?", "a"),
  "the mission page's list": lines(mission).filter((line) => line.startsWith("`PDF stamping:")).map((line) => line.replace(/,$/, "")),
  "the studio's note under the box": toggle.match(/\{readableSize\(MAX_STAMP_BYTES\)\}; a bigger one[^.]*\./g) ?? [],
};

part("Each place is exactly its approved words (issue #5880; review of #5881)");
is("one delivery page and one creators' page hold the cards", [delivery.length, creators.length], [1, 1]);
for (const [place, words] of Object.entries(APPROVED) as [keyof typeof APPROVED, string][]) {
  is(`${place}: found once, word for word`, found[place], [words]);
}

part("No other words on those pages speak of a damaged file");
const damaged = /damag/i;
is("the delivery page", strings(delivery).filter((t) => damaged.test(t)), [APPROVED["the delivery page's card"], APPROVED["the delivery page's question"]]);
is("the creators' page", strings(creators).filter((t) => damaged.test(t)), [APPROVED["the creators' card"]]);
is("the help pages", strings(HELP_SECTIONS).filter((t) => damaged.test(t)), [APPROVED["the help answer"]]);
is("the mission page: one mention, inside its list", [mission.match(/damag/gi)?.length, lines(mission).filter((t) => damaged.test(t)).map((line) => line.replace(/,$/, ""))], [1, [APPROVED["the mission page's list"]]]);
is("the studio's box: three mentions, each inside the note under it or a note about one file that could not be stamped", [toggle.match(/damag/gi)?.length, toggle.includes(APPROVED["the studio's note under the box"]), ...STUDIO_AFTER_THE_FACT.map((note) => toggle.includes(note))], [3, true, true, true]);
done();
