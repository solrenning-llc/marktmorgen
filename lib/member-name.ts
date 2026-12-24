import { createCipheriv, createDecipheriv } from "node:crypto";
import { CREATOR } from "@/lib/community";
import { otherIn, pairOf } from "@/lib/community-dm";
import { deriveKey } from "@/lib/secret-box";

/**
 * What one member's browser is told about another (#4589).
 *
 * Inside the server a member is known by their key, a plain hash of their address (lib/learn.ts emailKey), the same
 * in every store. Handed out, it let anyone with an address in mind check it against a member who goes by a nickname,
 * and follow one person from one community to another. So what leaves the server, in a page, a link or an answer, is
 * the member's name in this community: their key under a cipher whose secret only the server has, another in every
 * community. The server turns a name back into the key; nobody else can make one or read one. The creator is known.
 *
 * With no secret to derive from (lib/secret-box.ts) there is nothing safe to hand out, and it throws.
 */
const KEY = /^[0-9a-f]{32}$/;

/** A key is one 16-byte block, so one block of AES under the community's own secret is a one-to-one renaming of keys. */
function block(room: string, hex: string, make: typeof createCipheriv | typeof createDecipheriv): string {
  const secret = deriveKey(`community-member-name:${room}`);
  if (!secret || !KEY.test(hex)) throw new Error("a community member could not be named");
  const cipher = make("aes-256-cbc", secret, Buffer.alloc(16)).setAutoPadding(false);
  return Buffer.concat([cipher.update(hex, "hex"), cipher.final()]).toString("hex");
}

/** A member's name in this community, from their key. */
export const memberName = (room: string, key: string): string => (key === CREATOR ? CREATOR : block(room, key, createCipheriv));

const PAIR = /^(creator|[0-9a-f]{32})\.(creator|[0-9a-f]{32})$/;

/** The conversation between two people as its address and its forms say it. */
export const pairName = (room: string, a: string, b: string): string => pairOf(memberName(room, a), memberName(room, b));

/**
 * The key of the other person in a conversation's name, or "" when this person's own name here is not in it: a
 * stranger's, one of another community, or one kept from before the names. A made-up other half gives a key nobody
 * holds, which every reader and form takes as somebody who is not a member.
 */
export function otherNamed(room: string, pair: string, who: string): string {
  const other = PAIR.test(pair) ? otherIn(pair, memberName(room, who)) : "";
  return other === "" || other === CREATOR ? other : block(room, other, createDecipheriv);
}
