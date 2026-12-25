/**
 * What the community's two posting routes answer, and leave behind, when a member is deleted from the store while their
 * message is on its way (#4670, #4672): the room's (app/api/store/community/chat) and the private one
 * (app/api/store/community/messages). Real routes and the real deletion over the in-memory Redis; the pause at the
 * message's write stands for the request being in flight. Synthetic records only.
 */
import { NextRequest } from "next/server";
import { POST as chatPost } from "@/app/api/store/community/chat/route";
import { POST as messagesPost } from "@/app/api/store/community/messages/route";
import { CREATOR, type Member, freshConfig, memberKey, readConfig, saveConfig } from "@/lib/community";
import { room } from "@/lib/community-chat";
import { conversationsOf, parseDmSetting } from "@/lib/community-dm";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { mintPass, passCookieName } from "@/lib/learn";
import { erasePerson } from "@/lib/person-erasure";
import { addProduct, claimHandle, ensureListId, ensureStatsId, ensureStoreId, setCommunity, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

type Command = (string | number)[];
const pipeline = redis.pipeline.bind(redis);
globalThis.fetch = (async () => new Response(JSON.stringify({ object: "list", data: [], has_more: false }), { status: 200 })) as typeof fetch;

async function main(): Promise<void> {
  redis.clear();
  process.env.UPSTASH_REDIS_REST_URL ??= "http://stub";
  const CLUB = "club@erased-route.example";
  const made = await claimHandle(CLUB, "erasedrouteclub", "Erased Route Club", "");
  if (!made.ok) throw new Error("no store");
  await ensureStatsId(CLUB);
  await ensureStoreId(CLUB);
  await ensureListId(CLUB);
  await setSubscription(CLUB, { customerId: "cus_ErasedRoute1", subscriptionId: "sub_ErasedRoute1", active: true, tier: "creator", period: paidPeriod() });
  const ticket = await addProduct(CLUB, "Club pass", "", "0", null);
  if (!ticket.ok) throw new Error("no product");
  await setCommunity(CLUB, true);
  const club: Store = (await storeForEmail(CLUB))!;
  const id = club.community!.id;
  await saveConfig(id, { ...freshConfig(club.name), access: [ticket.product.id], dm: parseDmSetting({ on: true, between: true, ask: false }), chat: { on: true, slow: 0, links: true, creatorOnly: false } });
  const version = (await readConfig(id))!.v;

  /** A member who holds the ticket and is let in, and the cookie their browser sends. */
  const join = async (email: string, n: string) => {
    const k = memberKey(email);
    const member = { k, e: email, n, h: n.toLowerCase(), dir: true, mail: false, at: 1, seen: 1, muted: false, removed: false, t: "", q: [], qa: 0, qq: [], s: [] } satisfies Member;
    await redis.pipeline([
      ["SET", `nl:cm:${id}:ok:${k}`, JSON.stringify({ v: 1, ok: true })],
      ["SET", `nl:cm:${id}:h:${k}`, JSON.stringify({ v: version, ids: [ticket.product.id], held: [ticket.product.id] })],
      ["HSET", `nl:cm:${id}:m`, k, JSON.stringify(member)],
    ]);
    return { email, key: k, cookie: `${passCookieName(club)}=${await mintPass(club, email, "all")}` };
  };
  type Joined = Awaited<ReturnType<typeof join>>;
  const headers = (who: Joined) => ({ cookie: who.cookie, host: "marktmorgen.com" });
  const say = async (who: Joined, text: string) => {
    const response = await chatPost(new NextRequest("https://marktmorgen.com/api/store/community/chat", { method: "POST", headers: { ...headers(who), "content-type": "application/json" }, body: JSON.stringify({ handle: club.handle, action: "say", text }) }));
    return [response.status, ((await response.json()) as { error?: string }).error ?? "said"];
  };
  const write = async (who: Joined, to: Joined, text: string) => {
    const form = new FormData();
    for (const [name, value] of Object.entries({ handle: club.handle, action: "send", to: to.key, text })) form.set(name, value);
    const response = await messagesPost(new NextRequest("https://marktmorgen.com/api/store/community/messages", { method: "POST", headers: headers(who), body: form }));
    return new URL(response.headers.get("location") ?? "https://none.example", "https://marktmorgen.com").searchParams.get("n");
  };
  /** Runs a request, and deletes `gone` from the store right before the command that carries `words` reaches Redis. */
  const erasedMeanwhile = async <T>(gone: Joined, words: string, run: () => Promise<T>): Promise<T> => {
    let erased = false;
    redis.pipeline = (async (commands: Command[]) => {
      if (!erased && commands.some((command) => command.some((value) => String(value).includes(words)))) {
        erased = true;
        is("control: the deletion completes meanwhile", (await erasePerson(club, gone.email, { kind: "person" })).ok, true);
      }
      return pipeline(commands);
    }) as typeof redis.pipeline;
    try {
      const answer = await run();
      is("control: the message had reached its write", erased, true);
      return answer;
    } finally {
      redis.pipeline = pipeline;
    }
  };
  const saidIn = async () => (await room(id)).messages.map((message) => message.text);

  const ana = await join("ana@erased-route.example", "Ana");
  const bo = await join("bo@erased-route.example", "Bo");
  const cy = await join("cy@erased-route.example", "Cy");

  part("Control: with nobody deleted, both messages go");
  is("the room", [await say(bo, "hello room"), await saidIn()], [[200, "said"], ["hello room"]]);
  is("the private one", [await write(bo, cy, "hello cy"), (await conversationsOf(id, cy.key)).length], ["dmsent", 1]);

  part("Was RED: the room's route, its member deleted meanwhile");
  is("answered as to anyone who is not in the community", await erasedMeanwhile(ana, "pending room words", () => say(ana, "pending room words")), [403, "out"]);
  is("nothing of theirs is in the room", await saidIn(), ["hello room"]);

  part("Was RED: the private route, its sender deleted meanwhile");
  const dee = await join("dee@erased-route.example", "Dee");
  is("answered as to anyone who is not in the community", await erasedMeanwhile(dee, "pending private words", () => write(dee, bo, "pending private words")), "out");
  is("the other member has no conversation with them", (await conversationsOf(id, bo.key)).length, 1);

  part("Was RED: the private route, its reader deleted meanwhile");
  const eli = await join("eli@erased-route.example", "Eli");
  is("its writer, still a member, is answered as for a key nobody holds", await erasedMeanwhile(eli, "words for eli", () => write(bo, eli, "words for eli")), "dmsent");
  is("no conversation of theirs comes back", (await conversationsOf(id, eli.key)).length, 0);

  part("The same with requests on: answered as a request sent");
  await saveConfig(id, { ...(await readConfig(id))!, dm: parseDmSetting({ on: true, between: true, ask: true }) });
  await redis.pipeline([bo, cy].map((who) => ["SET", `nl:cm:${id}:ok:${who.key}`, JSON.stringify({ v: 1, ok: true })]));
  const fia = await join("fia@erased-route.example", "Fia");
  const latest = (await readConfig(id))!.v;
  await redis.pipeline([bo, fia].map((who) => ["SET", `nl:cm:${id}:h:${who.key}`, JSON.stringify({ v: latest, ids: [ticket.product.id], held: [ticket.product.id] })]));
  is("a key nobody holds (control)", await write(bo, { ...fia, key: memberKey("nobody@erased-route.example") }, "to nobody"), "dmasked");
  is("the reader deleted meanwhile", await erasedMeanwhile(fia, "words for fia", () => write(bo, fia, "words for fia")), "dmasked");
  is("nothing waits for them", (await redis.pipeline([["ZCARD", `nl:cm:${id}:dm:q:${fia.key}`]]))[0], 0);
  part("Was RED: the creator writes to a member deleted meanwhile");
  const creator: Joined = { email: CLUB, key: CREATOR, cookie: `${SESSION_COOKIE}=${await openSession(CLUB)}` };
  const gia = await join("gia@erased-route.example", "Gia");
  is("answered as for a key nobody holds", await erasedMeanwhile(gia, "words for gia", () => write(creator, gia, "words for gia")), "dmsent");
  is("no conversation of theirs comes back", (await conversationsOf(id, gia.key)).length, 0);

  part("Was RED: the creator's welcome, its member deleted meanwhile");
  await saveConfig(id, { ...(await readConfig(id))!, welcome: "Hi, welcome in" });
  /** A member who holds the ticket and comes in for the first time: no record yet. */
  const comeIn = async (email: string) => {
    const k = memberKey(email);
    const v = (await readConfig(id))!.v;
    await redis.pipeline([
      ["SET", `nl:cm:${id}:ok:${k}`, JSON.stringify({ v: 1, ok: true })],
      ["SET", `nl:cm:${id}:h:${k}`, JSON.stringify({ v, ids: [ticket.product.id], held: [ticket.product.id] })],
    ]);
    return { email, key: k, cookie: `${passCookieName(club)}=${await mintPass(club, email, "all")}` };
  };
  const hal = await comeIn("hal@erased-route.example");
  await say(hal, "first words of hal");
  is("control: a member who comes in is welcomed", (await conversationsOf(id, hal.key)).map((c) => c.messages.map((m) => m.text)), [["Hi, welcome in"]]);
  const ida = await comeIn("ida@erased-route.example");
  await erasedMeanwhile(ida, "Hi, welcome in", () => say(ida, "first words of ida"));
  is("nothing of the welcome is written for them", (await conversationsOf(id, ida.key)).length, 0);
  is("nor a mark that they had it", (await redis.pipeline([["HGET", `nl:cm:${id}:wel`, ida.key]]))[0], null);
  const jon = await comeIn("jon@erased-route.example");
  await erasedMeanwhile(jon, `nl:cm:${id}:wel`, () => say(jon, "first words of jon"));
  is("nor one written once the deletion is over", (await redis.pipeline([["HGET", `nl:cm:${id}:wel`, jon.key]]))[0], null);
  const realNow = Date.now;
  Date.now = () => realNow() + 20 * 60_000;
  await say(await comeIn("ida@erased-route.example"), "ida is back");
  Date.now = realNow;
  is("back a while later, they are welcomed as anybody new", (await conversationsOf(id, ida.key)).map((c) => c.messages.map((m) => m.text)), [["Hi, welcome in"]]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
