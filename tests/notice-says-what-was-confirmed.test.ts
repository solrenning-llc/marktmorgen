/**
 * What the email about a notice says its sender confirmed. It said of every notice that the sender is authorized to
 * act, under penalty of perjury: only a copyright notice asks for that. Each email now repeats the two sentences
 * that kind of notice showed beside its boxes.
 */
import { ReportForm } from "@/components/report-form";
import { REPORT_KINDS, readReport } from "@/lib/takedown-rules";
import { fileReport } from "@/lib/takedown";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { find, mount, texts } from "./client-hooks";

process.env.RESEND_API_KEY = "re_test_a_stand_in_key_for_tests_only";
const sent: { text: string }[] = [];
globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
  sent.push(JSON.parse(String(init?.body)) as { text: string });
  return new Response(JSON.stringify({ id: `email_${sent.length}` }));
}) as typeof fetch;

/** The sentences beside the two boxes of the form, for one kind of notice. */
async function boxes(kind: string): Promise<string[]> {
  const view = await mount(ReportForm as never, {} as never);
  const radio = find(view.tree(), (n) => n.type === "input" && n.props?.type === "radio" && n.props?.value === kind)[0]
    ?? find(view.tree(), (n) => n.type === "input" && n.props?.type === "radio")[(REPORT_KINDS as readonly string[]).indexOf(kind)];
  (radio.props!.onChange as (e: unknown) => void)({ target: { value: kind, checked: true } });
  await view.settle();
  const labels = find(view.tree(), (n) => n.type === "label" && find(n as never, (m) => m.type === "input" && m.props?.type === "checkbox").length === 1);
  return labels.map((n) => texts(n).join("").replace(/\s+/g, " ").trim());
}

async function main() {
  redis.clear();
  const emails: Record<string, string> = {};
  for (const kind of REPORT_KINDS) {
    part(kind === "copyright" ? "A copyright notice" : "Other illegal content");
    const read = readReport({
      kind, url: "https://marktmorgen.com/@harbor", work: "A song of mine is played on this page.", original: "", name: "Rita Notifier",
      email: "rita@example.com", contact: "+1 555 0100", signature: "Rita Notifier", goodFaith: true, accurate: true,
    });
    if (!read.ok) throw new Error(read.problem);
    is("the notice is sent", await fileReport(read.report, `203.0.113.${sent.length + 1}`, "https://marktmorgen.com"), "sent");
    emails[kind] = sent[sent.length - 1].text;
    const said = await boxes(kind);
    is("the form has two statements to confirm", said.length, 2);
    is("the email repeats each as it was shown", said.map((words) => emails[kind].includes(`"${words}"`)), [true, true]);
  }
  part("Read before review: the kind is changed after the boxes were checked");
  const view = await mount(ReportForm as never, {} as never);
  const checks = () => find(view.tree(), (n) => n.type === "input" && n.props?.type === "checkbox").map((n) => n.props!.checked);
  const radios = () => find(view.tree(), (n) => n.type === "input" && n.props?.type === "radio");
  const press = async (n: { props?: Record<string, unknown> }) => {
    (n.props!.onChange as (e: unknown) => void)({ target: { checked: true } });
    await view.settle();
  };
  for (const at of [0, 1]) await press(find(view.tree(), (n) => n.type === "input" && n.props?.type === "checkbox")[at]);
  is("(control) both are checked", checks(), [true, true]);
  await press(radios()[0]);
  is("the same kind again leaves them", checks(), [true, true]);
  await press(radios()[1]);
  is("the other kind asks for its own two", [checks(), radios()[1].props!.checked], [[false, false], true]);

  is("penalty of perjury is said of a copyright notice alone", [/perjury/.test(emails.copyright), /perjury|authorized/.test(emails.other)], [true, false]);
  done();
}
void main();
