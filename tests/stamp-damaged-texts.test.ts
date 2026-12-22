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
  ["the mission page's list", flat(readFileSync("app/mission/page.tsx", "utf8")).match(/`PDF stamping:[^`]*`/g) ?? []],
  ["the studio's note under the box", flat(readFileSync("components/pdf-stamp-toggle.tsx", "utf8")).match(/PDFs up to [^.]*\./g) ?? []],
];

/**
 * Names the damaged case only in one of the exact forms the code makes true: such a file can go out (or be handed
 * over) as uploaded. Nothing looser: "a damaged one can" alone, "can always be stamped" or "is never stamped" do not
 * pass (review of #5881, A2 and A3).
 */
const namesDamaged = (t: string) =>
  /goes out as (you )?uploaded( it)?, and so can a damaged one\b/.test(t) ||
  /\ba damaged one can go out as uploaded\b/.test(t) ||
  /is handed over as (you )?uploaded( it)?, and a damaged one can be too\b/.test(t);

part("The check takes only the true forms");
is("controls that must pass", ["A bigger one goes out as you uploaded it, and so can a damaged one.", "a damaged one can go out as uploaded.", "is handed over as uploaded, and a damaged one can be too."].map(namesDamaged), [true, true, true]);
is("controls that must fail", ["A bigger one goes out as uploaded. A damaged one can always be stamped.", "a damaged one is never stamped.", "a damaged one can be stamped.", "and a damaged one can."].map(namesDamaged), [false, false, false, false]);

part("Each place names a damaged PDF among the files that can go out as uploaded (issue #5880)");
for (const [name, found] of places) {
  is(`${name}: found exactly once, and names the damaged case in a true form`, [found.length, found.every(namesDamaged)], [1, true]);
}

part("None promises that a damaged file always goes out unstamped, or that the studio always says so");
const all = places.flatMap(([, found]) => found).join(" ");
is("no 'damaged … goes out / is handed over as uploaded' without 'can'", /damaged (file|one|PDF)[^.;]*\b(goes out|is handed over) as (you )?uploaded/.test(all), false);
/**
 * A sentence about a damaged file that promises the studio's note with no condition (review of #5881, A1 and N2): any
 * tense of tell, warn, notify or let you know after "studio", unless a "when", "if", "once" or "whenever" follows it.
 */
const promisesNote = (text: string) =>
  text.split(/(?<=\.)\s+/).some((sentence) => {
    if (!/damaged/.test(sentence)) return false;
    const after = sentence.match(/\bstudio\b(.*)$/i)?.[1];
    return after !== undefined && /\b(tells?|told|telling|will tell|warns?|warned|will warn|notif(?:y|ies|ied)|will notify|lets? you know|will let you know)\b/i.test(after) && !/\b(when|if|once|whenever)\b/i.test(after);
  });
is("controls: an unconditional promise of the studio's note fails, in any tense", ["A bigger one is handed over as uploaded, and a damaged one can be too; your studio tells you.", "and a damaged one can be too; your studio will tell you.", "and a damaged one can be too, and the studio warns you.", "and a damaged one can be too; your studio lets you know."].map(promisesNote), [true, true, true, true]);
is("controls: a note with its condition, or none at all, passes", ["and a damaged one can be too; your studio tells you when a note is available.", "and a damaged one can be too.", "Your studio tells you when a file is too big."].map(promisesNote), [false, false, false]);
is("no place promises the studio's note for a damaged file without its condition", places.flatMap(([, found]) => found).filter(promisesNote), []);
done();
