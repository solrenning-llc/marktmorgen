import { serviceAllowanceWords } from "@/lib/store-allowance";
import type { Metadata } from "next";
import { INTEGRATION_PAUSED_WORDS } from "@/lib/integration-pause";
import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { ensureStatsId } from "@/lib/store";
import { studioPath, studioView } from "@/lib/studio-route";
import { StudioHeader } from "@/components/studio-header";
import { StudioTrail } from "@/components/breadcrumb";
import { StudioStorePin } from "@/components/studio-store-pin";
import { MeetingConnections } from "@/components/meeting-connections";
import { ToastOnLoad } from "@/components/toast";
import { ACCOUNT_NAMES, meetSettingsView } from "@/lib/meet-connect";
import { arrivedForZoom, cameForZoom, configuredProviders, offeredProviders } from "@/lib/meet-providers";
import { readTests } from "@/lib/meet-test";
import { MEET_NAMES, isMeetProvider } from "@/lib/call-setup";

export const metadata: Metadata = {
  title: "Video calls — Marktmorgen",
  robots: { index: false, follow: false },
};

type Params = { searchParams: Promise<{ [key: string]: string | string[] | undefined }> };

/** What the page says after a trip to Google or Zoom, by the word the callback sent back. */
function outcome(word: string, provider: string): { tone: "ok" | "warn" | "error"; text: string } | null {
  const name = isMeetProvider(provider) ? ACCOUNT_NAMES[provider] : "The account";
  switch (word) {
    case "connected":
      // A pure confirmation: a toast, and the address loses the word.
      return { tone: "ok", text: `${name} connected.` };
    case "declined":
      return { tone: "warn", text: `${name} was not connected: the permission was not given. Nothing was changed.` };
    case "scope":
      return {
        tone: "warn",
        text:
          provider === "google"
            ? "Google Calendar was not connected: the box that lets us add events to your calendar was left unchecked. Connect again and check it."
            : "Zoom was not connected: it did not give permission to make meetings. Connect again and allow everything it asks for.",
      };
    case "refused":
    case "account":
      return { tone: "error", text: `${name} did not complete the connection. Nothing was changed; try again in a moment.` };
    case "seal":
      return { tone: "error", text: "Access cannot be stored safely on this deployment yet, so nothing was connected." };
    // An owner or Admin may have been connecting a calendar of their own, from its page, and may open this one too. Only
    // Google's: Zoom has none.
    case "expired":
      return {
        tone: "warn",
        text: `That connection attempt had expired or was started in another session. Start it again from ${provider === "zoom" ? "this page" : "the page where you started it: this one, or the one for your own calendar"}.`,
      };
    // While it was connecting, the provider told us this account removed our app (lib/meet-connect.ts KEEP_UNLESS_GONE).
    // The give-back is asked for, never confirmed here (revoke(...).catch), so the words say "asked", not "gave back".
    case "removed":
      return { tone: "warn", text: `${name} was not connected. While it was connecting, ${name} told us this account removed our app, so we kept nothing and asked ${name} to cancel the access. Connect again if you still want it.` };
    case "limited":
      return { tone: "warn", text: "That is too many attempts in a few minutes. Wait a moment and try again." };
    // The paid period's resources could not be reserved (lib/contract-resource-window.ts): not a matter of tries.
    case "funding":
      return { tone: "warn", text: "Connections can't be made just now. Nothing was changed; try again later." };
    case "paused_unpaid":
    case "paused_disputed":
      return { tone: "warn", text: INTEGRATION_PAUSED_WORDS[word] };
    case "host":
      return { tone: "warn", text: "Zoom did not give us the host link for that meeting just now. Start it from the Zoom app, signed in to the connected account." };
    case "error":
      return { tone: "error", text: "Something went wrong on our side. Nothing was changed; try again in a moment." };
    default:
      return null;
  }
}

/**
 * The store's Google Calendar and Zoom (lib/meet-connect.ts): connect one,
 * and each booking of a call set to it gets its own Google Meet or Zoom
 * meeting (lib/meet-links.ts). Only for the owner and Admins ("settings"),
 * and not there at all until the deployment has the app's keys.
 */
export default async function StudioMeetingsPage({ searchParams }: Params) {
  // Read first, so the page is drawn for each visit: whether it exists at
  // all is decided by the deployment's settings now, never at build time.
  const jar = await cookies();
  const configured = configuredProviders();
  const query = await searchParams;
  const found = await studioView(jar, typeof query.store === "string" ? query.store : undefined, "settings");
  if (!found.ok) {
    if (found.reason === "signed_out") redirect("/signin");
    // Google or Zoom sent somebody back and no consent was read (lib/meet-routes.ts): a member who may not open this
    // page was connecting a calendar of their own, so the calendar page says what happened. Never Zoom: it has none.
    const unread = query.p !== "zoom" && (query.meet === "limited" || query.meet === "expired") ? query.meet : null;
    if (found.store && unread) redirect(studioPath(found.store, `cal=${unread}`, "calendar"));
    redirect(found.store ? studioPath(found.store, "team=forbidden") : "/studio");
  }
  const { view: access } = found;
  const loaded = access.store;
  const store = loaded.statsId || configured.length === 0 ? loaded : ((await ensureStatsId(access.ref)) ?? loaded);
  // The review link (`?zoom=review`) and the address Zoom's listing opens
  // (`?from=zoom`, lib/meet-providers.ts) offer Zoom on this visit to a store
  // it is not open to yet; so does a browser that arrived that way before
  // logging in (the cookie proxy.ts sets, lib/zoom-arrival.ts).
  const review = arrivedForZoom(query) || cameForZoom(jar);
  const view = await meetSettingsView(store.statsId, store, review).catch((error) => {
    console.error("reading the meeting connections failed", error);
    return null;
  });
  // What the store is offered, and any account it has connected either way.
  const offered = view ? view.providers : offeredProviders(store, review);
  if (view !== null && offered.length === 0 && configured.length > 0) notFound();
  // The test meeting each connected account has, where one was made (lib/meet-test.ts). A failed read is null,
  // never "none": the page then offers no "Make a test meeting" over one that may be there (CX-123 rule 24).
  const tests = view
    ? await readTests(store.statsId, offered.filter((p) => configured.includes(p) && view.connected[p])).catch((error) => {
        console.error("reading the test meetings failed", error);
        return null;
      })
    : {};
  // The store's calls to connected services used, no place this month, or not counted (lib/metered-limits.ts).
  const allowance = typeof query.meet === "string" ? serviceAllowanceWords(store, query.meet) : null;
  const said = allowance ? { tone: "warn" as const, text: allowance } : outcome(typeof query.meet === "string" ? query.meet : "", typeof query.p === "string" ? query.p : "");
  const active = offered.filter((p) => configured.includes(p));
  const names = active.map((p) => MEET_NAMES[p]);

  return (
    <div className="min-h-screen bg-paper text-ink">
      <StudioHeader
        current={store}
        role={access.role}
        stores={access.stores}
        owned={access.owned}
        action={{ href: studioPath(store), label: "Back to the studio", short: "Studio" }}
      />
      <StudioStorePin sid={store.sid}>
        <main id="content" className="container-page pb-20 pt-10 sm:pt-14">
          <StudioTrail store={store} here="Video calls" />
          <h1 className="t-h2 mt-3">{active.length ? `${names.join(" and ")} links, made for your bookings` : "Your video call connections"}</h1>
          <p className="mt-3 max-w-2xl text-ink-soft">
            {active.length
              ? `Connect your own ${active.map((p) => ACCOUNT_NAMES[p]).join(" or ")} account, and each call you set to use it gets a meeting on that account for every booking, with the link in the buyer's confirmation, reminders and calendar file. Nothing to copy and paste.`
              : view !== null && offered.length === 0
                ? "No video call accounts are connected. These services are currently unavailable."
                : "These services are currently unavailable. You can disconnect an account below. Existing meetings stay with the provider."}
          </p>

          {said?.tone === "ok" ? <ToastOnLoad message={said.text} param="meet" /> : null}
          {said && said.tone !== "ok" ? (
            <p
              className={`notice mt-6 max-w-3xl ${said.tone === "warn" ? "notice-warn" : "notice-error"}`}
              role={said.tone === "error" ? "alert" : "status"}
            >
              {said.text}
            </p>
          ) : null}

          {view === null ? (
            <p className="notice notice-error mt-6" role="alert">
              We could not read your connections just now. Nothing was changed. Try again in a moment.
            </p>
          ) : (
            <MeetingConnections view={view} pin={store.sid ? `?store=${store.sid}` : ""} review={review} tests={tests} disabledProviders={offered.filter((p) => !configured.includes(p))} />
          )}
        </main>
      </StudioStorePin>
    </div>
  );
}
