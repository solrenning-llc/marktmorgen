/**
 * An account's move to a new address (app/api/auth/move) with a failure at each of its steps in turn
 * (tests/fault-sim.ts), then the repair the next login runs (lib/move-repair.ts). The account's stores end together at
 * one address, none lost and none on both, and what the person is told is where they are. Synthetic accounts; the
 * emails go to a stand-in.
 */
import { NextRequest } from "next/server";
import { isMoving, openSession, sendMoveLink } from "@/lib/auth";
import { POST } from "@/app/api/auth/move/route";
import { repairMove } from "@/lib/move-repair";
import { accountStores, claimHandle, createStore, storeForEmail } from "@/lib/store";
import { type Failure, withFailure } from "./fault-sim";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.NIMBUS_DATA_KEY ??= "tests-only-not-a-real-deployment-secret";
process.env.RESEND_API_KEY = "re_test_move_only_a_stand_in";
const ORIGIN = "https://marktmorgen.com";
let link = "";
globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
  link = /confirm-move\?token=([0-9a-f]{64})/.exec(String(init?.body ?? ""))?.[1] ?? link;
  return Response.json({ id: "email_1" });
}) as typeof fetch;

let accounts = 0;
/** The names of the stores at this address, whichever way they are found. */
const at = async (address: string) => {
  const [first, all] = await Promise.all([storeForEmail(address), accountStores(address)]);
  return [...new Set([...(first ? [first.name] : []), ...all.map((s) => s.name)])].sort();
};

async function run(step: number, how: Failure) {
  accounts += 1;
  const from = `from${accounts}@example.com`;
  const to = `to${accounts}@example.com`;
  if (!(await claimHandle(from, `mainshop${accounts}`, "Main", "")).ok || !(await createStore(from, `othershop${accounts}`, "Other", "")).ok) throw new Error("no stores");
  link = "";
  await sendMoveLink(from, to, ORIGIN, await openSession(from));
  // The notice to the old address is not waited for: it ends before the first step is counted.
  await new Promise((r) => setTimeout(r, 5));
  const request = new NextRequest(`${ORIGIN}/api/auth/move`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: link }) });
  const { answer, threw, steps } = await withFailure(step, how, async () => (await POST(request)).headers.get("location") ?? "");
  const told = answer?.slice(ORIGIN.length) ?? "";
  const wrong: string[] = [];
  const where = async () => JSON.stringify([await at(from), await at(to)]);
  const [old, moved] = [JSON.stringify([["Main", "Other"], []]), JSON.stringify([[], ["Main", "Other"]])];
  if (threw) wrong.push(`the page failed: ${String(threw)}`);
  const now = await where();
  if (told.startsWith("/studio?address=moved") && now !== moved) wrong.push(`told ${told}, and the stores are ${now}`);
  // "move-error" says that the store may be at either address (app/signin/page.tsx), so long as it is at one.
  if (told.endsWith("move-error") && now !== old && now !== moved) wrong.push(`told ${told}, and the stores are ${now}`);
  if (told.startsWith("/signin") && !/move-(busy|error)$/.test(told) && now !== old) wrong.push(`told ${told}, and the stores are ${now}`);
  // The next login, once the mark of the move that stopped has gone.
  redis.advance(2 * 3_600_000);
  const repaired = [await repairMove(from), await repairMove(to)];
  const end = await where();
  if (repaired.includes(false)) wrong.push(`told ${told}: not repaired by itself, the stores ${end}`);
  if (end !== old && end !== moved) wrong.push(`told ${told}: in the end the stores are ${end}`);
  if ((await isMoving(from)) || (await isMoving(to))) wrong.push(`told ${told}: still moving`);
  return { wrong, steps, told };
}

async function main() {
  redis.clear();
  const say = console.error;
  console.error = () => undefined;

  const clean = await run(0, "refused");
  part(`No failure: ${clean.steps.length} steps`);
  is("moved", [clean.wrong, clean.told], [[], "/studio?address=moved"]);
  // The database answers nothing "empty": the same as "lost" for all but the emails.
  for (const how of ["refused", "lost", "outage"] as const) {
    part(`Each step ${how}`);
    for (let step = 1; step <= clean.steps.length; step += 1) {
      const { wrong, steps } = await run(step, how);
      is(`${step}. ${steps[step - 1] ?? "not reached"}`, wrong, []);
    }
  }
  console.error = say;
  done();
}
main().catch((error) => { console.error(error); process.exit(1); });
