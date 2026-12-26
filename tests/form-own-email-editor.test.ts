/**
 * The form editor asks which question is for the person's own address only when there is more than one to choose from
 * (FormDef.own, lib/forms.ts), and sends the answer with the form. The real editor on synthetic data.
 */
import { FormsEditor } from "@/components/forms-editor";
import { parseForm, type FormDef } from "@/lib/forms";
import { find, mount, texts } from "./client-hooks";
import { done, is, part } from "./check";

const email = (id: string, label: string) => ({ id, type: "email", label, required: false });
const form = (own?: string) => parseForm({ id: "referform1", name: "Refer a friend", fields: [email("mine01", "Your email"), email("friend", "Friend's email"), { id: "name01", type: "short", label: "Your name", required: false }], offerList: false, own })!;
type Props = Record<string, unknown> & { onClick?: () => void; onChange?: (event: unknown) => void; children?: unknown };
const globals = globalThis as unknown as Record<string, unknown>;
let sent: { form?: FormDef } | null = null;
globals.requestAnimationFrame = () => 0;
globals.window = { addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true };
globals.document = { getElementById: () => null, addEventListener() {}, removeEventListener() {} };
globals.fetch = async (_url: string, init: { body: string }) => {
  sent = JSON.parse(init.body);
  return Response.json({ ok: true });
};

async function opened(def: FormDef) {
  const editor = await mount(FormsEditor as never, { saved: [{ form: def, total: 0, latest: [] }], products: [], exportBase: "/x" } as never);
  const button = (words: string) => find(editor.tree(), (node) => node.type === "button" && texts(node).join("").trim() === words)[0]?.props as Props;
  const pick = () => find(editor.tree(), (node) => node.type === "select" && (node.props as Props)["aria-describedby"] === "form-own-help")[0]?.props as Props | undefined;
  button("Edit").onClick!();
  await editor.settle();
  return { pick, settle: editor.settle, save: async () => { sent = null; button("Save form").onClick!(); await editor.settle(); return sent as { form?: FormDef } | null; } };
}

async function main(): Promise<void> {
  part("Two email questions");
  {
    const page = await opened(form());
    is("nothing is said until the creator says it", [page.pick()?.value, texts(page.pick()?.children as never)], ["", ["I have not said", "Your email", "Friend's email"]]);
    is("saved unsaid, it stays so", (await page.save())?.form?.own, undefined);
  }
  {
    const page = await opened(form());
    page.pick()?.onChange?.({ target: { value: "mine01" } });
    await page.settle();
    is("chosen, and sent with the form", [page.pick()?.value, (await page.save())?.form?.own], ["mine01", "mine01"]);
  }
  part("Said before");
  {
    const page = await opened(form("mine01"));
    is("shown as it is kept", page.pick()?.value, "mine01");
    page.pick()?.onChange?.({ target: { value: "" } });
    await page.settle();
    is("and it can be taken back", (await page.save())?.form?.own, undefined);
  }
  part("One email question");
  is("nothing to choose", (await opened(parseForm({ ...form(), fields: [form().fields[0], form().fields[2]] })!)).pick(), undefined);
  done();
}
main().catch((error: unknown) => { console.error(error); process.exit(1); });
