/**
 * A form can ask for a second address: "Your email", and "Your friend's email". Before, a person's data copy and their
 * deletion took every response with any answer equal to their address, so Bob's copy held Ana's answers and Bob's
 * deletion deleted her response. The creator now says which question asks for the person's own (FormDef.own): then Bob's
 * deletion takes only his address out of hers, and his copy says only where it is. While they have not said it, all is
 * as before, and the copy says to look first: the order of the questions cannot tell. The real page, the real deletion
 * and the real copier, on the stand-in Redis. Synthetic data only.
 */
import { readFileSync } from "node:fs";
import { EMAIL_PATTERN } from "@/lib/auth";
import { formDealDraft } from "@/lib/form-deal";
import { parseForm, readAnswers, type FormResponse } from "@/lib/forms";
import { FORGET_FORM_PERSON, addResponse, forgetFormsPerson, readForm, readResponses, writeForm } from "@/lib/form-store";
import { readBundle } from "@/lib/funnel-bundle";
import { FUNNEL_STARTERS } from "@/lib/funnel-starters";
import { COPIERS } from "@/lib/person-copy";
import type { ErasureScope } from "@/lib/erasure-rules";
import { dataBytes } from "@/lib/store-data-rules";
import { dataKey } from "@/lib/store-data";
import { store as redis } from "./redis-stub";
import { ROOM } from "./data-room";
import { done, is, part } from "./check";

const STATS = "f".repeat(16);
const ANA = "ana@example.com";
const BOB = "bob@example.com";
const fields = [
  { id: "name01", type: "short", label: "Your name", required: true },
  { id: "mine01", type: "email", label: "Your email", required: false },
  { id: "friend", type: "email", label: "Friend's email", required: false },
  { id: "tags01", type: "choices", label: "Topics", required: false, options: [{ id: "aaaaaa", label: "Clay" }, { id: "bbbbbb", label: "Glaze" }] },
];
const refer = parseForm({ id: "referform1", name: "Refer a friend", fields, offerList: false, own: "mine01" })!;
const notes = parseForm({ id: "plainform1", name: "Notes", fields: [{ id: "note01", type: "short", label: "Anything", required: true }], offerList: false })!;
const answer = (answers: FormResponse["answers"], at: number, id: string | null = String(at).padStart(32, "0")): FormResponse => ({ ...(id ? { id } : {}), at, page: "", answers, outcome: "", joined: false });
const copy = async (email: string) => (await COPIERS["lib/form-store.ts"]({ statsId: STATS, email } as unknown as ErasureScope)) as { form: string; answers?: Record<string, unknown>; yourAddressIn?: string[]; checkFirst?: string }[];
const kept = async (form = refer.id) => (await readResponses(STATS, form)).responses.map((r) => r.answers);
const list = () => (redis.run(["LRANGE", `nl:form:r:${STATS}:${refer.id}`, "0", "-1"]) as string[]);
const taken = () => list().reduce((sum, raw) => sum + dataBytes([raw], 1), 0);
const room = () => Number(redis.run(["HGET", dataKey(ROOM)!, `fr:${refer.id}`]) ?? 0);
const anas = { name01: "Ana", mine01: ANA, friend: BOB, tags01: ["aaaaaa"] };

async function world(...responses: FormResponse[]): Promise<void> {
  redis.clear();
  await writeForm(STATS, refer);
  await writeForm(STATS, notes);
  for (const response of responses) await addResponse(STATS, refer.id, response, ROOM);
}

async function main(): Promise<void> {
  part("Ana names Bob as a friend");
  await world(answer(anas, 1), answer({ name01: "Bob", mine01: BOB }, 2));
  is("Bob's copy has his own response whole, and of hers only where his address is", (await copy(BOB)).map((r) => [r.answers?.["Your name"] ?? null, r.yourAddressIn ?? null]), [["Bob", null], [null, ["Friend's email"]]]);
  is("Ana's copy has hers whole, with nothing to check", (await copy(ANA)).map((r) => [r.answers, r.checkFirst]), [[{ "Your name": "Ana", "Your email": ANA, "Friend's email": BOB, Topics: ["aaaaaa"] }, undefined]]);
  is("Bob's deletion deletes his and changes hers", await forgetFormsPerson(STATS, BOB, ROOM), 2);
  is("hers stays, without his address", await kept(), [{ ...anas, friend: "" }]);
  is("his address is nowhere in what is kept", list().some((raw) => raw.includes(BOB)), false);
  is("the room holds exactly what is left", room(), taken());
  is("and his copy is empty", await copy(BOB), []);
  is("Ana's deletion then deletes hers", [await forgetFormsPerson(STATS, ANA, ROOM), await kept(), room()], [1, [], 0]);

  part("The form asks for the friend's address first");
  await world(answer(anas, 1));
  await writeForm(STATS, parseForm({ ...refer, fields: [fields[0], fields[2], fields[1]] })!);
  is("hers is not Bob's", [(await copy(BOB))[0]?.yourAddressIn, await forgetFormsPerson(STATS, BOB, ROOM), (await kept()).length], [["Friend's email"], 1, 1]);
  is("and is copied and deleted as hers", [(await copy(ANA))[0]?.answers?.["Your name"], await forgetFormsPerson(STATS, ANA, ROOM), await kept()], ["Ana", 1, []]);

  part("While the creator has not said which is the person's own, all is as before");
  for (const order of [[0, 1, 2, 3], [0, 2, 1, 3]]) {
    for (const who of [ANA, BOB]) {
      await world(answer(anas, 1));
      await writeForm(STATS, parseForm({ ...refer, own: undefined, fields: order.map((i) => fields[i]) })!);
      const [one] = await copy(who);
      is(`${who}, asked in the order ${order}: the copy says to look first`, [one.answers?.["Your name"], one.checkFirst?.startsWith("These answers may be somebody else's")], ["Ana", true]);
      is("and none of the answers outlives the deletion", [await forgetFormsPerson(STATS, who, ROOM), await kept(), room()], [1, [], 0]);
    }
  }
  await world(answer({ name01: "Ana", mine01: ANA }, 1));
  await writeForm(STATS, parseForm({ ...refer, own: undefined })!);
  is("one address only: nothing to look for", (await copy(ANA))[0]?.checkFirst, undefined);

  part("Their own question left blank");
  await world(answer({ ...anas, mine01: "" }, 1));
  is("Bob's copy has it whole, as his deletion takes it, and says to look first", (await copy(BOB)).map((r) => [r.answers?.["Your name"], r.yourAddressIn, Boolean(r.checkFirst)]), [["Ana", undefined, true]]);
  is("nobody's own address: his deletion takes it whole", [await forgetFormsPerson(STATS, BOB, ROOM), await kept()], [1, []]);

  part("The questions change after Ana answered");
  await world(answer(anas, 1));
  await writeForm(STATS, parseForm({ ...refer, fields: [fields[0], fields[1], fields[3]] })!);
  is("the friend's is removed: hers is still not Bob's", (await copy(BOB)).map((r) => [r.answers, r.yourAddressIn]), [[undefined, ["a question the form no longer asks"]]]);
  is("and his deletion still changes only his address in it", [await forgetFormsPerson(STATS, BOB, ROOM), await kept()], [1, [{ ...anas, friend: "" }]]);
  is("hers is whole in her copy, with nothing to check", (await copy(ANA)).map((r) => [r.answers?.["Your name"], r.checkFirst]), [["Ana", undefined]]);
  await world(answer(anas, 1));
  await writeForm(STATS, parseForm({ ...refer, own: "newone", fields: [fields[0], { ...fields[1], id: "newone" }, fields[2]] })!);
  is("her own is asked again, as another question: her copy has it whole, and says to look first", (await copy(ANA)).map((r) => [r.answers?.["Your name"], Boolean(r.checkFirst)]), [["Ana", true]]);
  await world(answer({ name01: "Ana", mine01: ANA, friend: BOB }, 1));
  await writeForm(STATS, parseForm({ ...refer, own: undefined, fields: [fields[0], fields[1]] })!);
  is("never said, and the friend's is gone: Bob's copy still says to look first", (await copy(BOB)).map((r) => [Boolean(r.answers), Boolean(r.checkFirst)]), [[true, true]]);

  part("The person's own question was of another kind when they answered");
  for (const [was, said] of [["a line of words", "@bobstone on Instagram"], ["a choice", "aaaaaa"], ["words with an address in them", `write to ${ANA}`], ["a name with a dot", "bob.stone"], ["a host with no dot", "bob@studio"], ["a dot at the end only", "bob@studio."]] as const) {
    await world(answer({ name01: "Bob Stone", mine01: said, friend: BOB }, 1));
    is(`${was}: Bob's copy has it whole, and says to look first`, (await copy(BOB)).map((r) => [r.answers?.["Your name"], r.yourAddressIn, Boolean(r.checkFirst)]), [["Bob Stone", undefined, true]]);
    is("and his deletion takes it whole", [await forgetFormsPerson(STATS, BOB, ROOM), await kept(), room()], [1, [], 0]);
  }

  part("A response from before each had an id goes whole: its deal finds it by these answers");
  await world(answer(anas, 1, null));
  is("Bob's deletion", [await forgetFormsPerson(STATS, BOB, ROOM), await kept()], [1, []]);

  part("Other questions that give an address");
  await world();
  await addResponse(STATS, notes.id, answer({ note01: ` ${BOB.toUpperCase()} ` }, 1), ROOM);
  is("the form asks for no email", [(await copy(BOB))[0]?.answers, await forgetFormsPerson(STATS, BOB, ROOM), await kept(notes.id)], [{ Anything: ` ${BOB.toUpperCase()} ` }, 1, []]);
  await world(answer({ name01: BOB }, 1));
  is("it asks for one and none was given", [await forgetFormsPerson(STATS, BOB, ROOM), await kept()], [1, []]);

  part("What else a response can hold");
  await world(answer({ name01: `He said "friend":"${BOB}"`, mine01: ANA, friend: BOB }, 1));
  is("words that look like an answer are left as they are", [await forgetFormsPerson(STATS, BOB, ROOM), (await kept())[0]], [1, { name01: `He said "friend":"${BOB}"`, mine01: ANA, friend: "" }]);
  const quoted = 'a"b@example.com';
  await world(answer({ name01: "Ana", mine01: ANA, friend: quoted }, 1));
  is("an address whose text cannot be taken out exactly takes the response with it: it never stays", [await forgetFormsPerson(STATS, quoted, ROOM), await kept()], [1, []]);
  await world(answer({ ...anas, name01: BOB }, 1), answer({ ...anas, name01: BOB }, 1));
  is("given twice in one response, and the response kept twice", [await forgetFormsPerson(STATS, BOB, ROOM), await kept(), room()], [2, [{ ...anas, name01: "", friend: "" }, { ...anas, name01: "", friend: "" }], taken()]);

  part("An answer of the script that is not one it can give is not taken for one");
  await world(answer(anas, 1));
  const real = redis.pipeline.bind(redis);
  for (const reply of [[1, "x", "longer than what it stands for"], [1, "x", 0], [2, "x"], [9, "x", 1]]) {
    redis.pipeline = (async (commands: (string | number)[][]) => (commands[0][1] === FORGET_FORM_PERSON ? [reply] : real(commands))) as typeof redis.pipeline;
    is(`refused: ${JSON.stringify(reply)}`, await forgetFormsPerson(STATS, BOB, ROOM).then(() => "done", (error: Error) => error.name), "UnknownReply");
  }
  redis.pipeline = real as typeof redis.pipeline;

  part("The store writes to the person's own address, whatever is asked first");
  const friendFirst = parseForm({ ...refer, fields: [fields[2], fields[1]] })!;
  const sent = (form: typeof refer, answers: Record<string, string>) => {
    const read = readAnswers(form, (name) => (answers[name.slice(2)] ? [answers[name.slice(2)]] : []));
    return read.ok ? read.email : read.error;
  };
  is("said: the one there, or none", [sent(friendFirst, { friend: BOB, mine01: ANA }), sent(friendFirst, { friend: BOB })], [ANA, ""]);
  is("not said: the first given, as before", [sent({ ...friendFirst, own: undefined }, { friend: BOB, mine01: ANA }), sent({ ...friendFirst, own: undefined }, { mine01: ANA })], [BOB, ANA]);
  is("a deal made from the answers names the same person", [formDealDraft(friendFirst, answer(anas, 1)).email, formDealDraft({ ...friendFirst, own: undefined }, answer(anas, 1)).email], [ANA, BOB]);
  is("kept only for an email question the form has, the only one or not", [refer.own, parseForm({ ...refer, own: "name01" })!.own, parseForm({ ...refer, fields: [fields[1], fields[0]] })!.own, parseForm({ ...refer, fields: [fields[2], fields[0]] })!.own], ["mine01", undefined, "mine01", undefined]);
  is("and read back from where it is kept", (await readForm(STATS, refer.id))?.own, "mine01");

  part("A funnel's file carries it with its form");
  const starter = FUNNEL_STARTERS.find((one) => one.bundle.forms.length > 0)!;
  const carried = (own: unknown) => {
    const file = structuredClone(starter.bundle) as unknown as { forms: Record<string, unknown>[] };
    Object.assign(file.forms[0], { fields: fields.map((f) => ({ options: [], ...f })), outcomes: [], offerList: false, own });
    if (own === undefined) delete file.forms[0].own;
    const read = readBundle(file, { maxBytes: 1_000_000 });
    return read.ok ? read.bundle.forms[0].own : read.error;
  };
  is("kept, absent, and one that is no email question refused", [carried("mine01"), carried(undefined), carried("name01")], ["mine01", undefined, "forms"]);
  part("An address here is what the sign-in takes for one");
  is("the same shape, kept apart so that a form's page does not load the sign-in", readFileSync("lib/form-store.ts", "utf8").includes(`const ADDRESS = ${EMAIL_PATTERN};`), true);

  done();
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
