/**
 * The operator's own doors wait for the second step (issue #4138, item 1). A session let in without it (lib/two-step.ts)
 * may delete nothing in a studio, yet it could delete a link and its file for good here, switch a store off, or lower a
 * store's visits. Now neither acts for it; the button on the notice's page says why and what to do; and a lock that
 * does not read is never read as free. The operator with the second step acts as before, and anybody else is answered
 * exactly as before.
 */
import { NextRequest } from "next/server";
import { POST } from "@/app/api/takedown/route";
import TakedownPage from "@/app/takedown/[token]/page";
import { POST as RESET } from "@/app/api/operator/traffic-reset/route";
import { TakedownButton } from "@/components/takedown-actions";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { allowanceWindow } from "@/lib/allowance-window";
import { isOperator } from "@/lib/search-console";
import { addStoreLink, claimHandle, ensureStatsId, setStripeAccount, setSubscription, storeFolder, storeForEmail, storeRef } from "@/lib/store";
import { fileReport } from "@/lib/takedown";
import { readReport } from "@/lib/takedown-rules";
import { openLockedSession } from "@/lib/two-step";
import { find, mount, texts } from "./client-hooks";
import { store as redis } from "./redis-stub";
import { answering } from "./security/next-headers";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";

const ORIGIN = "https://marktmorgen.com";
type Sent = { to: string[] | string; subject: string; text: string; reply_to?: string };
const sent: Sent[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.hostname === "api.resend.com") {
    sent.push(JSON.parse(String(init?.body)) as Sent);
    return new Response(JSON.stringify({ id: `email_${sent.length}` }));
  }
  return new Response(JSON.stringify({ object: "list", data: [], has_more: false }));
}) as typeof fetch;

const NOTICE = {
  kind: "other",
  url: `${ORIGIN}/@operatorlock`,
  work: "Synthetic notice for a test, nothing real here.",
  name: "Mallory Reporter",
  email: "mallory@example.com",
  contact: "",
  signature: "Mallory Reporter",
  goodFaith: true,
  accurate: true,
};

async function main(): Promise<void> {
  redis.clear();
  process.env.RESEND_API_KEY = "re_test_takedown_only";
  process.env.STRIPE_SECRET_KEY = "sk_test_takedown_only_a_stand_in";
  const operator = process.env.DEMO_STUDIO_ADMIN ?? "";
  if (!isOperator(operator)) throw new Error("setup: the test environment names an operator (tests/test-config.mjs)");

  const owner = "operatorlock@example.com";
  await claimHandle(owner, "operatorlock", "Operator Lock", "");
  await ensureStatsId(owner);
  await setStripeAccount(owner, "acct_1TestOperLock1", true);
  await setSubscription(owner, { customerId: "cus_OperatorLock1", subscriptionId: "sub_OperatorLock1", active: true, period: paidPeriod() });
  const link = await addStoreLink(owner, "A link", "https://example.com/a-link");
  if (!link.ok) throw new Error("setup: link");
  const read = readReport(NOTICE);
  if (!read.ok) throw new Error("setup: notice");
  const filed = await fileReport(read.report, "203.0.113.9", ORIGIN);
  if (filed !== "sent") throw new Error(`setup: filed ${filed} ${JSON.stringify(read.report)}`);
  const mail = sent[0];
  const token = mail.text.match(/\/takedown\/([0-9a-f]{48})/)?.[1] ?? "";
  if (!token) throw new Error("setup: the token in the support email");
  const suspended = async () => Boolean((await storeForEmail(owner))?.suspended);

  const act = async (cookie: string | null) => {
    const headers: Record<string, string> = { "Content-Type": "application/json", Origin: ORIGIN, Host: "marktmorgen.com" };
    if (cookie) headers.Cookie = `${SESSION_COOKIE}=${cookie}`;
    const response = await POST(new NextRequest(`${ORIGIN}/api/takedown`, {
      method: "POST", headers, body: JSON.stringify({ token, action: { type: "store", on: true } }),
    }));
    return { status: response.status, body: (await response.json()) as unknown };
  };

  const store = (await storeForEmail(owner))!;
  const visits = `nl:traffic:n:${await storeFolder(storeRef(store))}:${allowanceWindow(store, Date.now())?.id}`;
  await redis.pipeline([["SET", visits, "900", "EX", 100_000]]);
  const lower = async (cookie: string) => {
    const response = await RESET(new NextRequest(`${ORIGIN}/api/operator/traffic-reset`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN, Host: "marktmorgen.com", Cookie: `${SESSION_COOKIE}=${cookie}` },
      body: JSON.stringify({ handle: "operatorlock", visits: 10 }),
    }));
    return [response.status, (await redis.pipeline([["GET", visits]]))[0]];
  };

  /** What the notice's page hands the browser, as text; "not found" when it answers so. */
  const page = async (cookie: string) => {
    answering(new Request(`${ORIGIN}/takedown/${token}`, { headers: { cookie: `${SESSION_COOKIE}=${cookie}` } }));
    try {
      return JSON.stringify(await TakedownPage({ params: Promise.resolve({ token }) }), (key, value: unknown) => (key === "_owner" || key === "_store" || key === "type" ? undefined : value));
    } catch {
      return "not found";
    } finally {
      answering(null);
    }
  };
  const REPORTER = String(NOTICE.email);
  const holds = (html: string) => [html.includes(REPORTER), html.includes("operatorlock"), html.includes("this notice stays closed"), html.includes("We couldn't check your sign-in")];

  part("Let in without the second step");
  const locked = await openLockedSession(operator, Date.now() + 5 * 86_400_000);
  is("the store is not taken down", [await act(locked), await suspended()], [{ status: 403, body: { ok: false, error: "locked" } }, false]);
  is("its visits are not lowered", await lower(locked), [404, "900"]);
  is("the page shows neither who reported nor the store, and says why", holds(await page(locked)), [false, false, true, false]);

  part("A lock that does not read is never free");
  const mine = await openSession(operator);
  const real = redis.pipeline.bind(redis);
  const quiet = console.error;
  console.error = () => {};
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands.some((command) => String(command[1]).startsWith("nl:2fa:locked:"))) throw new Error("synthetic: Redis did not answer");
    return real(commands);
  }) as typeof redis.pipeline;
  const unread = await act(mine);
  const kept = await lower(mine);
  const closed = holds(await page(mine));
  redis.pipeline = real;
  console.error = quiet;
  is("the store is not taken down, and it is asked to try again", [unread.status, (unread.body as { error?: string }).error, await suspended()], [503, "lock_unread", false]);
  is("its visits are not lowered", kept, [503, "900"]);
  is("the page shows neither, and asks to try again", closed, [false, false, false, true]);

  part("Anybody else is answered as an unknown token, locked or not");
  const other = await openLockedSession("another-creator@example.com", Date.now() + 5 * 86_400_000);
  is("another creator's locked session learns nothing", await act(other), { status: 404, body: { ok: false, error: "gone" } });

  is("nor from the page", await page(other), "not found");

  part("With the second step");
  is("the page shows who reported and the store", holds(await page(mine)), [true, true, false, false]);
  is("the visits are lowered", await lower(mine), [200, "10"]);
  is("the store is taken down", [(await act(mine)).status, await suspended()], [200, true]);

  part("What the button says");
  const network = globalThis.fetch;
  for (const [error, status, words] of [
    ["locked", 403, "You got in through your recovery address or without your second step, so nothing on this page works until the lock ends. Nothing was changed. To do it now, log in with your app's code or a passkey."],
    ["lock_unread", 503, "We couldn't check your sign-in right now. Nothing was changed. Try again in a minute."],
    ["error", 500, "It did not work. Try again."],
  ] as const) {
    globalThis.fetch = (async () => Response.json({ ok: false, error }, { status })) as typeof fetch;
    const shown = await mount(TakedownButton, { token: "t", action: { type: "store", on: true }, label: "Take the store down" });
    await (find(shown.tree(), (node) => node.type === "button")[0].props?.onClick as () => Promise<void>)();
    await shown.settle();
    const [said] = find(shown.tree(), (node) => node.props?.role === "status");
    is(`${error}: said, and the button works again`, [said ? texts(said).join("") : "", find(shown.tree(), (node) => node.type === "button")[0].props?.disabled], [words, false]);
  }
  globalThis.fetch = network;
  done();
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
