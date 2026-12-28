/**
 * takeOnce through the real Redis client (lib/redis.ts, not the stand-in): the client refuses an answer in another shape
 * by throwing UnknownReplyError, which was taken as "GETDEL is not served", and the value then read and handed over by
 * GET and DEL (GPT-6.1 Terra on #6051). An answer nobody can read takes nothing, and nothing more is asked. A GETDEL
 * that Redis says it does not know still falls back, and so does one that got no answer at all. An emailed login link (lib/auth.ts spendLinkKey) has the same two
 * steps, and the same rule. Synthetic Redis answers over a stand-in for fetch.
 */
import { takeSignInLink } from "@/lib/auth";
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
const took = async (getdel: () => unknown) => {
  answering(getdel);
  return [await takeOnce("nl:test:once"), asked];
};

async function main(): Promise<void> {
  part("An answer in another shape");
  is("one reply more: nothing taken, nothing more asked", await took(() => [{ result: "grant" }, { result: "extra" }]), [null, ["GETDEL"]]);
  is("no reply", await took(() => []), [null, ["GETDEL"]]);
  is("a reply with no result", await took(() => [{}]), [null, ["GETDEL"]]);
  is("a result and an error at once", await took(() => [{ result: "grant", error: "no" }]), [null, ["GETDEL"]]);
  is("not a list", await took(() => ({ result: "grant" })), [null, ["GETDEL"]]);
  is("a body that is not JSON", await took(() => new Response("<html>")), [null, ["GETDEL"]]);
  is("an empty body", await took(() => new Response("")), [null, ["GETDEL"]]);
  is("a body cut short", await took(() => new Response('[{"result":"gra')), [null, ["GETDEL"]]);
  is("a body whose connection broke", await took(broken), [null, ["GETDEL"]]);

  part("An emailed login link");
  const link = async (getdel: () => unknown) => {
    answering(getdel);
    return [await takeSignInLink("a".repeat(64)), asked.filter((name) => name === "GET")];
  };
  is("one reply more: nobody is logged in, and the link is not read again", await link(() => [{ result: "a@take-once.example" }, { result: "extra" }]), [null, []]);
  is("a reply with no result", await link(() => [{}]), [null, []]);
  is("a body that is not JSON", await link(() => new Response("<html>")), [null, []]);
  is("a body whose connection broke", await link(broken), [null, []]);
  is("control: the exact answer is the address", await link(() => [{ result: "a@take-once.example" }]), ["a@take-once.example", []]);
  is("control: GETDEL not served", await link(() => [{ error: "ERR unknown command 'GETDEL'" }]), ["grant", ["GET"]]);

  part("Controls");
  is("the exact answer is the value", await took(() => [{ result: "grant" }]), ["grant", ["GETDEL"]]);
  is("nothing there", await took(() => [{ result: null }]), [null, ["GETDEL"]]);
  is("GETDEL not served: GET, then DEL", await took(() => [{ error: "ERR unknown command 'GETDEL'" }]), ["grant", ["GETDEL", "GET", "DEL"]]);
  is("no answer at all to GETDEL: GET, then DEL", await took(() => { throw new TypeError("fetch failed"); }), ["grant", ["GETDEL", "GET", "DEL"]]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
