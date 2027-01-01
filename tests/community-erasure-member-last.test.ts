/**
 * Deleting one person from a community (lib/community-erasure.ts), Claude 6 on #2957: the member's own record names
 * their handle and their unsubscribe token, and it is the only place that names them. It is deleted after the
 * handle and the token (the room's lines and the private messages come after it, #4670 and #4672), so when deleting either of those fails, the
 * record is still there for the retry, which then reaches what was left. Synthetic data only. Brought to #3095 from #2957 (Claude 4); the handle's step is this PR's
 * one compare-and-delete.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { forgetCommunityPerson } from "@/lib/community-erasure";
import { store as redis } from "./redis-stub";

type Command = (string | number)[];

const community = "0123456789abcdef0123456789abcdef";
const member = "fedcba9876543210fedcba9876543210";
const email = "fictional.member@example.test";
const handle = "fictionalmember";
const token = "0123456789abcdef0123456789abcdef01234567";
const membersKey = `nl:cm:${community}:m`;
const handlesKey = `nl:cm:${community}:h`;
const unsubKey = `nl:cm:unsub:${token}`;

const original = redis.pipeline;
const call = (c: Command[]) => original.call(redis, c);

async function seed() {
  redis.clear();
  // A whole record as lib/community.ts reads it exactly (its own yes or no on a mute and a removal).
  const record = { k: member, e: email, n: "Fictional Member", h: handle, dir: false, mail: true, at: 1, seen: 1, t: token, removed: false, muted: false };
  await call([
    ["HSET", membersKey, member, JSON.stringify(record)],
    ["HSET", handlesKey, handle, member],
    ["SET", unsubKey, JSON.stringify({ id: community, who: member })],
  ]);
}

/** Every command as the stand-in answers it, except one that fails as a provider error would. */
async function failing<T>(fails: (c: Command) => boolean, run: () => Promise<T>): Promise<T> {
  redis.pipeline = (async (commands: Command[]) => {
    if (commands.some(fails)) throw new Error("synthetic provider error");
    return call(commands);
  }) as typeof redis.pipeline;
  try {
    return await run();
  } finally {
    redis.pipeline = original;
  }
}

const kept = async () => {
  const [record, owner, unsub] = await call([["HGET", membersKey, member], ["HGET", handlesKey, handle], ["GET", unsubKey]]);
  return { record: record !== null, handle: owner !== null, unsub: unsub !== null };
};

test("healthy: the record, the handle and the token all go in one pass", async () => {
  await seed();
  assert.equal(await forgetCommunityPerson(community, member, email, []), 3);
  assert.deepEqual(await kept(), { record: false, handle: false, unsub: false });
});

// On this PR the handle goes in one compare-and-delete (lib/community-mentions.ts FORGET_HANDLE, an EVAL on the
// handles key), so its delete and its owner's read fail together.
const handleStep = (c: Command) => c[0] === "EVAL" && String(c[1]).includes("community-handle-forget") && c.includes(handlesKey);

test("the handle's delete fails: the record is kept, and the retry deletes the handle and then the record", async () => {
  await seed();
  await assert.rejects(() => failing(handleStep, () => forgetCommunityPerson(community, member, email, [])));
  assert.deepEqual(await kept(), { record: true, handle: true, unsub: false }, "the record still names the handle for the retry");
  await forgetCommunityPerson(community, member, email, []);
  assert.deepEqual(await kept(), { record: false, handle: false, unsub: false });
});

test("the token's delete fails: the record is kept, and the retry deletes the token and then the record", async () => {
  await seed();
  await assert.rejects(() => failing((c) => c[0] === "DEL" && c[1] === unsubKey, () => forgetCommunityPerson(community, member, email, [])));
  assert.deepEqual(await kept(), { record: true, handle: false, unsub: true }, "the record still names the token for the retry");
  await forgetCommunityPerson(community, member, email, []);
  assert.deepEqual(await kept(), { record: false, handle: false, unsub: false });
});

test("the record cannot be read: nothing it names is lost, the record is kept, and the deletion says not done", async () => {
  await seed();
  await assert.rejects(() => failing((c) => c[0] === "HGET" && c[1] === membersKey, () => forgetCommunityPerson(community, member, email, [])));
  assert.deepEqual(await kept(), { record: true, handle: true, unsub: true });
  await forgetCommunityPerson(community, member, email, []);
  assert.deepEqual(await kept(), { record: false, handle: false, unsub: false });
});

test("confirmed absence: no record, nothing to delete, done with 0", async () => {
  redis.clear();
  assert.equal(await forgetCommunityPerson(community, member, email, []), 0);
});

// Codex X5 on #3095 (MEDIUM): the trace's DEL of one key was taken as exact on any whole number, so a reply of 2, which
// one key cannot give, was counted and the erasure said finished. Since #2576 the trace is counted and deleted in one
// step (lib/redis-take.ts SET_TAKE_COUNT), whose answer is how many entries it held: one that is not a whole count is
// never a finished erasure.
test("a trace deletion answered with a count that is not whole is never a finished erasure", async () => {
  await seed();
  const trace = `nl:cm:${community}:tr:${member}`;
  await call([["SADD", trace, "p:1"]]);
  redis.pipeline = (async (commands: Command[]) => {
    if (commands.length === 1 && commands[0][0] === "EVAL" && commands[0][3] === trace) return [1.5];
    return call(commands);
  }) as typeof redis.pipeline;
  try {
    await assert.rejects(() => forgetCommunityPerson(community, member, email, []), { name: /^UnknownReply(Error)?$/ });
  } finally {
    redis.pipeline = original;
  }
});
