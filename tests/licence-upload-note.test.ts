/**
 * What the creator is told after they add license keys while buyers wait for one (#5285): who was given a key, and who
 * was not because their order could not be read. The real panel (components/licence-key-editor.tsx) over a stand-in of
 * the studio's own route; nothing leaves.
 */
import { LicenceKeyEditor } from "@/components/licence-key-editor";
import { DEFAULT_KEYS } from "@/lib/key-setup";
import type { Product } from "@/lib/store";
import { find, mount, texts } from "./client-hooks";
import { done, is, part } from "./check";

let answer: Record<string, unknown> = {};
globalThis.fetch = (async (_input: unknown, init?: RequestInit) =>
  Response.json(
    init?.method === "POST"
      ? answer
      : { ok: true, on: true, setup: { ...DEFAULT_KEYS, source: "pool" }, counts: { left: 3, issued: 0, revoked: 0, waiting: 0 }, keys: [], sample: "AAAA-BBBB", buyers: true },
  )) as typeof fetch;

const product = { id: "prod01", title: "Synthetic app", keys: { ...DEFAULT_KEYS, source: "pool" }, price: "40", priceCents: 4_000, recurring: null, call: null, course: null, bundle: null, link: "https://example.test/app" } as unknown as Product;
type Props = Record<string, (event?: unknown) => unknown>;
const said = (tree: unknown, role: string) => find(tree, (n) => n.props?.role === role).map((n) => texts(n).join("")).filter((text) => /waiting|Skipped|given a key/.test(text));

/** Keys pasted and sent through the panel's own form, and what it then says. */
async function send(given: Record<string, unknown>) {
  answer = given;
  const screen = await mount(LicenceKeyEditor, { product, handle: "keys-note" });
  await screen.settle();
  (find(screen.tree(), (n) => n.type === "button" && texts(n).join("") === "Paste keys")[0].props as Props).onClick();
  await screen.settle();
  (find(screen.tree(), (n) => n.type === "textarea")[0].props as Props).onChange({ target: { value: "AAAA-1111" } });
  await screen.settle();
  (find(screen.tree(), (n) => n.type === "form" && find(n, (m) => m.type === "textarea").length > 0)[0].props as Props).onSubmit({ preventDefault() {} });
  await screen.settle();
  const told = { note: said(screen.tree(), "status"), error: said(screen.tree(), "alert") };
  screen.unmount();
  return told;
}

async function main() {
  part("What the panel says of the buyers who waited");
  const kept = { ok: true, added: 2, known: 0, repeated: 0, refused: 0, overflow: 0, left: 0 };
  is("(control) nobody waited: nothing is said of them", await send({ ...kept, served: 0, unread: 0 }), { note: [], error: [] });
  is("every one was given a key", await send({ ...kept, served: 1, unread: 0 }), { note: ["1 waiting buyer was given a key and emailed it."], error: [] });
  const one = (await send({ ...kept, served: 0, unread: 1 })).note;
  is("one whose order could not be read", [one.length, /^1 waiting buyer's order could not be read, so that buyer has no key yet and keeps their place/.test(one[0])], [1, true]);
  const two = (await send({ ...kept, served: 3, unread: 2 })).note;
  is("two of five", [two.length, /^3 waiting buyers were given a key and emailed it\. 2 waiting buyers' orders could not be read, so those buyers have no key yet and keep their place/.test(two[0])], [1, true]);
  const apart = (await send({ ...kept, served: 0, unread: 0, disconnected: 1 })).note;
  is("one who paid through Stripe, not connected now", [apart.length, /^1 waiting buyer paid through Stripe, and we cannot ask Stripe about your account now, .*If Stripe is not connected, connect it, then send the same list again\. If it is, write to support@marktmorgen\.com\.$/.test(apart[0])], [1, true]);
  const several = (await send({ ...kept, served: 0, unread: 1, disconnected: 2 })).note;
  is("beside one that could not be read, each said apart", [/1 waiting buyer's order could not be read/.test(several[0]), /2 waiting buyers paid through Stripe/.test(several[0])], [true, true]);

  const left = (await send({ ...kept, served: 2, unread: 0, leaving: 1, elsewhere: 1 })).note;
  is("one being refunded, and one who paid through another Stripe account", [left.length, left[0].includes("1 waiting buyer got their money back, or a refund is on its way, so they have no key for now."), left[0].includes("1 of the buyers given a key paid through a Stripe account you used before")], [1, true, true]);

  part("The line itself could not be read");
  const partly = await send({ ok: false, error: "waiting_unread", elsewhere: 2 });
  is("some given before it stopped are said too", [partly.error.length, /^2 of the buyers given a key paid through a Stripe account you used before/.test(partly.note[0])], [1, true]);
  const unread = await send({ ok: false, error: "waiting_unread" });
  is("said as that, with what to do, and nothing said to be given", [unread.note, unread.error.length, /^We could not finish checking who is waiting for keys.*Send the same list again/.test(unread.error[0])], [[], 1, true]);
  done();
}

void main();
