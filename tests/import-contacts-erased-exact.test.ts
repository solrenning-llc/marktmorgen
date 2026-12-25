/**
 * #4760 (Codex L): a contacts import left out an address deleted from the store, but wrote it in the index of the rows it
 * saw, in its report and in the preview. The purchases and members imports already left it out of all three. Synthetic
 * store and people; the in-memory Redis.
 */
import { addProduct, claimHandle, ensureListId, ensureStatsId, setProductLink, setStripeAccount, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { addRows, finishUpload, previewImport, readJob, reportCsv, runImport, sendMoveReminders, startImport } from "@/lib/imports";
import { importedFor } from "@/lib/imported-purchases";
import { erasePerson } from "@/lib/person-erasure";
import { suppressCommand, suppressedKey } from "@/lib/suppression";
import { giveAccess } from "@/lib/api-write";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";

const DAY = 86_400;
type Sent = { to: string | string[]; subject: string; text: string };
const emails: Sent[] = [];

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.hostname === "api.resend.com") {
    const body = JSON.parse(String(init?.body)) as Sent | Sent[];
    for (const one of Array.isArray(body) ? body : [body]) emails.push(one);
    return new Response(JSON.stringify(Array.isArray(body) ? { data: body.map((_, i) => ({ id: `email_${i}` })) } : { id: "email_1" }));
  }
  return new Response(JSON.stringify({ object: "list", data: [], has_more: false }));
}) as typeof fetch;

const to = (e: Sent) => [e.to].flat()[0];
const sentTo = (address: string, from = 0) => emails.slice(from).filter((e) => to(e) === address).length;

async function run(id: string) {
  let job = await runImport(id, Date.now() + 30_000);
  for (let i = 0; i < 10 && job && job.state !== "done"; i += 1) job = await runImport(id, Date.now() + 30_000);
  return job;
}

const original = redis.pipeline.bind(redis);

/** Every text kept under a key. */
function heldUnder(key: string): string {
  const type = redis.run(["TYPE", key]);
  if (type === "hash") return JSON.stringify(redis.run(["HGETALL", key]));
  if (type === "list") return JSON.stringify(redis.run(["LRANGE", key, 0, -1]));
  return type === "none" ? "" : JSON.stringify(redis.run(["GET", key]));
}

function withoutList(sid: string) {
  const [, keys] = redis.run(["SCAN", "0", "MATCH", "*"]) as [string, string[]];
  for (const key of keys) {
    if (redis.run(["TYPE", key]) !== "string") continue;
    const raw = String(redis.run(["GET", key]));
    if (!raw.startsWith("{")) continue;
    const record = JSON.parse(raw) as { sid?: string; listId?: string | null; handle?: string };
    if (record.sid === sid && typeof record.handle === "string" && "listId" in record) redis.run(["SET", key, JSON.stringify({ ...record, listId: null })]);
  }
}

/** A paid Store plan with a product to give and a membership to move. */
async function openStore(owner: string, handle: string, account: string, id: string, withList = true) {
  await claimHandle(owner, handle, "Harbor Kitchen", "");
  await ensureStatsId(owner);
  if (withList) await ensureListId(owner);
  else withoutList((await storeForEmail(owner))!.sid);
  await setStripeAccount(owner, account, true);
  await setSubscription(owner, { customerId: `cus_${id}`, subscriptionId: `sub_${id}`, active: true, period: paidPeriod() });
  const guide = await addProduct(owner, "The Guide", "", "12", null);
  const club = await addProduct(owner, "The Inner Circle", "", "29", { interval: "month", trialDays: 0, payments: 0 });
  if (!guide.ok || !club.ok) throw new Error("no product");
  await setProductLink(owner, guide.product.id, "https://example.com/guide");
  await setProductLink(owner, club.product.id, "https://example.com/club");
  return { guide, club };
}
async function main(): Promise<void> {
  process.env.STRIPE_SECRET_KEY = "sk_test_move_only_a_stand_in";
  process.env.RESEND_API_KEY = "re_test_move_only_a_stand_in";
  redis.clear();
  const OWNER = "erased-owner@example.com";
  await openStore(OWNER, "erasedshop", "acct_1TestErased0001", "ErasedOwner1");
  const fresh = async () => (await storeForEmail(OWNER))!;
  let store: Store = await fresh();
  is("the deletion finished", (await erasePerson(store, "gone@example.com", { kind: "person" })).ok, true);
  store = await fresh();

  part("The contacts import reports deleted rows without retaining their address");
  {
    const rows = [
      ["2", "gone@example.com", "", "", ""],
      ["3", "gone@example.com", "", "", ""],
      ["4", "active-import-contact@example.com", "", "", ""],
      ["5", "active-import-contact@example.com", "", "", ""],
    ];
    const options = { expected: rows.length, file: "contacts.csv", agreed: true };
    const preview = await previewImport(store, "contacts", options, rows);
    is("the preview does not return an erased address or a duplicate key for it",
      preview.ok ? [preview.rows.slice(0, 2).map((row) => [row[0], row[3], row[4], row[5]]), JSON.stringify(preview.rows).includes("gone@example.com")] : preview,
      [[[2, "Deleted from your store before, so left alone", "", ""], [3, "Deleted from your store before, so left alone", "", ""]], false]);

    const started = await startImport(store, OWNER, "contacts", options);
    if (!started.ok) throw new Error(`contacts not started: ${started.reason}`);
    await addRows(store, started.job.id, rows);
    await finishUpload(store, started.job.id);
    const completed = await run(started.job.id);
    const report = completed ? await reportCsv(completed) : "";
    const area = `nl:import:${started.job.id}`;
    is("the live report keeps both line numbers and no erased address in its diagnostics",
      [completed?.state, completed?.counts.added, completed?.counts.skipped, report.split("Deleted from your store before, so left alone").length - 1,
        report.includes("gone@example.com"), heldUnder(`${area}:seen`).includes("gone@example.com"), heldUnder(`${area}:errors`).includes("gone@example.com")],
      ["done", 1, 3, 2, false, false, false]);
    is("the active contact still uses regular duplicate handling",
      report.includes("The same address as row 4"), true);
  }

  part("Somebody deleted while their rows are being written");
  {
    const rows = [
      ["2", "leaves@example.com", "", "", ""],
      ["3", "leaves@example.com", "", "", ""],
      ["4", "stays-import-contact@example.com", "", "", ""],
    ];
    const started = await startImport(store, OWNER, "contacts", { expected: rows.length, file: "contacts.csv", agreed: true });
    if (!started.ok) throw new Error(`contacts not started: ${started.reason}`);
    await addRows(store, started.job.id, rows);
    await finishUpload(store, started.job.id);
    const area = `nl:import:${started.job.id}`;
    // Right after the import noted its rows, so after it read who was deleted.
    let erased: unknown = null;
    redis.pipeline = (async (commands: Parameters<typeof original>[0]) => {
      const replies = await original(commands);
      if (erased === null && commands[0]?.[0] === "HSETNX" && commands[0][1] === `${area}:seen`) {
        redis.pipeline = original;
        erased = (await erasePerson(store, "leaves@example.com", { kind: "person" })).ok;
      }
      return replies;
    }) as typeof redis.pipeline;
    const completed = await run(started.job.id);
    redis.pipeline = original;
    const report = completed ? await reportCsv(completed) : "";
    is("both rows are said to be deleted, with the address nowhere, and the other person comes in",
      [erased, completed?.state, completed?.counts.added, report.split("Deleted from your store before, so left alone").length - 1,
        report.includes("leaves@example.com"), heldUnder(`${area}:seen`).includes("leaves@example.com"), heldUnder(`${area}:errors`).includes("leaves@example.com")],
      [true, "done", 1, 2, false, false, false]);
  }

  part("Somebody deleted in the middle of a step, whose first row an earlier step brought in");
  // Each lot sent is one step.
  const PER_STEP = 3;
  const long = (who: string, row: (email: string, line: number) => string[]) => {
    // The first row and, in a later step, the same address again; everybody else is another person.
    const rows = Array.from({ length: PER_STEP * 2 }, (_, i) => row(i === 0 || i === PER_STEP * 2 - 1 ? `twice-${who}@example.com` : `${who}-${i}@example.com`, i + 2));
    return rows;
  };
  for (const [kind, row] of [
    ["contacts", (email: string, line: number) => [String(line), email, "", "", ""]],
    ["purchases", (email: string, line: number) => [String(line), email, "The Guide", "paid"]],
  ] as const) {
    for (const unread of [false, true]) {
      const who = `${kind}${unread ? "-again" : ""}`;
      const address = `twice-${who}@example.com`;
      const rows = long(who, row);
      const started = await startImport(store, OWNER, kind, { expected: rows.length, file: `${kind}.csv`, agreed: true });
      if (!started.ok) throw new Error(`${kind} not started: ${started.reason}`);
      for (const from of [0, PER_STEP]) await addRows(store, started.job.id, rows.slice(from, from + PER_STEP));
      await finishUpload(store, started.job.id);
      const area = `nl:import:${started.job.id}`;
      let erased: unknown = null;
      let failed = 0;
      redis.pipeline = (async (commands: Parameters<typeof original>[0]) => {
        const last = commands.some((c) => c[0] === "HSETNX" && c[1] === `${area}:seen` && c[3] === String(PER_STEP * 2 + 1));
        if (unread && erased !== null && failed === 0 && commands.length === 1 && commands[0][0] === "HMGET" && commands[0][1] === suppressedKey(store.listId!)) {
          failed += 1;
          return [null];
        }
        const replies = await original(commands);
        if (last && erased === null) {
          erased = false;
          erased = (await erasePerson(store, address, { kind: "person" })).ok;
        }
        return replies;
      }) as typeof redis.pipeline;
      const completed = await run(started.job.id);
      redis.pipeline = original;
      const report = completed ? await reportCsv(completed) : "";
      is(`${kind}${unread ? ", and who was deleted does not read once" : ""}: the address is not in the report`,
        [erased, completed?.state, completed?.counts.skipped, report.includes(address), heldUnder(`${area}:errors`).includes(address)], [true, "done", 1, false, false]);
      // Not read, the first row's own entry stays with the file, for its 14 days (lib/person-data.ts).
      if (!unread) is(`${kind}: nor among the rows the import saw`, heldUnder(`${area}:seen`).includes(address), false);
      is(`${kind}: (setup) the reading failed when it was to`, failed, unread ? 1 : 0);
      if (kind === "contacts") is("everybody added is covered by the slow start", (completed?.counts.added ?? 0) + (completed?.counts.maybeAdded ?? 0) >= PER_STEP * 2 - 1, true);
    }
  }
  part("(control) a repeated buyer nobody deleted is named in the report");
  {
    const rows = [["2", "twice-kept@example.com", "The Guide", "paid"], ["3", "twice-kept@example.com", "The Guide", "paid"]];
    const started = await startImport(store, OWNER, "purchases", { expected: rows.length, file: "orders.csv", agreed: true });
    if (!started.ok) throw new Error(`purchases not started: ${started.reason}`);
    await addRows(store, started.job.id, rows);
    await finishUpload(store, started.job.id);
    const completed = await run(started.job.id);
    const report = completed ? await reportCsv(completed) : "";
    is("with the row it repeats", [report.includes("The same buyer and product as row 2"), report.includes("twice-kept@example.com")], [true, true]);
  }
  done();
}
main().catch((e) => { console.error(e); process.exit(1); });
