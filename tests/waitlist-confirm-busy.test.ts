/**
 * A waitlist confirmation refused because the store's public requests ran out (WAIT_CONFIRM_UNITS, #4404) never
 * tells the buyer their link expired (review of #4404, Claude 4 cloud AD, LEVE; VR item 2: nothing untrue shown to a
 * customer): the page asks them to press it again later, and "This link has expired" is kept for a link that is gone. A
 * press whose sign-up to the list Redis refused, or did not answer, or answered in another shape (reviews of #5996),
 * says the same: it claims neither that the spot is confirmed or not, nor that the link works, since none of it may be
 * known. The spot counts as the store's lead once, on the press that confirmed it, or, for somebody deleted from the
 * store before they came back, on the one that puts them on the list. The words are said in every language the page
 * speaks, in the same heading and paragraph as every other notice.
 *
 * Synthetic only: the in-memory Redis stand-in, no email sent.
 */
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { addProduct, claimHandle, ensureListId, ensureStatsId, storeForEmail, storeForHandle } from "@/lib/store";
import { readListing } from "@/lib/catalog";
import { confirmSpot, joinWaitlist, readWaitToken, setSoon } from "@/lib/waitlist";
import { takePublicRequest } from "@/lib/traffic";
import { GIVING_WORDS } from "@/lib/buyer-words/giving";
import { leadsKey } from "@/lib/contacts";
import { joinedKeys } from "@/lib/joined-stores";
import { readLifeRecord } from "@/lib/stats";
import { countsFrom } from "@/lib/path-facts";
import { POST } from "@/app/api/store/waitlist/confirm/route";
import { suppressedKey, suppressionPrint } from "@/lib/suppression";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const sent: string[] = [];

async function main(): Promise<void> {
  redis.clear();
  process.env.RESEND_API_KEY = "re_test_waitlist_only";
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "api.resend.com") {
      sent.push(String((JSON.parse(String(init?.body)) as { text?: string }).text ?? ""));
      return new Response(JSON.stringify({ id: "email_1" }));
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  const owner = "wait-busy-owner@example.com";
  await claimHandle(owner, "waitbusy", "Wait Busy", "");
  await ensureStatsId(owner);
  await ensureListId(owner);
  const made = await addProduct(owner, "The Soon Book", "", "39", null);
  if (!made.ok) throw new Error("no product");
  const store = (await storeForEmail(owner))!;
  const product = (await readListing(store, made.product.id))!;
  await setSoon(store, product.id, true);
  is("(control) a buyer joins", await joinWaitlist({ store, product, email: "wait-busy@example.com", consent: true, ip: "4.4.4.4", origin: "https://marktmorgen.com" }), "sent");
  const token = sent[sent.length - 1].match(/token=([0-9a-f]{48})/)?.[1] ?? "";

  part("A press refused because the store's requests ran out says so, never that the link expired");
  {
    let spent = 0;
    while (spent < 10_000 && (await takePublicRequest(store, "public", Date.now(), 1_000))) spent += 1;
    is("(control) the store's public requests are spent", await takePublicRequest(store, "public", Date.now(), 1), false);
    const grant = await readWaitToken(token);
    const refused = await confirmSpot(token, grant ? await storeForHandle(grant.h) : null);
    is("the press is refused for want of a request, said as busy", refused, { ok: false, reason: "busy" });
    is("(control) the link still works after it", (await readWaitToken(token)) !== null, true);
  }

  part("A link that is gone is still said as expired");
  is("an unknown link is refused with no reason", await confirmSpot("0".repeat(48), store), { ok: false });

  part("A press whose sign-up to the list was not finished is made again: never expired, never a lead lost");
  {
    const press = async (link: string) => {
      const form = new FormData();
      form.set("token", link);
      const answer = await POST(new NextRequest("https://marktmorgen.com/api/store/waitlist/confirm", { method: "POST", body: form }));
      return new URL(String(answer.headers.get("location"))).searchParams.get("status");
    };
    const leads = async () => countsFrom(await readLifeRecord(store.statsId!), 0, 0).leads;
    const listed = (email: string) => redis.run(["HGET", leadsKey(store.listId!), email]) !== null;
    // One window of requests after another, since the part above spent this one.
    const realNow = Date.now;
    Date.now = () => realNow() + 32 * 86_400_000;
    /** The sign-up to the list never reaches Redis, and `answer` is what the caller gets for it; undone by what this returns. */
    const listWrite = (answer: (commands: (string | number)[][]) => unknown[]) => {
      const real = redis.pipeline.bind(redis);
      redis.pipeline = (async (commands: (string | number)[][]) =>
        String(commands[0]?.[1]).startsWith("-- marktmorgen:contact-fenced-write-if:") ? answer(commands) : real(commands)) as typeof redis.pipeline;
      return () => { redis.pipeline = real; };
    };
    const cases = [
      { name: "refused by Redis", email: "wait-refused@example.com", fail: (email: string) => {
        for (const key of joinedKeys(email)) redis.run(["SET", key, "not a set"]);
        return () => { for (const key of joinedKeys(email)) redis.run(["DEL", key]); };
      } },
      { name: "never answered, nothing written", email: "wait-lost@example.com", fail: () => listWrite(() => { throw new Error("synthetic network failure"); }) },
      { name: "Was RED (#6101): its first reading never answered", email: "wait-unread@example.com", fail: (email: string) => {
        const real = redis.pipeline.bind(redis);
        redis.pipeline = (async (commands: (string | number)[][]) => {
          if (commands[0]?.[0] === "HGET" && commands[0]?.[1] === leadsKey(store.listId!) && commands[0]?.[2] === email) throw new Error("synthetic network failure");
          return real(commands);
        }) as typeof redis.pipeline;
        return () => { redis.pipeline = real; };
      } },
      { name: "Was RED (#6101): the store's room could not be counted", email: "wait-uncounted@example.com", fail: () => {
        const real = redis.pipeline.bind(redis);
        redis.pipeline = (async (commands: (string | number)[][]) => {
          if (String(commands[0]?.[1]).startsWith("-- marktmorgen:store-data:") && commands[0].includes("ct")) throw new Error("synthetic network failure");
          return real(commands);
        }) as typeof redis.pipeline;
        return () => { redis.pipeline = real; };
      } },
      { name: "answered in another shape, nothing written", email: "wait-unknown@example.com", fail: () => listWrite((commands) => commands.map(() => "?")) },
    ];
    for (const { name, email, fail } of cases) {
      is(`(control) ${name}: they join`, await joinWaitlist({ store, product, email, consent: true, ip: "4.4.4.5", origin: "https://marktmorgen.com" }), "sent");
      const link = sent[sent.length - 1].match(/token=([0-9a-f]{48})/)?.[1] ?? "";
      const before = await leads();
      const heal = fail(email);
      const status = await press(link);
      const again = await confirmSpot(link, store);
      heal();
      is(`${name}: the page says to press again`, status, "busy");
      is(`${name}: so does another press, which is not the one that confirmed the spot`, again, { ok: false, reason: "busy", first: false });
      is(`${name}: the link still works, and the address is not on the list yet`, [(await readWaitToken(link)) !== null, listed(email)], [true, false]);
      is(`${name}: the spot was confirmed, and is one lead`, (await leads()) - before, 1);
      is(`${name}: the next press finishes it`, [await press(link), listed(email)], ["confirmed", true]);
      is(`${name}: it is still one lead`, (await leads()) - before, 1);

      // The same of somebody deleted from this store who came back and said yes.
      const back = `back-${email}`;
      redis.run(["HSET", suppressedKey(store.listId!), suppressionPrint(store.listId!, back), String(Math.floor(realNow() / 1000) - 86_400)]);
      const mark = () => redis.run(["HGET", suppressedKey(store.listId!), suppressionPrint(store.listId!, back)]) !== null;
      is(`(control) ${name}: somebody deleted from the store joins again`, [mark(), await joinWaitlist({ store, product, email: back, consent: true, ip: "4.4.4.6", origin: "https://marktmorgen.com" })], [true, "sent"]);
      const theirs = sent[sent.length - 1].match(/token=([0-9a-f]{48})/)?.[1] ?? "";
      const then = await leads();
      const healed = fail(back);
      const said = await press(theirs);
      healed();
      is(`${name}: theirs is not on the list, and no lead while the mark of the deletion is there`, [said, mark(), listed(back), (await leads()) - then], ["busy", true, false, 0]);
      is(`${name}: the press that puts them on the list makes them one lead`, [await press(theirs), mark(), listed(back), (await leads()) - then], ["confirmed", false, true, 1]);
      is(`${name}: and one more press makes no other`, [await press(theirs), (await leads()) - then], ["confirmed", 1]);
    }

    // One more window: the store's emails of this one are spent.
    Date.now = () => realNow() + 64 * 86_400_000;
    // Full is an answer, not a failure: pressing again would not change it, so the spot is confirmed without the list.
    is("(control) somebody joins, and the store's room is full when they confirm", await joinWaitlist({ store, product, email: "wait-full@example.com", consent: true, ip: "4.4.4.8", origin: "https://marktmorgen.com" }), "sent");
    const fullLink = sent[sent.length - 1].match(/token=([0-9a-f]{48})/)?.[1] ?? "";
    const room = redis.pipeline.bind(redis);
    redis.pipeline = (async (commands: (string | number)[][]) =>
      String(commands[0]?.[1]).startsWith("-- marktmorgen:store-data:") && commands[0].includes("ct") ? commands.map(() => [0, 1]) : room(commands)) as typeof redis.pipeline;
    const whenFull = await press(fullLink);
    redis.pipeline = room;
    is("a full room confirms the spot, without the list", [whenFull, listed("wait-full@example.com")], ["confirmed", false]);

    // With no request left to pay for it, the press that puts them back does not ask for the lead.
    const poor = "back-poor@example.com";
    redis.run(["HSET", suppressedKey(store.listId!), suppressionPrint(store.listId!, poor), String(Math.floor(realNow() / 1000) - 86_400)]);
    is("(control) one more who was deleted joins again", await joinWaitlist({ store, product, email: poor, consent: true, ip: "4.4.4.7", origin: "https://marktmorgen.com" }), "sent");
    const last = sent[sent.length - 1].match(/token=([0-9a-f]{48})/)?.[1] ?? "";
    const heal = cases[0].fail(poor);
    is("(control) their first press is not finished", await press(last), "busy");
    heal();
    const real = redis.pipeline.bind(redis);
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const out = await real(commands);
      if (String(commands[0]?.[1]).startsWith("-- marktmorgen:contact-fenced-write-if:")) {
        while (await takePublicRequest(store, "public", Date.now(), 1_000)) continue;
        while (await takePublicRequest(store, "public", Date.now(), 1)) continue;
      }
      return out;
    }) as typeof redis.pipeline;
    const unpaid = await confirmSpot(last, store);
    redis.pipeline = real;
    is("the press that puts them back, with no request left, finishes and asks for no lead", [unpaid, listed(poor)], [{ ok: true, productId: product.id, first: false }, true]);
    is("pressed again with none left, the page says to press again later", await press(last), "busy");
    Date.now = realNow;
  }

  part("Each refusal has its own notice, and every language says it truthfully");
  for (const [language, words] of Object.entries(GIVING_WORDS)) {
    const busy = words.waitNotices.busy;
    is(`${language}: a busy notice exists, apart from the expired one`, Boolean(busy?.title && busy.body) && busy.title !== words.waitNotices.expired.title && busy.body !== words.waitNotices.expired.body, true);
  }
  is("English claims neither what was saved nor that the link works", [GIVING_WORDS.en.waitNotices.busy?.title, GIVING_WORDS.en.waitNotices.busy?.body], ["We could not finish just now", "Press the link in your email again in a little while."]);
  const page = readFileSync("app/[handle]/waitlist/page.tsx", "utf8");
  is("the page shows it as every other notice: the same heading and paragraph", page.includes("const notice = g.waitNotices[status] ?? g.waitNotices.error;"), true);

  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
