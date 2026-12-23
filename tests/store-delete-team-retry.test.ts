/**
 * An extra store deleted from the studio (app/api/store/stores) forgets its team: its people's addresses, the
 * invitations and the log of who did what (lib/team.ts dropTeam). When that failed, the owner was told "partly", and
 * nothing tried again: the store was gone, so nothing could find them (#4665). Now the store goes in the line the
 * daily job tries (lib/store-forget-retry.ts), and leaves it only once Redis answered each delete with its own count.
 * Synthetic only, through the real POST route.
 */
import { NextRequest } from "next/server";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { claimHandle, createStore, ensureStatsId, storeForId } from "@/lib/store";
import { MAX_TEAM, TEAM_FORGET_COMMANDS, dropTeam, logTeam, memberStores, putMember } from "@/lib/team";
import { retryStoreForgets } from "@/lib/store-forget-retry";
import { POST as storesRoute } from "@/app/api/store/stores/route";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

type Command = (string | number)[];
const real = redis.pipeline.bind(redis);
const OWNER = "team-owner@example.com";
const mate = (n: number) => `mate-${n}@example.com`;

async function extraWithTeam(handle: string, owner = OWNER) {
  const made = await createStore(owner, handle, `${handle} store`, "");
  if (!made.ok) throw new Error(`no extra store: ${JSON.stringify(made)}`);
  const store = (await storeForId(made.store.sid))!;
  for (let n = 0; n < MAX_TEAM; n += 1) await putMember(store, mate(n), "support");
  await logTeam(store.sid, { who: OWNER, role: "owner", what: "Synthetic entry" });
  return store;
}

async function deleteFromStudio(handle: string, sid: string): Promise<string> {
  const cookie = `${SESSION_COOKIE}=${await openSession(OWNER)}`;
  const form = new FormData();
  form.set("action", "delete");
  form.set("confirm", handle);
  const response = await storesRoute(new NextRequest("https://marktmorgen.com/api/store/stores", { method: "POST", headers: { origin: "https://marktmorgen.com", host: "marktmorgen.com", cookie, "x-nimbus-store": sid }, body: form }));
  return new URL(response.headers.get("Location") ?? "", "https://marktmorgen.com").searchParams.get("stores") ?? "";
}

const kept = (sid: string) => [`nl:team:${sid}`, `nl:team:log:${sid}`].map((key) => redis.run(["EXISTS", key]));
const line = () => redis.run(["HLEN", "nl:forget:q"]);
/** The team's own delete, and no other command. */
const isTeamDelete = (sid: string) => (commands: Command[]) => commands.some(([name, key]) => name === "DEL" && key === `nl:team:${sid}`);

async function main(): Promise<void> {
  redis.clear();
  // What the code logs of a failure it handles is not this test's output; its own errors are thrown.
  console.error = () => {};
  await claimHandle(OWNER, "firstone", "First store", "");
  await ensureStatsId(OWNER);

  part("The team is forgotten with the store (control)");
  {
    const store = await extraWithTeam("plainextra");
    let sent = 0;
    const counting = { on: false };
    redis.pipeline = async (commands: Command[]) => {
      if (counting.on) sent += commands.length;
      return real(commands);
    };
    is("its team and its log are there before", kept(store.sid), [1, 1]);
    is("said deleted", await deleteFromStudio("plainextra", store.sid), "deleted");
    is("nothing of its team is kept, and nothing waits in line", [kept(store.sid), line()], [[0, 0], 0]);
    const again = await extraWithTeam("countextra");
    counting.on = true;
    await dropTeam(again);
    redis.pipeline = real;
    is("a full team goes within TEAM_FORGET_COMMANDS", sent, TEAM_FORGET_COMMANDS);
  }

  part("The team's delete fails: the store goes in line, and the daily try finishes it");
  {
    const store = await extraWithTeam("failextra");
    const mine = isTeamDelete(store.sid);
    redis.pipeline = async (commands: Command[]) => {
      if (mine(commands)) throw new Error("synthetic Redis failure");
      return real(commands);
    };
    is("said partly deleted", await deleteFromStudio("failextra", store.sid), "partly");
    is("its team is still there, and the store waits in line", [kept(store.sid), line()], [[1, 1], 1]);
    is("a daily try that fails again keeps it in line", [await retryStoreForgets(Date.now() + 30_000).then((r) => [r.done, r.failed]), line()], [[0, 1], 1]);
    redis.pipeline = real;
    is("the next one finishes it", [await retryStoreForgets(Date.now() + 30_000).then((r) => [r.done, r.failed]), line()], [[1, 0], 0]);
    is("nothing of its team is kept", [kept(store.sid), (await memberStores(mate(0))).length], [[0, 0], 0]);
  }

  part("A delete's answer that is not its own count is not taken for done");
  for (const [what, spoil] of [
    ["none at all", () => []],
    ["one short", (r: unknown[]) => r.slice(1)],
    ["one too many", (r: unknown[]) => [...r, 1]],
    ["text", (r: unknown[]) => r.map(String)],
    ["more than the keys sent", (r: unknown[]) => r.map(() => 2)],
    ["below zero", (r: unknown[]) => r.map(() => -1)],
  ] as [string, (r: unknown[]) => unknown[]][]) {
    // An owner of its own each time: an owner may have only so many stores.
    const word = what.replace(/\W/g, "");
    await claimHandle(`${word}@example.com`, `own${word}`.slice(0, 20), "First store", "");
    const store = await extraWithTeam(`odd${word}`.slice(0, 20), `${word}@example.com`);
    const mine = isTeamDelete(store.sid);
    redis.pipeline = async (commands: Command[]) => (mine(commands) ? spoil(await real(commands)) : real(commands));
    const outcome = await dropTeam(store).then(() => "done", (error: Error) => error.name);
    redis.pipeline = real;
    is(what, outcome, "UnknownReplyError");
  }
  {
    const store = await extraWithTeam("ownapply");
    const handed: Command[] = [];
    await dropTeam(store, async (commands) => void handed.push(...commands));
    is("a caller with its own way to send them (the closing walk's, under its lock) is handed every delete, and none is sent beside it", [handed.length, kept(store.sid)], [MAX_TEAM + 2, [1, 1]]);
  }
  done();
}

main().catch((error) => {
  console.log(error);
  process.exit(1);
});
