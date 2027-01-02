/**
 * Step 2 of OWNER-20261121-0000-COMMERCIAL-TERMS-STORAGE: the text of the commercial terms is kept once, by its digest,
 * in the contract ledger, with the first contract that cites it, and read back with its digest recomputed
 * (lib/contract-funding.ts, lib/commercial-terms-digest.ts). The script itself runs against a real Redis in
 * scripts/test_contract_funding_redis.py; the restore of a backup is in tests/backup-export.test.ts. Synthetic only.
 */
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { CURRENT_PRICE_AND_RIGHTS_SNAPSHOT as TEXT, CURRENT_TERMS_DIGEST } from '@/lib/commercial-margin';
import { COMMERCIAL_TERMS_LEDGER, COMMERCIAL_TERMS_MAX_BYTES, COMMERCIAL_TERMS_STORED, COMMERCIAL_TERMS_VERSIONS_MOST, CONTRACTS_A_LEDGER_MOST, LEDGER_LENGTH_MOST, LEDGER_PAGES_MOST, CONTRACT_BYTES_MOST, LEDGER_COPY_BYTES_MOST, citedBy, commercialTermsDigest, readKeptTerms } from '@/lib/commercial-terms-digest';
import { canonicalFinancialSnapshot, CONTRACT_FUNDING_RULES, contractFundingConfiguration } from '@/lib/contract-funding-rules';
import { BACKUP_KEY_MAX_BYTES } from '@/lib/backup-codec';
import { RESERVE_CONTRACT, reserveContractFunding } from '@/lib/contract-funding';
import { contractFixture } from './contract-funding-fixture';
import { calls, ledger, reset, seed, settings } from './contract-funding-redis';

// One review month for the whole run (see tests/contract-funding.test.ts).
mock.timers.enable({ apis: ['Date'], now: Date.now() });
const DIGEST = CURRENT_TERMS_DIGEST!, FIELD = `terms:${DIGEST}`;

function start(f = contractFixture()) {
  reset();
  const config = contractFundingConfiguration(f.policy, f.context, f.now);
  assert.ok(config);
  seed(config);
  const admit = (store: string) => reserveContractFunding(store, 'creator', 'month', 'checkout', f.policy, f.context, `ctr_${store}`);
  return { ...f, admit, hash: ledger.get(COMMERCIAL_TERMS_LEDGER)! };
}
/** The kept terms as the database would answer them, from the ledger's own fields. */
const read = async ([command, key, cursor]: string[]): Promise<unknown> => {
  assert.equal(command, 'HSCAN');
  // Two fields to a page, so every read here takes several.
  const all = [...(ledger.get(key) ?? [])], at = Number(cursor);
  return [at + 2 < all.length ? String(at + 2) : '0', all.slice(at, at + 2).flat()];
};

test('the terms are kept in the contract ledger, which is a single key', () => {
  assert.equal(COMMERCIAL_TERMS_STORED, true);
  assert.equal(COMMERCIAL_TERMS_LEDGER, CONTRACT_FUNDING_RULES.ledger);
});

test('the first contract writes the text of its terms, and the next one leaves it as it is', async () => {
  const f = start();
  assert.ok(await f.admit('one'));
  assert.equal(calls.length, 1, 'one request');
  assert.deepEqual([calls[0][0][1], calls[0][0][2], calls[0][0][3]], [RESERVE_CONTRACT, 1, COMMERCIAL_TERMS_LEDGER]);
  assert.equal(f.hash.get(FIELD), TEXT);
  assert.equal(f.hash.get('terms'), `${DIGEST} `);
  assert.ok(await f.admit('two'));
  assert.equal(f.hash.get(FIELD), TEXT);
  assert.equal(f.hash.get('terms'), `${DIGEST} `);
  assert.deepEqual([f.hash.get('cites:ctr_one'), f.hash.get('cites:ctr_two')], [citedBy('ctr_one', DIGEST), citedBy('ctr_two', DIGEST)], 'each contract names the text it cites');
  assert.deepEqual(await readKeptTerms(read), { ok: true, texts: new Map([[DIGEST, TEXT]]) });
});

test('two contracts at once keep one text', async () => {
  const f = start();
  assert.equal((await Promise.all([f.admit('one'), f.admit('two')])).filter(Boolean).length, 2);
  assert.equal([...f.hash.keys()].filter((name) => name.startsWith('terms:')).length, 1);
  assert.equal(f.hash.get('terms'), `${DIGEST} `);
});

test('a lost answer grants nothing, and the contract the ledger holds has its terms beside it', async () => {
  const f = start();
  settings({ lostAck: true });
  assert.equal(await f.admit('one'), null);
  assert.equal(f.hash.get('pending:one'), 'ctr_one');
  assert.equal(f.hash.get(FIELD), TEXT);
  settings({ lostAck: false, failure: true });
  assert.equal(await f.admit('two'), null);
  assert.equal(f.hash.has('pending:two'), false);
});

test('a refused admission writes no terms', async () => {
  for (const [field, value] of [['policy', 'another'], ['slots:creator_month', '0'], ['pending:one', 'ctr_other'], ['reserved', '-1']]) {
    const f = start();
    f.hash.set(field, value);
    const before = [...f.hash], said = mock.method(console, 'error', () => {});
    assert.equal(await f.admit('one'), null, field);
    assert.equal(said.mock.callCount(), 0, field);
    said.mock.restore();
    assert.deepEqual([...f.hash], before, field);
  }
});

test('a text that is not the one cited, or a listed one that is gone, refuses the contract and changes nothing', async () => {
  for (const change of [
    (h: Map<string, string>) => h.set(FIELD, TEXT.replace('29', '30')),
    (h: Map<string, string>) => h.set(FIELD, ''),
    (h: Map<string, string>) => h.delete(FIELD),
    (h: Map<string, string>) => h.delete('terms'),
  ]) {
    const f = start();
    assert.ok(await f.admit('one'));
    change(f.hash);
    const before = [...f.hash], said = mock.method(console, 'error', () => {});
    assert.equal(await f.admit('two'), null);
    assert.deepEqual(said.mock.calls.map((call) => call.arguments[1]), [DIGEST], 'said once, with the digest');
    said.mock.restore();
    assert.deepEqual([...f.hash], before);
    assert.equal((await readKeptTerms(read)).ok, false);
  }
});

test('one version more than the ledger may keep is refused, said once, and changes nothing; one it keeps already is not', async () => {
  const others = (n: number) => Array.from({ length: n }, (_, i) => `v${i + 1}:sha256:${'0'.repeat(64)}`);
  for (const [listed, admitted] of [[others(COMMERCIAL_TERMS_VERSIONS_MOST), false], [others(COMMERCIAL_TERMS_VERSIONS_MOST - 1), true], [[...others(COMMERCIAL_TERMS_VERSIONS_MOST - 1), DIGEST], true]] as const) {
    const f = start();
    f.hash.set('terms', `${listed.join(' ')} `).set('contracts', '1');
    if (listed.includes(DIGEST)) f.hash.set(FIELD, TEXT);
    const before = [...f.hash], said = mock.method(console, 'error', () => {});
    assert.equal((await f.admit('one')) !== null, admitted);
    assert.deepEqual(said.mock.calls.map((call) => call.arguments[1]), admitted ? [] : [COMMERCIAL_TERMS_VERSIONS_MOST]);
    said.mock.restore();
    if (!admitted) assert.deepEqual([...f.hash], before);
  }
});

test('one contract more than the ledger may keep is refused, said once, and changes nothing; a full ledger stays under what a backup keeps of one key', async () => {
  for (const [contracts, admitted] of [[CONTRACTS_A_LEDGER_MOST, false], [CONTRACTS_A_LEDGER_MOST - 1, true], [0, true]] as const) {
    const f = start();
    f.hash.set('contracts', String(contracts));
    const before = [...f.hash], said = mock.method(console, 'error', () => {});
    assert.equal((await f.admit('one')) !== null, admitted);
    assert.deepEqual(said.mock.calls.map((call) => call.arguments[1]), admitted ? [] : [CONTRACTS_A_LEDGER_MOST]);
    said.mock.restore();
    if (admitted) assert.equal(f.hash.get('contracts'), String(contracts + 1));
    else assert.deepEqual([...f.hash], before);
  }
  // Each contract adds to the money over what was carried: a count that is not there, or is zero, over it was lost.
  for (const lost of [undefined, '0']) {
    const f = start();
    await f.admit('one');
    if (lost === undefined) f.hash.delete('contracts'); else f.hash.set('contracts', lost);
    const before = [...f.hash];
    assert.equal(await f.admit('two'), null, `a count lost: ${lost}`);
    assert.deepEqual([...f.hash], before);
    // With all that money carried, the terms its contracts cite are still listed.
    const fresh = start();
    fresh.hash.set('terms', `${DIGEST} `).set(FIELD, TEXT);
    if (lost !== undefined) fresh.hash.set('contracts', lost);
    assert.equal(await fresh.admit('one'), null, `a count lost beside a list of terms: ${lost}`);
  }
  for (const odd of ['', 'many', '01', '-1']) {
    const f = start();
    f.hash.set('contracts', odd);
    assert.equal(await f.admit('one'), null, `a count that does not read: ${odd}`);
  }
  const listed = COMMERCIAL_TERMS_VERSIONS_MOST * (COMMERCIAL_TERMS_MAX_BYTES + 200);
  assert.ok(listed + CONTRACTS_A_LEDGER_MOST * CONTRACT_BYTES_MOST < BACKUP_KEY_MAX_BYTES - 10_000, 'every version, every contract at its longest, and the fields of the ledger itself');
  assert.ok(LEDGER_COPY_BYTES_MOST >= ((listed + CONTRACTS_A_LEDGER_MOST * CONTRACT_BYTES_MOST) * 4) / 3);
});

test('terms over the ceiling, counted in bytes, are refused before any request, and those in force fit', async () => {
  assert.equal(COMMERCIAL_TERMS_MAX_BYTES, 65_536, 'the ceiling tests/plan-cost-registry.ts prices');
  assert.ok(Buffer.byteLength(TEXT) <= COMMERCIAL_TERMS_MAX_BYTES);
  for (const bytes of [COMMERCIAL_TERMS_MAX_BYTES, COMMERCIAL_TERMS_MAX_BYTES + 1]) {
    const bare = '{"schemaVersion":1,"words":""}', room = bytes - bare.length;
    const text = bare.replace('""', `"${'é'.repeat(Math.floor(room / 2))}${'x'.repeat(room % 2)}"`), digest = commercialTermsDigest(text)!;
    assert.equal(Buffer.byteLength(text), bytes);
    const f = contractFixture();
    f.context = { termsSnapshot: text, review: JSON.parse(JSON.stringify(f.context.review).replaceAll(DIGEST, digest)) };
    f.policy.financialSnapshot = canonicalFinancialSnapshot(f.context.review)!;
    const { admit, hash } = start(f);
    const fits: boolean = bytes === COMMERCIAL_TERMS_MAX_BYTES;
    assert.equal((await admit('one')) !== null, fits);
    assert.equal(calls.length, fits ? 1 : 0);
    assert.equal(hash.get(`terms:${digest}`), fits ? text : undefined);
  }
});

test('the reader refuses, with the reason, whatever is not the kept terms', async () => {
  const other = '{"schemaVersion":1}', otherDigest = commercialTermsDigest(other)!;
  const two = { reserved: '150', carried: '0', terms: `${DIGEST} ${otherDigest} `, [FIELD]: TEXT, [`terms:${otherDigest}`]: other,
    'grant:ctr_a': 'a', 'cites:ctr_a': citedBy('ctr_a', DIGEST), 'grant:ctr_b': 'b', 'cites:ctr_b': citedBy('ctr_b', otherDigest) };
  /** That ledger with these fields over it; null takes one out. */
  const kept = (change: Record<string, string | null> = {}) => {
    ledger.set(COMMERCIAL_TERMS_LEDGER, new Map(Object.entries({ ...two, ...change }).filter((entry): entry is [string, string] => entry[1] !== null)));
    return readKeptTerms(read);
  };
  const only = (fields: Record<string, string>) => { ledger.set(COMMERCIAL_TERMS_LEDGER, new Map(Object.entries(fields))); return readKeptTerms(read); };
  assert.deepEqual(await kept(), { ok: true, texts: new Map([[DIGEST, TEXT], [otherDigest, other]]) });
  assert.deepEqual(await kept({ [`terms:${otherDigest}`]: TEXT }), { ok: false, reason: 'terms_digest_mismatch', digest: otherDigest });
  assert.deepEqual(await kept({ [`terms:${otherDigest}`]: null }), { ok: false, reason: 'terms_unknown', digest: otherDigest });
  assert.deepEqual(await kept({ terms: `${DIGEST} `, [`terms:${otherDigest}`]: null }), { ok: false, reason: 'terms_unknown', digest: otherDigest }, 'a whole version lost, text and place in the list, and a contract cites it');
  assert.deepEqual(await kept({ terms: `${DIGEST} ` }), { ok: false, reason: 'terms_unknown', digest: otherDigest }, 'a text the list does not name, cited or not');
  assert.deepEqual(await kept({ terms: `${DIGEST} `, 'grant:ctr_b': null, 'cites:ctr_b': null }), { ok: false, reason: 'terms_unknown', digest: otherDigest });
  assert.deepEqual(await kept({ 'terms:words': 'x' }), { ok: false, reason: 'terms_unknown' }, 'and a name that is not a digest is not repeated');
  assert.deepEqual(await kept({ 'cites:ctr_b': null }), { ok: false, reason: 'terms_unknown' }, 'a contract that cites none');
  assert.deepEqual(await kept({ 'grant:ctr_b': null, 'cites:ctr_b': `v2:sha256:${'c'.repeat(64)}` }), { ok: false, reason: 'terms_unknown', digest: `v2:sha256:${'c'.repeat(64)}` });
  const swapped = (digest: string) => ({ ok: false, reason: 'terms_digest_mismatch', digest });
  assert.deepEqual(await kept({ 'cites:ctr_a': otherDigest }), swapped(otherDigest), 'another version that is kept');
  assert.deepEqual(await kept({ 'cites:ctr_a': two['cites:ctr_a'].replace(DIGEST, otherDigest) }), swapped(otherDigest), 'the digest alone changed');
  assert.deepEqual(await kept({ 'cites:ctr_a': two['cites:ctr_b'] }), swapped(otherDigest), "another contract's citation");
  assert.deepEqual(await kept({ 'cites:ctr_a': `${two['cites:ctr_a']} ` }), swapped(DIGEST));
  assert.deepEqual(await kept({ 'cites:ctr_b': 'words' }), { ok: false, reason: 'terms_unknown' }, 'what is not a digest is not repeated');
  assert.deepEqual(await kept({ terms: 'v29:sha256:xyz ' }), { ok: false, reason: 'terms_digest_invalid' }, 'nor here');
  for (const listed of [`${DIGEST} ${otherDigest}`, `${DIGEST} ${otherDigest}X`, `${DIGEST}  ${otherDigest} `, '', ' ']) assert.deepEqual(await kept({ terms: listed }), { ok: false, reason: 'terms_digest_invalid' }, `a list cut short or altered: ${listed.slice(-3)}`);
  assert.deepEqual(await only({ reserved: '0', carried: '0' }), { ok: true, texts: new Map() }, 'no contract was admitted');
  assert.deepEqual(await only({ reserved: '100', carried: '100' }), { ok: true, texts: new Map() }, 'only money carried from before');
  assert.deepEqual(await only({ reserved: '150', carried: '100' }), { ok: false, reason: 'terms_unknown' }, 'a contract over the carried money, and no terms are listed');
  assert.deepEqual(await only({ reserved: '100', carried: '100', 'grant:ctr_a': 'a' }), { ok: false, reason: 'terms_unknown' }, 'a contract is there whatever the money says');
  for (const odd of [undefined, '', '-1', '01']) assert.deepEqual(await only(odd === undefined ? {} : { reserved: odd, carried: odd }), { ok: false, reason: 'terms_unknown' }, `no ledger, or not its money: ${odd}`);
  for (const page of [null, 'x', [], ['0'], ['0', []  , '0'], ['x', []], ['0', null], ['0', ['terms']], ['0', ['terms', 1]], ['0', [['terms', 'x']]]]) assert.deepEqual(await readKeptTerms(async () => page), { ok: false, reason: 'terms_unread' });
  let pages = 0;
  assert.deepEqual(await readKeptTerms(async () => [String(1 + (pages++ % 3)), []]), { ok: false, reason: 'terms_unread' }, 'a walk that comes round again ends');
  // A walk whose pages are all new ends too, by how many they are or by how much they hold; a full ledger is far under both.
  const walk = async (pages: number, size = 0) => {
    let asked = 0;
    const answer = await readKeptTerms(async () => [++asked < pages ? String(asked) : '0', [`carried`, '0', 'reserved', '0', `x${asked}`, 'y'.repeat(size)]]);
    return [answer.ok, asked];
  };
  assert.deepEqual(await walk(LEDGER_PAGES_MOST), [true, LEDGER_PAGES_MOST], 'the last page allowed is read');
  assert.deepEqual(await walk(Infinity), [false, LEDGER_PAGES_MOST], 'and no page after it is asked');
  const page = 3_900_000;
  assert.deepEqual(await walk(Infinity, page), [false, Math.floor(LEDGER_LENGTH_MOST / page) + 1], 'a walk that holds too much ends at the page that passes the limit');
  assert.ok(LEDGER_LENGTH_MOST >= 2 * BACKUP_KEY_MAX_BYTES, 'a ledger that a backup can hold is read, though every field came twice');
  assert.equal(pages, 4);
  await assert.rejects(readKeptTerms(async () => { throw new Error('no answer'); }), /no answer/);
});
