/**
 * Two stores never share the folders named from an address (#6025). A store that moves to another address leaves its
 * files in the old one's folders: until 31 December 2026 a second store could start at the old address, and when it
 * closed those folders were emptied, and the store that had moved, alive and paid for, lost its files.
 *
 * Synthetic stores, in-memory Redis and file stores.
 */
import { NextRequest } from "next/server";
import { claimHandle, closeStoreRecord, moveAccount, ownerKey, storeFolder, storeForEmail } from "@/lib/store";
import { createHash } from "node:crypto";
import { POST as tapMove } from "@/app/api/auth/move/route";
import { POST as claim } from "@/app/api/store/claim/route";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { type Batched, walkPage } from "@/lib/closed-store-data";
import { UnknownReplyError } from "@/lib/redis-reply";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const OLD = "maker@example.test";
const NEW = "maker-new@example.test";
const OTHER = "other@example.test";
const hex = (value: string) => createHash("sha256").update(value).digest("hex");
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
  for (const answer of [null, "x", -1, ["x"]] as const) {
    is(`starting a store, the list answering ${JSON.stringify(answer)}`, await answering(answer, () => start(OLD, "second-maker")), "unknown");
    is("moving one there", await answering(answer, () => move(OTHER, OLD)), "unknown");
  }
  for (const answer of [null, "x", -1, 2]) {
    redis.pipeline = async (batch: (string | number)[][]) => (await pipe(batch)).map((reply, i) => (batch[i][0] === "SISMEMBER" && batch[i][1] === list ? answer : reply));
    is(`moving one there, whether it is the one that left answering ${JSON.stringify(answer)}`, await move(OTHER, OLD), "unknown");
    redis.pipeline = pipe;
  }
  is("nothing moved and nothing was made", [await where(OLD), await where(OTHER), await one("EXISTS", "nl:store:handle:second-maker")], [null, "other-maker", 0]);
  await fresh();
  for (const answer of [null, "OK", 2]) is(`leaving, written down with the answer ${JSON.stringify(answer)}: the store stays`, [await answering(answer, () => move(OLD, NEW)), await where(OLD), await where(NEW)], ["unknown", "first-maker", null]);
  is("the list names it, and it is still there: it moves", await move(OLD, NEW), "moved");
  const sid = (await storeForEmail(NEW))!.sid;
  // The move's last step half written: the id still leads to the old address, where there is no record any more.
  await one("SET", `nl:store:id:${sid}`, OLD);
  is("a store whose id leads nowhere still exists", await start(OLD, "second-maker"), "left");
  await one("SET", `nl:store:id:${sid}`, NEW);
  await one("DEL", `nl:store:id:${sid}`);
  await one("LPUSH", `nl:store:id:${sid}`, "x");
  is("nor is what is kept under its id ever asked", await start(OLD, "second-maker"), "left");

  part("Was RED: a refused move whose ways in did not go back is never \"Nothing was changed\"");
  await fresh();
  await move(OLD, NEW);
  await start(OTHER, "other-maker");
  const [KEYED, ASKING] = ["keyed@example.test", "asking@example.test"];
  let down = false;
  const tapped = async (broken: boolean, from = OTHER, to = OLD) => {
    const asking = await openSession(from);
    const token = hex(`address-left-${broken}-${to}`);
    await pipe([["SET", `nl:auth:move:${hex(`nimbus-auth-move:${token}`).slice(0, 40)}`, JSON.stringify({ from, to, session: asking }), "EX", 900]]);
    let refused = false;
    redis.pipeline = async (batch: (string | number)[][]) => {
      if (batch.some((command) => command[1] === list)) refused = true;
      // The other address gets its own way in once the move began: it had none when the route asked.
      if (to === KEYED && !refused && batch.some((command) => command.some((word) => String(word).startsWith("nl:auth:move-broken:")))) {
        refused = true;
        await pipe([["SET", `nl:pk:drop:${hex(`nimbus-passkey-drop:${to}`).slice(0, 40)}`, JSON.stringify({ ids: ["cred-gone"], at: Date.now() + 86_400_000, told: 0 })]]);
      }
      if (down && batch.some((command) => command[0] === "EVAL" && String(command[1]).includes("fenced-set:v1") && command.some((word) => String(word).startsWith("nl:pk:cred:")))) throw new Error("down for a while");
      // From the refusal on, the old address's sessions cannot be read, so they are not logged out.
      if (broken && refused && batch.some((command) => command[0] === "SMEMBERS" && String(command[1]).startsWith("nl:auth:sessions:"))) throw new Error("down for a while");
      return pipe(batch);
    };
    const body = new URLSearchParams({ token }).toString();
    const headers = { "content-type": "application/x-www-form-urlencoded", origin: "https://marktmorgen.com", host: "marktmorgen.com" };
    const answer = await tapMove(new NextRequest("https://marktmorgen.com/api/auth/move", { method: "POST", headers, body })).finally(() => { redis.pipeline = pipe; });
    return new URL(answer.headers.get("location") ?? "").searchParams.get("status");
  };
  is("everything back: said as another store's address", await tapped(false), "move-left");
  // An address with its own passkeys (here, a removal waiting) refuses the ways in before the store is looked at.
  await start(ASKING, "asking-maker");
  const keyed = `nl:pk:drop:${hex(`nimbus-passkey-drop:${KEYED}`).slice(0, 40)}`;
  is("an address with its own ways in, everything back", await tapped(false, ASKING, KEYED), "move-has-login");
  is("(they were there only once the move began)", await one("DEL", keyed), 1);
  is("the same, and not everything back", await tapped(true, ASKING, KEYED), "move-busy");
  is("not everything back: an account in the middle of a move", await tapped(true), "move-busy");
  is("its store stays", await where(OTHER), "other-maker");
  // A passkey that began to move and could not be put back (lib/passkeys.ts MoveSplitError), everything else in its place.
  const SPLIT = "split@example.test";
  await start(SPLIT, "split-maker");
  await pipe([["SET", `nl:pk:${hex(`nimbus-passkeys:${SPLIT}`).slice(0, 40)}`, JSON.stringify([{ id: "cred-split", publicKey: "p", counter: 0, transports: ["internal"], name: "Key", createdAt: new Date(0).toISOString(), lastUsedAt: new Date(0).toISOString(), synced: true }])]]);
  down = true;
  is("a passkey that could not be put back: an account in the middle of a move", await tapped(false, SPLIT, "split-new@example.test"), "move-busy");
  down = false;

  part("However many stores left an address, it is two counts and no list");
  await fresh();
  await pipe([["SADD", list, ...Array.from({ length: 40 }, (_, i) => hex(`closed-${i}`).slice(0, 32))]]);
  const sent: string[] = [];
  redis.pipeline = async (batch: (string | number)[][]) => {
    sent.push(...batch.filter((command) => command[1] === list).map((command) => String(command[0])));
    return pipe(batch);
  };
  is("leaving it, starting there, moving there", [await move(OLD, NEW), await start(OTHER, "other-maker"), await start(OLD, "second-maker"), await move(OTHER, OLD)], ["moved", "made", "left", "left"]);
  redis.pipeline = pipe;
  is("the commands on its list", sent, ["SADD", "SCARD", "SCARD", "SISMEMBER"]);
  await fresh();
  await move(OLD, NEW);

  part("Once the store that left is deleted, and the daily walk took it out, the address is free");
  const gone = (await storeForEmail(NEW))!;
  const id = gone.sid;
  const ids = await one("SMEMBERS", list);
  is("its id is in the address's list", ids, [id]);
  await closeStoreRecord(gone);
  is("its record is gone", await where(NEW), null);
  is("its files may still be there: not yet", await start(OLD, "second-maker"), "left");
  const entry: Batched = { ref: NEW, email: NEW, sid: id, statsId: null, name: "", handle: gone.handle, handles: [gone.handle], marks: [id], endedAt: 0, at: 0 };
  const owners = { byMark: new Map([[id, NEW]]), byHandle: new Map<string, string>(), byRef: new Map([[NEW, NEW]]) };
  for (const odd of [null, "1", 2]) {
    redis.pipeline = async (batch: (string | number)[][]) => (batch[0]?.[0] === "SREM" ? [odd] : pipe(batch));
    const read = await walkPage([list], new Map([[NEW, entry]]), owners).then(() => "read", () => "again");
    redis.pipeline = pipe;
    is(`an answer that does not say it is out (${JSON.stringify(odd)}): the page is not done`, [read, await one("SCARD", list)], ["again", 1]);
  }
  await walkPage([list], new Map([[NEW, entry]]), owners);
  is("and the walk takes the id out: nothing of it is kept", await one("EXISTS", list), 0);
  is("a store starts there", await start(OLD, "second-maker"), "made");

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
