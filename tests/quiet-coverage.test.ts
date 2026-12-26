import { checkQuiet, isQuiet, saleTimes } from "@/lib/quiet-sales";
import { type Store, claimHandle, ensureStoreId, renameHandle, storeForEmail } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { done, is } from "./check";

process.env.STRIPE_SECRET_KEY = "sk_test_quiet_coverage";
process.env.RESEND_API_KEY = "re_test_quiet_coverage";
process.env.NIMBUS_DATA_KEY = "a-local-key-for-tests-only-0123456789abcdef";
const now = Date.UTC(2026, 9, 20, 12);
const day = 86_400_000;
const bare = { handle: "harbor", previousHandles: [], name: "Harbor", email: "owner@example.com", stripeAccountId: "acct_test", subscriptionActive: true } as unknown as Store;
let store = bare;
// The stretch's mark is taken only while the store is live (claimWhileStoreLive, Codex L-20261120-1852): each
// notification case starts from the store's identity kept, its other fields as before.
async function seed() {
  redis.clear();
  await claimHandle("owner@example.com", "harbor", "Harbor", "");
  await ensureStoreId("owner@example.com");
  store = { ...bare, sid: (await storeForEmail("owner@example.com"))!.sid } as Store;
}
let pages: unknown[] = [];
let calls = 0;
let emails = 0;
let fail = false;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  if (url.hostname === "api.resend.com") { emails++; return new Response('{"id":"test"}'); }
  if (fail) return new Response('{}', { status: 500 });
  return new Response(JSON.stringify(pages[Math.min(calls++, pages.length - 1)]));
}) as typeof fetch;
const paid = (id: string, at: number) => ({ id, created: at / 1000, status: "complete", payment_status: "paid", metadata: { store: "harbor" } });
async function read(list: unknown[]) { pages = list; calls = 0; return saleTimes(store, now); }
async function main() {
  is("confirmed empty history stays empty", await read([{ data: [], has_more: false }]), []);
  is("missing history stays unavailable", await read([{ has_more: false }]), null);
  is("missing pagination state stays unavailable", await read([{ data: [] }]), null);
  is("empty page with more results stays unavailable", await read([{ data: [], has_more: true }]), null);
  is("missing cursor stays unavailable", await read([{ data: [paid("", now - 20 * day)], has_more: true }]), null);
  is("paid checkout without its date stays unavailable", await read([{ data: [{ ...paid("cs_1", now), created: null }], has_more: false }]), null);
  is("capped history stays unavailable", await read([{ data: [paid("cs_1", now - 20 * day)], has_more: true }]), null);
  is("history cap remains three calls", calls, 3);
  is("complete third page is available", await read([
    { data: [paid("cs_1", now - 20 * day)], has_more: true },
    { data: [paid("cs_2", now - 30 * day)], has_more: true },
    { data: [paid("cs_3", now - 40 * day)], has_more: false },
  ]), [now - 20 * day, now - 30 * day, now - 40 * day]);
  is("other stores and unpaid sessions excluded", await read([{ data: [paid("cs_1", now - day), { ...paid("cs_2", now - day), payment_status: "unpaid" }, { ...paid("cs_3", now - day), metadata: { store: "elsewhere" } }], has_more: false }]), [now - day]);
  const times = Array.from({ length: 30 }, (_, i) => now - (20 + i) * day);
  is("complete quiet history still qualifies", isQuiet(times, now).quiet, true);
  await seed(); pages = [{ data: times.map((at, i) => paid(`cs_${i}`, at)), has_more: true }]; calls = 0;
  is("partial reading skips notification", await checkQuiet(store, now), "skipped");
  is("no email from partial history", emails, 0);
  await seed(); fail = true;
  is("provider failure skips notification", await checkQuiet(store, now), "skipped");
  is("no email from provider failure", emails, 0);
  fail = false;
  await seed(); pages = [{ data: times.map((at, i) => paid(`cs_${i}`, at)), has_more: false }]; calls = 0;
  is("complete quiet reading sends notification", await checkQuiet(store, now), "sent");
  is("exactly one mocked email", emails, 1);
  is("daily deduplication retained", await checkQuiet(store, now), "seen");
  await renameHandle("owner@example.com", "harbor-kitchen");
  store = { ...store, handle: "harbor-kitchen", previousHandles: ["harbor"] };
  calls = 0;
  is("the same quiet stretch is not written about again under a new address", [await checkQuiet(store, now + day), emails], ["fine", 1]);
  // A stretch told about before its mark was kept by the store's id: the mark is under the address of that day.
  const last = Math.max(...times);
  for (const at of ["harbor-kitchen", "harbor"]) {
    await redis.pipeline([["DEL", `nl:quiet:sent:${store.sid}:${last}`, `nl:quiet:sent:harbor-kitchen:${last}`, `nl:quiet:sent:harbor:${last}`], ["SET", `nl:quiet:sent:${at}:${last}`, "1"]]);
    calls = 0;
    is(`nor one told about under ${at} before the mark was the store's own`, [await checkQuiet(store, now + (at === "harbor" ? 2 : 3) * day), emails], ["fine", 1]);
  }
  // The address let go of since keeps counting (Store.releasedHandles).
  calls = 0;
  is("nor once that address is let go", [await checkQuiet({ ...store, previousHandles: [], releasedHandles: ["harbor"] }, now + 5 * day), emails], ["fine", 1]);
  await redis.pipeline([["DEL", `nl:quiet:sent:harbor:${last}`]]);
  const real = redis.pipeline;
  redis.pipeline = (async (commands: (string | number)[][]) => (commands[0]?.[0] === "MGET" && String(commands[0][1]).startsWith("nl:quiet:sent:") ? ["?"] : real.call(redis, commands))) as typeof redis.pipeline;
  calls = 0;
  is("old marks that do not read: nothing is sent", [await checkQuiet(store, now + 4 * day), emails], ["skipped", 1]);
  redis.pipeline = real;
  done();
}
main().catch(error => { console.error(error); process.exit(1); });
