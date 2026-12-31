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
import { MAX_PAY_FILES, PAY_FILE_SECONDS } from "@/lib/affiliate-payouts";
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
  const label = all((n) => n.type === "label" && n.props?.htmlFor === "batch-f")[0];
  const help = all((n) => n.props?.id === picker().props?.["aria-describedby"])[0];
  is("the picker's name is its label alone, and its help is its description", [words(label), words(help).startsWith("Each one is how the name"), help.type], ["File you paid", true, "p"]);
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

  part("Before another download, that only the last three are kept is said (a paid file let go of was confirmed as a later one)");
  const KEPT = "Only your last three downloads can be written down, each for 30 days. If you paid a file, write it down before you download again.";
  is("three files, thirty days, as the store keeps them", [MAX_PAY_FILES, PAY_FILE_SECONDS], [3, 30 * 86_400]);
  const cardWith = (heading: string) => all((n) => n.type === "div" && (n.props?.children as { type?: unknown }[] | undefined)?.[0]?.type === "h3" && words((n.props!.children as Host[])[0]) === heading)[0];
  is("beside the downloads, and where a file is written down", ["Pay everyone at once", "Write down a file you paid"].map((heading) => words(cardWith(heading)).includes(KEPT)), [true, true]);
  is("two files of the same amounts, both paid: the second by hand", words(form()).includes("If you paid both, record the other payment with Mark as paid."), true);
  is("a file that is not listed: no other is picked for it", words(form()).includes("If the file you paid is not listed, do not pick another one"), true);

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
  is("the file let go is said, the form is closed", [said.includes("do not pay it: download a new file"), form() === undefined], [true, true]);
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

  part("Refused for a file that left the list, as when the same amounts were downloaded again in another tab: that one is what to pick");
  (picker().props!.onChange as (e: unknown) => void)({ target: { value: file("e").id } });
  await view.settle();
  reply = () => Response.json({ ok: false, error: "file" }, { status: 409 });
  await submit();
  const left = all((n) => n.props?.role === "alert").map(words).join(" ");
  is("said, after what is recorded is checked, so a later file that was not paid is not written down for it", [/check each affiliate’s recorded payments first.*with a later file of the same amounts/.test(left), left.includes("If that payment is there, nothing more is needed."), left.includes("and you have not paid that one too")], [true, true, true]);
  await read([file("f"), file("e")]);

  part("The list says what it holds, and asks for a pick only when there is one to make");
  /** The page drawn again with these, while the form is open: something typed in it does it. */
  let typed = 0;
  const redraw = async (files: unknown) => {
    typed += 1;
    (all((n) => n.type === "input" && n.props?.id === "batch-r")[0].props!.onChange as (e: unknown) => void)({ target: { value: `PayPal batch ${typed}` } });
    await read(files as never);
  };
  const options = () => all((n) => n.type === "option").map((n) => words(n));
  is("two files, none picked: asked first", options()[0], "Pick the file you paid");
  (picker().props!.onChange as (e: unknown) => void)({ target: { value: file("e").id } });
  await view.settle();
  is("two files, one picked: still offered", options().length, 3);
  await redraw([{ ...file("e"), people: 2 }]);
  is("one file, picked: only that one, and its people in the plural", [options().length, options()[0].includes(": 2 affiliates, $30")], [1, true]);
  await redraw([file("f")]);
  is("one file, not the one picked: asked first", options()[0], "Pick the file you paid");

  part("While one is sent, it is not sent again");
  (picker().props!.onChange as (e: unknown) => void)({ target: { value: file("f").id } });
  await view.settle();
  let answer: (response: Response) => void = () => {};
  const before = sent.length;
  reply = (() => new Promise<Response>((resolve) => { answer = resolve; })) as never;
  const sending = submit();
  await view.settle();
  is("sent once; the button is off, and says it is busy", [sent.length - before, send().props?.disabled, send().props?.["aria-busy"]], [1, true, true]);
  answer(Response.json({ ok: true, written: 1, others: 1 }));
  await sending;
  const note = () => all((n) => n.type === "p" && n.props?.role === "status").map(words).join(" ");
  is("its answer is on the page", note().includes("do not pay it: download a new file"), true);

  part("Opening it again starts clean");
  await read([file("a")]);
  await open();
  is("what the last file said is gone, and no empty notice is left in its place", [note().includes("taken off the list"), all((n) => n.type === "p" && String(n.props?.className).startsWith("notice") && words(n) === "").length], [false, 0]);
  await read([file("a")]);
  reply = () => Response.json({ ok: false, error: "stale" }, { status: 409 });
  await submit();
  await read([file("a")]);
  (button("Cancel").props!.onClick as () => void)();
  await view.settle();
  await open();
  is("and so is what was refused before", all((n) => n.props?.role === "alert").length, 0);

  part("No file to write down: said, and nothing can be sent");
  for (const [files, said] of [[[], "No payout file is waiting to be written down."], [null, "could not be read just now"]] as const) {
    await redraw(files);
    is(files ? "none is waiting" : "the files not read", [note().includes(said), picker() === undefined, send().props?.disabled], [true, true, true]);
  }
  props.rows = [row] as never;
  await redraw([]);
  (button("Cancel").props!.onClick as () => void)();
  await view.settle();
  await open();
  is("while the files are read again, an empty list is not said to be all", [note().includes("Reading your files…"), note().includes("No payout file is waiting")], [true, false]);
  await read([]);
  is("and then it is", note().includes("No payout file is waiting to be written down."), true);
  const cancel = async () => {
    (button("Cancel").props!.onClick as () => void)();
    await view.settle();
    return Boolean(button("I have paid a file"));
  };
  for (const [what, rows, files] of [["somebody is owed", [row], []], ["a file is waiting", [], [file("a")]], ["the files were not read", [], null]] as const) {
    props.rows = [...rows] as never;
    await redraw(files);
    is(`${what}: offered`, await cancel(), true);
    await open();
  }
  await redraw([]);
  is("nobody owed and no file: the form that is open stays", Boolean(form()), true);
  is("closed: nothing is offered", await cancel(), false);

  view.unmount();
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
