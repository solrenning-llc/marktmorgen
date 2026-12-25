/**
 * #4751 (Codex): deleting a store from the studio deletes its phone alerts, with the push address of every device of
 * its owner and team. The deletion's answer was not read, and a failure was only a log line, so nothing deleted them
 * later. It is now done only on the count of the two records, and otherwise the store goes in the line the daily job
 * tries again (lib/store-forget-retry.ts), which deletes them. Synthetic only, through the real POST route.
 */
import { NextRequest } from "next/server";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { claimHandle, createStore, ensureStatsId, storeForId } from "@/lib/store";
import { forgetStorePhones } from "@/lib/phone-alerts";
import { retryStoreForgets } from "@/lib/store-forget-retry";
import { POST as storesRoute } from "@/app/api/store/stores/route";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

type Commands = (string | number)[][];
const real = redis.pipeline.bind(redis);
const records = (statsId: string) => [`nl:phone:cfg:${statsId}`, `nl:phone:st:${statsId}`];
const seed = async (statsId: string) => {
  const [cfg, st] = records(statsId);
  await real([["SET", cfg, JSON.stringify({ devices: [] })], ["HSET", st, "synthetic", "{}"]]);
};
const left = (statsId: string) => records(statsId).filter((key) => redis.run(["EXISTS", key]) === 1).length;
/** The deletion of these records answered by `reply`, with nothing deleted, as many times as `times`. */
const answer = (statsId: string, reply: unknown, times = 99) => {
  let asked = 0;
  redis.pipeline = (async (commands: Commands) => {
    const mine = commands.length === 1 && commands[0][0] === "DEL" && commands[0][1] === records(statsId)[0];
    if (!mine || asked >= times) return real(commands);
    asked += 1;
    return reply;
  }) as typeof redis.pipeline;
};

async function main(): Promise<void> {
  redis.clear();
  console.error = () => {};

  part("Done only on the count of the two records");
  const outcome = (apply?: Parameters<typeof forgetStorePhones>[1]) => forgetStorePhones("synthetic-stats", apply).then(() => "done", (e: Error) => e.name);
  for (const [label, reply] of [["no reply", []], ["not a list", null], ["three of two", [3]], ["text", ["2"]], ["one reply too many", [2, 0]], ["below zero", [-1]]] as const) {
    await seed("synthetic-stats");
    answer("synthetic-stats", reply);
    is(`${label}: not done`, [await outcome(), left("synthetic-stats")], ["UnknownReplyError", 2]);
    redis.pipeline = real;
  }
  is("(control) both records deleted", [await outcome(), left("synthetic-stats")], ["done", 0]);
  is("(control) nothing there to delete", await outcome(), "done");
  const sent: Commands = [];
  is("the closing walk's own fenced delete is what is sent, and its word is taken", [await outcome(async (commands) => { sent.push(...commands); return []; }), sent], ["done", [["DEL", ...records("synthetic-stats")]]]);

  part("Deleted from the studio");
  const OWNER = "phones-owner@example.com";
  const remove = async (handle: string) => {
    const made = await createStore(OWNER, handle, `${handle} store`, "");
    if (!made.ok) throw new Error(`no extra store: ${JSON.stringify(made)}`);
    const statsId = (await storeForId(made.store.sid))!.statsId as string;
    await seed(statsId);
    return { sid: made.store.sid, statsId, press: async () => {
      const cookie = `${SESSION_COOKIE}=${await openSession(OWNER)}`;
      const form = new FormData();
      form.set("action", "delete");
      form.set("confirm", handle);
      const response = await storesRoute(new NextRequest("https://marktmorgen.com/api/store/stores", { method: "POST", headers: { origin: "https://marktmorgen.com", host: "marktmorgen.com", cookie, "x-nimbus-store": made.store.sid }, body: form }));
      return [response.status, response.headers.get("Location")?.includes("stores=deleted")];
    } };
  };
  await claimHandle(OWNER, "phonesfirst", "Phones store", "");
  await ensureStatsId(OWNER);
  const plain = await remove("phonesplain");
  is("the store is deleted", await plain.press(), [303, true]);
  is("its phone alerts are gone, and nothing is in the line", [left(plain.statsId), redis.run(["HLEN", "nl:forget:q"])], [0, 0]);

  const lost = await remove("phoneslost");
  answer(lost.statsId, []);
  is("the store is still deleted for its owner", await lost.press(), [303, true]);
  is("not confirmed: put in the line, never counted as done", [left(lost.statsId), redis.run(["HKEYS", "nl:forget:q"])], [2, [`${lost.statsId}|${lost.sid}`]]);
  const again = await retryStoreForgets(Date.now() + 30_000);
  is("a daily try not confirmed either has failed, and the store stays in line", [again.done, again.failed, redis.run(["HLEN", "nl:forget:q"])], [0, 1, 1]);
  redis.pipeline = real;

  // The three before it: a forgetting that fails must not keep the phones waiting for the daily job.
  const beside = await remove("phonesbeside");
  let refused = 0;
  redis.pipeline = (async (commands: Commands) => {
    if (!commands.some((command) => command.slice(1).some((word) => String(word).startsWith(`nl:hooks:`) && String(word).includes(beside.statsId)))) return real(commands);
    refused += 1;
    return [];
  }) as typeof redis.pipeline;
  is("its webhooks not confirmed deleted: the store is still deleted for its owner", [await beside.press(), refused > 0], [[303, true], true]);
  redis.pipeline = real;
  is("its phone alerts are gone at once, and the store is in the line for its webhooks", [left(beside.statsId), redis.run(["HEXISTS", "nl:forget:q", `${beside.statsId}|${beside.sid}`])], [0, 1]);

  const last = await retryStoreForgets(Date.now() + 30_000);
  is("the next one finishes it", [last.done, last.failed, left(lost.statsId), redis.run(["HLEN", "nl:forget:q"])], [2, 0, 0, 0]);
  done();
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
