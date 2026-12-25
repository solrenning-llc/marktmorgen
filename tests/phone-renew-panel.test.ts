/**
 * The studio's panel, opened in a browser whose subscription is under a key we no longer have (issue #4490): it
 * subscribes again and says so once. When that did not reach every store (503, or no answer), it asks once more, as
 * public/studio-sw.js does; the old address is gone by then, so nobody would ask again later. A store that was reached
 * still shows this device as on, and what is said is true when some stores were changed. Synthetic browser.
 */
import { PhoneAlertsPanel } from "@/components/phone-alerts-panel";
import { mount, texts } from "./client-hooks";
import { done, is, part } from "./check";

const KEY = Buffer.alloc(65, 4).toString("base64url");
const OLD = Buffer.alloc(65, 9);
const subscription = (name: string, key: Buffer) => ({
  endpoint: `https://fcm.googleapis.com/fcm/send/synthetic-${name}`,
  options: { applicationServerKey: new Uint8Array(key).buffer },
  unsubscribe: async () => true,
  toJSON: () => ({ endpoint: `https://fcm.googleapis.com/fcm/send/synthetic-${name}` }),
});
const query = { matches: false, addEventListener: () => {}, removeEventListener: () => {} };
Object.assign(globalThis, {
  window: Object.assign(globalThis, { matchMedia: () => query, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true, PushManager: class {} }),
  Notification: { permission: "granted" },
});
let held = subscription("old", OLD);
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: {
    userAgent: "Synthetic",
    maxTouchPoints: 0,
    serviceWorker: { register: async () => ({ pushManager: { getSubscription: async () => held, subscribe: async () => (held = subscription("new", Buffer.from(KEY, "base64url"))) } }) },
  },
});

const waits: number[] = [];
const timer = globalThis.setTimeout;
globalThis.setTimeout = ((run: () => void, ms?: number) => {
  if (ms && ms >= 1_000) waits.push(ms);
  return timer(run, ms && ms >= 1_000 ? 0 : ms);
}) as typeof setTimeout;

const DEVICE = { id: "pd_here", label: "This browser", events: ["report"], addedAt: 1, mine: true };
const VIEW = { publicKey: KEY, devices: [DEVICE], allowed: ["report"] };

/** The panel opened once, each renewal answered in turn (0: no answer at all). */
async function opened(answers: number[], found: string | null = DEVICE.id, passed = 0) {
  held = subscription("old", OLD);
  waits.length = 0;
  const asked: { action: string; old?: string }[] = [];
  globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
    const body = JSON.parse(init.body) as { action: string; old?: string };
    asked.push(body);
    if (body.action === "find") return new Response(JSON.stringify({ ok: true, id: found }), { status: 200 });
    const status = answers.shift();
    if (!status) throw new TypeError("fetch failed");
    return new Response(JSON.stringify({ ok: status === 200, passed }), { status });
  }) as typeof fetch;
  const panel = await mount(PhoneAlertsPanel as never, { view: VIEW } as never);
  for (let i = 0; i < 20; i += 1) {
    await new Promise((resolve) => timer(resolve, 1));
    await panel.settle();
  }
  const words = texts(panel.tree()).join(" ");
  panel.unmount();
  return { asked: asked.map((a) => a.action), old: asked.filter((a) => a.action === "renew").every((a) => String(a.old).endsWith("synthetic-old")), waits: [...waits], on: /Turn off/.test(words), said: /could not update all of your stores/.test(words), false: /Nothing was changed/.test(words) };
}

async function main(): Promise<void> {
  part("Reached everywhere");
  is("asked once, on, nothing said", await opened([200]), { asked: ["renew", "find"], old: true, waits: [], on: true, said: false, false: false });

  part("Not known to reach every store");
  is("503, then done: asked twice with the old address, nothing said", await opened([503, 200]), { asked: ["renew", "renew", "find"], old: true, waits: [5_000], on: true, said: false, false: false });
  is("no answer, then done: the same", await opened([0, 200]), { asked: ["renew", "renew", "find"], old: true, waits: [5_000], on: true, said: false, false: false });
  is("503 twice: this store was reached and reads as on, and the creator is told of the others", await opened([503, 503]), { asked: ["renew", "renew", "find"], old: true, waits: [5_000], on: true, said: true, false: false });
  is("503 twice, this store not reached: reads as off, and told", await opened([503, 503], null), { asked: ["renew", "renew", "find"], old: true, waits: [5_000], on: false, said: true, false: false });

  const left = await opened([200], DEVICE.id, 1);
  is("a store passed over still has the old address: this one reads as on, and the creator is told", [left.on, left.said, left.waits], [true, true, []]);

  part("Refused");
  is("the month's figure is spent: not asked again, and told", await opened([429], null), { asked: ["renew", "find"], old: true, waits: [], on: false, said: true, false: false });
  is("no store held the old one: nothing to say", await opened([400], null), { asked: ["renew", "find"], old: true, waits: [], on: false, said: false, false: false });
  done();
}

main().catch((error) => {
  console.log(error);
  process.exit(1);
});
