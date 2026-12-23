/**
 * The daily usage watch ends inside its time limit and goes on from where it stopped (#4583).
 *
 * app/api/cron/usage walked every store of each part (video settling, video, visits, orders) one after the other, with
 * no end of its own, under `maxDuration = 60`. With enough stores the run met the limit and was stopped, and the next
 * day began again from the top in the same order: the same last stores were never settled or written to. Each part now
 * walks until its share of the run has gone, keeps where it reached (nl:usage-watch:at:<part>), and the next run goes
 * on from there, wrapping round (lib/walk-on.ts). The delivery notices stop at the run's end too.
 *
 * Synthetic folders; a fake clock that moves on with every Redis round trip and every email; the Redis stub and the
 * SES mail fixture, no real IO.
 */
import { calendarWindow } from "@/lib/allowance-window";
import { GET, maxDuration } from "@/app/api/cron/usage/route";
import { DELIVERY_ALLOWANCE_BYTES, recordDelivery, rememberFolderOwner } from "@/lib/delivery";
import { timeLeft } from "@/lib/fetch-timeout";
import { walkOn } from "@/lib/walk-on";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";
import { installSesMailFixture } from "./ses-mail-fixture";

delete process.env.RESEND_API_KEY;
delete process.env.CRON_SECRET;

const LIMIT_MS = maxDuration * 1_000;
const STEP_MS = 250;
let clock = Date.UTC(2026, 10, 15, 14);
Date.now = () => clock;
let mailMs = 0;
const fixture = installSesMailFixture({ onSes: () => { clock += mailMs; return undefined; } });
fixture.configure();

type Command = (string | number)[];
const real = redis.pipeline.bind(redis);
let instead: (command: Command) => unknown = () => undefined;
let left: number[] = [];
redis.pipeline = (async (commands: Command[]) => {
  clock += STEP_MS;
  left.push(timeLeft());
  const other = commands.length === 1 ? instead(commands[0]) : undefined;
  return other === undefined ? real(commands) : [other];
}) as typeof redis.pipeline;

type Walked = { reached: number; of: number; done: boolean } | "unknown";
type Body = { ok: boolean; unread?: string[]; told?: number; notReached?: number; video: { settled: Walked; walked: Walked; unreadParts?: string[] }; visits: { walked: Walked }; orders: { walked: Walked } };
async function run(): Promise<{ status: number; ms: number; body: Body }> {
  const { error, log } = console;
  console.error = () => {};
  console.log = () => {};
  const start = clock;
  left = [];
  try {
    const response = await GET({ headers: new Headers(), nextUrl: new URL("https://marktmorgen.com/api/cron/usage") } as unknown as Parameters<typeof GET>[0]);
    return { status: response.status, ms: clock - start, body: (await response.json()) as Body };
  } finally {
    console.error = error;
    console.log = log;
  }
}

const folder = (i: number) => i.toString(16).padStart(32, "0");
const folders = Array.from({ length: 300 }, (_, i) => folder(i));
const indexed = async (list: string[]) => {
  const month = calendarWindow(clock).id;
  await real(["watch", "traffic", "orders"].map((name) => ["SADD", `nl:${name}:folders:${month}`, ...list]));
};
const PARTS = ["settle", "video", "visits", "orders"] as const;
const walks = (body: Body): Walked[] => [body.video.settled, body.video.walked, body.visits.walked, body.orders.walked];
const kept = async (name: string) => (await real([["GET", `nl:usage-watch:at:${name}`]]))[0];

async function main(): Promise<void> {
  part("The walk itself");
  const seen = async (after: string | null, stopAfter: number, places = ["b", "d", "f"]) => {
    const visited: string[] = [];
    const until = clock + stopAfter * 10;
    const walked = await walkOn(places, after, until, async (place) => { visited.push(place); clock += 10; });
    return [visited.join(""), walked];
  };
  is("from the start, to the end", await seen(null, 9), ["bdf", { reached: 3, of: 3, last: "f" }]);
  is("stopped when its time has gone", await seen(null, 2), ["bd", { reached: 2, of: 3, last: "d" }]);
  is("on from the last place, wrapping round, each once", await seen("d", 9), ["fbd", { reached: 3, of: 3, last: "d" }]);
  is("on from a place that has left the list", await seen("c", 1), ["d", { reached: 1, of: 3, last: "d" }]);
  is("past the last place: from the start", await seen("z", 1), ["b", { reached: 1, of: 3, last: "b" }]);
  is("no time, and nothing to walk", [await seen(null, 0), await seen("a", 9, [])], [["", { reached: 0, of: 3, last: null }], ["", { reached: 0, of: 0, last: null }]]);

  part("A run with many stores ends in time, and every part gets its share");
  await indexed(folders);
  const first = await run();
  is("inside the function's limit", [first.status, first.ms < LIMIT_MS], [200, true]);
  is("each part stopped partway and said so", walks(first.body).map((w) => w !== "unknown" && w.reached > 0 && !w.done && w.of === 300), [true, true, true, true]);
  is("every request had a hard end inside the limit", [left.length > 0, Math.max(...left) <= LIMIT_MS - 1_000], [true, true]);

  part("The next days go on from there, until every store of every part was reached");
  const total = walks(first.body).map((w) => (w === "unknown" ? 0 : w.reached));
  let days = 1;
  while (Math.min(...total) < folders.length && days < 40) {
    clock += 86_400_000;
    if (calendarWindow(clock).id !== "2026-11") break;
    const next = await run();
    days += 1;
    walks(next.body).forEach((w, i) => { total[i] += w === "unknown" ? 0 : w.reached; });
    // Settling keeps its place as month/folder.
    is(`day ${days}: in time, each place kept right after the stores already reached`,
      [next.ms < LIMIT_MS, await Promise.all(PARTS.map(kept))],
      [true, total.map((n, i) => `${i === 0 ? "2026-11/" : ""}${folders[(n - 1) % folders.length]}`)]);
  }
  is("every store of every part was reached within the month", total.map((n) => n >= folders.length), [true, true, true, true]);

  part("Few stores: all of them, every day");
  redis.clear();
  await indexed(folders.slice(0, 3));
  await run();
  clock += 86_400_000;
  is("done, the day after too", walks((await run()).body), PARTS.map(() => ({ reached: 3, of: 3, done: true })));

  part("A place that does not read, or could not be kept");
  for (const [name, at] of [["video", "settle"], ["video", "video"], ["visits", "visits"], ["orders", "orders"]] as const) {
    instead = (c) => (c[0] === "GET" && c[1] === `nl:usage-watch:at:${at}` ? { odd: true } : undefined);
    const before = await kept(at);
    const { status, body } = await run();
    is(`${at}: said as unread, nothing walked, its place left; the others walked`,
      [status, body.ok, body.unread, walks(body).map((w) => w === "unknown"), await kept(at)],
      [503, false, [name], PARTS.map((p) => p === at), before]);
  }
  instead = (c) => (c[0] === "SET" && String(c[1]).startsWith("nl:usage-watch:at:") ? { odd: true } : undefined);
  const unkept = await run();
  is("not kept: the run is done all the same", [unkept.status, walks(unkept.body).every((w) => w !== "unknown" && w.done)], [200, true]);
  instead = () => undefined;

  part("The delivery notices stop at the run's end, and the rest are written the next day");
  redis.clear();
  fixture.reset();
  const owners = Array.from({ length: 20 }, (_, i) => `owner${i}@example.com`);
  for (const [i, owner] of owners.entries()) {
    await rememberFolderOwner(folder(i), owner);
    await recordDelivery(`stores/${folder(i)}/prod01/file.zip`, DELIVERY_ALLOWANCE_BYTES + 1024);
  }
  mailMs = 4_000;
  const some = await run();
  is("stopped in time, and said how many are left", [some.status, some.ms < LIMIT_MS, (some.body.told ?? 0) > 0, (some.body.notReached ?? 0) > 0, (some.body.told ?? 0) + (some.body.notReached ?? 0)], [200, true, true, true, 20]);
  clock += 86_400_000;
  const rest = await run();
  is("the next run writes to the others", [rest.body.told, rest.body.notReached], [some.body.notReached, 0]);
  const wrote = fixture.sent.flatMap((m) => m.to);
  is("each owner once", [wrote.length, new Set(wrote).size], [20, 20]);
  done();
}

main().catch((error) => {
  console.log(error);
  process.exit(1);
});
