import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { makeWorld, seedPerson } from "./erasure-world";
import { erasePerson } from "@/lib/person-erasure";
import { normaliseEmail } from "@/lib/auth";
import { emailKey } from "@/lib/learn";
import { MAX_MESSAGES, MAX_REQUESTS, conversationsOf, pairOf, send } from "@/lib/community-dm";
import { suppressedKey, suppressionPrint } from "@/lib/suppression";
import { membersFence } from "@/lib/erasure-fence";
import { dataUsed, noteData } from "@/lib/store-data";
import { claimHandle, ownerKey, storeForEmail } from "@/lib/store";
import { utcDay } from "@/lib/today-rules";

globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.hostname === "api.resend.com") return new Response(JSON.stringify({ id: "email_1" }), { status: 200 });
  return new Response(JSON.stringify({ object: "list", data: [], has_more: false }), { status: 200 });
}) as typeof fetch;
type Command = (string | number)[];

async function main(): Promise<void> {
  redis.clear();
  process.env.STRIPE_SECRET_KEY = "sk_test_d2_chat_stand_in";
  process.env.RESEND_API_KEY = "re_test_d2_chat_stand_in";
  const world = await makeWorld();
  const tess = normaliseEmail("tess@example.com");
  const ben = normaliseEmail("ben@example.com");
  await seedPerson(world, ben, null);
  await seedPerson(world, tess, ben);
  const store = world.store;
  const id = world.communityId;
  const tessKey = emailKey(tess);
  const benKey = emailKey(ben);
  const original = redis.pipeline.bind(redis);

  async function pausedOn(match: (c: Command[]) => boolean, run: () => Promise<unknown>) {
    let reached!: () => void;
    const at = new Promise<void>((r) => (reached = r));
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    let paused = false;
    redis.pipeline = (async (commands: Command[]) => {
      if (!paused && match(commands)) { paused = true; reached(); await hold; }
      return original(commands);
    }) as typeof redis.pipeline;
    const pending = run();
    await at;
    return async () => { release(); await pending; redis.pipeline = original; };
  }

  const listId = store.listId as string;
  const fenceFor = (...emails: string[]) => ({ listId, emails, ranSeconds: 0 });
  const dm = { on: true, between: true, ask: false };
  // The write is paused where it goes to Redis: the fenced script, or the plain writes it replaces.
  const atWrite = (c: Command[]) => (c[0]?.[0] === "EVAL" && String(c[0][1]).startsWith("-- marktmorgen:dm-send-unless-erased:v1\n"))
    || (c[0]?.[0] === "RPUSH" && String(c[0][1]).startsWith(`nl:cm:${id}:dm:`));

  part("DM: a send authorised before the sender's erasure is written after it (#4672)");
  is("control: before the pending send, the conversation exists for the recipient", (await conversationsOf(id, benKey)).length, 1);
  let result: unknown;
  const finishDm = await pausedOn(atWrite, async () => (result = await send(id, dm, tessKey, benKey, "pending direct words", store, { fence: fenceFor(tess, ben) })));
  try {
    is("erasure completes", (await erasePerson(store, tess, { kind: "person" })).ok, true);
    is("the recipient's copy is empty after erasure", await conversationsOf(id, benKey), []);
  } finally { await finishDm(); }
  is("the pending send is refused as erased", result, { ok: false, reason: "erased", email: tess });
  is("the pending send recreates nothing in the recipient's copy", await conversationsOf(id, benKey), []);
  is("nor the sender's", await conversationsOf(id, tessKey), []);
  is("nor the sender's inbox line", (await redis.pipeline([["ZRANGE", `nl:cm:${id}:dm:i:${tessKey}`, 0, -1]]))[0], []);

  part("DM: a send to someone erased while it was on its way writes nothing of theirs");
  const ava = normaliseEmail("ava@example.com");
  const cal = normaliseEmail("cal@example.com");
  await seedPerson(world, ava, null);
  await seedPerson(world, cal, null);
  const avaKey = emailKey(ava);
  const calKey = emailKey(cal);
  const finishTo = await pausedOn(atWrite, async () => (result = await send(id, dm, calKey, avaKey, "to someone leaving", store, { fence: fenceFor(cal, ava) })));
  try {
    is("the recipient's erasure completes", (await erasePerson(store, ava, { kind: "person" })).ok, true);
  } finally { await finishTo(); }
  is("the send is refused as erased, its reader named", result, { ok: false, reason: "erased", email: ava });
  is("no inbox line of the erased recipient comes back", (await redis.pipeline([["ZRANGE", `nl:cm:${id}:dm:i:${avaKey}`, 0, -1]]))[0], []);
  is("and the sender has no conversation with them", await conversationsOf(id, calKey), []);

  part("DM: a fenced send with nobody erased is written as before");
  const dee = normaliseEmail("dee@example.com");
  await seedPerson(world, dee, null);
  const deeKey = emailKey(dee);
  is("the send goes", await send(id, dm, deeKey, calKey, "hello cal", store, { fence: fenceFor(dee, cal) }), { ok: true, asked: false });
  is("the recipient has the conversation", (await conversationsOf(id, calKey)).length, 1);
  is("and the sender too", (await conversationsOf(id, deeKey)).length, 1);

  part("DM: how recent a deletion refuses, the room it gives back, and where a request waits");
  const ivy = normaliseEmail("ivy@example.com");
  await seedPerson(world, ivy, null);
  const ivyKey = emailKey(ivy);
  const deleted = (secondsAgo: number) => redis.pipeline([["HSET", suppressedKey(listId), suppressionPrint(listId, ivy), Math.floor(Date.now() / 1000) - secondsAgo]]);
  const used = async () => (await dataUsed(store))!.used;
  const toCal = (ranSeconds: number, setting = dm) => send(id, setting, ivyKey, calKey, "from ivy", store, { fence: { listId, emails: [ivy, cal], ranSeconds } });
  const refusedToIvy = { ok: false, reason: "erased", email: ivy };
  const usedBefore = await used();
  await deleted(14 * 60);
  is("fourteen minutes ago is refused: that deletion may still be running", await toCal(0), refusedToIvy);
  await deleted(16 * 60);
  is("sixteen is too, for a request that has run two", await toCal(120), refusedToIvy);
  is("and the room the message took is given back", await used(), usedBefore);
  // At the most lines kept, the new line is shorter than the one it would let go: that room was freed, and nothing went.
  const long = JSON.stringify({ a: ivyKey, text: "x".repeat(1_500), at: 1 });
  const full = `nl:cm:${id}:dm:${pairOf(ivyKey, calKey)}`;
  await redis.pipeline([["RPUSH", full, ...Array.from({ length: MAX_MESSAGES }, () => long)], ["ZADD", `nl:cm:${id}:dm:i:${calKey}`, 1, pairOf(ivyKey, calKey)]]);
  await noteData(store, [{ slot: `cm:dm:${pairOf(ivyKey, calKey)}`, bytes: 500_000 }]);
  const usedFull = await used();
  await deleted(60);
  is("refused in a full conversation, twice", [await toCal(0), await toCal(0)], [refusedToIvy, refusedToIvy]);
  is("the room is as it was: nothing was written, and nothing let go", [await used() - usedFull, Number((await redis.pipeline([["LLEN", full]]))[0])], [0, MAX_MESSAGES]);
  await redis.pipeline([["DEL", full], ["ZREM", `nl:cm:${id}:dm:i:${calKey}`, pairOf(ivyKey, calKey)]]);
  await deleted(16 * 60);
  is("sixteen, for a request that just began, is written: a request, as the community asks", await toCal(0, { ...dm, ask: true }), { ok: true, asked: true });
  is("it waits in the reader's requests, not in their conversations", [
    (await redis.pipeline([["ZRANGE", `nl:cm:${id}:dm:q:${calKey}`, 0, -1]]))[0],
    ((await redis.pipeline([["ZRANGE", `nl:cm:${id}:dm:i:${calKey}`, 0, -1]]))[0] as string[]).includes(pairOf(ivyKey, calKey)),
  ], [[pairOf(ivyKey, calKey)], false]);

  const place = `nl:cm:${id}:dm:q:${calKey}`;
  await redis.pipeline([["ZADD", place, 5, pairOf(ivyKey, calKey)]]);
  is("another message to that request goes", await toCal(0, { ...dm, ask: true }), { ok: true, asked: true });
  is("and leaves it in its first place", (await redis.pipeline([["ZRANGE", place, 0, -1, "WITHSCORES"]]))[0], [pairOf(ivyKey, calKey), "5"]);

  part("DM: a full request list keeps its oldest request when the new one is refused");
  const kit = normaliseEmail("kit@example.com");
  await seedPerson(world, kit, null);
  const kitKey = emailKey(kit);
  const waiting = `nl:cm:${id}:dm:q:${kitKey}`;
  const oldest = pairOf(deeKey, kitKey);
  is("control: the oldest request waits", await send(id, { ...dm, ask: true }, deeKey, kitKey, "the oldest request", store, { fence: fenceFor(dee, kit) }), { ok: true, asked: true });
  await redis.pipeline([["ZADD", waiting, 1, oldest], ...Array.from({ length: MAX_REQUESTS - 1 }, (_, i) => ["ZADD", waiting, 10 + i, pairOf(i.toString(16).padStart(kitKey.length, "0"), kitKey)])]);
  const asks = (fence: ReturnType<typeof fenceFor>) => send(id, { ...dm, ask: true }, ivyKey, kitKey, "one more request", store, { fence });
  await deleted(60);
  is("somebody just deleted is refused", await asks(fenceFor(ivy, kit)), refusedToIvy);
  is("and nobody's request left for it", [Number((await redis.pipeline([["ZCARD", waiting]]))[0]), (await conversationsOf(id, deeKey)).some((c) => JSON.stringify(c).includes("the oldest request"))], [MAX_REQUESTS, true]);
  redis.pipeline = (async (commands: Command[]) => (commands.length === 2 && String(commands[0][1]).startsWith("-- marktmorgen:erased-within:") ? [0, null] : original(commands))) as typeof redis.pipeline;
  is("nor on an answer nobody knows", await asks(fenceFor(ivy, kit)).then(() => "sent", () => "threw"), "threw");
  redis.pipeline = original;
  is("control: still there", Number((await redis.pipeline([["ZCARD", waiting]]))[0]), MAX_REQUESTS);
  await deleted(3_600);
  is("control: one who may ask takes the oldest one's place", [await asks(fenceFor(ivy, kit)), Number((await redis.pipeline([["ZCARD", waiting]]))[0]), (await redis.pipeline([["ZSCORE", waiting, oldest]]))[0]], [{ ok: true, asked: true }, MAX_REQUESTS, null]);

  part("DM: an answer nobody knows from the write is never taken as sent");
  redis.pipeline = (async (commands: Command[]) => (atWrite(commands) ? [[7]] : original(commands))) as typeof redis.pipeline;
  is("it throws (the route answers 503)", await toCal(0).then(() => "sent", () => "threw"), "threw");
  redis.pipeline = original;

  part("DM: a print not in whole seconds is unknown and nothing is written");
  const eve = normaliseEmail("eve@example.com");
  await seedPerson(world, eve, null);
  const eveKey = emailKey(eve);
  await redis.pipeline([["HSET", suppressedKey(listId), suppressionPrint(listId, eve), "not-a-second"]]);
  const before = await conversationsOf(id, calKey);
  let thrown = false;
  try {
    await send(id, dm, eveKey, calKey, "odd print", store, { fence: fenceFor(eve, cal) });
  } catch {
    thrown = true;
  }
  is("the send throws (the route answers 503)", thrown, true);
  is("the recipient's conversations are unchanged", await conversationsOf(id, calKey), before);

  part("DM: a request whose copy of the store has no list still asks the list an erasure gave it meanwhile (Codex L on #5495)");
  // The request read the store before an erasure gave it its list and wrote the person's print in it (lib/person-erasure.ts asks
  // ensureListId first): the copy says no list, the store has one.
  const fay = normaliseEmail("fay@example.com");
  const gus = normaliseEmail("gus@example.com");
  await seedPerson(world, gus, null);
  await seedPerson(world, fay, gus);
  const fayKey = emailKey(fay);
  const gusKey = emailKey(gus);
  const stale: typeof store = { ...store, listId: null };
  const startedAt = Date.now();
  is("erasure completes", (await erasePerson(store, fay, { kind: "person" })).ok, true);
  const fence = await membersFence(stale, [fay, gus], startedAt);
  is("the fence asks the store's own list, not the copy's none", fence?.listId, listId);
  is("the send from the stale copy is refused as erased", await send(id, dm, fayKey, gusKey, "words from before", stale, { fence }), { ok: false, reason: "erased", email: fay });
  is("and nothing of the erased sender comes back", await conversationsOf(id, fayKey), []);
  is("nor in the recipient's copy", (await conversationsOf(id, gusKey)).filter((c) => JSON.stringify(c).includes(fayKey)), []);

  part("DM: a copy with no list and no try left today writes nothing");
  const day = utcDay(Date.now());
  // The day's one try already taken (lib/store-readings.ts, listTryKey), by a reading or a send whose try failed.
  await redis.pipeline([["SET", `nl:list:try:${store.statsId}:${day}`, "1"]]);
  is("a list another request made meanwhile is found in the store's record", (await membersFence(stale, [gus], Date.now()))?.listId, listId);
  // The other request is still making it: the record has none at the first look, and has it at a later one.
  const recordless = (looks: number) => {
    let reads = 0;
    redis.pipeline = (async (commands: Command[]) => {
      const replies = await original(commands);
      return replies.map((reply: unknown, i: number) => {
        if (commands[i][0] !== "GET" || typeof reply !== "string" || !reply.includes(`"listId":"${listId}"`) || (reads += 1) > looks) return reply;
        return reply.replace(`"listId":"${listId}"`, '"listId":null');
      });
    }) as typeof redis.pipeline;
  };
  recordless(2);
  try {
    is("and one still being made is waited for", (await membersFence(stale, [gus], Date.now()))?.listId, listId);
  } finally { redis.pipeline = original; }
  recordless(3);
  let refused = false;
  try {
    await membersFence({ ...stale, statsId: store.statsId }, [gus], Date.now());
  } catch {
    refused = true;
  } finally { redis.pipeline = original; }
  is("no list to ask: it throws before anything is written (the route answers 503)", refused, true);
  const ran = (await membersFence(store, [gus], Date.now() - 120_000))?.ranSeconds ?? 0;
  is("the fence says how long the request has run", ran >= 120 && ran < 180, true);
  // From before product records, which has no try of the day: it is given its list, never refused for good.
  const early = "early@example.com";
  await claimHandle(early, "earlystore", "Early Store", "");
  const old = { ...(await storeForEmail(early))!, listId: null, statsId: null } as typeof store;
  redis.run(["SET", await ownerKey(early), JSON.stringify({ ...JSON.parse(String(redis.run(["GET", await ownerKey(early)]))), listId: null, statsId: null })]);
  // Another save holds the store just then: no list to ask, said the same way as above, never an error of its own.
  const held = (await ownerKey(early)).replace("nl:store:owner:", "nl:store:lock:");
  redis.run(["SET", held, "another-save", "EX", 60]);
  const busy = await membersFence(old, [gus], Date.now()).then(() => "made", (error: Error) => error.message);
  redis.run(["DEL", held]);
  is("a store another save holds just then has no list to ask, and nothing is written", busy, "what somebody wrote has no list of deleted people to be written against");
  const given = (await membersFence(old, [gus], Date.now()))?.listId;
  is("a store from before those records is given its list", [Boolean(given), (await storeForEmail(early))?.listId], [true, given]);
  is("a message naming nobody needs no list", await membersFence(stale, [""], Date.now()), null);
  done();
}
main().catch((e) => { console.error(e); process.exit(1); });
