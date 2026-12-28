/**
 * What the page says when the database did not answer as an emailed link was taken (GETDEL): the sign-in link and the
 * link that moves an account to another address. Whether the link is spent is not known then, so the person is told that
 * it could not be finished, never that the link had expired; nothing opens and nothing moves. Google's way back is in
 * tests/google-signin.test.ts. Controls: a link that is not there still says that it expired, and the sign-in link works
 * once the database answers. Synthetic tokens and Redis.
 */
import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { POST as callback } from "@/app/api/auth/callback/route";
import { POST as move } from "@/app/api/auth/move/route";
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
  is("the move link: the move could not be finished", moved, ["/signin?status=move-unread", false]);
  part("(controls) It answers");
  is("the same sign-in link, which was not spent, logs in", await press(callback, "callback", token), ["/studio", true]);
  is("a second time: expired", await press(callback, "callback", token), ["/signin?status=expired", false]);
  is("a move link that is not there: expired", await press(move, "move", other), ["/signin?status=expired", false]);
  done();
}

main().catch((error) => { console.error(error); process.exit(1); });
