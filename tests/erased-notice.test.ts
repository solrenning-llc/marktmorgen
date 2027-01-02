/**
 * The buyers page said "That person was deleted from your store" to whoever opened it with ?erased=1, with nobody deleted
 * (#4400). What the address carries is now sealed by the deletion itself, for that store and for an hour.
 *
 * The real page and route; the session and the erasure are stand-ins (tests/erased-notice-world.ts). Made-up people.
 */
import { NextRequest } from "next/server";
import type { ReactNode } from "react";
import { POST } from "@/app/api/store/person/route";
import StudioPeoplePage from "@/app/studio/people/page";
import { findToken } from "@/lib/buyer-profile";
import { erasedNotice } from "@/lib/erased-notice";
import { claimHandle, ensureStatsId, ensureStoreId, storeForEmail, type Store } from "@/lib/store";
import { done, is, part } from "./check";
import { world } from "./erased-notice-world";
import { store as redis } from "./redis-stub";
import { answering } from "./security/next-headers";

/** The words of the page itself, without its parts that read Stripe. */
function words(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(words).join("");
  const children = (node as { props?: { children?: ReactNode } } | null)?.props?.children;
  return children === undefined ? "" : words(children);
}
/** Whether the page at this address says that a person was deleted, and that Discord kept a role. */
async function says(href: string): Promise<[boolean, boolean]> {
  answering(new Request("https://marktmorgen.com/studio/people"));
  const query = Object.fromEntries(new URL(href, "https://marktmorgen.com").searchParams);
  const text = words(await StudioPeoplePage({ searchParams: Promise.resolve(query) }));
  return [text.includes("That person was deleted from your store"), text.includes("Discord would not take back every role")];
}
async function shop(name: string): Promise<Store> {
  const owner = `${name}@example.com`;
  await claimHandle(owner, name, name, "");
  await ensureStoreId(owner);
  await ensureStatsId(owner);
  return (await storeForEmail(owner))!;
}
/** Presses Delete on a buyer's page, and gives the address that the page goes to next. */
async function erase(): Promise<string | null> {
  const token = await findToken(world.store!, "ann@example.com");
  const answer = await POST(new NextRequest("https://marktmorgen.com/api/store/person", { method: "POST", body: JSON.stringify({ action: "erase", token, confirm: "DELETE" }) }));
  return ((await answer.json()) as { href?: string }).href ?? null;
}

async function main(): Promise<void> {
  process.env.STRIPE_SECRET_KEY = "sk_test_a_stand_in_key_for_tests_only";
  redis.clear();
  const [mine, other] = [await shop("erasedone"), await shop("erasedtwo")];
  world.store = mine;

  part("An address nobody was deleted for");
  is("?erased=1 says nothing", await says("/studio/people?erased=1&discord=1"), [false, false]);
  is("nor does the plain page", await says("/studio/people"), [false, false]);

  part("After a deletion");
  const href = (await erase())!;
  is("the page it goes to says so", await says(href), [true, false]);
  is("and no Discord sentence can be added to it", await says(`${href}&discord=1`), [true, false]);
  world.notes = ["discord-roles"];
  is("a role that Discord kept is said", await says((await erase())!), [true, true]);
  world.ok = false;
  is("a deletion that did not finish gives no such address", await erase(), null);

  part("Only for that store, and for an hour");
  const ago = (seconds: number) => `/studio/people?erased=${erasedNotice(mine, false, Date.now() - seconds * 1000)}`;
  is("59 minutes on it still says so", await says(ago(3_540)), [true, false]);
  is("61 minutes on it says nothing", await says(ago(3_660)), [false, false]);
  world.store = other;
  is("nor in another store", await says(href), [false, false]);

  part("With no key to seal with");
  world.ok = true;
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.NIMBUS_DATA_KEY;
  const bare = await erase();
  is("the deletion still answers", bare, `/studio/people?store=${world.store.sid}&erased=`);
  is("and its page says nothing", await says(bare!), [false, false]);
  done();
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
