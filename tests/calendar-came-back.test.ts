/**
 * The creator's booking calendar, for a buyer who was deleted from the store and later booked a call again: the call
 * was shown with no name and no address (#6018). The real feed route, with a stand-in for Stripe and the in-memory
 * Redis. Synthetic only.
 */
import { NextRequest } from "next/server";
import { GET } from "@/app/api/store/calendar/[token]/route";
import { newFeedToken } from "@/lib/calendar-sync";
import { claimHandle, ensureListId, ensureStatsId, setStripeAccount, storeForEmail } from "@/lib/store";
import { suppressedKey, suppressionPrint } from "@/lib/suppression";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

process.env.STRIPE_SECRET_KEY = "sk_test_calendar_stand_in";
const OWNER = "came-back@example.com", NOW = Math.floor(Date.now() / 1000), DAY = 86_400, DELETED = NOW - 10 * DAY;
type Booked = { email: string; name: string; opened: unknown };
let booked: Booked[] = [];
globalThis.fetch = (async (input: string | URL | Request) => {
  const list = (data: unknown[]) => Response.json({ object: "list", data, has_more: false });
  if (!new URL(String(input)).pathname.endsWith("/checkout/sessions")) return list([]);
  return list(booked.map((one, i) => ({
    id: `cs_test_cameback${i}`, status: "complete", payment_status: "paid", amount_total: 5_000, currency: "usd", created: one.opened, payment_intent: `pi_cameback${i}`,
    customer_details: { email: one.email, name: one.name }, metadata: { kind: "call", store: "cameback", product: "p1", start: String((NOW + (i + 1) * DAY) * 1000), end: String((NOW + (i + 1) * DAY + 1_800) * 1000), tz: "UTC" },
  })));
}) as typeof fetch;

async function main(): Promise<void> {
  await claimHandle(OWNER, "cameback", "Came back", "");
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setStripeAccount(OWNER, "acct_cameback000001", true);
  const store = (await storeForEmail(OWNER))!, listId = store.listId as string;
  const real = redis.pipeline.bind(redis);
  /** The feed made anew for these bookings: its answer, whom it says is booked, and whether its copy is kept. */
  const feed = async (rows: Booked[], meanwhile?: () => Promise<unknown>) => {
    booked = rows;
    for (const suffix of ["", ":a", ":c", ":r"]) await real([["DEL", `nl:cal:builds:${store.statsId}:${new Date().toISOString().slice(0, 10)}${suffix}`]]);
    await real([["DEL", `nl:cal:out:${store.statsId}`, `nl:cal:pace:${store.statsId}`]]);
    const token = ((await newFeedToken(store)).subscribeUrl ?? "").split("/").pop() as string;
    if (meanwhile) redis.pipeline = (async (list: (string | number)[][]) => {
      if (String(list[0]?.[1]).includes("marktmorgen:calendar-copy:")) await meanwhile();
      return real(list);
    }) as typeof redis.pipeline;
    const answer = await GET(new NextRequest(`https://marktmorgen.test/api/store/calendar/${token}`), { params: Promise.resolve({ token }) });
    redis.pipeline = real;
    const text = (await answer.text()).replace(/\r\n /g, "");
    const copies = (await real([["EXISTS", `nl:cal:out:${store.statsId}`]]))[0];
    return [answer.status, [...text.matchAll(/Booked by:\\n(.*?)\\n/g)].map((line) => line[1]), copies];
  };
  const deleted = (at: unknown) => real([["DEL", suppressedKey(listId)], ["HSET", suppressedKey(listId), suppressionPrint(listId, "ana@example.com"), at as string]]);
  const ana = (opened: unknown) => ({ email: "ana@example.com", name: "Ana", opened }), ben = { email: "ben@example.com", name: "Ben", opened: NOW - DAY };
  const ANA = "Ana <ana@example.com>", BEN = "Ben <ben@example.com>", NOBODY = "A buyer whose details were deleted";

  part("Deleted, and booked again later");
  await deleted(DELETED);
  is("the later call names its buyer, and the copy is kept", await feed([ana(DELETED + 61), ben]), [200, [ANA, BEN], 1]);
  is("the call from before the deletion stays unnamed beside it", await feed([ana(DELETED - DAY), ana(DELETED + 61)]), [200, [NOBODY, ANA], 1]);

  part("Nobody is named on a doubt");
  for (const after of [0, 1, 60]) is(`booked ${after} seconds after the deletion, by two clocks`, await feed([ana(DELETED + after)]), [200, [NOBODY], 1]);
  is("booked before it", await feed([ana(DELETED - 1)]), [200, [NOBODY], 1]);
  is("no second of the booking", await feed([ana(undefined)]), [200, [NOBODY], 1]);
  for (const at of ["soon", "", "1.5"]) {
    await deleted(at);
    is(`a deletion whose second does not read: ${JSON.stringify(at)}`, await feed([ana(NOW)]), [200, [NOBODY], 1]);
  }

  part("Each person's own deletion");
  await deleted(NOW - DAY / 2);
  is("one deleted after the other's booking, and before their own", await feed([ben, ana(NOW)]), [200, [BEN, ANA], 1]);

  part("Deleted again while the file is made");
  await deleted(DELETED);
  is("nothing is answered and no copy kept", await feed([ana(DELETED + 61), ben], () => deleted(NOW)), [503, [], 0]);
  await deleted(DELETED);
  is("nor for a deletion in the last second that could be older", await feed([ana(NOW - DAY)], () => deleted(NOW - DAY - 60)), [503, [], 0]);
  await deleted(DELETED);
  is("nor with one call from before and one after it", await feed([ana(DELETED + 61), ana(NOW + 5)], () => deleted(NOW)), [503, [], 0]);
  await real([["DEL", suppressedKey(listId)]]);
  is("nor for a first deletion", await feed([ana(NOW - DAY), ben], () => deleted(NOW)), [503, [], 0]);
  done();
}

main().catch((error) => { console.error(error); process.exit(1); });
