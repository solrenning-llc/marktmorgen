/**
 * #4596 (WCAG 2.2, 2.2.5 Re-authenticating): a studio form whose session ended said only "Log in again.", so a creator
 * who did that in the same tab lost what they had typed. It now says the typed text is still here and to log in from
 * a new tab. Real components (through tests/client-hooks.ts); fetch is a stand-in and nothing is sent.
 */
import { readFileSync, readdirSync } from "node:fs";
import { PartnerOffers } from "@/components/affiliate-studio";
import { VideosToLessons } from "@/components/course-editor";
import { DetailsForm } from "@/components/details-form";
import { ImportTool } from "@/components/import-tool";
import { RenameForm } from "@/components/rename-form";
import { SIGNED_OUT } from "@/lib/signed-out-words";
import { STUDIO_MESSAGES } from "@/lib/studio-messages";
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

  part("A partnership offer stays, with its buttons, to be answered after logging in");
  {
    answer = { status: 401, body: { error: "signed_out" } };
    const view = (await mount(PartnerOffers as never, { offers: [{ id: "offer-1", words: "20% of each sale", storeName: "Harbor Kitchen", percent: 20 }] } as never)) as View;
    const buttons = () => (find(view.tree(), (n) => n.type === "button") as Node[]);
    const before = buttons().length;
    await (buttons()[0].props!.onClick as () => Promise<void>)();
    await view.settle();
    is("both buttons are still there", [before, buttons().length], [2, 2]);
    answer = { status: 400, body: { error: "gone" } };
    await (buttons()[0].props!.onClick as () => Promise<void>)();
    await view.settle();
    is("control: an offer that is gone goes", view.tree(), null);
  }

  part("An import whose session ends part of the way stays on the page, to be canceled");
  {
    const id = "import-1";
    const job = { id, kind: "contacts", state: "receiving", expected: 1, total: 0, done: 0, email: false, counts: { errors: 0, skipped: 0, mailed: 0, unmailed: 0 } };
    for (const refused of ["rows", "finish"]) {
      const sent: string[] = [];
      const replies = page.fetch;
      page.fetch = async (_: string, init: { body: string }) => {
        const { action } = JSON.parse(init.body) as { action: string };
        sent.push(action);
        return action === refused ? new Response(JSON.stringify({ ok: false, error: "signed_out" }), { status: 401 }) : new Response(JSON.stringify({ ok: true, import: job }), { status: 200 });
      };
      const view = (await mount(ImportTool as never, { kind: "contacts", active: null, canEmail: false, storeName: "Harbor Kitchen" } as never)) as View;
      const input = (find(view.tree(), (n) => n.props?.type === "file") as Node[])[0];
      await (input.props!.onChange as (e: unknown) => Promise<void>)({ target: { files: [new File(["email\nreader@example.test\n"], "list.csv")] } });
      await view.settle();
      (field(view, "import-agreed").props!.onChange as (e: unknown) => void)({ target: { checked: true } });
      await view.settle();
      const start = (find(view.tree(), (n) => n.type === "button") as Node[]).find((n) => /^Import/.test(texts(n).join("").trim()))!;
      await (start.props!.onClick as () => Promise<void>)();
      await view.settle();
      is(`${refused} refused: nothing more is asked of a session that ended`, sent, refused === "rows" ? ["start", "rows"] : ["start", "rows", "finish"]);
      is("it says to cancel this import and start again", alerts(view).some((text) => text.includes("cancel this import and start it again")), true);
      is("and the import is still on the page, where it can be canceled", (find(view.tree(), (n) => (n.props?.job as { id?: string } | undefined)?.id === id && typeof n.props?.onCancel === "function") as Node[]).length, 1);
      page.fetch = replies;
    }
  }

  part("Videos an ended session left out say which to choose again");
  {
    answer = { status: 401, body: { error: "signed_out" } };
    const view = (await mount(VideosToLessons as never, { unit: { id: "m1", title: "One", lessons: [] }, index: 0, productId: "p1", folder: "f", room: 10, busy: false, onCourse() {}, onError() {} } as never)) as View;
    const input = (find(view.tree(), (n) => n.props?.type === "file") as Node[])[0];
    const chosen = ["a.mp4", "b.mp4"].map((name) => new File(["x"], name, { type: "video/mp4" }));
    await (input.props!.onChange as (e: unknown) => unknown)({ target: { files: chosen, value: "" } });
    await view.settle();
    await view.settle();
    const said = texts(view.tree()).join(" ");
    is("each says to choose it again, and none to press the same button", [said.split("then choose this video again here").length - 1, said.includes("press the same button")], [2, false]);

    // The session ends once the lesson is made: its video cannot go, and the empty lesson cannot be taken out.
    const replies = page.fetch;
    for (const kept of [true, false]) {
      page.fetch = async (url: string, init: { body: string }) => {
        const { op } = JSON.parse(init.body) as { op?: string };
        const lessons = op === "lesson-add" ? [{ id: "l1", title: "a" }] : [];
        return op === "lesson-add" || (op === "lesson-remove" && !kept)
          ? new Response(JSON.stringify({ ok: true, course: { modules: [{ id: "m1", title: "One", lessons }] } }), { status: 200 })
          : new Response(JSON.stringify({ ok: false, error: "signed_out" }), { status: 401 });
      };
      await (input.props!.onChange as (e: unknown) => unknown)({ target: { files: chosen, value: "" } });
      await view.settle();
      await view.settle();
      const now = texts(view.tree()).join(" ");
      is(kept ? "one that left an empty lesson says to delete it first" : "control: one whose lesson was taken out does not",
        [now.includes("then choose this video again here."), now.includes("Delete the empty lesson it left first.")], [true, kept]);
    }
    page.fetch = replies;
  }

  part("The studio's shared refusals have the words too");
  is("so a form with none of its own says them", STUDIO_MESSAGES.signed_out, SIGNED_OUT);

  part("No studio form but one says the old words");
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
