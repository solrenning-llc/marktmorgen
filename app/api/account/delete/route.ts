import type { NextRequest } from "next/server";
import { ACCOUNT_DELETES_PER_DAY, eraseAccount } from "@/lib/account-erasure";
import { DEVICE_COOKIE, SESSION_COOKIE, isFreshSession, sessionEmail } from "@/lib/auth";
import { essentialLimitState, fromAnotherSite, limited } from "@/lib/request-guard";
import { originFrom } from "@/lib/request-origin";
import { STORE_COOKIE } from "@/lib/studio-route";
import { hasSecondStep, liveSecondStep } from "@/lib/second-step-gate";
import { lockedUntil } from "@/lib/two-step";
import { lockRead } from "@/lib/two-step-unknown";

const PAGE = "/account/data";

/**
 * Deletes the asker's own account (lib/account-erasure.ts), from the form on /account/data.
 *
 * Whose account is always the session's. It cannot be undone, so it needs the box checked, a login from the last
 * FRESH_LOGIN_SECONDS (a session cookie that walked off deletes nothing) and, on an account with a passkey or an app, a
 * login with one of them: an emailed link alone proves only the inbox. What stands in the way is said on the page; a step not confirmed is said as "not all of it", never as done.
 */
export async function POST(request: NextRequest) {
  if (fromAnotherSite(request)) return new Response("forbidden", { status: 403 });
  const headers = new Headers({ "Cache-Control": "no-store" });
  const away = (path: string) => {
    headers.set("Location", `${originFrom(request)}${path}`);
    return new Response(null, { status: 303, headers });
  };
  const id = request.cookies.get(SESSION_COOKIE)?.value;
  let started = false;
  try {
    const email = await sessionEmail(id);
    if (!email) return away("/signin");
    const until = await lockRead(lockedUntil(id), { back: `${originFrom(request)}${PAGE}`, to: "your account" });
    if (until instanceof Response) return until;
    if (until > 0) return away(`${PAGE}?status=delete-locked`);
    const form = await (await limited(request, 1_000)).formData().catch(() => null);
    if (form?.get("sure") !== "yes") return away(`${PAGE}?status=delete-sure`);
    if (!(await isFreshSession(id))) return away(`${PAGE}?status=delete-login`);
    if ((await hasSecondStep(email)) && (await liveSecondStep(email, id)) === null) return away(`${PAGE}?status=delete-step`);
    const room = await essentialLimitState("account-delete", email, ACCOUNT_DELETES_PER_DAY, 86_400);
    if (room !== "within") return away(`${PAGE}?status=${room === "exceeded" ? "delete-limited" : "delete-unread"}`);
    const answer = await eraseAccount(email, () => {
      started = true;
    });
    if (answer !== "done") return away(`${PAGE}?status=delete-${answer}`);
    const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
    // This browser forgets it too: its session, the code that named it, and the store last opened.
    for (const name of [SESSION_COOKIE, DEVICE_COOKIE, STORE_COOKIE]) headers.append("Set-Cookie", `${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure}`);
    return away("/signin?status=account-deleted");
  } catch {
    // A fixed label only: an address or a provider's words are never written to the log (rule 30).
    console.error("an account could not be deleted, or not all of it");
    if (!started) return away(`${PAGE}?status=delete-unread`);
    // Its own session may be one of what went: the page would send this browser to log in with nothing said.
    const still = await sessionEmail(id).catch(() => "unknown");
    return away(still ? `${PAGE}?status=delete-partly` : "/signin?status=account-partly");
  }
}
