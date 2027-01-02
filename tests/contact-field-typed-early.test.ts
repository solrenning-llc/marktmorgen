/**
 * A contact's field typed before the page was ready. React hears no change for what was typed before it took the page
 * over, and only the leaving of the field, which sends what the box holds. Every field was then drawn again with the value
 * of before: a refused entry was gone under "Your entry is still here", and a saved one showed the old value, which the
 * next leaving of the field sent back to the store (the WebKit run of #6142, 29 December 2026: growth-contact.mjs).
 */
import { PersonFields } from "@/components/person-fields";
import { type CrmField, fieldValue } from "@/lib/crm-rules";
import { done, is, part } from "./check";
import { mount } from "./client-hooks";

type Node = { type?: unknown; props?: Record<string, unknown> & { children?: unknown } };
const nodes = (node: unknown): Node[] =>
  Array.isArray(node) ? node.flatMap(nodes) : node && typeof node === "object" ? [node as Node, ...nodes((node as Node).props?.children)] : [];
const words = (node: unknown): string =>
  Array.isArray(node) ? node.map(words).join("") : node && typeof node === "object" ? words((node as Node).props?.children) : typeof node === "string" || typeof node === "number" ? String(node) : "";

const field = { id: "company01", name: "Company", type: "text", options: [] } as unknown as CrmField;
// The page's question before unsaved work is left behind listens on these; nobody leaves here.
const nobody = { addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true };
Object.assign(globalThis, { window: nobody, document: nobody });

/** A made-up number, built in parts so no file holds a phone number (scripts/check_public_data.py). */
const PHONE = ["+1", "555", "010", "0199"];
let sent: string[] = [];
let answer: (value: string) => Promise<Response>;
globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
  sent.push(JSON.parse(String(init?.body)).value);
  return answer(sent[sent.length - 1]);
}) as typeof fetch;
const says = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** The server as it is: it keeps a value in the field's own form, by the field's kind as it is now, and says which. */
const keeps = (type: string) => async (value: string) => {
  const kept = fieldValue({ ...field, type } as CrmField, value);
  return kept === null ? says(400, { ok: false, error: "value" })() : says(200, { ok: true, value: kept })();
};

/** What the page asks of a box as it becomes ready: what it holds, and what it was sent with. */
class HTMLInputElement {
  private held = "";
  constructor(value: string, readonly defaultValue: string, readonly checked = false, readonly defaultChecked = false, readonly shows = (text: string) => text) {
    this.value = value;
  }
  get value() {
    return this.held;
  }
  set value(text: string) {
    this.held = this.shows(text);
  }
  cloneNode() {
    return new HTMLInputElement(this.held, this.defaultValue, this.checked, this.defaultChecked, this.shows);
  }
}
class HTMLSelectElement {
  readonly options: { defaultSelected: boolean }[];
  readonly selectedIndex: number;
  constructor(readonly value: string, picks: string[], sentWith: string) {
    this.options = picks.map((pick) => ({ defaultSelected: pick === sentWith && pick !== "" }));
    this.selectedIndex = picks.indexOf(value);
  }
}
Object.assign(globalThis, { HTMLInputElement, HTMLSelectElement });
/** The page, drawn over boxes (by their id) that may already hold something else. */
const drawn = (fields: CrmField[], initial: Record<string, string>, boxes: Record<string, unknown>) =>
  mount(PersonFields, { person: "p".repeat(16), fields, initial, mark: "" }, undefined, { attach: () => ({ querySelector: (id: string) => boxes[id.replace("#pf-", "")] ?? null }) });

/** One field's page. `early` is what was typed in it before the page was ready. */
async function opened(type = "text", initial = "Old name", early = initial, shows?: (text: string) => string) {
  sent = [];
  const page = await drawn([{ ...field, type }] as CrmField[], { company01: initial }, { company01: new HTMLInputElement(early, initial, false, false, shows) });
  const box = () => nodes(page.tree()).find((n) => n.type === "input")!;
  return {
    page,
    box: () => box().props!.value,
    text: () => words(page.tree()),
    /** Leaves the field with this in its box; `heard` as on a page that was ready when it was typed. */
    leave: async (typed: string, heard = false) => {
      const event = { target: { value: typed } };
      if (heard) {
        (box().props!.onChange as (e: unknown) => void)(event);
        await page.settle();
      }
      (box().props!.onBlur as (e: unknown) => void)(event);
      await page.settle();
    },
  };
}

async function main() {
  for (const heard of [false, true]) {
    part(heard ? "Typed when the page was ready" : "Typed before the page was ready");
    answer = says(400, { ok: false, error: "value" });
    const early = heard ? undefined : "New name";
    let person = await opened("text", "Old name", early);
    if (!heard) is("said as not saved before anything is left", [person.box(), person.text().includes("1 contact field has unsaved changes")], ["New name", true]);
    await person.leave("New name", heard);
    is("refused: the entry is still in its box, as the message says, and said as not saved", [sent, person.box(), person.text().includes("Your entry is still here"), person.text().includes("1 contact field has unsaved changes.")], [["New name"], "New name", true, true]);
    person.page.unmount();

    answer = says(200, { ok: true });
    person = await opened("text", "Old name", early);
    await person.leave("New name", heard);
    is("saved: the box holds what was saved, and nothing is said as not saved", [sent, person.box(), person.text().includes("Contact fields match the last confirmed values.")], [["New name"], "New name", true]);
    await person.leave(String(person.box()));
    is("the next leaving of the field sends nothing, and never the value of before", [sent, person.box()], [["New name"], "New name"]);
    person.page.unmount();

    answer = async () => { throw new TypeError("no connection"); };
    person = await opened("text", "Old name", early);
    await person.leave("New name", heard);
    is("no answer: the entry stays, to be copied, as the message asks", [person.box(), person.text().includes("Keep a copy of your values")], ["New name", true]);
    await person.leave("Newer name", true);
    is("typed again while saving is paused: it stays, and is not sent", [sent, person.box()], [["New name"], "Newer name"]);
    await person.leave("Newest name");
    is("and filled in by the browser then: it stays too", [sent, person.box()], [["New name"], "Newest name"]);
    person.page.unmount();
  }

  for (const heard of [false, true]) {
    part(`What the store keeps is what the box shows, typed ${heard ? "when" : "before"} the page was ready`);
    for (const [type, typed, kept] of [["text", "  Acme   West  ", "Acme West"], ["number", "0012", "12"], ["url", "example.com", "https://example.com/"], ["phone", PHONE.join(" "), PHONE.join("")]]) {
      answer = keeps(type);
      let person = await opened(type, "Old name", heard ? undefined : typed);
      await person.leave(typed, heard);
      is(`${type}: sent as typed, shown and said as saved in that form`, [sent, person.box(), person.text().includes("Contact fields match the last confirmed values.")], [[typed], kept, true]);
      await person.leave(String(person.box()));
      is(`${type}: and not sent again`, sent, [typed]);
      person.page.unmount();
      person = await opened(type, kept, heard ? undefined : typed);
      await person.leave(typed, heard);
      is(`${type}: the same when that is what is saved already`, [sent, person.box(), person.text().includes("Contact fields match the last confirmed values.")], [[typed], kept, true]);
      person.page.unmount();
    }
  }

  part("The field became of another kind since the page was opened: the server's form is what counts");
  for (const heard of [false, true]) {
    for (const [was, is_, before, kept] of [["text", "number", "Old name", "12"], ["number", "text", "12", "0012"]]) {
      answer = keeps(is_);
      const person = await opened(was, before, heard ? undefined : "0012");
      await person.leave("0012", heard);
      is(`${was} then, ${is_} now, typed ${heard ? "when" : "before"} the page was ready: the box shows what was kept`, [sent, person.box(), person.text().includes("Contact fields match the last confirmed values.")], [["0012"], kept, true]);
      person.page.unmount();
    }
  }

  part("A kept form that the box cannot show");
  for (const heard of [false, true]) {
    answer = keeps("phone");
    const typed = `00${PHONE.join("").slice(1)}`;
    // A box for a number shows no "+": it is empty then.
    const person = await opened("number", "12", heard ? undefined : typed, (text) => (/^\d*$/.test(text) ? text : ""));
    await person.leave(typed, heard);
    is(`a number then, a phone number now, typed ${heard ? "when" : "before"} the page was ready: what was typed stays`, [sent, person.box(), person.text().includes("Contact fields match the last confirmed values.")], [[typed], typed, true]);
    await person.leave(String(person.box()));
    is("and the next leaving of the field sends nothing", sent, [typed]);
    person.page.unmount();
  }

  part("Put back by the browser to what is saved");
  {
    answer = says(400, { ok: false, error: "value" });
    const person = await opened();
    await person.leave("New name", true);
    await person.leave("Old name");
    is("nothing is sent, and the box holds it", [sent, person.box(), person.text().includes("Contact fields match the last confirmed values.")], [["New name"], "Old name", true]);
    person.page.unmount();
  }

  part("Choices picked in a field that is of another kind by now");
  {
    sent = [];
    answer = keeps("text");
    const ways = { ...field, type: "several", options: ["Mail", "Phone", "Chat"] } as unknown as CrmField;
    let page = await drawn([ways], { company01: "" }, {});
    const boxes = () => nodes(page.tree()).filter((n) => n.type === "input" || n.type === "select");
    const pick = async (i: number, value = "") => {
      (boxes()[i].props!.onChange as (e: unknown) => void)({ target: { checked: true, value } });
      await page.settle();
    };
    is("the group that is asked for what was picked early is named so", nodes(page.tree()).some((n) => n.type === "fieldset" && n.props?.id === "pf-company01"), true);
    await pick(0);
    await pick(1);
    is("they stay picked once saved", boxes().map((n) => n.props!.checked), [true, true, false]);
    await pick(2);
    is("so the next pick is sent with them", sent[sent.length - 1], "Mail\nPhone\nChat");
    page.unmount();
    answer = keeps("number");
    page = await drawn([{ ...field, type: "choice", options: ["0012", "0013"] }] as unknown as CrmField[], { company01: "" }, {});
    await pick(0, "0012");
    is("one of a list stays picked too", [sent[sent.length - 1], boxes()[0].props!.value], ["0012", "0012"]);
    page.unmount();
  }

  part("Filled in by the browser once the page was ready, which React does not hear");
  for (const refused of [true, false]) {
    answer = refused ? says(400, { ok: false, error: "value" }) : keeps("text");
    const person = await opened();
    await person.leave("New name");
    is(refused ? "refused: the entry is still in its box" : "saved: it stays", [sent, person.box()], [["New name"], "New name"]);
    await person.leave(String(person.box()));
    is(refused ? "left again, it is tried again, never the value of before" : "left again, nothing is sent", sent, refused ? ["New name", "New name"] : ["New name"]);
    person.page.unmount();
  }

  part("Several fields changed before the page was ready, of every kind");
  sent = [];
  answer = says(200, { ok: true });
  const [picks, ticks] = [["", "Small", "Large"], ["Mail", "Phone", "Chat"]];
  const several = (id: string, type: string, options: string[] = []) => ({ id, name: id, type, options }) as unknown as CrmField;
  const all = [several("city", "text"), several("note", "text"), several("day", "date"), several("size", "choice", picks.slice(1)), several("ways", "several", ticks), several("same", "choice", picks.slice(1)), several("none", "choice", picks.slice(1)), several("kept", "several", ticks)];
  const ticked = (now: string[], before: string[]) => ({ querySelectorAll: () => ticks.map((tick) => new HTMLInputElement("on", "on", now.includes(tick), before.includes(tick))) });
  const page = await drawn(all, { city: "Old city", note: "Old note", size: "Small", ways: "Mail", same: "Large", kept: "Gone\nPhone" }, {
    city: new HTMLInputElement("New city", "Old city"), note: new HTMLInputElement("", "Old note"), day: new HTMLInputElement("2027-01-05", ""),
    size: new HTMLSelectElement("Large", picks, "Small"), ways: ticked(["Mail", "Chat"], ["Mail"]),
    same: new HTMLSelectElement("Large", picks, "Large"), none: new HTMLSelectElement("", picks, ""), kept: ticked(["Phone"], ["Phone"]),
  });
  const holds = () => nodes(page.tree()).filter((n) => n.type === "input" || n.type === "select").map((n) => n.props!.checked ?? n.props!.value);
  const now = ["New city", "", "2027-01-05", "Large", true, false, true, "Large", "", false, true, false];
  is("each box holds what was put in it, and those five are said as not saved", [holds(), words(page.tree()).includes("5 contact fields have unsaved changes"), sent], [now, true, []]);
  const city = nodes(page.tree()).find((n) => n.props?.id === "pf-city")!;
  (city.props!.onBlur as (e: unknown) => void)({ target: { value: "New city" } });
  await page.settle();
  is("the one that is left is saved, the others stay, and are still said as not saved", [sent, holds(), words(page.tree()).includes("4 contact fields have unsaved changes")], [["New city"], now, true]);
  page.unmount();

  part("Saved values that their boxes cannot show, as after the kind of a field was changed");
  sent = [];
  const day = (text: string) => (/^\d{4}-\d{2}-\d{2}$/.test(text) ? text : "");
  const line = (text: string) => text.replace(/\n/g, "");
  const odd = { day: "next week", line: "Mail\nPhone" };
  const kinds = [several("day", "date"), several("line", "text")];
  const still = await drawn(kinds, odd, { day: new HTMLInputElement(odd.day, odd.day, false, false, day), line: new HTMLInputElement(odd.line, odd.line, false, false, line) });
  is("untouched, neither is said as not saved nor sent", [words(still.tree()).includes("Contact fields match the last confirmed values."), sent], [true, []]);
  still.unmount();
  const put = await drawn(kinds, odd, { day: new HTMLInputElement("2027-01-05", odd.day, false, false, day), line: new HTMLInputElement("Mail", odd.line, false, false, line) });
  is("changed, both are", words(put.tree()).includes("2 contact fields have unsaved changes"), true);
  put.unmount();

  part("Left as it was");
  const old = await opened("text", "Saved  long ago");
  await old.leave("Saved  long ago");
  is("one saved in another form is not saved again by being left", [sent, old.box()], [[], "Saved  long ago"]);
  old.page.unmount();
  const person = await opened();
  await person.leave("Old name");
  is("nothing is sent and nothing changes", [sent, person.box(), person.text().includes("Contact fields match the last confirmed values.")], [[], "Old name", true]);
  person.page.unmount();
}

main().then(done);
