/**
 * What pressing the store page's sign-up confirmation costs in database commands, over the whole route, against what
 * pays for it (review of #6147; as tests/waitlist-confirm-cost.test.ts). The press (app/api/store/join/confirm/
 * route.ts) reads its link and the store, then confirmJoin reads the link again, takes JOIN_CONFIRM_UNITS of the
 * store's public requests, signs the address up, deletes the link and takes a CRM deletion mark away; the route then
 * reads the workflows and the contact for each of two moments (joining, and the form it was asked from), and, after
 * its answer, the webhooks' and the email platform's settings.
 *
 * Each public request the press takes pays for a page's commands (COMMANDS.laterPage + laterCount); the page the button
 * is on takes none. A script is one command and every redis.call it makes, as Upstash bills them. The sign-up counts at
 * its figure, CONTACT_COMMANDS_MOST.upsertPublic.
 *
 * Left out of the figure is what a sign-up sets off, here as from the other moments that set it off: the data room's
 * charge, the Path lead, an affiliate's lead, the delivery to the creator's webhooks, email platform and ad platforms
 * (the figure has the reading of the first two's settings), and the tries to start workflows, counted apart below. Of a
 * workflow, only a run that starts, with its first step, is priced (lib/flow-limits.ts RUN_START_COMMANDS): the claim,
 * the day's count of runs, a start refused by that count, and the two commands that find somebody already in it are on
 * no line (#6346).
 * Synthetic only (in-memory Redis stand-in, no email sent).
 */
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { claimHandle, ensureListId, ensureStatsId, setMailSettings, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { CONTACT_COMMANDS_MOST, CONTACT_FENCED_WRITE_CALLS, leadsKey, parseContact } from "@/lib/contacts";
import { saveFlow, setFlowActive } from "@/lib/flows";
import { joinWords } from "@/lib/buyer-words/join";
import { LANGUAGE_CODES } from "@/lib/store-language";
import { readJoinToken } from "@/lib/store-join";
import { suppressCommand } from "@/lib/suppression";
import { SHARE_BATCH } from "@/lib/traffic-rules";
import { takePublicRequest } from "@/lib/traffic";
import { POST } from "@/app/api/store/join/confirm/route";
import { afterTasks } from "./next-server-after-world";
import { answering } from "./security/next-headers";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
import { COMMANDS } from "./traffic-cost";
import { done, is, part } from "./check";

type Commands = (string | number)[][];
const OWNER = "join-cost-owner@example.com";
const FORM = "costform01";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const real = redis.pipeline.bind(redis);
/** MARK_RETURNED's calls (lib/crm.ts, personReturned), read off its text. */
const returnedCalls = ((readFileSync("lib/crm.ts", "utf8").match(/export const MARK_RETURNED = `([\s\S]*?)`;/)?.[1] ?? "").match(/redis\.call\(/g) ?? []).length;
const WORKFLOW_RUN = /^nl:(mail:enr:|wf:)/;

/** Commands as Upstash bills them, each kind apart. */
type Bill = { press: number; signUp: number; taken: number; counting: number; runs: number; started: string[] };
function add(bill: Bill, commands: Commands): void {
  for (const c of commands) {
    const head = String(c[1] ?? "");
    if (c[0] === "INCRBY" && head.startsWith("nl:traffic:r:")) bill.taken += Number(c[2]);
    // A workflow's run for one person, written once when it starts: which workflow it is of.
    const run = c[0] === "SET" || c[0] === "HSET" ? /^nl:wf:run:([^:]+):/.exec(head) : null;
    if (run && !bill.started.includes(run[1])) bill.started.push(run[1]);
    if (head.startsWith("nl:traffic:")) bill.counting += 1; // also in `press`, below
    if (head.startsWith("nl:store:leads:") && c.length === 3 && commands.length === 1) bill.press += 1;
    else if (head.startsWith("nl:store:leads:") || head.startsWith("nl:erased:")) bill.signUp += 1;
    else if (c[0] !== "EVAL" && WORKFLOW_RUN.test(head)) bill.runs += 1;
    else if (c[0] !== "EVAL") bill.press += 1;
    else if (head.startsWith("-- marktmorgen:contact-fenced-write-if:")) bill.signUp += 1 + CONTACT_FENCED_WRITE_CALLS;
    else if (head.startsWith("-- marktmorgen:crm-erased-returned:")) bill.press += 1 + returnedCalls;
    else if (head.startsWith("-- marktmorgen:flow-queued:")) bill.runs += 1;
    else if (head.startsWith("-- marktmorgen:store-data:") || head.startsWith("-- marktmorgen:path-lead-count:")) continue;
    else bill.press += 1000; // a script this test does not know is not free
  }
}

/** A sign-up link as askToJoin leaves it (lib/store-join.ts), asked from a form. */
function link(store: Store, email: string): string {
  const token = randomBytes(24).toString("hex");
  redis.run(["SET", `nl:join:t:${sha(`nimbus-join:${token}`)}`, JSON.stringify({ s: store.statsId, h: store.handle, e: email, at: new Date().toISOString(), k: true, f: FORM }), "EX", 604_800]);
  return token;
}

function asked(token: string): NextRequest {
  const form = new FormData();
  form.set("token", token);
  return new NextRequest("https://marktmorgen.com/api/store/join/confirm", { method: "POST", body: form, headers: { "x-forwarded-for": "198.51.100.7" } });
}

/** One press through the real route, with the work it leaves for after its answer. */
async function press(token: string, answered: (commands: Commands, replies: unknown[]) => unknown[] = (_, replies) => replies, meanwhile: (commands: Commands) => void = () => {}): Promise<Bill & { status: string }> {
  const bill: Bill = { press: 0, signUp: 0, taken: 0, counting: 0, runs: 0, started: [] };
  redis.pipeline = (async (commands: Commands) => {
    add(bill, commands);
    meanwhile(commands);
    return answered(commands, await real(commands));
  }) as typeof redis.pipeline;
  try {
    afterTasks.length = 0;
    const request = asked(token);
    answering(request);
    const response = await POST(request);
    for (const task of afterTasks) await (task as () => Promise<unknown>)();
    return { ...bill, status: new URL(response.headers.get("Location")!).searchParams.get("status") ?? "" };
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
  await setSubscription(OWNER, { customerId: "cus_JoinCost001", subscriptionId: "sub_JoinCost001", active: true, tier: "pro", trialEnds: 0, period: paidPeriod() });
  await setMailSettings(OWNER, { fromName: "Join Cost", address: "1 Main St, Portland, OR 97201" });
  let store = (await storeForEmail(OWNER))!;
  const made = await saveFlow(store, { name: "Joined", trigger: "joined", steps: [{ delayHours: 0, subject: "Hello", body: "Hello." }] });
  if (!made.ok) throw new Error(`no workflow: ${made.reason}`);
  await setFlowActive(store, made.flows[0].id, true);
  // The same again, started by the form the links below were asked from.
  const flows = JSON.parse(String(redis.run(["GET", `nl:mail:flows:${store.listId}`]))) as Record<string, unknown>[];
  redis.run(["SET", `nl:mail:flows:${store.listId}`, JSON.stringify([flows[0], { ...flows[0], id: "costflow02", name: "Form", trigger: "form", formId: FORM }])]);
  const both = [String(flows[0].id), "costflow02"].sort();
  store = (await storeForEmail(OWNER))!;
  const page = COMMANDS.laterPage + COMMANDS.laterCount;
  const row = (email: string) => parseContact(redis.run(["HGET", leadsKey(store.listId!), email]));
  /** Deleted an hour ago: the print on the list, which the press's own yes lifts. */
  const deleted = (email: string) => void redis.run(suppressCommand(store.listId!, email, Math.floor(Date.now() / 1000) - 3_600));

  part("a press stays inside what pays for it: the requests it takes");
  const fenced = (commands: Commands) => String(commands[0]?.[1]).startsWith("-- marktmorgen:contact-fenced-write-if:");
  const odd = (commands: Commands, replies: unknown[]) => (fenced(commands) ? ["odd"] : replies);
  const nothing = () => {};
  for (const [what, email, before, answered] of [
    ["somebody new", "new@example.com", nothing, undefined],
    ["somebody who comes back after being deleted", "back@example.com", deleted, undefined],
    ["the same, with the write's answer unknown and read back", "odd@example.com", deleted, odd],
  ] as const) {
    before(email);
    const token = link(store, email);
    // The dearest count of a request: the first of its window (an EXPIRE more) and the tenth of its connection, which
    // writes the connection's share (two commands more).
    answering(asked(token));
    let earlier = 0;
    while (earlier < SHARE_BATCH - 1 && (await takePublicRequest(store, "public"))) earlier += 1;
    answering(null);
    redis.run(["DEL", ...redis.keys().filter((key) => key.startsWith("nl:traffic:r:"))]);
    const bill = await press(token, answered);
    const paid = bill.taken * page;
    is(`(control) ${what}: joined, on the list, with both workflows started`, [bill.status, row(email)?.agreed, [...bill.started].sort()], ["joined", true, both]);
    is(`${what}: the press takes two requests, counted at their dearest`, [bill.taken, bill.counting], [2, 4]);
    is(`${what}: the sign-up (${bill.signUp}) is inside its figure`, bill.signUp <= CONTACT_COMMANDS_MOST.upsertPublic, true);
    const worst = bill.press + CONTACT_COMMANDS_MOST.upsertPublic;
    is(`${what}: at its worst (${worst} commands, the sign-up at its ${CONTACT_COMMANDS_MOST.upsertPublic}) it is inside ${paid}`, worst <= paid, true);
  }
  {
    const again = await press(link(store, "new@example.com"));
    is(`somebody already on the list, who asks again from the form and confirms: no workflow starts, and the press (${again.press}) is inside the same`, [again.status, again.started, again.press + CONTACT_COMMANDS_MOST.upsertPublic <= again.taken * page], ["joined", [], true]);
    is("the form's workflow finds them in it already: two commands, apart from the press's", again.runs, 2);
  }
  {
    const email = "contested@example.com";
    await press(link(store, email));
    let changes = 2;
    const bill = await press(link(store, email), undefined, (commands) => {
      // Another writer changes the row just before each of the first two writes.
      if (changes === 0 || !fenced(commands)) return;
      changes -= 1;
      redis.run(["HSET", leadsKey(store.listId!), email, JSON.stringify({ ...row(email), lastAt: `2026-01-0${changes + 1}T00:00:00.000Z` })]);
    });
    is(`a row changed twice meanwhile: joined at the third, each round more paid by a request of its own (${bill.press + bill.signUp} against ${bill.taken * page})`, [bill.status, changes, bill.taken, bill.press + bill.signUp <= bill.taken * page], ["joined", 0, 4, true]);
  }

  part("the request is taken before anything is written: refused, the link still works and the page says so");
  {
    const email = "refused@example.com";
    const token = link(store, email);
    const unread = await press(token, (commands, replies) => (String(commands[0]?.[1]).startsWith("nl:traffic:r:") ? ["odd"] : replies));
    is("a count that does not read: nothing is written, and it is said as busy", [unread.status, unread.signUp, row(email)], ["busy", 0, null]);
    let spent = 0;
    while (spent < 10_000 && (await takePublicRequest(store, "public", Date.now(), 1_000))) spent += 1;
    const refused = await press(token);
    is("the store's requests are spent: the same", [refused.status, refused.signUp, row(email)], ["busy", 0, null]);
    is("the link still works", (await readJoinToken(token))?.e, email);
    const gone = await press(link(store, email), undefined, (commands) => {
      if (String(commands[0]?.[1]).startsWith("nl:store:handle:")) redis.run(["DEL", ...redis.keys().filter((key) => key.startsWith("nl:join:t:"))]);
    });
    is("a link that is gone is said as expired, not as busy", [gone.status, gone.taken], ["expired", 0]);
  }
  for (const language of LANGUAGE_CODES) {
    const { busy, expired, error } = joinWords(language).notices;
    is(`${language}: the busy notice is there, apart from the others`, [Boolean(busy?.title && busy.body), new Set([busy?.title, expired.title, error.title]).size], [true, 3]);
  }
  is("in English", joinWords("en").notices.busy, { title: "We could not confirm your sign-up just now", body: "Your link works for 7 days from when you signed up. Press it again later." });
  is("what is said of a link that does not read is true of one used, ended or cut short", joinWords("en").notices.expired, { title: "This link does not work", body: "A confirmation link works once, for 7 days. If you have not confirmed yet, sign up again from the store's page; it takes a few seconds." });
  is("the page shows the notice its status names", readFileSync("app/[handle]/join/page.tsx", "utf8").includes("const notice = w.notices[status] ?? w.notices.error;"), true);
  const registry = readFileSync("tests/plan-cost-registry.ts", "utf8");
  is("tests/plan-cost-registry.ts names JOIN_CONFIRM_UNITS for lib/store-join.ts", /file: "lib\/store-join\.ts", names: \[[^\]]*"JOIN_CONFIRM_UNITS"/.test(registry), true);
  done();
}
main().catch((error) => { console.error(error); process.exit(1); });
