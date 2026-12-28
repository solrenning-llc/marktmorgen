/**
 * Playback held for a lesson's player token, watched, and given back (lib/watch.ts, holdPlayback, measure, measureDue).
 *
 * The same journey runs against the in-memory stand-in (tests/video-playback-held.test.ts, in npm test) and a real
 * Redis (tests/security/watch-hold.redis-run.ts, in the product checks' Redis job), so the stand-in's three steps and
 * the scripts themselves are held to the same answers.
 */
import { STREAM_API_ORIGIN } from "@/lib/stream-rules";
import { type HoldAnswer, holdPlayback, measure, measureDue } from "@/lib/watch";
import { HOLD_MIN_SECONDS, HOLD_SETTLE_MS, MEASURE_EVERY_MS, MEASURE_SOON_MS } from "@/lib/watch-rules";

export type Command = (string | number)[];
export type Is = (what: string, got: unknown, want: unknown) => void;
export type World = {
  is: Is;
  part: (name: string) => void;
  /** Straight to the database, past what `before` sets. */
  run: (commands: Command[]) => Promise<unknown[]>;
  /** Does `work` once, just before the first request whose first command `picks` is sent. */
  before: (picks: (command: Command) => boolean, work: () => Promise<void>) => void;
};

export const LIBRARY = "12345";
export const FOLDER = "a".repeat(32);
export const COLLECTION = "11111111-2222-4333-8444-555555555555";
export const VIDEO = "0b7c1d2e-3f40-4a5b-8c6d-7e8f9a0b1c2d";
/** Another video, whose id begins as that one's. */
export const TWIN = "0b7c1d2e-9f40-4a5b-8c6d-7e8f9a0b1c2d";
/** The middle of a month: a reading belongs to the month it is made in. */
export const START = Date.UTC(2026, 10, 15);
export const WINDOW = "2026-11";
export const HOUR = 3600;
export const LIMIT = 4 * HOUR;
export const HOLDS = `nl:watch:hold:${FOLDER}`;
export const ANON = `nl:watch:anon:${FOLDER}:${WINDOW}`;
export const SECONDS = `nl:watch:sec:${FOLDER}:${WINDOW}`;
export const LAST = `nl:watch:last:${FOLDER}`;
export const OPENED = `nl:watch:opened:${FOLDER}`;
export const DUE = "nl:watch:due";

/** What the video service says was watched of each video. */
export const service: { videos: Record<string, number> } = { videos: {} };
/** The video service's list; null for any other address. */
export function serviceAnswer(input: string | URL | Request): Response | null {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.origin !== STREAM_API_ORIGIN || url.pathname !== `/library/${LIBRARY}/videos`) return null;
  const items = Object.entries(service.videos).map(([guid, totalWatchTime]) => ({ guid, collectionId: COLLECTION, totalWatchTime }));
  const page = Number(url.searchParams.get("page") ?? "1");
  return new Response(JSON.stringify({ totalItems: items.length, currentPage: page, itemsPerPage: 1000, items: items.slice((page - 1) * 1000, page * 1000) }));
}
export function setKeys(): void {
  process.env.BUNNY_STREAM_LIBRARY_ID = LIBRARY;
  process.env.BUNNY_STREAM_API_KEY = "bunny-api-key-only-a-stand-in";
  process.env.BUNNY_STREAM_TOKEN_KEY = "bunny-token-key-only-a-stand-in";
}

export const hold = (wanted: number, previewOf: string | null = null, now = START) => holdPlayback(FOLDER, WINDOW, LIMIT, wanted, now, previewOf);
export const seconds = (answers: HoldAnswer[]) => answers.reduce<number>((sum, a) => sum + (typeof a === "number" ? a : 0), 0);

/** Reads what is kept, without the random mark of each hold. */
export function reader({ run }: Pick<World, "run">) {
  const one = async (command: Command) => (await run([command]))[0];
  return {
    one,
    /** Each token held: its member without its mark, and its end in seconds from START. */
    held: async () => {
      const flat = (await one(["ZRANGE", HOLDS, 0, -1, "WITHSCORES"])) as string[];
      return flat.flatMap((unit, i) => (i % 2 ? [] : [`${unit.replace(/:[0-9a-f]{12}:(?=[0-9]+(:[0-9]+)?$)/, ":")} ${(Number(flat[i + 1]) - START) / 1000}`])).sort();
    },
    inLine: async () => {
      const at = await one(["ZSCORE", DUE, FOLDER]);
      return at === null ? null : Number(at) - START;
    },
  };
}

/** An empty database but for a window with `left` seconds not measured yet. */
export async function fresh({ run }: Pick<World, "run">, left: number): Promise<void> {
  service.videos = { [VIDEO]: 0, [TWIN]: 0 };
  await run([
    ["DEL", HOLDS, ANON, SECONDS, LAST, OPENED, DUE, `nl:watch:folders:${WINDOW}`],
    ["SET", `nl:stream:col:${FOLDER}`, COLLECTION],
    ["SET", SECONDS, String(LIMIT - left)],
    ["HSET", LAST, VIDEO, "0", TWIN, "0"],
  ]);
}

export async function runWatchHold(world: World): Promise<void> {
  const { is, part, run, before } = world;
  const { one, held, inLine } = reader(world);
  const at = (seconds: number) => START + seconds * 1000;
  const start = (left: number) => fresh(world, left);

  part("what is held never passes what the window has left");
  await start(59);
  is("less than a minute left: paused", await hold(HOUR), "paused");
  is("nothing stays held, nor is the store put in line for it", [await held(), await inLine(), await one(["GET", OPENED])], [[], null, null]);
  await start(60);
  is("a minute left: a minute", await hold(HOUR), 60);
  is("held to the second, to its end, and the store is in line", [await held(), await inLine(), await one(["GET", OPENED])], [["s:60 60"], MEASURE_SOON_MS, String(START)]);
  const kept = Number(await one(["TTL", OPENED]));
  is("the opened mark is kept a week", kept > 7 * 24 * HOUR - 60 && kept <= 7 * 24 * HOUR, true);
  await start(2000);
  is("the first takes what it asks for, the second what is left", [await hold(1500), await hold(1500)], [1500, 500]);
  is("a part grant holds its own seconds, not more", await held(), ["s:1500 1500", "s:500 500"]);
  await start(2000);
  is("a part of five minutes leaves the rest to the next", [await hold(1910), await hold(300), await hold(300)], [1910, 90, { busy: at(90) + HOLD_SETTLE_MS + MEASURE_EVERY_MS + MEASURE_SOON_MS }]);
  await start(HOUR);
  const together = await Promise.all(Array.from({ length: 30 }, () => hold(1500)));
  is("thirty at once share the hour, and it is all given", [seconds(together), await held()], [HOUR, ["s:1500 1500", "s:1500 1500", "s:600 600"]]);
  await start(LIMIT);
  is("a token never lasts more than a player's four hours", await holdPlayback(FOLDER, WINDOW, 10 * HOUR, 9 * HOUR, START), 4 * HOUR);
  await start(LIMIT);
  is("a press in the middle of a second: to the end of it", [await hold(301, null, START + 1), await held()], [301, ["s:301 302"]]);
  await one(["ZADD", DUE, at(5), FOLDER]);
  await hold(300);
  is("a store in line keeps its place", await inLine(), 5000);

  part("full for now is not used up");
  await start(1500);
  await hold(1200);
  await hold(1500, null, at(100));
  is("told when the earliest is read back at the latest", await hold(1500, null, at(200)), { busy: at(400) + HOLD_SETTLE_MS + MEASURE_EVERY_MS + MEASURE_SOON_MS });
  is("only the first two are held", await held(), ["s:1200 1200", "s:300 400"]);
  await one(["ZREM", DUE, FOLDER]);
  await hold(1500, null, at(200));
  is("and whoever is told to wait puts the store back in line", await inLine(), 200_000 + MEASURE_SOON_MS);

  part("a free preview leaves the store's students their share");
  await start(LIMIT);
  const visitors: HoldAnswer[] = [];
  for (let i = 0; i < 6; i += 1) visitors.push(await hold(1800, VIDEO));
  is("visitors hold half at the most, then are told the rest is kept", [visitors.slice(0, 4), visitors.slice(4)], [[1800, 1800, 1800, 1800], ["kept", "kept"]]);
  is("a student still plays", await hold(1800), 1800);
  await start(LIMIT);
  await one(["SET", ANON, String(LIMIT / 2 - 90)]);
  is("over the window too, by what was watched, not only at once", [await hold(1800, VIDEO), await hold(1800, VIDEO)], [90, "kept"]);
  await start(LIMIT / 2);
  is("half of what is left, not only of the window", [await hold(HOUR, VIDEO), await hold(300, VIDEO)], [HOUR, "kept"]);
  await start(121);
  is("the students' half is rounded up", [await hold(300, VIDEO), await hold(300)], [60, 61]);
  await start(LIMIT);
  await hold(3 * HOUR + 1800);
  is("no more than what students leave free", await hold(HOUR, VIDEO), "kept");
  await start(LIMIT);
  await one(["SET", ANON, String(LIMIT / 2)]);
  is("a press that holds nothing puts no store in line to be read", [await hold(1800, VIDEO), await held(), await inLine()], ["kept", [], null]);
  // GPT-6.1 Terra and Gemini 4 Neon on #6095: "busy" is for time that may come back, never for what is gone for the window.
  await start(LIMIT / 2);
  await one(["SET", ANON, String(LIMIT / 2)]);
  await hold(LIMIT / 2 - 50);
  await one(["ZREM", DUE, FOLDER]);
  is("the previews' part used up, and students holding the rest: kept, not busy, and no store put in line", [await hold(600, VIDEO), await inLine()], ["kept", null]);
  await start(100);
  await hold(60);
  await one(["ZREM", DUE, FOLDER]);
  is("less than a minute past the students' part, whatever comes back: kept", [await hold(600, VIDEO), await inLine()], ["kept", null]);
  await start(200);
  await hold(150);
  is("a minute past it once what is held comes back: busy", typeof await hold(600, VIDEO), "object");
  await start(LIMIT);
  await hold(LIMIT / 2, VIDEO);
  await hold(LIMIT / 2 - 30);
  is("the previews' part only held, not watched: busy, since it may come back", typeof await hold(600, VIDEO), "object");
  await start(30);
  is("nothing left at all: paused, for a visitor too", await hold(300, VIDEO), "paused");

  part("what was watched under a preview counts against the previews, once");
  await start(LIMIT);
  await hold(600, VIDEO);
  const parts: unknown[] = [];
  for (const [i, grew] of [100, 100, 150, 400].entries()) {
    service.videos[VIDEO] += grew;
    parts.push([await measure(FOLDER, at(60 + i)), await one(["GET", ANON]), await held()]);
  }
  is("to the second, up to what it held, whatever the number of readings", parts, [[100, "100", ["p:" + VIDEO + ":600:100 600"]], [100, "200", ["p:" + VIDEO + ":600:200 600"]], [150, "350", ["p:" + VIDEO + ":600:350 600"]], [400, "600", ["p:" + VIDEO + ":600:600 600"]]]);
  is("all of it is in the window's figure", await one(["GET", SECONDS]), "750");
  service.videos[TWIN] += 500;
  await hold(300, TWIN, at(70));
  service.videos[VIDEO] += 50;
  await measure(FOLDER, at(80));
  is("each video's watching is its own previews'", [await one(["GET", ANON]), await one(["GET", SECONDS])], ["900", "1300"]);
  await start(LIMIT);
  await hold(300, VIDEO);
  await hold(200, VIDEO, at(1));
  await hold(300);
  service.videos[VIDEO] += 350;
  await measure(FOLDER, at(60));
  is("two previews of one video share its watching, in the order they end; a student's token counts none", [await one(["GET", ANON]), await held()], ["350", ["p:" + VIDEO + ":200:200 201", "p:" + VIDEO + ":300:150 300", "s:300 300"]]);
  // GPT-6.1 Terra on #6095: the service does not say who watched, so a student's minutes of a video count as its previews' first.
  await start(LIMIT);
  await hold(300, VIDEO);
  await hold(1500);
  service.videos[VIDEO] += 100;
  await measure(FOLDER, at(60));
  is("a student's watching of a video with a preview out is the preview's first", [await one(["GET", ANON]), await one(["GET", SECONDS])], ["100", "100"]);
  service.videos[VIDEO] += 900;
  await measure(FOLDER, at(120));
  is("never past what the preview held; the rest is the students'", [await one(["GET", ANON]), await one(["GET", SECONDS])], ["300", "1000"]);
  await start(LIMIT);
  await one(["SET", ANON, String(LIMIT / 2 - 600)]);
  await hold(300, VIDEO);
  service.videos[VIDEO] += 100;
  await measure(FOLDER, at(60));
  is("what of a preview was counted is not held against the next one too", await hold(1800, VIDEO, at(61)), 300);
  const anonKept = Number(await one(["TTL", ANON]));
  is("the figure is kept past the window", anonKept > 39 * 24 * HOUR && anonKept <= 40 * 24 * HOUR, true);
  await start(LIMIT);
  let played = 0;
  for (let day = 0; day < 12; day += 1) {
    const now = day * 24 * HOUR;
    if ((await hold(1200, VIDEO, at(now))) === 1200) played += 1;
    service.videos[VIDEO] += 120;
    await measure(FOLDER, at(now + 600));
    await measure(FOLDER, at(now + 3 * HOUR));
  }
  is("a preview a day plays every day: what nobody watched goes back to the previews", [played, await one(["GET", ANON]), await held()], [12, "1440", []]);
  service.videos[VIDEO] += 900;
  await measure(FOLDER, at(13 * 24 * HOUR));
  is("what is watched with no preview held is the students' alone", [await one(["GET", ANON]), await one(["GET", SECONDS])], ["1440", "2340"]);

  part("a reading gives back what ran out, with what was watched");
  await start(HOUR);
  await hold(1500);
  const settled = 1500 + HOLD_SETTLE_MS / 1000;
  is("an interval after its end, not before", [await measure(FOLDER, at(settled) - 1), await held(), await measure(FOLDER, at(settled)), await held()], [0, ["s:1500 1500"], 0, []]);
  await hold(1500);
  service.videos[VIDEO] = 600;
  is("the ten minutes watched are added", [await measure(FOLDER, at(settled)), await held()], [600, []]);
  is("and the room is the hour less them", await hold(2 * HOUR), HOUR - 600);
  is("the store is in the month's list, and the figures are kept", [await one(["SMEMBERS", `nl:watch:folders:${WINDOW}`]), Number(await one(["TTL", SECONDS])) > 399 * 24 * HOUR, Number(await one(["TTL", `nl:watch:folders:${WINDOW}`])) > 399 * 24 * HOUR], [[FOLDER], true, true]);

  part("a reading writes all of it, or none");
  const state = async () => [await one(["GET", SECONDS]), await one(["GET", ANON]), await held(), await one(["HGET", LAST, VIDEO])];
  for (const [what, key, value] of [["the window's figure", SECONDS, "12.5"], ["the previews' figure", ANON, "many"], ["a figure past counting", SECONDS, "9".repeat(16)], ["the window's figure with a zero before it", SECONDS, "01"], ["the previews' figure with a zero before it", ANON, "00"]] as const) {
    await start(HOUR);
    await hold(300);
    await hold(300, VIDEO);
    await one(["SET", key, value]);
    service.videos[VIDEO] = 200;
    const was = await state();
    is(`${what} cannot be read: nothing is added, counted or given back`, [await measure(FOLDER, at(5 * HOUR)), await state()], [null, was]);
    await one(["SET", key, "0"]);
    is(`${what} mended: the next reading does it all`, [await measure(FOLDER, at(5 * HOUR)), await state()], [200, [key === SECONDS ? "200" : String(LIMIT - HOUR + 200), "200", [], "200"]]);
  }
  await start(HOUR);
  await hold(300);
  await run([["DEL", ANON], ["SADD", ANON, "x"]]);
  service.videos[VIDEO] = 200;
  const failed = await measure(FOLDER, at(5 * HOUR)).then(() => "answered", () => "failed");
  is("a figure of another kind: the reading fails, and nothing is given back", [failed, await one(["GET", SECONDS]), await held(), await one(["HGET", LAST, VIDEO])], ["failed", String(LIMIT - HOUR), ["s:300 300"], "0"]);
  await start(HOUR);
  service.videos[VIDEO] = 200;
  before((c) => c[0] === "EVAL" && String(c[1]).includes("watch-read"), async () => void (await measure(FOLDER, at(1))));
  is("two readings at once: what was watched is added once", [await measure(FOLDER, at(2)), await one(["GET", SECONDS])], [null, String(LIMIT - HOUR + 200)]);
  await start(HOUR);
  service.videos = Object.fromEntries(Array.from({ length: 1001 }, (_, i) => [`${String(i).padStart(8, "0")}-3f40-4a5b-8c6d-7e8f9a0b1c2d`, 1]));
  const [first, last] = [Object.keys(service.videos)[0], Object.keys(service.videos)[1000]];
  is("more videos than one call takes are read and kept, and the ones gone are forgotten", [await measure(FOLDER, START), await one(["HLEN", LAST]), await one(["GET", SECONDS]), await one(["HMGET", LAST, first, last, VIDEO])], [1001, 1001, String(LIMIT - HOUR + 1001), ["1", "1", null]]);

  part("a store is read while time is held, or a token's video may still play");
  const due = async (now: number) => {
    await measureDue(Date.now() + 60_000, at(now));
    return [await inLine(), await held()];
  };
  await start(HOUR);
  await hold(1500);
  is("read before its end: in line, held", await due(0.2 * HOUR), [(0.2 + 1) * HOUR * 1000, ["s:1500 1500"]]);
  is("read once it went back: still in line", await due(3 * HOUR), [4 * HOUR * 1000, []]);
  is("read past a player's four hours and one more: out of line", await due(6 * HOUR), [null, []]);
  await start(HOUR);
  await hold(1500);
  await run([["DEL", OPENED], ["ZADD", DUE, 0, FOLDER]]);
  is("held, its mark gone: in line", await due(0.5 * HOUR), [1.5 * HOUR * 1000, ["s:1500 1500"]]);
  await start(HOUR);
  await one(["ZADD", DUE, 0, FOLDER]);
  before((c) => c[0] === "EVAL" && String(c[1]).includes("watch-leave"), async () => void (await hold(1500, null, at(HOUR))));
  is("a press while it leaves the line keeps it there", await due(HOUR), [2 * HOUR * 1000, ["s:1500 5100"]]);
  await start(HOUR);
  await one(["ZADD", DUE, 0, FOLDER]);
  before((c) => c[0] === "EVAL" && String(c[1]).includes("watch-leave"), async () => void (await one(["SET", OPENED, String(at(HOUR))])));
  is("and so does a page opened then, which holds nothing", await due(HOUR), [2 * HOUR * 1000, []]);

  part("a hold that cannot read what is kept grants nothing and writes nothing");
  for (const [what, set, previewOf] of [
    ["the measured figure", ["SET", SECONDS, "12.5"], null],
    ["the measured figure, below nothing", ["SET", SECONDS, "-1"], null],
    ["the previews' figure", ["SET", ANON, "1500.5"], VIDEO],
    ["the measured figure, a zero before it", ["SET", SECONDS, "01"], null],
    ["the previews' figure, a zero before it", ["SET", ANON, "00"], VIDEO],
    ["a token held in another shape", ["ZADD", HOLDS, START, "x:0"], null],
    ["a preview's with no seconds counted", ["ZADD", HOLDS, START, `p:${VIDEO}:0a:300`], null],
    ["the figure of another kind", ["SADD", SECONDS, "x"], null],
  ] as [string, Command, string | null][]) {
    await start(HOUR);
    await run([["DEL", String(set[1])], set]);
    const was = await one(["ZCARD", HOLDS]);
    is(what, [await hold(300, previewOf), await one(["ZCARD", HOLDS]), await inLine(), await one(["GET", OPENED])], [null, was, null, null]);
  }
  await start(HOUR);
  is("the shortest is a minute", [await hold(HOLD_MIN_SECONDS - 1), await held(), await hold(HOLD_MIN_SECONDS)], [null, [], 60]);
  is("a preview of no video, a month that is not one, a limit or a time that is no whole number", [
    await hold(300, "x"), await hold(300, VIDEO.slice(0, 8)), await holdPlayback(FOLDER, "11/2026", LIMIT, 60, START), await holdPlayback(FOLDER, WINDOW, 90.5, 60, START), await hold(90.5), await holdPlayback("x", WINDOW, LIMIT, 60, START),
  ], [null, null, null, null, null, null]);
}
