import { type NextRequest, after } from "next/server";
import { noticeCreator } from "@/lib/account-notice";
import { SESSION_COOKIE } from "@/lib/auth";
import { type Store, accountStores, ensureStatsId } from "@/lib/store";
import { memberStores, memberStoresExact, teamTwoStepBlocks } from "@/lib/team";
import { guardStoreWrite, text } from "@/lib/store-request";
import { PHONE_RENEW_LIST_UNITS, addDevice, findDevice, removeDevice, renewDeviceEverywhere, sendTest, setDeviceEvents } from "@/lib/phone-alerts";
import { countStudio } from "@/lib/studio-route";

/** A subscription and a few words: well under this. */
const MAX_BODY_BYTES = 8_000;

/**
 * The devices that get the creator's notifications (lib/phone-alerts.ts):
 * turn one on (the browser's push subscription), find which one this browser
 * is, choose its events, send it a test, remove it, or take a subscription
 * the browser replaced by itself (from public/studio-sw.js). Nothing here
 * ever answers with a subscription's address.
 *
 * Each person's devices are their own (lib/phone-alerts.ts): anyone on the
 * store's team may turn notifications on for themselves, and every action
 * here reaches only the devices of the person asking, with the events their
 * role may hear.
 */
export async function POST(request: NextRequest) {
  // Anyone on the store, for their own devices (lib/studio-route.ts, "member").
  const guarded = await guardStoreWrite(request, "member", MAX_BODY_BYTES);
  if (!guarded.ok) return guarded.response;
  const { email: who, role } = guarded;

  try {
    const loaded = guarded.store;
    const store = loaded.statsId ? loaded : await ensureStatsId(guarded.ref);
    if (!store || !store.statsId) return Response.json({ ok: false, error: "none" }, { status: 400 });

    const body = guarded.body;
    const action = text(body.action, 20);
    const id = text(body.id, 40);
    if (action === "add") {
      const result = await addDevice(store, who, role, body.subscription, body.events, request.headers.get("user-agent") ?? "");
      if (!result.ok) return Response.json({ ok: false, error: result.reason }, { status: result.reason === "unavailable" ? 503 : 400 });
      // Every sale is told to it, so a new device is reported to the
      // owner's inbox (lib/account-notice.ts), saying whose it is when it is
      // someone else's on the team.
      const label = role === "owner" ? result.label : `${result.label}, for ${who}`;
      if (result.created) after(() => noticeCreator(store, { kind: "phone-added", label }));
      return Response.json({ ok: true, id: result.id, view: result.view });
    }
    if (action === "find") {
      return Response.json({ ok: true, id: await findDevice(store, who, text(body.endpoint, 1000)) });
    }
    if (action === "events") {
      const view = await setDeviceEvents(store, who, role, id, body.events);
      if (view === "missing") return Response.json({ ok: false, error: "missing" }, { status: 404 });
      return Response.json({ ok: true, view });
    }
    if (action === "test") {
      const result = await sendTest(store, who, role, id);
      if (!result.ok) return Response.json({ ok: false, error: result.reason }, { status: result.reason === "limited" ? 429 : result.reason === "stale" ? 409 : 404 });
      return Response.json({ ok: true, delivered: result.state.ok, message: result.state.error, view: result.view });
    }
    if (action === "remove") {
      return Response.json({ ok: true, view: await removeDevice(store, who, role, id) });
    }
    if (action === "renew") {
      // Every store this person can open, not only the one asked about (issue #4490): their own and their teams'. A
      // list that could not be read in full leaves the renewal unknown (503), so it is asked again, never said done.
      // The store asked about first, on the request already paid for: near the month's figure it is still renewed. The
      // lists are paid for before they are read, and each other store's devices, as a studio request of its own,
      // before any of them is walked.
      const old = text(body.old, 1000);
      const here = await renewDeviceEverywhere([store], who, old, body.subscription);
      if (here.result === "invalid") return Response.json({ ok: false, renewed: 0, error: "invalid" }, { status: 400 });
      const refused = async (units: number) => {
        const counted = units > 0 ? await countStudio(store, null, units) : { ok: true as const };
        return counted.ok ? null : Response.json({ ok: false, renewed: here.renewed, error: counted.reason }, { status: counted.reason === "unknown" ? 503 : 429 });
      };
      const unpaid = await refused(PHONE_RENEW_LIST_UNITS);
      if (unpaid) return unpaid;
      const owned = await accountStores(who).catch(() => null);
      const exact = await memberStoresExact(who).catch(() => null);
      // One team store that does not read leaves the exact list unknown: the ones that do read are still renewed.
      const again = exact ? null : await refused(PHONE_RENEW_LIST_UNITS);
      if (again) return again;
      const teams = exact ?? (await memberStores(who).catch(() => []));
      const others = [...(owned ?? []), ...teams.map((m) => m.store)].filter((s) => s.statsId && s.statsId !== store.statsId);
      const short = await refused(new Set(others.map((s) => s.statsId)).size);
      if (short) return short;
      // A team store that asks for the second step is closed to a session without it here too (lib/studio-route.ts).
      const session = request.cookies.get(SESSION_COOKIE)?.value;
      const closed = async (one: Store) => {
        const team = teams.find((m) => m.store.statsId === one.statsId);
        return !!team && (await teamTwoStepBlocks(team.store, who, team.role, session));
      };
      const there = await renewDeviceEverywhere(others, who, old, body.subscription, closed);
      const results = [here.result, there.result];
      const result = owned === null || exact === null || results.includes("unknown") ? "unknown" : results.includes("renewed") ? "renewed" : "missing";
      const status = result === "renewed" ? 200 : result === "unknown" ? 503 : 400;
      // `passed`: stores that keep the old address because this session has no second step there; the page says so.
      return Response.json({ ok: result === "renewed", renewed: here.renewed + there.renewed, passed: there.passed, error: result === "renewed" ? undefined : result }, { status });
    }
    return Response.json({ ok: false, error: "invalid" }, { status: 400 });
  } catch (error) {
    console.error("changing phone notifications failed", error);
    return Response.json({ ok: false, error: "server_error" }, { status: 500 });
  }
}
