/**
 * The contact form on a store page (added 9 October 2026): a visitor writes
 * to the creator — a question before buying, a collaboration, a booking —
 * and the message lands in the creator's own inbox, with "Reply" going
 * straight back to the visitor.
 *
 * It only ever writes to the creator. Nothing is sent to the address a
 * visitor types, so the form cannot be used to email anybody else; that
 * address is only where the creator's reply will go. A few messages an hour
 * from one connection, and at most MAX_PER_DAY a day to one store, so a
 * creator is never flooded and the sends stay a small, fixed cost.
 *
 * Each message sent is also filed in the studio's inbox (lib/inbox.ts,
 * 13 October 2026), where it can be answered like a chat.
 */
import { createHash, randomUUID } from "node:crypto";
import { EMAIL_PATTERN, MAX_EMAIL_LENGTH, normaliseEmail } from "@/lib/auth";
import { NIMBUS_FROM, claimOnce, isSenderConfigured, letGoOnce, sendEmailOutcome, tellOnceSent } from "@/lib/email";
import { isRedisConfigured } from "@/lib/redis";
import { essentialLimitState } from "@/lib/request-guard";
import { isHouseStore } from "@/lib/house-store";
import type { Store } from "@/lib/store";
import { contactStoreLive, fileContact } from "@/lib/inbox";

import { MAX_MESSAGE, MAX_NAME, MIN_MESSAGE } from "@/lib/store-contact-rules";
/** Messages one store receives in a day, at most. */
export const MAX_PER_DAY = 20;
/** The most database commands of one message's claim: it is taken, read back when that did not answer, and then marked sent, or let go of when the message is known not to have gone: once, and when that did not answer once more by a script of three, only while it is still its own. */
export const CONTACT_CLAIM_COMMANDS = 6;

const sha = (value: string) => createHash("sha256").update(value).digest("hex");

/** Whether the store page shows the form: switched on, email to send with, and never the demo store. */
export function contactOpen(store: Store): boolean {
  return store.contact.on && !store.suspended && !isHouseStore(store) && isSenderConfigured() && isRedisConfigured() && Boolean(store.email);
}

export type ContactResult = "sent" | "uncertain" | "email" | "short" | "limited" | "closed" | "error";

/** A line with no line breaks or control characters, for a name or a subject. */
function line(text: string, max: number): string {
  return text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

/** Sends a visitor's message to the creator. */
export async function sendContact(input: { store: Store; name: string; email: string; message: string; ip: string }): Promise<ContactResult> {
  const { store } = input;
  if (!contactOpen(store)) return "closed";
  const raw = input.email.trim();
  if (!raw || raw.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(raw)) return "email";
  const message = input.message.replace(/\r\n/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]+/g, "").trim().slice(0, MAX_MESSAGE);
  if (message.length < MIN_MESSAGE) return "short";
  const email = normaliseEmail(raw);
  const name = line(input.name, MAX_NAME);
  const who = store.statsId ?? store.handle;
  const byIp = await essentialLimitState("contact-ip", `${who}|${input.ip}`, 3, 3_600);
  if (byIp !== "within") return byIp === "exceeded" ? "limited" : "error";
  const byStore = await essentialLimitState("contact-store", who, MAX_PER_DAY, 86_400);
  if (byStore !== "within") return byStore === "exceeded" ? "limited" : "error";
  const live = await contactStoreLive(store);
  if (live !== true) return live === false ? "closed" : "error";
  // The same message goes once in a day, whatever came of the first press and whichever sender is up now. One known
  // to have gone is told as sent; one claimed that may have gone, or is going, as not confirmed; neither as a failure.
  const claim = `contact-${who}-${sha(`${email}|${message}`).slice(0, 24)}`;
  const own = randomUUID();
  const mine = await claimOnce(claim, own).catch(() => null);
  // A claim that does not read sends nothing, and only this press's own is let go of: it may be the first's, still in force.
  if (mine !== "ours") return mine === "sent" ? "sent" : mine === "held" ? "uncertain" : "error";
  const from = name || email;
  const outcome = await sendEmailOutcome({ meter: { by: "store", store: store, kind: "email" },
    from: NIMBUS_FROM,
    to: store.email,
    replyTo: email,
    subject: `Message from ${line(from, 60)} via your store`,
    text: [
      `${from} wrote to you from your store page, marktmorgen.com/@${store.handle}:`,
      "",
      message,
      "",
      "—",
      `Press Reply to answer: it goes to ${email}.`,
      "Their address was typed by them and is not checked. Marktmorgen sent nothing to it.",
    ].join("\n"),
    // No name of its own for the sender (idempotencyKey): the claim above keeps the message to once a day. A second
    // claim could not be read while the first stands, and once the day is over the same message is a new one.
  });
  if (outcome === "refused") await letGoOnce(claim, own).catch((error) => console.error("letting go of a contact message's claim failed", error));
  if (outcome === "sent") await tellOnceSent(claim).catch((error) => console.error("marking a contact message as sent failed", error));
  // Filed in the studio's inbox too (lib/inbox.ts), so it can be answered there with the rest.
  if (outcome === "sent") await fileContact({ store, email, name, text: message }).catch((error) => console.error("filing a contact message failed", error));
  // An answer that is not known (a timeout or a 5xx after which the message may have been accepted) is never told as a
  // failure: the message may already be with the creator, and sending it again within its claim's day sends
  // nothing twice (board #5285, row #2649: Claude 5's MÉDIO on #2649).
  return outcome === "sent" ? "sent" : outcome === "uncertain" ? "uncertain" : "error";
}
