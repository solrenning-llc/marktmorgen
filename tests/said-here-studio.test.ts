/**
 * The studio's own page tells a creator what happened to their plan, their Stripe or their PayPal account only when
 * one of our own routes said it a moment ago (#4399; lib/said-here.ts). The real page, for a real store on the
 * in-memory Redis, opened with an address somebody typed and with the one our routes send. Nothing real is reached.
 */
import { readFileSync } from "node:fs";
import { isValidElement } from "react";
import { NextRequest } from "next/server";
import { answering } from "./security/next-headers";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { claimHandle, ensureStatsId, storeForEmail } from "@/lib/store";
import { away, studioPath } from "@/lib/studio-route";
import StudioPage from "@/app/studio/page";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

globalThis.fetch = (async () => Response.json({ object: "list", data: [], blobs: [], has_more: false, hasMore: false })) as typeof fetch;

/** Every text of a server tree, drawn as React does: promises waited for, async components run. */
async function words(node: unknown, out: string[]): Promise<string[]> {
  if (typeof node === "string") out.push(node);
  if (node === null || typeof node !== "object") return out;
  if (typeof (node as PromiseLike<unknown>).then === "function") return words(await node, out);
  if (Array.isArray(node)) {
    for (const child of node) await words(child, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const { type, props } = node as { type: unknown; props: Record<string, unknown> };
  if (typeof type === "function" && type.constructor.name === "AsyncFunction") return words(await (type as (p: unknown) => Promise<unknown>)(props), out);
  for (const value of Object.values(props)) await words(value, out);
  return out;
}

async function main(): Promise<void> {
  redis.clear();
  const OWNER = "said-here-studio@example.com";
  is("(setup) the store is made", (await claimHandle(OWNER, "saidherestudio", "Said Here", "")).ok, true);
  await ensureStatsId(OWNER);
  const store = (await storeForEmail(OWNER))!;
  const cookie = `${SESSION_COOKIE}=${await openSession(OWNER)}`;
  const shows = async (address: string): Promise<(title: string) => boolean> => {
    const url = new URL(address, "https://marktmorgen.com");
    answering(new NextRequest(url, { headers: { cookie } }));
    try {
      const said = await words(await StudioPage({ searchParams: Promise.resolve(Object.fromEntries(url.searchParams)) }), []);
      return (title) => said.includes(title);
    } finally {
      answering(null);
    }
  };
  const cases: [string, string, string][] = [
    ["billing=on", "You are subscribed", "a plan bought"],
    ["billing=canceling", "Canceled", "a plan canceled"],
    ["stripe=ready", "Stripe says your account can take payments", "Stripe ready"],
    ["paypal=ready#paypal", "PayPal says your account can take payments", "PayPal ready"],
    ["paypal=allowance-unknown#paypal", "PayPal can't be connected just now", "PayPal not asked, for the store's calls to connected services"],
  ];
  for (const [query, title, what] of cases) {
    part(what);
    const alone = await shows(studioPath(store, query));
    is("the address alone: not said, nor that they left the payment page", [alone(title), alone("You left the payment page")], [false, false]);
    is("sent by our route: said", (await shows(away("https://marktmorgen.com", studioPath(store, query)).headers.get("Location")!))(title), true);
  }

  part("Another store's outcome, in an address that opens this one");
  const other = away("https://marktmorgen.com", studioPath({ sid: "f".repeat(32) }, "billing=on")).headers.get("Location")!;
  is("not said of this one", (await shows(other))("You are subscribed"), false);

  part("A site not set up yet: it has no key to sign with, and says why nothing happened");
  const secrets = ["NIMBUS_DATA_KEY", "STRIPE_SECRET_KEY"].map((name) => [name, process.env[name]] as const);
  for (const [name] of secrets) delete process.env[name];
  for (const [query, title] of [
    ["billing=unavailable", "Paying is not switched on yet"], ["stripe=unavailable", "Connecting is not switched on yet"],
    ["paypal=unavailable#paypal", "PayPal is not switched on here yet"], ["assistant=unavailable", "unavailable"],
  ]) is(`Was RED: ${query}`, (await shows(away("https://marktmorgen.com", studioPath(store, query)).headers.get("Location")!))(title), true);
  is("and never that something did", (await shows(studioPath(store, "billing=on")))("You are subscribed"), false);
  for (const [name, value] of secrets) if (value !== undefined) process.env[name] = value;

  part("Back from Stripe's payment page, which nothing of ours signs");
  const back = await shows(studioPath(store, "billing=canceled"));
  is("said without a claim about a charge", [back("You left the payment page"), back("Nothing was started")], [true, false]);
  const editor = readFileSync("components/store-assistant-editor.tsx", "utf8");
  is("nor by the assistant's box", /canceled: "([^"]+)"/.exec(editor)?.[1], "You left the payment page. If you did not pay there, nothing was started and nothing was charged.");
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
