/**
 * Claude 3 hujg on #5072 (LEVE 1): an owner's emailed announcement holds its place among the community's sends, at
 * most ANNOUNCE_PLACE_COMMANDS_MOST commands (lib/community-mail.ts), so app/api/store/community/route.ts takes
 * 1 + ANNOUNCE_PLACE_STUDIO_UNITS studio requests for it before anything is read; any other post takes one. Nothing
 * held the route's charge: a route taking one again passed every test.
 *
 * The real route, with lib/buyer-actions.ts recording each take (tests/community-announce-units-world.ts) and refusing
 * it, so the route answers "resting" right after its charge. Synthetic store over the in-memory Redis.
 */
import { NextRequest } from "next/server";
import { POST as communityPost } from "@/app/api/store/community/route";
import { POST as managePost } from "@/app/api/store/community/manage/route";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { ANNOUNCE_PLACE_STUDIO_UNITS } from "@/lib/community-mail";
import { MAX_SENDS_UNDER_WAY } from "@/lib/community-text";
import { claimHandle, ensureListId, ensureStatsId, ensureStoreId, setMailSettings, setSubscription, storeForEmail } from "@/lib/store";
import { setRefuse, taken } from "./community-announce-units-world";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.UPSTASH_REDIS_REST_URL ??= "http://stub";
const OWNER = "announce.units@example.com";
const HANDLE = "announceunits";
const ORIGIN = "https://marktmorgen.com";
const cookie = (session: string) => `${SESSION_COOKIE}=${session}`;
const json = (path: string, session: string, body: unknown) =>
  new NextRequest(`${ORIGIN}${path}`, { method: "POST", headers: { "content-type": "application/json", cookie: cookie(session) }, body: JSON.stringify(body) });
const form = (session: string, fields: Record<string, string>) =>
  new NextRequest(`${ORIGIN}/api/store/community`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie: cookie(session) }, body: new URLSearchParams({ handle: HANDLE, ...fields }) });

/** What one press takes, and whether the route answered "resting" for it. */
async function press(session: string, fields: Record<string, string>): Promise<{ took: { by: string; units: number }[]; resting: boolean }> {
  taken.length = 0;
  const response = await communityPost(form(session, fields));
  return { took: [...taken], resting: (response.headers.get("location") ?? "").endsWith(`/@${HANDLE}/resting`) };
}

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, HANDLE, "Announce Units", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await ensureListId(OWNER);
  const session = await openSession(OWNER);
  await managePost(json("/api/store/community/manage", session, { action: "enable", on: true }));
  setRefuse(true);

  part("an owner's emailed announcement takes the post's studio request and the place's, in one take");
  const emailed = await press(session, { action: "post", kind: "announcement", email: "1", title: "Synthetic", text: "Synthetic" });
  is("RED: one take of 1 + ANNOUNCE_PLACE_STUDIO_UNITS, as the owner", emailed.took, [{ by: "owner", units: 1 + ANNOUNCE_PLACE_STUDIO_UNITS }]);
  is("refused there, it answers resting", emailed.resting, true);

  part("any other post takes one");
  const plain = await press(session, { action: "post", kind: "announcement", title: "Synthetic", text: "Synthetic" });
  is("an announcement not emailed: one", plain.took, [{ by: "owner", units: 1 }]);
  const post = await press(session, { action: "post", title: "Synthetic", text: "Synthetic" });
  is("a post: one", post.took, [{ by: "owner", units: 1 }]);

  part("with as many announcements still going out as a community may have, the post goes up and says it was not emailed");
  await setSubscription(OWNER, { customerId: "cus_AnnounceUnits01", subscriptionId: "sub_AnnounceUnits01", active: true, tier: "pro", period: paidPeriod() });
  await setMailSettings(OWNER, { fromName: "Harbor Kitchen", address: "1 Main St, Portland, OR 97201" });
  const community = (await storeForEmail(OWNER))!.community!.id;
  const live = Array.from({ length: MAX_SENDS_UNDER_WAY }, (_, i) => i.toString(16).padStart(24, "b"));
  for (const send of live) redis.run(["SET", `nl:cm:mail:${send}`, "{}"]);
  redis.run(["SADD", `nl:cm:${community}:sends`, ...live]);
  setRefuse(false);
  const response = await communityPost(form(session, { action: "post", kind: "announcement", email: "1", title: "Synthetic", text: "Synthetic" }));
  const to = new URL(response.headers.get("location") ?? "", ORIGIN);
  is("on the post's own page, with that notice", [/\/post\//.test(to.pathname), `${to.search}${to.hash}`.includes("notemailedbusy")], [true, true]);
  is("and no place more is held", redis.run(["SCARD", `nl:cm:${community}:sends`]), MAX_SENDS_UNDER_WAY);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
