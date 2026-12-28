/**
 * The contact form answers what the sender knows (board #5285, row #2649: Claude 5's MÉDIO and LEVE 2 on #2649).
 * A send whose answer is not known (the provider timed out or answered 5xx, so it may have been accepted) used to be
 * shown as "We could not send it just now. Try again", and sending again changed nothing for a day, because the
 * message's once-only key holds that long. Now sendContact tells the three apart, by behavior, not by reading its
 * source:
 *
 *   - accepted: "sent", and the message is filed in the studio inbox;
 *   - not known: "uncertain", whose notice says it may have reached the store, that sending it again today does not
 *     send it twice, and when to send it again; the visitor is never told it failed;
 *   - refused for certain: "error", as before.
 *
 * Synthetic only: the Redis stand-in and a Resend stand-in whose answer each case sets.
 */
import { claimHandle, ensureStatsId, setContact, storeForEmail } from "@/lib/store";
import { claimOnce, letGoOnce } from "@/lib/email";
import { sendContact } from "@/lib/store-contact";
import { contactWords } from "@/lib/buyer-words/contact";
import { LANGUAGE_CODES } from "@/lib/store-language";
import { store as redis } from "./redis-stub";
import { conversationCount } from "@/lib/inbox";
import { installSesMailFixture } from "./ses-mail-fixture";
import { done, is, part } from "./check";

/** The status Resend answers with, and how many sends reached it. */
let status = 200;
let posts = 0;
/** The sender never answers: the request is cut off after it was sent. */
let silent = false;
/** The once-only name each send carried. */
const keys: string[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.hostname === "api.resend.com") {
    posts += 1;
    keys.push(String(new Headers(init?.headers).get("idempotency-key")));
    if (silent) throw new DOMException("The operation timed out.", "TimeoutError");
    return status === 200 ? new Response(JSON.stringify({ id: `email_${posts}` })) : new Response(JSON.stringify({ message: "stand-in" }), { status });
  }
  return new Response("{}", { status: 404 });
}) as typeof fetch;


async function main(): Promise<void> {
  redis.clear();
  process.env.RESEND_API_KEY = "re_test_contact_only";
  const owner = "outcome@example.com";
  await claimHandle(owner, "outcomeshop", "Outcome Shop", "");
  await ensureStatsId(owner);
  await setContact(owner, { on: true });
  const store = (await storeForEmail(owner))!;
  const send = (ip: string, message: string) => sendContact({ store, name: "Dana", email: "dana@example.com", message, ip });

  part("Accepted by the sender");
  status = 200;
  is("sent", await send("2.2.2.1", "Hello! Could we work together on a cookbook for a magazine?"), "sent");
  is("and filed in the studio inbox", await conversationCount(store.statsId), 1);

  part("An answer that is not known (5xx)");
  status = 503;
  const before = posts;
  is("uncertain, never told it failed", await send("2.2.2.2", "Hello again! I would love to hear about your next workshop dates."), "uncertain");
  is("control: the send did reach the sender stand-in", posts > before, true);
  is("a message whose sending is not known is not filed as one that arrived", await conversationCount(store.statsId), 1);

  part("Refused for certain (4xx)");
  status = 422;
  is("error, as before", await send("2.2.2.3", "One more question about the bakery course and its dates, please."), "error");

  part("Read before review: the same message pressed again");
  const again = "Do you ship the sourdough starter kit to Portugal in the spring?";
  silent = true;
  status = 200;
  is("an answer that never comes is not known either", await send("2.2.2.4", again), "uncertain");
  silent = false;
  let reached = posts;
  is("the same day it is still not known, never a failure, and nothing is sent twice", [await send("2.2.2.5", again), posts - reached], ["uncertain", 0]);
  is("another message goes", [await send("2.2.2.5", `${again} And to Spain?`), posts - reached], ["sent", 1]);
  const claims = redis.keys().filter((one) => one.startsWith("nl:ses:once:"));
  is("each is held for a day", claims.every((one) => { const left = Number(redis.run(["TTL", one])); return left > 86_000 && left <= 86_400; }), true);
  // The day over, by its end alone: the sender's own test allowance is not good for a day.
  redis.run(["DEL", ...claims]);
  reached = posts;
  is("a day later, sent again as the notice says, it goes", [await send("2.2.2.6", again), posts - reached], ["sent", 1]);
  is("under a name of its own for the sender, which may keep the first one's for good", new Set(keys).size, keys.length);
  status = 422;
  const refused = "Is the bread workshop open to people who have never baked before?";
  is("one that was refused", await send("2.2.2.7", refused), "error");
  status = 200;
  is("is not held: the next press sends it", await send("2.2.2.7", refused), "sent");
  const pipeline = redis.pipeline;
  reached = posts;
  for (const [what, answer] of [["another word", ["odd"]], ["no answer at all", []]] as const) {
    redis.pipeline = (async (commands: (string | number)[][]) => (String(commands[0]?.[1]).startsWith("nl:ses:once:") ? answer : pipeline.call(redis, commands))) as typeof redis.pipeline;
    is(`a claim whose answer is ${what} sends nothing`, [await send("2.2.2.8", "Could you bake a wedding cake for sixty people in June?"), posts - reached], ["error", 0]);
  }
  redis.pipeline = pipeline;
  is("one known to have gone, pressed again, is said to have gone, and nothing is sent or filed twice", [await send("2.2.2.7", refused), posts - reached, (await conversationCount(store.statsId)) - 1], ["sent", 0, 3]);
  for (const [n, landed, what] of [[1, true, "lost after it was taken"], [2, false, "lost before it was taken"]] as const) {
    const words = `Do you teach laminated dough in the autumn course, part ${n}?`;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands[0]?.[0] !== "SET" || !String(commands[0][1]).startsWith("nl:ses:once:") || commands[0][3] !== "NX") return pipeline.call(redis, commands);
      if (landed) await pipeline.call(redis, commands);
      throw new Error("the answer was lost");
    }) as typeof redis.pipeline;
    reached = posts;
    const first = await send(`2.2.3.${n}`, words);
    redis.pipeline = pipeline;
    is(`a claim ${what}: the message goes once, never held for a day by nobody`, [first, await send(`2.2.3.${n}`, words), posts - reached], landed ? ["sent", "sent", 1] : ["error", "sent", 1]);
  }

  {
    const words = "Which flour do you use for the rye loaf in the first lesson?";
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (!["SET", "GET"].includes(String(commands[0]?.[0])) || !String(commands[0][1]).startsWith("nl:ses:once:")) return pipeline.call(redis, commands);
      await pipeline.call(redis, commands);
      throw new Error("the answer was lost");
    }) as typeof redis.pipeline;
    reached = posts;
    const first = await send("2.2.3.3", words);
    redis.pipeline = pipeline;
    is("a claim taken, whose answer and reading back were both lost: let go of, so the next press sends it", [first, await send("2.2.3.3", words), posts - reached], ["error", "sent", 1]);
    // The store's messages of the day are counted from the start again: this file sends more than a store takes in one.
    for (const key of redis.keys().filter((one) => one.includes("contact-store"))) redis.run(["DEL", key]);
    const flour = "Which mill does the spelt flour of the second lesson come from?";
    is("(control) one that goes", await send("2.2.3.4", flour), "sent");
    reached = posts;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands[0]?.[0] === "GET" && String(commands[0][1]).startsWith("nl:ses:once:")) throw new Error("no answer");
      return pipeline.call(redis, commands);
    }) as typeof redis.pipeline;
    const unread = await send("2.2.3.4", flour);
    redis.pipeline = pipeline;
    is("pressed again while its claim, known to be another press's, cannot be read: not confirmed, never a failure, and the claim stays", [unread, await send("2.2.3.4", flour), posts - reached], ["uncertain", "sent", 0]);
    const late = "Does the course on enriched dough start again in September?";
    let landing: (string | number)[][] | null = null;
    let let_go = false;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const [name, key] = [commands[0]?.[0], String(commands[0]?.[1])];
      if (name === "SET" && key.startsWith("nl:ses:once:") && commands[0][3] === "NX") {
        landing = commands;
        throw new Error("timed out");
      }
      const replies = await pipeline.call(redis, commands);
      // The write lands only after the reading back found nothing.
      if (name === "GET" && key.startsWith("nl:ses:once:") && landing) await pipeline.call(redis, landing);
      if (name === "EVAL" && String(commands[0][3]).startsWith("nl:ses:once:")) let_go = true;
      return replies;
    }) as typeof redis.pipeline;
    const first2 = await send("2.2.3.5", late);
    redis.pipeline = pipeline;
    is("a claim that lands after it was read back as not there is let go of too, so the next press sends it", [first2, let_go, await send("2.2.3.5", late)], ["error", true, "sent"]);
    const older = "Do you still have places for the sourdough weekend in March?";
    await claimOnce(`before-${older}`);
    const [key] = redis.keys().filter((one) => one.startsWith("nl:ses:once:") && redis.run(["GET", one]) !== "sent");
    redis.run(["SET", key, "1", "EX", 86_400]);
    is("one Amazon's own claim held before this one was: held, not unknown", await claimOnce(`before-${older}`), "held");
    redis.run(["SET", key, "another", "EX", 86_400]);
    let asked = 0;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands[0]?.[0] === "DEL" && ++asked === 1) throw new Error("no answer");
      return pipeline.call(redis, commands);
    }) as typeof redis.pipeline;
    await letGoOnce(`before-${older}`, "mine");
    redis.pipeline = pipeline;
    is("the second try at letting go never takes another call's claim", [asked, redis.run(["GET", key])], [1, "another"]);
    redis.run(["DEL", key]);
  }

  {
    const words = "Is there a class for children during the winter holidays?";
    status = 422;
    let drops = 0;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands[0]?.[0] === "DEL" && String(commands[0][1]).startsWith("nl:ses:once:") && ++drops === 1) throw new Error("no answer");
      return pipeline.call(redis, commands);
    }) as typeof redis.pipeline;
    const first = await send("2.2.4.1", words);
    redis.pipeline = pipeline;
    status = 200;
    is("a refused message whose claim is not let go of at once is let go of at the second try", [first, drops, await send("2.2.4.1", words)], ["error", 1, "sent"]);
  }

  part("Through Amazon: one claim for the message, and no other that could hold it while nobody sends it");
  {
    const amazon = installSesMailFixture();
    amazon.configure();
    await amazon.setReady(true);
    const other = "outcome-amazon@example.com";
    await claimHandle(other, "outcomeamazon", "Outcome Amazon", "");
    await ensureStatsId(other);
    await setContact(other, { on: true });
    const shop = (await storeForEmail(other))!;
    const write = (ip: string, message: string) => sendContact({ store: shop, name: "Dana", email: "dana@example.com", message, ip });
    const claims: unknown[] = [];
    redis.pipeline = (async (commands: (string | number)[][]) => {
      for (const c of commands) if (c[0] === "SET" && String(c[1]).startsWith("nl:ses:once:") && c.includes("NX")) claims.push(c[1]);
      return pipeline.call(redis, commands);
    }) as typeof redis.pipeline;
    const words = "Do you sell the bread knife from the video on its own?";
    is("it goes", [await write("2.2.4.2", words), amazon.sent.map((one) => one.provider), claims.length], ["sent", ["ses"], 1]);
    is("and pressed again it is said to have gone", [await write("2.2.4.2", words), amazon.sent.length], ["sent", 1]);
    amazon.setSesOutcome("lost");
    is("an answer lost on the way is not known", [await write("2.2.4.3", `${words} And the board?`), amazon.sent.length], ["uncertain", 1]);
    redis.pipeline = pipeline;
    amazon.restore();
  }

  part("The notice for an answer that is not known, in every language");
  for (const code of LANGUAGE_CODES) {
    const words = contactWords(code);
    const notice = words.notices.uncertain;
    is(`${code}: there is a notice of its own`, Boolean(notice?.title && notice?.body), true);
    is(`${code}: it is not the failure notice`, notice?.title !== words.notices.error.title && notice?.body !== words.notices.error.body, true);
  }
  const en = contactWords("en").notices.uncertain as { title: string; body: string } | undefined;
  is("en: it says the message may have reached the store", en?.body.includes("may already have reached") ?? false, true);
  is("en: it says sending it again today does not send it twice", en?.body.includes("will not send it twice") ?? false, true);
  done();
}

main().catch((error) => {
  console.log("✗ crashed:", error);
  process.exit(1);
});
