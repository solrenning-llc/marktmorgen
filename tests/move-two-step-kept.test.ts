/**
 * #6366: an account's two-step login is never lost when its sign-in address changes. The real route, with each write
 * of the two-step login's part refused once, landed once with its answer lost, and then a second failure at each send
 * after it. Whatever happened, the record is at one address, with the store, or the move is kept to be repaired and
 * the next login puts it there. Synthetic.
 */
import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { isMoving, markBrokenMove, openSession, sendMoveLink } from "@/lib/auth";
import { POST as moveRoute } from "@/app/api/auth/move/route";
import { repairMove } from "@/lib/move-repair";
import { claimHandle, storeForEmail } from "@/lib/store";
import { STEP_SECONDS, base32Decode, codeAt } from "@/lib/totp";
import { finishSetup, settleTwoStep, startSetup } from "@/lib/two-step";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { installSesMailFixture } from "./ses-mail-fixture";

process.env.NIMBUS_DATA_KEY ||= "tests-only-not-a-real-deployment-secret";
const mail = installSesMailFixture();
type Batch = (string | number)[][];
const real = redis.pipeline.bind(redis);
const ORIGIN = "https://marktmorgen.com";
const FROM = "keeps-app@example.com";
const TO = "new-address@example.com";
const recordOf = (email: string) => `nl:2fa:${createHash("sha256").update(`nimbus-2fa:${email}`).digest("hex").slice(0, 40)}`;
const lockOf = (email: string) => `nl:2fa:lock:${createHash("sha256").update(`nimbus-2fa-lock:${email}`).digest("hex").slice(0, 40)}`;
const holding = async (email: string) => (await real([["GET", recordOf(email)]]))[0];

async function turnOnApp(email: string, backup: string): Promise<void> {
  const setup = await startSetup(email, "d".repeat(64), backup);
  if (typeof setup === "string") throw new Error(setup);
  const sent = /Your code: (\d{6})/.exec([...mail.ses].reverse().find((m) => m.to.includes(backup))?.text ?? "")?.[1] ?? "";
  const finished = await finishSetup(email, "d".repeat(64), codeAt(base32Decode(setup.secret)!, Math.floor(Date.now() / 1000 / STEP_SECONDS)), sent);
  if (typeof finished === "string") throw new Error(finished);
}

async function linkToMove(): Promise<string> {
  redis.clear();
  mail.configure();
  mail.ses.length = 0;
  await claimHandle(FROM, "keeps-app", "Keeps", "");
  await turnOnApp(FROM, "backup-one@example.org");
  await sendMoveLink(FROM, TO, ORIGIN, await openSession(FROM, "app"));
  return /confirm-move\?token=([0-9a-f]{64})/.exec(mail.ses.find((m) => m.to.includes(TO))?.text ?? "")?.[1] ?? "";
}

const press = async (token: string) =>
  (await moveRoute(new NextRequest(`${ORIGIN}/api/auth/move`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token }) }))).headers.get("location")?.replace(ORIGIN, "") ?? "";

const script = (batch: Batch, name: string) => batch[0][0] === "EVAL" && String(batch[0][1]).startsWith(`-- marktmorgen:${name}:`);
/** The two writes of moveTwoStep: the copy at the new address, and the old one's delete. */
const COPY = (batch: Batch) => script(batch, "fenced-set-new") && batch[0].includes(recordOf(TO));
const TAKE = (batch: Batch) => script(batch, "fenced-del") && batch[0].includes(recordOf(FROM));

/** Presses the link with the first send that `at` names failing, and the `after`th one from then on failing too. */
async function pressWith(token: string, at: (batch: Batch) => boolean, landed: boolean, after = 0): Promise<{ said: string; sends: number }> {
  let sends = -1;
  redis.pipeline = (async (batch: Batch) => {
    if (sends >= 0) sends += 1;
    else if (at(batch)) sends = 0;
    if (sends !== 0 && !(after && sends === after)) return real(batch);
    if (landed) await real(batch);
    throw new Error("no answer");
  }) as typeof redis.pipeline;
  try {
    return { said: await press(token), sends };
  } finally {
    redis.pipeline = real;
  }
}

/** Where the two-step login and the store are: "old", "new", "both" or "none". */
async function where(): Promise<[string, string]> {
  const say = (a: boolean, b: boolean) => (a && b ? "both" : a ? "old" : b ? "new" : "none");
  return [say((await holding(FROM)) !== null, (await holding(TO)) !== null), say(Boolean(await storeForEmail(FROM)), Boolean(await storeForEmail(TO)))];
}

const main = async () => {
  const error = console.error;
  console.error = () => undefined;

  part("One write fails");
  is("nothing fails: both go to the new address", [(await press(await linkToMove())).startsWith("/studio"), ...(await where())], [true, "new", "new"]);
  await linkToMove().then((token) => pressWith(token, TAKE, true)).then(async ({ said }) => {
    is("the old record's delete landed, its answer lost: the move goes on", [said.startsWith("/studio"), ...(await where()), await isMoving(TO)], [true, "new", "new", false]);
  });
  for (const [name, at, landed] of [["the copy refused", COPY, false], ["the copy landed, its answer lost", COPY, true], ["the old record's delete refused", TAKE, false]] as const) {
    const { said } = await pressWith(await linkToMove(), at, landed);
    is(`${name}: nothing moved, and said so`, [said, ...(await where()), await isMoving(FROM)], ["/signin?status=move-unread", "old", "old", false]);
  }

  {
    const token = await linkToMove();
    let refused = false;
    redis.pipeline = (async (batch: Batch) => {
      if (COPY(batch)) {
        refused = true;
        throw new Error("no answer");
      }
      if (refused && batch.some((command) => String(command[1]).startsWith("nl:auth:sessions:"))) throw new Error("no answer");
      return real(batch);
    }) as typeof redis.pipeline;
    const said = await press(token);
    redis.pipeline = real;
    is("the copy refused, and the undo could not log the account out: kept, and said so", [said, await isMoving(FROM)], ["/signin?status=move-busy", true]);
  }

  part("And a second send fails after it");
  for (const at of [COPY, TAKE]) {
    for (const landed of [false, true]) {
      const { sends } = await pressWith(await linkToMove(), at, landed);
      const wrong: string[] = [];
      let held = 0;
      for (let after = 1; after <= Math.min(sends, 30); after += 1) {
        const { said } = await pressWith(await linkToMove(), at, landed, after);
        const [app, shop] = await where();
        const kept = await isMoving(FROM);
        if (app === "none" || (app !== shop && !kept)) wrong.push(`${after}: ${app}/${shop} ${said}`);
        if (said === "/signin?status=move-has-login") wrong.push(`${after}: said as the address's own`);
        // Put back, and only the move's own record not cleared: "it stays at its old address" is so.
        const back = said === "/signin?status=move-unread" && app === "old" && shop === "old";
        if (kept && said !== "/signin?status=move-busy" && !back) wrong.push(`${after}: kept, and said ${said}`);
        if (!kept) continue;
        held += 1;
        // The move's own mark and the locks end on their own; the next login repairs it.
        redis.advance(11 * 60_000);
        const fixed = await repairMove(FROM);
        const [then, home] = await where();
        if (!fixed || then !== home || then === "both") wrong.push(`${after}: after the repair ${then}/${home} ${fixed}`);
      }
      is(`${at === COPY ? "the copy" : "the delete"} ${landed ? "landed, its answer lost" : "refused"}: never lost, never apart`, wrong, []);
      is("(setup: several second failures were tried)", [sends > 5, held < 30], [true, true]);
    }
  }

  part("The new address's own two-step login");
  {
    const token = await linkToMove();
    let own: unknown = null;
    const before = await holding(FROM);
    redis.pipeline = (async (batch: Batch) => {
      // Turned on after the route asked whether the address has any, and before the move of this one.
      if (own === null && batch[0][0] === "SET" && batch[0][1] === lockOf(FROM)) {
        redis.pipeline = real;
        own = String(before).replace(/"s":"[^"]*"/, '"s":"another app"');
        await real([["SET", recordOf(TO), String(own)]]);
      }
      return real(batch);
    }) as typeof redis.pipeline;
    const said = await press(token);
    redis.pipeline = real;
    is("it stays, the account keeps its own, and that is what is said", [said, await holding(TO), await holding(FROM), ...(await where()).slice(1)], ["/signin?status=move-has-login", own, before, "old"]);
  }
  {
    // Turned on a moment later still, between the two reads and the copy: the copy is refused.
    const token = await linkToMove();
    const mine = await holding(FROM);
    const own = String(mine).replace(/"s":"[^"]*"/, '"s":"another app"');
    redis.pipeline = (async (batch: Batch) => {
      if (COPY(batch)) await real([["SET", recordOf(TO), own]]);
      return real(batch);
    }) as typeof redis.pipeline;
    const said = await press(token);
    redis.pipeline = real;
    is("turned on between the reads and the copy: both stay, and nothing moved", [said, await holding(FROM), await holding(TO), ...(await where()).slice(1)], ["/signin?status=move-has-login", mine, own, "old"]);
  }
  {
    const token = await linkToMove();
    await real([["SET", lockOf(FROM), "somebody else", "EX", 60]]);
    is("a lock that stays taken is not said as that", [await press(token), ...(await where())], ["/signin?status=move-unread", "old", "old"]);
  }
  {
    await linkToMove();
    const mine = await holding(FROM);
    const own = String(mine).replace(/"s":"[^"]*"/, '"s":"another app"');
    await real([["SET", recordOf(TO), own]]);
    is("at both, and another app: both stay", [await settleTwoStep(FROM, TO), await holding(FROM), await holding(TO)], ["both", mine, own]);
    const shut = (mark: string) => String(mine).replace(/"s":"[^"]*"/, `"s":"sealed with a key that is gone ${mark}"`);
    await real([["SET", recordOf(FROM), shut("1")], ["SET", recordOf(TO), shut("2")]]);
    is("two that do not open, and are not the same: both stay", [await settleTwoStep(FROM, TO), await holding(FROM), await holding(TO)], ["both", shut("1"), shut("2")]);
    await real([["SET", recordOf(FROM), String(mine)], ["SET", recordOf(TO), own]]);
    await markBrokenMove(FROM, TO);
    is("nor does the repair of a broken move touch either: it waits for a person", [await repairMove(FROM), await holding(FROM), await holding(TO), await isMoving(FROM)], [false, mine, own, true]);
    await real([["SET", recordOf(TO), String(mine)]]);
    await real([["DEL", recordOf(FROM)]]);
    is("only at the other one: nothing is taken off", [await settleTwoStep(FROM, TO), await holding(TO)], ["away", mine]);
    await real([["DEL", recordOf(TO)]]);
    is("at neither: never said as moved", await settleTwoStep(FROM, TO).catch(() => "unknown"), "unknown");
  }
  console.error = error;
  done();
};

void main();
