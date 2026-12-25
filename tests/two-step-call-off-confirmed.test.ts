/**
 * Somebody who holds only the sign-in email can ask for two-step login to be
 * turned off, and it is, some days later, unless the owner proves the second
 * step meanwhile. That call-off must be confirmed (lib/two-step.ts
 * cancelReset, #4355): when its write is not, the day may still stand, so
 *
 *   - a login with a passkey gets no session, and leaves the browser's own as
 *     it was;
 *   - a login with the app's code gets none either, and its wait stays, so the
 *     next code works;
 *   - the studio's Cancel does not say it was canceled;
 *   - a recovery address is not removed.
 *
 * Asked again once the store answers, each of them goes through and the day is
 * gone. Synthetic accounts and stand-ins only; no email leaves.
 */
import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { POST as callback } from "@/app/api/auth/callback/route";
import { POST as codeRoute } from "@/app/api/auth/code/route";
import { POST as passkeySignIn } from "@/app/api/auth/passkey/signin/route";
import { POST as recoveryRoute } from "@/app/api/auth/recovery-address/route";
import { POST as twoStepRoute } from "@/app/api/auth/two-step/route";
import { emailForSession, openSession } from "@/lib/auth";
import { PASSKEY_COOKIE } from "@/lib/passkeys";
import { keepRecoveryAddress, recoveryAddress } from "@/lib/recovery-address";
import { RESET_DAYS, finishSetup, startSetup, twoStepStatus } from "@/lib/two-step";
import { STEP_SECONDS, base32Decode, codeAt } from "@/lib/totp";
import { done, is, part } from "./check";
import { makePasskey } from "./passkey-world";
import { store as redis } from "./redis-stub";

process.env.NIMBUS_DATA_KEY ??= "tests-only-not-a-real-deployment-secret";
process.env.RESEND_API_KEY = "re_test_second_step_gate_only";
const mails: { to: string; subject: string; text: string }[] = [];
globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body ?? "{}")) as { to?: string | string[]; subject?: string; text?: string };
  mails.push({ to: String([body.to].flat()[0]), subject: String(body.subject), text: String(body.text) });
  return new Response(JSON.stringify({ id: "email_1" }), { status: 200 });
}) as typeof fetch;

const ORIGIN = "https://marktmorgen.com";
const DAY = 86_400_000;
const hex = (value: string) => createHash("sha256").update(value).digest("hex");
const recordOf = (email: string) => `nl:2fa:${hex(`nimbus-2fa:${email}`).slice(0, 40)}`;
const cookieOf = (response: Response, name: string) => (response.headers.get("set-cookie") ?? "").match(new RegExp(`${name}=([^;]*)`))?.[1] ?? "";
const asJson = (path: string, body: unknown, cookie: string) =>
  new NextRequest(`${ORIGIN}${path}`, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body) });
const form = (path: string, fields: Record<string, string>, cookie = "") =>
  new NextRequest(`${ORIGIN}${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(fields) });

/** While set, writing this record under its lock is answered with this in place of what the store says ("throws" for no answer). */
let failing: { key: string; reply: unknown } | null = null;
const send = redis.pipeline.bind(redis);
redis.pipeline = (async (commands: (string | number)[][]) => {
  if (!failing || !commands.some((c) => c[0] === "EVAL" && c.includes(failing!.key) && String(c[1]).includes("fenced-set"))) return send(commands);
  if (failing.reply === "throws") throw new Error("synthetic: the store did not answer");
  return [failing.reply];
}) as typeof redis.pipeline;
async function whileFailing<T>(email: string, reply: unknown, work: () => Promise<T>): Promise<T> {
  const quiet = console.error;
  console.error = () => {};
  failing = { key: recordOf(email), reply };
  try {
    return await work();
  } finally {
    failing = null;
    console.error = quiet;
  }
}

/** An account with the app on, and a request to turn it off waiting. */
async function waiting(email: string): Promise<string[]> {
  const backup = `backup-${email}`;
  const setup = await startSetup(email, "d".repeat(64), backup);
  if (typeof setup === "string") throw new Error(setup);
  const sent = /Your code: (\d{6})/.exec([...mails].reverse().find((m) => m.to === backup)?.text ?? "")?.[1] ?? "";
  const finished = await finishSetup(email, "d".repeat(64), codeAt(base32Decode(setup.secret)!, Math.floor(Date.now() / 1000 / STEP_SECONDS)), sent);
  if (typeof finished === "string") throw new Error(finished);
  const record = JSON.parse(String(redis.run(["GET", recordOf(email)]))) as Record<string, unknown>;
  redis.run(["SET", recordOf(email), JSON.stringify({ ...record, reset: Date.now() + RESET_DAYS * DAY })]);
  return finished.codes;
}
const waits = async (email: string) => (JSON.parse(String(redis.run(["GET", recordOf(email)]))) as { reset: number }).reset > 0;
const told = (email: string) => mails.filter((m) => m.to === email && m.subject === "Two-step login stays on for your Marktmorgen account").length;
const sessionsLeft = () => redis.keys().filter((key) => key.startsWith("nl:auth:session:")).length;

const NOT_KEPT: [string, unknown][] = [["refused (0)", 0], ["answered in another shape", "OK"], ["not answered", "throws"]];

async function main(): Promise<void> {
  redis.clear();

  part("A login with a passkey");
  const PIA = "pia@example.com";
  await waiting(PIA);
  const key = makePasskey(PIA, "cred-pia-1");
  await key.keep();
  const before = await openSession(PIA);
  const login = async () => {
    const options = await passkeySignIn(asJson("/api/auth/passkey/signin", { action: "options" }, ""));
    const { options: asked } = (await options.json()) as { options: { challenge: string } };
    const response = await passkeySignIn(asJson("/api/auth/passkey/signin", { action: "verify", response: key.answer(asked.challenge) }, `${PASSKEY_COOKIE}=${cookieOf(options, PASSKEY_COOKIE)}; nl_session=${before}`));
    return { status: response.status, body: (await response.json()) as { ok: boolean; error?: string }, session: cookieOf(response, "nl_session") };
  };
  for (const [what, reply] of NOT_KEPT) {
    const open = sessionsLeft();
    const out = await whileFailing(PIA, reply, login);
    is(`${what}: refused with no session, to try again`, [out.status, out.body, out.session], [503, { ok: false, error: "server_error" }, ""]);
    is(`${what}: the one it had opened is closed, and the browser's own stays`, [sessionsLeft() - open, await emailForSession(before)], [0, PIA]);
    is(`${what}: the day still stands, and nobody is told otherwise`, [await waits(PIA), told(PIA)], [true, 0]);
  }
  const through = await login();
  is("tried again: let in, and the browser's earlier session is closed", [through.status, through.body.ok, await emailForSession(through.session), await emailForSession(before)], [200, true, PIA, null]);
  is("the day is gone, and the owner told once", [await waits(PIA), (await twoStepStatus(PIA)).on, told(PIA)], [false, true, 1]);

  part("A login with the app's code");
  const CID = "cid@example.com";
  const codes = await waiting(CID);
  const token = hex("cid-link");
  redis.run(["SET", `nl:auth:link:${hex(`nimbus-auth-link:${token}`).slice(0, 40)}`, CID, "EX", 900]);
  const held = cookieOf(await callback(form("/api/auth/callback", { token })), "nl_2fa");
  const typed = async (code: string) => {
    const response = await codeRoute(form("/api/auth/code", { code }, `nl_2fa=${held}`));
    return { to: new URL(response.headers.get("location") ?? "", ORIGIN), session: cookieOf(response, "nl_session") };
  };
  for (const [i, [what, reply]] of NOT_KEPT.entries()) {
    // The write that spends the code goes through; the next one, which calls the day off, does not.
    const code = codes[i];
    let writes = 0;
    const plain = redis.pipeline;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (!commands.some((c) => c[0] === "EVAL" && c.includes(recordOf(CID)) && String(c[1]).includes("fenced-set"))) return send(commands);
      writes += 1;
      if (writes === 1) return send(commands);
      if (reply === "throws") throw new Error("synthetic: the store did not answer");
      return [reply];
    }) as typeof redis.pipeline;
    const quiet = console.error;
    console.error = () => {};
    const out = await typed(code);
    console.error = quiet;
    redis.pipeline = plain;
    is(`${what}: no session, asked for the next code`, [out.session, out.to.pathname, out.to.searchParams.get("status")], ["", "/signin/code", "unknown"]);
    is(`${what}: the day still stands, and nobody is told otherwise`, [writes, await waits(CID), told(CID)], [2, true, 0]);
  }
  const inside = await typed(codes[3]);
  is("the next code on the same page: let in, and the day is gone", [inside.to.pathname, await emailForSession(inside.session), await waits(CID), told(CID)], ["/studio", CID, false, 1]);
  is("the wait is spent then", (await typed(codes[4])).to.pathname, "/signin");

  part("Cancel, in the studio");
  const ADA = "ada@example.com";
  await waiting(ADA);
  const studio = await openSession(ADA, "app");
  const cancel = async () => {
    const response = await twoStepRoute(asJson("/api/auth/two-step", { action: "cancel" }, `nl_session=${studio}`));
    return [response.status, await response.json()];
  };
  for (const [what, reply] of NOT_KEPT) {
    is(`${what}: never said to be canceled`, await whileFailing(ADA, reply, cancel), [500, { ok: false, error: "server_error" }]);
    is(`${what}: the day still stands`, [await waits(ADA), told(ADA)], [true, 0]);
  }
  is("tried again: canceled", [await cancel(), await waits(ADA), told(ADA)], [[200, { ok: true, loggedOut: true }], false, 1]);
  is("nothing waiting: canceled again says the same, and tells nobody twice", [await cancel(), told(ADA)], [[200, { ok: true, loggedOut: true }], 1]);

  part("Taking a recovery address off");
  const BEA = "bea@example.com";
  await waiting(BEA);
  await keepRecoveryAddress(BEA, "bea-rec@example.org");
  const bea = await openSession(BEA, "app");
  const remove = async () => (await recoveryRoute(asJson("/api/auth/recovery-address", { action: "remove" }, `nl_session=${bea}`))).status;
  is("not called off: the address stays", [await whileFailing(BEA, 0, remove), await recoveryAddress(BEA), await waits(BEA)], [500, "bea-rec@example.org", true]);
  is("tried again: both go", [await remove(), await recoveryAddress(BEA), await waits(BEA)], [200, "", false]);
  done();
}

main().catch((error) => { console.error(error); process.exit(1); });
