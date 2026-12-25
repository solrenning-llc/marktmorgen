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
 * A two-step record made on 13 October 2026, before the address had a key of
 * its own, kept it on itself (`backup`). Taking the address away or replacing
 * it takes that one off too: left there, it was read as the recovery address
 * again, and a link to it turned two-step login off (#3951).
 *
 * Synthetic accounts, Redis stand-in, emails caught here.
 */
import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { markBrokenMove, openSession, sendMoveLink } from "@/lib/auth";
import { POST as moveRoute } from "@/app/api/auth/move/route";
import { repairMove } from "@/lib/move-repair";
import { claimHandle } from "@/lib/store";
import { RESET_DAYS, enterLocked, finishSetup, holdSignIn, lockedUntil, moveTwoStep, recoveryAddressOf, resetIfDue, sendRescue, spendRescue, startSetup, turnOff, twoStepOn, twoStepStatus } from "@/lib/two-step";
import { UnknownReplyError } from "@/lib/redis-reply";
import { moveRecoveryAddress, recoveryAddress, sendLostEmailLink, spendLostEmailLink } from "@/lib/recovery-address";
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
async function attacked(email: string, backup: string): Promise<{ owner: string; locked: string; secret: string }> {
  const started = await startSetup(email, SETUP, backup);
  if (typeof started === "string") throw new Error(started);
  const finished = await finishSetup(email, SETUP, nowCode(started.secret), codeTo(backup));
  if (typeof finished === "string") throw new Error(finished);
  const owner = await openSession(email, "app");
  const entered = await enterLocked(await holdSignIn(email, true));
  if (!entered) throw new Error("the recovery login did not open");
  return { owner, locked: entered.session, secret: started.secret };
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

  part("An address kept by an old two-step record goes too");
  const sha = (value: string) => createHash("sha256").update(value).digest("hex");
  const recordKey = (email: string) => `nl:2fa:${sha(`nimbus-2fa:${email}`).slice(0, 40)}`;
  const addressKey = (email: string) => `nl:auth:rec:${sha(`nimbus-rec:${email}`).slice(0, 40)}`;
  /** The account as it was before the address had a key of its own: the address is on the record, or on both when `both`. */
  const old = async (email: string, kept: string, both = false) => {
    const [raw] = await redis.pipeline([["GET", recordKey(email)]]);
    await redis.pipeline([["SET", recordKey(email), JSON.stringify({ ...(JSON.parse(String(raw)) as object), backup: kept })], ...(both ? [] : [["DEL", addressKey(email)]])]);
  };
  const record = async (email: string) => JSON.parse(String((await redis.pipeline([["GET", recordKey(email)]]))[0])) as { s: string; codes: string[]; backup: string };
  const told = (to: string) => mails.filter((m) => m.to === to && m.subject === "This is no longer the recovery address of a Marktmorgen account").length;

  const HAL = "hal-old@example.com";
  const hal = await attacked(HAL, "hal-backup@example.org");
  await old(HAL, "hal-backup@example.org");
  const before = await record(HAL);
  is("the address on the record is the one in use", (await twoStepStatus(HAL)).backup !== "", true);
  await sendRescue(await holdSignIn(HAL), ORIGIN);
  const halLink = linkTo("hal-backup@example.org", "signin/rescue");
  is("the owner takes the address away", await recovery(hal.owner, { action: "remove" }), "ok");
  is("none is in use any more, and that address is told once", [(await twoStepStatus(HAL)).backup, told("hal-backup@example.org")], ["", 1]);
  is("a link mailed there before turns nothing off, and none is mailed now", [await spendRescue(halLink), await sendRescue(await holdSignIn(HAL), ORIGIN), await twoStepOn(HAL)], [null, "none", true]);
  const after = await record(HAL);
  is("the app and the recovery codes are as they were", [after.s, after.codes], [before.s, before.codes]);

  const IVY = "ivy-old@example.com";
  const ivy = await attacked(IVY, "ivy-backup@example.org");
  await old(IVY, "ivy-backup@example.org");
  await recovery(ivy.owner, { action: "start", address: "ivy-new@example.org" });
  is("replaced by a new address", await recovery(ivy.owner, { action: "confirm", code: codeTo("ivy-new@example.org") }), "ok");
  is("the old one is told once and is off the record", [told("ivy-backup@example.org"), (await record(IVY)).backup], [1, ""]);
  is("the new one, taken away, leaves none", [await recovery(ivy.owner, { action: "remove" }), (await twoStepStatus(IVY)).backup, told("ivy-new@example.org")], ["ok", "", 1]);

  const JOY = "joy-old@example.com";
  const joy = await attacked(JOY, "joy-now@example.org");
  await old(JOY, "joy-first@example.org", true);
  is("with a newer one in use, both go", [await recovery(joy.owner, { action: "remove" }), (await twoStepStatus(JOY)).backup, (await record(JOY)).backup], ["ok", "", ""]);
  is("each of the two is told, once", [told("joy-now@example.org"), told("joy-first@example.org")], [1, 1]);

  const KAI = "kai-old@example.com";
  const kai = await attacked(KAI, "kai-backup@example.org");
  await old(KAI, "kai-backup@example.org");
  const pipeline = redis.pipeline.bind(redis);
  // The database does not take the write that takes the address off the record.
  await recovery(kai.owner, { action: "start", address: "kai-new@example.org" });
  let armed = true;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (armed && commands.some((c) => c[0] === "EVAL" && c.includes(recordKey(KAI)) && c.some((v) => typeof v === "string" && v.includes('"backup":""')))) throw new UnknownReplyError("the record");
    return pipeline(commands);
  }) as typeof redis.pipeline;
  is("when it cannot be taken off, removing is not said as done and nobody is told", [await recovery(kai.owner, { action: "remove" }), told("kai-backup@example.org"), (await record(KAI)).backup], ["server_error", 0, "kai-backup@example.org"]);
  is("a new address is still kept, since it is the one read first", [await recovery(kai.owner, { action: "confirm", code: codeTo("kai-new@example.org") }), await recoveryAddress(KAI)], ["ok", "kai-new@example.org"]);
  armed = false;
  is("asked again, removing takes both, and the first is told at last", [await recovery(kai.owner, { action: "remove" }), (await twoStepStatus(KAI)).backup, told("kai-backup@example.org")], ["ok", "", 1]);

  const LEO = "leo-old@example.com";
  const leo = await attacked(LEO, "leo-backup@example.org");
  await old(LEO, "leo-backup@example.org");
  // The write lands and its answer is lost.
  redis.pipeline = (async (commands: (string | number)[][]) => {
    const replies = await pipeline(commands);
    if (commands.some((c) => c[0] === "EVAL" && c.includes(recordKey(LEO)) && c.some((v) => typeof v === "string" && v.includes('"backup":""')))) throw new UnknownReplyError("the record");
    return replies;
  }) as typeof redis.pipeline;
  is("taken off with the answer lost, it is said as done and the address is told", [await recovery(leo.owner, { action: "remove" }), (await twoStepStatus(LEO)).backup, told("leo-backup@example.org")], ["ok", "", 1]);

  const MIA = "mia-old@example.com";
  const mia = await attacked(MIA, "mia-backup@example.org");
  await old(MIA, "mia-backup@example.org");
  // With no address of its own key, there is nothing more to delete, so nothing after the record can fail.
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands.some((c) => c[0] === "DEL" && c.includes(addressKey(MIA)))) throw new UnknownReplyError("the delete");
    return pipeline(commands);
  }) as typeof redis.pipeline;
  is("the only one, on the record, goes and is told whatever a delete would answer", [await recovery(mia.owner, { action: "remove" }), (await twoStepStatus(MIA)).backup, told("mia-backup@example.org")], ["ok", "", 1]);
  redis.pipeline = pipeline;

  const NIA = "nia-old@example.com";
  const nia = await attacked(NIA, "nia-one@example.org");
  await old(NIA, "nia-first@example.org", true);
  await recovery(nia.owner, { action: "start", address: "nia-two@example.org" });
  is("replaced while the record keeps an earlier one: both are told, once", [await recovery(nia.owner, { action: "confirm", code: codeTo("nia-two@example.org") }), told("nia-one@example.org"), told("nia-first@example.org"), told("nia-two@example.org")], ["ok", 1, 1, 0]);
  await recovery(nia.owner, { action: "start", address: "nia-two@example.org" });
  is("the same address confirmed again was not replaced: it is not told so", [await recovery(nia.owner, { action: "confirm", code: codeTo("nia-two@example.org") }), told("nia-two@example.org")], ["ok", 0]);
  // The delete lands and its answer is lost; then one that does not land.
  let lands = true;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (!commands.some((c) => c[0] === "DEL" && c.includes(addressKey(NIA)))) return pipeline(commands);
    if (lands) await pipeline(commands);
    throw new UnknownReplyError("the delete");
  }) as typeof redis.pipeline;
  is("a delete that landed unanswered is said as done, and the address is told", [await recovery(nia.owner, { action: "remove" }), told("nia-two@example.org"), await recoveryAddress(NIA)], ["ok", 1, ""]);
  lands = false;
  await pipeline([["SET", addressKey(NIA), "nia-three@example.org"]]);
  is("one that did not land is not said as done", [await recovery(nia.owner, { action: "remove" }), told("nia-three@example.org")], ["server_error", 0]);
  redis.pipeline = pipeline;

  part("Turning two-step login off never takes the only way back in with it");
  /** Turns it off in each of the three ways; the record goes only once its address is kept under its own key. */
  const turns: [string, (email: string, address: string, secret: string) => Promise<unknown>][] = [
    ["the day of a request", (email) => resetIfDue(email, later)],
    ["the link sent to it", async (email, address) => { await sendRescue(await holdSignIn(email), ORIGIN); return (await spendRescue(linkTo(address, "signin/rescue"))) === email; }],
    ["a code in the studio", async (email, _address, secret) => (await turnOff(email, codeAt(base32Decode(secret)!, Math.floor(Date.now() / 1000 / STEP_SECONDS) + 1)).catch(() => "")) === "app"],
  ];
  for (const [n, [how, off]] of turns.entries()) {
    const email = `sol${n}-old@example.com`;
    const address = `sol${n}-backup@example.org`;
    const { secret } = await attacked(email, address);
    await old(email, address);
    is(`${how}: it is off and the address is still the way back in`, [await off(email, address, secret), await twoStepOn(email), await recoveryAddressOf(email)], [true, false, address]);
    const other = `tia${n}-old@example.com`;
    const second = await attacked(other, `tia${n}-backup@example.org`);
    await old(other, `tia${n}-backup@example.org`);
    redis.pipeline = (async (commands: (string | number)[][]) => (commands.some((c) => c[0] === "SET" && c[1] === addressKey(other)) ? commands.map(() => 0) : pipeline(commands))) as typeof redis.pipeline;
    is(`${how}: an address that is not confirmed as kept leaves it on`, [await off(other, `tia${n}-backup@example.org`, second.secret), await twoStepOn(other), await recoveryAddressOf(other)], [false, true, `tia${n}-backup@example.org`]);
    redis.pipeline = pipeline;
  }
  const UMA = "uma-old@example.com";
  await attacked(UMA, "uma-now@example.org");
  await old(UMA, "uma-first@example.org", true);
  is("a newer one in use is never written over", [await turns[0][1](UMA, "", ""), await recoveryAddress(UMA)], [true, "uma-now@example.org"]);

  part("Moving the sign-in address to the recovery address leaves none, on an old record either");
  /** The account's two-step login and recovery address moved to `to`, as app/api/auth/move does. */
  const moved = async (from: string, to: string) => {
    await moveTwoStep(from, to);
    await moveRecoveryAddress(from, to);
    return [await twoStepOn(to), await recoveryAddressOf(to)];
  };
  await attacked("ned-old@example.com", "ned-now@example.org");
  await old("ned-old@example.com", "ned-first@example.org", true);
  is("the older one does not come back into use", await moved("ned-old@example.com", "ned-now@example.org"), [true, ""]);
  await attacked("oda-old@example.com", "oda-backup@example.org");
  await old("oda-old@example.com", "oda-backup@example.org");
  is("the sign-in inbox is never its own recovery address", await moved("oda-old@example.com", "oda-backup@example.org"), [true, ""]);
  await attacked("pia-old@example.com", "pia-backup@example.org");
  await old("pia-old@example.com", "pia-backup@example.org");
  is("moved to another inbox, the one on the record goes along", await moved("pia-old@example.com", "pia-new@example.com"), [true, "pia-backup@example.org"]);
  is("and the one the inbox moved to is not shown as a way back in", (await twoStepStatus("oda-backup@example.org")).backup, "");
  await attacked("quin-old@example.com", "quin-backup@example.org");
  await old("quin-old@example.com", "quin-backup@example.org");
  await moveTwoStep("quin-old@example.com", "quin-backup@example.org");
  await moveTwoStep("quin-backup@example.org", "quin-old@example.com", true);
  is("a move that is taken back leaves the way back in as it was", await recoveryAddressOf("quin-old@example.com"), "quin-backup@example.org");
  is("an inbox the account leaves later is no way back in", await moved("oda-backup@example.org", "oda-third@example.com"), [true, ""]);

  // The real tap on the move's link, to the address the old record keeps; the store's own lock, taken once the ways in
  // have moved, fails, so everything is put back.
  const VAL = "val-old@example.com";
  const val = await attacked(VAL, "val-backup@example.org");
  await old(VAL, "val-backup@example.org");
  await claimHandle(VAL, "val-old", "Val", "");
  await sendMoveLink(VAL, "val-backup@example.org", ORIGIN, val.owner);
  let locks = 1;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    const c = commands[0];
    if (locks && c?.[0] === "SET" && c.includes("NX") && c.includes(15)) {
      locks = 0;
      throw new Error("store lock busy (made up)");
    }
    return pipeline(commands);
  }) as typeof redis.pipeline;
  const tapped = await moveRoute(new NextRequest(`${ORIGIN}/api/auth/move`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: linkTo("val-backup@example.org", "confirm-move") }).toString() }));
  redis.pipeline = pipeline;
  is("a move to it that fails midway leaves the way back in as it was", [tapped.headers.get("location"), await twoStepOn(VAL), await recoveryAddressOf(VAL)], [`${ORIGIN}/signin?status=move-error`, true, "val-backup@example.org"]);

  /** A broken move from the backup inbox, its store at `home` and its two-step login at the other address, repaired. */
  const repaired = async (n: number, forward: boolean) => {
    const [from, to] = [`rex${n}-backup@example.org`, `rex${n}-new@example.com`];
    const [home, away] = forward ? [to, from] : [from, to];
    await attacked(away, `rex${n}-other@example.org`);
    await old(away, away);
    await claimHandle(home, `rex-${n}`, "Rex", "");
    await markBrokenMove(from, to);
    const done = await repairMove(from);
    return [done, await twoStepOn(home), (await record(home)).backup === away];
  };
  is("a repair that finishes the move leaves that inbox behind, and one that takes it back keeps the record as it was", [await repaired(1, true), await repaired(2, false)], [[true, true, false], [true, true, true]]);

  part("The way back in that the studio shows for an old record really lets the owner in");
  const RIA = "ria-old@example.com";
  const ria = await attacked(RIA, "ria-backup@example.org");
  await old(RIA, "ria-backup@example.org");
  await sendLostEmailLink(RIA, "203.0.113.10", ORIGIN);
  is("the link mailed there opens the account", await spendLostEmailLink(linkTo("ria-backup@example.org", "signin/lost/confirm")), RIA);
  await sendLostEmailLink(RIA, "203.0.113.10", ORIGIN);
  const riaLink = linkTo("ria-backup@example.org", "signin/lost/confirm");
  is("once the address is taken away, a link mailed before opens nothing", [await recovery(ria.owner, { action: "remove" }), await spendLostEmailLink(riaLink)], ["ok", null]);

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
