/**
 * A lesson video's door that does not open gives back the room taken for the video's record (Codex V, #4177). The room
 * was taken before the video service was asked, and never given back: a service failing for an hour could fill a store's
 * data room with videos that were never there, and its real writes were then refused.
 *
 * The real route and the real room (lib/store-data.ts) on the stand-in Redis; what openUpload answers is set here, and
 * tests/stream-open-record-lost.test.ts holds when it says the record may be kept.
 */
import { POST } from "@/app/api/store/stream/route";
import { dataUsed, takeData } from "@/lib/store-data";
import { contentRoomFor } from "@/lib/store-data-rules";
import { VIDEO_RECORD_BYTES } from "@/lib/stream-rules";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { resetWorld, state } from "./upload-route-world";

const ask = async () => {
  const body = JSON.stringify({ lessonId: "lesson-1", name: "video.mp4", bytes: 5, type: "video/mp4" });
  const response = await POST(new Request("https://marktmorgen.example.test/api/store/stream", { method: "POST", headers: { "content-type": "application/json" }, body }) as Parameters<typeof POST>[0]);
  return response.status;
};
const used = async () => (await dataUsed(state.store))!.used;

async function main(): Promise<void> {
  console.error = () => {};
  resetWorld();
  redis.clear();
  await ask();
  const one = await used();
  is("control: a video whose door opens takes its record's room, and its field's name", one >= VIDEO_RECORD_BYTES && one <= VIDEO_RECORD_BYTES + 64, true);

  part("A door that does not open, in a room with place for one more record");
  await takeData(state.store, [{ slot: "fill", bytes: contentRoomFor(state.store) - one - VIDEO_RECORD_BYTES - 500 }]);
  const before = await used();
  for (const [name, answer, status] of [["the service is not reached", { ok: false, reason: "unavailable" }, 503], ["it is off", { ok: false, reason: "off" }, 404], ["it breaks before a record is written", "throws", 500]] as const) {
    state.streamAnswer = answer;
    is(`${name}: three tries, each refused alike`, [await ask(), await ask(), await ask()], [status, status, status]);
    is("and nothing taken", (await used()) - before, 0);
  }
  state.streamAnswer = null;
  is("control: the next one still has its place", [await ask(), (await used()) - before], [200, VIDEO_RECORD_BYTES]);

  part("One whose record may be there all the same");
  resetWorld();
  redis.clear();
  state.streamAnswer = { ok: false, reason: "unavailable", kept: true };
  is("keeps its room", [await ask(), await used()], [503, one]);
  done();
}

main().catch((error) => {
  console.log(error);
  process.exit(1);
});
