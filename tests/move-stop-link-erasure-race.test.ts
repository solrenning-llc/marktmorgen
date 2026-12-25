/**
 * #5167 (Codex G-20261119-0934, MEDIUM, personal data): a moved member's stop link (lib/checkout-recovery.ts,
 * moveStopLink) wrote its erasure notes, confirmed them, and only then the link, which holds the member's address for
 * 400 days. A person's deletion finishing between the two took the note, and the link written after it was left with
 * nothing to find it. The link is now kept only while the address is not deleted from the store, in one step
 * (lib/suppression.ts keepUnlessErased). Synthetic data; Redis is lib/redis-memory.ts.
 */
import { moveStopLink } from "@/lib/checkout-recovery";
import { notesKey } from "@/lib/erasure-index";
import { UnknownReplyError } from "@/lib/redis-reply";
import { type Store, claimHandle, ensureListId } from "@/lib/store";
import { suppressedKey, suppressionPrint } from "@/lib/suppression";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

type Commands = (string | number)[][];
const EMAIL = "Moved.Member@example.test";
const OWNER = "harbor-owner@example.test";
const LIST = "movestoplist0001";
const shop = (listId: string | null) => ({ statsId: "movestoprace0001", handle: "harbor", name: "Harbor Kitchen", listId }) as unknown as Store;
const links = () => redis.keys().filter((key) => key.startsWith("nl:recover:link:"));
const real = redis.pipeline.bind(redis);

/** Makes the link with `before` done just before the link's own write, and Redis answering `answer` to it when given. */
async function linkFor(store: Store, before: () => Promise<unknown>, answer?: unknown): Promise<string> {
  let writes = 0;
  redis.pipeline = (async (commands: Commands) => {
    if (!commands.some((c) => (c[0] === "SET" && String(c[1]).startsWith("nl:recover:link:")) || (c[0] === "EVAL" && String(c[3]).startsWith("nl:recover:link:")))) return real(commands);
    writes += 1;
    await before();
    return answer === undefined ? real(commands) : [answer];
  }) as typeof redis.pipeline;
  try {
    await moveStopLink(store, EMAIL);
    return `made ${writes}`;
  } catch (error) {
    return `${error instanceof UnknownReplyError ? "unknown" : "refused"} ${writes}`;
  } finally {
    redis.pipeline = real;
  }
}
const nothing = async () => undefined;

async function main(): Promise<void> {
  part("The person is deleted between the link's note and the link: no link, nothing to send");
  redis.clear();
  is("refused", await linkFor(shop(LIST), async () => {
    const index = notesKey("movestoprace0001", EMAIL.toLowerCase());
    const named = redis.run(["ZRANGEBYSCORE", index, "-inf", "+inf"]) as string[];
    is("control: the note was written first", named.length > 0, true);
    await real([["HSET", suppressedKey(LIST), suppressionPrint(LIST, EMAIL.toLowerCase()), "1"], ...named.map((key) => ["DEL", key]), ["DEL", index]]);
  }), "refused 1");
  is("no link with the address is left", links(), []);
  is("nor on a later try", [await linkFor(shop(LIST), nothing), links()], ["refused 1", []]);

  part("Somebody else deleted from the store changes nothing");
  redis.clear();
  await real([["HSET", suppressedKey(LIST), suppressionPrint(LIST, "other@example.test"), "1"]]);
  is("made", [await linkFor(shop(LIST), nothing), links().length], ["made 1", 1]);
  is("kept as long as before", Number(redis.run(["TTL", links()[0]])) > 399 * 86_400, true);
  const first = links()[0];
  is("made again: the same one", [await linkFor(shop(LIST), nothing), links()], ["made 1", [first]]);
  is("the email's page names it", (await moveStopLink(shop(LIST), EMAIL)).page.endsWith(first.slice("nl:recover:link:".length)), true);

  part("A store read before it had a list: who was deleted is asked on the one it has by then");
  redis.clear();
  await claimHandle(OWNER, "harborlist", "Harbor Kitchen", "");
  const now = (await ensureListId(OWNER))!;
  const stale = { ...now, listId: null } as Store;
  is("made, with nobody deleted", [await linkFor(stale, nothing), links().length], ["made 1", 1]);
  await real([["DEL", ...links()], ["HSET", suppressedKey(now.listId!), suppressionPrint(now.listId!, EMAIL.toLowerCase()), "1"]]);
  is("refused once they are, and nothing left", [await linkFor(stale, nothing), links()], ["refused 1", []]);
  redis.clear();
  is("no list to be had: nothing is written", [await linkFor(shop(null), nothing), links()], ["refused 0", []]);

  part("An answer that is not the script's own is not a link kept");
  redis.clear();
  for (const answer of [null, "OK", [0], [2], ["1"], 1]) is(JSON.stringify(answer), await linkFor(shop(LIST), nothing, answer), "unknown 1");
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
