/**
 * The WebKit leave guard of tests/e2e/store-copy.mjs (#4844) drops a same-origin RSC fetch failure only when the page
 * really leaves (Codex V's MEDIUM on #4844, C1-20261117-2340-todos-1 item 2). beforeunload can be canceled: a fetch
 * that failed after a leave the page refused must still reach "no page threw" once the harness says the document
 * stayed; pagehide confirms the leave, pageshow restores reporting, and any other failure throws at once. No clock
 * decides it: a navigation whose new document takes longer than any fixed grace to arrive still drops the cut-off
 * fetch (21 November 2026, the merge-queue run of #3774: the new document took 1.1 s and the old guard threw at 1 s).
 *
 * The test runs the browser initializer itself, cut from the e2e file, in node:vm with a synthetic fetch, events and
 * timers: no browser, network or real page. What "no page threw" counts (watch()) is cut from the file too: WebKit's
 * console line on a cut-off _rsc fetch of the app's own is no exception of the page (#6141). The harness side (what says "stayed") is checked in the source.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync("tests/e2e/store-copy.mjs", "utf8");
const prefix = "await context.addInitScript(";
const first = source.indexOf(`${prefix}() => {\n      window.__mmNavigationRsc`);
const last = source.indexOf("\n    });\n    const newPage", first);
const initialize = source.slice(first + prefix.length, last + "\n    }".length);
const origin = "https://example.test";
const failed = new TypeError("synthetic fetch failure");
const idle = () => new Promise((resolve) => setImmediate(resolve));

type Page = { window: { fetch: (input: string) => Promise<unknown>; __mmNavigationRsc?: { done: boolean }[]; __mmStayed?: () => void }; fire: (name: string) => void; advance: () => void };

function environment(): Page {
  const events = new Map<string, () => void>();
  const timers = new Map<number, () => void>();
  let sequence = 0;
  const window = { async fetch(): Promise<unknown> { throw failed; } } as Page["window"];
  runInNewContext(`(${initialize})()`, {
    URL,
    location: { origin, href: `${origin}/studio` },
    window,
    addEventListener(name: string, handler: () => void) { events.set(name, handler); },
    setTimeout(callback: () => void) { const id = ++sequence; timers.set(id, callback); return id; },
    clearTimeout(id: number) { timers.delete(id); },
  });
  return {
    window,
    fire(name) { events.get(name)?.(); },
    advance() {
      const due = [...timers.values()];
      timers.clear();
      for (const callback of due) callback();
    },
  };
}

function observe(promise: Promise<unknown>): () => unknown {
  let result: unknown = "pending";
  void promise.then(() => { result = "fulfilled"; }, (error) => { result = error; });
  return () => result;
}

test("the browser initializer is found in tests/e2e/store-copy.mjs", () => {
  assert.ok(first >= 0 && last > first, "the browser initializer was located");
});

test("a canceled leave still reports a fetch failure once the harness says the document stayed", async () => {
  const page = environment();
  page.fire("beforeunload");
  const result = observe(page.window.fetch("/studio?_rsc=synthetic"));
  await idle();
  assert.equal(result(), "pending");
  assert.equal(typeof page.window.__mmStayed, "function", "the harness can say the document stayed");
  page.window.__mmStayed?.();
  await idle();
  assert.equal(result(), failed);
});

test("a leave whose new document takes longer than any clock still drops the cut-off fetch", async () => {
  const page = environment();
  page.fire("beforeunload");
  const result = observe(page.window.fetch("/studio?_rsc=synthetic"));
  await idle();
  page.advance();
  await idle();
  assert.equal(result(), "pending", "no timer decides that the document stayed");
  page.fire("pagehide");
  await idle();
  assert.equal(result(), "pending");
  assert.equal(page.window.__mmNavigationRsc?.[0]?.done, true);
});

test("a leave canceled long ago never swallows a later, real failure (Claude 4 AC on #5059)", async () => {
  // The unload protection answers the beforeunload dialog by staying: the harness tells the page it stayed.
  const page = environment();
  page.fire("beforeunload");
  page.window.__mmStayed?.();
  await idle();
  const result = observe(page.window.fetch("/studio?_rsc=synthetic"));
  await idle();
  assert.equal(result(), failed, "a failure with the document fully alive is reported at once");
  // Much later the test clicks to another page: nothing waits on that leave.
  page.fire("pagehide");
  await idle();
  assert.equal(result(), failed);
});

test("a second attempt to leave proves the first one did not: a failure that waited on it is thrown", async () => {
  const page = environment();
  page.fire("beforeunload");
  const stale = observe(page.window.fetch("/studio?_rsc=stale"));
  await idle();
  assert.equal(stale(), "pending");
  page.fire("beforeunload");
  await idle();
  assert.equal(stale(), failed, "the earlier failure belongs to a document that stayed");
  const cut = observe(page.window.fetch("/studio?_rsc=cut"));
  await idle();
  page.fire("pagehide");
  await idle();
  assert.equal(cut(), "pending", "the fetch the second leave cut off is dropped");
});

test("the harness says \"stayed\" where it knows it: a failed goto or reload, a beforeunload dialog answered by staying, and the sweep before \"no page threw\", never a failed navigation request", () => {
  const harness = source.slice(last);
  assert.match(harness, /const stayed = \(\) => page\.isClosed\(\) \? Promise\.resolve\(\) : page\.evaluate\(\(\) => window\.__mmStayed\?\.\(\)\)/);
  assert.match(harness, /catch \(error\) \{ await stayed\(\); throw error; \}/);
  assert.match(harness, /if \(response === null\) await stayed\(\);/);
  assert.match(harness, /page\.goto=async \(\.\.\.args\)=>\{await settle\(\);return navigated\(\(\)=>goto\(\.\.\.args\)\);\};/);
  assert.match(harness, /page\.reload=async \(\.\.\.args\)=>\{await settle\(\);return navigated\(\(\)=>reload\(\.\.\.args\)\);\};/);
  assert.doesNotMatch(harness, /requestfailed/, "a navigation a newer one replaced also fails its request while the page leaves");
  const handler = harness.indexOf('page.on("dialog", (dialog) => {');
  assert.ok(handler >= 0, "every page gets a dialog handler");
  const body = harness.slice(handler, harness.indexOf("});", handler));
  assert.match(body, /^\s*if \(page\.listenerCount\("dialog"\) > 1\) return;/m, "a dialog a step waits for is that step's to answer, beforeunload included (path-reminder accepts one)");
  assert.ok(body.indexOf('listenerCount("dialog") > 1') < body.indexOf('dialog.type() === "beforeunload"'), "the step's own listener is checked before anything is answered");
  assert.match(body, /if \(dialog\.type\(\) === "beforeunload"\) \{ void dialog\.dismiss\(\)\.then\(stayed, \(\) => undefined\); return; \}/);
  assert.match(body, /void dialog\.dismiss\(\)\.catch\(\(\) => undefined\);/, "any other dialog is dismissed as Playwright would when nobody listens");
  const sweep = harness.indexOf("window.__mmStayed?.(); return new Promise((resolve) => setTimeout(resolve, 0));");
  const verdict = harness.indexOf('is("no page threw", errors, []);');
  assert.ok(sweep >= 0 && verdict > sweep, "every open page is told it stayed right before the verdict");
  assert.doesNotMatch(initialize, /setTimeout|leaveTimer/, "the initializer keeps no clock");
});

test("pagehide confirms a cut-off fetch, and pageshow restores error reporting", async () => {
  const page = environment();
  page.fire("beforeunload");
  const result = observe(page.window.fetch("/studio?_rsc=synthetic"));
  await idle();
  page.fire("pagehide");
  page.advance();
  await idle();
  assert.equal(result(), "pending");
  assert.equal(page.window.__mmNavigationRsc?.[0]?.done, true);
  page.fire("pageshow");
  await assert.rejects(page.window.fetch("/studio?_rsc=restored"), (error) => error === failed);
});

test("other failures still throw at once, without waiting for the leave to be decided", async () => {
  const page = environment();
  page.fire("beforeunload");
  await assert.rejects(page.window.fetch("/studio"), (error) => error === failed);
  await assert.rejects(page.window.fetch("https://example.org/?_rsc=synthetic"), (error) => error === failed);
});

/** What "no page threw" is given by watch(), cut from the harness, when a page of this engine reports these errors. */
function counted(engine: string, ...reported: unknown[]): string[] {
  const from = source.indexOf("  const rscNotice = "), to = source.indexOf("\n", source.indexOf("  const watch = (page) =>", from));
  assert.ok(from >= 0 && to > from, "watch() was located");
  const errors: string[] = [], quiet = { log: () => undefined, error: () => undefined };
  const watch = runInNewContext(`${source.slice(from, to)}; watch`, { URL, engine, APP: 3189, LOCAL: "http://localhost:3189", errors, console: quiet }) as (page: unknown) => void;
  let told: (error: unknown) => void = () => assert.fail("watch() listens to the page's errors");
  watch({ url: () => "http://localhost:3189/studio", on: (name: string, handler: typeof told) => { if (name === "pageerror") told = handler; } });
  for (const error of reported) told(error);
  return errors;
}
const line = (address: string) => `Fetch API cannot load http: /localhost:3189${address} due to access control checks.`;

test("WebKit's console line on a cut-off _rsc reading of the app's own is not counted, on WebKit alone (#6141)", () => {
  const lines = [line("/?_rsc=1a2b"), line("/studio?store=synthetic&_rsc=1a2b")];
  assert.deepEqual(counted("webkit", ...lines, new Error("page")), ["Error: page"]);
  for (const engine of ["chromium", "firefox"]) assert.deepEqual(counted(engine, ...lines), lines);
});

test("everything else a WebKit page reports is counted: what it throws, another request, another address, another sentence", () => {
  const others = [new TypeError("Load failed"), line("/api/store?store=synthetic"), line("/studio?next=%3F_rsc%3D1"), line("/?_rsc=1").replace("3189", "3190"),
    line("/?_rsc=1").replace("/localhost:3189", "/example.org"), `${line("/?_rsc=1")} And more.`, `Error: ${line("/?_rsc=1")}`, "Fetch API cannot load http: /localhost:3189/?_rsc=1 due to another reason."];
  assert.deepEqual(counted("webkit", ...others), others.map(String));
});

test("the page that signs in by itself is watched like the others", () => {
  assert.match(source, /const signin=await guest\.newPage\(\);\n\s*watch\(signin\);/);
});
