/**
 * A payment request's reminder is handed to the sender at most once, even when the answer is not known AND the
 * write that records it fails (Codex L, MEDIUM, review of #4501 @adc66664a7, 14/11/2026 04h09 Fortaleza).
 *
 * The send that may have gone counted as sent (rule 30), but the only durable mark was the write after the email:
 * when that write failed, the request kept its old count and its due day, and the daily job, a day later, when
 * neither sender still knows the idempotency key, handed the same reminder over again. Now the attempt is written
 * onto the request before the email goes (`sendingAt`), and a later run that finds it records the reminder as sent
 * without handing anything over: only a certain refusal lets the same reminder go again.
 * Synthetic only: the Redis stub and the SES mail fixture.
 */
import { createHash } from "node:crypto";
import { claimHandle, ensureStatsId, ensureStoreId, setStripeAccount, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { REMIND_EVERY_DAYS, readDraft } from "@/lib/payment-request-rules";
import { createRequest, readRequest } from "@/lib/payment-request-store";
import { sendDueReminders, sendRequestEmail } from "@/lib/payment-requests";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";
import { installSesMailFixture } from "./ses-mail-fixture";

let holdReminder: (() => Promise<void>) | undefined;
/** What the held answer says when it comes: accepted, or a certain refusal. */
let heldRefused = false;
const fixture = installSesMailFixture({
  onSes: (message) => {
    if (message.to.includes("overlap@example.com") && holdReminder) {
      return holdReminder().then(() => heldRefused ? Response.json({ message: "synthetic refusal" }, { status: 400 }) : Response.json({ MessageId: "ses_fixture_overlap" }));
    }
    return undefined;
  },
  fallback: () => new Response(JSON.stringify({ object: "list", data: [], has_more: false }), { status: 200 }),
});
fixture.configure();
const handed = (to: string) => fixture.sesAttempts.filter((m) => m.to.includes(to)).length;
/** The SES once-only mark of a key lasts a day; the in-memory Redis keeps real time, so its expiry is played here. */
const aDayPasses = (...keys: string[]) => {
  for (const key of keys) redis.run(["DEL", `nl:ses:once:${createHash("sha256").update(key).digest("hex").slice(0, 40)}`]);
};

/**
 * Makes the next writes of this request's record fail, as a Redis timeout would: with nothing written, or (`lands`)
 * with the write done and its answer lost. "after" the email was handed over, a write before it still goes through;
 * "before" it, the first ones fail.
 */
const realPipeline = redis.pipeline.bind(redis);
let failWriteOf = "";
let armedAt = -1;
let failures = 0;
let lands = false;
redis.pipeline = ((commands: (string | number)[][]) => {
  const write = commands.find((c) => c[0] === "EVAL" && c.some((a) => typeof a === "string" && a === `nl:payreq:r:${failWriteOf}`));
  if (failWriteOf && write && fixture.sesAttempts.length > armedAt) {
    failures -= 1;
    if (!failures) failWriteOf = "";
    const timedOut = () => Promise.reject(new Error("synthetic: the request's write timed out"));
    return lands ? realPipeline(commands).then(timedOut) : timedOut();
  }
  return realPipeline(commands);
}) as typeof redis.pipeline;
const failWrites = (id: string, when: "before" | "after", times: number, landed: boolean) => {
  failWriteOf = id;
  armedAt = when === "after" ? fixture.sesAttempts.length : -1;
  failures = times;
  lands = landed;
};

const DAY = 86_400_000;
const LINE = { text: "Coaching, October (4 sessions)", quantity: 1, amount: "480" };

async function paidStore(owner: string, handle: string): Promise<Store> {
  await claimHandle(owner, handle, "Dana's Studio Coaching", "");
  await ensureStatsId(owner);
  await ensureStoreId(owner);
  await setStripeAccount(owner, `acct_1Req${handle.slice(0, 8).padEnd(8, "x")}`, true);
  await setSubscription(owner, { customerId: `cus_${handle}`, subscriptionId: `sub_${handle}`, active: true, tier: "scale", period: paidPeriod() });
  return (await storeForEmail(owner))!;
}

async function request(store: Store, email: string, now: number): Promise<string> {
  const draft = readDraft({ email, name: "Dana", lines: [LINE], note: "", dueDate: "", autoReminders: 2, consent: true }, "usd", now);
  if (!draft.ok) throw new Error("no draft");
  const made = await createRequest(store, draft.draft, now);
  if (!made.ok) throw new Error("no request");
  await sendRequestEmail(store, made.request, now);
  return made.request.id;
}

async function main(): Promise<void> {
  redis.clear();
  console.error = () => {};
  process.env.STRIPE_SECRET_KEY = "sk_test_payment_requests_only_a_stand_in";
  delete process.env.RESEND_API_KEY;
  const now = Date.now();
  const store = await paidStore("reminder-once@example.com", "reminderonce");
  const firstDay = now + REMIND_EVERY_DAYS * DAY + 1;

  part("An unknown answer, then the write that records it fails at every try");
  const id = await request(store, "buyer@example.com", now);
  const toBuyer = () => handed("buyer@example.com");
  is("set-up: the request went", toBuyer(), 1);
  fixture.setSesOutcome("server-error");
  failWrites(id, "after", 3, false);
  const failed = await sendDueReminders(Date.now() + 10_000, firstDay).then(() => "", (error: unknown) => String(error));
  is("the run stopped on the failed write", failed.includes("synthetic"), true);
  is("the reminder was handed to the sender once", toBuyer(), 2);

  part("A day on, when the sender no longer knows the key: never handed over again");
  fixture.setSesOutcome("ok");
  aDayPasses(`nimbus-payreq:${id}:1`);
  await sendDueReminders(Date.now() + 10_000, firstDay + DAY + 1);
  is("nothing more a day later", toBuyer(), 2);
  const after = (await readRequest(id))!;
  is("and the reminder is now written down as sent, at its attempt", [after.sent.length, after.sent[1] === firstDay, after.failed, after.sendingAt], [2, true, "", undefined]);
  await sendDueReminders(Date.now() + 10_000, firstDay + REMIND_EVERY_DAYS * DAY + 1);
  is("the second reminder goes on its own day", toBuyer(), 3);

  part("Control: a certain refusal, recorded, lets the same reminder go again a day later");
  const other = await request(store, "refused@example.com", now);
  const toRefused = () => handed("refused@example.com");
  fixture.setSesOutcome("refused");
  await sendDueReminders(Date.now() + 10_000, firstDay);
  const refused = (await readRequest(other))!;
  is("refused: not written down as sent, and no attempt left open", [toRefused(), refused.sent.length, refused.sendingAt, refused.failed !== ""], [2, 1, undefined, true]);
  fixture.setSesOutcome("ok");
  aDayPasses(`nimbus-payreq:${other}:1`);
  await sendDueReminders(Date.now() + 10_000, firstDay + DAY + 1);
  is("and sent the day after", [toRefused(), (await readRequest(other))!.sent.length], [3, 2]);

  part("The answer to a write is lost, before and after the email");
  for (const [name, when, landed] of [["before, the write done", "before", true], ["before, nothing written", "before", false], ["after, the write done", "after", true], ["after, nothing written", "after", false]] as const) {
    for (const outcome of ["ok", "refused"] as const) {
      const email = `${when}-${landed ? "landed" : "not"}-${outcome}@example.com`;
      const lost = await request(store, email, now);
      fixture.setSesOutcome(outcome);
      failWrites(lost, when, 1, landed);
      const said = await sendRequestEmail(store, (await readRequest(lost))!, firstDay);
      const kept = (await readRequest(lost))!;
      fixture.setSesOutcome("ok");
      is(`${name}, ${outcome}: handed over once, and written down as it went`, [failures, said.sent, handed(email), kept.sent.length, kept.sendingAt], [0, outcome === "ok", 2, outcome === "ok" ? 2 : 1, undefined]);
    }
  }
  {
    // The first write lands, its answer lost, and another press writes that attempt down as sent before it is looked at again.
    const taken = await request(store, "taken@example.com", now);
    const was = (await readRequest(taken))!;
    failWrites(taken, "before", 1, true);
    const one = sendRequestEmail(store, was, firstDay);
    await new Promise((resolve) => setTimeout(resolve, 60));
    const two = await sendRequestEmail(store, was, firstDay + 5);
    is("taken as sent by another press meanwhile: the email it says went does go, once", [two.sent, (await one).sent, handed("taken@example.com"), (await readRequest(taken))!.sent], [true, true, 2, [now, firstDay]]);
  }
  {
    // Deleted between the daily job's read and the email.
    const gone = await request(store, "gone@example.com", now);
    const due = async () => (await realPipeline([["ZSCORE", "nl:payreq:due", `${store.sid}|${gone}`]]))[0];
    is("control: its reminder is on the list", (await due()) !== null, true);
    const line = redis.pipeline;
    let deleted = false;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      // The write's lock, taken once the job has read the request.
      if (!deleted && commands.some((c) => c[0] === "SET" && c.includes("NX") && String(c[1]).includes(gone))) {
        deleted = true;
        await realPipeline([["DEL", `nl:payreq:r:${gone}`], ["ZREM", "nl:payreq:due", `${store.sid}|${gone}`]]);
      }
      return line(commands);
    }) as typeof redis.pipeline;
    await sendDueReminders(Date.now() + 10_000, firstDay);
    redis.pipeline = line;
    is("a request deleted meanwhile: no email, and its reminder does not come back", [deleted, handed("gone@example.com"), await due()], [true, 1, null]);
  }

  // Pressed at the very same millisecond, and at the next one.
  part("Two workers completing the same reminder advance its number once");
  const overlap = await request(store, "overlap@example.com", now);
  const before = (await readRequest(overlap))!;
  let entered!: () => void;
  let release!: () => void;
  const atSender = new Promise<void>((resolve) => { entered = resolve; });
  const reply = new Promise<void>((resolve) => { release = resolve; });
  holdReminder = () => { entered(); return reply; };
  const first = sendRequestEmail(store, before, firstDay);
  await atSender;
  try {
    await sendRequestEmail(store, before, firstDay);
    await sendRequestEmail(store, before, firstDay + 1);
  } finally {
    release();
    holdReminder = undefined;
  }
  await first;
  const completed = (await readRequest(overlap))!;
  is("one delivery attempt and one durable reminder", [handed("overlap@example.com"), completed.sent, completed.sendingAt], [2, [now, firstDay], undefined]);

  is("a caller still holding the request as it was before hands nothing over", [(await sendRequestEmail(store, before, firstDay + 2)).sent, handed("overlap@example.com"), (await readRequest(overlap))!.sent], [true, 2, [now, firstDay]]);

  part("The same, and the sender then certainly refuses it: never left as sent");
  const next = firstDay + REMIND_EVERY_DAYS * DAY + 1;
  heldRefused = true;
  const waiting = new Promise<void>((resolve) => { entered = resolve; });
  const answer = new Promise<void>((resolve) => { release = resolve; });
  holdReminder = () => { entered(); return answer; };
  const pressed = sendRequestEmail(store, completed, next);
  await waiting;
  await sendRequestEmail(store, completed, next + 1);
  is("the second press takes it as sent while its answer is waited for", (await readRequest(overlap))!.sent, [now, firstDay, next]);
  release();
  holdReminder = undefined;
  is("the first press says it was not sent", (await pressed).sent, false);
  const undone = (await readRequest(overlap))!;
  is("and the request says so too, with no attempt left open", [undone.sent, undone.failed !== "", undone.sendingAt], [[now, firstDay], true, undefined]);
  done();
}

void main();
