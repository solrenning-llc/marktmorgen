/**
 * Asking for a login link (sendSignInLink in lib/auth.ts, #4231): the link, the code and how long each lasts are all
 * confirmed as kept, or nothing is emailed, the page says to try again and the link and the code are asked to be removed;
 * when that is not confirmed either, they may stay and the log says so. Until then an email could carry a link that opens
 * nothing.
 *
 * Synthetic addresses; no email leaves.
 */
import { NextRequest } from "next/server";
import { POST as ask } from "@/app/api/auth/request/route";
import { sendSignInLink, takeSignInCode, takeSignInLink } from "@/lib/auth";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

process.env.NIMBUS_DATA_KEY = "tests-only-not-a-real-deployment-secret";
process.env.RESEND_API_KEY = "re_test_second_step_gate_only";
// The other mail keys change what is asked of the sender: this test has the first alone, whatever the environment has.
delete process.env.RESEND_CREATORS_API_KEY;
delete process.env.RESEND_READ_API_KEY;
/** The emails handed over, in the order they were; `asked` is the order they were asked for in. */
const mails: { to: string; text: string; asked: number }[] = [];
let asked = 0;
/** Holds the first email asked for until another one was handed over (10 seconds at the longest; the order is checked). */
let firstIsHeld = false;
globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body ?? "{}")) as { to?: string | string[]; text?: string };
  const mine = (asked += 1);
  if (firstIsHeld && mine === 1) for (let i = 0; i < 2000 && mails.length === 0; i += 1) await new Promise((over) => setTimeout(over, 5));
  mails.push({ to: String([body.to].flat()[0]), text: String(body.text), asked: mine });
  return new Response(JSON.stringify({ id: "email_1" }), { status: 200 });
}) as typeof fetch;

const ORIGIN = "https://marktmorgen.com";
type Batch = (string | number)[][];
const send = redis.pipeline.bind(redis);
/** Runs `work` while the batches `which` names are answered by `how`; says how many were. */
async function changed<T>(which: (batch: Batch) => boolean, how: (batch: Batch) => Promise<unknown[]>, work: () => Promise<T>): Promise<{ out: T; hits: number }> {
  let hits = 0;
  const quiet = console.error;
  console.error = () => {};
  redis.pipeline = (async (batch: Batch) => {
    if (!which(batch)) return send(batch);
    hits += 1;
    return how(batch);
  }) as typeof redis.pipeline;
  try {
    return { out: await work(), hits };
  } finally {
    redis.pipeline = send as typeof redis.pipeline;
    console.error = quiet;
  }
}
const under = (prefix: string) => redis.keys().filter((key) => key.startsWith(prefix));
const ttl = (key: string) => Number(redis.run(["TTL", key]));
const linkOf = (text: string) => /token=([0-9a-f]{64})/.exec(text)?.[1] ?? "";

async function main(): Promise<void> {
  redis.clear();

  part("A login link that is kept");
  const LIA = "lia@example.com";
  const good = await sendSignInLink(LIA, ORIGIN);
  is("sent once", [good.sent, mails.length, mails[0]?.to], [true, 1, LIA]);
  is("the link and the code each last 15 minutes", [...under("nl:auth:link:"), ...under("nl:auth:code:")].map((key) => ttl(key) > 0 && ttl(key) <= 900), Array(under("nl:auth:link:").length + under("nl:auth:code:").length).fill(true));
  is("and the link opens", await takeSignInLink(linkOf(mails[0].text)), LIA);

  part("One of its writes is not confirmed");
  const wholeRequest = (batch: Batch) => batch[0][0] === "SET" && String(batch[0][1]).startsWith("nl:auth:link:");
  const without = (slot: number) => async (batch: Batch) => {
    const replies = await send(batch.filter((_, i) => i !== slot));
    return [...replies.slice(0, slot), null, ...replies.slice(slot)];
  };
  const cases: [string, (batch: Batch) => Promise<unknown[]>][] = [
    ["the link", without(0)],
    ["the code", without(1)],
    ["part of the code", async (batch) => (await send(batch)).map((reply, i) => (i === 1 ? 6 : reply))],
    ["how long the code lasts", without(2)],
    ["which code the link spends", without(3)],
    ["which code is the newest", without(4)],
    ["a reply is missing", async (batch) => (await send(batch)).slice(0, 4)],
    ["the store did not answer", async (batch) => { await send(batch); throw new Error("synthetic: no answer"); }],
  ];
  for (const [what, how] of cases) {
    redis.clear();
    mails.length = 0;
    const { out, hits } = await changed(wholeRequest, how, () => sendSignInLink(LIA, ORIGIN));
    is(`${what}: nothing is emailed`, [hits, out.sent, mails.length], [1, false, 0]);
    is(`${what}: once the removal is confirmed, neither the link nor the code stays`, ["link", "code", "linkcode"].flatMap((kind) => under(`nl:auth:${kind}:`)).concat(redis.keys().filter((key) => ttl(key) < 0)), []);
  }

  part("A request that fails leaves the link before it working");
  for (const [what, how] of cases) {
    redis.clear();
    mails.length = 0;
    await sendSignInLink(LIA, ORIGIN);
    is(`${what}: refused, and the earlier link still opens`, [(await changed(wholeRequest, how, () => sendSignInLink(LIA, ORIGIN))).out.sent, await takeSignInLink(linkOf(mails[0]?.text ?? ""))], [false, LIA]);
  }

  part("What the log says of its removal, confirmed or not");
  for (const [reply, words] of [[null, "a login link was not sent: keeping it was not confirmed, nor was removing it"], [4, "a login link was not sent: keeping it was not confirmed, nor was removing it"], [3, "a login link was not sent: keeping it was not confirmed"]] as [unknown, string][]) {
    redis.clear();
    mails.length = 0;
    const said: string[] = [];
    const quiet = console.error;
    console.error = (line: unknown) => void said.push(String(line));
    redis.pipeline = (async (batch: Batch) => (wholeRequest(batch) ? without(2)(batch) : batch[0][0] === "DEL" ? (await send(batch), [reply]) : send(batch))) as typeof redis.pipeline;
    const { sent } = await sendSignInLink(LIA, ORIGIN);
    redis.pipeline = send as typeof redis.pipeline;
    console.error = quiet;
    is(`answered ${reply}: said in the log, with no address`, [sent, mails.length, said], [false, 0, [words]]);
  }

  for (const [order, held, handed] of [["as they go", false, [1, 2]], ["the first one held until the second went", true, [2, 1]]] as [string, boolean, number[]][]) {
    part(`Two requests at once, their emails ${order}`);
    redis.clear();
    mails.length = 0;
    asked = 0;
    firstIsHeld = held;
    const pair = await Promise.all([sendSignInLink(LIA, ORIGIN), sendSignInLink(LIA, ORIGIN)]);
    firstIsHeld = false;
    is("the emails are handed over in that order", mails.map((mail) => mail.asked), handed);
    // An email does not say whose request it answers, so each request is tried with both codes.
    const codes = mails.map((mail) => /\b\d{6}\b/.exec(mail.text)?.[0] ?? "");
    const opened: boolean[] = [];
    for (const one of pair) {
      let open = false;
      for (const code of codes) {
        const taken: Awaited<ReturnType<typeof takeSignInCode>> | null = open ? null : await takeSignInCode(one.request, code);
        open ||= typeof taken === "object" && taken !== null && "owner" in taken;
      }
      opened.push(open);
    }
    is("both are sent, and only one code opens", [pair.map((one) => one.sent), codes.length, opened.filter(Boolean).length], [[true, true], 2, 1]);
  }

  part("What the page is told");
  redis.clear();
  mails.length = 0;
  const request = () => ask(new NextRequest(`${ORIGIN}/api/auth/request`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.7" }, body: JSON.stringify({ email: LIA }) }));
  const refused = (await changed(wholeRequest, without(2), request)).out;
  is("to try again", [refused.status, await refused.json(), mails.length], [503, { ok: false, error: "server_error" }, 0]);
  const again = await request();
  is("and trying again sends one that opens", [again.status, mails.length, await takeSignInLink(linkOf(mails[0]?.text ?? ""))], [200, 1, LIA]);

  part("With no deployment secret, the email carries the link alone");
  // Either of the two is one (lib/secret-box.ts), and the test takes the environment it is run in.
  const secrets = ["NIMBUS_DATA_KEY", "STRIPE_SECRET_KEY"].map((name) => [name, process.env[name]] as const);
  for (const [name] of secrets) delete process.env[name];
  redis.clear();
  mails.length = 0;
  const alone = await sendSignInLink(LIA, ORIGIN);
  is("sent, with no code", [alone.sent, mails.length, /\b\d{6}\b/.test(mails[0]?.text ?? ""), under("nl:auth:code:")], [true, 1, false, []]);
  is("not confirmed: not sent", [(await changed(wholeRequest, without(1), () => sendSignInLink(LIA, ORIGIN))).out.sent, mails.length], [false, 1]);
  is("nor on a count that one key cannot give", [(await changed(wholeRequest, async (batch) => [(await send(batch))[0], 2], () => sendSignInLink(LIA, ORIGIN))).out.sent, mails.length], [false, 1]);
  for (const [name, value] of secrets) if (value !== undefined) process.env[name] = value;
  done();
}
main().catch((error) => { console.error(error); process.exit(1); });
