/**
 * "next/server" for the tests of the forms that email a link after their
 * answer (tests/aliases/ names each): `after` runs the task at once and
 * unwaited, as lib/erasure-request.ts and lib/after-answer.ts do when there is
 * no request scope, and keeps its promise, so the test can wait for every task
 * the answer left behind to end, instead of waiting a fixed time.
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

export function after(task: () => unknown): void {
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

/** The answer of a form that emails after it answers, once every task it left behind has ended. */
export async function answered<T>(answer: Promise<T>): Promise<T> {
  const value = await answer;
  await afterEnded();
  return value;
}
