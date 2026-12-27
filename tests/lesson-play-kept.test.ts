/**
 * What a press of Play on a lesson video leaves for the page it sends the browser back to, and for the same person's
 * next press (lib/lesson-play.ts): a ticket taken once, and one live token a person a store.
 */
import * as play from "@/lib/lesson-play";
import { PLAY_REUSE_MIN_SECONDS, PLAY_TICKET_SECONDS } from "@/lib/lesson-play-rules";
import { STREAM_PLAYER_ORIGIN, streamPath } from "@/lib/stream-rules";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const LIBRARY = "12345";
const FOLDER = "a".repeat(32);
const VIDEO = "0b7c1d2e-3f40-4a5b-8c6d-7e8f9a0b1c2d";
const PATH = streamPath(FOLDER, "lesson000001", VIDEO);
const one = async (command: (string | number)[]) => (await redis.pipeline([command]))[0];

/** Runs `work` with the answers to a step that `picks` one of its commands changed by `reply`. */
async function answered<T>(picks: (command: (string | number)[]) => boolean, reply: () => unknown, work: () => Promise<T>): Promise<T> {
  const pipeline = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    const replies = await pipeline(commands);
    return commands.map((command, i) => (picks(command) ? reply() : replies[i]));
  }) as typeof redis.pipeline;
  try {
    return await work();
  } finally {
    redis.pipeline = pipeline;
  }
}

async function main(): Promise<void> {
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
  done();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
