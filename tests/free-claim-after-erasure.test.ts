/**
 * A request for a free copy that began before the person was deleted from the store leaves nothing of them behind
 * (#4683): neither the emailed link's record, which holds their address, nor the note of it. Somebody deleted before
 * may ask again. The real requestCopy over the in-memory Redis, with a stand-in for the mail provider; synthetic.
 */
import { readListing, type Listing } from "@/lib/catalog";
import { forgetNoted } from "@/lib/erasure-index";
import { CLAIM_TTL_SECONDS, requestCopy } from "@/lib/free";
import { suppressCommand } from "@/lib/suppression";
import { addProduct, claimHandle, ensureListId, ensureStatsId, setProductLink, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { ERASURE_SECONDS } from "@/lib/waitlist";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";
import { installSesMailFixture } from "./ses-mail-fixture";

type Commands = (string | number)[][];
const mail = installSesMailFixture();

const OWNER = "owner@example.com";
const real = redis.pipeline.bind(redis);
const told = console.error;
/** What stands in for Redis's answer to a pipeline, or undefined to let it through. */
let meet: ((commands: Commands) => Promise<unknown[] | undefined>) | null = null;
redis.pipeline = (async (commands: Commands) => (await meet?.(commands)) ?? real(commands)) as typeof redis.pipeline;

const has = (commands: Commands, name: string, key: string) => commands.some((c) => c[0] === name && String(c[1]).startsWith(key));
const isWrite = (c: Commands) => has(c, "SET", "nl:free:claim:");
const isKeep = (c: Commands) => has(c, "EXPIRE", "nl:free:claim:");
const isDelete = (c: Commands) => has(c, "DEL", "nl:free:claim:");
const isMark = (c: Commands) => c.some((one) => one[0] === "EVAL" && String(one[1]).startsWith("-- marktmorgen:erased-within:"));
const keys = (start: string) => [...(redis as unknown as { data: Map<string, unknown> }).data.keys()].filter((k) => k.startsWith(start));
const claims = () => keys("nl:free:claim:");
const notes = () => keys("nl:erase:");
/** Whether any of the month's orders is still held for a copy on its way (lib/order-admission.ts). */
const held = async () => (await Promise.all(keys("nl:orders:open:").map(async (key) => (await real([["HVALS", key]]))[0] as string[]))).flat().some((n) => Number(n) > 0);

let asked = 0;
async function shop(): Promise<{ store: Store; product: Listing }> {
  redis.clear();
  mail.configure();
  await claimHandle(OWNER, "harbor", "Harbor Kitchen", "");
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_Free0001", subscriptionId: "sub_Free0001", active: true, period: paidPeriod() });
  const made = await addProduct(OWNER, "Pantry Guide", "", "0", null);
  if (!made.ok) throw new Error("setup");
  await setProductLink(OWNER, made.product.id, "https://example.com/pantry-guide.pdf");
  const store = (await storeForEmail(OWNER))!;
  return { store, product: (await readListing(store, made.product.id))! };
}

/** One request, and how many emails went out for it. */
async function ask(at: { store: Store; product: Listing }, email: string): Promise<[string, number]> {
  asked += 1;
  const sent = mail.ses.length;
  console.error = () => {};
  try {
    const answer = await requestCopy({ ...at, email, consent: false, ip: `192.0.2.${asked}`, origin: "https://example.com" }).catch(() => "threw");
    return [answer, mail.ses.length - sent];
  } finally {
    console.error = told;
  }
}

/** A deletion's mark, as written that many seconds ago. */
const mark = (store: Store, email: string, ago = 0) => real([suppressCommand(store.listId!, email, Math.floor(Date.now() / 1000) - ago)]);

/** The whole of a deletion as far as it reaches this: the mark first, then the records noted. */
async function erase(store: Store, email: string): Promise<number> {
  await mark(store, email);
  return forgetNoted(store.statsId, email);
}

/** Runs `work` once, just before the first pipeline that `when` picks. */
const once = (when: (c: Commands) => boolean, work: () => Promise<unknown>) => {
  meet = async (commands) => {
    if (!when(commands)) return undefined;
    meet = null;
    await work();
    return undefined;
  };
};

async function main(): Promise<void> {
  const BUYER = "buyer@example.com";

  part("The person is deleted while the request runs");
  for (const [label, when] of [
    ["before its record is written", isWrite],
    ["after it is written, and before it is kept", isKeep],
  ] as const) {
    const at = await shop();
    once(when, () => erase(at.store, BUYER));
    is(`${label}: nothing is sent, and the month's place is given back`, [...(await ask(at, BUYER)), await held()], ["error", 0, false]);
    is(`${label}: no record, no note of one, and nothing for a second deletion to find`, [claims(), notes().length, await forgetNoted(at.store.statsId, BUYER)], [[], 0, 0]);
  }
  {
    const at = await shop();
    await mark(at.store, BUYER, 5);
    once(isWrite, () => forgetNoted(at.store.statsId, BUYER));
    is("a request that began after the deletion's mark, and before its end: nothing is sent or left", [...(await ask(at, BUYER)), claims()], ["error", 0, []]);
    await mark(at.store, BUYER, ERASURE_SECONDS - 60);
    let wrote = 0;
    const scripts = redis.scriptCalls;
    meet = async (commands) => { wrote += commands.length; if (isWrite(commands)) wrote += 1_000; return undefined; };
    is("they ask while a deletion may still be running: the same", [...(await ask(at, BUYER)), claims()], ["error", 0, []]);
    meet = null;
    is("and nothing is held or written for it: ten commands at the most", wrote + redis.scriptCalls - scripts <= 10, true);
    await mark(at.store, BUYER, ERASURE_SECONDS - 10);
    const clock = Date.now;
    once(isWrite, async () => { Date.now = () => clock() + 30_000; });
    is("a request that takes half a minute, begun while it may still be running: the same", [...(await ask(at, BUYER)), claims()], ["error", 0, []]);
    Date.now = clock;
    await mark(at.store, BUYER, ERASURE_SECONDS + 60);
    is("and after that: sent, and kept", [await ask(at, BUYER), claims().length], [["sent", 1], 1]);
  }

  part("An answer that does not come");
  const lost = async (when: (c: Commands) => boolean, landed = false) => {
    const at = await shop();
    let written = false;
    meet = async (commands) => {
      written ||= isWrite(commands);
      if (!written || !when(commands)) return undefined;
      if (landed) await real(commands);
      throw new Error("synthetic Redis timeout");
    };
    const answer = await ask(at, BUYER);
    meet = null;
    const [claim] = claims();
    const life = claim ? ((await real([["TTL", claim]]))[0] as number) : 0;
    return [...answer, life, await held()];
  };
  const none = ["error", 0, 0, false];
  is("to the record's own write: nothing sent or left, and the month's place is given back", await lost(isWrite), none);
  is("to the same, which was made", await lost(isWrite, true), none);
  is("to the mark read again", await lost(isMark), none);
  is("to the keeping of the record", await lost(isKeep), none);
  is("to the same, which was made", await lost(isKeep, true), none);
  {
    let at = await shop();
    for (const answer of [[-1], [null], ["0"], []]) {
      at = await shop();
      meet = async (commands) => (isMark(commands) ? answer : undefined);
      is(`the mark answered ${JSON.stringify(answer)}: nothing sent or left`, [...(await ask(at, BUYER)), claims()], ["error", 0, []]);
      let written = false;
      meet = async (commands) => { written ||= isWrite(commands); return written && isMark(commands) ? answer : undefined; };
      is("and when it is read again: the same, and the place is given back", [...(await ask(at, BUYER)), claims(), await held()], ["error", 0, [], false]);
    }
    meet = async (commands) => (isKeep(commands) ? real(commands).then(() => [null]) : undefined);
    is("the record kept, and that answered with nothing: nothing sent or left", [...(await ask(at, BUYER)), claims()], ["error", 0, []]);
    meet = null;
  }
  {
    const at = await shop();
    once(isWrite, () => erase(at.store, BUYER).then(() => { meet = async (c) => { if (isDelete(c)) throw new Error("synthetic Redis timeout"); return undefined; }; }));
    const answer = await ask(at, BUYER);
    meet = null;
    const [claim] = claims();
    is("to taking the record back: it goes in a minute all the same, and the place is given back", [...answer, ((await real([["TTL", claim]]))[0] as number) <= 60, await held()], ["error", 0, true, false]);
  }

  part("Nobody deleted meanwhile");
  const at = await shop();
  is("the link is sent, and its record kept for its seven days", [await ask(at, BUYER), await real([["TTL", claims()[0]]])], [["sent", 1], [CLAIM_TTL_SECONDS]]);
  is("a deletion that comes later finds it by its note", [await erase(at.store, BUYER), claims()], [1, []]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
