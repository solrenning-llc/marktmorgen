/**
 * The sequence editor of a login the team's addresses are held back from (app/studio/email/page.tsx: let in without its
 * second step, or its lock did not read). "Not handed over" was taken for "nobody": opening a sequence that makes a
 * teammate responsible for a deal said the teammate could no longer be responsible, and the step showed another kind.
 *
 * The real component over a small hook runner. Synthetic only.
 */
import { EmailStudio } from "@/components/email-studio";
import { find, mount, texts } from "./client-hooks";
import { done, is, part } from "./check";

const listeners = { addEventListener() {}, removeEventListener() {} };
Object.assign(globalThis, { document: { ...listeners, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] }, window: { ...listeners, requestAnimationFrame: () => 0 } });

const OWNER = "editor-owner@example.com";
const MATE = "editor-mate@example.com";
const step = (id: string, action: Record<string, unknown>) => ({ id, delayHours: 24, subject: "", body: "", action });
const FLOW = {
  id: "flow_withheld_1", name: "New buyers", trigger: "buyer", active: false, createdAt: 1, steps: [step("s1", { do: "assign", assignee: MATE }), step("s2", { do: "rotate" })],
  stats: { started: 0, sent: 0, reached: 0, skipped: 0, acted: 0 }, statsAvailable: true, money: null,
};
const GONE = "This teammate can no longer be responsible for deals.";
const ALONE = "No one besides you can be responsible for deals";

/** The editor opened on FLOW, with the team handed over as `assignees`. */
async function opened(assignees: string[] | undefined) {
  const studio = await mount(EmailStudio as never, {
    email: OWNER, name: "Maker", mail: { senderName: "Maker", replyTo: OWNER, address: "1 Main St" }, counts: { total: 0, agreed: 0, left: 0, mailable: 0 }, used: 0, allowance: 100, trial: false,
    products: [], broadcasts: [], currency: "usd", moveUp: null, sells: true, flows: [FLOW], drafts: [], canSend: true, canSettings: true, canExport: true,
    automation: { forms: [], fields: [], stages: [{ id: "st1", name: "New" }] }, assignees,
  } as never);
  const [flows] = find(studio.tree(), (node) => typeof node.type === "function" && (node.type as { name?: string }).name === "Flows");
  const editor = await mount(flows.type as never, flows.props as never);
  const [edit] = find(editor.tree(), (node) => node.type === "button" && /^Edit/.test(texts(node).join("").trim()));
  await (edit.props!.onClick as () => unknown)();
  await editor.settle();
  const words = texts(editor.tree()).join(" ");
  const [kind] = find(editor.tree(), (node) => node.props !== undefined && "data-step-kind" in node.props);
  const values = (node: unknown) => find(node, (one) => one.type === "option").map((one) => one.props?.value);
  const [who] = find(editor.tree(), (node) => node.type === "select" && node.props?.value === MATE);
  return { gone: words.includes(GONE), alone: words.includes(ALONE), kind: [kind.props?.value, values(kind).includes("assign")], who: who ? values(who) : null };
}

async function main(): Promise<void> {
  part("The team held back: nothing is said of it, and the step stays as it was");
  is("no word about a teammate, and the one kept is the choice", await opened(undefined), { gone: false, alone: false, kind: ["assign", true], who: [MATE] });

  part("The team handed over");
  is("with the teammate on it: nothing to say", await opened([OWNER, MATE]), { gone: false, alone: false, kind: ["assign", true], who: [OWNER, MATE] });
  is("the teammate left, and nobody else is there: both are said", await opened([OWNER]), { gone: true, alone: true, kind: ["assign", true], who: [OWNER] });
}

main().then(done, (error) => {
  console.error(error);
  process.exit(1);
});
