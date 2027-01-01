/**
 * What pressing the store page's sign-up confirmation costs in database commands, over the whole route and what it does
 * after its answer, against JOIN_CONFIRM_COMMANDS (lib/store-join.ts), which the access email that carried the link
 * pays for (tests/plan-cost-registry.ts). Every command and every redis.call inside a script counts, as Upstash bills
 * them. A workflow's run that starts is left out at its own price (lib/flow-limits.ts RUN_START_COMMANDS), and so is
 * what a store that connected it pays by itself: the delivery to its webhooks, its email platform and its ad platforms.
 * Another round of the write, when the contact changed meanwhile, is paid by a public request of its own (lib/contacts.ts).
 * Synthetic only (in-memory Redis stand-in, no email sent).
 */
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { readLeads } from "@/lib/affiliate-leads";
import { NO_AFFILIATES } from "@/lib/affiliate-setting";
import { claimHandle, ensureListId, ensureStatsId, setAffiliateSetting, setMailSettings, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { leadsKey, parseContact } from "@/lib/contacts";
import { DAILY_RUNS_BY_TIER, MAX_FLOWS, RUN_START_COMMANDS } from "@/lib/flow-limits";
import { saveFlow, setFlowActive } from "@/lib/flows";
import { joinWords } from "@/lib/buyer-words/join";
import { JOIN_CONFIRM_COMMANDS } from "@/lib/store-join";
import { dataUsed, noteData } from "@/lib/store-data";
import { contentRoomFor } from "@/lib/store-data-rules";
import { suppressCommand } from "@/lib/suppression";
import { POST } from "@/app/api/store/join/confirm/route";
import { afterTasks } from "./next-server-after-world";
import { answering } from "./security/next-headers";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";

type Commands = (string | number)[][];
const OWNER = "join-cost-owner@example.com";
const FORM = "costform01";
const AFFILIATE = "a1b2c3d4e5f6";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const real = redis.pipeline.bind(redis);

/** A sign-up link as askToJoin leaves it (lib/store-join.ts), asked from a form. */
function link(store: Store, email: string, affiliate = ""): string {
  const token = randomBytes(24).toString("hex");
  redis.run(["SET", `nl:join:t:${sha(`nimbus-join:${token}`)}`, JSON.stringify({ s: store.statsId, h: store.handle, e: email, at: new Date().toISOString(), k: true, f: FORM, ...(affiliate ? { a: affiliate } : {}) }), "EX", 604_800]);
  return token;
}

/** One press through the real route, with the work it leaves for after its answer: what it bills, but for the runs that start. */
async function press(token: string): Promise<{ status: string; bill: number; started: number }> {
  let commands = 0;
  const started = new Set<string>();
  redis.pipeline = (async (sent: Commands) => {
    commands += sent.length;
    for (const c of sent) {
      const run = c[0] === "SET" || c[0] === "HSET" ? /^nl:wf:run:([^:]+):/.exec(String(c[1])) : null;
      if (run) started.add(run[1]);
    }
    return real(sent);
  }) as typeof redis.pipeline;
  const inside = redis.scriptCalls;
  try {
    afterTasks.length = 0;
    const form = new FormData();
    form.set("token", token);
    const request = new NextRequest("https://marktmorgen.com/api/store/join/confirm", { method: "POST", body: form, headers: { "x-forwarded-for": "198.51.100.7" } });
    answering(request);
    const response = await POST(request);
    for (const task of afterTasks) await (task as () => Promise<unknown>)();
    const bill = commands + redis.scriptCalls - inside - started.size * RUN_START_COMMANDS;
    return { status: new URL(response.headers.get("Location")!).searchParams.get("status") ?? "", bill, started: started.size };
  } finally {
    redis.pipeline = real as typeof redis.pipeline;
    answering(null);
  }
}

async function main(): Promise<void> {
  redis.clear();
  globalThis.fetch = (async () => new Response(JSON.stringify({ object: "list", data: [], has_more: false }))) as typeof fetch;
  await claimHandle(OWNER, "joincost", "Join Cost", "");
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_JoinCost001", subscriptionId: "sub_JoinCost001", active: true, tier: "scale", trialEnds: 0, period: paidPeriod() });
  await setMailSettings(OWNER, { fromName: "Join Cost", address: "1 Main St, Portland, OR 97201" });
  const store = (await storeForEmail(OWNER))!;
  const made = await saveFlow(store, { name: "Joined", trigger: "joined", steps: [{ delayHours: 0, subject: "Hello", body: "Hello." }] });
  if (!made.ok) throw new Error(`no workflow: ${made.reason}`);
  await setFlowActive(store, made.flows[0].id, true);
  const [flow] = JSON.parse(String(redis.run(["GET", `nl:mail:flows:${store.listId}`]))) as Record<string, unknown>[];
  /** As many workflows as a store may keep, all on: one for anybody who joins, the rest for the form the links were asked from. */
  const flows = Array.from({ length: MAX_FLOWS }, (_, i) => (i ? { ...flow, id: `costflow${String(i).padStart(2, "0")}`, name: `Form ${i}`, trigger: "form", formId: FORM } : flow));
  redis.run(["SET", `nl:mail:flows:${store.listId}`, JSON.stringify(flows)]);
  const agreed = (email: string) => parseContact(redis.run(["HGET", leadsKey(store.listId!), email]))?.agreed;

  part(`A press spends at most the ${JOIN_CONFIRM_COMMANDS} commands that its link's email pays for, with every workflow on`);
  const first = await press(link(store, "new@example.com"));
  is("(control) somebody new: joined, and every workflow started", [first.status, agreed("new@example.com"), first.started], ["joined", true, MAX_FLOWS]);
  is(`somebody new: ${first.bill}`, first.bill <= JOIN_CONFIRM_COMMANDS, true);
  const again = await press(link(store, "new@example.com"));
  is("(control) somebody already on the list, who asks again: joined, and nothing starts", [again.status, again.started], ["joined", 0]);
  is(`somebody already in every workflow: ${again.bill}`, again.bill <= JOIN_CONFIRM_COMMANDS, true);
  // Deleted an hour ago: the print on the list, which the press's own yes lifts.
  redis.run(suppressCommand(store.listId!, "back@example.com", Math.floor(Date.now() / 1000) - 3_600));
  const back = await press(link(store, "back@example.com"));
  is("(control) somebody who comes back after being deleted: joined", [back.status, agreed("back@example.com")], ["joined", true]);
  is(`somebody who comes back after being deleted: ${back.bill}`, back.bill <= JOIN_CONFIRM_COMMANDS, true);

  part("With every workflow on and none that can start");
  // Each is refused once its turn came, and what that takes is in no run's price. Dearest with a person who was deleted
  // before and whom an affiliate brought, in a store that pays for each sign-up.
  await setAffiliateSetting(OWNER, { ...NO_AFFILIATES, enabled: true, lead: { kind: "signup", cents: 300, hold: 14, daily: 5, budget: 10_000 } });
  const kept = { id: AFFILIATE, email: "ana@example.com", code: "ana", status: "approved", appliedAt: Date.now() - 86_400_000, decidedAt: 1, note: "" };
  redis.run(["HSET", `nl:aff:${store.statsId}:people`, AFFILIATE, JSON.stringify(kept)]);
  redis.run(["HSET", `nl:aff:${store.statsId}:codes`, "ana", AFFILIATE]);
  const brought = async (email: string) => {
    redis.run(suppressCommand(store.listId!, email, Math.floor(Date.now() / 1000) - 3_600));
    const paying = (await storeForEmail(OWNER))!;
    const result = await press(link(paying, email, AFFILIATE));
    return { ...result, lead: (await readLeads(paying)).some((one) => one.email === email) };
  };
  const today = `nl:wf:day:${store.listId}:${new Date().toISOString().slice(0, 10)}`;
  redis.run(["HSET", today, "started", DAILY_RUNS_BY_TIER.scale]);
  const spent = await brought("spent@example.com");
  is("(control) the day's runs are spent: joined, the affiliate credited, and nothing starts", [spent.status, spent.lead, spent.started], ["joined", true, 0]);
  is(`the day's runs are spent: ${spent.bill}`, spent.bill <= JOIN_CONFIRM_COMMANDS, true);
  redis.run(["DEL", today]);
  await noteData(store, [{ slot: "test:full", bytes: contentRoomFor(store) - (await dataUsed(store))!.used - 4_000 }]);
  const full = await brought("full@example.com");
  is("(control) room for the address and for no run: joined, the affiliate credited, and nothing starts", [full.status, full.lead, full.started], ["joined", true, 0]);
  is(`room for the address and for no run: ${full.bill}`, full.bill <= JOIN_CONFIRM_COMMANDS, true);

  await noteData(store, [{ slot: "test:full", bytes: 0 }]);

  part("A link works once");
  const token = link(store, "once@example.com");
  is("pressed twice, the second finds nothing to spend", [(await press(token)).status, (await press(token)).bill], ["joined", 1]);

  part("What is priced and what is said");
  is("the press is in the price of an access email", /transactional: PER_EMAIL \+ \([^)]*\bJOIN_CONFIRM_COMMANDS\b[^)]*\) \* COMMAND/.test(readFileSync("tests/plan-cost-registry.ts", "utf8")), true);
  is("what is said of a link that does not read is true of one used, ended or cut short", joinWords("en").notices.expired, { title: "This link does not work", body: "A confirmation link works once, for 7 days. If you have not confirmed yet, sign up again from the store's page; it takes a few seconds." });
  done();
}
main().catch((error) => { console.error(error); process.exit(1); });
