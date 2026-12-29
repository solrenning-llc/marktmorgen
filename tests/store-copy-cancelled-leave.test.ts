/**
 * The WebKit leave guard of tests/e2e/store-copy.mjs (#4844) drops a same-origin RSC fetch failure only when the page
 * really leaves (Codex V's MEDIUM on #4844, C1-20261117-2340-todos-1 item 2). beforeunload can be canceled: a fetch
 * that failed after a leave the page refused must still reach "no page threw" once the harness says the document
 * stayed; pagehide confirms the leave, pageshow restores reporting, and any other failure throws at once. No clock
 * decides it by itself: a navigation whose new document takes long to arrive still drops the cut-off fetch, unless the
 * page is closed, or sent elsewhere, more than ten seconds after it (21 November 2026, the merge-queue run of #3774: the new document took 1.1 s and the old guard threw at 1 s).
 *
 * WebKit also writes a failed fetch to the console, and Playwright gives that line as a page error whatever became of the
 * promise (playwright-core 1.56.1, wkPage.js _onConsoleMessage), so a fetch the guard had dropped still failed the check
 * (#6141). For this app's own _rsc fetch, watch() now goes by the guard's own word in place of that line.
 *
 * The test runs the browser initializer itself, cut from the e2e file, in node:vm with a synthetic fetch, events and
 * timers: no browser, network or real page. The harness side (what says "stayed") is checked in the source.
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

type Page = { said: string[]; window: { fetch: (input: string) => Promise<unknown>; __mmNavigationRsc?: { done: boolean; over?: number }[]; __mmStayed?: () => void }; fire: (name: string, dispatched?: boolean) => void; advance: () => void };

function environment(answer?: () => Promise<string>, now = 0): Page {
  const events = new Map<string, (event: { isTrusted: boolean }) => void>();
  const timers = new Map<number, () => void>();
  let sequence = 0;
  const said: string[] = [];
  const window = { async fetch(): Promise<unknown> { if (!answer) throw failed; return { clone: () => ({ text: answer }) }; } } as Page["window"];
  runInNewContext(`(${initialize})()`, {
    URL,
    console: { error: (text: string) => said.push(text) },
    location: { origin, href: `${origin}/studio` },
    window,
    performance: { now: () => now },
    addEventListener(name: string, handler: (event: { isTrusted: boolean }) => void) { events.set(name, handler); },
    setTimeout(callback: () => void) { const id = ++sequence; timers.set(id, callback); return id; },
    clearTimeout(id: number) { timers.delete(id); },
  });
  return {
    said,
    window,
    /** The browser's own event, or one that a step dispatched. */
    fire(name, dispatched = false) { events.get(name)?.({ isTrusted: !dispatched }); },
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

test("an answer cut off while it comes in: said on a page that stayed, dropped on one that leaves", async () => {
  const lost = async (): Promise<string> => { throw failed; };
  const page = environment(lost);
  await page.window.fetch("/studio?_rsc=synthetic");
  await idle();
  assert.deepEqual([page.said, page.window.__mmNavigationRsc?.[0]?.done], [[`MM_RSC_FAILED_AND_STAYED ${origin}/studio?_rsc=synthetic`], true]);
  const going = environment(lost);
  going.fire("beforeunload");
  await going.window.fetch("/studio?_rsc=synthetic");
  await idle();
  assert.deepEqual([going.said, going.window.__mmNavigationRsc?.[0]?.done], [[], false], "nothing to say yet");
  going.fire("pagehide");
  await idle();
  assert.deepEqual([going.said, going.window.__mmNavigationRsc?.[0]?.done], [[], true]);
  const whole = environment(async () => "answer");
  await whole.window.fetch("/studio?_rsc=synthetic");
  await idle();
  assert.deepEqual([whole.said, whole.window.__mmNavigationRsc?.[0]?.done], [[], true]);
});

/** What the harness waits for before a reload, a resize or a close, on one page at one moment. */
const readingsOver = (window: Page["window"], now: number): boolean => {
  const from = source.indexOf("const readingsOver = ");
  const text = source.slice(from + "const readingsOver = ".length, source.indexOf("\n  };", from) + "\n  }".length);
  return runInNewContext(`(${text})()`, { window, performance: { now: () => now } }) as boolean;
};

test("a reading that failed as the page may be leaving is waited for, for ten seconds and no longer", async () => {
  for (const answer of [undefined, async (): Promise<string> => { throw failed; }]) {
    const page = environment(answer, 1_000);
    page.fire("beforeunload");
    void page.window.fetch("/studio?_rsc=synthetic").catch(() => undefined);
    await idle();
    // It failed at second 1. Until second 11 the new document may still come, and close or reload would say "stayed".
    assert.deepEqual([1_000, 5_000, 10_999].map((now) => readingsOver(page.window, now)), [false, false, false]);
    assert.deepEqual([readingsOver(page.window, 11_000), readingsOver(page.window, 11_199), readingsOver(page.window, 11_200)], [false, false, true]);
    assert.deepEqual(page.said, []);
    page.window.__mmStayed?.();
    await idle();
    assert.deepEqual(page.said, [`MM_RSC_FAILED_AND_STAYED ${origin}/studio?_rsc=synthetic`], "and it is said once the page is known to have stayed");
  }
  const flying = environment(() => new Promise<string>(() => {}), 1_000);
  await flying.window.fetch("/studio?_rsc=synthetic");
  assert.deepEqual([1_000, 50_000].map((now) => readingsOver(flying.window, now)), [false, false], "one still under way is waited for whole");
  const answered = environment(async () => "answer", 1_000);
  await answered.window.fetch("/studio?_rsc=synthetic");
  await idle();
  assert.deepEqual([1_000, 1_199, 1_200].map((now) => readingsOver(answered.window, now)), [false, false, true]);
  assert.equal(source.split("page.waitForFunction(readingsOver,undefined,{timeout:60000})").length - 1, 2, "before a page moves on or closes, and before its context does");
});

test("a beforeunload that a step dispatches itself is no leave: a failure after it is reported at once", async () => {
  const page = environment();
  page.fire("beforeunload", true);
  await assert.rejects(page.window.fetch("/studio?_rsc=synthetic"), (error) => error === failed);
  assert.equal(page.said.length, 1);
});

test("the harness says \"stayed\" where it knows it: a failed goto or reload, a beforeunload dialog answered by staying, a page or a context closed, and the sweep before \"no page threw\", never a failed navigation request", () => {
  const harness = source.slice(last);
  assert.match(harness, /const stayed = \(\) => page\.isClosed\(\) \|\| page\.url\(\) === "about:blank" \? Promise\.resolve\(\) : page\.evaluate\(\(\) => window\.__mmStayed\?\.\(\)\)/);
  assert.match(harness, /catch \(error\) \{ await stayed\(\); throw error; \}/);
  assert.match(harness, /if \(response === null\) await stayed\(\);/);
  assert.match(harness, /page\.goto=async \(\.\.\.args\)=>\{await settle\(\);return navigated\(\(\)=>goto\(\.\.\.args\)\);\};/);
  assert.match(harness, /page\.reload=async \(\.\.\.args\)=>\{await settle\(\);return navigated\(\(\)=>reload\(\.\.\.args\)\);\};/);
  assert.match(harness, /page\.close=async \(\.\.\.args\)=>\{await settle\(\);if\(options\.javaScriptEnabled!==false\)await stayed\(\);return close\(\.\.\.args\);\};/, "a page closed while it is still there did not leave");
  assert.match(harness, /delete window\.__mmRscIdleSince;window\.__mmStayed\?\.\(\);\}\);\n      \}\n      return closeContext/, "nor did the pages of a context closed");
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

/** What "no page threw" is given: watch(), cut from the harness, with a page that says and throws what it is told. */
function watched(engine: string) {
  const from = source.indexOf("  const rscNotice = (error) => {");
  const to = source.indexOf("  const open = async (page, url)", from);
  assert.ok(from >= 0 && to > from, "watch() was located");
  const errors: string[] = [];
  const watch = runInNewContext(`${source.slice(from, to)}; watch`, { URL, engine, APP: 3189, LOCAL: "http://localhost:3189", errors, console: { error: () => undefined } }) as (page: unknown) => void;
  const heard = new Map<string, (event: unknown) => void>();
  const page = { url: () => "http://localhost:3189/studio", on(name: string, listener: (event: unknown) => void) { heard.set(name, listener); return page; } };
  watch(page);
  return {
    errors,
    threw: (name: string, message: string) => heard.get("pageerror")?.(Object.assign(new Error(message), { name })),
    said: (type: string, text: string) => heard.get("console")?.({ type: () => type, text: () => text }),
  };
}
const notice = (url: string) => ["Fetch API cannot load http", `${url} due to access control checks.`] as const;

test("the guard says which _rsc fetch failed on a page that stayed, and says nothing of one the leave cut off", async () => {
  const page = environment();
  await assert.rejects(page.window.fetch("/studio?_rsc=stayed"), (error) => error === failed);
  assert.deepEqual(page.said, [`MM_RSC_FAILED_AND_STAYED ${origin}/studio?_rsc=stayed`]);
  page.fire("beforeunload");
  void page.window.fetch("/studio?_rsc=cut");
  await idle();
  page.fire("pagehide");
  await idle();
  await assert.rejects(page.window.fetch("/studio"), (error) => error === failed);
  assert.equal(page.said.length, 1);
});

test("WebKit's console line about this app's own _rsc fetch is not an error by itself; the guard's word is", () => {
  const page = watched("webkit");
  page.threw(...notice("/localhost:3189/?_rsc=p9QEkUcAuDhMY3MV"));
  page.threw(...notice("/localhost:3189/studio?store=1cf7&_rsc=4qBX7thOAvIB87vK"));
  assert.deepEqual(page.errors, []);
  page.said("error", "MM_RSC_FAILED_AND_STAYED http://localhost:3189/studio?_rsc=stayed");
  assert.deepEqual(page.errors, ["MM_RSC_FAILED_AND_STAYED http://localhost:3189/studio?_rsc=stayed"]);
});

test("every other error still counts at once, in every browser", () => {
  const others: [string, string][] = [
    [...notice("/localhost:3189/api/store?id=1")],
    [...notice("/localhost:3190/?_rsc=other-port")],
    [...notice("/example.org/?_rsc=other-site")],
    ["Unhandled Promise Rejection", "TypeError: Load failed"],
    ["Error", "Fetch API cannot load http: /localhost:3189/?_rsc=inside due to access control checks."],
  ];
  for (const [name, message] of others) {
    const page = watched("webkit");
    page.threw(name, message);
    assert.equal(page.errors.length, 1, message);
  }
  for (const engine of ["chromium", "firefox"]) {
    const page = watched(engine);
    page.threw(...notice("/localhost:3189/?_rsc=x"));
    page.said("error", "MM_RSC_FAILED_AND_STAYED http://localhost:3189/?_rsc=x");
    assert.equal(page.errors.length, 1, `${engine}: the page's own error, as before, and nothing new`);
  }
  const page = watched("webkit");
  page.said("error", "Something else");
  page.said("log", "MM_RSC_FAILED_AND_STAYED http://localhost:3189/?_rsc=x");
  assert.deepEqual(page.errors, []);
});
