/**
 * A two-step record made on 13 October 2026 kept the recovery address on itself (lib/two-step.ts backupOf). It is in
 * use while the account has no newer one, so the studio shows it with its Remove button: before, the page said there
 * was none, and the owner had no way to take it away (#3951).
 *
 * The real studio page, a real store, a real two-step record. Synthetic addresses only.
 */
import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { isValidElement } from "react";
import { answering } from "./security/next-headers";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { hideAddress, keepRecoveryAddress } from "@/lib/recovery-address";
import { claimHandle, ensureStatsId } from "@/lib/store";
import StudioPage from "@/app/studio/page";
import { RecoveryAddressManager, RecoveryAddressUnread } from "@/components/recovery-address-manager";
import { StudioStart } from "@/components/studio-start";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.NIMBUS_DATA_KEY ??= "tests-only-not-a-real-deployment-secret";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

async function propsOf(node: unknown, type: unknown, found: Record<string, unknown>[] = [], seen = new Set<unknown>()): Promise<Record<string, unknown>[]> {
  if (!node || typeof node !== "object" || seen.has(node)) return found;
  seen.add(node);
  if (typeof (node as PromiseLike<unknown>).then === "function") return propsOf(await node, type, found, seen);
  if (Array.isArray(node)) {
    await Promise.all(node.map((child) => propsOf(child, type, found, seen)));
    return found;
  }
  if (isValidElement(node)) {
    const props = node.props as Record<string, unknown>;
    if (node.type === type) found.push(props);
    await Promise.all(Object.values(props).map((value) => propsOf(value, type, found, seen)));
  }
  return found;
}

/** The address each manager of the page is given, and whether "Keep a way back in" is marked done. */
async function studioOf(owner: string): Promise<{ shown: unknown[]; kept: unknown[]; unread: boolean }> {
  const session = await openSession(owner);
  answering(new NextRequest("https://marktmorgen.com/studio", { headers: { cookie: `${SESSION_COOKIE}=${session}` } }));
  try {
    const tree = await StudioPage({ searchParams: Promise.resolve({}) });
    const steps = (await propsOf(tree, StudioStart)).flatMap((p) => p.steps as { key: string; done: boolean; unknown?: boolean }[]);
    return { shown: [...new Set((await propsOf(tree, RecoveryAddressManager)).map((p) => p.shown))], kept: steps.filter((s) => s.key === "recovery").map((s) => (s.unknown ? "unknown" : s.done)), unread: (await propsOf(tree, RecoveryAddressUnread)).length > 0 };
  } finally {
    answering(null);
  }
}

async function account(email: string, handle: string, backup: string): Promise<void> {
  await claimHandle(email, handle, "Old record", "");
  await ensureStatsId(email);
  await redis.pipeline([["SET", `nl:2fa:${sha(`nimbus-2fa:${email}`).slice(0, 40)}`, JSON.stringify({ s: "sealed", codes: [], since: Date.now(), backup })]]);
}

async function main(): Promise<void> {
  redis.clear();
  part("the address only an old two-step record keeps");
  await account("una-old@example.com", "unaold", "una-first@example.org");
  is("is shown, so it can be taken away, and counts as a way back in", await studioOf("una-old@example.com"), { shown: [hideAddress("una-first@example.org")], kept: [true], unread: false });

  part("a newer one is the one in use, and the one shown");
  await account("vic-old@example.com", "vicold", "vic-first@example.org");
  await keepRecoveryAddress("vic-old@example.com", "zoe-now@example.org");
  is("the newer one", await studioOf("vic-old@example.com"), { shown: [hideAddress("zoe-now@example.org")], kept: [true], unread: false });

  part("with two-step login off, the one kept is still shown");
  await claimHandle("xan-off@example.com", "xanoff", "No two-step", "");
  await ensureStatsId("xan-off@example.com");
  await keepRecoveryAddress("xan-off@example.com", "xan-now@example.org");
  is("the one kept", await studioOf("xan-off@example.com"), { shown: [hideAddress("xan-now@example.org")], kept: [true], unread: false });

  part("none anywhere");
  await account("wes-old@example.com", "wesold", "");
  is("none is shown, and the step is not done", await studioOf("wes-old@example.com"), { shown: [""], kept: [false], unread: false });

  part("the old record cannot be read, so whether it keeps one is not known");
  const pipeline = redis.pipeline.bind(redis);
  const failing = (email: string) => {
    const key = `nl:2fa:${sha(`nimbus-2fa:${email}`).slice(0, 40)}`;
    redis.pipeline = (async (commands: (string | number)[][]) => (commands.some((c) => c[0] === "GET" && c[1] === key) ? commands.map(() => 7) : pipeline(commands))) as typeof redis.pipeline;
  };
  failing("una-old@example.com");
  const unknown = await studioOf("una-old@example.com");
  is("said, never shown as none nor as not done", [unknown.shown, unknown.unread, unknown.kept], [[], true, ["unknown"]]);
  failing("vic-old@example.com");
  is("one with its own key is shown all the same", (await studioOf("vic-old@example.com")).shown, [hideAddress("zoe-now@example.org")]);
  redis.pipeline = pipeline;
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
