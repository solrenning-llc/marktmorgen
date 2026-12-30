/**
 * #5010 row 150 (Claude 6 z5v4's route sweep 2f36): a products import moves far more bytes through the database for
 * each row it counts than the 3,000 the imports line priced every row at (IMPORT_WORST_BYTES_PER_ROW, 165,000 now).
 * A batch is uploaded, kept, read back whole once for each CHUNK of its rows, charged to the data room and written as
 * products, while the upload counts one row for every IMPORT_ROW_BYTES it carries. So the fullest batch one upload may
 * carry is the dearest per row: IMPORT_LIMITS.products rows in BATCH_BYTES, each description the longest that fits
 * (fullestAbout), never MAX_ABOUT_LENGTH. Measured here end to end, the request as this client writes it and the
 * answer with every character at its widest (jsonBytes), for six fullest uploads, ampersands and less-than signs the
 * worst found, and one control with no descriptions. Synthetic store and rows only.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { addProduct, claimHandle, ensureListId, ensureStatsId, ensureStoreId, setMailSettings, setProductLink, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { IMPORT_LIMITS, addRows, finishUpload, readBatch, readJob, runImport, startImport, takeImportRows } from "@/lib/imports";
import { BATCH_BYTES } from "@/lib/import-batches";
import { IMPORT_ALLOWANCES, IMPORT_MIN_ROWS_PER_UPLOAD, IMPORT_ROW_BYTES, IMPORT_WORST_BYTES_PER_ROW, IMPORT_WORST_COMMANDS_PER_ROW } from "@/lib/import-limits";
import { MAX_ABOUT_LENGTH } from "@/lib/product-about";
import { MAX_TITLE_LENGTH } from "@/lib/catalog";
import { paidPeriod } from "./billing-period-fixture";
import { jsonBytes } from "@/lib/list-download";
import { store as redis } from "./redis-stub";

// A members import starts only where a sale and an email are set up. No sender can take mail here (no Amazon SES, no
// proof for the other), so nobody is emailed; any call to a provider fails.
process.env.STRIPE_SECRET_KEY ??= "sk_test_synthetic_only";
process.env.RESEND_API_KEY ??= "re_test_import_mail_unavailable_only";
globalThis.fetch = (async () => { throw new Error("no provider is called here"); }) as typeof fetch;

type Batch = (string | number)[][];
/** The most rows one upload request may carry for products (IMPORT_LIMITS.products), all in one batch. */
const ROWS = IMPORT_LIMITS.products;
const UPLOAD = IMPORT_LIMITS.products;

/** The cells of one upload: titles of `titleChar` at MAX_TITLE_LENGTH, and `about` as each description. */
function cellsOf(first: number, count: number, titleChar: string, about: string): (string | number)[][] {
  return Array.from({ length: count }, (_, i) => [first + i + 2, `${titleChar.repeat(MAX_TITLE_LENGTH - 6)}${String(first + i).padStart(6, "0")}`, "19", about, "", ""]);
}

/**
 * The longest description of `ch` that lets ROWS rows still go in one upload request (BATCH_BYTES, the route's body
 * cap): the batch is read back whole once for every CHUNK of its rows, so the fullest batch is the dearest per row
 * (Claude 1's MEDIUM on #5259, 7090896192).
 */
function fullestAbout(ch: string, titleChar: string): string {
  let low = 0;
  let high = MAX_ABOUT_LENGTH;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const body = Buffer.byteLength(JSON.stringify({ rows: cellsOf(0, ROWS, titleChar, ch.repeat(mid)) }));
    if (body <= BATCH_BYTES - 4_096) low = mid;
    else high = mid - 1;
  }
  return ch.repeat(low);
}

type Measured = { counted: number; commands: number; bytes: number; added: number };

/** Counts what `work` sends and is answered, as the two imports below are measured. */
async function counting(work: () => Promise<number>): Promise<{ counted: number; commands: number; bytes: number }> {
  let commands = 0;
  let bytes = 0;
  const plainRun = redis.run.bind(redis);
  const plainPipeline = redis.pipeline;
  (redis as { run: typeof plainRun }).run = (command) => { commands += 1; return plainRun(command); };
  redis.pipeline = (async (batch: Batch) => {
    const answer = await plainPipeline(batch);
    // The request as this client writes it; the answer as the database may write it, every character at its widest
    // (lib/list-download.ts jsonBytes: <, > and & in six bytes; Claude 2 lpgvy's MEDIUM on #5259, 7091806924).
    bytes += Buffer.byteLength(JSON.stringify(batch)) + jsonBytes(answer ?? null);
    return answer;
  }) as typeof redis.pipeline;
  try {
    return { counted: await work(), commands, bytes };
  } finally {
    (redis as { run: typeof plainRun }).run = plainRun;
    redis.pipeline = plainPipeline;
  }
}

/** The import runs until every row is brought in: what is left then, if anything, is its email, which waits here. */
async function runOut(id: string): Promise<void> {
  for (let run = 0; run < 100; run += 1) {
    const job = await runImport(id, Date.now() + 50_000);
    if (!job || job.state === "done" || job.state === "failed" || job.state === "canceled" || job.state === "mailing") break;
  }
}

/**
 * One products import of ROWS rows with `about` as each description, from its first upload to done, into a store that
 * brought `before` of these files in already: each step reads the name of every product the store has.
 */
async function measure(about: string, titleChar = "T", before = 0): Promise<Measured> {
  redis.clear();
  const owner = "import-bytes@example.test";
  await claimHandle(owner, "importbytes", "Import bytes", "");
  await ensureStatsId(owner);
  await ensureListId(owner);
  await ensureStoreId(owner);
  await setSubscription(owner, { customerId: "cus_ImportBytes01", subscriptionId: "sub_ImportBytes01", active: true, tier: "scale", cycle: "month", period: paidPeriod() } as never);
  const store = (await storeForEmail(owner))!;
  let last = "";
  const once = async (file: number): Promise<number> => {
    let counted = 0;
    const now = (await storeForEmail(owner))!;
    const started = await startImport(now, owner, "products", { expected: ROWS, file: "products.csv", source: "csv" } as never);
    assert.ok(started.ok, "the import starts");
    const id = started.job.id;
    last = id;
    for (let first = 0; first < ROWS; first += UPLOAD) {
      const cells = cellsOf(file * ROWS + first, Math.min(UPLOAD, ROWS - first), titleChar, about);
      const rows = readBatch("products", cells as never)!;
      const size = Buffer.byteLength(JSON.stringify(rows));
      // As the route counts an upload (app/api/store/import/route.ts), and as takeImportRows rounds it up.
      assert.ok((await takeImportRows(store, rows.length, Date.now(), size)).ok, "the rows are taken");
      counted += Math.max(rows.length, IMPORT_MIN_ROWS_PER_UPLOAD, Math.ceil(size / IMPORT_ROW_BYTES));
      assert.ok((await addRows(store, id, rows)).ok, "the rows are kept");
    }
    assert.ok((await finishUpload((await storeForEmail(owner))!, id)).ok, "the upload is finished");
    await runOut(id);
    return counted;
  };
  for (let file = 0; file < before; file += 1) await once(file);
  const measured = await counting(() => once(before));
  return { ...measured, added: (await readJob(last))?.counts.added ?? 0 };
}

/** One member brought over, in an upload of its own, into a store of `products` products, all but one with the longest description. */
async function measureMember(products: number): Promise<Measured> {
  redis.clear();
  const owner = "import-member@example.test";
  await claimHandle(owner, "importmember", "Import member", "");
  await ensureStatsId(owner);
  await ensureListId(owner);
  await ensureStoreId(owner);
  await setStripeAccount(owner, "acct_1importmember1", true);
  await setSubscription(owner, { customerId: "cus_ImportMember1", subscriptionId: "sub_ImportMember1", active: true, tier: "scale", cycle: "month", period: paidPeriod() } as never);
  await setMailSettings(owner, { address: "1 Test Street, Testville", fromName: "Import member" });
  const club = await addProduct(owner, "The Club", "", "10", { interval: "month" } as never);
  assert.ok(club.ok && (await setProductLink(owner, club.product.id, "https://example.com/club")).ok);
  const amp = "&".repeat(400);
  for (let i = 1; i < products; i += 1) assert.ok((await addProduct(owner, `${"&".repeat(MAX_TITLE_LENGTH - 6)}${String(i).padStart(6, "0")}`, amp, "19")).ok);
  const store = (await storeForEmail(owner))!;
  const started = await startImport(store, owner, "members", { expected: 1, file: "members.csv", stopped: true });
  assert.ok(started.ok, `the import starts: ${JSON.stringify(started).slice(0, 200)}`);
  const id = started.job.id;
  const renews = new Date(Date.now() + 20 * 86_400_000).toISOString().slice(0, 10);
  const measured = await counting(async () => {
    const rows = readBatch("members", [[2, "member@example.org", "The Club", renews, ""]] as never)!;
    assert.ok((await takeImportRows(store, 1, Date.now(), Buffer.byteLength(JSON.stringify(rows)))).ok, "the row is taken");
    assert.ok((await addRows(store, id, rows)).ok, "the row is kept");
    assert.ok((await finishUpload((await storeForEmail(owner))!, id)).ok, "the upload is finished");
    await runOut(id);
    return IMPORT_MIN_ROWS_PER_UPLOAD;
  });
  return { ...measured, added: (await readJob(id))?.counts.added ?? 0 };
}

for (const [name, about, titleChar] of [
  ["the fullest upload of ampersands, titles and descriptions both (the worst found: six bytes each in an answer)", fullestAbout("&", "&"), "&"],
  ["the fullest upload of less-than signs, titles and descriptions both", fullestAbout("<", "<"), "<"],
  ["the fullest upload of quotes, titles and descriptions both", fullestAbout("\"", "\""), "\""],
  ["the fullest upload of quote descriptions", fullestAbout("\"", "T"), "T"],
  ["the fullest upload of backslash descriptions", fullestAbout("\\", "T"), "T"],
  ["the fullest upload of ampersand descriptions", fullestAbout("&", "T"), "T"],
  ["no descriptions", "", "T"],
] as const) {
  test(`a products import with ${name} stays inside the imports line's per-row figures`, async () => {
    const { counted, commands, bytes, added } = await measure(about, titleChar);
    assert.equal(added, ROWS, "every row became a product, so the whole write is counted");
    console.log(`IMPORT_BYTES ${name}: ${Math.round(bytes / counted)} bytes and ${(commands / counted).toFixed(2)} commands a counted row (${counted} counted)`);
    assert.ok(bytes <= counted * IMPORT_WORST_BYTES_PER_ROW, `${bytes} bytes for ${counted} counted rows: ${Math.round(bytes / counted)} a row, over IMPORT_WORST_BYTES_PER_ROW ${IMPORT_WORST_BYTES_PER_ROW}`);
    assert.ok(commands <= counted * IMPORT_WORST_COMMANDS_PER_ROW, `${commands} commands for ${counted} counted rows, over IMPORT_WORST_COMMANDS_PER_ROW ${IMPORT_WORST_COMMANDS_PER_ROW}`);
  });
}

test("the fullest products import into a store three such files filled already stays inside the per-row figures", async () => {
  const { counted, commands, bytes, added } = await measure(fullestAbout("&", "&"), "&", 3);
  assert.equal(added, ROWS, "every row became a product");
  console.log(`IMPORT_BYTES after three files: ${Math.round(bytes / counted)} bytes and ${(commands / counted).toFixed(2)} commands a counted row`);
  assert.ok(bytes <= counted * IMPORT_WORST_BYTES_PER_ROW, `${Math.round(bytes / counted)} bytes a counted row, over ${IMPORT_WORST_BYTES_PER_ROW}`);
  assert.ok(commands <= counted * IMPORT_WORST_COMMANDS_PER_ROW);
});

test("a member brought over reads the products named, never every product of the store", async () => {
  const small = await measureMember(20);
  const large = await measureMember(220);
  assert.deepEqual([small.added, large.added], [1, 1], "the member was brought over");
  // Two hundred products more are two hundred names more to read, once, not their listings.
  const each = (large.bytes - small.bytes) / 200;
  console.log(`IMPORT_BYTES a member: ${small.bytes} and ${large.bytes} bytes, ${Math.round(each)} a product more`);
  assert.ok(each <= 2_000, `${Math.round(each)} bytes a product more`);
  assert.ok((large.bytes + each * 1_780) / large.counted <= IMPORT_WORST_BYTES_PER_ROW, "inside the figure with 2,000 products too");
});

test("the rows each plan prints are the same: only the price of a counted row changed", () => {
  // Claude 1 coord (bf13): IMPORT_WORST_BYTES_PER_ROW prices the imports line and never decides how many rows a creator
  // may bring in. The printed figures, as on main before this change.
  assert.deepEqual(
    Object.fromEntries(Object.entries(IMPORT_ALLOWANCES).map(([tier, a]) => [tier, a.rows])),
    { creator: 1_000, pro: 8_000, scale: 20_000 },
  );
  assert.equal(IMPORT_ROW_BYTES, 2_000, "an upload still counts a row for every 2,000 bytes it carries");
  assert.equal(IMPORT_MIN_ROWS_PER_UPLOAD, 50);
});
