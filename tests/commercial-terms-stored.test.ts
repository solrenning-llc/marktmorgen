/**
 * Step 2 of OWNER-20261121-0000-COMMERCIAL-TERMS-STORAGE: the text of the commercial terms is kept once, by its digest,
 * in the contract ledger, with the first contract that cites it, and read back with its digest recomputed
 * (lib/contract-funding.ts, lib/commercial-terms-digest.ts). The script itself runs against a real Redis in
 * scripts/test_contract_funding_redis.py; the restore of a backup is in tests/backup-export.test.ts. Synthetic only.
 */
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { CURRENT_PRICE_AND_RIGHTS_SNAPSHOT as TEXT, CURRENT_TERMS_DIGEST } from '@/lib/commercial-margin';
import { COMMERCIAL_TERMS_LEDGER, COMMERCIAL_TERMS_MAX_BYTES, COMMERCIAL_TERMS_STORED, commercialTermsDigest, readKeptTerms } from '@/lib/commercial-terms-digest';
import { canonicalFinancialSnapshot, CONTRACT_FUNDING_RULES, contractFundingConfiguration } from '@/lib/contract-funding-rules';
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
const read = async ([command, key, ...fields]: string[]): Promise<unknown> => {
  assert.equal(command, 'HMGET');
  return fields.map((field) => ledger.get(key)?.get(field) ?? null);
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
  const answers = (listed: unknown, texts: unknown, reserved: unknown = '150', carried: unknown = '0') => {
    let n = 0;
    return readKeptTerms(async () => (n++ ? texts : [listed, reserved, carried]));
  };
  assert.deepEqual(await answers(`${DIGEST} ${otherDigest} `, [TEXT, other]), { ok: true, texts: new Map([[DIGEST, TEXT], [otherDigest, other]]) });
  assert.deepEqual(await answers(`${DIGEST} ${otherDigest} `, [TEXT, TEXT]), { ok: false, reason: 'terms_digest_mismatch', digest: otherDigest });
  assert.deepEqual(await answers(`${DIGEST} ${otherDigest} `, [TEXT, null]), { ok: false, reason: 'terms_unknown', digest: otherDigest });
  assert.deepEqual(await answers('v29:sha256:xyz ', [TEXT]), { ok: false, reason: 'terms_digest_invalid' }, 'what is not a digest is not repeated');
  assert.deepEqual(await answers(null, [], '0'), { ok: true, texts: new Map() }, 'no contract was admitted');
  assert.deepEqual(await answers(null, []), { ok: false, reason: 'terms_unknown' }, 'a contract was, and no terms are listed');
  assert.deepEqual(await answers(null, [], '100', '100'), { ok: true, texts: new Map() }, 'only money carried from before');
  assert.deepEqual(await answers(null, [], '150', '100'), { ok: false, reason: 'terms_unknown' }, 'a contract over the carried money');
  for (const odd of [null, '', '-1', '01', 0]) assert.deepEqual(await answers(null, [], odd, odd), { ok: false, reason: 'terms_unknown' }, `no ledger, or not its money: ${odd}`);
  for (const listed of [`${DIGEST}`, '', 1]) assert.equal((await answers(listed, [TEXT])).ok, false, String(listed));
  for (const texts of [null, [], [TEXT, TEXT], 'x']) assert.deepEqual(await answers(`${DIGEST} `, texts), { ok: false, reason: 'terms_unread' });
  for (const head of [null, [null, '0'], [null, '0', '0', '0'], 'x']) assert.deepEqual(await readKeptTerms(async () => head), { ok: false, reason: 'terms_unread' });
  await assert.rejects(readKeptTerms(async () => { throw new Error('no answer'); }), /no answer/);
});
