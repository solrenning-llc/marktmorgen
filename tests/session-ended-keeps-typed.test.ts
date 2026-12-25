/**
 * #4596 (WCAG 2.2, 2.2.5 Re-authenticating): a studio form whose session ended said only "Log in again.", so a creator
 * who did that in the same tab lost what they had typed. It now says the typed text is still here and to log in from
 * a new tab. Real components (through tests/client-hooks.ts); fetch is a stand-in and nothing is sent.
 */
import { readFileSync, readdirSync } from "node:fs";
import { DetailsForm } from "@/components/details-form";
import { RenameForm } from "@/components/rename-form";
import { SIGNED_OUT } from "@/lib/signed-out-words";
import { find, mount, texts } from "./client-hooks";
import { done, is, part } from "./check";

type Node = { type?: unknown; props?: Record<string, unknown> & { children?: unknown } };
const page = globalThis as unknown as { window: unknown; document: unknown; fetch: unknown };
page.window = Object.assign(globalThis, { dispatchEvent: () => true });
page.document = { activeElement: null, body: {} };

let answer: { status: number; body: Record<string, unknown> } = { status: 401, body: { error: "signed_out" } };
const asked: { url: string; body: Record<string, unknown> }[] = [];
page.fetch = async (url: string, init: { body: string }) => {
  asked.push({ url, body: JSON.parse(init.body) as Record<string, unknown> });
  return new Response(JSON.stringify(answer.body), { status: answer.status });
};

type View = { tree: () => unknown; settle: () => Promise<void> };
const field = (view: View, id: string) => (find(view.tree(), (n) => n.props?.id === id) as Node[])[0];
const alerts = (view: View) => (find(view.tree(), (n) => n.props?.role === "alert") as Node[]).map((n) => texts(n).join("").trim());
async function type(view: View, id: string, value: string): Promise<void> {
  (field(view, id).props!.onChange as (e: unknown) => void)({ target: { value } });
  await view.settle();
}
async function submit(view: View): Promise<void> {
  const form = (find(view.tree(), (n) => n.type === "form") as Node[])[0];
  await (form.props!.onSubmit as (e: unknown) => Promise<void>)({ preventDefault() {} });
  await view.settle();
}

async function main(): Promise<void> {
  part("The words: what happened, that the typed text is here, and where to log in");
  is("said whole", SIGNED_OUT, "Your session ended, so this was not done. Anything you typed is still on this page: log in again in a new tab, then come back to this tab and press the same button again.");

  part("The store's name and description");
  {
    const view = (await mount(DetailsForm as never, { name: "Old name", bio: "Old words" } as never)) as View;
    await type(view, "store-name", "Harbor Kitchen");
    await submit(view);
    is("the refusal says so", alerts(view), [SIGNED_OUT]);
    is("and what was typed is still in the field", field(view, "store-name").props!.value, "Harbor Kitchen");
    answer = { status: 200, body: { ok: true, name: "Harbor Kitchen", bio: "Old words" } };
    await submit(view);
    is("logged in from another tab, the same button sends it", asked.at(-1), { url: "/api/store/details", body: { name: "Harbor Kitchen", bio: "Old words" } });
    is("and the refusal is gone", alerts(view), []);
  }

  part("The store's address");
  {
    answer = { status: 401, body: { error: "signed_out" } };
    const view = (await mount(RenameForm as never, { current: "old.shop" } as never)) as View;
    const opener = (find(view.tree(), (n) => n.type === "button") as Node[])[0];
    (opener.props!.onClick as () => void)();
    await view.settle();
    await type(view, "new-handle", "harbor.kitchen");
    await submit(view);
    is("the refusal says so", alerts(view), [SIGNED_OUT]);
    is("and what was typed is still in the field", field(view, "new-handle").props!.value, "harbor.kitchen");
    answer = { status: 403, body: { error: "role" } };
    await submit(view);
    is("control: another refusal keeps its own words", alerts(view)[0].includes("session"), false);
  }

  part("Every studio form says it with the same words");
  {
    // components/mark-shipped.tsx is reserved by another change (docs/reservations/codex.md).
    const files = ["components", "lib"].flatMap((dir) => readdirSync(dir).filter((f) => /\.tsx?$/.test(f)).map((f) => `${dir}/${f}`));
    const read = files.map((file) => ({ file, text: readFileSync(file, "utf8") }));
    is("none says only to log in again", read.filter(({ text }) => /session ended\. Log in again\./i.test(text)).map(({ file }) => file), ["components/mark-shipped.tsx"]);
    const shared = read.filter(({ text }) => text.includes('from "@/lib/signed-out-words"'));
    is("and the shared words are used where they are asked for", shared.filter(({ text }) => !/signed_out[^\n]*SIGNED_OUT|SIGNED_OUT;/.test(text)).map(({ file }) => file), []);
    is("control: the forms were read", shared.length > 60, true);
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
