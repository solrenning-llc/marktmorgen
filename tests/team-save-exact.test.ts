/**
 * The team's two-step rule is said to be saved only when Redis says so, or when the team is read again and has it
 * (#4188). The answer to its write was not read, so the owner could be told that two-step sign-in is required of the team
 * while the record still had the rule off, and a teammate who signs in by the emailed link was let in. Through the Team
 * page's own route. Synthetic store and sessions, in-memory Redis; the answers are changed here.
 */
import { NextRequest } from "next/server";
import { POST } from "@/app/api/store/team/route";
import { keyStates, makeKey } from "@/lib/api-keys";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { pausePreview } from "@/lib/api-key-pause";
import { claimHandle, ensureStatsId, ensureStoreId, storeForEmail } from "@/lib/store";
import { putMember, readLog, readTeam, setMemberRole, teamTwoStepBlocks } from "@/lib/team";
import { makePasskey } from "./passkey-world";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.NIMBUS_DATA_KEY ??= "tests-only-not-a-real-deployment-secret";
type Commands = (string | number)[][];
const original = redis.pipeline.bind(redis);
const LOST = "lost";

/** The team record's next SET answers `answer`, and every reading of it after that `back` when given; made unless `made` is false. */
async function setAnswered<T>(sid: string, answer: unknown[] | typeof LOST, made: boolean, back: unknown[] | typeof LOST | undefined, work: () => Promise<T>): Promise<T> {
  let asked = false;
  redis.pipeline = (async (commands: Commands) => {
    const [name, key] = commands[0] ?? [];
    if (commands.length !== 1 || key !== `nl:team:${sid}`) return original(commands);
    const put = name === "SET" && !asked;
    if (name !== "SET" && !(name === "GET" && asked && back)) return original(commands);
    if (put) asked = true;
    if (name === "SET" && made) await original(commands);
    const said = name === "SET" ? answer : back!;
    if (said === LOST) throw new Error("synthetic: no answer");
    return said;
  }) as typeof redis.pipeline;
  try {
    return await work();
  } finally {
    redis.pipeline = original;
  }
}

async function main(): Promise<void> {
  redis.clear();
  const [OWNER, MATE] = ["owner@team-save.example", "mate@team-save.example"];
  await claimHandle(OWNER, "team-save-exact", "Team Save Exact", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await makePasskey(OWNER, "pk-owner").keep();
  const store = (await storeForEmail(OWNER))!;
  await putMember(store, MATE, "editor");
  const key = await makeKey(store.sid, "From before makers were recorded");
  if (!key.ok) throw new Error("no key");
  const session = await openSession(OWNER, "passkey", "pk-owner");
  const press = async (on: boolean) => {
    const response = await POST(new NextRequest("https://marktmorgen.com/api/store/team", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `${SESSION_COOKIE}=${session}`, origin: "https://marktmorgen.com", host: "marktmorgen.com" },
      body: JSON.stringify({ action: "two-step", on, expect: (await pausePreview(store)).stamp }),
    }));
    const body = (await response.json()) as { ok: boolean; error?: string };
    return body.ok ? "done" : body.error;
  };
  const logged = async () => ((await readLog(store.sid)) ?? []).filter((line) => line.what.includes("two-step sign-in")).length;
  const ruled = async () => (await readTeam(store.sid)).requireTwoStep === true;
  const keyState = async () => (await keyStates(store.sid, [key.made.id])).get(key.made.id);
  /** What the page is told, whether the rule is on, the lines logged, and the old key, after one press. */
  const pressed = async (on: boolean, answer: unknown[] | typeof LOST, made: boolean, back?: unknown[] | typeof LOST) => {
    const before = await logged();
    const said = await setAnswered(store.sid, answer, made, back, () => press(on));
    return [said, await ruled(), (await logged()) - before, await keyState()];
  };
  const ODD: [string, unknown[] | typeof LOST][] = [["no reply", []], ["null", [null]], ["two replies", ["OK", "OK"]], ["an error text", ["ERR"]], ["1", [1]], ["no answer", LOST]];
  const UNREAD: [string, unknown[] | typeof LOST][] = [["no reply", []], ["a number", [7]], ["a text that is no team", ["not a team"]], ["no answer", LOST]];

  part("Turned on, and the write is not made");
  for (const [label, answer] of ODD) is(`${label}: said as not saved, nothing logged, and the key works again`, await pressed(true, answer, false), ["unsaved", false, 0, "live"]);

  part("Turned on, the write made, and neither its answer nor the team read again is known");
  for (const [label, back] of UNREAD) {
    if (await ruled()) await press(false);
    is(`${label}: said as not confirmed, nothing logged, and the key stays paused`, await pressed(true, [null], true, back), ["unsure", true, 0, "paused"]);
  }

  part("Turned off, and the write is not made");
  for (const [label, answer] of ODD) {
    const [said, ...rest] = await pressed(false, answer, false);
    is(`${label}: not said as done, still on, and nothing logged`, [said === "done" || said === "unsure", ...rest], [false, true, 0, "paused"]);
  }

  part("Turned off, and neither is known");
  for (const [label, back] of UNREAD) {
    is(`${label}, not made: said as not confirmed, and nothing logged`, await pressed(false, [null], false, back), ["unsure", true, 0, "paused"]);
  }
  is("made: the same", await pressed(false, [null], true, LOST), ["unsure", false, 0, "paused"]);

  part("The write made, its answer not known, and the team read again");
  for (const [label, answer] of ODD) {
    // No answer at all is a call that failed, and is handled as it was before.
    const failed = answer === LOST;
    is(`${label}: turned on${failed ? "" : ", and logged once"}`, await pressed(true, answer, true), ["done", true, failed ? 0 : 1, "paused"]);
    is(`${label}: turned off${failed ? ", said as not saved" : ", and logged once"}`, await pressed(false, answer, true), [failed ? "server_error" : "done", false, failed ? 0 : 1, "paused"]);
  }

  part("Control: an exact answer");
  is("turned on, and logged once", await pressed(true, ["OK"], true), ["done", true, 1, "paused"]);
  is("and a teammate in a session with no second step is stopped", await teamTwoStepBlocks(store, MATE, "editor", undefined), true);

  part("The team's other changes do with such an answer what they did before (#6369)");
  const role = await setAnswered(store.sid, [null], true, undefined, () => setMemberRole(store, MATE, "support"));
  is("a role is changed, and said so", [role.ok, (await readTeam(store.sid)).members[0]?.role], [true, "support"]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
