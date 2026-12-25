/**
 * Board #5285, row #3406: Claude 1's MEDIUM 1 and LOW of 6760353197. A community announcement held for a store
 * switched off after notices (`store.suspended`), or for a plan without email, was looked at again on every run of
 * /api/cron/mail (every 5 minutes): the lock, the record, the store, the community's settings and a write of the
 * record, for as long as the hold lasted, with no ceiling (about 8,640 looks a month for each). It now waits an hour
 * between looks (ANNOUNCEMENT_RETRY_SECONDS, as broadcasts' LIST_RETRY_SECONDS): until then a run reads only the lock
 * and the record, never the store, and writes nothing. Once the hour is past and the store is back on, it goes out by
 * itself, as before. Synthetic data only (tests/community-mail-read-world.ts).
 */
import * as communityMail from "@/lib/community-mail";
import { advanceAnnouncement, advanceAnnouncements, type AnnouncementJob } from "@/lib/community-mail";
import type { Store } from "@/lib/store";
import { commandsSeen, db, members, reset, sent, store } from "./community-mail-read-world";
import { done, is, part } from "./check";

const id = "e".repeat(24);
const job: AnnouncementJob = {
  id, community: store.community!.id, handle: store.handle, post: "f".repeat(12),
  subject: "Synthetic announcement", body: "Synthetic body", total: 2, done: 0, sent: 0, status: "sending", note: "", failures: 0,
};
const seed = () => {
  reset();
  db.run(["SET", `nl:cm:mail:${id}`, JSON.stringify(job)]);
  db.run(["RPUSH", `nl:cm:mail:${id}:to`, ...members.map((m) => m.k)]);
  db.run(["SADD", "nl:cm:mailq", id]);
};
/** Read off the module, so the test runs (and fails) on a main that does not have it yet. */
const RETRY: unknown = (communityMail as Record<string, unknown>).ANNOUNCEMENT_RETRY_SECONDS;
const realNow = Date.now;
let shift = 0;
Date.now = () => realNow() + shift;

async function main(): Promise<void> {
  is("the wait between looks is an hour, as a broadcast's", RETRY, 3_600);
  for (const [label, held] of [
    ["Switched off after notices", { ...store, suspended: "2026-11-09T12:00:00.000Z" } as Store],
    ["A plan without email", { ...store, mail: undefined } as unknown as Store],
  ] as const) {
    part(label);
    seed();
    shift = 0;
    let loads = 0;
    const load = (value: Store) => async () => {
      loads += 1;
      return value;
    };
    const first = await advanceAnnouncement(id, load(held), Date.now() + 10_000);
    is("control: it waits, nothing sent", [first?.status, sent.length], ["waiting", 0]);
    commandsSeen.length = 0;
    loads = 0;
    const again = await advanceAnnouncement(id, load(held), Date.now() + 10_000);
    is("a run five minutes later does not read the store", loads, 0);
    is("and writes nothing: no SET of the record", commandsSeen.some((c) => c[0] === "SET" && c[1] === `nl:cm:mail:${id}`), false);
    is("it still waits, in line", [again?.status, db.run(["SISMEMBER", "nl:cm:mailq", id])], ["waiting", 1]);
    shift = 30 * 60_000;
    loads = 0;
    await advanceAnnouncement(id, load(store), Date.now() + 10_000);
    is("half an hour on, back on or not, it is not looked at yet", [loads, sent.length], [0, 0]);
    shift = 3_600_000 + 1_000;
    const resumed = await advanceAnnouncement(id, load(store), Date.now() + 10_000);
    is("an hour on, back on: it goes out by itself, to both members, once", [resumed?.status, resumed?.sent, sent.length, db.run(["SISMEMBER", "nl:cm:mailq", id])], ["sent", 2, 1, 0]);
  }

  // Claude 4 AC (2aab): a held send still has an end. Kept ANNOUNCEMENT_HELD_DAYS (60, as a product update held on a
  // switched-off store), then it ends, out of line, saying so: never looked at once an hour for good.
  const HELD_DAYS: unknown = (communityMail as Record<string, unknown>).ANNOUNCEMENT_HELD_DAYS;
  is("a held send is kept 60 days, as a held product update", HELD_DAYS, 60);
  for (const [label, held, why] of [
    ["Switched off after notices, for good", { ...store, suspended: "2026-11-09T12:00:00.000Z" } as Store, /switched off/],
    ["A plan without email, for good", { ...store, mail: undefined } as unknown as Store, /email/],
  ] as const) {
    part(label);
    seed();
    shift = 0;
    await advanceAnnouncement(id, async () => held, Date.now() + 10_000);
    shift = 59 * 86_400_000;
    const day59 = await advanceAnnouncement(id, async () => held, Date.now() + 10_000);
    is("on day 59 it still waits, in line", [day59?.status, db.run(["SISMEMBER", "nl:cm:mailq", id])], ["waiting", 1]);
    shift = 60 * 86_400_000 + 3_600_000;
    const ended = await advanceAnnouncement(id, async () => held, Date.now() + 10_000);
    is("past 60 days it ends, out of line, nothing sent", [ended?.status, db.run(["SISMEMBER", "nl:cm:mailq", id]), sent.length], ["failed", 0, 0]);
    is("saying why and that it waited 60 days", [why.test(ended?.note ?? ""), /60 days/.test(ended?.note ?? "")], [true, true]);
  }

  // The coordinator's cost line (ibqho c2c2): how many sends a community can have held at once has a ceiling, and the
  // commands of each run and each hourly look are held to the constants the company exposure line counts.
  const MOST: unknown = (communityMail as Record<string, unknown>).ANNOUNCEMENTS_HELD_MOST;
  const RUN: unknown = (communityMail as Record<string, unknown>).ANNOUNCEMENT_HELD_RUN_COMMANDS;
  const LOOK_OWN: unknown = (communityMail as Record<string, unknown>).ANNOUNCEMENT_HELD_LOOK_OWN_COMMANDS;
  is("at most 3 sends of a community are held at once", MOST, 3);
  part("A fourth send held for the same community ends at once, saying why");
  {
    reset();
    shift = 0;
    const off = { ...store, suspended: "2026-11-09T12:00:00.000Z" } as Store;
    const ids = ["1", "2", "3", "4"].map((d) => d.repeat(24));
    for (const one of ids) {
      db.run(["SET", `nl:cm:mail:${one}`, JSON.stringify({ ...job, id: one })]);
      db.run(["RPUSH", `nl:cm:mail:${one}:to`, ...members.map((m) => m.k)]);
      db.run(["SADD", "nl:cm:mailq", one]);
    }
    const answers = [];
    for (const one of ids) answers.push(await advanceAnnouncement(one, async () => off, Date.now() + 10_000));
    is("the first three wait", answers.slice(0, 3).map((a) => a?.status), ["waiting", "waiting", "waiting"]);
    is("the fourth ends, out of line, nothing sent", [answers[3]?.status, db.run(["SISMEMBER", "nl:cm:mailq", ids[3]]), sent.length], ["failed", 0, 0]);
    is("saying that only 3 wait at a time", /3 announcements/.test(answers[3]?.note ?? ""), true);
    // Upstash bills what a script calls too: the lock's release is an EVAL with a GET and a DEL in it.
    const billed = () => commandsSeen.reduce((sum, c) => sum + (c[0] === "EVAL" ? 3 : 1), 0);
    commandsSeen.length = 0;
    await advanceAnnouncement(ids[0], async () => off, Date.now() + 10_000);
    is(`a run while held is billed ANNOUNCEMENT_HELD_RUN_COMMANDS (${String(RUN)}) commands`, [billed(), commandsSeen.map((c) => c[0])], [RUN, ["SET", "GET", "EVAL"]]);
    shift = 3_600_000 + 1_000;
    commandsSeen.length = 0;
    await advanceAnnouncement(ids[0], async () => off, Date.now() + 10_000);
    is(`an hourly look is billed ANNOUNCEMENT_HELD_LOOK_OWN_COMMANDS (${String(LOOK_OWN)}) of its own, besides the store's and the settings' reads`, [billed(), commandsSeen.map((c) => c[0])], [LOOK_OWN, ["SET", "GET", "SET", "EXPIRE", "EVAL"]]);
    shift = 0;
    // Back on, the first goes out, and a new send can be held again in its place.
    shift = 2 * 3_600_000;
    const resumed = await advanceAnnouncement(ids[1], async () => store, Date.now() + 10_000);
    is("back on, a held send goes out", resumed?.status, "sent");
  }

  part("Errors with good looks between them are not in a row, and end nothing");
  {
    reset();
    shift = 0;
    const off = { ...store, suspended: "2026-11-09T12:00:00.000Z" } as Store;
    db.run(["SET", `nl:cm:mail:${id}`, JSON.stringify(job)]);
    db.run(["RPUSH", `nl:cm:mail:${id}:to`, ...members.map((m) => m.k)]);
    db.run(["SADD", "nl:cm:mailq", id]);
    const quiet = console.error;
    console.error = () => {};
    const seen: unknown[] = [];
    for (let time = 0; time < 7; time += 1) {
      const held = await advanceAnnouncement(id, async () => off, Date.now() + 10_000);
      shift += 25 * 3_600_000;
      await advanceAnnouncements(async () => { throw new Error("synthetic: the store did not answer"); }, Date.now() + 10_000);
      const kept = JSON.parse(String(db.run(["GET", `nl:cm:mail:${id}`]))) as { failures: number; status: string };
      seen.push([held?.status, kept.failures, kept.status === "failed"]);
      shift += 25 * 3_600_000;
    }
    console.error = quiet;
    is("seven errors, days apart, a good look before each", seen, Array.from({ length: 7 }, () => ["waiting", 1, false]));
    shift += 3_600_000;
    is("back on, it goes out", (await advanceAnnouncement(id, async () => store, Date.now() + 10_000))?.status, "sent");
  }

  // Claude 7 xAF's MEDIUM on #5341: the place among the held sends is taken in one atomic step, so sends held at the
  // same moment never pass the ceiling together.
  part("Five sends held at the same moment: three wait, two end");
  {
    reset();
    shift = 0;
    const off = { ...store, suspended: "2026-11-09T12:00:00.000Z" } as Store;
    const ids = ["5", "6", "7", "8", "9"].map((d) => d.repeat(24));
    for (const one of ids) {
      db.run(["SET", `nl:cm:mail:${one}`, JSON.stringify({ ...job, id: one })]);
      db.run(["RPUSH", `nl:cm:mail:${one}:to`, ...members.map((m) => m.k)]);
      db.run(["SADD", "nl:cm:mailq", one]);
    }
    const all = await Promise.all(ids.map((one) => advanceAnnouncement(one, async () => off, Date.now() + 10_000)));
    is("exactly three wait, the others end", [all.filter((a) => a?.status === "waiting").length, all.filter((a) => a?.status === "failed").length], [3, 2]);
  }

  // Claude 7 xAF's LEVE on #5341: a held set that does not read still starts the send's 60 days.
  // Claude 2 upbeat's LEVE on #5341 @2ce39a47c7: a send whose place could not be taken must never wait outside the
  // ceiling, look after look. The set's read only lets go of places of sends that ended; the place is taken by the
  // atomic script whether that read answers or not, and a send whose place is not known to be taken ends at once.
  const offStore = { ...store, suspended: "2026-11-09T12:00:00.000Z" } as Store;
  const seedSends = (ids: string[]) => {
    reset();
    for (const one of ids) {
      db.run(["SET", `nl:cm:mail:${one}`, JSON.stringify({ ...job, id: one })]);
      db.run(["RPUSH", `nl:cm:mail:${one}:to`, ...members.map((m) => m.k)]);
      db.run(["SADD", "nl:cm:mailq", one]);
    }
  };
  const realPipeline = db.pipeline.bind(db);
  const bend = (when: (commands: (string | number)[][]) => boolean) => {
    db.pipeline = (async (commands: (string | number)[][]) => (when(commands) ? [7] : realPipeline(commands))) as typeof db.pipeline;
  };
  const heldSet = `nl:cm:mailq:held:${job.community}`;

  part("A held set that never reads: the place is still taken atomically, and the ceiling of 3 holds");
  {
    shift = 0;
    const ids = ["a", "b", "c", "d", "e", "f", "0"].map((d) => d.repeat(24));
    seedSends(ids);
    bend((commands) => commands.length === 1 && commands[0][0] === "SMEMBERS" && String(commands[0][1]).startsWith("nl:cm:mailq:held:"));
    const all: (AnnouncementJob | null)[] = [];
    for (const one of ids) all.push(await advanceAnnouncement(one, async () => offStore, Date.now() + 10_000));
    db.pipeline = realPipeline;
    is("three wait with a place, the others end: never more than 3 held", [all.filter((a) => a?.status === "waiting").length, all.filter((a) => a?.status === "failed").length, Number(db.run(["SCARD", heldSet]))], [3, 4, 3]);
    is("each one waiting holds its place, its 60 days started", all.filter((a) => a?.status === "waiting").every((a) => a?.heldPlaced === true && typeof a?.heldSince === "number"), true);
  }

  part("The place's own answer does not read: the send ends at once, never held outside the ceiling");
  {
    shift = 0;
    seedSends([id]);
    bend((commands) => commands.length === 1 && commands[0][0] === "EVAL" && String(commands[0][1]).startsWith("-- marktmorgen:announcement-hold:v1"));
    const ended = await advanceAnnouncement(id, async () => offStore, Date.now() + 10_000);
    db.pipeline = realPipeline;
    is("it ends, out of line, nothing sent", [ended?.status, db.run(["SISMEMBER", "nl:cm:mailq", id]), sent.length], ["failed", 0, 0]);
    is("saying it could not be held", /could not be held/.test(ended?.note ?? ""), true);
  }
  part("Every place is given back: by a send that goes out, by one that waited its 60 days, by one that ended or is gone");
  {
    const ids = ["a", "b", "c", "d", "e"].map((d) => d.repeat(24));
    const places = () => (db.run(["SMEMBERS", heldSet]) as string[]).slice().sort();
    const look = (one: string, value: Store) => advanceAnnouncement(one, async () => value, Date.now() + 10_000);
    shift = 0;
    seedSends(ids);
    for (const one of ids.slice(0, 3)) await look(one, offStore);
    is("set-up: three hold the three places", places(), ids.slice(0, 3));
    shift = 3_600_000 + 1_000;
    const out = await look(ids[0], store);
    is("one goes out, its place given back", [out?.status, places()], ["sent", ids.slice(1, 3)]);
    is("and nothing of its wait is left on it", [out?.retryAt, out?.heldSince, out?.heldPlaced], [undefined, undefined, undefined]);
    // Looked at in between, as its hourly looks do: a record nobody writes for a month lapses.
    shift = 59 * 86_400_000;
    db.run(["SET", `nl:cm:mail:${ids[1]}`, JSON.stringify({ ...job, id: ids[1], status: "waiting", heldSince: Date.now() - shift, heldPlaced: true })]);
    shift = 60 * 86_400_000 + 3_600_000;
    is("another waited its 60 days, its place given back", [(await look(ids[1], offStore))?.status, places()], ["failed", [ids[2]]]);

    // Places left behind by sends that ended another way (a place whose own give-back did not run).
    shift = 0;
    seedSends(ids);
    for (const one of ids.slice(0, 3)) await look(one, offStore);
    db.run(["SET", `nl:cm:mail:${ids[0]}`, JSON.stringify({ ...job, id: ids[0], status: "sent" })]);
    is("a new send takes the place of one that was sent", [(await look(ids[3], offStore))?.status, places()], ["waiting", ids.slice(1, 4)]);
    db.run(["DEL", `nl:cm:mail:${ids[1]}`]);
    is("and the place of one whose record is gone", [(await look(ids[4], offStore))?.status, places()], ["waiting", ids.slice(2, 5)]);
  }

  part("Its list of who it goes to lives as long as it waits, and a send whose list is gone ends, saying so");
  {
    shift = 0;
    seedSends([id]);
    const list = `nl:cm:mail:${id}:to`;
    db.run(["EXPIRE", list, 100]);
    await advanceAnnouncement(id, async () => offStore, Date.now() + 10_000);
    is("a look renews the list with the record", Number(db.run(["TTL", list])) > 59 * 86_400, true);
    db.run(["DEL", list]);
    shift = 3_600_000 + 1_000;
    const ended = await advanceAnnouncement(id, async () => store, Date.now() + 10_000);
    is("back on without its list, it ends, out of line, nothing sent", [ended?.status, db.run(["SISMEMBER", "nl:cm:mailq", id]), sent.length], ["failed", 0, 0]);
    is("saying that the list is not kept", /not kept anymore/.test(ended?.note ?? ""), true);
    shift = 0;
    seedSends([id]);
    bend((commands) => ["LRANGE", "EXISTS"].includes(String(commands[0][0])));
    const unread = await advanceAnnouncement(id, async () => store, Date.now() + 10_000);
    db.pipeline = realPipeline;
    is("a list that does not read keeps it waiting", unread?.status, "waiting");
  }
  part("A run cut short as a place is given back: held again, the send asks for its place");
  {
    const ids = ["a", "b", "c", "d"].map((d) => d.repeat(24));
    shift = 0;
    seedSends(ids);
    for (const one of ids.slice(0, 3)) await advanceAnnouncement(one, async () => offStore, Date.now() + 10_000);
    shift = 3_600_000 + 1_000;
    db.pipeline = (async (commands: (string | number)[][]) => {
      const reply = await realPipeline(commands);
      if (commands[0][0] === "SREM" && commands[0][1] === heldSet) throw new Error("synthetic: cut short");
      return reply;
    }) as typeof db.pipeline;
    await advanceAnnouncement(ids[0], async () => store, Date.now() + 10_000).catch(() => null);
    db.pipeline = realPipeline;
    is("set-up: another takes the place given back", (await advanceAnnouncement(ids[3], async () => offStore, Date.now() + 10_000))?.status, "waiting");
    shift = 2 * 3_600_000 + 2_000;
    is("the first is held again without a place, so it ends", (await advanceAnnouncement(ids[0], async () => offStore, Date.now() + 10_000))?.status, "failed");
  }
  Date.now = realNow;
  done();
}

void main();
