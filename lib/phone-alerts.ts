/**
 * Notifications on the creator's phone: a sale, a booking, a report in the
 * community, an application from an affiliate.
 *
 * The studio installs as an app on a phone's home screen (app/studio/layout
 * .tsx, public/studio.webmanifest), and from there, or from any browser that
 * has Web Push, the creator turns notifications on for that device. The
 * browser hands us a subscription (lib/web-push.ts); it is kept here with the
 * events that device wants, up to MAX_DEVICES per person per store — a phone,
 * a tablet, a laptop or two — each with its own choices, and each can be
 * sent a test or removed from the studio.
 *
 * Devices are each person's own. A store can have a team (lib/team.ts), and
 * everyone on it turns notifications on for their own devices and sees,
 * changes and removes only those; nobody sees anybody else's. What a device
 * may hear is what its person's role may see (EVENT_NEEDS below, read from
 * lib/team-roles.ts), checked when it is chosen and again, against the role
 * the person has at that moment, every time something is sent — so a person
 * taken off the team, or moved to a role that does not see sales, stops
 * being told at once. A device kept before there were teams is the owner's.
 *
 * A notification is sent where the thing is written down, after the answer
 * has gone (after()), so no buyer, member or applicant ever waits on a push
 * service:
 *
 *   sale       every paid order, noticed by the thanks page or by the
 *              five-minute job for a buyer who never came back, and every
 *              one-click offer paid after it (lib/sale-events.ts): the amount
 *              and the product. A booked call is told as a booking instead.
 *   booking    every booked call or seat, when it is confirmed
 *              (lib/calls.ts): the product, the time and what was paid.
 *   report     a member reported a post or a comment (told once for each
 *              post or comment, however many members report it).
 *   affiliate  somebody confirmed an application to the affiliate programme.
 *   message    a buyer wrote in the store's inbox (lib/inbox.ts): once while a
 *              conversation is unread, at most QUIET_PER_HOUR an hour; "New
 *              message from a buyer", never their words, name or address; it
 *              opens the conversation. A device kept before this event existed
 *              hears of these only once its person switches them on.
 *   alert      the store's numbers went off course: visits or sales from them
 *              fell, refunds piled up, the month's goal is off pace or reached
 *              (lib/store-alerts.ts). A device kept before this event existed
 *              hears of these only once its person switches them on.
 *   live       a live event in the community starts in fifteen minutes
 *              (lib/community-event-mail.ts): its title, its time, how many
 *              said they are coming. A device kept before this event existed
 *              that hears of bookings hears of these too, until its person
 *              switches them off.
 *
 * What a notification says is written for a lock screen: amounts, product
 * titles and times, never a buyer's name or email address. Each is sent
 * once: a sale or a booking by its checkout, a report by what was reported,
 * an application by the affiliate. Reports and applications are at most
 * QUIET_PER_HOUR an hour per store, so a flood of either cannot bury the
 * phone; sales and bookings are never held back. A device that turned
 * notifications off (the push service says the subscription is gone) is
 * forgotten on the spot. A device subscribed under a key we no longer have
 * is marked, and the studio subscribes it again the next time it is opened
 * on that device.
 *
 *   nl:phone:cfg:<statsId>          { handle, devices }
 *   nl:phone:st:<statsId>           device -> how the last send went
 *   nl:phone:seen:<hash>            an event already sent, forty days
 */
import { windowCount, windowCountOf } from "@/lib/window-count";
import { maySendPathReminder } from "@/lib/path-reminder-rules";
import { createHash, randomBytes } from "node:crypto";
import { after } from "next/server";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { SAVE_CRM_PIPELINES as COMPARE_AND_SET } from "@/lib/crm";
import { repliesFor, stringList, UnknownReplyError } from "@/lib/redis-reply";
import { type Store, accountStores, setPhoneSales, storeRef } from "@/lib/store";
import { storeLiveFence } from "@/lib/store-live-cache";
import type { StoreLiveFence } from "@/lib/live-fence";
import { normaliseEmail } from "@/lib/auth";
import { type Permission, type Role, can } from "@/lib/team-roles";
import { memberStores, readTeam } from "@/lib/team";
import { type PushFetchHooks, type Subscription, readSubscription, sendPush, vapidKeys, vapidKeysFor } from "@/lib/web-push";
import { MAX_DEVICES } from "@/lib/phone-alerts-rules";

export const PHONE_EVENTS = ["sale", "booking", "report", "affiliate", "live", "comment", "message", "alert", "path"] as const;
export type PhoneEvent = (typeof PHONE_EVENTS)[number];

export { MAX_DEVICES };
/** Devices one store may keep in all: its owner's and those of a full team of five. */
const MAX_STORE_DEVICES = MAX_DEVICES * 6;

/**
 * What a role has to be allowed to hear each event (lib/team-roles.ts): a
 * sale's amount is a number of the store's (stats) or an order (orders); a
 * booking is an order; a report is the community's; an application is the
 * affiliate programme's, a setting; a live event about to start is the
 * community's, which everyone who helps run it may see; a comment under a
 * lesson is the course's, which whoever edits products may answer.
 */
const EVENT_NEEDS: Record<PhoneEvent, Permission[]> = {
  sale: ["orders", "stats"],
  booking: ["orders"],
  report: ["community"],
  affiliate: ["settings"],
  live: ["community"],
  comment: ["products"],
  // A buyer's new message in the inbox: whoever may answer buyers, as the inbox itself is shown (app/studio/inbox, "orders").
  message: ["orders"],
  alert: ["stats"],
  path: [],
};

/** The events a role may be told about, in the studio's order. */
export function eventsFor(role: Role): PhoneEvent[] {
  return PHONE_EVENTS.filter((event) => event === "path" ? role === "owner" : EVENT_NEEDS[event].some((need) => can(role, need)));
}
/** Reports, applications, lesson comments and buyers' messages a store's devices are told about in an hour, at most, of each. */
export const QUIET_PER_HOUR = 20;
/** Tests one store may send in a minute. */
const TESTS_PER_MINUTE = 6;
/** How long a sent event is remembered, so it is never sent twice. */
const SEEN_SECONDS = 40 * 86400;
/** How long before a device was turned on something may have started and still be told to it. */
const GRACE_MS = 3600_000;
/** The longest title and body a notification carries. */
const MAX_TITLE = 80;
const MAX_BODY = 180;

type Device = {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  /** Which of our keys it subscribed under (lib/web-push.ts). */
  kid: string;
  /** "iPhone · Safari", from the browser that turned it on. */
  label: string;
  events: PhoneEvent[];
  /**
   * 1 once its choices were made knowing about live events. A device from
   * before, that hears of bookings, is given them too (see parseConfig).
   */
  lv?: number;
  addedAt: number;
  /**
   * Whose device it is: their sign-in address, for someone on the team. ""
   * is the store's owner — whatever address the owner signs in with, so an
   * owner who moves their account keeps their phones (devices from before
   * teams, and every owner's device since, are kept this way).
   */
  who: string;
};
type Config = { handle: string; devices: Device[] };
type DeviceState = { at: number; ok: boolean; status: number; error: string };

const cfgKey = (statsId: string) => `nl:phone:cfg:${statsId}`;
const stateKey = (statsId: string) => `nl:phone:st:${statsId}`;
const seenKey = (statsId: string, event: string, seed: string) =>
  `nl:phone:seen:${createHash("sha256").update(`${statsId}|${event}|${seed}`).digest("hex").slice(0, 40)}`;
/**
 * The seed of a conversation's unread episode in the inbox (event "message"): alertCreator's SET NX on it is the
 * one atomic claim of "told once until read" across workers, and lib/inbox.ts deletes it in the same write that
 * marks the conversation read, so the next message tells again (Codex C2 on #3619).
 */
export const messageEpisodeSeed = (conversationId: string) => `inbox:${conversationId}`;
/** The key alertCreator claims for a conversation's unread episode; deleted when it is read. */
export const messageEpisodeKey = (statsId: string, conversationId: string) => seenKey(statsId, "message", messageEpisodeSeed(conversationId));
const testsKey = (statsId: string) => `nl:rl:phone:test:${statsId}`;
const quietKey = (statsId: string, event: string) => `nl:rl:phone:quiet:${statsId}:${event}`;

const DEVICE_ID = /^pd_[0-9a-f]{16}$/;

function eventsFrom(raw: unknown): PhoneEvent[] {
  return Array.isArray(raw) ? PHONE_EVENTS.filter((event) => raw.includes(event)) : [];
}

function parseConfig(raw: unknown): Config | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<Config>;
    const devices = Array.isArray(value.devices)
      ? value.devices
          .filter(
            (d): d is Device =>
              Boolean(d) && typeof d.id === "string" && DEVICE_ID.test(d.id) && typeof d.endpoint === "string" && typeof d.p256dh === "string" && typeof d.auth === "string",
          )
          .map((d) => ({
            ...d,
            kid: typeof d.kid === "string" ? d.kid : "",
            label: typeof d.label === "string" ? d.label.slice(0, 60) : "A device",
            // A device chosen before live events existed and that hears of
            // bookings hears of them too; from then on its choice is its own.
            events: d.lv === 1 || !eventsFrom(d.events).includes("booking") ? eventsFrom(d.events) : [...eventsFrom(d.events), "live" as const],
            lv: 1,
            addedAt: typeof d.addedAt === "number" ? d.addedAt : 0,
            who: typeof d.who === "string" ? d.who : "",
          }))
      : [];
    return { handle: typeof value.handle === "string" ? value.handle : "", devices: devices.slice(0, MAX_STORE_DEVICES) };
  } catch {
    return null;
  }
}

function parseState(raw: unknown): DeviceState | null {
  if (typeof raw !== "string") return null;
  try {
    const value = JSON.parse(raw) as DeviceState;
    return typeof value.at === "number" ? value : null;
  } catch {
    return null;
  }
}

/**
 * The device list from its GET answer: null only when Redis confirms there is none. Any other shape, or a record
 * that does not read, throws (rule 24): read as "no devices", a device added on it would write the list back alone.
 */
function configOf(raw: unknown): Config | null {
  if (raw === null) return null;
  const config = typeof raw === "string" ? parseConfig(raw) : null;
  // Every device kept, or none read (Claude 6 and Claude 5 on #2882): a record without a list of devices, or with
  // one that does not read, would be written back without them by the next change.
  if (!config || listedDevices(raw as string) !== config.devices.length) throw new UnknownReplyError("the phone devices");
  return config;
}

/** How many devices a kept record lists, or null when it is not a record with a list of devices. */
function listedDevices(raw: string): number | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const devices = (value as { devices?: unknown }).devices;
    return Array.isArray(devices) ? devices.length : null;
  } catch {
    return null;
  }
}

/** The device list and the very text it was read from, so a change lands only on that text (changeConfig). */
async function readConfigText(statsId: string): Promise<{ config: Config | null; raw: string | null }> {
  const reply = repliesFor(await redisPipeline([["GET", cfgKey(statsId)]]), 1);
  if (!reply) throw new UnknownReplyError("the phone devices");
  return { config: configOf(reply[0]), raw: reply[0] as string | null };
}

async function readConfig(statsId: string): Promise<Config | null> {
  return (await readConfigText(statsId)).config;
}

/**
 * A registration's write of the device list (addDevice; Codex L-20261119-2022, #5010 row 124): the compare-and-set of
 * COMPARE_AND_SET, held to the store's fence in the same step. A registration is the only change that builds a list
 * from nil, so a store erased while one was in flight got its list back from nil, with the endpoint, its keys and the
 * teammate's address, kept with no expiry. The fence is the identity rule of lib/live-fence.ts store-keep-live:v1
 * (built by lib/store-live-cache.ts storeLiveFence): the store's erasing field absent and, for a store with an id, its
 * id key still holding this store's ref; for one from before ids, its record still carrying this statsId.
 *
 * KEYS: the fence's live key, ERASING_KEY, the device list. ARGV: the store's erasing field, its statsId ("" for a
 * store with an id), its ref, the text read ("" for none) and the text to write. Half an emoji in a record from before
 * ids (a name kept to 60 characters can end in one) is read as U+FFFD, as STORE_FOR_HIT does (lib/store.ts): Redis's
 * cjson refuses it, and no phone could be added to that store. Answers 1 written; 0 the store is
 * gone, moved or erasing (nothing written); -2 the record from before ids does not read (nothing written); {-1, text
 * now} or {-1} when the list no longer holds the text read (nothing written), the text now handed back so the next
 * try needs no read of its own. Billed: the EVAL and its HGET, the live key's GET, the list's GET and SET, 5 a try
 * where COMPARE_AND_SET's EVAL, GET and SET were 3; the read a lost try made before is gone (PHONE_ADD_TRY_COMMANDS).
 */
export const ADD_DEVICE_IF_LIVE = `-- marktmorgen:phone-add-live:v1
if redis.call("HGET", KEYS[2], ARGV[1]) then return 0 end
if ARGV[2] == "" then
  if redis.call("GET", KEYS[1]) ~= ARGV[3] then return 0 end
else
  local raw = redis.call("GET", KEYS[1])
  if not raw then return 0 end
  local bs = string.char(92)
  local text = string.gsub(raw, "(" .. bs .. "+)u([dD][89a-fA-F]%x%x)", function(slashes, hex)
    if #slashes % 2 == 1 then return string.sub(slashes, 1, -2) .. bs .. "ufffd" end
    return nil
  end)
  local ok, record = pcall(cjson.decode, text)
  if not ok or type(record) ~= "table" then return -2 end
  if record["statsId"] ~= ARGV[2] then return 0 end
end
local current = redis.call("GET", KEYS[3])
if (current or "") ~= ARGV[4] then
  if current then return {-1, current} end
  return {-1}
end
redis.call("SET", KEYS[3], ARGV[5])
return 1`;

/** Billed for one fenced try of a registration (ADD_DEVICE_IF_LIVE): the EVAL, HGET, GET of the live key, GET and SET. */
export const PHONE_ADD_TRY_COMMANDS = 5;

/**
 * A registration's tries (the other changes of the list keep four): two keep the studio's whole request that adds a
 * device inside one studio unit's commands with the fence's two more a try (tests/phone-registration-store-erasure.test.ts
 * measures it, and the presses that also change the store's record, setPhoneSales). A registration that loses to two
 * other changes of the same list in a row throws, as one that lost four
 * did before: nothing of it is written, and the studio says it did not work.
 */
export const PHONE_ADD_TRIES = 2;

/** A registration refused because its store is gone, moved or being erased: nothing was written. */
const STORE_GONE = Symbol("the store is gone or being erased");

/**
 * Changes the device list on a fresh read, written only while it still holds the very text read (COMPARE_AND_SET,
 * as lib/webhooks.ts does; Claude 5 on #2882): two changes at once never write one over the other, and the one
 * that finds the list changed reads it again and makes its change on that, a few times, then throws. `change`
 * returns null to write nothing. A write whose answer is not known is read back: our own text is written, the text
 * read is not (and it goes again), anything else throws. With `fence` (a registration, addDevice), the write is
 * ADD_DEVICE_IF_LIVE: a store gone, moved or being erased answers STORE_GONE and nothing is written, a lost try
 * takes the list's text from the script's answer instead of reading it again, and it tries PHONE_ADD_TRIES times. The
 * store's note of whether sales are heard (wrote) is then left to addDevice, which first asks whether the person stays.
 */
async function changeConfig(store: Store, change: (config: Config | null) => Config | null): Promise<Config | null>;
async function changeConfig(store: Store, change: (config: Config | null) => Config | null, fence: StoreLiveFence): Promise<Config | null | typeof STORE_GONE>;
async function changeConfig(store: Store, change: (config: Config | null) => Config | null, fence?: StoreLiveFence): Promise<Config | null | typeof STORE_GONE> {
  const statsId = store.statsId as string;
  let handed: { config: Config | null; raw: string | null } | null = null;
  for (let attempt = 0; attempt < (fence ? PHONE_ADD_TRIES : 4); attempt += 1) {
    const { config, raw } = handed ?? (await readConfigText(statsId));
    handed = null;
    const next = change(config);
    if (!next) return null;
    const text = JSON.stringify({ ...next, handle: store.handle });
    const command: (string | number)[] = fence
      ? ["EVAL", ADD_DEVICE_IF_LIVE, 3, fence.live, fence.erasing, cfgKey(statsId), fence.field, fence.statsId ?? "", fence.ref, raw ?? "", text]
      : ["EVAL", COMPARE_AND_SET, 1, cfgKey(statsId), raw ?? "", text];
    const saved = repliesFor(await redisPipeline([command]), 1)?.[0];
    if (saved === 1) return fence ? next : wrote(store, next);
    if (fence && saved === 0) return STORE_GONE;
    if (Array.isArray(saved) && saved[0] === -1) {
      // The fenced script hands back the list as it now is: read exactly, as readConfigText reads it (configOf).
      if (fence && (saved.length === 1 || (saved.length === 2 && typeof saved[1] === "string"))) {
        const now = saved.length === 2 ? (saved[1] as string) : null;
        handed = { config: configOf(now), raw: now };
      }
      continue;
    }
    const back = repliesFor(await redisPipeline([["GET", cfgKey(statsId)]]), 1)?.[0];
    if (back === text) return fence ? next : wrote(store, next);
    if (back !== raw) throw new UnknownReplyError("the phone devices saved");
  }
  throw new Error("The phone devices kept changing while being saved.");
}

async function wrote(store: Store, config: Config): Promise<Config> {
  // The five-minute job looks for sales on this store only while some device wants them.
  const wantsSales = config.devices.some((d) => d.events.includes("sale"));
  // By the key the store is kept under (lib/store.ts): an account's other stores are not kept under the address.
  if (wantsSales !== store.phoneSales) await setPhoneSales(storeRef(store), wantsSales).catch(() => null);
  return config;
}

/** Whose a device is, as an address: "" (from before teams) is the owner's. */
function ownerOf(store: Store, device: Device): string {
  return device.who || normaliseEmail(store.email);
}

/** How a device's person is written down: "" for the store's owner, their address for anyone else. */
function whoFor(store: Store, person: string): string {
  return person === normaliseEmail(store.email) ? "" : person;
}

/**
 * Carries a person's devices to their new address when they move their
 * account (app/api/auth/move): on the stores they own, the devices become
 * the owner's (""), and on the stores whose team they are on, the new
 * address's. Without it, a device written down under the old address would
 * belong to nobody the store knows, and go quiet. Returns how many moved.
 */
export async function movePhoneDevices(from: string, to: string): Promise<number> {
  if (!isRedisConfigured()) return 0;
  const before = normaliseEmail(from);
  const after = normaliseEmail(to);
  const stores = [...(await accountStores(after)), ...(await memberStores(after)).map((m) => m.store)];
  let moved = 0;
  for (const store of stores) {
    if (!store.statsId) continue;
    let here = 0;
    await changeConfig(store, (config) => {
      here = 0;
      if (!config || !config.devices.some((d) => d.who === before)) return null;
      const devices = config.devices.map((d) => {
        if (d.who !== before) return d;
        here += 1;
        return { ...d, who: whoFor(store, after) };
      });
      return { ...config, devices };
    });
    moved += here;
  }
  return moved;
}

/** Whether a device is this person's own. */
function isMine(store: Store, device: Device, who: string): boolean {
  return ownerOf(store, device) === normaliseEmail(who);
}

/**
 * The role each device's person has on the store right now, read once for
 * all of them: the owner is the store's, the rest from its team.
 */
async function rolesOf(store: Store, devices: Device[]): Promise<Map<string, Role>> {
  const roles = new Map<string, Role>([[normaliseEmail(store.email), "owner"]]);
  const others = devices.some((d) => !roles.has(ownerOf(store, d)));
  if (others && store.sid) {
    const team = await readTeam(store.sid).catch(() => null);
    for (const member of team?.members ?? []) roles.set(member.email, member.role);
  }
  return roles;
}

/**
 * A name for a device from its browser's user agent: the kind of device and
 * the browser, which is all the creator needs to tell theirs apart.
 */
export function deviceLabel(userAgent: string): string {
  const ua = userAgent || "";
  const device = /iPhone/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua) || (/Macintosh/.test(ua) && /Mobile\//.test(ua))
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : /Macintosh|Mac OS X/.test(ua)
          ? "Mac"
          : /Windows/.test(ua)
            ? "Windows"
            : /CrOS/.test(ua)
              ? "Chromebook"
              : /Linux/.test(ua)
                ? "Linux"
                : "A device";
  const browser = /EdgA?\//.test(ua)
    ? "Edge"
    : /SamsungBrowser\//.test(ua)
      ? "Samsung Internet"
      : /Firefox\/|FxiOS\//.test(ua)
        ? "Firefox"
        : /OPR\//.test(ua)
          ? "Opera"
          : /Chrome\/|CriOS\//.test(ua)
            ? "Chrome"
            : /Safari\//.test(ua)
              ? "Safari"
              : "";
  return browser ? `${device} · ${browser}` : device;
}

// ---- Sending ----------------------------------------------------------------

/**
 * Devices' last sends, each kept only while that device is still on its store's list (Codex G-20261120-1824): the list
 * (KEYS[1], a JSON record with `devices`) must decode; then each pair of ARGV (a device's id, its state) is written to
 * the states (KEYS[2]) only when that id is on the list. One alert writes all its devices' states in one script, its
 * GET and one HSET for each device still listed (Claude 4's M1 on #5001). The number written; -2 the list does not
 * read (nothing written). Modelled by lib/redis-memory.ts.
 */
export const PHONE_STATE_IF_LISTED = `-- marktmorgen:phone-state-if-listed:v1
local raw = redis.call("GET", KEYS[1])
if not raw then return 0 end
local ok, config = pcall(cjson.decode, raw)
if not ok or type(config) ~= "table" or type(config["devices"]) ~= "table" then return -2 end
local listed = {}
for _, device in ipairs(config["devices"]) do
  if type(device) == "table" and type(device["id"]) == "string" then listed[device["id"]] = true end
end
local written = 0
for i = 1, #ARGV - 1, 2 do
  if listed[ARGV[i]] then
    redis.call("HSET", KEYS[2], ARGV[i], ARGV[i + 1])
    written = written + 1
  end
end
return written`;

/** Writes the states of the devices just told, in one script, each only while it is still listed (PHONE_STATE_IF_LISTED). */
async function keepStates(statsId: string, states: { id: string; state: DeviceState }[]): Promise<void> {
  if (states.length === 0) return;
  await redisPipeline([["EVAL", PHONE_STATE_IF_LISTED, 2, cfgKey(statsId), stateKey(statsId), ...states.flatMap(({ id, state }) => [id, JSON.stringify(state)])]]);
}

/** Test seams for the request to the push service; production passes nothing. */
let hooksForTests: PushFetchHooks | undefined;
/** Lets a local check point pushes at a stand-in. Never called by the app. */
export function setPhoneHooksForTests(hooks: PushFetchHooks | undefined): void {
  hooksForTests = hooks;
}

/** Runs after the answer is sent when there is a request to wait for; otherwise now. */
function soon(task: () => Promise<unknown>): Promise<void> {
  try {
    after(() => task().catch((error) => console.error("a phone notification failed", error)));
    return Promise.resolve();
  } catch {
    // Outside a request (the scheduled job's own work, a check): simply now.
    return task().then(
      () => undefined,
      (error) => console.error("a phone notification failed", error),
    );
  }
}

export type Alert = { title: string; body: string; url: string };

function payloadFor(event: PhoneEvent | "test", alert: Alert): string {
  const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
  // Only a path in the studio is opened from a notification (public/studio-sw.js checks again).
  const url = /^\/studio(?:[/?#]|$)/.test(alert.url) ? alert.url : "/studio";
  return JSON.stringify({ title: clip(alert.title, MAX_TITLE), body: clip(alert.body, MAX_BODY), url, tag: event });
}

/**
 * Sends one message to one device (a test push), writes down how it went and forgets the device if it is gone. An
 * alert does the same for all its devices at once: pushTo for each, every state in one script (keepStates), then
 * each gone device's removal (forgetGone).
 */
async function deliver(store: Store, device: Device, event: PhoneEvent | "test", alert: Alert): Promise<DeviceState> {
  const { state, gone } = await pushTo(store, device, event, alert);
  // Written only while the device is still on the store's list (Codex G-20261120-1824): the push waited on the push
  // service, and meanwhile the store's erasure may have deleted the list and the states (forgetStorePhones), or the
  // device's removal or its person's erasure taken it off the list before deleting its state. Then nothing is written,
  // so neither the hash nor the device's field comes back. A list that does not read writes nothing either.
  await keepStates(store.statsId as string, [{ id: device.id, state }]);
  if (gone) await forgetGone(store, device);
  return state;
}

/** Sends one push and says how it went; writes nothing (deliver and alertCreator keep the state). */
async function pushTo(store: Store, device: Device, event: PhoneEvent | "test", alert: Alert): Promise<{ state: DeviceState; gone: boolean }> {
  const subscription: Subscription = { endpoint: device.endpoint, p256dh: device.p256dh, auth: device.auth };
  const result = await sendPush(subscription, payloadFor(event, alert), {
    // A sale, a booking or a live event about to start wakes a phone that is
    // saving power; the rest waits for it.
    urgency: event === "sale" || event === "booking" || event === "live" || event === "test" ? "high" : "normal",
    // A newer report or application replaces one still waiting at the push service.
    topic: event === "report" || event === "affiliate" || event === "comment" || event === "message" ? `nimbus-${event}` : undefined,
    // A live event's notice is no use once the event has started.
    ttlSeconds: event === "path" ? 0 : event === "test" ? 600 : event === "live" ? 900 : 86400,
    hooks: hooksForTests,
    keys: vapidKeysFor(device.kid),
  });
  const state: DeviceState = { at: Date.now(), ok: result.ok, status: result.status, error: result.error };
  return { state, gone: result.gone && event !== "path" };
}

/** Takes a device the push service says is gone off the list, then its state. */
async function forgetGone(store: Store, device: Device): Promise<void> {
  // Read again, so a device added a moment ago is never lost with this one.
  const left = await changeConfig(store, (config) =>
    config && config.devices.some((d) => d.id === device.id) ? { ...config, devices: config.devices.filter((d) => d.id !== device.id) } : null,
  );
  if (left) await redisPipeline([["HDEL", stateKey(store.statsId as string), device.id]]);
}

/**
 * Tells every device that wants `event`, once per `seed`. `at` is when the
 * thing happened: a device turned on more than an hour after it is not told
 * about it. Returns
 * how many devices it is sending to; the sending itself happens after the
 * answer to the request that noticed it. With `wait` (a job that must know
 * whether anyone was reached), it sends now and returns how many devices
 * answered well.
 */
export async function alertCreator(
  store: Store,
  event: PhoneEvent,
  alert: Alert,
  options: { seed: string; at?: number; pathTimeZone?: string; wait?: boolean },
): Promise<number> {
  if (event === "path" && !maySendPathReminder(options.pathTimeZone || "", Date.now())) return 0;
  if (!store.statsId || !isRedisConfigured()) return 0;
  const keys = vapidKeys();
  if (!keys) return 0;
  const statsId = store.statsId;
  const config = await readConfig(statsId);
  const at = options.at ?? Date.now();
  // A checkout is dated when it was opened, not when it was paid: an hour's
  // grace lets one paid just after a device was turned on still reach it.
  const eligible = (config?.devices ?? []).filter((d) => d.events.includes(event) && vapidKeysFor(d.kid) !== null && d.addedAt <= at + GRACE_MS && (event !== "path" || ownerOf(store, d) === normaliseEmail(store.email)));
  const wanting = event === "path" ? eligible.slice(0, MAX_DEVICES) : eligible;
  if (!wanting.length) return 0;
  // Only to a person whose role, now, may see this (EVENT_NEEDS).
  const roles = await rolesOf(store, wanting);
  const listening = wanting.filter((d) => {
    const role = roles.get(ownerOf(store, d));
    return role !== undefined && eventsFor(role).includes(event);
  });
  if (!listening.length) return 0;
  // SET NX answers OK when this event is new here and null when it was sent already; anything else is unknown, and nothing is sent on it.
  const fresh = repliesFor(await redisPipeline([["SET", seenKey(statsId, event, options.seed), "1", "NX", "EX", SEEN_SECONDS]]), 1)?.[0];
  if (fresh !== "OK") return 0;
  if (event === "report" || event === "affiliate" || event === "comment" || event === "message") {
    // A count in any other shape is unknown (CX-123 rule 24): nothing is sent on it.
    const count = windowCountOf(await redisPipeline(windowCount(quietKey(statsId, event), 3600)));
    if (count === null || count > QUIET_PER_HOUR) return 0;
  }
  // Every device is told at once; their states are then written in one script (keepStates; Claude 4's M1 on #5001).
  const tell = async () => {
    const told = await Promise.all(listening.map(async (device) => {
      if (event === "path" && !maySendPathReminder(options.pathTimeZone || "", Date.now())) return null;
      return { device, ...(await pushTo(store, device, event, alert)) };
    }));
    const sent = told.filter((one): one is { device: Device; state: DeviceState; gone: boolean } => one !== null);
    // Every device's state first, as each device's own write did before (Claude 6's LEVE 1 on #5001): a gone
    // device's removal that fails afterwards takes nobody else's state with it.
    await keepStates(statsId, sent.map((one) => ({ id: one.device.id, state: one.state })));
    return sent;
  };
  // Each removal settles on its own; the first failure is still raised, so it is logged as before.
  const forget = async (sent: { device: Device; gone: boolean }[]) => {
    const removed = await Promise.allSettled(sent.filter((one) => one.gone).map((one) => forgetGone(store, one.device)));
    const failed = removed.find((one): one is PromiseRejectedResult => one.status === "rejected");
    if (failed) throw failed.reason;
  };
  // A job that must know whether anyone was reached waits for the answers (#3725): then only the devices that answered
  // well, and whose states were written, count. Gone devices are taken off afterwards, in the background, so a removal
  // that fails never makes a device that was reached count as not reached.
  if (options.wait) {
    const sent = await tell().catch(() => [] as { device: Device; state: DeviceState; gone: boolean }[]);
    await soon(() => forget(sent));
    return sent.filter((one) => one.state.ok === true).length;
  }
  await soon(async () => forget(await tell()));
  return listening.length;
}

// ---- The studio -----------------------------------------------------------------

export type DeviceView = {
  id: string;
  label: string;
  events: PhoneEvent[];
  addedAt: number;
  /** Subscribed under a key we no longer have: it has to be turned on again. */
  stale: boolean;
  last: DeviceState | null;
};
export type PhoneView = {
  /** The key a browser subscribes with; null when push is not set up here. */
  publicKey: string | null;
  /** This person's own devices on this store; nobody else's. */
  devices: DeviceView[];
  /** The events this person's role may be told about. */
  allowed: PhoneEvent[];
};

/** One person's view: their own devices, and what their role may hear. */
export async function phoneView(store: Store, who: string, role: Role): Promise<PhoneView> {
  const keys = vapidKeys();
  const allowed = eventsFor(role);
  if (!store.statsId || !isRedisConfigured()) return { publicKey: keys?.publicKey ?? null, devices: [], allowed };
  const reply = repliesFor(await redisPipeline([
    ["GET", cfgKey(store.statsId)],
    ["HGETALL", stateKey(store.statsId)],
  ]), 2);
  if (!reply) throw new UnknownReplyError("the phone devices");
  const config = configOf(reply[0]);
  const states = new Map<string, DeviceState>();
  const flat = stringList(reply[1]);
  if (!flat || flat.length % 2) throw new UnknownReplyError("the phone device states");
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const state = parseState(flat[i + 1]);
    if (state) states.set(flat[i], state);
  }
  return {
    publicKey: keys?.publicKey ?? null,
    allowed,
    devices: (config?.devices ?? []).filter((d) => isMine(store, d, who)).map((d) => ({
      id: d.id,
      label: d.label,
      events: d.events,
      addedAt: d.addedAt,
      stale: !keys || vapidKeysFor(d.kid) === null,
      last: states.get(d.id) ?? null,
    })),
  };
}

export type AddResult = { ok: true; id: string; created: boolean; label: string; view: PhoneView | null } | { ok: false; reason: "invalid" | "full" | "unavailable" | "gone" };

/**
 * Keeps a device's subscription, as one of this person's devices. The same
 * subscription sent again (the studio opened on the same phone) updates the
 * device it already is, keeping its choices; a new one is a new device, up
 * to MAX_DEVICES for this person. A browser's subscription is one per
 * browser, so the same browser signed in as someone else becomes theirs, and
 * stops being told what only the first person could see.
 */
export async function addDevice(
  store: Store,
  who: string,
  role: Role,
  raw: unknown,
  events: unknown,
  userAgent: string,
  now = Date.now(),
): Promise<AddResult> {
  const keys = vapidKeys();
  if (!store.statsId || !keys) return { ok: false, reason: "unavailable" };
  const subscription = readSubscription(raw);
  if (!subscription) return { ok: false, reason: "invalid" };
  const person = normaliseEmail(who);
  const allowed = eventsFor(role);
  const chosen = eventsFrom(events).filter((event) => allowed.includes(event));
  const fresh: Device = {
    id: `pd_${randomBytes(8).toString("hex")}`,
    ...subscription,
    kid: keys.kid,
    label: deviceLabel(userAgent),
    events: chosen.length ? chosen : allowed.filter((event) => event !== "path"),
    lv: 1,
    addedAt: now,
    who: whoFor(store, person),
  };
  // Decided again on each fresh read (changeConfig): the same subscription updates its device, a new one is added.
  // Written only while the store is live, in the same step (ADD_DEVICE_IF_LIVE; Codex L-20261119-2022): a store from
  // before ids is known by its statsId, which addDevice already needs above.
  const fence = await storeLiveFence(store);
  let outcome: { id: string; created: boolean; label: string } | "full" = "full";
  const add = (read: Config | null): Config | null => {
    const config = read ?? { handle: store.handle, devices: [] };
    const same = config.devices.find((d) => d.endpoint === subscription.endpoint);
    if (same) {
      const moved = !isMine(store, same, person);
      const updated: Device = {
        ...same,
        ...subscription,
        kid: keys.kid,
        who: whoFor(store, person),
        events: same.events.filter((event) => allowed.includes(event)),
        // Handed to another person: counted from now, as a device of theirs.
        addedAt: moved ? now : same.addedAt,
      };
      outcome = { id: same.id, created: moved, label: same.label };
      return { ...config, devices: config.devices.map((d) => (d.id === same.id ? updated : d)) };
    }
    if (config.devices.filter((d) => isMine(store, d, person)).length >= MAX_DEVICES || config.devices.length >= MAX_STORE_DEVICES) {
      outcome = "full";
      return null;
    }
    outcome = { id: fresh.id, created: true, label: fresh.label };
    return { ...config, devices: [...config.devices, fresh] };
  };
  // A person taken off the team while this was being written: their devices were forgotten before this one was there
  // (forgetPerson), so the team is read again now that it is, and it goes too. A team that does not read is not one
  // without them: the device stays, and nothing is sent to it unless the team says who they are (rolesOf).
  const leftMeanwhile = async (): Promise<boolean> => {
    if (whoFor(store, person) === "" || !store.sid) return false;
    const team = await readTeam(store.sid).catch(() => null);
    if (!team || team.members.some((member) => member.email === person)) return false;
    await forgetPerson(store, person);
    return true;
  };
  let changed: Config | null | typeof STORE_GONE;
  try {
    changed = await changeConfig(store, add, fence);
  } catch (error) {
    // Whether it was written is not known, and a person who left cannot come back to take it off.
    await leftMeanwhile().catch((failed: unknown) => console.error("phone alerts: a device of a person who left could not be taken off", failed));
    throw error;
  }
  // The store is gone or being erased: nothing was written, whatever the last try decided.
  if (changed === STORE_GONE) return { ok: false, reason: "gone" };
  const done = outcome as { id: string; created: boolean; label: string } | "full";
  if (done === "full") return { ok: false, reason: "full" };
  if (await leftMeanwhile()) return { ok: false, reason: "gone" };
  if (changed) await wrote(store, changed);
  // Written down: it is added, and the owner is told of it (the route), even when the view cannot be read just now
  // (Claude 5 on #2882); the studio then keeps the view it has.
  const view = await phoneView(store, person, role).catch((error: unknown) => {
    console.error("phone alerts: the view after adding a device could not be read", error);
    return null;
  });
  return { ok: true, ...done, view };
}

/**
 * A phone's browser replaced its subscription by itself (the service worker
 * hears "pushsubscriptionchange"): the device keeps its place and its choices.
 */
export async function renewDevice(store: Store, who: string, oldEndpoint: string, raw: unknown): Promise<"renewed" | "missing" | "invalid"> {
  const keys = vapidKeys();
  if (!store.statsId || !keys) return "missing";
  const subscription = readSubscription(raw);
  if (!subscription) return "invalid";
  const renewed = await changeConfig(store, (config) => {
    const device = config?.devices.find((d) => d.endpoint === oldEndpoint && isMine(store, d, who));
    return config && device ? { ...config, devices: config.devices.map((d) => (d.id === device.id ? { ...d, ...subscription, kid: keys.kid } : d)) } : null;
  });
  return renewed ? "renewed" : "missing";
}

/** Which device, if any, a subscription belongs to: how the studio knows "this device". */
export async function findDevice(store: Store, who: string, endpoint: string): Promise<string | null> {
  if (!store.statsId || typeof endpoint !== "string" || !endpoint) return null;
  const config = await readConfig(store.statsId);
  return config?.devices.find((d) => d.endpoint === endpoint && isMine(store, d, who))?.id ?? null;
}

/** Changes which events one device hears. None at all is allowed: the device stays, silent. */
export async function setDeviceEvents(store: Store, who: string, role: Role, id: string, events: unknown): Promise<PhoneView | "missing"> {
  if (!store.statsId) return "missing";
  const allowed = eventsFor(role);
  const chosen = eventsFrom(events).filter((event) => allowed.includes(event));
  const changed = await changeConfig(store, (config) =>
    config && config.devices.some((d) => d.id === id && isMine(store, d, who)) ? { ...config, devices: config.devices.map((d) => (d.id === id ? { ...d, events: chosen } : d)) } : null,
  );
  if (!changed) return "missing";
  return phoneView(store, who, role);
}

/** Forgets a device. */
export async function removeDevice(store: Store, who: string, role: Role, id: string): Promise<PhoneView> {
  if (!store.statsId) return { publicKey: vapidKeys()?.publicKey ?? null, devices: [], allowed: eventsFor(role) };
  const left = await changeConfig(store, (config) =>
    config && config.devices.some((d) => d.id === id && isMine(store, d, who)) ? { ...config, devices: config.devices.filter((d) => d.id !== id) } : null,
  );
  if (left) await redisPipeline([["HDEL", stateKey(store.statsId), id]]);
  return phoneView(store, who, role);
}

/**
 * Forgets every device of one person on a store, when they leave its team or
 * are taken off it. Nothing would be sent to them anyway — each send checks
 * the role a device's person has at that moment — but their phone's address
 * at its push service is theirs, and is not kept once they are gone.
 * Returns how many were forgotten. The owner's devices are never touched.
 */
export async function forgetPerson(store: Store, who: string): Promise<number> {
  if (!store.statsId || !isRedisConfigured()) return 0;
  const person = normaliseEmail(who);
  if (person === normaliseEmail(store.email)) return 0;
  let theirs: Device[] = [];
  await changeConfig(store, (config) => {
    theirs = (config?.devices ?? []).filter((d) => ownerOf(store, d) === person);
    return config && theirs.length ? { ...config, devices: config.devices.filter((d) => ownerOf(store, d) !== person) } : null;
  });
  if (theirs.length === 0) return 0;
  await redisPipeline([["HDEL", stateKey(store.statsId), ...theirs.map((d) => d.id)]]);
  return theirs.length;
}

/** Forgets every device of a deleted store, whoever's they were. */
export async function forgetStorePhones(statsId: string | null, apply: (commands: (string | number)[][]) => Promise<unknown> = redisPipeline): Promise<void> {
  if (!statsId || !isRedisConfigured()) return;
  // `apply` sends the deletes: the closing walk's makes them only while it still holds the store's lock (lib/closed-store-data.ts, fencedBy).
  await apply([["DEL", cfgKey(statsId), stateKey(statsId)]]);
}

/** Sends one test notification to one of this person's devices, now, and says how it went. */
export async function sendTest(
  store: Store,
  who: string,
  role: Role,
  id: string,
): Promise<{ ok: true; state: DeviceState; view: PhoneView } | { ok: false; reason: "missing" | "limited" | "stale" }> {
  if (!store.statsId) return { ok: false, reason: "missing" };
  const keys = vapidKeys();
  const config = await readConfig(store.statsId);
  const device = config?.devices.find((d) => d.id === id && isMine(store, d, who));
  if (!device || !keys) return { ok: false, reason: "missing" };
  if (!vapidKeysFor(device.kid)) return { ok: false, reason: "stale" };
  // A count in any other shape is unknown (CX-123 rule 24): no test is sent on it.
  const count = windowCountOf(await redisPipeline(windowCount(testsKey(store.statsId), 60)));
  if (count === null || count > TESTS_PER_MINUTE) return { ok: false, reason: "limited" };
  const state = await deliver(store, device, "test", {
    title: "Marktmorgen Studio",
    body: "Notifications work on this device. Nothing happened in your store.",
    url: "/studio/phone",
  });
  return { ok: true, state, view: await phoneView(store, who, role) };
}
