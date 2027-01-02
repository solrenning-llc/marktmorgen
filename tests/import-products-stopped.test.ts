/**
 * #6277: an import of products that stops between adding a step's drafts and writing their descriptions goes on where
 * it stopped: every draft is made once, with its description, and counted. Each thing that a run sends is refused once, and
 * landed once with its answer lost, and then again at one of four places in the next run. Synthetic.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { addRows, finishUpload, runImport, startImport } from "@/lib/imports";
import { readAbout } from "@/lib/product-about";
import { writeStoreAbout } from "@/lib/product-about-live";
import { addDraftProducts, claimHandle, ensureListId, ensureStatsId, removeProduct, setProductAbout, storeForEmail, storeRef } from "@/lib/store";
import { readAllListings } from "@/lib/catalog";
import { dataUsed, noteData } from "@/lib/store-data";
import { contentRoomFor } from "@/lib/store-data-rules";
import { store as redis } from "./redis-stub";

const OWNER = "import-stopped@example.com";
/** A text of two lines is a description of its own; a short one of one line is the product's summary. */
const ROWS = [
  ["2", "First guide", "19", "What the first guide holds.\nMore of it.", "", ""],
  ["3", "Second guide", "0", "What the second guide holds.\nMore of it.", "", ""],
  ["4", "Third guide", "29", "", "", ""],
];
type Batch = (string | number)[][];
type Made = { title: string; about: string };

async function started(rows = ROWS): Promise<string> {
  redis.clear();
  await claimHandle(OWNER, "importstopped", "Import Stopped", "");
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  const store = (await storeForEmail(OWNER))!;
  const start = await startImport(store, OWNER, "products", { expected: rows.length, file: "products.csv", source: "csv" });
  assert.ok(start.ok);
  await addRows(store, start.job.id, rows);
  await finishUpload(store, start.job.id);
  return start.job.id;
}

async function made(): Promise<Made[]> {
  const store = (await storeForEmail(OWNER))!;
  return Promise.all((await readAllListings(store)).map(async (p) => ({ title: p.title, about: await readAbout(store.statsId, p.id) })));
}

/** Runs the import with the sends `fails` names refused, or landed with the answer lost; says how many were sent. */
async function runWith(id: string, fails: (n: number) => boolean, landed: boolean): Promise<number> {
  const plain = redis.pipeline;
  const error = console.error;
  let sent = 0;
  console.error = () => undefined;
  redis.pipeline = (async (batch: Batch) => {
    sent += 1;
    const fail = fails(sent);
    if (fail && !landed) throw new Error("refused");
    const answer = await plain(batch);
    if (fail) throw new Error("answer lost");
    return answer;
  }) as typeof redis.pipeline;
  try {
    await runImport(id, Date.now() + 30_000).catch(() => null);
  } finally {
    redis.pipeline = plain;
    console.error = error;
  }
  return sent;
}

async function finish(id: string) {
  // A lock kept by a run that could not let it go ends on its own.
  redis.advance(10 * 60_000);
  for (let i = 0; i < 5; i += 1) {
    const job = await runImport(id, Date.now() + 30_000);
    if (job?.state === "done") return job;
  }
  return null;
}

const WHOLE: Made[] = ROWS.map((row) => ({ title: row[1], about: row[3] }));

test("an import that is not stopped makes each draft once, with its description", async () => {
  const id = await started();
  const job = await finish(id);
  assert.deepEqual([job?.counts.added, job?.counts.already, await made()], [3, 0, WHOLE]);
});

test("stopped at any one send, or at two, and run again: no draft twice, no description lost, the count whole", async () => {
  const total = await runWith(await started(), () => false, false);
  assert.ok(total > 10, `${total} sends`);
  for (const landed of [false, true]) {
    for (let at = 1; at <= total; at += 1) {
      for (const again of [0, 2, 5, 9, 12]) {
        const id = await started();
        await runWith(id, (n) => n === at, landed);
        redis.advance(10 * 60_000);
        if (again) await runWith(id, (n) => n === again, landed);
        const job = await finish(id);
        const said = `send ${at}, then ${again}, ${landed ? "answer lost" : "refused"}`;
        assert.deepEqual([job?.counts.added, job?.counts.already, await made()], [3, 0, WHOLE], said);
      }
    }
  }
});

/** Stops the import at its first description's write, with the drafts added and noted as added. */
async function stoppedAtDescription(): Promise<string> {
  const id = await started();
  const plain = redis.pipeline;
  const error = console.error;
  console.error = () => undefined;
  redis.pipeline = (async (batch: Batch) => {
    if (batch.some((command) => String(command[1]).startsWith("-- marktmorgen:about-write-live"))) throw new Error("refused");
    return plain(batch);
  }) as typeof redis.pipeline;
  const job = await runImport(id, Date.now() + 30_000);
  redis.pipeline = plain;
  console.error = error;
  assert.notEqual(job?.state, "done", "setup: the import is not over");
  assert.deepEqual(await made(), WHOLE.map(({ title }) => ({ title, about: "" })), "setup: drafts there, no description");
  return id;
}

test("what the creator did to the drafts meanwhile stays: their own words, none, or a draft deleted", async () => {
  const id = await stoppedAtDescription();
  const [first, second, third] = await readAllListings((await storeForEmail(OWNER))!);
  const store = (await storeForEmail(OWNER))!;
  await writeStoreAbout(store, first.id, OWN);
  await setProductAbout(OWNER, second.id, false);
  await removeProduct(OWNER, third.id);
  const job = await finish(id);
  assert.equal(job?.counts.added, 3);
  assert.deepEqual(await made(), [{ title: "First guide", about: OWN }, { title: "Second guide", about: "" }]);
  assert.ok(await countsOwn(first.id));
});

const OWN = "The creator's own words, a little longer than those of the file, and written just now.";
/** The store's room counts OWN at its size: writing it again moves nothing. */
async function countsOwn(productId: string): Promise<boolean> {
  const store = (await storeForEmail(OWNER))!;
  const before = (await dataUsed(store))!.used;
  await writeStoreAbout(store, productId, OWN);
  return (await dataUsed(store))!.used === before;
}

test("what the creator writes while the next run goes on stays, and the store's room says its size", async () => {
  const id = await stoppedAtDescription();
  const store = (await storeForEmail(OWNER))!;
  const [first] = await readAllListings(store);
  const plain = redis.pipeline;
  redis.pipeline = (async (batch: Batch) => {
    if (batch.some((command) => String(command[1]).startsWith("-- marktmorgen:about-write-live"))) {
      redis.pipeline = plain;
      await writeStoreAbout(store, first.id, OWN);
    }
    return plain(batch);
  }) as typeof redis.pipeline;
  await finish(id);
  assert.deepEqual(await made(), WHOLE.map((p) => (p.title === "First guide" ? { ...p, about: OWN } : p)));
  assert.ok(await countsOwn(first.id));
});

test("what the creator saves between the look at its size and the count is counted at its own", async () => {
  const id = await stoppedAtDescription();
  const store = (await storeForEmail(OWNER))!;
  const [first] = await readAllListings(store);
  await writeStoreAbout(store, first.id, "Short.");
  const plain = redis.pipeline;
  let saved = false;
  redis.pipeline = (async (batch: Batch) => {
    if (!saved && batch.some((command) => command.some((value) => String(value).includes(`ab:${first.id}`)))) {
      saved = true;
      redis.pipeline = plain;
      await writeStoreAbout(store, first.id, OWN);
    }
    return plain(batch);
  }) as typeof redis.pipeline;
  await finish(id);
  redis.pipeline = plain;
  assert.ok(saved, "setup: the size was counted");
  assert.ok(await countsOwn(first.id));
});

test("no room, and the creator's own short words there: the import asks for none, and goes on", async () => {
  const id = await stoppedAtDescription();
  const store = (await storeForEmail(OWNER))!;
  const [first, second] = await readAllListings(store);
  await writeStoreAbout(store, first.id, "Short.");
  await writeStoreAbout(store, second.id, "Short too.");
  await noteData(store, [{ slot: "test:full", bytes: contentRoomFor(store) - (await dataUsed(store))!.used }]);
  const job = await finish(id);
  assert.deepEqual([job?.state, job?.counts.added, (await made()).map((p) => p.about)], ["done", 3, ["Short.", "Short too.", ""]]);
});

test("the size of the creator's words is counted also when its first count, or the first two, are lost", async () => {
  for (const landed of [false, true]) {
    for (const nth of [1, 2]) {
      const id = await stoppedAtDescription();
      const store = (await storeForEmail(OWNER))!;
      const [first] = await readAllListings(store);
      const plain = redis.pipeline;
      const error = console.error;
      console.error = () => undefined;
      let wrote = false;
      let counts = 0;
      redis.pipeline = (async (batch: Batch) => {
        const text = (part: string) => batch.some((command) => command.some((value) => String(value).includes(part)));
        if (!wrote && text("-- marktmorgen:about-write-live")) {
          wrote = true;
          await plain([["SET", `nl:product:about:${store.statsId}:${first.id}`, OWN]]);
        } else if (wrote && text(`ab:${first.id}`) && !text("about-write-live") && ++counts <= nth) {
          if (landed) await plain(batch);
          throw new Error(landed ? "answer lost" : "refused");
        }
        return plain(batch);
      }) as typeof redis.pipeline;
      await runImport(id, Date.now() + 30_000).catch(() => null);
      redis.advance(10 * 60_000);
      await runImport(id, Date.now() + 30_000).catch(() => null);
      redis.pipeline = plain;
      console.error = error;
      const job = await finish(id);
      assert.ok(counts >= nth, `setup: count ${nth} was sent`);
      assert.deepEqual([job?.counts.added, (await made())[0].about], [3, OWN]);
      assert.ok(await countsOwn(first.id), `${landed}, ${nth}`);
    }
  }
});

test("out of room when the next run writes what is missing: the import ends, and says why", async () => {
  const id = await stoppedAtDescription();
  const store = (await storeForEmail(OWNER))!;
  const [first] = await readAllListings(store);
  await writeStoreAbout(store, first.id, "");
  await noteData(store, [{ slot: "test:full", bytes: contentRoomFor(store) - (await dataUsed(store))!.used }]);
  redis.advance(10 * 60_000);
  const job = await runImport(id, Date.now() + 30_000);
  assert.deepEqual([job?.state, job?.counts.added, (await made()).map((p) => p.about)], ["failed", 3, ["", "", ""]]);
});

test("an id that the store has is not chosen for a row, so that product is never taken for the row's", async () => {
  const id = await started();
  const store = (await storeForEmail(OWNER))!;
  const had = await addDraftProducts(storeRef(store), [{ title: "Another product", summary: "", priceCents: 0, link: null }]);
  assert.ok(had.ok);
  const uuid = crypto.randomUUID.bind(crypto);
  let given = 0;
  // The first id drawn for a row is the other product's; the answer to the marks is lost before anything is added.
  crypto.randomUUID = (() => (new Error().stack!.includes("productsStep") && !given++ ? `${had.ids[0]}-0000-0000-0000-000000000000` : uuid())) as typeof crypto.randomUUID;
  const plain = redis.pipeline;
  const error = console.error;
  console.error = () => undefined;
  redis.pipeline = (async (batch: Batch) => {
    const answer = await plain(batch);
    if (batch[0][0] === "HSET" && String(batch[0][2]).startsWith("m:")) throw new Error("answer lost");
    return answer;
  }) as typeof redis.pipeline;
  await runImport(id, Date.now() + 30_000).catch(() => null);
  redis.pipeline = plain;
  console.error = error;
  crypto.randomUUID = uuid;
  assert.ok(given > 0, "setup: the other product's id was drawn");
  const job = await finish(id);
  assert.deepEqual([job?.counts.added, (await made()).map((p) => p.title).sort()], [3, ["Another product", "First guide", "Second guide", "Third guide"]]);
});

test("a run that stops again and again further on reads and writes the descriptions once", async () => {
  const id = await stoppedAtDescription();
  const plain = redis.pipeline;
  const error = console.error;
  console.error = () => undefined;
  let touched = 0;
  let stopped = false;
  redis.pipeline = (async (batch: Batch) => {
    touched += batch.filter((command) => command.some((part) => /^nl:product:about:/.test(String(part)))).length;
    // The place reached is never saved.
    if (batch.some((command) => command.some((part) => String(part).includes('"cursor":{"batch":1')))) {
      stopped = true;
      throw new Error("refused");
    }
    return plain(batch);
  }) as typeof redis.pipeline;
  const passes: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    redis.advance(10 * 60_000);
    touched = 0;
    stopped = false;
    await runImport(id, Date.now() + 30_000).catch(() => null);
    assert.ok(stopped, "setup: the place was refused");
    passes.push(touched);
  }
  redis.pipeline = plain;
  console.error = error;
  assert.ok(passes[0] > 0);
  assert.deepEqual(passes.slice(1), [0, 0, 0]);
  assert.equal((await finish(id))?.counts.added, 3);
  assert.deepEqual(await made(), WHOLE);
});

test("out of room for a description: the import ends, says why, and counts the drafts that it made", async () => {
  const id = await started();
  const store = (await storeForEmail(OWNER))!;
  const plain = redis.pipeline;
  // The store fills up once the drafts are added.
  redis.pipeline = (async (batch: Batch) => {
    if (!batch.some((command) => String(command[1]).startsWith("-- marktmorgen:about-write-live"))) return plain(batch);
    redis.pipeline = plain;
    await noteData(store, [{ slot: "test:full", bytes: contentRoomFor(store) - (await dataUsed(store))!.used }]);
    return plain(batch);
  }) as typeof redis.pipeline;
  const job = await runImport(id, Date.now() + 30_000);
  assert.deepEqual([job?.state, job?.counts.added, job?.counts.errors, (await made()).map((p) => p.about.length > 0)], ["failed", 3, 1, [true, false, false]]);
});

test("a row marked by a run from before the ids is done", async () => {
  const id = await started();
  await redis.pipeline([["HSET", `nl:import:${id}:seen`, "m:2", "1", "m:3", "1", "m:4", "1"]]);
  const job = await finish(id);
  assert.deepEqual([job?.counts.added, await made()], [3, []]);
});

test("an id chosen ahead that the store has already is not given to a second product", async () => {
  await started();
  const ref = storeRef((await storeForEmail(OWNER))!);
  const draft = { title: "Guide", summary: "", priceCents: 0, link: null, id: "chosen0001" };
  const [first, second] = [await addDraftProducts(ref, [draft]), await addDraftProducts(ref, [draft, draft])];
  assert.ok(first.ok && second.ok);
  assert.deepEqual([first.ids, new Set([...first.ids, ...second.ids]).size], [["chosen0001"], 3]);
});

test("an unknown answer about the rows worked on makes nothing", async () => {
  for (const wrong of [null, ["1"], [1, null, null], ["", null, null]]) {
    const id = await started();
    const plain = redis.pipeline;
    const error = console.error;
    console.error = () => undefined;
    redis.pipeline = (async (batch: Batch) => (batch[0][0] === "HMGET" && String(batch[0][2]).startsWith("m:") ? [wrong] : plain(batch))) as typeof redis.pipeline;
    const job = await runImport(id, Date.now() + 30_000);
    redis.pipeline = plain;
    console.error = error;
    assert.deepEqual([job?.state === "done", await made()], [false, []], JSON.stringify(wrong));
    assert.equal((await finish(id))?.counts.added, 3);
  }
});
