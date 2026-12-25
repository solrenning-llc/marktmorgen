/**
 * Issue #4165 (Codex X4, MEDIUM): the studio's product form sends every field it shows, so a second tab opened on
 * the same product before the first one saved wrote its stale copy of every field it did not touch over what the
 * first tab had saved (app/api/store/product/route.ts -> lib/store.ts editProduct). The form now also sends what it
 * opened with (`base`, the same shape as the fields); a field this tab left as it opened it keeps what is saved now,
 * and only what this tab changed is written. A save without `base` (an older screen) writes what it sends, as before.
 * Synthetic only.
 */
import { NextRequest } from "next/server";
import { POST as saveProduct } from "@/app/api/store/product/route";
import { addProduct, claimHandle, ensureStatsId, setStoreTiers, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { readProduct } from "@/lib/catalog";
import { type SaveEnd, editBase, noteSave, saveEnd } from "@/lib/product-edit-base";
import { readAbout } from "@/lib/product-about";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";

globalThis.fetch = (async () => new Response(JSON.stringify({ object: "list", data: [], has_more: false }), { status: 200 })) as typeof fetch;

const OWNER = "tabs@example.com";

/** The form's own memory of the saves it was not told the end of: one product's saves, each ending as `end`. */
const formOf = () => {
  const untold = new Map<string, Set<string>>();
  return (payload: Record<string, unknown>, opened: Record<string, unknown>, end: SaveEnd) => {
    const base = editBase(payload, opened, untold.get("p"));
    noteSave(untold, "p", payload, base.tried, end);
    return base;
  };
};

type Fields = { title: string; summary: string; price: string; pwyw: string | null; about: string; every?: "" | "month" };
/** The studio's payloadOf (components/product-editor.tsx): a one-time product, or a monthly one with `every`. */
const payload = (f: Fields) => ({ title: f.title, summary: f.summary, price: f.price, every: f.every ?? "", everyCount: 1, trial: "", payments: "", intro: null, yearly: null, pwyw: f.pwyw, about: f.about });

async function main(): Promise<void> {
  redis.clear();
  process.env.UPSTASH_REDIS_REST_URL ??= "http://stub";
  process.env.STRIPE_SECRET_KEY = "sk_test_product_edit_stale_tab";
  await claimHandle(OWNER, "tabs", "Two Tabs", "");
  await ensureStatsId(OWNER);
  await setStripeAccount(OWNER, "acct_1TestTabs0001", true);
  await setSubscription(OWNER, { customerId: "cus_tabs00001", subscriptionId: "sub_tabs00001", active: true, tier: "creator", period: paidPeriod() });
  const made = await addProduct(OWNER, "Watercolor basics", "Six short lessons.", "45", null);
  if (!made.ok) throw new Error("no product");
  const id = made.product.id;
  const store = (await storeForEmail(OWNER))!;
  const cookie = `${SESSION_COOKIE}=${await openSession(OWNER)}`;
  const save = async (body: Record<string, unknown>) => {
    const response = await saveProduct(new NextRequest("https://marktmorgen.com/api/store/product", { method: "POST", headers: { "content-type": "application/json", "x-nimbus-store": store.sid, cookie }, body: JSON.stringify({ action: "edit", id, ...body }) }));
    return (await response.json()) as { ok: boolean; error?: string };
  };
  const now = async () => {
    const fresh = (await storeForEmail(OWNER))!;
    const product = (await readProduct(fresh, id))!;
    return { title: product.title, summary: product.summary, priceCents: product.priceCents, pwyw: product.pwyw?.suggestedCents ?? null, about: product.about ? await readAbout(fresh.statsId!, id) : "" };
  };

  // Both tabs opened the product as it was first saved.
  const opened: Fields = { title: "Watercolor basics", summary: "Six short lessons.", price: "45.00", pwyw: null, about: "" };

  part("Tab A changes the title and the description and saves");
  const a = await save({ ...payload({ ...opened, title: "Watercolor for beginners", about: "Paints, paper and six lessons." }), base: payload(opened) });
  is("saved", a.ok, true);

  part("Tab B, opened before A saved, changes only the summary and the price, and saves");
  const b = await save({ ...payload({ ...opened, summary: "Six lessons, ten minutes each.", price: "49" }), base: payload(opened) });
  is("saved", b.ok, true);
  const after = await now();
  is("B's summary and price are written", [after.summary, after.priceCents], ["Six lessons, ten minutes each.", 4900]);
  is("A's title is kept: B never touched it", after.title, "Watercolor for beginners");
  is("A's description is kept: B never touched it", after.about, "Paints, paper and six lessons.");

  part("Tab C, opened after B saved, gives the buyer a choice of price; tab D, opened before, changes only the title");
  const openedC: Fields = { title: "Watercolor for beginners", summary: "Six lessons, ten minutes each.", price: "49.00", pwyw: null, about: "Paints, paper and six lessons." };
  is("C saved", (await save({ ...payload({ ...openedC, pwyw: "60" }), base: payload(openedC) })).ok, true);
  is("D saved", (await save({ ...payload({ ...openedC, title: "Watercolor, step by step" }), base: payload(openedC) })).ok, true);
  const later = await now();
  is("D's title is written", later.title, "Watercolor, step by step");
  is("C's suggested price is kept: D never touched it", later.pwyw, 6000);

  part("The summary alone: a tab that left it as it opened it keeps the one saved meanwhile");
  const openedS: Fields = { ...openedC, title: "Watercolor, step by step", pwyw: "60.00" };
  is("one tab changes the summary", (await save({ ...payload({ ...openedS, summary: "Eight lessons." }), base: payload(openedS) })).ok, true);
  is("the other, opened before, changes only the price", (await save({ ...payload({ ...openedS, price: "50" }), base: payload(openedS) })).ok, true);
  const both = await now();
  is("the new summary and the new price are both there", [both.summary, both.priceCents], ["Eight lessons.", 5000]);
  is("(the price is put back)", (await save({ ...payload({ ...openedS, summary: "Eight lessons.", price: "49" }), base: payload({ ...openedS, summary: "Eight lessons.", price: "50.00" }) })).ok, true);

  part("A field this tab did change is written, even over a newer value (the creator typed it here)");
  const openedE: Fields = { ...openedC, title: "Watercolor, step by step", pwyw: "60.00" };
  is("saved", (await save({ ...payload({ ...openedE, summary: "Twelve lessons." }), base: payload({ ...openedE, summary: "Something else it opened with" }) })).ok, true);
  is("its summary is written", (await now()).summary, "Twelve lessons.");

  part("A save without base (an older screen) writes what it sends, as before");
  is("saved", (await save(payload({ ...openedE, title: "Old screen title", pwyw: null }))).ok, true);
  const old = await now();
  is("every field it sent is written", [old.title, old.pwyw], ["Old screen title", null]);

  part("A free product is never left charged again and again by two tabs (Claude 5 icRk's MEDIUM on #5468)");
  const openedF: Fields = { ...openedE, title: "Old screen title", summary: "Twelve lessons.", pwyw: null };
  is("tab F makes it monthly", (await save({ ...payload({ ...openedF, every: "month" }), base: payload(openedF) })).ok, true);
  const g = await save({ ...payload({ ...openedF, price: "0" }), base: payload(openedF) });
  is("tab G, opened before, makes it free leaving billing as it opened it: refused as free", [g.ok, g.error], [false, "free"]);
  const monthly = (await readProduct((await storeForEmail(OWNER))!, id))!;
  is("the product is still paid and monthly", [monthly.priceCents > 0, monthly.recurring?.interval], [true, "month"]);
  const openedH: Fields = { ...openedF, price: (monthly.priceCents / 100).toFixed(2), every: "month" };
  is("tab H takes it back to one-time", (await save({ ...payload({ ...openedH, every: "" }), base: payload(openedH) })).ok, true);
  is("tab I makes it free", (await save({ ...payload({ ...openedF, price: "0" }), base: payload(openedF) })).ok, true);
  const j = await save({ ...payload({ ...openedF, every: "month" }), base: payload(openedF) });
  is("tab J, opened before, makes it monthly leaving the price as it opened it: refused as free", [j.ok, j.error], [false, "free"]);
  const free = (await readProduct((await storeForEmail(OWNER))!, id))!;
  is("the product is still free and one-time", [free.priceCents, free.recurring], [0, null]);

  part("The introductory and yearly prices set in one tab are kept by a stale tab that left them as it opened them (Claude 5 iYzLs's LEVE on #5468)");
  const club = await addProduct(OWNER, "Sketching club", "A page a day.", "20", null);
  if (!club.ok) throw new Error("no second product");
  const clubId = club.product.id;
  const saveClub = async (body: Record<string, unknown>) => {
    const response = await saveProduct(new NextRequest("https://marktmorgen.com/api/store/product", { method: "POST", headers: { "content-type": "application/json", "x-nimbus-store": store.sid, cookie }, body: JSON.stringify({ action: "edit", id: clubId, ...body }) }));
    return (await response.json()) as { ok: boolean; error?: string };
  };
  const readClub = async () => (await readProduct((await storeForEmail(OWNER))!, clubId))!;
  type Offers = { intro?: { price: string; count: number } | null; yearly?: { price: string } | null };
  /** The studio's payloadOf for a monthly membership, with its introductory or yearly price. */
  const member = (f: Fields, offers: Offers = {}) => ({ ...payload({ ...f, every: "month" }), intro: offers.intro ?? null, yearly: offers.yearly ?? null });
  const clubOpened: Fields = { title: "Sketching club", summary: "A page a day.", price: "20.00", pwyw: null, about: "" };
  is("made a monthly membership", (await saveClub({ ...member(clubOpened), base: payload(clubOpened) })).ok, true);
  is("tab Y sets a yearly price", (await saveClub({ ...member(clubOpened, { yearly: { price: "200" } }), base: member(clubOpened) })).ok, true);
  is("tab Z, opened before Y saved, changes only the title", (await saveClub({ ...member({ ...clubOpened, title: "Sketch club" }), base: member(clubOpened) })).ok, true);
  const yearlyKept = await readClub();
  is("Z's title is written and Y's yearly price is kept", [yearlyKept.title, yearlyKept.yearly?.cents ?? null], ["Sketch club", 20000]);
  const withYearly: Fields = { ...clubOpened, title: "Sketch club" };
  is("a tab that opened it with the yearly price and empties it clears it", (await saveClub({ ...member(withYearly), base: member(withYearly, { yearly: { price: "200.00" } }) })).ok, true);
  is("the yearly price is cleared", (await readClub()).yearly ?? null, null);
  is("tab I sets an introductory price", (await saveClub({ ...member(withYearly, { intro: { price: "10", count: 2 } }), base: member(withYearly) })).ok, true);
  is("tab J, opened before I saved, changes only the summary", (await saveClub({ ...member({ ...withYearly, summary: "Two pages a day." }), base: member(withYearly) })).ok, true);
  const introKept = await readClub();
  is("J's summary is written and I's introductory price is kept", [introKept.summary, introKept.intro?.cents ?? null], ["Two pages a day.", 1000]);
  const withIntro: Fields = { ...withYearly, summary: "Two pages a day." };
  is("a tab that opened it with the introductory price and empties it clears it", (await saveClub({ ...member(withIntro), base: member(withIntro, { intro: { price: "10.00", count: 2 } }) })).ok, true);
  is("the introductory price is cleared", (await readClub()).intro ?? null, null);

  part("One tab that lowers the price under a saved introductory or yearly price is refused, as before (Claude 3 K9t's MEDIUM on #5468)");
  const at10: Fields = { ...withIntro, price: "10.00" };
  is("(the price set to $10)", (await saveClub({ ...member(at10), base: member(withIntro) })).ok, true);
  is("(an introductory price of $5 set)", (await saveClub({ ...member(at10, { intro: { price: "5", count: 1 } }), base: member(at10) })).ok, true);
  const opened5 = member(at10, { intro: { price: "5.00", count: 1 } });
  const lowered = await saveClub({ ...member({ ...at10, price: "4" }, { intro: { price: "5.00", count: 1 } }), base: opened5 });
  is("a tab that opened it with the $5 introductory price and lowers the price to $4 is told why", [lowered.ok, lowered.error], [false, "intro_price"]);
  is("and nothing was saved: still $10 with its $5 introductory price", [(await readClub()).priceCents, (await readClub()).intro?.cents ?? null], [1000, 500]);
  is("(the introductory price cleared)", (await saveClub({ ...member(at10), base: opened5 })).ok, true);
  const at20: Fields = { ...at10, price: "20.00" };
  is("(the price set back to $20)", (await saveClub({ ...member(at20), base: member(at10) })).ok, true);
  is("(a yearly price of $200 set)", (await saveClub({ ...member(at20, { yearly: { price: "200" } }), base: member(at20) })).ok, true);
  const openedYear = member(at20, { yearly: { price: "200.00" } });
  const under = await saveClub({ ...member({ ...at20, price: "15" }, { yearly: { price: "200.00" } }), base: openedYear });
  is("a tab that opened it with the $200 yearly price and lowers the price to $15 is told why", [under.ok, under.error], [false, "yearly_price"]);
  is("and nothing was saved: still $20 with its $200 yearly price", [(await readClub()).priceCents, (await readClub()).yearly?.cents ?? null], [2000, 20000]);
  const keepsPrice = await saveClub({ ...member({ ...at20, title: "Sketching club" }, { yearly: { price: "200.00" } }), base: openedYear });
  is("a tab that leaves the price as it opened it still saves its title beside the yearly price", keepsPrice.ok, true);

  part("A base that does not read is no base, for the check as for the save (Claude 5 iYzLs's LEVE on #5468)");
  const unreadBase = { ...member({ ...at20, title: "Sketching club", price: "15" }, { yearly: { price: "200.00" } }), title: "" };
  const noBase = await saveClub({ ...member({ ...at20, title: "Sketching club", price: "15" }, { yearly: { price: "200.00" } }), base: unreadBase });
  is("an edit whose base has no title writes the typed $15, so its yearly price is checked against $15 and refused", [noBase.ok, noBase.error], [false, "yearly_price"]);
  is("and nothing was saved: still $20 with its $200 yearly price", [(await readClub()).priceCents, (await readClub()).yearly?.cents ?? null], [2000, 20000]);

  part("A base that does not read keeps nothing in the route either: the description is written like the summary (Claude 5 ibuF's LEVE on #5468)");
  const openedK: Fields = { title: "Old screen title", summary: "Twelve lessons.", price: "0.00", pwyw: null, about: "Paints, paper and six lessons." };
  is("(tab B writes a description)", (await save({ ...payload({ ...openedK, about: "B's description." }), base: payload(openedK) })).ok, true);
  const unread = await save({ ...payload({ ...openedK, summary: "Thirteen lessons.", about: "" }), base: { ...payload({ ...openedK, about: "" }), title: "" } });
  is("an edit whose base has no title saves", unread.ok, true);
  const unreadAfter = await now();
  is("its summary and its description are both written, as with no base", [unreadAfter.summary, unreadAfter.about], ["Thirteen lessons.", ""]);

  part("A stale tab that left the schedule as it opened it is checked against the schedule the save leaves (Claude 3 K9t's LEVE on #5468)");
  const ink = await addProduct(OWNER, "Ink club", "A brush a season.", "20", null);
  if (!ink.ok) throw new Error("no third product");
  const saveInk = async (body: Record<string, unknown>) => {
    const response = await saveProduct(new NextRequest("https://marktmorgen.com/api/store/product", { method: "POST", headers: { "content-type": "application/json", "x-nimbus-store": store.sid, cookie }, body: JSON.stringify({ action: "edit", id: ink.product.id, ...body }) }));
    return (await response.json()) as { ok: boolean; error?: string };
  };
  const inkOpened: Fields = { title: "Ink club", summary: "A brush a season.", price: "20.00", pwyw: null, about: "" };
  const quarterly = { ...payload({ ...inkOpened, every: "month" }), everyCount: 3 };
  is("(made a membership charged every 3 months)", (await saveInk({ ...quarterly, base: payload(inkOpened) })).ok, true);
  const monthlyIntro = { ...payload({ ...inkOpened, every: "month" }), intro: { price: "10", count: 1 } };
  is("tab B makes it monthly with a $10 introductory price", (await saveInk({ ...monthlyIntro, base: quarterly })).ok, true);
  const titled = await saveInk({ ...quarterly, title: "Ink and brush club", base: quarterly });
  is("tab A, opened before B saved, changes only the title and saves", [titled.ok, titled.error], [true, undefined]);
  const inkNow = (await readProduct((await storeForEmail(OWNER))!, ink.product.id))!;
  is("its title is written, and B's monthly schedule and introductory price are kept", [inkNow.title, inkNow.recurring?.interval, inkNow.recurring?.every ?? 1, inkNow.intro?.cents ?? null], ["Ink and brush club", "month", 1, 1000]);


  const memberClub = async (title: string) => {
    const one = await addProduct(OWNER, title, "", "20", { interval: "month", trialDays: 0, payments: 0 });
    if (!one.ok) throw new Error("no membership");
    const saved = async () => {
      const product = (await readProduct((await storeForEmail(OWNER))!, one.product.id))!;
      return { id: product.id, recurring: product.recurring ?? null, cents: product.priceCents, intro: product.intro?.cents ?? null, yearly: product.yearly?.cents ?? null };
    };
    const form = { ...payload({ title, summary: "", price: "20.00", pwyw: null, about: "" }), every: "month" };
    const send = async (body: Record<string, unknown>, base: Record<string, unknown> = form) => {
      const response = await saveProduct(new NextRequest("https://marktmorgen.com/api/store/product", { method: "POST", headers: { "content-type": "application/json", "x-nimbus-store": store.sid, cookie }, body: JSON.stringify({ action: "edit", id: one.product.id, ...body, base }) }));
      return (await response.json()) as { ok: boolean; error?: string };
    };
    return { saved, form, send };
  };

  part("How often it charges, the free trial and the number of payments are three fields, each kept on its own");
  {
    const one = await addProduct(OWNER, "Ink club", "", "20", { interval: "month", trialDays: 0, payments: 0 });
    if (!one.ok) throw new Error("no membership");
    const form = { ...payload({ title: "Ink club", summary: "", price: "20.00", pwyw: null, about: "" }), every: "month" };
    const send = async (body: Record<string, unknown>) => {
      const response = await saveProduct(new NextRequest("https://marktmorgen.com/api/store/product", { method: "POST", headers: { "content-type": "application/json", "x-nimbus-store": store.sid, cookie }, body: JSON.stringify({ action: "edit", id: one.product.id, base: form, ...body }) }));
      return ((await response.json()) as { ok: boolean }).ok;
    };
    const saved = async () => (await readProduct((await storeForEmail(OWNER))!, one.product.id))!.recurring;
    is("one tab ends it after 12 payments, another gives a 7-day trial, a third charges every year", [await send({ ...form, payments: "12" }), await send({ ...form, trial: "7" }), await send({ ...form, every: "year" })], [true, true, true]);
    is("all three are kept", await saved(), { interval: "year", trialDays: 7, payments: 12 });
    is("a tab that makes it a one-time product does", [await send({ ...form, every: "" }), await saved()], [true, null]);
    is("and one that left the schedule as it opened it keeps it so", [await send({ ...form, title: "Ink set" }), await saved()], [true, null]);
    is("one that changed the trial there makes it a membership again, as typed", [await send({ ...form, trial: "7" }), await saved()], [true, { interval: "month", trialDays: 7, payments: 0 }]);

    part("A save whose end was not told may have been written: a field typed back as it was opened is written");
    const all = { title: "Ink club", summary: "", price: "20.00", every: "month", everyCount: 1, trial: "", payments: "", intro: null, yearly: null, pwyw: null, about: "" };
    const typed = { title: "Ink set", summary: "Blue.", price: "9", every: "week", everyCount: 1, trial: "5", payments: "4", intro: null, yearly: null, pwyw: null, about: "Ink." };
    await send({ ...all, base: {} });
    const tried = formOf();
    is("(the first save lands, and its answer is lost)", await send({ ...typed, base: tried(typed, all, "unknown") }), true);
    is("the fields typed back are sent as changed", await send({ ...all, base: tried(all, all, "unknown") }), true);
    const back = (await readProduct((await storeForEmail(OWNER))!, one.product.id))!;
    is("and each is as the creator left it", [back.title, back.summary, back.priceCents, back.recurring, back.about ? await readAbout(store.statsId!, back.id) : ""], ["Ink club", "", 2000, { interval: "month", trialDays: 0, payments: 0 }, ""]);
    const quarterly = { ...all, everyCount: 3 };
    const third = formOf();
    is("charged every 3 months", [await send({ ...quarterly, base: third(quarterly, all, "unknown") }), (await readProduct((await storeForEmail(OWNER))!, one.product.id))!.recurring], [true, { interval: "month", trialDays: 0, payments: 0, every: 3 }]);
    is("back to every month", [await send({ ...all, base: third(all, all, "unknown") }), (await readProduct((await storeForEmail(OWNER))!, one.product.id))!.recurring], [true, { interval: "month", trialDays: 0, payments: 0 }]);
    const offers = { ...all, intro: { price: "5", count: 1 } };
    const again = formOf();
    await send({ ...offers, base: again(offers, all, "unknown") });
    await send({ ...all, base: again(all, all, "unknown") });
    const yearly = { ...all, yearly: { price: "100" } };
    await send({ ...yearly, base: again(yearly, all, "unknown") });
    is("(a yearly price is saved)", (await readProduct((await storeForEmail(OWNER))!, one.product.id))!.yearly?.cents, 10000);
    await send({ ...all, base: again(all, all, "unknown") });
    const clean = (await readProduct((await storeForEmail(OWNER))!, one.product.id))!;
    is("the introductory and yearly prices too", [clean.intro ?? null, clean.yearly ?? null], [null, null]);
    const choose = { ...all, every: "", pwyw: "30" };
    const once = { ...all, every: "" };
    await send({ ...once, base: {} });
    const more = formOf();
    await send({ ...choose, base: more(choose, once, "unknown") });
    is("(a price the buyer chooses is saved)", (await readProduct((await storeForEmail(OWNER))!, one.product.id))!.pwyw?.suggestedCents, 3000);
    await send({ ...once, base: more(once, once, "unknown") });
    is("and taken off again", (await readProduct((await storeForEmail(OWNER))!, one.product.id))!.pwyw, null);
  }

  part("What the form remembers of a save (lib/product-edit-base.ts)");
  {
    const { form, send, saved } = await memberClub("Color club");
    const typed = { ...form, price: "4", intro: { price: "5", count: 1 } };
    const at = formOf();
    is("(a price below its introductory price is refused)", await send(typed, at(typed, form, "refused")), { ok: false, error: "intro_price" });
    is("(another tab saves $25)", (await send({ ...form, price: "25" })).ok, true);
    const titled = { ...form, title: "Colors club" };
    is("a refused save wrote nothing: its price typed back is untouched, and the other tab's stays", [(await send(titled, at(titled, form, "saved"))).ok, (await saved()).cents], [true, 2500]);

    const other = await memberClub("Tone club");
    const low = { ...other.form, price: "9" };
    const kept = formOf();
    is("(a $9 price lands and its answer is lost)", (await other.send(low, kept(low, other.form, "unknown"))).ok, true);
    const next = { ...other.form, title: "Tones club" };
    is("the form, closed and opened again as the page still has it, saves the $20 it shows", [(await other.send(next, kept(next, other.form, "saved"))).ok, (await other.saved()).cents], [true, 2000]);
    is("(another tab saves $30)", (await other.send({ ...next, price: "30" }, next)).ok, true);
    const last = { ...next, title: "Tone club" };
    is("a save that was confirmed leaves nothing to remember", [(await other.send(last, kept(last, next, "saved"))).ok, (await other.saved()).cents], [true, 3000]);

    const map = new Map<string, Set<string>>();
    noteSave(map, "p", { price: "9", about: "x" }, ["price", "about"], "unknown");
    noteSave(map, "p", { price: "9" }, ["price", "about"], "refused");
    is("a refusal after it forgets nothing", [...map.get("p")!], ["price", "about"]);
    noteSave(map, "p", { price: "9" }, ["price", "about"], "saved");
    is("a field the confirmed save did not send is still remembered", [[...map.get("p")!], map.get("q") ?? null], [["about"], null]);
  }
  is("how a save ended, by its answer", [saveEnd(200, { ok: true }), saveEnd(400, { ok: false, error: "title" }), saveEnd(400, { ok: false, error: "intro_price", partly: true }), saveEnd(500, { ok: false, error: "server_error" }), saveEnd(429, {}), saveEnd(200, { ok: false, error: "x" }), saveEnd(400, null)], ["saved", "refused", "unknown", "unknown", "unknown", "unknown", "unknown"]);

  part("An offer left on a product that can no longer carry it goes with the next save");
  for (const [name, offer] of [["introductory", { intro: { price: "10", count: 1 } }], ["yearly", { yearly: { price: "100" } }]] as const) {
    const { form, send, saved } = await memberClub(`Glaze club ${name}`);
    is(`(it has an ${name} price)`, (await send({ ...form, ...offer })).ok, true);
    const product = (await storeForEmail(OWNER))!;
    const all = await readProduct(product, (await saved()).id);
    // As a save cut short after the schedule was written leaves it.
    const real = redis.pipeline.bind(redis);
    let locks = 0;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands[0]?.[0] === "SET" && commands[0].includes("NX") && String(commands[0][1]).includes("lock") && (locks += 1) === 2) throw new Error("synthetic: cut short");
      return real(commands);
    }) as typeof redis.pipeline;
    const cut = await send({ ...form, every: "" }, { ...form, ...offer }).catch(() => ({ ok: false }));
    redis.pipeline = real;
    is("(the save is cut short: a one-time product with the offer still on it)", [cut.ok, locks, all !== null, (await saved()).recurring, (await saved()).intro ?? (await saved()).yearly], [false, 2, true, null, name === "yearly" ? 10000 : 1000]);
    const reopened = { ...form, every: "" };
    is("its form, opened again, saves", (await send({ ...reopened, summary: "New." }, reopened)).ok, true);
    is("and the offer is gone", [(await saved()).intro, (await saved()).yearly], [null, null]);
  }

  part("Two saves at the same moment: an offer saved between another save's checks and its write is checked again under the lock (Codex U's MEDIUM on #5468)");
  /** Sends `first`, and sends `between` once `first` has made its checks and is about to take the store's lock. */
  const crossed = async (first: () => Promise<{ ok: boolean; error?: string }>, between: () => Promise<{ ok: boolean; error?: string }>) => {
    const real = redis.pipeline.bind(redis);
    let inside: { ok: boolean; error?: string } | null = null;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const [command] = commands;
      if (inside === null && command?.[0] === "SET" && command.includes("NX") && String(command[1]).includes("lock")) {
        inside = { ok: false, error: "still running" };
        redis.pipeline = real;
        inside = await between();
      }
      return real(commands);
    }) as typeof redis.pipeline;
    try {
      const outer = await first();
      return { outer, inside: inside as { ok: boolean; error?: string } | null };
    } finally {
      redis.pipeline = real;
    }
  };
  {
    const { saved, form, send } = await memberClub("Sketch club");
    const both = await crossed(() => send({ ...form, price: "4" }), () => send({ ...form, intro: { price: "5", count: 1 } }));
    is("the $5 introductory price is saved first; the $4 price is then refused", [both.inside?.ok, both.outer.ok, both.outer.error], [true, false, "intro_price"]);
    is("the product keeps its price and the introductory price", (({ cents, intro, yearly }) => ({ cents, intro, yearly }))(await saved()), { cents: 2000, intro: 500, yearly: null });
  }
  {
    const { saved, form, send } = await memberClub("Paint club");
    const both = await crossed(() => send({ ...form, price: "4" }), () => send({ ...form, yearly: { price: "100" } }));
    is("the $100 yearly price is saved first; the $4 monthly price is then refused", [both.inside?.ok, both.outer.ok, both.outer.error], [true, false, "yearly_price"]);
    is("the product keeps its price and the yearly price", (({ cents, intro, yearly }) => ({ cents, intro, yearly }))(await saved()), { cents: 2000, intro: null, yearly: 10000 });
  }
  {
    const { saved, form, send } = await memberClub("Season club");
    const both = await crossed(() => send({ ...form, everyCount: 3 }), () => send({ ...form, payments: "12" }));
    is("12 payments are saved first; every 3 months is then refused", [both.inside?.ok, both.outer.ok, both.outer.error], [true, false, "every_payments"]);
    is("and it still charges every month, 12 times", (await saved()).recurring, { interval: "month", trialDays: 0, payments: 12 });
    is("its title alone can be saved", (await send({ ...form, payments: "12", title: "Seasons club" }, { ...form, payments: "12" })).ok, true);
  }
  {
    const { saved, form, send } = await memberClub("Plans club");
    const both = await crossed(() => send({ ...form, everyCount: 3 }), async () => setStoreTiers(OWNER, [(await saved()).id, id]));
    is("put in the plans first; every 3 months is then refused", [both.inside?.ok, both.outer.ok, both.outer.error], [true, false, "every_tiers"]);
  }
  {
    const { form, send, saved } = await memberClub("Partly club");
    const real = redis.pipeline.bind(redis);
    let locks = 0;
    // The product is written, and before its introductory price is, another tab lowers the price.
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands[0]?.[0] === "SET" && commands[0].includes("NX") && String(commands[0][1]).includes("lock") && (locks += 1) === 2) {
        redis.pipeline = real;
        await send({ ...form, price: "4" });
      }
      return real(commands);
    }) as typeof redis.pipeline;
    const cut = (await send({ ...form, title: "Parts club", intro: { price: "5", count: 1 } })) as { ok: boolean; error?: string; partly?: boolean };
    redis.pipeline = real;
    is("a refusal after the product was written says so", [cut.ok, cut.error, cut.partly, (await saved()).cents], [false, "intro_price", true, 400]);
  }
  {
    const { saved, form, send } = await memberClub("Clay club");
    is("(it has a $10 introductory price)", (await send({ ...form, intro: { price: "10", count: 1 } })).ok, true);
    const opened10 = { ...form, intro: { price: "10", count: 1 } };
    is("control: one save that lowers the price and takes the introductory price off is accepted", (await send({ ...opened10, price: "9", intro: null }, opened10)).ok, true);
    is("and both are written", (({ cents, intro, yearly }) => ({ cents, intro, yearly }))(await saved()), { cents: 900, intro: null, yearly: null });
  }

  done();
}

void main();
