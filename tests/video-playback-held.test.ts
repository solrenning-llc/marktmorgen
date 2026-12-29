/**
 * The playback a player token allows is held against the window's room before it is signed, and goes back at a reading
 * made once the token has run out (lib/watch.ts, holdPlayback, measure, measureDue; lib/stream.ts, playerFor's `life`):
 * the journey on the in-memory stand-in, then answers a database would not give, and the token's own length.
 */
import { MAX_STORE_BYTES } from "@/lib/store";
import { COMMAND, DB_BYTE, nonPayingWorst, VIDEO_READING_COMMANDS, VIDEO_READINGS_PER_MONTH, videoReadingBytes, videoReadingsCost } from "./plan-cost-registry";
import { PAID_VIDEO_HOURS } from "@/lib/video-admission-rules";
import { playerFor } from "@/lib/stream";
import { streamPath } from "@/lib/stream-rules";
import { measure } from "@/lib/watch";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { type Command, FOLDER, HOUR, LIMIT, START, VIDEO, type World, fresh, hold, reader, runWatchHold, service, serviceAnswer, setKeys } from "./watch-hold-journey";

setKeys();
globalThis.fetch = (async (input: string | URL | Request) => serviceAnswer(input) ?? new Response("{}", { status: 404 })) as typeof fetch;

const pipeline = redis.pipeline.bind(redis);
let waiting: { picks: (command: Command) => boolean; work: () => Promise<void> } | null = null;
let answers: ((commands: Command[], replies: unknown[]) => unknown[]) | null = null;
redis.pipeline = (async (commands: Command[]) => {
  if (waiting?.picks(commands[0])) {
    const { work } = waiting;
    waiting = null;
    await work();
  }
  const replies = await pipeline(commands);
  return answers ? answers(commands, replies) : replies;
}) as typeof redis.pipeline;
const world: World = { is, part, run: pipeline as World["run"], before: (picks, work) => void (waiting = { picks, work }) };

/** Runs `work` with the reply to the step `named` replaced. */
async function answered<T>(named: string, reply: unknown, work: () => Promise<T>): Promise<T> {
  answers = (commands, replies) => commands.map((c, i) => {
    if (c[0] !== "EVAL" || !String(c[1]).includes(named)) return replies[i];
    if (reply instanceof Error) throw reply;
    return reply;
  });
  try {
    return await work();
  } finally {
    answers = null;
  }
}

async function main(): Promise<void> {
  await runWatchHold(world);
  const { held, inLine } = reader(world);

  part("an answer that is lost or in another shape signs nothing");
  for (const reply of [new Error("The operation was aborted due to timeout"), null, "play", [], ["play"], ["play", "x"], ["play", 59], ["play", 301], ["play", 90.5], ["play", 300, 1], ["busy"], ["busy", "x"], ["paused", 1], ["other"], ["other", 300], 300]) {
    await fresh(world, HOUR);
    is(`${reply instanceof Error ? "lost" : JSON.stringify(reply)}: what is held stays held till it is read`, [await answered("watch-hold", reply, () => hold(300)), await held(), (await inLine()) !== null], [null, ["s:300 300"], true]);
  }
  await fresh(world, HOUR);
  is("(control) as the database says it", await answered("watch-hold", ["play", "300"], () => hold(300)), 300);
  for (const reply of [null, 0, -1, "1", [1]]) {
    await fresh(world, HOUR);
    service.videos[VIDEO] = 100;
    is(`a reading answered ${JSON.stringify(reply)} is made again`, await answered("watch-read", reply, () => measure(FOLDER, START)), null);
  }

  part("what the readings of a store in its trial cost is counted");
  const readings = videoReadingsCost();
  is("whole, in the worst month of a store that pays nothing", [readings > 0, Math.abs(nonPayingWorst() - nonPayingWorst(0) - readings) < 1e-9], [true, true]);

  // A store that moved to a smaller plan keeps its videos, and what it held is counted in the window open when it is read
  // (GPT-6.1 Terra on #6095, A2): every plan is counted with 20,000 videos, the most a reading takes, the store's own
  // record, and the seconds of the plan with the most hours.
  const seconds = Math.max(...Object.values(PAID_VIDEO_HOURS)) * 3600;
  const every = VIDEO_READINGS_PER_MONTH * (VIDEO_READING_COMMANDS * COMMAND + (videoReadingBytes(20_000, 0) + MAX_STORE_BYTES) * DB_BYTE);
  is("with the most videos and the most hours of any plan", readings >= every + (6 * seconds * COMMAND) / 1000 + videoReadingBytes(0, seconds + 40_000, 40_000) * DB_BYTE, true);

  part("a token is signed for the time given, or not at all");
  {
    const path = streamPath(FOLDER, "lesson000001", VIDEO);
    const now = Date.now();
    await pipeline([["SET", `nl:stream:v:${VIDEO}`, JSON.stringify({ id: VIDEO, path, name: "a.mp4", type: "video/mp4", bytes: 1, state: "ready", at: now, seconds: 600, width: 1920, height: 1080, settled: true })]]);
    const ends = async (life?: () => Promise<number | null>) => {
      const player = await playerFor(path, now, life);
      return player?.src ? Number(new URL(player.src).searchParams.get("expires")) - Math.floor(now / 1000) : null;
    };
    is("the seconds held", await ends(async () => 90), 90);
    is("none held", await ends(async () => null), null);
    is("never past four hours", await ends(async () => LIMIT + 1), null);
    is("nor part of a second", await ends(async () => 1.5), null);
    is("nor none at all", await ends(async () => 0), null);
    is("the pages that do not hold yet keep their four hours", await ends(), LIMIT);
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
