/**
 * The studio never sends a payout file the creator did not see as it is now (#4479; the complete reviews of #6012).
 *
 *   - Opening "Write down a file you paid" reads the kept files again, and until they are read none can be picked or
 *     sent: the one listed before the last download is not the one just paid.
 *   - A file picked and then gone is not swapped for the one that is left.
 *   - A download closes the form, so the next opening reads the files again.
 *   - What could not be written down, or was let go, stays on the page, and the files are read again after any answer.
 *
 * Real component (through tests/client-hooks.ts), its refresh ended by the test; nothing is sent.
 */
import { AffiliateStudio } from "@/components/affiliate-studio";
import { parseAffiliateSetting } from "@/lib/affiliate-setting";
import { refreshes } from "./affiliate-payout-file-router";
import { find, mount, texts } from "./client-hooks";
import { done, is, part } from "./check";

type Host = { type?: unknown; props?: Record<string, unknown> & { children?: unknown } };
// The page's toast is a window event: nothing listens here.
(globalThis as unknown as { window: unknown }).window = new EventTarget();

const sent: { file?: string }[] = [];
let reply: () => Response = () => Response.json({ ok: true, written: 1, others: 0 });
globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
  sent.push(JSON.parse(String(init?.body)) as { file?: string });
  return reply();
}) as typeof fetch;

const row = {
  affiliate: { id: "aaaaaaaaaaaa", email: "ana@example.com", code: "ana", status: "approved", appliedAt: 1, decidedAt: 2, note: "" },
  clicks: 1, sales: 1, earned: 3000, paid: 0, owed: 3000, waiting: 0, payable: 3000, held: 0, flags: [], paidClicks: 0, link: "https://example.com/?via=ana",
};
const file = (letter: string) => ({ id: letter.repeat(24), name: `2026-11-20-${letter.repeat(6).toUpperCase()}`, currency: "usd", people: 1, cents: 3_000 });

async function main(): Promise<void> {
  const props = {
    handle: "rye", setting: parseAffiliateSetting({ enabled: true }), products: [], rows: [row], lines: [], payouts: [],
    refundsChecked: true, invoicesChecked: true, today: "2026-11-20", pendingPayoutsChecked: true, payFiles: [file("a")] as ReturnType<typeof file>[],
  };
  const view = await mount(AffiliateStudio as never, props as never);
  const all = (test: (n: Host) => boolean) => find(view.tree(), test as never) as Host[];
  const words = (n?: Host) => texts(n?.props?.children).join("").trim();
  const button = (name: string) => all((n) => n.type === "button" && words(n) === name)[0];
  const picker = () => all((n) => n.type === "select" && n.props?.id === "batch-f")[0];
  const send = () => all((n) => n.type === "button" && ["Write the file down", "Reading your files…"].includes(words(n)))[0];
  const form = () => all((n) => n.type === "form" && typeof n.props?.onSubmit === "function" && find(n, (c) => (c as Host).props?.id === "batch-d").length > 0)[0];
  const submit = async () => {
    await (form().props!.onSubmit as (e: unknown) => Promise<void>)({ preventDefault() {} });
    await view.settle();
  };
  const open = async () => {
    (button("I have paid a file").props!.onClick as () => void)();
    await view.settle();
  };
  const read = async (files: ReturnType<typeof file>[]) => {
    props.payFiles = files;
    refreshes.splice(0).forEach((end) => end());
    await view.settle();
  };

  part("While the files are read again, none can be picked or sent");
  await open();
  is("the reading was asked for", refreshes.length, 1);
  is("the picker and the button are off, and the button says why", [picker().props?.disabled, send().props?.disabled, words(send())], [true, true, "Reading your files…"]);
  await read([file("b"), file("a")]);
  is("read: both on, two files listed and none picked", [picker().props?.disabled, send().props?.disabled, picker().props?.value], [false, false, ""]);
  await submit();
  is("nothing is sent until one is picked", sent.length, 0);

  part("A file picked and then gone is not swapped for the one left");
  (picker().props!.onChange as (e: unknown) => void)({ target: { value: file("a").id } });
  await view.settle();
  is("picked", picker().props?.value, file("a").id);
  await read([file("b")]);
  (all((n) => n.type === "input" && n.props?.id === "batch-r")[0].props!.onChange as (e: unknown) => void)({ target: { value: "PayPal 1" } });
  await view.settle();
  is("the picker is empty, with one file listed", [picker().props?.value, all((n) => n.type === "option" && String(n.props?.value).length === 24).length], ["", 1]);
  await submit();
  is("and nothing is sent", sent.length, 0);

  part("A download closes the form");
  const downloads = all((n) => n.type === "form" && n.props?.action === "/api/store/affiliates/payout-batch");
  is("two ways to download", downloads.length, 2);
  for (const one of downloads) {
    if (!form()) await open();
    (one.props!.onSubmit as () => void)();
    await view.settle();
    is("closed, so opening it reads the files again", [form() === undefined, Boolean(button("I have paid a file"))], [true, true]);
  }

  part("Written down: what is left to know stays on the page, and the files are read again");
  await read([file("c")]);
  await open();
  await read([file("c")]);
  is("the only file is the one picked, named as its file is", [picker().props?.value, words(all((n) => n.type === "option" && n.props?.value === file("c").id)[0]).startsWith("2026-11-20-CCCCCC: 1 affiliate, $30")], [file("c").id, true]);
  reply = () => Response.json({ ok: true, written: 1, others: 1 });
  await submit();
  is("that file was sent", sent.map((one) => one.file), [file("c").id]);
  const said = all((n) => n.type === "p" && n.props?.role === "status").map(words).join(" ");
  is("the file let go is said, the form is closed", [said.includes("Do not pay it: download a new file"), form() === undefined], [true, true]);
  is("and the files are read again", refreshes.length, 1);

  part("Refused: said in place, the form stays, and the files are read again");
  await read([file("d")]);
  await open();
  await read([file("d")]);
  reply = () => Response.json({ ok: false, error: "stale" }, { status: 409 });
  await submit();
  is("with the list it was picked from", sent.at(-1), { date: "2026-11-20", reference: "", file: file("d").id, shown: [file("d").id] });
  is("the reason, with the form still open", [all((n) => n.props?.role === "alert").map(words).join(" ").includes("out of date"), Boolean(form()), refreshes.length], [true, true, 1]);

  await read([file("e")]);
  is("another file in its place is not picked for them", [picker().props?.value, all((n) => n.type === "option" && String(n.props?.value) === file("e").id).length], ["", 1]);

  part("Refused for a file downloaded meanwhile: the list comes with both, and none is picked");
  (picker().props!.onChange as (e: unknown) => void)({ target: { value: file("e").id } });
  await view.settle();
  reply = () => Response.json({ ok: false, error: "newer" }, { status: 409 });
  await submit();
  await read([file("f"), file("e")]);
  is("said, with the form open and the pick asked again", [all((n) => n.props?.role === "alert").map(words).join(" ").includes("pick the file you paid"), picker().props?.value], [true, ""]);

  view.unmount();
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
