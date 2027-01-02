/**
 * A vote sent as its poll closes (#4006). `vote` asked whether the poll had closed once, before it waited for the
 * member's lock: a vote that waited there, or that read the record again, was counted after people had read the final
 * result. It is now asked again right before the write. Synthetic only: the real lib/community-polls.ts on the
 * in-memory Redis, with the program's clock moved by the test.
 */
import { vote, type Poll } from "@/lib/community-polls";
import { dataUsed } from "@/lib/store-data";
import { store as redis } from "./redis-stub";
import { ROOM } from "./data-room";
import { done, is, part } from "./check";

const ID = "pollclose", WHO = "mmmmmmmmmmmm";
const CLOSES = Math.floor(Date.now() / 1000) + 3_600;
const poll = (ends = CLOSES): Poll => ({ options: [{ id: "1", text: "Yes" }, { id: "2", text: "No" }], multi: false, ends, quiet: false });
const real = redis.pipeline.bind(redis), clock = Date.now;
const votes = (post: string) => `nl:cm:${ID}:pv:${post}`;

/** The tally, the member's vote, the post's place in the member's trace, and the room taken in the store. */
async function state(post: string) {
  const [tally, mine, trace] = await real([["HGETALL", `nl:cm:${ID}:pc:${post}`], ["HGET", votes(post), WHO], ["SISMEMBER", `nl:cm:${ID}:tr:${WHO}`, `v:${post}`]]);
  return [tally, mine, trace, (await dataUsed(ROOM))?.used ?? -1];
}

/** One vote, with the clock at `second` once the first command that `when` names has been answered. */
async function voteAs(post: string, choice: string[], second: number, when: (command: (string | number)[]) => boolean, ends = CLOSES) {
  let moved = false;
  redis.pipeline = (async (batch: (string | number)[][]) => {
    const answers = await real(batch);
    if (!moved && batch.some(when)) { moved = true; Date.now = () => second * 1000; }
    return answers;
  }) as typeof redis.pipeline;
  try {
    return [await vote(ID, post, poll(ends), WHO, choice, ROOM), moved];
  } finally {
    redis.pipeline = real;
    Date.now = clock;
  }
}
const reads = (post: string) => (command: (string | number)[]) => command[0] === "HGET" && command[1] === votes(post);
const locks = (command: (string | number)[]) => command[0] === "SET" && command.includes("NX");

async function main() {
  for (const [what, post, when] of [["waits for its turn", "p0", locks], ["reads the earlier vote", "p1", reads("p1")]] as const) {
    const empty = await state(post);
    part(`The poll closes while a vote ${what}`);
    is("at the closing second, a first vote is refused", await voteAs(post, ["1"], CLOSES, when), [false, true]);
    is("and nothing of it is left: no count, no vote, no trace, no room taken", await state(post), empty);
    is("control: a second before, it is counted", await voteAs(post, ["1"], CLOSES - 1, when), [true, true]);
    const voted = await state(post);
    is("with its count, its vote and its trace", voted.slice(0, 3), [["1", "1"], "1", 1]);
    is("a change of it is refused once the poll has closed", await voteAs(post, ["2"], CLOSES, when), [false, true]);
    is("and so is taking it back", await voteAs(post, [], CLOSES, when), [false, true]);
    is("the vote stays as it was", await state(post), voted);
    is("control: taken back a second before", await voteAs(post, [], CLOSES - 1, when), [true, true]);
  }

  part("A poll with no close");
  is("takes the vote whatever the clock says", await voteAs("p2", ["1"], CLOSES * 2, reads("p2"), 0), [true, true]);

  part("The record changes under the first try, and the poll closes before the second");
  const before = await state("p3");
  let first = true;
  const late = await voteAs("p3", ["1"], CLOSES, (command) => {
    // Runs on the script's own command, once it has been refused: another request had written a vote just before it.
    if (command[0] === "EVAL" && String(command[1]).startsWith("-- marktmorgen:community-poll-vote:")) return true;
    if (first && reads("p3")(command)) { first = false; redis.run(["HSET", votes("p3"), WHO, "2"]); }
    return false;
  });
  redis.run(["DEL", votes("p3")]);
  is("the second try writes nothing, and the room that the first took is back", [late, await state("p3")], [[false, true], before]);
  done();
}

main().catch((error) => { console.error(error); process.exit(1); });
