/**
 * A copy of what Marktmorgen keeps about the person who logs in: a creator, or somebody on a store's team (#4586; the
 * GDPR's arts. 15 and 20, and section 8 of the privacy policy). Until 24 December 2026 only a store's own people had
 * one (lib/person-copy.ts): a creator who asked for theirs had to write to support, where nobody had a way to make it.
 *
 * One part for each module lib/person-data.ts marks `how: "account"` that keeps something under the account itself. What
 * a store keeps has its own downloads and is named at the end of the file, never copied here.
 *
 * All of it or nothing: each part is read exactly, and one that cannot be read throws, so a file is never handed over
 * that says "none" of something that was only not read (rule 24).
 */
import { SITE_URL } from "@/lib/site-url";
import { loggedInWhere, normaliseEmail } from "@/lib/auth";
import { researchCopyPerson } from "@/lib/creator-research-store";
import { hostCalendarCopy } from "@/lib/host-calendar";
import { hostId } from "@/lib/host-claims";
import { hostConnectionCopy } from "@/lib/meet-connect";
import { listPasskeys, pendingNow } from "@/lib/passkeys";
import { waitingFor } from "@/lib/partner-invites";
import { hideAddress } from "@/lib/recovery-address";
import { ROLE_NAMES } from "@/lib/team-roles";
import { accountStoresExact } from "@/lib/store";
import { memberStoresExact } from "@/lib/team";
import { recoveryAddressOf, twoStepStatus } from "@/lib/two-step";

/** How many copies one account may ask for in a day: more than anybody needs, and few enough that asking costs next to nothing. */
export const ACCOUNT_COPIES_PER_DAY = 10;

/** What is not in the copy, and where it is: said in the file itself, so nobody takes it for everything. */
const ELSEWHERE = [
  "What each of your stores keeps, such as products, contacts and orders: download it from that store's studio.",
  "Your Path, your phone for sale alerts and your notes in a store: they belong to that store and are in its studio.",
  "What a store you help run keeps about you, such as lines in its activity log and the times you were booked for there: it belongs to that store. Ask its owner.",
  "An invitation to a store's team that you did not answer: it is in the email you got.",
  "What you paid Marktmorgen: your invoices are on your store's plan page, and Stripe keeps the payments.",
  "What a store you bought from keeps about you: ask for it at that store, or delete it at " + `${SITE_URL}/privacy/delete.`,
  "Secrets that let somebody in, such as your login codes, your authenticator app's secret, your calendar's private link and the keys to your Google Calendar. We keep them encrypted or as one-way hashes and never show them.",
];

/** Said when the way back in is shown hidden: its whole address is where somebody else would go next. */
const HIDDEN = "Your whole recovery address, so nobody else who opens your account reads it. To have it in this file, log out, log in again, with your passkey or your app's code if you have one, and download the file within 15 minutes.";

const day = (ms: number) => (ms > 0 ? new Date(ms).toISOString() : "");
const place = (store: { name: string; handle: string }) => ({ name: store.name, address: `${SITE_URL}/@${store.handle}` });

export type AccountCopy = Awaited<ReturnType<typeof accountCopy>>;

/** `proven`: asked for from a login of the last minutes, with the account's second step if it has one. Only then is the recovery address whole; everywhere else on the site it is hidden too. */
export async function accountCopy(raw: string, proven: boolean, now = Date.now()) {
  const email = normaliseEmail(raw);
  const [where, passkeys, going, twoStep, recovery, stores, teams, calendar, google, offers, research] = await Promise.all([
    loggedInWhere(email),
    listPasskeys(email),
    pendingNow(email),
    twoStepStatus(email),
    recoveryAddressOf(email),
    accountStoresExact(email),
    memberStoresExact(email),
    hostCalendarCopy(email),
    hostConnectionCopy(hostId(email)),
    waitingFor(email),
    researchCopyPerson(email),
  ]);
  return {
    about: "What Marktmorgen keeps about your own account.",
    madeAt: new Date(now).toISOString(),
    email,
    login: {
      devicesLoggedInNow: where.sessions,
      browsersRemembered: where.browsers,
      recoveryAddress: (proven ? recovery : recovery && hideAddress(recovery)) || null,
      twoStep: twoStep.on ? { on: true, since: day(twoStep.since), recoveryCodesLeft: twoStep.codesLeft } : { on: false },
      passkeys: passkeys.map((key) => ({ name: key.name, addedAt: key.createdAt, lastUsedAt: key.lastUsedAt, connections: key.transports, synced: key.synced, publicKey: key.publicKey, timesUsed: key.counter, ...(going?.atOf[key.id] ? { goesOn: day(going.atOf[key.id]) } : {}) })),
    },
    storesYouOwn: stores.map((store) => ({ ...place(store), createdAt: store.createdAt })),
    storesYouHelpRun: teams.map(({ store, role }) => ({ ...place(store), role: ROLE_NAMES[role] })),
    yourCalendarForCalls: calendar && {
      source: calendar.source,
      calendarsRead: calendar.read,
      calendarWrittenTo: calendar.write || null,
      privateLinkAddedAt: calendar.privateLinkAddedAt || null,
      busyTimesLastRead: calendar.busy.map(([start, end]) => ({ from: new Date(start).toISOString(), to: new Date(end).toISOString() })),
    },
    yourGoogleCalendarConnection: google && { googleAccount: google.account, connectedAt: day(google.connectedAt), allows: google.scope.split(" ").filter(Boolean), stoppedWorking: google.broken || null },
    partnershipsOfferedToYou: offers.map((offer) => ({ store: offer.storeName, share: offer.share, products: offer.titles, offeredAt: day(offer.at) })),
    answersToOurCreatorResearch: research,
    notInThisFile: recovery && !proven ? [HIDDEN, ...ELSEWHERE] : ELSEWHERE,
  };
}
