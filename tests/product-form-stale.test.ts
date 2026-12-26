/**
 * The product form open in two tabs: the one opened first saves last. Its save put back what it had loaded, so a
 * yearly price and a description saved in the other tab were gone, and the answer was "Product saved."
 *
 * The real route and the real editor, on the in-memory database. Synthetic data only.
 */
import { NextRequest } from "next/server";
import { GET, POST } from "@/app/api/store/product/route";
import { ProductEditor } from "@/components/product-editor";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { readListing, readProducts } from "@/lib/catalog";
import { readAbout } from "@/lib/product-about";
import { type FormProduct, productFormMark } from "@/lib/product-form-mark";
import { addProduct, claimHandle, ensureStatsId, ensureStoreId, setProductExtras, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { find, mount, texts } from "./client-hooks";
import { store as redis } from "./redis-stub";

const OWNER = "two-tabs@example.test";
const SITE = "https://marktmorgen.com";
let session = "";
let id = "";
const headers = () => ({ "content-type": "application/json", origin: SITE, host: "marktmorgen.com", cookie: `${SESSION_COOKIE}=${session}` });
let lost = false;
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  if (!url.startsWith("/api/store/product")) throw new Error(`no provider in this test: ${url}`);
  if (init?.method !== "POST") return GET(new NextRequest(`${SITE}${url}`, { headers: headers() }));
  const answer = await POST(new NextRequest(`${SITE}${url}`, { method: "POST", headers: headers(), body: String(init.body) }));
  if (lost) throw new Error("the reply was lost");
  return answer;
}) as typeof fetch;

const shop = async () => (await storeForEmail(OWNER))!;
const listed = async () => (await readListing(await shop(), id))!;
const words = async () => readAbout((await shop()).statsId, id);
const post = async (body: Record<string, unknown>) => {
  const answer = await POST(new NextRequest(`${SITE}/api/store/product`, { method: "POST", headers: headers(), body: JSON.stringify(body) }));
  return { status: answer.status, body: (await answer.json()) as Record<string, unknown> };
};
const FORM = { action: "edit", title: "Weekly letters", summary: "One a week.", price: "20", every: "month", everyCount: 1, trial: "", payments: "", intro: null, yearly: null, pwyw: null };
/** A save from somewhere that sends no "was": an older screen. */
const elsewhere = async (change: Record<string, unknown>) => {
  const { body } = await post({ ...FORM, id, about: await words(), ...change });
  if (body.ok !== true) throw new Error(`fixture: ${JSON.stringify(body)}`);
};

// What the page has beyond the component: elements by id, their focus, and a form's own submit.
let focused = "";
let resubmit = 0;
Object.assign(globalThis, {
  requestAnimationFrame: (run: () => void) => { run(); return 0; },
  window: { addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true, location: { hash: "", search: "", pathname: "/studio" }, setTimeout, clearTimeout },
  document: Object.assign(globalThis.document ?? {}, {
    addEventListener() {},
    removeEventListener() {},
    getElementById: (at: string) => ({ focus: () => { focused = at; }, requestSubmit: () => { resubmit += 1; } }),
  }),
});

type FormProps = { draft: Record<string, unknown>; setDraft: (next: Record<string, unknown>) => void; onSubmit: () => void; error: string | null };
type NoticeProps = { rows: { label: string; saved: string; mine: string }[]; onKeep: () => void; onUse: () => void };

/** A tab: the editor as the page draws it now, with this product's form open. */
async function tab() {
  const view = await mount(ProductEditor as never, {
    products: await readProducts(await shop()), folder: "f", imageFolder: "i", handle: "two-tabs", email: OWNER, selling: true, testMode: false,
  } as never);
  const part = <P>(name: string) => find(view.tree(), (n) => (n.type as { name?: string } | undefined)?.name === name)[0]?.props as P | undefined;
  const settle = async () => { for (let i = 0; i < 40; i += 1) await view.settle(); };
  const edit = find(view.tree(), (n) => n.type === "button" && texts(n).join("").trim().startsWith("Edit"))[0];
  (edit.props!.onClick as () => void)();
  await settle();
  const form = () => part<FormProps>("ProductForm");
  const notice = () => part<NoticeProps>("ChangedNotice");
  const save = async () => {
    form()?.onSubmit();
    await settle();
    // What buyers pay is shown, old and new, before it is saved: a second press of the same form.
    if (find(view.tree(), (n) => n.type === "button" && texts(n).join("").trim() === "Yes, save what buyers pay")[0]) { form()?.onSubmit(); await settle(); }
  };
  const type = async (change: Record<string, unknown>) => { form()?.setDraft({ ...form()?.draft, ...change }); await settle(); };
  return { form, notice, save, type, settle, view };
}

/** The notice as it is read. */
const shown = (page: Awaited<ReturnType<typeof tab>>) => {
  const node = find(page.view.tree(), (n) => (n.type as { name?: string } | undefined)?.name === "ChangedNotice")[0];
  return node ? texts((node.type as (props: unknown) => unknown)(node.props)).join(" ") : "";
};

async function fresh(about = "") {
  redis.clear();
  await claimHandle(OWNER, "two-tabs", "Synthetic store", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await setStripeAccount(OWNER, "acct_two_tabs", true);
  await setSubscription(OWNER, { customerId: "cus_two_tabs_test", subscriptionId: "sub_two_tabs_test", active: true, tier: "pro", period: paidPeriod() });
  session = await openSession(OWNER);
  const made = await addProduct(OWNER, "Weekly letters", "One a week.", "20", { interval: "month", trialDays: 0, payments: 0 });
  if (!made.ok) throw new Error("fixture");
  id = made.product.id;
  if (about) await elsewhere({ about });
  focused = "";
  resubmit = 0;
  lost = false;
}

async function main() {
  part("The tab opened first saves last");
  await fresh("The first words.");
  let old = await tab();
  is("the form opened with the description", old.form()?.draft.about, "The first words.");
  await elsewhere({ yearly: { price: "200" }, about: "Every letter, in full." });
  await old.type({ title: "Letters, renamed" });
  await old.save();
  is("nothing the other tab saved is gone", [(await listed()).yearly, await words(), (await listed()).title], [{ cents: 20000 }, "Every letter, in full.", "Weekly letters"]);
  is("the form is still open, with what was typed", [old.form()?.draft.title, old.form()?.draft.about], ["Letters, renamed", "The first words."]);
  is("what differs is shown, and nothing else", old.notice()?.rows.map((r) => [r.label, r.saved, r.mine]), [
    ["What you are selling", "Weekly letters", "Letters, renamed"],
    ["The full description", "Every letter, in full.", "The first words."],
    ["Or pay yearly", "200", "Empty"],
  ]);
  is("the focus is on it", focused, "product-changed-title");

  part("The creator keeps their own");
  old.notice()?.onKeep();
  await old.settle();
  is("the form is sent again through its own checks", resubmit, 1);
  await old.save();
  is("their version is saved", [(await listed()).title, (await listed()).yearly, await words()], ["Letters, renamed", null, "The first words."]);
  is("and the form closes", [old.form(), old.notice()], [undefined, undefined]);

  part("The creator takes what is saved");
  await fresh("The first words.");
  old = await tab();
  await elsewhere({ yearly: { price: "200" }, about: "Every letter, in full." });
  await old.type({ summary: "Mine." });
  await old.save();
  old.notice()?.onUse();
  await old.settle();
  is("it is in the form", [old.form()?.draft.summary, old.form()?.draft.yearlyPrice, old.form()?.draft.about, old.notice()], ["One a week.", "200", "Every letter, in full.", undefined]);
  await old.type({ summary: "Then mine." });
  await old.save();
  is("and a save from there is taken, with all of it", [(await listed()).summary, (await listed()).yearly, await words()], ["Then mine.", { cents: 20000 }, "Every letter, in full."]);

  part("Only a price of its own changed");
  await fresh();
  old = await tab();
  await elsewhere({ yearly: { price: "200" } });
  await old.save();
  is("a form saved as it was opened does not take the yearly price off", [(await listed()).yearly, old.notice()?.rows.map((r) => [r.label, r.saved, r.mine])], [{ cents: 20000 }, [["Or pay yearly", "200", "Empty"]]]);
  await fresh();
  old = await tab();
  await elsewhere({ intro: { price: "10", count: 2 } });
  await old.save();
  is("nor the introductory one", [(await listed()).intro, old.notice()?.rows.map((r) => r.label)], [{ cents: 1000, count: 2 }, ["Introductory price", "Payments at the introductory price"]]);

  part("Changed again before the choice");
  await fresh();
  old = await tab();
  await elsewhere({ title: "Second" });
  await old.type({ title: "Mine" });
  await old.save();
  await elsewhere({ title: "Third" });
  old.notice()?.onKeep();
  await old.settle();
  await old.save();
  is("is asked again, with the newest", [(await listed()).title, old.notice()?.rows.map((r) => r.saved)], ["Third", ["Third"]]);

  await fresh("The first words.");
  old = await tab();
  await elsewhere({ about: "Second." });
  await old.type({ about: "Mine." });
  await old.save();
  await elsewhere({ about: "Third." });
  old.notice()?.onKeep();
  await old.settle();
  await old.save();
  is("so is a description", [await words(), old.notice()?.rows.map((r) => r.saved)], ["Third.", ["Third."]]);

  part("Every field of the form counts");
  const plain = { title: "T", summary: "S", priceCents: 2000, recurring: null, intro: null, yearly: null, pwyw: null };
  const month = { interval: "month" as const, trialDays: 0, payments: 0 };
  const others: [string, FormProduct][] = [
    ["its name", { ...plain, title: "t" }], ["what the buyer gets", { ...plain, summary: "s" }], ["its price", { ...plain, priceCents: 2001 }],
    ["what the buyer may choose to pay", { ...plain, pwyw: { suggestedCents: 2000 } }], ["another suggestion", { ...plain, pwyw: { suggestedCents: 2100 } }],
    ["a charge every month", { ...plain, recurring: month }], ["every 3 months", { ...plain, recurring: { ...month, every: 3 } }],
    ["with days free", { ...plain, recurring: { ...month, trialDays: 7 } }], ["for some payments", { ...plain, recurring: { ...month, payments: 3 } }],
    ["with a first price", { ...plain, recurring: month, intro: { cents: 500, count: 1 } }], ["for longer", { ...plain, recurring: month, intro: { cents: 500, count: 2 } }],
    ["another first price", { ...plain, recurring: month, intro: { cents: 600, count: 1 } }],
    ["or yearly", { ...plain, recurring: month, yearly: { cents: 9000 } }], ["another yearly price", { ...plain, recurring: month, yearly: { cents: 9100 } }],
  ];
  const marks = new Map<string, string>([[productFormMark(plain), "the product"]]);
  for (const [what, product] of others) {
    const mark = productFormMark(product);
    is(`${what} is another reading of it`, marks.get(mark) ?? null, null);
    marks.set(mark, what);
  }
  is("and once a month is what no number of months says", productFormMark({ ...plain, recurring: { ...month, every: 1 } }), productFormMark({ ...plain, recurring: month }));

  part("A price kept over another");
  await fresh();
  old = await tab();
  await elsewhere({ price: "30" });
  await old.type({ price: "25" });
  await old.save();
  is("is refused like any other field", [(await listed()).priceCents, old.notice()?.rows.map((r) => [r.label, r.saved, r.mine])], [3000, [["Price", "30", "25"]]]);
  old.notice()?.onKeep();
  old.form()?.onSubmit();
  await old.settle();
  const asks = () => find(old.view.tree(), (n) => n.type === "button" && texts(n).join("").trim() === "Yes, save what buyers pay").length;
  is("and what buyers pay is shown again before it is saved, in place of the choice", [asks(), old.notice(), (await listed()).priceCents], [1, undefined, 3000]);
  old.form()?.onSubmit();
  await old.settle();
  is("then it is", (await listed()).priceCents, 2500);

  part("The notice says what keeping the form would leave");
  /** A form changed after somebody else gave the product a new yearly price and trial: what the notice compares. */
  const compared = async (change: Record<string, unknown>, other: Record<string, unknown>) => {
    await fresh();
    const before = { yearly: { price: "190" }, trial: "7" };
    await elsewhere(before);
    old = await tab();
    await elsewhere({ ...before, ...other });
    await old.type(change);
    await old.save();
    return old.notice()?.rows.map((r) => [r.label, r.saved, r.mine]);
  };
  is("charged once a year, there is no yearly price beside it", await compared({ every: "year" }, { yearly: { price: "200" }, trial: "14" }), [
    ["How often it charges", "Monthly", "Yearly"], ["Free trial, in days", "14", "7"], ["Or pay yearly", "200", "Empty"],
  ]);
  old.notice()?.onKeep();
  await old.settle();
  await old.save();
  is("and none is saved", (await listed()).yearly, null);
  is("sold once, nothing of a membership stays", await compared({ every: "" }, { title: "Fourth" }), [
    ["What you are selling", "Fourth", "Weekly letters"], ["How often it charges", "Monthly", "Once (not a membership)"], ["Free trial, in days", "7", "Empty"], ["Or pay yearly", "190", "Empty"],
  ]);
  is("an amount typed another way is the same amount", await compared({ price: "27.5", yearlyPrice: "190.00" }, { price: "27.50", title: "Fifth" }), [["What you are selling", "Fifth", "Weekly letters"]]);
  is("a price that buyers choose suggests the price when nothing else is typed", await compared({ every: "", pwyw: true, price: "25.00" }, { title: "Sixth" }), [
    ["What you are selling", "Sixth", "Weekly letters"], ["Price", "20", "25"], ["How often it charges", "Monthly", "Once (not a membership)"], ["Free trial, in days", "7", "Empty"],
    ["Or pay yearly", "190", "Empty"], ["Let buyers pay what they want", "No", "Yes"], ["Suggested price", "Empty", "25"],
  ]);

  part("What is not another change");
  await fresh("The first words.");
  old = await tab();
  await old.type({ title: "Once", about: "Mine." });
  await old.save();
  is("a save with nothing in between is taken", [(await listed()).title, await words(), old.form()], ["Once", "Mine.", undefined]);

  old = await tab();
  await old.type({ title: "Twice", about: "Mine too." });
  lost = true;
  await old.save();
  lost = false;
  is("a reply that is lost keeps the form open", [(await listed()).title, old.form()?.draft.title], ["Twice", "Twice"]);
  await old.save();
  is("and the same save again is taken", [old.notice(), old.form(), await words()], [undefined, undefined, "Mine too."]);

  old = await tab();
  await old.type({ title: "Again" });
  lost = true;
  await old.save();
  lost = false;
  await old.type({ title: "Three times" });
  await old.save();
  is("and a field changed again after it is asked about, saying that it may be their own last try", [(await listed()).title, old.notice()?.rows.map((r) => [r.saved, r.mine])], ["Again", [["Again", "Three times"]]]);
  is("in the words of the notice", shown(old).includes("or by your own last try if it did not finish"), true);
  old.notice()?.onKeep();
  await old.settle();
  await old.save();
  is("and theirs is kept with one press", (await listed()).title, "Three times");

  old = await tab();
  await setProductExtras(OWNER, id, { stock: 4 });
  await old.type({ title: "Thrice" });
  await old.save();
  is("a change to something the form does not show stops nothing", [(await listed()).title, old.notice()], ["Thrice", undefined]);

  // The first try saves the name and stops before the yearly price: the answer is an error, with part of it done.
  old = await tab();
  await old.type({ title: "Half", yearlyPrice: "200" });
  const whole = redis.pipeline.bind(redis);
  redis.pipeline = (async (list: (string | number)[][]) => {
    if (list.some((c) => c.some((value) => String(value).includes('"yearly":{"cents":20000')))) throw new Error("no answer");
    return whole(list as never);
  }) as never;
  await old.save();
  redis.pipeline = whole;
  is("a save that stopped halfway says so", [(await listed()).title, (await listed()).yearly, old.notice(), Boolean(old.form()?.error)], ["Half", null, undefined, true]);
  await old.save();
  is("and the same save again finishes it", [old.notice(), old.form(), (await listed()).yearly], [undefined, undefined, { cents: 20000 }]);
  await elsewhere({ title: "Thrice", yearly: null });

  old = await tab();
  await elsewhere({ summary: "Theirs.", title: "Thrice" });
  await old.type({ title: "Again" });
  await old.save();
  is("one field as this save leaves it does not cover another that somebody changed", [(await listed()).summary, old.notice()?.rows.map((r) => r.label)], ["Theirs.", ["What you are selling", "What the buyer gets, in short"]]);
  await elsewhere({ title: "Thrice" });

  part("While a save is on its way");
  await addProduct(OWNER, "Another", "", "5", null);
  old = await tab();
  const doors = () => find(old.view.tree(), (n) => n.type === "button" && ["Edit", "Add something to sell"].includes(texts(n).join("").trim())).map((n) => Boolean(n.props!.disabled));
  let during: boolean[] = [];
  const before = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => { await old.view.settle(); during = doors(); return before(url, init); }) as typeof fetch;
  await old.type({ title: "Thrice again" });
  await old.save();
  globalThis.fetch = before;
  is("no other form opens, for its answer to close", [during, doors()], [[true, true], [false, false, false]]);

  part("One part changed, the other typed");
  old = await tab();
  await elsewhere({ title: "Thrice again", about: "Theirs." });
  await old.type({ title: "Four" });
  await old.save();
  is("a description saved elsewhere is not written over by a new name", [await words(), (await listed()).title], ["Theirs.", "Thrice again"]);
  is("which the creator is told", old.notice()?.rows.map((r) => r.label), ["What you are selling", "The full description"]);

  part("What the route takes");
  const now = await listed();
  is("an older screen, which says nothing, saves as before", (await post({ ...FORM, id, title: "Old screen" })).body.ok, true);
  for (const was of [null, "x", 1, {}, { product: 1 }, { product: "x", about: 1 }]) {
    is(`what is not a form's mark is refused: ${JSON.stringify(was)}`, (await post({ ...FORM, id, title: "Odd", was })).status, 400);
  }
  is("and writes nothing", [(await listed()).title, now.id === id], ["Old screen", true]);
  const refused = await post({ ...FORM, id, title: "Mine", about: "Mine", was: { product: "other", about: "other" } });
  is("a refusal says it is one, for the reader alone", [refused.status, refused.body.error], [409, "stale"]);

  part("A description that cannot be read");
  const send = redis.pipeline.bind(redis);
  redis.pipeline = (async (list: (string | number)[][]) => {
    if (list.some((c) => c[0] === "GET" && String(c[1]).startsWith("nl:product:about:"))) throw new Error("no answer");
    return send(list as never);
  }) as never;
  const blind = await post({ ...FORM, id, title: "Blind", about: "Blind", was: { product: "other", about: "other" } });
  redis.pipeline = send;
  is("stops the save: nothing is written over what is not known", [blind.body.ok, (await listed()).title, await words()], [false, "Old screen", "Theirs."]);

  redis.pipeline = (async (list: (string | number)[][]) => {
    if (list.some((c) => c[0] === "GET" && String(c[1]).startsWith("nl:product:about:"))) throw new Error("no answer");
    return send(list as never);
  }) as never;
  old = await tab();
  redis.pipeline = send;
  await old.type({ title: "Renamed" });
  await old.save();
  is("a form that could not show it saves the rest, and keeps it", [(await listed()).title, await words(), old.form()], ["Renamed", "Theirs.", undefined]);
  redis.pipeline = (async (list: (string | number)[][]) => {
    if (list.some((c) => c[0] === "GET" && String(c[1]).startsWith("nl:product:about:"))) throw new Error("no answer");
    return send(list as never);
  }) as never;
  old = await tab();
  redis.pipeline = send;
  await old.type({ about: "Typed over it." });
  await old.save();
  is("words typed over it are not saved before it is shown", [await words(), old.notice()?.rows.map((r) => [r.label, r.saved, r.mine]), (old.notice() as { unshown?: boolean } | undefined)?.unshown], ["Theirs.", [["The full description", "Theirs.", "Typed over it."]], true]);
  const said = find(old.view.tree(), (n) => (n.type as { name?: string } | undefined)?.name === "ChangedNotice")[0];
  is("which is what the notice says", (said ? texts((said.type as unknown as (props: unknown) => never)(said.props)) : []).join(" ").split("The full description")[0].replace(/\s+/g, " ").trim(), "A description you were not shown This product has a description that could not be shown when you opened this form, so nothing was saved. Your changes are still in the form. This is where the two differ:");
  old.notice()?.onKeep();
  await old.settle();
  await old.save();
  is("then they are, once chosen", [await words(), old.form()], ["Typed over it.", undefined]);

  // The form could not show it, and the notice about another field did not either: keeping that field is no yes to it.
  redis.pipeline = (async (list: (string | number)[][]) => {
    if (list.some((c) => c[0] === "GET" && String(c[1]).startsWith("nl:product:about:"))) throw new Error("no answer");
    return send(list as never);
  }) as never;
  old = await tab();
  redis.pipeline = send;
  await elsewhere({ title: "Theirs", about: "A teammate's words." });
  await old.type({ title: "Mine" });
  await old.save();
  is("the notice speaks of the title only", old.notice()?.rows.map((r) => r.label), ["What you are selling"]);
  old.notice()?.onKeep();
  await old.settle();
  await old.type({ about: "Typed over it, unseen." });
  await old.save();
  is("words typed after it still ask before they are saved over the ones never shown", [await words(), old.notice()?.rows.some((r) => r.saved === "A teammate's words.")], ["A teammate's words.", true]);

  // Told apart by the route: a field somebody changed is a change, whether or not the description was shown.
  const opened = productFormMark(await listed());
  await elsewhere({ title: "Theirs now", about: "Stored." });
  const both = await post({ ...FORM, id, title: "Mine now", about: "Mine", was: { product: opened } });
  is("with a field changed as well, it is a change", [both.status, both.body.unshown], [409, false]);
  // A save that says nothing of the description reads nothing of it.
  let looked = 0;
  redis.pipeline = (async (list: (string | number)[][]) => {
    looked += list.filter((c) => c[0] === "GET" && String(c[1]).startsWith("nl:product:about:")).length;
    return send(list as never);
  }) as never;
  const quietly = await post({ ...FORM, id, title: "Mine now", was: { product: productFormMark(await listed()), about: "" } });
  redis.pipeline = send;
  is("a save without a description does not read it", [quietly.body.ok, looked, await words()], [true, 0, "Stored."]);
  // The mark's fields are compared whole: another number of payments is another price.
  await elsewhere({ title: "Mine now", payments: "6", about: "Stored." });
  const plan = await post({ ...FORM, id, title: "Mine now", payments: "12", was: { product: productFormMark({ ...(await listed()), recurring: { ...(await listed()).recurring!, payments: 0 } }) } });
  is("how it charges, part by part", [plan.status, plan.body.unshown], [409, false]);

  done();
}
void main();
