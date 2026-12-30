/**
 * Claude 1's LOW on #5071 (#5285 board): a removal of the creator's business card whose answer could not be confirmed
 * used the save's sentence in the route's JSON message ("We could not confirm your business card was saved…").
 * The editor already shows its neutral CARD_UNCONFIRMED for either 503, not that JSON message. The deletion's JSON
 * message now says "deleted", matching the editor's "Delete the card" control; a save still says "saved".
 * An answer lost on the way back, to a save or a deletion, is as unknown, and answers 503 as well. Real card code, in-memory Redis, synthetic data.
 */
import { NextRequest } from "next/server";
import { POST } from "@/app/api/store/creator-card/route";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { claimHandle, ensureStatsId, ensureStoreId, setSubscription, storeForEmail } from "@/lib/store";
import { CardSaveUnconfirmed, dropCreatorCard, saveCreatorCard } from "@/lib/creator-card";
import { storeLiveFence } from "@/lib/store-live-cache";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";

const failure = async (work: () => Promise<unknown>): Promise<Error | null> => work().then(() => null, (error: unknown) => error as Error);

async function main(): Promise<void> {
  redis.clear();
  const owner = "card-remove-words@example.test";
  await claimHandle(owner, "card-remove-words", "Synthetic business", "");
  await ensureStatsId(owner);
  await ensureStoreId(owner);
  await setSubscription(owner, { customerId: "cus_cardwords", subscriptionId: "sub_cardwords", active: true, tier: "creator", period: paidPeriod() });
  const store = (await storeForEmail(owner))!;
  const card = { on: true, name: "Synthetic business", note: "Hello" };

  part("A removal not confirmed says it was a removal");
  {
    await saveCreatorCard(store.statsId!, card, store, await storeLiveFence(store));
    // The removal's one script answers in a shape that confirms nothing.
    const real = redis.pipeline.bind(redis);
    redis.pipeline = (async (commands: (string | number)[][]) =>
      commands[0]?.[0] === "EVAL" ? [["?"]] : real(commands)) as typeof redis.pipeline;
    const error = await failure(() => dropCreatorCard(store.statsId!, store, null));
    const later = await failure(async () => {
      redis.pipeline = (async (commands: (string | number)[][]) =>
        commands[0]?.[0] === "EVAL" ? [["?"]] : real(commands)) as typeof redis.pipeline;
      return dropCreatorCard(store.statsId!, store, await storeLiveFence(store));
    });
    redis.pipeline = real;
    is("with no fence: the removal is unconfirmed (the route's 503)", error instanceof CardSaveUnconfirmed, true);
    is("and its JSON words say deleted, not saved", [/was deleted/.test(error?.message ?? ""), /was saved/.test(error?.message ?? "")], [true, false]);
    is("with an answer that confirms nothing: unconfirmed too", later instanceof CardSaveUnconfirmed, true);
    is("and its JSON words say deleted, not saved", [/was deleted/.test(later?.message ?? ""), /was saved/.test(later?.message ?? "")], [true, false]);
  }

  part("Read before review: the route, when an answer never comes back");
  {
    const cookie = `${SESSION_COOKIE}=${await openSession(owner)}`;
    const real = redis.pipeline.bind(redis);
    let scripts = 0;
    /** Deletes a kept card by the route, with the answer to `lost` thrown away after the database did it. */
    const press = async (lost: (command: (string | number)[]) => boolean) => {
      await saveCreatorCard(store.statsId!, card, store, await storeLiveFence(store));
      scripts = 0;
      redis.pipeline = (async (commands: (string | number)[][]) => {
        const replies = await real(commands);
        const dropped = commands[0]?.[0] === "EVAL" && String(commands[0][1]).startsWith("-- marktmorgen:card-drop");
        const isLost = lost(commands[0]);
        if (dropped) scripts += 1;
        if (isLost) throw new Error("synthetic: the answer was lost");
        return replies;
      }) as typeof redis.pipeline;
      const error = console.error;
      console.error = () => undefined;
      try {
        const response = await POST(new NextRequest("https://marktmorgen.com/api/store/creator-card", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ action: "remove" }) }));
        const said = (await response.json()) as { ok: boolean; error?: string; message?: string; removed?: boolean };
        return [response.status, said.error ?? said.removed, /was deleted/.test(said.message ?? "")];
      } finally {
        redis.pipeline = real;
        console.error = error;
      }
    };
    const drop = (command: (string | number)[]) => command?.[0] === "EVAL" && String(command[1]).startsWith("-- marktmorgen:card-drop");
    is("(control) every answer back: deleted", [await press(() => false), scripts], [[200, true, false], 1]);
    is("the deletion's own answer lost: not confirmed", [await press(drop), scripts], [[503, "unconfirmed", true], 1]);
    is("the reading after it lost: not confirmed", [await press((command) => scripts > 0 && command?.[0] === "GET" && String(command[1]).includes("card")), scripts], [[503, "unconfirmed", true], 1]);
  }

  part("Control: a save not confirmed still says it was a save");
  {
    const error = await failure(() => saveCreatorCard(store.statsId!, card, store, null));
    is("the save is unconfirmed", error instanceof CardSaveUnconfirmed, true);
    is("and its words still say saved", /was saved/.test(error?.message ?? ""), true);
    const real = redis.pipeline.bind(redis);
    const quiet = console.error;
    console.error = () => undefined;
    const fence = await storeLiveFence(store);
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const replies = await real(commands);
      if (commands[0]?.[0] === "EVAL") throw new Error("synthetic: the answer was lost");
      return replies;
    }) as typeof redis.pipeline;
    const lost = await failure(() => saveCreatorCard(store.statsId!, card, store, fence));
    redis.pipeline = real;
    console.error = quiet;
    is("nor is a save whose answer was lost, in the same words", [lost instanceof CardSaveUnconfirmed, /was saved/.test(lost?.message ?? "")], [true, true]);
  }

  done();
}

void main().catch((error) => {
  console.error = globalThis.console.log;
  console.log(error);
  process.exit(1);
});
