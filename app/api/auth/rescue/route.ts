import type { NextRequest } from "next/server";
import { pendingRemoval } from "@/lib/passkeys";
import { originFrom } from "@/lib/request-origin";
import { DEVICE_COOKIE, SESSION_COOKIE, endSession, noteSignIn, sessionCookie } from "@/lib/auth";
import { HOLD_SECONDS, TWO_STEP_COOKIE, holdSignIn, spendRescue, twoStepOn } from "@/lib/two-step";
import { fromAnotherSite, limited } from "@/lib/request-guard";
import { openSessionWhile } from "@/lib/session-while";

/**
 * The tap on /signin/rescue: spends the link sent to the recovery address,
 * turns two-step login off and opens the session (lib/two-step.ts spendRescue).
 */
export async function POST(request: NextRequest) {
  const origin = originFrom(request);
  if (fromAnotherSite(request)) return new Response("forbidden", { status: 403 });
  const away = (path: string) => new Response(null, { status: 303, headers: { Location: `${origin}${path}`, "Cache-Control": "no-store" } });

  let token = "";
  try {
    const form = await (await limited(request, 2_000)).formData();
    const value = form.get("token");
    token = typeof value === "string" ? value : "";
  } catch {
    return away("/signin?status=expired");
  }

  let email: string | null = null;
  try {
    email = await spendRescue(token);
  } catch {
    console.error("using a recovery-address link failed");
    // Not known (CX-123 rule 24): the link may be spent and two-step login off, so it is never called expired.
    // Nothing was opened; a fresh link logs in either way (with the app's code or a new rescue link if it is still on).
    return away("/signin?status=login-unknown");
  }
  if (!email) return away("/signin?status=expired");

  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  const noWait = `${TWO_STEP_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure}`;
  let sessionId = "";
  try {
    const previous = request.cookies.get(SESSION_COOKIE)?.value;
    if (previous) await endSession(previous);
    // Two-step login turned on again in another browser after this link turned it off: the session just opened is
    // taken back and the login waits for the new app's code (#4142, lib/session-while.ts).
    const address = email;
    const opened = await openSessionWhile(address, async () => !(await twoStepOn(address)));
    if (opened === null) {
      // Told as a login through the recovery address: that address cannot turn the new app off with a second link.
      const response = away("/signin/code");
      response.headers.append("Set-Cookie", `${TWO_STEP_COOKIE}=${await holdSignIn(address, true)}; Path=/; Max-Age=${HOLD_SECONDS}; HttpOnly; SameSite=Lax${secure}`);
      return response;
    }
    sessionId = opened;
    // A passkey removal whose days are over is applied at every login (lib/passkeys.ts).
    await pendingRemoval(email).catch(() => console.error("applying a passkey removal failed"));
    const response = away("/studio#two-step");
    response.headers.append("Set-Cookie", sessionCookie(sessionId));
    response.headers.append("Set-Cookie", noWait);
    response.headers.append("Set-Cookie", await noteSignIn(email, request.cookies.get(DEVICE_COOKIE)?.value, "link", request.headers.get("user-agent") ?? ""));
    return response;
  } catch {
    console.error("logging in after turning two-step login off failed");
    // The link is spent and turned two-step login off, but no session could be confirmed, or not whether it was turned
    // on again since (CX-123 rule 24): nothing is handed out (one opened before the failure is closed), the waiting
    // login's cookie goes, and a fresh emailed link logs in, asking for a code only if it is on again (/signin
    // login-unknown), never an error page.
    if (sessionId) await endSession(sessionId).catch(() => console.error("closing a login that could not be finished failed"));
    const response = away("/signin?status=login-unknown");
    response.headers.append("Set-Cookie", noWait);
    return response;
  }
}
