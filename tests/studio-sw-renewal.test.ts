/**
 * Issue #4490, in the browser: the /studio service worker (public/studio-sw.js), run as it is, when the browser
 * replaces its push subscription. The renewal goes to the studio once; an answer of 503, or none at all, is asked once
 * more five seconds later; any other answer is final. No network: fetch, the push manager and the clock are stand-ins.
 */
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { done, is, part } from "./check";

const OLD = "https://push.example.test/old";
type Sent = { url: string; body: unknown };

async function replaced(answers: (number | "dropped")[]): Promise<{ sent: Sent[]; waits: number[] }> {
  const sent: Sent[] = [];
  const waits: number[] = [];
  const heard: Record<string, (event: unknown) => void> = {};
  const self = {
    addEventListener: (name: string, run: (event: unknown) => void) => { heard[name] = run; },
    registration: { pushManager: { subscribe: async () => ({ toJSON: () => ({ endpoint: "https://push.example.test/new" }) }) } },
    clients: {},
    location: { origin: "https://marktmorgen.com" },
  };
  runInNewContext(readFileSync("public/studio-sw.js", "utf8"), {
    self,
    URL,
    console,
    setTimeout: (run: () => void, ms: number) => { waits.push(ms); queueMicrotask(run); },
    fetch: async (url: string, init: { body: string }) => {
      sent.push({ url, body: JSON.parse(init.body) });
      const answer = answers[sent.length - 1];
      if (answer === "dropped" || answer === undefined) throw new TypeError("no connection");
      return { status: answer };
    },
  });
  let work: Promise<unknown> = Promise.resolve();
  heard.pushsubscriptionchange({
    oldSubscription: { endpoint: OLD, options: { applicationServerKey: new Uint8Array([4]) } },
    waitUntil: (promise: Promise<unknown>) => { work = promise; },
  });
  await work;
  return { sent, waits };
}

async function main(): Promise<void> {
  part("The renewal the browser sends");
  const ok = await replaced([200]);
  is("sent once, with the old address and the new subscription", ok, {
    sent: [{ url: "/api/store/phone", body: { action: "renew", old: OLD, subscription: { endpoint: "https://push.example.test/new" } } }],
    waits: [],
  });
  const count = async (answers: (number | "dropped")[]) => {
    const { sent, waits } = await replaced(answers);
    return [sent.length, waits];
  };
  is("503: asked once more, five seconds later", await count([503, 200]), [2, [5000]]);
  is("no answer: asked once more, five seconds later", await count(["dropped", 200]), [2, [5000]]);
  is("503 twice: never a third time", await count([503, 503, 200]), [2, [5000]]);
  is("nothing held it, or no room: final", [await count([400]), await count([429])], [[1, []], [1, []]]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
