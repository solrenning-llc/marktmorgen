import { dropCommunityImage, noteCommunityUpload, pictureNoteKey, picturesKept, sweepCommunityUploads, takeCommunityUpload, takePicturePlace } from "@/lib/community-files";
import { files, state } from "./community-picture-drop-retry-world";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

async function main(): Promise<void> {
  redis.clear();
  console.error = () => {};
  const now = Date.now();
  const folder = "9".repeat(24);
  const lost = `community/${folder}/lost-del.png`;
  part("The sweep's DEL of a DROPPED name runs, but its answer is lost");
  await takePicturePlace(lost, 5);
  await noteCommunityUpload(lost, "member-key", now);
  files.add(lost);
  await takeCommunityUpload(lost, "member-key");
  state.lostAnswer = true;
  await dropCommunityImage(lost);
  state.lostAnswer = false;
  is("dropped: file gone, 1 place counted", [files.has(lost), await picturesKept(folder)], [false, 1]);
  const original = redis.pipeline.bind(redis);
  (redis as unknown as { pipeline: typeof original }).pipeline = async (commands) => {
    const out = await original(commands);
    if (commands.length === 1 && commands[0][0] === "DEL" && commands[0][1] === pictureNoteKey(lost)) throw new Error("answer lost after DEL ran");
    return out;
  };
  await sweepCommunityUploads(now + 2 * 86_400_000);
  (redis as unknown as { pipeline: typeof original }).pipeline = original;
  await takePicturePlace(lost, 5);
  is("after the failed-looking sweep, a new door is noted for the same name (the name was freed)", await noteCommunityUpload(lost, "someone-else", now + 2 * 86_400_000 + 1000), true);
  files.add(lost);
  is("the new member puts it in a post", await takeCommunityUpload(lost, "someone-else"), true);
  await sweepCommunityUploads(now + 5 * 86_400_000);
  is("places counted for the one picture that exists (expected 1)", await picturesKept(folder), 1);
  part("A DEL that did not run keeps the name held until a later sweep");
  const pending = `community/${folder}/not-sent.png`;
  await takePicturePlace(pending, 5);
  await noteCommunityUpload(pending, "member-key", now);
  files.add(pending);
  await takeCommunityUpload(pending, "member-key");
  state.lostAnswer = true;
  await dropCommunityImage(pending);
  state.lostAnswer = false;
  redis.pipeline = async (commands) => {
    if (commands.length === 1 && commands[0][0] === "DEL" && commands[0][1] === pictureNoteKey(pending)) throw new Error("DEL was not sent");
    return original(commands);
  };
  try {
    await sweepCommunityUploads(now + 6 * 86_400_000);
  } finally {
    redis.pipeline = original;
  }
  is("an unexecuted DEL keeps the old place counted", await picturesKept(folder), 2);
  is("and a new door cannot reuse that name", await noteCommunityUpload(pending, "someone-else", now), false);
  await sweepCommunityUploads(now + 7 * 86_400_000);
  is("the successful retry gives back exactly that place", await picturesKept(folder), 1);
  part("A new door takes the freed name before the lost answer is read back");
  const raced = `community/${folder}/raced.png`;
  await takePicturePlace(raced, 5);
  await noteCommunityUpload(raced, "member-key", now);
  files.add(raced);
  await takeCommunityUpload(raced, "member-key");
  state.lostAnswer = true;
  await dropCommunityImage(raced);
  state.lostAnswer = false;
  is("set-up: its place is still counted", await picturesKept(folder), 2);
  redis.pipeline = async (commands) => {
    const out = await original(commands);
    if (commands.length === 1 && commands[0][0] === "DEL" && commands[0][1] === pictureNoteKey(raced)) {
      await original([["SET", pictureNoteKey(raced), "a-new-members-key", "EX", 86_400]]);
      throw new Error("answer lost after DEL ran");
    }
    return out;
  };
  try {
    await sweepCommunityUploads(now + 8 * 86_400_000);
  } finally {
    redis.pipeline = original;
  }
  is("the dropped picture's place is given back", await picturesKept(folder), 1);
  is("and the new door's note is left as it is", await redis.pipeline([["GET", pictureNoteKey(raced)]]), ["a-new-members-key"]);

  part("An answer to the DEL that is not a count is read back too, never taken for a name freed");
  const odd = `community/${folder}/odd.png`;
  await takePicturePlace(odd, 5);
  await noteCommunityUpload(odd, "member-key", now);
  files.add(odd);
  await takeCommunityUpload(odd, "member-key");
  state.lostAnswer = true;
  await dropCommunityImage(odd);
  state.lostAnswer = false;
  redis.pipeline = async (commands) => (commands.length === 1 && commands[0][0] === "DEL" && commands[0][1] === pictureNoteKey(odd) ? ["odd"] : original(commands));
  try {
    await sweepCommunityUploads(now + 9 * 86_400_000);
  } finally {
    redis.pipeline = original;
  }
  is("its place is still counted, its name still held", [await picturesKept(folder), await noteCommunityUpload(odd, "someone-else", now)], [2, false]);
  done();
}
main().catch((e) => { console.log(e); process.exit(1); });
