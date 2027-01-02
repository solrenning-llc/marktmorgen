/**
 * #4670 (Codex L, HIGH, erasure): a member's room message checked before their deletion and written after it stayed in
 * the room with their key, their name and their words. It is now written only while their record is there
 * (lib/community-chat.ts CHAT_SAY_IF_MEMBER), and a deletion takes the record first and the room's messages after it
 * (lib/community-erasure.ts). The real route and the real deletion run, over the in-memory Redis; the deletion starts
 * while the request is on its way. Synthetic records only.
 */
import { NextRequest } from "next/server";
import { POST } from "@/app/api/store/community/chat/route";
import { type Member, freshConfig, memberKey, readConfig, saveConfig } from "@/lib/community";
import { CHAT_SAY_IF_MEMBER, MAX_CHAT_KEPT, room } from "@/lib/community-chat";
import { mintPass, passCookieName } from "@/lib/learn";
import { erasePerson } from "@/lib/person-erasure";
import { addProduct, claimHandle, ensureListId, ensureStatsId, ensureStoreId, setCommunity, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

type Command = (string | number)[];
const pipeline = redis.pipeline.bind(redis);
globalThis.fetch = (async () => new Response(JSON.stringify({ object: "list", data: [], has_more: false }), { status: 200 })) as typeof fetch;

async function main(): Promise<void> {
  redis.clear();
  const OWNER = "club@said-late.example";
  if (!(await claimHandle(OWNER, "saidlateclub", "Said Late Club", "")).ok) throw new Error("no store");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await ensureListId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_SaidLate1", subscriptionId: "sub_SaidLate1", active: true, tier: "creator", period: paidPeriod() });
  const ticket = await addProduct(OWNER, "Club pass", "", "0", null);
  if (!ticket.ok) throw new Error("no product");
  await setCommunity(OWNER, true);
  const club = (await storeForEmail(OWNER))!;
  const id = club.community!.id;
  await saveConfig(id, { ...freshConfig(club.name), access: [ticket.product.id], chat: { on: true, slow: 0, links: true, creatorOnly: false } });
  const version = (await readConfig(id))!.v;

  /** A member who holds the ticket and is let in, and the cookie their browser sends. */
  const join = async (n: string) => {
    const email = `${n.toLowerCase()}@said-late.example`;
    const k = memberKey(email);
    const member = { k, e: email, n, h: n.toLowerCase(), dir: true, mail: false, at: 1, seen: 1, muted: false, removed: false, t: "", q: [], qa: 0, qq: [], s: [] } satisfies Member;
    await pipeline([
      ["SET", `nl:cm:${id}:ok:${k}`, JSON.stringify({ v: 1, ok: true })],
      ["SET", `nl:cm:${id}:h:${k}`, JSON.stringify({ v: version, ids: [ticket.product.id], held: [ticket.product.id] })],
      ["HSET", `nl:cm:${id}:m`, k, JSON.stringify(member)],
    ]);
    return { email, key: k, cookie: `${passCookieName(club)}=${await mintPass(club, email, "all")}` };
  };
  type Joined = Awaited<ReturnType<typeof join>>;
  const say = async (who: Joined, text: string) => {
    const response = await POST(new NextRequest("https://marktmorgen.com/api/store/community/chat", {
      method: "POST",
      headers: { cookie: who.cookie, host: "marktmorgen.com", "content-type": "application/json" },
      body: JSON.stringify({ handle: club.handle, action: "say", text }),
    }));
    return [response.status, ((await response.json()) as { error?: string }).error ?? "said"];
  };
  const erase = async (who: Joined) => {
    const result = await erasePerson(club, who.email, { kind: "person" });
    return result.ok || result.reason;
  };
  const said = async () => (await room(id)).messages.map((message) => message.text);
  /** Runs `first` once, right before the command that `at` picks reaches Redis. */
  const before = async <T>(at: (command: Command) => boolean, first: () => Promise<unknown>, run: () => Promise<T>): Promise<T> => {
    let ran = false;
    redis.pipeline = (async (commands: Command[]) => {
      if (!ran && commands.some(at)) {
        ran = true;
        await first();
      }
      return pipeline(commands);
    }) as typeof redis.pipeline;
    try {
      const answer = await run();
      is("control: the moment was reached", ran, true);
      return answer;
    } finally {
      redis.pipeline = pipeline as typeof redis.pipeline;
    }
  };
  const writes = (words: string) => (command: Command) => command.some((value) => String(value).includes(words));

  const [ana, bo, cy, dee] = [await join("Ana"), await join("Bo"), await join("Cy"), await join("Dee")];

  part("Control: a member's message is written");
  is("it is said", [await say(bo, "hello room"), await said()], [[200, "said"], ["hello room"]]);
  const pair = (await room(id)).messages[0];
  is("under their name and key", [pair.n, pair.a], ["Bo", bo.key]);

  part("Was RED: deleted from the store while the message is on its way");
  is("answered as to anyone whose place has ended", await before(writes("pending words"), async () => is("control: the deletion finishes", await erase(ana), true), () => say(ana, "pending words")), [403, "out"]);
  is("nothing of theirs is in the room", await said(), ["hello room"]);

  part("The other way around: the message is written just before the record goes, and the deletion takes it");
  // The request is let in and held at its write; the deletion starts, and lets it go right before it takes the record.
  let reached!: () => void;
  let release!: () => void;
  const atWrite = new Promise<void>((resolve) => (reached = resolve));
  const held = new Promise<void>((resolve) => (release = resolve));
  const takesRecord = (command: Command) => command[0] === "EVAL" && command[3] === `nl:cm:${id}:m` && command[4] === cy.key;
  let record = "not reached";
  let late: Promise<unknown[]> | null = null;
  redis.pipeline = (async (commands: Command[]) => {
    if (commands.some(writes("just in time"))) {
      reached();
      await held;
    } else if (commands.some(takesRecord)) {
      release();
      record = String((await late)?.join(" "));
    }
    return pipeline(commands);
  }) as typeof redis.pipeline;
  late = say(cy, "just in time");
  await atWrite;
  const taken = await erase(cy).finally(() => { redis.pipeline = pipeline as typeof redis.pipeline; });
  is("control: it was said before the record went", record, "200 said");
  is("the deletion finishes", taken, true);
  is("nothing of theirs is in the room either", await said(), ["hello room"]);

  part("A room that cannot be cleared once the record is gone: said as not finished, and the next try clears it");
  is("control: they said something", await say(dee, "to be cleared"), [200, "said"]);
  redis.pipeline = (async (commands: Command[]) => {
    if (commands.some((command) => command[0] === "ZREM" && command[1] === `nl:cm:${id}:ch`)) throw new Error("synthetic outage");
    return pipeline(commands);
  }) as typeof redis.pipeline;
  const halted = await erasePerson(club, dee.email, { kind: "person" }).finally(() => { redis.pipeline = pipeline as typeof redis.pipeline; });
  is("not finished", halted.ok, false);
  is("their record is gone", (await pipeline([["HEXISTS", `nl:cm:${id}:m`, dee.key]]))[0], 0);
  is("their message is still there", await said(), ["hello room", "to be cleared"]);
  is("the next try finishes", await erase(dee), true);
  is("and it is gone", await said(), ["hello room"]);

  part("The room keeps its last messages and lets the rest go");
  await pipeline([["ZADD", `nl:cm:${id}:ch`, ...Array.from({ length: MAX_CHAT_KEPT }, (_, i) => [1_000 + i, JSON.stringify({ i: 1_000 + i, a: bo.key, text: `m${i}`, at: 1 })]).flat()], ["SET", `nl:cm:${id}:chn`, 5_000]]);
  is("one more is said", await say(bo, "the newest"), [200, "said"]);
  is("as many as it keeps", (await pipeline([["ZCARD", `nl:cm:${id}:ch`]]))[0], MAX_CHAT_KEPT);
  is("the newest among them", (await said()).at(-1), "the newest");

  part("The stand-in counts each call of the script as it makes it");
  const calls = async (rooms: string, who: string) => {
    const before = redis.scriptCalls;
    await pipeline([["EVAL", CHAT_SAY_IF_MEMBER, 2, `nl:cm:${id}:m`, rooms, who, 1, "{}", -2]]).catch(() => undefined);
    return redis.scriptCalls - before;
  };
  await pipeline([["SET", "nl:not-a-room", "text"]]);
  is("nobody's record, a room that is no list of messages, and a room", [await calls("nl:not-a-room", "nobody"), await calls("nl:not-a-room", bo.key), await calls(`nl:cm:${id}:ch`, bo.key)], [1, 2, 3]);

  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
