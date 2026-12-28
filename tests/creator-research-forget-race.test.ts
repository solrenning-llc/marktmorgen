/**
 * An answer to the creator research form sent while, or just after, its address's answers are being deleted never
 * outlives the deletion (Codex L-20261120-0837, #5010 row 41). forgetResearchPerson (lib/creator-research-store.ts)
 * sets a mark under a hash of the address before its first walk and lifts it only once a walk found none of theirs;
 * KEEP_RESEARCH_ANSWER (lib/creator-research-room.ts) reads the mark in the same step as the write, so the form keeps
 * nothing from the address while it stands (the route answers exactly as when the database fails, 500 "server_error", so
 * no word or code of the reply is the mark's own).
 * A deletion that did not end confirmed
 * leaves the mark to expire (FORGET_MARK_SECONDS), and the next walk sets it again.
 * Synthetic answers only; no external request.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/creators/route";
import { KEEP_RESEARCH_ANSWER, RESEARCH_ANSWERS_PER_DAY, RESEARCH_DAY_SHARE, RESEARCH_MAX_ANSWERS, RESEARCH_RESERVED, researchAccountMark } from "@/lib/creator-research-room";
import { FORGET_MARK_SECONDS, RESPONSES_KEY, ResearchForgetIncomplete, forgetMarkKey, forgetResearchPerson } from "@/lib/creator-research-store";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { store } from "./redis-stub";

const pipeline = store.pipeline.bind(store);
globalThis.fetch = (async () => { throw new Error("Unexpected external request"); }) as typeof fetch;
process.env.UPSTASH_REDIS_REST_URL ??= "http://stub";

let made = 0;
function answer(email: string): string {
  made += 1;
  return JSON.stringify({ id: `synthetic-${made}`, createdAt: "2026-11-01T00:00:00.000Z", name: `Synthetic ${made}`, email, country: "US", problem: "Synthetic" });
}
/**
 * The form's write, as the route sends it (research-answer-keep:v4): the list, the typed address's mark and the
 * signed-in account's (the address's again when anonymous), the ceiling, the row, the day's count and caps, the
 * account's reserve mark and the row without it, in one step.
 */
const keep = async (email: string, row: string, account?: string) => {
  const mark = account ? await researchAccountMark(account) : "";
  const kept = mark ? JSON.stringify({ ...(JSON.parse(row) as object), reservedFor: mark }) : row;
  return (await pipeline([["EVAL", KEEP_RESEARCH_ANSWER, 3, RESPONSES_KEY, forgetMarkKey(email), forgetMarkKey(account ?? email), RESEARCH_MAX_ANSWERS, kept, 1, RESEARCH_DAY_SHARE, RESEARCH_ANSWERS_PER_DAY, RESEARCH_RESERVED, mark, row]]))[0];
};
const list = async () => ((await pipeline([["LRANGE", RESPONSES_KEY, 0, -1]])) as string[][])[0];
const theirs = async (email: string) => (await list()).filter((row) => (JSON.parse(row) as { email: string }).email === email);
const marked = async (email: string) => Number((await pipeline([["EXISTS", forgetMarkKey(email)]]))[0]);
const fresh = async () => { await pipeline([["DEL", RESPONSES_KEY, forgetMarkKey("ana@example.com"), forgetMarkKey("bo@example.com"), forgetMarkKey("cy@example.com")]]); };

test("control: with no deletion under way the form keeps the answer, the list's new length answered", async () => {
  await fresh();
  assert.equal(await keep("ana@example.com", answer("ana@example.com")), 1);
  assert.equal((await theirs("ana@example.com")).length, 1);
});

test("an answer sent after the deletion's last walk found none, and before it returned, is refused and never kept", async () => {
  await fresh();
  await pipeline([["LPUSH", RESPONSES_KEY, answer("ana@example.com")]]);
  let late: unknown = "not sent";
  let bo: unknown = "not sent";
  store.pipeline = async (batch) => {
    const reply = await pipeline(batch);
    // The walk that finds none of theirs: the moment an answer could slip in behind the deletion.
    if (batch[0][0] === "LRANGE" && batch[0][1] === RESPONSES_KEY && late === "not sent") {
      const rows = (reply as string[][])[0] ?? [];
      if (!rows.some((row) => (JSON.parse(row) as { email: string }).email === "ana@example.com")) {
        late = await keep("ana@example.com", answer("ana@example.com"));
        bo = await keep("bo@example.com", answer("bo@example.com"));
      }
    }
    return reply;
  };
  try {
    assert.equal(await forgetResearchPerson("ana@example.com"), 1);
  } finally {
    store.pipeline = pipeline;
  }
  assert.equal(late, -1, "the address's answer sent during the deletion is refused by the write's own check");
  assert.equal(bo, 1, "another address's answer sent at the same moment is kept (the list's new length: theirs already gone)");
  assert.deepEqual(await theirs("ana@example.com"), [], "none of theirs is left once the deletion returned");
  assert.equal(await marked("ana@example.com"), 0, "the mark lifted with the deletion done");
  assert.equal(await keep("ana@example.com", answer("ana@example.com")), 2, "after it, the address may answer again");
});

for (const last of ["second", "first"]) test(`two deletions of one address at once: the one that ends before the ${last} does not open the form while the ${last} still runs`, async () => {
  await fresh();
  await pipeline([["LPUSH", RESPONSES_KEY, answer("ana@example.com")]]);
  let walks = 0;
  let second: Promise<number> | null = null;
  let go = () => {};
  const held = new Promise<void>((resolve) => { go = resolve; });
  store.pipeline = async (batch) => {
    const reply = await pipeline(batch);
    if (batch[0][0] !== "LRANGE" || batch[0][1] !== RESPONSES_KEY) return reply;
    walks += 1;
    // While the first walks, the second begins; what its own walk read waits until the first has ended.
    const mine = walks;
    if (mine === 1) second = forgetResearchPerson("ana@example.com");
    if (mine === (last === "second" ? 2 : 1)) await held;
    while (walks < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    return reply;
  };
  try {
    const first = forgetResearchPerson("ana@example.com");
    while (!second) await new Promise((resolve) => setTimeout(resolve, 5));
    await (last === "second" ? first : second);
    assert.equal(await marked("ana@example.com"), 1, `the ${last}'s mark still stands`);
    assert.equal(await keep("ana@example.com", answer("ana@example.com")), -1, "an answer sent now is refused");
    go();
    assert.equal((await first) + ((await second) ?? 0), 1, "both end, and the answer was deleted once");
  } finally {
    go();
    store.pipeline = pipeline;
  }
  assert.deepEqual(await theirs("ana@example.com"), []);
  assert.equal(await marked("ana@example.com"), 0, "lifted by the last to end");
});

test("a signed-in account whose answers are being deleted keeps no new answer in its reserved place, whatever address it types", async () => {
  await fresh();
  // The account's answers are theirs by its reserve mark (lib/creator-research-store.ts isTheirs), so its deletion's
  // mark closes the form to the account too, not only to the address it typed.
  await pipeline([["SADD", forgetMarkKey("cy@example.com"), "another"]]);
  assert.equal(await keep("other@example.com", answer("other@example.com"), "cy@example.com"), -1, "refused while the account's deletion runs");
  assert.equal(await keep("other@example.com", answer("other@example.com")), 1, "the same address, not signed in as that account, is kept");
  await pipeline([["DEL", forgetMarkKey("cy@example.com")]]);
  assert.equal(await keep("other@example.com", answer("other@example.com"), "cy@example.com"), 2, "after the deletion, the account answers again");
});

test("a mark whose write is not confirmed deletes nothing: the deletion throws, to be asked again", async () => {
  for (const said of [[null, 1], [0, 1], [1, 0], ["QUEUED", 1], [1], []]) {
    await fresh();
    await pipeline([["LPUSH", RESPONSES_KEY, answer("ana@example.com")]]);
    store.pipeline = async (batch) => (batch[0][0] === "SADD" && batch[0][1] === forgetMarkKey("ana@example.com") ? said : pipeline(batch));
    try {
      await assert.rejects(forgetResearchPerson("ana@example.com"));
    } finally {
      store.pipeline = pipeline;
    }
    assert.equal((await theirs("ana@example.com")).length, 1, `their answer still there after ${JSON.stringify(said)}`);
  }
});

test("a mark written with no end to it is taken off, never left to close the form for good", async () => {
  for (const cut of ["thrown", "unread"] as const) {
    await fresh();
    await pipeline([["LPUSH", RESPONSES_KEY, answer("ana@example.com")]]);
    store.pipeline = async (batch) => {
      if (batch[0][0] !== "SADD" || batch[0][1] !== forgetMarkKey("ana@example.com")) return pipeline(batch);
      const [added] = await pipeline([batch[0]]);
      if (cut === "thrown") throw new Error("the connection was cut after the first command");
      return [added, null];
    };
    try {
      await assert.rejects(forgetResearchPerson("ana@example.com"), cut === "thrown" ? /cut after/ : /mark/);
    } finally {
      store.pipeline = pipeline;
    }
    assert.equal(await marked("ana@example.com"), 0, `${cut}: no mark is left`);
    assert.equal((await theirs("ana@example.com")).length, 1, `${cut}: and nothing was deleted`);
  }
});

test("a mark not known to be lifted, or to have an end, is said in the log, each in its own words", async () => {
  for (const [what, cut, words] of [
    ["the lift not answered in its shape", (batch: (string | number)[][]) => batch.length === 1 && batch[0][0] === "SREM", /^lifting the research deletion's mark failed/],
    ["nor the end asked for twice", (batch: (string | number)[][]) => batch.length === 2 && batch[1][0] === "EXPIRE", /^the research deletion's mark may be left with no end/],
  ] as const) {
    const said: string[] = [];
    const log = console.error;
    console.error = (...given: unknown[]) => { said.push(String(given[0])); };
    store.pipeline = (async (batch: (string | number)[][]) => (batch[0]?.[1] === forgetMarkKey("nora@example.com") && cut(batch) ? ["odd"] : pipeline(batch))) as typeof store.pipeline;
    try {
      await forgetResearchPerson("nora@example.com").catch(() => null);
    } finally {
      store.pipeline = pipeline;
      console.error = log;
    }
    assert.equal(said.length, 1, what);
    assert.match(said[0], words, what);
  }
  await pipeline([["DEL", forgetMarkKey("nora@example.com")]]);
});

test("a deletion that did not end confirmed leaves the mark, so the form stays closed to the address until it expires", async () => {
  await fresh();
  await pipeline([["LPUSH", RESPONSES_KEY, answer("ana@example.com")]]);
  store.pipeline = async (batch) => (batch[0][0] === "LREM" ? [1] : pipeline(batch)); // Says removed, never removes.
  let outcome: unknown = null;
  try {
    await forgetResearchPerson("ana@example.com");
  } catch (error) {
    outcome = error;
  } finally {
    store.pipeline = pipeline;
  }
  assert.ok(outcome instanceof ResearchForgetIncomplete, "not a finished deletion");
  assert.equal(await marked("ana@example.com"), 1, "the mark stands");
  const ttl = Number((await pipeline([["TTL", forgetMarkKey("ana@example.com")]]))[0]);
  assert.ok(ttl > 0 && ttl <= FORGET_MARK_SECONDS, "for FORGET_MARK_SECONDS at the most");
  assert.equal(await keep("ana@example.com", answer("ana@example.com")), -1, "and the form keeps nothing from the address meanwhile");
});

test("the route refuses while the mark stands with the very reply it gives when the database fails, and keeps once it is gone", async () => {
  await fresh();
  const payload = { name: "Synthetic Creator", email: "ana@example.com", platform: "Other", country: "Test country", problem: "A synthetic research answer for a regression test.", link: "", tools: "", cost: "", consentResearch: true, consentFollowUp: false, consentUpdates: false, website: "" };
  const ask = (ip: string, session = "") => POST(new NextRequest("https://marktmorgen.com/api/creators", { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://marktmorgen.com", Host: "marktmorgen.com", "x-forwarded-for": ip, ...(session ? { Cookie: `${SESSION_COOKIE}=${session}` } : {}) }, body: JSON.stringify(payload) }));
  // Another cause of the same reply: the database failing (Claude 1 f9afa7's LEVE on #5139: a code only the
  // mark gives would still tell a third party, for an hour, that the address asked to be erased).
  store.pipeline = async () => { throw new Error("no answer (synthetic)"); };
  let other: Response;
  try {
    other = await ask("192.0.2.40");
  } finally {
    store.pipeline = pipeline;
  }
  await pipeline([["SADD", forgetMarkKey("ana@example.com"), "another"]]);
  // Expected while a deletion is under way: not written in the log as a failure, for the owner to look into.
  const said: unknown[] = [];
  const log = console.error;
  console.error = (...words: unknown[]) => { said.push(words[0]); };
  let refused: Response;
  try {
    refused = await ask("192.0.2.41");
  } finally {
    console.error = log;
  }
  assert.deepEqual(said, []);
  assert.equal(refused.status, other.status);
  assert.equal(await refused.text(), await other.text(), "the same status and the same body as the database failing");
  assert.equal(refused.status, 500);
  // The form has no words of its own for the mark: it shows what it shows for any failure.
  const form = readFileSync(join(process.cwd(), "components/creator-research-form.tsx"), "utf8");
  assert.doesNotMatch(form, /\n\s*later:/, "no message of the mark's own");
  assert.doesNotMatch(form, /delet|erase|forget|you asked/i, "the form's words say nothing about a deletion");
  assert.deepEqual(await theirs("ana@example.com"), [], "nothing kept");
  // Signed in as another account: the typed address's mark still refuses, and so does the account's alone.
  const session = await openSession("cy@example.com");
  assert.equal((await ask("192.0.2.43", session)).status, 500, "the typed address's mark, from a signed-in account");
  await pipeline([["DEL", forgetMarkKey("ana@example.com")]]);
  await pipeline([["SADD", forgetMarkKey("cy@example.com"), "another"]]);
  assert.equal((await ask("192.0.2.44", session)).status, 500, "the signed-in account's mark, whatever address it types");
  assert.deepEqual(await list(), [], "nothing kept either way");
  await pipeline([["DEL", forgetMarkKey("ana@example.com")]]);
  const kept = await ask("192.0.2.42");
  assert.equal(kept.status, 201);
  assert.equal((await theirs("ana@example.com")).length, 1);
});
