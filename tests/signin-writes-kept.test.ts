/**
 * What a login writes is confirmed, or it is taken back (lib/auth.ts):
 *
 *   - Asking for a login link (sendSignInLink, #4231): the link, the code and
 *     how long each lasts are all kept, or nothing is emailed, nothing of the
 *     request stays and the page says to try again. Until then an email could
 *     carry a link that opens nothing, and a code nobody used could stay with
 *     no expiry.
 *   - Remembering a browser (noteSignIn, #4228): it is kept with its days, or
 *     it is forgotten, never kept for good.
 *
 * Synthetic addresses; no email leaves.
 */
import { NextRequest } from "next/server";
import { POST as ask } from "@/app/api/auth/request/route";
import { moveDevices, noteSignIn, sendSignInLink, takeSignInCode, takeSignInLink } from "@/lib/auth";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

process.env.NIMBUS_DATA_KEY ??= "tests-only-not-a-real-deployment-secret";
process.env.RESEND_API_KEY = "re_test_second_step_gate_only";
const mails: { to: string; text: string }[] = [];
globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body ?? "{}")) as { to?: string | string[]; text?: string };
  mails.push({ to: String([body.to].flat()[0]), text: String(body.text) });
  return new Response(JSON.stringify({ id: "email_1" }), { status: 200 });
}) as typeof fetch;

const ORIGIN = "https://marktmorgen.com";
const DEVICE_TTL_SECONDS = 400 * 86_400;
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
  const markMoved = (batch: Batch) => batch.length === 1 && ["SET", "DEL"].includes(String(batch[0][0])) && String(batch[0][1]).startsWith("nl:auth:lastcode:");
  const cases: [string, (batch: Batch) => Promise<unknown[]>][] = [
    ["the link", without(0)],
    ["the code", without(1)],
    ["part of the code", async (batch) => (await send(batch)).map((reply, i) => (i === 1 ? 6 : reply))],
    ["how long the code lasts", without(2)],
    ["which code the link spends", without(3)],
    ["a reply is missing", async (batch) => (await send(batch)).slice(0, 3)],
    ["the store did not answer", async (batch) => { await send(batch); throw new Error("synthetic: no answer"); }],
  ];
  for (const [what, how] of cases) {
    redis.clear();
    mails.length = 0;
    const { out, hits } = await changed(wholeRequest, how, () => sendSignInLink(LIA, ORIGIN));
    is(`${what}: nothing is emailed`, [hits, out.sent, mails.length], [1, false, 0]);
    is(`${what}: nothing of the request stays`, ["link", "code", "linkcode"].flatMap((kind) => under(`nl:auth:${kind}:`)).concat(redis.keys().filter((key) => ttl(key) < 0)), []);
  }

  part("Which code is the newest is not confirmed");
  for (const [what, how] of [["no reply", without(0)], ["the store did not answer", async () => { throw new Error("synthetic: no answer"); }]] as [string, (batch: Batch) => Promise<unknown[]>][]) {
    redis.clear();
    mails.length = 0;
    const { out, hits } = await changed(markMoved, how, () => sendSignInLink(LIA, ORIGIN));
    is(`${what}: nothing is emailed, and nothing of the request stays`, [hits, out.sent, mails.length, ["link", "code", "linkcode"].flatMap((kind) => under(`nl:auth:${kind}:`))], [1, false, 0, []]);
  }

  part("A request that fails leaves the code before it working");
  for (const [what, how] of cases) {
    redis.clear();
    mails.length = 0;
    const first = await sendSignInLink(LIA, ORIGIN);
    const code = /\b\d{6}\b/.exec(mails[0]?.text ?? "")?.[0] ?? "";
    is(`${what}: refused`, (await changed(wholeRequest, how, () => sendSignInLink(LIA, ORIGIN))).out.sent, false);
    is(`${what}: the earlier code still opens`, await takeSignInCode(first.request, code), { owner: LIA });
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
  const secret = process.env.NIMBUS_DATA_KEY;
  delete process.env.NIMBUS_DATA_KEY;
  redis.clear();
  mails.length = 0;
  const alone = await sendSignInLink(LIA, ORIGIN);
  is("sent, with no code", [alone.sent, mails.length, /\b\d{6}\b/.test(mails[0]?.text ?? ""), under("nl:auth:code:")], [true, 1, false, []]);
  is("not confirmed: not sent", [(await changed(markMoved, without(0), () => sendSignInLink(LIA, ORIGIN))).out.sent, mails.length], [false, 1]);
  process.env.NIMBUS_DATA_KEY = secret;

  part("A browser is remembered with its days");
  redis.clear();
  mails.length = 0;
  const askedAgain = (batch: Batch) => batch.length === 1 && batch[0][0] === "EXPIRE" && String(batch[0][1]).startsWith("nl:auth:devices:");
  const noted = await changed(askedAgain, send, () => noteSignIn(LIA, "a".repeat(64), "link", "Firefox"));
  is("and not asked for a second time", noted.hits, 0);
  const [devices] = under("nl:auth:devices:");
  is("kept for its days", [redis.run(["SCARD", devices]), ttl(devices) === DEVICE_TTL_SECONDS], [1, true]);

  part("Its expiry is not confirmed");
  const noting = (batch: Batch) => batch[0][0] === "SADD";
  redis.clear();
  const once = await changed(noting, async (batch) => [...(await send(batch.slice(0, 1))), 0], () => noteSignIn(LIA, "a".repeat(64), "link", "Firefox"));
  is("asked for once more, and kept with its days", [once.hits, redis.run(["SCARD", devices]), ttl(devices) === DEVICE_TTL_SECONDS], [1, 1, true]);
  redis.clear();
  const never = (batch: Batch) => batch.some((command) => command[0] === "EXPIRE");
  const twice = await changed(never, async (batch) => (noting(batch) ? [...(await send(batch.slice(0, 1))), 0] : [0]), () => noteSignIn(LIA, "a".repeat(64), "link", "Firefox"));
  is("not confirmed twice: forgotten, and the login goes on with its cookie", [twice.hits, under("nl:auth:devices:"), twice.out.includes("a".repeat(64))], [2, [], true]);

  part("A second browser, when the store does not answer");
  redis.clear();
  mails.length = 0;
  await noteSignIn(LIA, "a".repeat(64), "link", "Firefox");
  await changed(never, async (batch) => { if (noting(batch)) await send(batch.slice(0, 1)); throw new Error("synthetic: no answer"); }, () => noteSignIn(LIA, "b".repeat(64), "link", "Safari"));
  is("the first is still remembered with its days, the second is not", [redis.run(["SCARD", devices]), ttl(devices) > 0], [1, true]);
  is("and the owner is told of the new one", [mails.length, mails[0]?.to, mails[0]?.text.includes("from a browser that had not been used with it before")], [1, LIA, true]);

  part("Their days are asked for once when they are confirmed");
  redis.clear();
  await noteSignIn(LIA, "a".repeat(64), "link", "Firefox");
  is("on a move", (await changed(askedAgain, send, () => moveDevices(LIA, "lia.new@example.com"))).hits, 0);

  part("An account that moves to a new address keeps the browsers it knows");
  redis.clear();
  const NEW = "lia.new@example.com";
  await noteSignIn(LIA, "a".repeat(64), "link", "Firefox");
  const reads = (batch: Batch) => batch[0][0] === "SMEMBERS";
  for (const reply of [null, "none", [1]]) {
    for (const [what, at] of [["which they are", 0], ["which the new address has", 1]] as const) {
      const { hits } = await changed(reads, async (batch) => (await send(batch)).map((one, i) => (i === at ? reply : one)), () => moveDevices(LIA, NEW));
      is(`${JSON.stringify(reply)} for ${what}: they stay`, [hits, under("nl:auth:devices:"), redis.run(["SCARD", devices])], [1, [devices], 1]);
    }
  }
  const adding = (batch: Batch) => batch[0][0] === "SADD";
  const daysOnly = (batch: Batch) => adding(batch) || (batch.length === 1 && batch[0][0] === "EXPIRE");
  const lostDays = async (batch: Batch) => { const answer = await send(batch.filter((c) => c[0] !== "EXPIRE")); return batch.map((c) => (c[0] === "EXPIRE" ? 0 : answer[0])); };
  for (const [what, which, how, hits] of [
    ["added, with no answer", adding, async (batch: Batch) => { await send(batch); throw new Error("synthetic: no answer"); }, 1],
    ["not added", adding, async () => [null, null], 1],
    ["added, their days not kept twice", daysOnly, lostDays, 2],
  ] as const) {
    is(what, (await changed(which, how, () => moveDevices(LIA, NEW))).hits, hits);
    is("the old address keeps them with their days, and nothing without days is left", [under("nl:auth:devices:"), ttl(devices) > 0], [[devices], true]);
  }
  await noteSignIn(NEW, "b".repeat(64), "link", "Safari");
  const own = under("nl:auth:devices:").filter((key) => key !== devices);
  await changed(daysOnly, lostDays, () => moveDevices(LIA, NEW));
  is("a move that fails leaves the browsers the new address knew before", [own.length, redis.run(["SCARD", own[0]]), ttl(own[0]) > 0, redis.run(["SCARD", devices])], [1, 1, true, 1]);
  await noteSignIn(NEW, "a".repeat(64), "link", "Firefox");
  await changed(daysOnly, lostDays, () => moveDevices(LIA, NEW));
  is("nor does it take one that both addresses knew", [redis.run(["SCARD", own[0]]), redis.run(["SCARD", devices])], [2, 1]);
  redis.run(["DEL", ...own]);
  await changed(adding, lostDays, () => moveDevices(LIA, NEW));
  const [moved] = under("nl:auth:devices:");
  is("read whole, they move with their days", [under("nl:auth:devices:").length, moved !== devices, redis.run(["SCARD", moved]), ttl(moved) === DEVICE_TTL_SECONDS], [1, true, 1, true]);
  await moveDevices("nobody@example.com", NEW);
  is("none to move changes nothing", redis.run(["SCARD", moved]), 1);
  done();
}
main().catch((error) => { console.error(error); process.exit(1); });
