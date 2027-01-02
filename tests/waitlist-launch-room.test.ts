/**
 * A launch's batch that the store's month of emails did not cover, or that was refused, was passed over for good, and
 * at the end the waitlist was deleted (#3934): the people in it never got the email they were promised, and nothing was
 * left to send it with. The launch now sends what the month covers, then stops and keeps the others.
 *
 * The real launch and its five-minute job (runLaunches), on the in-memory Redis; the sender is a stand-in. Synthetic
 * people and store only.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { WaitlistPanel } from "@/components/waitlist-panel";
import { readListing } from "@/lib/catalog";
import { addProduct, claimHandle, ensureListId, ensureStatsId, setSubscription, storeForEmail, storeForHandle } from "@/lib/store";
import { allowanceUsed, allowancesUsedStrict, giveAllowance, takeAllowance } from "@/lib/store-allowance";
import { launch, runLaunches, setSoon, waitlistViews } from "@/lib/waitlist";
import { LAUNCH_BATCH } from "@/lib/waitlist-rules";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { withinOneUtcDay } from "./one-utc-day";
import { store as redis } from "./redis-stub";
import { installSesMailFixture } from "./ses-mail-fixture";

withinOneUtcDay();
const OWNER = "owner@example.com";
/** What the other sender answers a batch; Amazon takes every email. */
let answer = 200;
const mail = installSesMailFixture({
  onResend: (messages) => (answer === 200 ? Response.json({ data: messages.map((_, i) => ({ id: `synthetic_${i}` })) }) : Response.json({ name: "validation_error", message: "Synthetic refusal" }, { status: answer })),
});
const emailed = () => mail.sent.map((one) => one.to[0]).sort();

async function main(): Promise<void> {
  process.env.RESEND_API_KEY = "re_test_waitlist_only";
  await claimHandle(OWNER, "harbor", "Harbor Kitchen", "");
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_waitroom01", subscriptionId: "sub_waitroom01", active: true, tier: "pro", period: paidPeriod() });
  const store = async () => (await storeForEmail(OWNER))!;
  const sid = (await store()).statsId!;
  const real = redis.pipeline.bind(redis);
  const person = (i: number) => `reader${String(i).padStart(3, "0")}@example.com`;
  const everyone = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => person(from + i));

  /** Leaves the store so many emails this month. */
  const leave = async (left: number) => {
    const now = await store();
    await giveAllowance(now, "email", await allowanceUsed(now, "email"));
    const { figure } = (await allowancesUsedStrict(now, ["email"]))![0];
    await takeAllowance(now, "email", figure - left);
  };
  /** A product launched to so many people, with so many emails left in the month. */
  const launched = async (people: number, left: number) => {
    mail.clearCaptured();
    mail.configure();
    answer = 200;
    const added = await addProduct(OWNER, "The Bread Book", "", "39", null);
    if (!added.ok) throw new Error("no product");
    const pid = added.product.id, item = (await readListing(await store(), pid))!;
    await setSoon(await store(), pid, true);
    for (const [i, email] of everyone(0, people).entries()) {
      await real([["HSET", `nl:wl:${sid}:${pid}`, email, JSON.stringify({ at: 1, ok: 1, c: false, t: String(i).padStart(4, "0").repeat(12) })]]);
    }
    const start = async () => launch(await store(), item, { note: "", address: "1 Main St, Portland, OR 97201" });
    is(`launched to ${people}`, await start(), { ok: true, total: people });
    await leave(left);
    return { pid, start };
  };
  const run = () => runLaunches(storeForHandle, readListing, Date.now() + 10_000);
  /** Who is still on the waitlist, whether the launch is still queued, and how it ended. */
  const after = async (pid: string) => {
    const [names, queued] = await real([["HKEYS", `nl:wl:${sid}:${pid}`], ["SISMEMBER", "nl:wl:jobs", `${sid}|${pid}`]]);
    const { launch: job } = (await waitlistViews(await store(), [pid]))[pid];
    return { waiting: (names as string[]).sort(), queued, sent: job?.sent, stopped: Boolean(job?.stopped), why: job?.why ?? "" };
  };
  /** What the studio says of it. */
  const said = async (pid: string) =>
    renderToStaticMarkup(createElement(WaitlistPanel, { email: OWNER, productId: pid, initial: (await waitlistViews(await store(), [pid]))[pid] } as never)).replace(/&#x27;/g, "'");

  part("The month's emails cover some of the people");
  {
    const { pid, start } = await launched(LAUNCH_BATCH + 5, LAUNCH_BATCH + 2);
    await run();
    is("as many as the month covers get it", emailed(), everyone(0, LAUNCH_BATCH + 2));
    is("the launch stops, and the others stay on the waitlist", await after(pid), { waiting: everyone(LAUNCH_BATCH + 2, LAUNCH_BATCH + 5), queued: 0, sent: LAUNCH_BATCH + 2, stopped: true, why: "emails" });
    is("the studio says why, and what to do", (await said(pid)).includes(`The waitlist email stopped because your store has no emails left: ${LAUNCH_BATCH + 2} of ${LAUNCH_BATCH + 5} went out. Whoever did not get it is still on the waitlist. To email them, wait until your store has emails again, then mark it coming soon again, then put it on sale.`), true);
    mail.clearCaptured();
    await leave(3);
    await run();
    is("no later run sends more by itself", emailed(), []);
    await setSoon(await store(), pid, true);
    is("started again, with emails for the three left", await start(), { ok: true, total: 3 });
    await run();
    is("those three get it, once, and the waitlist goes", [emailed(), await after(pid)], [everyone(LAUNCH_BATCH + 2, LAUNCH_BATCH + 5), { waiting: [], queued: 0, sent: 3, stopped: false, why: "" }]);
  }
  for (const [people, left] of [[3, 2], [3, 1], [3, 0], [3, 3]]) {
    const { pid } = await launched(people, left);
    await run();
    is(`${left} emails left for ${people}: ${left} get it, and the others stay`, [emailed(), await after(pid)], [everyone(0, left), { waiting: everyone(left, people), queued: 0, sent: left, stopped: left < people, why: left < people ? "emails" : "" }]);
  }

  {
    const { pid } = await launched(3, 0);
    for (const key of redis.keys().filter((one) => one.startsWith("nl:allow:email:"))) await real([["INCRBY", key, 2]]);
    await run();
    is("more used than the month has, as after a smaller plan: the launch stops, and the others stay", [emailed(), await after(pid)], [[], { waiting: everyone(0, 3), queued: 0, sent: 0, stopped: true, why: "emails" }]);
  }
  {
    const made = await launched(LAUNCH_BATCH + 2, 0);
    const list = `nl:wl:${sid}:${made.pid}`;
    await real([["HDEL", list, ...everyone(0, LAUNCH_BATCH + 2)], ["HSET", list, "unsure@example.com", JSON.stringify({ at: 1, ok: 0, c: false, t: "ab".repeat(24) })]]);
    await run();
    is("none left, and everyone who was to get it has left the waitlist: the launch ends, and the waitlist goes", [emailed(), await after(made.pid)], [[], { waiting: [], queued: 0, sent: 0, stopped: false, why: "" }]);
  }

  part("A batch that does not go");
  const email = (command: (string | number)[]) => String(command[1]).startsWith("nl:allow:email:");
  /** The month's emails answer `reply` when they are read, or when some are taken. */
  const bend = (what: "read" | "taken", reply: unknown[]) => {
    redis.pipeline = (async (list: (string | number)[][]) => (email(list[0]) && (list[0][0] === "GET") === (what === "read") ? reply : real(list))) as typeof redis.pipeline;
  };
  {
    const { pid } = await launched(4, 40);
    bend("read", ["garbled"]);
    await run();
    redis.pipeline = real;
    is("the month's emails do not read: the batch is asked for whole, and goes", [emailed(), (await after(pid)).waiting], [everyone(0, 4), []]);
  }
  for (const [what, left, people, wrong] of [
    ["the month does not read once, and has too few emails", 75, 80, (list: (string | number)[][], reads: number) => list[0][0] === "GET" && reads === 1],
    ["another email of the store takes one in between", 4, 4, () => false],
  ] as const) {
    const { pid } = await launched(people, left);
    let reads = 0;
    redis.pipeline = (async (list: (string | number)[][]) => {
      if (email(list[0]) && list[0][0] === "GET") reads += 1;
      if (email(list[0]) && wrong(list, reads)) return ["garbled"];
      const reply = await real(list);
      if (email(list[0]) && list[0][0] === "GET" && reads === 1) await real([["INCRBY", list[0][1], 1]]);
      return reply;
    }) as typeof redis.pipeline;
    await run();
    redis.pipeline = real;
    is(`${what}: the launch waits, with everyone`, [emailed(), await after(pid)], [[], { waiting: everyone(0, people), queued: 1, sent: 0, stopped: false, why: "" }]);
    await run();
    is("and the next run sends what the month covers", emailed().length, left === 4 ? 3 : 75);
  }
  {
    const { pid } = await launched(4, 4);
    let once = false;
    redis.pipeline = (async (list: (string | number)[][]) => {
      const reply = await real(list);
      if (!once && email(list[0]) && list[0][0] === "GET") { once = true; await real([["INCRBY", list[0][1], 4]]); }
      return reply;
    }) as typeof redis.pipeline;
    await run();
    redis.pipeline = real;
    is("other emails take all that was left in between: the launch stops, and says that none are left", [emailed(), await after(pid)], [[], { waiting: everyone(0, 4), queued: 0, sent: 0, stopped: true, why: "emails" }]);
  }
  /** The launch stopped with everyone on the waitlist, the studio says so, and started again it goes to each once. */
  const stopped = async (what: string, { pid, start }: Awaited<ReturnType<typeof launched>>) => {
    is(`${what}: the launch stops, and everyone stays on the waitlist`, [emailed(), await after(pid)], [[], { waiting: everyone(0, 4), queued: 0, sent: 0, stopped: true, why: "refused" }]);
    is("the studio says so", (await said(pid)).includes("The waitlist email stopped because its emails could not be sent: 0 of 4 went out. Whoever did not get it is still on the waitlist. To email them, mark it coming soon again, then put it on sale."), true);
    await setSoon(await store(), pid, true);
    await start();
    await run();
    is("started again, it goes to each, once", emailed(), everyone(0, 4));
  };
  for (const [what, before] of [["once", 0], ["for a whole day", 86_400]] as const) {
    const made = await launched(4, 40);
    const key = `nl:wl:${sid}:${made.pid}:job`, job = JSON.parse(String(redis.run(["GET", key])));
    if (before) redis.run(["SET", key, JSON.stringify({ ...job, started: job.started - before })]);
    bend("taken", []);
    await run();
    redis.pipeline = real;
    if (before) { await stopped(`no emails are taken from the month, ${what}`, made); continue; }
    is(`no emails are taken from the month, ${what}: the launch waits, with everyone`, [emailed(), await after(made.pid)], [[], { waiting: everyone(0, 4), queued: 1, sent: 0, stopped: false, why: "" }]);
    await run();
    is("and the next run sends to each, once", emailed(), everyone(0, 4));
  }
  {
    const made = await launched(4, 40);
    redis.pipeline = (async (list: (string | number)[][]) => {
      const reply = await real(list);
      return email(list[0]) && list[0][0] !== "GET" ? [] : reply;
    }) as typeof redis.pipeline;
    await run();
    redis.pipeline = real;
    await stopped("the emails are taken from the month, and the answer is lost", made);
  }
  {
    const made = await launched(4, 40);
    mail.disableSes();
    answer = 422;
    await run();
    mail.configure();
    answer = 200;
    await stopped("the sender refuses them", made);
  }
  done();
}

main().catch((error) => { console.error(error); process.exit(1); });
