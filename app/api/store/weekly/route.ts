import type { NextRequest } from "next/server";
import { normaliseHandle } from "@/lib/store";
import { storeForIdExactly } from "@/lib/store-exact";
import { limited } from "@/lib/request-guard";
import { type StopStore, leaveWeeklyTeam, setWeeklyOff, weeklyMemberTokenOk, weeklyTokenOk } from "@/lib/stats-report";

/**
 * Stops — or starts again — a store's weekly email, from the link at the foot
 * of the email itself (lib/stats-report.ts). The link carries the store and a
 * token signed for it, so nobody can stop somebody else's. The store is named by its own id, and its address is only
 * how the page calls it: an old link stops the store it was sent for, never one that took the address since (#4598). A GET only shows
 * the button: mail apps open links to check them, and a stop must be a press.
 */
function page(title: string, body: string, status = 200): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#1d1b29}button{font:inherit;padding:.6rem 1.1rem;border-radius:.6rem;border:0;background:#5b3fd6;color:#fff;cursor:pointer}</style></head><body>${body}</body></html>`;
  return new Response(html, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

type Asked = StopStore & { token: string };

function linked(request: NextRequest): Asked {
  const params = request.nextUrl.searchParams;
  return { handle: normaliseHandle((params.get("h") ?? "").slice(0, 40)), sid: (params.get("s") ?? "").slice(0, 64), token: (params.get("t") ?? "").slice(0, 64) };
}

function read(request: NextRequest): Asked | null {
  const asked = linked(request);
  return asked.handle && weeklyTokenOk(asked, asked.token) ? asked : null;
}

const actionOf = (asked: Asked, email?: string) => `/api/store/weekly?${new URLSearchParams({ h: asked.handle, s: asked.sid, ...(email ? { e: email } : {}), t: asked.token })}`;

/** A team member's own copy (lib/stats-report.ts, weeklyTeam): the store, their address and a token signed for both. */
function readMember(request: NextRequest): (Asked & { email: string }) | null {
  const asked = linked(request);
  const email = (request.nextUrl.searchParams.get("e") ?? "").slice(0, 200).toLowerCase();
  return asked.handle && email && weeklyMemberTokenOk(asked, email, asked.token) ? { ...asked, email } : null;
}

export async function GET(request: NextRequest) {
  const member = readMember(request);
  if (member) {
    const action = actionOf(member, member.email);
    return page(
      "Weekly email",
      `<h1>Your copy of the weekly email</h1><p>You get the weekly email of @${esc(member.handle)} because its owner added you. This stops your copy only.</p><form method="post" action="${esc(action)}"><button>Stop my copy</button></form>`,
    );
  }
  const asked = read(request);
  if (!asked) return page("Link not recognized", "<p>This link is not one we recognize. The link at the foot of your latest weekly email is the one that stops it.</p>", 400);
  const action = actionOf(asked);
  return page(
    "Weekly email",
    `<h1>Emails about your numbers</h1><p>Every Monday we email the week of your store, @${esc(asked.handle)}, while it has visitors, on a day that is clearly busier than usual we tell you while it is happening, and when your sales stop for clearly longer than usual we tell you that too.</p><form method="post" action="${esc(action)}"><input type="hidden" name="do" value="off"><button>Stop these emails</button></form>`,
  );
}

/** Said when the change could not be confirmed (CX-123 rule 24): never "Stopped" or "On again" on an unknown answer. */
function notConfirmed(what: string): Response {
  return page("Not changed yet", `<h1>Not changed yet</h1><p>We could not confirm that ${what} just now. Please go back and press the button again in a minute.</p>`, 503);
}

/** The store a link was sent for is gone, and its emails with it: nothing is kept about it. */
function storeGone(): Response {
  return page("Nothing to stop", "<h1>Nothing to stop</h1><p>The store this link was sent for is no longer on Marktmorgen, so it sends no more emails.</p>");
}

export async function POST(request: NextRequest) {
  const member = readMember(request);
  if (member) {
    try {
      // They come off the store's list, and off any still kept under an address it has or had from before.
      // One not known, as while its owner's address changes, is not gone: the button can be pressed again.
      const store = await storeForIdExactly(member.sid);
      if (store === "none") return storeGone();
      if (store === "unknown") throw new Error("the store of a weekly email's link did not read");
      await leaveWeeklyTeam(store, member.email);
    } catch (error) {
      console.error("stopping a team member's weekly email could not be confirmed", error);
      return notConfirmed("your copy of the weekly email stopped");
    }
    return page("Stopped", `<h1>Stopped</h1><p>You will not get the weekly email of @${esc(member.handle)} anymore. The owner can add you again.</p>`);
  }
  const asked = read(request);
  if (!asked) return page("Link not recognized", "<p>This link is not one we recognize.</p>", 400);
  const form = await limited(request, 2_000).then((r) => r.formData()).catch(() => null);
  const off = form?.get("do") !== "on";
  try {
    // Only a store known to be gone has nothing to stop. One that does not read, as while its owner's address changes,
    // is not: the button can be pressed again.
    const store = await storeForIdExactly(asked.sid);
    if (store === "none") return storeGone();
    if (store === "unknown") throw new Error("the store of a weekly email's link did not read");
    await setWeeklyOff(asked, off);
    // Deleted between the two: what stopping wrote would stay with nothing left to delete it.
    if (off && (await storeForIdExactly(asked.sid)) === "none") {
      await setWeeklyOff(asked, false);
      return storeGone();
    }
  } catch (error) {
    console.error("stopping or starting the weekly email could not be confirmed", error);
    return notConfirmed(off ? "these emails stopped" : "these emails started again");
  }
  const action = actionOf(asked);
  return off
    ? page(
        "Weekly email stopped",
        `<h1>Stopped</h1><p>You will not get the weekly email, the busy-day emails or the quiet-sales emails for @${esc(asked.handle)} anymore. Your numbers are always in your studio.</p><form method="post" action="${esc(action)}"><input type="hidden" name="do" value="on"><button>Start it again</button></form>`,
      )
    : page("Emails on", `<h1>On again</h1><p>The weekly email for @${esc(asked.handle)} will come every Monday while your store has visitors, and the busy-day and quiet-sales emails when they happen.</p>`);
}
