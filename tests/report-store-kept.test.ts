/**
 * A notice about content on a store stays about that store. It kept only the address, so a creator who then changed
 * address and let that one go was no longer found by the page that acts on the notice, and once somebody else had
 * taken it the buttons acted on their store. A notice about a page on a creator's own domain found no store at all.
 * Synthetic data, in-memory Redis, stubbed email.
 */
import { type Report, fileReport, openReport, reportedProduct } from "@/lib/takedown";
import { type ReportInput } from "@/lib/takedown-rules";
import { addProduct, claimHandle, ensureStatsId, ensureStoreId, releaseHandle, renameHandle, setDomain, storeForEmail } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.NIMBUS_DATA_KEY = "a-local-key-for-tests-only-0123456789abcdef";
process.env.RESEND_API_KEY = "re_test_takedown_only";
const OWNER = "first@example.com";
const OTHER = "second@example.com";
const DOMAIN = "shop.harbor.test";
let mails: { subject: string; text: string }[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  if (new URL(String(input)).hostname !== "api.resend.com") throw new Error(`unexpected request: ${String(input)}`);
  mails.push(JSON.parse(String(init?.body)));
  return Response.json({ id: `re_${mails.length}` });
}) as typeof fetch;

const notice = (url: string): ReportInput => ({ kind: "copyright", url, work: "The photograph Harbor Lights, which is mine.", original: "", name: "Rita Owner", email: "rita@example.com", contact: "+1 555 0100", signature: "Rita Owner", goodFaith: true, accurate: true });
let connection = 0;
async function filed(url: string): Promise<{ token: string; text: string; subject: string }> {
  mails = [];
  is(`(control) the notice about ${url} is sent`, await fileReport(notice(url), `10.0.0.${(connection += 1)}`, "https://marktmorgen.com"), "sent");
  return { token: /\/takedown\/([0-9a-f]{48})/.exec(mails[0].text)?.[1] ?? "", text: mails[0].text, subject: mails[0].subject };
}
const about = async (token: string) => (await openReport(token))?.store?.email ?? null;

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "harbor", "Harbor", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  const made = await addProduct(OWNER, "Song Pack", "", "9", null);
  if (!made.ok) throw new Error("no product");
  await setDomain(OWNER, { name: DOMAIN, addedAt: new Date().toISOString(), liveAt: new Date().toISOString() });
  await redis.pipeline([["SET", `nl:domain:${DOMAIN}`, "harbor"]]);

  part("A page on the creator's own domain");
  const own = await filed(`https://${DOMAIN}/p/${made.product.id}`);
  is("the email names the store", [own.subject, own.text.includes("Store: @harbor")], ["Copyright notice about @harbor", true]);
  const opened = (await openReport(own.token))!;
  is("its page finds the store and the product", [opened.store?.email, (await reportedProduct(opened.report, opened.store!))?.id], [OWNER, made.product.id]);
  const nobody = await filed("https://somewhere-else.test/a-page");
  is("an address that is no store's is for a person to check", [nobody.text.includes("Store: not named in the address"), await about(nobody.token)], [true, null]);

  part("The creator changes address and lets the reported one go");
  const { token } = await filed("https://marktmorgen.com/@harbor");
  // As notices were kept before: the address alone.
  const before = await filed("https://marktmorgen.com/@harbor");
  const key = `nl:report:${(await openReport(before.token))!.report.id}`;
  const [raw] = await redis.pipeline([["GET", key]]);
  const { sid, ...rest } = JSON.parse(String(raw)) as Report;
  is("(control) the store's id is kept", sid, (await storeForEmail(OWNER))!.sid);
  await redis.pipeline([["SET", key, JSON.stringify(rest)]]);
  is("(control) both find the store", [await about(token), await about(before.token)], [OWNER, OWNER]);
  is("(control) renamed", (await renameHandle(OWNER, "harbor-kitchen")).ok, true);
  // The rename carries the domain to the new address with SET ... KEEPTTL, which this test's Redis does not run.
  await redis.pipeline([["SET", `nl:domain:${DOMAIN}`, "harbor-kitchen"]]);
  is("(control) and the old address let go", (await releaseHandle(OWNER, "harbor")).ok, true);
  is("the notice still finds it, under its new address", [await about(token), (await openReport(token))?.store?.handle], [OWNER, "harbor-kitchen"]);

  const held = await filed("https://marktmorgen.com/@harbor");
  is("one that arrives while nobody has it is for a person to check", [held.text.includes("Store: @harbor (no store had this address when the notice arrived; check it by hand)"), await about(held.token)], [true, null]);
  const never = await filed("https://marktmorgen.com/@harbor-lights");

  part("Another creator takes the address");
  await redis.pipeline([["DEL", "nl:store:handle:harbor"]]);
  is("(control) taken", (await claimHandle(OTHER, "harbor", "Somebody else", "")).ok, true);
  await ensureStoreId(OTHER);
  is("the notice is never about them", await about(token), OWNER);
  is("nor is the one that arrived while nobody had it", await about(held.token), null);
  is("(control) and an address nobody ever had, taken now", (await renameHandle(OTHER, "harbor-lights")).ok, true);
  is("is not theirs to answer for either", await about(never.token), null);
  const next = await filed("https://marktmorgen.com/@harbor");
  is("one that arrives now is", await about(next.token), OTHER);

  part("A store from before stores had ids");
  const OLD = "older@example.com";
  is("(control) made", (await claimHandle(OLD, "older-harbor", "Older", "")).ok, true);
  const at = redis.keys().find((one) => one.startsWith("nl:store:owner:") && String(redis.run(["GET", one])).includes(OLD))!;
  redis.run(["SET", at, JSON.stringify({ ...(JSON.parse(String(redis.run(["GET", at]))) as object), sid: undefined })]);
  is("(control) with no id", (await storeForEmail(OLD))!.sid, "");
  const early = await filed("https://marktmorgen.com/@older-harbor");
  is("gets its own as the notice arrives, and the notice keeps it", [Boolean((await storeForEmail(OLD))!.sid), (await openReport(early.token))!.report.sid === (await storeForEmail(OLD))!.sid], [true, true]);

  part("A store that cannot be read never holds a notice up");
  const real = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands[0]?.[0] === "GET" && commands[0][1] === "nl:store:handle:harbor") throw new Error("no answer (synthetic)");
    return real(commands);
  }) as typeof redis.pipeline;
  const unread = await filed("https://marktmorgen.com/@harbor");
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands[0]?.[0] === "GET" && commands[0][1] === `nl:domain:${DOMAIN}`) return [7];
    return real(commands);
  }) as typeof redis.pipeline;
  const page = await filed(`https://${DOMAIN}/`);
  redis.pipeline = real;
  is("nor is a domain that did not read said to be nobody's: read again as the notice is opened, it finds its store", [((await openReport(page.token))!.report as Report).sid, await about(page.token)], ["", OWNER]);
  await redis.pipeline([["SET", "nl:domain:waiting.test", "?harbor-kitchen"]]);
  const waiting = await filed("https://waiting.test/");
  is("a domain not proved yet serves no store", ((await openReport(waiting.token))!.report as Report).sid, "none");
  is("it is sent with the address it names, and opens later", [unread.text.includes("Store: @harbor"), unread.text.includes("no store had"), await about(unread.token)], [true, false, OTHER]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
