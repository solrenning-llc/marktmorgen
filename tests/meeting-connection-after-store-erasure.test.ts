/**
 * A Google Calendar or Zoom connection is never written for a store that was erased, or whose erasure began, while
 * the provider was answering (issue #5229, Codex L): the return from the provider's page (finishConsent, the store's
 * own connection and a team host's), the renewal of an access token, and the mark of a connection the provider no
 * longer accepts (both accessFor). The real functions run with a synthetic Zoom; the erasure lands while Zoom
 * answers, or right before the write reaches Redis.
 */
import { claimHandle, closeStoreRecord, ensureStatsId, ERASING_KEY, erasingField, moveAccount, ownerKey, storeForEmail, storeIdCommand, storeRef, type Store } from "@/lib/store";
import { accessFor, finishConsent, NotConnected } from "@/lib/meet-connect";
import { hostId } from "@/lib/host-claims";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.NIMBUS_DATA_KEY = "synthetic-meeting-connection-erasure-key-not-for-production";
process.env.ZOOM_CLIENT_ID = "synthetic-client";
process.env.ZOOM_CLIENT_SECRET = "synthetic-secret";
process.env.ZOOM_WEBHOOK_SECRET_TOKEN = "synthetic-webhook-secret";

type Command = (string | number)[];
const OWNER = "meeting-connection-erasure@example.com";
const HOST = hostId(OWNER);
const real = redis.pipeline.bind(redis);
let atProvider: (() => Promise<void>) | null = null;
let atCommit: (() => Promise<void>) | null = null;
let refused = false;
let revoked: string[] = [];
let issued = 0;
/** The refresh tokens that renewals sent, and a key whose plain read answers out of shape. */
let spent: string[] = [];
let odd = "";

redis.pipeline = (async (commands: Command[]) => {
  // The write itself: the script, or a plain SET, that names the connection's key.
  const writing = commands.some((c) => (c[0] === "SET" || c[0] === "EVAL") && c.some((v) => String(v).startsWith("nl:meet:conn:")));
  if (writing && atCommit) {
    const hook = atCommit;
    atCommit = null;
    await hook();
  }
  return odd && commands[0][0] === "GET" && commands[0][1] === odd ? [7] : real(commands);
}) as typeof redis.pipeline;

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status });
  if (url.hostname === "zoom.us" && url.pathname === "/oauth/revoke") {
    revoked.push(url.searchParams.get("token") ?? "");
    return json(200, { status: "success" });
  }
  if (url.hostname === "zoom.us" && url.pathname === "/oauth/token") {
    if (atProvider) {
      const hook = atProvider;
      atProvider = null;
      await hook();
    }
    const sent = new URLSearchParams(String(init?.body ?? "")).get("refresh_token");
    if (sent) spent.push(sent);
    if (refused) return json(400, { error: "invalid_grant", reason: "Invalid Token!" });
    issued += 1;
    return json(200, { access_token: `access-${issued}`, refresh_token: `refresh-${issued}`, expires_in: 3600, scope: "meeting:write:meeting meeting:read:meeting user:read:user" });
  }
  if (url.hostname === "api.zoom.us" && url.pathname === "/v2/users/me") {
    return json(200, { id: "synthetic-user", email: "provider@example.com", first_name: "Synthetic", last_name: "Owner" });
  }
  throw new Error("Unexpected request in a synthetic test: " + url.hostname + url.pathname);
}) as typeof fetch;

const kept = () => redis.keys().filter((k) => k.startsWith("nl:meet:conn:") || k.startsWith("nl:meet:user:"));
const consent = (store: Store, host = "") =>
  finishConsent("zoom", {
    statsId: store.statsId!, store, code: "synthetic", verifier: "v".repeat(43), by: OWNER,
    owner: { email: OWNER, handle: store.handle }, startedAt: Date.now(), ...(host ? { host } : {}),
  });

async function fixture(): Promise<Store> {
  redis.clear();
  atProvider = atCommit = null;
  refused = false;
  revoked = [];
  issued = 0;
  spent = [];
  odd = "";
  if (!(await claimHandle(OWNER, "meet-conn-erasure", "Synthetic", "")).ok) throw new Error("claim failed");
  return (await ensureStatsId(OWNER))!;
}

type State = "closed" | "erasing" | "legacy-replaced";
async function erase(store: Store, state: State): Promise<void> {
  if (kept().length) await real([["DEL", ...kept()]]);
  if (state === "erasing") {
    await real([["HSET", ERASING_KEY, await erasingField(storeRef(store)), "1"]]);
    return;
  }
  if (!(await closeStoreRecord(store))) throw new Error("close failed");
  if (state === "legacy-replaced") {
    if (!(await claimHandle(OWNER, "meet-conn-next", "Next", "")).ok) throw new Error("next store failed");
    await ensureStatsId(OWNER);
  }
}

const realNow = Date.now;
const STATES: State[] = ["closed", "erasing", "legacy-replaced"];
const WHO = [["the store's own", ""], ["a host's own", HOST]] as const;

async function main(): Promise<void> {
  for (const [who, host] of WHO) {
    part(`${who}: a live store still connects and renews`);
    {
      const store = await fixture();
      is("connected", (await consent(store, host)).ok, true);
      is("kept", kept().some((k) => k.startsWith("nl:meet:conn:")), true);
      Date.now = () => realNow() + 2 * 3600_000;
      is("renewed", (await accessFor(store.statsId!, "zoom", undefined, host, store)).token, "access-2");
      is("nothing given back", revoked, []);
      Date.now = realNow;
    }
    for (const state of STATES)
      for (const phase of ["provider", "commit"] as const) {
        part(`${who}: ${state} at the ${phase}`);
        const store = await fixture();
        // A store from before ids is told from its owner's next one by its statsId alone.
        const seen: Store = state === "legacy-replaced" ? { ...store, sid: "" } : store;
        const land = () => erase(store, state);
        if (phase === "provider") atProvider = land;
        else atCommit = land;
        is("the return says the connection has to be started again", await consent(seen, host), { ok: false, error: "expired" });
        is("the erasure landed", [atProvider, atCommit], [null, null]);
        is("no connection and no index entry are written", kept(), []);
        is("the access Zoom just gave is given back", revoked, ["access-1"]);

        for (const refusal of [false, true]) {
          const live = await fixture();
          const old: Store = state === "legacy-replaced" ? { ...live, sid: "" } : live;
          if (!(await consent(live, host)).ok) throw new Error("set-up failed");
          Date.now = () => realNow() + 2 * 3600_000;
          refused = refusal;
          let told = 0;
          const gone = () => erase(live, state);
          if (phase === "provider") atProvider = gone;
          else atCommit = gone;
          const outcome = await accessFor(live.statsId!, "zoom", async () => { told += 1; }, host, old).catch((error) => error);
          Date.now = realNow;
          const name = refusal ? "a refused renewal" : "a renewal";
          is(`${name} ends as not connected`, outcome instanceof NotConnected, true);
          is(`${name} writes no connection back`, kept(), []);
          if (!refusal) is(`${name}: the new access goes back, but a host's, who may serve another store with it`, revoked, host ? [] : ["access-2"]);
          is(`${name} tells nobody of a broken connection`, told, 0);
        }
      }
  }

  part("A host's, connected again with the account it had, for a store being erased: the other store's access is not ended");
  {
    const store = await fixture();
    if (!(await consent(store, HOST)).ok) throw new Error("set-up failed");
    // The connection is the person's, not the store's: it stays, for the other stores they host on.
    atCommit = async () => { await real([["HSET", ERASING_KEY, await erasingField(storeRef(store)), "1"]]); };
    is("said to start again, and nothing goes back", [await consent(store, HOST), revoked], [{ ok: false, error: "expired" }, []]);
  }

  // A creator changes the address they sign in with while Zoom answers: the store is the same one under another ref.
  const MOVED = "meeting-connection-moved@example.com";
  for (const [who, host] of WHO)
    for (const phase of ["provider", "commit"] as const) {
      part(`${who}: the owner's address changed at the ${phase}`);
      const store = await fixture();
      const move = async () => { if (!(await moveAccount(OWNER, MOVED))) throw new Error("the move failed"); };
      if (phase === "provider") atProvider = move;
      else atCommit = move;
      is("connected all the same", [(await consent(store, host)).ok, revoked], [true, []]);
      const again = await fixture();
      if (!(await consent(again, host)).ok) throw new Error("set-up failed");
      Date.now = () => realNow() + 2 * 3600_000;
      if (phase === "provider") atProvider = move;
      else atCommit = move;
      const first = await accessFor(again.statsId!, "zoom", undefined, host, again).catch((error) => error);
      Date.now = () => realNow() + 4 * 3600_000;
      const now = (await storeForEmail(MOVED))!;
      is("the same store", now.sid, again.sid);
      const next = await accessFor(now.statsId!, "zoom", undefined, host, host ? again : now).catch((error) => error);
      Date.now = realNow;
      is("renewed, and the next renewal sends the token that this one was given", [first.token, next.token, spent.at(-1), revoked], ["access-2", "access-3", "refresh-2", []]);
      const broken = await fixture();
      if (!(await consent(broken, host)).ok) throw new Error("set-up failed");
      Date.now = () => realNow() + 2 * 3600_000;
      refused = true;
      let told = 0;
      if (phase === "provider") atProvider = move;
      else atCommit = move;
      const outcome = await accessFor(broken.statsId!, "zoom", async () => { told += 1; }, host, broken).catch((error) => error);
      Date.now = realNow;
      is("a connection that Zoom no longer accepts is marked, and its people told", [outcome instanceof NotConnected, told], [true, 1]);
    }

  part("Moved, and where the store is now does not read: nothing is taken for gone");
  {
    const store = await fixture();
    if (!(await consent(store)).ok) throw new Error("set-up failed");
    Date.now = () => realNow() + 2 * 3600_000;
    atCommit = async () => {
      await moveAccount(OWNER, MOVED);
      odd = storeIdCommand(store.sid)[1];
    };
    const outcome = await accessFor(store.statsId!, "zoom", undefined, "", store).catch((error) => error);
    Date.now = realNow;
    is("an error that is not \"not connected\", and the access is not given back", [outcome instanceof Error, outcome instanceof NotConnected, revoked], [true, false, []]);
  }

  part("Erased while Zoom answers, and what is there now does not read: nothing is kept, and the access is given back");
  for (const [who, host] of WHO) {
    const store = await fixture();
    atCommit = async () => {
      await erase(store, "closed");
      odd = storeIdCommand(store.sid)[1];
    };
    const outcome = await consent(store, host).catch((error) => error);
    is(who, [outcome instanceof Error, kept(), revoked], [true, [], ["access-1"]]);
    const again = await fixture();
    if (!(await consent(again, host)).ok) throw new Error("set-up failed");
    atCommit = async () => {
      await moveAccount(OWNER, MOVED);
      odd = storeIdCommand(again.sid)[1];
    };
    await consent(again, host).catch((error) => error);
    is(`${who}, connected again with the same account: the connection they have still uses it, so nothing goes back`, [revoked, kept().length], [[], 2]);
  }

  part("A host's first connection, for a store that moved and does not read: no place is left in the account's list");
  {
    const store = await fixture();
    atCommit = async () => {
      await moveAccount(OWNER, MOVED);
      odd = storeIdCommand(store.sid)[1];
    };
    is("an error, nothing kept, and the access is given back", [(await consent(store, HOST).catch((error) => error)) instanceof Error, kept(), revoked], [true, [], ["access-1"]]);
  }

  part("A store from before ids, whose owner changes address meanwhile: not taken for erased");
  for (const [who, host] of WHO) {
    const store = await fixture();
    if (!(await consent(store, host)).ok) throw new Error("set-up failed");
    Date.now = () => realNow() + 2 * 3600_000;
    atCommit = async () => { await moveAccount(OWNER, MOVED); };
    const outcome = await accessFor(store.statsId!, "zoom", undefined, host, { ...store, sid: "" }).catch((error) => error);
    Date.now = realNow;
    is(`${who}: an error that is not "not connected", and nothing is given back`, [outcome instanceof Error, outcome instanceof NotConnected, revoked], [true, false, []]);
  }

  part("A store's record that cannot be read: nothing is kept, and the access is given back");
  for (const [who, host] of WHO) {
    const store = await fixture();
    atCommit = async () => { await real([["SET", await ownerKey(storeRef(store)), "{"]]); };
    const outcome = await consent({ ...store, sid: "" }, host).catch((error) => error);
    is(`${who}: the outcome is an error, never a connection`, outcome instanceof Error, true);
    is(`${who}: nothing is written`, kept(), []);
    is(`${who}: the access is given back`, revoked, ["access-1"]);
  }

  part("A store with no id and no statsId of its own is not known: nothing is kept");
  {
    const store = await fixture();
    const outcome = await consent({ ...store, sid: "" }, "").catch((error) => error);
    is("the same store from before ids is kept", (outcome as { ok?: boolean }).ok, true);
    const next = await fixture();
    const unknown = await finishConsent("zoom", {
      statsId: next.statsId!, store: { ...next, sid: "", statsId: null as unknown as string }, code: "synthetic", verifier: "v".repeat(43),
      by: OWNER, owner: { email: OWNER, handle: next.handle }, startedAt: Date.now(),
    }).catch((error) => error);
    is("refused", unknown instanceof Error, true);
    is("nothing is written, and the access is given back", [kept(), revoked], [[], ["access-1"]]);
    is("the id key was there all along", redis.run(["EXISTS", storeIdCommand(next.sid)[1]]), 1);
  }
}

main().then(done, (error) => { console.error(error); process.exit(1); });
