/** Synthetic service/auth/admission edges around the real POST, form store and data room. */
import type { Store } from '@/lib/store';
import { UnknownReplyError } from '@/lib/redis-reply';
import { ROOM } from './data-room';

export const effects = { admission: 0, enroll: 0, funnel: 0, funnelReads: 0, joins: 0 };
export const shop = {
  ...ROOM,
  statsId: 'submit-stats',
  listId: 'submit-list',
  handle: 'submitshop',
  suspended: false,
  sitePages: [{ id: 'page000001', slug: 'apply' }],
} as unknown as Store;

export async function withinStore() { effects.admission++; return true; }
export function originFrom() { return 'https://example.com'; }
export function linkOrigin() { return 'https://example.com'; }
export function clientAddress() { return '127.0.0.1'; }
export function fromAnotherSite() { return false; }
export async function limited(request: Request) { return request; }
/** lib/request-guard.ts unknownLimit, as the real one: an unknown count is "unknown", anything else is thrown again. */
export function unknownLimit(error: unknown): 'unknown' { if (error instanceof UnknownReplyError) return 'unknown'; throw error; }
/** As lib/auth.ts writes an address down. */
export function normaliseEmail(email: string) { return email.trim().toLowerCase(); }
export function normaliseHandle(value: string) { return value; }
export async function storeForHandle(handle: string) { return handle === shop.handle ? shop : null; }
/** The store has its list (lib/erasure-fence.ts), so none is ever asked for. */
export async function listForNaming() { throw new Error('the synthetic store already has its list'); }
export async function ensureListId() { throw new Error('the synthetic store already has its list'); }
export function storeRef() { return 'submit-owner@example.com'; }
export async function storeForIdExact() { throw new Error('the synthetic store already has its list'); }
export async function ensureListId() { throw new Error('the synthetic store already has its list'); }
export const storeRef = (store: { email: string }) => store.email;
export async function enroll() { effects.enroll++; }
export async function askToJoin() { effects.joins++; return 'sent'; }
export async function leadAffiliate() { return null; }
export function visitCookies() { return new Map(); }
export async function funnelHere() {
  effects.funnelReads++;
  return { funnel: { id: 'funnel0001' }, index: 0, next: null };
}
export function funnelVisitor() { return 'synthetic-visitor'; }
export async function countFunnelDone() { effects.funnel++; }
export async function isStorePeople() { return false; }
