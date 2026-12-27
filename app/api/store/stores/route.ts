import type { NextRequest } from "next/server";
import { forgetCrm } from "@/lib/crm";
import { forgetRecentSales } from "@/lib/recent-sales";
import { forgetStoreReadings } from "@/lib/store-readings";
import { away, creatorFrom, storeCookie } from "@/lib/studio-route";
import { limited } from "@/lib/request-guard";
import { forgetStoreWorkflows } from "@/lib/flows";
import { type Store, type FirstPlace, deleteStore, firstPlaceOf, heldSince, imageFolder, storeFolder, storeRef } from "@/lib/store";
import { deleteFile, listFiles } from "@/lib/file-store";
import { isVaultConfigured } from "@/lib/vault";
import { communityFolder } from "@/lib/community-image";
import { forgetPictures } from "@/lib/community-files";
import { EarlierStoreWaitsError, queueDeleted } from "@/lib/closed-store-data";
import { dropTeam } from "@/lib/team";
import { forgetStoreSync } from "@/lib/email-sync";
import { forgetStorePhones } from "@/lib/phone-alerts";
import { forgetPersonNotes } from "@/lib/buyer-profile";
import { forgetStoreBenefits } from "@/lib/tier-benefits";
import { forgetStoreWebhooks } from "@/lib/webhooks";
import { revokeAllKeys } from "@/lib/api-keys";
import { endLapsed, findStoreSubscriptions, isBillingConfigured } from "@/lib/billing";
import { forgetPath } from "@/lib/path";
import { noteStoreFilesForgotten, queueStoreForget } from "@/lib/store-forget-retry";
import { DELETED_STORE_DELETE_BATCH, DELETED_STORE_LIST_PAGES } from "@/lib/deleted-store-files";
import { forgetStoreCalendar } from "@/lib/calendar-sync";
import { forgetMemory } from "@/lib/assistant-memory-store";

/**
 * A deleted store's files: its picture folder (its links', pages' and emails' pictures), its own folder in either file
 * store (an upload never attached) and its community's pictures. Once its record is gone nothing finds them again
 * (lib/plan-closing.ts removeStored reads the record first), so they go now. A folder that cannot be listed, or a
 * delete that fails, is said in the log and answers false, and the route puts the store in the daily line of
 * lib/store-forget-retry.ts, which lists every folder again from the store's id (lib/deleted-store-files.ts; #4348). Every folder listed, the route notes
 * it (noteStoreFilesForgotten), so a round the closing walk starts later forgets the keys only and lists none of them
 * again (Claude 6's MEDIUM on 8a05d01969). Its cost: each folder listed to
 * DELETED_STORE_LIST_PAGES pages at most (a folder with more is not listed further, and goes in line), a delete per
 * DELETED_STORE_DELETE_BATCH files, and the note's one command, once for a store: the first pass of the line
 * deleted-store-files (tests/plan-cost-registry.ts).
 */
async function forgetStoreFiles(store: Store, first: FirstPlace | null): Promise<boolean> {
  const ref = storeRef(store);
  const folder = await storeFolder(ref);
  const prefixes = [
    `images/${await imageFolder(ref)}/`,
    `stores/${folder}/`,
    ...(isVaultConfigured() ? [`vault/${folder}/`] : []),
    ...(store.community ? [`community/${communityFolder(store.community.id)}/`] : []),
  ];
  let listedAll = true;
  for (const prefix of prefixes) {
    let paths: string[];
    try {
      // An account's first store: only what was written while it was there (lib/store.ts, FirstPlace).
      paths = await listFiles(prefix, DELETED_STORE_LIST_PAGES, first && !prefix.startsWith("community/") ? first : undefined);
    } catch (error) {
      console.error(`a deleted store's files under ${prefix.split("/")[0]}/ could not be listed; they go in line to try again`, error);
      listedAll = false;
      continue;
    }
    for (let at = 0; at < paths.length; at += DELETED_STORE_DELETE_BATCH) {
      const some = paths.slice(at, at + DELETED_STORE_DELETE_BATCH);
      // A delete that fails puts the store in the line, which lists its folders again under its priced ceiling;
      // never a hand-over path by path (an unpriced command each, its failure only logged), and never noted as
      // seen to while its files are still there (Claude 5's MEDIUM on #4348).
      await deleteFile(some).catch((error: unknown) => {
        console.error("a deleted store's files could not be deleted now; the store goes in line to try again", error);
        listedAll = false;
      });
    }
  }
  if (store.community) await forgetPictures(communityFolder(store.community.id)).catch(() => {});
  return listedAll;
}

/**
 * The studio's switcher, and the door out for a store.
 *
 *   action=select   opens the store named by `?store=` in the studio, and
 *                   remembers it as the one to open next time
 *   action=delete   deletes that store, when there is nothing in it yet and,
 *                   for the account's first store, it is the only one left
 *                   (lib/store.ts, deleteStore);
 *                   `confirm` must be its address, typed
 *
 * A plain form post either way, so the switcher works without JavaScript.
 * Which store is always the one the form names, checked against who is
 * signed in (lib/studio-route.ts): choosing needs any role on it, deleting
 * needs the owner.
 */
export async function POST(request: NextRequest) {
  let form: FormData | null = null;
  try {
    form = await (await limited(request, 2_000)).formData();
  } catch {
    form = null;
  }
  const action = String(form?.get("action") ?? "");

  if (action === "select") {
    const creator = await creatorFrom(request, "member");
    if (creator instanceof Response) return creator;
    const response = away(creator.origin, creator.studio());
    response.headers.append("Set-Cookie", storeCookie(creator.store.sid, request));
    return response;
  }

  if (action === "delete") {
    const creator = await creatorFrom(request, "delete");
    if (creator instanceof Response) return creator;
    const { store, ref, origin, studio } = creator;
    const typed = String(form?.get("confirm") ?? "").trim().replace(/^@+/, "").toLowerCase();
    if (typed !== store.handle) return away(origin, studio("stores=confirm"));
    try {
      // The snapshot can lag behind Stripe (a payment whose way back was lost):
      // a store with a plan in good standing there is not deleted either.
      const found = isBillingConfigured() ? await findStoreSubscriptions(store) : null;
      if (found?.live) return away(origin, studio("stores=paying"));
      // Its keys named by its ids (its page photo, its list, its data room...) are erased by the closing walk, as a
      // closed store's are: its entry is written before its record goes (lib/closed-store-data.ts, queueDeleted).
      const result = await deleteStore(ref, queueDeleted);
      if (!result.ok) return away(origin, studio(`stores=${result.reason}`));
      // One that is not paying but could still be charged ends with the store.
      if (found?.lapsed.length) {
        await endLapsed(found.lapsed).catch((error: unknown) => console.error("ending a deleted store's lapsed subscription failed", error));
      }
      // From here its record is gone: nothing below may skip the forgetting, which a retry could never do, since it
      // finds no store (Claude 6's Q5 on #3670). A step not confirmed is told to the owner after it, never as
      // "nothing was deleted".
      let unsure = result.unsure === true;
      // What could not be forgotten now goes in the line the daily closing job tries again, once however many of the
      // steps below failed (lib/store-forget-retry.ts).
      const place = result.store.extra ? null : await firstPlaceOf(ref, heldSince(result.store), Date.now());
      const putInLine = async () => {
        await queueStoreForget(result.store.statsId ?? null, result.store.sid, Date.now(), result.store.community?.id ?? null, place).catch((queued: unknown) =>
          console.error("putting a deleted store's team, webhooks, keys, assistant notes and files in line failed", queued),
        );
      };
      // Its team's addresses, invitations and log: the closing walk takes them too, but only once it reaches this
      // store. What fails here is tried again by the daily line (#4665).
      await dropTeam(result.store).catch(async (error: unknown) => {
        console.error("dropping a deleted store's team failed; put in line to try again", error);
        unsure = true;
        await putInLine();
      });
      // Nothing of a deleted store is kept that could still reach anyone: the
      // sealed key to its email platform, its phones' push addresses, the
      // notes its team wrote about buyers (lib/buyer-profile.ts), its
      // workflows, its webhook endpoints with their secrets, its API keys, and its
      // calendar feeds with the last copy of its bookings file (lib/calendar-sync.ts).
      // Its webhooks (with the bodies sent, which can hold buyers' data) and its API keys: a failure is put in a
      // durable line that the daily closing job tries again, with a ceiling of tries, and counted for the owner's
      // report (lib/store-forget-retry.ts; review of #2556), never only a log line.
      // The store assistant's notes too: an unconfirmed forgetting goes in the same line, never counted as done.
      const forgetHooksAndKeys = async () => {
        await forgetStoreWebhooks(result.store.statsId);
        await revokeAllKeys(result.store.sid);
        await forgetMemory(result.store.statsId ?? null, result.store);
      };
      // Its files: an empty store still keeps pictures (links, pages, emails, its community's posts) that app/api/image
      // hands to anybody with the address; its record is gone now, so only this and the line find them. A folder not
      // listed puts the store in the line, with its community, which lists every folder again (#4348).
      await Promise.all([
        forgetStoreFiles(result.store, place)
          .catch((error: unknown) => {
            console.error("forgetting a deleted store's files failed", error);
            return false;
          })
          .then((listedAll) =>
            listedAll
              ? noteStoreFilesForgotten(result.store.sid).catch((noted: unknown) =>
                  console.error("noting a deleted store's files as seen to failed; a round the closing walk starts lists them again", noted),
                )
              : putInLine(),
          ),
        Promise.all([forgetStoreSync(result.store.statsId), forgetStorePhones(result.store.statsId), forgetPersonNotes(result.store.statsId), forgetStoreBenefits(result.store.statsId), forgetCrm(result.store.statsId), forgetRecentSales(result.store.statsId), forgetStoreWorkflows(result.store), forgetPath(result.store), forgetStoreCalendar(result.store.statsId), forgetStoreReadings(result.store.statsId)]).catch((error: unknown) =>
          console.error("forgetting a deleted store's integrations failed", error),
        ),
        forgetHooksAndKeys().catch(async (error: unknown) => {
          console.error("forgetting a deleted store's webhooks, keys and assistant notes failed; put in line to try again", error);
          await putInLine();
        }),
      ]);
      // Back to the owner's first store (or, with none left, to where one is opened), and the switcher forgets this one.
      const last = result.store.extra ? "" : "-last";
      const response = away(origin, unsure ? `/studio?stores=partly${last}` : `/studio?stores=deleted${last}`);
      response.headers.append("Set-Cookie", storeCookie("", request).replace(/Max-Age=\d+/, "Max-Age=0"));
      return response;
    } catch (error) {
      if (error instanceof EarlierStoreWaitsError) return away(origin, studio("stores=waiting"));
      console.error("deleting a store failed", error);
      return away(origin, studio("stores=error"));
    }
  }

  return new Response("Unknown action.", { status: 400 });
}
