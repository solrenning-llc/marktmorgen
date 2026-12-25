/**
 * A person who logs in downloads a copy of what their own account keeps (#4586; GDPR arts. 15 and 20). Until 24
 * December 2026 the privacy policy promised one and nothing made it. Everything account-wide is in the file, nothing
 * that lets somebody in is, and a part that cannot be read gives no file at all. Synthetic data, in-memory Redis.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/account/copy/route";
import { ACCOUNT_COPIES_PER_DAY, accountCopy } from "@/lib/account-copy";
import { FRESH_LOGIN_SECONDS, SESSION_COOKIE, noteSignIn, openSession, sessionKeyOf } from "@/lib/auth";
import { RESPONSES_KEY } from "@/lib/creator-research-store";
import { hostId } from "@/lib/host-claims";
import { PERSON_DATA } from "@/lib/person-data";
import { claimHandle, createStore, storeForEmail } from "@/lib/store";
import { offerPartnership } from "@/lib/partner-invites";
import { keepRecoveryAddress } from "@/lib/recovery-address";
import { putMember } from "@/lib/team";
import { openLockedSession } from "@/lib/two-step";
import { store as redis } from "./redis-stub";
import nextConfig from "@/next.config";
import { done, is, part } from "./check";

const WHO = "maker@example.test";
const SITE = "https://marktmorgen.com";
const pipe = redis.pipeline.bind(redis);

async function ask(session: string | null, headers: Record<string, string> = {}): Promise<{ status: number; to: string; type: string; body: string }> {
  const response = await POST(new NextRequest(`${SITE}/api/account/copy`, {
    method: "POST",
    headers: { origin: SITE, host: "marktmorgen.com", ...(session ? { cookie: `${SESSION_COOKIE}=${session}` } : {}), ...headers },
  }));
  return { status: response.status, to: (response.headers.get("Location") ?? "").replace(SITE, ""), type: response.headers.get("Content-Disposition") ?? "", body: await response.text() };
}

async function main(): Promise<void> {
  globalThis.fetch = (async () => new Response("{}", { status: 404 })) as typeof fetch;
  const quiet = console.error;

  part("an account that keeps nothing yet has a copy that says so");
  redis.clear();
  const empty = await accountCopy(WHO, true);
  is("nothing is made up", [empty.email, empty.storesYouOwn, empty.storesYouHelpRun, empty.login.passkeys, empty.login.recoveryAddress, empty.yourCalendarForCalls ?? empty.yourGoogleCalendarConnection, empty.partnershipsOfferedToYou, empty.answersToOurCreatorResearch], [WHO, [], [], [], null, null, [], []]);

  part("everything the account keeps is in the file");
  redis.clear();
  const session = await openSession(WHO, "app");
  const gone = await openSession(WHO);
  await noteSignIn(WHO, undefined, "link", "Chrome");
  await claimHandle(WHO, "makerhome", "Maker Home", "");
  const other = await createStore(WHO, "makertwo", "Maker Two", "");
  if (!other.ok) throw new Error("no second store");
  await claimHandle("boss@example.test", "bossshop", "Boss Shop", "");
  const boss = await storeForEmail("boss@example.test");
  await putMember(boss!, WHO, "editor");
  await keepRecoveryAddress(WHO, "way-back@example.test");
  const passkey = { id: "cred-1", publicKey: "PUBLIC-HALF", counter: 4, transports: ["internal"], name: "My laptop", createdAt: "2026-10-01T00:00:00.000Z", lastUsedAt: "2026-12-01T00:00:00.000Z", synced: true };
  const sha = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 40);
  await pipe([
    ["SET", `nl:pk:${sha(`nimbus-passkeys:${WHO}`)}`, JSON.stringify([passkey])],
    ["SET", `nl:2fa:${sha(`nimbus-2fa:${WHO}`)}`, JSON.stringify({ s: "SEALED-SECRET", since: Date.UTC(2026, 10, 1), codes: ["a".repeat(64), "b".repeat(64)], last: -1, backup: "old-way@example.test" })],
    ["LPUSH", RESPONSES_KEY, JSON.stringify({ id: "answer-1", createdAt: "2026-11-01T00:00:00.000Z", name: "Maker", email: WHO, country: "US", problem: "Too many tools" })],
    ["SET", `nl:hostcal:cfg:${hostId(WHO)}`, JSON.stringify({ email: WHO, source: "ics", read: ["family"], write: "work", ics: "SEALED-LINK", icsAddedAt: "2026-11-01T00:00:00.000Z" })],
    ["SET", `nl:hostcal:good:${hostId(WHO)}`, JSON.stringify({ at: 1, source: "ics", busy: [[1_000, 2_000]] })],
    ["SET", `nl:meet:conn:hosts:google:h:${hostId(WHO)}`, JSON.stringify({ provider: "google", account: { id: "google-1", email: "private@example.test", name: "Maker M" }, access: "SEALED-ACCESS", refresh: "SEALED-REFRESH", scope: "calendar.freebusy calendar.events", connectedAt: Date.UTC(2026, 10, 2), by: WHO })],
  ]);
  const offered = await offerPartnership(WHO, { sid: boss!.sid, storeName: "Boss Shop", handle: "bossshop", share: { percent: 20, products: ["0123456789abcdef"] }, titles: ["A guide"] });
  if (!offered.ok) throw new Error(`no offer: ${offered.reason}`);
  const answered = await ask(session);
  is("a file, for nobody else to keep", [answered.status, answered.to, answered.type], [200, "", 'attachment; filename="marktmorgen-account.json"']);
  const file = JSON.parse(answered.body) as Awaited<ReturnType<typeof accountCopy>>;
  is("the address, the way back and where they are logged in", [file.email, file.login.recoveryAddress, file.login.devicesLoggedInNow, file.login.browsersRemembered, file.login.twoStep], [WHO, "way-back@example.test", 2, 1, { on: true, since: "2026-11-01T00:00:00.000Z", recoveryCodesLeft: 2 }]);
  is("their passkey, as the policy lists it", file.login.passkeys, [{ name: "My laptop", addedAt: passkey.createdAt, lastUsedAt: passkey.lastUsedAt, connections: ["internal"], synced: true, publicKey: "PUBLIC-HALF", timesUsed: 4 }]);
  is("the stores they own and the one they help run", [file.storesYouOwn.map((s) => s.address), file.storesYouHelpRun], [[`${SITE}/@makerhome`, `${SITE}/@makertwo`], [{ name: "Boss Shop", address: `${SITE}/@bossshop`, role: "Editor" }]]);
  is("their calendar, with its times", file.yourCalendarForCalls, { source: "ics", calendarsRead: ["family"], calendarWrittenTo: "work", privateLinkAddedAt: "2026-11-01T00:00:00.000Z", busyTimesLastRead: [{ from: "1970-01-01T00:00:01.000Z", to: "1970-01-01T00:00:02.000Z" }] });
  is("the Google account they connected for it", file.yourGoogleCalendarConnection, { googleAccount: { id: "google-1", email: "private@example.test", name: "Maker M" }, connectedAt: "2026-11-02T00:00:00.000Z", allows: ["calendar.freebusy", "calendar.events"], stoppedWorking: null });
  is("what was offered to them", file.partnershipsOfferedToYou.map((o) => [o.store, o.products]), [["Boss Shop", ["A guide"]]]);
  is("what they told our research", file.answersToOurCreatorResearch.map((answer) => [answer.name, answer.problem]), [["Maker", "Too many tools"]]);
  is("nothing that lets somebody in: no session, no app secret, no recovery code, no private link", [session, "SEALED-SECRET", "a".repeat(64), "SEALED-LINK", "SEALED-ACCESS", "SEALED-REFRESH"].filter((secret) => answered.body.includes(secret)), []);
  is("and the file says what it leaves out, and where that is", file.notInThisFile.length >= 4, true);
  // Run out by itself: Redis drops the session, and its name stays in the account's set.
  await pipe([["DEL", await sessionKeyOf(gone)]]);
  is("a session that ran out is not counted as open", (await accountCopy(WHO, true)).login.devicesLoggedInNow, 1);

  // Whoever reads only the inbox, or has an old session, must not learn which second inbox lets the person in.
  const linkOnly = await openSession(WHO);
  const read = async (id: string) => {
    const copy = JSON.parse((await ask(id)).body) as Awaited<ReturnType<typeof accountCopy>>;
    return [copy.login.recoveryAddress, copy.notInThisFile.some((line) => line.startsWith("Your whole recovery address"))];
  };
  is("the way back in is hidden from an emailed link alone, and the file says so", await read(linkOnly), ["w•••@e•••.test", true]);
  is("and whole for a login with the second step", await read(session), ["way-back@example.test", false]);
  redis.advance((FRESH_LOGIN_SECONDS + 60) * 1000);
  await keepRecoveryAddress("boss@example.test", "boss-back@example.test");
  redis.advance(-(FRESH_LOGIN_SECONDS + 60) * 1000);
  is("nor hidden from an emailed link just used, on an account with no second step", await read(await openSession("boss@example.test")), ["boss-back@example.test", false]);
  redis.advance((FRESH_LOGIN_SECONDS + 60) * 1000);
  is("but not for an old one", await read(session), ["w•••@e•••.test", true]);
  redis.advance(-(FRESH_LOGIN_SECONDS + 60) * 1000);
  const goes = Date.UTC(2027, 0, 5);
  await pipe([["SET", `nl:pk:drop:${sha(`nimbus-passkey-drop:${WHO}`)}`, JSON.stringify({ ids: ["cred-1"], atOf: { "cred-1": goes }, told: 1, untold: [] })]]);
  is("a passkey set to be removed says when", (await accountCopy(WHO, true)).login.passkeys.map((key) => key.goesOn), [new Date(goes).toISOString()]);
  await pipe([["DEL", `nl:pk:drop:${sha(`nimbus-passkey-drop:${WHO}`)}`]]);

  const googleKey = `nl:meet:conn:hosts:google:h:${hostId(WHO)}`;
  const [connected] = (await pipe([["GET", googleKey]])) as string[];
  await pipe([["SET", googleKey, JSON.stringify({ ...JSON.parse(connected), broken: "Google refused the renewal" })]]);
  is("a Google connection that stopped says why", (await accountCopy(WHO, true)).yourGoogleCalendarConnection?.stoppedWorking, "Google refused the renewal");
  await pipe([["SET", googleKey, "{cut"]]);
  is("one kept damaged gives no file, never one that says none", await accountCopy(WHO, true).then(() => "a file", () => "no file"), "no file");
  await pipe([["SET", googleKey, connected]]);
  redis.pipeline = async (commands: (string | number)[][]) => (commands.length === 1 && commands[0][1] === googleKey ? [] : pipe(commands));
  is("nor does one that got no answer", await accountCopy(WHO, true).then(() => "a file", () => "no file"), "no file");
  redis.pipeline = pipe;

  part("only the person logged in, with their second step, gets it");
  is("nobody logged in is sent to log in", [(await ask(null)).status, (await ask(null)).to], [303, "/signin"]);
  is("another site cannot ask for it", (await ask(session, { origin: "https://elsewhere.test" })).status, 403);
  is("a session let in without its second step waits", (await ask(await openLockedSession(WHO, Date.now() + 86_400_000))).to, "/account/data?status=locked");
  is("somebody else gets their own", (JSON.parse((await ask(await openSession("boss@example.test"))).body) as { email: string }).email, "boss@example.test");

  part("a part that cannot be read gives no file, never one that says none");
  const forgetAsks = async () => pipe([["DEL", ...(await pipe([["SCAN", "0", "MATCH", "nl:rl:*", "COUNT", 10_000]]) as [[string, string[]]])[0][1]]]);
  await forgetAsks();
  console.error = () => {};
  for (const [what, prefix] of [["passkeys", "nl:pk:"], ["recovery address", "nl:auth:rec:"], ["own stores", "nl:account:stores:"], ["calendar", "nl:hostcal:cfg:"], ["Google connection", "nl:meet:conn:hosts:"], ["offers", "nl:pinv:"], ["open sessions", "nl:auth:sessions:"], ["remembered browsers", "nl:auth:devices:"], ["research answers", "nl:creators:"]] as const) {
    redis.pipeline = async (commands: (string | number)[][]) => {
      const replies = await pipe(commands);
      return replies.map((reply, i) => (commands[i].slice(1).some((word) => String(word).startsWith(prefix)) ? "garbled" : reply));
    };
    const refused = await ask(session);
    redis.pipeline = pipe;
    is(`unread: ${what}`, [refused.status, refused.to], [303, "/account/data?status=unread"]);
  }
  await forgetAsks();
  redis.pipeline = async (commands: (string | number)[][]) => (await pipe(commands)).map((reply, i) => (commands[i][0] === "EXISTS" && String(commands[i][1]).startsWith("nl:auth:session:") ? 2 : reply));
  const uncounted = await ask(session);
  redis.pipeline = pipe;
  is("unread: whether a session is still open", [uncounted.status, uncounted.to], [303, "/account/data?status=unread"]);
  await forgetAsks();
  let last = "";
  for (let i = 0; i <= ACCOUNT_COPIES_PER_DAY; i += 1) last = (await ask(session)).to;
  is("asked again and again, it says to wait", last, "/account/data?status=limited");
  console.error = quiet;

  part("no module that keeps something of an account is left out unsaid");
  // The file that reads or names each module marked "account" (lib/person-data.ts): a new one fails here until the copy has it, or says where it is.
  const copied = ["lib/auth.ts", "lib/passkeys.ts", "lib/two-step.ts", "lib/recovery-address.ts", "lib/partner-invites.ts", "lib/meet-connect.ts", "lib/team.ts", "lib/store.ts", "app/api/creators/route.ts"];
  const elsewhere = {
    "lib/affiliates.ts": "an affiliate's account in a store's program, with its own page",
    "lib/affiliate-hub.ts": "the same affiliate's sign-in",
    "lib/creator-invites.ts": "kept by store, which its own studio shows",
    "lib/pipeline-access.ts": "kept by store, under its team",
    "lib/closed-store-data.ts": "reads the stores an account owns, keeps nothing",
    "lib/account-exists.ts": "reads the stores an account owns, keeps nothing",
    "lib/phone-alerts.ts": "kept by store, in its studio",
    "lib/path.ts": "kept by store, with its own download",
  };
  is("every one is copied, or known to be elsewhere", PERSON_DATA.filter((line) => line.how === "account").map((line) => line.file).filter((name) => !copied.includes(name) && !(name in elsewhere)), []);
  const page = readFileSync("app/account/data/page.tsx", "utf8");
  const sources = ((await nextConfig.redirects?.()) as { source: string }[]).map((rule) => rule.source);
  is("no old address sends the page elsewhere (/account itself goes to the studio)", [sources.includes("/account"), sources.includes("/account/data")], [true, false]);
  is("the page posts to the route, and both the studio and the policy lead to it", [page.includes('action="/api/account/copy" method="post"'), readFileSync("app/studio/page.tsx", "utf8").includes('href="/account/data"'), readFileSync("app/privacy/page.tsx", "utf8").includes('href="/account/data"')], [true, true, true]);
}

main().then(done, (error) => {
  console.error(error);
  process.exit(1);
});
