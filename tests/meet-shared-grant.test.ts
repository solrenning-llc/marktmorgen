/**
 * One Google or Zoom account, several connections (issue #4011). The provider's revoke ends the account's whole grant
 * to us, so disconnecting one store, or connecting it again with another account, cut off every other store and every
 * team host's own calendar on the same account: their next renewal was refused and their meetings lost their links.
 *
 * The grant is now given back only when nothing else here is connected to that account; what cannot be read keeps it,
 * and the studio and the email say which of the two happened, never that the provider refused.
 *
 * Synthetic: made-up tokens and stores, a provider that ends the grant for every token of the account, no network.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { meetNotKeptWords } from "@/lib/call-setup";
import { ProviderAccessNotice } from "@/components/meeting-connections";
import { accountChangeWords } from "@/lib/account-notice";
import { type MeetStore, NotConnected, accessFor, disconnectFor, finishConsent, forgetUser } from "@/lib/meet-connect";
import { claimHandle, ensureStatsId } from "@/lib/store";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

process.env.NIMBUS_DATA_KEY = "a-local-key-for-tests-only-0123456789abcdef";
for (const name of ["GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET", "ZOOM_CLIENT_ID", "ZOOM_CLIENT_SECRET", "ZOOM_WEBHOOK_SECRET_TOKEN"]) process.env[name] = "synthetic";

type Provider = "google" | "zoom";
const HOST = "0123456789abcdef01234567";
const real = redis.pipeline.bind(redis);
/** The account the next consent is made with, the accounts whose grant is live, and those given back. */
let as = "acct-1";
const live = new Set<string>();
/** What the next consent lacks: nothing, the permission to make meetings, or an account that says who it is. */
let lacks: "" | "scope" | "account" | "both" = "";
let revoked: string[] = [];
const accountOf = (token: string) => token.split("~")[1] ?? "";
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
  const form = new URLSearchParams(String(init?.body ?? ""));
  if (url.pathname.endsWith("/revoke")) {
    const account = accountOf(url.searchParams.get("token") ?? form.get("token") ?? "");
    if (!live.delete(account)) return json({ error: "invalid_token" }, 400);
    revoked.push(account);
    return json({ status: "success" });
  }
  if (url.pathname.endsWith("/token")) {
    const renewing = url.searchParams.get("refresh_token") ?? form.get("refresh_token");
    const account = renewing ? accountOf(renewing) : as;
    if (renewing && !live.has(account)) return json({ error: "invalid_grant" }, 400);
    live.add(account);
    const scope = lacks === "scope" || lacks === "both" ? "openid email" : "openid email https://www.googleapis.com/auth/calendar.events meeting:write user:read";
    const named = lacks !== "account" && lacks !== "both";
    const claims = { iss: "https://accounts.google.com", aud: "synthetic", exp: Math.floor(Date.now() / 1000) + 3_600, sub: account, email: `${account}@example.test`, email_verified: true };
    const id = named ? `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x` : undefined;
    return json({ access_token: `access~${account}`, refresh_token: `refresh~${account}`, expires_in: 3600, scope, token_type: "bearer", id_token: id });
  }
  if (lacks === "account" || lacks === "both") return json({}, 500);
  const account = accountOf(new Headers(init?.headers).get("authorization") ?? "");
  return json({ id: account, email: `${account}@example.test` });
}) as typeof fetch;

const userKey = (provider: Provider, id: string) => `nl:meet:user:${provider}:${createHash("sha256").update(`meet-user:${provider}:${id}`).digest("hex").slice(0, 40)}`;
const listed = async (provider: Provider, id: string) => ((await real([["SMEMBERS", userKey(provider, id)]]))[0] as string[]).sort();
async function connect(store: MeetStore, provider: Provider, account: string, host = "", startedAt = Date.now()) {
  as = account;
  return finishConsent(provider, {
    statsId: store.statsId!, store: store as Parameters<typeof finishConsent>[1]["store"], code: "synthetic", verifier: "v".repeat(43),
    by: store.email, owner: { email: store.email, handle: "fixture" }, host, startedAt,
  }).then((r) => (r.ok ? "connected" : r.error), (error: Error) => error.name);
}
/** Whether the connection still works at the provider: its token renewed now. */
async function works(store: MeetStore, provider: Provider, host = ""): Promise<boolean> {
  const now = Date.now;
  Date.now = () => now() + 2 * 3_600_000;
  try {
    await accessFor(store.statsId!, provider, async () => {}, host, store);
    return true;
  } catch (error) {
    if (error instanceof NotConnected) return false;
    throw error;
  } finally {
    Date.now = now;
  }
}
type Kept = MeetStore & { handle: string };
async function world(): Promise<[Kept, Kept]> {
  redis.clear();
  live.clear();
  revoked = [];
  const stores: Kept[] = [];
  for (const name of ["a", "b"]) {
    if (!(await claimHandle(`${name}@example.test`, `shared-${name}`, name, "")).ok) throw new Error("claim failed");
    stores.push((await ensureStatsId(`${name}@example.test`))!);
  }
  return stores as [Kept, Kept];
}
const outcome = async (store: MeetStore, provider: Provider, host = "") => {
  const o = await disconnectFor(store.statsId!, provider, host);
  return [o.providerAccessRemoved, o.grantKept ?? ""];
};

async function main(): Promise<void> {
  console.error = () => {};
  for (const provider of ["google", "zoom"] as const) {
    part(`${provider}: two stores on one account`);
    const [a, b] = await world();
    is("both connect", [await connect(a, provider, "acct-1"), await connect(b, provider, "acct-1")], ["connected", "connected"]);
    is("one disconnects: the access is kept for the other, and said so", [await outcome(a, provider), revoked], [[false, "shared"], []]);
    is("the other still works", await works(b, provider), true);
    is("only the other is listed under the account", await listed(provider, "acct-1"), [b.statsId]);
    is("the last one gives it back", [await outcome(b, provider), revoked, await listed(provider, "acct-1")], [[true, ""], ["acct-1"], []]);

    part(`${provider}: both disconnect at once`);
    const [c, d] = await world();
    await connect(c, provider, "acct-1");
    await connect(d, provider, "acct-1");
    const both = await Promise.all([outcome(c, provider), outcome(d, provider)]);
    is("the access ends, and nothing is left behind", [live.has("acct-1"), both.some((o) => o[0] === true), await listed(provider, "acct-1")], [false, true, []]);

    for (const [what, command] of [["leaving the index", "SREM"], ["being deleted", "DEL"]] as const) {
      part(`${provider}: a disconnect whose answer was lost at ${what}`);
      const [m, n] = await world();
      await connect(m, provider, "acct-1");
      await connect(n, provider, "acct-1");
      let lost = false;
      redis.pipeline = (async (commands: (string | number)[][]) => {
        // The steps before the one that is lost land; the store's lock is let go by a script, not by one of these.
        const at = lost ? -1 : commands.findIndex((c) => c[0] === command && String(c[1]).startsWith("nl:meet:"));
        if (at < 0) return real(commands);
        lost = true;
        await real(commands.slice(0, command === "DEL" ? at : at + 1));
        throw new Error("synthetic: the answer was lost");
      }) as typeof redis.pipeline;
      is("it is said as failed", await outcome(m, provider).then(() => "done", () => "failed"), "failed");
      redis.pipeline = real as typeof redis.pipeline;
      const still = await works(m, provider);
      is("a connection that is still there is still listed", still ? (await listed(provider, "acct-1")).includes(m.statsId!) : "gone", command === "DEL" ? true : "gone");
      is("the other store leaves: the access goes back only when nobody works on it", [await outcome(n, provider), await works(m, provider)], [still ? [false, "shared"] : [true, ""], still]);
      is("asked again", await outcome(m, provider), still ? [true, ""] : [false, "gone"]);
    }

    part(`${provider}: the only one leaves, and its deletion is not made`);
    const [only] = await world();
    await connect(only, provider, "acct-1");
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands.some((c) => c[0] === "DEL" && String(c[1]).startsWith("nl:meet:conn:"))) throw new Error("synthetic: connection reset");
      return real(commands);
    }) as typeof redis.pipeline;
    is("its access was given back before: nothing is lost with its tokens", [await outcome(only, provider).then(() => "done", () => "failed"), revoked], ["failed", ["acct-1"]]);
    redis.pipeline = real as typeof redis.pipeline;

    part(`${provider}: one store connects again with another account`);
    const [e, f] = await world();
    await connect(e, provider, "acct-1");
    await connect(f, provider, "acct-1");
    is("it moves to the other account", [await connect(e, provider, "acct-2"), revoked], ["connected", []]);
    is("the store left on the first still works", await works(f, provider), true);
    await connect(f, provider, "acct-2");
    is("the last to leave the first gives it back", [revoked, await listed(provider, "acct-1")], [["acct-1"], []]);

    part(`${provider}: a consent that is not kept`);
    const [g, h] = await world();
    await connect(g, provider, "acct-1");
    const late = async (store: MeetStore) => {
      // The flow runs out while the person's account is being read, after the provider answered.
      const now = Date.now;
      let shift = 0;
      const fetching = globalThis.fetch;
      globalThis.fetch = (async (...args: Parameters<typeof fetch>) => { const r = await fetching(...args); shift = 1_500_000; return r; }) as typeof fetch;
      Date.now = () => now() + shift;
      try { return await connect(store, provider, "acct-1", "", now()); } finally { Date.now = now; globalThis.fetch = fetching; }
    };
    is("another store's connection on that account keeps its access", [await late(h), revoked, await works(g, provider)], ["expired", [], true]);
    is("so does the store's own", [await late(g), revoked, await works(g, provider)], ["expired", [], true]);
    const refused = async (what: typeof lacks) => {
      lacks = what;
      const said = await connect(h, provider, "acct-1");
      lacks = "";
      return [said, revoked];
    };
    is("without the permission to make meetings: kept", await refused("scope"), ["scope", []]);
    is("without saying whose account it is: kept", await refused("account"), ["account", []]);
    is("without either: kept", await refused("both"), ["scope", []]);
    is("the store on that account still works", await works(g, provider), true);
    await outcome(g, provider);
    revoked = [];
    is("without the permission, with nobody on the account: given back", await refused("scope"), ["scope", ["acct-1"]]);
    revoked = [];
    is("with nobody on the account it goes back", [await late(h), revoked], ["expired", ["acct-1"]]);
    is("and a connection that moved meanwhile: the lock lost gives back nothing somebody uses", await (async () => {
      await connect(g, provider, "acct-1");
      revoked = [];
      redis.pipeline = (async (commands: (string | number)[][]) => {
        const key = commands[0]?.[0] === "EVAL" ? commands[0].find((x) => String(x).startsWith("nl:meet:refresh:")) : undefined;
        if (key && String(commands[0][1]).includes("meet-keep")) await real([["DEL", key as string]]);
        return real(commands);
      }) as typeof redis.pipeline;
      const said = await connect(h, provider, "acct-1");
      redis.pipeline = real as typeof redis.pipeline;
      return [said, revoked, await works(g, provider)];
    })(), ["LockBusyError", [], true]);
  }

  part("A team host's own calendar and a store on one Google account");
  {
    const [a, b] = await world();
    is("both connect", [await connect(a, "google", "acct-1"), await connect(b, "google", "acct-1", HOST)], ["connected", "connected"]);
    is("the host is listed beside the store", await listed("google", "acct-1"), [a.statsId!, `h:${HOST}`].sort());
    is("the store disconnects: kept for the host's calendar", [await outcome(a, "google"), revoked], [[false, "shared"], []]);
    is("a store connects again", await connect(a, "google", "acct-1"), "connected");
    is("the host disconnects: kept for the store", [await outcome(b, "google", HOST), revoked, await listed("google", "acct-1")], [[false, "shared"], [], [a.statsId]]);
    is("the store, last, gives it back", [await outcome(a, "google"), revoked], [[true, ""], ["acct-1"]]);
    await connect(a, "google", "acct-1");
    await connect(b, "google", "acct-1", HOST);
    revoked = [];
    is("the host moves to another account: the first is kept for the store", [await connect(b, "google", "acct-2", HOST), revoked, await listed("google", "acct-1"), await listed("google", "acct-2")], ["connected", [], [a.statsId], [`h:${HOST}`]]);
    is("and moves back: the second, used by nobody, is given back", [await connect(b, "google", "acct-1", HOST), revoked], ["connected", ["acct-2"]]);
  }

  part("A host's calendar is listed before it is kept");
  {
    const [a, b] = await world();
    await connect(a, "google", "acct-1");
    const during = async (when: (c: (string | number)[]) => boolean, act: () => Promise<unknown>) => {
      let met = false;
      redis.pipeline = (async (commands: (string | number)[][]) => {
        if (met || !commands.some(when)) return real(commands);
        met = true;
        const said = await act();
        return said === undefined ? real(commands) : said;
      }) as typeof redis.pipeline;
      const said = await connect(b, "google", "acct-1", HOST);
      redis.pipeline = real as typeof redis.pipeline;
      return [met, said];
    };
    const listing = (c: (string | number)[]) => c[0] === "SADD" && c[2] === `h:${HOST}`;
    for (const reply of [[], [null], ["1"]]) {
      is(`listed or not is not known (${JSON.stringify(reply)}): not connected, and the store's access is kept`, [await during(listing, async () => reply), revoked, await works(b, "google", HOST), await works(a, "google")], [[true, "LockBusyError"], [], false, true]);
    }
    const writing = (c: (string | number)[]) => c[0] === "EVAL" && c.some((x) => String(x) === `nl:meet:conn:${HOST}:google` || String(x).includes(`${HOST}`) && String(x).startsWith("nl:meet:conn"));
    let seen: string[] = [];
    is("(control) connected, and listed by the time it is kept", [await during(writing, async () => { seen = await listed("google", "acct-1"); }), seen.includes(`h:${HOST}`)], [[true, "connected"], true]);
    await outcome(b, "google", HOST);
    const gone = await during(writing, async () => { await real([["DEL", `nl:store:id:${b.sid}`], ["DEL", `nl:store:handle:${b.handle}`]]); return [-1]; });
    is("a store gone meanwhile leaves no place in the index", [gone, await listed("google", "acct-1"), revoked], [[true, "expired"], [a.statsId], []]);
  }

  part("A host connects the same account again, and the store goes meanwhile: the one they had stays");
  for (const [what, gone, said] of [["gone", true, "expired"], ["where it is not known", false, "UnknownReplyError"]] as const) {
    const [, b] = await world();
    await connect(b, "google", "acct-1", HOST);
    let met = false;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (!met && commands.some((c) => c[0] === "EVAL" && c.some((x) => String(x).startsWith("nl:meet:conn")))) {
        met = true;
        if (gone) await real([["DEL", `nl:store:id:${b.sid}`], ["DEL", `nl:store:handle:${b.handle}`]]);
        return [-1];
      }
      if (met && !gone && commands.some((c) => c[0] === "GET" && c[1] === `nl:store:id:${b.sid}`)) throw new Error("the database did not answer (synthetic)");
      return real(commands);
    }) as typeof redis.pipeline;
    const answer = await connect(b, "google", "acct-1", HOST);
    redis.pipeline = real as typeof redis.pipeline;
    is(what, [met, answer, await listed("google", "acct-1"), revoked], [true, said, [`h:${HOST}`], []]);
  }

  part("A host's calendar connected before hosts were listed");
  {
    const [a, b] = await world();
    await connect(b, "google", "acct-1", HOST);
    await real([["DEL", userKey("google", "acct-1")]]);
    const owner = { ...b };
    // The host is the store's owner here, so their calendar may be used for it.
    const { hostId } = await import("@/lib/host-claims");
    await connect(owner, "google", "acct-1", hostId(b.email));
    await real([["DEL", userKey("google", "acct-1")]]);
    is("it is listed at its next renewal", [await works(owner, "google", hostId(b.email)), await listed("google", "acct-1")], [true, [`h:${hostId(b.email)}`]]);
    await connect(a, "google", "acct-1");
    is("so a store that leaves keeps its access", [await outcome(a, "google"), revoked], [[false, "shared"], []]);
  }

  part("Who does not count as using the account");
  {
    const [a, b] = await world();
    await connect(a, "google", "acct-1");
    await connect(b, "google", "acct-1");
    const key = `nl:meet:conn:${b.statsId}:google`;
    const kept = JSON.parse((await real([["GET", key]]))[0] as string) as Record<string, unknown>;
    await real([["SET", key, JSON.stringify({ ...kept, broken: "access was withdrawn" })]]);
    is("one that no longer works", [await outcome(a, "google"), revoked], [[true, ""], ["acct-1"]]);
    await connect(a, "google", "acct-1");
    revoked = [];
    await real([["SET", key, JSON.stringify({ ...kept, account: { id: "acct-9", email: "", name: "" } })]]);
    is("one listed there that moved to another account", [await outcome(a, "google"), revoked], [[true, ""], ["acct-1"]]);
    await connect(a, "google", "acct-1");
    revoked = [];
    await real([["DEL", key], ["SADD", userKey("google", "acct-1"), ...Array.from({ length: 99 }, (_, i) => `gone-${i}`)]]);
    is("stores that are gone", [await outcome(a, "google"), revoked], [[true, ""], ["acct-1"]]);
    await connect(a, "google", "acct-1");
    revoked = [];
    const members = ((await real([["SMEMBERS", userKey("google", "acct-1")]]))[0] as string[]).filter((m) => m !== a.statsId);
    await real([["SET", `nl:meet:conn:${members[98]}:google`, JSON.stringify(kept)]]);
    const counted = async () => {
      let asked = -redis.scriptCalls;
      redis.pipeline = (async (commands: (string | number)[][]) => { asked += commands.length; return real(commands); }) as typeof redis.pipeline;
      const said = await outcome(a, "google");
      redis.pipeline = real as typeof redis.pipeline;
      asked += redis.scriptCalls;
      return { said, asked };
    };
    const last = await counted();
    is("and one still connected after them all counts", [last.said, revoked], [[false, "shared"], []]);
    is("looked for twice, that disconnect stays within a studio request's commands", last.asked <= 20 ? true : last.asked, true);
    await connect(a, "google", "acct-1");
    await real([["DEL", `nl:meet:conn:${members[98]}:google`], ["SADD", userKey("google", "acct-1"), ...Array.from({ length: 2 }, (_, i) => `gone-${99 + i}`)]]);
    is("one more than are read: not checked, never given back", [await outcome(a, "google"), revoked], [[false, "unchecked"], []]);
    await connect(a, "google", "acct-1");
    await real([["SADD", userKey("google", "acct-1"), ...Array.from({ length: 400 }, (_, i) => `gone-${200 + i}`)]]);
    const { said, asked } = await counted();
    is("however many more", [said, revoked], [[false, "unchecked"], []]);
    is("and the whole disconnect stays within a studio request's commands", asked <= 20, true);
  }

  part("What cannot be read keeps the access, and is not said to be somebody else's");
  const unread: [string, (commands: (string | number)[][]) => Promise<unknown[]> | unknown[]][] = [
    ["the index in another shape", (c) => (c[0][0] === "SMEMBERS" ? ["not a list"] : real(c))],
    ["the index not answering", (c) => { if (c[0][0] === "SMEMBERS") throw new Error("synthetic: connection reset"); return real(c); }],
    ["a connection that does not read", (c) => (c[0][0] === "SMEMBERS" ? [["damaged"]] : c[0][0] === "MGET" ? [["{"]] : real(c))],
    ["fewer answers than connections asked for", (c) => (c[0][0] === "SMEMBERS" ? [["one", "two"]] : c[0][0] === "MGET" ? [[null]] : real(c))],
  ];
  for (const [what, answer] of unread) {
    const [a] = await world();
    await connect(a, "google", "acct-1");
    redis.pipeline = (async (commands: (string | number)[][]) => answer(commands)) as typeof redis.pipeline;
    const said = await outcome(a, "google");
    redis.pipeline = real as typeof redis.pipeline;
    is(what, [said, revoked, (await real([["GET", `nl:meet:conn:${a.statsId}:google`]]))[0]], [[false, "unchecked"], [], null]);
  }

  part("A damaged connection that still names its account");
  {
    const [a, b] = await world();
    await connect(a, "google", "acct-1");
    await connect(b, "google", "acct-1");
    const key = `nl:meet:conn:${a.statsId}:google`;
    const damage = async () => {
      const kept = JSON.parse((await real([["GET", key]]))[0] as string) as Record<string, unknown>;
      await real([["SET", key, JSON.stringify({ ...kept, provider: "damaged" })]]);
    };
    await damage();
    is("deleted here, its access kept for the other store", [await outcome(a, "google"), revoked, (await real([["GET", key]]))[0], await listed("google", "acct-1")], [[false, "shared"], [], null, [b.statsId]]);
    await outcome(b, "google");
    await connect(a, "google", "acct-1");
    revoked = [];
    await damage();
    is("the last one gives it back", [await outcome(a, "google"), revoked], [[true, ""], ["acct-1"]]);
    await connect(b, "google", "acct-1", HOST);
    await real([["SET", `nl:meet:conn:hosts:google:h:${HOST}`, JSON.stringify({ ...(JSON.parse((await real([["GET", `nl:meet:conn:hosts:google:h:${HOST}`]]))[0] as string) as object), provider: "damaged" })]]);
    is("a host's leaves the account's index", [await outcome(b, "google", HOST), await listed("google", "acct-1")], [[true, ""], []]);
  }

  part("The provider's notice that a person removed the app");
  {
    const [a, b] = await world();
    await connect(a, "google", "acct-1");
    await connect(b, "google", "acct-1", HOST);
    is("forgets the store and leaves a host's place in the index", [(await forgetUser("google", "acct-1")).map((f) => f.statsId), await listed("google", "acct-1")], [[a.statsId], [`h:${HOST}`]]);
  }

  part("What the creator is told");
  for (const [provider, name] of [["google", "Google Calendar"], ["zoom", "Zoom"]] as const) {
    const line = (grantKept: "shared" | "unchecked") => accountChangeWords({ kind: "meeting-disconnected", name, account: "a@example.test", provider, providerAccessRemoved: false, grantKept }).line;
    is(`${provider}: kept for another one: that, and nothing to do`, [/Another store/.test(line("shared")), /You can remove it yourself|did not confirm|given back/.test(line("shared"))], [true, false]);
    is(`${provider}: not checked: that, and how to remove it`, [/could not check/.test(line("unchecked")), /You can remove it yourself/.test(line("unchecked")), /did not confirm|given back/.test(line("unchecked"))], [true, true, false]);
  }
  const drawn = (kept: "shared" | "unchecked" | "gone" | null) => renderToStaticMarkup(createElement(ProviderAccessNotice, { provider: "zoom", kept }));
  is("on the screen, kept for another one: that, and no way to remove it", [/Another store/.test(drawn("shared")), /marketplace|did not confirm/.test(drawn("shared"))], [true, false]);
  is("not checked: that, and the way to remove it", [/could not check/.test(drawn("unchecked")), /marketplace/.test(drawn("unchecked")), /did not confirm/.test(drawn("unchecked"))], [true, true, false]);
  is("nothing connected any more: that, what removing it does, and how", [/is not connected here/.test(drawn("gone")), /every store/.test(drawn("gone")), /marketplace/.test(drawn("gone")), /did not confirm|left our access on/.test(drawn("gone"))], [true, true, true, false]);
  is("not confirmed by the provider: as before", [/did not confirm/.test(drawn(null)), /marketplace/.test(drawn(null))], [true, true]);
  for (const [provider, company, users] of [["google", "Google", "every store and team calendar"], ["zoom", "Zoom", "every store on"]] as const) {
    for (const why of ["account", "removed"] as const) {
      const words = meetNotKeptWords(provider, why);
      is(`${provider}, nothing connected (${why}): the access may still be on, how to remove it and what that does; never that nothing changed or that it was asked`,
        [words.includes(`our access may still be on at ${company}`), words.includes("You can remove it yourself"), words.includes(users), /Nothing was changed|asked/.test(words), words.includes("removed our app")], [true, true, true, false, why === "removed"]);
    }
  }
  is("the studio says those words", ["app/studio/meetings/page.tsx", "app/studio/calendar/page.tsx"].map((page) => (readFileSync(page, "utf8").match(/meetNotKeptWords\([^)]*\)/g) ?? []).join()), ['meetNotKeptWords(provider, "account"),meetNotKeptWords(provider, "removed")', 'meetNotKeptWords("google", "account")']);
  for (const route of ["app/api/integrations/meetings/route.ts", "app/api/store/host-calendar/route.ts"]) is(`${route} passes it on`, readFileSync(route, "utf8").includes("...(grantKept ? { grantKept } : {})"), true);
  done();
}

main().catch((error) => {
  console.log(error);
  process.exit(1);
});
