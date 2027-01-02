/**
 * What the page says when the database did not answer as an emailed link was taken (GETDEL): the sign-in link and the
 * link that moves an account to another address. Whether the link is spent is not known then, so the person is told that
 * it could not be finished, never that the link had expired; nothing opens and nothing moves. Google's way back is in
 * tests/google-signin.test.ts. The same for an answer in another shape, and when the session that asked for the move does
 * not read. Controls: a link that is not there still says that it expired, and the sign-in link works
 * once the database answers. Synthetic tokens and Redis.
 */
import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { POST as callback } from "@/app/api/auth/callback/route";
import { POST as move } from "@/app/api/auth/move/route";
import { endSession, openSession } from "@/lib/auth";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.NIMBUS_DATA_KEY ??= "tests-only-not-a-real-deployment-secret";
globalThis.fetch = (async () => new Response("{}", { status: 404 })) as typeof fetch;

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const press = async (route: (request: NextRequest) => Promise<Response>, path: string, token: string) => {
  const response = await route(new NextRequest(`https://marktmorgen.com/api/auth/${path}`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token }),
  }));
  const to = new URL(response.headers.get("location") ?? "https://none.invalid/", "https://marktmorgen.com");
  return [to.pathname + to.search, /(?:^|[,\s])nl_session=[0-9a-f]{64}/.test(response.headers.get("set-cookie") ?? "")];
};

async function main(): Promise<void> {
  redis.clear();
  const real = redis.pipeline.bind(redis), quiet = console.error;
  const token = sha("a sign-in link"), other = sha("a move link");
  const link = `nl:auth:link:${sha(`nimbus-auth-link:${token}`).slice(0, 40)}`;
  await real([["SET", link, "maker@unread-link.example", "EX", 900]]);
  redis.pipeline = (async (commands: Parameters<typeof real>[0]) => {
    if (commands.some((command) => command[0] === "GETDEL")) throw new Error("Redis request timed out");
    return real(commands);
  }) as typeof redis.pipeline;
  console.error = () => {};
  const signIn = await press(callback, "callback", token), moved = await press(move, "move", other);
  redis.pipeline = real;
  console.error = quiet;

  part("The database did not answer");
  is("the sign-in link: it could not be finished, and nothing opens", signIn, ["/signin?status=login-unknown", false]);
  is("the move link: the move could not be finished", moved, ["/signin?status=move-unsure", false]);

  part("It answered one reply more");
  redis.pipeline = (async (commands: Parameters<typeof real>[0]) => {
    const replies = await real(commands);
    return commands[0]?.[0] === "GETDEL" ? [...replies, "extra"] : replies;
  }) as typeof redis.pipeline;
  console.error = () => {};
  const bentIn = await press(callback, "callback", sha("another sign-in link")), bentMove = await press(move, "move", sha("another move link"));
  redis.pipeline = real;
  is("the sign-in link: not known, never expired", bentIn, ["/signin?status=login-unknown", false]);
  is("the move link: the same", bentMove, ["/signin?status=move-unsure", false]);

  part("The move link is read, and not the session that asked for it");
  const asked = await openSession("from@unread-link.example");
  const moveLink = async (name: string) => {
    const made = sha(name);
    await real([["SET", `nl:auth:move:${sha(`nimbus-auth-move:${made}`).slice(0, 40)}`, JSON.stringify({ from: "from@unread-link.example", to: "to@unread-link.example", session: asked }), "EX", 900]]);
    return made;
  };
  const first = await moveLink("a move, its session unread"), late = await moveLink("a move, its session closed");
  const sessionOf = `nl:auth:session:${sha(`nimbus-auth-session:${asked}`).slice(0, 40)}`;
  redis.pipeline = (async (commands: Parameters<typeof real>[0]) => {
    if (commands[0]?.[0] === "GET" && commands[0][1] === sessionOf) throw new Error("Redis request timed out");
    return real(commands);
  }) as typeof redis.pipeline;
  const unread = await press(move, "move", first);
  redis.pipeline = real;
  console.error = quiet;
  is("the move could not be finished, never expired", unread, ["/signin?status=move-unsure", false]);
  await endSession(asked);
  is("control: the session closed, the link moves nothing and is over", await press(move, "move", late), ["/signin?status=expired", false]);

  part("(controls) It answers");
  is("the same sign-in link, which was not spent, logs in", await press(callback, "callback", token), ["/studio", true]);
  is("a second time: expired", await press(callback, "callback", token), ["/signin?status=expired", false]);
  is("a move link that is not there: expired", await press(move, "move", other), ["/signin?status=expired", false]);
  done();
}

main().catch((error) => { console.error(error); process.exit(1); });
