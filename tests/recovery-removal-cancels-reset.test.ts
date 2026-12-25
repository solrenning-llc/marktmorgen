/**
 * Taking the recovery address away (or replacing it) calls off a pending
 * request to turn two-step login off (lib/two-step.ts enterLocked, resetIfDue).
 *
 * Somebody who can read the recovery inbox gets in without the second step:
 * a locked session opens and two-step login is set to turn off RESET_DAYS
 * later. The owner, in a browser that got in with the app's code, takes that
 * recovery address away from the studio. Before this test, the day stayed
 * set: on it two-step login turned off and the locked session opened
 * everything, although the way in it came through had been revoked. Now the
 * removal, made from a session that holds the second step, calls the day
 * off and logs out the browsers let in without it, as Cancel does.
 *
 * Synthetic accounts, Redis stand-in, emails caught here.
 */
import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { emailForSession, openSession } from "@/lib/auth";
import { RESET_DAYS, cancelReset, enterLocked, finishSetup, holdSignIn, lockedUntil, resetIfDue, sendRescue, spendRescue, startSetup, twoStepOn, twoStepStatus } from "@/lib/two-step";
import { keepRecoveryAddress, recoveryAddress, sendLostEmailLink, spendLostEmailLink } from "@/lib/recovery-address";
import { base32Decode, codeAt, STEP_SECONDS } from "@/lib/totp";
import { POST as recoveryRoute } from "@/app/api/auth/recovery-address/route";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.NIMBUS_DATA_KEY ??= "tests-only-not-a-real-deployment-secret";
// A synthetic key the Resend fixture knows (tests/resend-fixture-credentials.ts), the one reset-notices uses.
process.env.RESEND_API_KEY = "re_test_reset_notices_only_a_stand_in";
type Mail = { to: string; subject: string; text: string };
const mails: Mail[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  if (String(input).includes("resend")) {
    const body = JSON.parse(String(init?.body ?? "{}")) as { to?: string | string[]; subject?: string; text?: string };
    mails.push({ to: Array.isArray(body.to) ? body.to[0] : String(body.to ?? ""), subject: String(body.subject ?? ""), text: String(body.text ?? "") });
    return new Response(JSON.stringify({ id: "email_1" }), { status: 200 });
  }
  return new Response("{}", { status: 404 });
}) as typeof fetch;

const ORIGIN = "https://marktmorgen.com";
const hex = (value: string) => createHash("sha256").update(value).digest("hex");
const SETUP = "c".repeat(64);
const nowCode = (secret: string) => codeAt(base32Decode(secret)!, Math.floor(Date.now() / 1000 / STEP_SECONDS));
const linkTo = (to: string, path: string) => new RegExp(`${path}\\?token=([0-9a-f]{64})`).exec([...mails].reverse().find((m) => m.to === to)?.text ?? "")?.[1] ?? "";
const codeTo = (to: string) => /Your code: (\d{6})/.exec([...mails].reverse().find((m) => m.to === to)?.text ?? "")?.[1] ?? "";
let browsers = 0;
const recovery = async (session: string, body: Record<string, unknown>) => {
  const request = new NextRequest(`${ORIGIN}/api/auth/recovery-address`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: `nl_session=${session}`, "x-forwarded-for": `198.51.100.${browsers++ % 250}` },
    body: JSON.stringify(body),
  });
  const r = await recoveryRoute(request);
  return ((await r.json()) as { ok?: boolean; error?: string }).error ?? "ok";
};
const later = Date.now() + (RESET_DAYS + 1) * 86_400_000;

/** Two-step login on with `backup` as its recovery address, a browser that got in with the app, then a login through the recovery inbox. */
async function attacked(email: string, backup: string): Promise<{ owner: string; locked: string }> {
  const started = await startSetup(email, SETUP, backup);
  if (typeof started === "string") throw new Error(started);
  const finished = await finishSetup(email, SETUP, nowCode(started.secret), codeTo(backup));
  if (typeof finished === "string") throw new Error(finished);
  const owner = await openSession(email, "app");
  const entered = await enterLocked(await holdSignIn(email, true));
  if (!entered) throw new Error("the recovery login did not open");
  return { owner, locked: entered.session };
}

async function main(): Promise<void> {
  redis.clear();

  part("Taking the recovery address away calls off the day two-step login turns off");
  const ANA = "ana-revoke@example.com";
  const ana = await attacked(ANA, "ana-backup@example.org");
  is("the login through the recovery inbox set the day", (await twoStepStatus(ANA)).reset > 0, true);
  is("and its session is locked", (await lockedUntil(ana.locked)) > 0, true);
  is("the owner, with the app's code, takes the recovery address away", await recovery(ana.owner, { action: "remove" }), "ok");
  is("it is gone", await recoveryAddress(ANA), "");
  is("the day is called off", (await twoStepStatus(ANA)).reset, 0);
  is("on the old day two-step login does not turn off", await resetIfDue(ANA, later), false);
  is("it is still on", await twoStepOn(ANA), true);
  is(
    "the owner is told why the request was canceled",
    mails.some((m) => m.to === ANA && m.subject === "Two-step login stays on for your Marktmorgen account" && m.text.startsWith("The recovery address was changed from your studio")),
    true,
  );

  part("Replacing it calls the day off too");
  const BEN = "ben-replace@example.com";
  const ben = await attacked(BEN, "ben-backup@example.org");
  is("a new address is started", await recovery(ben.owner, { action: "start", address: "ben-new@example.org" }), "ok");
  is("and confirmed", await recovery(ben.owner, { action: "confirm", code: codeTo("ben-new@example.org") }), "ok");
  is("the day is called off", (await twoStepStatus(BEN)).reset, 0);
  is("on the old day two-step login does not turn off", [await resetIfDue(BEN, later), await twoStepOn(BEN)], [false, true]);

  part("A locked session cannot take it away to call its own day off");
  const CY = "cy-locked@example.com";
  const cy = await attacked(CY, "cy-backup@example.org");
  is("refused as locked", await recovery(cy.locked, { action: "remove" }), "locked");
  is("the day stays", (await twoStepStatus(CY)).reset > 0, true);

  part("A link mailed to the old recovery address before it was taken away no longer works");
  // A login link mailed to the recovery address, then that address taken away.
  const DEE = "dee-old-link@example.com";
  const dee = await attacked(DEE, "dee-backup@example.org");
  await sendLostEmailLink(DEE, "203.0.113.7", ORIGIN);
  const lost = linkTo("dee-backup@example.org", "signin/lost/confirm");
  is("a login link went to the recovery address", lost.length, 64);
  is("the owner takes the address away", await recovery(dee.owner, { action: "remove" }), "ok");
  is("the link mailed there before opens nothing", await spendLostEmailLink(lost), null);

  const EVE = "eve-old-link@example.com";
  const eve = await attacked(EVE, "eve-backup@example.org");
  await sendLostEmailLink(EVE, "203.0.113.8", ORIGIN);
  const lostEve = linkTo("eve-backup@example.org", "signin/lost/confirm");
  await recovery(eve.owner, { action: "start", address: "eve-new@example.org" });
  is("replaced by a new address", await recovery(eve.owner, { action: "confirm", code: codeTo("eve-new@example.org") }), "ok");
  is("the link mailed to the old one opens nothing", await spendLostEmailLink(lostEve), null);

  const FAY = "fay-rescue@example.com";
  const fay = await attacked(FAY, "fay-backup@example.org");
  is("a rescue link goes to the recovery address", await sendRescue(await holdSignIn(FAY), ORIGIN), "sent");
  const rescue = linkTo("fay-backup@example.org", "signin/rescue");
  is("the owner takes the address away", await recovery(fay.owner, { action: "remove" }), "ok");
  is("the rescue link mailed there before turns nothing off", [await spendRescue(rescue), await twoStepOn(FAY)], [null, true]);

  part("A two-step record from the login's first hours keeps the address as its own");
  const HAL = "hal-old@example.com";
  const HAL_BACKUP = "hal-backup@example.org";
  const old = async (email: string, backup: string) => {
    const { owner } = await attacked(email, backup);
    const key = redis.keys().find((k) => k.startsWith("nl:2fa:") && String(redis.run(["TYPE", k])) === "string" && k.endsWith(hex(`nimbus-2fa:${email}`).slice(0, 40)))!;
    redis.run(["SET", key, JSON.stringify({ ...JSON.parse(String(redis.run(["GET", key]))), backup })]);
    return { owner, key };
  };
  const hal = await old(HAL, HAL_BACKUP);
  redis.run(["DEL", `nl:auth:rec:${hex(`nimbus-rec:${HAL}`).slice(0, 40)}`]);
  is("the studio shows it", (await twoStepStatus(HAL)).backup, "h•••@e•••.org");
  is("a rescue link goes there", await sendRescue(await holdSignIn(HAL), ORIGIN), "sent");
  const halRescue = linkTo(HAL_BACKUP, "signin/rescue");
  const send = redis.pipeline.bind(redis);
  const quiet = console.error;
  console.error = () => {};
  let writes = 0;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    // The first write of the record calls the day off; the second takes the old address out.
    if (commands[0][0] === "EVAL" && commands[0].includes(hal.key) && ++writes === 2) return [0];
    return send(commands);
  }) as typeof redis.pipeline;
  mails.length = 0;
  is("taking it away is not said when it could not be written", [await recovery(hal.owner, { action: "remove" }), writes, mails.some((m) => m.subject.includes("no recovery address"))], ["server_error", 2, false]);
  redis.pipeline = send as typeof redis.pipeline;
  console.error = quiet;
  is("asked again: taken away", [await recovery(hal.owner, { action: "remove" }), (await twoStepStatus(HAL)).backup], ["ok", ""]);
  is("that address is told", mails.filter((m) => m.to === HAL_BACKUP).map((m) => m.subject), ["This is no longer the recovery address of a Marktmorgen account"]);
  is("the link mailed there before turns nothing off", [await spendRescue(halRescue), await twoStepOn(HAL)], [null, true]);
  is("and no other goes there", [await sendRescue(await holdSignIn(HAL), ORIGIN), mails.filter((m) => m.to === HAL_BACKUP).length], ["none", 1]);

  /** The next write of this record that the test picks lands, and its answer is lost. */
  const losing = async <T,>(key: string, which: number, run: () => Promise<T>): Promise<T> => {
    let seen = 0;
    console.error = () => {};
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const replies = await send(commands);
      if (commands[0][0] === "EVAL" && commands[0].includes(key) && ++seen === which) throw new Error("the answer was lost");
      return replies;
    }) as typeof redis.pipeline;
    try {
      return await run();
    } finally {
      redis.pipeline = send as typeof redis.pipeline;
      console.error = quiet;
    }
  };
  const LEA = "lea-lost@example.com";
  const lea = await old(LEA, "lea-backup@example.org");
  redis.run(["DEL", `nl:auth:rec:${hex(`nimbus-rec:${LEA}`).slice(0, 40)}`]);
  mails.length = 0;
  is("taken out, with the answer lost: done, and that address is told", [await losing(lea.key, 2, () => recovery(lea.owner, { action: "remove" })), mails.filter((m) => m.to === "lea-backup@example.org").length], ["ok", 1]);
  const MAX = "max-lost@example.com";
  const max = await old(MAX, "max-backup@example.org");
  const inside = await enterLocked(await holdSignIn(MAX, true));
  is("somebody is in without the second step", (await lockedUntil(inside!.session)) > 0, true);
  mails.length = 0;
  is("the day called off, with the answer lost: done", await losing(max.key, 1, () => cancelReset(MAX, "studio")), true);
  is("they are logged out, and the owner is told", [await emailForSession(inside!.session), mails.filter((m) => m.to === MAX && m.subject.startsWith("Two-step login stays on")).length], [null, 1]);

  const IDA = "ida-old@example.com";
  const ida = await old(IDA, "ida-first@example.org");
  await keepRecoveryAddress(IDA, "ida-newer@example.org");
  mails.length = 0;
  is("with a newer address too, both go", [await recovery(ida.owner, { action: "remove" }), (await twoStepStatus(IDA)).backup, await recoveryAddress(IDA)], ["ok", "", ""]);
  is("and each is told", mails.filter((m) => m.to !== IDA).map((m) => m.to), ["ida-newer@example.org", "ida-first@example.org"]);

  /** Runs `run` with every step that `match` picks failing before it is sent. */
  const failing = async <T,>(match: (commands: (string | number)[][]) => boolean, run: () => Promise<T>): Promise<T> => {
    console.error = () => {};
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (match(commands)) throw new Error("synthetic: nothing answers");
      return send(commands);
    }) as typeof redis.pipeline;
    try {
      return await run();
    } finally {
      redis.pipeline = send as typeof redis.pipeline;
      console.error = quiet;
    }
  };
  const told = (to: string) => mails.filter((m) => m.to === to).length;
  const OLA = "ola-half@example.com";
  const ola = await old(OLA, "ola-first@example.org");
  await keepRecoveryAddress(OLA, "ola-newer@example.org");
  const own = `nl:auth:rec:${hex(`nimbus-rec:${OLA}`).slice(0, 40)}`;
  mails.length = 0;
  is("the account's own cannot be deleted: an error, nobody is told, and both are still there", [await failing((c) => c[0][0] === "DEL" && c[0][1] === own, () => recovery(ola.owner, { action: "remove" })), told("ola-newer@example.org"), told("ola-first@example.org"), await recoveryAddress(OLA)], ["server_error", 0, 0, "ola-newer@example.org"]);
  is("the old one cannot be taken out: an error, and only the one that went is told", [await failing((c) => c[0][0] === "EVAL" && c[0].includes(ola.key), () => recovery(ola.owner, { action: "remove" })), told("ola-newer@example.org"), told("ola-first@example.org")], ["server_error", 1, 0]);
  is("asked again: the old one goes, and is told", [await recovery(ola.owner, { action: "remove" }), told("ola-newer@example.org"), told("ola-first@example.org"), (await twoStepStatus(OLA)).backup], ["ok", 1, 1, ""]);

  const PIA = "pia-new@example.com";
  const pia = await old(PIA, "pia-first@example.org");
  redis.run(["DEL", `nl:auth:rec:${hex(`nimbus-rec:${PIA}`).slice(0, 40)}`]);
  is("replacing an old record's address", [await recovery(pia.owner, { action: "start", address: "pia-second@example.org" }), await recovery(pia.owner, { action: "confirm", code: codeTo("pia-second@example.org") })], ["ok", "ok"]);
  is("tells it once, and the record keeps it no more", [mails.filter((m) => m.to === "pia-first@example.org" && m.subject.startsWith("This is no longer")).length, JSON.parse(String(redis.run(["GET", pia.key]))).backup, await recoveryAddress(PIA)], [1, "", "pia-second@example.org"]);

  part("Somebody being let in at the very moment the owner presses Cancel");
  const QUI = "qui-race@example.com";
  await attacked(QUI, "qui-backup@example.org");
  await cancelReset(QUI, "studio");
  const locks = redis.keys().filter((k) => k.startsWith("nl:auth:rec:until:")).length;
  let pressed: unknown = null;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (pressed === null && commands.some((c) => c[0] === "SADD")) {
      pressed = false;
      pressed = await cancelReset(QUI, "studio");
    }
    return send(commands);
  }) as typeof redis.pipeline;
  console.error = () => {};
  const late = await enterLocked(await holdSignIn(QUI, true));
  redis.pipeline = send as typeof redis.pipeline;
  console.error = quiet;
  is("they are not let in, and no day waits", [pressed, late, (await twoStepStatus(QUI)).reset, redis.keys().filter((k) => k.startsWith("nl:auth:rec:until:")).length - locks], [true, null, 0, 0]);

  part("The day called off, but neither the answer nor the reading back came: asked again, they are logged out");
  const RAY = "ray-lost@example.com";
  const { locked } = await attacked(RAY, "ray-backup@example.org");
  const record = `nl:2fa:${hex(`nimbus-2fa:${RAY}`).slice(0, 40)}`;
  let written = false;
  console.error = () => {};
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (written && commands[0][0] === "GET" && commands[0][1] === record) throw new Error("synthetic: nothing answers");
    const replies = await send(commands);
    if (!written && commands[0][0] === "EVAL" && commands[0].includes(record)) {
      written = true;
      throw new Error("synthetic: the answer was lost");
    }
    return replies;
  }) as typeof redis.pipeline;
  const first = await cancelReset(RAY, "studio").then(() => "said to be canceled", () => "an error");
  redis.pipeline = send as typeof redis.pipeline;
  console.error = quiet;
  mails.length = 0;
  is("an error first", [first, written, await emailForSession(locked)], ["an error", true, RAY]);
  is("then they are logged out, and the owner is told once", [await cancelReset(RAY, "studio"), await emailForSession(locked), mails.filter((m) => m.to === RAY).map((m) => m.subject)], [true, null, ["Browsers let in without your second step were logged out"]]);
  mails.length = 0;
  is("once more: nothing waits, and nobody is written to", [await cancelReset(RAY, "login"), mails.length], [false, 0]);

  part("A link to the address still kept works as before");
  const GUS = "gus-kept@example.com";
  await attacked(GUS, "gus-backup@example.org");
  await sendLostEmailLink(GUS, "203.0.113.9", ORIGIN);
  is("the login link opens the account", await spendLostEmailLink(linkTo("gus-backup@example.org", "signin/lost/confirm")), GUS);
  is("a rescue link turns two-step login off", await sendRescue(await holdSignIn(GUS), ORIGIN), "sent");
  is("and logs in", [await spendRescue(linkTo("gus-backup@example.org", "signin/rescue")), await twoStepOn(GUS)], [GUS, false]);

  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
