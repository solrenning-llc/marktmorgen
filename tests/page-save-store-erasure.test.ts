/**
 * #5255 (Codex L-20261120-1749, MEDIUM): a page's save lands only while its store is live. A request held up past the
 * store lock's lease went on writing the page, the version before it (kept for good) and its section uses after the
 * store had been erased, with nothing left to delete them. The three are now written in one step behind the store's
 * fence (lib/sales-page-store.ts WRITE_PAGE_LIVE, the rule of lib/live-fence.ts).
 *
 * Synthetic store and the in-memory Redis; nothing real is called.
 */
import { ERASING_KEY, claimHandle, ensureStatsId, ensureStoreId, erasingField, ownerKey, storeForEmail, storeIdCommand, storeRef, type Store } from "@/lib/store";
import { MAX_VERSIONS, PAGE_FENCE_EXTRA_COMMANDS, WRITE_PAGE_LIVE, readPage, readVersions, writePage, writePageCommands } from "@/lib/sales-page-store";
import { sectionUses } from "@/lib/saved-block-store";
import { type SalesPage, parsePage } from "@/lib/sales-page";
import { STORE_KEEP_LIVE_COMMANDS } from "@/lib/live-fence";
import { UnknownReplyError } from "@/lib/redis-reply";
import { COPY_COMMANDS } from "@/lib/store-copy-rules";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

type Commands = (string | number)[][];
const OWNER = "page-save-fence@example.test";
const PRODUCT = "prodfence1";
const A = "sect0001aa";
const B = "sect0002bb";
const page = (words: string, section = ""): SalesPage =>
  parsePage({ blocks: [{ id: "text0001", kind: "text", heading: words, body: "Body", ...(section ? { saved: section } : {}) }] });
const real = redis.pipeline.bind(redis);

async function fixture(): Promise<Store> {
  redis.clear();
  await claimHandle(OWNER, "pagefence", "Page Fence", "");
  await ensureStoreId(OWNER);
  await ensureStatsId(OWNER);
  return (await storeForEmail(OWNER))!;
}

/** Runs `save` with `before` done just before the page's own write, as a request held up there would find it. */
async function heldUp(before: () => Promise<unknown>, save: () => Promise<void>, answer?: unknown): Promise<string> {
  let fired = false;
  redis.pipeline = (async (commands: Commands) => {
    if (!fired && commands.some((c) => (c[0] === "SET" && String(c[1]).startsWith("nl:product:page:")) || (c[0] === "EVAL" && c[1] === WRITE_PAGE_LIVE))) {
      fired = true;
      await before();
      if (answer !== undefined) return [answer];
    }
    return real(commands);
  }) as typeof redis.pipeline;
  try {
    await save();
    return "saved";
  } catch (error) {
    return error instanceof UnknownReplyError ? "unknown" : "refused";
  } finally {
    redis.pipeline = real;
  }
}
/** Every key the page is kept under. */
const left = () => redis.keys().filter((key) => /^nl:(product:pages?|sblock:uses):/.test(key)).sort();

async function main(): Promise<void> {
  part("Control: a live store's page, its versions and its section uses");
  const live = await fixture();
  const stats = live.statsId!;
  await writePage(stats, PRODUCT, page("First", A), live);
  await writePage(stats, PRODUCT, page("Second", B), live);
  is("the page is the last one saved", (await readPage(stats, PRODUCT)).blocks.map((b) => (b as { heading?: string }).heading), ["Second"]);
  is("the one before is kept", (await readVersions(stats, PRODUCT)).map((v) => (v.page.blocks[0] as { heading?: string }).heading), ["First"]);
  is("the section it carries names it, the one it left does not", [await sectionUses(stats, A), await sectionUses(stats, B)], [[], [PRODUCT]]);
  for (let i = 0; i < MAX_VERSIONS + 2; i += 1) await writePage(stats, PRODUCT, page(`Again ${i}`, B), live);
  is("no more versions kept than the most", ((await real([["LLEN", `nl:product:pages:${stats}:${PRODUCT}`]])) as number[])[0], MAX_VERSIONS);
  await writePage(stats, PRODUCT, parsePage({}), live);
  is("an empty page is forgotten, its last version kept, and its section let go", [
    redis.keys().some((key) => key.startsWith("nl:product:page:")), (await readVersions(stats, PRODUCT)).length, await sectionUses(stats, B),
  ], [false, MAX_VERSIONS, []]);

  part("The store is erased while the save is held up: nothing of the page comes back");
  const erased = await fixture();
  await writePage(erased.statsId!, PRODUCT, page("Private draft", A), erased);
  is("refused", await heldUp(async () => {
    await real([["DEL", storeIdCommand(erased.sid)[1], await ownerKey(storeRef(erased)), ...left()]]);
  }, () => writePage(erased.statsId!, PRODUCT, page("Held up", B), erased)), "refused");
  is("no page, no earlier version, no section use", left(), []);

  part("The store is being erased: the page stays as it was, for the erasure to delete");
  const erasing = await fixture();
  await writePage(erasing.statsId!, PRODUCT, page("Before", A), erasing);
  const was = JSON.stringify(left());
  is("refused", await heldUp(async () => real([["HSET", ERASING_KEY, await erasingField(storeRef(erasing)), "1"]]), () => writePage(erasing.statsId!, PRODUCT, page("After", B), erasing)), "refused");
  is("nothing new", [JSON.stringify(left()), (await readPage(erasing.statsId!, PRODUCT)).blocks.length, (await readVersions(erasing.statsId!, PRODUCT)).length], [was, 1, 0]);

  part("The store was moved to another address meanwhile: the old owner's save writes nothing");
  const moved = await fixture();
  is("refused", await heldUp(async () => real([["SET", storeIdCommand(moved.sid)[1], "someone-else@example.test"]]), () => writePage(moved.statsId!, PRODUCT, page("Old owner"), moved)), "refused");
  is("nothing written", left(), []);

  part("A store from before ids: only while its owner's record is still its own");
  const legacy = { ...(await fixture()), sid: "" };
  const record = await ownerKey(storeRef(legacy));
  await real([["SET", record, JSON.stringify({ statsId: legacy.statsId })]]);
  is("its own record: saved", await heldUp(async () => undefined, () => writePage(legacy.statsId!, PRODUCT, page("Mine"), legacy)), "saved");
  is("its owner's next store: refused", await heldUp(async () => real([["SET", record, JSON.stringify({ statsId: "another" })]]), () => writePage(legacy.statsId!, PRODUCT, page("Late"), legacy)), "refused");
  is("a record that does not read: not confirmed", await heldUp(async () => real([["SET", record, "{"]]), () => writePage(legacy.statsId!, PRODUCT, page("Late"), legacy)), "unknown");
  is("the page is still the first", (await readPage(legacy.statsId!, PRODUCT)).blocks.map((b) => (b as { heading?: string }).heading), ["Mine"]);

  part("A save Redis did not confirm is never called saved");
  const odd = await fixture();
  for (const answer of [null, "1", 2, -1, "OK", [1]]) {
    is(JSON.stringify(answer), await heldUp(async () => undefined, () => writePage(odd.statsId!, PRODUCT, page("Odd"), odd), answer), "unknown");
  }

  part("What the page was is read exactly before it is saved over");
  const read = await fixture();
  await writePage(read.statsId!, PRODUCT, page("Kept", A), read);
  const kept = JSON.stringify(left());
  for (const [label, alter] of [
    ["no reply", () => []],
    ["not a list", () => null],
    ["no page said", (r: unknown[]) => [undefined, r[1], r[2]]],
    ["a page that is not text", (r: unknown[]) => [7, r[1], r[2]]],
    ["a count as text", (r: unknown[]) => [r[0], "0", r[2]]],
    ["a version that is not text", (r: unknown[]) => [r[0], r[1], 7]],
    ["one reply too many", (r: unknown[]) => [...r, 1]],
  ] as [string, (r: unknown[]) => unknown][]) {
    redis.pipeline = (async (commands: Commands) => {
      const replies = await real(commands);
      return commands.length === 3 && commands[1][0] === "LLEN" ? alter(replies) : replies;
    }) as typeof redis.pipeline;
    const said = await writePage(read.statsId!, PRODUCT, page("Second", B), read).then(() => "saved", (error: Error) => error.name);
    redis.pipeline = real;
    is(`${label}: not saved, and nothing changed`, [said, JSON.stringify(left()), (await readPage(read.statsId!, PRODUCT)).blocks.map((b) => (b as { heading?: string }).heading)], ["UnknownReplyError", kept, ["Kept"]]);
  }

  part("What it costs");
  const cost = await fixture();
  await writePage(cost.statsId!, PRODUCT, page("One", A), cost);
  let scripts = 0;
  redis.pipeline = (async (commands: Commands) => {
    scripts += commands.filter((c) => c[0] === "EVAL" && c[1] === WRITE_PAGE_LIVE).length;
    return real(commands);
  }) as typeof redis.pipeline;
  await writePage(cost.statsId!, PRODUCT, page("Two", B), cost);
  redis.pipeline = real;
  is("one script a save", scripts, 1);
  const calls = (WRITE_PAGE_LIVE.match(/redis\.call\(/g) ?? []).length;
  // Of the calls written: one GET of two, the DEL or the SET, and one SADD or SREM for each use.
  is("its bound is the calls written, each branch once", writePageCommands(1), 1 + calls - 3);
  // tests/plan-cost-registry.ts prices these on every studio request as the thanks note's fence, which a page save's equals.
  is("what the fence adds is the note's fence, already priced on every studio request", PAGE_FENCE_EXTRA_COMMANDS, STORE_KEEP_LIVE_COMMANDS - 1);
  // A store copy pays for each page it writes, a product's or the store's own (17 and 8 before the fence).
  is("a store copy pays for the fence of every page", [COPY_COMMANDS.product, COPY_COMMANDS.page], [17 + PAGE_FENCE_EXTRA_COMMANDS, 8 + PAGE_FENCE_EXTRA_COMMANDS]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
