/**
 * How much of a community picture is read to learn its shape (lib/community-files.ts blobImages.firstBytes; #4200):
 * until the shape is known, and never more than COMMUNITY_HEAD_BYTES. What is refused for its shape is held by
 * tests/r24-community-walk.test.ts. The file store is a stand-in that hands a file out in pieces.
 */
import { blobImages } from "@/lib/community-files";
import { COMMUNITY_HEAD_BYTES, checkCommunityImage, communityFolder } from "@/lib/community-image";
import { file } from "./community-picture-head-world";
import { done, is, part } from "./check";

const START = [0xff, 0xd8];
/** A block of `size` bytes that says nothing of the shape, and the frame that does. */
const block = (size: number) => [0xff, 0xe1, (size - 2) >> 8, (size - 2) & 0xff, ...new Array<number>(size - 4).fill(0)];
const frame = (height: number, width: number) => [0xff, 0xc0, 0, 0x11, 8, height >> 8, height & 0xff, width >> 8, width & 0xff, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1];
const COMMUNITY = "a1b2c3d4e5f6a7b8c9d0e1f2";
const PATH = `community/${communityFolder(COMMUNITY)}/${"d".repeat(32)}.jpg`;
/** The file cut into pieces of `size` bytes, and what the check says of it. */
async function check(bytes: number[], size: number) {
  file.read = 0;
  file.stopped = false;
  file.pieces = [];
  for (let at = 0; at < bytes.length; at += size) file.pieces.push(new Uint8Array(bytes.slice(at, at + size)));
  const said = await checkCommunityImage(PATH, COMMUNITY, blobImages);
  return { said, read: file.read, of: file.pieces.length, stopped: file.stopped };
}

async function main(): Promise<void> {
  const rest = new Array<number>(200_000).fill(0);

  part("A picture as the member's browser makes it");
  is("its shape is in the first piece, and no more is read", await check([...START, ...block(18), ...frame(900, 1600), ...rest], 1_000), { said: "ok", read: 1, of: 201, stopped: true });

  part("One whose shape comes after a long block");
  is("is read on until it says it", await check([...START, ...block(20_000), ...frame(900, 1600), ...rest], 1_000), { said: "ok", read: 21, of: 221, stopped: true });
  is("and refused when it says too much", (await check([...START, ...block(20_000), ...frame(60_000, 60_000), ...rest], 1_000)).said, "type");

  part("One that does not say its shape in time");
  const late = await check([...START, ...block(60_000), ...block(10_000), ...frame(900, 1600), ...rest], 1_024);
  is("is refused, with no more read than the most", [late.said, late.read, late.stopped], ["type", COMMUNITY_HEAD_BYTES / 1_024, true]);
  is("nor when one big piece holds it past the most", (await check([...START, ...block(60_000), ...block(10_000), ...frame(900, 1600), ...rest], 300_000)).said, "type");

  part("One that says a side of nothing");
  is("is refused, whichever side it is", [(await check([...START, ...frame(0, 1600), ...rest], 1_000)).said, (await check([...START, ...frame(900, 0), ...rest], 1_000)).said], ["type", "type"]);

  part("A short file");
  is("that ends before saying it is refused", (await check([...START, ...block(18)], 1_000)).said, "type");
  done();
}

main().catch((error) => {
  console.log(error);
  process.exit(1);
});
