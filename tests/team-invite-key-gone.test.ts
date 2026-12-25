/**
 * An invitation nobody used goes with the store, or when it is taken back (#6047). Its link's key, nl:team:invite:…,
 * holds the invited person's address, and stayed until it ran out, up to seven days after the store was deleted.
 * Real team functions on MemoryRedis; the invitation email is kept by a stand-in for the provider.
 */
import { claimHandle, ensureStatsId, ensureStoreId, moveAccount, setSubscription, storeForEmail, storeIdCommand } from "@/lib/store";
import { dropTeam, inviteMember, peekInvite, putMember, readTeam, revokeInvite, spendInvite } from "@/lib/team";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

process.env.NIMBUS_DATA_KEY ??= "tests-only-not-a-real-deployment-secret";
process.env.RESEND_API_KEY = "re_test_invite_two_step_only_a_stand_in";
const mails: { to: string; text: string }[] = [];
let mailWorks = true;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  if (new URL(String(input instanceof Request ? input.url : input)).hostname !== "api.resend.com") return new Response("{}", { status: 404 });
  if (!mailWorks) return new Response(JSON.stringify({ name: "validation_error", message: "refused" }), { status: 422 });
  const body = JSON.parse(String(init?.body ?? "{}")) as { to?: string | string[]; text?: string };
  mails.push({ to: Array.isArray(body.to) ? body.to[0] : String(body.to ?? ""), text: String(body.text ?? "") });
  return new Response(JSON.stringify({ id: `email_${mails.length}` }), { status: 200 });
}) as typeof fetch;
const tokenTo = (to: string) => /\/signin\/join\?token=([0-9a-f]{64})/.exec([...mails].reverse().find((m) => m.to === to)?.text ?? "")?.[1] ?? "";

const OWNER = "owner@invitegone.example";
const NEW_OWNER = "new-owner@invitegone.example";
const ANN = "ann@invitegone.example";
const BEN = "ben@invitegone.example";
const CLEO = "cleo@invitegone.example";
const links = () => redis.keys().filter((key) => /^nl:team:invite:[0-9a-f]{40}$/.test(key));
const shop = async () => (await storeForEmail(OWNER))!;
const invite = async (email: string) => {
  const made = await inviteMember(await shop(), email, "editor", "https://marktmorgen.com");
  if (!made.ok) throw new Error(`not invited: ${made.reason}`);
  return made.invite;
};
async function fresh() {
  redis.clear();
  mailWorks = true;
  await claimHandle(OWNER, "invitegone", "Harbor Kitchen", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_InviteGone1", subscriptionId: "sub_InviteGone1", active: true, tier: "creator", period: paidPeriod() });
}
/** What is kept anywhere that still says this address. */
const naming = (email: string) => links().filter((key) => String(redis.run(["GET", key])).includes(email)).length;

async function main() {
  part("The store goes with two invitations unused and one member");
  await fresh();
  await putMember(await shop(), CLEO, "support");
  await invite(ANN);
  await invite(BEN);
  is("each link's key names the person it went to", [links().length, naming(ANN), naming(BEN)], [2, 1, 1]);
  const sent: (string | number)[][] = [];
  await dropTeam(await shop(), async (commands) => {
    sent.push(...commands);
    return redis.pipeline(commands);
  });
  is("both keys go with the team", links(), []);
  is("one command for each person on the team or invited, and two for the team and its log", sent.map((command) => command[0]), ["SREM", "DEL", "DEL", "DEL", "DEL"]);

  part("An invitation taken back");
  await fresh();
  const ann = await invite(ANN);
  await invite(BEN);
  is("taken back", await revokeInvite(await shop(), ann.id), true);
  is("its key goes at once, and only its own", [naming(ANN), naming(BEN), links().length], [0, 1, 1]);
  is("the other one still works", (await spendInvite(tokenTo(BEN))).ok, true);
  is("an accepted one leaves no key either", links(), []);

  const real = redis.pipeline.bind(redis);
  const writesTeam = (commands: (string | number)[][]) => commands.some((command) => command[0] === "SET" && /^nl:team:[0-9a-f]{32}$/.test(String(command[1])));

  part("Taking one back does not land: said as failed, and it can be pressed again");
  await fresh();
  const late = await invite(ANN);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (writesTeam(commands)) throw new Error("no answer");
    return real(commands);
  }) as typeof redis.pipeline;
  is("it fails", await revokeInvite(await shop(), late.id).then(() => "taken back", () => "failed"), "failed");
  redis.pipeline = real;
  is("pressed again: taken back, with its key", [await revokeInvite(await shop(), late.id), links()], [true, []]);

  part("Inviting somebody whose record's answer is lost");
  await fresh();
  redis.pipeline = (async (commands: (string | number)[][]) => {
    const replies = await real(commands);
    if (writesTeam(commands)) throw new Error("answer lost");
    return replies;
  }) as typeof redis.pipeline;
  is("it fails", await invite(ANN).then(() => "invited", () => "failed"), "failed");
  redis.pipeline = real;
  is("and no key names them", links(), []);
  is("what landed is in the owner's list, to be taken back there", (await readTeam((await shop()).sid)).invites.map((i) => i.email), [ANN]);

  part("The owner's address changes while somebody is being invited");
  await fresh();
  await putMember(await shop(), CLEO, "support");
  const moving = await shop();
  let read = false;
  let written = false;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    const replies = await real(commands);
    written ||= writesTeam(commands);
    if (written && !read && commands[0][0] === "GET" && commands[0][1] === storeIdCommand(moving.sid)[1]) {
      read = true;
      redis.pipeline = real;
      await moveAccount(OWNER, NEW_OWNER);
    }
    return replies;
  }) as typeof redis.pipeline;
  is("the invitation is made", (await inviteMember(moving, ANN, "editor", "https://marktmorgen.com")).ok, true);
  redis.pipeline = real;
  const kept = await readTeam(moving.sid);
  is("and the store keeps its team", [read, (await storeForEmail(NEW_OWNER))?.sid === moving.sid, kept.members.map((m) => m.email), kept.invites.map((i) => i.email)], [true, true, [CLEO], [ANN]]);

  part("The store is deleted while somebody is being invited");
  await fresh();
  const last = await shop();
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (writesTeam(commands)) {
      redis.pipeline = real;
      await dropTeam(last);
      await real([["DEL", storeIdCommand(last.sid)[1]]]);
    }
    return real(commands);
  }) as typeof redis.pipeline;
  const emailed = mails.length;
  is("it fails", await inviteMember(last, ANN, "editor", "https://marktmorgen.com").then(() => "answered", () => "failed"), "failed");
  is("nothing of the person is kept, and nobody is emailed", [links(), redis.run(["GET", `nl:team:${last.sid}`]), mails.length], [[], null, emailed]);

  part("An invitation whose email is refused");
  await fresh();
  mailWorks = false;
  is("not sent", await inviteMember(await shop(), ANN, "editor", "https://marktmorgen.com"), { ok: false, reason: "unsent" });
  is("nothing of the person is kept", links(), []);

  part("An invitation made before this change, which does not say its key");
  await fresh();
  const old = await invite(ANN);
  const key = `nl:team:${(await shop()).sid}`;
  const record = JSON.parse(String(redis.run(["GET", key])));
  is("only the hash is kept, not the token", [record.invites[0].hash === links()[0].slice("nl:team:invite:".length), JSON.stringify(record).includes(tokenTo(ANN))], [true, false]);
  delete record.invites[0].hash;
  redis.run(["SET", key, JSON.stringify(record)]);
  is("it still opens", (await peekInvite(tokenTo(ANN)))?.email, ANN);
  is("and is taken back as before", [await revokeInvite(await shop(), old.id), await peekInvite(tokenTo(ANN))], [true, null]);
  record.invites[0].hash = "*";
  redis.run(["SET", key, JSON.stringify(record)]);
  is("a hash in another shape names no key", "hash" in (await readTeam((await shop()).sid)).invites[0], false);
}

main().then(() => done(), (error) => { console.error(error); process.exit(1); });
