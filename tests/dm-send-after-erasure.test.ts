/**
 * #4672 (Codex L, HIGH, erasure): a private message checked before one of its two members was deleted from the store, and
 * written after it, brought their conversation back, with its text, in both inboxes. It is now written only while the
 * record of each is there (lib/community-dm.ts DM_SEND_IF_MEMBERS), and a deletion takes the record first and the
 * conversations after it (lib/community-erasure.ts). The real route and the real deletion run, over the in-memory
 * Redis. Synthetic records only.
 */
import { NextRequest } from "next/server";
import { POST } from "@/app/api/store/community/messages/route";
import { type Member, CREATOR, freshConfig, memberKey, readConfig, saveConfig } from "@/lib/community";
import { MAX_MESSAGES, conversationsOf, pairOf, parseDmSetting, send } from "@/lib/community-dm";
import { communityWords } from "@/lib/buyer-words/community";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { mintPass, passCookieName } from "@/lib/learn";
import { erasePerson } from "@/lib/person-erasure";
import { addProduct, claimHandle, ensureListId, ensureStatsId, ensureStoreId, setCommunity, setSubscription, storeForEmail } from "@/lib/store";
import { dataUsed, noteData } from "@/lib/store-data";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

type Command = (string | number)[];
const pipeline = redis.pipeline.bind(redis);
globalThis.fetch = (async () => new Response(JSON.stringify({ object: "list", data: [], has_more: false }), { status: 200 })) as typeof fetch;

async function main(): Promise<void> {
  redis.clear();
  const OWNER = "club@sent-late.example";
  if (!(await claimHandle(OWNER, "sentlateclub", "Sent Late Club", "")).ok) throw new Error("no store");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await ensureListId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_SentLate1", subscriptionId: "sub_SentLate1", active: true, tier: "creator", period: paidPeriod() });
  const ticket = await addProduct(OWNER, "Club pass", "", "0", null);
  if (!ticket.ok) throw new Error("no product");
  await setCommunity(OWNER, true);
  const club = (await storeForEmail(OWNER))!;
  const id = club.community!.id;
  await saveConfig(id, { ...freshConfig(club.name), access: [ticket.product.id], dm: parseDmSetting({ on: true, between: true, ask: false }) });
  const version = (await readConfig(id))!.v;

  /** A member who holds the ticket and is let in, and the cookie their browser sends. */
  const join = async (n: string) => {
    const email = `${n.toLowerCase()}@sent-late.example`;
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
  const write = async (who: Joined, to: string, text: string) => {
    const form = new FormData();
    for (const [name, value] of Object.entries({ handle: club.handle, action: "send", to, text })) form.set(name, value);
    const response = await POST(new NextRequest("https://marktmorgen.com/api/store/community/messages", { method: "POST", headers: { cookie: who.cookie, host: "marktmorgen.com" }, body: form }));
    return response.status === 503 ? response.text() : new URL(response.headers.get("location") ?? "https://none.example").searchParams.get("n");
  };
  const erase = async (who: Joined) => {
    const result = await erasePerson(club, who.email, { kind: "person" });
    return result.ok || result.reason;
  };
  const texts = async (who: string) => (await conversationsOf(id, who)).flatMap((conversation) => conversation.messages.map((message) => message.text));
  /** The keys of private messages that name this member, or hold them in a line. */
  const naming = async (who: string) => {
    const found: string[] = [];
    for (const key of redis.keys().filter((one) => one.startsWith(`nl:cm:${id}:dm:`))) {
      const type = redis.run(["TYPE", key]);
      const value = redis.run(type === "zset" ? ["ZRANGE", key, 0, -1] : type === "list" ? ["LRANGE", key, 0, -1] : type === "hash" ? ["HGETALL", key] : ["SMEMBERS", key]);
      if (key.includes(who) || JSON.stringify(value).includes(who)) found.push(key);
    }
    return found;
  };
  const used = async () => (await dataUsed(club))!.used;
  const writes = (words: string) => (commands: Command[]) => commands.some((command) => command.some((value) => String(value).includes(words)));
  /** Runs `first` once, right before the message with these words is written. */
  const erasedMeanwhile = async (gone: Joined, words: string, run: () => Promise<unknown>) => {
    let erased: unknown = "not reached";
    redis.pipeline = (async (commands: Command[]) => {
      if (erased === "not reached" && writes(words)(commands)) {
        erased = "running";
        erased = await erase(gone);
      }
      return pipeline(commands);
    }) as typeof redis.pipeline;
    const answer = await run().finally(() => { redis.pipeline = pipeline as typeof redis.pipeline; });
    is("control: the deletion finishes meanwhile", erased, true);
    return answer;
  };

  const [ana, bo, cy, dee, eve] = [await join("Ana"), await join("Bo"), await join("Cy"), await join("Dee"), await join("Eve")];

  part("Control: between two members it goes, and each has it");
  is("sent", await write(ana, bo.key, "hello bo"), "dmsent");
  is("in both lists", [await texts(ana.key), await texts(bo.key)], [["hello bo"], ["hello bo"]]);

  part("Was RED: its writer is deleted while it is on its way");
  const before = await used();
  is("answered as to anyone who is not in the community", await erasedMeanwhile(ana, "pending words", () => write(ana, bo.key, "pending words")), "out");
  is("the reader has nothing of theirs", await texts(bo.key), []);
  is("and no private message names them", await naming(ana.key), []);
  is("nothing is left taken of the store's room", (await used()) < before, true);

  part("Was RED: its reader is deleted while it is on its way");
  is("answered as for a key nobody holds", await erasedMeanwhile(cy, "to cy", () => write(bo, cy.key, "to cy")), "dmsent");
  is("the writer has no conversation with them", await texts(bo.key), []);
  is("and no private message names them", await naming(cy.key), []);

  part("The same where a first message is a request: answered as one sent to a key nobody holds");
  const fay = await join("Fay");
  const setting = async (ask: boolean) => saveConfig(id, { ...(await readConfig(id))!, dm: parseDmSetting({ on: true, between: true, ask }) });
  await setting(true);
  is("control: to a key nobody holds", await write(bo, memberKey("nobody@sent-late.example"), "anyone"), "dmasked");
  is("to a reader deleted meanwhile", await erasedMeanwhile(fay, "to fay", () => write(bo, fay.key, "to fay")), "dmasked");
  is("and no private message names them", await naming(fay.key), []);
  const [gus, hal] = [await join("Gus"), await join("Hal")];
  const creator = { email: OWNER, key: CREATOR, cookie: `${SESSION_COOKIE}=${await openSession(OWNER)}` };
  is("but the creator asks for nothing: answered as a message of theirs to a key nobody holds", [await write(creator, memberKey("nobody@sent-late.example"), "anyone"), await erasedMeanwhile(gus, "to gus", () => write(creator, gus.key, "to gus"))], ["dmsent", "dmsent"]);
  const place = async () => (await pipeline([["ZSCORE", `nl:cm:${id}:dm:q:${eve.key}`, pairOf(hal.key, eve.key)]]))[0];
  is("control: a request to somebody who is there", await write(hal, eve.key, "may I"), "dmasked");
  const first = await place();
  const clock = Date.now;
  Date.now = () => clock() + 5_000;
  const more = await write(hal, eve.key, "please").finally(() => { Date.now = clock; });
  is("one more line of it, later, keeps its place in the reader's list", [more, typeof first === "string", await place()], ["dmasked", true, first]);
  await setting(false);

  part("The other way around: written just before the record goes, and the deletion takes it");
  let reached!: () => void;
  let release!: () => void;
  const atWrite = new Promise<void>((resolve) => (reached = resolve));
  const held = new Promise<void>((resolve) => (release = resolve));
  let late: Promise<string | null> | null = null;
  let said: string | null = "not reached";
  redis.pipeline = (async (commands: Command[]) => {
    if (writes("just in time")(commands)) {
      reached();
      await held;
    } else if (commands.some((command) => command[0] === "EVAL" && command[3] === `nl:cm:${id}:m` && command[4] === dee.key)) {
      release();
      said = (await late) ?? null;
    }
    return pipeline(commands);
  }) as typeof redis.pipeline;
  late = write(dee, bo.key, "just in time");
  await atWrite;
  const taken = await erase(dee).finally(() => { redis.pipeline = pipeline as typeof redis.pipeline; });
  is("control: it was sent before the record went", said, "dmsent");
  is("the deletion finishes", taken, true);
  is("and nothing of theirs is left", [await naming(dee.key), await texts(bo.key)], [[], []]);

  part("The creator has no record, and needs none");
  const dm = parseDmSetting({ on: true, between: true, ask: false });
  is("to a member", await send(id, dm, CREATOR, bo.key, "welcome", club), { ok: true, asked: false });
  is("from a member", await send(id, dm, bo.key, CREATOR, "thanks", club), { ok: true, asked: false });
  is("but the member needs theirs", await send(id, dm, CREATOR, ana.key, "welcome back", club), { ok: false, reason: "gone", who: "to" });

  part("The room a message took");
  const settled = await used();
  is("a first message that is not written", [await send(id, dm, bo.key, ana.key, "x".repeat(900), club), await used()], [{ ok: false, reason: "gone", who: "to" }, settled]);
  const full = `nl:cm:${id}:dm:${pairOf(eve.key, ana.key)}`;
  await pipeline([["RPUSH", full, ...Array.from({ length: MAX_MESSAGES }, () => JSON.stringify({ a: ana.key, text: "y".repeat(1_500), at: 1 }))]]);
  await noteData(club, [{ slot: `cm:dm:${pairOf(eve.key, ana.key)}`, bytes: 10_000 }]);
  const counted = await used();
  is("a short one that would let a long one go", await send(id, dm, eve.key, ana.key, "hi", club), { ok: false, reason: "gone", who: "to" });
  const less = counted - (await used());
  is(`takes off the long one at the most, and once (${less})`, less > 0 && less < 2_000, true);

  part("An answer that does not read is never taken as sent");
  for (const answer of ["odd", 3, -1]) {
    redis.pipeline = (async (commands: Command[]) => (writes("unread words")(commands) ? [answer] : pipeline(commands))) as typeof redis.pipeline;
    is(`${answer}: the route says that it is not known`, await write(bo, eve.key, "unread words").finally(() => { redis.pipeline = pipeline as typeof redis.pipeline; }), communityWords("en").notices.unconfirmed);
  }

  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
