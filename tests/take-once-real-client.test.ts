/**
 * takeOnce through the real Redis client (lib/redis.ts, not the stand-in): the client refuses an answer in another shape
 * by throwing UnknownReplyError, which was taken as "GETDEL is not served", and the value then read and handed over by
 * GET and DEL (GPT-6.1 Terra on #6051). An answer nobody can read takes nothing, and nothing more is asked; nor is it
 * after a failure in which the GETDEL may have run, which is thrown. Only a GETDEL that Redis says it does not know falls
 * back. An emailed login link (lib/auth.ts spendLinkKey) has the same two steps, and the same rule. Synthetic Redis
 * answers over a stand-in for fetch.
 */
import { takeSignInLink } from "@/lib/auth";
import { UnknownReplyError } from "@/lib/redis-reply";
import { takeOnce } from "@/lib/redis-take-once";
import { done, is, part } from "./check";

process.env.UPSTASH_REDIS_REST_URL = "https://redis.test";
process.env.UPSTASH_REDIS_REST_TOKEN = "a-synthetic-token";

let asked: string[] = [];
/** Answers each command by its name, as the body of a pipeline's answer; the value is still there for GET and DEL. */
const answering = (getdel: () => unknown) => {
  asked = [];
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const [[name]] = JSON.parse(String(init?.body)) as string[][];
    asked.push(name);
    const got = name === "GETDEL" ? getdel() : null;
    if (got instanceof Response) return got;
    const body = name === "GETDEL" ? got : name === "GET" ? [{ result: "grant" }] : [{ result: 1 }];
    return Response.json(body);
  }) as typeof fetch;
};
/** An answer whose connection breaks while its body comes. */
const broken = () => new Response(new ReadableStream({ start: (body) => { body.enqueue(new TextEncoder().encode("[{")); body.error(new TypeError("terminated")); } }));
const FAILURES: [string, () => unknown][] = [
  ["a body that is not JSON", () => new Response("<html>")],
  ["a body that is not JSON and has Redis's own words", () => new Response("unknown command")],
  ["an empty body", () => new Response("")],
  ["a body cut short", () => new Response('[{"result":"gra')],
  ["a body whose connection broke", broken],
  ["a status that is not OK", () => new Response("upstream", { status: 503 })],
  ["no answer at all", () => { throw new TypeError("fetch failed"); }],
  ["another refusal of Redis", () => [{ error: "ERR max requests limit exceeded" }]],
];
/** Unknown is told apart from a failure: both are thrown. */
const said = (error: unknown) => (error instanceof UnknownReplyError ? "unknown" : "thrown");
const took = async (getdel: () => unknown) => {
  answering(getdel);
  return [await takeOnce("nl:test:once").catch(said), asked];
};

async function main(): Promise<void> {
  part("An answer in another shape");
  is("one reply more: not known, nothing more asked", await took(() => [{ result: "grant" }, { result: "extra" }]), ["unknown", ["GETDEL"]]);
  is("no reply", await took(() => []), ["unknown", ["GETDEL"]]);
  is("a reply with no result", await took(() => [{}]), ["unknown", ["GETDEL"]]);
  is("a result and an error at once", await took(() => [{ result: "grant", error: "no" }]), ["unknown", ["GETDEL"]]);
  is("not a list", await took(() => ({ result: "grant" })), ["unknown", ["GETDEL"]]);

  part("A failure in which the GETDEL may have run");
  for (const [label, answer] of FAILURES) is(label, await took(answer), ["thrown", ["GETDEL"]]);

  part("An emailed login link");
  const link = async (getdel: () => unknown) => {
    answering(getdel);
    return [await takeSignInLink("a".repeat(64)).catch(said), asked.filter((name) => name === "GET")];
  };
  is("one reply more: nobody is logged in, and the link is not read again", await link(() => [{ result: "a@take-once.example" }, { result: "extra" }]), ["unknown", []]);
  is("a reply with no result", await link(() => [{}]), ["unknown", []]);
  for (const [label, answer] of FAILURES) is(label, await link(answer), ["thrown", []]);
  is("control: the exact answer is the address", await link(() => [{ result: "a@take-once.example" }]), ["a@take-once.example", []]);
  is("control: GETDEL not served", await link(() => [{ error: "ERR unknown command 'GETDEL'" }]), ["grant", ["GET"]]);

  part("Controls");
  is("the exact answer is the value", await took(() => [{ result: "grant" }]), ["grant", ["GETDEL"]]);
  is("nothing there", await took(() => [{ result: null }]), [null, ["GETDEL"]]);
  is("GETDEL not served: GET, then DEL", await took(() => [{ error: "ERR unknown command 'GETDEL'" }]), ["grant", ["GETDEL", "GET", "DEL"]]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
