/**
 * An import that stopped before its last row (no room left in the store, or rows that waited too long) ends as failed,
 * and the studio said "Stopped: the store is no longer there." It says that it stopped before the end, and that the
 * file it offers says why. Synthetic only.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ImportProgress, type ImportView } from "@/components/import-tool";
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
done();
