/**
 * Who is given what in a creator's Discord server (lib/discord-rules.ts).
 *
 * Joining: a buyer agreed on Discord's page; which of the store's products
 * that give roles their address holds is read from the creator's Stripe
 * account (lib/community-access.ts), and they are put in the server with
 * those roles. One Discord account per address: bringing in another moves
 * the roles to it, so a purchase cannot open the server for a friend too.
 *
 * Checking: everyone given roles is checked again about every CHECK_HOURS,
 * at the job's next run after it is due (app/api/cron/discord). Roles for products no longer held are taken
 * back, roles a product gives since are added, and somebody who holds none
 * any more loses every role given and, when the creator asked for it, is
 * taken out of the server. Only roles this store gave are ever taken: a
 * role the creator gave by hand stays. When Stripe or Discord cannot be
 * asked, nothing is taken and the person is checked again later.
 */
import { createHash } from "node:crypto";
import { holdsProductsOrThrow } from "@/lib/community-access";
import { redisPipeline } from "@/lib/redis";
import { UnknownReplyError, countOf, repliesFor } from "@/lib/redis-reply";
import { LockBusyError, releaseLock, takeLock, type Held } from "@/lib/redis-lock";
import { normaliseEmail } from "@/lib/auth";
import { emailKey, storeKey } from "@/lib/learn";
import { ensureListId, storeRef, type Store } from "@/lib/store";
import { storeForIdExactly } from "@/lib/store-exact";
import { giveRole, putMember, removeMember, takeRole } from "@/lib/discord";
import { KICK_TRIES, rolesDiff, rolesFor } from "@/lib/discord-rules";
import { erasedWithinCommand } from "@/lib/suppression";
import {
  type Member,
  accountOf,
  checkSoon,
  dropDue,
  dueMembers,
  forgetMember,
  keepCheckedMember,
  keepJoinedMember,
  productRoles,
  productRolesOrThrow,
  readMember,
  readMemberRow,
  readServer,
  readServerOrThrow,
} from "@/lib/discord-store";

const cacheKey = (store: Store, email: string, productId: string) => `nl:dc:ok:${storeKey(store)}:${emailKey(email)}:${productId}`;

/**
 * How long one Discord account's lock lasts: past the 300 seconds that a request here may run at the most, so it never
 * runs out on somebody still at work, whatever Discord takes to answer.
 */
export const MEMBER_LOCK_SECONDS = 360;
/**
 * The lock's key. It names nobody: a digest of the store and the account, since a lock whose letting go failed is there
 * until it runs out, after the person's deletion said that it was done (review of #6010).
 */
export const memberLockKey = (room: string, userId: string): string =>
  `nl:dc:mlock:${createHash("sha256").update(`nimbus-discord-member:${room}:${userId}`).digest("hex").slice(0, 32)}`;
/**
 * When a join or a deletion asks for the lock again, in milliseconds: few times, each one command. A check asks once,
 * as the line brings that person back.
 */
export const MEMBER_LOCK_WAITS = [1_500, 3_000];

/**
 * Runs `work` with these Discord accounts of the store held, each one once: a join, a check and a deletion of the same
 * account read its row, call Discord for its roles and write the row, and one at a time none of them gives or takes a
 * role that another's row does not say (review of #6010, GPT-6.1 Terra). Throws LockBusyError when one stays held.
 */
async function withMembers<T>(room: string, userIds: string[], waits: number[], work: () => Promise<T>): Promise<T> {
  // Always in the same order, so two joins that change accounts never wait for each other.
  const [first, ...rest] = [...new Set(userIds)].sort();
  const held = await heldAfter(memberLockKey(room, first), waits);
  try {
    return rest.length ? await withMembers(room, rest, waits, work) : await work();
  } finally {
    await releaseLock(held);
  }
}

/** The lock at `key`, asked for now and once after each of `waits`. */
async function heldAfter(key: string, waits: number[]): Promise<Held> {
  for (const wait of waits) {
    try {
      return await takeLock(key, MEMBER_LOCK_SECONDS, 0);
    } catch (error) {
      if (!(error instanceof LockBusyError)) throw error;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
  return takeLock(key, MEMBER_LOCK_SECONDS, 0);
}

/** Which of these products the address holds now. Throws when Stripe cannot be asked. */
export async function heldProducts(store: Store, email: string, ids: string[]): Promise<string[]> {
  const held: string[] = [];
  for (const id of ids) {
    if (await holdsProductsOrThrow(store, [id], email, cacheKey(store, email, id), "1")) held.push(id);
  }
  return held;
}

export type Joined =
  | { ok: true; serverId: string; added: boolean; roles: number }
  | { ok: false; reason: "off" | "none" | "failed" };

/** Puts a buyer who agreed on Discord's page in the creator's server, with the roles of what they hold. */
export async function joinServer(input: { store: Store; email: string; accessToken: string; user: { id: string; name: string }; now?: number }): Promise<Joined> {
  const { store, email, user } = input;
  const room = storeKey(store);
  const server = await readServer(room);
  if (!server || !store.sid) return { ok: false, reason: "off" };
  const byProduct = await productRoles(room);
  let held: string[];
  try {
    held = await heldProducts(store, email, [...byProduct.keys()]);
  } catch (error) {
    console.error("checking what a buyer holds for Discord failed", error);
    return { ok: false, reason: "failed" };
  }
  const wanted = rolesFor(held, byProduct);
  if (!wanted.length) return { ok: false, reason: "none" };
  try {
    const before = await accountOf(room, email);
    return await withMembers(room, before ? [user.id, before] : [user.id], MEMBER_LOCK_WAITS, () => placeMember({ ...input, sid: store.sid!, room, server, held, wanted, before }));
  } catch (error) {
    if (!(error instanceof UnknownReplyError || error instanceof LockBusyError)) throw error;
    console.error("reading a buyer's Discord accounts failed", error);
    return { ok: false, reason: "failed" };
  }
}

/** How far back a deletion of the person is looked for: longer than a join and a deletion may take one after the other, 300 seconds each at the most. */
const DELETED_WITHIN_SECONDS = 15 * 60;

/**
 * Whether the person was deleted from the store while they joined, or so shortly before that the deletion may still
 * run. It notes them first and looks for their Discord account later: asked here once the account is written, either
 * this finds the note or the deletion finds the account. Not read: `unread`.
 */
async function deletedMeanwhile(store: Store, email: string, unread: boolean): Promise<boolean> {
  // A store read before it had a list may have one now, made by its first deletion: read again, never taken as "nobody".
  const listId = store.listId ?? (await ensureListId(storeRef(store)).catch(() => null))?.listId;
  if (!listId) return unread;
  const replies = await redisPipeline([erasedWithinCommand(listId, email, DELETED_WITHIN_SECONDS)]).catch(() => null);
  const noted = repliesFor(replies, 1)?.[0];
  return noted === 1 || (noted !== 0 && unread);
}

/**
 * Keeps an account of a join, whose store and server were read before Discord was waited on. A store deleted meanwhile
 * is not written to: a role that Discord gave stays there, as every role does when a store goes or disconnects. A Disconnect that was over before the write had nobody to forget: with the server gone, or another
 * in its place, the account goes too, with the link from its address (#4669). Not read: it stays, and its next check
 * looks at the server again. Answers "kept", or why the join did not end well.
 * `before` is the account that the address led to once the locks were held. When it is this one, a deletion finds it and
 * waits (withMembers): whether the person was deleted not read, they stay. Otherwise nothing else would find them, so not
 * read is taken as deleted, and the buyer is asked to try again.
 */
async function keepJoined(store: Store, room: string, serverId: string, userId: string, member: Member, before: string | null, at?: number): Promise<"kept" | "off" | "failed"> {
  // One whose answer did not come may have been written: a deletion over by then is looked for all the same.
  let unsaid: unknown;
  const written = await keepJoinedMember(room, store, userId, member, at).catch((error: unknown) => {
    unsaid = error ?? new Error("a Discord join's record");
    return null;
  });
  if (written === false) return "off";
  if (await deletedMeanwhile(store, member.e, before !== userId)) {
    // Forgotten first: if that fails and the row is still there, nothing is taken that a check of it would give back.
    // An answer that did not come may be of a row already deleted: looked for, and its roles are then nobody else's to take.
    // Asked again until it answers, twice at the most, since the row can go and the link from their address stay: their deletion is over, so nothing would forget them before their access ends, or they join or are deleted again.
    let row: Member | null | undefined;
    let why: unknown;
    let answered = false;
    // A record whose answer did not come may not have been written: another buyer's found there stays, with its roles.
    let theirs: Member | null = null;
    const forget = async (): Promise<null> => {
      const there = written === null ? await readMember(room, userId) : null;
      theirs = isOf(there, member.e) ? null : there;
      if (!theirs) await forgetMember(room, store.sid, userId, member.e);
      answered = true;
      return null;
    };
    for (let tries = 0; tries < 2 && !answered; tries += 1) {
      row = await forget().catch((error: unknown) => {
        why = error;
        // Once read as gone, it stays known.
        return readMember(room, userId).catch(() => (row === null ? null : undefined));
      });
    }
    if (row === null && !answered) console.error(`The Discord record of a buyer deleted while they joined, or not known not to be, is gone, but the link from their address may be left (store ${store.sid})`, why);
    if (row === undefined) console.error(`Up to ${member.r.length} Discord role(s) of a buyer deleted while they joined, or not known not to be, may have no record left: neither the deletion nor the read after it answered (store ${store.sid})`, why);
    if (row) console.error(`The Discord record of a buyer deleted while they joined, or not known not to be, could not be taken away: it stays, with their address and ${row.r.length} role(s), until their access ends, or they join or are deleted again; a role given just now may not be in it (store ${store.sid})`, why);
    if (row !== null) return "failed";
    // The deletion that this looks for may already have said what was left, so a role that stays is said here, with nobody named.
    const kept = (theirs as Member | null)?.r ?? [];
    const taken = member.r.filter((role) => !kept.includes(role));
    let left = Math.max(0, taken.length - ERASE_ROLE_CALLS);
    for (const role of taken.slice(0, ERASE_ROLE_CALLS)) {
      if ((await takeRole(serverId, userId, role, "Marktmorgen: deleted at their request").catch(() => "failed" as const)) === "failed") left += 1;
    }
    if (left) console.error(`${left} Discord role(s) given while their buyer was being deleted, or while that could not be read, could not be taken back (store ${store.sid})`);
    return "failed";
  }
  if (written === null) throw unsaid;
  const server = await readServerOrThrow(room).catch(() => undefined);
  if (server === undefined || server?.id === serverId) return "kept";
  await forgetMember(room, store.sid, userId, member.e);
  return server ? "failed" : "off";
}

/** Whether a member's row is this address's: the last buyer to join with a Discord account has its row. */
const isOf = (member: Member | null, email: string): boolean => normaliseEmail(member?.e ?? "") === normaliseEmail(email);

/** joinServer's changes, made with the buyer's account, and the one they joined with before, held (withMembers). */
async function placeMember(input: {
  store: Store; email: string; accessToken: string; user: { id: string; name: string }; now?: number;
  sid: string; room: string; server: NonNullable<Awaited<ReturnType<typeof readServer>>>; held: string[]; wanted: string[]; before: string | null;
}): Promise<Joined> {
  const { store, email, accessToken, user, sid, room, server, held, wanted } = input;
  let { before } = input;
  const reason = `Marktmorgen: bought from ${store.name}`.slice(0, 200);

  // One Discord account per address: one brought in before gives its roles up. Every account is read before anything
  // is changed, and an unknown read is not "none" (CX-123 rule 24): the join fails, so a guess never leaves the earlier
  // account its roles while this one is given them too.
  let old: Member | null = null;
  let mine: Member | null;
  try {
    const linked = await accountOf(room, email);
    // Another account came in for this address since it was read, and is not held here. This one is, when the same buyer
    // came in with it twice at once.
    if (linked !== before && linked !== user.id) return { ok: false, reason: "failed" };
    before = linked;
    if (before && before !== user.id) old = await readMember(room, before);
    // Another buyer joined with that earlier account since: its row and roles are theirs, and only this address's link
    // to it goes.
    const othersNow = old !== null && !isOf(old, email);
    if (othersNow) old = null;
    mine = await readMember(room, user.id);
    if (before && before !== user.id) {
      // A take that failed (a 429, a 5xx, no answer) leaves the earlier account its role: it is not forgotten and the
      // join fails, so the earlier account stays in the register and the periodic check, and a later try takes it back.
      const kept: string[] = [];
      for (const role of old?.r ?? []) {
        if ((await takeRole(server.id, before, role, "Marktmorgen: the buyer joined with another Discord account")) === "failed") kept.push(role);
      }
      if (kept.length) {
        // Its record then lists only the roles Discord still gives it: one taken is not held any more, so the next
        // check (rolesDiff(member.r, wanted)) gives it back while the buyer still holds it, and the failed one stays
        // on the record to be taken later (#4087 review).
        const left = old ? await keepJoined(store, room, server.id, before, { ...old, r: kept }, before, input.now) : "failed";
        return { ok: false, reason: left === "off" ? "off" : "failed" };
      }
      await forgetMember(room, sid, before, email, othersNow);
    }
  } catch (error) {
    if (!(error instanceof UnknownReplyError)) throw error;
    console.error("reading a buyer's Discord accounts failed", error);
    return { ok: false, reason: "failed" };
  }

  const placed = await putMember(server.id, user.id, accessToken, wanted, reason);
  if (placed === "failed") return { ok: false, reason: "failed" };
  // Already in the server: the roles are given one by one, and those given for what is no longer held taken back.
  const given = placed === "added" ? wanted : [...(mine?.r ?? [])];
  if (placed === "there") {
    const diff = rolesDiff(mine?.r ?? [], wanted);
    for (const role of wanted) {
      if ((await giveRole(server.id, user.id, role, reason)) === "ok" && !given.includes(role)) given.push(role);
    }
    for (const role of diff.take) {
      if ((await takeRole(server.id, user.id, role, "Marktmorgen: no longer held")) !== "failed") given.splice(given.indexOf(role), 1);
    }
  }
  const at = Math.floor((input.now ?? Date.now()) / 1000);
  // A role no longer held whose take failed stays in `r`, as checkMember keeps it, so the next check takes it back.
  const left = await keepJoined(store, room, server.id, user.id, { e: email, n: user.name, p: held, r: given, at: mine?.at || at, checked: at }, before, input.now);
  if (left !== "kept") return { ok: false, reason: left };
  // Somebody else's account until now: their address no longer leads to it. Left there, their deletion drops it.
  if (mine && !isOf(mine, email)) await forgetMember(room, sid, user.id, mine.e, true).catch((error) => console.error("a Discord account's earlier address was not forgotten", error));
  return { ok: true, serverId: server.id, added: placed === "added", roles: wanted.length };
}

export type Checked = "kept" | "changed" | "ended" | "gone" | "later";

/** Checks one person again, and gives or takes back roles to match what they hold now. */
export async function checkMember(sid: string, userId: string, now = Date.now()): Promise<Checked> {
  // A store read that fails is unknown, never "gone" (CX-123 rule 24): "gone" takes the person off the line
  // (dropDue), so "gone" on an error would drop them for good and a later cancellation or refund would never take
  // their paid roles back. The error goes up to sweepDiscord, which puts them back in line for the next run (and the
  // lease in dueMembers brings them back if even that cannot reach Redis). The store
  // is read exactly (lib/store-exact.ts): only a confirmed absent id key is "gone"; a reply of another shape, or a key
  // leading to a record that cannot be read, throws like a failed request.
  const store = await storeForIdExactly(sid);
  if (store === "unknown") throw new UnknownReplyError(`the store ${sid} for the Discord check`);
  if (store === "none") {
    // Off the line, which only leases the people it hands out (dueMembers): nothing is left to check.
    await dropDue(sid, userId);
    return "gone";
  }
  const room = storeKey(store);
  try {
    return await withMembers(room, [userId], [], () => checkHeld(store, room, sid, userId, now));
  } catch (error) {
    // Being joined, deleted or checked at this moment: the lease of the line (dueMembers) brings them back.
    if (error instanceof LockBusyError) return "later";
    throw error;
  }
}

/** checkMember with the person's account held (withMembers). */
async function checkHeld(store: Store, room: string, sid: string, userId: string, now: number): Promise<Checked> {
  // Read exactly: an unknown server, member or roles read throws (sweepDiscord keeps the person in line), never read
  // as "gone" (dropped from the checks, roles never taken back) or "no product gives a role" (a paying buyer's roles taken).
  // The row is read with its text: every write below is made only over it (keepCheckedMember, #4660).
  const [server, row] = await Promise.all([readServerOrThrow(room), readMemberRow(room, userId)]);
  const member = row?.member ?? null;
  if (!server && member) {
    // Written after the whole Disconnect (joinServer): forgotten with the link from their address, not only off the line.
    await forgetMember(room, sid, userId, member.e);
    return "gone";
  }
  if (!server || !row || !member) {
    await dropDue(sid, userId);
    // A rejoin between the member read and dropDue wrote a fresh entry that dropDue just took off (Claude 1 cloud's
    // LOW on #4239): read the member again and put them back in line if they are there now, so a later refund is
    // still checked. Only with a server: without one, nobody is checked, and putting them back would loop for ever.
    if (server && (await readMember(room, userId))) await checkSoon(sid, userId);
    return "gone";
  }
  const byProduct = await productRolesOrThrow(room);
  let held: string[];
  try {
    held = await heldProducts(store, member.e, [...byProduct.keys()]);
  } catch (error) {
    // Stripe could not be asked: nothing is taken on a guess.
    console.error("checking a Discord member's purchases failed", error);
    // Changed since it was read (an erasure, a disconnect or a rejoin): nothing is written over it.
    if (!(await keepCheckedMember(room, sid, userId, row.raw, member, now))) return "gone";
    return "later";
  }
  const wanted = rolesFor(held, byProduct);
  const at = Math.floor(now / 1000);

  if (!wanted.length) {
    const reason = "Marktmorgen: access ended";
    let left = false;
    let failed = false;
    for (const role of member.r) {
      const done = await takeRole(server.id, userId, role, reason);
      if (done === "gone") left = true;
      if (done === "failed") failed = true;
    }
    if (failed) {
      if (!(await keepCheckedMember(room, sid, userId, row.raw, member, now))) return "gone";
      return "later";
    }
    if (server.kick && !left) {
      // Discord refused or did not answer: kept, its roles already gone, so the next check tries the removal again
      // instead of forgetting somebody who is still in the server.
      // At most KICK_TRIES more checks, then forgotten as before, so a lasting refusal never keeps a check going.
      const out = await removeMember(server.id, userId, reason);
      const tried = (member.k ?? 0) + 1;
      if (out === "failed" && tried <= KICK_TRIES) {
        if (!(await keepCheckedMember(room, sid, userId, row.raw, { ...member, p: held, r: [], checked: at, k: tried }, now))) return "gone";
        return "later";
      }
    }
    await forgetMember(room, sid, userId, member.e);
    return "ended";
  }

  const diff = rolesDiff(member.r, wanted);
  const given = [...member.r];
  let left = false;
  for (const role of diff.add) {
    const done = await giveRole(server.id, userId, role, `Marktmorgen: bought from ${store.name}`.slice(0, 200));
    if (done === "ok") given.push(role);
    if (done === "gone") left = true;
  }
  for (const role of diff.take) {
    const done = await takeRole(server.id, userId, role, "Marktmorgen: no longer held");
    if (done !== "failed") given.splice(given.indexOf(role), 1);
    if (done === "gone") left = true;
  }
  // They left the server: forgotten, and the button brings them back with what they hold.
  if (left && !diff.add.some((role) => given.includes(role))) {
    await forgetMember(room, sid, userId, member.e);
    return "gone";
  }
  if (!(await keepCheckedMember(room, sid, userId, row.raw, { ...member, p: held, r: given, checked: at }, now))) {
    // The store disconnected the server while this check gave them a role (forgetServer does not wait for a check; a
    // join and an erasure do, withMembers). Whoever deleted the row, or wrote it over, knew the roles it named, not this
    // one, and no later check would take it back, so it is taken back here unless the row there now names it (review of
    // #6010).
    const added = diff.add.filter((role) => given.includes(role));
    if (added.length) {
      try {
        const there = await readMember(room, userId);
        for (const role of added.filter((one) => !there?.r.includes(one))) {
          if ((await takeRole(server.id, userId, role, "Marktmorgen: access ended")) === "failed") console.error(`a Discord role given while its member was deleted or joined again could not be taken back (store ${sid})`);
        }
      } catch (error) {
        // Never thrown on: the check is over, with nobody left to check again.
        console.error(`a Discord role given while its member was deleted or joined again was not checked (store ${sid})`, error);
      }
    }
    return "gone";
  }
  return diff.add.length || diff.take.length ? "changed" : "kept";
}

/** Everyone due, checked until the deadline; those not reached stay first in line. */
export async function sweepDiscord(deadline: number, now = Date.now()): Promise<Record<Checked, number>> {
  const counts: Record<Checked, number> = { kept: 0, changed: 0, ended: 0, gone: 0, later: 0 };
  const due = await dueMembers(now);
  for (let i = 0; i < due.length; i += 1) {
    const { sid, userId } = due[i];
    if (Date.now() > deadline) {
      for (const rest of due.slice(i)) await checkSoon(rest.sid, rest.userId, true);
      break;
    }
    try {
      counts[await checkMember(sid, userId, now)] += 1;
    } catch (error) {
      console.error("checking a Discord member failed", error);
      await checkSoon(sid, userId, true);
      counts.later += 1;
    }
  }
  return counts;
}

/** The most roles deleting one person takes back in Discord, each one call. */
export const ERASE_ROLE_CALLS = 10;

/**
 * Deletes one person from the store's Discord access (lib/person-erasure.ts):
 * the roles they were given are taken back in the creator's server, then
 * their Discord id and the address that brought it are forgotten. Answers
 * whether every role came back; a role Discord would not take back is left
 * for the creator to remove, and the confirmation says so.
 */
export async function forgetDiscordPerson(store: Store, email: string, productIds: string[]): Promise<{ records: number; rolesLeft: boolean }> {
  const room = storeKey(store);
  // Never "no Discord access" on an unknown read (sweep A2 finding 4, CX-123 rule 24): an error or a reply of another
  // shape from the link, the member or the server throws, so the erasure says this part did not finish
  // (lib/person-erasure.ts) and keeps what it would have deleted for the next try. Only the exact null is "none kept".
  const userId = await accountOf(room, email);
  let records = 0;
  let rolesLeft = false;
  // Held while it is done, so a check or a join that is under way ends first, and what it gave is taken back here. One
  // that stays held throws, and this part is said not finished. A first join has no link yet, so it is not waited for:
  // it looks for this deletion once it has written, and forgets the person itself (deletedMeanwhile).
  if (userId) await withMembers(room, [userId], MEMBER_LOCK_WAITS, async () => {
    const link = await accountOf(room, email);
    if (link !== null && link !== userId) throw new LockBusyError("the person joined with another Discord account meanwhile");
    const [server, member] = await Promise.all([readServerOrThrow(room), readMember(room, userId)]);
    // Forgotten while this waited (a check found their access over, a Disconnect or another deletion): nothing of theirs
    // is left in it, and a row there now is somebody else's who joined with that account since.
    if (link === null && !isOf(member, email)) return;
    // The same with their own link still there: only the link is theirs, never that buyer's row or roles.
    const others = member !== null && !isOf(member, email);
    if (member && server && !others) {
      for (const role of member.r.slice(0, ERASE_ROLE_CALLS)) {
        const done = await takeRole(server.id, userId, role, "Marktmorgen: deleted at their request").catch(() => "failed" as const);
        if (done === "failed") rolesLeft = true;
      }
      if (member.r.length > ERASE_ROLE_CALLS) rolesLeft = true;
    }
    await forgetMember(room, store.sid, userId, email, others);
    records += 1;
  });
  if (productIds.length) {
    const keys = productIds.map((id) => cacheKey(store, email, id));
    const gone = countOf(repliesFor(await redisPipeline([["DEL", ...keys]]), 1)?.[0]);
    // Never 0 removed on a reply of another shape (CX-123 rule 24): thrown, so the erasure says this part did not finish (lib/person-erasure.ts).
    // DEL removes at most one per distinct key, so a larger count is unknown too (Codex Z on #2932, same pattern as forgetMember).
    if (gone === null || gone > new Set(keys).size) throw new UnknownReplyError("the deletion of a person's Discord access checks");
    records += gone;
  }
  return { records, rolesLeft };
}
