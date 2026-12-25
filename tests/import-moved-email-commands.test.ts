/**
 * Each email to somebody brought over costs, beside what it did before, at most MOVED_EMAIL_EXTRA_COMMANDS Redis
 * commands, the figure the imports cost line prices on every one (tests/plan-cost-registry.ts; review of #3476, cost
 * MEDIUM 1). Counted on the real send paths, a member's first email (runImport) and their reminder
 * (sendMoveReminders), every command recorded: the store's deleted people read (one HMGET: suppressedAmong; a first
 * email reads them once more after its link is written, so a reminder costs one command fewer), the
 * creator's list's rows (one HMGET: leftListAmong), the stop mark (one EXISTS: remindersStoppedAmong), and the stop
 * link written with its three erasure notes (lib/checkout-recovery.ts moveStopLink, lib/erasure-index.ts
 * noteForErasure). Synthetic only: Stripe and the sender are stand-ins for fetch, Redis is lib/redis-memory.ts.
 */
import { addProduct, claimHandle, ensureListId, ensureStatsId, ownerKey, setMailSettings, setProductLink, setStripeAccount, setSubscription, storeForEmail, storeRef } from "@/lib/store";
import { MOVED_EMAIL_EXTRA_COMMANDS, addRows, finishUpload, runImport, sendMoveReminders, startImport } from "@/lib/imports";
import { INVITE_UNLESS_ERASED } from "@/lib/move-members";
import { erasePerson } from "@/lib/person-erasure";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";

const DAY = 86_400;
const POSTAL = "12 Harbor Lane, Portland, ME 04101, USA";
type Sent = { to: string | string[]; text: string };
const emails: Sent[] = [];

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.hostname === "api.resend.com" && url.pathname.startsWith("/emails")) {
    const body = JSON.parse(String(init?.body)) as Sent | Sent[];
    for (const one of Array.isArray(body) ? body : [body]) emails.push(one);
    return new Response(JSON.stringify(Array.isArray(body) ? { data: body.map((_, i) => ({ id: `email_${i}` })) } : { id: "email_1" }));
  }
  return new Response(JSON.stringify({ object: "list", data: [], has_more: false }));
}) as typeof fetch;

/** The commands an email to somebody brought over adds, by what they read or write. */
const GUARDS: [string, (c: (string | number)[]) => boolean][] = [
  ["the store's deleted people", (c) => c[0] === "HMGET" && String(c[1]).startsWith("nl:erased:")],
  ["the list's rows", (c) => c[0] === "HMGET" && String(c[1]).startsWith("nl:store:leads:")],
  ["the stop mark", (c) => c[0] === "EXISTS" && String(c[1]).startsWith("nl:recover:off:")],
  ["the stop link's erasure notes", (c) => String(c[1]).startsWith("nl:erase:ix:")],
  // Kept only while the address is not deleted from the store (#5167): one EVAL (KEEP_UNLESS_ERASED), its link the first
  // key, billed with its HMGET and SET (billed below).
  ["the stop link", (c) => c[0] === "EVAL" && String(c[1]).startsWith("-- marktmorgen:reading-copy:v1") && String(c[3]).startsWith("nl:recover:link:")],
];
const original = redis.pipeline.bind(redis);
async function recorded<T>(run: () => Promise<T>): Promise<{ result: T; commands: (string | number)[][] }> {
  const commands: (string | number)[][] = [];
  redis.pipeline = async (batch: (string | number)[][]) => {
    commands.push(...batch);
    return original(batch);
  };
  try {
    return { result: await run(), commands };
  } finally {
    redis.pipeline = original;
  }
}
const guardsIn = (commands: (string | number)[][]) => Object.fromEntries(GUARDS.map(([name, test]) => [name, commands.filter(test).length]));
const total = (counts: Record<string, number>) => Object.values(counts).reduce((s, n) => s + n, 0);
/** The guards' commands as Upstash bills them: the stop link's script is one, plus its HMGET and SET. */
const billed = (counts: Record<string, number>) => total(counts) + 2 * (counts["the stop link"] ?? 0);

async function main(): Promise<void> {
  process.env.STRIPE_SECRET_KEY = "sk_test_move_only_a_stand_in";
  process.env.RESEND_API_KEY = "re_test_move_only_a_stand_in";
  redis.clear();
  const OWNER = "count-owner@example.com";
  await claimHandle(OWNER, "countshop", "Harbor Kitchen", "");
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setMailSettings(OWNER, { fromName: "Harbor Kitchen", address: POSTAL });
  await setStripeAccount(OWNER, "acct_MovedCount1", true);
  await setSubscription(OWNER, { customerId: "cus_MovedCount1", subscriptionId: "sub_MovedCount1", active: true, period: paidPeriod() });
  const club = await addProduct(OWNER, "The Inner Circle", "", "29", { interval: "month", trialDays: 0, payments: 0 });
  if (!club.ok) throw new Error("no product");
  await setProductLink(OWNER, club.product.id, "https://example.com/club");
  const store = (await storeForEmail(OWNER))!;
  const member = "fern@example.com";
  const in20 = Math.floor(Date.now() / 1000) + 20 * DAY;

  part("A member's first email: the commands it adds are what MOVED_EMAIL_EXTRA_COMMANDS prices");
  const m = await startImport(store, OWNER, "members", { expected: 1, file: "patrons.csv", stopped: true });
  if (!m.ok) throw new Error(`members not started: ${m.reason}`);
  await addRows(store, m.job.id, [["2", member, "The Inner Circle", new Date(in20 * 1000).toISOString().slice(0, 10), ""]]);
  await finishUpload(store, m.job.id);
  // Every pass recorded; the one that emails the member is counted.
  let job: Awaited<ReturnType<typeof runImport>> | undefined;
  let mailing = { "no pass emailed": 0 } as Record<string, number>;
  let chunks = -1;
  for (let i = 0; i < 10 && job?.state !== "done"; i += 1) {
    const before = emails.length;
    const pass = await recorded(() => runImport(m.job.id, Date.now() + 30_000));
    job = pass.result;
    if (emails.length > before) {
      mailing = guardsIn(pass.commands);
      chunks = pass.commands.filter((c) => c[0] === "EVAL" && c[1] === INVITE_UNLESS_ERASED).length;
    }
  }
  // The same pass may write the member's chunk, whose own deleted-people read (one HMGET before the repeat check, and
  // the script) is priced a chunk, not an email (the cost line's basis): it is taken out here.
  if (chunks > 0) mailing["the store's deleted people"] -= chunks;
  is("control: the member is emailed once, with a stop link", [job?.state, emails.filter((e) => [e.to].flat()[0] === member).length], ["done", 1]);
  is("control: that pass also wrote the member's chunk (one script), its read priced a chunk", chunks, 1);
  is("each guard once, and who was deleted once more just before it goes", mailing, { "the store's deleted people": 2, "the list's rows": 1, "the stop mark": 1, "the stop link's erasure notes": 3, "the stop link": 1 });
  is("as many as the cost line prices an email", billed(mailing), MOVED_EMAIL_EXTRA_COMMANDS);

  part("The member's reminder: the same commands but that second look, as it goes alone right after its link");
  const before = emails.length;
  const reminder = await recorded(() => sendMoveReminders(Date.now() + 30_000, (in20 - 2 * DAY + 3_600) * 1000));
  is("control: the reminder goes, once", [reminder.result.sent, emails.length - before], [1, 1]);
  const reminded = guardsIn(reminder.commands);
  is("each guard once", reminded, { "the store's deleted people": 1, "the list's rows": 1, "the stop mark": 1, "the stop link's erasure notes": 3, "the stop link": 1 });
  is("one fewer than the cost line prices an email", billed(reminded), MOVED_EMAIL_EXTRA_COMMANDS - 1);

  part("Somebody deleted while the other links of their portion are written (#5167)");
  const [ana, bea] = ["ana@example.com", "bea@example.com"];
  for (const listless of [false, true]) {
    // A store made before every store had a list: the import's own rows give it one while the run holds the store as read.
    const record = await ownerKey(storeRef(store));
    if (listless) {
      const { listId: hadList, ...kept } = JSON.parse(String(redis.run(["GET", record]))) as Record<string, unknown>;
      redis.run(["SET", record, JSON.stringify(kept)]);
      is("control: no list", [Boolean(hadList), (await storeForEmail(OWNER))!.listId ?? null], [true, null]);
    }
    const start = await startImport(store, OWNER, "members", { expected: 2, file: "patrons.csv", stopped: true });
    if (!start.ok) throw new Error(`members not started: ${start.reason}`);
    const names = listless ? ["cleo@example.com", "dora@example.com"] : [ana, bea];
    await addRows(store, start.job.id, names.map((email, i) => [String(10 + i), email, "The Inner Circle", new Date(in20 * 1000).toISOString().slice(0, 10), ""]));
    await finishUpload(store, start.job.id);
    const sentBefore = emails.length;
    const links = () => redis.keys().filter((key) => key.startsWith("nl:recover:link:")).map((key) => (JSON.parse(String(redis.run(["GET", key]))) as { e: string }).e);
    let gone = "";
    let ok = false;
    // The store's own record read between the stop mark and the first link: a list read once is not read again for each link.
    let marked = false;
    let rereads = 0;
    redis.pipeline = async (batch: (string | number)[][]) => {
      if (guardsIn(batch)["the stop mark"]) marked = true;
      if (guardsIn(batch)["the stop link"]) marked = false;
      if (marked && batch.some((command) => command.includes(record))) rereads += 1;
      const there = names.filter((email) => links().includes(email));
      if (!gone && there.length === 1 && guardsIn(batch)["the stop link"]) {
        gone = there[0];
        ok = (await erasePerson((await storeForEmail(OWNER))!, gone, { kind: "person" })).ok;
      }
      return original(batch);
    };
    let ended: Awaited<ReturnType<typeof runImport>> | undefined;
    for (let i = 0; i < 12 && ended?.state !== "done"; i += 1) ended = await runImport(start.job.id, Date.now() + 30_000);
    redis.pipeline = original;
    const written = emails.slice(sentBefore).map((e) => [e.to].flat()[0]);
    is("deleted in between; the other one is written to once, and no link names them", [names.includes(gone), ok, ended?.state, written, links().includes(gone)], [true, true, "done", names.filter((email) => email !== gone), false]);
    is("the list read once for the portion, not once a link", rereads, 0);
  }
  done();
}

void main();
