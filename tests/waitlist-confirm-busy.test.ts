/**
 * A waitlist confirmation refused because the store's public requests ran out (WAIT_CONFIRM_UNITS, #4404) never
 * tells the buyer their link expired (review of #4404, Claude 4 cloud AD, LEVE; VR item 2: nothing untrue shown to a
 * customer). The link still works, so the page says so and asks them to press it again later; "This link has
 * expired" is kept for a link that really is gone. A press whose spot was confirmed and whose sign-up to the list Redis
 * refused, or answered in another shape (reviews of #5996, GPT-6.1 Terra), says both, and is pressed again: the spot
 * counts as the store's lead once, on the press that confirmed it, or, for somebody deleted from the store before they
 * came back, on the one that puts them on the list. The words are said in every language the page speaks, in the same
 * heading and paragraph as every other notice.
 *
 * Synthetic only: the in-memory Redis stand-in, no email sent.
 */
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { addProduct, claimHandle, ensureListId, ensureStatsId, storeForEmail, storeForHandle } from "@/lib/store";
import { readListing } from "@/lib/catalog";
import { confirmSpot, joinWaitlist, readWaitToken, setSoon } from "@/lib/waitlist";
import { waitlistTokenKey } from "@/lib/waitlist-tokens";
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
    const cases = [
      { name: "refused by Redis", email: "wait-refused@example.com", fail: (email: string) => {
        for (const key of joinedKeys(email)) redis.run(["SET", key, "not a set"]);
        return () => { for (const key of joinedKeys(email)) redis.run(["DEL", key]); };
      } },
      { name: "answered in another shape, nothing written", email: "wait-unknown@example.com", fail: () => {
        const real = redis.pipeline.bind(redis);
        redis.pipeline = (async (commands: (string | number)[][]) =>
          String(commands[0]?.[1]).startsWith("-- marktmorgen:contact-fenced-write-if:") ? commands.map(() => "?") : real(commands)) as typeof redis.pipeline;
        return () => { redis.pipeline = real; };
      } },
    ];
    for (const { name, email, fail } of cases) {
      is(`(control) ${name}: they join`, await joinWaitlist({ store, product, email, consent: true, ip: "4.4.4.5", origin: "https://marktmorgen.com" }), "sent");
      const link = sent[sent.length - 1].match(/token=([0-9a-f]{48})/)?.[1] ?? "";
      const before = await leads();
      const heal = fail(email);
      const status = await press(link);
      const again = await confirmSpot(link, store);
      heal();
      is(`${name}: the page says that the spot is confirmed, and to press again`, status, "unlisted");
      is(`${name}: so does another press, which is not the one that confirmed the spot`, again, { ok: false, reason: "unlisted", first: false });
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
      is(`${name}: theirs is not on the list, and no lead while the mark of the deletion is there`, [said, mark(), listed(back), (await leads()) - then], ["unlisted", true, false, 0]);
      is(`${name}: the press that puts them on the list makes them one lead`, [await press(theirs), mark(), listed(back), (await leads()) - then], ["confirmed", false, true, 1]);
      is(`${name}: and one more press makes no other`, [await press(theirs), (await leads()) - then], ["confirmed", 1]);
    }

    // The link ends while the list is being written, and what Redis answers of the write is not known.
    is("(control) one more joins", await joinWaitlist({ store, product, email: "wait-ended@example.com", consent: true, ip: "4.4.4.7", origin: "https://marktmorgen.com" }), "sent");
    const ending = sent[sent.length - 1].match(/token=([0-9a-f]{48})/)?.[1] ?? "";
    const real = redis.pipeline.bind(redis);
    const endingKey = waitlistTokenKey(ending);
    let ended = false;
    let unread = true;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (String(commands[0]?.[1]).startsWith("-- marktmorgen:contact-fenced-write-if:")) { ended = true; return commands.map(() => "?"); }
      if (ended && commands[0]?.[0] === "GET" && commands[0][1] === endingKey) {
        if (unread) throw new Error("connection reset");
        await real([["DEL", commands[0][1]]]);
      }
      return real(commands);
    }) as typeof redis.pipeline;
    const notKnown = await confirmSpot(ending, store);
    ended = unread = false;
    const known = await confirmSpot(ending, store);
    redis.pipeline = real;
    is("while whether the link is there cannot be read, the spot is said confirmed and the list not", notKnown, { ok: false, reason: "unlisted", first: true });
    is("a link that is gone by then is said as gone", known, { ok: false });

    // Out of requests, a spot that an earlier press confirmed is not said to be unconfirmed.
    is("(control) the last one joins", await joinWaitlist({ store, product, email: "wait-later@example.com", consent: true, ip: "4.4.4.8", origin: "https://marktmorgen.com" }), "sent");
    const later = sent[sent.length - 1].match(/token=([0-9a-f]{48})/)?.[1] ?? "";
    is("(control) and confirms", await press(later), "confirmed");
    while (await takePublicRequest(store, "public", Date.now(), 1_000)) continue;
    while (await takePublicRequest(store, "public", Date.now(), 1)) continue;
    is("pressed again with no request left, the spot is still said confirmed", await press(later), "unlisted");
    Date.now = realNow;
  }

  part("Each refusal has its own notice, and every language says it truthfully");
  for (const [language, words] of Object.entries(GIVING_WORDS)) {
    const busy = words.waitNotices.busy;
    is(`${language}: a busy notice exists, apart from the expired one`, Boolean(busy?.title && busy.body) && busy.title !== words.waitNotices.expired.title && busy.body !== words.waitNotices.expired.body, true);
  }
  for (const [language, words] of Object.entries(GIVING_WORDS)) {
    const { unlisted, ...others } = words.waitNotices;
    is(`${language}: so does a spot confirmed and not on the list, in words of its own`, Boolean(unlisted?.title && unlisted.body) && Object.values(others).every((one) => one.title !== unlisted.title && one.body !== unlisted.body), true);
  }
  is("English says that the spot is confirmed, and what is left to do", [GIVING_WORDS.en.waitNotices.unlisted?.title, GIVING_WORDS.en.waitNotices.unlisted?.body], ["Your spot is confirmed", "But we could not add you to this store's email list just now. To finish that, press the link in your email again in a little while."]);
  is("English says the link still works and to try again later", [GIVING_WORDS.en.waitNotices.busy?.title, GIVING_WORDS.en.waitNotices.busy?.body], ["We could not confirm your spot just now", "Your link still works. Press it again in a little while."]);
  const page = readFileSync("app/[handle]/waitlist/page.tsx", "utf8");
  is("the page shows it as every other notice: the same heading and paragraph", page.includes("const notice = g.waitNotices[status] ?? g.waitNotices.error;"), true);

  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
