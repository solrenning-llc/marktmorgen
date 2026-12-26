/**
 * A form response is one person's: whoever gave their address in it as their own (lib/form-store.ts, responderOf).
 * Before, a person's data copy and their deletion took every response with any answer equal to their address, so a
 * "friend's email" question put Ana's answers in Bob's copy, and Bob's deletion deleted Ana's response. Now Bob's
 * deletion takes only his address out of it, and his copy says only where it is. The real page, the real deletion and
 * the real copier, on the stand-in Redis. Synthetic data only.
 */
import { NextRequest } from "next/server";
import { parseForm, type FormResponse } from "@/lib/forms";
import { FORGET_FORM_PERSON, addResponse, forgetFormsPerson, readResponses, writeForm } from "@/lib/form-store";
import { COPIERS } from "@/lib/person-copy";
import type { ErasureScope } from "@/lib/erasure-rules";
import { dataBytes } from "@/lib/store-data-rules";
import { dataKey } from "@/lib/store-data";
import { claimHandle, ensureStatsId, setSubscription, storeForEmail } from "@/lib/store";
import { POST } from "@/app/api/store/form/route";
import { paidPeriod } from "./billing-period-fixture";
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
const refer = parseForm({ id: "referform1", name: "Refer a friend", fields, offerList: false })!;
const notes = parseForm({ id: "plainform1", name: "Notes", fields: [{ id: "note01", type: "short", label: "Anything", required: true }], offerList: false })!;
const answer = (answers: FormResponse["answers"], at: number, by?: string): FormResponse => ({ at, page: "", answers, outcome: "", joined: false, ...(by ? { by } : {}) });
const copy = async (email: string) => (await COPIERS["lib/form-store.ts"]({ statsId: STATS, email } as unknown as ErasureScope)) as { form: string; answers?: Record<string, unknown>; yourAddressIn?: string[] }[];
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
  await world(answer(anas, 1, "mine01"), answer({ name01: "Bob", mine01: BOB }, 2, "mine01"));
  is("Bob's copy has his own response whole, and of hers only where his address is", (await copy(BOB)).map((r) => [r.answers?.["Your name"] ?? null, r.yourAddressIn ?? null]), [["Bob", null], [null, ["Friend's email"]]]);
  is("Ana's copy has hers whole", (await copy(ANA)).map((r) => r.answers), [{ "Your name": "Ana", "Your email": ANA, "Friend's email": BOB, Topics: ["aaaaaa"] }]);
  is("Bob's deletion deletes his and changes hers", await forgetFormsPerson(STATS, BOB, ROOM), 2);
  is("hers stays, without his address", await kept(), [{ ...anas, friend: "" }]);
  is("his address is nowhere in what is kept", list().some((raw) => raw.includes(BOB)), false);
  is("the room holds exactly what is left", room(), taken());
  is("and his copy is empty", await copy(BOB), []);
  is("Ana's deletion then deletes hers", [await forgetFormsPerson(STATS, ANA, ROOM), await kept(), room()], [1, [], 0]);

  part("The creator changes the form after the answers came in");
  await world(answer(anas, 1, "mine01"));
  await writeForm(STATS, parseForm({ ...refer, fields: [fields[2], fields[0], { ...fields[1], type: "short" }] })!);
  is("the friend's question first: hers is still not Bob's", [(await copy(BOB))[0].yourAddressIn, await forgetFormsPerson(STATS, BOB, ROOM), (await kept()).length], [["Friend's email"], 1, 1]);
  is("and is still deleted as hers", [await forgetFormsPerson(STATS, ANA, ROOM), await kept()], [1, []]);
  await world(answer(anas, 1, "mine01"));
  await writeForm(STATS, parseForm({ ...refer, fields: [fields[0]] })!);
  is("a question no longer in the form is said so", (await copy(BOB))[0].yourAddressIn, ["a question the form no longer asks"]);

  part("A response from before its question was kept: the form's questions now say whose it is");
  await world(answer(anas, 1));
  is("Bob's deletion takes only his address", [await forgetFormsPerson(STATS, BOB, ROOM), await kept()], [1, [{ ...anas, friend: "" }]]);
  is("Ana's deletes it", [await forgetFormsPerson(STATS, ANA, ROOM), await kept()], [1, []]);

  part("A response that gives nobody's address as its own goes whole, as before");
  await world();
  await addResponse(STATS, notes.id, answer({ note01: ` ${BOB.toUpperCase()} ` }, 1), ROOM);
  is("the form asks for no email", [(await copy(BOB))[0].answers, await forgetFormsPerson(STATS, BOB, ROOM), await kept(notes.id)], [{ Anything: ` ${BOB.toUpperCase()} ` }, 1, []]);
  await world(answer({ name01: BOB }, 1));
  is("it asks for one and none was given", [await forgetFormsPerson(STATS, BOB, ROOM), await kept()], [1, []]);

  part("What else a response can hold");
  await world(answer({ name01: `He said "friend":"${BOB}"`, mine01: ANA, friend: BOB }, 1, "mine01"));
  is("words that look like an answer are left as they are", [await forgetFormsPerson(STATS, BOB, ROOM), (await kept())[0]], [1, { name01: `He said "friend":"${BOB}"`, mine01: ANA, friend: "" }]);
  const quoted = 'a"b@example.com';
  await world(answer({ name01: "Ana", mine01: ANA, friend: quoted }, 1, "mine01"));
  is("an address whose text cannot be taken out exactly takes the response with it: it never stays", [await forgetFormsPerson(STATS, quoted, ROOM), await kept()], [1, []]);
  await world(answer({ ...anas, name01: BOB }, 1, "mine01"), answer({ ...anas, name01: BOB }, 1, "mine01"));
  is("given twice in one response, and the response kept twice", [await forgetFormsPerson(STATS, BOB, ROOM), await kept(), room()], [2, [{ ...anas, name01: "", friend: "" }, { ...anas, name01: "", friend: "" }], taken()]);

  part("An answer of the script that is not one it can give is not taken for one");
  await world(answer(anas, 1, "mine01"));
  const real = redis.pipeline.bind(redis);
  for (const reply of [[1, "x", "longer than what it stands for"], [1, "x", 0], [2, "x"], [9, "x", 1]]) {
    redis.pipeline = (async (commands: (string | number)[][]) => (commands[0][1] === FORGET_FORM_PERSON ? [reply] : real(commands))) as typeof redis.pipeline;
    is(`refused: ${JSON.stringify(reply)}`, await forgetFormsPerson(STATS, BOB, ROOM).then(() => "done", (error: Error) => error.name), "UnknownReply");
  }
  redis.pipeline = real as typeof redis.pipeline;

  part("The form's page keeps which question was theirs");
  redis.clear();
  const owner = "refer-owner@example.com";
  await claimHandle(owner, "refershop", "Refer Shop", "");
  const statsId = (await ensureStatsId(owner))!;
  await setSubscription(owner, { customerId: "cus_refershop0001", subscriptionId: "sub_refershop0001", active: true, tier: "creator", period: paidPeriod() });
  await writeForm(statsId.statsId ?? "", refer);
  const store = (await storeForEmail(owner))!;
  await POST(new NextRequest("https://marktmorgen.com/api/store/form", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", host: "marktmorgen.com", origin: "https://marktmorgen.com", "x-forwarded-for": "203.0.113.9" }, body: new URLSearchParams({ handle: store.handle, form: refer.id, q_name01: "Ana", q_friend: BOB }).toString() }));
  is("the first email question they answered, though the form asks another first", (await readResponses(store.statsId, refer.id)).responses.map((r) => [r.answers, r.by]), [[{ name01: "Ana", friend: BOB }, "friend"]]);
  done();
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
