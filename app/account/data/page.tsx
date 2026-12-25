import type { Metadata } from "next";
import { cookies } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Breadcrumb } from "@/components/breadcrumb";
import { SiteFooter } from "@/components/site-footer";
import { SiteNav } from "@/components/site-nav-server";
import { heldByStores } from "@/lib/account-erasure";
import { SESSION_COOKIE, sessionEmail } from "@/lib/auth";
import { studioPath } from "@/lib/studio-route";

export const metadata: Metadata = {
  title: "Your account's data — Marktmorgen",
  robots: { index: false, follow: false },
};
export const dynamic = "force-dynamic";

/** What app/api/account/copy answers when it hands over no file, and app/api/account/delete when it did not finish. */
const STATUS: Readonly<Record<string, string>> = {
  locked: "You got in without your second step, so this copy waits until two-step login turns off. Your studio says when. Nothing was downloaded.",
  limited: "You asked for this copy many times today. Try again tomorrow. Nothing was downloaded.",
  unread: "We could not read everything your account keeps just now, so we made no file. Try again in a minute.",
  "delete-locked": "You got in without your second step, so your account cannot be deleted until two-step login turns off. Your studio says when. Nothing was deleted.",
  "delete-sure": "Check the box first, so we know you mean it. Nothing was deleted.",
  "delete-login": "For your safety, log out, log in again, and then delete your account within 15 minutes. Nothing was deleted.",
  "delete-step": "Your account has a passkey or an authenticator app, and you logged in with the emailed link alone. Log out, log in again with your passkey or your app's code, and then delete your account within 15 minutes. Nothing was deleted.",
  "delete-busy": "Your account is already being deleted. You do not need to press again. Load this page again in a few minutes.",
  "delete-limited": "You asked for this many times today. Try again tomorrow, or write to support@marktmorgen.com.",
  "delete-unread": "We could not check your account just now. Nothing was deleted. Try again in a minute.",
  "delete-stores": "You still own a store. Delete it first. Nothing was deleted.",
  "delete-teams": "You still help run a store. Leave its team first. Nothing was deleted.",
  "delete-moving": "Your login email is being changed. Wait until that is done, and try again. Nothing was deleted.",
  "delete-partly": "Your account was not fully deleted: a step could not be confirmed. Press the button again to finish it.",
};

const INSIDE = [
  "Your email address, and your recovery address if you added one. Most of it is hidden, unless you just logged in",
  "How many devices are logged in now, and how many browsers we remember",
  "Your passkeys, and whether two-step login is on",
  "The stores you own, and the stores you help run",
  "Your own calendar for the calls you host, and the Google account you connected for it",
  "Partnerships other stores offered you that wait for your answer",
  "Your answers to our research for creators",
];

/** What goes with the account, and what does not, said before the button. */
const DELETED = [
  "Your login: every open session, your passkeys, two-step login and your recovery address",
  "The browsers we remember, your own calendar for the calls you host, and our access to the Google account you connected for it",
  "Partnerships other stores offered you, and your answers to our research for creators",
];
const STAYS = [
  "Your invoices from us and what you paid us. The law makes us keep them.",
  "Notes in the activity log of a store you helped run. They are that store's, and go with it.",
  "The last records of a store you deleted. They go within two days of that.",
  "Invitations to a store's team that you did not answer. They are that store's, with your email address, until its team is next changed or the store is deleted.",
  "Times you were booked for in a store you helped run, under a code and not your name. They go two days after the call.",
  "One-way counts that stop misuse. They cannot be turned back into your address, and run out on their own.",
];

type Params = { searchParams: Promise<{ [key: string]: string | string[] | undefined }> };

/**
 * What a person's own account keeps, theirs to take with them (#4586): for everybody who logs in, with a store or
 * without one, so it is a page of its own and not one of a store's studio.
 */
export default async function AccountPage({ searchParams }: Params) {
  const { status } = await searchParams;
  const email = await sessionEmail((await cookies()).get(SESSION_COOKIE)?.value);
  if (!email) redirect("/signin");
  const said = typeof status === "string" && Object.hasOwn(STATUS, status) ? STATUS[status] : "";
  // Which stores stand in the way; one that could not be read is said so, never as "none".
  const held = await heldByStores(email).catch(() => null);
  const waits = held ? [...held.owned.map((store) => ({ store, to: studioPath(store), words: `Delete ${store.name} in its studio` })), ...held.helped.map((store) => ({ store, to: studioPath(store, "", "team"), words: `Leave the team of ${store.name}` }))] : [];
  return (
    <div className="flex min-h-screen flex-col bg-paper text-ink">
      <SiteNav />
      <main id="content" className="container-page max-w-3xl flex-1 pb-20 pt-10 sm:pt-14">
        <Breadcrumb path={[{ label: "Studio", href: "/studio" }]} here="Your account's data" />
        <h1 className="t-h2 mt-3">Your account&apos;s data</h1>
        <p className="mt-4 text-ink-soft">
          You are logged in as <strong className="text-ink [overflow-wrap:anywhere]">{email}</strong>.
        </p>
        <div role="status" aria-live="polite">{said ? <p className="notice notice-warn mt-6">{said}</p> : null}</div>
        <section aria-labelledby="copy-title" className="card mt-8 p-6 sm:p-8">
          <h2 id="copy-title" className="text-lg font-semibold tracking-[-0.02em] text-ink">Download a copy</h2>
          <p className="mt-2 text-ink-soft">One file with what we keep about your own account:</p>
          <ul className="mt-3 list-disc space-y-1 pl-5 text-ink-soft">
            {INSIDE.map((line) => <li key={line}>{line}</li>)}
          </ul>
          <p className="mt-4 text-ink-soft">
            What a store keeps, such as its products, contacts and orders, is not in this file. Download it in that store&apos;s studio.
          </p>
          <form action="/api/account/copy" method="post" className="mt-6">
            <button type="submit" className="btn btn-primary">Download my account&apos;s data</button>
          </form>
          <p className="mt-3 text-sm text-ink-soft">The file is in JSON, a text format that other apps can read.</p>
        </section>
        <section aria-labelledby="delete-title" className="card mt-8 p-6 sm:p-8">
          <h2 id="delete-title" className="text-lg font-semibold tracking-[-0.02em] text-ink">Delete your account</h2>
          <p className="mt-2 text-ink-soft">This is for good. We delete:</p>
          <ul className="mt-3 list-disc space-y-1 pl-5 text-ink-soft">
            {DELETED.map((line) => <li key={line}>{line}</li>)}
          </ul>
          <p className="mt-4 text-ink-soft">What stays:</p>
          <ul className="mt-3 list-disc space-y-1 pl-5 text-ink-soft">
            {STAYS.map((line) => <li key={line}>{line}</li>)}
          </ul>
          <p className="mt-4 text-ink-soft">
            What a store you bought from keeps about you is not part of this. You can <Link href="/privacy/delete" className="underline underline-offset-4">delete what a store keeps about you</Link> at any time.
          </p>
          {!held ? (
            <p className="notice notice-info mt-6">We could not read your stores just now, so you cannot delete your account yet. Load this page again in a minute.</p>
          ) : waits.length ? (
            <>
              <p className="mt-6 font-semibold text-ink">Do this first:</p>
              <ul className="mt-2 list-disc pl-5">
                {waits.map(({ store, to, words }) => (
                  <li key={store.sid}><Link prefetch={false} href={to} className="inline-flex min-h-11 items-center underline underline-offset-4 [overflow-wrap:anywhere]">{words}</Link></li>
                ))}
              </ul>
            </>
          ) : (
            <form action="/api/account/delete" method="post" className="mt-6">
              <label className="flex min-h-11 cursor-pointer items-center gap-3 text-ink">
                <input type="checkbox" name="sure" value="yes" required className="h-6 w-6 shrink-0" />
                Yes, delete my account for good
              </label>
              <button type="submit" className="btn btn-danger mt-4">Delete my account</button>
            </form>
          )}
        </section>
        <p className="mt-8 text-ink-soft">
          <Link href="/privacy#delete" className="inline-flex min-h-11 items-center underline underline-offset-4">What we keep, and your rights</Link>
        </p>
      </main>
      <SiteFooter />
    </div>
  );
}
