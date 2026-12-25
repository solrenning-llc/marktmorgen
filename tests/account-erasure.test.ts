/**
 * A person who logs in deletes their own account (#4586; GDPR art. 17). Until 24 December 2026 the privacy policy
 * promised it and nothing did it. It goes last, after their stores and their places on other teams; everything the
 * account keeps goes with it; and a step that was not confirmed is never said as done. Synthetic data, in-memory Redis.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/account/delete/route";
import { ACCOUNT_DELETES_PER_DAY, ACCOUNT_ERASERS, eraseAccount } from "@/lib/account-erasure";
import { accountCopy } from "@/lib/account-copy";
import { FRESH_LOGIN_SECONDS, SESSION_COOKIE, noteSignIn, openSession, sessionEmail } from "@/lib/auth";
import { RESPONSES_KEY } from "@/lib/creator-research-store";
import { hostId } from "@/lib/host-claims";
import { offerPartnership } from "@/lib/partner-invites";
import { PERSON_DATA } from "@/lib/person-data";
import { keepRecoveryAddress } from "@/lib/recovery-address";
import { claimHandle, closeStoreRecord, storeForEmail } from "@/lib/store";
import { putMember, removeMember } from "@/lib/team";
import { openLockedSession } from "@/lib/two-step";
import { seal } from "@/lib/secret-box";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const WHO = "maker@example.test";
const BOSS = "boss@example.test";
const SITE = "https://marktmorgen.com";
const pipe = redis.pipeline.bind(redis);
const sha = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 40);
const one = async (...command: (string | number)[]) => (await pipe([command]))[0];
const mails: { to: string[]; subject: string; text: string }[] = [];
const GOOGLE = () => `nl:meet:conn:hosts:google:h:${hostId(WHO)}`;
/** The keys given back to Google, and whether Google answers that it took one. */
const returned: string[] = [];
let googleAnswers = true;

async function press(session: string | null, options: { sure?: string; origin?: string } = {}) {
  const form = new FormData();
  if (options.sure !== "") form.set("sure", options.sure ?? "yes");
  const response = await POST(new NextRequest(`${SITE}/api/account/delete`, {
    method: "POST",
    headers: { origin: options.origin ?? SITE, host: "marktmorgen.com", ...(session ? { cookie: `${SESSION_COOKIE}=${session}` } : {}) },
    body: form,
  }));
  return { status: response.status, to: (response.headers.get("Location") ?? "").replace(SITE, ""), cookies: response.headers.getSetCookie().map((line) => `${line.split("=")[0]} ${/Max-Age=(\d+)/.exec(line)?.[1]}`) };
}

/** An account with everything one keeps, and two sessions. */
async function account(): Promise<{ session: string; other: string }> {
  redis.clear();
  mails.length = 0;
  returned.length = 0;
  const session = await openSession(WHO, "app");
  const other = await openSession(WHO);
  await noteSignIn(WHO, undefined, "link", "Chrome");
  await keepRecoveryAddress(WHO, "way-back@example.test");
  const offered = await offerPartnership(WHO, { sid: "c".repeat(32), storeName: "Boss Shop", handle: "bossshop", share: { percent: 20, products: ["0123456789abcdef"] }, titles: ["A guide"] });
  if (!offered.ok) throw new Error("no offer");
  await pipe([
    ["SET", `nl:pk:${sha(`nimbus-passkeys:${WHO}`)}`, JSON.stringify([{ id: "cred-1", publicKey: "PUBLIC", counter: 1, transports: [], name: "Laptop", createdAt: "2026-10-01T00:00:00.000Z", lastUsedAt: "", synced: true }])],
    ["SET", `nl:2fa:${sha(`nimbus-2fa:${WHO}`)}`, JSON.stringify({ s: "SEALED-SECRET", since: Date.UTC(2026, 10, 1), codes: ["a".repeat(64), "b".repeat(64)], last: -1, backup: "old-way@example.test" })],
    ["LPUSH", RESPONSES_KEY, JSON.stringify({ id: "answer-1", createdAt: "2026-11-01T00:00:00.000Z", name: "Maker", email: WHO, country: "US", problem: "Too many tools" })],
    ["SET", `nl:hostcal:cfg:${hostId(WHO)}`, JSON.stringify({ email: WHO, source: "ics", read: [], write: "", ics: "SEALED", icsAddedAt: "2026-11-01T00:00:00.000Z" })],
    ["SET", GOOGLE(), JSON.stringify({ provider: "google", account: { id: "google-1", email: "private@example.test", name: "Maker" }, access: "", refresh: seal("google-refresh-key", `meet|hosts|google|h:${hostId(WHO)}|refresh`), scope: "calendar.events", connectedAt: Date.UTC(2026, 10, 2), by: WHO })],
  ]);
  return { session, other };
}
/**
 * What is left in the database, but for what names nobody and runs out by itself: the hourly counts, the mark that a
 * session (closed by then) was opened in the last fifteen minutes, and the company's own count of emails sent.
 */
async function left(): Promise<string[]> {
  const [, keys] = (await one("SCAN", "0", "MATCH", "*", "COUNT", 100_000)) as [string, string[]];
  return keys.filter((key) => !/^nl:(rl|auth:fresh|sender):/.test(key)).sort();
}

async function main(): Promise<void> {
  process.env.RESEND_API_KEY = "re_test_actions_only_a_stand_in";
  process.env.NIMBUS_DATA_KEY = "account-erasure-test-key-32-characters";
  globalThis.fetch = (async (url: string, init?: { body?: string }) => {
    if (new URL(String(url)).hostname === "oauth2.googleapis.com") {
      if (!googleAnswers) return new Response("{}", { status: 503 });
      returned.push(new URLSearchParams(init?.body).get("token") ?? "");
      return new Response("{}", { status: 200 });
    }
    try {
      const mail = JSON.parse(init?.body ?? "") as { to: string | string[]; subject: string; text: string };
      mails.push({ to: [mail.to].flat(), subject: mail.subject, text: mail.text });
    } catch {
      return new Response("{}", { status: 404 });
    }
    return new Response(JSON.stringify({ id: "mail_1" }), { status: 200 });
  }) as typeof fetch;
  const quiet = console.error;

  part("everything the account keeps goes with it");
  const { session, other } = await account();
  const before = await accountCopy(WHO, true);
  is("control: there is something of each kind", [before.login.passkeys.length, before.login.twoStep.on, before.login.recoveryAddress, before.login.browsersRemembered, before.yourCalendarForCalls !== null, before.partnershipsOfferedToYou.length, before.answersToOurCreatorResearch.length], [1, true, "way-back@example.test", 1, true, 1, 1]);
  mails.length = 0;
  const gone = await press(session);
  is("said at the login page, and this browser forgets it", [gone.status, gone.to, gone.cookies], [303, "/signin?status=account-deleted", ["nl_session 0", "nl_device 0", "nl_store 0"]]);
  is("every session is closed", [await sessionEmail(session), await sessionEmail(other)], [null, null]);
  is("nothing of the account is left", await left(), []);
  is("told at the address and at the way back in", mails.map((mail) => [mail.to[0], mail.subject]), [[WHO, "Your Marktmorgen account was deleted"], ["way-back@example.test", "Your Marktmorgen account was deleted"]]);
  is("and our access to their Google account is given back to Google", [before.yourGoogleCalendarConnection?.googleAccount.id, returned, mails.some((mail) => mail.text.includes("Google"))], ["google-1", ["google-refresh-key"], false]);
  const again = await accountCopy(WHO, true);
  is("an account made there later inherits nothing", [again.login.recoveryAddress, again.login.passkeys, again.yourCalendarForCalls, again.partnershipsOfferedToYou], [null, [], null, []]);

  part("their stores and their places on other teams go first");
  const owner = (await account()).session;
  await claimHandle(WHO, "makerhome", "Maker Home", "");
  is("with a store of their own, nothing is deleted", [(await press(owner)).to, await sessionEmail(owner), (await accountCopy(WHO, true)).login.passkeys.length], ["/account/data?status=delete-stores", WHO, 1]);
  await closeStoreRecord((await storeForEmail(WHO))!);
  await claimHandle(BOSS, "bossshop", "Boss Shop", "");
  const boss = (await storeForEmail(BOSS))!;
  await putMember(boss, WHO, "editor");
  is("nor while they help run one", [(await press(owner)).to, await sessionEmail(owner)], ["/account/data?status=delete-teams", WHO]);
  await removeMember(boss, WHO);
  await one("SET", `nl:auth:moving:${sha(`nimbus-auth-moving:${WHO}`)}`, "1");
  is("nor while their login email is being changed", [(await press(owner)).to, await sessionEmail(owner)], ["/account/data?status=delete-moving", WHO]);

  part("only the person, sure of it, just logged in and with their second step");
  const { session: mine } = await account();
  is("nobody logged in is sent to log in", (await press(null)).to, "/signin");
  is("another site cannot ask for it", (await press(mine, { origin: "https://elsewhere.test" })).status, 403);
  is("the box has to be checked", (await press(mine, { sure: "" })).to, "/account/data?status=delete-sure");
  is("a session let in without its second step waits", (await press(await openLockedSession(WHO, Date.now() + 86_400_000))).to, "/account/data?status=delete-locked");
  is("none of that deleted anything", [await sessionEmail(mine), (await accountCopy(WHO, true)).login.passkeys.length], [WHO, 1]);
  is("nor may an emailed link alone, on an account with a passkey or an app", [(await press(await openSession(WHO))).to, (await accountCopy(WHO, true)).login.passkeys.length], ["/account/data?status=delete-step", 1]);
  redis.advance((FRESH_LOGIN_SECONDS + 60) * 1000);
  is("an old login has to be made again", [(await press(mine)).to, (await accountCopy(WHO, true)).login.passkeys.length], ["/account/data?status=delete-login", 1]);

  part("a list that cannot be read, or a step not confirmed, is never said as done, and pressing again finishes it");
  console.error = () => {};
  for (const [what, name, prefix, to] of [
    ["own stores", "SMEMBERS", "nl:account:stores:", "delete-unread"], ["offers", "DEL", "nl:pinv:", "delete-partly"], ["calendar", "DEL", "nl:hostcal:cfg:", "delete-partly"],
    ["Google", "DEL", "nl:meet:conn:hosts:", "delete-partly"], ["whether Google is connected", "EXISTS", "nl:meet:conn:hosts:", "delete-unread"],
    ["recovery address", "DEL", "nl:auth:rec:", "delete-partly"], ["browsers", "DEL", "nl:auth:devices:", "delete-partly"], ["sessions", "SMEMBERS", "nl:auth:sessions:", "delete-partly"],
  ] as const) {
    const { session: unsure } = await account();
    mails.length = 0;
    redis.pipeline = async (commands: (string | number)[][]) => (await pipe(commands)).map((reply, i) => (commands[i][0] === name && String(commands[i][1]).startsWith(prefix) ? "garbled" : reply));
    const refused = await press(unsure);
    redis.pipeline = pipe;
    is(`not confirmed: ${what}`, [refused.to, await sessionEmail(unsure), mails.length], [`/account/data?status=${to}`, WHO, ["Google", "recovery address", "browsers", "sessions"].includes(what) ? 2 : 0]);
    is(`${what}: pressed again, it is done`, [(await press(unsure)).to, await left()], ["/signin?status=account-deleted", []]);
    if (what === "offers" || what === "calendar") is(`${what}: and both addresses are told`, mails.length, 2);
  }
  for (const [what, key, told] of [["passkeys", "nl:pk:", 0], ["two-step login", "nl:2fa:", 2]] as const) {
    const { session: unsure } = await account();
    mails.length = 0;
    // The one script that deletes them never runs.
    redis.pipeline = async (commands: (string | number)[][]) => {
      if (commands.some((c) => c[0] === "EVAL" && String(c[1]).includes("fenced-del") && c.some((word) => String(word).startsWith(key)))) throw new Error("Redis request timed out");
      return pipe(commands);
    };
    const refused = await press(unsure);
    redis.pipeline = pipe;
    is(`not confirmed: ${what}`, [refused.to, await sessionEmail(unsure), mails.length], ["/account/data?status=delete-partly", WHO, told]);
    is(`${what}: pressed again, it is done`, [(await press(unsure)).to, await left()], ["/signin?status=account-deleted", []]);
  }
  // Google did not confirm, and a later step failed: the keys are gone here, so only this try can say it.
  const { session: early } = await account();
  mails.length = 0;
  googleAnswers = false;
  redis.pipeline = async (commands: (string | number)[][]) => {
    if (commands.some((c) => c[0] === "EVAL" && String(c[1]).includes("fenced-del"))) throw new Error("Redis request timed out");
    return pipe(commands);
  };
  is("Google unsure, then a step that failed: both are told where to end it", [(await press(early)).to, mails.map((mail) => mail.text.includes("https://myaccount.google.com/connections"))], ["/account/data?status=delete-partly", [true, true]]);
  redis.pipeline = pipe;
  googleAnswers = true;
  // The sessions did go, and only the answer was lost: this browser is out, so the login page is where it is said.
  const { session: out } = await account();
  mails.length = 0;
  redis.pipeline = async (commands: (string | number)[][]) => (await pipe(commands)).map((reply, i) => (commands[i][0] === "SREM" && String(commands[i][1]).startsWith("nl:auth:sessions:") ? "garbled" : reply));
  const unheard = await press(out);
  redis.pipeline = pipe;
  is("logged out by a deletion that was not confirmed, it is said where they land", [unheard.to, await sessionEmail(out)], ["/signin?status=account-partly", null]);
  is("and at both addresses, with how to finish", mails.map((mail) => [mail.to[0], mail.subject, mail.text.includes(`${SITE}/account/data`), mail.text.includes("Nobody is logged in")]), [WHO, "way-back@example.test"].map((to) => [to, "Your Marktmorgen account was not fully deleted", true, false]));
  const { session: apart } = await account();
  mails.length = 0;
  googleAnswers = false;
  is("Google not confirming keeps no key here, and they are told how to end it there", [(await press(apart)).to, await one("EXISTS", GOOGLE()), mails.map((mail) => mail.text.includes("https://myaccount.google.com/connections"))], ["/signin?status=account-deleted", 0, [true, true]]);
  googleAnswers = true;
  const { session: often } = await account();
  await claimHandle(WHO, "makerhome", "Maker Home", "");
  let last = "";
  for (let i = 0; i <= ACCOUNT_DELETES_PER_DAY; i += 1) last = (await press(often)).to;
  is("asked again and again, it says to wait", last, "/account/data?status=delete-limited");
  console.error = quiet;
  redis.clear();
  is("an address with no account is no error", await eraseAccount("nobody@example.test"), "done");

  part("what is added, or pressed, while it runs");
  const during = async (moment: (commands: (string | number)[][]) => boolean, act: () => Promise<unknown>, session: string) => {
    let met = false;
    redis.pipeline = async (commands: (string | number)[][]) => {
      if (met || !moment(commands)) return pipe(commands);
      met = true;
      const replies = await pipe(commands);
      await act();
      return replies;
    };
    const answer = await press(session);
    redis.pipeline = pipe;
    return [met, answer.to];
  };
  const wayBackGoes = (commands: (string | number)[][]) => commands.some((c) => c[0] === "DEL" && String(c[1]).startsWith("nl:auth:rec:"));
  const { session: tab } = await account();
  is("a way back in added by another tab goes too", [await during(wayBackGoes, async () => {
    await keepRecoveryAddress(WHO, "other-tab@example.test");
    await pipe([["SET", `nl:pk:${sha(`nimbus-passkeys:${WHO}`)}`, JSON.stringify([{ id: "cred-2", publicKey: "PUBLIC", counter: 1, transports: [], name: "Late", createdAt: "2026-10-01T00:00:00.000Z", lastUsedAt: "", synced: true }])]]);
  }, tab), await left()], [[true, "/signin?status=account-deleted"], []]);
  const { session: opens } = await account();
  mails.length = 0;
  console.error = () => {};
  is("a store made by another tab: never said as deleted", [await during(wayBackGoes, () => claimHandle(WHO, "midway", "Midway", ""), opens), mails.map((mail) => mail.subject)], [[true, "/signin?status=account-partly"], ["Your Marktmorgen account was not fully deleted", "Your Marktmorgen account was not fully deleted"]]);
  console.error = quiet;
  const { session: twice } = await account();
  mails.length = 0;
  let second = "";
  is("the button pressed twice: one deletion, told once", [await during(wayBackGoes, async () => { second = (await press(twice)).to; }, twice), second, mails.length], [[true, "/signin?status=account-deleted"], "/account/data?status=delete-busy", 2]);
  const { session: noted } = await account();
  await pipe([["SADD", `nl:pk:drop:${sha(`nimbus-passkey-drop:${WHO}`)}:open`, "cred-0"]]);
  is("the note of an old passkey removal goes as well", [(await press(noted)).to, await left()], ["/signin?status=account-deleted", []]);

  part("no module that keeps something of an account is left out unsaid");
  const withStore = ["lib/store.ts", "lib/team.ts", "lib/creator-invites.ts", "lib/pipeline-access.ts", "lib/phone-alerts.ts", "lib/path.ts", "lib/affiliates.ts", "lib/affiliate-hub.ts", "lib/closed-store-data.ts", "lib/account-exists.ts"];
  const erased = ACCOUNT_ERASERS.map((step) => step.file);
  is("every one is erased here, or goes with a store", PERSON_DATA.filter((line) => line.how === "account").map((line) => line.file).filter((file) => !erased.includes(file) && !withStore.includes(file)), []);
  is("the sessions go last", erased.at(-1), "lib/auth.ts");
  const page = readFileSync("app/account/data/page.tsx", "utf8");
  is("each answer of the route has its words on the page", [...readFileSync("app/api/account/delete/route.ts", "utf8").matchAll(/"?(delete-[a-z]+)/g)].map((match) => match[1]).concat("delete-stores", "delete-teams", "delete-moving").filter((status) => !page.includes(`"${status}": "`)), []);
  is("and the login page says the account was deleted", /"account-deleted": "Your account was deleted\."/.test(readFileSync("app/signin/page.tsx", "utf8")), true);
  is("or that it was not all of it", readFileSync("app/signin/page.tsx", "utf8").includes('"account-partly": {'), true);
}

main().then(done, (error) => {
  console.error(error);
  process.exit(1);
});
