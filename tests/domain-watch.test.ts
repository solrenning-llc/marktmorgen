/**
 * A store's own domain keeps its proof looked for (#4110). It was looked for once: a domain that ran out and was bought
 * by somebody else stayed the store's, and links with one-time tokens went on being made on it. Now the record is
 * looked for every day: the day it is gone no link is made on the domain and the creator is told; once the day they
 * were given is over, the domain serves nothing. Found again, it is as before. A DNS that could not say changes nothing.
 * Synthetic only: the DNS, Vercel and the email service are stand-ins; nothing real is asked.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import dns from "node:dns/promises";
import { NextRequest } from "next/server";
import { DOMAIN_GRACE_DAYS, DOMAIN_GRACE_UNTOLD_DAYS, DOMAIN_STOP_TOLD_DAYS, watchDomain, watchDomains } from "@/lib/domain-watch";
import { domainKey, domainStatus, handleForDomain, proofRecord } from "@/lib/domains";
import { proveDomain, unprove } from "@/lib/domain-proof";
import { domainCheck } from "@/lib/checkup-rules";
import { linkOrigin } from "@/lib/request-origin";
import { SITE_URL } from "@/lib/site-url";
import { claimHandle, ensureStatsId, ensureStoreId, noteDomain, setDomain, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { POST as domainRoute } from "@/app/api/store/domain/route";
import { GET as dailyJob } from "@/app/api/cron/takedowns/route";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { installSesMailFixture } from "./ses-mail-fixture";
import { done, is, part } from "./check";

process.env.VERCEL_API_TOKEN = "test-token";
process.env.VERCEL_PROJECT_ID = "prj_test4110";
process.env.NIMBUS_DATA_KEY ??= "tests-only-not-a-real-deployment-secret";
const DAY = 86_400_000;
// Early in a UTC day, so "the end of the last day" is hours after seven days to the minute.
const NOW = Math.floor(Date.now() / DAY) * DAY + 9 * 3_600_000;
/** The first moment after the last day a creator told at `at` was given. */
const over = (at: number) => (Math.floor((at + DOMAIN_GRACE_DAYS * DAY) / DAY) + 1) * DAY;
const LIVE = "2026-11-01T10:00:00.000Z";

/** The DNS: the names whose record is there, and what it says of the others. */
const records = new Map<string, string>();
let missing = "ENODATA";
(dns as { resolveTxt: (host: string) => Promise<string[][]> }).resolveTxt = async (host: string) => {
  const value = records.get(host);
  if (value) return [["v=spf1 -all"], [value.slice(0, 20), value.slice(20)]];
  throw Object.assign(new Error("dns"), { code: missing });
};

const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { "Content-Type": "application/json" } });
let vercelDown = false;
const mail = installSesMailFixture({
  fallback: (input) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.hostname !== "api.vercel.com") throw new Error(`no network in this test: ${url.hostname}`);
    if (vercelDown) return new Response("{}", { status: 500 });
    return url.pathname.includes("/config") ? json({ misconfigured: false }) : json({ verified: true, apexName: "harbor.example" });
  },
});
const mails = mail.sent;

/** The stand-in does not run proveDomain's own swap, which has no name: it is played here, as in domain-proof-wins. */
const pipeline = redis.pipeline.bind(redis);
redis.pipeline = (async (commands: (string | number)[][]) => {
  if (commands.length === 1 && commands[0][0] === "EVAL" && String(commands[0][1]).startsWith('if redis.call("GET", KEYS[1]) ~= ARGV[1]')) {
    const [, , , key, expected, next] = commands[0].map(String);
    if (redis.run(["GET", key]) !== expected) return [0];
    redis.run(["SET", key, next]);
    return [1];
  }
  return pipeline(commands);
}) as typeof redis.pipeline;

const read = async (owner: string) => (await storeForEmail(owner))!;
const held = (name: string) => redis.run(["GET", domainKey(name)]);
const at = (host: string) => new NextRequest(`https://${host}/api/orders`, { method: "POST", headers: { host } });
const proofs = (s: Store) => [s.domain?.liveAt, s.domain?.proofGoneAt, s.domain?.proofToldAt];
const iso = (ms: number) => new Date(ms).toISOString();

const id = (owner: string) => owner.replace(/\W/g, "").padEnd(14, "0");
const onStudio = (owner: string, active: boolean) =>
  setSubscription(owner, { customerId: `cus_${id(owner)}`, subscriptionId: `sub_${id(owner)}`, active, tier: "scale", period: paidPeriod() });

/** A store with its domain proved, seen live, and its record in the DNS. */
async function shop(handle: string): Promise<{ owner: string; name: string; host: string }> {
  const owner = `${handle}@example.com`;
  const name = `shop.${handle}.example`;
  await claimHandle(owner, handle, handle, "");
  await ensureStatsId(owner);
  await ensureStoreId(owner);
  await onStudio(owner, true);
  await setDomain(owner, { name, addedAt: LIVE, liveAt: LIVE });
  redis.run(["SET", domainKey(name), handle]);
  const proof = proofRecord(await read(owner), name);
  records.set(proof.host, proof.value);
  return { owner, name, host: proof.host };
}

async function main(): Promise<void> {
  redis.clear();
  mail.configure();
  console.error = () => {};
  const { owner, name, host } = await shop("harbor");
  const value = records.get(host)!;
  const look = async (now: number) => watchDomain(await read(owner), now);

  part("The record is there: nothing changes, nobody is written to");
  is("found", await look(NOW), "found");
  is("the domain is as it was, and links are made on it", [proofs(await read(owner)), linkOrigin(at(name), await read(owner)), mails.length], [[LIVE, undefined, undefined], `https://${name}`, 0]);

  part("A DNS that could not say is not a record that is gone");
  records.delete(host);
  for (const code of ["ESERVFAIL", "ETIMEOUT", "EREFUSED"]) {
    missing = code;
    is(code, [await look(NOW), proofs(await read(owner))], ["unread", [LIVE, undefined, undefined]]);
  }

  part("Was RED: the record is gone, so no link with a token is made on the domain any more");
  missing = "ENOTFOUND";
  is("gone", await look(NOW), "gone");
  is("the store says so, and the creator was told", proofs(await read(owner)), ["", iso(NOW), iso(NOW)]);
  is("a request that names the domain gets this site's address in its links", linkOrigin(at(name), await read(owner)), SITE_URL);
  is("the store still opens there meanwhile", [held(name), await handleForDomain(name)], ["harbor", "harbor"]);
  const until = new Date(NOW + DOMAIN_GRACE_DAYS * DAY).toLocaleDateString("en-US", { timeZone: "UTC", month: "long", day: "numeric", year: "numeric" });
  is("one email, to the creator, with the day and what to do", [mails.length, mails[0]?.to[0], mails[0]?.subject, mails[0]?.text.includes(`Add it by ${until} (UTC)`), mails[0]?.text.includes("press “Check again”"), mails[0]?.text.includes("Log out of all devices")], [1, owner, `Add the TXT record for ${name}`, true, true, false]);
  const gone = await read(owner);
  const status = await domainStatus(name, gone);
  is("the studio shows the record to add", [status?.live, status?.proofGone, status?.records.some((r) => r.type === "TXT" && r.value === value)], [false, true, true]);
  is("and the checkup names it, without saying the store does not open", domainCheck(name, status)?.found, `The TXT record that proves ${name} is yours is missing.`);

  part("The days in between: told once, still opening");
  is("the next day, seven days on, and the last moment of the day the email named", [await look(NOW + DAY), await look(NOW + DOMAIN_GRACE_DAYS * DAY), await look(over(NOW) - 1)], ["waiting", "waiting", "waiting"]);
  is("nothing moved", [proofs(await read(owner)), held(name), mails.length], [["", iso(NOW), iso(NOW)], "harbor", 1]);

  part("The record comes back in time");
  records.set(host, value);
  vercelDown = true;
  is("with Vercel silent it is not settled, so the next look asks again", [await look(NOW + 2 * DAY), proofs(await read(owner))[1] !== undefined], ["unread", true]);
  vercelDown = false;
  is("back", await look(NOW + 2 * DAY), "back");
  is("as before", [proofs(await read(owner)), linkOrigin(at(name), await read(owner))], [[iso(NOW + 2 * DAY), undefined, undefined], `https://${name}`]);

  part("Was RED: it does not come back, so the domain serves nothing");
  records.delete(host);
  await look(NOW);
  is("stopped once that day is over", await look(over(NOW)), "stopped");
  is("the key is a claim not proved, and it lapses", [held(name), Number(redis.run(["TTL", domainKey(name)])) > 0], ["?harbor", true]);
  is("the store says it is not live", proofs(await read(owner)), ["", undefined, undefined]);
  is("and the creator is told that too", [mails.length, mails[2]?.subject], [3, `Your store no longer opens at ${name}`]);
  is("looked at again: nothing more", [await look(NOW + 9 * DAY), mails.length], ["none", 3]);
  records.set(host, value);
  is("the record added later proves it again", [await proveDomain(await read(owner), name), held(name), redis.run(["TTL", domainKey(name)])], ["proved", "harbor", -1]);

  part("An email that could not go does not start the days; the domain is let go all the same in the end");
  await setDomain(owner, { name, addedAt: LIVE, liveAt: LIVE });
  records.delete(host);
  mail.setSesOutcome("refused");
  is("gone, not told", [await look(NOW), proofs(await read(owner))], ["gone", ["", iso(NOW), undefined]]);
  is("still not told on day 8: waiting", [await look(NOW + 8 * DAY), held(name)], ["waiting", "harbor"]);
  mail.setSesOutcome("ok");
  is("told on day 9: the days count from there", [await look(NOW + 9 * DAY), proofs(await read(owner))], ["waiting", ["", iso(NOW), iso(NOW + 9 * DAY)]]);
  is("day 16 is the last of them, day 17 is not", [await look(NOW + 16 * DAY), await look(NOW + 17 * DAY)], ["waiting", "stopped"]);
  redis.run(["SET", domainKey(name), "harbor"]);
  await setDomain(owner, { name, addedAt: LIVE, liveAt: LIVE });
  mail.setSesOutcome("refused");
  await look(NOW);
  is("never told: let go after the longer time", [await look(NOW + (DOMAIN_GRACE_UNTOLD_DAYS - 1) * DAY), await look(NOW + DOMAIN_GRACE_UNTOLD_DAYS * DAY)], ["waiting", "stopped"]);

  part("That it stopped is told until the email goes");
  let sent = mails.length;
  is("the next day, refused again: still owed", [await look(NOW + 31 * DAY), mails.length - sent, proofs(await read(owner))], ["none", 0, ["", iso(NOW), undefined]]);
  mail.setSesOutcome("ok");
  redis.run(["DEL", domainKey(name)]);
  is("the day after, the claim lapsed: told, and settled", [await look(NOW + 34 * DAY), mails.length - sent, mails.at(-1)?.subject, proofs(await read(owner))], ["none", 1, `Your store no longer opens at ${name}`, ["", undefined, undefined]]);
  is("once", [await look(NOW + 35 * DAY), mails.length - sent], ["none", 1]);
  const kept = redis.pipeline;
  const again = async () => {
    redis.run(["SET", domainKey(name), "harbor"]);
    await setDomain(owner, { name, addedAt: LIVE, liveAt: "", proofGoneAt: iso(NOW), proofToldAt: iso(NOW) });
    sent = mails.length;
  };
  await again();
  redis.pipeline = (async (commands: (string | number)[][]) => {
    const replies = await kept.call(redis, commands);
    if (String(commands[0][1]).startsWith("-- marktmorgen:domain-unprove:v1")) throw new Error("the answer was lost (test)");
    return replies;
  }) as typeof redis.pipeline;
  is("the stop's own answer lost: nothing said yet", [await look(over(NOW)).catch((error: Error) => error.message), held(name), mails.length - sent], ["the answer was lost (test)", "?harbor", 0]);
  redis.pipeline = kept;
  is("said the next day", [await look(over(NOW) + DAY), mails.length - sent, (await read(owner)).domain?.proofGoneAt], ["none", 1, undefined]);
  await again();
  redis.run(["SET", domainKey(name), "?harbor"]);
  is("never past the last day it is tried", [await look(NOW + DOMAIN_STOP_TOLD_DAYS * DAY), mails.length - sent, (await read(owner)).domain?.proofGoneAt], ["none", 0, undefined]);

  part("A plan with no domain of its own: the same look, and no email that would not be true");
  await onStudio(owner, false);
  await setDomain(owner, { name, addedAt: LIVE, liveAt: LIVE });
  redis.run(["SET", domainKey(name), "harbor"]);
  sent = mails.length;
  is("gone: no link, no email, no days counted", [await look(NOW), proofs(await read(owner)), mails.length - sent], ["gone", ["", iso(NOW), undefined], 0]);
  await onStudio(owner, true);
  is("back on Studio while it is missing: told then, with days from then", [await look(NOW + 20 * DAY), (await read(owner)).domain?.proofToldAt, mails.length - sent], ["waiting", iso(NOW + 20 * DAY), 1]);
  await onStudio(owner, false);
  is("off it again: it stops, with nothing said", [await look(NOW + 40 * DAY), held(name), mails.length - sent, proofs(await read(owner))], ["stopped", "?harbor", 1, ["", undefined, undefined]]);
  await onStudio(owner, true);

  part("What is not this store's to look at");
  is("a claim not proved", await look(NOW), "none");
  redis.run(["SET", domainKey(name), "somebodyelse"]);
  is("another store's domain", [await look(NOW), held(name)], ["none", "somebodyelse"]);
  redis.run(["DEL", domainKey(name)]);
  is("a domain nobody holds", await look(NOW), "none");
  is("a store with no domain", await watchDomain({ ...(await read(owner)), domain: null }), "none");
  redis.run(["SET", domainKey(name), "harbor"]);
  is("a key changed meanwhile is left alone", [await unprove(name, "olderhandle"), held(name)], [false, "harbor"]);

  part("The key changed between the look and the stop: nothing is said to have stopped");
  records.delete(host);
  await setDomain(owner, { name, addedAt: LIVE, liveAt: "", proofGoneAt: iso(NOW), proofToldAt: iso(NOW) });
  const plain = redis.pipeline;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (String(commands[0][1]).startsWith("-- marktmorgen:domain-unprove:v1")) redis.run(["SET", domainKey(name), "somebodyelse"]);
    return plain.call(redis, commands);
  }) as typeof redis.pipeline;
  const before = mails.length;
  is("waiting, the other's key as it is, no email", [await look(NOW + 8 * DAY), held(name), mails.length - before], ["waiting", "somebodyelse", 0]);
  redis.pipeline = plain;
  is("the next day it is another's, and the creator is told", [await look(NOW + 9 * DAY), held(name), mails.length - before], ["none", "somebodyelse", 1]);

  part("What is found is written only on the same domain");
  await setDomain(owner, { name: "other.harbor.example", addedAt: LIVE, liveAt: LIVE });
  await noteDomain(owner, name, { liveAt: "", proofGoneAt: iso(NOW) });
  is("the other domain is untouched", (await read(owner)).domain, { name: "other.harbor.example", addedAt: LIVE, liveAt: LIVE });
  await setDomain(owner, null);
  await noteDomain(owner, name, { liveAt: LIVE });
  is("and one taken off does not come back", (await read(owner)).domain, null);

  part("A domain added and not yet seen live makes no links");
  is("this site's address", linkOrigin(at(name), { domain: { name, liveAt: "" } }), SITE_URL);

  part("The daily walk reaches every store, and goes on where it stopped");
  const a = await shop("alpha");
  await shop("bravo");
  const c = await shop("charlie");
  records.delete(c.host);
  is("each one", await watchDomains(Date.now() + 60_000), { found: 2, unread: 0, gone: 1, waiting: 0, stopped: 0, back: 0, failed: 0, complete: true });
  records.delete(a.host);
  const late = await watchDomains(Date.now() - 1);
  is("no time: nothing looked at, the place is kept", [late.complete, late.gone, redis.run(["EXISTS", "nl:domain-watch:cursor"])], [false, 0, 1]);
  is("the next run finishes and clears it", [(await watchDomains(Date.now() + 60_000)).gone, redis.run(["EXISTS", "nl:domain-watch:cursor"])], [1, 0]);
  const real = redis.pipeline;
  redis.pipeline = (async (commands: (string | number)[][]) => (commands[0][0] === "GET" && commands[0][1] === domainKey("shop.bravo.example") ? [7] : real.call(redis, commands))) as typeof redis.pipeline;
  const odd = await watchDomains(Date.now() + 60_000);
  redis.pipeline = real;
  is("one that cannot be read fails alone", [odd.failed, odd.waiting, odd.complete], [1, 2, true]);
  const owners = (redis.run(["SCAN", "0", "MATCH", "nl:store:owner:*", "COUNT", 200]) as [string, string[]])[1];
  redis.pipeline = (async (commands: (string | number)[][]) =>
    commands[0][0] === "SCAN" ? [commands[0][1] === "0" ? ["77", owners.slice(0, 1)] : ["0", owners.slice(1)]] : real.call(redis, commands)) as typeof redis.pipeline;
  const paged = await watchDomains(Date.now() + 60_000);
  redis.pipeline = real;
  is("stores on two pages are all looked at", [paged.found + paged.waiting, paged.complete], [3, true]);

  part("Time that runs out inside a page: the next run goes on after the last store looked at");
  redis.clear();
  // More stores than are looked at together, on two pages; the clock runs out after each group.
  const names = Array.from({ length: 30 }, (_, i) => `shop${String(i).padStart(2, "0")}`);
  for (const one of [...names, "zulu"]) await shop(one);
  const all = (redis.run(["SCAN", "0", "MATCH", "nl:store:owner:*", "COUNT", 400]) as [string, string[]])[1];
  const zulu = all.find((key) => String(redis.run(["GET", key])).includes("zulu"))!;
  const first = all.filter((key) => key !== zulu);
  let second = [zulu];
  const looked = new Map<string, number>();
  const clock = Date.now;
  let ahead = 0;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands[0][0] === "SCAN") return [commands[0][1] === "0" ? ["88", first] : ["0", second]];
    const key = String(commands[0][1]);
    if (commands[0][0] === "GET" && key.startsWith("nl:domain:")) {
      looked.set(key, (looked.get(key) ?? 0) + 1);
      ahead += 1_000;
    }
    return real.call(redis, commands);
  }) as typeof redis.pipeline;
  Date.now = () => clock() + ahead;
  const daily: boolean[] = [];
  for (let run = 0; run < 3; run += 1) daily.push((await watchDomains(Date.now() + 9_500)).complete);
  is("three runs of one group each, every store of the page once", [daily, looked.size, [...looked.values()].every((times) => times === 1)], [[false, false, false], 30, true]);
  is("then the next page's", [(await watchDomains(Date.now() + 9_500)).complete, looked.get(domainKey("shop.zulu.example"))], [true, 1]);
  redis.run(["SET", "nl:domain-watch:cursor", "0|not-a-store-of-the-page"]);
  await watchDomains(Date.now() + 9_500);
  is("a last store no longer there: the page from its start", looked.size === 31 && [...looked.values()].filter((times) => times === 2).length, 10);
  const lastOne = first.at(-1)!;
  redis.run(["SET", "nl:domain-watch:cursor", `0|${(JSON.parse(String(redis.run(["GET", lastOne]))) as { statsId: string }).statsId}`]);
  second = [zulu, lastOne];
  const zuluBefore = looked.get(domainKey("shop.zulu.example"))!;
  await watchDomains(Date.now() + 9_500);
  is("a store seen again on the next page hides none before it", looked.get(domainKey("shop.zulu.example")), zuluBefore + 1);
  Date.now = clock;
  redis.pipeline = real;

  part("The creator's own press of Check again, through the real route");
  redis.clear();
  const d = await shop("delta");
  await setSubscription(d.owner, { customerId: "cus_DomainWatch01", subscriptionId: "sub_DomainWatch01", active: true, tier: "scale", period: paidPeriod() });
  const session = await openSession(d.owner);
  const press = async () => {
    const response = await domainRoute(new NextRequest(`${SITE_URL}/api/store/domain`, { method: "POST", headers: { "content-type": "application/json", cookie: `${SESSION_COOKIE}=${session}` }, body: JSON.stringify({ action: "check" }) }));
    const { status } = (await response.json()) as { status?: { live: boolean; proofGone?: true } };
    return [response.status, status?.live, status?.proofGone];
  };
  const record = records.get(d.host)!;
  records.delete(d.host);
  await watchDomain(await read(d.owner), NOW);
  is("without the record: not live, and still said to be gone", [await press(), proofs(await read(d.owner))], [[200, false, true], ["", iso(NOW), iso(NOW)]]);
  missing = "ESERVFAIL";
  is("nor on a DNS that could not say", [await press(), (await read(d.owner)).domain?.proofGoneAt], [[200, false, true], iso(NOW)]);
  missing = "ENOTFOUND";
  records.set(d.host, record);
  vercelDown = true;
  is("nor with Vercel silent", [(await press())[0], (await read(d.owner)).domain?.proofGoneAt], [502, iso(NOW)]);
  vercelDown = false;
  is("with the record: live at once", await press(), [200, true, undefined]);
  const now = await read(d.owner);
  is("and links are made on it again", [Boolean(now.domain?.liveAt), now.domain?.proofGoneAt, now.domain?.proofToldAt, linkOrigin(at(d.name), now)], [true, undefined, undefined, `https://${d.name}`]);

  is("the email about an answered comment makes its link by the same rule", readFileSync(join(process.cwd(), "app/api/store/course/comment/route.ts"), "utf8").includes("origin: linkOrigin(request, store),"), true);

  part("Two walks at once: one of them");
  is("the second leaves it to the first, and a walk after both runs", [(await Promise.all([watchDomains(Date.now() + 60_000), watchDomains(Date.now() + 60_000)])).filter((c) => c.busy).length, (await watchDomains(Date.now() + 60_000)).complete], [1, true]);
  const asked = redis.pipeline;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands.some((c) => c[1] === "nl:domain-watch:run")) throw new Error("synthetic: Redis did not answer");
    return asked(commands);
  }) as typeof redis.pipeline;
  is("not known whether another runs: none starts, and it is a failure", await watchDomains(Date.now() + 60_000).then((c) => [c.failed, c.complete]), [1, false]);
  redis.pipeline = asked;

  part("The daily job looks at the domains");
  process.env.CRON_SECRET = "synthetic-cron-secret-for-tests-only";
  records.delete(d.host);
  const run = await dailyJob(new NextRequest(`${SITE_URL}/api/cron/takedowns`, { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }));
  const said = (await run.json()) as { ok: boolean; domains: { gone: number; complete: boolean } };
  is("it ran, and found the one that is gone", [run.status, said.ok, said.domains.gone, said.domains.complete], [200, true, 1, true]);
  done();
}

main().catch((error) => {
  console.error = console.log;
  console.error(error);
  process.exit(1);
});
