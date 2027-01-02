/**
 * #4800 (Codex V, transcribed by Claude 2): a buyer-page search token holds the address in plain text for an hour. Its
 * deletion after an erasure did not read Redis's reply, so any reply was taken as done, and the route said the erasure
 * was complete with the token kept. The token is now written over with the erasure's answer, without the address
 * (keepErasedAnswer, #4868), and only one exact OK is done; any other throws UnknownReplyError. Synthetic Redis only; a
 * fictional address.
 */
import { readFileSync } from "node:fs";
import { addressForToken, findToken, keepErasedAnswer } from "@/lib/buyer-profile";
import { UnknownReplyError } from "@/lib/redis-reply";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const STORE = { sid: "s".repeat(32) };
const EMAIL = "find-me@example.test";
const real = redis.pipeline.bind(redis);

async function forgetWith(reply: unknown[] | null): Promise<{ said: string; kept: boolean }> {
  redis.clear();
  const token = await findToken(STORE, EMAIL);
  if (!token) throw new Error("no token");
  redis.pipeline = (async (batch) => {
    if (reply !== null && batch[0]?.[0] === "SET") return reply;
    return real(batch);
  }) as typeof redis.pipeline;
  let said: string;
  try {
    await keepErasedAnswer(STORE, token, { records: 1, notes: [] });
    said = "done";
  } catch (error) {
    said = error instanceof UnknownReplyError ? "unknown" : `other: ${String(error)}`;
  } finally {
    redis.pipeline = real;
  }
  return { said, kept: (await addressForToken(STORE, token)) === EMAIL };
}

async function main(): Promise<void> {
  part("Control: the real write takes the address out of the token");
  is("done, and the address is gone", await forgetWith(null), { said: "done", kept: false });
  part("An exact OK is done");
  is("OK is done", (await forgetWith(["OK"])).said, "done");
  part("Any other reply is unknown: the erasure is never said complete on it");
  for (const [what, reply] of [["no reply", []], ["other text", ["QUEUED"]], ["a count", [1]], ["an extra reply", ["OK", "OK"]], ["null", [null]]] as [string, unknown[]][]) {
    is(`${what}: unknown`, (await forgetWith(reply)).said, "unknown");
  }
  part("The buyer page's erase: a token not confirmed replaced is a part not finished, to be pressed again");
  const route = readFileSync("app/api/store/person/route.ts", "utf8");
  const erase = route.slice(route.indexOf('if (body.action === "erase")'), route.indexOf("const store = guarded.store.statsId"));
  is("the token's write is caught, never a crash nor \"complete\"", /try\s*\{\s*await keepErasedAnswer\([^;]*\);\s*\}\s*catch/.test(erase), true);
  is("and answered as incomplete, naming the part, for the same retry the erasure's own parts get", /error: "incomplete", failed: \["lib\/buyer-profile\.ts"\]/.test(erase), true);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
