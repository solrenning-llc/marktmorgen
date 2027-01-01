/**
 * Two stores never share the folders named from an address (#6025). A store that moves to another address leaves its
 * files in the old one's folders: until 31 December 2026 a second store could start at the old address, and when it
 * closed those folders were emptied, and the store that had moved, alive and paid for, lost its files.
 *
 * Synthetic stores, in-memory Redis and file stores.
 */
import { NextRequest } from "next/server";
import { claimHandle, closeStoreRecord, moveAccount, ownerKey, storeFolder, storeForEmail } from "@/lib/store";
import { POST as claim } from "@/app/api/store/claim/route";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { type Batched, walkPage } from "@/lib/closed-store-data";
import { UnknownReplyError } from "@/lib/redis-reply";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const OLD = "maker@example.test";
const NEW = "maker-new@example.test";
const OTHER = "other@example.test";
const pipe = redis.pipeline.bind(redis);
const one = async (...command: (string | number)[]) => (await pipe([command]))[0];

async function main(): Promise<void> {
  const list = `nl:store:left:${await storeFolder(OLD)}`;
  const start = (email: string, handle: string) => claimHandle(email, handle, "A store", "").then((made) => (made.ok ? "made" : made.reason), (error) => (error instanceof UnknownReplyError ? "unknown" : String(error)));
  const move = (from: string, to: string) => moveAccount(from, to).then((done) => (done.ok ? "moved" : done.reason), (error) => (error instanceof UnknownReplyError ? "unknown" : String(error)));
  const where = async (email: string) => (await storeForEmail(email))?.handle ?? null;
  /** The database answering something else to the commands on the old address's list. */
  const answering = async <T>(answer: unknown, body: () => Promise<T>): Promise<T> => {
    redis.pipeline = async (batch: (string | number)[][]) => (await pipe(batch)).map((reply, i) => (batch[i][1] === list ? answer : reply));
    try {
      return await body();
    } finally {
      redis.pipeline = pipe;
    }
  };
  const fresh = async () => {
    redis.clear();
    is("the first store, at its first address", await start(OLD, "first-maker"), "made");
  };

  part("Was RED: no store starts where a living store's files are");
  await fresh();
  is("it moves", await move(OLD, NEW), "moved");
  is("a second store does not start at the address it left", await start(OLD, "second-maker"), "left");
  is("nothing was made, and the name is free", [await one("EXISTS", await ownerKey(OLD)), await one("EXISTS", "nl:store:handle:second-maker")], [0, 0]);
  is("the name can be taken from another address", await start(OTHER, "second-maker"), "made");

  part("Was RED: nor moves there");
  is("another store does not move to the address it left", await move(OTHER, OLD), "left");
  is("and stays where it is", [await where(OTHER), await where(OLD)], ["second-maker", null]);
  is("the store that left may go back", await move(NEW, OLD), "moved");
  is("to its own files", [await where(OLD), await where(NEW)], ["first-maker", null]);
  is("and the address it came from is not another store's either", await start(NEW, "third-maker"), "left");
  is("it may leave again", await move(OLD, NEW), "moved");
  is("a third address, and the first two are still its own", [await move(NEW, "maker-third@example.test"), await start(OLD, "third-maker"), await start(NEW, "third-maker")], ["moved", "left", "left"]);

  part("A move that is refused, or stops, leaves the store its address");
  await fresh();
  is("another store", await start(OTHER, "other-maker"), "made");
  is("a move to an address with a store", await move(OLD, OTHER), "taken");
  is("the store is there, and a second one is refused as before", [await where(OLD), await start(OLD, "second-maker")], ["first-maker", "already"]);
  is("and it moves to a free one later", await move(OLD, NEW), "moved");

  part("An answer that does not read is never \"free\", and never \"written down\"");
  for (const answer of [null, "x", 7, ["x"]] as const) {
    is(`starting a store, the list answering ${JSON.stringify(answer)}`, await answering(answer, () => start(OLD, "second-maker")), "unknown");
    is("moving one there", await answering(answer, () => move(OTHER, OLD)), "unknown");
  }
  is("nothing moved and nothing was made", [await where(OLD), await where(OTHER), await one("EXISTS", "nl:store:handle:second-maker")], [null, "other-maker", 0]);
  await fresh();
  for (const answer of [null, "OK", 2]) is(`leaving, written down with the answer ${JSON.stringify(answer)}: the store stays`, [await answering(answer, () => move(OLD, NEW)), await where(OLD), await where(NEW)], ["unknown", "first-maker", null]);
  is("the list names it, and it is still there: it moves", await move(OLD, NEW), "moved");
  const sid = (await storeForEmail(NEW))!.sid;
  const kept = await one("GET", await ownerKey(NEW));
  await one("SET", await ownerKey(NEW), "{");
  is("the record of the store that left does not read", await start(OLD, "second-maker"), "unknown");
  await one("SET", await ownerKey(NEW), String(kept));

  {
    // A move that ends between the two reads: the id still led to the old address, and the record is no longer there.
    let stale = true;
    redis.pipeline = async (batch: (string | number)[][]) => (await pipe(batch)).map((reply, i) => (stale && batch[i][1] === `nl:store:id:${sid}` ? ((stale = false), OLD) : reply));
    is("the store that left is found at its new address when the first look misses it", [await start(OLD, "second-maker"), stale], ["left", false]);
    redis.pipeline = pipe;
  }

  part("Once the store that left is gone, the address is free");
  const gone = (await storeForEmail(NEW))!;
  is("its id is in the address's list", await one("SMEMBERS", list), [sid]);
  await closeStoreRecord(gone);
  is("its record is gone", await where(NEW), null);
  is("a store starts there", await start(OLD, "second-maker"), "made");
  const entry: Batched = { ref: NEW, email: NEW, sid, statsId: null, name: "", handle: gone.handle, handles: [gone.handle], marks: [sid], endedAt: 0, at: 0 };
  const owners = { byMark: new Map([[sid, NEW]]), byHandle: new Map<string, string>(), byRef: new Map([[NEW, NEW]]) };
  await walkPage([list], new Map([[NEW, entry]]), owners);
  is("and the walk takes the id out: nothing of it is kept", await one("EXISTS", list), 0);

  part("What the creator is told");
  await fresh();
  await move(OLD, NEW);
  const session = await openSession(OLD);
  const answer = await claim(
    new NextRequest("https://marktmorgen.com/api/store/claim", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://marktmorgen.com", host: "marktmorgen.com", cookie: `${SESSION_COOKIE}=${session}` },
      body: JSON.stringify({ handle: "second-maker", name: "Second", bio: "" }),
    }),
  );
  is("the form's answer", [answer.status, ((await answer.json()) as { error?: string }).error], [409, "left"]);
  done();
}

void main();
