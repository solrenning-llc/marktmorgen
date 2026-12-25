/**
 * A buyer's photo on their review (lib/review-summary.ts, ReviewPhoto; added
 * 10 October 2026). Shrunk in the buyer's browser before it is sent
 * (components/review-photo-field.tsx), and held here to the same checks a
 * creator's picture is: a JPEG or a WebP by its own first bytes, its size
 * read from the file itself, at most MAX_REVIEW_PHOTO_BYTES, then kept in the
 * store's own picture folder and served from there (lib/product-image.ts).
 * Nothing the form says about the file is believed.
 */
import { randomBytes } from "node:crypto";
import { noteTaskUpload } from "@/lib/assignment";
import { put } from "@/lib/blob";
import { deleteOrSweep } from "@/lib/file-drop";
import { imageFolder } from "@/lib/store";
import { imagePath } from "@/lib/product-image";
import { imageSize } from "@/lib/image-size";
import { sniffPhotoType } from "@/lib/store-photo";
import { ORDERS_INCLUDED } from "@/lib/order-rules";
import type { Tier } from "@/lib/plan";
import { withinEssentialLimit } from "@/lib/request-guard";
import { MAX_REVIEW_PHOTO_BYTES, MAX_REVIEW_PHOTOS, REVIEW_PHOTO_SIDE, REVIEW_PHOTO_WINDOW_DAYS, type ReviewPhoto } from "@/lib/review-summary";

export type PhotoProblem = "photo";

export type CheckedPhoto = { bytes: Uint8Array; type: "image/jpeg" | "image/webp"; width: number; height: number };

/** What the form sent, read and checked, before anything is written; "photo" when it is not one we keep. */
export function checkReviewPhoto(raw: string): CheckedPhoto | PhotoProblem {
  const base64 = raw.startsWith("data:") ? raw.slice(raw.indexOf(",") + 1) : raw;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64) || Math.floor((base64.length * 3) / 4) > MAX_REVIEW_PHOTO_BYTES + 3) return "photo";
  const bytes = new Uint8Array(Buffer.from(base64, "base64"));
  if (bytes.length === 0 || bytes.length > MAX_REVIEW_PHOTO_BYTES) return "photo";
  const type = sniffPhotoType(bytes);
  if (type !== "image/webp" && type !== "image/jpeg") return "photo";
  const size = imageSize(bytes);
  if (!size || size.width < 16 || size.height < 16 || Math.max(size.width, size.height) > REVIEW_PHOTO_SIDE + 1) return "photo";
  return { bytes, type, width: size.width, height: size.height };
}

/**
 * Takes one of the new review photos a store may keep in a window (REVIEW_PHOTO_WINDOW_DAYS), what the photos' cost line
 * is priced at (tests/plan-cost-registry.ts). False when they are used, or when the count is not known: nothing is put.
 */
export function takeReviewPhoto(statsId: string, tier: Tier | null): Promise<boolean> {
  return withinEssentialLimit("review-photos", statsId, ORDERS_INCLUDED[tier ?? "creator"] * MAX_REVIEW_PHOTOS, REVIEW_PHOTO_WINDOW_DAYS * 86_400);
}

/** Where a checked photo is kept: a new name in the store's own picture folder. */
export async function reviewPhotoPath(ref: string, type: CheckedPhoto["type"]): Promise<string> {
  return imagePath(await imageFolder(ref), randomBytes(16).toString("hex"), type);
}

/**
 * A checked photo, kept: one put to the file store (a paid operation). The review route makes it only once the
 * review's own write granted it a slot (lib/reviews.ts, saveReview, MAX_REVIEW_PHOTOS); throws when the put fails.
 * A put that did not answer may still have kept the photo, under a name no review holds: the name goes to the daily job
 * that deletes uploads nobody keeps, a day later, when a late put has long landed.
 */
export async function putReviewPhoto(ref: string, checked: CheckedPhoto): Promise<ReviewPhoto> {
  const path = await reviewPhotoPath(ref, checked.type);
  try {
    await put(path, Buffer.from(checked.bytes), { access: "private", contentType: checked.type, addRandomSuffix: false, allowOverwrite: false });
  } catch (error) {
    await noteTaskUpload(path).catch((noteError: unknown) => console.error("could not hand a review photo that may have been kept to the daily job", noteError));
    throw error;
  }
  return { path, width: checked.width, height: checked.height };
}

/**
 * Deletes a photo no review points at any more. One the file store did not delete goes to the daily job, as a replaced
 * product picture does (lib/file-drop.ts): nothing lists it any more, so nothing else could ever delete it. Never throws.
 */
export async function dropReviewPhoto(photo: ReviewPhoto | null | undefined): Promise<void> {
  if (photo) await deleteOrSweep(photo.path, "a review's photo");
}
