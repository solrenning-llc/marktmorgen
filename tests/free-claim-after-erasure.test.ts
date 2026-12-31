/**
 * A request for a free copy that began before the person was deleted from the store leaves nothing of them behind
 * (#4683): neither the emailed link's record, which holds their address, nor the note of it. Somebody deleted before
 * may ask again. The real requestCopy over the in-memory Redis, with a stand-in for the mail provider; synthetic.
 */
import { readListing, type Listing } from "@/lib/catalog";
import { forgetNoted } from "@/lib/erasure-index";
import { CLAIM_TTL_SECONDS, requestCopy } from "@/lib/free";
import { liftCommand, suppressCommand } from "@/lib/suppression";
import { addProduct, claimHandle, ensureListId, ensureStatsId, setProductLink, setSubscription, storeForEmail, type Store } from "@/lib/store";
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
const isMark = (c: Commands) => has(c, "HGET", "nl:erased:");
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

/** The whole of a deletion as far as it reaches this: the mark first, then the records noted. */
async function erase(store: Store, email: string): Promise<number> {
  await real([suppressCommand(store.listId!, email)]);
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
    is(`${label}: they may ask again`, [await ask(at, BUYER), claims().length], [["sent", 1], 1]);
  }

  part("An answer that does not come");
  const lost = async (when: (c: Commands) => boolean, skip = 0) => {
    const at = await shop();
    let left = skip;
    meet = async (commands) => {
      if (when(commands) && (left -= 1) < 0) throw new Error("synthetic Redis timeout");
      return undefined;
    };
    const answer = await ask(at, BUYER);
    meet = null;
    const [claim] = claims();
    const life = claim ? ((await real([["TTL", claim]]))[0] as number) : 0;
    return [...answer, life <= 60];
  };
  is("the mark, as the request begins: nothing written or sent", await lost(isMark), ["threw", 0, true]);
  is("the mark, once the record is written: nothing sent, and the record goes in a minute", await lost(isMark, 1), ["threw", 0, true]);
  {
    const at = await shop();
    meet = async (commands) => (isMark(commands) ? [12] : undefined);
    is("a mark that is no second: nothing written or sent", [...(await ask(at, BUYER)), claims()], ["threw", 0, []]);
    meet = null;
  }
  is("the keeping of the record: the same", await lost(isKeep), ["threw", 0, true]);
  {
    const at = await shop();
    once(isWrite, () => erase(at.store, BUYER).then(() => { meet = async (c) => { if (isDelete(c)) throw new Error("synthetic Redis timeout"); return undefined; }; }));
    const answer = await ask(at, BUYER);
    meet = null;
    const [claim] = claims();
    is("the deletion of the record: it goes in a minute all the same", [...answer, ((await real([["TTL", claim]]))[0] as number) <= 60], ["threw", 0, true]);
  }

  part("Nobody deleted meanwhile");
  const at = await shop();
  is("the link is sent, and its record kept for its seven days", [await ask(at, BUYER), await real([["TTL", claims()[0]]])], [["sent", 1], [CLAIM_TTL_SECONDS]]);
  is("a deletion that comes later finds it by its note", [await erase(at.store, BUYER), claims()], [1, []]);
  is("somebody deleted before asks again: sent, and kept", [await ask(at, BUYER), claims().length], [["sent", 1], 1]);
  await erase(at.store, BUYER);
  once(isWrite, () => real([liftCommand(at.store.listId!, BUYER)]));
  is("their earlier deletion is lifted meanwhile, by their yes at another link: sent, and kept", [await ask(at, BUYER), claims().length], [["sent", 1], 1]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
