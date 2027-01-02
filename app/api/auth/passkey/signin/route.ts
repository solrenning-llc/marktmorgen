import type { NextRequest } from "next/server";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { DEVICE_COOKIE, SESSION_COOKIE, endSession, isMoving, noteSignIn, openSession, sessionCookie } from "@/lib/auth";
import { LockBusyError } from "@/lib/redis-lock";
import { repairMove } from "@/lib/move-repair";
import { isRedisConfigured } from "@/lib/redis";
import { UnknownReplyError } from "@/lib/redis-reply";
import { clientAddress, fromAnotherSite, limited, withinLimit, unknownLimit } from "@/lib/request-guard";
import { PASSKEY_COOKIE, listPasskeys, pendingRemoval, signInOptions, signInWith, unlessSetToGo } from "@/lib/passkeys";
import { cancelReset, endRecoveryAccess, resetWaits } from "@/lib/two-step";

const MAX_BODY_BYTES = 16_000;
/** Tries one browser may make in ten minutes. */
const TRIES = 20;

/**
 * Logging in with a passkey, from /signin (lib/passkeys.ts):
 *
 *   { action: "options" }             what the browser needs to offer its
 *                                     passkeys, with a cookie tying the
 *                                     answer to this browser for 5 minutes
 *   { action: "verify", response }    the answer; a session opens if it holds
 *
 * The answer never says whether an address has an account, because none is
 * typed: the passkey itself says whose it is, or nothing happens.
 */
export async function POST(request: NextRequest) {
  if (fromAnotherSite(request)) return Response.json({ ok: false, error: "forbidden" }, { status: 403 });
  if (!isRedisConfigured()) return Response.json({ ok: false, error: "unavailable" }, { status: 503 });

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await (await limited(request, MAX_BODY_BYTES)).json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("shape");
    body = parsed as Record<string, unknown>;
  } catch {
    return Response.json({ ok: false, error: "invalid" }, { status: 400 });
  }
  const room = await withinLimit("passkey", clientAddress(request), TRIES, 10 * 60).catch(unknownLimit);
  // A count that could not be read is never "too many tries" (rule 24).
  if (room === "unknown") return Response.json({ ok: false, error: "unavailable" }, { status: 503 });
  if (!room) {
    return Response.json({ ok: false, error: "rate_limited" }, { status: 429 });
  }
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";

  try {
    if (body.action === "options") {
      const { options, nonce } = await signInOptions();
      const response = Response.json({ ok: true, options }, { headers: { "Cache-Control": "no-store" } });
      response.headers.append("Set-Cookie", `${PASSKEY_COOKIE}=${nonce}; Path=/api/auth/passkey; Max-Age=300; HttpOnly; SameSite=Strict${secure}`);
      return response;
    }
    if (body.action === "verify") {
      const nonce = request.cookies.get(PASSKEY_COOKIE)?.value ?? "";
      const answer = body.response as AuthenticationResponseJSON | undefined;
      const signed = answer && typeof answer === "object" ? await signInWith(nonce, answer) : null;
      const email = signed?.email ?? null;
      if (!signed || !email) return Response.json({ ok: false, error: "not_recognised" }, { status: 401 });
      // A move left broken is repaired before any session opens, as at every other login (lib/move-repair.ts):
      // nobody gets into a copy of the store the repair is about to settle. When the repair moved this passkey
      // to the address that holds the store, the person is asked to try again, and lands there.
      // Only a move that is settled lets a session open, as at the emailed link and the recovery
      // (lib/signin-finish.ts, app/api/auth/lost/confirm): repairMove answers false on purpose while a move is still
      // running, cannot be told apart or holds ways in on both sides, and a repair that fails counts as one that did not.
      const blocked = (await isMoving(email)) && !(
        (await repairMove(email).catch(() => {
          console.error("repairing a broken move failed");
          return false;
        })) && !(await isMoving(email))
      );
      if (blocked || !(await listPasskeys(email)).some((p) => p.id === signed.id)) return Response.json({ ok: false, error: "busy" }, { status: 503 });

      // Opened with its second step: a passkey (lib/auth.ts SecondStep), which a team that asks for one reads (lib/team.ts).
      const id = await openSession(email, "passkey", signed.id);
      // Removed between its check and this session (its wait ran out, applied here first, or it was removed
      // in the studio): the session it would have opened is closed again, as the removal closes what it opened.
      // What could not be read here (CX-123 rule 24) closes the session it would have opened, as a refusal does:
      // the error below answers without a session cookie, and no session is left open behind it.
      let waiting: Awaited<ReturnType<typeof pendingRemoval>>;
      let listed: boolean;
      try {
        waiting = await pendingRemoval(email);
        listed = (await listPasskeys(email)).some((p) => p.id === signed.id);
      } catch (error) {
        await endSession(id).catch(() => console.error("closing a passkey session that could not be checked failed"));
        throw error;
      }
      if (!listed) {
        await endSession(id);
        return Response.json({ ok: false, error: "not_recognised" }, { status: 401 });
      }
      // A passkey is the second step: a pending request to turn two-step login off is called off, and what
      // the recovery address opened is closed (lib/two-step.ts). Not by a passkey that is itself set to be
      // removed (owner C3-88): whoever holds it may not be its owner, so it calls off nothing at all, not its
      // own removal, not another passkey's (two passkeys set to be removed never keep each other), not the
      // app's reset, not what the recovery address opened; and the session it opens has no second step
      // (lib/second-step-gate.ts liveSecondStep).
      // Read under the account's lock as it was checked (lib/passkeys.ts signInWith), or set to go since.
      // No login calls a passkey removal off, this one included: only "Keep it" does (lib/passkeys.ts).
      // Checked again under the account's lock, held while it runs (lib/passkeys.ts unlessSetToGo).
      const doomed = signed.doomed || waiting?.ids.includes(signed.id) === true;
      if (!doomed) {
        const ran = await unlessSetToGo(email, signed.id, async () => {
          await cancelReset(email, "login").catch(() => console.error("calling off a two-step reset failed"));
          await endRecoveryAccess(email).catch(() => console.error("closing a recovery login failed"));
        }).catch(() => {
          console.error("calling off a two-step reset failed");
          return true;
        });
        // Still waiting, or not known, it would turn two-step login off on its day although its owner logged in (#4355):
        // the session just opened is closed, and the next login tries again.
        try {
          if (ran && (await resetWaits(email))) throw new UnknownReplyError("calling off a two-step reset");
        } catch (error) {
          await endSession(id).catch(() => console.error("closing a passkey session whose second step was not applied failed"));
          throw error;
        }
      }
      // As with the emailed link: whatever session this browser held before
      // is closed, and only the new one is kept.
      const previous = request.cookies.get(SESSION_COOKIE)?.value;
      if (previous && previous !== id) await endSession(previous);
      const response = Response.json({ ok: true, next: "/studio" });
      response.headers.append("Set-Cookie", sessionCookie(id));
      response.headers.append("Set-Cookie", `${PASSKEY_COOKIE}=; Path=/api/auth/passkey; Max-Age=0; HttpOnly; SameSite=Strict${secure}`);
      response.headers.append(
        "Set-Cookie",
        await noteSignIn(email, request.cookies.get(DEVICE_COOKIE)?.value, "passkey", request.headers.get("user-agent") ?? ""),
      );
      return response;
    }
    return Response.json({ ok: false, error: "invalid" }, { status: 400 });
  } catch (error) {
    // Another change to the same passkeys held them past the wait (lib/passkeys.ts): said so, to try again.
    if (error instanceof LockBusyError) return Response.json({ ok: false, error: "busy" }, { status: 503 });
    // A record that could not be read in its exact shape, or a change to it not confirmed (CX-123 rule 24): the login is refused, no
    // session is opened, and the person is told, without detail, that it failed on our side and to try again.
    if (error instanceof UnknownReplyError) {
      console.error("logging in with a passkey was refused: a record could not be read, or a change to it not confirmed");
      return Response.json({ ok: false, error: "server_error" }, { status: 503 });
    }
    console.error("logging in with a passkey failed");
    return Response.json({ ok: false, error: "server_error" }, { status: 500 });
  }
}
