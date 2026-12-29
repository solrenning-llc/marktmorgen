/**
 * A contact's field typed before the page was ready. React hears no change for what was typed before it took the page
 * over, and only the leaving of the field, which sends what the box holds. The field was then drawn again with the value
 * of before: a refused entry was gone under "Your entry is still here", and a saved one showed the old value, which the
 * next leaving of the field sent back to the store (the WebKit run of #6142, 29 December 2026: growth-contact.mjs).
 */
import { PersonFields } from "@/components/person-fields";
import type { CrmField } from "@/lib/crm-rules";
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

let sent: string[] = [];
let answer: () => Promise<Response>;
globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
  sent.push(JSON.parse(String(init?.body)).value);
  return answer();
}) as typeof fetch;
const says = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function opened() {
  sent = [];
  const page = await mount(PersonFields, { person: "p".repeat(16), fields: [field], initial: { company01: "Old name" }, mark: "" });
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
    let person = await opened();
    await person.leave("New name", heard);
    is("refused: the entry is still in its box, as the message says, and said as not saved", [sent, person.box(), person.text().includes("Your entry is still here"), person.text().includes("1 contact field has unsaved changes.")], [["New name"], "New name", true, true]);
    person.page.unmount();

    answer = says(200, { ok: true });
    person = await opened();
    await person.leave("New name", heard);
    is("saved: the box holds what was saved, and nothing is said as not saved", [sent, person.box(), person.text().includes("Contact fields match the last confirmed values.")], [["New name"], "New name", true]);
    await person.leave(String(person.box()));
    is("the next leaving of the field sends nothing, and never the value of before", [sent, person.box()], [["New name"], "New name"]);
    person.page.unmount();

    answer = async () => { throw new TypeError("no connection"); };
    person = await opened();
    await person.leave("New name", heard);
    is("no answer: the entry stays, to be copied, as the message asks", [person.box(), person.text().includes("Keep a copy of your values")], ["New name", true]);
    await person.leave("Newer name", heard);
    is("typed again while saving is paused: it stays, and is not sent", [sent, person.box()], [["New name"], "Newer name"]);
    person.page.unmount();
  }

  part("Left as it was");
  const person = await opened();
  await person.leave("Old name");
  is("nothing is sent and nothing changes", [sent, person.box(), person.text().includes("Contact fields match the last confirmed values.")], [[], "Old name", true]);
  person.page.unmount();
}

main().then(done);
