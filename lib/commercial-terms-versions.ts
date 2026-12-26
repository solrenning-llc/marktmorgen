/**
 * Every published version of the commercial terms, by schemaVersion, with the digest of its exact text
 * (owner, 21/11/2026 00h00 Fortaleza, OWNER-20261121-0000-COMMERCIAL-TERMS-STORAGE, step 1).
 *
 * A version, once published, never changes. The full text of each version lives once in the code
 * (CURRENT_PRICE_AND_RIGHTS_SNAPSHOT in lib/commercial-margin.ts), and the git history keeps every earlier one.
 * tests/commercial-terms-versions.test.ts fails when the terms in force do not match the line of their version here:
 * a change to the terms takes a new schemaVersion and a new line, and no earlier line is ever edited or removed.
 *
 * Pure data: no environment, no network, no database.
 */
export const PUBLISHED_COMMERCIAL_TERMS: Readonly<Record<number, string>> = Object.freeze({
  29: 'v29:sha256:41cc7b04fd0f8d1741eb5eacafefb1c2b316cf490540b65761fa71ec76afcfde',
  30: 'v30:sha256:cdf7b89ea7391e6899e16f1353d502ec815a4e90b5c0c8e3e5fcf6b5c349ee23',
  31: 'v31:sha256:61c38e6dae1a2bb5be94bb5132573fb4c0ca91decd63fc5903ecf1fb5e05d0eb',
  32: 'v32:sha256:9b0df9784fed1ac32d04d21319764ad67c649bbfd9772dd0a39d565a55800628',
});
