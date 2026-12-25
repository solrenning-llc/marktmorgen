/**
 * The four other forms that email a link to an address somebody types (#5949): a course's (lib/learn.ts
 * requestCourseLink), a community's (lib/community-access.ts requestCommunityLink), a membership's
 * (lib/membership-manage.ts requestManageLink) and a private podcast's (lib/podcast-access.ts sendFeedLink). Each read
 * what the address holds and sent the email before it answered: a known address waited for the provider and heard
 * "error" when it failed, an unknown one was answered "sent" at once. Now the limits, the same for every address, come
 * first, and what depends on the address runs after the answer (lib/after-answer.ts), as tests/link-forms-same-answer.test.ts
 * holds for the library and the affiliate's page.
 *
 * For each form: the same answer for a known address and a stranger, only the known one emailed; the answer comes while
 * the provider still holds the email; and when the provider refuses it, the same answer, with the reason in the log
 * and never the address. Then the words each form shows on "sent", in every language: no email promised, and what to
 * do when none comes. Synthetic stores, the tests' in-memory Redis, Amazon SES and Stripe played by tests/ses-mail-fixture.ts.
 */
import { requestCourseLink } from "@/lib/learn";
import { requestCommunityLink } from "@/lib/community-access";
import { requestManageLink } from "@/lib/membership-manage";
import { sendFeedLink } from "@/lib/podcast-access";
import { freshConfig, saveConfig } from "@/lib/community";
import { emailKey } from "@/lib/learn";
import { readProduct } from "@/lib/catalog";
import { grantImported } from "@/lib/imported-purchases";
import { addProduct, claimHandle, ensureListId, ensureStatsId, ensureStoreId, setCommunity, setPastBuyers, setProductCourse, setStripeAccount, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { coursesWords } from "@/lib/buyer-words/courses";
import { communityWords } from "@/lib/buyer-words/community";
import { membershipWords } from "@/lib/buyer-words/membership";
import { LANGUAGE_CODES, type LanguageCode } from "@/lib/store-language";
import { installSesMailFixture } from "./ses-mail-fixture";
import { paidPeriod } from "./billing-period-fixture";
import { afterEnded } from "./erasure-timing-after-world";
import { done, is, part } from "./check";

const DAY = 86_400;
const ORIGIN = "https://marktmorgen.com";
const STRANGER = "nobody-anywhere@example.com";
process.env.NIMBUS_DATA_KEY ??= "tests-only-not-a-real-deployment-secret";
process.env.STRIPE_SECRET_KEY = "sk_test_LinkFormsRestOnlyAStandIn";

// The email provider holds every send until the test lets it go: whether an answer waits for the email is read from
// the order of events, never from a clock.
let hold: Promise<void> = Promise.resolve();
let arrived: () => void = () => {};
const member = () => ({
  id: "sub_LinkRestMember01",
  object: "subscription",
  status: "active",
  customer: "cus_LinkRestMember1",
  created: 1,
  metadata: { store: "linkrest-club", product: "club" },
  items: { data: [{ current_period_end: Math.floor(Date.now() / 1000) + 20 * DAY, price: { unit_amount: 2000, currency: "usd", recurring: { interval: "month", interval_count: 1 } } }] },
});
const fixture = installSesMailFixture({
  onSes: async () => {
    arrived();
    await hold;
    return undefined;
  },
  // Stripe, for the membership: the customers of an address that starts "known", each with one active membership.
  fallback: async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    const path = url.pathname.replace(/^\/v1/, "");
    if (path === "/customers") return answer({ object: "list", has_more: false, data: (url.searchParams.get("email") ?? "").startsWith("known") ? [{ id: "cus_LinkRestMember1", created: 1 }] : [] });
    if (path === "/subscriptions") return answer({ object: "list", has_more: false, data: [member()] });
    return answer({ error: { message: `no stand-in for ${path}` } }, 404);
  },
});

const logged: string[] = [];
const consoleError = console.error.bind(console);
console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));

async function paidStore(handle: string, stripe: boolean): Promise<Store> {
  const owner = `owner@${handle}.example`;
  await claimHandle(owner, handle, handle, "");
  await ensureStatsId(owner);
  await ensureStoreId(owner);
  await ensureListId(owner);
  if (stripe) await setStripeAccount(owner, "acct_1LinkRestClub01", true);
  await setSubscription(owner, { customerId: `cus_${handle.replace(/[^a-z]/g, "")}`, subscriptionId: `sub_${handle.replace(/[^a-z]/g, "")}`, active: true, tier: "creator", period: paidPeriod() });
  return (await storeForEmail(owner))!;
}

type Form = {
  what: string;
  /** The log's line when the email after the answer fails. */
  log: string;
  known: string;
  /** Asks for the link for `email`, from its own network address each time, so the hourly limits never decide it. */
  ask: (email: string, ip: string) => Promise<string>;
};

let ip = 0;
const nextIp = () => `198.51.100.${(ip += 1)}`;

async function course(): Promise<Form> {
  const store = await paidStore("linkrest-school", false);
  await setPastBuyers(store.email);
  const made = await addProduct(store.email, "Original course", "", "49", null);
  if (!made.ok) throw new Error("no course");
  await setProductCourse(store.email, made.product.id, { id: "c".repeat(32), lessons: 1 });
  const fresh = (await storeForEmail(store.email))!;
  const product = (await readProduct(fresh, made.product.id))!;
  const known = "known-course@example.com";
  await grantImported(fresh.statsId!, "a".repeat(24), [{ email: known, productId: product.id, items: null }], 1793293200, fresh.sid);
  return { what: "A course's link", log: "sending a course link failed", known, ask: (email, at) => requestCourseLink({ store: fresh, product, email, ip: at, origin: ORIGIN }) };
}

async function community(): Promise<Form> {
  const store = await paidStore("linkrest-community", false);
  const ticket = await addProduct(store.email, "Club pass", "", "0", null);
  if (!ticket.ok) throw new Error("no ticket");
  await setCommunity(store.email, true);
  const fresh = (await storeForEmail(store.email))!;
  const cid = fresh.community!.id;
  await saveConfig(cid, { ...freshConfig(fresh.name), access: [ticket.product.id] });
  const known = "known-community@example.com";
  // What the address holds, kept as the door keeps it (lib/community-access.ts holdingsOf).
  const { store: redis } = await import("./redis-stub");
  await redis.pipeline([["SET", `nl:cm:${cid}:h:${emailKey(known)}`, JSON.stringify({ v: 1, ids: [ticket.product.id], held: [ticket.product.id] })]]);
  return { what: "A community's link", log: "sending a community link failed", known, ask: (email, at) => requestCommunityLink({ store: fresh, email, ip: at, origin: ORIGIN }) };
}

async function membership(): Promise<Form> {
  const store = await paidStore("linkrest-club", true);
  return { what: "A membership's link", log: "sending a membership link failed", known: "known-member@example.com", ask: (email, at) => requestManageLink({ store, email, ip: at, origin: ORIGIN }) };
}

async function podcast(): Promise<Form> {
  const store = await paidStore("linkrest-podcast", false);
  const made = await addProduct(store.email, "Private show", "", "9", null);
  if (!made.ok) throw new Error("no podcast product");
  const fresh = (await storeForEmail(store.email))!;
  const product = (await readProduct(fresh, made.product.id))!;
  // The store's own address may always listen (lib/podcast-access.ts mayListen).
  return {
    what: "A private podcast's link",
    log: "sending a podcast feed link failed",
    known: fresh.email,
    ask: (email, at) => sendFeedLink({ store: fresh, product, email, ip: at, base: `${ORIGIN}/@${fresh.handle}`, from: "Store via Marktmorgen <store@marktmorgen.com>" }),
  };
}

async function check(make: () => Promise<Form>): Promise<void> {
  const form = await make();
  fixture.setSesOutcome("ok");

  part(`${form.what}: the known address is emailed, and both get the same answer`);
  let from = fixture.sent.length;
  const known = await form.ask(form.known, nextIp());
  await afterEnded();
  const stranger = await form.ask(STRANGER, nextIp());
  await afterEnded();
  is("the same answer for both, 'sent'", [known, stranger], ["sent", "sent"]);
  is("only the known address was emailed", fixture.sent.slice(from).map((m) => m.to), [[form.known]]);

  part(`${form.what}: the answer does not wait for the email`);
  from = fixture.sent.length;
  let letGo: () => void = () => {};
  hold = new Promise((resolve) => (letGo = resolve));
  const reached = new Promise<void>((resolve) => (arrived = resolve));
  let answered = false;
  const answer = form.ask(form.known, nextIp()).then(() => void (answered = true));
  // The email is at the provider, which holds it: once every callback has run, the answer has come unless it waits for it.
  await reached;
  await new Promise<void>((resolve) => setImmediate(resolve));
  is("it came while the provider held the email", [answered, fixture.sent.length - from], [true, 0]);
  letGo();
  hold = Promise.resolve();
  await answer;
  await afterEnded();
  is("which then went", fixture.sent.length - from, 1);

  part(`${form.what}: the email provider refuses it`);
  fixture.setSesOutcome("refused");
  from = fixture.sent.length;
  const lines = logged.length;
  const refused = await form.ask(form.known, nextIp());
  await afterEnded();
  fixture.setSesOutcome("ok");
  is("the known address gets the same answer as any other", refused, "sent");
  is("nothing went, and the log says it, without the address", [fixture.sent.length - from, logged.slice(lines).some((line) => line.startsWith(form.log)), logged.slice(lines).some((line) => line.includes(form.known))], [0, true, false]);
}

/** Each language's words for "ask again" on "sent", and the words that promised the email before. */
const ASK_AGAIN: Record<LanguageCode, RegExp> = {
  en: /If nothing comes, look in the spam folder, then ask again\./,
  es: /Si no llega nada, mira en la carpeta de spam y vuelve a pedirlo\./,
  fr: /Si rien n'arrive, regardez dans les spams, puis redemandez\./,
  de: /Kommt nichts an, sehen Sie im Spam-Ordner nach und fragen Sie dann erneut\./,
  it: /Se non arriva nulla, guarda nella cartella spam, poi chiedilo di nuovo\./,
  nl: /Komt er niets, kijk dan bij spam en vraag het opnieuw\./,
  pt: /Se não chegar nada, veja na pasta de spam e peça novamente\./,
};
const PROMISED: Record<LanguageCode, RegExp> = {
  en: /on its way|we('ll| will)? try/i,
  es: /(va|va de|va en) camino|intentaremos/i,
  fr: /en route|nous essaierons/i,
  de: /unterwegs|versuchen wir/i,
  it: /in arrivo|proveremo/i,
  nl: /onderweg|proberen we/i,
  pt: /a caminho|tentaremos/i,
};

async function main(): Promise<void> {
  fixture.configure();
  await fixture.setReady(true, { max24: 50_000, rate: 100 });
  await check(course);
  await check(community);
  await check(membership);
  await check(podcast);

  part("The words each form shows on 'sent' promise no email, and say what to do when none comes, in every language");
  for (const code of LANGUAGE_CODES) {
    const texts = {
      course: coursesWords(code).linkNotices.sent.body,
      podcast: coursesWords(code).podcastNotices.sent.body,
      community: communityWords(code).linkNotices.sent.body,
      membership: membershipWords(code).sentBody("Harbor Kitchen"),
    };
    for (const [name, text] of Object.entries(texts)) is(`${code}, ${name}: says to look in spam and ask again, and promises no email`, [ASK_AGAIN[code].test(text), PROMISED[code].test(text)], [true, false]);
  }

  fixture.restore();
  done();
}

main().catch((error: unknown) => {
  consoleError(error);
  process.exit(1);
});
