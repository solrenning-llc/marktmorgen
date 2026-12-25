/**
 * Who on the team gets a store's weekly email is not written back after the store's erasure began (Codex
 * L-20261121-0144, #5010 row 65). The studio reads the store and its team, then replaces the list; a store erased in
 * between got its team's addresses back, with nothing left to delete them. The list is now replaced only while the
 * store is live, in the same step (lib/stats-report.ts WEEKLY_COPIES_IF_LIVE). Synthetic stores and addresses.
 */
import { NextRequest } from "next/server";
import { POST } from "@/app/api/store/weekly-team/route";
import { POST as ask } from "@/app/api/store/heard-ask/route";
import { openSession, SESSION_COOKIE } from "@/lib/auth";
import { setWeeklyTeam, weeklyTeam } from "@/lib/stats-report";
import { ERASING_KEY, type Store, claimHandle, ensureStoreId, erasingField, storeIdCommand, storeRef } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { UNIT_COST, request } from "./plan-cost-registry";

process.env.NIMBUS_DATA_KEY = "erasure-render-key-32-characters-long";
const OWNER = "weekly-erasure@example.test";
const HANDLE = "weeklyerasure";
const MEMBER = "weekly-member@example.test";
const OLD = `nl:weekly:to:${HANDLE}`;
type Batch = (string | number)[][];
const plain = redis.pipeline;

async function liveStore(): Promise<Store> {
  redis.clear();
  await claimHandle(OWNER, HANDLE, "Weekly erasure", "");
  const store = (await ensureStoreId(OWNER))!;
  redis.run(["SET", `nl:team:${store.sid}`, JSON.stringify({ members: [{ email: MEMBER, role: "admin", joinedAt: "2026-11-01" }], invites: [] })]);
  return store;
}

const copies = (store: Store) => `nl:weekly:copies:${store.sid}`;
const kept = (store: Store) => [copies(store), OLD].flatMap((key) => (redis.run(["SMEMBERS", key]) as string[] | null) ?? []).sort();

/** The store's erasure begins: its mark, and what it kept of the weekly email deleted. */
async function eraseBegins(store: Store): Promise<void> {
  redis.run(["HSET", ERASING_KEY, await erasingField(storeRef(store)), String(Date.now())]);
  redis.run(["DEL", copies(store), OLD]);
}

/** The studio's change, through the route; `during` runs right after the team is read. Its status, answer and commands. */
async function change(store: Store, emails: string[], during?: () => Promise<void>): Promise<{ status: number; body: { ok?: boolean; error?: string; emails?: string[] }; billed: number }> {
  const cookie = `${SESSION_COOKIE}=${await openSession(OWNER)}`;
  const run = redis.run;
  let billed = 0;
  let counting = true;
  redis.run = ((command: Parameters<typeof run>[0]) => {
    if (counting) billed += 1;
    return run.call(redis, command);
  }) as typeof redis.run;
  redis.pipeline = (async (batch: Batch) => {
    const replies = await plain(batch);
    if (during && batch.length === 1 && batch[0][0] === "GET" && batch[0][1] === `nl:team:${store.sid}`) {
      counting = false;
      await during();
      counting = true;
    }
    return replies;
  }) as typeof redis.pipeline;
  try {
    const response = await POST(new NextRequest("https://marktmorgen.com/api/store/weekly-team", {
      method: "POST",
      headers: { host: "marktmorgen.com", origin: "https://marktmorgen.com", "content-type": "application/json", cookie },
      body: JSON.stringify({ emails }),
    }));
    return { status: response.status, body: (await response.json()) as { ok?: boolean; error?: string; emails?: string[] }, billed };
  } finally {
    redis.pipeline = plain;
    redis.run = run;
  }
}

async function main(): Promise<void> {
  part("a live store: the list is replaced, and the one from before it goes");
  let store = await liveStore();
  redis.run(["SADD", OLD, "older@example.test"]);
  is("kept", await setWeeklyTeam(store, [MEMBER]), "kept");
  is("the member chosen, and nobody from before", kept(store), [MEMBER]);
  is("nobody chosen: kept too", await setWeeklyTeam(store, []), "kept");
  is("and nobody is on it", await weeklyTeam(store), []);

  part("a store whose erasure has begun, and one that is gone, get nothing written");
  store = await liveStore();
  await eraseBegins(store);
  is("being erased: gone", await setWeeklyTeam(store, [MEMBER]), "gone");
  is("no address kept", kept(store), []);
  store = await liveStore();
  redis.run(["DEL", storeIdCommand(store.sid)[1]]);
  is("its id gone: gone", await setWeeklyTeam(store, [MEMBER]), "gone");
  is("no address kept either", kept(store), []);
  redis.run(["SET", storeIdCommand(store.sid)[1], "another-ref"]);
  is("its id leading elsewhere (its account moved since): gone", await setWeeklyTeam(store, [MEMBER]), "gone");
  is("and nothing written", kept(store), []);

  part("the studio's change, with the erasure beginning while it reads the team");
  store = await liveStore();
  const late = await change(store, [MEMBER], () => eraseBegins(store));
  is("answered 410, never as saved", [late.status, late.body.ok, late.body.error], [410, false, "gone"]);
  is("no address written back", kept(store), []);

  part("the studio's change on a live store");
  store = await liveStore();
  const fine = await change(store, [MEMBER]);
  is("saved, and read back", [fine.status, fine.body.emails], [200, [MEMBER]]);
  let priced = 0;
  while (request("studio", priced, 50_000) < UNIT_COST.studio) priced += 1;
  is(`its ${fine.billed} commands stay inside the ${priced} one studio request is priced at`, fine.billed > 0 && fine.billed <= priced, true);
  part("the question after paying, switched off while the store is deleted");
  store = await liveStore();
  const off = async (gone: boolean): Promise<[number, unknown]> => {
    redis.pipeline = (async (batch: Batch) => {
      if (gone && batch[0][0] === "SADD" && batch[0][1] === "nl:heard:off") redis.run(["DEL", storeIdCommand(store.sid)[1]]);
      return plain(batch);
    }) as typeof redis.pipeline;
    const response = await ask(new NextRequest("https://marktmorgen.com/api/store/heard-ask", {
      method: "POST",
      headers: { host: "marktmorgen.com", origin: "https://marktmorgen.com", "content-type": "application/json", cookie: `${SESSION_COOKIE}=${await openSession(OWNER)}` },
      body: JSON.stringify({ ask: false }),
    }));
    redis.pipeline = plain;
    return [response.status, redis.run(["SMEMBERS", "nl:heard:off"])];
  };
  is("control: a live store's is kept", await off(false), [200, [store.sid]]);
  is("a store gone meanwhile: not said as saved, and no mark left", await off(true), [500, []]);
  done();
}

void main();
