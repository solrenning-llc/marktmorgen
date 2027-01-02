import type { Metadata } from "next";
import Link from "next/link";
import { Icon } from "@/components/icons";
import { MorningLogo } from "@/components/morning-header";
import { SignInForm } from "@/components/signin-form";
import { PasskeySignIn } from "@/components/passkey-signin";
import { GoogleSignIn } from "@/components/google-signin";
import { googleSignInShown } from "@/lib/google-signin";
import { headers } from "next/headers";
import { ToastOnLoad } from "@/components/toast";
import { isConnectConfigured } from "@/lib/stripe-connect";
import { PLAN_TITLES as PLAN_NAMES, TIERS, TRIAL_DAYS, parseTier, publishedPriceWords as priceWords } from "@/lib/plan";
import { PLANS_ON_SALE } from "@/lib/opening";
import { formatMoney } from "@/lib/money";
import { INVITE_PROGRAM_OPEN, INVITE_BONUS_CENTS, INVITE_HOLD_DAYS } from "@/lib/creator-invite-rules";
import { newAddressProblem, normaliseHandle } from "@/lib/store";
import { ForgetInboxDrafts } from "@/components/forget-inbox-drafts";

/** Somebody who came back to a store they have: by Log in, or sent here to log in again. */
const RETURNING_STATUSES = new Set(["reauth", "reauth-key", "out", "out-everywhere", "out-everywhere-unknown", "out-already", "login-unknown"]);
function isReturning(params: { [key: string]: string | string[] | undefined }): boolean {
  return params.to === "login" || (typeof params.status === "string" && RETURNING_STATUSES.has(params.status));
}

/** The tab says what the page says: a creator who pressed Log in is not shown "Start your store" there either. */
export async function generateMetadata({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}): Promise<Metadata> {
  const returning = isReturning(await searchParams);
  return {
    title: returning ? "Log in to your store — Marktmorgen" : "Start your store — Marktmorgen",
    description:
      "Start a Marktmorgen store, or open the one you have, with a link sent to your email. No password to invent.",
    robots: { index: false, follow: false },
  };
}

const NOTICES: Record<string, { title: string; body: string; tone?: "success" }> = {
  "invite-paused": {
    title: "New creator invitations are paused",
    body: "No new invite was accepted. Existing invitation credits and previously accepted invites keep their original terms and expiry. You can continue to your account below.",
  },
  "invite-accepted": {
    title: INVITE_PROGRAM_OPEN ? "Your invite is saved on this browser" : "Previously accepted invitations",
    body: INVITE_PROGRAM_OPEN ? `Type your email below, open the link we send, and take your store address. The invite counts for that store: ${INVITE_HOLD_DAYS} days after your first payment, ${formatMoney(INVITE_BONUS_CENTS, "usd")} of credit goes on your plan.` : "If you previously accepted an invite on this browser, its original terms and expiry still apply. No new invitations are being accepted.",
    tone: "success",
  },
  "login-unknown": {
    title: "We could not finish logging you in",
    body: "Your account's login settings could not be read just now, so nothing was opened. Ask for a fresh link below and try again in a moment.",
  },
  expired: {
    title: "That link no longer works",
    body: "A login link works once and lasts 15 minutes. Ask for a fresh one below.",
  },
  "move-none": {
    title: "That move no longer makes sense",
    body: "The store it was carrying is not there anymore. Nothing was changed.",
  },
  "move-same": {
    title: "That is already the address in charge",
    body: "Nothing was changed.",
  },
  "move-taken": {
    title: "That address already has a store",
    body: "An account cannot be moved on top of another one. Nothing was changed.",
  },
  // A store in its closing, with a break set or on one (its pause is kept under its address) or whose plan just started
  // again with its members still held keeps its address until that is over (lib/store.ts closingUnderway).
  "move-closing": {
    title: "This store keeps its address for now",
    body: "Your store is closing, has a break set or is on a break, or its plan just started again and its members' payments are still on hold. Until that is over, its sign-in address cannot change. Nothing was changed. To move it, take the break back or start its plan again in your studio, before its closing day if it is closing. If you just started it again, try again tomorrow.",
  },
  "move-busy": {
    title: "Your account is in the middle of a move",
    body: "Its sign-in address is being changed, so logging in with only the emailed link waits until that is over. Log in with your passkey, or with the emailed link and the code from your authenticator app. Without either, try again in a few minutes; if it still says this, reply to any email from us and we finish the move for you.",
  },
  "move-has-login": {
    title: "That address has its own passkeys or two-step login",
    body: "An account cannot be moved onto an address that already has its own passkeys, authenticator app or recovery codes. Nothing was changed. Remove them from that address first, or move to another address.",
  },
  // A move refused because what the new address had open could not be read (app/api/auth/move; review of #2556).
  "move-unread": {
    title: "We could not finish the move just now",
    body: "Your account was not moved, and it stays at its old address. Log in, then try the move again in a minute.",
  },
  // Past the account's finished moves in 30 days (lib/move-pace.ts MOVES_PER_30_DAYS; app/api/auth/move).
  "move-limited": {
    title: "This account has moved too often for now",
    body: "Nothing was changed, and your account stays at its old address. An account's sign-in address can change 10 times in 30 days. Try again later, or reply to any email from us if you need it moved sooner.",
  },
  "move-error": {
    title: "The move did not finish",
    body: "Log in and try again. If your store is not there, the address was changed: log in with the new one.",
  },
  // The company handles a set number of address changes a calendar month in UTC, paying stores apart from the others (#2271).
  "move-paused": {
    title: "Address changes are paused until next month",
    body: "We handle a set number of address changes each month, and this month's are used up. Your account was not moved, and it stays at its old address. Try again from midnight UTC (Coordinated Universal Time) on the 1st.",
  },
  // Every place among the broken moves left open is held (lib/auth.ts MAX_OPEN_BROKEN_MOVES, #2271): one comes back
  // as soon as a move is repaired, so no date is promised.
  "move-held": {
    title: "Address changes are on hold for now",
    body: "Some earlier address changes are still being fixed, and we hold new ones until they are done. Your account was not moved, and it stays at its old address. Please try again later.",
  },
  "invite-expired": {
    title: "That invitation no longer works",
    body: "An invitation works once and lasts 7 days, and the store's owner can take it back. Ask them for a new one.",
  },
  "invite-gone": {
    title: "That store is not there anymore",
    body: "The invitation was for a store that has since been deleted. Nothing was changed.",
  },
  "invite-full": {
    title: "That team is full",
    body: "A store's team has room for five people. Ask the store's owner to make room and invite you again.",
  },
  "invite-owner": {
    title: "That is your own store",
    body: "The invitation was sent to the address that owns the store. Log in below to open it.",
  },
  "invite-error": {
    title: "Joining did not finish",
    body: "Nothing was changed. Open the invitation again in a moment.",
  },
  reauth: {
    title: "Log in again to add a passkey",
    body: "A passkey keeps working after a session ends, so adding one needs a login from the last 15 minutes. Log in below with a link sent to your email, or with a passkey you already have, and your studio opens at the spot to add it.",
  },
  "reauth-key": {
    title: "Log in again to make an API key",
    body: "An API key keeps working after a session ends, so making one needs a login from the last 15 minutes. Log in below with a link sent to your email, or with a passkey you already have, then open API keys again in your studio.",
  },
  "invite-other": {
    title: "You are logged in with another address",
    body: "That invitation is for a different email address. Nothing was changed. Log out, then open the invitation again from the email it came in.",
  },
  "invite-joined": {
    title: "You joined the team",
    body: "Your address already has an account here, so the invitation did not log you in. Log in below with a link sent to that address, or with a passkey, and the store is in your studio.",
  },
  "google-expired": {
    title: "That login with Google did not finish",
    body: "It has to finish in the same browser within 10 minutes. Nothing was changed. Try again below.",
  },
  "google-declined": {
    title: "Nothing happened",
    body: "Google's page was closed or the request was turned down. Try again, or log in with a link sent to your email.",
  },
  "google-unverified": {
    title: "Google has not confirmed that address",
    body: "We only log you in with Google when Google has confirmed the email address on that account. Log in below with a link sent to your email instead.",
  },
  "google-elsewhere": {
    title: "Use the emailed link for that address",
    body: "Google can only confirm a Gmail address or a work address on Google Workspace. For any other address, log in below with a link sent to it.",
  },
  "google-slow": {
    title: "Too many tries",
    body: "Nothing was changed. Wait a few minutes, then try again, or log in with a link sent to your email.",
  },
  "google-error": {
    title: "Logging in with Google did not work just now",
    body: "Nothing was changed. Try again in a moment, or log in below with a link sent to your email.",
  },
  "invite-slow": {
    title: "Too many tries",
    body: "Nothing was changed. Wait a little, then open the invitation again.",
  },
  // In a box that stays, not in the toast a plain log out gets: a key is not a session, and whoever logs out everywhere
  // because a device was lost has to know that it still works (#4138, item 8; app/studio/devices says the same).
  "out-everywhere": {
    title: "You're logged out of all devices",
    body: "API keys are not affected. If a script or app uses one of your store's API keys, it keeps working until you log in and revoke the key in the API section of your studio.",
    tone: "success",
  },
  // Log out of all devices pressed in a browser whose session had already ended: no account, so this press closed
  // nothing. An earlier press may have closed them all (the button pressed twice), so neither is said.
  "out-already": {
    title: "You were already logged out on this device",
    body: "So this press could not log out your other devices. If one of them may still be logged in, log in here and choose “Log out of all devices”.",
  },
  // Log out of all devices when the other sessions could not be read (audit SG2, rule 27): never said as done.
  "out-everywhere-unknown": {
    title: "Your other devices may still be logged in",
    body: "This browser is logged out, but we could not log out your other devices just now. Log in again in a moment and choose “Log out of all devices” once more.",
  },
  "out-unknown": {
    title: "Your session may still be open on our side",
    body: "This browser is logged out, but we could not close its session on our side just now. If you think someone else may have it, log in again in a moment and choose “Log out of all devices”.",
  },
};

/*
 * Log out ends here. It only confirms what the person just did, so it is said
 * in a toast rather than a box above the form; the address is cleaned up
 * after, and old links still confirm it.
 */
const TOASTS: Record<string, string> = {
  out: "You're logged out.",
};

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const params = await searchParams;
  const status = typeof params.status === "string" ? params.status : "";
  // The button on the site's own address only (lib/google-signin.ts); its notices only where it can be.
  const sent = await headers();
  const google = googleSignInShown(sent.get("x-forwarded-host") ?? sent.get("host"), params.google);
  const notice = status.startsWith("google-") && !google ? undefined : Object.hasOwn(NOTICES, status) ? NOTICES[status] : undefined;
  // Somebody who pressed Log in has a store already, or believes so: the page
  // greets them that way, rather than with "Start your store", which reads as
  // if they had pressed the wrong thing. The form, the link and what it opens
  // are the same either way.
  const returning = isReturning(params);
  const confirmation = Object.hasOwn(TOASTS, status) ? TOASTS[status] : null;

  /*
   * The plan somebody pressed on, said back to them.
   *
   * Nothing is charged on this page and no plan is set here — the store is
   * made first, and the plan is chosen in the studio, with the card, after
   * the trial has started. But a person who read the Pro column, switched the
   * page to yearly and pressed the button arrived at a page that mentioned
   * neither, and had no way to tell whether the choice had been heard. So the
   * choice travels in the address and is repeated here, with the plain truth
   * of what happens to it next.
   */
  const tier = parseTier(params.plan);
  const yearly = params.billing === "year";
  const picked = tier
    ? {
        name: PLAN_NAMES[tier],
        words: priceWords(tier, yearly ? "year" : "month"),
      }
    : null;

  /*
   * The address typed on the home page, said back the same way (VS1). It is
   * not reserved here and not kept anywhere: the address is taken on the
   * address step after the emailed link, under the same rules as below.
   */
  const asked = typeof params.handle === "string" ? normaliseHandle(params.handle.slice(0, 64)) : "";
  const askedProblem = asked ? newAddressProblem(asked) : null;

  return (
    <div className="min-h-screen lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
      {/* VS1: the home page's morning sky beside the form, no dark surface. */}
      <aside className="hm-signin-panel hidden flex-col justify-between p-10 lg:flex xl:p-14">
        <div aria-hidden="true" className="hm-sky-layer">
          <div className="hm-blob hm-sun-signin" />
        </div>
        <MorningLogo />
        <div className="max-w-md">
          <p className="hm-signin-title"><span>Simple to set up.</span> <span>Easy to run.</span></p>
          <ul className="hm-signin-facts">
            {[
              { icon: "mail" as const, text: "No password. A link sent to your email logs you in." },
              { icon: "bank" as const, text: "Your buyers pay into your own Stripe account." },
            ].map((item) => (
              <li key={item.text}>
                <span className="icon-tile icon-tile-sm" aria-hidden="true">
                  <Icon name={item.icon} size={18} />
                </span>
                <span className="pt-1">{item.text}</span>
              </li>
            ))}
          </ul>
        </div>
        <Link prefetch={false} href="/demo" className="link-arrow w-fit text-[1.0625rem]">
          See the live demo store first
          <Icon name="arrow-right" size={16} className="arrow" />
        </Link>
      </aside>

      <main id="content" className="hm-signin-main flex min-h-screen min-w-0 flex-col px-4 py-8 [overflow-wrap:anywhere] sm:px-8 lg:min-h-0 lg:justify-center lg:py-16">
        <div className="lg:hidden">
          <MorningLogo />
        </div>

        <div className="mx-auto w-full min-w-0 max-w-md flex-1 pt-12 lg:flex-none lg:pt-0">
          <h1 className="t-h1">{returning ? "Log in to your store" : "Start your store"}</h1>
          <p className="mt-4 text-ink-soft">
            {returning
              ? "Type the email your store is under. We'll send you a link that opens it. No password needed. New here? The same link starts a store."
              : "Type your email. We'll send you a link that opens your store, or starts one if you don't have one yet. No password to create."}
          </p>

          {!returning ? <section aria-labelledby="signin-plan-title" className="notice mt-6" data-signin-terms>
            <h2 id="signin-plan-title" className="font-semibold">Monthly plan prices</h2>
            <ul className="mt-2 space-y-1">{TIERS.map(plan => <li key={plan} data-signin-price={plan}>{PLAN_NAMES[plan]}: {priceWords(plan, "month")}</li>)}</ul>
            <p className="mt-3 text-sm">Store setup starts without a card. Requesting a login link does not subscribe you to a plan or charge you.</p>
            <p className="mt-2 text-sm">{PLANS_ON_SALE ? `Choose a plan separately in your studio. A ${TRIAL_DAYS}-day trial applies only to an eligible first store; returning and additional stores may not qualify. Review the current terms before starting.` : "Paid plans and paid selling are not open yet. You can prepare your store today; setup is not a free paid plan or an active trial."}</p>
          </section> : null}

          {picked ? (
            <div className="notice mt-6" role="status">
              <p className="font-semibold">{`You picked ${picked.name}, ${picked.words}`}</p>
              <p className="mt-1">
                {PLANS_ON_SALE
                  ? `Nothing is paid here. Your store is made first and an eligible first store can start a ${TRIAL_DAYS}-day trial when you choose a plan separately in your studio. Returning or additional stores may not qualify. ${picked.name} at ${picked.words} is one of the plan choices. You can take the other one instead, or move between them later.`
                  : `Nothing is paid here, and no plan is on sale yet. Your store is made first, and you can set it up today. ${picked.name} at ${picked.words} is one of the plans that will be in your studio on the day they open.`}
              </p>
            </div>
          ) : null}

          {asked && !returning ? (
            <div className={`notice mt-6${askedProblem ? " notice-warn" : ""}`} role="status" data-signin-handle>
              {askedProblem === null ? (
                <>
                  <p className="font-semibold">{`You picked marktmorgen.com/@${asked}`}</p>
                  <p className="mt-1">It is not held for you yet. After you open the emailed link, it is already filled in on the address step. Create your store there to take it, if nobody has taken it first.</p>
                </>
              ) : (
                <>
                  <p className="font-semibold">{`marktmorgen.com/@${asked} cannot be a store address`}</p>
                  <p className="mt-1">
                    {askedProblem === "reserved"
                      ? "That name belongs to the site itself. You pick another one after the emailed link."
                      : "Use 3 to 24 letters, numbers, dots, hyphens or underscores, starting and ending with a letter or number. You pick the address after the emailed link."}
                  </p>
                </>
              )}
            </div>
          ) : null}

          {confirmation ? <ToastOnLoad message={confirmation} param="status" /> : null}
          {/* Every log-out and every ended session lands here: the unsent inbox answers kept on this device go (lib/inbox-drafts.ts). */}
          <ForgetInboxDrafts />
          {notice ? (
            <div className={`notice ${notice.tone === "success" ? "notice-success" : "notice-warn"} mt-6`} role="status">
              <p className="font-semibold">{notice.title}</p>
              <p className="mt-1">{notice.body}</p>
            </div>
          ) : null}

          <div className="card mt-8 p-6 sm:p-8">
            <SignInForm handle={asked && !returning && askedProblem === null ? asked : ""} />
            <PasskeySignIn />
            {google ? <GoogleSignIn handle={asked && !returning && askedProblem === null ? asked : ""} /> : null}
            {/* Lost the inbox this account logs in with (lib/recovery-address.ts). */}
            <p className="mt-4 text-sm text-ink-soft">
              <Link prefetch={false} href="/signin/lost" className="link inline-flex min-h-11 items-center">
                Cannot open your email any more?
              </Link>
            </p>
          </div>

          <section aria-labelledby="next-title" className="mt-10">
            <h2 id="next-title" className="text-[0.8125rem] font-semibold uppercase tracking-[0.14em] text-ink-mute">
              What happens next
            </h2>
            <ol className="mt-4 space-y-4">
              {[
                { title: "Open the link we email you", body: "It works once, for 15 minutes. No password to invent, now or later." },
                { title: "Take your store address", body: "marktmorgen.com/@yourname, live the moment you take it." },
                {
                  title: "Put up your first product",
                  body: !PLANS_ON_SALE
                    ? "Set everything up today. Plans are not on sale yet, so taking a card starts on the day they are."
                    : isConnectConfigured()
                    ? `Connect your own Stripe account when you are ready to take a card. An eligible first store may start a ${TRIAL_DAYS}-day plan trial; review eligibility and billing terms in your studio.`
                    : "Taking a card is not switched on yet; everything else is.",
                },
              ].map((step, i) => (
                <li key={step.title} className="flex gap-4">
                  <span className="hm-step-dot grid h-8 w-8 shrink-0 place-items-center rounded-full text-sm">
                    {i + 1}
                  </span>
                  <span>
                    <span className="block font-semibold text-ink">{step.title}</span>
                    <span className="mt-0.5 block text-[0.9375rem] text-ink-soft">{step.body}</span>
                  </span>
                </li>
              ))}
            </ol>
            <p className="mt-6 flex gap-2 text-[0.9375rem] text-ink-soft">
              <Icon name="mail" size={18} className="mt-0.5 shrink-0 text-violet-deep" />
              <span>
                Trouble logging in?{" "}
                <a href="mailto:support@marktmorgen.com" className="link">
                  Write to us
                </a>{" "}
                and a person answers.
              </span>
            </p>
            {/*
              On a phone the panel with the demo link is not on the page at
              all, and somebody who is not ready to hand over an email should
              still be one tap from seeing the thing working.
            */}
            <p className="mt-4 flex gap-2 text-[0.9375rem] text-ink-soft lg:hidden">
              <Icon name="store" size={18} className="mt-0.5 shrink-0 text-violet-deep" />
              <span>
                Not ready yet?{" "}
                <Link prefetch={false} href="/demo" className="link">
                  Open the live demo store
                </Link>{" "}
                and buy something with a test card.
              </span>
            </p>
          </section>
        </div>

        <p className="mx-auto mt-12 w-full max-w-md text-sm text-ink-mute">
          By continuing you agree to the{" "}
          <Link prefetch={false} href="/terms" className="link font-medium">
            Terms
          </Link>{" "}
          and the{" "}
          <Link prefetch={false} href="/privacy" className="link font-medium">
            Privacy Policy
          </Link>
          .
        </p>
      </main>
    </div>
  );
}
