/**
 * A file that went up is not lost to another change being saved (issue #5010). Since a studio save waits a second for a
 * course's or a podcast's lock, and not fifteen, one that comes right after a whole audio or lesson file went up could
 * be told "busy", and the creator had to send the file again. The page now asks again by itself for a few seconds.
 *
 * The real editors, drawn alone, with a stand-in for the upload, the server and the clock.
 */
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { CourseEditor } from "@/components/course-editor";
import { PodcastEditor } from "@/components/podcast-editor";
import { applyTemplate, templateById } from "@/lib/course-templates";
import { emptyCourse } from "@/lib/course";
import { find, mount, texts } from "./client-hooks";
import { world } from "./upload-then-busy-world";
import { done, is, part } from "./check";

type Host = { type?: unknown; props?: Record<string, unknown> };
type Screen = { tree: () => unknown; settle: () => Promise<void>; unmount: () => void };

const made = applyTemplate(emptyCourse(), templateById("weekly")!);
if (!made.ok) throw new Error("no course");
const course = made.course;
const podcast = { id: "pod", episodes: [] } as unknown as Parameters<typeof PodcastEditor>[0]["initial"];

(globalThis as { window?: unknown }).window = Object.assign(new EventTarget(), { location: { href: "https://marktmorgen.test/studio" } });
(globalThis as { document?: unknown }).document = new EventTarget();

/** How many of the next answers say that another change is being saved, and what was asked. */
let busyFor = 0;
let answer: { error: string; status: number } = { error: "busy", status: 409 };
let asked: string[] = [];
globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
  asked.push(String((JSON.parse(String(init?.body)) as { pathname?: string }).pathname ?? ""));
  if (busyFor > 0) {
    busyFor -= 1;
    return Response.json({ ok: false, error: answer.error }, { status: answer.status });
  }
  return Response.json({ ok: true, course, podcast });
}) as typeof fetch;
const waits: number[] = [];
const realTimeout = globalThis.setTimeout;
globalThis.setTimeout = ((run: () => void, ms?: number) => {
  if ((ms ?? 0) >= 1_000) waits.push(ms ?? 0);
  return realTimeout(run, 0);
}) as typeof setTimeout;

const named = (tree: unknown, name: string) => find(tree, (h) => typeof h.type === "function" && (h.type as { name: string }).name === name)[0] as Host;
const settle = async (screens: Screen[]) => {
  for (let i = 0; i < 60; i += 1) for (const screen of screens) await screen.settle();
};
const alerts = (tree: unknown) => find(tree, (h) => h.props?.role === "alert").map((h) => texts(h).join(""));

/** Sends a file from the podcast's page: what the page then says. */
async function episode(): Promise<string[]> {
  const page = await mount(PodcastEditor, { productId: "p1", folder: "f", initial: podcast });
  const field = (test: (h: Host) => boolean) => find(page.tree(), (h) => test(h as Host))[0] as Host;
  (field((h) => h.type === "input" && h.props?.type === "file").props!.onChange as (e: unknown) => void)({ target: { files: [new File(["x"], "one.mp3", { type: "audio/mpeg" })] } });
  (field((h) => h.type === "input" && h.props?.type !== "file").props!.onChange as (e: unknown) => void)({ target: { value: "Episode 1" } });
  await page.settle();
  (field((h) => h.type === "button" && texts(h).join("") === "Put the episode out").props!.onClick as () => void)();
  await settle([page]);
  const said = alerts(page.tree());
  page.unmount();
  return said;
}

/** Adds a download to the course's first lesson: what the page then says. */
async function download(): Promise<string[]> {
  const router = new Map<unknown, unknown>([[AppRouterContext, { refresh() {}, push() {} }]]);
  const page = await mount(CourseEditor, { productId: "p1", folder: "f", initial: course, openFirst: course.modules[0].lessons[0].id }, router);
  const card = named(page.tree(), "ModuleCard");
  const unit = await mount(card.type as (p: unknown) => unknown, card.props, router);
  const editor = named(unit.tree(), "LessonEditor");
  const lesson = await mount(editor.type as (p: unknown) => unknown, editor.props, router);
  const label = find(lesson.tree(), (h) => h.type === "label" && texts(h).join("").includes("Add a download"))[0] as Host;
  const input = find(label, (h) => h.type === "input")[0] as Host;
  (input.props!.onChange as (e: unknown) => void)({ target: { value: "", files: [new File(["x"], "guide.pdf", { type: "application/pdf" })] } });
  await settle([lesson, unit, page]);
  const said = alerts(page.tree());
  for (const screen of [lesson, unit, page]) screen.unmount();
  return said;
}

async function main(): Promise<void> {
  for (const [name, send] of [["A podcast's episode", episode], ["A lesson's download", download]] as const) {
    part(name);
    for (const [busy, tries] of [[0, 1], [2, 3], [9, 4]] as const) {
      busyFor = busy;
      asked = [];
      waits.length = 0;
      world.sent = 0;
      const said = await send();
      is(`busy ${busy} times: the file goes up once`, world.sent, 1);
      is(`busy ${busy} times: its save is asked ${tries} time(s), a moment apart`, [asked.length, new Set(asked).size, waits.length], [tries, 1, tries - 1]);
      is(`busy ${busy} times: ${busy > 3 ? "said as busy" : "nothing is wrong"}`, said.length, busy > 3 ? 1 : 0);
    }
    answer = { error: "too_many", status: 409 };
    busyFor = 1;
    asked = [];
    const said = await send();
    is("any other answer is said at once, and not asked again", [asked.length, said.length], [1, 1]);
    answer = { error: "busy", status: 409 };
  }
  done();
}

main().catch((error) => {
  console.log(error);
  process.exit(1);
});
