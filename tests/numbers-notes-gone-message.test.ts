/**
 * A note refused because its store went away is answered 410 "gone" with a message for the creator, but the notes box
 * (components/numbers-notes.tsx) said "Check the day and the words" for every answer that was not ok, in the toast that
 * is for what worked. The box now says the answer's own message, blames the day and the words only when the route says
 * they are the problem, and keeps the sentence on the page as an alert until the next try (the findings on #5407).
 * The box's real code runs under tests/client-hooks.ts; fetch is a stand-in. Synthetic only.
 */
import { NumbersNotes } from "@/components/numbers-notes";
import { NoteStoreGoneError } from "@/lib/stats-notes";
import { find, mount, texts } from "./client-hooks";
import { done, is, part } from "./check";

type Node = { type?: unknown; props?: Record<string, unknown> & { children?: unknown } };
const said: string[] = [];
(globalThis as Record<string, unknown>).window = {
  dispatchEvent: (event: { detail?: unknown }) => {
    said.push(String(event.detail));
    return true;
  },
};

let reply: { status: number; body: unknown } = { status: 200, body: {} };
(globalThis as Record<string, unknown>).fetch = async () => new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "Content-Type": "application/json" } });

/** One press on "Add note": what the toast said, and what is on the page as an alert after it. */
async function submitOnce(press: "add" | "remove" = "add"): Promise<{ toast: string[]; alert: string[] }> {
  said.length = 0;
  const box = await mount(NumbersNotes as (p: Record<string, unknown>) => unknown, {
    notes: [{ id: "a1b2c3d4", day: "2026-11-20", text: "A launch" }],
    onChange: () => {},
    from: "2026-11-01",
    to: "2026-11-30",
    today: "2026-11-22",
  });
  if (press === "add") {
    const form = find(box.tree(), (n: Node) => n.type === "form")[0] as Node;
    await (form.props?.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => {} });
  } else {
    const remove = find(box.tree(), (n: Node) => n.type === "button" && String(n.props?.["aria-label"] ?? "").startsWith("Remove"))[0] as Node;
    (remove.props?.onClick as () => void)();
  }
  await box.settle();
  const alert = find(box.tree(), (n: Node) => n.props?.role === "alert").flatMap((n) => texts(n));
  box.unmount();
  return { toast: [...said], alert };
}

const WORDS = "That did not save. Check the day and the words, and try again.";
const GONE = "That did not save, because this store is no longer open here. Reload the page to see your stores.";
const UNSURE = "We could not confirm that change. Try again: the same note is never added twice.";

async function main(): Promise<void> {
  part("A refusal that carries its reason says it, on the page and not in the toast");
  const gone = new NoteStoreGoneError().message;
  is("the store went away while the note was sent", gone, "Your note was not saved, because this store is no longer open here. Reload the page to see your stores.");
  for (const [name, status, error, message] of [
    ["the store went away", 410, "gone", gone],
    ["today's requests are used", 429, "studio_used", "Too many of these today. Try again tomorrow, or write to support."],
    ["the account is locked", 403, "locked", "Log in again to finish."],
  ] as const) {
    reply = { status, body: { ok: false, error, message } };
    is(name, await submitOnce(), { toast: [], alert: [message] });
  }

  part("Without a reason, the day and the words are blamed only when they are the problem");
  for (const [name, status, body, sentence] of [
    ["the day or the words are refused", 400, { ok: false, error: "invalid" }, WORDS],
    ["the store was already gone", 409, { ok: false, error: "store_gone" }, GONE],
    ["the account has no store", 400, { ok: false, error: "none" }, GONE],
    ["logged out", 401, { ok: false, error: "signed_out" }, "That did not save, because you are logged out. Log in, then try again."],
    ["the site failed: it may have been saved", 500, { ok: false, error: "server_error" }, UNSURE],
    ["a blank message is never said", 410, { ok: false, error: "gone", message: "   " }, UNSURE],
    ["a message that is not words is never said", 410, { ok: false, error: "gone", message: 7 }, UNSURE],
  ] as const) {
    reply = { status, body };
    is(name, await submitOnce(), { toast: [], alert: [sentence] });
  }
  reply = { status: 500, body: { ok: false, error: "server_error" } };
  is("a removal that failed says the same", await submitOnce("remove"), { toast: [], alert: [UNSURE] });

  part("A connection that fails");
  const answering = globalThis.fetch;
  (globalThis as Record<string, unknown>).fetch = async () => {
    throw new TypeError("fetch failed");
  };
  is("it is not said to have been refused", await submitOnce(), { toast: [], alert: ["We could not reach the site, so that may not have saved. Check your connection and try again: the same note is never added twice."] });
  (globalThis as Record<string, unknown>).fetch = answering;

  part("A kept note still confirms, with nothing left on the page");
  reply = { status: 200, body: { ok: true, notes: [{ id: "n1", day: "2026-11-22", text: "Posted the reel" }] } };
  is("Note added.", await submitOnce(), { toast: ["Note added."], alert: [] });

  part("The refusal goes at the next try");
  {
    reply = { status: 400, body: { ok: false, error: "invalid" } };
    const box = await mount(NumbersNotes as (p: Record<string, unknown>) => unknown, { notes: [], onChange: () => {}, from: "2026-11-01", to: "2026-11-30", today: "2026-11-22" });
    const submit = async () => {
      const form = find(box.tree(), (n: Node) => n.type === "form")[0] as Node;
      await (form.props?.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => {} });
      await box.settle();
      return find(box.tree(), (n: Node) => n.props?.role === "alert").length;
    };
    is("refused: one alert", await submit(), 1);
    reply = { status: 200, body: { ok: true, notes: [] } };
    is("kept: none", await submit(), 0);
    box.unmount();
  }

  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
