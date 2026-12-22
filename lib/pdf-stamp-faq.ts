/**
 * The questions someone starting out asks about PDF stamping (534 [FQ1],
 * unit 14, added 2 November 2026), answered only by what the code does today:
 * the product's stamping box, which shows only once the product has a PDF or
 * an EPUB, with its own words for a product with only an EPUB
 * (components/pdf-stamp-toggle.tsx), the largest PDF or EPUB stamped
 * (lib/product-file.ts, MAX_STAMP_BYTES), the upload policy
 * (lib/upload-budget-policy.ts), the stamp line itself (lib/pdf-stamp-line.ts),
 * and the shared answer to "Can I try PDF stamping before paying?" (lib/beginner-faq.ts),
 * said of a product rather than of stamping, since stamping needs an uploaded
 * PDF or EPUB. No number of copies or sales. Shown first in the page's own "Questions"
 * block.
 */
import { PLANS_ON_SALE } from "@/lib/opening";
import { TRIAL_DAYS } from "@/lib/plan";
import { MAX_STAMP_BYTES, readableSize } from "@/lib/product-file";
import { AUTOMATIC_UPLOAD_CAPS } from "@/lib/upload-budget-policy";
import { tryBeforePaying } from "@/lib/beginner-faq";

/** The stamping box's own words: for a product with a PDF, and for one with only an EPUB. */
export const STAMP_WORDS = { box: "Stamp each buyer's email on every page of the PDF", epubBox: "Mark each buyer's email inside the EPUB" } as const;

export function stampBeginnerQuestions(onSale = PLANS_ON_SALE, trialDays = TRIAL_DAYS): { q: string; a: string }[] {
  const waits = AUTOMATIC_UPLOAD_CAPS.setup.opens === 0 && AUTOMATIC_UPLOAD_CAPS.trial.opens === 0;
  return [
    {
      q: "What is PDF stamping here?",
      a: `When it is on, each page of a PDF up to ${readableSize(MAX_STAMP_BYTES)} that a buyer downloads from their purchases carries one small line along the bottom with their email, a date and the end of their order number, or of an internal reference when the product reached them another way, for personal use, so a copy that turns up somewhere else says whose it was. One locked with a password goes out as uploaded, and so can a damaged one.`,
    },
    {
      q: "How do I switch on PDF stamping?",
      a: `In your studio, on a product that hands over a PDF or an EPUB, itself or in a price option, check “${STAMP_WORDS.box}”, or “${STAMP_WORDS.epubBox}” on a product with only an EPUB. The box shows once the product has a PDF or an EPUB${waits ? ", and a file can be uploaded once a paid plan starts" : ""}. PDFs and EPUBs up to ${readableSize(MAX_STAMP_BYTES)} are stamped. A bigger file is handed over as you uploaded it, and so can be a file the line cannot go into without breaking it, such as a PDF locked with a password, an EPUB with a digital signature or under digital rights management (DRM, a lock that limits which apps can open the book), or a file that is damaged or cannot be read; your studio may show a note about it. A free download is handed over as you uploaded it.`,
    },
    {
      q: "Can I try PDF stamping before paying?",
      a: waits
        ? `Not before a plan is paid: stamping works only on a PDF or an EPUB uploaded to the product, and a file can be uploaded once a paid plan starts.${onSale ? "" : " Paid plans are not on sale yet."}`
        : `${tryBeforePaying("A product", "a product", onSale, trialDays)} Stamping itself works only on a PDF or an EPUB uploaded to the product.`,
    },
    {
      q: "Does stamping stop people sharing?",
      a: "No. It discourages sharing: a copy that turns up somewhere else says whose it was. It does not stop anyone from sharing the file, and someone determined can remove the line.",
    },
  ];
}
