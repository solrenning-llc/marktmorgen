/**
 * The payment requests that wait for one buyer (lib/payment-request-store.ts, requestsOfPerson, read by
 * lib/buyer-waiting.ts): a member of the person's set that is not a request's id was left out, and a set longer than
 * any the site can make was cut, both in silence, so a short list was shown as all of them. Either is unknown now
 * (null), which the page says it could not read, as agreementsOfPerson does. Synthetic Redis only.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { MAX_PER_PERSON } from "@/lib/payment-request-rules";
import { requestsOfPerson } from "@/lib/payment-request-store";
import { personKey } from "@/lib/person-key";
import { store as redis } from "./redis-stub";

const SID = "s".repeat(32);
const EMAIL = "person@example.test";
const person = `nl:payreq:p:${SID}:${personKey(SID, EMAIL)}`;
const GOOD = "a".repeat(32);
const ids = (n: number) => Array.from({ length: n }, (_, i) => i.toString(16).padStart(32, "0"));

async function read(members: string[]) {
  redis.clear();
  for (const id of members) redis.run(["SADD", person, id]);
  return requestsOfPerson({ sid: SID }, EMAIL);
}

for (const [label, members] of [
  ["a member that is not an id", ["bad"]],
  ["a valid id beside one that is not", [GOOD, "bad"]],
  ["an id in capitals", ["A".repeat(32)]],
  ["one more than twice the per-person limit", ids(MAX_PER_PERSON * 2 + 1)],
] as [string, string[]][]) {
  test(`${label}: the person's requests are unknown (null), never a shorter list`, async () => {
    assert.equal(await read(members), null);
  });
}

test("control: valid ids whose records are gone, twice the limit of them, and no set at all, read as before", async () => {
  assert.deepEqual([await read([GOOD]), await read(ids(MAX_PER_PERSON * 2)), await read([])], [[], [], []]);
});
