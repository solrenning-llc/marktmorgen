/**
 * Adding a store's own domain, through the real route and the studio's form (Codex L-20261120-0152): what the store
 * holds, and what its creator is told, when the store is deleted, the domain is taken off, or no answer comes while
 * Vercel is being asked. tests/domain-pending-before-provider.test.ts has the steps one by one.
 *
 * Synthetic only: Vercel is a stand-in fetch, Redis the in-memory stand-in.
 */
import { NextRequest } from "next/server";
import { claimHandle, deleteStore, ensureStoreId, moveAccount, setDomain, setSubscription, storeForEmail, storeRef } from "@/lib/store";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { queueDeleted } from "@/lib/closed-store-data";
import { domainKey } from "@/lib/domains";
import { DomainEditor } from "@/components/domain-editor";
import { POST as domainRoute } from "@/app/api/store/domain/route";
import { find, mount, texts } from "./client-hooks";
import { router } from "./domain-editor-router";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
import { afterTasks } from "./next-server-after-world";
import { done, is, part } from "./check";
import { answer, clearAnswers } from "./l10b-replies";

process.env.VERCEL_API_TOKEN = "test-token";
process.env.VERCEL_PROJECT_ID = "prj_connect";
const NAME = "shop.example.com";
const KEY = domainKey(NAME);
const OWNER = "connects@example.com";

/** The domains Vercel's project has, and what it does when asked to add one. */
let project = new Set<string>();
let adding: () => Promise<number> = async () => 200;
/** Done before Vercel's answer to a removal, or to what it knows of the domain, arrives. */
let removing: (() => Promise<void>) | null = null;
let looking: (() => Promise<void>) | null = null;
/** Whether Vercel knows the project itself. */
let projectThere = true;
/** The store's writes fail. */
let failing = false;
let session = "";
const ask = (body: object) =>
  domainRoute(new NextRequest("https://marktmorgen.com/api/store/domain", { method: "POST", headers: { host: "marktmorgen.com", origin: "https://marktmorgen.com", "content-type": "application/json", cookie: `${SESSION_COOKIE}=${session}` }, body: JSON.stringify(body) }));
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input), "https://marktmorgen.com");
  if (url.hostname === "marktmorgen.com") return ask(JSON.parse(String(init?.body)) as object);
  const method = init?.method ?? "GET";
  let status = 200;
  if (method === "POST") {
    status = await adding();
    if (status === 200) project.add(NAME);
  } else if (method === "DELETE") {
    status = project.delete(NAME) ? 200 : 404;
    const wait = removing;
    removing = null;
    if (wait) await wait();
  }
  else if (url.pathname.endsWith(NAME)) {
    status = project.has(NAME) ? 200 : 404;
    const wait = looking;
    looking = null;
    if (wait) await wait();
  } else if (!projectThere) status = 404;
  return new Response(JSON.stringify({ name: NAME, verified: true, misconfigured: false }), { status, headers: { "Content-Type": "application/json" } });
}) as typeof fetch;

async function setUp(): Promise<string> {
  redis.clear();
  clearAnswers();
  project = new Set();
  adding = async () => 200;
  removing = null;
  looking = null;
  projectThere = true;
  failing = false;
  afterTasks.length = 0;
  await claimHandle("first@example.com", "firststore", "First", "");
  await claimHandle(OWNER, "mystore", "My Store", "");
  await ensureStoreId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_Domain0001", subscriptionId: "sub_Domain0001", active: true, tier: "scale", period: paidPeriod() });
  session = await openSession(OWNER);
  return storeRef((await storeForEmail(OWNER))!);
}
const connect = async () => {
  const response = await ask({ action: "connect", name: NAME });
  const said = (await response.json()) as { ok: boolean; error?: string };
  return said.ok ? "added" : said.error;
};
const say = async (body: object) => {
  const said = (await (await ask(body)).json()) as { ok: boolean; error?: string };
  return said.ok ? "ok" : said.error;
};
const onStore = async () => (await storeForEmail(OWNER))?.domain?.name ?? null;

async function main(): Promise<void> {
  console.error = () => {};
  const pipeline = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (failing && commands.some((c) => c[0] === "EVAL" && c.some((part) => String(part).includes('"statsId"')))) throw new Error("synthetic: timed out");
    return pipeline(commands);
  }) as typeof redis.pipeline;

  part("The store is deleted while Vercel is asked: refused, since the domain is on it already");
  {
    const ref = await setUp();
    let deleted: unknown;
    adding = async () => {
      deleted = await deleteStore(ref, queueDeleted);
      return 200;
    };
    is("the domain is added, and the store that holds it is still there", [await connect(), await onStore(), [...project]], ["added", NAME, [NAME]]);
    is("the delete was refused for its domain", (deleted as { ok: boolean }).ok, false);
  }

  part("Another tab, while Vercel is asked: one change at a time");
  {
    await setUp();
    const others: unknown[] = [];
    adding = async () => {
      for (const action of ["remove", "check"]) others.push(await say({ action }));
      others.push(await say({ action: "connect", name: "other.example.com" }));
      return 200;
    };
    is("each of the others is told to wait, and changes nothing", [await connect(), others, await onStore(), [...project]], ["added", ["busy", "busy", "busy"], NAME, [NAME]]);
    is("once it is done, the domain can be taken off", [await say({ action: "remove" }), await onStore(), [...project], redis.run(["GET", KEY])], ["ok", null, [], null]);
    await setUp();
    await connect();
    let added: unknown;
    removing = () => connect().then((said) => void (added = said));
    is("added again only once a removal is done", [await say({ action: "remove" }), added, await onStore(), [...project], await connect(), [...project]], ["ok", "busy", null, [], "added", [NAME]]);
    answer((c) => c[0] === "SET" && String(c[1]).startsWith("nl:domain:busy:"), () => [], { run: false });
    answer((c) => c[0] === "GET" && String(c[1]).startsWith("nl:domain:busy:"), () => [], { run: false });
    is("not known whether another is going: nothing is done", [await say({ action: "remove" }), await onStore(), [...project]], ["unavailable", NAME, [NAME]]);
    clearAnswers();
  }

  part("The store's domain is dropped while Vercel is asked: it does not stay at Vercel with no store");
  for (const [name, status] of [["Vercel adds it", 200], ["Vercel adds it, and its answer never comes", 502]] as const) {
    await setUp();
    adding = async () => {
      await setDomain(OWNER, null);
      if (status !== 200) project.add(NAME);
      return status;
    };
    is(name, [await connect(), await onStore(), [...project], redis.run(["GET", KEY])], ["unavailable", null, [], null]);
  }

  part("Check again, for a domain Vercel does not have");
  {
    await setUp();
    adding = async () => 500;
    await connect();
    is("said so, and it can be removed and added again", [await say({ action: "check" }), await say({ action: "remove" }), await onStore()], ["gone", "ok", null]);
    adding = async () => 200;
    await connect();
    await setDomain(OWNER, { ...(await storeForEmail(OWNER))!.domain!, liveAt: new Date().toISOString() });
    project.clear();
    is("one that was live is not said to be live any more", [await say({ action: "check" }), (await storeForEmail(OWNER))?.domain?.liveAt], ["gone", ""]);
    projectThere = false;
    is("the project itself not found: not known, never said as gone", await say({ action: "check" }), "unavailable");
  }

  part("The owner moves to another sign-in address while a removal waits for Vercel");
  {
    await setUp();
    await connect();
    removing = async () => void (await moveAccount(OWNER, "moved@example.com"));
    is("the domain is still on the store, so it is not said to be removed", [await say({ action: "remove" }), (await storeForEmail("moved@example.com"))?.domain?.name], ["unfinished", NAME]);
  }

  part("Check and Remove change only the domain they read");
  for (const action of ["check", "remove"]) {
    await setUp();
    await connect();
    redis.run(["SET", KEY, "mystore"]);
    const other = { name: "new.example.com", addedAt: new Date().toISOString(), liveAt: "" };
    const swap = async () => void (await setDomain(OWNER, other));
    if (action === "check") looking = swap;
    else removing = swap;
    await say({ action });
    is(`${action}: another domain written meanwhile stays as it is`, (await storeForEmail(OWNER))?.domain, other);
  }

  part("The owner moves to another sign-in address while Vercel is asked: the store keeps its domain");
  {
    await setUp();
    adding = async () => {
      await moveAccount(OWNER, "moved@example.com");
      return 200;
    };
    is("added, on the same store at its new address, at Vercel and claimed", [await connect(), (await storeForEmail("moved@example.com"))?.domain?.name, [...project], redis.run(["GET", KEY]) !== null], ["added", NAME, [NAME], true]);
  }

  part("The creator hears of a domain that may have been added");
  {
    await setUp();
    adding = async () => 500;
    is("no answer: not known, and one notice", [await connect(), afterTasks.length], ["unsure", 1]);
    await setUp();
    adding = async () => 400;
    is("refused: no notice", [await connect(), afterTasks.length], ["shape", 0]);
    await setUp();
    // Refused, and the write that takes it off the store does not land.
    adding = async () => {
      failing = true;
      return 429;
    };
    is("refused and still on the store: never said as nothing changed, and no notice", [await connect(), await onStore(), redis.run(["GET", KEY]) !== null, afterTasks.length], ["unsure", NAME, true, 0]);
    failing = false;
    await setUp();
    adding = async () => {
      await setDomain(OWNER, null);
      return 429;
    };
    is("refused and off the store already: refused", [await connect(), redis.run(["GET", KEY]), afterTasks.length], ["unavailable", null, 0]);
  }

  part("Whether it was taken off cannot be read: it stays as added");
  {
    await setUp();
    adding = async () => {
      // The next read of the owner's store does not answer: the one made after Vercel did.
      answer((c) => c[0] === "GET" && String(c[1]).startsWith("nl:store:"), () => [], { run: false });
      return 200;
    };
    await connect();
    clearAnswers();
    is("the store and Vercel both have it", [await onStore(), [...project]], [NAME, [NAME]]);
  }

  part("The form, when no answer came: the domain is on the page to check or remove");
  {
    await setUp();
    adding = async () => {
      project.add(NAME);
      throw new TypeError("fetch failed");
    };
    router.refreshed = 0;
    const form = await mount(DomainEditor, { handle: "mystore", domain: null, live: false, initial: null });
    const typed = find(form.tree(), (n) => n.type === "input")[0].props as { onChange: (e: object) => void };
    typed.onChange({ target: { value: NAME } });
    await form.settle();
    const sent = find(form.tree(), (n) => n.type === "form")[0].props as { onSubmit: (e: object) => Promise<void> };
    await sent.onSubmit({ preventDefault() {} });
    await form.settle();
    const words = texts(form.tree()).join(" ");
    is("it never says nothing was changed", [words.includes("We could not tell if your domain was added"), words.includes("Nothing was changed")], [true, false]);
    is("and the page is read again, where the domain now is", [router.refreshed, await onStore()], [1, NAME]);
    await ask({ action: "remove" });
    is("Remove takes it off at Vercel too", [await onStore(), [...project], redis.run(["GET", KEY])], [null, [], null]);
  }

  part("Refused by Vercel: nothing stays");
  {
    await setUp();
    adding = async () => 400;
    is("said as a name it cannot use", [await connect(), await onStore(), redis.run(["GET", KEY])], ["shape", null, null]);
  }

  done();
}
void main();
