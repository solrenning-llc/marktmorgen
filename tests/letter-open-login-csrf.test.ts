/**
 * A link emailed to one address, opened in a browser that is at the store as another (#4602, second flow). The three
 * routes that give the pass on a GET (an email for members, the community, a course) gave it whoever the browser was:
 * a buyer could send their own link to somebody else, whose browser then became the buyer's for 90 days without a word.
 * Now such a browser is asked first, and only the button of that page, on this site, changes it. Synthetic only.
 */
import { createHash } from "node:crypto";
import { store as redis } from "./redis-stub";
import { NextRequest } from "next/server";
import { GET as letter, POST as letterPress } from "@/app/api/store/letters/open/route";
import { GET as community, POST as communityPress } from "@/app/api/store/community/open/route";
import { GET as course, POST as coursePress } from "@/app/api/store/course/open/route";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { passSwitchWords } from "@/lib/buyer-words/pass-switch";
import { mintPass, passCookieName, storeKey } from "@/lib/learn";
import { LANGUAGE_CODES } from "@/lib/store-language";
import { claimHandle } from "@/lib/store";
import { proxy } from "@/proxy";
import { done, is, part } from "./check";
import { markLive } from "./live-store";

process.env.UPSTASH_REDIS_REST_URL ??= "http://stub";
process.env.NIMBUS_DATA_KEY ??= "pass-switch-test-key-32-characters";

const OWNER = "creator@example.com";
const SENDER = "sender@example.com";
const HERE = "reader+<b>@example.com";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const TOKEN = "a".repeat(64);
const SITE = "https://marktmorgen.com";

const DOORS = [
  { name: "an email for members", path: "/api/store/letters/open", key: `nl:letters:link:${sha(`nimbus-letter:${TOKEN}`).slice(0, 40)}`, get: letter, post: letterPress },
  { name: "the community", path: "/api/store/community/open", key: `nl:cm:link:${sha(`nimbus-community:${TOKEN}`).slice(0, 40)}`, get: community, post: communityPress },
  { name: "a course", path: "/api/store/course/open", key: `nl:learn:link:${sha(TOKEN)}`, get: course, post: coursePress },
];

async function main(): Promise<void> {
  const claimed = await claimHandle(OWNER, "harbor", "Harbor & Co", "");
  if (!claimed.ok) throw new Error("no store");
  const store = claimed.store;
  await markLive(store);
  const cookieName = passCookieName(store);

  const put = (door: (typeof DOORS)[number]) => {
    redis.run(["SET", door.key, JSON.stringify({ e: SENDER, k: storeKey(store), h: store.handle, l: "b".repeat(20), p: "abc12345" }), "EX", 3600]);
  };
  /** The link as just sent: none of its opens spent, and the hour's limits of requests put back. */
  const fresh = (door: (typeof DOORS)[number]) => {
    const old = redis.keys().filter((key) => (key.includes(door.key.split(":").pop() as string) && key !== door.key) || key.startsWith("nl:rl:"));
    if (old.length) redis.run(["DEL", ...old]);
    put(door);
  };
  const ask = (path: string, method: "GET" | "POST", cookie?: string, more: Record<string, string> = {}) =>
    new NextRequest(`${SITE}${path}?token=${TOKEN}`, { method, headers: { host: "marktmorgen.com", ...(cookie ? { cookie } : {}), ...more } });
  const passes = () => redis.keys().filter((key) => key.startsWith("nl:learn:pass:")).length;
  const given = (response: Response) => (response.headers.get("set-cookie") ?? "").startsWith(`${cookieName}=`);

  for (const door of DOORS) {
    part(`A link to ${door.name}`);
    put(door);
    const mine = `${cookieName}=${await mintPass(store, HERE, "all")}`;
    const theirs = `${cookieName}=${await mintPass(store, SENDER.toUpperCase(), "all")}`;
    const before = passes();

    const asked = await door.get(ask(door.path, "GET", mine));
    const html = await asked.text();
    is("in a browser that is here as somebody else: asked, no pass made or given", [asked.status, given(asked), passes() - before], [200, false, 0]);
    is("the page names both addresses and the store, as text", [html.includes(SENDER), html.includes("reader+&#60;b&#62;@example.com"), html.includes("Harbor &#38; Co"), html.includes("<b>")], [true, true, true, false]);
    is("its button sends the same link back; the other way out is the store", [html.includes(`<form method="post" action="${door.path}?token=${TOKEN}">`), html.includes(`<a href="/@${store.handle}">`)], [true, true]);
    is("kept by nobody, its address told to no other site, and the press keeps its origin", [asked.headers.get("cache-control"), asked.headers.get("referrer-policy"), asked.headers.get("content-type")], ["no-store", "same-origin", "text/html; charset=utf-8"]);

    const pressed = await door.post(ask(door.path, "POST", mine, { origin: SITE, "sec-fetch-site": "same-origin" }));
    is("the button opens it", [pressed.status, given(pressed), passes() - before], [303, true, 1]);
    const forged = await proxy(ask(door.path, "POST", mine, { origin: "https://elsewhere.example", "sec-fetch-site": "cross-site" }));
    is("the same press from another site never reaches the route", forged.status, 403);
    is("a press on the page itself does", (await proxy(ask(door.path, "POST", mine, { origin: SITE, "sec-fetch-site": "same-origin" }))).status, 200);

    is("a browser nobody is known in opens it at once", await door.get(ask(door.path, "GET")).then((r) => [r.status, given(r)]), [303, true]);
    is("so does one that is here as the same address", await door.get(ask(door.path, "GET", theirs)).then((r) => [r.status, given(r)]), [303, true]);
    is("and one with a pass that is no longer kept", await door.get(ask(door.path, "GET", `${cookieName}=${"c".repeat(64)}`)).then((r) => [r.status, given(r)]), [303, true]);

    const session = `${SESSION_COOKIE}=${await openSession("someone@example.com")}`;
    const signedIn = await door.get(ask(door.path, "GET", session));
    is("a browser signed in to Marktmorgen as another address is asked too", [signedIn.status, given(signedIn), (await signedIn.text()).includes("someone@example.com")], [200, false, true]);
    const creator = `${SESSION_COOKIE}=${await openSession(OWNER)}`;
    const own = passes();
    const byCreator = await door.get(ask(door.path, "GET", `${creator}; ${mine}`));
    is("the creator at their own store is not asked, goes to what the link opens, and gets no pass", [byCreator.status, new URL(byCreator.headers.get("location")!).pathname.startsWith(`/@${store.handle}`), given(byCreator), passes() - own], [303, true, false, 0]);

    // The link's own opens, ten: asking spends none of them.
    fresh(door);
    for (let i = 0; i < 12; i += 1) await door.get(ask(door.path, "GET", mine));
    is("asked twelve times and then pressed: it opens", (await door.post(ask(door.path, "POST", mine))).status, 303);
    for (let i = 0; i < 9; i += 1) await door.get(ask(door.path, "GET", theirs));
    is("after ten opens it is used up", (await door.get(ask(door.path, "GET", theirs))).status, 410);

    // Who the browser is here as does not read: not "nobody". Nothing is changed, and nothing of the link is spent.
    fresh(door);
    for (const [what, prefix, cookie] of [["its pass", "nl:learn:pass:", mine], ["its session", "nl:auth:session:", session]] as const) {
      const real = redis.pipeline.bind(redis);
      for (const [how, reply] of [["in another shape", 7], ["lost", undefined]] as const) {
        let hit = 0;
        redis.pipeline = (async (commands: (string | number)[][]) => {
          const at = commands.findIndex((c) => c[0] === "GET" && String(c[1]).startsWith(prefix));
          if (at < 0) return real(commands);
          hit += 1;
          if (reply === undefined) throw new Error("lost");
          return ((await real(commands)) as unknown[]).map((r, k) => (k === at ? reply : r));
        }) as typeof redis.pipeline;
        const unread = await door.get(ask(door.path, "GET", cookie));
        redis.pipeline = real as typeof redis.pipeline;
        is(`${what} ${how}: try again, no pass`, [hit > 0, unread.status, given(unread)], [true, 503, false]);
      }
    }
    // The link itself does not read: never said as expired.
    const real = redis.pipeline.bind(redis);
    redis.pipeline = (async (commands: (string | number)[][]) => ((await real(commands)) as unknown[]).map((r, k) => (commands[k][1] === door.key ? 7 : r))) as typeof redis.pipeline;
    is("the link does not read: try again, never expired", (await door.get(ask(door.path, "GET"))).status, 503);
    redis.pipeline = real as typeof redis.pipeline;
    // A text that is no record of a link says nothing of whether the link still works either.
    for (const text of ["", "{", "null", "{}", '"x"', JSON.stringify({ e: SENDER, h: store.handle })]) {
      fresh(door);
      redis.run(["SET", door.key, text, "EX", 3600]);
      const unread = await door.get(ask(door.path, "GET"));
      const press = await door.post(ask(door.path, "POST", mine));
      is(`kept as ${JSON.stringify(text)}: try again, never expired, no pass`, [unread.status, given(unread), press.status, given(press)], [503, false, 503, false]);
    }
    // Nor the count of its opens, nor the store it names: neither is an expired link either.
    const opensOf = (c: (string | number)[]) => c[0] === "INCR" && String(c[1]).includes(door.key.split(":").pop() as string);
    for (const [what, hit] of [["the count of its opens", opensOf], ["the store it names", (c: (string | number)[]) => c[0] === "GET" && c[1] === `nl:store:handle:${store.handle}`]] as const) {
      for (const [how, reply] of [["in another shape", ["x"]], ["lost", undefined]] as const) {
        fresh(door);
        let asked = 0;
        redis.pipeline = (async (commands: (string | number)[][]) => {
          const at = commands.findIndex(hit);
          if (at < 0) return real(commands);
          asked += 1;
          if (reply === undefined) throw new Error("lost");
          return ((await real(commands)) as unknown[]).map((r, k) => (k === at ? reply : r));
        }) as typeof redis.pipeline;
        const unread = await door.get(ask(door.path, "GET"));
        redis.pipeline = real as typeof redis.pipeline;
        is(`${what} ${how}: try again, never expired, no pass`, [asked > 0, unread.status, given(unread)], [true, 503, false]);
      }
    }
    fresh(door);
    is("and the link still opens", (await door.get(ask(door.path, "GET"))).status, 303);
    redis.run(["DEL", door.key]);
    is("a link that is gone: expired", (await door.get(ask(door.path, "GET"))).status, 410);
    put(door);
  }

  part("The words, in each language a store can speak");
  for (const language of LANGUAGE_CODES) {
    const w = passSwitchWords(language);
    const all = [w.title, w.who("S", "L", "H"), w.what("L"), w.open("L"), w.stay("H")];
    is(`${language}: every sentence is there and names who it is about`, [all.every((text) => text.length > 6), all[1].includes("S") && all[1].includes("L") && all[1].includes("H"), /\bL\b/.test(all[2]), /\bL$|\bL\b/.test(all[3]), /\bH\b/.test(all[4])], [true, true, true, true, true]);
  }
  is("each language has words of its own", new Set(LANGUAGE_CODES.map((l) => passSwitchWords(l).title)).size, LANGUAGE_CODES.length);

  part("Nobody can tell who the browser is here as");
  const real = redis.pipeline.bind(redis);
  const door = DOORS[0];
  fresh(door);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands.length === 1 && String(commands[0][1]).startsWith("nl:learn:pass:")) throw new Error("lost");
    return real(commands);
  }) as typeof redis.pipeline;
  const lost = await door.get(ask(door.path, "GET", `${cookieName}=${"d".repeat(64)}`));
  redis.pipeline = real as typeof redis.pipeline;
  is("an email for members: try again, never a changed browser", [lost.status, given(lost)], [503, false]);
}

main().then(done);
