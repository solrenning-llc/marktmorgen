/**
 * The store a subscription on our own Stripe account belongs to: a plan's, or the Store assistant's.
 *
 * Its metadata names the address it was bought under. A rename does not rewrite that in Stripe, and an address let go
 * leads nowhere for a month and may then be another creator's, so the name alone finds no store, or the wrong one: a
 * disputed plan payment paused nothing, a lapsed plan paid again stayed closed, a trial got no email, and an assistant
 * whose plan had ended went on charging. So the store the name leads to counts at once only when it keeps this very
 * subscription. Otherwise the stores of the account Stripe's customer signs in with are read: the one that keeps it,
 * then the one the address leads to now, then the one that let it go and pays as this customer. Failing all, the store
 * the name leads to, which the caller holds to its own checks as before. Null when there is none, or when two keep it. Throws when the account's
 * stores cannot be read, so nothing is settled on an unknown.
 */
import { customerOf, ownedBy } from "@/lib/billing";
import { type Store, accountStores, storeForHandle, storeRef } from "@/lib/store";

export async function storeOfSubscription(subscription: Record<string, unknown>, handle: string, keeps: (store: Store) => boolean): Promise<Store | null> {
  const named = await storeForHandle(handle);
  if (named && keeps(named)) return named;
  const customer = customerOf(subscription);
  if (!customer.email) return named;
  const stores = (await accountStores(customer.email)).filter((store) => store.stripeCustomerId === customer.id || ownedBy(store, subscription));
  const keeping = stores.filter(keeps);
  if (keeping.length) return keeping.length === 1 ? keeping[0] : null;
  if (named && stores.some((store) => storeRef(store) === storeRef(named))) return named;
  const letGo = stores.filter((store) => store.releasedHandles.includes(handle) && store.stripeCustomerId === customer.id);
  return letGo.length === 1 ? letGo[0] : named;
}
