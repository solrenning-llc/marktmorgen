/**
 * Two studio pages that open to a login let in without its second step, and show part of what a locked permission
 * covers (#3973, read before review): the forms page, with people's answers ("export"), and the email page, with the
 * team's addresses ("send"). The pages themselves stay open; that part is drawn only for a login that has it.
 *
 * Synthetic only: the in-memory Redis, a synthetic store and sessions.
 */
import FormsPage from "@/app/studio/forms/page";
import EmailPage from "@/app/studio/email/page";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { addResponse, writeForm } from "@/lib/form-store";
import { parseForm } from "@/lib/forms";
import { FORM_ANSWERS_LOCKED } from "@/lib/locked-words";
import { claimHandle, ensureListId, ensureStatsId, ensureStoreId, setSubscription, storeForEmail } from "@/lib/store";
import { putMember } from "@/lib/team";
import { openLockedSession } from "@/lib/two-step";
import { paidPeriod } from "./billing-period-fixture";
import { answering } from "./security/next-headers";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const OWNER = "locked-pages@example.com";
const MATE = "teammate-address@example.com";
const WORDS = "What a person wrote in a form";
const FORM = parseForm({ id: "lockedform", name: "Coaching questions", fields: [{ id: "q1text", type: "short", label: "Your goal", required: true }] })!;
let lockFails = false;
const original = redis.pipeline.bind(redis);
redis.pipeline = (async (commands: (string | number)[][]) => {
  if (lockFails && commands.some((c) => c[0] === "MGET" && String(c[1]).startsWith("nl:2fa:locked:"))) throw new Error("the lock's read failed");
  return original(commands);
}) as typeof redis.pipeline;

/** What a page hands the browser: every word and every value it gives its parts, as text. */
async function drawn(page: typeof FormsPage | typeof EmailPage, session: string): Promise<string> {
  answering(new Request("https://studio.example.test/studio", { headers: { cookie: `${SESSION_COOKIE}=${session}` } }));
  return JSON.stringify(await page({ searchParams: Promise.resolve({}) }), (key, value: unknown) => (key === "_owner" || key === "_store" || key === "type" ? undefined : value));
}
const forms = (session: string) => drawn(FormsPage, session);
const email = (session: string) => drawn(EmailPage, session);

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "lockedpages", "Locked pages", "");
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await ensureStoreId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_LockedPages01", subscriptionId: "sub_LockedPages01", active: true, tier: "pro", period: paidPeriod() });
  const store = (await storeForEmail(OWNER))!;
  await writeForm(store.statsId!, FORM);
  await addResponse(store.statsId!, FORM.id, { at: Date.now(), page: "", answers: { [FORM.fields[0].id]: WORDS }, outcome: "", joined: false }, store);
  if (!(await putMember(store, MATE, "admin"))) throw new Error("no teammate");
  const full = await openSession(OWNER);
  const locked = await openLockedSession(OWNER, Date.now() + 7 * 86_400_000);

  part("The forms page");
  const open = await forms(full);
  is("control: a full login sees the answers", [open.includes(WORDS), open.includes(FORM_ANSWERS_LOCKED)], [true, false]);
  for (const [name, session, fails] of [["let in without its second step", locked, false], ["whose lock could not be read", full, true]] as const) {
    lockFails = fails;
    const html = await forms(session);
    lockFails = false;
    is(`a login ${name}: the page opens with the form, and with no answer`, [html.includes(FORM.name), html.includes(WORDS)], [true, false]);
    is("and it says why", html.includes(FORM_ANSWERS_LOCKED), true);
  }

  part("The email page");
  is("control: a full login's page holds the team's addresses", (await email(full)).includes(MATE), true);
  const held = await email(locked);
  is("a login let in without its second step: none, and the editor is not told that nobody is there", [held.includes(MATE), held.includes('"assignees":[')], [false, false]);

  answering(null);
  done();
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
