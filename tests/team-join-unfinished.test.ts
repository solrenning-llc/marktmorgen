/**
 * Accepting a team invitation when a write fails, or its answer is lost (#6283). The person was told that nothing was
 * changed while they were on the team, with the invitation used up and, when the write to their own list had not
 * arrived, with no store in their studio.
 *
 * Synthetic: in-memory Redis, Resend and Stripe answered by stand-ins.
 */
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { POST as join } from "@/app/api/auth/join/route";
import { claimHandle, ensureListId, ensureStatsId, ensureStoreId, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { inviteMember, memberStores, readTeam, removeMember } from "@/lib/team";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

process.env.NIMBUS_DATA_KEY ??= "tests-only-not-a-real-deployment-secret";
process.env.RESEND_API_KEY = "re_test_invite_two_step_only_a_stand_in";
const mails: { to: string; text: string }[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const host = new URL(String(input instanceof Request ? input.url : input)).hostname;
  if (host === "api.resend.com") {
    const body = JSON.parse(String(init?.body ?? "{}")) as { to?: string | string[]; text?: string };
    mails.push({ to: Array.isArray(body.to) ? body.to[0] : String(body.to ?? ""), text: String(body.text ?? "") });
    return new Response(JSON.stringify({ id: `email_${mails.length}` }), { status: 200 });
  }
  if (host === "api.stripe.com") return new Response(JSON.stringify({ object: "list", data: [], has_more: false }), { status: 200 });
  return new Response("{}", { status: 404 });
}) as typeof fetch;

type Command = (string | number)[];
const real = redis.pipeline.bind(redis);
const ORIGIN = "https://marktmorgen.com";
const CREATOR = "owner@join.example";
let nextIp = 10;
/** One press of the invitation's button: where it leads. */
const tap = async (token: string) =>
  String((await join(new NextRequest(`${ORIGIN}/api/auth/join`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": `203.0.113.${nextIp++}` },
    body: new URLSearchParams({ token }),
  }))).headers.get("location")).replace(ORIGIN, "").replace(/^.*team=joined.*$/, "joined");

type Fault = "refused" | "lost" | "unread";
/**
 * A write fails the first `times` it is sent: refused, done with its answer lost, or not done and answered with nothing
 * that reads. `reads`: the team does not answer
 * after it either.
 */
function fails(write: (command: Command) => boolean, how: Fault, { times = 1, reads = false } = {}): void {
  let failed = 0;
  redis.pipeline = (async (commands: Command[]) => {
    if (failed && reads && commands.some(([name, key]) => name === "GET" && /^nl:team:[0-9a-f]+$/.test(String(key)))) throw new Error("fetch failed");
    if (failed >= times || !commands.some(write)) return real(commands);
    failed++;
    if (how === "lost") await real(commands);
    if (how === "unread") return commands.map(() => null);
    throw new Error("fetch failed");
  }) as typeof redis.pipeline;
}
const well = () => { redis.pipeline = real; };

async function main(): Promise<void> {
  redis.clear();
  console.error = () => {};
  await claimHandle(CREATOR, "join-shop", "Join Shop", "");
  await ensureStatsId(CREATOR);
  await ensureStoreId(CREATOR);
  await ensureListId(CREATOR);
  await setStripeAccount(CREATOR, "acct_1JoinShopXXXX", true);
  await setSubscription(CREATOR, { customerId: "cus_joinshop", subscriptionId: "sub_joinshop", active: true, tier: "scale", period: paidPeriod() });
  const shop = (await storeForEmail(CREATOR))!;
  const keys: string[] = [];
  redis.pipeline = (async (commands: Command[]) => { for (const [name, key] of commands) if (name === "SET") keys.push(String(key)); return real(commands); }) as typeof redis.pipeline;
  const invite = async (to: string) => {
    const made = await inviteMember(shop, to, "editor", ORIGIN);
    return { ok: made.ok, token: /\/signin\/join\?token=([0-9a-f]{64})/.exec(mails.filter((mail) => mail.to === to).at(-1)?.text ?? "")?.[1] ?? "" };
  };
  /** On the team, in their own studio, and the invitation still on the store's list. */
  const standing = async (who: string) => {
    const team = await readTeam(shop.sid);
    const studio = await memberStores(who);
    return [team.members.some((member) => member.email === who), studio.some((one) => one.store.sid === shop.sid), team.invites.some((one) => one.email === who)];
  };
  const own = (command: Command) => command[0] === "SADD" && command[2] === shop.sid;
  const team = (command: Command) => command[0] === "SET" && command[1] === `nl:team:${shop.sid}`;

  /** An invitation pressed while `write` fails: where it leads, and how they stand after. Then they go. */
  const pressed = async (who: string, write: (command: Command) => boolean, how: Fault, more?: { times?: number; reads?: boolean }) => {
    const { token } = await invite(who);
    fails(write, how, more);
    const to = await tap(token);
    well();
    const after = [to, await standing(who), await tap(token)];
    await removeMember(shop, who);
    return after;
  };
  const joined = ["joined", [true, true, false], "/signin?status=invite-expired"];
  const unsure = "/signin?status=invite-error";

  part("With nothing failing");
  const plain = await invite("plain@join.example");
  is("the invitation is sent, and its keys are the ones failed below (preparation)", [plain.ok, plain.token.length, keys.some((key) => team(["SET", key]))], [true, 64, true]);
  well();
  is("the person joins, and the invitation opens nothing more", [await tap(plain.token), await standing("plain@join.example"), await tap(plain.token)], joined);
  await removeMember(shop, "plain@join.example");

  part("The write to the person's own list");
  is("refused once: they joined, and the store is in their studio", await pressed("own-refused@join.example", own, "refused"), joined);
  is("its answer lost: the same", await pressed("own-lost@join.example", own, "lost"), joined);
  is("not done, and an answer that does not read: the same", await pressed("own-unread@join.example", own, "unread"), joined);
  is("that twice: not said as joined", (await pressed("own-unread-twice@join.example", own, "unread", { times: 2 }))[0], unsure);
  is("refused twice: not said as joined", (await pressed("own-twice@join.example", own, "refused", { times: 2 }))[0], unsure);

  part("The save of the team");
  is("its answer lost: the team is read, and they joined", await pressed("team-lost@join.example", team, "lost"), joined);
  is("refused: nobody is on the team, and it is not said that they joined", (await pressed("team-refused@join.example", team, "refused")).slice(0, 2), [unsure, [false, false, true]]);
  is("not done, and an answer that does not read: the same", (await pressed("team-odd@join.example", team, "unread")).slice(0, 2), [unsure, [false, false, true]]);
  is("its answer lost and the team unread: not said as joined", (await pressed("team-unread@join.example", team, "lost", { reads: true }))[0], unsure);

  part("They joined, and the login that follows fails");
  is("they are told that they joined, and to log in", (await pressed("login@join.example", (command) => command[0] === "SET" && String(command[1]).startsWith("nl:auth:session:"), "refused")).slice(0, 2), ["/signin?status=invite-joined", [true, true, false]]);

  part("The words, which the page shows for each of these");
  const page = readFileSync("app/signin/page.tsx", "utf8");
  const words = (status: string) => new RegExp(`"${status}": \\{\\s*title: "([^"]*)",\\s*body: "([^"]*)"`).exec(page)?.slice(1).join(" ") ?? "";
  is("nothing is said to be unchanged, and the next step is there", [words("invite-error").includes("Nothing was changed"), words("invite-error").includes("Open your studio, or log in below, to see if the store is there"), words("invite-error").includes("ask the store's owner for a new one")], [false, true, true]);
  is("after joining, no account is said to be there already", [words("invite-joined").startsWith("You joined the team"), words("invite-joined").includes("already has an account")], [true, false]);

  done();
}
main().catch((error) => { console.log(error); process.exit(1); });
