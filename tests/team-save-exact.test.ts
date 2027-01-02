/**
 * The team's two-step rule is said to be saved only when Redis says so, or when it is read back (#4188). The answer was
 * not read, so the owner could be told that two-step sign-in is required of the team while the record still had the
 * rule off, and a teammate who signs in by the emailed link was let in. Synthetic store, in-memory Redis; the answers are changed here.
 */
import { claimHandle, ensureStatsId, ensureStoreId, storeForEmail } from "@/lib/store";
import { keyStates, makeKey } from "@/lib/api-keys";
import { putMember, readTeam, setMemberRole, setRequireTwoStep, teamTwoStepBlocks } from "@/lib/team";
import { UnknownReplyError } from "@/lib/redis-reply";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

type Commands = (string | number)[][];
const original = redis.pipeline.bind(redis);

/** The team record's SET answered `answer`, not written unless `made`, and its next reading answered `back` when given, while `work` runs. */
async function setAnswered<T>(sid: string, answer: unknown[], work: () => Promise<T>, made = false, back?: unknown[]): Promise<T> {
  let asked = false;
  redis.pipeline = (async (commands: Commands) => {
    if (commands.length !== 1 || commands[0][1] !== `nl:team:${sid}`) return original(commands);
    if (commands[0][0] === "GET" && asked && back) {
      asked = false;
      return back;
    }
    if (commands[0][0] !== "SET") return original(commands);
    asked = true;
    if (made) await original(commands);
    return answer;
  }) as typeof redis.pipeline;
  try {
    return await work();
  } finally {
    redis.pipeline = original;
  }
}

const logLines = async (sid: string) => ((await original([["LRANGE", `nl:team:log:${sid}`, 0, -1]])) as [unknown[]])[0]?.length ?? 0;

async function main(): Promise<void> {
  redis.clear();
  const [OWNER, MATE] = ["owner@team-save.example", "mate@team-save.example"];
  await claimHandle(OWNER, "team-save-exact", "Team Save Exact", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  const store = (await storeForEmail(OWNER))!;
  await putMember(store, MATE, "editor");

  part("The owner turns on two-step sign-in for the team; the record's write answers in another shape");
  for (const [label, answer] of [["no reply", []], ["null", [null]], ["two replies", ["OK", "OK"]], ["an error text", ["ERR"]], ["1", [1]]] as [string, unknown[]][]) {
    const before = await logLines(store.sid);
    const outcome = await setAnswered(store.sid, answer, () => setRequireTwoStep(store, true, OWNER)).then(
      (value) => ({ value }),
      (error: unknown) => (error instanceof UnknownReplyError ? "unknown" : String(error)),
    );
    is(`${label}: unknown, never "done"`, outcome, "unknown");
    is(`${label}: nothing logged as required, and the rule is still off`, [await logLines(store.sid) - before, (await readTeam(store.sid)).requireTwoStep === true], [0, false]);
  }

  part("The write made, and answered in another shape");
  const lines = await logLines(store.sid);
  is("read back on, so said as done, and logged once", [await setAnswered(store.sid, [null], () => setRequireTwoStep(store, true, OWNER), true), (await readTeam(store.sid)).requireTwoStep, await logLines(store.sid) - lines], [true, true, 1]);

  part("Turned off, with the same answers");
  const off = (made: boolean, back?: unknown[]) => setAnswered(store.sid, [null], () => setRequireTwoStep(store, false, OWNER), made, back).then(() => "said done", (error: unknown) => (error instanceof UnknownReplyError ? "unknown" : String(error)));
  const then = await logLines(store.sid);
  is("not written: unknown, still on, and nothing logged", [await off(false), (await readTeam(store.sid)).requireTwoStep === true, await logLines(store.sid) - then], ["unknown", true, 0]);
  is("written: done", [await off(true), (await readTeam(store.sid)).requireTwoStep === true], ["said done", false]);

  part("Neither the write nor its reading back is known");
  for (const back of [[], [7], ["a", "b"], ["not a team"]]) {
    for (const made of [true, false]) {
      const before = await logLines(store.sid);
      const on = await setAnswered(store.sid, [null], () => setRequireTwoStep(store, true, OWNER), made, back).then(() => "said done", (error: unknown) => (error instanceof UnknownReplyError ? "unknown" : String(error)));
      is(`${made ? "written" : "not written"}, read back as ${JSON.stringify(back)}: never said as done, nor logged`, [on, (await logLines(store.sid)) - before], ["unknown", 0]);
      await setRequireTwoStep(store, false, OWNER);
    }
  }

  part("The team's other changes do with that answer what they did before (#6369)");
  const key = await makeKey(store.sid, "From before makers were recorded");
  if (!key.ok) throw new Error("no key");
  const states = async () => (await keyStates(store.sid, [key.made.id])).get(key.made.id);
  await setMemberRole(store, MATE, "admin");
  is("(control) a key that nobody is recorded as making works", await states(), "live");
  const down = await setAnswered(store.sid, [null], () => setMemberRole(store, MATE, "support"), true);
  is("a role made smaller: it goes on, and the key stays paused", [down.ok, (await readTeam(store.sid)).members[0]?.role, await states()], [true, "support", "paused"]);
  await setMemberRole(store, MATE, "editor");

  part("Control: an exact answer");
  is("turned on, and read back on", [await setRequireTwoStep(store, true, OWNER), (await readTeam(store.sid)).requireTwoStep], [true, true]);
  is("and a teammate in a session with no second step is stopped", await teamTwoStepBlocks(store, MATE, "editor", undefined), true);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
