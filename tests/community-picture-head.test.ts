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
async function check(bytes: number[], size: number, path = PATH) {
  file.read = 0;
  file.stopped = false;
  file.pieces = [];
  for (let at = 0; at < bytes.length; at += size) file.pieces.push(new Uint8Array(bytes.slice(at, at + size)));
  const said = await checkCommunityImage(path, COMMUNITY, blobImages);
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

  part("Read before review: one that would say one shape here and another to a browser");
  // A browser passes over these before the real frame; read by their "length", they lead to a small one that is not it.
  /** `lead`, whose next two bytes are read as a length that lands on the small frame, past the large one. */
  const hidden = (lead: number[]) => [...START, ...lead, ...frame(60_000, 60_000), ...new Array<number>(0xffc0 - 19).fill(0), ...frame(900, 1600), ...rest];
  is("a marker led by one more FF is read as a browser reads it", (await check([...START, 0xff, ...block(18), ...frame(900, 1600), ...rest], 1_000)).said, "ok");
  is("and refused when the frame after it is too large", (await check(hidden([0xff]), 1_000)).said, "type");
  for (const marker of [0x00, 0x01, 0x4a, 0xd0, 0xd7, 0xd8, 0xd9, 0xda, 0xf0]) is(`marker ${marker.toString(16)} before the frame is refused`, (await check(hidden([0xff, marker]), 1_000)).said, "type");
  for (const marker of [0xc4, 0xcc, 0xdb, 0xdc, 0xdd, 0xe0, 0xef, 0xfe]) is(`a block ${marker.toString(16)} is passed over whole`, (await check([...START, 0xff, marker, ...block(18).slice(2), ...frame(900, 1600), ...rest], 1_000)).said, "ok");

  part("A WebP, whichever of its three kinds");
  const le = (value: number, size: number) => Array.from({ length: size }, (_, i) => Math.floor(value / 256 ** i) & 0xff);
  const letters = (word: string) => [...word].map((one) => one.charCodeAt(0));
  const webp = (kind: string, body: number[]) => [...letters("RIFF"), 0, 0, 0, 0, ...letters("WEBP"), ...letters(kind), 0, 0, 0, 0, ...body, ...rest];
  const kinds: [string, (w: number, h: number) => number[]][] = [
    ["VP8X", (w, h) => [0, 0, 0, 0, ...le(w - 1, 3), ...le(h - 1, 3)]],
    ["VP8 ", (w, h) => [0, 0, 0, 0x9d, 1, 0x2a, ...le(w, 2), ...le(h, 2)]],
    ["VP8L", (w, h) => [0x2f, ...le((w - 1) + (h - 1) * 2 ** 14, 4)]],
  ];
  file.type = "image/webp";
  for (const [kind, body] of kinds) {
    const said = async (w: number, h: number) => (await check(webp(kind, body(w, h)), 1_000, PATH.replace(".jpg", ".webp"))).said;
    is(`${kind.trim()}: at the most it is kept, and past it, either way, refused`, [await said(1600, 900), await said(900, 1600), await said(16_000, 10), await said(10, 16_000), await said(1601, 900), await said(900, 1601)], ["ok", "ok", "type", "type", "type", "type"]);
  }
  is("one of no kind known is refused", (await check(webp("ALPH", [0, 0, 0, 0]), 1_000, PATH.replace(".jpg", ".webp"))).said, "type");
  file.type = "image/jpeg";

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
