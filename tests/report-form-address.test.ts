/**
 * When the notice form cannot take a notice it names the support address, and the address is a link a person can press
 * (issue #4037): the message alone made them copy it by hand. The real form, a stand-in for the server's answer.
 */
import { ReportForm } from "@/components/report-form";
import { find, mount, texts } from "./client-hooks";
import { done, is } from "./check";

type Host = { type?: unknown; props?: Record<string, unknown> };
let answer: unknown = null;
globalThis.fetch = (async () => Response.json(answer, { status: 429 })) as unknown as typeof fetch;

async function main(): Promise<void> {
  const form = await mount(ReportForm, { url: "https://marktmorgen.com/@noticeshop" });
  for (const error of ["full", "limited"]) {
    answer = { ok: false, error };
    const host = find(form.tree(), (h) => h.type === "form")[0] as Host;
    (host.props!.onSubmit as (event: unknown) => void)({ preventDefault() {} });
    for (let i = 0; i < 10; i += 1) await form.settle();
    const alert = find(form.tree(), (h) => h.props?.role === "alert")[0] as Host;
    const link = find(alert, (h) => h.type === "a")[0] as Host | undefined;
    is(`${error}: the support address is a link`, [link?.props?.href, link && texts(link).join("")], ["mailto:support@marktmorgen.com", "support@marktmorgen.com"]);
    is(`${error}: and the message reads whole, with it once`, texts(alert).join("").split("support@marktmorgen.com").length, 2);
  }
  form.unmount();
  done();
}

void main();
