/**
 * A student finishes a course, or opens one, while the creator deletes them from the store. The mark of it was written
 * after the deletion had taken their marks, and stayed for 400 days (#4467).
 *
 * The real deletion, with the in-memory Redis. Synthetic; nothing leaves the test.
 */
import { noteIfFinished, noteIfOpened } from "@/lib/course-finish";
import { normaliseEmail } from "@/lib/auth";
import { emailKey, markLesson } from "@/lib/learn";
import { erasePerson } from "@/lib/person-erasure";
import { createStore, ownerKey, storeForEmail, storeForId, storeRef } from "@/lib/store";
import { done, is, part } from "./check";
import { ROOM } from "./data-room";
import { OWNER, makeWorld, seedPerson } from "./erasure-world";
import { store as redis } from "./redis-stub";

globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  return new Response(JSON.stringify(url.hostname === "api.resend.com" ? { id: "email_1" } : { object: "list", data: [], has_more: false }));
}) as typeof fetch;

type Command = (string | number)[];

async function main(): Promise<void> {
  process.env.STRIPE_SECRET_KEY = "sk_test_finish_gone_stand_in";
  process.env.RESEND_API_KEY = "re_test_finish_gone_stand_in";
  const tess = normaliseEmail("tess@example.com");
  const real = redis.pipeline;

  for (const [what, kind, note] of [["finished", "fin", noteIfFinished], ["opened", "open", noteIfOpened]] as const) {
    let world!: Awaited<ReturnType<typeof makeWorld>>;
    /** A store of its own for each case, with the student about to finish. */
    const begin = async () => {
      redis.clear();
      world = await makeWorld();
      await seedPerson(world, tess, null);
      await learn(tess);
    };
    const mark = (email: string) => `nl:course:${world.courseId}:${kind}:${emailKey(email)}`;
    const kept = (email: string) => redis.run(["GET", mark(email)]);
    const learn = async (email: string) => {
      for (const id of world.lessons) await markLesson(world.courseId, email, id, true, ROOM);
      redis.run(["DEL", mark(email)]);
    };
    const go = (email: string, store?: typeof world.store) => note(store ?? world.store, world.courseProduct, world.courseId, email);
    /** `work` runs once, before or after the commands `when` names are answered. */
    const beside = async (when: (c: Command) => boolean, side: "before" | "after", work: () => Promise<unknown>, run: () => Promise<boolean>) => {
      let waiting = true;
      redis.pipeline = (async (commands: Command[]) => {
        if (!waiting || !commands.some(when)) return real.call(redis, commands);
        waiting = false;
        if (side === "before") await work();
        const replies = await real.call(redis, commands);
        if (side === "after") await work();
        return replies;
      }) as typeof redis.pipeline;
      const said = await run();
      redis.pipeline = real;
      is("what was to happen meanwhile did", waiting, false);
      return said;
    };
    const taking = (c: Command) => c[0] === "SET" && c[1] === mark(tess);
    const erase = async () => is("the deletion is done", (await erasePerson(world.store, tess, { kind: "person" })).ok, true);

    for (const side of ["before", "after"] as const) {
      part(`A course ${what}, its student deleted just ${side} the mark is written`);
      await begin();
      is("nothing is said to have started", await beside(taking, side, erase, () => go(tess)), false);
      is("and no mark is left", kept(tess), null);
    }

    part(`A course ${what}, whether its student was deleted not known`);
    const una = normaliseEmail("una@example.com");
    await learn(una);
    const answer = redis.pipeline;
    redis.pipeline = (async (commands: Command[]) => {
      if (commands.some((c) => c[0] === "HEXISTS" && String(c[1]).startsWith("nl:erased:"))) throw new Error("synthetic");
      return answer.call(redis, commands);
    }) as typeof redis.pipeline;
    is("nothing started, and no mark is left", [await go(una), kept(una)], [false, null]);
    redis.pipeline = real;
    is("it starts when the moment comes again", [await go(una), kept(una)], [true, "1"]);

    part(`A course ${what}, in a store read before its deletion gave it a list`);
    await begin();
    is("no mark is left", [await beside(taking, "before", erase, () => go(tess, { ...world.store, listId: null })), kept(tess)], [false, null]);

    part(`A course ${what} by somebody who stays`);
    const ben = normaliseEmail("ben@example.com");
    await learn(ben);
    is("once", [await go(ben), await go(ben), kept(ben)], [true, false, "1"]);
    const cat = normaliseEmail("cat@example.com");
    await learn(cat);
    is("in a store read before it had a list: once too", [await go(cat, { ...world.store, listId: null }), kept(cat)], [true, "1"]);

    part(`A course ${what} in a store with no list kept, the second of its account`);
    const second = await createStore(OWNER, "second-shop", "Second Shop", "");
    if (!second.ok) throw new Error(second.reason);
    const first = (await storeForEmail(OWNER))!.listId;
    const record = await ownerKey(storeRef(second.store));
    redis.run(["SET", record, JSON.stringify({ ...JSON.parse(String(redis.run(["GET", record]))), listId: null })]);
    const dan = normaliseEmail("dan@example.com");
    await learn(dan);
    is("once, and the mark is kept", [await go(dan, { ...second.store, listId: null }), kept(dan)], [true, "1"]);
    const given = (await storeForId(second.store.sid))?.listId;
    is("that store was given a list of its own", [Boolean(given), given === first], [true, false]);
  }
  done();
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
