/**
 * The commercial terms, cited by their SHA-256 (owner, 20/11/2026 18h14 Fortaleza, DONO-20261120-1814-CONTRATO-HASH).
 *
 * A contract's encoding (lib/contract-funding-rules.ts canonicalFinancialSnapshot) is refused above 1 MiB, and the
 * terms text (CURRENT_PRICE_AND_RIGHTS_SNAPSHOT, about 20 KB) was repeated in it in every part that names the terms.
 * Now the context of a contract holds the text once, and every other part (the review, each scenario's tax context and
 * tax review) holds its digest: "v<schemaVersion>:sha256:<hex>", the SHA-256 of the exact text, with its version.
 * Every check that compared the text compares the digest recomputed from the text in force, which is as strong.
 *
 * Reading the terms back recomputes the digest over the text found, and refuses, visibly and by reason, a text that is
 * missing or does not match: never valid, never empty terms. expandCommercialReview rebuilds a review with the text in
 * place of every digest, byte for byte as it was encoded before (tests/contract-terms-digest.test.ts).
 *
 * Browser-safe: no static import of node:crypto. This module reaches pages drawn in the browser through
 * lib/commercial-margin.ts; there the hash is unavailable, every digest is null, and every check refuses.
 */
import type { CommercialMarginReview } from '@/lib/commercial-margin';

const DIGEST = /^v([1-9]\d{0,5}):sha256:([0-9a-f]{64})$/;

const sha256: ((text: string) => string) | null = (() => {
  try {
    if (typeof process === 'undefined' || typeof process.getBuiltinModule !== 'function') return null;
    const crypto = process.getBuiltinModule('node:crypto') as typeof import('node:crypto') | undefined;
    if (!crypto || typeof crypto.createHash !== 'function') return null;
    return (text: string) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
  } catch {
    return null;
  }
})();

// The last text digested, so the same 20 KB text checked in a loop is parsed and hashed once.
let memo: { text: string; digest: string | null } | null = null;

/** The digest of a terms text: its schema version and the SHA-256 of the exact text. Null for anything that is not
 * a terms text with a whole positive schemaVersion, or where no hash is available. */
export function commercialTermsDigest(text: unknown): string | null {
  if (typeof text !== 'string' || !text) return null;
  if (memo && memo.text === text) return memo.digest;
  let digest: string | null = null;
  try {
    const version = (JSON.parse(text) as { schemaVersion?: unknown } | null)?.schemaVersion;
    if (sha256 && typeof version === 'number' && Number.isSafeInteger(version) && version >= 1 && version <= 999_999) digest = `v${version}:sha256:${sha256(text)}`;
  } catch {
    digest = null;
  }
  memo = { text, digest };
  return digest;
}

export function isCommercialTermsDigest(value: unknown): value is string {
  return typeof value === 'string' && DIGEST.test(value);
}

/** True only when the digest is well formed and recomputes from the text. */
export function termsMatchDigest(digest: unknown, text: unknown): boolean {
  return isCommercialTermsDigest(digest) && commercialTermsDigest(text) === digest;
}

export type TermsRead = { ok: true; text: string } | { ok: false; reason: 'terms_digest_invalid' | 'terms_unknown' | 'terms_digest_mismatch' };

/** The terms a digest cites, from the text kept for it: refused when the digest is malformed, the text is missing, or
 * its digest does not recompute to the cited one. */
export function termsTextFor(digest: unknown, stored: unknown): TermsRead {
  if (!isCommercialTermsDigest(digest)) return { ok: false, reason: 'terms_digest_invalid' };
  if (typeof stored !== 'string' || !stored) return { ok: false, reason: 'terms_unknown' };
  return commercialTermsDigest(stored) === digest ? { ok: true, text: stored } : { ok: false, reason: 'terms_digest_mismatch' };
}

type Cited = Record<string, unknown> & { termsDigest?: unknown };
type ScenarioCopy = { taxContext?: { contract?: Cited }; taxReview?: { scope?: { contract?: Cited } } };

/**
 * A review with the terms text in place of every digest, under the field names it was encoded with before
 * (priceAndRightsSnapshot and termsSnapshot): for the customer, an export of their data, a dispute or the law. Every
 * digest must recompute from the text, or nothing is rebuilt.
 */
export function expandCommercialReview(review: CommercialMarginReview, text: unknown): { ok: true; review: Record<string, unknown> } | Extract<TermsRead, { ok: false }> {
  const read = termsTextFor(review?.priceAndRightsDigest, text);
  if (!read.ok) return read;
  const copy = structuredClone(review) as unknown as Record<string, unknown>;
  delete copy.priceAndRightsDigest;
  copy.priceAndRightsSnapshot = read.text;
  // A scenario's tax context and its tax review may share one contract object: rebuild each object once.
  const rebuilt = new Set<object>();
  for (const scenario of Object.values((copy.scenarios ?? {}) as Record<string, ScenarioCopy | null>)) {
    for (const contract of [scenario?.taxContext?.contract, scenario?.taxReview?.scope?.contract]) {
      if (!contract || rebuilt.has(contract)) continue;
      rebuilt.add(contract);
      if (contract.termsDigest !== review.priceAndRightsDigest) return { ok: false, reason: 'terms_digest_mismatch' };
      delete contract.termsDigest;
      contract.termsSnapshot = read.text;
    }
  }
  return { ok: true, review: copy };
}

/**
 * Step 2 of OWNER-20261121-0000-COMMERCIAL-TERMS-STORAGE: each version of the terms is kept once, by its digest and with
 * no expiry, in the company's contract ledger. The script that admits a contract (lib/contract-funding.ts,
 * RESERVE_CONTRACT) writes the text in the same step as the first contract that cites it, and with each contract the digest it cites,
 * so a refused admission writes nothing and a contract is not admitted without its terms. The ledger is one key: a backup copies both together.
 */
export const COMMERCIAL_TERMS_STORED = true;
export const COMMERCIAL_TERMS_LEDGER = 'nl:contract-reserve:v1';
/** The largest terms text a contract may cite. Version 29 has 18,311 bytes. */
export const COMMERCIAL_TERMS_MAX_BYTES = 64 * 1024;
/** The most versions the ledger keeps: at most 4 MB of texts, under half of what a backup copies of one key
 * (BACKUP_KEY_MAX_BYTES, lib/backup-codec.ts). A contract that would bring one more is refused. */
export const COMMERCIAL_TERMS_VERSIONS_MOST = 64;
/**
 * The most contracts one ledger admits, so that with every version of the terms it stays under what a
 * backup copies of one key (BACKUP_KEY_MAX_BYTES): the script counts them and refuses one more. CONTRACT_BYTES_MOST is over the most that one contract ever keeps there, names included:
 * its receipt (1,024 and the contract it follows), its digest, its pending and active pointers and proof (256), a restart's
 * intent (4,096), owner, checkpoint (384) and publication (1,536), and twelve months of resources (140 each), each held
 * by the code or the script that writes it. What follows a full ledger is the succession's (#6337), not built.
 * What one run of the backup copies, of all keys and in base64, is another limit, and its review sets it (maxRunBytes
 * and maxParts, lib/backup-run.ts): left unset it is one part of 4 MiB, less than a full ledger, which takes LEDGER_COPY_BYTES_MOST.
 */
export const CONTRACTS_A_LEDGER_MOST = 500;
export const CONTRACT_BYTES_MOST = 11_000;
/** A full ledger as a backup run counts it: every text, every contract and the ledger's own fields, in base64. */
export const LEDGER_COPY_BYTES_MOST = Math.ceil(((COMMERCIAL_TERMS_VERSIONS_MOST * (COMMERCIAL_TERMS_MAX_BYTES + 200) + CONTRACTS_A_LEDGER_MOST * CONTRACT_BYTES_MOST + 10_000) * 4) / 3);

export type KeptTerms = { ok: true; texts: Map<string, string> } | { ok: false; reason: 'terms_unread' | Extract<TermsRead, { ok: false }>['reason']; digest?: string };

/** The most that one reading of the ledger takes, pages and characters. HSCAN may give a field twice, so the second is twice
 * what a backup holds of one key (BACKUP_KEY_MAX_BYTES, lib/backup-codec.ts). */
export const LEDGER_PAGES_MOST = 1_000;
export const LEDGER_LENGTH_MOST = 20_000_000;

/** The ledger's fields, a page at a time; null when a page has no usable answer, or the walk comes round again or passes either limit. */
async function ledgerFields(read: (command: string[]) => Promise<unknown>): Promise<Map<string, string> | null> {
  const fields = new Map<string, string>(), seen = new Set<string>();
  let left = LEDGER_LENGTH_MOST;
  for (let cursor = '0'; !seen.has(cursor) && seen.size < LEDGER_PAGES_MOST; ) {
    seen.add(cursor);
    const page = await read(['HSCAN', COMMERCIAL_TERMS_LEDGER, cursor, 'COUNT', '500']);
    if (!Array.isArray(page) || page.length !== 2 || !/^\d+$/.test(String(page[0]))) return null;
    const pairs: unknown = page[1];
    if (!Array.isArray(pairs) || pairs.length % 2 || pairs.some((item) => typeof item !== 'string')) return null;
    left -= pairs.join('').length;
    if (left < 0) return null;
    for (let i = 0; i < pairs.length; i += 2) fields.set(pairs[i], pairs[i + 1]);
    if (String(page[0]) === '0') return fields;
    cursor = String(page[0]);
  }
  return null;
}

/** What the ledger keeps of the terms one contract cites, as its admission writes it: the digest, and the SHA-256 of both names. */
export const citedBy = (grant: string, digest: string) => `${digest} ${sha256?.(`${grant} ${digest}`)}`;

/** Every version of the terms the ledger keeps, each digest recomputed from its text; refused whole, with the reason
 * and the digest, when one is missing, is not in the list or does not match, or when a contract cites none, one that is not kept, or one that was not written for it.
 * `read` sends one command to the database that holds the ledger. */
export async function readKeptTerms(read: (command: string[]) => Promise<unknown>): Promise<KeptTerms> {
  const fields = await ledgerFields(read);
  if (!fields) return { ok: false, reason: 'terms_unread' };
  const named = (prefix: string) => [...fields.keys()].filter((name) => name.startsWith(prefix)).map((name) => name.slice(prefix.length));
  const listed = fields.get('terms'), reserved = fields.get('reserved');
  // A ledger starts with the carried money already in 'reserved'. Each contract adds more and nothing gives it back, so
  // the two are equal only while the ledger has admitted no contract: only then may it list no terms.
  const none = reserved !== undefined && /^(0|[1-9]\d*)$/.test(reserved) && reserved === fields.get('carried');
  if (listed === undefined && !none) return { ok: false, reason: 'terms_unknown' };
  // Each name with the space after it: one cut short is not a list.
  if (listed !== undefined && !/^(\S+ )+$/.test(listed)) return { ok: false, reason: 'terms_digest_invalid' };
  const texts = new Map<string, string>();
  for (const digest of listed?.trimEnd().split(' ') ?? []) {
    const terms = termsTextFor(digest, fields.get(`terms:${digest}`));
    // A listed name that is not a digest is not repeated: only a digest ever leaves here with the reason.
    if (!terms.ok) return isCommercialTermsDigest(digest) ? { ...terms, digest } : terms;
    texts.set(digest, terms.text);
  }
  // A text the list does not name: the admission script would refuse every contract that cites it.
  const apart = named('terms:').find((digest) => !texts.has(digest));
  if (apart !== undefined) return { ok: false, reason: 'terms_unknown', ...(isCommercialTermsDigest(apart) ? { digest: apart } : {}) };
  for (const grant of new Set([...named('grant:'), ...named('cites:')])) {
    const value = fields.get(`cites:${grant}`), cited = value?.split(' ')[0];
    // Another version, though it is kept, or another contract's citation: the SHA-256 written with it is not theirs.
    if (cited !== undefined && texts.has(cited) && value !== citedBy(grant, cited)) return { ok: false, reason: 'terms_digest_mismatch', digest: cited };
    if (cited === undefined || !texts.has(cited)) return { ok: false, reason: 'terms_unknown', ...(isCommercialTermsDigest(cited) ? { digest: cited } : {}) };
  }
  return { ok: true, texts };
}

/** Throws when a contract funding policy is in force while the terms it would cite cannot be stored. Called where the
 * policy in force is defined (lib/contract-funding-rules.ts), so the code refuses to load with one. */
export function assertContractAdmissionAllowed(policyInForce: unknown, termsStored: boolean = COMMERCIAL_TERMS_STORED): void {
  if (policyInForce !== null && !termsStored) throw new Error('No contract may be admitted until each version of the commercial terms is stored by its digest (OWNER-20261121-0000-COMMERCIAL-TERMS-STORAGE, step 2)');
}
