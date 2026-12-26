/**
 * "next/server" for the tests of the forms that email a link after their
 * answer (tests/aliases/ names each): `after` runs the task at once and
 * unwaited, as lib/erasure-request.ts and lib/after-answer.ts do when there is
 * no request scope, and keeps its promise, so the test can wait for every task
 * the answer left behind to end, instead of waiting a fixed time. holdAfter()
 * keeps the tasks back, as Next.js does until the answer is sent.
 *
 * It never throws, unlike the real after() outside a request scope, so the
 * `catch { void run() }` fallback in lib/erasure-request.ts is not exercised
 * through it, nor the one in lib/after-answer.ts: tests/buyer-library-known-exact.test.ts
 * and tests/link-origin-host.test.ts cover them with the real next/server, and
 * fail if the try/catch goes. Do not move those tests to a stand-in like this
 * one.
 */
export { NextRequest } from "next/dist/server/web/spec-extension/request";
export { NextResponse } from "next/dist/server/web/spec-extension/response";

/** Every task handed to after(), already running. */
export const afterRuns: Promise<unknown>[] = [];

let held: (() => unknown)[] | null = null;

/** From here on after() keeps what it is handed without running it, until the function this returns is called; that one says how many it kept. */
export function holdAfter(): () => number {
  const kept: (() => unknown)[] = (held = []);
  return () => {
    held = null;
    for (const task of kept) after(task);
    return kept.length;
  };
}

export function after(task: () => unknown): void {
  if (held) return void held.push(task);
  let run: Promise<unknown>;
  try {
    run = Promise.resolve(task());
  } catch (error) {
    run = Promise.reject(error);
  }
  afterRuns.push(run);
}

/** Waits until every task handed to after() has ended, those a task handed over included. */
export async function afterEnded(): Promise<void> {
  while (afterRuns.length) await Promise.all(afterRuns.splice(0));
}

export function connection(): Promise<void> {
  return Promise.resolve();
}
