/**
 * The browser that a login came from (noteSignIn in lib/auth.ts): a write whose answer is lost never takes the email
 * away (#6317), and the write is asked for once more when it is not confirmed with its end (#4228).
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
  /** Only the first write is answered by `how`, or every one. */
  const once = (how: (batch: Batch) => Promise<unknown[]>, all: boolean) => { let n = 0; return (batch: Batch) => ((n += 1) === 1 || all ? how(batch) : send(batch)); };
  for (const all of [false, true]) {
    for (const [what, how, isNoted] of answers) {
      const when = `${what}, ${all ? "twice" : "once"}`;
      const ended = !all || what.startsWith("both");
      redis.clear();
      mails.length = 0;
      await changed(noting, once(how, all), () => login(HOME));
      is(`the first browser, ${when}: no email`, [mails.length, kept()], [0, !all || isNoted ? [[1, ended]] : []]);
      redis.clear();
      await login(HOME);
      // The time the set has left is short, so that only this login can give it its days.
      redis.run(["EXPIRE", set()[0], 5]);
      const { hits } = await changed(noting, once(how, all), () => login(WORK));
      is(`a new one beside it, ${when}: told about once`, [hits, mails.map((mail) => mail.to), kept()], [2, [LIA], [[!all || isNoted ? 2 : 1, ended]]]);
      await login(WORK);
      is(`its next login, ${when}: ${!all || isNoted ? "known" : "told about again"}`, [mails.length, kept()], [!all || isNoted ? 1 : 2, [[2, true]]]);
    }
  }

  part("A list that takes no more, its end confirmed each time");
  redis.clear();
  mails.length = 0;
  await login(HOME);
  const refused: string[] = [];
  const loud = console.error;
  for (const _ of [1, 2]) {
    await changed(noting, async (batch) => [null, (await send(batch.slice(1)))[0]], async () => {
      console.error = (line: unknown) => void refused.push(String(line));
      await login(WORK);
    });
  }
  console.error = loud;
  is("each login is told about, and the log says each time that it was not noted", [mails.length, refused], [2, ["noting a sign-in failed", "noting a sign-in failed"]]);

  part("Its end is not confirmed the second time either");
  for (const [what, reply] of [["no answer", lost], ["an unknown answer", async () => [1, null]]] as [string, () => Promise<unknown[]>][]) {
    redis.clear();
    mails.length = 0;
    const said: string[] = [];
    const quiet = console.error;
    console.error = (line: unknown) => void said.push(String(line));
    redis.pipeline = (async (batch: Batch) => (noting(batch) ? (await send(batch.slice(0, 1)), reply()) : send(batch))) as typeof redis.pipeline;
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
  await changed(noting, once(async (batch) => { redis.run(["DEL", String(batch[0][1])]); return answers[1][1](batch); }, false), () => login(WORK));
  is("the new list has an end", [mails.length, kept()], [1, [[1, true]]]);

  part("Two logins at once, and a full list");
  redis.clear();
  mails.length = 0;
  await login(HOME);
  await Promise.all([login(WORK), login(WORK)]);
  is("from one new browser: told about, and noted once", [mails.length > 0, kept()], [true, [[2, true]]]);
  redis.run(["SADD", set()[0], ...Array.from({ length: 98 }, (_, i) => `synthetic-${i}`)]);
  mails.length = 0;
  const lines: unknown[] = [];
  const said = console.error;
  const { hits } = await changed(noting, send, async () => {
    console.error = (line: unknown) => void lines.push(line);
    await login("c".repeat(64));
  });
  console.error = said;
  is("one more than the list holds is told about, not added, and the log says nothing", [mails.length, kept(), hits, lines], [1, [[100, true]], 0, []]);
  redis.clear();
  is("a write that is confirmed is made once", (await changed(noting, send, () => login(HOME))).hits, 1);
  done();
}
main().catch((error) => { console.error(error); process.exit(1); });
