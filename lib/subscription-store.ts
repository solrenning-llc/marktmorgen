/**
 * The store a subscription on our own Stripe account belongs to: a plan's, or the Store assistant's.
 *
 * Its metadata names the address it was bought under. A rename does not rewrite that in Stripe, and an address let go
 * leads nowhere for a month and may then be another creator's, so the name alone finds no store, or the wrong one: a
 * disputed plan payment paused nothing, a lapsed plan paid again stayed closed, a trial got no email, and an assistant
 * whose plan had ended went on charging. So the store the name leads to counts at once only when it keeps this very
 * subscription. Otherwise the stores of the account Stripe's customer signs in with are read: the one that keeps it,
 * then the one the address leads to now. Failing both, the store the name leads to, which the caller holds to its own
 * checks as before. Null when there is none, or when two keep it. Throws when the account's stores cannot be read, so
 * nothing is settled on an unknown.
 *
 * `orLetGo`: before failing, the store that let the address go and pays as this customer. It keeps another plan or none,
 * so the subscription may be of a later store at that address, removed since: only for a caller that asks about that
 * too (applyListed, lib/billing-sync.ts), never to pause a store for a dispute or to give it an assistant. So a store
 * that let its address go and then changed plans is not found for a dispute of the plan it had before.
 *
 * The address Stripe holds for a customer is the one the account had when it first paid. An account whose sign-in
 * address changed since is not found by it: then only the store the name leads to is, as before.
 */
import { customerOf, ownedBy } from "@/lib/billing";
import { type Store, accountStores, storeForHandle, storeRef } from "@/lib/store";

export async function storeOfSubscription(subscription: Record<string, unknown>, handle: string, keeps: (store: Store) => boolean, orLetGo = false): Promise<Store | null> {
  const named = await storeForHandle(handle);
  if (named && keeps(named)) return named;
  const customer = customerOf(subscription);
  if (!customer.email) return named;
  const stores = (await accountStores(customer.email)).filter((store) => store.stripeCustomerId === customer.id || ownedBy(store, subscription));
  const keeping = stores.filter(keeps);
  if (keeping.length) return keeping.length === 1 ? keeping[0] : null;
  if (named && stores.some((store) => storeRef(store) === storeRef(named))) return named;
  if (!orLetGo) return named;
  const letGo = stores.filter((store) => store.releasedHandles.includes(handle) && store.stripeCustomerId === customer.id);
  return letGo.length === 1 ? letGo[0] : named;
}
