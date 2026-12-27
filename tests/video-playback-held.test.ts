/**
 * The two pieces a press of Play on a lesson video is built from, on their own:
 *
 *   - the playback a player token allows is held against the window's room before it is signed, and goes back at a
 *     reading made once the token has run out (lib/watch.ts, holdPlayback, measure, measureDue; lib/stream.ts,
 *     playerFor's `life`);
 *   - what a press leaves for the page it sends the browser back to, and for the same person's next press
 *     (lib/lesson-play.ts).
 */
import { nonPayingWorst, videoReadingsCost } from "./plan-cost-registry";
import * as play from "@/lib/lesson-play";
import { PLAY_REUSE_MIN_SECONDS, PLAY_TICKET_SECONDS } from "@/lib/lesson-play-rules";
import { playerFor } from "@/lib/stream";
import { STREAM_API_ORIGIN, STREAM_PLAYER_ORIGIN, streamPath } from "@/lib/stream-rules";
import { holdPlayback, measure, measureDue } from "@/lib/watch";
import { HOLD_SETTLE_MS, HOLD_UNIT_SECONDS, MEASURE_EVERY_MS, MEASURE_SOON_MS } from "@/lib/watch-rules";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const LIBRARY = "12345";
process.env.BUNNY_STREAM_LIBRARY_ID = LIBRARY;
process.env.BUNNY_STREAM_API_KEY = "bunny-api-key-only-a-stand-in";
process.env.BUNNY_STREAM_TOKEN_KEY = "bunny-token-key-only-a-stand-in";

const FOLDER = "a".repeat(32);
const COLLECTION = "11111111-2222-4333-8444-555555555555";
const VIDEO = "0b7c1d2e-3f40-4a5b-8c6d-7e8f9a0b1c2d";
const PATH = streamPath(FOLDER, "lesson000001", VIDEO);
const WINDOW = "2026-11";
const HOLDS = `nl:watch:hold:${FOLDER}`;
const ANON = `nl:watch:anon:${FOLDER}:${WINDOW}`;
const DUE = "nl:watch:due";
// From the middle of that month, whatever day this runs: a reading belongs to the month it is made in.
const clock = Date.now.bind(Date);
const shift = Date.UTC(2026, 10, 15) - clock();
Date.now = () => clock() + shift;

let watchedAtService = 0;
/** Another video whose id begins with the same eight characters, and what was watched of it. */
const TWIN = "0b7c1d2e-9f40-4a5b-8c6d-7e8f9a0b1c2d";
let twinAtService = 0;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  if (url.origin !== STREAM_API_ORIGIN || url.pathname !== `/library/${LIBRARY}/videos`) return new Response("{}", { status: 404 });
  const items = url.searchParams.get("collection") === COLLECTION ? [{ guid: VIDEO, collectionId: COLLECTION, totalWatchTime: watchedAtService }, { guid: TWIN, collectionId: COLLECTION, totalWatchTime: twinAtService }] : [];
  return new Response(JSON.stringify({ totalItems: items.length, currentPage: Number(url.searchParams.get("page") ?? "1"), itemsPerPage: 1000, items }));
}) as typeof fetch;

const HOUR = 3600;
const LIMIT = 4 * HOUR;
const one = async (command: (string | number)[]) => (await redis.pipeline([command]))[0];
const count = () => one(["ZCARD", HOLDS]);
const inLine = async () => typeof (await one(["ZSCORE", DUE, FOLDER])) === "string";

/** A window with `left` seconds not measured yet. */
async function fresh(left: number): Promise<void> {
  redis.clear();
  watchedAtService = 0;
  await redis.pipeline([
    ["SET", `nl:stream:v:${VIDEO}`, JSON.stringify({ id: VIDEO, path: PATH, name: "a.mp4", type: "video/mp4", bytes: 1, state: "ready", at: Date.now(), seconds: 600, width: 1920, height: 1080, settled: true })],
    ["SET", `nl:stream:col:${FOLDER}`, COLLECTION],
    ["SET", `nl:watch:sec:${FOLDER}:${WINDOW}`, String(LIMIT - left)],
  ]);
}
const hold = (wanted: number, previewOf: string | null = null, now = Date.now()) => holdPlayback(FOLDER, WINDOW, LIMIT, wanted, now, previewOf);

/** Runs `work` with the answers to a step that `picks` one of its commands changed by `reply`. */
async function answered<T>(picks: (command: (string | number)[]) => boolean, reply: (command: (string | number)[], was: unknown) => unknown, work: () => Promise<T>): Promise<T> {
  const pipeline = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    const replies = await pipeline(commands);
    return commands.map((command, i) => (picks(command) ? reply(command, replies[i]) : replies[i]));
  }) as typeof redis.pipeline;
  try {
    return await work();
  } finally {
    redis.pipeline = pipeline;
  }
}
const lost = () => {
  throw new Error("The operation was aborted due to timeout");
};

async function main(): Promise<void> {
  part("what is held never passes what the window has left");
  {
    await fresh(59);
    is("less than a minute left: paused", await hold(HOUR), "paused");
    is("nothing stays held, nor is the store put in line for it", [await count(), await inLine()], [0, false]);
    await fresh(60);
    is("a minute left: a minute", await hold(HOUR), 60);
    await fresh(2000);
    is("the first takes what it asks for", await hold(1500), 1500);
    is("the second takes what is left", await hold(1500), 500);
    is("held as whole units: five and two", await count(), 7);
    await fresh(HOUR);
    const together = await Promise.all(Array.from({ length: 30 }, () => hold(1500)));
    const granted = together.filter((a): a is number => typeof a === "number");
    is("thirty at once stay within the hour", granted.reduce((a, b) => a + b, 0) <= HOUR, true);
    await fresh(LIMIT);
    is("no more than what was asked for, also when it is no whole number of units", [await hold(301, null, 1_800_000_000_000), await one(["ZRANGE", HOLDS, 0, -1, "WITHSCORES"]).then((list) => (list as string[]).filter((_, i) => i % 2))],
      [301, ["1800000301000", "1800000301000"]]);
    is("a hold never asks for more than a player's four hours", await fresh(LIMIT).then(() => hold(9 * HOUR)), LIMIT);
  }

  part("what the readings of a store in its trial cost is counted");
  const readings = videoReadingsCost("creator");
  is("whole, in the worst month of a store that pays nothing", [readings > 0, Math.abs(nonPayingWorst() - nonPayingWorst(0) - readings) < 1e-9], [true, true]);

  part("full for now is not used up");
  {
    await fresh(1500);
    const now = Math.ceil(Date.now() / 1000) * 1000;
    await hold(1500, null, now);
    const full = await hold(1500, null, now + 1000);
    const until = full !== null && typeof full === "object" ? full.busy : 0;
    is("told when the earliest is read back at the latest", until, now + 1500 * 1000 + HOLD_SETTLE_MS + MEASURE_EVERY_MS + MEASURE_SOON_MS);
    is("only the first one's units are held", await count(), 5);
  }

  part("a free preview leaves the store's students their share");
  {
    await fresh(LIMIT);
    let anonymous = 0;
    let last: unknown = null;
    for (let i = 0; i < 12; i += 1) {
      last = await hold(1800, VIDEO);
      if (typeof last === "number") anonymous += last;
    }
    is("visitors hold half at the most", anonymous, LIMIT / 2);
    is("then they are told the rest is kept", last, "kept");
    is("a student still plays", await hold(1800), 1800);
    await fresh(LIMIT);
    await one(["SET", ANON, String(LIMIT / 2 - 90)]);
    is("over the window too, by what was watched, not only at once", [await hold(1800, VIDEO), await hold(1800, VIDEO)], [90, "kept"]);
    // Two of the four hours measured: visitors hold half of the two left, though their half of the window is untouched.
    await fresh(LIMIT / 2);
    is("half of what is left, not only of the window", [await hold(HOUR, VIDEO), await hold(300, VIDEO)], [HOUR, "kept"]);
    is("a preview of no video is not held", await hold(300, "x"), null);
    // Nothing held and nothing granted: there is nothing to read, however often it is pressed.
    await fresh(LIMIT);
    await one(["SET", ANON, String(LIMIT / 2)]);
    is("a press that holds nothing puts no store in line to be read", [await hold(1800, VIDEO), await count(), await inLine()], ["kept", 0, false]);
    is("(control) one that holds does", [await hold(1800), await inLine()], [1800, true]);
    // Others hold it all, and the store's place in line is gone: whoever is told to wait puts it back.
    await fresh(300);
    await hold(1800);
    await one(["ZREM", DUE, FOLDER]);
    is("a press told that others hold the time does too", [typeof (await hold(1800)), await inLine()], ["object", true]);

    // Two minutes watched under each preview of twenty: what nobody watched goes back to the previews too.
    await fresh(LIMIT);
    const start = Date.now();
    let played = 0;
    for (let day = 0; day < 12; day += 1) {
      const now = start + day * 24 * HOUR * 1000;
      if ((await hold(1200, VIDEO, now)) === 1200) played += 1;
      watchedAtService += 120;
      await measure(FOLDER, now + 600_000);
      await measure(FOLDER, now + 3 * HOUR * 1000);
    }
    is("a preview a day plays every day", [played, await one(["GET", ANON]), await count()], [12, String(12 * 120), 0]);
    watchedAtService += 900;
    await measure(FOLDER, start + 13 * 24 * HOUR * 1000);
    is("what is watched with no preview held is the students' alone", await one(["GET", ANON]), String(12 * 120));
    const later = start + 14 * 24 * HOUR * 1000;
    await hold(300, VIDEO, later);
    watchedAtService += 5000;
    await measure(FOLDER, later + 3 * HOUR * 1000);
    is("nor more than a preview held", await one(["GET", ANON]), String(12 * 120 + 300));
    await hold(300, VIDEO.replace("0b7c1d2e", "1b7c1d2e"), later);
    watchedAtService += 60;
    await measure(FOLDER, later + 3 * HOUR * 1000);
    is("nor for another video's preview", await one(["GET", ANON]), String(12 * 120 + 300));

    // One preview, seen by every reading until its time is given back, while students watch the same video.
    await fresh(LIMIT);
    await hold(1800, VIDEO, start);
    const seen: unknown[] = [];
    for (const minutes of [10, 70, 130]) {
      watchedAtService += 1000;
      await measure(FOLDER, start + minutes * 60_000);
      seen.push([await one(["GET", ANON]), await count()]);
    }
    is("one preview is counted once, to the second, and its time stays held till its end", seen, [["1000", 6], ["1800", 6], ["1800", 0]]);
    // What of a unit was counted is not counted again, by the next reading nor by the room of the next preview.
    await fresh(LIMIT);
    await hold(600, VIDEO, start);
    const parts: unknown[] = [];
    for (const grew of [100, 100, 150, 400]) {
      watchedAtService += grew;
      await measure(FOLDER, start + 60_000);
      parts.push(await one(["GET", ANON]));
    }
    is("a unit counted in parts adds up to the unit", parts, ["100", "200", "350", "600"]);
    await fresh(LIMIT);
    await one(["SET", ANON, String(LIMIT / 2 - 600)]);
    await hold(300, VIDEO, start);
    watchedAtService += 100;
    await measure(FOLDER, start + 60_000);
    is("and holds only what is left of it against the next preview", await hold(1800, VIDEO, start), 300);
    // Two videos of the same first eight characters share the units: neither counts a second of one the other did.
    await fresh(LIMIT);
    await hold(300, VIDEO, start);
    twinAtService = 150;
    watchedAtService += 100;
    await measure(FOLDER, start + 60_000);
    is("two videos alike fill one unit, and it stays one", [await one(["GET", ANON]), await count()], ["250", 1]);
    twinAtService += 100;
    watchedAtService += 100;
    await measure(FOLDER, start + 120_000);
    is("to the unit's end at the most", [await one(["GET", ANON]), await count()], ["300", 1]);
    twinAtService = 0;
    // The hold gives its units back after the reading saw them: the reading does not put them there again.
    await fresh(LIMIT);
    await hold(300, VIDEO, start);
    watchedAtService += 100;
    await answered((c) => c[0] === "ZRANGE", (_, said) => (void one(["DEL", HOLDS]), said), () => measure(FOLDER, start + 60_000));
    is("a unit given back while a reading runs stays given back", [await one(["GET", ANON]), await count()], ["100", 0]);
    // A reading between the two steps of a hold that is refused, or that takes less than it asked for.
    for (const [counted, answer, left] of [[LIMIT / 2, "kept", 0], [LIMIT / 2 - 400, 400, 2]] as const) {
      await fresh(LIMIT);
      await one(["SET", ANON, String(counted)]);
      const pipeline = redis.pipeline.bind(redis);
      let read = false;
      redis.pipeline = (async (commands: (string | number)[][]) => {
        const replies = await pipeline(commands);
        if (!read && commands[0][0] === "ZADD" && commands[0][1] === HOLDS) {
          read = true;
          watchedAtService += 100;
          await measure(FOLDER, start + 1000);
        }
        return replies;
      }) as typeof redis.pipeline;
      const got = await hold(1200, VIDEO, start);
      redis.pipeline = pipeline;
      is(`a reading in the middle of a hold answered ${answer}`, [read, got, await count()], [true, answer, left]);
    }
  }

  part("a press while its store leaves the line");
  {
    await fresh(LIMIT);
    await one(["DEL", `nl:watch:opened:${FOLDER}`]);
    await one(["ZADD", DUE, 1, FOLDER]);
    const real = redis.pipeline;
    const run = real.bind(redis);
    let pressed: unknown = null;
    redis.pipeline = (async (list: (string | number)[][]) => {
      if (pressed === null && list[0]?.[0] === "ZREM" && list[0][1] === DUE) {
        pressed = 0;
        pressed = await hold(1500);
      }
      return run(list);
    }) as typeof real;
    await measureDue(Date.now() + 10_000);
    redis.pipeline = real;
    is("its time is held, and the store is in line to give it back", [pressed, await count(), await inLine()], [1500, 5, true]);
    await one(["ZREMRANGEBYSCORE", HOLDS, "-inf", "+inf"]);
    await one(["DEL", `nl:watch:opened:${FOLDER}`]);
    await one(["ZADD", DUE, 1, FOLDER]);
    await measureDue(Date.now() + 10_000);
    is("with nothing held it leaves", await inLine(), false);
  }

  part("an answer that cannot be read holds, and grants nothing");
  {
    const units = (c: (string | number)[]) => c[1] === HOLDS;
    const cases: [string, (c: (string | number)[]) => boolean, (c: (string | number)[], was: unknown) => unknown, (string | null)?][] = [
      ["the count of units", (c) => c[0] === "ZCARD", () => "not a count"],
      ["the units added", (c) => c[0] === "ZADD" && units(c) && c[2] !== "XX", () => null],
      ["the measured figure", (c) => c[0] === "GET", () => "12.5"],
      ["the hold itself", (c) => c[0] === "ZADD" && units(c), lost],
      ["the units given back", (c) => c[0] === "ZREM" && units(c), () => "OK"],
      ["the place in line", (c) => c[0] === "ZADD" && c[1] === DUE, lost],
      ["the place in line, not confirmed", (c) => c[0] === "ZADD" && c[1] === DUE, () => null],
      ["the units moved to the token's end", (c) => c[2] === "XX", () => null],
      ["the opened mark", (c) => c[0] === "SET", () => null],
      ["the visitors' count", (c) => c[1] === ANON, () => "many", VIDEO],
      ["the visitors' count, not a whole number", (c) => c[1] === ANON, () => 1500.5, VIDEO],
      ["the units held, for a preview", (c) => c[0] === "ZRANGE", () => "many", VIDEO],
    ];
    for (const [what, picks, reply, previewOf] of cases) {
      await fresh(1000);
      is(what, await answered(picks, reply, () => hold(1500, previewOf)), null);
      is(`${what}: what may be held stays held, and is read`, [Number(await count()) > 0, await inLine()], [true, true]);
    }
    // A step that never reached the database, and an answer cut short: the store is still put in line.
    for (const [what, step] of [["the first step cut short", 0], ["the give-back never sent", 1]] as const) {
      await fresh(1000);
      const pipeline = redis.pipeline.bind(redis);
      let steps = 0;
      redis.pipeline = (async (commands: (string | number)[][]) => {
        const at = commands.some((c) => c[1] === HOLDS) ? steps++ : -1;
        if (at === 1 && step === 1) return lost();
        const replies = await pipeline(commands);
        return at === 0 && step === 0 ? replies.slice(0, -1) : replies;
      }) as typeof redis.pipeline;
      const got = await hold(1500);
      redis.pipeline = pipeline;
      is(what, [got, Number(await count()) > 0, await inLine()], [null, true, true]);
    }
    await fresh(1000);
    is("a player for less than the shortest, and one for the shortest", [await hold(59), await count(), await hold(60)], [null, 0, 60]);
    is("a month that is not one", await holdPlayback(FOLDER, "11/2026", LIMIT, 60), null);
    is("a limit that is not a whole number", await holdPlayback(FOLDER, WINDOW, 0.5, 60), null);
  }

  part("a reading gives back what ran out, after adding what was watched");
  {
    await fresh(HOUR);
    const now = Date.now();
    await hold(1500, null, now);
    is("ten minutes on, nothing goes back", [await measure(FOLDER, now + 600_000), await count()], [0, 5]);
    is("nor at its end, before the service has had an interval to count it", [await measure(FOLDER, now + 1800_000), await count()], [0, 5]);
    watchedAtService = 600;
    const sent: unknown[] = [];
    await answered((c) => c[0] === "INCRBY" || c[0] === "ZREMRANGEBYSCORE", (c) => (sent.push(c[0]), lost()), () => measure(FOLDER, now + 3 * HOUR * 1000)).catch(() => null);
    is("what was watched is written before any unit goes", sent[0], "INCRBY");
    await fresh(HOUR);
    await hold(1500, null, now);
    watchedAtService = 600;
    is("units that cannot be read: nothing is counted or given back", [await answered((c) => c[0] === "ZRANGE", () => null, () => measure(FOLDER, now + 3 * HOUR * 1000)), await count()], [null, 5]);
    is("nor when one comes without its end", [await answered((c) => c[0] === "ZRANGE", (_, said) => (said as string[]).slice(0, -1), () => measure(FOLDER, now + 3 * HOUR * 1000)), await count()], [null, 5]);
    is("an interval after its end, the ten minutes watched are added", await measure(FOLDER, now + 3 * HOUR * 1000), 600);
    is("and every unit went back", await count(), 0);
    is("the room is the hour less what was watched", await hold(2 * HOUR), HOUR - 600);

    // A part grant ends with its token, not with the time first asked for.
    await fresh(300);
    await hold(4 * HOUR, null, now);
    await measure(FOLDER, now + (300 + HOUR) * 1000 - 1);
    is("a part grant is held for an interval after its own end", await count(), 1);
    await measure(FOLDER, now + (301 + HOUR) * 1000);
    is("a part grant goes back an interval after its own end", await count(), 0);
  }

  part("the store is read while anything is held, and while a token's video may still play");
  {
    await fresh(HOUR);
    const now = Date.now();
    await hold(1500, null, now);
    const at = async (hours: number) => {
      await measureDue(Date.now() + 60_000, now + hours * HOUR * 1000);
      return [await inLine(), await count()];
    };
    is("read before its end: in line, held", await at(0.2), [true, 5]);
    is("read once it went back: still in line", await at(3), [true, 0]);
    is("read past a player's four hours and one more: out of line", await at(6), [false, 0]);
    await one(["ZADD", DUE, 0, FOLDER]);
    await answered((c) => c[0] === "ZCARD", () => "not a count", () => at(12));
    is("a count that cannot be read keeps it in line", await inLine(), true);
    await fresh(HOUR);
    await redis.pipeline([["ZADD", DUE, 0, FOLDER], ["ZADD", HOLDS, now + 20 * HOUR * 1000, "x:0"]]);
    is("held with no opened mark: in line", await at(12), [true, 1]);
  }

  part("a token is signed for the time given, or not at all");
  {
    await fresh(HOUR);
    const now = Date.now();
    const ends = async (life?: () => Promise<number | null>) => {
      const player = await playerFor(PATH, now, life);
      return player?.src ? Number(new URL(player.src).searchParams.get("expires")) - Math.floor(now / 1000) : null;
    };
    is("the seconds held", await ends(async () => 90), 90);
    is("none held", await ends(async () => null), null);
    is("never past four hours", await ends(async () => 4 * HOUR + 1), null);
    is("nor part of a second", await ends(async () => 1.5), null);
    is("nor none at all", await ends(async () => 0), null);
    is("the pages that do not hold yet keep their four hours", await ends(), 4 * HOUR);
  }

  part("what a press leaves for the page, taken once and only for its video");
  {
    redis.clear();
    const now = Date.now();
    const player = (left: number) => ({ src: `${STREAM_PLAYER_ORIGIN}/embed/${LIBRARY}/${VIDEO}?token=x&expires=${Math.floor(now / 1000) + left}`, width: 1920, height: 1080 });
    const ticket = await play.keepPlayTicket(PATH, player(1500));
    is("a ticket", play.isPlayTicket(ticket), true);
    const ttl = Number(await one(["TTL", `nl:learn:play:${ticket}`]));
    is("kept for two minutes at the most", ttl > 0 && ttl <= PLAY_TICKET_SECONDS, true);
    is("it gives its player", await play.takePlayTicket(ticket, PATH, now), player(1500));
    is("once", await play.takePlayTicket(ticket, PATH, now), null);
    is("never for another video", await play.takePlayTicket(await play.keepPlayTicket(PATH, player(1500)), `${PATH}x`, now), null);
    is("nor past its token's end", await play.takePlayTicket(await play.keepPlayTicket(PATH, player(0)), PATH, now), null);
    const elsewhere = { ...player(1500), src: `https://elsewhere.test/embed/1/2?expires=${Math.floor(now / 1000) + 1500}` };
    is("nor a player that is not the video service's", await play.takePlayTicket(await play.keepPlayTicket(PATH, elsewhere), PATH, now), null);
    is("a kept answer that was lost is no ticket", await answered((c) => c[0] === "SET", () => null, () => play.keepPlayTicket(PATH, player(1500))), null);

    const first = await play.claimPlaying("learner:1", FOLDER, now);
    const claim = first && "claim" in first ? first.claim : "";
    is("the first press of a person claims their place", claim.startsWith("claim:"), true);
    is("a second at the same moment gets none", await play.claimPlaying("learner:1", FOLDER, now), null);
    is("another person has their own", Object.keys((await play.claimPlaying("learner:2", FOLDER, now)) ?? {}), ["claim"]);
    is("the token takes the claim's place", await play.keepPlaying("learner:1", FOLDER, claim, PATH, player(1500), now), true);
    const next = await play.claimPlaying("learner:1", FOLDER, now);
    is("their next press is given it", next && "live" in next ? [next.live.pathname, next.live.player] : null, [PATH, player(1500)]);

    const second = await play.claimPlaying("learner:3", FOLDER, now);
    const short = second && "claim" in second ? second.claim : "";
    is("a token about to end is not kept", await play.keepPlaying("learner:3", FOLDER, short, PATH, player(PLAY_REUSE_MIN_SECONDS), now), false);
    is("and lets the place go", Object.keys((await play.claimPlaying("learner:3", FOLDER, now)) ?? {}), ["claim"]);
  }
  is("a unit is five minutes", HOLD_UNIT_SECONDS, 300);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
