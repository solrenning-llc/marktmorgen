/**
 * What a contact's checked write costs in database commands, at its worst, held (review of #3448 by Claude 3,
 * MEDIUM 2, rules 26 and 27). Upstash bills a script as one command plus every redis.call it runs
 * (lib/capped-count.ts), so a script counts as 1 + what is inside it, not as 1. Before this, the worst case of
 * upsertContact was written down as 21 commands with the script counted once, and unsubscribe, tokensFor and
 * takeBackClicks gained commands that no line named.
 *
 * The figures come from lib/contacts.ts (CONTACT_WRITE_CALLS, CONTACT_COMMANDS_MOST); this holds that they are the
 * script's own calls, that one round of each path really stays inside them, and that they are named where the
 * paths are paid for (tests/plan-cost-registry.ts). The room's own charge scripts (lib/store-data.ts TAKE_DATA) are
 * left out of every count here, and no line prices their commands yet (#6508).
 */
import { readFileSync } from "node:fs";
import { CONTACT_COMMANDS_MOST, CONTACT_FENCED_WRITE_CALLS, CONTACT_FENCED_WRITE_IF, CONTACT_WRITE_CALLS, CONTACT_WRITE_IF, leadsKey, noteProduct, orderRoom, takeBackClicks, tokensFor, unsubscribe, upsertContact } from "@/lib/contacts";
import { store as redis } from "./redis-stub";
import { ROOM } from "./data-room";
import { COMMAND, ORDER_CONTACT_WRITE } from "./plan-cost-registry";
import { COMMANDS } from "./traffic-cost";
import { done, is, part } from "./check";

type Commands = (string | number)[][];
const real = redis.pipeline.bind(redis);

/** Commands as Upstash bills them for one trip: each command 1, a script 1 plus the calls it makes inside. */
function billed(commands: Commands, scriptCalls: number): number {
  let total = 0;
  for (const c of commands) {
    const head = String(c[1] ?? "");
    if (c[0] !== "EVAL") total += 1;
    else if (head.startsWith("-- marktmorgen:store-data:")) continue;
    else if (head.startsWith("-- marktmorgen:contact-write-if:v2")) total += 1 + scriptCalls;
    else if (head.startsWith("-- marktmorgen:contact-fenced-write-if:v4")) total += 1 + CONTACT_FENCED_WRITE_CALLS;
    else if (head.startsWith("-- marktmorgen:contact-cas-hset:v1")) total += 1 + 2 * ((c.length - 4) / 3);
    // lib/contacts.ts TOKEN_CAS_HSET: for each address (its keys after the list's and the prints'), its row, its print,
    // the record and the row written.
    else if (head.startsWith("-- marktmorgen:contact-token-cas-hset:v1")) total += 1 + 4 * (Number(c[2]) - 2);
    else total += 1000; // a script this test does not know is not free
  }
  return total;
}

/** `scriptCalls`: what CONTACT_WRITE_IF runs for the path measured (an unsubscribe: the row, the row written, the left count). */
async function measure(run: () => Promise<unknown>, scriptCalls = CONTACT_WRITE_CALLS): Promise<number> {
  let sum = 0;
  redis.pipeline = async (commands: Commands) => {
    sum += billed(commands, scriptCalls);
    return real(commands);
  };
  try {
    await run();
  } finally {
    redis.pipeline = real;
  }
  return sum;
}

async function main() {
  redis.clear();

  part("the script's calls");
  {
    const written = (CONTACT_WRITE_IF.match(/redis\.call\(/g) ?? []).length;
    // The counts line holds INCR and DECR as alternatives, of which one runs.
    is("CONTACT_WRITE_CALLS is the most redis.call a run of CONTACT_WRITE_IF makes (the INCR/DECR pair counted once)", CONTACT_WRITE_CALLS, written - 1);
    // Nine since #4026 (Claude 7, 15 November 2026): the companies' deletion mark is lifted in the same step as the
    // suppression, one DEL more, raising every figure built on it; none is lowered.
    is("and it is the nine it was reviewed at: two reads, the row, the lifted mark, the companies' lifted mark, both counts, the stores joined (2)", CONTACT_WRITE_CALLS, 9);
    const fenced = (CONTACT_FENCED_WRITE_IF.match(/redis\.call\(/g) ?? []).length;
    is("CONTACT_FENCED_WRITE_CALLS is the most redis.call a run of CONTACT_FENCED_WRITE_IF makes (the INCR/DECR pair counted once)", CONTACT_FENCED_WRITE_CALLS, fenced - 1);
    // Merge of main into #4026 (16 November 2026): the fenced script lifts the companies' mark with the print too.
    is("and it is CONTACT_WRITE_CALLS with the fence's PTTL and TIME (#4268): eleven, the companies' lifted mark included (#4026)", CONTACT_FENCED_WRITE_CALLS, 11);
  }

  part("the worst case of each path, scripts counted by what they run");
  {
    const t = CONTACT_COMMANDS_MOST;
    is("a sign-up's round: its 3 reads, the mark's time, the script and its calls, at the dearer (fenced) script", t.upsertRound, 3 + 1 + 1 + CONTACT_FENCED_WRITE_CALLS);
    is("the fenced script costs at least the unfenced one", CONTACT_FENCED_WRITE_CALLS >= CONTACT_WRITE_CALLS, true);
    is("a sign-up at the most: 3 rounds lost, and the 2 reads that read an unknown answer back", t.upsert, t.tries * t.upsertRound + 2);
    is("an unsubscribe round: the link, the row, the script and its 3 calls (row, row written, left)", t.unsubscribeRound, 1 + 1 + 1 + 3);
    is("an unsubscribe at the most", t.unsubscribe, t.tries * t.unsubscribeRound);
    is("a purchase noted: two rounds lost at the check (3 each), and one written (13)", [t.noteProductRound, t.noteProduct], [13, 19]);
    is("which is no less than over a row the contacts' own slot counts, its charge scripts left out: the row, the checked write (1 + 2) and, once, its read back", t.noteProduct >= t.tries * 4 + 1, true);
    is("taking back the permission: the row, the checked write (1 + 2) and, once, its read back", [t.takeBackRound, t.takeBack], [4, t.tries * 4 + 1]);
    is("links for n addresses: per round both reads and one script with 4 calls each (row, print, record, row written)", [t.tokens(1), t.tokens(10)], [t.tries * (2 + 1 + 4), t.tries * (2 + 1 + 10 * 4)]);
    is("an order's sign-up is inside its own line, order-contact-write", t.upsert * COMMAND <= ORDER_CONTACT_WRITE, true);
  }

  part("one round of each really stays inside its figure");
  {
    const list = "cost_list", email = "cost@example.com";
    const sid = "0123456789abcdef0123456789abcdef";
    const first = await measure(() => upsertContact(list, email, { agreed: true, explicit: true, source: "free", sid }, ROOM));
    is("a new sign-up, no race", first <= CONTACT_COMMANDS_MOST.upsertRound, true);
    is("and it stays inside a later page's commands, as a public request's work does", first + 2 <= COMMANDS.laterPage + COMMANDS.laterCount, true);
    const again = await measure(() => upsertContact(list, email, { agreed: true, explicit: true, source: "free", sid, productId: "p1", title: "T" }, ROOM));
    is("a sign-up over an existing row, no race", again <= CONTACT_COMMANDS_MOST.upsertRound, true);
    redis.run(["SET", "cost:fence", "1", "EX", 3600]);
    const fencedRound = await measure(() => upsertContact(list, "fenced@example.com", { agreed: true, explicit: true, source: "free", sid, fence: { key: "cost:fence", seconds: 3600 } }, ROOM));
    is("a fenced sign-up (a waitlist confirmation), no race", fencedRound <= CONTACT_COMMANDS_MOST.upsertRound, true);
    is("(control) the fenced sign-up was written", typeof redis.run(["HGET", leadsKey(list), "fenced@example.com"]), "string");
    const note = await measure(() => noteProduct(list, email, "p2", "Two", { ...ROOM, sid: "", statsId: "", handle: "" }));
    is("a purchase noted", note <= CONTACT_COMMANDS_MOST.noteProductRound, true);
    const token = (await tokensFor(list, [email], "h")).get(email) ?? "";
    is("control: the link exists", token.length > 0, true);
    const second = await measure(() => tokensFor(list, [email, "other@example.com"], "h"));
    is("links already made: both reads", second <= 2, true);
    await upsertContact(list, "fresh@example.com", { agreed: true, explicit: true, source: "free" }, ROOM);
    const made = await measure(() => tokensFor(list, ["fresh@example.com"], "h"));
    is("a link made", made <= CONTACT_COMMANDS_MOST.tokens(1) / CONTACT_COMMANDS_MOST.tries, true);
    await upsertContact(list, "clicks@example.com", { agreed: true, explicit: true, source: "free", clicks: true }, ROOM);
    const back = await measure(() => takeBackClicks(list, "clicks@example.com"));
    is("taking back the permission", back <= CONTACT_COMMANDS_MOST.takeBackRound, true);
    const left = await measure(() => unsubscribe(token), 3);
    is("an unsubscribe", left <= CONTACT_COMMANDS_MOST.unsubscribeRound, true);
    is("control: the row was written", String(redis.run(["HGET", leadsKey(list), email])).includes('"unsub":true'), true);
  }

  // Codex Z on #3448 (6751568157, MEDIUM): only a healthy round was held against the public request that pays for a
  // sign-up; a sign-up whose row another writer changed between the read and the write went round again, up to
  // CONTACT_WRITE_TRIES times, past what that request pays for (19 commands measured against 18).
  part("a contested sign-up from a public request stays inside what the requests it takes pay for");
  {
    const contested = async (list: string, pay?: () => Promise<boolean>) => {
      const email = "contested@example.com";
      await upsertContact(list, email, { agreed: true, explicit: true, source: "free" }, ROOM);
      let losses = 2;
      let sum = 0;
      redis.pipeline = async (commands: Commands) => {
        // Another writer changes the row just before each of the first two checked writes: theirs is not counted here.
        if (losses > 0 && commands.some((c) => c[0] === "EVAL" && String(c[1]).startsWith("-- marktmorgen:contact-write-if:v2"))) {
          losses -= 1;
          const [row] = await real([["HGET", leadsKey(list), email]]);
          await real([["HSET", leadsKey(list), email, String(row).replace(/"lastAt":"[^"]*"/, `"lastAt":"2026-01-0${losses + 1}T00:00:00.000Z"`)]]);
        }
        sum += billed(commands, CONTACT_WRITE_CALLS);
        return real(commands);
      };
      let outcome = "written";
      try {
        await upsertContact(list, email, { agreed: true, explicit: true, source: "free", productId: "p9", title: "Nine" }, ROOM, pay);
      } catch {
        outcome = "refused";
      } finally {
        redis.pipeline = real;
      }
      return { sum, outcome };
    };
    const page = COMMANDS.laterPage + COMMANDS.laterCount;
    const unpaid = await contested("contested_unpaid");
    is(`with no request to pay a round more: refused, for the visitor to try again, inside the one request (${unpaid.sum} against ${page})`, [unpaid.outcome, unpaid.sum <= page], ["refused", true]);
    let taken = 0;
    const funded = await contested("contested_paid", async () => ((taken += 1), true));
    is(`each round more takes a public request first, and each stays inside one (${funded.sum} against ${1 + taken} × ${page})`, [funded.outcome, taken, funded.sum <= (1 + taken) * page], ["written", 2, true]);
    is("the figures say so: the first round with its read back, and each round more", [CONTACT_COMMANDS_MOST.upsertPublic <= page, CONTACT_COMMANDS_MOST.upsertRound <= page], [true, true]);
    const refused = await contested("contested_refused", async () => false);
    is("a request that cannot be taken: refused, never a round unpaid", refused.outcome, "refused");
  }

  part("a purchase noted on a row an order wrote, two rounds lost to another writer (#5984)");
  {
    const list = "cost_order_row", email = "order-row@example.com";
    await upsertContact(list, email, { agreed: true, explicit: true, source: "free" }, orderRoom(ROOM));
    let losses = 0;
    let sum = 0;
    const noted = async (product: string, lost: number) => {
      losses = lost;
      sum = 0;
      redis.pipeline = async (commands: Commands) => {
        if (losses > 0 && commands.some((c) => c[0] === "EVAL" && String(c[1]).startsWith("-- marktmorgen:order-write-if-same:"))) {
          losses -= 1;
          const row = String(redis.run(["HGET", leadsKey(list), email]));
          redis.run(["HSET", leadsKey(list), email, row.replace(/"lastAt":"[^"]*"/, `"lastAt":"2026-01-0${losses + 1}T00:00:00.000Z"`)]);
        }
        const before = redis.scriptCalls;
        const replies = await real(commands);
        sum += commands.length + redis.scriptCalls - before;
        return replies;
      };
      try {
        await noteProduct(list, email, product, `Title ${product}`, ROOM);
      } finally {
        redis.pipeline = real;
      }
      return sum;
    };
    is("with no race", await noted("p1", 0), CONTACT_COMMANDS_MOST.noteProductRound);
    is("with two rounds lost", [await noted("p2", 2), losses], [CONTACT_COMMANDS_MOST.noteProduct, 0]);
    is("(control) both products are on the row", /"ids":\["p1","p2"\]/.test(String(redis.run(["HGET", leadsKey(list), email]))), true);
  }

  part("named where the paths are paid for");
  {
    const registry = readFileSync("tests/plan-cost-registry.ts", "utf8");
    for (const name of ["CONTACT_COMMANDS_MOST", "CONTACT_WRITE_CALLS"]) is(`tests/plan-cost-registry.ts names ${name}`, registry.includes(name), true);
  }
  done();
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
