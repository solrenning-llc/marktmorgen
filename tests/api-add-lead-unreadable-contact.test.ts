/**
 * Defect #4205: an address whose kept row on the list does not read as a
 * contact (a truncated write, say) is unknown, never absent. Adding it through
 * the API with `agreed: true` must not write a new consented contact over it:
 * the row, the counters and the API requests stay as they were, and the
 * answer is "unavailable". The imports leave that row as it is, say so, and
 * bring in the rows around it (lib/contacts.ts, importContactRows,
 * previewContactRows and importContacts), so one damaged row never holds a
 * whole file.
 * A readable new address is still added. Synthetic data, in-memory Redis.
 */
import { claimHandle, ensureListId, ensureStatsId, setSubscription, storeForEmail } from "@/lib/store";
import { makeKey } from "@/lib/api-keys";
import { agreedKey, forgetContactPerson, importContactRows, importContacts, isMailable, leadsKey, parseContact, previewContactRows, readUnsubToken, stopWriting, tokenKey, unsubscribe, upsertContact } from "@/lib/contacts";
import { POST as postLead } from "@/app/api/v1/leads/route";
import { POST as postLabels } from "@/app/api/v1/leads/labels/route";
import { addRows, finishUpload, previewImport, runImport, startImport } from "@/lib/imports";
import { allowanceUsed } from "@/lib/store-allowance";
import { suppressedKey } from "@/lib/suppression";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";

globalThis.fetch = (async () => {
  throw new Error("No outside requests in this test");
}) as typeof fetch;

const call = async (key: string, body: unknown) => {
  const response = await postLead(
    new Request("https://marktmorgen.com/api/v1/leads", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  );
  return { status: response.status, json: (await response.json()) as { error?: string; data?: Record<string, unknown> } };
};

async function main(): Promise<void> {
  redis.clear();
  const OWNER = "unreadable-lead@example.com";
  await claimHandle(OWNER, "unreadable-lead", "Unreadable Lead Kitchen", "");
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_Unread0001", subscriptionId: "sub_Unread0001", active: true, period: paidPeriod() });
  const store = (await storeForEmail(OWNER))!;
  const listId = store.listId!;
  const writer = await makeKey(store.sid!, "Writer", Date.now(), true);
  if (!writer.ok) throw new Error("no key");

  const address = "cal@example.com";
  const unreadable = '{"agreed":false,"unsub":true,"unsubAt":"2026-11-01T00:00:00.000Z","t":"tok';
  await redis.pipeline([["HSET", leadsKey(listId), address, unreadable]]);
  const read = async () => (await redis.pipeline([["HGET", leadsKey(listId), address], ["GET", agreedKey(listId)], ["HLEN", leadsKey(listId)]])) as unknown[];
  const before = await read();
  const usedBefore = await allowanceUsed(store, "api");

  part("The API: an unreadable row is not written over");
  const answer = await call(writer.key, { email: address, agreed: true });
  is("refused as unavailable, never added", [answer.status >= 500, answer.json.error, answer.json.data], [true, "unavailable", undefined]);
  is("the row, the agreed counter and the list's size are as they were", await read(), before);
  // The request itself is counted at the door (lib/api-guard.ts), as every refused request is; a write's units are not.
  is("only the request itself counted, never a write's units", (await allowanceUsed(store, "api")) - usedBefore <= 1, true);

  part("The API's labels: the same, never \"not on the list\"");
  const labels = await postLabels(
    new Request("https://marktmorgen.com/api/v1/leads/labels", { method: "POST", headers: { Authorization: `Bearer ${writer.key}`, "Content-Type": "application/json" }, body: JSON.stringify({ email: address, add: ["VIP"] }) }),
  );
  is("unavailable, the row as it was", [labels.status >= 500, ((await labels.json()) as { error?: string }).error, await read()], [true, "unavailable", before]);

  part("A file of contacts: the row is left as it is, said, and the rows around it come in");
  const rows = ["one@example.com", address, "two@example.com"].map((email) => ({ email, name: "", tags: [] }));
  is("the dry run says so of that row only", (await previewContactRows(listId, rows)).outcomes, [{ outcome: "added", fresh: true }, { outcome: "unread", fresh: false }, { outcome: "added", fresh: true }]);
  is("so does the import", await importContactRows(listId, rows, store), ["added", "unread", "added"]);
  is("the row is as it was", (await read())[0], unreadable);
  is("also when the file says they left there", await importContactRows(listId, [{ ...rows[1], consent: "unsubscribed" }], store), ["unread"]);
  is("still as it was", (await read())[0], unreadable);

  part("A file whose row becomes unreadable between the read and the write");
  const pipeline = redis.pipeline.bind(redis);
  let crossed = false;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (!crossed && commands[0]?.[0] === "EVAL") {
      crossed = true;
      await pipeline([["HSET", leadsKey(listId), "late@example.com", unreadable]]);
    }
    return pipeline(commands);
  }) as typeof redis.pipeline;
  const late = await importContactRows(listId, [{ email: "late@example.com", name: "", tags: [] }], store).finally(() => { redis.pipeline = pipeline; });
  is("said as it is, never as already on the list and read", [crossed, late], [true, ["unread"]]);

  part("A whole file, from its preview to its report: one damaged row never holds the others");
  await setSubscription(OWNER, { customerId: "cus_Unread0001", subscriptionId: "sub_Unread0001", active: true, tier: "pro", period: paidPeriod() });
  const pro = (await storeForEmail(OWNER))!;
  const file = [["2", "four@example.com", "Four", ""], ["3", address, "Cal", ""], ["4", "five@example.com", "Five", ""]];
  const input = { expected: file.length, file: "contacts.csv", agreed: true };
  const preview = await previewImport(pro, "contacts", input, file);
  is("the preview: added, left out with its reason, added", preview.ok ? preview.rows.map((r) => [r[0], r[1]]) : preview, [[2, "added"], [3, "skipped"], [4, "added"]]);
  is("the reason says the record could not be read", preview.ok ? /could not be read, so it was left as it is/.test(preview.rows[1][3]) : false, true);
  const start = await startImport(pro, OWNER, "contacts", input);
  if (!start.ok) throw new Error(`import did not start: ${start.reason}`);
  await addRows(pro, start.job.id, file);
  await finishUpload(pro, start.job.id);
  const finished = await runImport(start.job.id, Date.now() + 10_000);
  is("the import ends, with the two around it added and that one left out", [finished?.state, finished?.counts.added, finished?.counts.skipped, finished?.counts.errors], ["done", 2, 1, 0]);
  is("the row is as it was", (await read())[0], unreadable);

  part("Addresses pasted in: the same row stays, counted with those already there");
  const pasted = await importContacts(listId, ["three@example.com", address], store);
  is("one added, one left as it was", [pasted.added, pasted.already, (await read())[0]], [1, 1, unreadable]);

  part("Somebody buying, or checking the box themselves, on a page of the store");
  const damaged = async (row: string = unreadable) => { await redis.pipeline([["HSET", leadsKey(listId), address, row]]); };
  const held = async () => (await redis.pipeline([["HGET", leadsKey(listId), address]]))[0] as string;
  await upsertContact(listId, address, { agreed: true, explicit: false, source: "buyer", title: "Guide" }, null);
  is("a yes that is not their own checkmark leaves the row as it was", await held(), unreadable);
  await upsertContact(listId, address, { agreed: false, explicit: false, source: "free", title: "Guide" }, null);
  is("so does a purchase or a free copy without the checkmark", await held(), unreadable);
  await importContacts(listId, [address], store);
  is("so an import after it still finds the row as it was", await held(), unreadable);
  await upsertContact(listId, address, { agreed: true, explicit: true, source: "buyer", at: "2026-11-01T00:00:00.000Z" }, null);
  is("an old checkmark, repeated by a page opened again, leaves it too", await held(), unreadable);
  await upsertContact(listId, address, { agreed: true, explicit: true, source: "buyer", at: "" }, null);
  is("and one whose time is not known", await held(), unreadable);
  await upsertContact(listId, address, { agreed: true, explicit: true, source: "free" }, null);
  is("their own checkmark, given now, is a yes", [parseContact(await held())?.agreed, parseContact(await held())?.unsub], [true, false]);
  await damaged();
  await upsertContact(listId, address, { agreed: true, explicit: true, source: "free", at: new Date().toISOString() }, null);
  is("also when it says the time, as a confirmed sign-up does", parseContact(await held())?.agreed, true);

  part("A row that reads as something else is not a contact either");
  for (const odd of ["5", "[]", "null", '""', '{"agreed":false,"unsub":"true"}']) {
    await damaged(odd);
    const again = await importContacts(listId, [address], store);
    is(`left as it is by an import: ${odd}`, [again.added, await held()], [0, odd]);
  }

  part("Leaving works over a row that does not read");
  const TOKEN = "ab".repeat(20);
  await redis.pipeline([["SET", tokenKey(TOKEN), `${listId}|${address}|unreadable-lead`]]);
  await damaged();
  is("the page of their link knows them, not yet gone", [(await readUnsubToken(TOKEN))?.email, (await readUnsubToken(TOKEN))?.contact.unsub], [address, false]);
  is("looking changes nothing", await held(), unreadable);
  is("one press takes them off", [(await unsubscribe(TOKEN))?.email, parseContact(await held())?.unsub], [address, true]);
  is("the page then says so", (await readUnsubToken(TOKEN))?.contact.unsub, true);
  await importContacts(listId, [address], store);
  is("and an import never brings them back", [parseContact(await held())?.unsub, await isMailable(listId, address)], [true, false]);
  await damaged();
  is("an address that bounced is taken off as well", [await stopWriting(listId, address, "bounced"), parseContact(await held())?.unsub, parseContact(await held())?.gone], [false, true, "bounced"]);

  part("The code of their unsubscribe link, still in the damaged text, is kept, and goes when the person is deleted");
  const code = "ab12".repeat(10);
  const cut = `{"agreed":true,"unsub":false,"t":"${code}","titles":["Bread b`;
  const linked = async (row: string) => {
    await redis.pipeline([["DEL", suppressedKey(listId)], ["HSET", leadsKey(listId), address, row], ["SET", tokenKey(code), `${listId}|${address}|unreadable-lead`]]);
  };
  const link = async () => (await redis.pipeline([["GET", tokenKey(code)]]))[0];
  await linked(cut);
  await stopWriting(listId, address, "bounced");
  is("after a bounce their old link still finds them", (await readUnsubToken(code))?.contact.gone, "bounced");
  is("and a deletion takes both", [await forgetContactPerson(listId, address), await held(), await link()], [2, null, null]);
  await linked(cut);
  is("deleted as it is, both too", [await forgetContactPerson(listId, address), await held(), await link()], [2, null, null]);
  await linked(`{"agreed":true, "unsub":"true", "t": "${code}"}`);
  is("a row whose leaving is neither yes nor no: both", [await forgetContactPerson(listId, address), await held(), await link()], [2, null, null]);
  await redis.pipeline([["HSET", leadsKey(listId), address, unreadable]]);
  is("(control) with no code left in the text, the row alone", [await forgetContactPerson(listId, address), await held()], [1, null]);
  await redis.pipeline([["DEL", suppressedKey(listId)]]);
  await linked(cut);
  await upsertContact(listId, address, { agreed: true, explicit: true, source: "free" }, null);
  is("their own yes, given now, keeps the code", [parseContact(await held())?.agreed, parseContact(await held())?.t], [true, code]);

  part("Control: a readable new address is still added");
  const fresh = await call(writer.key, { email: "dee@example.com", agreed: true });
  is("added", [fresh.status, fresh.json.data], [200, { email: "dee@example.com", status: "added" }]);
  const [kept] = (await redis.pipeline([["HGET", leadsKey(listId), "dee@example.com"]])) as unknown[];
  is("agreeing", parseContact(kept)?.agreed, true);
  done();
}

void main();
