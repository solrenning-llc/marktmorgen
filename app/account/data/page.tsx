import type { Metadata } from "next";
import { cookies } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Breadcrumb } from "@/components/breadcrumb";
import { SiteFooter } from "@/components/site-footer";
import { SiteNav } from "@/components/site-nav-server";
import { SESSION_COOKIE, sessionEmail } from "@/lib/auth";

export const metadata: Metadata = {
  title: "Your account's data — Marktmorgen",
  robots: { index: false, follow: false },
};
export const dynamic = "force-dynamic";

/** What app/api/account/copy answers when it hands over no file. */
const STATUS: Readonly<Record<string, string>> = {
  locked: "You got in without your second step, so this copy waits until two-step login turns off. Your studio says when. Nothing was downloaded.",
  limited: "You asked for this copy many times today. Try again tomorrow. Nothing was downloaded.",
  unread: "We could not read everything your account keeps just now, so we made no file. Try again in a minute.",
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
        <p className="mt-8 text-ink-soft">
          <Link href="/privacy#delete" className="inline-flex min-h-11 items-center underline underline-offset-4">What we keep, and your rights</Link>
        </p>
      </main>
      <SiteFooter />
    </div>
  );
}
