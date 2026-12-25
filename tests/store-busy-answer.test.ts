/**
 * A studio write whose store stays locked by another write past its wait is answered "busy", to try again, never as
 * a fault (issue #5954). withStore (lib/store.ts) throws StoreBusyError and writes nothing; POST /api/store/file/attach
 * caught it with every other error and answered 500 "server_error", which a creator reads as something broken. Now
 * lib/store-request.ts storeWriteFailed answers it 409 "busy" with STORE_BUSY_MESSAGE (lib/store-busy-words.ts), and the
 * studio's product editor shows those words, imported from the same module; any other failure is still logged and
 * answered 500.
 *
 * The store's lock is held for real, by another token in the stand-in, past the person's wait
 * (STUDIO_STORE_LOCK_WAIT_MS), so the route's own tries all find it taken. Synthetic store, the tests' in-memory Redis.
 */
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { addProduct, claimHandle, ensureStatsId, ownerKey, setProductHidden, storeForEmail } from "@/lib/store";
import { readDelivery } from "@/lib/catalog";
import { storeWriteFailed } from "@/lib/store-request";
import { STORE_BUSY_MESSAGE } from "@/lib/store-busy-words";
import { STUDIO_STORE_LOCK_WAIT_MS } from "@/lib/store-lock-wait";
import { POST as attach } from "@/app/api/store/file/attach/route";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.NIMBUS_DATA_KEY ??= "tests-only-not-a-real-deployment-secret";
const logged: string[] = [];
console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));

const OWNER = "store-busy@example.com";
const post = (session: string, body: unknown) =>
  new NextRequest("https://marktmorgen.com/api/store/file/attach", {
    method: "POST",
    headers: { host: "marktmorgen.com", origin: "https://marktmorgen.com", "content-type": "application/json", cookie: `${SESSION_COOKIE}=${session}` },
    body: JSON.stringify(body),
  });

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "store-busy", "Store Busy", "");
  await ensureStatsId(OWNER);
  const made = await addProduct(OWNER, "Guide", "", "20", null);
  if (!made.ok) throw new Error("no product");
  // A draft, so taking its file off is not refused as its last delivery.
  await setProductHidden(OWNER, made.product.id, true);
  const session = await openSession(OWNER);
  const lockKeys = () => redis.keys().filter((k) => k.startsWith("nl:store:lock:"));
  const owner = await ownerKey(OWNER);
  // The store's record and the product's, as written.
  const record = async () => JSON.stringify([redis.run(["GET", owner]), await readDelivery((await storeForEmail(OWNER))!, made.product.id)]);

  part("Control: with the store's lock free, taking the file off is done");
  is("done", (await attach(post(session, { id: made.product.id, detach: true }))).status, 200);
  is("and no lock is left behind", lockKeys(), []);

  part("Another write holds the store's lock past the wait");
  // The lock withStore takes (lib/store.ts lockKeyOf): the store's record's key, under "lock".
  const lockKey = owner.replace("nl:store:owner:", "nl:store:lock:");
  redis.run(["SET", lockKey, "another-write", "EX", "15"]);
  const before = await record();
  const lines = logged.length;
  const started = Date.now();
  const response = await attach(post(session, { id: made.product.id, detach: true }));
  const waited = Date.now() - started;
  const body = (await response.json()) as { ok?: boolean; error?: string; message?: string };
  is("answered 409 'busy', not 500 'server_error'", [response.status, body.ok, body.error], [409, false, "busy"]);
  is("with the words to try again", body.message, STORE_BUSY_MESSAGE);
  is("after waiting for the lock, no longer than the person's wait and its last sleep", waited >= 500 && waited <= STUDIO_STORE_LOCK_WAIT_MS + 1_000, true);
  is("nothing was written", await record(), before);
  is("the other write's lock is untouched", redis.run(["GET", lockKey]), "another-write");
  is("and a busy store is not logged as a failure", logged.slice(lines).some((line) => line.startsWith("attaching a file failed")), false);
  redis.run(["DEL", lockKey]);
  is("once it is free, the same press is done", (await attach(post(session, { id: made.product.id, detach: true }))).status, 200);

  part("Any other failure is still a fault, in the log");
  const other = storeWriteFailed(new Error("synthetic"), "saving something");
  is("500 'server_error'", [other.status, ((await other.json()) as { error?: string }).error], [500, "server_error"]);
  is("logged under what failed", logged.some((line) => line.startsWith("saving something failed")), true);

  part("The product editor shows the route's words for 'busy', from the one module both import");
  const editor = readFileSync("components/product-editor.tsx", "utf8");
  is("it maps 'busy' to STORE_BUSY_MESSAGE, imported from lib/store-busy-words.ts", [/import \{ STORE_BUSY_MESSAGE \} from "@\/lib\/store-busy-words";/.test(editor), /\n  busy: STORE_BUSY_MESSAGE,\n/.test(editor)], [true, true]);
  is("and reads the answer by its error, not its status, so a 409 'busy' is never taken for another 409", /response\.status|status === 409/.test(editor.slice(editor.indexOf("async function attach("), editor.indexOf("async function upload("))), false);
  const words = readFileSync("lib/store-busy-words.ts", "utf8");
  is("that module imports nothing, so a page can import it", /^\s*import /m.test(words), false);

  done();
}

main().catch((error: unknown) => {
  process.stderr.write(`${String(error)}\n`);
  process.exit(1);
});
