/**
 * A contact's row is written only over what was read (consent audit of 9 November 2026, ALTO 1; the race
 * proofs are the auditor's, aud-consent-proof-unsub-race, extended here to every writer it named).
 *
 * upsertContact, noteProduct (lib/contacts.ts) and stopCounting (lib/mail-clicks.ts) read a contact, decide,
 * then wrote the row with a plain HSET. An unsubscribe through the link, a spam complaint or a deletion that
 * landed between the read and the write was undone: the person came back as agreeing and was selected by the
 * next send, and a deleted person came back with the token whose record was deleted (a dead unsubscribe link).
 * Now each writes only while the row (and, for upsertContact, the address's deleted mark) is still as read; a
 * change in between is read again and decided again, and a deletion that lands in between wins.
 *
 * And the deleted mark itself (lib/suppression.ts, nl:erased) is read where the links are handed out
 * (tokensFor, so sendTo): a row that exists for an address the store deleted is never written to, and a mark
 * that cannot be read stops the send for a retry, never "nobody deleted".
 */
import { CONTACT_FENCED_WRITE_IF, CONTACT_WRITE_IF, forgetContactPerson, leadsKey, noteProduct, orderRoom, readUnsubToken, stopWriting, tokensFor, unsubscribe, upsertContact } from "@/lib/contacts";
import { stopCounting } from "@/lib/mail-clicks";
import { sendTo } from "@/lib/mail";
import { suppressCommand, suppressedKey, suppressionPrint } from "@/lib/suppression";
import { UnknownReplyError } from "@/lib/redis-reply";
import { claimHandle, ensureListId, setMailSettings, setSubscription, storeForEmail } from "@/lib/store";
import { joinedCommands, joinedKeys } from "@/lib/joined-stores";
import { forgetLibraryPerson } from "@/lib/buyer-library";
import { dataUsed } from "@/lib/store-data";
import { store as redis } from "./redis-stub";
import { ROOM } from "./data-room";
import { paidPeriod } from "./billing-period-fixture";
import { installSesMailFixture } from "./ses-mail-fixture";
import { done, is, part } from "./check";

type Commands = (string | number)[][];
const handle = "race-shop";
const real = redis.pipeline.bind(redis);
// The order's store with its room's fields (noteProduct and orderRoom take a DataStore since #2576: a contact counted
// in the contacts' slot stays counted there when an order writes it).
const OWNER = { ...ROOM, statsId: "race_stats", handle };

async function setup(list: string, email: string, clicks = false): Promise<string> {
  await upsertContact(list, email, { agreed: true, explicit: true, source: "free", clicks }, ROOM);
  const token = (await tokensFor(list, [email], handle)).get(email);
  if (!token) throw Error("setup: token");
  return token;
}

/** Runs `between` once, right after the first read that `first` matches, with the real Redis; everything else as it is. */
function raceAt(first: (commands: Commands) => boolean, between: () => Promise<unknown>): { ran: () => boolean } {
  let fired = false;
  redis.pipeline = async (commands: Commands) => {
    if (!fired && first(commands)) {
      fired = true;
      const before = await real(commands);
      const hook = redis.pipeline;
      redis.pipeline = real;
      await between();
      redis.pipeline = hook;
      return before;
    }
    return real(commands);
  };
  return { ran: () => fired };
}
const rowRead = (list: string, length: number) => (c: Commands) => c.length === length && c[0][0] === "HGET" && c[0][1] === leadsKey(list);
const erase = async (list: string, email: string) => {
  await real([suppressCommand(list, email)]);
  await forgetContactPerson(list, email);
};
const row = (list: string, email: string) => redis.run(["HGET", leadsKey(list), email]);

/** A caller that pays each round past the first of a sign-up from the store's room (lib/store-join.ts, lib/waitlist.ts). */
const paid = async () => true;

async function main() {
  redis.clear();

  part("noteProduct (a purchase without the box)");
  {
    const list = "race_note_unsub", email = "buyer@example.com";
    const token = await setup(list, email);
    const race = raceAt(rowRead(list, 1), () => unsubscribe(token));
    const mailable = await noteProduct(list, email, "prod_1", "Guide", OWNER);
    redis.pipeline = real;
    is("control: the race ran", race.ran(), true);
    const after = (await readUnsubToken(token))?.contact;
    is("an unsubscribe made between its read and its write stays, and the purchase is still noted", [after?.unsub, after?.ids], [true, ["prod_1"]]);
    is("it answers from the row it wrote over: not mailable, so no sequence starts", mailable, false);
    is("the next send does not select the person who left", (await tokensFor(list, [email], handle)).has(email), false);
  }
  {
    const list = "race_note_complaint", email = "spam@example.com";
    const token = await setup(list, email);
    const race = raceAt(rowRead(list, 1), () => stopWriting(list, email, "complained"));
    await noteProduct(list, email, "prod_3", "Course", OWNER);
    redis.pipeline = real;
    is("control: the race ran", race.ran(), true);
    const after = (await readUnsubToken(token))?.contact;
    is("a spam complaint recorded between its read and its write stays", [after?.unsub, after?.gone], [true, "complained"]);
  }
  {
    const list = "race_note_erase", email = "erased@example.com";
    await setup(list, email);
    const race = raceAt(rowRead(list, 1), () => erase(list, email));
    const mailable = await noteProduct(list, email, "prod_5", "Course", OWNER);
    redis.pipeline = real;
    is("control: the race ran", race.ran(), true);
    is("a person deleted between its read and its write is not put back on the list", [row(list, email), mailable], [null, false]);
    is("and the next send does not select them", (await tokensFor(list, [email], handle)).has(email), false);
  }

  part("upsertContact without a new yes (a free download, the box empty)");
  for (const [what, room] of [["the store's room", ROOM], ["an order's room", orderRoom(OWNER)]] as const) {
    const list = `race_upsert_unsub_${what.length}`, email = "reader@example.com";
    const token = await setup(list, email);
    const race = raceAt(rowRead(list, 3), () => unsubscribe(token));
    const result = await upsertContact(list, email, { agreed: false, explicit: false, source: "free", productId: "prod_2", title: "Free" }, room, paid);
    redis.pipeline = real;
    is(`${what}: control: the race ran`, race.ran(), true);
    const after = (await readUnsubToken(token))?.contact;
    is(`${what}: an unsubscribe made between its read and its write stays, and the download is still noted`, [after?.unsub, after?.ids, result.gotProduct], [true, ["prod_2"], true]);
  }
  for (const [what, room] of [["the store's room", ROOM], ["an order's room", orderRoom(OWNER)]] as const) {
    const list = `race_upsert_complaint_${what.length}`, email = "spam@example.com";
    const token = await setup(list, email);
    const race = raceAt(rowRead(list, 3), () => stopWriting(list, email, "complained"));
    await upsertContact(list, email, { agreed: false, explicit: false, source: "buyer", productId: "prod_6", title: "Pack" }, room, paid);
    redis.pipeline = real;
    is(`${what}: control: the race ran`, race.ran(), true);
    const after = (await readUnsubToken(token))?.contact;
    is(`${what}: a spam complaint recorded in between stays`, [after?.unsub, after?.gone], [true, "complained"]);
  }

  part("upsertContact with an old yes (a thank-you page reloaded) against an unsubscribe in between");
  for (const [what, room] of [["the store's room", ROOM], ["an order's room", orderRoom(OWNER)]] as const) {
    const list = `race_upsert_reload_${what.length}`, email = "reload@example.com";
    const token = await setup(list, email);
    const at = new Date(Date.now() - 60_000).toISOString();
    const race = raceAt(rowRead(list, 3), () => unsubscribe(token));
    await upsertContact(list, email, { agreed: true, explicit: true, source: "buyer", at, productId: "prod_7", title: "Book" }, room, paid);
    redis.pipeline = real;
    is(`${what}: control: the race ran`, race.ran(), true);
    is(`${what}: a yes given before the unsubscribe does not undo it`, (await readUnsubToken(token))?.contact.unsub, true);
  }

  part("upsertContact against a deletion in between");
  for (const [what, room] of [["the store's room", ROOM], ["an order's room", orderRoom(OWNER)]] as const) {
    const list = `race_upsert_erase_${what.length}`, email = "gone@example.com";
    await setup(list, email);
    const race = raceAt(rowRead(list, 3), () => erase(list, email));
    const result = await upsertContact(list, email, { agreed: false, explicit: false, source: "free", productId: "prod_8", title: "Free" }, room, paid);
    redis.pipeline = real;
    is(`${what}: control: the race ran`, race.ran(), true);
    is(`${what}: the deleted person is not written back, and nothing says they joined`, [row(list, email), result.joined], [null, false]);
  }
  for (const [what, room] of [["the store's room", ROOM], ["an order's room", orderRoom(OWNER)]] as const) {
    const list = `race_upsert_erase_new_${what.length}`, email = "new.gone@example.com";
    // Not on the list yet: a deletion that lands between the read and the write leaves its mark, and the row is not made.
    const race = raceAt(rowRead(list, 3), () => real([suppressCommand(list, email)]));
    const result = await upsertContact(list, email, { agreed: true, explicit: true, source: "free", at: new Date(Date.now() - 60_000).toISOString() }, room, paid);
    redis.pipeline = real;
    is(`${what}: control: the race ran`, race.ran(), true);
    is(`${what}: a sign-up read before a deletion is not written after it, nor the deletion lifted`, [row(list, email), result.joined, redis.run(["HLEN", suppressedKey(list)])], [null, false, 1]);
  }

  part("stopCounting (the `l` link) against an unsubscribe or a deletion in between");
  {
    const list = "race_clicks_unsub", email = "counted@example.com";
    const token = await setup(list, email, true);
    is("control: they allowed their link use to be seen", Boolean((await readUnsubToken(token))?.contact.clicks), true);
    const race = raceAt(rowRead(list, 1), () => unsubscribe(token));
    await stopCounting(token);
    redis.pipeline = real;
    is("control: the race ran", race.ran(), true);
    const after = (await readUnsubToken(token))?.contact;
    is("the unsubscribe stays, and the permission is gone", [after?.unsub, after?.clicks], [true, undefined]);
    is("the next send does not select them", (await tokensFor(list, [email], handle)).has(email), false);
  }
  {
    const list = "race_clicks_erase", email = "counted.gone@example.com";
    const token = await setup(list, email, true);
    const race = raceAt(rowRead(list, 1), () => erase(list, email));
    await stopCounting(token);
    redis.pipeline = real;
    is("control: the race ran", race.ran(), true);
    is("a person deleted in between is not written back", row(list, email), null);
  }
  {
    const list = "race_clicks_healthy", email = "healthy@example.com";
    const token = await setup(list, email, true);
    is("healthy control: without a race the permission is taken back", [await stopCounting(token), (await readUnsubToken(token))?.contact.clicks, (await readUnsubToken(token))?.contact.unsub], [true, undefined, false]);
  }

  part("Healthy controls without a race");
  {
    const list = "race_healthy", email = "ok@example.com";
    const token = await setup(list, email);
    await unsubscribe(token);
    await noteProduct(list, email, "prod_4", "Pack", OWNER);
    const c = (await readUnsubToken(token))?.contact;
    is("a purchase after an unsubscribe is noted and the unsubscribe stays", [c?.unsub, c?.ids], [true, ["prod_4"]]);
    const fresh = await upsertContact(list, "fresh@example.com", { agreed: true, explicit: true, source: "free", productId: "prod_9", title: "Guide" }, orderRoom(OWNER));
    is("a new sign-up through an order still joins", [fresh.joined, fresh.gotProduct], [true, true]);
    const again = await upsertContact(list, "fresh@example.com", { agreed: true, explicit: true, source: "free", productId: "prod_10", title: "Course" }, ROOM);
    is("and a second one notes the product without joining twice", [again.joined, again.gotProduct, JSON.parse(String(row(list, "fresh@example.com"))).ids], [false, true, ["prod_9", "prod_10"]]);
  }

  part("unsubscribe against a deletion or a purchase in between");
  {
    const list = "race_unsub_erase", email = "leaving.gone@example.com";
    const token = await setup(list, email);
    const race = raceAt(rowRead(list, 1), () => erase(list, email));
    const answer = await unsubscribe(token);
    redis.pipeline = real;
    is("control: the race ran", race.ran(), true);
    is("a person deleted between the press's read and its write is not written back; the press is done by the deletion", [row(list, email), answer?.email], [null, email]);
    is("and the mark that keeps them off stays", redis.run(["HLEN", suppressedKey(list)]), 1);
  }
  {
    const list = "race_unsub_note", email = "leaving.buyer@example.com";
    const token = await setup(list, email);
    const race = raceAt(rowRead(list, 1), () => noteProduct(list, email, "prod_11", "Guide", OWNER));
    await unsubscribe(token);
    redis.pipeline = real;
    is("control: the race ran", race.ran(), true);
    const after = (await readUnsubToken(token))?.contact;
    is("a purchase noted in between is kept, and the press still takes them off", [after?.unsub, after?.ids], [true, ["prod_11"]]);
  }

  part("A yes from before a deletion never undoes it (a thank-you page of an older order reloaded)");
  for (const [what, room] of [["the store's room", ROOM], ["an order's room", orderRoom(OWNER)]] as const) {
    const list = `old_yes_${what.length}`, email = "old.yes@example.com";
    await setup(list, email);
    const ordered = new Date(Date.now() - 60_000).toISOString();
    await erase(list, email);
    const result = await upsertContact(list, email, { agreed: true, explicit: true, source: "buyer", at: ordered, productId: "prod_12", title: "Book" }, room, paid);
    is(`${what}: an older order's yes writes nothing back and lifts nothing`, [row(list, email), result.joined, redis.run(["HLEN", suppressedKey(list)])], [null, false, 1]);
    const bought = await upsertContact(list, email, { agreed: false, explicit: false, source: "buyer", at: ordered, productId: "prod_12", title: "Book" }, room, paid);
    is(`${what}: nor does an older purchase without the box`, [row(list, email), bought.gotProduct], [null, false]);
  }
  for (const [what, room] of [["the store's room", ROOM], ["an order's room", orderRoom(OWNER)]] as const) {
    const list = `new_yes_${what.length}`, email = "new.yes@example.com";
    await setup(list, email);
    await forgetContactPerson(list, email);
    // Deleted ten seconds ago; their own yes, given now.
    await real([suppressCommand(list, email, Math.floor(Date.now() / 1000) - 10)]);
    const result = await upsertContact(list, email, { agreed: true, explicit: true, source: "free" }, room, paid);
    is(`${what}: their own yes given after the deletion puts them back and lifts it`, [result.joined, JSON.parse(String(row(list, email))).agreed, redis.run(["HLEN", suppressedKey(list)])], [true, true, 0]);
  }
  {
    const list = "later_purchase", email = "later.buyer@example.com";
    await real([suppressCommand(list, email, Math.floor(Date.now() / 1000) - 10)]);
    const result = await upsertContact(list, email, { agreed: false, explicit: false, source: "buyer", productId: "prod_13", title: "Pack" }, orderRoom(OWNER));
    is("a purchase made after the deletion, without the box, is still noted, as one who may not be written to", [result.gotProduct, JSON.parse(String(row(list, email))).agreed, redis.run(["HLEN", suppressedKey(list)])], [true, false, 1]);
  }
  const second = Math.floor(Date.now() / 1000) - 5;
  for (const [what, mark, at] of [
    ["a mark that is not a count of seconds", "soon", undefined],
    ["a yes timed in the deletion's own second", String(second), new Date(second * 1000 + 500).toISOString()],
  ] as const) {
    const list = `unknown_mark_${what.length}`, email = "unknown.mark@example.com";
    await redis.pipeline([["HSET", suppressedKey(list), suppressionPrint(list, email), mark]]);
    const result = await upsertContact(list, email, { agreed: true, explicit: true, source: "free", at }, ROOM);
    is(`${what}: not known to be older, so nothing is written and nothing lifted`, [row(list, email), result.joined, redis.run(["HLEN", suppressedKey(list)])], [null, false, 1]);
  }

  part("Pre-review of f1d8ec7b0e: a time that cannot be read, the erasure's end, the stores-joined index, the counts");
  {
    // P4: recordLead hands on claim.at as "" when a free request's record is malformed (lib/free.ts).
    const list = "pre_p4", email = "blank.time@example.com";
    await setup(list, email);
    await forgetContactPerson(list, email);
    await real([suppressCommand(list, email, Math.floor(Date.now() / 1000) - 5)]);
    const result = await upsertContact(list, email, { agreed: true, explicit: true, source: "free", at: "" }, orderRoom(OWNER));
    is("P4: a yes whose time is \"\" is not after the deletion: nothing written, nothing lifted", [row(list, email), result.joined, redis.run(["HLEN", suppressedKey(list)])], [null, false, 1]);
  }
  {
    // P7: the same blank time against an unsubscribe a minute old.
    const list = "pre_p7", email = "blank.left@example.com";
    await setup(list, email);
    await stopWriting(list, email, "complained");
    const left = JSON.parse(String(row(list, email)));
    redis.run(["HSET", leadsKey(list), email, JSON.stringify({ ...left, unsubAt: new Date(Date.now() - 60_000).toISOString() })]);
    await upsertContact(list, email, { agreed: true, explicit: true, source: "free", at: "" }, ROOM);
    const after = JSON.parse(String(row(list, email)));
    is("P7: a yes whose time is \"\" is not after the unsubscribe: still off, still for the complaint", [after.unsub, after.gone], [true, "complained"]);
  }
  {
    // P5: the erasure writes its mark first and deletes the row last (lib/person-erasure.ts); a join confirmed in
    // between (lib/store-join.ts, at: now) is after the first mark and lifts it. The row's deletion keeps the mark.
    const list = "pre_p5", email = "join.racer@example.com";
    await setup(list, email);
    await real([suppressCommand(list, email, Math.floor(Date.now() / 1000) - 2)]);
    await upsertContact(list, email, { agreed: true, explicit: true, source: "free", at: new Date().toISOString() }, ROOM);
    await forgetContactPerson(list, email);
    is("P5: when the erasure ends, its mark is there and the row is gone", [redis.run(["HLEN", suppressedKey(list)]), row(list, email)], [1, null]);
    is("P5: and the next send does not select them", (await tokensFor(list, [email], handle)).has(email), false);
  }
  {
    // P6: the stores an address joined (lib/joined-stores.ts) are how "delete me from every store" finds this one.
    // A store id of the shape the index keeps (32 hex characters, lib/joined-stores.ts): ROOM's own is not one, so
    // with it nothing is ever indexed and the check could not tell a fix from the defect.
    const list = "pre_p6", email = "joiner@example.com", sid = "0123456789abcdef0123456789abcdef";
    let wrote = false;
    redis.pipeline = async (commands: Commands) => {
      if (commands.some((c) => c[0] === "EVAL" && String(c[1]).startsWith("-- marktmorgen:contact-write-if:v3"))) {
        wrote = true;
        return real(commands);
      }
      if (wrote && commands.some((c) => c[0] === "SADD" && String(c[1]).startsWith("nl:lib:joined:"))) throw new Error("synthetic network failure");
      return real(commands);
    };
    await upsertContact(list, email, { agreed: true, explicit: true, source: "free", sid, at: new Date().toISOString() }, ROOM).catch(() => null);
    redis.pipeline = real;
    const listed = joinedKeys(email).some((k) => redis.run(["SISMEMBER", k, sid]) === 1);
    is("P6: control: the row was written", row(list, email) !== null, true);
    is("P6: a row written is always findable by \"delete me from every store\"", listed, true);
  }
  // P8 (#5911): Redis undoes nothing when it refuses a script's later call, and the row read back was taken for the whole
  // write. So the store joined and the end of its set come before the row, in both scripts, and the counts after it.
  for (const [n, what, fence] of [[8, "a sign-up"], [9, "a sign-up behind a link", { key: "nl:test:p8-fence", seconds: 3600 }]] as const) {
    const list = `pre_p${n}`, email = `joiner.${n}@example.com`, sid = `${n}123456789abcdef0123456789abcdef`;
    const said = { agreed: true, explicit: true, source: "free", sid, at: new Date().toISOString(), ...(fence ? { fence } : {}) } as const;
    if (fence) redis.run(["SET", fence.key, "1", "EX", fence.seconds]);
    redis.run(["SET", `nl:store:leads:${list}:agreed`, "bad"]);
    const result = await upsertContact(list, email, said, ROOM);
    const listed = () => joinedKeys(email).some((k) => redis.run(["TYPE", k]) === "set" && redis.run(["SISMEMBER", k, sid]) === 1);
    is(`${what} whose count is refused is kept`, [result.joined, row(list, email) !== null], [true, true]);
    is(`${what} whose count is refused: "delete me from every store" finds it`, listed(), true);
    const other = `other.${n}@example.com`;
    for (const k of joinedKeys(other)) redis.run(["SET", k, "not a set"]);
    const taken = async () => (await dataUsed(ROOM))?.used ?? null;
    const room = await taken();
    const again = async (address: string) => upsertContact(list, address, said, ROOM).then(() => "written", (error: unknown) => (error instanceof UnknownReplyError ? "unknown" : String(error)));
    is(`${what} that cannot be put among the stores joined is not written, nor said to be`, [await again(other), await again(other), row(list, other)], ["unknown", "unknown", null]);
    is(`${what} refused twice takes nothing of the store's room`, [typeof room, await taken()], ["number", room]);
    // Each write refused in turn, as a Redis user who may not run it would find: no row is ever written that no set names.
    // A store that this put there is taken out again; one that may not be is never put there.
    const run = redis.run.bind(redis);
    for (const [no, there] of ([["EXPIREAT"], ["HSET"], ["SREM"], ["EXPIREAT", "SREM"], ["HSET", "SREM"]] as string[][]).flatMap((names) => [[names, false], [names, true]] as const)) {
      const late = `late.${n}.${no.join(".").toLowerCase()}.${there}@example.com`, [, set, end] = joinedCommands(sid, late)[1].map(String);
      if (there) for (const command of [["SADD", set, sid], ["EXPIREAT", set, end]]) redis.run(command);
      const used = await taken();
      redis.run = ((command: (string | number)[]) => {
        if (no.includes(String(command[0])) && [set, leadsKey(list)].includes(String(command[1]))) throw new Error("NOPERM no permissions to access one of the keys used as arguments");
        return run(command);
      }) as typeof redis.run;
      const answer = await again(late);
      redis.run = run;
      is(`${what} whose ${no.join(" and ")} is refused is not written, nor said to be, and takes no room (the store ${there ? "" : "not "}joined before)`,
        [answer, row(list, late), redis.run(["SISMEMBER", set, sid]), redis.run(["PEXPIRETIME", set]), await taken()], ["unknown", null, there ? 1 : 0, there ? Number(end) * 1000 : -2, used]);
      const then = await again(late);
      is(`${what} written once they may: its set names the store until its day (${no.join(" and ")}, ${there ? "" : "not "}joined before)`,
        [then, row(list, late) !== null, redis.run(["SISMEMBER", set, sid]), redis.run(["PEXPIRETIME", set])], ["written", true, 1, Number(end) * 1000]);
    }
    // #5966 (review of #6021, 1): the answer lost, a row that held just that before says nothing of the stores joined.
    const same = `same.${n}@example.com`, still = Date.now(), Real = Date, theSet = joinedCommands(sid, same)[1].map(String)[1];
    globalThis.Date = class extends Real {
      constructor(...given: [] | [string | number]) {
        super(...((given.length ? given : [still]) as [number]));
      }
      static now() {
        return still;
      }
    } as DateConstructor;
    const losing = async (address: string, refuse: string) => {
      redis.run = ((command: (string | number)[]) => {
        if (command[0] === refuse && command[1] === theSet) throw new Error("NOPERM no permissions to access one of the keys used as arguments");
        return run(command);
      }) as typeof redis.run;
      redis.pipeline = async (commands: Commands) => {
        const replies = await real(commands);
        if (commands.some((c) => c[0] === "EVAL" && /^-- marktmorgen:contact-(fenced-)?write-if:/.test(String(c[1])))) throw new Error("synthetic network failure");
        return replies;
      };
      const answer = await again(address);
      redis.pipeline = real;
      redis.run = run;
      return answer;
    };
    const first = [await losing(same, "none"), redis.run(["SISMEMBER", theSet, sid])], held = row(list, same);
    redis.run(["SREM", theSet, sid]);
    const second = [await losing(same, "SREM"), redis.run(["SISMEMBER", theSet, sid]), row(list, same) === held];
    const third = [await again(same), redis.run(["SISMEMBER", theSet, sid]), row(list, same) === held];
    // Somebody deleted an hour before, their row still there (a deletion that stopped part way): the mark tells.
    const marked = () => redis.run(["HEXISTS", suppressedKey(list), suppressionPrint(list, same)]);
    const deleted = () => redis.run(suppressCommand(list, same, Math.floor(still / 1000) - 3_600));
    deleted();
    const fourth = [marked(), await losing(same, "none"), marked(), redis.run(["SISMEMBER", theSet, sid]), row(list, same) === held];
    deleted();
    redis.run(["SREM", theSet, sid]);
    const fifth = [await losing(same, "SREM"), marked(), redis.run(["SISMEMBER", theSet, sid]), row(list, same) === held];
    globalThis.Date = Real;
    is(`${what} that lifts a deleted mark is known by the mark, gone, its row the same`, fourth, [1, "written", 0, 1, true]);
    is(`${what} that lifts a deleted mark, still there when the answer is lost, is unknown`, fifth, ["unknown", 1, 0, true]);
    is(`(control) ${what} whose answer is lost is known by its row, new`, first, ["written", 1]);
    is(`${what} whose row does not change is unknown when the answer is lost: its store may be in no set`, second, ["unknown", 0, true]);
    is(`(control) ${what} answered again, its row the same, is written, and its set names the store`, third, ["written", 1, true]);
    const dayless = `dayless.${n}@example.com`, [, set, end] = joinedCommands(sid, dayless)[1].map(String), theirs = "f".repeat(32);
    redis.run(["SADD", set, theirs]);
    redis.run = ((command: (string | number)[]) => {
      if (command[0] === "HSET" && String(command[1]) === leadsKey(list)) throw new Error("NOPERM no permissions to access one of the keys used as arguments");
      return run(command);
    }) as typeof redis.run;
    const refused = await again(dayless);
    redis.run = run;
    is(`${what} whose row is refused leaves the stores of a set that had no day as they were, and gives it its day`,
      [refused, row(list, dayless), redis.run(["SMEMBERS", set]), redis.run(["PEXPIRETIME", set])], ["unknown", null, [theirs], Number(end) * 1000]);
  }
  {
    const list = "pre_p10", email = "leaver@example.com";
    const token = await setup(list, email);
    redis.run(["SET", `nl:store:leads:${list}:unsub`, "bad"]);
    // Said to be unknown, as before (its write is never read back), so the page asks them to try again: they are off already.
    const said = await unsubscribe(token).then(() => "written", (error: unknown) => (error instanceof UnknownReplyError ? "unknown" : String(error)));
    is("an unsubscribe whose count is refused is kept", [said, JSON.parse(String(row(list, email))).unsub], ["unknown", true]);
    const stays = "stays@example.com", link = await setup(list, stays), run = redis.run.bind(redis);
    redis.run = ((command: (string | number)[]) => {
      if (command[0] === "HSET" && command[1] === leadsKey(list)) throw new Error("NOPERM no permissions to access one of the keys used as arguments");
      return run(command);
    }) as typeof redis.run;
    const answer = await unsubscribe(link).then(() => "written", (error: unknown) => (error instanceof UnknownReplyError ? "unknown" : String(error)));
    redis.run = run;
    is("an unsubscribe whose row is refused is never said to be done", [answer, JSON.parse(String(row(list, stays))).unsub], ["unknown", false]);
  }
  {
    // The stand-in does not run the Lua: the order is read in the text of each script.
    const order = (script: string) => ["SREM", "SADD", "EXPIREAT", "HSET", "INCR", "DECR"].map((name) => script.search(new RegExp(`redis\\.p?call\\("${name}"`)));
    for (const [name, script] of [["CONTACT_WRITE_IF", CONTACT_WRITE_IF], ["CONTACT_FENCED_WRITE_IF", CONTACT_FENCED_WRITE_IF]] as const) {
      const at = order(script);
      is(`${name} asks whether the store may be taken out, then puts it there and the end of its set, before the row, and the counts after it`, [at.every((i) => i > 0), at.every((i, n) => n === 0 || i > at[n - 1])], [true, true]);
    }
  }
  {
    // The counts go with the row, in the same step: a round trip lost after it never leaves them behind.
    const list = "pre_counts", email = "counted.once@example.com";
    const lone = (key: string) => (c: Commands) => c.length === 1 && (c[0][0] === "INCR" || c[0][0] === "DECR") && c[0][1] === key;
    redis.pipeline = async (commands: Commands) => {
      if (lone(`nl:store:leads:${list}:agreed`)(commands) || lone(`nl:store:leads:${list}:unsub`)(commands)) throw new Error("synthetic network failure");
      return real(commands);
    };
    await upsertContact(list, email, { agreed: true, explicit: true, source: "free" }, ROOM).catch(() => null);
    redis.pipeline = real;
    const token = (await tokensFor(list, [email], handle)).get(email) ?? "";
    redis.pipeline = async (commands: Commands) => {
      if (lone(`nl:store:leads:${list}:unsub`)(commands)) throw new Error("synthetic network failure");
      return real(commands);
    };
    await unsubscribe(token).catch(() => null);
    redis.pipeline = real;
    is("a sign-up and its unsubscribe are each counted with their row", [JSON.parse(String(row(list, email))).unsub, redis.run(["GET", `nl:store:leads:${list}:agreed`]), redis.run(["GET", `nl:store:leads:${list}:unsub`])], [true, "1", "1"]);
  }

  part("The stores an address joined, with the row (review of #3448, MEDIUM 1)");
  {
    // A deletion that lands between a sign-up's read and its write wins: the row is not written, and neither is the
    // index of the stores the address joined (lib/joined-stores.ts), which is kept personal data for 13 quarters and
    // would list this store for the erased person. A store id of the shape the index keeps (32 hex characters).
    const sid = "fedcba9876543210fedcba9876543210";
    for (const [what, room] of [["the store's room", ROOM], ["an order's room", orderRoom(OWNER)]] as const) {
      const list = `review_joined_${what.length}`, email = `joiner.${what.length}@example.com`;
      const race = raceAt(rowRead(list, 3), async () => {
        await erase(list, email);
        await forgetLibraryPerson(sid, email);
      });
      const result = await upsertContact(list, email, { agreed: true, explicit: true, source: "free", sid }, room, paid);
      redis.pipeline = real;
      const listed = joinedKeys(email).some((k) => redis.run(["SISMEMBER", k, sid]) === 1);
      is(`${what}: control: the race ran`, race.ran(), true);
      is(`${what}: a person deleted between the read and the write has no row and is not joined`, [row(list, email), result.joined], [null, false]);
      is(`${what}: and no index of the stores they joined is left behind`, listed, false);
    }
    const list = "review_joined_ok", email = "kept.joiner@example.com";
    await upsertContact(list, email, { agreed: true, explicit: true, source: "free", sid }, ROOM);
    is("control: without a race, a sign-up is indexed with its row", [row(list, email) !== null, joinedKeys(email).some((k) => redis.run(["SISMEMBER", k, sid]) === 1)], [true, true]);
  }

  part("The deleted mark where links are handed out (tokensFor, sendTo)");
  {
    const list = "race_tokens_erased", email = "marked@example.com", other = "kept@example.com";
    await setup(list, email);
    await setup(list, other);
    // A row that exists for an address the store deleted: whatever left it there, it is never written to.
    await real([suppressCommand(list, email)]);
    const tokens = await tokensFor(list, [email, other], handle);
    is("an address marked as deleted gets no link; the other one does", [tokens.has(email), tokens.has(other)], [false, true]);
    let trapped = false;
    redis.pipeline = async (commands: Commands) => {
      if (commands.length === 1 && commands[0][0] === "HMGET" && commands[0][1] === suppressedKey(list)) {
        trapped = true;
        return [[null]];
      }
      return real(commands);
    };
    const unknown = await tokensFor(list, [email, other], handle).then(() => "answered", (error: unknown) => (error instanceof UnknownReplyError ? "unknown" : String(error)));
    redis.pipeline = real;
    is("a deleted-mark read in another shape is unknown, never \"nobody deleted\"", [trapped, unknown], [true, "unknown"]);
  }
  {
    redis.clear();
    const ownerEmail = "race.owner@example.com";
    await claimHandle(ownerEmail, "race-letters", "Race Letters", "");
    await ensureListId(ownerEmail);
    await setSubscription(ownerEmail, { customerId: "cus_RaceLetters01", subscriptionId: "sub_RaceLetters01", active: true, tier: "pro", period: paidPeriod() });
    await setMailSettings(ownerEmail, { fromName: "Race Letters", address: "4 Paper Lane, Boston, MA 02108" });
    const store = (await storeForEmail(ownerEmail))!;
    const listId = store.listId!;
    for (const email of ["deleted@example.com", "stays@example.com"]) await upsertContact(listId, email, { agreed: true, explicit: true, source: "free" }, ROOM);
    await real([suppressCommand(listId, "deleted@example.com")]);
    process.env.RESEND_API_KEY = "re_test_contacts_write_race_only";
    const mail = installSesMailFixture();
    mail.configure();
    await mail.setReady(true, { max24: 50_000, rate: 100 });
    const outcome = await sendTo(store, ["deleted@example.com", "stays@example.com"], "News", "Fresh stock.", "race-send");
    is("sendTo writes only to the address that was not deleted", [mail.ses.flatMap((m) => m.to), outcome.stopped], [["stays@example.com"], null]);
    redis.pipeline = async (commands: Commands) =>
      commands.length === 1 && commands[0][0] === "HMGET" && commands[0][1] === suppressedKey(listId) ? [[null, null, null]] : real(commands);
    const unsure = await sendTo(store, ["deleted@example.com", "stays@example.com"], "News", "Fresh stock.", "race-send-2");
    redis.pipeline = real;
    is("a deleted-mark read in another shape stops the send for a retry, and nothing more goes", [unsure.stopped, unsure.done, mail.ses.length], ["retry", [], 1]);
    mail.restore();
  }
  done();
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
