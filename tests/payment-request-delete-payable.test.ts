/**
 * An ended request whose payment page the buyer had opened can still be paid for a while (PAGE_OUTLIVES_MS,
 * lib/payment-request-store.ts). The creator could delete it in that time, and the buyer's money then arrived for a
 * request no record named: no receipt, and no paid request in the studio. Real store and route; no Stripe call.
 */
import { NextRequest } from "next/server";
import { POST } from "@/app/api/store/payment-requests/route";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { claimHandle, ensureStatsId, ensureStoreId, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { readDraft } from "@/lib/payment-request-rules";
import { PAGE_OUTLIVES_MS, cancelRequest, changeRequest, createRequest, deleteRequest, readRequest } from "@/lib/payment-request-store";
import { releaseLock, takeLock } from "@/lib/redis-lock";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";

globalThis.fetch = (async () => new Response(JSON.stringify({ object: "list", data: [], has_more: false }), { status: 200 })) as typeof fetch;
const realNow = Date.now.bind(Date);

async function main(): Promise<void> {
  redis.clear();
  process.env.STRIPE_SECRET_KEY = "sk_test_payreq_payable_only";
  const owner = "payable-owner@example.com";
  await claimHandle(owner, "payable", "Payable Shop", "");
  await ensureStatsId(owner);
  await ensureStoreId(owner);
  await setStripeAccount(owner, "acct_1Reqpayable00", true);
  await setSubscription(owner, { customerId: "cus_payable01", subscriptionId: "sub_payable01", active: true, tier: "creator", period: paidPeriod() });
  const store = (await storeForEmail(owner))!;
  const now = Date.now();
  let made = 0;
  /** A request, with the buyer's payment page opened on it when `paged`. */
  const request = async (paged: boolean) => {
    made += 1;
    const draft = readDraft({ email: `client${made}@example.com`, name: "Dana", lines: [{ text: "Coaching", quantity: 1, amount: "480" }], note: "", dueDate: "", autoReminders: 0, consent: true }, "usd", now);
    if (!draft.ok) throw new Error("no draft");
    const created = await createRequest(store, draft.draft, now);
    if (!created.ok) throw new Error(`no request: ${created.reason}`);
    const { id, expiresAt } = created.request;
    if (paged) await changeRequest(store, id, (current) => ({ next: { ...current, session: `cs_test_payable${made}`, sessionAt: now }, answer: "kept" as const }), now);
    return { id, ends: expiresAt };
  };
  const there = async (id: string) => (await readRequest(id)) !== null;

  part("Its page was opened, and it ended less than an hour ago");
  const paged = await request(true);
  is("at its last moment it is not deleted", [await deleteRequest(store, paged.id, paged.ends), await there(paged.id)], ["payable", true]);
  is("nor a moment before the hour is over", [await deleteRequest(store, paged.id, paged.ends + PAGE_OUTLIVES_MS - 1), await there(paged.id)], ["payable", true]);

  const held = await takeLock(`nl:payreq:w:${paged.id}`, 10, 0);
  is("said without waiting for a change that holds the request", await deleteRequest(store, paged.id, paged.ends).catch(() => "waited"), "payable");
  await releaseLock(held);

  part("The studio says why, and when it can be deleted");
  Date.now = () => paged.ends + 60_000;
  await setSubscription(owner, { customerId: "cus_payable01", subscriptionId: "sub_payable01", active: true, tier: "creator", period: paidPeriod() });
  const token = await openSession(owner);
  const response = await POST(new NextRequest("https://local.example/api/store/payment-requests", {
    method: "POST",
    headers: { host: "local.example", origin: "https://local.example", "content-type": "application/json", cookie: `${SESSION_COOKIE}=${token}` },
    body: JSON.stringify({ action: "delete", id: paged.id }),
  }));
  const said = (await response.json()) as { ok: boolean; error?: string; message?: string };
  Date.now = realNow;
  is("409, not deleted", [response.status, said.ok, said.error, said.message?.includes("one hour after it ended"), await there(paged.id)], [409, false, "payable", true, true]);

  part("(control) Deleted as before");
  is("an hour after it ended", [await deleteRequest(store, paged.id, paged.ends + PAGE_OUTLIVES_MS), await there(paged.id)], ["deleted", false]);
  const plain = await request(false);
  is("no page was ever opened: at once", await deleteRequest(store, plain.id, plain.ends), "deleted");
  const open = await request(true);
  is("still open: cancel it first", await deleteRequest(store, open.id, now), "open");
  await cancelRequest(store, open.id, now);
  is("canceled: at once", await deleteRequest(store, open.id, now), "deleted");

  part("The page is opened between the first reading and the lock");
  const late = await request(false);
  const real = redis.pipeline.bind(redis);
  let seen = 0;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    const replies = await real(commands);
    if (seen === 0 && commands.length === 1 && commands[0][0] === "GET" && String(commands[0][1]) === `nl:payreq:r:${late.id}`) {
      seen = 1;
      await changeRequest(store, late.id, (current) => ({ next: { ...current, session: "cs_test_payablelate", sessionAt: now }, answer: "kept" as const }), now);
    }
    return replies;
  }) as typeof redis.pipeline;
  is("read again under the lock, and kept", [await deleteRequest(store, late.id, late.ends), seen], ["payable", 1]);
  redis.pipeline = real;
  is("(it is there)", await there(late.id), true);
  done();
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
