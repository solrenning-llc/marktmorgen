/**
 * A change to a team is said to be saved only when Redis answered exactly "OK" (#4188). The answer was not read, so the
 * owner could be told that two-step sign-in is required of the team while the record still had the rule off, and a
 * teammate who signs in by the emailed link was let in. Synthetic store, in-memory Redis; the answers are changed here.
 */
import { claimHandle, ensureStatsId, ensureStoreId, storeForEmail } from "@/lib/store";
import { putMember, readTeam, setMemberRole, setRequireTwoStep, teamTwoStepBlocks } from "@/lib/team";
import { UnknownReplyError } from "@/lib/redis-reply";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

type Commands = (string | number)[][];
const original = redis.pipeline.bind(redis);

/** The team record's SET answered `answer` (and not written), while `work` runs. */
async function setAnswered<T>(sid: string, answer: unknown[], work: () => Promise<T>): Promise<T> {
  redis.pipeline = (async (commands: Commands) =>
    commands.length === 1 && commands[0][0] === "SET" && commands[0][1] === `nl:team:${sid}` ? answer : original(commands)) as typeof redis.pipeline;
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

  part("Another change to the team, with the same answer");
  is("a role: unknown, and the member keeps the one they had", [await setAnswered(store.sid, [null], () => setMemberRole(store, MATE, "support")).then(() => "said done", (error: unknown) => error instanceof UnknownReplyError), (await readTeam(store.sid)).members.map((m) => m.role)], [true, ["editor"]]);

  part("Control: an exact answer");
  is("turned on, and read back on", [await setRequireTwoStep(store, true, OWNER), (await readTeam(store.sid)).requireTwoStep], [true, true]);
  is("and a teammate in a session with no second step is stopped", await teamTwoStepBlocks(store, MATE, "editor", undefined), true);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
