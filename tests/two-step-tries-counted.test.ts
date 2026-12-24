/**
 * Five wrong codes end a waiting login, even sent at once (#4590), and a code that could not be counted is not judged
 * (#4600). Each try read the count, had its code judged and then wrote the count back, so eight codes sent together
 * were all judged and counted as one; and when the hourly count could not be asked, the code was judged uncounted.
 * Synthetic account, on the in-memory Redis.
 */
import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { TWO_STEP_COOKIE, finishSignIn, holdSignIn } from "@/lib/two-step";
import { POST as codeRoute } from "@/app/api/auth/code/route";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

globalThis.fetch = (async () => new Response("{}", { status: 404 })) as typeof fetch;

type Command = (string | number)[];
const real = redis.pipeline.bind(redis);
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const EMAIL = "tries@example.com";
const RIGHT = "abcd-efgh";
const codeHash = (code: string) => sha(`nimbus-2fa-code:${code.replace(/[^a-z0-9]/g, "")}`);
const holdOf = (token: string) => `nl:2fa:hold:${sha(`nimbus-2fa-hold:${token}`).slice(0, 40)}`;
const get = (key: string) => redis.run(["GET", key]);

/** A login that waits for its code, with nothing counted this hour. */
async function waiting(): Promise<string> {
  redis.pipeline = real;
  redis.clear();
  redis.run(["SET", `nl:2fa:${sha(`nimbus-2fa:${EMAIL}`).slice(0, 40)}`, JSON.stringify({ s: "synthetic-sealed-secret", since: 1, codes: [RIGHT, "jkmn-pqrs"].map(codeHash), last: -1, reset: 0, backup: "" })]);
  return holdSignIn(EMAIL);
}
const said = async (token: string, code: string) => finishSignIn(token, code).then((answer) => (answer.ok ? "in" : answer.reason), (error: Error) => error.name);
const times = (list: string[]) => Object.fromEntries([...new Set(list)].sort().map((one) => [one, list.filter((other) => other === one).length]));

async function main(): Promise<void> {
  part("One after another: five are judged, and the sixth finds the login over");
  let token = await waiting();
  const row: string[] = [];
  for (let i = 0; i < 6; i += 1) row.push(await said(token, "wrong-code"));
  is("five wrong, then over", row, ["wrong", "wrong", "wrong", "wrong", "wrong", "expired"]);
  is("and the right code does not open it", await said(token, RIGHT), "expired");

  part("Eight at once: five are judged, not eight");
  token = await waiting();
  is("five wrong, three refused", times(await Promise.all(Array.from({ length: 8 }, () => said(token, "wrong-code")))), { expired: 3, wrong: 5 });
  is("and the right code does not open it", await said(token, RIGHT), "expired");

  part("The right code sent twice at once as the fifth: one of the two opens");
  token = await waiting();
  for (let i = 0; i < 4; i += 1) await said(token, "wrong-code");
  is("one opens, the other finds it over", (await Promise.all([said(token, RIGHT), said(token, RIGHT)])).sort(), ["expired", "in"]);
  is("nothing waits", get(holdOf(token)), null);

  part("Fewer than five leave it open to the right code");
  token = await waiting();
  await Promise.all(Array.from({ length: 4 }, () => said(token, "wrong-code")));
  is("it opens", await said(token, RIGHT), "in");

  part("A wrong code judged while the right one opens it does not make it wait again");
  token = await waiting();
  const both = await Promise.all([said(token, RIGHT), said(token, "wrong-code")]);
  is("one opens and one is wrong", [...both].sort(), ["in", "wrong"]);
  is("nothing waits", get(holdOf(token)), null);

  part("Each try gives the waiting login ten minutes more, and its count never ends before it");
  token = await waiting();
  redis.advance(9 * 60_000);
  await said(token, "wrong-code");
  is("ten minutes from the last try, and its count a minute longer", [redis.run(["TTL", holdOf(token)]), redis.run(["TTL", `${holdOf(token)}:tries`])], [600, 660]);

  part("A login that was waiting before this: its count goes on");
  token = await waiting();
  redis.run(["SET", holdOf(token), JSON.stringify({ e: EMAIL, n: 3 }), "EX", 600]);
  is("two more, then over", [await said(token, "wrong-code"), await said(token, "wrong-code"), await said(token, "wrong-code")], ["wrong", "wrong", "expired"]);
  for (const n of [5, 7, "2"]) {
    redis.run(["SET", holdOf(token), JSON.stringify({ e: EMAIL, n }), "EX", 600]);
    is(`one left at ${JSON.stringify(n)} is over, and gone`, [await said(token, RIGHT), get(holdOf(token))], ["expired", null]);
  }

  part("Past ten codes in an hour: not judged, and not one of the five");
  token = await waiting();
  for (let i = 0; i < 5; i += 1) await said(token, "wrong-code");
  token = await holdSignIn(EMAIL);
  for (let i = 0; i < 4; i += 1) await said(token, "wrong-code");
  is("the tenth is judged", get(`${holdOf(token)}:tries`), "4");
  token = await holdSignIn(EMAIL);
  await said(token, "wrong-code");
  is("the next ones are told to wait", [await said(token, RIGHT), await said(token, RIGHT)], ["limited", "limited"]);
  is("and are not counted", [get(`${holdOf(token)}:tries`), redis.run(["TTL", `${holdOf(token)}:tries`])], ["1", 660]);

  redis.pipeline = (async (commands: Command[]) => {
    if (commands.some((c) => String(c[1]).startsWith("nl:rl:two-step:"))) redis.run(["DEL", `${holdOf(token)}:tries`]);
    return real(commands);
  }) as typeof redis.pipeline;
  is("a count that ended meanwhile is not left behind for good", [await said(token, RIGHT), redis.run(["TTL", `${holdOf(token)}:tries`])], ["limited", 660]);
  redis.pipeline = real;

  part("A count that cannot be told: the code is not judged");
  const failing = (match: (c: Command) => boolean, answer: () => unknown) => {
    redis.pipeline = (async (commands: Command[]) => (commands.some(match) ? answer() : real(commands))) as typeof redis.pipeline;
  };
  const hourly = (c: Command) => String(c[1]).startsWith("nl:rl:two-step:");
  const own = (c: Command) => c[0] === "INCR" && String(c[1]).endsWith(":tries");
  const down = () => {
    throw new Error("the database did not answer (synthetic)");
  };
  for (const [name, match, answer] of [["the hour's, not answered", hourly, down], ["its own, not answered", own, down], ["the hour's, in another shape", hourly, () => ["x"]], ["its own, in another shape", own, () => ["x", 1, 1]], ["its own, one answer short", own, () => [1, 1]]] as [string, (c: Command) => boolean, () => unknown][]) {
    token = await waiting();
    failing(match, answer);
    is(`${name}: neither right nor wrong, however often it is asked`, times([...(await Promise.all(Array.from({ length: 4 }, () => said(token, RIGHT)))), await said(token, "wrong-code"), await said(token, RIGHT)]), { UnknownReplyError: 6 });
    redis.pipeline = real;
    is("and the login still waits for the right code", [get(holdOf(token)) !== null, await said(token, RIGHT)], [true, "in"]);
  }

  part("What the page says then");
  token = await waiting();
  failing(hourly, down);
  const body = new FormData();
  body.set("code", RIGHT);
  const response = await codeRoute(new NextRequest("https://marktmorgen.com/api/auth/code", { method: "POST", body, headers: { host: "marktmorgen.com", origin: "https://marktmorgen.com", "sec-fetch-site": "same-origin", cookie: `${TWO_STEP_COOKIE}=${token}` } }));
  redis.pipeline = real;
  is("that the code could not be checked", response.headers.get("location"), "https://marktmorgen.com/signin/code?status=unknown");
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
