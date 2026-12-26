/**
 * The copy of a person's data reads their community posts and comments exactly (#5501). A trace, a list of posts, a
 * post, a comment or a post's comments answered in a shape their command cannot give read as "none", so the copy left
 * the person's own words out and said it was complete. Now the copy fails and is asked for again; what is confirmed
 * not there (null, or an empty list) is still nothing. Both readers are held: the member's own trace, and the whole
 * community, for posts from before the trace began. Synthetic data, in-memory Redis only.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { addComment, createPost, memberTraces } from "@/lib/community";
import { TRACED_SINCE } from "@/lib/community-trace";
import { UnknownReplyError } from "@/lib/redis-reply";
import { claimHandle, ensureListId, ensureStatsId, setCommunity, setSubscription, storeForEmail } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";

const OWNER = "copyreadsowner@example.com";
const ADA = "adakey00000000000000000000000001";
type Batch = (string | number)[][];
const real = redis.pipeline.bind(redis);
const realNow = Date.now;

/** The person's copy, each reply to `op` changed by `answer`; says how many were. */
async function copied(id: string, op: string, answer: (reply: unknown) => unknown) {
  let hit = 0;
  redis.pipeline = (async (batch: Batch) => (await real(batch)).map((reply, i) => (batch[i][0] === op && !String(batch[i][1]).startsWith("nl:community:cfg") ? (hit++, answer(reply)) : reply))) as typeof redis.pipeline;
  try {
    return { copy: await memberTraces(id, ADA), hit };
  } catch (error) {
    assert.ok(error instanceof UnknownReplyError, String(error));
    return { copy: null, hit };
  } finally {
    redis.pipeline = real;
  }
}

/** A community where Ada wrote a post and a comment under it, at `at` seconds. */
async function world(at: number): Promise<string> {
  redis.clear();
  await claimHandle(OWNER, "copyreads", "Copy Reads", "");
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_CopyReads1", subscriptionId: "sub_CopyReads1", active: true, period: paidPeriod() });
  await setCommunity(OWNER, true);
  const store = (await storeForEmail(OWNER))!;
  const id = store.community!.id;
  Date.now = () => at * 1000;
  try {
    const made = await createPost(id, { space: "", author: ADA, title: "Hello", text: "Ada's post", img: null, kind: "post", poll: null }, store);
    if (!made.ok) throw new Error("no post");
    const said = await addComment(id, made.post.id, { parent: "", author: ADA, text: "Ada's comment" }, store);
    if (!said.ok) throw new Error("no comment");
  } finally {
    Date.now = realNow;
  }
  return id;
}
const words = (copy: Awaited<ReturnType<typeof memberTraces>> | null) => copy && [copy.posts.map((p) => p.text), copy.comments.map((c) => c.text)];

const READS: [string, number, [string, unknown[]][]][] = [
  ["her own trace", TRACED_SINCE + 86_400, [["ZRANGEBYSCORE", [null, 0, [1], {}]], ["SMEMBERS", [null, 0, "p:1", [1], {}]], ["GET", [0, [], {}]], ["HGET", [0, [], {}]]]],
  ["the whole community", TRACED_SINCE - 86_400, [["ZRANGEBYSCORE", [null, 0, [1], {}]], ["ZREVRANGE", [null, 0, "1", [1], {}]], ["GET", [0, [], {}]], ["HGETALL", [null, 0, "text", ["one"], [1, 2], { one: 1 }]]]],
];
for (const [reader, at, reads] of READS) {
  test(`read from ${reader}: her post and her comment are in the copy`, async () => {
    assert.deepEqual(words(await memberTraces(await world(at), ADA)), [["Ada's post"], ["Ada's comment"]]);
  });
  for (const [op, shapes] of reads) {
    for (const shape of shapes) {
      test(`read from ${reader}: ${op} answered ${JSON.stringify(shape)} makes the copy fail`, async () => {
        const { copy, hit } = await copied(await world(at), op, () => shape);
        assert.equal(words(copy), null);
        assert.ok(hit > 0, `the copy read ${op}`);
      });
    }
  }
}

test("read from her own trace: her post answered in another shape, after the oldest one was read, makes the copy fail", async () => {
  let gets = 0;
  const { copy, hit } = await copied(await world(TRACED_SINCE + 86_400), "GET", (reply) => (++gets > 1 ? 0 : reply));
  assert.equal(words(copy), null);
  assert.equal(hit, 2, "the oldest post, then hers; the whole community was not read");
});

test("a post or a comment confirmed gone is left out", async () => {
  // A post that is gone is looked for in the whole community, and its comments went with it.
  assert.deepEqual(words((await copied(await world(TRACED_SINCE + 86_400), "GET", () => null)).copy), [[], []]);
  assert.deepEqual(words((await copied(await world(TRACED_SINCE + 86_400), "HGET", () => null)).copy), [["Ada's post"], []]);
  assert.deepEqual(words((await copied(await world(TRACED_SINCE - 86_400), "HGETALL", () => [])).copy), [["Ada's post"], []]);
});

test("a post's comments answered by name, as some Redis clients do, are read too", async () => {
  const named = (reply: unknown) => Object.fromEntries((reply as string[]).flatMap((field, i, all) => (i % 2 ? [] : [[field, all[i + 1]]])));
  assert.deepEqual(words((await copied(await world(TRACED_SINCE - 86_400), "HGETALL", named)).copy), [["Ada's post"], ["Ada's comment"]]);
});

test("a post's comments answered as an odd list, each of them a comment, make the copy fail: a field is missing", async () => {
  const texts = (reply: unknown) => (reply as string[]).filter((_, i) => i % 2 === 1).slice(0, 1);
  const { copy, hit } = await copied(await world(TRACED_SINCE - 86_400), "HGETALL", texts);
  assert.deepEqual([hit > 0, words(copy)], [true, null]);
});
