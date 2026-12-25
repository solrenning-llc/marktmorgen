/**
 * A waitlist's launch and the store's own figure of emails (#3934). A batch the figure did not take was passed over
 * for good, and at the end the waitlist was deleted: nobody was emailed and nothing was left to email them with. The
 * Store plan's figure (75 a month) is smaller than one batch (100), so any launch to more people than that sent none.
 * Now a batch is no larger than the room left, a launch with no room waits with everyone still on it, and one the
 * email service refuses as it is stops and keeps its waitlist. Synthetic; no provider is called.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { addProduct, claimHandle, ensureListId, ensureStatsId, noteTakedown, setSubscription, storeForEmail, storeForHandle } from "@/lib/store";
import { readListing } from "@/lib/catalog";
import { launch, runLaunches, setSoon, waitlistViews } from "@/lib/waitlist";
import { STORE_ALLOWANCES } from "@/lib/store-allowance-rules";
import { takeAllowance } from "@/lib/store-allowance";
import { WaitlistPanel } from "@/components/waitlist-panel";
import { store as redis } from "./redis-stub";
import { installSesMailFixture } from "./ses-mail-fixture";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";

// Half past an hour, in the middle of a UTC day; moved by hand.
let clock = Math.floor(Date.now() / 86_400_000) * 86_400_000 + 36 * 3_600_000 + 30 * 60_000;
Date.now = () => clock;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** To the start of the next hour, or of the next UTC day. */
const next = (span: number) => {
  clock = (Math.floor(clock / span) + 1) * span + 60_000;
};

const batches: { to: string[]; key: string | null; tags: string }[] = [];
let answer = 200;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.hostname === "api.resend.com" && url.pathname === "/emails/batch") {
    const mails = JSON.parse(String(init?.body)) as { to: string[]; tags?: unknown }[];
    const to = mails.map((m) => m.to[0]);
    batches.push({ to, key: new Headers(init?.headers).get("idempotency-key"), tags: JSON.stringify(mails.map((m) => m.tags)) });
    return answer === 200 ? Response.json({ data: to.map((_, i) => ({ id: `synthetic_${i}` })) }) : Response.json({ message: "synthetic" }, { status: answer });
  }
  return new Response("{}", { status: 404 });
}) as typeof fetch;
const wrote = () => batches.flatMap((b) => b.to);

const ADDRESS = "1 Main St, Portland, OR 97201";
const STORE = STORE_ALLOWANCES.creator.email;
const people = (n: number) => Array.from({ length: n }, (_, i) => `reader${String(i).padStart(3, "0")}@example.com`);
const place = (i: number) => JSON.stringify({ at: 1, ok: 1, c: false, t: String(i % 10).repeat(48), w: 1 });

let stores = 0;
/** A store on the Store plan with `n` people confirmed on the waitlist of each of its products, all launched. */
async function launched(n: number, products = 1) {
  stores += 1;
  const id = stores;
  const owner = `owner${id}@example.com`;
  await claimHandle(owner, `harbor${id}`, `Harbor ${id}`, "");
  await ensureStatsId(owner);
  await ensureListId(owner);
  const pay = (tier: "creator" | "pro" = "creator") =>
    setSubscription(owner, { customerId: `cus_LaunchRoom${id}`, subscriptionId: `sub_LaunchRoom${id}`, active: true, tier, period: paidPeriod(clock) });
  await pay();
  const current = async () => (await storeForEmail(owner))!;
  const pids: string[] = [];
  for (let p = 0; p < products; p += 1) {
    const added = await addProduct(owner, `The Bread Book ${p}`, "", "39", null);
    if (!added.ok) throw new Error("no product");
    const product = (await readListing(await current(), added.product.id))!;
    await setSoon(await current(), product.id, true);
    for (const [i, email] of people(n).entries()) redis.run(["HSET", `nl:wl:${(await current()).statsId}:${product.id}`, email, place(i)]);
    const started = await launch(await current(), product, { note: "", address: ADDRESS });
    is("control: launched for everyone", started.ok && started.total, n);
    pids.push(product.id);
  }
  const sid = (await current()).statsId!;
  batches.length = 0;
  answer = 200;
  return {
    owner,
    sid,
    pids,
    pay,
    switchOff: (off: boolean) => noteTakedown(owner, null, off),
    /** Its plan becomes a paid one whose money for the month was never set aside. */
    unfunded: () => setSubscription(owner, { customerId: `cus_LaunchRoom${id}`, subscriptionId: `sub_LaunchRoom${id}`, active: true, tier: "creator", period: { ...paidPeriod(clock), funded: true } }),
    spend: async (n: number) => (await takeAllowance(await current(), "email", n)).ok,
    cancel: () => setSubscription(owner, { customerId: `cus_LaunchRoom${id}`, subscriptionId: `sub_LaunchRoom${id}`, active: false, tier: "creator", period: paidPeriod(clock) }),
    view: async (pid = pids[0]) => (await waitlistViews(await current(), [pid]))[pid]!,
    waiting: (pid = pids[0]) => redis.run(["HLEN", `nl:wl:${sid}:${pid}`]),
    queued: (pid = pids[0]) => redis.run(["SISMEMBER", "nl:wl:jobs", `${sid}|${pid}`]),
    again: async () => {
      const product = (await readListing(await current(), pids[0]))!;
      await setSoon(await current(), pids[0], true);
      return launch(await current(), product, { note: "", address: ADDRESS });
    },
  };
}
const run = () => runLaunches(storeForHandle, readListing, clock + 10_000);
const words = (view: unknown) =>
  renderToStaticMarkup(createElement(WaitlistPanel, { productId: "p1", initial: view as never, suggestedAddress: "", price: "$39.00" }))
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ");

/** Runs `job` with every pipeline that names a key starting `prefix` in `command` failing, and answers what was sent. */
const real = redis.pipeline.bind(redis);
async function failing<T>(command: string, prefix: string, job: () => Promise<T>): Promise<T> {
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands.some((c) => c[0] === command && String(c[1]).startsWith(prefix))) throw new Error("synthetic: Redis did not answer");
    return real(commands);
  }) as typeof redis.pipeline;
  try {
    return await job();
  } finally {
    redis.pipeline = real;
  }
}

async function main(): Promise<void> {
  redis.clear();
  process.env.RESEND_API_KEY = "re_test_waitlist_only";
  console.error = () => {};

  part("Was RED: more people than the plan's emails: what fits goes now, the rest next month, each once");
  {
    const s = await launched(STORE + 5);
    is("the first run sends as many as the store has emails", [await run(), wrote().length], [STORE, STORE]);
    const { listId } = (await storeForEmail("owner1@example.com"))!;
    is("each names the store's list, so a bounce for good takes the address off it", [Boolean(listId), batches[0].tags.split(`"${listId}"`).length - 1], [true, STORE]);
    const view = await s.view();
    is("the launch waits, with nobody passed over", [view.launch?.cursor, view.launch?.finished, view.launch?.stopped, s.queued()], [STORE, 0, 0, 1]);
    is("everyone is still on the waitlist until it ends", s.waiting(), STORE + 5);
    is("the studio says it waits for emails, how many went, and that the rest go by themselves", [
      words(view).includes(`The waitlist email is waiting: ${STORE} of ${STORE + 5} sent so far, and your store has no emails left to send right now.`),
      words(view).includes("The rest go out by themselves when your store's emails start again."),
      words(view).includes("going out"),
    ], [true, true, false]);
    next(HOUR);
    is("an hour later, still no room: nothing sent, nothing passed over", [await run(), wrote().length, (await s.view()).launch?.cursor], [0, STORE, STORE]);
    clock += 31 * DAY;
    await s.pay();
    next(HOUR);
    is("the next month: the other five", [await run(), wrote().length], [5, STORE + 5]);
    is("each person got it exactly once", wrote().sort(), people(STORE + 5));
    const after = await s.view();
    is("finished, off the queue, the waitlist deleted", [Boolean(after.launch?.finished), after.launch?.stopped, s.queued(), s.waiting()], [true, 0, 0, 0]);
    is("and the studio says so", words(after).includes(`${STORE + 5} of ${STORE + 5} waitlist emails went out.`), true);
  }

  for (const [name, command] of [["the count cannot be read", "GET"], ["the count cannot be taken", "INCRBY"]] as const) {
    part(`Was RED: ${name} for a moment: nobody is passed over`);
    const s = await launched(30);
    is("nothing goes", [await failing(command, "nl:allow:email:", run), wrote()], [0, []]);
    is("the launch and its waitlist are kept", [s.queued(), s.waiting(), (await s.view()).launch?.cursor], [1, 30, 0]);
    is("the studio never says the store has no emails left: that is not known", words(await s.view()).includes("no emails left"), false);
    clock += 5 * 60_000;
    is("then everyone, once", [await run(), wrote().sort()], [30, people(30)]);
  }

  part("A batch tried before goes again as it was, its emails taken from the figure once");
  {
    const s = await launched(STORE + 5);
    answer = 429;
    is("the service takes nothing for now: nothing counted as sent, the figure taken", [await run(), batches.length, (await s.view()).launch?.size, await s.spend(1)], [0, 1, STORE, false]);
    answer = 200;
    clock += 5 * 60_000;
    is("the next run needs no room: the same people under the same key", [await run(), batches.length, batches[1].to, batches[1].key], [STORE, 2, batches[0].to, batches[0].key]);
    is("then it waits for the other five", [(await s.view()).launch?.why, (await s.view()).launch?.size, (await s.view()).launch?.taken], ["room", 0, 0]);
    clock += 31 * DAY;
    await s.pay();
    next(HOUR);
    is("who go next month, under another key", [await run(), batches.length, batches[2].key === batches[0].key], [5, 3, false]);
    is("and each of the store's emails was taken once: 5 of this month's", [await s.spend(STORE - 5), await s.spend(1)], [true, false]);
  }

  part("Nobody can tell any more who got it: the launch stops, and the creator is the one to say");
  {
    const s = await launched(STORE + 5);
    answer = 429;
    await run();
    clock += 19 * HOUR;
    is("control: 19 hours on it is tried again under its key", [await run(), batches.length, batches[1].key === batches[0].key], [0, 2, true]);
    answer = 200;
    clock += HOUR;
    is("20 hours on nothing goes any more", [await run(), batches.length], [0, 2]);
    const view = await s.view();
    is("stopped, off the queue, everyone still on the waitlist", [Boolean(view.launch?.stopped), view.launch?.why, s.queued(), s.waiting()], [true, "unsure", 0, STORE + 5]);
    is("the studio says what is not known, and what starting again does", [
      words(view).includes(`The waitlist email stopped because the email service did not confirm its last group: 0 of ${STORE + 5} went out for certain, and some of that group of ${STORE} may have it too.`),
      words(view).includes("Everyone we are not certain about is still on the waitlist."),
      words(view).includes("Some may get the email a second time."),
    ], [true, true, true]);

    const t = await launched(3);
    answer = 500;
    await run();
    await t.switchOff(true);
    for (let day = 0; day < 122 && !(await t.view())?.launch?.stopped; day += 1) {
      next(DAY);
      await run();
    }
    is("the same for one held to its end while the store was switched off", [(await t.view()).launch?.why, t.waiting()], ["unsure", 3]);
    const u = await launched(3);
    answer = 429;
    await run();
    clock += 5 * 60_000;
    answer = 422;
    await run();
    is("and for one refused as it is after a try whose end is not known", [(await u.view()).launch?.why, u.queued(), u.waiting()], ["unsure", 0, 3]);
    answer = 200;
  }

  part("The size of a batch is not kept: nothing is sent, and it is tried again");
  {
    const s = await launched(3);
    is("nothing goes", [await failing("SET", "nl:wl:", run).catch(() => 0), wrote()], [0, []]);
    is("the launch is where it was", [(await s.view()).launch?.cursor, s.waiting()], [0, 3]);
    is("then everyone, once", [await run(), wrote().sort()], [3, people(3)]);
  }

  part("The month's money is not set aside: nothing is sent or taken");
  {
    const s = await launched(3);
    await s.unfunded();
    is("nothing goes, and the launch is owed", [await run(), wrote(), s.queued(), (await s.view()).launch?.size], [0, [], 1, 0]);
    is("and none of the store's emails were taken", [await s.spend(STORE), await s.spend(1)], [true, false]);
  }

  part("Refused as it is by the email service: the launch stops, and whoever was not emailed stays on the waitlist");
  {
    const s = await launched(3);
    answer = 422;
    await run();
    const view = await s.view();
    is("stopped, off the queue, everyone still on the waitlist", [Boolean(view.launch?.stopped), view.launch?.sent, s.queued(), s.waiting()], [true, 0, 0, 3]);
    is("the studio says why and what to do", words(view).includes("The waitlist email stopped because the email service did not accept it: 0 of 3 went out. Whoever did not get it is still on the waitlist. To email them, check your note and postal address, mark it coming soon again, then put it on sale."), true);
    is("nobody was written to, so its three emails are the store's again", [await s.spend(STORE), await s.spend(1)], [true, false]);
    clock += 31 * DAY;
    await s.pay();
    next(HOUR);
    answer = 200;
    batches.length = 0;
    const second = await s.again();
    is("it can be started again", second.ok && second.total, 3);
    is("and everyone gets it", [await run(), wrote().sort()], [3, people(3)]);
  }

  part("Waiting is over once a batch goes, though the next one does not");
  {
    const s = await launched(120);
    await run();
    is("control: it waits for emails", (await s.view()).launch?.why, "room");
    clock += 31 * DAY;
    await s.pay("pro");
    next(HOUR);
    // 45 are left: a batch of them that the service takes only later.
    answer = 429;
    await run();
    is("tried, not taken by the service: its emails are taken, so it is not waiting for them any more", [batches.length, (await s.view()).launch?.why], [2, ""]);
    clock += 30 * 60_000;
    answer = 200;
    is("and it goes at the next run, not at the next hour's", await run(), 45);
    is("gone", [wrote().length - 45, (await s.view()).launch?.finished !== 0], [120, true]);
    const t = await launched(STORE + 150);
    await run();
    clock += 31 * DAY;
    await t.pay("pro");
    next(HOUR);
    const took = batches.length;
    // The first batch of the new month goes, the second is not taken.
    const send = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (batches.length > took) answer = 429;
      return send(input, init);
    }) as typeof fetch;
    is("one batch of the new month goes", await run(), 100);
    globalThis.fetch = send;
    answer = 200;
    is("the studio says the email is going out again, not waiting", [words(await t.view()).includes("The waitlist email is going out: 175 of 225 so far"), words(await t.view()).includes("is waiting")], [true, false]);
    is("and the next run, five minutes later, goes on", [(clock += 25 * 60_000) > 0, await run()], [true, 50]);
  }

  part("A store switched off while its launch waited for emails is said as switched off");
  {
    const s = await launched(STORE + 5);
    await run();
    await s.switchOff(true);
    for (let day = 0; day < 122; day += 1) {
      next(DAY);
      await run();
      if ((await s.view())?.launch?.stopped) break;
    }
    is("stopped for that, not for its emails", words(await s.view()).includes("The waitlist email stopped because your store stayed switched off:"), true);
  }

  part("Launches that wait are read little: the store's first once a run, its others in the day's first runs");
  {
    const s = await launched(STORE + 5, 3);
    await run();
    next(HOUR);
    clock += 30 * 60_000;
    let sent: string[] = [];
    const counted = async () => {
      sent = [];
      redis.pipeline = (async (commands: (string | number)[][]) => {
        sent.push(...commands.map((c) => `${c[0]} ${String(c[1]).replace(/^nl:wl:.*:job$/, "job")}`));
        return real(commands);
      }) as typeof redis.pipeline;
      try {
        await run();
      } finally {
        redis.pipeline = real;
      }
      return sent;
    };
    const kept = [];
    for (const pid of s.pids) kept.push((await s.view(pid)).launch!);
    is("only the first launch reached was sent", kept.map((l) => l.sent).sort((a, b) => a - b), [0, 0, STORE]);
    await counted();
    const middle = await counted();
    is("in the middle of an hour, only the queue, a launch's record and one look at the others' are read", middle.filter((c) => c !== "GET job" && !c.startsWith("SMEMBERS")), ["MGET job"]);
    is("one record read, not three", middle.filter((c) => c === "GET job").length, 1);
    next(HOUR);
    is("at the start of an hour, the first is looked at whole and the store's others are passed by", (await counted()).filter((c) => c === "GET job").length, 1);
    next(DAY);
    const first = await counted();
    is("in the day's first run every launch is looked at and its record renewed", [first.filter((c) => c === "GET job").length, first.filter((c) => c === "EXPIRE job").length], [3, 3]);
  }

  part("A batch tried before goes again though another of the store's launches finds no room");
  {
    // Past the day's first runs, which look at every launch.
    clock += 3 * HOUR;
    const s = await launched(5, 2);
    const first = `nl:wl:${s.sid}:${s.pids[0]}`;
    const kept = String(redis.run(["HGET", first, people(1)[0]]));
    redis.run(["HSET", first, people(1)[0], "{cut"]);
    answer = 429;
    await run();
    is("control: one launch made no batch, the other tried one", [(await s.view()).launch?.size, (await s.view(s.pids[1])).launch?.size], [0, 5]);
    redis.run(["HSET", first, people(1)[0], kept]);
    is("control: the store's other emails take what is left", await s.spend(STORE - 5), true);
    // More launches queued between the two than one look reads together (the stand-in answers a set in the order it was made).
    redis.run(["SREM", "nl:wl:jobs", `${s.sid}|${s.pids[1]}`]);
    redis.run(["SADD", "nl:wl:jobs", ...Array.from({ length: 250 }, (_, i) => `nobody${i}|p`), `${s.sid}|${s.pids[1]}`]);
    [answer, batches.length] = [200, 0];
    clock += 5 * 60_000;
    is("the one with no room waits, and the one tried before goes", [await run(), wrote(), (await s.view()).launch?.why], [5, people(5), "room"]);
    // The look at the others does not answer: each is read on its own, none is passed by.
    const t = await launched(5, 2);
    redis.run(["HSET", `nl:wl:${t.sid}:${t.pids[0]}`, people(1)[0], "{cut"]);
    answer = 429;
    await run();
    redis.run(["HSET", `nl:wl:${t.sid}:${t.pids[0]}`, people(1)[0], kept]);
    await t.spend(STORE - 5);
    [answer, batches.length] = [200, 0];
    clock += 5 * 60_000;
    is("the same when the records cannot be read together", [await failing("MGET", "nl:wl:", run), wrote()], [5, people(5)]);
  }

  part("Another launch waiting for room keeps nobody's waitlist, and the ones behind it say that they wait");
  {
    clock += 3 * HOUR;
    const s = await launched(STORE + 5);
    await run();
    is("control: the first launch waits for room", (await s.view()).launch?.why, "room");
    const more: string[] = [];
    for (const [title, confirmed] of [["Nobody confirmed", false], ["Five confirmed", true]] as const) {
      const added = await addProduct(s.owner, title, "", "39", null);
      if (!added.ok) throw new Error("no product");
      const store = (await storeForEmail(s.owner))!;
      const product = (await readListing(store, added.product.id))!;
      await setSoon(store, product.id, true);
      const places = confirmed ? 5 : 41;
      for (const [i, email] of people(places).entries()) redis.run(["HSET", `nl:wl:${s.sid}:${product.id}`, email, confirmed ? place(i) : place(i).replace(/"ok":\d+/, '"ok":0')]);
      const started = await launch(store, product, { note: "", address: ADDRESS });
      is(`control: launched (${title})`, [started.ok && started.total, s.waiting(product.id)], [confirmed ? 5 : 0, places]);
      more.push(product.id);
    }
    clock += 5 * 60_000;
    await run();
    is("the list with nobody to email is deleted by the next run, not the next day's", [s.waiting(more[0]), Boolean((await s.view(more[0])).launch?.finished), s.queued(more[0])], [0, true, 0]);
    is("and the other says that it waits, not that it is going out", [(await s.view(more[1])).launch?.why, words(await s.view(more[1])).includes("The waitlist email is waiting: 0 of 5 sent so far")], ["room", true]);
  }

  part("Held as long as a switched-off store's launch, then it stops and says why");
  {
    const u = await launched(3);
    await u.unfunded();
    for (let day = 0; day < 121 && !(await u.view()).launch?.stopped; day += 1) {
      next(DAY);
      await run();
    }
    is("a month's money never set aside is not said as a store switched off", [(await u.view()).launch?.why, words(await u.view()).includes("The waitlist email stopped because it could not be sent in time: 0 of 3 went out."), u.waiting()], ["late", true, 3]);
  }
  {
    const t = await launched(STORE + 5);
    await run();
    for (let day = 0; day < 121; day += 1) {
      next(DAY);
      // Its plan was canceled: a store with no plan any more has no emails of its own.
      if (day === 0) await t.cancel();
      if ((await t.view()).launch?.stopped) break;
      await run();
    }
    const view = await t.view();
    is("it stopped after 120 days, with whoever was not emailed still on the waitlist", [Boolean(view.launch?.stopped), t.waiting()], [true, 5]);
    is("the studio says it ran out of emails", words(view).includes("The waitlist email stopped because your store ran out of emails to send:"), true);
  }

  // What production sends with: Amazon takes the store's figure for the whole batch before the first email goes.
  part("Was RED, through Amazon: the store's other emails take the room between two tries");
  {
    const mail = installSesMailFixture();
    mail.configure();
    await mail.setReady(true, { max24: 50_000, rate: 100 });
    const s = await launched(STORE - 5);
    mail.clearCaptured();
    is("the figure cannot be taken for a moment: nothing goes", [await failing("INCRBY", "nl:allow:email:", run), mail.sent.length], [0, 0]);
    is("the launch is still owed to everyone, and nothing is said of the store's emails", [s.queued(), s.waiting(), (await s.view()).launch?.why], [1, STORE - 5, ""]);
    is("control: other emails leave room for ten", await s.spend(STORE - 10), true);
    clock += 5 * 60_000;
    is("the next try is of the ten that fit", [await run(), mail.sent.length], [10, 10]);
    clock += 31 * DAY;
    await s.pay();
    next(HOUR);
    is("and next month the rest, each once", [await run(), mail.sent.map((m) => m.to[0]).sort()], [STORE - 15, people(STORE - 5)]);

    part("Through Amazon: a batch tried before goes on though the store's other emails took all the room");
    const t = await launched(30);
    mail.clearCaptured();
    is("who was already written to cannot be read: nothing goes", [await failing("GET", "nl:ses:did:", run), mail.sent.length, (await t.view()).launch?.size], [0, 0, 30]);
    is("control: its 30 are taken, and other emails take the rest", [await t.spend(STORE - 29), await t.spend(STORE - 30)], [false, true]);
    clock += 5 * 60_000;
    is("all of them, once", [await run(), mail.sent.map((m) => m.to[0]).sort()], [30, people(30)]);

    part("Was sent twice (read before review): Amazon took 74 of 75, and one answer was lost");
    const v = await launched(STORE);
    mail.clearCaptured();
    const send = globalThis.fetch;
    let asked = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const response = await send(input, init);
      if (String(input instanceof Request ? input.url : input).includes("/outbound-emails") && (asked += 1) === STORE) throw new TypeError("synthetic: the answer was lost");
      return response;
    }) as typeof fetch;
    is("control: every email reached Amazon, and the batch is not known to have gone", [await run(), mail.sent.length, asked, (await v.view()).launch?.size], [0, STORE, STORE, STORE]);
    globalThis.fetch = send;
    clock += 5 * 60_000;
    is("the next run ends it with nobody written to again, and no room asked for", [await run(), mail.sent.length, Boolean((await v.view()).launch?.finished)], [STORE, STORE, true]);
    clock += 31 * DAY;
    await v.pay();
    next(HOUR);
    is("nor a month later", [await run(), mail.sent.length], [0, STORE]);

    part("Was stopped for good (read before review): another email takes the room as the batch is made");
    const w = await launched(STORE + 45);
    mail.clearCaptured();
    let once = false;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (!once && commands.some((c) => c[0] === "INCRBY" && String(c[1]).startsWith("nl:allow:email:"))) {
        once = true;
        await w.spend(1);
      }
      return real(commands);
    }) as typeof redis.pipeline;
    is("nothing goes, and the launch is still owed", [await run(), mail.sent.length, once, (await w.view()).launch?.stopped, w.queued(), (await w.view()).launch?.size], [0, 0, true, 0, 1, 0]);
    redis.pipeline = real;
    clock += 5 * 60_000;
    is("the next run sends what fits now", [await run(), mail.sent.length], [STORE - 1, STORE - 1]);

    part("The answer that a batch's emails were taken is lost: they go once, or are given back");
    const x = await launched(5);
    mail.clearCaptured();
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const replies = await real(commands);
      if (commands[0][0] === "SET" && String(commands[0][1]).startsWith("nl:wl:") && String(commands[0][2]).includes('"size":5')) throw new Error("synthetic: Redis did not answer");
      return replies;
    }) as typeof redis.pipeline;
    is("written, the answer lost: read back, and they go", [await run(), mail.sent.length], [5, 5]);
    redis.pipeline = real;
    is("control: five were taken", [await x.spend(STORE - 5), await x.spend(1)], [true, false]);
    const y = await launched(5);
    mail.clearCaptured();
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands[0][0] === "SET" && String(commands[0][1]).startsWith("nl:wl:") && String(commands[0][2]).includes('"size":5')) throw new Error("synthetic: Redis did not answer");
      return real(commands);
    }) as typeof redis.pipeline;
    is("not written: nothing goes", [await run(), mail.sent.length, (await y.view()).launch?.size], [0, 0, 0]);
    redis.pipeline = real;
    is("and the store has all its emails", [await y.spend(STORE), await y.spend(1)], [true, false]);

    part("Written, and neither that answer nor the look at it comes back: left as it is");
    const z = await launched(5);
    mail.clearCaptured();
    let silent = false;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (silent) {
        silent = false;
        throw new Error("synthetic: Redis did not answer");
      }
      const replies = await real(commands);
      if (commands[0][0] === "SET" && String(commands[0][2]).includes('"size":5')) {
        silent = true;
        throw new Error("synthetic: Redis did not answer");
      }
      return replies;
    }) as typeof redis.pipeline;
    is("nothing goes now, and the record still says the batch was taken", [await run(), mail.sent.length, (await z.view()).launch?.size], [0, 0, 5]);
    redis.pipeline = real;
    is("the next run sends it, and it was taken once", [await run(), mail.sent.length, await z.spend(STORE - 5), await z.spend(1)], [5, 5, true, false]);

    part("Through Amazon: neither taking the figure nor reading it afterward answers: it waits, never stops");
    const u = await launched(5);
    mail.clearCaptured();
    let down = false;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands.some((c) => c[0] === "INCRBY" && String(c[1]).startsWith("nl:allow:email:"))) down = true;
      if (down && commands.some((c) => String(c[1]).startsWith("nl:allow:email:"))) throw new Error("synthetic: Redis did not answer");
      return real(commands);
    }) as typeof redis.pipeline;
    is("nothing goes", [await run(), mail.sent.length, down], [0, 0, true]);
    redis.pipeline = real;
    is("the launch is still owed to everyone", [(await u.view()).launch?.stopped, u.queued(), u.waiting()], [0, 1, 5]);
    is("then everyone, once", [await run(), mail.sent.map((m) => m.to[0]).sort()], [5, people(5)]);

    // Amazon takes `taken` of the batch and then no more, and the other service refuses the rest as it is.
    const halfway = async (taken: number) => {
      const h = await launched(30);
      mail.clearCaptured();
      const send = globalThis.fetch;
      let asked = 0;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes("/outbound-emails") && (asked += 1) > taken) return Response.json({ __type: "AccessDeniedException", message: "synthetic" }, { status: 403 });
        if (url.includes("api.resend.com/emails/batch")) return Response.json({ message: "synthetic" }, { status: 422 });
        return send(input, init);
      }) as typeof fetch;
      await run();
      globalThis.fetch = send;
      await mail.setReady(true, { max24: 50_000, rate: 100 });
      return { h, view: await h.view(), went: mail.sent.filter((m) => m.to[0].startsWith("reader")).length };
    };
    part("Was told \"0 went out\" (read before review): Amazon took ten of the batch, and the rest was refused");
    const part10 = await halfway(10);
    is("ten went; the launch stops as not certain, everyone still on the waitlist", [part10.went, part10.view.launch?.why, Boolean(part10.view.launch?.stopped), part10.h.waiting()], [10, "unsure", true, 30]);
    is("the studio says that some may have it", words(part10.view).includes("some of that group of 30 may have it too"), true);
    is("and what was taken for them stays taken", [await part10.h.spend(STORE - 29), await part10.h.spend(STORE - 30)], [false, true]);
    const none = await halfway(0);
    is("(control) Amazon took nobody: refused, and its emails are the store's again", [none.went, none.view.launch?.why, await none.h.spend(STORE)], [0, "refused", true]);
    const blind = await launched(3);
    mail.clearCaptured();
    const sendNow = globalThis.fetch;
    let refusedNow = false;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/outbound-emails")) return Response.json({ __type: "AccessDeniedException", message: "synthetic" }, { status: 403 });
      if (url.includes("api.resend.com/emails/batch")) return (refusedNow = true), Response.json({ message: "synthetic" }, { status: 422 });
      return sendNow(input, init);
    }) as typeof fetch;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (refusedNow && commands.some((c) => c[0] === "GET" && String(c[1]).startsWith("nl:ses:did:"))) throw new Error("synthetic: Redis did not answer");
      return real(commands);
    }) as typeof redis.pipeline;
    await run();
    redis.pipeline = real;
    globalThis.fetch = sendNow;
    is("who Amazon took does not read: not certain, nothing given back", [(await blind.view()).launch?.why, await blind.spend(STORE - 2), await blind.spend(STORE - 3)], ["unsure", false, true]);
  }

  done();
}
main().catch((error) => {
  console.log(error);
  process.exit(1);
});
