/**
 * Adding a store's own domain, through the real route and the studio's form (Codex L-20261120-0152): what the store
 * holds, and what its creator is told, when the store is deleted, the domain is taken off, or no answer comes while
 * Vercel is being asked. tests/domain-pending-before-provider.test.ts has the steps one by one.
 *
 * Synthetic only: Vercel is a stand-in fetch, Redis the in-memory stand-in.
 */
import { NextRequest } from "next/server";
import { claimHandle, deleteStore, ensureStoreId, setSubscription, storeForEmail, storeRef } from "@/lib/store";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { queueDeleted } from "@/lib/closed-store-data";
import { domainKey } from "@/lib/domains";
import { DomainEditor } from "@/components/domain-editor";
import { POST as domainRoute } from "@/app/api/store/domain/route";
import { find, mount, texts } from "./client-hooks";
import { router } from "./domain-editor-router";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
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
  } else if (method === "DELETE") status = project.delete(NAME) ? 200 : 404;
  else if (url.pathname.endsWith(NAME)) status = project.has(NAME) ? 200 : 404;
  return new Response(JSON.stringify({ name: NAME, verified: true }), { status, headers: { "Content-Type": "application/json" } });
}) as typeof fetch;

async function setUp(): Promise<string> {
  redis.clear();
  clearAnswers();
  project = new Set();
  adding = async () => 200;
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
const onStore = async () => (await storeForEmail(OWNER))?.domain?.name ?? null;

async function main(): Promise<void> {
  console.error = () => {};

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

  part("Taken off in another tab while Vercel is asked: it does not stay at Vercel with no store");
  {
    await setUp();
    adding = async () => {
      await ask({ action: "remove" });
      return 200;
    };
    is("not said as added; nothing left on the store, at Vercel or claimed", [await connect(), await onStore(), [...project], redis.run(["GET", KEY])], ["unavailable", null, [], null]);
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
