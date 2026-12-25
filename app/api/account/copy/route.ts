import type { NextRequest } from "next/server";
import { ACCOUNT_COPIES_PER_DAY, accountCopy } from "@/lib/account-copy";
import { SESSION_COOKIE, isFreshSession, sessionEmail } from "@/lib/auth";
import { essentialLimitState, fromAnotherSite } from "@/lib/request-guard";
import { originFrom } from "@/lib/request-origin";
import { hasSecondStep, liveSecondStep } from "@/lib/second-step-gate";
import { lockedUntil } from "@/lib/two-step";
import { lockRead } from "@/lib/two-step-unknown";

/**
 * The copy of what the asker's own account keeps, as a file (lib/account-copy.ts), from the button on /account/data.
 *
 * Whose copy is always the session's, never anything the request names. A session let in without its second step may not
 * take data out (lib/two-step.ts LOCKED_NEEDS, "export"), so it waits here too. Whatever cannot be read is said on the
 * page, and no file is given: a copy with a part missing is never handed over as the whole.
 *
 * An old session, or an emailed link on an account with a second step, gets the recovery address hidden, and is told so.
 */
export async function POST(request: NextRequest) {
  if (fromAnotherSite(request)) return new Response("forbidden", { status: 403 });
  const away = (path: string) => new Response(null, { status: 303, headers: { Location: `${originFrom(request)}${path}`, "Cache-Control": "no-store" } });
  const id = request.cookies.get(SESSION_COOKIE)?.value;
  try {
    const email = await sessionEmail(id);
    if (!email) return away("/signin");
    const until = await lockRead(lockedUntil(id), { back: `${originFrom(request)}/account/data`, to: "your account" });
    if (until instanceof Response) return until;
    if (until > 0) return away("/account/data?status=locked");
    const room = await essentialLimitState("account-copy", email, ACCOUNT_COPIES_PER_DAY, 86_400);
    if (room !== "within") return away(`/account/data?status=${room === "exceeded" ? "limited" : "unread"}`);
    const proven = (await isFreshSession(id)) && (!(await hasSecondStep(email)) || (await liveSecondStep(email, id)) !== null);
    return new Response(`${JSON.stringify(await accountCopy(email, proven), null, 2)}\n`, {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": 'attachment; filename="marktmorgen-account.json"',
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Robots-Tag": "noindex",
      },
    });
  } catch {
    // A fixed label only: an address or a provider's words are never written to the log (rule 30).
    console.error("an account's copy could not be made");
    return away("/account/data?status=unread");
  }
}
