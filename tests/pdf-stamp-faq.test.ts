/**
 * The questions someone starting out asks about PDF stamping (534 [FQ1],
 * unit 14, lib/pdf-stamp-faq.ts; added 2 November 2026). Checked: the box's
 * own words, read from its file, and that it shows only once the product has
 * a PDF or an EPUB, or while stamping is on, so it can be switched off after the
 * last such file is removed; the largest PDF or EPUB stamped; the upload policy beside it; the trial
 * question answered no while a PDF or an EPUB cannot be uploaded before a plan is paid; what stamping is
 * and is not, as the box and the page's note say; first in the page's own
 * Questions block, no question asked twice.
 */
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import type { Product } from "@/lib/store";
import { PdfStampToggle } from "@/components/pdf-stamp-toggle";
import { STAMP_WORDS, stampBeginnerQuestions } from "@/lib/pdf-stamp-faq";
import { tryBeforePaying, uploadsWait } from "@/lib/beginner-faq";
import { MAX_STAMP_BYTES, readableSize } from "@/lib/product-file";
import { AUTOMATIC_UPLOAD_CAPS } from "@/lib/upload-budget-policy";
import { TRIAL_DAYS } from "@/lib/plan";
import { findPage } from "@/lib/site-pages";
import { CREATOR_PAGES, FEATURE_PAGES } from "@/lib/feature-pages";
import { HELP_SECTIONS } from "@/lib/help-content";
import { HELP_TERMS } from "@/lib/help-glossary";
import { mount, texts } from "./client-hooks";
import { done, is, part } from "./check";

const read = (file: string) => readFileSync(file, "utf8");
const flat = (s: string) => s.replace(/\s+/g, " ");
const answer = (list: { q: string; a: string }[], q: string) => list.find((x) => x.q === q)?.a ?? "";

part("The studio's own words");
const box = flat(read("components/pdf-stamp-toggle.tsx")).replace(/&apos;/g, "'");
is("the box's own labels: for a product with a PDF, and for one with only an EPUB", [box.includes(STAMP_WORDS.box), box.includes(STAMP_WORDS.epubBox)], [true, true]);
is("the box shows only once the product has a PDF, or an EPUB (630 [HN6] item 30)", /if \(pdfs\.length === 0 && epubs\.length === 0 && !on\) return null;/.test(box), true);
is("the stamp line holds the email, the order's date, the order and personal use; the paid download stamps it, the free one does not", [read("lib/buyer-words/stamp.ts").includes("en: (email, day, order) => `Sold to ${email} on ${day} · order …${order} · for personal use`,") && read("lib/pdf-stamp-line.ts").includes("return stampWords(code)(email, day, order);"), read("app/api/store/download/route.ts").includes("import { stampedDelivery, wantsStamp }"), /stampedDelivery|stampedCopy|wantsStamp/.test(read("app/api/store/free/download/route.ts"))], [true, true, false]);
is("the box covers PDFs on price options too", box.includes("const files = [product.file, ...product.options.map((o) => o.file)]"), true);
is("no upload before a paid plan, setup or trial", [AUTOMATIC_UPLOAD_CAPS.setup.opens, AUTOMATIC_UPLOAD_CAPS.trial.opens], [0, 0]);
const page = JSON.stringify(findPage("platform", "pdf-stamping"));
// The box as the studio draws it, for a product with a PDF and for one with only an EPUB (review of #5876, N4): the
// words the answer cites are the rendered label, not only a constant beside it.
const fileOf = (name: string, contentType: string) => ({ pathname: `stores/f/p/${name}`, name, bytes: 10, contentType, addedAt: "2026-11-11T00:00:00Z" });
const labelOf = (file: ReturnType<typeof fileOf>) => {
  const html = renderToStaticMarkup(createElement(PdfStampToggle, { product: { id: "p1", file, options: [], stamp: false } as unknown as Product }));
  // The words are the text run right before </label>, after the box's <input/>: read as they are, with no tag stripping.
  return (html.match(/<label\b[^>]*>(?:<input\b[^>]*\/>)?([^<>]+)<\/label>/)?.[1] ?? "").replace(/&#x27;/g, "'").trim();
};
const pdfLabel = labelOf(fileOf("book.pdf", "application/pdf"));
const epubLabel = labelOf(fileOf("book.epub", "application/epub+zip"));
is("the page's note: it discourages sharing, it does not stop it", page.includes("It does not stop anyone from sharing the file, and someone determined can remove the line."), true);

part("The answers");
const now = stampBeginnerQuestions(false);
const later = stampBeginnerQuestions(true, TRIAL_DAYS);
is("four questions", now.map((x) => x.q), ["What is PDF stamping here?", "How do I switch on PDF stamping?", "Can I try PDF stamping before paying?", "Does stamping stop people sharing?"]);
is("switch it on: the box's words, when it shows, the upload wait from the policy, the largest file, the files the line cannot go into and free downloads", [answer(now, "How do I switch on PDF stamping?").includes(`check “${STAMP_WORDS.box}”, or “${STAMP_WORDS.epubBox}” on a product with only an EPUB.`), answer(now, "How do I switch on PDF stamping?").includes(`The box shows once the product has a PDF or an EPUB${AUTOMATIC_UPLOAD_CAPS.setup.opens === 0 && AUTOMATIC_UPLOAD_CAPS.trial.opens === 0 ? ", and a file can be uploaded once a paid plan starts" : ""}.`), answer(now, "How do I switch on PDF stamping?").includes(`PDFs and EPUBs up to ${readableSize(MAX_STAMP_BYTES)} are stamped`), answer(now, "How do I switch on PDF stamping?").includes("a PDF locked with a password, an EPUB with a digital signature or under digital rights management (DRM, a lock that limits which apps can open the book), or a file that is damaged or cannot be read"), answer(now, "How do I switch on PDF stamping?").includes("A free download is handed over as you uploaded it.")], [true, true, true, true, true]);
const apart = " Stamping itself works only on a PDF or an EPUB uploaded to the product.";
const waits = AUTOMATIC_UPLOAD_CAPS.setup.opens === 0 && AUTOMATIC_UPLOAD_CAPS.trial.opens === 0;
const notYet = "Not before a plan is paid: stamping works only on a PDF or an EPUB uploaded to the product, and a file can be uploaded once a paid plan starts.";
is("try before paying: no while a PDF or an EPUB cannot be uploaded before a plan is paid, else the shared answer said of a product with stamping said apart", [answer(now, "Can I try PDF stamping before paying?"), answer(later, "Can I try PDF stamping before paying?")], waits ? [`${notYet} Paid plans are not on sale yet.`, notYet] : [tryBeforePaying("A product", "a product", false) + apart, tryBeforePaying("A product", "a product", true, TRIAL_DAYS) + apart]);
is("sharing: said plainly that it does not stop it, in the page's own note", [answer(now, "Does stamping stop people sharing?").startsWith("No."), page.includes(answer(now, "Does stamping stop people sharing?").slice(answer(now, "Does stamping stop people sharing?").indexOf("It does not stop")))], [true, true]);
is("no answer promises stamping before a PDF or an EPUB can be uploaded", [waits ? answer(now, "Can I try PDF stamping before paying?").startsWith("Not before") : answer(now, "Can I try PDF stamping before paying?").includes(uploadsWait("setup")), /stamp(ing)? (can|will) be (set up|switched on|tried)/i.test([...now, ...later].map((x) => x.a).join(" "))], [true, false]);
is("the answer cites the label the box shows for a product with a PDF, and the one it shows for a product with only an EPUB", [pdfLabel.length > 0, epubLabel.length > 0, pdfLabel !== epubLabel, answer(now, "How do I switch on PDF stamping?").includes(`“${pdfLabel}”`), answer(now, "How do I switch on PDF stamping?").includes(`“${epubLabel}” on a product with only an EPUB`)], [true, true, true, true, true]);
is("one space between sentences, never two", /\s{2}/.test([...now, ...later].map((x) => x.a).join(" ")), false);
const all = [...now, ...later].map((x) => x.a).join(" ");
is("no number of copies or sales, no percent, no result promised", /\b\d+\s+(copies|sales|buyers|creators)|\d+%|guarantee|proven|results?\b/i.test(all), false);

part("On the PDF stamping page");
const faq = (findPage("platform", "pdf-stamping")?.blocks ?? []).find((b) => (b as { kind?: string }).kind === "faq") as { title: string; items: { q: string; a: string }[] } | undefined;
is("first in the page's own Questions block", faq?.items.slice(0, 4).map((x) => x.q), now.map((x) => x.q));
is("no question asked twice", new Set(faq?.items.map((x) => x.q)).size, faq?.items.length);
// Issue #5855: the answers the page shows, not only its questions, are the ones checked above.
const shown = stampBeginnerQuestions();
is("the page shows each answer as written", faq?.items.slice(0, 4).map((x) => x.a), shown.map((x) => x.a));
for (const q of ["What is PDF stamping here?", "How do I switch on PDF stamping?"]) {
  const a = faq?.items.find((x) => x.q === q)?.a ?? "";
  is(`the page's answer to "${q}" names the ${readableSize(MAX_STAMP_BYTES)} limit and the password case`, [a.includes(readableSize(MAX_STAMP_BYTES)), /password/i.test(a)], [true, true]);
}

part("No promise of every page without its limit (issue #5807)");
// The card, the question on the delivery page, the menu and the creators' card each said every page of the PDF
// is stamped; a PDF over the stamp limit, or locked with a password, goes out as uploaded.
// Each changed line is found by its own place, not by its words (review of #5839: a filter on "PDF" let the creators'
// card, whose body never says "PDF", go back unnoticed), and each must name both the limit and the password case.
const size = readableSize(MAX_STAMP_BYTES);
const objects: Record<string, unknown>[] = [];
const walk = (v: unknown): void => { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === "object") { objects.push(v as Record<string, unknown>); Object.values(v).forEach(walk); } };
walk([FEATURE_PAGES, CREATOR_PAGES]);
const textOf = (key: string, value: string, field: string) => objects.filter((o) => o[key] === value).map((o) => String(o[field]));
const changed = [
  ["the delivery page's card", textOf("title", "The buyer's email on their PDF", "body")],
  ["the delivery page's question", textOf("q", "Can a buyer pass the download around?", "a")],
  ["the creators' card", textOf("title", "Stamped PDFs", "body")],
] as const;
for (const [name, found] of changed) is(`${name}: found once, with the ${size} limit and the password case`, [found.length, found.every((t) => t.includes(size) && /password/i.test(t))], [1, true]);
is("the menu entry says which PDFs are stamped", JSON.stringify(findPage("platform", "pdf-stamping")).includes(`The buyer's email on their PDF, up to ${size}.`), true);
// Issue #5848: the page's introduction promised each page of the PDF, with no limit.
const intro = String(findPage("platform", "pdf-stamping")?.intro ?? "");
is("the PDF stamping page's introduction: the limit and the password case", [intro.includes(`a PDF up to ${size}`), /password/i.test(intro), /each page of the PDF a buyer downloads/.test(intro)], [true, true, false]);
// Issue #5850: the designers' page said stamping works on PDFs only; EPUBs are stamped too (lib/epub-stamp.ts).
const designers = (CREATOR_PAGES.find((p) => p.slug === "designers")?.blocks ?? []).find((b) => (b as { kind?: string }).kind === "limits") as { items: string[] } | undefined;
const stampLimit = designers?.items.filter((t) => /^Stamping works on/.test(t)) ?? [];
is("the designers' page names PDFs and EPUBs as what is stamped", [stampLimit.length, stampLimit.every((t) => t.includes("PDFs and EPUBs"))], [1, true]);
// Issue #5864: a small PDF that cannot be read goes out unstamped, so the introduction and the first answer say so.
const firstAnswer = answer(now, "What is PDF stamping here?");
// Issue #5887: they said a paid PDF, or after paying, but a $0 order, someone given the product through the API and an
// imported buyer get the line too (tests/privacy-stamping.test.ts); and "not locked with a password or damaged" read as
// if no damaged PDF gets it, while one damaged only in part may (#5862 A2). Pinned word for word (lesson of #5881).
is("the introduction, word for word (issue #5887)", intro, `Switch it on for an ebook or a workbook, and each page of a PDF up to ${size} that a buyer downloads from their purchases carries their email, a date and a short reference along the bottom. One locked with a password goes out as uploaded, and so can a damaged one. A free download page adds no line: it hands over the file as you uploaded it.`);
is("the first answer, word for word (issue #5887)", firstAnswer, `When it is on, each page of a PDF up to ${size} that a buyer downloads from their purchases carries one small line along the bottom with their email, a date and the end of their order number, or of an internal reference when the product reached them another way, for personal use, so a copy that turns up somewhere else says whose it was. One locked with a password goes out as uploaded, and so can a damaged one.`);
// Issue #5913 and the review of #5915: the help center's answer is held to the same rules as the other stamping texts.
const helpAnswer = HELP_SECTIONS.flatMap((s) => s.items).filter((x) => x.q === "Can I put the buyer's email on a PDF?").flatMap((x) => x.a).join(" ");
is("the help center's stamping answer is found once (issue #5913)", HELP_SECTIONS.flatMap((s) => s.items).filter((x) => x.q === "Can I put the buyer's email on a PDF?").length, 1);
const stampingTexts = [read("lib/feature-pages.ts"), read("lib/pdf-stamp-faq.ts"), read("app/mission/page.tsx"), helpAnswer].join(" ");
is("no stamping text says a paid PDF, only a paid one, or a buyer who downloads after paying (issue #5887; review of #5905, A1)", [/paid PDF/.test(stampingTexts), /only a paid/.test(stampingTexts), /downloads after paying/.test(stampingTexts)], [false, false, false]);
// Review of #5905, round 2: a free download page adds no line, but a PDF the creator uploaded already stamped keeps
// its own (N2); and a download from the purchases gets the line only with stamping on and only where it can go in, not
// on a PDF over the limit or a ZIP (N3).
is("no stamping text says a free copy is never stamped, or that every download from the purchases is (review of #5905, N2 and N3)", [/never stamped|never stamps/.test(stampingTexts), /download from the buyer's purchases is stamped/.test(stampingTexts)], [false, false]);
// Review of #5905: the line is on a download from the buyer's purchases (app/api/store/download), never on a copy from
// a free download page (app/api/store/free/download stamps nothing), and the reference is the order's, or an internal
// one for a product that reached them another way (lib/pdf-stamp-line.ts; tests/privacy-stamping.test.ts shows both).
is("the stamping page's limit on free downloads, word for word (review of #5905, A1)", (((findPage("platform", "pdf-stamping")?.blocks ?? []).find((b) => (b as { kind?: string }).kind === "limits") as { items: string[] } | undefined)?.items ?? []).filter((t) => /free download/i.test(t)), ["A copy from a free download page is handed over as you uploaded it. With stamping on, a file from the buyer's purchases gets the line wherever it can go in, even when the order cost nothing or you gave them the product."]);
is("the free download route stamps nothing, and the purchases route stamps (review of #5905, A1)", [/stampedDelivery|stampedCopy|wantsStamp/.test(read("app/api/store/free/download/route.ts")), read("app/api/store/download/route.ts").includes("stampedDelivery(")], [false, true]);
is("the line's reference: the order's end, cs_ or pi_ taken off, or the end of an internal reference otherwise (review of #5905, A2)", read("lib/pdf-stamp-line.ts").includes('const order = reference.replace(/^(cs|pi)_(test|live)?_?/, "").slice(-6).toUpperCase();'), true);
is("no stamping text promises the order's date, or an order, to someone who got the product another way (review of #5905, A2)", [/the date of the order/.test(stampingTexts), /the date and their order/.test(stampingTexts), /the date and the order on/.test(stampingTexts)], [false, false, false]);
// Issue #5865: the box shows for an EPUB too (components/pdf-stamp-toggle.tsx), and an EPUB is stamped (lib/epub-stamp.ts).
const pdfOnly = /(has|on|over) a PDF(?! or an EPUB)\b|works only on a PDF(?! or an EPUB)/;
is("no answer says the box or the stamp is for a PDF only", [...now, ...later].filter((x) => pdfOnly.test(x.a)).map((x) => x.q), []);
// Issue #5885: the page's limits said a damaged file always goes out as uploaded and that the studio always says so;
// a PDF damaged only in part may still be stamped (#5862 A2), and the studio's note is not sure to be shown (#5881 A1).
// The item is pinned word for word, so any change to it goes back to review (lesson of #5881).
const limits = ((findPage("platform", "pdf-stamping")?.blocks ?? []).find((b) => (b as { kind?: string }).kind === "limits") as { items: string[] } | undefined)?.items ?? [];
is("the stamping page's limit on size and on files the line cannot go into, word for word", limits.filter((t) => /damag|password|bigger/i.test(t)), ["PDFs and EPUBs up to 50 MB. A bigger one, or one locked with a password, is handed over as you uploaded it, and a damaged one can be too."]);
is("the limit's 50 MB is the stamp's own limit, exactly (review of #5898, A1)", [MAX_STAMP_BYTES, readableSize(MAX_STAMP_BYTES)], [50 * 1024 * 1024, "50.0 MB"]);
// Issues #5886 and #5901. In lib/epub-stamp.ts a signed EPUB is always handed over as uploaded, and so is one the
// stamper cannot read at all (not a ZIP, a part that does not read back, too many or too large pages, a page not in
// UTF-8). But a book with DRM only on a part the line does not go into (a picture) is still
// stamped, and so is one damaged only in such a part; so the texts say such an EPUB "can" be handed over as uploaded,
// never that it always is. And the studio's note is not sure to be shown (it is written to Redis, not written when that
// fails, and it expires), so no text promises it.
is("the stamping page's limit on EPUBs, word for word (issues #5886 and #5901)", (((findPage("platform", "pdf-stamping")?.blocks ?? []).find((b) => (b as { kind?: string }).kind === "limits") as { items: string[] } | undefined)?.items ?? []).filter((t) => /EPUB with/.test(t)), ["An EPUB with a digital signature is handed over as you uploaded it, since the line would break it; one with digital rights management (DRM, a lock that limits which apps can open the book) or one that cannot be read can be too."]);
is("the switch-on answer ends with a note that may be shown, not a promise (issue #5901)", answer(now, "How do I switch on PDF stamping?").includes("or a file that is damaged or cannot be read; your studio may show a note about it."), true);

/**
 * Every word about DRM, read as the reader reads it (review of #5912: A3, A6, N3, N5, N7). The texts are taken from
 * where they live, not from the source code: each string of the site's pages and of the help center, each answer of the
 * stamping questions, and the studio's box as it renders for a product with only an EPUB and for one with a PDF and an
 * EPUB. A sentence broken over two lines in the code is one string here, and two array items are never one. Each clause
 * (cut at a full stop, a semicolon or a colon) that speaks of DRM must be one of the approved clauses below, word for
 * word: any other wording, "always delivered unchanged" as much as "always handed over", fails and goes back to review.
 * DRM is spelled out in each (AX274, 3.1.4), and the help center's glossary explains it (WCAG 3.1.3).
 */
const APPROVED_DRM = [
  "one with digital rights management (DRM, a lock that limits which apps can open the book) or one that cannot be read can be too",
  "one with a digital signature is handed over as uploaded, and one with digital rights management (DRM, a lock that limits which apps can open the book) or one that cannot be read can be too",
  "A bigger file is handed over as you uploaded it, and so can be a file the line cannot go into without breaking it, such as a PDF locked with a password, an EPUB with a digital signature or under digital rights management (DRM, a lock that limits which apps can open the book), or a file that is damaged or cannot be read",
];
const strings = (v: unknown): string[] => (typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(strings) : v && typeof v === "object" ? Object.values(v).flatMap(strings) : []);
const boxText = (files: ReturnType<typeof fileOf>[]) =>
  renderToStaticMarkup(createElement(PdfStampToggle, { product: { id: "p1", file: files[0], options: files.slice(1).map((file, i) => ({ id: `o${i}`, file })), stamp: true } as unknown as Product }))
    .split(/<[^>]*>/)
    .join(" ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ");
const epubBox = boxText([fileOf("book.epub", "application/epub+zip")]);
const bothBox = boxText([fileOf("book.pdf", "application/pdf"), fileOf("book.epub", "application/epub+zip")]);
const readerTexts = [...strings(FEATURE_PAGES), ...strings(CREATOR_PAGES), ...strings(HELP_SECTIONS), ...[...now, ...later].map((x) => x.a), epubBox, bothBox];
// A clause names DRM by its letters or by its full name (review of #5915, A2).
const drmClauses = (list: string[]) => list.flatMap((text) => text.split(/[.;:](?=\s|$)/)).map((clause) => clause.trim()).filter((clause) => /\bDRM\b|digital\s+rights\s+management/i.test(clause));
const unapproved = (texts: string[]) => drmClauses(texts).filter((clause) => !APPROVED_DRM.includes(clause));
is("controls: any other wording of DRM is caught, the approved one is not", [unapproved(["An EPUB under DRM is always handed over as uploaded."]).length, unapproved(["An EPUB under DRM is always delivered unchanged."]).length, unapproved(["A book with DRM goes out as you uploaded it."]).length, unapproved(["Every book with digital rights management is delivered unstamped."]).length, unapproved(["A book under Digital Rights Management goes out as uploaded."]).length, unapproved([`EPUBs up to 50 MB; ${APPROVED_DRM[0]}.`]).length], [1, 1, 1, 1, 1, 0]);
is("control: two items read apart pass, the same two run together are caught (review of #5912, N5)", [unapproved([`${APPROVED_DRM[0]}.`, "PDFs and EPUBs only."]).length, unapproved([`${APPROVED_DRM[0]}.", "PDFs and EPUBs only.`]).length], [0, 1]);
is("every clause about DRM on the site, in the help center and in the studio's box is an approved one (review of #5912, A3 and A6)", unapproved(readerTexts), []);
is("the box speaks of DRM for a product with only an EPUB and for one with a PDF and an EPUB", [drmClauses([epubBox]).length > 0, drmClauses([bothBox]).length > 0], [true, true]);
is("the studio's note about one file under DRM spells it out", flat(read("components/pdf-stamp-toggle.tsx")).includes('" is under digital rights management (DRM, a lock that limits which apps can open the book), so buyers get it unstamped."'), true);
is("the help center's glossary explains DRM (WCAG 3.1.3; issue #5913, item 1)", HELP_TERMS.find((t) => t.term === "DRM")?.meaning.startsWith("Digital rights management:"), true);
// Review of #5915, A3: the studio's notes as the box shows them, from the answer it fetches, not a string in its file.
// A reversed branch for "encrypted" would give a book under DRM the note for a file that cannot be read.
const notesFor = async (reasons: string[]) => {
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true, problems: reasons.map((reason) => ({ name: `${reason}.epub`, bytes: 10, kind: "epub", reason })) }))) as typeof fetch;
  try {
    const view = await mount(PdfStampToggle as never, { product: { id: "p1", file: fileOf("book.epub", "application/epub+zip"), options: [], stamp: true } } as never);
    const found = Object.fromEntries(reasons.map((reason) => [reason, (texts(view.tree()).join("").match(new RegExp(`${reason}\\.epub([^]*?unstamped\\.)`)) ?? [])[1] ?? ""]));
    view.unmount();
    return found;
  } finally {
    globalThis.fetch = real;
  }
};
void (async () => {
const notes = await notesFor(["encrypted", "unreadable", "signed"]);
is("the studio's note for a book under DRM, as shown (review of #5915, A3)", notes.encrypted, " is under digital rights management (DRM, a lock that limits which apps can open the book), so buyers get it unstamped.");
is("the notes for a damaged book and a signed one are their own, not the DRM one", [notes.unreadable.startsWith(" could not be stamped"), notes.signed.startsWith(" carries a digital signature")], [true, true]);
const promiseTexts = [read("lib/feature-pages.ts"), read("lib/pdf-stamp-faq.ts"), read("lib/help-content.ts"), flat(read("components/pdf-stamp-toggle.tsx"))].join(" ");
is("no stamping text promises the studio's note (issue #5901)", /[Yy]our studio tells you/.test(promiseTexts), false);
const mission = flat(read("app/mission/page.tsx"));
is("the mission page's list says the same", [mission.includes("on every page of the PDF they download\""), mission.includes("on every page of a PDF up to ${readableSize(MAX_STAMP_BYTES)} that a buyer downloads from their purchases; a bigger or password-locked one goes out as uploaded")], [false, true]);
done();
})();
