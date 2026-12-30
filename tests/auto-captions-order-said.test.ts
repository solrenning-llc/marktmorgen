/**
 * What the course editor says once AI captions are ordered (components/course-editor.tsx): that they are being written
 * when the video service confirmed it started them, and, when it did not (`unconfirmed`), that this is not known, what
 * was charged, and when what does not arrive is refunded. Never "being written" for captions nobody confirmed.
 *
 * The editor's own button is pressed; the server's answers are stand-ins. Nothing is ordered.
 */
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import TermsPage from "@/app/terms/page";
import { CourseEditor } from "@/components/course-editor";
import { GIVE_UP_HOURS } from "@/lib/auto-captions-rules";
import { HELP_SECTIONS } from "@/lib/help-content";
import { streamPath } from "@/lib/stream-rules";
import { mount } from "./client-hooks";
import { done, is, part } from "./check";

const FOLDER = "e".repeat(32);
const LESSON = "lesson000006";
const PATH = streamPath(FOLDER, LESSON, "6f7c1d2e-3f40-4a5b-8c6d-7e8f9a0b1c2d");
type El = { type?: unknown; props?: Record<string, unknown> & { children?: unknown } };

const elements = (node: unknown, out: El[] = []): El[] => {
  if (Array.isArray(node)) node.forEach((one) => elements(one, out));
  else if (node && typeof node === "object") {
    out.push(node as El);
    elements((node as El).props?.children, out);
  }
  return out;
};

/** The first element of the component called `name` below `element`, with what the providers above it give. */
async function below(element: El, name: string, given: Map<unknown, unknown>): Promise<{ element: El; given: Map<unknown, unknown> } | null> {
  if (typeof element.type !== "function") return null;
  if (element.type.name === name) return { element, given };
  const mounted = await mount(element.type as (props: unknown) => unknown, element.props, given);
  const all = elements(mounted.tree());
  mounted.unmount();
  const inside = new Map(given);
  for (const one of all) if (one.type && typeof one.type === "object" && one.props && "value" in one.props) inside.set(one.type, one.props.value);
  for (const one of all) {
    const found = await below(one, name, inside);
    if (found) return found;
  }
  return null;
}

const words = (node: unknown): string =>
  typeof node === "string" || typeof node === "number" ? String(node) : Array.isArray(node) ? node.map(words).join("") : node && typeof node === "object" ? words((node as El).props?.children) : "";

const toasts: string[] = [];
const page = globalThis as unknown as { window?: unknown; CustomEvent: unknown };
page.CustomEvent = class { constructor(readonly name: string, readonly init: { detail: string }) {} };

async function order(answer: Record<string, unknown>): Promise<{ said: string[]; stays: unknown[]; wrote: unknown[]; asked: unknown[] }> {
  const course = {
    id: "c".repeat(32), certificate: false, startsAt: null,
    modules: [{ id: "module000006", title: "Module 1", dripDays: 0, lessons: [{ id: LESSON, title: "Knife skills", preview: false, video: { pathname: PATH, name: "Knife skills.mp4", bytes: 1, contentType: "video/mp4", addedAt: "2026-12-01T00:00:00.000Z" }, files: [], link: null, hasBody: false, quiz: null }] }],
  };
  const props = { productId: "p1", initial: course, folder: FOLDER, openFirst: LESSON, streams: { [PATH]: "ready" }, captions: {}, writing: {}, auto: { can: true, spoken: "en" } };
  const found = await below(createElement(CourseEditor as never, props as never) as unknown as El, "AutoCaptions", new Map<unknown, unknown>([[AppRouterContext, { refresh() {}, push() {} }]]));
  if (!found) throw new Error("the button is not on the page");
  const wrote: unknown[] = [];
  for (const [context, value] of found.given) if (value && typeof value === "object" && "wrote" in value) found.given.set(context, { ...value, wrote: (...sent: unknown[]) => wrote.push(sent) });
  const asked: unknown[] = [];
  globalThis.fetch = (async (_: unknown, init?: RequestInit) => {
    const sent = JSON.parse(String(init?.body)) as { action: string };
    asked.push(sent.action);
    return Response.json(sent.action === "quote" ? { ok: true, minutes: 10 } : answer);
  }) as typeof fetch;
  page.window = { dispatchEvent: (event: { init: { detail: string } }) => toasts.push(event.init.detail) };
  toasts.length = 0;
  const stays: unknown[] = [];
  const button = await mount(found.element.type as (props: unknown) => unknown, { ...found.element.props, onError: (message: unknown) => stays.push(message) }, found.given);
  const press = async (label: RegExp) => {
    const one = elements(button.tree()).find((node) => node.type === "button" && label.test(words(node)));
    if (!one) throw new Error(`no button ${label}`);
    (one.props!.onClick as () => void)();
    for (let i = 0; i < 5; i += 1) await button.settle();
  };
  await press(/Write captions with AI/);
  await press(/^(?!Cancel|Not now).*(\$|Order|Write)/);
  button.unmount();
  delete page.window;
  return { said: [...toasts], stays: stays.filter(Boolean), wrote, asked };
}

async function main(): Promise<void> {
  part("Started, as the video service confirmed");
  const known = await order({ ok: true, writing: ["en"], cents: 3500 });
  is("said as being written, with what was charged", known, { said: ["Charged $35.00. The captions are being written."], stays: [], wrote: [[PATH, ["en"]]], asked: ["quote", "auto"] });

  part("Not confirmed");
  const unknown = await order({ ok: true, writing: ["en"], cents: 3500, unconfirmed: true });
  is("said as not confirmed, with what was charged and when it is refunded, where it stays and not in a message that goes away", [unknown.said, ...unknown.stays], [
    [],
    `Charged $35.00. We could not confirm that the video service started these captions. We keep checking. If any do not arrive, we refund them once the video service confirms it, usually ${GIVE_UP_HOURS} hours after the order.`,
  ]);
  is("and the lesson holds the order", unknown.wrote, [[PATH, ["en"]]]);

  part("Was RED (read before review): every page that promises the refund says when it comes");
  const LATE = "once the video service confirms it";
  const least = `usually ${GIVE_UP_HOURS} hours after the request`;
  const terms = renderToStaticMarkup(createElement(TermsPage)).split("<").map((piece, at) => (at === 0 ? piece : piece.slice(piece.indexOf(">") + 1))).join("").replace(/\s+/g, " ");
  // Read in its source: the page shows this card only while the video service takes lessons.
  const feature = readFileSync("lib/feature-pages.ts", "utf8").replaceAll("${GIVE_UP_HOURS}", String(GIVE_UP_HOURS));
  const help = HELP_SECTIONS.flatMap((s) => s.items.flatMap((item) => item.a)).join(" ");
  for (const [where, words] of [["the Terms", terms], ["the features page", feature], ["the help", help]] as const) {
    is(`${where}: after the service's answer, never by a set hour`, [words.includes(LATE), words.includes(least), words.includes(`not delivered within ${GIVE_UP_HOURS} hours`)], [true, true, false]);
    is(`${where}: and at once when the service refuses`, /service refuses (it|the request)/.test(words), true);
  }
  done();
}

main().catch((error) => {
  console.log("✗ crashed:", error);
  process.exit(1);
});
