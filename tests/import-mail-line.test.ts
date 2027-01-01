/**
 * #6339: somebody an import took off its line of people to email is never forgotten. The real import, of past buyers
 * and of members, with each command from the moment the portion leaves the line until the email service is asked
 * refused once, or done with its answer lost: every one of them is emailed once, and counted as emailed. Synthetic:
 * Stripe and the sender are stand-ins for fetch.
 */
import { addProduct, claimHandle, ensureListId, ensureStatsId, setMailSettings, setProductLink, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { addRows, cancelImport, finishUpload, readJob, reserveMoved, runImport, startImport } from "@/lib/imports";
import { mailDay } from "@/lib/mail";
import { startRamp } from "@/lib/mail-health";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";

process.env.STRIPE_SECRET_KEY = "sk_test_line_only_a_stand_in";
process.env.RESEND_API_KEY = "re_test_move_only_a_stand_in";
type Batch = (string | number)[][];
const real = redis.pipeline.bind(redis);
const OWNER = "line-owner@example.com";
const PEOPLE = ["ann@example.com", "ben@example.com", "cal@example.com"];
let asked: string[] = [];
let refuse = 0;

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.hostname !== "api.resend.com") return new Response(JSON.stringify({ object: "list", data: [], has_more: false }));
  if (refuse > 0) {
    refuse -= 1;
    return new Response(JSON.stringify({ name: "rate_limit_exceeded" }), { status: 429 });
  }
  const body = [JSON.parse(String(init?.body))].flat() as { to: string | string[] }[];
  // A notice to the site's own inbox is not one of the import's.
  asked.push(...body.map((email) => [email.to].flat()[0]).filter((to) => PEOPLE.includes(to)));
  return new Response(JSON.stringify({ data: body.map((_, i) => ({ id: `email_${i}` })) }));
}) as typeof fetch;

/** A fresh store, with an import of the three people uploaded and ready to run. */
async function uploaded(kind: "purchases" | "members", tier?: "pro"): Promise<string> {
  redis.clear();
  asked = [];
  await claimHandle(OWNER, "lineshop", "Line Shop", "");
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setStripeAccount(OWNER, "acct_1TestLine000001", true);
  await setSubscription(OWNER, { customerId: "cus_LineOwner1", subscriptionId: "sub_LineOwner1", active: true, ...(tier ? { tier } : {}), period: paidPeriod() });
  await setMailSettings(OWNER, { fromName: "Line Shop", address: "12 Harbor Lane, Portland, ME 04101, USA" });
  const sold = await addProduct(OWNER, "The Thing", "", "12", kind === "members" ? { interval: "month", trialDays: 0, payments: 0 } : null);
  if (!sold.ok) throw new Error("setup: no product");
  await setProductLink(OWNER, sold.product.id, "https://example.com/thing");
  const store = (await storeForEmail(OWNER))!;
  // As after a large file: its emails go out in portions.
  await startRamp(store.sid, 1_000);
  const renews = new Date(Date.now() + 20 * 86_400_000).toISOString().slice(0, 10);
  const job = await startImport(store, OWNER, kind, { expected: PEOPLE.length, file: "people.csv", ...(kind === "members" ? { stopped: true } : { email: true }) });
  if (!job.ok) throw new Error(`setup: ${job.reason}`);
  await addRows(store, job.job.id, PEOPLE.map((email, i) => (kind === "members" ? [String(i + 2), email, "The Thing", renews, ""] : [String(i + 2), email, "The Thing", "Paid"])));
  await finishUpload(store, job.job.id);
  return job.job.id;
}

/** Runs it to its end. */
async function finish(id: string) {
  for (let i = 0; i < 8; i += 1) {
    const job = await runImport(id, Date.now() + 30_000);
    if (job?.state === "done") return job;
  }
  return null;
}

const takes = (id: string) => (batch: Batch) => batch[0][0] === "SREM" && batch[0][1] === `nl:import:${id}:mail`;

/** One run whose `nth` send, counted from the one that takes the portion off the line, fails; whether that came before the emails. */
async function failing(id: string, nth: number, landed: boolean): Promise<"before" | "after" | "never"> {
  let n = 0;
  let when: "before" | "after" | "never" = "never";
  const off = takes(id);
  redis.pipeline = (async (batch: Batch) => {
    if (n || off(batch)) n += 1;
    if (n !== nth || when !== "never") return real(batch);
    when = asked.length ? "after" : "before";
    if (landed) await real(batch);
    throw new Error("no answer");
  }) as typeof redis.pipeline;
  try {
    await runImport(id, Date.now() + 30_000);
  } finally {
    redis.pipeline = real;
  }
  return when;
}

async function main(): Promise<void> {
  const error = console.error;
  console.error = () => undefined;
  for (const [name, kind, tier] of [["Past buyers", "purchases", undefined], ["Past buyers, on a plan with monthly emails", "purchases", "pro"], ["Members", "members", undefined]] as const) {
    part(name);
    const job = await finish(await uploaded(kind, tier));
    is("nothing fails: each is emailed once", [job?.counts.mailed, job?.counts.unmailed, asked.slice().sort()], [3, 0, PEOPLE]);
    for (const landed of [false, true]) {
      const wrong: string[] = [];
      const twice: string[] = [];
      let tried = 0;
      let later = 0;
      for (let nth = 1; nth < 60; nth += 1) {
        const id = await uploaded(kind, tier);
        const when = await failing(id, nth, landed);
        if (when === "never") break;
        if (when === "after") {
          // They may have gone: nobody is put back to be emailed again.
          later += 1;
          await finish(id);
          if (new Set(asked).size !== asked.length) twice.push(`${nth}: ${asked.join(" ")}`);
          continue;
        }
        tried += 1;
        const ended = await finish(id);
        const ok = ended?.counts.mailed === 3 && ended.counts.unmailed === 0 && asked.slice().sort().join() === PEOPLE.join();
        if (!ok) wrong.push(`${nth}: ${ended?.state} mailed ${ended?.counts.mailed} unmailed ${ended?.counts.unmailed}, sent to ${asked.join(" ") || "nobody"}`);
      }
      is(`one command ${landed ? "done, its answer lost" : "refused"}: each is still emailed once`, wrong, []);
      is("and a failure after the email service was asked emails nobody twice", twice, []);
      is("(setup: more than five were tried before it, and some after)", [tried > 5, later > 0], [true, true]);
    }
    // The email service asks to wait, and putting the people back is refused once.
    const id = await uploaded(kind, tier);
    refuse = 1;
    let back = false;
    redis.pipeline = (async (batch: Batch) => {
      if (!back && batch[0][0] === "SADD" && batch[0][1] === `nl:import:${id}:mail` && batch.length === 2 && refuse === 0) {
        back = true;
        throw new Error("no answer");
      }
      return real(batch);
    }) as typeof redis.pipeline;
    await runImport(id, Date.now() + 30_000);
    redis.pipeline = real;
    const later = await finish(id);
    is("asked to wait, and putting them back refused once: emailed once, later", [back, later?.counts.mailed, asked.slice().sort()], [true, 3, PEOPLE]);
  }

  part("Canceled while a pass that outlived its lock works on it");
  // The second of the members' two: right after what it holds was saved smaller, that answer lost.
  for (const [kind, saved] of [["purchases", false], ["members", false], ["members", true]] as const) {
    const id = await uploaded(kind);
    let off = false;
    let canceled = false;
    redis.pipeline = (async (batch: Batch) => {
      const now = off && (!saved || (batch.length === 1 && batch[0][0] === "SET" && batch[0][1] === `nl:import:${id}`));
      if (now && saved) await real(batch);
      if (now) {
        canceled = true;
        redis.pipeline = real;
        await real([["DEL", `nl:import:${id}:lock`]]);
        await cancelImport((await storeForEmail(OWNER))!, id);
        throw new Error("no answer");
      }
      const answer = await real(batch);
      off ||= takes(id)(batch);
      return answer;
    }) as typeof redis.pipeline;
    await runImport(id, Date.now() + 30_000);
    redis.pipeline = real;
    await finish(id);
    is(`${kind}${saved ? ", its hold just saved" : ""}: it stays canceled, and nobody is emailed`, [canceled, (await readJob(id))?.state, asked], [true, "canceled", []]);
  }

  part("The company's day, and the portion");
  process.env.MARKETING_DAILY_CAP = "1000";
  const portionLeft = async (sid: string) => JSON.parse(String((await real([["GET", `nl:mail:ramp:${sid}`]]))[0])) as { size: number; left: number };
  for (const [kind, at] of [["purchases", (batch: Batch) => batch.some((command) => String(command[1]).startsWith("nl:imports:moved:"))], ["members", (batch: Batch) => batch.length === 1 && batch[0][0] === "SET" && /^nl:import:[0-9a-f]+$/.test(String(batch[0][1]))]] as const) {
    const id = await uploaded(kind);
    let off = false;
    redis.pipeline = (async (batch: Batch) => {
      off ||= takes(id)(batch);
      if (off && at(batch)) throw new Error("no answer");
      return real(batch);
    }) as typeof redis.pipeline;
    await runImport(id, Date.now() + 30_000);
    redis.pipeline = real;
    const { size, left } = await portionLeft((await storeForEmail(OWNER))!.sid);
    is(`${kind}: nobody is emailed, and the day and the portion are given back`, [asked, Number((await real([["GET", mailDay()()]]))[0]), size - left], [[], 0, 0]);
  }
  {
    // The month has no room: they are not emailed, and giving the portion back is refused once.
    const id = await uploaded("purchases");
    await reserveMoved((await storeForEmail(OWNER))!, 100_000);
    let off = false;
    let refused = false;
    redis.pipeline = (async (batch: Batch) => {
      off ||= takes(id)(batch);
      const month = batch.some((command) => String(command[1]).startsWith("nl:imports:moved:"));
      if (off && !refused && !month && batch[0][0] === "GET" && String(batch[0][1]).startsWith("nl:mail:ramp:")) {
        refused = true;
        throw new Error("no answer");
      }
      return real(batch);
    }) as typeof redis.pipeline;
    await runImport(id, Date.now() + 30_000);
    redis.pipeline = real;
    const ended = await finish(id);
    is("no room in the month, and a failure on the way: counted as not emailed once", [refused, ended?.counts.mailed, ended?.counts.unmailed, asked], [true, 0, 3, []]);
  }
  {
    // The service asks to wait, and the portion is given back, its answer lost: it is not given back a second time.
    const id = await uploaded("purchases");
    const sid = (await storeForEmail(OWNER))!.sid;
    await real([["SET", `nl:mail:ramp:${sid}`, JSON.stringify({ size: 100, left: 50, opens: 0 })]]);
    refuse = 1;
    let lost = false;
    redis.pipeline = (async (batch: Batch) => {
      const answer = await real(batch);
      if (!lost && refuse === 0 && batch[0][0] === "SET" && batch[0][1] === `nl:mail:ramp:${sid}`) {
        lost = true;
        throw new Error("no answer");
      }
      return answer;
    }) as typeof redis.pipeline;
    await runImport(id, Date.now() + 30_000);
    redis.pipeline = real;
    is("given back with its answer lost: once", [lost, (await portionLeft(sid)).left], [true, 50]);
    const ended = await finish(id);
    is("and each is emailed later", [ended?.counts.mailed, asked.slice().sort()], [3, PEOPLE]);
  }
  {
    // What the members' emails hold is saved smaller, its answer lost, and giving the portion back is refused too.
    const id = await uploaded("members");
    let off = false;
    let failed = 0;
    redis.pipeline = (async (batch: Batch) => {
      off ||= takes(id)(batch);
      const saves = batch.length === 1 && batch[0][0] === "SET" && batch[0][1] === `nl:import:${id}`;
      if (off && failed === 0 && saves) {
        failed = 1;
        await real(batch);
        throw new Error("no answer");
      }
      if (failed === 1 && batch[0][0] === "GET" && String(batch[0][1]).startsWith("nl:mail:ramp:")) {
        failed = 2;
        throw new Error("no answer");
      }
      return real(batch);
    }) as typeof redis.pipeline;
    await runImport(id, Date.now() + 30_000);
    redis.pipeline = real;
    const ended = await finish(id);
    is("two failures in a row: each member is still emailed once", [failed, ended?.counts.mailed, asked.slice().sort()], [2, 3, PEOPLE]);
  }
  {
    // One of them left the creator's list, so a place of the portion is given back after the email is sent: refused.
    const id = await uploaded("purchases");
    const store = (await storeForEmail(OWNER))!;
    await real([["HSET", `nl:store:leads:${store.listId}`, PEOPLE[2], JSON.stringify({ email: PEOPLE[2], at: "2026-01-01T00:00:00.000Z", unsub: true, unsubAt: "2026-02-01T00:00:00.000Z" })]]);
    let refused = false;
    redis.pipeline = (async (batch: Batch) => {
      if (asked.length && !refused && batch[0][0] === "GET" && String(batch[0][1]).startsWith("nl:mail:ramp:")) {
        refused = true;
        throw new Error("no answer");
      }
      return real(batch);
    }) as typeof redis.pipeline;
    await runImport(id, Date.now() + 30_000);
    redis.pipeline = real;
    const [line] = await real([["SCARD", `nl:import:${id}:mail`]]);
    await finish(id);
    is("a failure once the emails went: nobody is put back, nor emailed twice", [refused, line, asked.slice().sort()], [true, 0, PEOPLE.slice(0, 2)]);
  }
  console.error = error;
  done();
}

void main();
