/**
 * Rule 24 (CX-123) in lib/two-step.ts endLocked: when a request to turn off two-step login is called off (a login
 * with the app's code or a passkey, or Cancel), every session let in without the second step is logged out with
 * endSession, and then its lock and the account's list of them are deleted. endSession answers false when the
 * logout is not confirmed (a DEL answering in another shape, or a failure), but that answer was ignored: the lock
 * went anyway, the session stayed open with nothing locked (payments, exports, settings, the team), and the owner
 * was emailed that "the browsers let in without it were logged out". Found by Claude 3 (nuvem C) in the security
 * audit of sign-in, sessions and the team, 11 November 2026.
 *
 * Expected: a session whose logout is not confirmed keeps its lock and its place in the list, the account is kept
 * locked as when the list cannot be read, and the owner is told they could not be logged out ("kept-locked").
 * Controls: when every logout is confirmed, they are logged out and said so, as before.
 * Synthetic only: the Redis stand-in, with one DEL answered in another shape and not applied; a stand-in email provider.
 *
 * Review of #4491 (Claude 5, security): the Redis call right after an unconfirmed logout fails too (clearing the
 * confirmed ones' locks throws, or reading the list throws), and the account's mark ("<set>:kept") answers in another
 * shape or throws. The reset day is called off first, so each of these set the locked sessions free on their day, or
 * told the owner they stay locked when nothing kept them so.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { emailForSession, openSession, sessionKeyOf } from "@/lib/auth";
import { POST as twoStepRoute } from "@/app/api/auth/two-step/route";
import * as manager from "@/components/two-step-manager";
import { RESET_DAYS, cancelReset, endRecoveryAccess, enterLocked, finishSetup, finishSignIn, holdSignIn, lockedUntil, startSetup } from "@/lib/two-step";
import { base32Decode, codeAt, STEP_SECONDS } from "@/lib/totp";
import { advance, store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.NIMBUS_DATA_KEY ??= "tests-only-not-a-real-deployment-secret";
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

type Command = (string | number)[];
const real = redis.pipeline.bind(redis);
const restore = () => {
  redis.pipeline = real;
};
/** The logout of this one session (endSession's DEL of its key) answers `shape` for each command and changes nothing. */
function logoutAnswers(key: string, shape: unknown): void {
  redis.pipeline = (async (commands: Command[]) => {
    if (commands[0]?.[0] === "DEL" && commands[0][1] === key) return commands.map(() => shape);
    return real(commands);
  }) as typeof redis.pipeline;
}
const codeTo = (to: string) => /Your code: (\d{6})/.exec([...mails].reverse().find((m) => m.to === to)?.text ?? "")?.[1] ?? "";
const lastTo = (to: string) => [...mails].reverse().find((m) => m.to === to)?.text ?? "";

async function turnOnApp(email: string, session: string, backup: string): Promise<Buffer> {
  const setup = await startSetup(email, session, backup);
  if (typeof setup === "string") throw new Error(setup);
  const secret = base32Decode(setup.secret)!;
  const finished = await finishSetup(email, session, codeAt(secret, Math.floor(Date.now() / 1000 / STEP_SECONDS)), codeTo(backup));
  if (typeof finished === "string") throw new Error(finished);
  return secret;
}

/** Where lib/recovery-address.ts keeps the day of an account's recovery lock. */
const untilKeyOf = (email: string) => `nl:auth:rec:until:${createHash("sha256").update(`nimbus-rec-until:${email}`).digest("hex").slice(0, 40)}`;
/** Where lib/two-step.ts keeps an account's app. */
const recordKeyOf = (email: string) => `nl:2fa:${createHash("sha256").update(`nimbus-2fa:${email}`).digest("hex").slice(0, 40)}`;

async function main(): Promise<void> {
  redis.clear();
  const quiet = console.error;
  console.error = () => {};

  part("Control: every logout confirmed");
  {
    const OWNER = "le-ctl@example.com";
    await turnOnApp(OWNER, "a".repeat(64), "le-ctl-backup@example.org");
    const entered = await enterLocked(await holdSignIn(OWNER));
    if (!entered) throw new Error("not let in");
    is("logged out and said so", [await cancelReset(OWNER, "studio"), await emailForSession(entered.session), lastTo(OWNER).includes("were logged out")], [true, null, true]);
  }

  const shapes: [string, unknown][] = [["\"1\"", "1"], ["null", null], ["\"QUEUED\"", "QUEUED"], ["-1", -1]];
  let n = 0;
  for (const [label, shape] of shapes) {
    part(`A locked session's logout answers ${label} and does not land`);
    const OWNER = `le-${(n += 1)}@example.com`;
    await turnOnApp(OWNER, String(n).repeat(64).slice(0, 64), `le-${n}-backup@example.org`);
    const entered = await enterLocked(await holdSignIn(OWNER));
    if (!entered) throw new Error("not let in");
    logoutAnswers(await sessionKeyOf(entered.session), shape);
    let ended: Awaited<ReturnType<typeof cancelReset>>;
    try {
      ended = await cancelReset(OWNER, "studio");
    } finally {
      restore();
    }
    const open = (await emailForSession(entered.session)) !== null;
    is(`${label}: (the session is still open)`, open, true);
    is(`${label}: not said as logged out`, [ended, lastTo(OWNER).includes("were logged out")], ["kept-locked", false]);
    is(`${label}: still locked now`, (await lockedUntil(entered.session)) > Date.now(), true);
    advance((RESET_DAYS + 1) * 86_400_000);
    const later = Date.now() + (RESET_DAYS + 1) * 86_400_000;
    is(`${label}: still locked once the reset day is past`, (await lockedUntil(entered.session, later)) > 0, true);
  }

  // Review of #4491 (Claude 5, security): the Redis call right after a logout that was not confirmed fails too, as it
  // does when Redis itself is failing (endSession answers false only then). The reset day is called off already, so
  // whatever throws before the account is marked would set the locked sessions free on their day.
  const fail = () => {
    throw new Error("Redis request failed with status 503");
  };
  /** Answers each pipeline with `answer` when it gives one, else as Redis would. */
  const intercept = (answer: (commands: Command[]) => unknown[] | undefined) => {
    redis.pipeline = (async (commands: Command[]) => answer(commands) ?? real(commands)) as typeof redis.pipeline;
  };
  const isKeptSet = (command: Command | undefined) => command?.[0] === "SET" && String(command[1]).endsWith(":kept");
  async function twoLocked(tag: string) {
    const OWNER = `le-${tag}@example.com`;
    await turnOnApp(OWNER, tag.padEnd(64, "0").slice(0, 64), `le-${tag}-backup@example.org`);
    const a = await enterLocked(await holdSignIn(OWNER));
    const b = await enterLocked(await holdSignIn(OWNER));
    if (!a || !b) throw new Error("not let in");
    return { OWNER, a: a.session, b: b.session, keyA: await sessionKeyOf(a.session) };
  }
  async function cancelled(OWNER: string): Promise<unknown> {
    try {
      return await cancelReset(OWNER, "studio");
    } catch (error) {
      return `threw: ${String((error as Error)?.message ?? error)}`;
    } finally {
      restore();
    }
  }
  const pastDay = () => Date.now() + (RESET_DAYS + 1) * 86_400_000;

  part("Review of #4491: A's logout is not confirmed and clearing B's lock throws");
  {
    const { OWNER, a, b, keyA } = await twoLocked("c1");
    intercept((commands) => {
      if (commands[0]?.[0] === "DEL" && commands[0][1] === keyA) return commands.map(() => null);
      if (commands.length === 2 && commands[0]?.[0] === "DEL" && commands[1]?.[0] === "SREM") fail();
      return undefined;
    });
    const ended = await cancelled(OWNER);
    is("kept locked, and said so", [ended, lastTo(OWNER).includes("were logged out")], ["kept-locked", false]);
    is("A is still open, B is logged out", [(await emailForSession(a)) !== null, await emailForSession(b)], [true, null]);
    is("A is still locked once the reset day is past", (await lockedUntil(a, pastDay())) > 0, true);
  }

  part("Review of #4491: reading the account's locked sessions throws");
  {
    const { OWNER, a } = await twoLocked("c2");
    intercept((commands) => (commands[0]?.[0] === "SMEMBERS" ? fail() : undefined));
    const ended = await cancelled(OWNER);
    is("kept locked, and said so", [ended, lastTo(OWNER).includes("were logged out")], ["kept-locked", false]);
    is("A is still open", (await emailForSession(a)) !== null, true);
    is("A is still locked once the reset day is past", (await lockedUntil(a, pastDay())) > 0, true);
  }

  part("Review of #4491: the account's mark answers in another shape once, and is written again");
  {
    const { OWNER, a, keyA } = await twoLocked("c3");
    let marks = 0;
    intercept((commands) => {
      if (commands[0]?.[0] === "DEL" && commands[0][1] === keyA) return commands.map(() => null);
      if (isKeptSet(commands[0]) && (marks += 1) === 1) return [null, 1, 1];
      return undefined;
    });
    const ended = await cancelled(OWNER);
    is("kept locked, and said so", [ended, lastTo(OWNER).includes("stay locked")], ["kept-locked", true]);
    is("A is still locked once the reset day is past", (await lockedUntil(a, pastDay())) > 0, true);
  }

  part("Review of #4491: the account's mark is never confirmed: never said to stay locked");
  {
    const { OWNER, a, keyA } = await twoLocked("c4");
    intercept((commands) => {
      if (commands[0]?.[0] === "DEL" && commands[0][1] === keyA) return commands.map(() => null);
      if (isKeptSet(commands[0])) return commands.map((command) => (isKeptSet(command) ? null : 1));
      return undefined;
    });
    const ended = await cancelled(OWNER);
    const told = lastTo(OWNER);
    is("not kept, and said so", [ended, told.includes("were logged out"), told.includes("stay locked"), told.includes("Log out of all devices"), told.includes("canceled from your studio")], ["not-kept", false, false, true, true]);
    is("A is still open", (await emailForSession(a)) !== null, true);
  }

  part("Review of #4491: the account's mark throws: never said to stay locked");
  {
    const { OWNER, keyA } = await twoLocked("c5");
    intercept((commands) => {
      if (commands[0]?.[0] === "DEL" && commands[0][1] === keyA) return commands.map(() => null);
      if (isKeptSet(commands[0])) fail();
      return undefined;
    });
    const ended = await cancelled(OWNER);
    const told = lastTo(OWNER);
    is("not kept, and said so", [ended, told.includes("were logged out"), told.includes("stay locked"), told.includes("Log out of all devices"), told.includes("canceled from your studio")], ["not-kept", false, false, true, true]);
  }

  part("The locked sessions cannot be read and the account's mark is never confirmed: never said to stay locked");
  {
    const { OWNER } = await twoLocked("c7");
    intercept((commands) => {
      if (commands[0]?.[0] === "SMEMBERS") fail();
      if (isKeptSet(commands[0])) return [null, 1, 1];
      return undefined;
    });
    const ended = await cancelled(OWNER);
    is("not kept, and said so", [ended, lastTo(OWNER).includes("stay locked"), lastTo(OWNER).includes("Log out of all devices")], ["not-kept", false, true]);
  }

  part("The mark is three writes, and one that is not known leaves it unconfirmed, whichever it is");
  for (const [tag, replies] of [["c8", ["OK", null, 1]], ["c9", ["OK", 1, null]], ["ca", ["OK", 1]]] as const) {
    const { OWNER, keyA } = await twoLocked(tag);
    intercept((commands) => {
      if (commands[0]?.[0] === "DEL" && commands[0][1] === keyA) return commands.map(() => null);
      return isKeptSet(commands[0]) ? [...replies] : undefined;
    });
    is(`${JSON.stringify(replies)}: not kept`, [await cancelled(OWNER), lastTo(OWNER).includes("stay locked")], ["not-kept", false]);
  }

  part("A full login that cannot log out what the recovery address opened, nor confirm the mark, says so too");
  {
    const { OWNER, keyA } = await twoLocked("cb");
    intercept((commands) => {
      if (commands[0]?.[0] === "DEL" && String(commands[0][1]).startsWith("nl:auth:rec:until:")) return [1];
      if (commands[0]?.[0] === "DEL" && commands[0][1] === keyA) return commands.map(() => null);
      return isKeptSet(commands[0]) ? [null, 1, 1] : undefined;
    });
    try {
      await endRecoveryAccess(OWNER);
    } finally {
      restore();
    }
    const told = lastTo(OWNER);
    is("told to log out of all devices, never that they stay locked", [told.includes("your recovery address could not be logged out"), told.includes("stay locked"), told.includes("Log out of all devices")], [true, false, true]);
  }

  part("Review of #4491: Cancel in the studio when the account's mark is never confirmed");
  {
    const { OWNER, keyA } = await twoLocked("c6");
    const ownerBrowser = await openSession(OWNER, "app");
    intercept((commands) => {
      if (commands[0]?.[0] === "DEL" && commands[0][1] === keyA) return commands.map(() => null);
      if (isKeptSet(commands[0])) return commands.map((command) => (isKeptSet(command) ? null : 1));
      return undefined;
    });
    let answer: unknown;
    try {
      const request = new NextRequest("https://marktmorgen.com/api/auth/two-step", {
        method: "POST",
        headers: { "content-type": "application/json", host: "marktmorgen.com", origin: "https://marktmorgen.com", cookie: `nl_session=${ownerBrowser}` },
        body: JSON.stringify({ action: "cancel" }),
      });
      answer = await (await twoStepRoute(request)).json();
    } finally {
      restore();
    }
    is("the studio is told they were neither logged out nor kept locked", answer, { ok: true, loggedOut: false, locked: false });
    const said = (manager as Record<string, unknown>).CANCEL_NOT_LOCKED;
    const source = readFileSync("components/two-step-manager.tsx", "utf8");
    is(
      "and says so inline, without saying they stay locked",
      [typeof said === "string" && said.includes("could not be logged out just now") && !said.includes("stay locked"), source.includes("if (answer.locked === false) setError(CANCEL_NOT_LOCKED);")],
      [true, true],
    );
  }

  /** The studio's Cancel, as the owner's own browser sends it: its status and its answer. */
  const pressCancel = async (browser: string): Promise<unknown[]> => {
    const response = await twoStepRoute(
      new NextRequest("https://marktmorgen.com/api/auth/two-step", {
        method: "POST",
        headers: { "content-type": "application/json", host: "marktmorgen.com", origin: "https://marktmorgen.com", cookie: `nl_session=${browser}` },
        body: JSON.stringify({ action: "cancel" }),
      }),
    );
    return [response.status, await response.json()];
  };
  /** The write that calls the day off: the fenced SET of the account's record. */
  const isCallOff = (command: Command | undefined) => command?.[0] === "EVAL" && String(command[1]).includes("fenced-set:v1") && String(command[6]).includes('"reset":0');

  part("Cancel whose write lands and whose answer is lost still logs them out");
  {
    const { OWNER, a: first, b: second } = await twoLocked("d1");
    const ownerBrowser = await openSession(OWNER, "app");
    redis.pipeline = (async (commands: Command[]) => {
      const replies = await real(commands);
      if (isCallOff(commands[0])) throw new Error("the answer was lost (synthetic)");
      return replies;
    }) as typeof redis.pipeline;
    let answer: unknown;
    try {
      answer = await pressCancel(ownerBrowser);
    } finally {
      restore();
    }
    is("the studio is told they were logged out", answer, [200, { ok: true, loggedOut: true }]);
    is("and they were", [await emailForSession(first), await emailForSession(second), await emailForSession(ownerBrowser)], [null, null, OWNER]);
    is("and the owner is told by email", lastTo(OWNER).includes("were logged out"), true);
  }

  part("Cancel whose write never lands is an error, never Canceled");
  {
    const { OWNER, a: first, b: second } = await twoLocked("d2");
    const ownerBrowser = await openSession(OWNER, "app");
    const mailsBefore = mails.length;
    intercept((commands) => (isCallOff(commands[0]) ? [null] : undefined));
    let answer: unknown;
    try {
      answer = await pressCancel(ownerBrowser);
    } finally {
      restore();
    }
    is("the studio is told to try again, and nobody is told it was canceled", [answer, mails.length - mailsBefore], [[500, { ok: false, error: "server_error" }], 0]);
    is("the browsers let in are logged out already", [await emailForSession(first), await emailForSession(second)], [null, null]);
    is("pressed again, the day is called off and the owner told", [await pressCancel(ownerBrowser), lastTo(OWNER).includes("Two-step login") || lastTo(OWNER).includes("were logged out")], [[200, { ok: true, loggedOut: true }], true]);
    is("once more, nothing is pending", await pressCancel(ownerBrowser), [200, { ok: true, loggedOut: true }]);
  }

  part("Pressed again with nothing pending and a browser still let in, Cancel answers for it");
  {
    const { OWNER, a: first, b: second, keyA } = await twoLocked("d3");
    const ownerBrowser = await openSession(OWNER, "app");
    // The write lands, its answer and the read after it are lost, and one logout is not confirmed.
    let off = false;
    redis.pipeline = (async (commands: Command[]) => {
      if (commands[0]?.[0] === "DEL" && commands[0][1] === keyA) return commands.map(() => null);
      if (off && commands.length === 1 && commands[0][0] === "GET" && !String(commands[0][1]).includes("lock")) {
        off = false;
        throw new Error("the read was lost (synthetic)");
      }
      const replies = await real(commands);
      if (isCallOff(commands[0])) {
        off = true;
        throw new Error("the answer was lost (synthetic)");
      }
      return replies;
    }) as typeof redis.pipeline;
    redis.run(["SET", untilKeyOf(OWNER), String(pastDay())]);
    const mailsBefore = mails.length;
    let one: unknown;
    let two: unknown;
    let told: unknown[] = [];
    try {
      one = await pressCancel(ownerBrowser);
      told = [mails.length - mailsBefore, lastTo(OWNER).includes("We could not confirm that the request"), lastTo(OWNER).includes("stay locked for them"), redis.run(["GET", untilKeyOf(OWNER)])];
      two = await pressCancel(ownerBrowser);
    } finally {
      restore();
    }
    is("first an error, then never said to be logged out while one is in", [one, two], [[500, { ok: false, error: "server_error" }], [200, { ok: true, loggedOut: false }]]);
    is("the owner is told at once, since the page may show no Cancel when it is opened again; the recovery address's old day is gone", told, [1, true, true, null]);
    is("and the second press sends no notice of a request", mails.length - mailsBefore, 1);
    is("control: that one is still in, and the other is not", [await emailForSession(first), await emailForSession(second)].filter(Boolean), [OWNER]);
    is("once the database answers, it is logged out", [await pressCancel(ownerBrowser), await emailForSession(first), await emailForSession(second)], [[200, { ok: true, loggedOut: true }], null, null]);
  }

  part("The same outage when the recovery address is taken away: asked again, it still closes what was opened");
  {
    const { OWNER, a: first, b: second, keyA } = await twoLocked("d5");
    let off = false;
    redis.pipeline = (async (commands: Command[]) => {
      if (commands[0]?.[0] === "DEL" && commands[0][1] === keyA) return commands.map(() => null);
      if (isKeptSet(commands[0])) return commands.map(() => null);
      if (off && commands.length === 1 && commands[0][0] === "GET" && !String(commands[0][1]).includes("lock")) {
        off = false;
        throw new Error("the read was lost (synthetic)");
      }
      const replies = await real(commands);
      if (isCallOff(commands[0])) {
        off = true;
        throw new Error("the answer was lost (synthetic)");
      }
      return replies;
    }) as typeof redis.pipeline;
    const ask = () => cancelReset(OWNER, "recovery").then((answer) => String(answer), () => "threw");
    const answers: string[] = [];
    let said = "";
    try {
      answers.push(await ask());
      said = lastTo(OWNER);
      answers.push(await ask());
    } finally {
      restore();
    }
    is("an error both times, so the address is not taken away while one is still in", answers, ["threw", "threw"]);
    is("told that it could not be confirmed that they are still locked", [said.includes("We could not confirm that the request"), said.includes("could not confirm that they are still locked"), said.includes("stay locked for them")], [true, true, false]);
    is("control: one is still in", [await emailForSession(first), await emailForSession(second)].filter(Boolean), [OWNER]);
    is("once the database answers, it is logged out and the address may go", [await ask(), await emailForSession(first)], ["false", null]);
  }

  part("Cancel in a page left open after two-step login was turned off elsewhere");
  {
    const { OWNER, a: first, b: second } = await twoLocked("d6");
    const ownerBrowser = await openSession(OWNER, "app");
    is("(control) its record goes", redis.run(["DEL", recordKeyOf(OWNER)]), 1);
    const mailsBefore = mails.length;
    intercept((commands) => (commands[0]?.[0] === "SMEMBERS" ? [null] : undefined));
    let answer: unknown;
    try {
      answer = await pressCancel(ownerBrowser);
    } finally {
      restore();
    }
    is("the browsers cannot be read: said as off, and that they are still in, with no email that it stays on", [answer, mails.length - mailsBefore, await emailForSession(first)], [[200, { ok: true, on: false, loggedOut: false }], 0, OWNER]);
    is("nor may the recovery address go then", await (async () => { intercept((commands) => (commands[0]?.[0] === "SMEMBERS" ? [null] : undefined)); try { return await cancelReset(OWNER, "recovery"); } catch { return "threw"; } finally { restore(); } })(), "threw");
    is("a login closes nothing there", [await cancelReset(OWNER, "login"), await emailForSession(first)], [false, OWNER]);
    is("pressed again, they are logged out", [await pressCancel(ownerBrowser), await emailForSession(first), await emailForSession(second)], [[200, { ok: true, on: false, loggedOut: true }], null, null]);
    const source = readFileSync("components/two-step-manager.tsx", "utf8");
    is("and the page says that it is off, never that it stays on", [String((manager as Record<string, unknown>).ALREADY_OFF).includes("already off"), source.indexOf("if (answer.on === false) {") > 0 && source.indexOf("if (answer.on === false) {") < source.indexOf('toast("Canceled. Two-step login stays on.")')], [true, true]);
  }

  part("The recovery address stays while a browser let in could not be logged out");
  {
    const { OWNER, a: first } = await twoLocked("d7");
    intercept((commands) => (commands[0]?.[0] === "SMEMBERS" ? [null] : undefined));
    const answer = await cancelReset(OWNER, "recovery").catch(() => "threw");
    restore();
    is("the day called off, and an error all the same", [answer, lastTo(OWNER).includes("could not be logged out"), await emailForSession(first)], ["threw", true, OWNER]);
  }

  part("Somebody let in while the owner calls the day off is not left in");
  {
    const OWNER = "le-meanwhile@example.com";
    await turnOnApp(OWNER, "e".repeat(64), "le-meanwhile-backup@example.org");
    let canceled: unknown;
    let joined = "";
    // The day is set and the session not yet in the account's list when the owner's login calls it off.
    redis.pipeline = (async (commands: Command[]) => {
      if (canceled === undefined && commands.some((c) => c[0] === "SADD" && String(c[1]).startsWith("nl:2fa:lockedset:"))) {
        canceled = null;
        joined = String(commands.find((c) => c[0] === "SADD" && String(c[1]).startsWith("nl:2fa:lockedset:"))?.[2]);
        canceled = await cancelReset(OWNER, "login");
      }
      return real(commands);
    }) as typeof redis.pipeline;
    let entered: Awaited<ReturnType<typeof enterLocked>> = null;
    try {
      entered = await enterLocked(await holdSignIn(OWNER));
    } finally {
      restore();
    }
    is("the call-off was answered, and nobody was let in", [canceled, entered], [true, null]);
    is("the session that had been opened is closed", [/^[0-9a-f]{64}$/.test(joined), await emailForSession(joined)], [true, null]);
    is("no day is left on the recovery address's lock", (await real([["GET", untilKeyOf(OWNER)]]))[0], null);
    is("control: with nobody calling it off, the same person is let in", (await enterLocked(await holdSignIn(OWNER)))?.email, OWNER);
  }

  part("A right code still logs in when the call-off fails");
  {
    const OWNER = "le-code@example.com";
    const secret = await turnOnApp(OWNER, "f".repeat(64), "le-code-backup@example.org");
    const entered = await enterLocked(await holdSignIn(OWNER));
    if (!entered) throw new Error("not let in");
    const step = Math.floor(Date.now() / 1000 / STEP_SECONDS) + 1;
    intercept((commands) => (isCallOff(commands[0]) ? [null] : undefined));
    let answer: Awaited<ReturnType<typeof finishSignIn>> | string;
    try {
      answer = await finishSignIn(await holdSignIn(OWNER), codeAt(secret, step)).catch((error: unknown) => `threw: ${String(error)}`);
    } finally {
      restore();
    }
    is("the login goes on", typeof answer === "string" ? answer : answer.ok, true);
    is("and the browser let in without the code is logged out", await emailForSession(entered.session), null);
  }

  console.error = quiet;
  done();
}

main().catch((error) => {
  console.log(String((error as Error)?.stack ?? error));
  process.exitCode = 1;
});
