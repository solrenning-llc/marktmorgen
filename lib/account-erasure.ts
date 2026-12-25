/**
 * Deleting the account of the person who logs in: a creator, or somebody who helped run a store (#4586; the GDPR's art.
 * 17, and section 8 of the privacy policy). Until 24 December 2026 nothing did it: a store's people could delete
 * themselves (lib/person-erasure.ts), and the person who made the account could only write to support.
 *
 * It is the last thing to go. While the person owns a store or is on a store's team, nothing is deleted and they are
 * told which: a store holds buyers' purchases and is deleted in its own studio, where what stands in the way is said,
 * and a team is left there too, where its owner sees it. A sign-in address being changed waits as well: half of the
 * account is under the other address then.
 *
 * Every step is asked for again without harm, and throws unless its delete was answered, so a deletion cut off part way
 * is said as such and pressing the button again finishes it. The sessions go last: until then the person is still in.
 *
 * What stays, and why, is on the page (app/account/data) and in the policy: payments to Marktmorgen, which are its own
 * tax records; and one-way counts and links that run out by themselves (lib/person-data.ts, "expires").
 */
import { accountErasingKey, endAllSessions, forgetBrowsersSeen, isMoving, normaliseEmail } from "@/lib/auth";
import { forgetResearchPerson } from "@/lib/creator-research-store";
import { NIMBUS_FROM, isSenderConfigured, sendEmail } from "@/lib/email";
import { forgetHostCalendar } from "@/lib/host-calendar";
import { hostId } from "@/lib/host-claims";
import { type DisconnectOutcome, disconnectFor, hostConnectionKept } from "@/lib/meet-connect";
import { forgetOffers } from "@/lib/partner-invites";
import { discardPasskeys } from "@/lib/passkeys";
import { forgetMovedRecovery } from "@/lib/recovery-address";
import { LockBusyError, releaseLock, takeLock } from "@/lib/redis-lock";
import { SITE_URL } from "@/lib/site-url";
import { type Store, accountStoresExact } from "@/lib/store";
import { memberStoresExact } from "@/lib/team";
import { discardTwoStep, recoveryAddressOf } from "@/lib/two-step";

/** How many times a day one account may ask to be deleted: a try that was cut off is asked for again, and no more is needed. */
export const ACCOUNT_DELETES_PER_DAY = 10;

/** What has to be let go of first. Read exactly: a list that could not be read throws, never "none". */
export async function heldByStores(email: string): Promise<{ owned: Store[]; helped: Store[] }> {
  const [owned, helped] = await Promise.all([accountStoresExact(email), memberStoresExact(email)]);
  return { owned, helped: helped.map(({ store }) => store) };
}

const RECOVERY = "lib/recovery-address.ts";
const PASSKEYS = "lib/passkeys.ts";
const TWO_STEP = "lib/two-step.ts";
const GOOGLE_CALENDAR = "lib/meet-connect.ts";

/**
 * What an account keeps, each with what forgets it, in the order they go: what lets the person in goes after the rest,
 * and the sessions last. The modules are those lib/person-data.ts marks `how: "account"` (tests/account-erasure.test.ts
 * fails when one of them is neither here nor known to go with a store).
 */
export const ACCOUNT_ERASERS: readonly { file: string; forget: (email: string) => Promise<unknown> }[] = [
  { file: "app/api/creators/route.ts", forget: forgetResearchPerson },
  { file: "lib/partner-invites.ts", forget: forgetOffers },
  { file: "lib/host-calendar.ts", forget: forgetHostCalendar },
  // The Google account they connected for their calls: the access is given back to Google, and its keys go.
  { file: GOOGLE_CALENDAR, forget: (email) => disconnectFor("any", "google", hostId(email)) },
  { file: PASSKEYS, forget: discardPasskeys },
  { file: TWO_STEP, forget: discardTwoStep },
  // After the two above: it is told of the deletion, so a try cut off before here still knows it.
  { file: RECOVERY, forget: async (email) => confirmed(await forgetMovedRecovery(email), "the recovery address") },
  { file: "lib/auth.ts", forget: async (email) => {
    await forgetBrowsersSeen(email);
    confirmed((await endAllSessions(email)) !== null, "the sessions");
  } },
];

function confirmed(done: boolean, what: string): void {
  if (!done) throw new Error(`the deletion of ${what} of an account was not confirmed`);
}

/** Told at the address and at the way back in, as each change to how an account is entered is; one that cannot be sent undoes nothing. */
async function tell(email: string, wayBack: string, whole: boolean, googleUnsure: boolean): Promise<void> {
  if (!isSenderConfigured()) return;
  const text = [
    whole
      ? "Your Marktmorgen account was deleted, as asked for from a browser logged in to it. Nobody is logged in to it any more."
      : "Most of your Marktmorgen account was deleted, as asked for from a browser logged in to it. We could not confirm one step.",
    "",
    `When: ${new Date().toISOString().replace("T", " ").slice(0, 16)} UTC`,
    "",
    whole ? "If this was you, there is nothing to do. You can start again with the same address at any time." : `If this was you, log in and press the button again to finish: ${SITE_URL}/account/data`,
    "If it was not you, reply to this email.",
    ...(googleUnsure ? ["", "We could not confirm that our access to the Google account you connected for your calls has ended. To end it at Google: https://myaccount.google.com/connections"] : []),
  ].join("\n");
  for (const to of new Set([email, wayBack].filter(Boolean))) {
    await sendEmail({ meter: { by: "company" }, from: NIMBUS_FROM, to, replyTo: "support@marktmorgen.com", subject: whole ? "Your Marktmorgen account was deleted" : "Your Marktmorgen account was not fully deleted", text }).catch(() => false);
  }
}

/** How long one deletion keeps a second press of the button out: longer than it runs. */
const ERASING_SECONDS = 180;

export type Erased = "done" | "stores" | "teams" | "moving" | "busy";

/**
 * Deletes the account at an address. Throws when a step was not confirmed: some of it may be gone, and asking again
 * finishes it. `begun` is called once everything that could stop it was read, before the first step. One at a time: a
 * second press while one runs is "busy", and nobody is told twice.
 */
export async function eraseAccount(raw: string, begun: () => void = () => {}): Promise<Erased> {
  const email = normaliseEmail(raw);
  const held = await takeLock(await accountErasingKey(email), ERASING_SECONDS, 0).catch((error: unknown) => {
    if (error instanceof LockBusyError) return null;
    throw error;
  });
  if (!held) return "busy";
  try {
    return await eraseHeld(email, begun);
  } finally {
    await releaseLock(held);
  }
}

async function eraseHeld(email: string, begun: () => void): Promise<Erased> {
  const { owned, helped } = await heldByStores(email);
  if (owned.length) return "stores";
  if (helped.length) return "teams";
  if (await isMoving(email)) return "moving";
  const [wayBack, hasGoogle] = await Promise.all([recoveryAddressOf(email), hostConnectionKept(hostId(email))]);
  begun();
  // Once the way back in was asked to go, no later try can read it: it is told now, however this one ends. An old
  // two-step record can hold that address itself, so it is told from there on.
  let last = false;
  let googleUnsure = false;
  try {
    for (const { file, forget } of ACCOUNT_ERASERS) {
      if (file === TWO_STEP) last = true;
      // Until Google confirms: the keys can be gone with the answer lost, and no later try would know there were any.
      if (file === GOOGLE_CALENDAR) googleUnsure = hasGoogle;
      const outcome = await forget(email);
      if (file === GOOGLE_CALENDAR && (outcome as DisconnectOutcome).providerAccessRemoved) googleUnsure = false;
    }
    // Everybody is out now. What another tab added while this ran would let them in later, or stay unsaid.
    const since = await heldByStores(email);
    if (since.owned.length || since.helped.length) throw new Error("an account got a store while it was deleted");
    for (const { file, forget } of ACCOUNT_ERASERS) if ([PASSKEYS, TWO_STEP, RECOVERY].includes(file)) await forget(email);
  } catch (error) {
    if (last || googleUnsure) await tell(email, wayBack, false, googleUnsure);
    throw error;
  }
  await tell(email, wayBack, true, googleUnsure);
  return "done";
}
