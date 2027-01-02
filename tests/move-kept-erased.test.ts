/**
 * A membership import's invitation is marked kept by the paid thank-you page, the checkout sweep or the reminder job
 * (lib/move-members.ts noteKept), which reads the invitation and writes it back with `kept`. A person's erasure
 * (forgetInvitesPerson) that deletes the invitation while that write waits must leave it deleted: the old row holds the
 * buyer's address, their link token and the membership, with no expiry (#4668, Codex L). The write is made only over
 * the invitation as read, and the reminder is taken off its line in that same step (HASH_SWAP_ZREM_IF). Controls: a live
 * invitation is marked kept; one already kept is left alone. Every store, person and identifier here is a synthetic
 * stand-in.
 */
import { claimHandle, ensureListId, ensureStatsId, ensureStoreId, setMailSettings, setStripeAccount, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { forgetInvitesPerson, inviteField, noteKept, readInvite } from "@/lib/move-members";
import { sendMoveReminders } from "@/lib/imports";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const OWNER = "move-kept-owner@example.com";
const BUYER = "pending-invite@example.com";
const PRODUCT = "p_member_plan01";
process.env.STRIPE_SECRET_KEY = "sk_test_move_kept_only_a_stand_in";
process.env.RESEND_API_KEY = "re_test_move_kept_only_a_stand_in";
/** How many times anybody outside was asked: Stripe, or the email service. */
let asked = 0;
globalThis.fetch = (async () => {
  asked += 1;
  return new Response(JSON.stringify({ object: "list", data: [], has_more: false }), { status: 200 });
}) as typeof fetch;

async function shop(): Promise<Store> {
  redis.clear();
  const claimed = await claimHandle(OWNER, "move-kept", "Move kept shop", "");
  if (!claimed.ok) throw new Error("synthetic store was not made");
  await ensureStoreId(OWNER);
  await ensureStatsId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_MoveKept01", subscriptionId: "sub_MoveKept01", active: true, period: paidPeriod() });
  await ensureListId(OWNER);
  await setMailSettings(OWNER, { fromName: "Move kept shop", address: "12 Harbor Lane, Portland, ME 04101, USA" });
  await setStripeAccount(OWNER, "acct_MoveKept0001", true);
  asked = 0;
  return (await storeForEmail(OWNER))!;
}

/** An invitation as inviteMembers writes it: not kept yet, with its reminder due. */
async function invited(store: Store, kept = 0): Promise<string> {
  const field = inviteField(BUYER, PRODUCT);
  const at = Math.floor(Date.now() / 1000);
  const invite = { e: BUYER, p: PRODUCT, o: "", r: at + 20 * 86_400, job: "synthetic-import", at, t: "8789f3b5ba133e7beb519ec335dbf678296fe0ed", kept };
  await redis.pipeline([
    ["HSET", `nl:mv:${store.statsId}`, field, JSON.stringify(invite)],
    ["ZADD", "nl:mv:due", String(at + 3 * 86_400), `${store.sid}|${field}`],
  ]);
  return field;
}

const row = async (store: Store, field: string) => (await redis.pipeline([["HGET", `nl:mv:${store.statsId}`, field]]))[0];
const due = async (store: Store, field: string) => (await redis.pipeline([["ZSCORE", "nl:mv:due", `${store.sid}|${field}`]]))[0];

/** Runs `during` once, just before noteKept's write reaches Redis, as an erasure landing between its read and write. */
function beforeWrite(statsId: string, during: () => Promise<unknown>): () => void {
  const pipeline = redis.pipeline.bind(redis);
  let fired = false;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    const writes = commands.some((c) => (c[0] === "HSET" || c[0] === "EVAL") && c.includes(`nl:mv:${statsId}`));
    if (!fired && writes) {
      fired = true;
      await during();
    }
    return pipeline(commands);
  }) as typeof redis.pipeline;
  return () => {
    redis.pipeline = pipeline as typeof redis.pipeline;
  };
}

async function main(): Promise<void> {
  part("a person erased while the invitation is being marked kept is not written back");
  {
    const store = await shop();
    const field = await invited(store);
    const restore = beforeWrite(store.statsId!, () => forgetInvitesPerson(store, [PRODUCT], BUYER));
    try {
      await noteKept(store, BUYER, PRODUCT);
    } finally {
      restore();
    }
    is("the invitation stays deleted", await row(store, field), null);
    is("its reminder stays deleted", await due(store, field), null);
    is("readInvite finds nothing", await readInvite(store.statsId!, field), null);
  }

  part("an invitation replaced by a newer one while the first is being marked kept: the newer one and its reminder stay");
  {
    const store = await shop();
    const field = await invited(store);
    const newer = JSON.stringify({ ...JSON.parse(String(await row(store, field))), job: "synthetic-newer" });
    const restore = beforeWrite(store.statsId!, async () => redis.run(["HSET", `nl:mv:${store.statsId}`, field, newer]));
    try {
      await noteKept(store, BUYER, PRODUCT);
    } finally {
      restore();
    }
    is("the newer one is as it was written", await row(store, field), newer);
    is("its reminder is still due", (await due(store, field)) !== null, true);
  }

  part("an invitation written anew just after the first is marked kept: its reminder stays");
  {
    const store = await shop();
    const field = await invited(store);
    const pipeline = redis.pipeline.bind(redis);
    const sent: string[] = [];
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const answers = await pipeline(commands);
      sent.push(...commands.map((command) => String(command[0])));
      if (commands[0]?.[0] === "EVAL") {
        redis.pipeline = pipeline as typeof redis.pipeline;
        await invited(store);
        redis.pipeline = (async (after: (string | number)[][]) => {
          sent.push(...after.map((command) => String(command[0])));
          return pipeline(after);
        }) as typeof redis.pipeline;
      }
      return answers;
    }) as typeof redis.pipeline;
    await noteKept(store, BUYER, PRODUCT);
    redis.pipeline = pipeline as typeof redis.pipeline;
    is("one read and one write", sent, ["HGET", "EVAL"]);
    is("the newer one is not kept, and its reminder is still due", [(await readInvite(store.statsId!, field))?.kept, (await due(store, field)) !== null], [0, true]);
  }

  part("a live invitation is marked kept and its reminder leaves the line, also when the answer is lost");
  {
    const store = await shop();
    const field = await invited(store);
    const pipeline = redis.pipeline.bind(redis);
    const sent: string[] = [];
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const answers = await pipeline(commands);
      sent.push(...commands.map((command) => String(command[0])));
      if (commands[0]?.[0] === "EVAL") throw new Error("the answer was lost");
      return answers;
    }) as typeof redis.pipeline;
    await noteKept(store, BUYER, PRODUCT, 1_800_000_000_000).catch(() => {});
    redis.pipeline = pipeline as typeof redis.pipeline;
    is("one read and one write", sent, ["HGET", "EVAL"]);
    is("kept is the time it was marked", (await readInvite(store.statsId!, field))?.kept, 1_800_000_000);
    is("its reminder is off the line", await due(store, field), null);
    const late = Date.now() + 4 * 86_400_000;
    is("the job has nothing to do for it", [await sendMoveReminders(Date.now() + 60_000, late), asked], [{ sent: 0, kept: 0 }, 0]);
    const other = await invited(store);
    await sendMoveReminders(Date.now() + 60_000, Number(await due(store, other)) * 1000 + 1_000);
    is("one that is not kept: the job goes on and asks Stripe", asked > 0, true);
  }

  part("an answer to the write that is not known is never taken as marked");
  {
    const store = await shop();
    const field = await invited(store);
    const pipeline = redis.pipeline.bind(redis);
    redis.pipeline = (async (commands: (string | number)[][]) => (commands[0]?.[0] === "EVAL" ? [2] : pipeline(commands))) as typeof redis.pipeline;
    const threw = await noteKept(store, BUYER, PRODUCT).then(() => false, () => true);
    redis.pipeline = pipeline as typeof redis.pipeline;
    is("it throws, for its caller to log or try again", threw, true);
    is("the reminder is left where it was", (await due(store, field)) !== null, true);
  }

  part("control: an invitation already kept is left as it is");
  {
    const store = await shop();
    const field = await invited(store, 1_700_000_000);
    const before = await row(store, field);
    await noteKept(store, BUYER, PRODUCT);
    is("the row is unchanged", await row(store, field), before);
  }

  part("A product id that no invitation can have asks the database nothing");
  {
    const store = await shop();
    const pipeline = redis.pipeline.bind(redis);
    let asked = 0;
    redis.pipeline = (async (commands: (string | number)[][]) => ((asked += commands.length), pipeline(commands))) as typeof redis.pipeline;
    for (const id of ["", "two words", "x".repeat(65)]) await noteKept(store, BUYER, id);
    const wrong = asked;
    await noteKept(store, BUYER, PRODUCT);
    redis.pipeline = pipeline as typeof redis.pipeline;
    is("no command for three of them, and one read for a product's own id", [wrong, asked], [0, 1]);
  }

  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
