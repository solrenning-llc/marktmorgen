/**
 * A copy made on the fly is not let through when its connection's share holds a count Redis cannot add to (issue
 * #5921). FLY_SHARE_HOLD wrote the hold's token before its HINCRBY: with the share's count at "01" (a count the share's
 * own read takes, as it takes any whole number of up to 15 digits), the HINCRBY was refused and the token stayed, so the settling by token (FLY_SHARE_SETTLE) found it and
 * holdShare answered the hold held: the copy went ahead on a share that never counted it. Now the count is added first,
 * and a refused one writes nothing, so the settling finds no token and the copy is refused, with the store's window
 * given back. Synthetic Redis (lib/redis-memory.ts, whose FLY_SHARE_HOLD is held to a real Redis 7 in
 * tests/hincrby-first-scripts.test.ts); nothing is reached.
 */
import { flyHoldUnits } from "@/lib/stamp-cost-rules";
import { givePublicRequests, holdPublicRequests } from "@/lib/traffic";
import { allowanceWindow } from "@/lib/allowance-window";
import { claimHandle, ensureStatsId, setSubscription, storeFolder, storeForEmail, type Store } from "@/lib/store";
import { answering } from "./security/next-headers";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";

const OWNER = "fly-refused@example.com";
const HANDLE = "flyrefused";
const MB = 1024 * 1024;

async function main(): Promise<void> {
  redis.clear();
  answering(null);
  await claimHandle(OWNER, HANDLE, "Fly Refused", "");
  await ensureStatsId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_flyrefused1", subscriptionId: "sub_flyrefused1", active: true, tier: "creator", period: paidPeriod() });
  const store = (await storeForEmail(OWNER)) as Store;
  const now = Date.now();
  const folder = await storeFolder(OWNER);
  const window = allowanceWindow(store, now)!.id;
  const counter = `nl:traffic:r:${folder}:${window}`;
  const windowCount = async () => Number((await redis.pipeline([["GET", counter]]))[0] ?? 0);
  /** The connection's share of copies: its hash and its field (the one with ":f:"), once a copy has made it. */
  const shareField = () => {
    for (const key of redis.keys().filter((k) => k.startsWith("nl:traffic:") && k.includes(window) && k !== counter)) {
      if (redis.run(["TYPE", key]) !== "hash") continue;
      const flat = redis.run(["HGETALL", key]) as unknown;
      const list = Array.isArray(flat) ? (flat as string[]) : Object.entries((flat ?? {}) as Record<string, string>).flat();
      for (let i = 0; i < list.length; i += 2) if (String(list[i]).includes(":f:")) return { key, field: String(list[i]) };
    }
    return null;
  };
  const tokens = (key: string) => {
    const flat = redis.run(["HGETALL", key]) as unknown;
    const list = Array.isArray(flat) ? (flat as string[]) : Object.entries((flat ?? {}) as Record<string, string>).flat();
    return list.filter((_, i) => i % 2 === 0 && String(list[i]).includes(":h:")).length;
  };
  const hold = flyHoldUnits(20 * MB);
  answering(new Request(`https://marktmorgen.com/@${HANDLE}/download`, { headers: { "x-forwarded-for": "203.0.113.91" } }));

  part("A first copy makes the connection's share");
  is("held", await holdPublicRequests(store, hold, now, "buyer", { shared: true }), true);
  await givePublicRequests(store, hold - 80, now, { shared: true });
  const share = shareField();
  is("the share has its field", share !== null, true);
  if (!share) return;

  // Counts the share's own read takes for a whole number of up to 15 digits (connectionShare) but Redis's HINCRBY
  // refuses; one it does not read ("x", 19 digits) is refused before any script, as before.
  for (const bad of ["01", "-01", "007"]) {
    part(`The share's count is "${bad}", which Redis cannot add to`);
    redis.run(["HSET", share.key, share.field, bad]);
    const before = await windowCount();
    const tokensBefore = tokens(share.key);
    const holdingBefore = (redis.run(["HVALS", share.key]) as string[]).filter((v) => v === String(hold)).length;
    const held = await holdPublicRequests(store, hold, now, "buyer", { shared: true });
    if (held) await givePublicRequests(store, hold - 80, now, { shared: true });
    is("the copy is not let through", held, false);
    is("the store's window is given back what it held", await windowCount(), before);
    is("the share's count is left as it was", redis.run(["HGET", share.key, share.field]), bad);
    is("no token of this hold is left holding its units", (redis.run(["HVALS", share.key]) as string[]).filter((v) => v === String(hold)).length, holdingBefore);
    is("its token is only the fence (\"~\") the settling wrote", tokens(share.key), tokensBefore + 1);
  }

  part("Control: with the count repaired, a copy is let through again");
  redis.run(["HSET", share.key, share.field, "80"]);
  is("held", await holdPublicRequests(store, hold, now, "buyer", { shared: true }), true);
  await givePublicRequests(store, hold - 80, now, { shared: true });
  is("the share counts both copies", redis.run(["HGET", share.key, share.field]), "160");
  answering(null);
}

void main().then(done).catch((error) => { console.error(error); process.exit(1); });
