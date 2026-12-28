/**
 * The public notice form has a ceiling for everybody together (issue #4037).
 *
 * Each notice taken at /api/report is one company-paid email and one record kept 400 days, and only a count per
 * network held it (tests/report-network-limit.test.ts): many networks multiplied both with no end. A day's count for
 * everybody now comes after the network's own and before anything is written or sent; past it the sender is told to
 * write to the support address, and a count that cannot be read is never room.
 *
 * The real route, synthetic notices, a stand-in for the email sender.
 */
import { NextRequest } from "next/server";
import { POST } from "@/app/api/report/route";
import { reportAnswer } from "@/lib/report-response";
import { REPORTS_PER_DAY, REPORTS_PER_NETWORK_DAY } from "@/lib/takedown";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

let sent = 0;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "api.resend.com") {
    sent += 1;
    return new Response(JSON.stringify({ id: `email_${sent}` }));
  }
  return new Response(JSON.stringify({ object: "list", data: [], has_more: false }));
}) as typeof fetch;
const NOTICE = {
  kind: "copyright", url: "https://marktmorgen.com/@noticeshop", work: "My song, played on this page from an upload I did not make.",
  original: "https://example.com/song", name: "Rita Owner", email: "rita@example.com", contact: "+1 555 0100", signature: "Rita Owner", goodFaith: true, accurate: true,
};
const file = async (address: string) => {
  const response = await POST(new NextRequest("https://marktmorgen.com/api/report", {
    method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": address, "sec-fetch-site": "same-origin" }, body: JSON.stringify(NOTICE),
  }));
  return { status: response.status, body: (await response.json()) as unknown };
};
const kept = () => redis.keys().filter((key) => /^nl:report:[0-9a-f]{16}$/.test(key)).length;

async function main(): Promise<void> {
  redis.clear();
  process.env.RESEND_API_KEY = "re_test_takedown_only";

  part("One network spends no more of the day than its own five");
  for (let i = 0; i < 40; i += 1) await file("203.0.113.9");
  is("five sent", [sent, kept()], [5, 5]);
  const hours = () => redis.keys().filter((key) => key.startsWith("nl:rl:report:"));
  is("(setup) the hour's own count", hours().length, 1);
  for (let hour = 0; hour < 23; hour += 1) {
    redis.run(["DEL", ...hours()]);
    for (let i = 0; i < 6; i += 1) await file("203.0.113.9");
  }
  is("and ten in a whole day, however many hours it tries", [sent, kept(), REPORTS_PER_NETWORK_DAY], [10, 10, 10]);
  const its = redis.keys().filter((key) => key.startsWith("nl:rl:report-network-day:"));
  const left = Number(redis.run(["TTL", its[0]]));
  is("on one count of a whole day", [its.length, left > 86_000, left <= 86_400], [1, true, true]);

  part("Many networks together stop at the day's ceiling");
  let last = { status: 0, body: null as unknown };
  for (let i = 0; i <= REPORTS_PER_DAY - REPORTS_PER_NETWORK_DAY; i += 1) last = await file(`10.0.${Math.floor(i / 250)}.${(i % 250) + 1}`);
  is("as many emails and records as the ceiling, and no more", [sent, kept()], [REPORTS_PER_DAY, REPORTS_PER_DAY]);
  is("the ones past it are refused", [last.status, last.body], [429, { ok: false, error: "full" }]);
  const said = reportAnswer(false, last.body);
  is("told where to send it instead", !said.ok && said.message.includes("support@marktmorgen.com") && said.message.includes("was not sent"), true);
  is("and that differs from one network's own limit", !said.ok && said.message !== (reportAnswer(false, { ok: false, error: "limited" }) as { message: string }).message, true);

  part("A day later it takes notices again");
  const day = redis.keys().filter((key) => key.startsWith("nl:rl:report-day:"));
  is("one count, that ends within the day", [day.length, Number(redis.run(["TTL", day[0]])) <= 86_400, Number(redis.run(["TTL", day[0]])) > 0], [1, true, true]);
  redis.run(["DEL", day[0]]);
  is("sent", (await file("198.51.100.1")).status, 200);

  part("A count that cannot be read is not room");
  const before = [sent, kept()];
  const real = redis.pipeline.bind(redis);
  // A notice's counts, in order: its network's hour and day, and everybody's day.
  for (const [at, which] of ["its network's hour", "its network's day", "everybody's day"].entries()) {
    for (const how of ["in another shape", "not at all"]) {
      let counts = 0;
      redis.pipeline = (async (commands: (string | number)[][]) => {
        if (commands.some((c) => c[0] === "INCR") && counts++ === at) {
          if (how === "not at all") throw new Error("Redis did not answer (synthetic)");
          return ["not a count", 1];
        }
        return real(commands);
      }) as typeof redis.pipeline;
      const unread = await file("198.51.100.2");
      redis.pipeline = real;
      is(`${which}, answered ${how}: an error, nothing written or sent`, [unread.status, unread.body, sent, kept()], [503, { ok: false, error: "error" }, ...before]);
    }
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
