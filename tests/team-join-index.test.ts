/**
 * Joining a team writes two things: the team's record, and the person's own index of the stores they work in, which is
 * how the studio finds a store for them. The record was written first and the index after it, with the link already
 * spent: when that last write failed, the person was on the team and could never find it, the link said it had expired
 * and the owner could not invite them again (#4150, #4265). The two now go in one request, the index first, and the
 * link is spent last. The real routes and functions run on a Redis stand-in; every address is synthetic.
 */
import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { POST as join } from "@/app/api/auth/join/route";
import JoinPage from "@/app/signin/join/page";
import { hasAccount } from "@/lib/account-exists";
import { claimHandle, ensureListId, ensureStatsId, ensureStoreId, setStripeAccount, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { moveMemberships, inviteMember, memberStores, putMember, readTeam, revokeInvite, spendInvite } from "@/lib/team";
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
    return Response.json({ id: `email_${mails.length}` });
  }
  if (host === "api.stripe.com") return Response.json({ object: "list", data: [], has_more: false });
  throw new Error(`unexpected synthetic request to ${host}`);
}) as typeof fetch;

const OWNER = "owner@joinindex.example";
const HELPER = "helper@joinindex.example";
type Command = (string | number)[];
const real = redis.pipeline.bind(redis);
const isIndex = (c: Command) => c[0] === "SADD" && String(c[1]).startsWith("nl:team:of:");
const isTeam = (c: Command) => c[0] === "SET" && /^nl:team:[0-9a-f]{32}$/.test(String(c[1]));

/** One request to the database goes wrong, the first that `picks`; `how` says what it did and answered. */
function once(picks: (c: Command) => boolean, how: (commands: Command[]) => Promise<unknown[]>): { hit: () => boolean } {
  let hit = false;
  redis.pipeline = (async (commands: Command[]) => {
    if (hit || !commands.some(picks)) return real(commands);
    hit = true;
    return how(commands);
  }) as typeof redis.pipeline;
  return { hit: () => hit };
}
const calm = () => {
  redis.pipeline = real;
};

async function shop(): Promise<{ store: Store; token: string }> {
  calm();
  redis.clear();
  await claimHandle(OWNER, "join-index", "Join Index", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await ensureListId(OWNER);
  await setStripeAccount(OWNER, "acct_1JoinIndexXXXX", true);
  await setSubscription(OWNER, { customerId: "cus_joinindex", subscriptionId: "sub_joinindex", active: true, tier: "creator", period: paidPeriod() });
  const store = (await storeForEmail(OWNER))!;
  const invited = await inviteMember(store, HELPER, "editor", "https://marktmorgen.com");
  if (!invited.ok) throw new Error(`not invited: ${invited.reason}`);
  const token = /\/signin\/join\?token=([0-9a-f]{64})/.exec([...mails].reverse().find((m) => m.to === HELPER)?.text ?? "")?.[1] ?? "";
  return { store, token };
}

/** The link tapped: where the person is sent. */
async function tap(token: string): Promise<string> {
  const form = new FormData();
  form.set("token", token);
  const quiet = console.error;
  console.error = () => {};
  try {
    const response = await join(new NextRequest("https://marktmorgen.com/api/auth/join", { method: "POST", headers: { host: "marktmorgen.com", origin: "https://marktmorgen.com" }, body: form }));
    return new URL(String(response.headers.get("location")), "https://marktmorgen.com").search;
  } finally {
    console.error = quiet;
  }
}
/** [on the team's record, on their own index, an account they can sign in to]. */
const standing = async (store: Store) => [(await readTeam(store.sid)).members.map((m) => m.email), (await memberStores(HELPER)).map((s) => s.store.sid === store.sid), await hasAccount(HELPER)];
const ON = [[HELPER], [true], true];
const OFF = [[], [], false];

async function main(): Promise<void> {
  part("(control) A link that works");
  let { store, token } = await shop();
  const first = await tap(token);
  is("the person joins, and finds the store", [first.includes("invite-"), await standing(store)], [false, ON]);
  is("the link is gone, and opens nothing twice", [redis.keys().filter((key) => key.startsWith("nl:team:invite:")).length, await tap(token), await standing(store)], [0, "?status=invite-expired", ON]);

  const failures: [string, (c: Command) => boolean, (commands: Command[]) => Promise<unknown[]>][] = [
    ["the index write fails before anything is written", isIndex, async () => { throw new Error("down"); }],
    ["the index is written, and the team's record is not", isTeam, async (commands) => { await real(commands.filter(isIndex)); throw new Error("down"); }],
    ["the team's record answers that it was not kept", isTeam, async (commands) => { const kept = await real(commands.filter((c) => !isTeam(c))); return [...kept, null]; }],
  ];
  for (const [what, picks, how] of failures) {
    part(`Trouble: ${what}`);
    ({ store, token } = await shop());
    const failed = once(picks, how);
    is("told that it did not work; not on the team, not half on it", [await tap(token), failed.hit(), await standing(store)], ["?status=invite-error", true, OFF]);
    calm();
    is("the same link, tapped again: they join and find the store", [(await tap(token)).includes("invite-"), await standing(store)], [false, ON]);
  }

  part("Trouble: everything is written, and the answer is lost");
  for (const [what, how] of [
    ["no answer at all", async (commands: Command[]) => { await real(commands); throw new Error("timeout"); }],
    ["an index answer of another kind", async (commands: Command[]) => [...(await real(commands)).slice(0, -1), "yes"]],
  ] as const) {
    ({ store, token } = await shop());
    const lost = once(isTeam, how);
    const answer = await tap(token);
    is(`${what}: the record is read, and they are in`, [answer.includes("invite-"), lost.hit(), await standing(store)], [false, true, ON]);
  }

  part("Trouble: more than one thing goes wrong");
  ({ store, token } = await shop());
  let cut = false;
  redis.pipeline = (async (commands: Command[]) => {
    if (!commands.some((c) => isIndex(c) || isTeam(c))) return real(commands);
    if (!cut) await real(commands.slice(0, 1));
    cut = true;
    throw new Error("down");
  }) as typeof redis.pipeline;
  is("the request cut after its first step, and nothing written after it: not on the team", [await tap(token), await standing(store)], ["?status=invite-error", OFF]);
  calm();
  is("the same link, tapped again: in", [(await tap(token)).includes("invite-"), await standing(store)], [false, ON]);
  ({ store, token } = await shop());
  redis.pipeline = (async (commands: Command[]) => (await real(commands)).map((reply, n) => (isIndex(commands[n]) ? "yes" : reply))) as typeof redis.pipeline;
  is("the index never answers with a count: not said to be in", await tap(token), "?status=invite-error");
  ({ store, token } = await shop());
  await putMember(store, HELPER, "editor");
  once(isTeam, async () => { throw new Error("down"); });
  is("already on the team, and the invitation not taken off the list: not said to be spent", await tap(token), "?status=invite-error");
  ({ store, token } = await shop());
  once(isTeam, async (commands) => { await real([["SET", String(commands.find(isTeam)![1]), JSON.stringify({ members: [], invites: [] })]]); throw new Error("down"); });
  is("the invitation gone from the list, and the person not on the team: not said to be in", [await tap(token), await standing(store)], ["?status=invite-error", OFF]);
  calm();

  part("Trouble: the link itself could not be deleted, or read");
  ({ store, token } = await shop());
  const isLink = (op: string) => (c: Command) => c[0] === op && String(c[1]).startsWith("nl:team:invite:");
  const left = once(isLink("DEL"), async () => { throw new Error("down"); });
  const in_ = await tap(token);
  is("left behind: they are in", [in_.includes("invite-"), left.hit(), await standing(store)], [false, true, ON]);
  calm();
  is("and it opens nothing more, and says they are on the team", [await tap(token), (await readTeam(store.sid)).members.length], ["?status=invite-joined", 1]);
  is("so does the page the link opens", await JoinPage({ searchParams: Promise.resolve({ token }) }).then(() => "a page", (error: { digest?: string }) => String(error.digest).split(";")[2]), "/signin?status=invite-joined");
  is("two taps read before either is spent: the second says so too", await spendInvite(token).then((r) => !r.ok && r.reason), "joined");
  ({ store, token } = await shop());
  let reads = 0;
  redis.pipeline = (async (commands: Command[]) => (commands.some(isLink("GET")) && (reads += 1) === 2 ? [7] : real(commands))) as typeof redis.pipeline;
  is("read in another shape as it is spent: not known, never expired", [await tap(token), await standing(store)], ["?status=invite-error", OFF]);
  calm();
  is("and still good", [(await tap(token)).includes("invite-"), await standing(store)], [false, ON]);

  part("A link the owner took back while it was left behind");
  ({ store, token } = await shop());
  await revokeInvite(store, (await readTeam(store.sid)).invites[0].id);
  is("it opens nothing", [await tap(token), await standing(store)], ["?status=invite-expired", OFF]);

  part("Their stores read at the very moment they join");
  ({ store, token } = await shop());
  // An entry whose team does not name them yet, as a join cut short leaves it.
  await real([["SADD", `nl:team:of:${createHash("sha256").update(`nimbus-team-of:${HELPER}`).digest("hex").slice(0, 40)}`, store.sid]]);
  const during = once((c) => c[0] === "GET" && /^nl:team:[0-9a-f]{32}$/.test(String(c[1])), async (commands) => { const read = await real(commands); await spendInvite(token); return read; });
  is("between the read of the team and what that read takes out: it does not say so yet", [(await memberStores(HELPER)).length, during.hit()], [0, true]);
  calm();
  is("and the next one finds the store", await standing(store), ON);
  ({ store, token } = await shop());
  let between = false;
  redis.pipeline = (async (commands: Command[]) => {
    if (between || !commands.some(isTeam)) return real(commands);
    between = true;
    const at = commands.findIndex(isTeam);
    const early = await real(commands.slice(0, at));
    await memberStores(HELPER);
    return [...early, ...(await real(commands.slice(at)))];
  }) as typeof redis.pipeline;
  is("between the entry and the team's record: in, and found", [(await tap(token)).includes("invite-"), between, await standing(store)], [false, true, ON]);
  calm();
  ({ store } = await shop());
  await putMember(store, HELPER, "editor");
  await real([["SET", `nl:team:${store.sid}`, JSON.stringify({ members: [], invites: [] })]]);
  const stuck = once((c) => c[0] === "EVAL" && String(c[1]).includes("team-index-off-team"), async () => { throw new Error("down"); });
  is("what could not be taken out never stops the read", [await memberStores(HELPER), stuck.hit()], [[], true]);
  calm();
  is("an entry of a team they are not on goes", [await memberStores(HELPER), redis.keys().filter((key) => key.startsWith("nl:team:of:")).length], [[], 0]);

  part("Of the index's two writes, the one after the team's record has to be confirmed");
  for (const [which, at, told] of [["the first, confirmed by the second,", 0, "in"], ["the second", 2, "UnknownReplyError"]] as const) {
    ({ store } = await shop());
    once(isTeam, async (commands) => (await real(commands)).map((reply, i) => (i === at ? "yes" : reply)));
    is(`${which} answered as another kind`, await putMember(store, HELPER, "editor").then(() => "in", (error: Error) => error.name), told);
    calm();
  }

  part("The two other ways onto a team");
  ({ store } = await shop());
  once(isIndex, async () => { throw new Error("down"); });
  is("put on without an invitation, the index failing: not on the team", [await putMember(store, HELPER, "editor").catch(() => "failed"), await standing(store)], ["failed", OFF]);
  calm();
  is("asked again: on it, and found", [await putMember(store, HELPER, "editor"), await standing(store)], [true, ON]);
  const NEW = "newaddress@joinindex.example";
  once((c) => isIndex(c), async () => { throw new Error("down"); });
  is("moving to a new address, the index failing: the place stays whole on the old one", [await moveMemberships(HELPER, NEW).then(() => "moved", () => "failed"), await standing(store), (await memberStores(NEW)).length], ["failed", ON, 0]);
  calm();
  is("moved again: the new address has the place and finds it", [await moveMemberships(HELPER, NEW), (await readTeam(store.sid)).members.map((m) => m.email), (await memberStores(NEW)).length, (await memberStores(HELPER)).length], [[], [NEW], 1, 0]);
  done();
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
