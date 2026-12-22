/**
 * Six places that say which files stamping hands over as uploaded named the
 * size limit and a password-locked PDF, but not a damaged PDF, which the
 * stamper also hands over as uploaded when it cannot read it (lib/pdf-stamp.ts,
 * problem "unreadable"). Issue #5880, found in the review of #5876. Each now
 * names the damaged case with "can", never as a promise that a damaged file
 * always goes out unstamped: a PDF damaged only in part may still be stamped
 * (lesson of #5862 A2).
 */
import { readFileSync } from "node:fs";
import { CREATOR_PAGES, FEATURE_PAGES } from "@/lib/feature-pages";
import { HELP_SECTIONS } from "@/lib/help-content";
import { done, is, part } from "./check";

const flat = (s: string) => s.replace(/\{" "\}/g, " ").replace(/\s+/g, " ").replace(/&apos;/g, "'");
const objects: Record<string, unknown>[] = [];
const walk = (v: unknown): void => {
  if (Array.isArray(v)) v.forEach(walk);
  else if (v && typeof v === "object") {
    objects.push(v as Record<string, unknown>);
    Object.values(v).forEach(walk);
  }
};
walk([FEATURE_PAGES, CREATOR_PAGES, HELP_SECTIONS]);
const textOf = (key: string, value: string, field: string) => objects.filter((o) => o[key] === value).map((o) => (Array.isArray(o[field]) ? (o[field] as string[]).join(" ") : String(o[field])));

const places: [string, string[]][] = [
  ["the delivery page's card", textOf("title", "The buyer's email on their PDF", "body")],
  ["the delivery page's question", textOf("q", "Can a buyer pass the download around?", "a")],
  ["the creators' card", textOf("title", "Stamped PDFs", "body")],
  ["the help answer", textOf("q", "Can I put the buyer's email on a PDF?", "a")],
  ["the mission page's list", [flat(readFileSync("app/mission/page.tsx", "utf8")).match(/`PDF stamping:[^`]*`/)?.[0] ?? ""]],
  ["the studio's note under the box", [flat(readFileSync("components/pdf-stamp-toggle.tsx", "utf8")).match(/PDFs up to [^.]*\./)?.[0] ?? ""]],
];

part("Each place names a damaged PDF among the files that can go out as uploaded (issue #5880)");
for (const [name, found] of places) {
  is(`${name}: found once, and names the damaged case with "can"`, [found.length, found.every((t) => /\bcan( go out| be)?[^.]*damaged|damaged one can|so can a damaged one/.test(t))], [1, true]);
}

part("None promises that a damaged file always goes out unstamped");
const all = places.flatMap(([, found]) => found).join(" ");
is("no 'damaged … goes out / is handed over as uploaded' without 'can'", /damaged (file|one|PDF)[^.;]*\b(goes out|is handed over) as (you )?uploaded/.test(all), false);
done();
