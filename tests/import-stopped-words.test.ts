/**
 * An import that stopped before its last row (no room left in the store, or rows that waited too long) ends as failed,
 * and the studio said "Stopped: the store is no longer there." It says that it stopped before the end, and that the
 * file it offers says why, one whose report was already full included. Synthetic only.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextRequest } from "next/server";
import StudioImportPage from "@/app/studio/import/page";
import { GET } from "@/app/api/store/import/route";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { claimHandle, ensureListId, ensureStatsId, ensureStoreId, storeForEmail } from "@/lib/store";
import { find } from "./client-hooks";
import { answering } from "./security/next-headers";
import { ImportProgress, type ImportView } from "@/components/import-tool";
import { store as redis } from "./redis-stub";
import { type ImportJob, MAX_REPORT_ROWS, reportCsv, startImport } from "@/lib/imports";
import { done, is, part } from "./check";

const view = (errors: number): ImportView => ({
  id: "a".repeat(32), kind: "purchases", state: "failed", file: "orders.csv", at: 1, finishedAt: 2, expected: 3, total: 3, done: 2,
  counts: { added: 2, already: 0, skipped: 0, errors, mailed: 2, unmailed: 0 }, email: true,
});
const drawn = (errors: number) => renderToStaticMarkup(createElement(ImportProgress, { job: view(errors) } as never));

part("An import that ended before its last row");
const page = drawn(1);
is("says it stopped, and where the reason is", [page.includes("Stopped before the end. The file below says why."), page.includes("Download the rows that were not brought in")], [true, true]);
is("and never that the store is gone", page.includes("no longer there"), false);
is("with no file to offer, none is named", [drawn(0).includes("Stopped before the end."), drawn(0).includes("file below"), drawn(0).includes("Download")], [true, false, false]);

/** One import of a live store that stopped while people still wait for their email, or did not, on the page and in the route. */
async function whileMailing(short: boolean) {
  const OWNER = "stopped@example.test";
  redis.clear();
  await claimHandle(OWNER, "stoppedshop", "Stopped shop", "");
  for (const ensure of [ensureStatsId, ensureStoreId, ensureListId]) await ensure(OWNER);
  const store = (await storeForEmail(OWNER))!;
  const started = await startImport(store, OWNER, "contacts", { expected: 3, file: "orders.csv", agreed: true, consentColumn: true, tags: [] } as never);
  if (!started.ok) throw new Error(started.reason);
  const key = `nl:import:${started.job.id}`;
  const kept = JSON.parse(String((await redis.pipeline([["GET", key]]))[0])) as ImportJob;
  await redis.pipeline([["SET", key, JSON.stringify({ ...kept, kind: "purchases", state: "mailing", total: 3, done: 2, ...(short ? { short: true, counts: { ...kept.counts, errors: 1 } } : { counts: { ...kept.counts, errors: 1 } }), options: { ...kept.options, email: true } })]]);
  const headers = { cookie: `${SESSION_COOKIE}=${await openSession(OWNER)}` };
  const told = ((await (await GET(new NextRequest(`https://marktmorgen.com/api/store/import?id=${started.job.id}`, { headers }))).json()) as { import: ImportView }).import;
  answering(new NextRequest("https://marktmorgen.com/studio/import", { headers }));
  try {
    const page = await StudioImportPage({ searchParams: Promise.resolve({}) });
    const tool = find(page, (n) => typeof n.type === "function" && (n.type as { name?: string }).name === "ImportTool")[0];
    return [told, tool.props?.active].map((job) => renderToStaticMarkup(createElement(ImportProgress, { job } as never)));
  } finally {
    answering(null);
  }
}

async function main() {
  part("It stopped, and is still emailing the people it brought in");
  is("said at once, where it is asked about and on the page", (await whileMailing(true)).map((html) => html.includes("Stopped before the end. The file below says why. Emailing buyers: 0 sent") && html.includes("Download the rows that were not brought in")), [true, true]);
  is("(control) one that did not stop only says that it emails", (await whileMailing(false)).map((html) => [html.includes("Emailing buyers: 0 sent"), html.includes("Stopped"), html.includes("Download")]), [[true, false, false], [true, false, false]]);

  const WHY = "Your store's data room is full.";
  const report = async (rows: [number, string, string, string][], errors: number) => {
    const id = "b".repeat(32);
    redis.clear();
    for (let i = 0; i < rows.length; i += 500) await redis.pipeline([["RPUSH", `nl:import:${id}:errors`, ...rows.slice(i, i + 500).map((r) => JSON.stringify(r))]]);
    const job = { id, kind: "contacts", state: "failed", at: Date.now(), reason: WHY, counts: { added: 0, already: 0, skipped: 0, errors, mailed: 0, unmailed: 0 }, options: {} } as unknown as ImportJob;
    return (await reportCsv(job)).trim().split("\r\n");
  };
  const refused = (n: number) => Array.from({ length: n }, (_, i): [number, string, string, string] => [i + 2, "email", "Not an email address", "x"]);

  part("The report of a stopped import");
  const short = await report([...refused(2), [0, "", WHY, ""]], 3);
  is("with room, its reason is the line it always was, once", [short.length, short.filter((l) => l.includes(WHY)).length, short.at(-1)?.includes(WHY)], [4, 1, true]);
  const full = await report(refused(MAX_REPORT_ROWS), MAX_REPORT_ROWS + 101);
  is("already full, the reason is said first", [full[1].includes(WHY), full[2].includes("Not an email address"), full.length], [true, true, MAX_REPORT_ROWS + 3]);
  is("and is not among the rows said not to be listed", full.at(-1)?.includes("And 100 more rows like these, not listed"), true);
  done();
}
void main();
