/**
 * #5010 row 149 (sweep 2f36, zz-env-c-waitlist): the studio's waitlist switches (app/api/store/waitlist: "soon" on and
 * off, and "launch") read the product's whole list to draw its view, and a launch read it once more to start the email.
 * At MAX_WAITLIST places that is megabytes on one studio request, whose own price moves PAGE_INCLUDED_BYTES
 * (lib/sent-bytes.ts). The view needs two counts, which the database now makes. A launch needs the addresses: it reads
 * the list once, and the store's studio requests pay for what that read moves.
 *
 * Measured here end to end, every reply the route reads from Redis by its bytes, at the worst list: MAX_WAITLIST places
 * of the longest address a place can hold (MAX_EMAIL_LENGTH), half of them confirmed. "soon" on and off, the work it leaves
 * for after its answer included (the pre-orders it hands over), read within one studio request's included bytes.
 * The results stay exactly what they were: the counts, the launch's total and its send list, sorted.
 * Synthetic store; in-memory Redis; no network.
 */
import { NextRequest } from "next/server";
import { afterTasks } from "./next-server-after-world";
import { MAX_EMAIL_LENGTH, SESSION_COOKIE, openSession } from "@/lib/auth";
import { addProduct, claimHandle, ensureListId, ensureStatsId, ensureStoreId, storeForEmail, storeForHandle } from "@/lib/store";
import { readListing } from "@/lib/catalog";
import { LAUNCH_PLACE_MOST_BYTES, LAUNCH_TAKE_NOW, WAITLIST_COUNT, WAITLIST_COUNT_CALLS, WAITLIST_COUNT_LISTS, launchReadMostBytes, runLaunches, setSoon, waitlistViews } from "@/lib/waitlist";
import { allowanceUsed, forceAllowance, giveAllowance } from "@/lib/store-allowance";
import { allowanceFor } from "@/lib/store-allowance-rules";
import { MAX_WAITLIST, parseEntry } from "@/lib/waitlist-rules";
import { PAGE_INCLUDED_BYTES } from "@/lib/sent-bytes";
import { POST as waitlistRoute } from "@/app/api/store/waitlist/route";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

type Command = (string | number)[];
const real = redis.pipeline.bind(redis);
/** Bytes of every reply read from Redis while counting (a reply's JSON, as it crosses the wire). */
let counting = false;
let readBytes = 0;
/** A reply changed in flight, for the unknown-reply checks below; null leaves every reply as Redis gave it. */
let inject: ((batch: Command[], answers: unknown[]) => unknown[]) | null = null;
redis.pipeline = (async (batch: Command[]) => {
  const real_answers = (await real(batch)) as unknown[];
  const answers = inject ? inject(batch, real_answers) : real_answers;
  if (counting) readBytes += Buffer.byteLength(JSON.stringify(answers ?? null), "utf8");
  return answers;
}) as typeof redis.pipeline;

globalThis.fetch = (async (input: string | URL | Request) => {
  if (new URL(String(input)).hostname === "api.resend.com") return new Response(JSON.stringify({ id: "email_1" }));
  return new Response("{}", { status: 404 });
}) as typeof fetch;

/** The longest address a place can hold, made unique by its number. */
const address = (n: number) => {
  const tail = `${n}@example.com`;
  return `${"a".repeat(MAX_EMAIL_LENGTH - tail.length)}${tail}`;
};
const token = (n: number) => `t${String(n).padStart(42, "0")}`;

async function main(): Promise<void> {
  redis.clear();
  process.env.RESEND_API_KEY = "re_test_waitlist_reads";
  const owner = "wl-reads-owner@example.com";
  await claimHandle(owner, "wlreads", "WL Reads", "");
  await ensureStatsId(owner);
  await ensureStoreId(owner);
  await ensureListId(owner);
  const made = await addProduct(owner, "The Soon Book", "", "39", null);
  if (!made.ok) throw new Error("no product");
  const store = (await storeForEmail(owner))!;
  const product = (await readListing(store, made.product.id))!;
  const list = `nl:wl:${store.statsId}:${product.id}`;
  const send = `${list}:send`;

  // The worst list: every place the list may hold, the longest addresses, every other one confirmed.
  const confirmed: string[] = [];
  const fields: string[] = [];
  for (let n = 0; n < MAX_WAITLIST; n += 1) {
    const ok = n % 2 === 0 ? 1_790_000_000_000 + n : 0;
    if (ok) confirmed.push(address(n));
    fields.push(address(n), JSON.stringify({ at: 1_790_000_000_000, ok, c: true, k: true, t: token(n), w: 1 }));
  }
  for (let i = 0; i < fields.length; i += 2_000) await real([["HSET", list, ...fields.slice(i, i + 2_000)]]);
  confirmed.sort();
  const listBytes = Buffer.byteLength(JSON.stringify(fields), "utf8");
  is("the worst list is far past one studio request's included bytes", listBytes > 20 * PAGE_INCLUDED_BYTES, true);

  const session = await openSession(owner);
  const post = async (body: Record<string, unknown>) => {
    afterTasks.length = 0;
    readBytes = 0;
    counting = true;
    const response = await waitlistRoute(new NextRequest("https://marktmorgen.com/api/store/waitlist", { method: "POST", headers: { "content-type": "application/json", cookie: `${SESSION_COOKIE}=${session}` }, body: JSON.stringify({ id: product.id, ...body }) }));
    const answer = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string; view?: { soon?: boolean; confirmed?: number; waiting?: number; launch?: { total?: number } | null } };
    // The work the route left for after its answer (the pre-orders it hands over) is paid by the same request.
    for (const task of afterTasks.splice(0)) await (task as () => Promise<unknown>)();
    counting = false;
    return { status: response.status, answer, bytes: readBytes };
  };

  part("Coming soon on: the view's counts, read within the request's included bytes");
  await setSoon(store, product.id, false);
  const on = await post({ action: "soon", on: true });
  is("saved, with its view", [on.status, on.answer.ok, on.answer.view?.soon], [200, true, true]);
  is("the view counts the confirmed and the waiting exactly", [on.answer.view?.confirmed, on.answer.view?.waiting], [MAX_WAITLIST / 2, MAX_WAITLIST / 2]);
  is(`read within ${PAGE_INCLUDED_BYTES} bytes (read ${on.bytes})`, on.bytes <= PAGE_INCLUDED_BYTES, true);

  part("Coming soon off: the same, and its pre-orders handed over after the answer");
  const off = await post({ action: "soon", on: false });
  is("saved, with its view", [off.status, off.answer.ok, off.answer.view?.soon], [200, true, false]);
  is("the view counts the confirmed and the waiting exactly", [off.answer.view?.confirmed, off.answer.view?.waiting], [MAX_WAITLIST / 2, MAX_WAITLIST / 2]);
  is(`read within ${PAGE_INCLUDED_BYTES} bytes (read ${off.bytes})`, off.bytes <= PAGE_INCLUDED_BYTES, true);

  part("Launch without the studio requests its read takes: refused before anything is read or written");
  await setSoon(store, product.id, true);
  const NOTE = { action: "launch", note: "It is here.", address: "1 Main St, Springfield, IL 62701" };
  const fresh = async () => (await storeForEmail(owner))!;
  const most = Math.ceil((await launchReadMostBytes(store, product.id)) / PAGE_INCLUDED_BYTES);
  is("the worst list's launch takes studio requests for its read", most > 1, true);
  // Leave the guard's own request and one fewer than the launch's read takes.
  const limit = allowanceFor(await fresh(), "studio");
  const spent = limit - (await allowanceUsed(await fresh(), "studio")) - 1 - (most - 1);
  if (spent > 0) await forceAllowance(await fresh(), "studio", spent);
  const short = await post(NOTE);
  is("refused as the studio's requests used up, with the words that say so", [short.status, short.answer.error, typeof (short.answer as { message?: unknown }).message], [429, "studio_used", "string"]);
  is("nothing read past the list's size", short.bytes <= PAGE_INCLUDED_BYTES, true);
  is("still coming soon, no launch, no send list", [(await waitlistViews(store, [product.id]))[product.id]?.soon, (await waitlistViews(store, [product.id]))[product.id]?.launch, await real([["EXISTS", send]]).then((r) => r[0])], [true, null, 0]);
  if (spent > 0) await giveAllowance(await fresh(), "studio", spent);

  part("Launch whose list size reads in another shape: unavailable (503), nothing taken past the guard's, nothing written");
  const unknownBefore = await allowanceUsed(await fresh(), "studio");
  inject = (batch, answers) => batch.map((c, i) => (c[0] === "HLEN" && c[1] === list ? "seven" : answers[i]));
  const oddSize = await post(NOTE);
  inject = null;
  is("answered unavailable, never a 500", [oddSize.status, oddSize.answer.error], [503, "unavailable"]);
  is("only the guard's own studio request taken", (await allowanceUsed(await fresh(), "studio")) - unknownBefore, 1);
  is("still coming soon, no launch, no send list", [(await waitlistViews(store, [product.id]))[product.id]?.soon, (await waitlistViews(store, [product.id]))[product.id]?.launch, await real([["EXISTS", send]]).then((r) => r[0])], [true, null, 0]);

  part("Launch that stops after its read (a job in another shape): what the read did not move is given back");
  const stopBefore = await allowanceUsed(await fresh(), "studio");
  inject = (batch, answers) => (batch.length === 2 && batch[0][0] === "GET" && batch[1][0] === "HGETALL" && batch[1][1] === list ? ["{not a job", answers[1]] : answers);
  const stopped = await post(NOTE);
  inject = null;
  const stopPaid = (await allowanceUsed(await fresh(), "studio")) - stopBefore - 1;
  is("the launch is refused, nothing written", [stopped.answer.ok, await real([["EXISTS", send]]).then((r) => r[0])], [false, 0]);
  is(`fewer studio requests kept than were held (${stopPaid} of ${most})`, stopPaid < most, true);
  is(`every byte the read moved past the request's own is still paid (${stopPaid})`, stopPaid * PAGE_INCLUDED_BYTES >= stopped.bytes - PAGE_INCLUDED_BYTES, true);

  // Claude 2 lpgvy's MEDIUM on #5281 (7095109386): the read ran, so its bytes moved and are billed, whatever came back.
  const isLaunchRead = (batch: Command[]) => batch.length === 2 && batch[0][0] === "GET" && batch[1][0] === "HGETALL" && batch[1][1] === list;
  part("Launch whose read ran and whose answer was lost: every studio request held for it stays taken");
  const lostBefore = await allowanceUsed(await fresh(), "studio");
  inject = (batch, answers) => { if (isLaunchRead(batch)) throw new Error("synthetic: the answer was lost"); return answers; };
  const quietly = console.error;
  console.error = () => {};
  await post(NOTE).catch(() => null);
  counting = false;
  console.error = quietly;
  inject = null;
  is(`all ${most} held are kept, beside the guard's own`, (await allowanceUsed(await fresh(), "studio")) - lostBefore, most + 1);
  is("nothing written", await real([["EXISTS", send]]).then((r) => r[0]), 0);
  await giveAllowance(await fresh(), "studio", most);

  part("Launch whose read is answered in a shape not known: what the answer carried is paid");
  const shapeBefore = await allowanceUsed(await fresh(), "studio");
  inject = (batch, answers) => (isLaunchRead(batch) ? [...answers, "one more"] : answers);
  const oddShape = await post(NOTE);
  inject = null;
  const shapePaid = (await allowanceUsed(await fresh(), "studio")) - shapeBefore - 1;
  is("the launch is refused, nothing written", [oddShape.answer.ok, await real([["EXISTS", send]]).then((r) => r[0])], [false, 0]);
  is(`the bytes the answer carried are paid, no more (${shapePaid} of ${most})`, [shapePaid * PAGE_INCLUDED_BYTES >= oddShape.bytes - PAGE_INCLUDED_BYTES, shapePaid < most], [true, true]);
  await giveAllowance(await fresh(), "studio", shapePaid);

  part("Launch: the send list holds every confirmed address, sorted, and its read is paid for");
  const before = await allowanceUsed(await fresh(), "studio");
  const launched = await post(NOTE);
  const paid = (await allowanceUsed(await fresh(), "studio")) - before;
  is("launched, its total the confirmed places", [launched.status, launched.answer.ok, launched.answer.view?.launch?.total], [200, true, MAX_WAITLIST / 2]);
  is("the send list is every confirmed address, sorted", JSON.stringify(await real([["LRANGE", send, 0, -1]]).then((r) => r[0])), JSON.stringify(confirmed));
  // The list read once, not twice (the view after it counts in the database), every byte past the request's own paid.
  is(`the list is read once (read ${launched.bytes}, the list ${listBytes})`, launched.bytes < 1.1 * listBytes, true);
  is(`every byte past the request's own is paid, one studio request each ${PAGE_INCLUDED_BYTES} (paid ${paid})`, (paid - 1) * PAGE_INCLUDED_BYTES >= launched.bytes - PAGE_INCLUDED_BYTES, true);
  is(`the bound held before the read covers it: a place at most ${LAUNCH_PLACE_MOST_BYTES} bytes`, listBytes / MAX_WAITLIST <= LAUNCH_PLACE_MOST_BYTES, true);

  part("The count is one script and the calls it is billed for");
  is("WAITLIST_COUNT makes exactly WAITLIST_COUNT_CALLS redis.call for each list", (WAITLIST_COUNT.match(/redis\.call\(/g) ?? []).length, WAITLIST_COUNT_CALLS);

  part("Each value a place may be kept as is counted as parseEntry reads it (the script itself: scripts/test_waitlist_count_redis.py)");
  for (const value of [`{"t":"a","ok":5}`, `{"t":"a","ok":true}`, `{"t":"a","ok":"12"}`, `{"t":"a","ok":0}`, `{"t":"a","ok":null}`, `{"t":"a","ok":"soon"}`, `{"t":"a","ok":{}}`, `{"t":"a"}`, `{"t":"a","ok":-1}`, `{"ok":5}`, `{"t":7,"ok":5}`, "{cut", "{}", "null", "7", ""]) {
    const one = `nl:wl:one:${product.id}`;
    redis.run(["DEL", one]);
    redis.run(["HSET", one, "one@example.com", value]);
    const place = parseEntry(value);
    is(value || "an empty value", redis.run(["EVAL", WAITLIST_COUNT, 1, one]), [place && place.ok > 0 ? 1 : 0, place && place.ok === 0 ? 1 : 0]);
  }

  part("Control: the studio's own read of the views counts the same");
  const views = await waitlistViews(store, [product.id]);
  for (const odd of [["1", 2], [1, -2], [1.5, 2], [1], [1, 2, 3], null, "none"]) {
    inject = (batch, answers) => batch.map((c, i) => (c[0] === "EVAL" && c[1] === WAITLIST_COUNT ? odd : answers[i]));
    const threw = await waitlistViews(store, [product.id]).then(() => false, () => true);
    inject = null;
    is(`counts answered ${JSON.stringify(odd)} are not known, never an empty list`, threw, true);
  }
  is("confirmed and waiting, as the route answered", [views[product.id]?.confirmed, views[product.id]?.waiting], [MAX_WAITLIST / 2, MAX_WAITLIST / 2]);
  part("Review of #6140, finding 3: a studio page of 50 products reads their waitlists in fewer commands than before");
  for (const many of [50, WAITLIST_COUNT_LISTS + 1]) {
    // Each product its own counts, so that one read in another's place is seen; every seventh with a launch.
    const ids = Array.from({ length: many }, (_, n) => `page${n}`);
    const at = (id: string) => `nl:wl:${store.statsId}:${id}`;
    const want: Record<string, unknown> = {};
    for (const [n, id] of ids.entries()) {
      const places = Array.from({ length: n + 1 + (n % 3) }, (_, i) => [address(i), JSON.stringify({ at: 1, ok: i <= n ? 5 : 0, c: false, t: token(i), w: 1 })]).flat();
      await real([["HSET", at(id), ...places]]);
      if (n % 7 === 0) await real([["SET", `${at(id)}:job`, JSON.stringify({ handle: id, total: n, finished: 1 })]]);
      want[id] = [n + 1, n % 3, n % 7 === 0 ? id : null];
    }
    const calls = redis.scriptCalls;
    let sent = 0;
    inject = (batch, answers) => {
      sent += batch.length;
      return answers;
    };
    const page = await waitlistViews(store, ids);
    inject = null;
    const billed = sent + redis.scriptCalls - calls;
    is(`${many} products: each has its own counts and launch`, Object.fromEntries(Object.entries(page).map(([id, view]) => [id, [view.confirmed, view.waiting, view.launch?.handle ?? null]])), want);
    // One SMEMBERS, one MGET, an EVAL for each WAITLIST_COUNT_LISTS lists and a call for each list; one SMEMBERS and two for each product before.
    is(`${many} products: ${billed} commands`, [billed, billed < 1 + 2 * many], [2 + Math.ceil(many / WAITLIST_COUNT_LISTS) + many * WAITLIST_COUNT_CALLS, true]);
    for (const [what, said] of [["none", null], ["one short", Array(many - 1).fill(null)], ["one more", Array(many + 1).fill(null)]] as const) {
      inject = (batch, answers) => batch.map((c, i) => (c[0] === "MGET" ? said : answers[i]));
      const threw = await waitlistViews(store, ids).then(() => null, (error: unknown) => (error as Error).name);
      inject = null;
      is(`launches answered ${what}: not known, never "no launch"`, threw, "UnknownReply");
    }
    for (const id of ids) await real([["DEL", at(id), `${at(id)}:job`]]);
  }

  part("A product with nothing to show has no view; one coming soon with nobody yet has one");
  const bare = await addProduct(owner, "The Bare Book", "", "39", null);
  if (!bare.ok) throw new Error("no product");
  is("nothing to show", Object.keys(await waitlistViews(await fresh(), [bare.product.id])), []);
  await setSoon(await fresh(), bare.product.id, true);
  is("coming soon, nobody yet", (await waitlistViews(await fresh(), [bare.product.id]))[bare.product.id], { soon: true, confirmed: 0, waiting: 0, launch: null, switchedOff: false });

  part("Launch with nobody confirmed: a long list is not read a second time to delete it; the next run does");
  for (const [places, now] of [[LAUNCH_TAKE_NOW, true], [LAUNCH_TAKE_NOW + 1, false]] as const) {
    await real([["DEL", list, send, `${list}:job`], ["DEL", "nl:wl:jobs"]]);
    await setSoon(await fresh(), product.id, true);
    await real([["HSET", list, ...Array.from({ length: places }, (_, n) => [address(n), JSON.stringify({ at: 1_790_000_000_000, ok: 0, c: true, k: true, t: token(n), w: 1 })]).flat()]]);
    const was = await allowanceUsed(await fresh(), "studio");
    const nobody = await post(NOTE);
    is(`${places} waiting: on sale, ${now ? "deleted at once" : "left to the next run"}`, [nobody.status, nobody.answer.view?.launch?.total, redis.run(["HLEN", list])], [200, 0, now ? 0 : places]);
    is(`and what it read (${nobody.bytes}) is inside one studio request, the one it took`, [nobody.bytes <= PAGE_INCLUDED_BYTES, (await allowanceUsed(await fresh(), "studio")) - was], [true, 1]);
    if (!now) {
      const again = await post({ action: "soon", on: true });
      is("coming soon again is refused while that deletion is owed: it would take whoever joins since", [again.status, again.answer.error, redis.run(["SISMEMBER", `nl:wl:${store.statsId}:soon`, product.id])], [400, "busy", 0]);
      inject = (batch, answers) => batch.map((c, i) => (c[0] === "GET" && c[1] === `${list}:job` ? "{cut" : answers[i]));
      const unread = await post({ action: "soon", on: true });
      inject = null;
      is("and while it is not known whether one is owed", unread.status, 503);
      const off = await post({ action: "soon", on: false });
      is("taking it off coming soon is not held back by it", [off.status, off.answer.view?.soon], [200, false]);
    }
    is("the next run leaves no list", [await runLaunches(storeForHandle, readListing, Date.now() + 10_000), redis.run(["HLEN", list]), redis.run(["SCARD", "nl:wl:jobs"])], [0, 0, 0]);
    const after = await post({ action: "soon", on: true });
    is("a finished launch lets it be marked coming soon again", [after.status, after.answer.view?.soon], [200, true]);
  }

  part("Launch of a list that grew after its size was read: what it moved past that is paid as well");
  // Its size read as one place, which one request already includes, and as 200, which take two more at the most.
  for (const [said, most] of [[1, 0], [200, 2]] as const) {
    await real([["DEL", list, send, `${list}:job`], ["DEL", "nl:wl:jobs"]]);
    await setSoon(await fresh(), product.id, true);
    await real([["HSET", list, ...fields.slice(0, 2_000)]]);
    const was = await allowanceUsed(await fresh(), "studio");
    inject = (batch, answers) => batch.map((c, i) => (c[0] === "HLEN" && c[1] === list ? said : answers[i]));
    const grew = await post(NOTE);
    inject = null;
    const kept = (await allowanceUsed(await fresh(), "studio")) - was - 1;
    is(`launched to all 500, and every byte read is paid, no more (${kept})`, [grew.answer.view?.launch?.total, kept > most, kept * PAGE_INCLUDED_BYTES >= grew.bytes - PAGE_INCLUDED_BYTES, (kept - 1) * PAGE_INCLUDED_BYTES < grew.bytes], [500, true, true, true]);
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
