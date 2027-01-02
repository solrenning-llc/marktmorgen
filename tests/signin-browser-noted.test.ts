/**
 * The browser that a login came from (noteSignIn in lib/auth.ts): told about before it is noted, so that a write whose
 * answer is lost never takes the email away (#6317), and the list's end asked for once more when it is not confirmed
 * (#4228).
 *
 * Synthetic addresses; no email leaves.
 */
import { noteSignIn } from "@/lib/auth";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

process.env.NIMBUS_DATA_KEY = "tests-only-not-a-real-deployment-secret";
process.env.RESEND_API_KEY = "re_test_second_step_gate_only";
delete process.env.RESEND_CREATORS_API_KEY;
delete process.env.RESEND_READ_API_KEY;
const mails: { to: string }[] = [];
globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
  mails.push({ to: String([(JSON.parse(String(init?.body ?? "{}")) as { to?: string | string[] }).to].flat()[0]) });
  return new Response(JSON.stringify({ id: "email_1" }), { status: 200 });
}) as typeof fetch;

type Batch = (string | number)[][];
const LIA = "lia@example.com";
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

async function main(): Promise<void> {
  part("The browser a login came from: told about, and noted with an end");
  const [HOME, WORK] = ["a".repeat(64), "b".repeat(64)];
  const DAYS = 400 * 24 * 60 * 60;
  const login = (browser: string) => noteSignIn(LIA, browser, "link", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Firefox/130.0");
  const set = () => under("nl:auth:devices:");
  const kept = () => set().map((key) => [redis.run(["SCARD", key]), ttl(key) > DAYS - 60 && ttl(key) <= DAYS]);
  const noting = (batch: Batch) => batch[0][0] === "SADD";
  const lost = async (): Promise<unknown[]> => { throw new Error("synthetic: no answer"); };
  const answers: [string, (batch: Batch) => Promise<unknown[]>, boolean][] = [
    ["both written, the answer lost", async (batch) => { await send(batch); return lost(); }, true],
    ["cut short after the browser, the answer lost", async (batch) => { await send(batch.slice(0, 1)); return lost(); }, true],
    ["cut short after the browser, an unknown answer for its end", async (batch) => [...(await send(batch.slice(0, 1))), null], true],
    ["nothing written, no answer", lost, false],
  ];
  for (const [what, how, isNoted] of answers) {
    redis.clear();
    mails.length = 0;
    await changed(noting, how, () => login(HOME));
    is(`the first browser, ${what}: no email, and nothing is left without an end`, [mails.length, kept()], [0, isNoted ? [[1, true]] : []]);
    redis.clear();
    await login(HOME);
    // The time the set has left is short, so that only this login can give it its days.
    redis.run(["EXPIRE", set()[0], 5]);
    let told = -1;
    const { hits } = await changed(noting, (batch) => { told = mails.length; return how(batch); }, () => login(WORK));
    is(`a new one beside it, ${what}: told about once, before it is noted`, [hits, told, mails.map((mail) => mail.to), kept()], [1, 1, [LIA], [[isNoted ? 2 : 1, true]]]);
    await login(WORK);
    is(`its next login, ${what}: ${isNoted ? "known" : "told about again"}`, [mails.length, kept()], [isNoted ? 1 : 2, [[2, true]]]);
  }

  part("Its end is not confirmed the second time either");
  for (const [what, reply] of [["no answer", lost], ["an unknown answer", async () => [null]]] as [string, () => Promise<unknown[]>][]) {
    redis.clear();
    mails.length = 0;
    const said: string[] = [];
    const quiet = console.error;
    console.error = (line: unknown) => void said.push(String(line));
    redis.pipeline = (async (batch: Batch) => (noting(batch) ? answers[1][1](batch) : batch[0][0] === "EXPIRE" ? reply() : send(batch))) as typeof redis.pipeline;
    const cookie = await login(HOME);
    redis.pipeline = send as typeof redis.pipeline;
    console.error = quiet;
    is(`${what}: the login goes on, and the log says it with no address`, [cookie.startsWith("nl_device="), said], [true, ["noting a sign-in failed"]]);
    await login(HOME);
    is(`${what}: the next login from it gives it its end`, kept(), [[1, true]]);
  }

  part("The list runs out between its count and the write, and its end fails");
  redis.clear();
  mails.length = 0;
  await login(HOME);
  await changed(noting, async (batch) => { redis.run(["DEL", String(batch[0][1])]); return answers[1][1](batch); }, () => login(WORK));
  is("the new list has an end", [mails.length, kept()], [1, [[1, true]]]);

  part("Two logins at once, and a full list");
  redis.clear();
  mails.length = 0;
  await login(HOME);
  await Promise.all([login(WORK), login(WORK)]);
  is("from one new browser: told about, and noted once", [mails.length > 0, kept()], [true, [[2, true]]]);
  redis.run(["SADD", set()[0], ...Array.from({ length: 98 }, (_, i) => `synthetic-${i}`)]);
  mails.length = 0;
  await login("c".repeat(64));
  is("one more than the list holds is told about, not added", [mails.length, kept()], [1, [[100, true]]]);
  done();
}
main().catch((error) => { console.error(error); process.exit(1); });
