/**
 * What the waitlist panel says when a launch is refused (#5010 row 149), run as the creator uses it
 * (components/waitlist-panel.tsx under tests/client-hooks.ts; `fetch` is a stand-in, nothing is sent). A launch of a
 * long list takes studio requests for what it reads: without enough of them the server's own words are shown, since
 * only it knows how many are left and when they come back. Any other refusal is said in the panel's own words.
 */
import { WaitlistPanel } from "@/components/waitlist-panel";
import { find, mount, texts } from "./client-hooks";
import { done, is, part } from "./check";

const WORDS = "You have used this month's studio requests. They start again on January 1.";
// The panel puts the focus on the review's heading; the hook runner draws nothing to focus.
(globalThis as Record<string, unknown>).requestAnimationFrame = () => 0;
let answer: unknown = null;
const sent: unknown[] = [];
globalThis.fetch = (async (_url: string, init: RequestInit) => {
  sent.push(JSON.parse(String(init.body)));
  return new Response(JSON.stringify(answer), { status: 429, headers: { "content-type": "application/json" } });
}) as typeof fetch;

async function refusedWith(body: unknown): Promise<string> {
  answer = body;
  sent.length = 0;
  const panel = await mount(WaitlistPanel as (props: Record<string, unknown>) => unknown, {
    productId: "p1", initial: { soon: true, confirmed: 2, waiting: 0, launch: null, switchedOff: false }, suggestedAddress: "1 Main St, Springfield, IL 62701", price: "$39",
  });
  for (let press = 0; press < 2; press += 1) {
    const button = find(panel.tree(), (n) => n.type === "button" && /on sale/i.test(texts(n.props?.children).join("")))[0];
    await (button.props?.onClick as () => Promise<void>)();
    await panel.settle();
  }
  is("the second press asks for the launch, once", sent.map((one) => (one as { action?: string }).action), ["launch"]);
  return find(panel.tree(), (n) => n.props?.role === "alert").map((n) => texts(n.props?.children).join("")).join("|");
}

async function main(): Promise<void> {
  part("No studio requests left for the read");
  is("the server's own words", await refusedWith({ ok: false, error: "studio_used", message: WORDS }), WORDS);
  part("Refused in another way");
  is("a launch not finished: the panel's own words", /isn't finished yet/.test(await refusedWith({ ok: false, error: "busy" })), true);
  is("words that came with another refusal are not shown as this one's", (await refusedWith({ ok: false, error: "busy", message: WORDS })).includes("studio requests"), false);
  const bare = await refusedWith({ ok: false, error: "studio_used" });
  is("used up, with no words of its own: still says something", bare.length > 10 && bare !== WORDS, true);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
