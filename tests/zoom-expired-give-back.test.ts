/**
 * Disconnecting Zoom gives its access back even when the token kept here ran out. Zoom ends a grant from a live access
 * token only, and one lasts an hour, so disconnecting any later was refused by Zoom and the creator was sent to remove
 * the app there by hand. The token is now renewed first, as a closing store's already was (lib/meet-connect.ts).
 * Synthetic: made-up tokens and stores, no network.
 */
import { type MeetStore, disconnectFor, finishConsent } from "@/lib/meet-connect";
import { claimHandle, ensureStatsId } from "@/lib/store";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

process.env.NIMBUS_DATA_KEY = "a-local-key-for-tests-only-0123456789abcdef";
for (const name of ["GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET", "ZOOM_CLIENT_ID", "ZOOM_CLIENT_SECRET", "ZOOM_WEBHOOK_SECRET_TOKEN"]) process.env[name] = "synthetic";

const HOST = "0123456789abcdef01234567";
const clock = Date.now;
let as = "acct-1";
let turn = 0;
/** Each access token, until when it lives; and the refresh token of each account that works now. */
const lives = new Map<string, number>();
const refreshes = new Map<string, string>();
/** What was asked of the provider, in order. */
let asked: string[] = [];
let renewal: "ok" | "down" | "over" = "ok";
let duringRenewal: () => void = () => {};
const accountOf = (token: string) => token.split("~")[1] ?? "";
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
  const form = new URLSearchParams(String(init?.body ?? ""));
  if (url.pathname.endsWith("/revoke")) {
    const token = url.searchParams.get("token") ?? form.get("token") ?? "";
    const good = (lives.get(token) ?? 0) > Date.now() || token.startsWith("refresh~");
    asked.push(good ? "revoked" : "revoke refused");
    return good ? json({ status: "success" }) : json({ reason: "Invalid Token!" }, 400);
  }
  if (url.pathname.endsWith("/token")) {
    const renewing = form.get("refresh_token");
    const account = renewing ? accountOf(renewing) : as;
    if (renewing) {
      asked.push(`renewal ${renewal}`);
      if (renewal === "down") return json({}, 500);
      if (renewal === "over" || refreshes.get(account) !== renewing) return json({ error: "invalid_grant" }, 400);
      duringRenewal();
    }
    turn += 1;
    const [access, refresh] = [`access~${account}~${turn}`, `refresh~${account}~${turn}`];
    lives.set(access, Date.now() + 3_600_000);
    refreshes.set(account, refresh);
    const claims = { iss: "https://accounts.google.com", aud: "synthetic", exp: Math.floor(Date.now() / 1000) + 3_600, sub: account, email: `${account}@example.test`, email_verified: true };
    return json({ access_token: access, refresh_token: refresh, expires_in: 3600, scope: "openid email https://www.googleapis.com/auth/calendar.events meeting:write user:read", token_type: "bearer", id_token: `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x` });
  }
  const account = accountOf(new Headers(init?.headers).get("authorization") ?? "");
  return json({ id: account, email: `${account}@example.test` });
}) as typeof fetch;

async function connect(store: MeetStore, provider: "google" | "zoom", account: string, host = "") {
  as = account;
  const out = await finishConsent(provider, {
    statsId: store.statsId!, store: store as Parameters<typeof finishConsent>[1]["store"], code: "synthetic", verifier: "v".repeat(43),
    by: store.email, owner: { email: store.email, handle: "fixture" }, host, startedAt: Date.now(),
  });
  if (!out.ok) throw new Error(out.error);
}

async function main(): Promise<void> {
  console.error = () => {};
  const world = async () => {
    Date.now = clock;
    redis.clear();
    asked = [];
    renewal = "ok";
    duringRenewal = () => {};
    if (!(await claimHandle("a@example.test", "zoom-back", "a", "")).ok) throw new Error("claim failed");
    return (await ensureStatsId("a@example.test"))! as MeetStore;
  };
  const wait = (minutes: number) => {
    const from = clock();
    Date.now = () => from + minutes * 60_000 + (clock() - from);
  };
  const kept = (store: MeetStore, provider: string, host = "") => redis.run(["EXISTS", host ? `nl:meet:conn:hosts:${provider}:h:${host}` : `nl:meet:conn:${store.statsId}:${provider}`]);
  const leave = async (store: MeetStore, provider: "google" | "zoom", host = "") => [(await disconnectFor(store.statsId!, provider, host)).providerAccessRemoved, asked, kept(store, provider, host)];

  part("Zoom, disconnected later than the hour its token lasts");
  let store = await world();
  await connect(store, "zoom", "acct-1");
  is("(the connection is kept)", kept(store, "zoom"), 1);
  wait(90);
  is("the token is renewed, and the access given back", await leave(store, "zoom"), [true, ["renewal ok", "revoked"], 0]);

  part("The renewal takes long: nobody else gets the connection's lock meanwhile");
  store = await world();
  await connect(store, "zoom", "acct-1");
  wait(90);
  const lock = () => redis.keys().find((key) => key.startsWith("nl:meet:refresh:")) ?? "";
  let left = 0;
  duringRenewal = () => { redis.run(["EXPIRE", lock(), 1]); };
  const pipeline = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands.some((c) => c[0] === "DEL" && String(c[1]).startsWith("nl:meet:conn:"))) left = Number(redis.run(["TTL", lock()]));
    return pipeline(commands);
  }) as typeof redis.pipeline;
  await disconnectFor(store.statsId!, "zoom");
  redis.pipeline = pipeline;
  is("the lock lasts a full term again after it", left > 15, true);

  part("Another store connects the same account while Zoom answers the renewal");
  const joined = "nl:meet:conn:another-store:zoom";
  const index = () => redis.keys().find((key) => key.startsWith("nl:meet:user:zoom:")) ?? "";
  const join = () => {
    redis.run(["SET", joined, String(redis.run(["GET", `nl:meet:conn:${store.statsId}:zoom`]))]);
    redis.run(["SADD", index(), "another-store"]);
  };
  store = await world();
  await connect(store, "zoom", "acct-1");
  wait(90);
  duringRenewal = join;
  const shared = await disconnectFor(store.statsId!, "zoom");
  is("its access is not ended, and the answer says why", [shared.providerAccessRemoved, shared.grantKept, asked, kept(store, "zoom")], [false, "shared", ["renewal ok"], 0]);
  store = await world();
  await connect(store, "zoom", "acct-1");
  wait(90);
  duringRenewal = join;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands.some((c) => c[0] === "DEL" && c[1] === `nl:meet:conn:${store.statsId}:zoom`)) redis.run(["DEL", joined]);
    return pipeline(commands);
  }) as typeof redis.pipeline;
  const later = await disconnectFor(store.statsId!, "zoom");
  redis.pipeline = pipeline;
  is("and gone by the second look: the renewed token gives it back, with no other renewal", [later.providerAccessRemoved, asked], [true, ["renewal ok", "revoked"]]);

  part("The longest disconnection: many stores on the account, found, then gone, and a renewal");
  store = await world();
  await connect(store, "zoom", "acct-1");
  wait(90);
  for (let i = 0; i < 99; i += 1) redis.run(["SADD", index(), `a-store-long-gone-${i}`]);
  join();
  let sent = 0;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    // A script is billed with what it runs inside.
    for (const c of commands) sent += c[0] === "EVAL" ? 1 + (String(c[1]).match(/redis\.call\(/g) ?? []).length : 1;
    if (commands.some((c) => c[0] === "DEL" && c[1] === `nl:meet:conn:${store.statsId}:zoom`)) redis.run(["DEL", joined]);
    return pipeline(commands);
  }) as typeof redis.pipeline;
  const longest = await disconnectFor(store.statsId!, "zoom");
  redis.pipeline = pipeline;
  is(`given back in ${sent} commands, one studio request's twenty at the most`, [longest.providerAccessRemoved, sent <= 20], [true, true]);

  part("The token is still good: used as it is");
  store = await world();
  await connect(store, "zoom", "acct-1");
  wait(30);
  is("no renewal", await leave(store, "zoom"), [true, ["revoked"], 0]);

  part("The renewal fails: forgotten here all the same, and never said as given back");
  for (const how of ["down", "over"] as const) {
    store = await world();
    await connect(store, "zoom", "acct-1");
    wait(90);
    renewal = how;
    is(how, await leave(store, "zoom"), [false, [`renewal ${how}`, "revoke refused"], 0]);
  }
  store = await world();
  await connect(store, "zoom", "acct-1");
  wait(59.5);
  renewal = "down";
  is("in the token's last minute, the one kept still gives it back", await leave(store, "zoom"), [true, ["renewal down", "revoked"], 0]);

  part("Another Zoom account connected in its place");
  store = await world();
  await connect(store, "zoom", "acct-1");
  wait(90);
  await connect(store, "zoom", "acct-2");
  is("the first one's access is given back too", [asked, kept(store, "zoom")], [["renewal ok", "revoked"], 1]);

  part("Google gives it back from the refresh token: nothing is renewed");
  store = await world();
  await connect(store, "google", "acct-1");
  wait(90);
  is("a store's", await leave(store, "google"), [true, ["revoked"], 0]);
  store = await world();
  await connect(store, "google", "acct-1", HOST);
  wait(90);
  is("a team host's own", (await leave(store, "google", HOST)).slice(0, 2), [true, ["revoked"]]);
  Date.now = clock;
  done();
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
