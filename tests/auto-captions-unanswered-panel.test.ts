/**
 * AI captions charged for and asked for, with no answer from the video service (lib/auto-captions.ts, "unanswered"):
 * the request stands for up to GIVE_UP_HOURS, so the lesson shows it as one being written, with when it is refunded,
 * and never keeps the button that would ask for the same captions again. A refusal keeps the panel, as before.
 * The real components; synthetic data and answers only.
 */
import { readFileSync } from "node:fs";
import * as editor from "@/components/course-editor";
import { GIVE_UP_HOURS } from "@/lib/auto-captions-rules";
import { find, mount, texts } from "./client-hooks";
import { done, is, part } from "./check";

type Node = { type: unknown; props: Record<string, unknown> };
const parts = editor as unknown as { AutoCaptions?: (props: Record<string, unknown>) => unknown; Streams?: unknown };

async function order(answer: Record<string, unknown>): Promise<{ wrote: unknown[]; said: unknown[]; open: boolean }> {
  const wrote: unknown[] = [];
  const said: unknown[] = [];
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    const action = (JSON.parse(String(init?.body)) as { action: string }).action;
    return new Response(JSON.stringify(action === "quote" ? { ok: true, minutes: 10 } : answer));
  }) as typeof fetch;
  if (!parts.AutoCaptions || !parts.Streams) return { wrote, said, open: true };
  const streams = { states: {}, learned: () => {}, captions: {}, captioned: () => {}, writing: {}, wrote: (path: string, langs: string[]) => void wrote.push([path, langs]), held: [], auto: { can: true, spoken: "en" } };
  const page = await mount(parts.AutoCaptions, { lessonId: "lesson000001", pathname: "video/1", have: [], busy: false, onError: (message: string | null) => void said.push(message) }, new Map([[parts.Streams, streams]]));
  const press = async (label: RegExp) => {
    const [button] = find(page.tree(), (n) => n.type === "button" && label.test(texts(n).join(""))) as Node[];
    (button.props.onClick as () => void)();
    await page.settle();
  };
  await press(/^Write captions with AI$/);
  await press(/^Write them for/);
  const open = find(page.tree(), (n) => n.type === "button" && /^Write them for/.test(texts(n).join(""))).length > 0;
  page.unmount();
  return { wrote, said: said.filter((message) => message !== null), open };
}

async function main(): Promise<void> {
  part("Charged, asked for, and no answer");
  const unanswered = await order({ ok: false, error: "auto_unanswered" });
  is("the lesson shows the captions as asked for, in the language chosen", unanswered.wrote, [["video/1", ["en"]]]);
  is("the button that asks for them is gone", unanswered.open, false);
  is("what happened is said, with when it is refunded", [unanswered.said.length, String(unanswered.said[0]).includes("has not answered yet"), String(unanswered.said[0]).includes(`${GIVE_UP_HOURS} hours are refunded`)], [1, true, true]);

  part("Control: a refusal keeps the panel, and nothing is shown as being written");
  const refused = await order({ ok: false, error: "auto_refunded" });
  is("nothing asked for, the button there, the refusal said", [refused.wrote, refused.open, refused.said.length], [[], true, 1]);
  const asked = await order({ ok: true, writing: ["en"], cents: 3500 });
  is("control: asked for and answered", [asked.wrote, asked.open, asked.said], [[["video/1", ["en"]]], false, []]);

  part("The line shown while they are written says when what never comes is refunded");
  const source = readFileSync("components/course-editor.tsx", "utf8");
  const line = source.slice(source.indexOf("Being written by AI: "), source.indexOf("Being written by AI: ") + 500);
  is("in the hours the code gives up at", line.includes("Any not here ${GIVE_UP_HOURS} hours after the charge are refunded on their own."), true);
  done();
}

void main();
