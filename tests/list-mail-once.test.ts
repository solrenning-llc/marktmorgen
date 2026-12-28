/**
 * An email to a list is written once to each person, however many tries it takes (#4282).
 *
 * Amazon's mark for each person it took is kept under a key, and whoever has one is left out of a retry (lib/ses.ts).
 * The key held how many went at a time and how far the email had got. Both change by themselves: a first try uses up
 * the day's room, so the retry is cut shorter, and what was saved before the interruption is not where the next try
 * ends. Each change made a new key, under which nobody was marked, and the same people were written to again.
 *
 * Synthetic store and people; Amazon is tests/ses-mail-fixture.ts.
 */
import { advanceBroadcast } from "@/lib/broadcasts";
import { upsertContact } from "@/lib/contacts";
import { sendTo } from "@/lib/mail";
import { LIST_MARK_DAYS, sesBatch, sesConfig, sesReady } from "@/lib/ses";
import { LAUNCH_HOLD_SECONDS } from "@/lib/waitlist-rules";
import { claimHandle, ensureListId, ensureStatsId, setMailSettings, setSubscription, storeForEmail, storeForHandle } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { ROOM } from "./data-room";
import { advance, store as redis } from "./redis-stub";
import { installSesMailFixture } from "./ses-mail-fixture";

const OWNER = "list-once@example.com";
const mail = installSesMailFixture();
const people = Array.from({ length: 100 }, (_, i) => `reader${String(i).padStart(3, "0")}@example.com`);
/** How many people got it, and the most times any of them did. */
function got(): { people: number; most: number } {
  const times = new Map<string, number>();
  for (const one of mail.sent) for (const to of one.to) times.set(to, (times.get(to) ?? 0) + 1);
  return { people: times.size, most: Math.max(0, ...times.values()) };
}

async function shop() {
  redis.clear();
  mail.clearCaptured();
  mail.configure();
  mail.setSesOutcome("ok");
  await mail.setReady(true, { max24: 50_000, rate: 100 });
  const made = await claimHandle(OWNER, "listonce", "List Once Kitchen", "");
  if (!made.ok) throw new Error("no store");
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_ListOnce00001", subscriptionId: "sub_ListOnce00001", active: true, tier: "pro", period: paidPeriod() });
  await setMailSettings(OWNER, { fromName: "List Once Kitchen", address: "1 Main St, Portland, OR 97201" });
  const store = (await storeForEmail(OWNER))!;
  for (const email of people) await upsertContact(store.listId as string, email, { agreed: true, explicit: true, source: "free" }, ROOM);
  return store;
}

async function main(): Promise<void> {
  part("The same people, tried again with less room left in the day");
  const store = await shop();
  process.env.MARKETING_DAILY_CAP = "150";
  const first = await sendTo(store, people, "Hello", "It is ready.", "bc:once");
  is("the first try wrote to all 100", [first.stopped, first.done.length, got()], [null, 100, { people: 100, most: 1 }]);
  const again = await sendTo(store, people, "Hello", "It is ready.", "bc:once");
  is("the retry, cut to the 50 the day has left, wrote to nobody twice", [again.stopped, again.done.length, got()], ["day", 50, { people: 100, most: 1 }]);
  process.env.MARKETING_DAILY_CAP = "1000";
  const other = await sendTo(store, people.slice(0, 3), "Another", "Another one.", "bc:other");
  is("control: another email goes to the same people", [other.stopped, other.done.length, got()], [null, 3, { people: 100, most: 2 }]);

  part("A longer list, taken up again from the middle of what went");
  const long = await shop();
  const everyone = [...people, ...Array.from({ length: 50 }, (_, i) => `later${i}@example.com`)];
  for (const email of everyone.slice(100)) await upsertContact(long.listId as string, email, { agreed: true, explicit: true, source: "free" }, ROOM);
  await sendTo(long, everyone, "Hello", "It is ready.", "bc:long");
  is("the first try wrote to all 150, in two lots", got(), { people: 150, most: 1 });
  await sendTo(long, everyone.slice(50), "Hello", "It is ready.", "bc:long");
  is("the lots fall elsewhere, and nobody is written to twice", got(), { people: 150, most: 1 });

  part("An email whose progress was not saved, sent over two days");
  const seller = await shop();
  process.env.MARKETING_DAILY_CAP = "150";
  const id = "333333333333333333333333";
  const key = `nl:mail:bc:${id}`;
  const record = { id, listId: seller.listId, handle: seller.handle, subject: "Hello", body: "It is ready.", productId: null, notProductId: null, who: "all", narrow: null, status: "sending", createdAt: 100, sendAt: 100, finishedAt: 0, total: 100, sent: 0, failures: 0, note: "", listed: true, tagged: true, test: null };
  redis.run(["SET", key, JSON.stringify(record)]);
  redis.run(["RPUSH", `${key}:to`, ...people]);
  redis.run(["SADD", "nl:mail:queue", id]);
  const run = () => advanceBroadcast(id, storeForHandle, Date.now() + 30_000);
  is("the first run wrote to all 100", [(await run())?.status, got()], ["sent", { people: 100, most: 1 }]);
  // The run was cut short before any of that was written down.
  redis.run(["SET", key, JSON.stringify(record)]);
  redis.run(["DEL", `${key}:to`]);
  redis.run(["RPUSH", `${key}:to`, ...people]);
  redis.run(["SADD", "nl:mail:queue", id]);
  const cut = await run();
  is("the next run stops at the day's room, half way, with nobody written to twice", [cut?.status, cut?.sent, got()], ["waiting", 50, { people: 100, most: 1 }]);
  process.env.MARKETING_DAILY_CAP = "1000";
  const rest = await run();
  is("the day after finishes it from there, and still nobody twice", [rest?.status, rest?.sent, got()], ["sent", 100, { people: 100, most: 1 }]);

  part("The interruption, taken up again only when the month turns");
  const late = await shop();
  const again31 = () => {
    redis.run(["SET", key, JSON.stringify({ ...record, listId: late.listId })]);
    redis.run(["DEL", `${key}:to`]);
    redis.run(["RPUSH", `${key}:to`, ...people]);
    redis.run(["SADD", "nl:mail:queue", id]);
  };
  again31();
  is("the first run wrote to all 100", [(await run())?.status, got()], ["sent", { people: 100, most: 1 }]);
  again31();
  advance(31 * 86_400_000);
  await mail.setReady(true, { max24: 50_000, rate: 100 });
  is("a month later it finishes, and nobody is written to twice", [(await run())?.status, got()], ["sent", { people: 100, most: 1 }]);
  const marks = () => redis.keys().filter((k) => k.startsWith("nl:ses:did:")).map((k) => Number(redis.run(["TTL", k]))).sort((a, b) => a - b);
  redis.clear();
  await mail.setReady(true, { max24: 50_000, rate: 100 });
  const one = (to: string) => ({ from: "Shop <shop@marktmorgen.com>", to, subject: "Hello", text: "It is ready." });
  await sesBatch(sesConfig()!, (await sesReady())!, [one("one@example.com")], "bc:kept");
  is("its marks last as long as the list of who it goes to can", marks(), [60 * 86_400]);
  await sesBatch(sesConfig()!, (await sesReady())!, [one("three@example.com")], "cm:0123456789abcdef0123456789abcdef:0:1");
  is("a community announcement's too, which can wait for the month as well", marks(), [60 * 86_400, 60 * 86_400]);
  await sesBatch(sesConfig()!, (await sesReady())!, [one("two@example.com")], "flow:kept");
  is("control: another batch's last two days", marks(), [2 * 86_400, 60 * 86_400, 60 * 86_400]);

  part("Read before review: every email to a list, and whoever may have got it, keep their marks as long as the list");
  is("a waitlist's launch is held as long as its marks are kept", LIST_MARK_DAYS.get("waitlist"), LAUNCH_HOLD_SECONDS / 86_400);
  const id32 = "0123456789abcdef0123456789abcdef";
  for (const [what, batch, days] of [["a product's update", `upd:${id32}:0:1`, 60], ["an event's notice", `cmev:${id32}:0:1`, 60], ["a waitlist's launch", "waitlist:s1:p1:1:0", 120], ["a list whose name only begins so", "bcc:1", 2]] as const) {
    for (const [answer, ses, family] of [["taken", "ok", "nl:ses:did:"], ["its answer lost", "lost", "nl:ses:maybe:"]] as const) {
      redis.clear();
      await mail.setReady(true, { max24: 50_000, rate: 100 });
      mail.setSesOutcome(ses);
      await sesBatch(sesConfig()!, (await sesReady())!, [one("four@example.com")], batch, { maybeMarks: true });
      is(`${what}, ${answer}: ${days} days`, redis.keys().filter((k) => k.startsWith(family)).map((k) => Number(redis.run(["TTL", k]))), [days * 86_400]);
    }
  }
  mail.setSesOutcome("ok");

  part("Control: people not reached before the interruption are written to by the next run");
  const half = await shop();
  await sendTo(half, people.slice(0, 40), "Hello", "It is ready.", `bc:${id}`);
  redis.run(["SET", key, JSON.stringify({ ...record, listId: half.listId })]);
  redis.run(["RPUSH", `${key}:to`, ...people]);
  redis.run(["SADD", "nl:mail:queue", id]);
  is("all 100 have it, once each", [(await run())?.status, got()], ["sent", { people: 100, most: 1 }]);

  delete process.env.MARKETING_DAILY_CAP;
  mail.restore();
  done();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
