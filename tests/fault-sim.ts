import { store as redis } from "./redis-stub";

/**
 * A failure at one step of a flow, for every step in turn. The steps are what leaves this process, in order: each
 * Redis pipeline (tests/redis-stub.ts) and each `fetch` to a provider, whose stand-in the test's own world has set
 * before the first failure is asked for. The test runs the flow once with none, to learn how many steps it has, then
 * once for each step and each way of failing, and says what must hold after it.
 */
export type Failure =
  /** Refused before it does anything: the database throws, a provider answers 500. */
  | "refused"
  /** Done, and its answer lost: both throw, as a dropped connection does. */
  | "lost"
  /** Done, and answered 200 with an object that says nothing. The database, which has no such answer, throws. */
  | "empty"
  /** From this step on nothing answers, until the flow is over. */
  | "outage"
  /** Two in a row: the answer lost, and the next step, which often asks what became of it, refused. */
  | "lost, the next refused"
  /** The answer lost, and from the next step on nothing answers. */
  | "lost, then outage";
export const FAILURES: readonly Failure[] = ["refused", "lost", "empty", "outage", "lost, the next refused", "lost, then outage"];

type Commands = (string | number)[][];

/** Runs `flow` with the failure `how` at its step `at` (from 1; 0 for none): its answer, or what it threw, and the steps it took. */
export async function withFailure<T>(at: number, how: Failure, flow: () => Promise<T>): Promise<{ answer: T | null; threw: unknown; steps: string[] }> {
  const pipeline = redis.pipeline;
  const real = globalThis.fetch;
  const steps: string[] = [];
  /** How this step fails, or null. */
  const failing = (step: string): "refused" | "lost" | "empty" | null => {
    steps.push(step);
    const past = steps.length - at;
    if (at === 0 || past < 0) return null;
    if (past === 0) return how === "empty" || how === "refused" ? how : how === "outage" ? "refused" : "lost";
    return how.endsWith("outage") || (past === 1 && how === "lost, the next refused") ? "refused" : null;
  };
  redis.pipeline = (async (commands: Commands) => {
    const fails = failing(`redis ${commands.map((c) => `${c[0]} ${c[0] === "EVAL" ? String(c[1]).split("\n")[0].slice(0, 60) : c[1]}`).join(", ").slice(0, 140)}`);
    if (fails === "refused") throw new Error("a stand-in database failure");
    const replies = await pipeline.call(redis, commands);
    if (fails) throw new Error("a stand-in lost database answer");
    return replies;
  }) as typeof redis.pipeline;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const fails = failing(`${init?.method ?? "GET"} ${url.hostname}${url.pathname}`);
    if (fails === "refused") return new Response(JSON.stringify({ error: { message: "down", type: "api_error" } }), { status: 500, headers: { "content-type": "application/json" } });
    const answer = await real(input, init);
    if (!fails) return answer;
    if (fails === "lost") throw new TypeError("fetch failed");
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    return { answer: await flow(), threw: null, steps };
  } catch (error) {
    return { answer: null, threw: error, steps };
  } finally {
    redis.pipeline = pipeline;
    globalThis.fetch = real;
  }
}
