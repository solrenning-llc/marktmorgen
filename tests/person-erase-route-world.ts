/** lib/person-erasure.ts, with an erasure that only counts its runs and answers what the test asks. */
import type { ErasureNote, ErasureResult } from "../lib/person-erasure";
export * from "../lib/person-erasure";

export const erasure: { runs: string[]; notes: ErasureNote[]; refused?: ErasureResult } = { runs: [], notes: [] };
export async function erasePerson(_store: unknown, email: string): Promise<ErasureResult> {
  if (erasure.refused) return erasure.refused;
  erasure.runs.push(email);
  return { ok: true, records: 7, notes: erasure.notes } as ErasureResult;
}
