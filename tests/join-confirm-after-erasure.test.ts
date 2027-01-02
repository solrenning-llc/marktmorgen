/**
 * #4268 (board #5427, row #4404): a sign-up confirmation from the store page's box (lib/store-join.ts confirmJoin)
 * whose link was read before the person's erasure must not finish after it. Before the fix it called upsertContact
 * with no fence, as the person's own yes "given now", which put the erased address back on the creator's list as
 * someone who agreed and lifted the erasure print. The write is now fenced by its own link, as lib/waitlist.ts
 * confirmSpot: the erasure deletes the link (its erasure note), so a write that lands after it is refused in the same
 * step. A fresh yes, given by a link made after the erasure, still joins and lifts the print.
 * The app's clock (new Date() and Date.now()) runs 5 seconds ahead of Redis's here: the confirmation lands seconds
 * after the erasure, as it does for real, so its unfenced "given now" is later than the erasure print and the old code
 * lifted it.
 * Synthetic only (in-memory Redis stand-in, no email sent).
 */
import { NextRequest } from "next/server";
import { renderToReadableStream } from "react-dom/server";
import JoinPage from "@/app/[handle]/join/page";
import { POST as press } from "@/app/api/store/join/confirm/route";
import { advance, store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { answering } from "./security/next-headers";
import { claimHandle, ensureListId, ensureStatsId, setJoin, setSubscription, storeForEmail } from "@/lib/store";
import { leadsKey, parseContact, upsertContact } from "@/lib/contacts";
import { suppressedKey, suppressionPrint } from "@/lib/suppression";
import { erasePerson } from "@/lib/person-erasure";
import { askToJoin, confirmJoin } from "@/lib/store-join";
import { dataUsed, noteData } from "@/lib/store-data";
import { contentRoomFor } from "@/lib/store-data-rules";
import { givePublicRequests, takePublicRequest } from "@/lib/traffic";
import { givingWords } from "@/lib/buyer-words/giving";
import { joinWords } from "@/lib/buyer-words/join";
import { ERASURE_SECONDS } from "@/lib/waitlist";
import { paidPeriod } from "./billing-period-fixture";
import { ROOM } from "./data-room";

const OWNER = "join-race-owner@example.com";
const PERSON = "join-race-person@example.com";
const sent: string[] = [];
// The app's clock, moved for `new Date()` as well as for `Date.now()`: confirmJoin and upsertContact read the first.
const RealDate = Date;
let skew = 0;
globalThis.Date = class extends RealDate {
  constructor(...args: unknown[]) {
    if (args.length) super(...(args as [number]));
    else super(RealDate.now() + skew);
  }
  static now(): number {
    return RealDate.now() + skew;
  }
} as DateConstructor;
/** Moves the app's clock and Redis's together, keeping the app 5 seconds ahead. */
const later = (ms: number) => {
  skew += ms;
  advance(ms);
};

async function main(): Promise<void> {
  redis.clear();
  process.env.RESEND_API_KEY = "re_test_join_only";
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "api.resend.com") {
      sent.push(String((JSON.parse(String(init?.body)) as { text?: string }).text ?? ""));
      return new Response(JSON.stringify({ id: "email_1" }));
    }
    return new Response(JSON.stringify({ object: "list", data: [], has_more: false }), { status: 200 });
  }) as typeof fetch;
  await claimHandle(OWNER, "joinrace", "Join Race", "");
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_JoinRace01", subscriptionId: "sub_JoinRace01", active: true, tier: "creator", trialEnds: 0, period: paidPeriod() });
  await setJoin(OWNER, { on: true, heading: "Notes", line: "" });
  const store = (await storeForEmail(OWNER))!;
  // Redis's clock stops 5 seconds behind the app's (the stand-in's clock is set, not running, from here on).
  advance(-5_000);
  const lead = () => { const ms = new Date().getTime() - redis.now(); return ms >= 5_000 && ms < 60_000 && Date.now() - redis.now() >= 5_000; };
  is("(control) the app's clock is ahead of Redis's, by seconds, for new Date() and Date.now()", lead(), true);
  const leads = leadsKey(store.listId!);
  const print = () => redis.run(["HEXISTS", suppressedKey(store.listId!), suppressionPrint(store.listId!, PERSON)]);
  const tokenIn = (text: string) => text.match(/join\?token=([0-9a-f]{48})/)?.[1] ?? "";
  let ip = 0;
  const ask = async (more: { clicks?: boolean } = {}) => {
    ip += 1;
    is("(control) the person asks to join from the store page", await askToJoin({ store, email: PERSON, ip: `4.4.4.${ip}`, origin: "https://marktmorgen.com", ...more }), "sent");
    return tokenIn(sent[sent.length - 1]);
  };
  const erase = () => erasePerson(store, PERSON, { kind: "team", who: OWNER, role: "owner" });
  const isLink = (c: (string | number)[][]) => c[0]?.[0] === "GET" && String(c[0]?.[1]).startsWith("nl:join:t:");

  /** Runs the erasure once, when the first pipeline `when` matches is sent: just before it runs, or just after it was answered. */
  async function withErasureAt(when: (commands: (string | number)[][]) => boolean, timing: "before" | "after", run: () => Promise<unknown>) {
    const original = redis.pipeline.bind(redis);
    let erasure: { ok: boolean } | null = null;
    const hook = (async (commands: (string | number)[][]) => {
      const matched = !erasure && when(commands);
      const eraseNow = async () => {
        redis.pipeline = original;
        erasure = await erase();
        redis.pipeline = hook;
      };
      if (matched && timing === "before") await eraseNow();
      const replies = await original(commands);
      if (matched && timing === "after") await eraseNow();
      return replies;
    }) as typeof redis.pipeline;
    redis.pipeline = hook;
    const result = await run().catch((error: unknown) => ({ ok: "threw", error: String(error) }));
    redis.pipeline = original;
    return { result, erasure: erasure as { ok: boolean } | null };
  }

  part("an erasure completes between reading the link and writing the contact");
  await upsertContact(store.listId!, PERSON, { agreed: true, explicit: true, source: "free", sid: store.sid }, ROOM);
  redis.run(["HDEL", leads, PERSON]);
  let token = await ask();
  let run = await withErasureAt(isLink, "after", () => confirmJoin(token, store));
  is("(control) the erasure completed while the confirmation was in flight", run.erasure?.ok, true);
  is("the confirmation does not report a join", (run.result as { ok: unknown }).ok, false);
  is("the erased address is not on the list", redis.run(["HGET", leads, PERSON]), null);
  is("the erasure print is still in place", print(), 1);

  part("an erasure completes at the contact write's first read");
  redis.run(["HDEL", suppressedKey(store.listId!), suppressionPrint(store.listId!, PERSON)]);
  later((ERASURE_SECONDS + 2) * 1000);
  token = await ask();
  run = await withErasureAt((c) => c[0]?.[0] === "HGET" && c[0]?.[1] === leads && c.length === 3, "before", () => confirmJoin(token, store));
  is("(control) the erasure completed while the confirmation was in flight", run.erasure?.ok, true);
  is("the confirmation does not report a join", (run.result as { ok: unknown }).ok, false);
  is("the erased address is not on the list", redis.run(["HGET", leads, PERSON]), null);
  is("the erasure print is still in place", print(), 1);

  part("a fresh yes, by a link made after the erasure, still joins and lifts the print");
  later((ERASURE_SECONDS + 2) * 1000);
  token = await ask();
  is("the new link joins", (await confirmJoin(token, store)).ok, true);
  is("the address is on the list, as it asked again", typeof redis.run(["HGET", leads, PERSON]), "string");
  is("its own new yes lifted the print", print(), 0);

  part("the button pressed twice at once: the second finds the link used up, as one that comes later, and it is one join");
  redis.run(["HDEL", leads, PERSON]);
  later(3_600_000);
  token = await ask();
  // The second press reads the link before the first uses it up, and writes after.
  const line = redis.pipeline.bind(redis);
  let first: Awaited<ReturnType<typeof confirmJoin>> | null = null;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    const replies = await line(commands);
    if (!first && isLink(commands)) {
      redis.pipeline = line as typeof redis.pipeline;
      first = await confirmJoin(token, store);
    }
    return replies;
  }) as typeof redis.pipeline;
  const second = await confirmJoin(token, store);
  redis.pipeline = line as typeof redis.pipeline;
  const words = (result: Awaited<ReturnType<typeof confirmJoin>> | null) => (result?.ok ? (result.added.joined ? "joined" : "on the list") : result?.reason);
  is("the first joins, the second is told that the link has expired", [words(first), words(second)], ["joined", "expired"]);
  is("the person is on the list", parseContact(redis.run(["HGET", leads, PERSON]))?.agreed, true);
  is("a third press is told the same", words(await confirmJoin(token, store)), "expired");

  /** The link's seven days end just after it was read. */
  const pressAsItEnds = async () => {
    let ended: unknown = null;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const replies = await line(commands);
      if (ended === null && isLink(commands)) ended = redis.run(["DEL", commands[0][1]]);
      return replies;
    }) as typeof redis.pipeline;
    const result = await confirmJoin(token, store).finally(() => { redis.pipeline = line as typeof redis.pipeline; });
    return { result, ended };
  };

  part("The link gone before the write, with the person not on the list and never deleted");
  redis.run(["HDEL", leads, PERSON]);
  later(3_600_000);
  token = await ask();
  const { result: unheld, ended } = await pressAsItEnds();
  is("(control) the link was there and went, and no deletion is noted", [ended, print()], [1, 0]);
  is("nobody is on the list, so they are not told that they joined", [words(unheld), redis.run(["HGET", leads, PERSON])], ["expired", null]);

  part("The same, with the person on the list already: a press that wrote nothing does not say that it did (review of #6147)");
  later(3_600_000);
  await upsertContact(store.listId!, PERSON, { agreed: true, explicit: true, source: "free", sid: store.sid }, ROOM);
  token = await ask({ clicks: true });
  const kept = redis.run(["HGET", leads, PERSON]);
  const late = await pressAsItEnds();
  is("told that the link has expired, with the row as it was: link tracking was not allowed", [late.ended, words(late.result), redis.run(["HGET", leads, PERSON]) === kept, parseContact(kept)?.clicks], [1, "expired", true, undefined]);
  token = await ask({ clicks: true });
  is("a link that still works saves it", [words(await confirmJoin(token, store)), typeof parseContact(redis.run(["HGET", leads, PERSON]))?.clicks], ["on the list", "string"]);

  part("Read before review: pressed while the person is being deleted, with their row still there");
  redis.run(["HDEL", leads, PERSON]);
  later(3_600_000);
  await upsertContact(store.listId!, PERSON, { agreed: true, explicit: true, source: "free", sid: store.sid }, ROOM);
  token = await ask();
  // The erasure is caught between its mark and the row, which goes last.
  let marked: unknown = null;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    const replies = await line(commands);
    if (marked === null && isLink(commands)) {
      marked = redis.run(["HSET", suppressedKey(store.listId!), suppressionPrint(store.listId!, PERSON), Math.floor(Date.now() / 1000)]);
    }
    return replies;
  }) as typeof redis.pipeline;
  const during = await confirmJoin(token, store);
  redis.pipeline = line as typeof redis.pipeline;
  is("(control) the mark was written, and the row is still there", [marked, typeof redis.run(["HGET", leads, PERSON])], [1, "string"]);
  is("they are not told that they joined", words(during), "expired");

  part("The write's answer lost, and its read back lost too: an error, and the link still works");
  for (const landed of [true, false]) {
    redis.run(["HDEL", leads, PERSON]);
    redis.run(["HDEL", suppressedKey(store.listId!), suppressionPrint(store.listId!, PERSON)]);
    later(3_600_000);
    token = await ask();
    let lost = 0;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const write = String(commands[0]?.[1]).startsWith("-- marktmorgen:contact-fenced-write-if:");
      if (lost === 0 && !write) return line(commands);
      lost += 1;
      if (write && landed) await line(commands);
      throw new Error("no answer");
    }) as typeof redis.pipeline;
    const unknown = await confirmJoin(token, store).then(words, () => "threw");
    redis.pipeline = line as typeof redis.pipeline;
    const again = await confirmJoin(token, store);
    is(`the write ${landed ? "landed" : "did not land"}: said as neither joined nor expired, and pressed again it is finished`, [unknown, lost, words(again), parseContact(redis.run(["HGET", leads, PERSON]))?.agreed], ["threw", 2, landed ? "on the list" : "joined", true]);
  }
  part("The real route, pressed three times at once: no press looks at the link more often than before its fence");
  redis.run(["HDEL", leads, PERSON]);
  redis.run(["HDEL", suppressedKey(store.listId!), suppressionPrint(store.listId!, PERSON)]);
  later(3_600_000);
  token = await ask();
  const button = () => {
    const form = new FormData();
    form.set("token", token);
    return press(new NextRequest("https://marktmorgen.com/api/store/join/confirm", { method: "POST", body: form, headers: { origin: "https://marktmorgen.com", host: "marktmorgen.com" } }));
  };
  let reads = 0, fenced = 0, inside = 0;
  const answers: (string | null)[] = [];
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (String(commands[0]?.[1]).startsWith("-- marktmorgen:contact-fenced-write-if:")) fenced += 1;
    const replies = await line(commands);
    if (isLink(commands)) {
      reads += 1;
      if (inside < 2) {
        inside += 1;
        answers.push((await button()).headers.get("location"));
      }
    }
    return replies;
  }) as typeof redis.pipeline;
  answers.push((await button()).headers.get("location"));
  redis.pipeline = line as typeof redis.pipeline;
  is("each reads the link once, and looks at it again in its write alone; before, each read it twice", [reads, fenced], [3, 3]);
  is("the first to write joins, and the others are told that the link does not work", answers.map((at) => at?.split("status=")[1]), ["joined", "expired", "expired"]);
  const at = Date.now();
  part("Each press pays for its write first: with no public request left it writes nothing, and the link works later");
  const taken = async (run: () => Promise<unknown>) => {
    let n = 0;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands.some((c) => c[0] === "EVAL" && String(c[1]).startsWith("-- marktmorgen:contact-fenced-write-if:"))) n += 1;
      return line(commands);
    }) as typeof redis.pipeline;
    const said = await run();
    redis.pipeline = line as typeof redis.pipeline;
    return [said, n];
  };
  redis.run(["HDEL", leads, PERSON]);
  token = await ask();
  let held = 0;
  while (await takePublicRequest(store, "public", at)) held += 1;
  is("(control) there were requests to take", held > 0, true);
  const location = async () => (await button()).headers.get("location")?.split("status=")[1];
  is("the page says to press the link again later, and nothing is written", [await taken(location), redis.run(["HGET", leads, PERSON])], [["busy", 0], null]);
  // A take that is refused stays counted, so more than one goes back.
  await givePublicRequests(store, 10, at);
  is("with requests back, the same link joins", [await taken(location), typeof redis.run(["HGET", leads, PERSON])], [["joined", 1], "string"]);
  await givePublicRequests(store, held, at);

  part("A store with no room left: a link that stands is told that the list is full, and one that went is not");
  redis.run(["HDEL", leads, PERSON]);
  token = await ask();
  await noteData(store, [{ slot: "test:full", bytes: contentRoomFor(store) - (await dataUsed(store))!.used }]);
  is("the link stands: full", await location(), "full");
  const wentAfter = async () => {
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const replies = await line(commands);
      if (isLink(commands)) {
        redis.pipeline = line as typeof redis.pipeline;
        redis.run(["DEL", String(commands[0][1])]);
      }
      return replies;
    }) as typeof redis.pipeline;
    return location();
  };
  is("the link went while it was used: as one already gone", await wentAfter(), "expired");

  part("The words, in each language");
  for (const code of ["en", "es", "fr", "de", "it", "nl", "pt"]) {
    const { expired, error } = joinWords(code).notices;
    const { busy } = givingWords(code).waitNotices;
    is(`${code}: three different things said`, new Set([expired.title, error.title, busy.title]).size, 3);
  }
  const shown = async (status: string) => {
    answering(new Request(`https://marktmorgen.com/@${store.handle}/join?status=${status}`));
    const page = await renderToReadableStream(await JoinPage({ params: Promise.resolve({ handle: `@${store.handle}` }), searchParams: Promise.resolve({ status }) }), { onError: () => {} });
    await page.allReady;
    answering(null);
    return /<h1[^>]*>([^<]*)<\/h1>/.exec(await new Response(page).text())?.[1].replace(/&#x27;/g, "'");
  };
  is("the page shows each", [await shown("busy"), await shown("expired"), await shown("full")], [givingWords("en").waitNotices.busy.title, joinWords("en").notices.expired.title, joinWords("en").notices.full.title]);
  is("(control) and still is, after every move of the clocks above", lead(), true);
  globalThis.Date = RealDate;
  done();
}
main().catch((error) => { console.error(error); process.exit(1); });
