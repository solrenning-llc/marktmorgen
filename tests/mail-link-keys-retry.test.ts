/**
 * Issue #4107 (Codex T, email/queues; Claude 6 block of the coordinator's split, 5437): in a sequence's batch, sendTo
 * (lib/mail.ts) reserved the batch's month and day and its ramp portion, read the readers' tokens, then wrote the
 * consented link keys (rememberLinkKeys) outside the failure path that gives those back. A Redis failure there threw
 * out of sendTo with nothing given back: no email reached the provider, yet the month, the day and the portion stayed
 * taken, and each retry took them again, delaying later mail.
 *
 * Now a failed key write is a known failure before the provider, like an unknown token read: the reservation and the
 * portion are given back and the batch is tried again (stopped "retry"). Checked: nothing is dispatched, the month is
 * as before, and a later try with Redis answering sends each reader once. The provider and SES are stand-ins
 * (tests/mail-reservation-email.ts, tests/mail-reservation-ses.ts, through this file's aliases). Synthetic only.
 */
import { dispatch } from "./mail-reservation-email";
import { sesObservation } from "./mail-reservation-ses";
import { claimHandle, ensureListId, ensureStatsId, setMailSettings, setSubscription, storeForEmail } from "@/lib/store";
import { upsertContact } from "@/lib/contacts";
import { monthlyAllowance, reserve, sendTo, usedThisMonth } from "@/lib/mail";
import { healthId, startRamp } from "@/lib/mail-health";
import { RAMP_TRIGGER } from "@/lib/mail-health-rules";
import { windowId } from "@/lib/allowance-window";
import { store as memory } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
import { ROOM } from "./data-room";
import { installVirtualClock } from "./slow-test-virtual-clock";
import { done, is, part } from "./check";

// The pace between list batches (lib/mail.ts, 1.5 s) passes on a virtual clock.
const clock = installVirtualClock({ maxMs: 1_500 });
const actual = memory.pipeline.bind(memory);
let failKeys = false;
let failRows = false;
/** The same short outage goes on after the key's write: nothing that gives a count back answers either. */
let goesOn = false, failBack = false;
/** The outage comes as the month is taken, after the portion was. */
let failMonth = false;
/** The outage comes once the readers were read. */
let failLater = false;
(memory as unknown as { pipeline: typeof memory.pipeline }).pipeline = (async (commands: (string | number)[][]) => {
  if (failKeys && commands.some((c) => c[0] === "EVAL" && String(c[1]).startsWith("-- marktmorgen:mail-click-key-live"))) {
    failBack = goesOn;
    throw new Error("redis: connection reset");
  }
  if (failMonth && commands.some((c) => c[0] === "INCRBY")) {
    failBack = goesOn;
    throw new Error("redis: connection reset");
  }
  if (failRows && commands.some((c) => c[0] === "HMGET" && String(c[1]).startsWith("nl:store:leads:"))) {
    failBack = goesOn;
    throw new Error("redis: connection reset");
  }
  if (failLater && commands.some((c) => c[0] === "HMGET" && String(c[1]).startsWith("nl:store:leads:"))) {
    const rows = await actual(commands);
    failBack = true;
    return rows;
  }
  if (failBack && commands.some((c) => (c[0] === "EVAL" && String(c[1]).startsWith("-- marktmorgen:give-back-floor")) || String(c[1]).startsWith("nl:mail:ramp:"))) throw new Error("redis: connection reset");
  return actual(commands);
}) as typeof memory.pipeline;

const SEQUENCE = { medium: "sequence" as const, campaign: "s-0123456789abcdef-0123456789abcdef" };

async function main(): Promise<void> {
  memory.clear();
  process.env.MARKETING_DAILY_CAP = "100000";
  sesObservation.configured = true;
  sesObservation.room = 100000;
  const owner = "linkkeys@example.com";
  await claimHandle(owner, "linkkeys", "Synthetic Link Keys", "");
  await ensureStatsId(owner);
  await ensureListId(owner);
  await setSubscription(owner, { customerId: "cus_LinkKeys00001", subscriptionId: "sub_LinkKeys00001", active: true, tier: "pro", period: paidPeriod() });
  await setMailSettings(owner, { fromName: "Synthetic Link Keys", address: "1 Test St, Portland, OR 97201" });
  const store = (await storeForEmail(owner))!;
  // One reader who allowed their link use to be seen, so the batch writes a key.
  await upsertContact(store.listId!, "reader@example.com", { agreed: true, explicit: true, source: "free", sid: store.sid, clicks: true, title: "The Guide" }, ROOM);

  part("The link keys cannot be written: nothing is sent, and what was taken is given back");
  const before = await usedThisMonth(store.listId, windowId(store));
  dispatch.calls = 0;
  dispatch.outcome = "sent";
  failKeys = true;
  const failed = await sendTo(store, ["reader@example.com"], "Synthetic", "Test only", "link-keys-retry", SEQUENCE).then(
    (r) => r,
    (error: unknown) => ({ threw: String(error) }),
  );
  failKeys = false;
  is("tried again later, never thrown", "stopped" in failed ? failed.stopped : "threw", "retry");
  is("the reader is still to be sent", "rest" in failed ? failed.rest : null, ["reader@example.com"]);
  is("nothing reached the provider", dispatch.calls, 0);
  is("the month's reservation is given back", await usedThisMonth(store.listId, windowId(store)), before);

  part("Tried again with Redis answering: sent once");
  const again = await sendTo(store, ["reader@example.com"], "Synthetic", "Test only", "link-keys-retry", SEQUENCE);
  is("sent, nothing left", [again.stopped, again.done, again.rest], [null, ["reader@example.com"], []]);
  is("one batch to the provider", dispatch.calls, 1);
  is("one email taken from the month", await usedThisMonth(store.listId, windowId(store)), before + 1);

  // Claude 3 ykH's LEVE on #5458 @63393a9b04: with no addresses lately brought in, rampRoom takes no portion, so the
  // give-back of the portion was never exercised. Here the list has had addresses brought in (startRamp, as an import
  // does), so the try takes a portion of the ramp, and the failed key write must give it back whole.
  part("A list with addresses lately brought in: the failed key write gives the ramp's portion back");
  await upsertContact(store.listId!, "second@example.com", { agreed: true, explicit: true, source: "free", sid: store.sid, clicks: true, title: "The Guide" }, ROOM);
  const ramp = `nl:mail:ramp:${healthId(store)}`;
  await startRamp(healthId(store), RAMP_TRIGGER);
  const rampBefore = memory.run(["GET", ramp]);
  is("the ramp is running", typeof rampBefore, "string");
  const monthBefore = await usedThisMonth(store.listId, windowId(store));
  dispatch.calls = 0;
  failKeys = true;
  const portioned = await sendTo(store, ["second@example.com"], "Synthetic", "Test only", "link-keys-retry", SEQUENCE).then(
    (r) => r,
    (error: unknown) => ({ threw: String(error) }),
  );
  failKeys = false;
  is("tried again later, never thrown", "stopped" in portioned ? portioned.stopped : "threw", "retry");
  is("nothing reached the provider", dispatch.calls, 0);
  is("the ramp's portion is given back: the ramp is as it was before the try", memory.run(["GET", ramp]), rampBefore);
  is("and the month's reservation too", await usedThisMonth(store.listId, windowId(store)), monthBefore);

  part("The give-back fails in the same outage: still tried again later, never thrown");
  await upsertContact(store.listId!, "third@example.com", { agreed: true, explicit: true, source: "free", sid: store.sid, clicks: true, title: "The Guide" }, ROOM);
  memory.run(["DEL", ramp]);
  await startRamp(healthId(store), RAMP_TRIGGER);
  dispatch.calls = 0;
  failKeys = true;
  goesOn = true;
  const outage = await sendTo(store, ["third@example.com"], "Synthetic", "Test only", "link-keys-outage", SEQUENCE).then((r) => ({ stopped: r.stopped, rest: r.rest }), (error: unknown) => ({ threw: String(error) }));
  failKeys = false;
  goesOn = failBack = false;
  is("the reader is still to be sent, and nothing reached the provider", [outage, dispatch.calls], [{ stopped: "retry", rest: ["third@example.com"] }, 0]);
  const recovered = await sendTo(store, ["third@example.com"], "Synthetic", "Test only", "link-keys-outage", SEQUENCE);
  is("and is sent once Redis answers", [recovered.done, dispatch.calls], [["third@example.com"], 1]);

  part("The readers cannot be read, or the email service took nothing: what was taken is given back as well");
  await upsertContact(store.listId!, "fourth@example.com", { agreed: true, explicit: true, source: "free", sid: store.sid, clicks: true, title: "The Guide" }, ROOM);
  for (const [name, stopped, calls] of [["the readers cannot be read", "retry", 0], ["the service took nothing", "sender", 1]] as const) {
    memory.run(["DEL", ramp]);
    await startRamp(healthId(store), RAMP_TRIGGER);
    const was = [memory.run(["GET", ramp]), await usedThisMonth(store.listId, windowId(store))];
    dispatch.calls = 0;
    failRows = calls === 0;
    dispatch.outcome = "waiting";
    const held = await sendTo(store, ["fourth@example.com"], "Synthetic", "Test only", "link-keys-held", SEQUENCE).then((r) => ({ stopped: r.stopped, rest: r.rest }), (error: unknown) => ({ threw: String(error) }));
    failRows = false;
    dispatch.outcome = "sent";
    is(`${name}: to be sent later`, [held, dispatch.calls], [{ stopped, rest: ["fourth@example.com"] }, calls]);
    is(`${name}: the portion and the month as they were`, [memory.run(["GET", ramp]), await usedThisMonth(store.listId, windowId(store))], was);
  }

  const said: string[] = [], quiet = console.error;
  console.error = (...words: unknown[]) => { said.push(String(words[0])); };
  const inLog = (name: string) => (name === "the month cannot be taken" ? "taking a batch's emails from the month, or giving them back, failed" : "giving back a batch's emails failed");
  part("Read before review: the giving back fails wherever the batch stops, and it is still known not to have gone");
  await upsertContact(store.listId!, "fifth@example.com", { agreed: true, explicit: true, source: "free", sid: store.sid, clicks: true, title: "The Guide" }, ROOM);
  for (const [name, to, stopped, calls] of [
    ["the month cannot be taken", "fifth@example.com", "retry", 0],
    ["the readers cannot be read", "fifth@example.com", "retry", 0],
    ["the service took nothing", "fifth@example.com", "sender", 1],
    ["the only reader left the list", "left@example.com", null, 1],
  ] as const) {
    memory.run(["DEL", ramp]);
    await startRamp(healthId(store), RAMP_TRIGGER);
    dispatch.calls = 0;
    goesOn = true;
    failMonth = name === "the month cannot be taken";
    failRows = name === "the readers cannot be read";
    failLater = calls === 1;
    dispatch.outcome = stopped === null ? "sent" : "waiting";
    said.length = 0;
    const held = await sendTo(store, [to], "Synthetic", "Test only", "link-keys-unreturned", SEQUENCE).then((r) => ({ stopped: r.stopped, rest: r.rest, uncertain: r.uncertain }), (error: unknown) => ({ threw: String(error) }));
    failMonth = failRows = failLater = goesOn = failBack = false;
    dispatch.outcome = "sent";
    is(name, [held, dispatch.calls], [{ stopped, rest: stopped === null ? [] : [to], uncertain: undefined }, calls]);
    is(`${name}: the log says what stayed taken`, said, [inLog(name), "giving back a batch's portion failed"]);
  }

  part("A reader who left the list takes nothing of the month or of the portion");
  memory.run(["DEL", ramp]);
  await startRamp(healthId(store), RAMP_TRIGGER);
  const whole = [memory.run(["GET", ramp]), await usedThisMonth(store.listId, windowId(store))];
  said.length = 0;
  const gone = await sendTo(store, ["left@example.com"], "Synthetic", "Test only", "link-keys-left", SEQUENCE);
  is("both are as they were, and nothing is said", [gone.stopped, [memory.run(["GET", ramp]), await usedThisMonth(store.listId, windowId(store))], said], [null, whole, []]);
  memory.run(["DEL", ramp]);
  await sendTo(store, ["left@example.com"], "Synthetic", "Test only", "link-keys-none", SEQUENCE);
  is("nor with no portions running", [memory.run(["GET", ramp]), said], [null, []]);
  await startRamp(healthId(store), RAMP_TRIGGER);

  part("A giving back that answers in no known shape is not given back");
  for (const [name, which, words] of [
    ["the emails", (c: (string | number)[]) => c[0] === "EVAL" && String(c[1]).startsWith("-- marktmorgen:give-back-floor"), "giving back a batch's emails failed"],
    ["the portion as read", (c: (string | number)[]) => c[0] === "GET" && c[1] === ramp, "giving back a batch's portion failed"],
    ["the portion as written", (c: (string | number)[]) => c[0] === "SET" && c[1] === ramp, "giving back a batch's portion failed"],
  ] as const) {
    said.length = 0;
    let taken = false;
    const under = memory.pipeline;
    memory.pipeline = (async (commands: (string | number)[][]) => {
      const replies = await under(commands);
      // From the readers on: the portion was taken by then.
      if (commands.some((c) => c[0] === "HMGET" && String(c[1]).startsWith("nl:store:leads:"))) taken = true;
      return taken && commands.some(which) ? commands.map(() => "odd") : replies;
    }) as typeof memory.pipeline;
    await sendTo(store, ["left@example.com"], "Synthetic", "Test only", "link-keys-odd", SEQUENCE);
    memory.pipeline = under;
    is(name, said, [words]);
  }
  {
    // Over the month: what was just taken is given back in the same try.
    said.length = 0;
    const under = memory.pipeline;
    memory.pipeline = (async (commands: (string | number)[][]) => {
      const replies = await under(commands);
      return commands[0][0] === "DECRBY" ? ["odd", 1] : replies;
    }) as typeof memory.pipeline;
    const over = await reserve(store, monthlyAllowance(store), true);
    memory.pipeline = under;
    is("a batch over the month: told so, and logged", [over, said], ["month", ["giving back a batch's place in the month's emails answered in an unknown shape; not tried again"]]);
    said.length = 0;
    is("nothing is said when it is given back", [await reserve(store, monthlyAllowance(store), true), said], ["month", []]);
  }
  console.error = quiet;
  clock.restore();
  done();
}

main().catch((error) => {
  clock.restore();
  console.error(error);
  process.exit(1);
});
