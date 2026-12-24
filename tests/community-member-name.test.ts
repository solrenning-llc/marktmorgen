/**
 * What one member's browser is told about another never leads back to their address (#4589; lib/member-name.ts).
 *
 * A member's key is a plain hash of their address, the same in every store. The community handed it out: in the
 * room's messages, in the address of every "Message" link, in the forms of a conversation and in the keys React sends
 * with a list. Anyone with an address in mind could check it against a member who goes by a nickname.
 *
 * Every page and answer a member gets is made here by the real code, and everything it would send to their browser is
 * read: the text, the attributes, the list keys and the whole of what a client component is given. Real routes over
 * the in-memory Redis; synthetic records only. Not checked: the bytes Next.js itself writes.
 */
import { NextRequest } from "next/server";
import type { ReactElement, ReactNode } from "react";
import ChatPage from "@/app/[handle]/community/chat/page";
import LeaderboardPage from "@/app/[handle]/community/leaderboard/page";
import MembersPage from "@/app/[handle]/community/members/page";
import ThreadPage from "@/app/[handle]/community/messages/[pair]/page";
import MessagesPage from "@/app/[handle]/community/messages/page";
import NotificationsPage from "@/app/[handle]/community/notifications/page";
import FeedPage from "@/app/[handle]/community/page";
import PostPage from "@/app/[handle]/community/post/[post]/page";
import SearchPage from "@/app/[handle]/community/search/page";
import { GET as news } from "@/app/api/store/community/chat/new/route";
import { GET as chat, POST as say } from "@/app/api/store/community/chat/route";
import { POST as message } from "@/app/api/store/community/messages/route";
import { roomPass } from "@/lib/chat-pass";
import { CREATOR, addComment, createPost, freshConfig, memberKey, pressLike, readConfig, saveConfig, type Member } from "@/lib/community";
import { say as sayIn } from "@/lib/community-chat";
import { conversationsOf, pairOf, parseDmSetting, send } from "@/lib/community-dm";
import { indexMember } from "@/lib/community-index";
import { tell } from "@/lib/community-notify";
import { mintPass, passCookieName } from "@/lib/learn";
import { memberName, otherNamed, pairName } from "@/lib/member-name";
import { addProduct, claimHandle, ensureListId, ensureStatsId, ensureStoreId, setCommunity, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { answering } from "./security/next-headers";
import { done, is, part } from "./check";

process.env.NIMBUS_DATA_KEY = "member-name-key-32-characters-long";
process.env.UPSTASH_REDIS_REST_URL ??= "http://stub";
globalThis.fetch = (async () => new Response(JSON.stringify({ object: "list", data: [], has_more: false }), { status: 200 })) as typeof fetch;

const CLUB = "club@member-name.example";
const ANA = "ana@member-name.example";
const OWL = "night.owl@member-name.example";
const FIA = "fia@member-name.example";
const ROOM_B = "b".repeat(32);

/** Everything a browser is sent of a page: text, attributes, list keys, and what client components are given. */
async function sent(node: ReactNode | Promise<ReactNode>): Promise<string> {
  const out: string[] = [];
  const walk = async (raw: unknown): Promise<void> => {
    const one = await raw;
    if (one === null || one === undefined || typeof one === "boolean" || typeof one === "function") return;
    if (typeof one !== "object") {
      out.push(String(one));
      return;
    }
    if (Array.isArray(one)) {
      for (const item of one) await walk(item);
      return;
    }
    if (!("props" in one)) {
      out.push(JSON.stringify(one));
      return;
    }
    const element = one as ReactElement<Record<string, unknown>>;
    if (element.key !== null) out.push(element.key);
    if (typeof element.type === "function") {
      let drawn: unknown;
      const log = console.error;
      try {
        console.error = () => {};
        drawn = await (element.type as (props: unknown) => unknown)(element.props);
      } catch {
        // It asks React for state: a client component, sent everything it is given.
        for (const value of Object.values(element.props)) await walk(value);
        return;
      } finally {
        console.error = log;
      }
      await walk(drawn);
      return;
    }
    for (const value of Object.values(element.props)) await walk(value);
  };
  await walk(node);
  return out.join("\n");
}

async function main(): Promise<void> {
  redis.clear();
  const made = await claimHandle(CLUB, "membernameclub", "Member Name Club", "");
  if (!made.ok) throw new Error("no store");
  await ensureStatsId(CLUB);
  await ensureStoreId(CLUB);
  await ensureListId(CLUB);
  await setSubscription(CLUB, { customerId: "cus_MemberName01", subscriptionId: "sub_MemberName01", active: true, tier: "creator", period: paidPeriod() });
  const ticket = await addProduct(CLUB, "Club pass", "", "0", null);
  if (!ticket.ok) throw new Error("no product");
  await setCommunity(CLUB, true);
  const club: Store = (await storeForEmail(CLUB))!;
  const id = club.community!.id;
  const dm = parseDmSetting({ on: true, between: true, ask: true });
  const room = { on: true, slow: 0, links: true, creatorOnly: false };
  await saveConfig(id, { ...freshConfig(club.name), access: [ticket.product.id], dm, chat: room });
  const config = (await readConfig(id))!;

  const join = async (email: string, n: string, at: number) => {
    const k = memberKey(email);
    const member = { k, e: email, n, h: n.toLowerCase(), dir: true, mail: false, at, seen: at, muted: false, removed: false, t: "", q: [], qa: 0, qq: [], s: [] } satisfies Member;
    await redis.pipeline([
      ["SET", `nl:cm:${id}:ok:${k}`, JSON.stringify({ v: 1, ok: true })],
      ["SET", `nl:cm:${id}:h:${k}`, JSON.stringify({ v: config.v, ids: [ticket.product.id], held: [ticket.product.id] })],
      ["HSET", `nl:cm:${id}:m`, k, JSON.stringify(member)],
      ["ZADD", `nl:cm:${id}:dir`, at, k],
    ]);
    await indexMember(id, member);
    return k;
  };
  const ana = await join(ANA, "Ana", 1);
  const owl = await join(OWL, "Nightowl", 2);
  const fia = await join(FIA, "Fia", 3);
  const gil = await join("gil@member-name.example", "Gil", 4);
  const cookie = `${passCookieName(club)}=${await mintPass(club, ANA, "all")}`;

  // Nightowl posts, answers, talks in the room, writes to Ana and is written to; Fia asks to write to Ana.
  const post = await createPost(id, { space: config.spaces[0].id, author: owl, title: "Sourdough", text: "Flour and water.", img: null, kind: "post", poll: null }, club);
  if (!post.ok) throw new Error("no post");
  const comment = await addComment(id, post.post.id, { author: owl, text: "And salt.", parent: "" }, club);
  await pressLike(id, post.post.id, null, fia, owl, club, club);
  await sayIn(id, room, owl, false, "Sourdough tonight", "Nightowl");
  await sayIn(id, room, CREATOR, true, "Sourdough, welcome", club.name);
  await sayIn(ROOM_B, room, owl, false, "The other room", "Nightowl");
  await send(id, { ...dm, ask: false }, owl, ana, "Sourdough starter?", club);
  await send(id, dm, fia, ana, "Hello from Fia", club);
  await tell(id, [ana], { kind: "mention", post: post.post.id, comment: "", by: owl, words: "Sourdough" }, club);
  is("control: the comment, the talk and the request are there", [comment.ok, (await conversationsOf(id, ana)).length >= 1], [true, true]);

  const raw = [owl, fia, gil];
  const found = (text: string) => raw.filter((key) => text.includes(key));
  const request = (path: string, init: { method?: string; body?: BodyInit; json?: boolean } = {}) =>
    new NextRequest(`https://marktmorgen.com${path}`, { method: init.method ?? "GET", headers: { cookie, host: "marktmorgen.com", ...(init.json ? { "content-type": "application/json" } : {}) }, ...(init.body ? { body: init.body } : {}) });
  const params = <T extends object>(more: T) => Promise.resolve({ handle: "@membernameclub", ...more });
  const query = (more: Record<string, string> = {}) => Promise.resolve(more);
  const draw = async (page: () => Promise<ReactNode>) => {
    answering(request("/@membernameclub/community"));
    try {
      return await sent(page());
    } catch (error) {
      return error instanceof Error ? error.message : "failed";
    }
  };

  part("Every page of the community a member can open");
  const talk = pairName(id, ana, owl);
  const pages: [string, () => Promise<ReactNode>, string][] = [
    ["the feed", () => FeedPage({ params: params({}), searchParams: query() } as never), "Sourdough"],
    ["a post", () => PostPage({ params: params({ post: post.post.id }), searchParams: query() } as never), "And salt."],
    ["the room", () => ChatPage({ params: params({}) } as never), "Sourdough tonight"],
    ["the members", () => MembersPage({ params: params({}), searchParams: query() } as never), talk],
    ["a search for a member", () => SearchPage({ params: params({}), searchParams: query({ q: "nightowl", k: "member" }) } as never), talk],
    ["a search in the room", () => SearchPage({ params: params({}), searchParams: query({ q: "sourdough", k: "room" }) } as never), "Sourdough tonight"],
    ["a search in one's messages", () => SearchPage({ params: params({}), searchParams: query({ q: "sourdough", k: "dm" }) } as never), talk],
    ["one's messages, with a request to answer", () => MessagesPage({ params: params({}), searchParams: query() } as never), pairName(id, ana, fia)],
    ["a conversation", () => ThreadPage({ params: params({ pair: talk }), searchParams: query() } as never), "Sourdough starter?"],
    ["a request opened", () => ThreadPage({ params: params({ pair: pairName(id, ana, fia) }), searchParams: query() } as never), "Hello from Fia"],
    ["the leaderboard", () => LeaderboardPage({ params: params({}), searchParams: query() } as never), "Nightowl"],
    ["the notices", () => NotificationsPage({ params: params({}), searchParams: query() } as never), "Nightowl"],
  ];
  for (const [name, page, shows] of pages) {
    const text = await draw(page);
    is(`${name}: drawn`, text.includes(shows) ? "drawn" : text.slice(0, 200), "drawn");
    is(`${name}: no member's key`, found(text), []);
  }

  part("Every answer the room gives");
  const answers: [string, () => Promise<Response>][] = [
    ["what is new, asked as oneself", () => chat(request("/api/store/community/chat?handle=membernameclub&since=0"))],
    ["what is new, asked with the room's pass", () => news(request(`/api/store/community/chat/new?c=${id}&p=${roomPass(id)}&s=0`))],
    ["a message said", () => say(request("/api/store/community/chat", { method: "POST", json: true, body: JSON.stringify({ handle: club.handle, action: "say", text: "Good evening" }) }))],
  ];
  for (const [name, ask] of answers) {
    const response = await ask();
    const text = await response.text();
    is(name, [response.status, found(text), text.includes(ana)], [200, [], false]);
  }
  const page = (await (await chat(request("/api/store/community/chat?handle=membernameclub&since=0"))).json()) as { messages: { a: string }[]; names: Record<string, string> };
  is("each author still has a name to be shown by, the creator as the creator", page.messages.slice(0, 2).map((m) => [m.a === CREATOR, page.names[m.a]]), [[false, "Nightowl"], [true, "Member Name Club"]]);
  const other = (await (await news(request(`/api/store/community/chat/new?c=${ROOM_B}&p=${roomPass(ROOM_B)}&s=0`))).json()) as { messages: { a: string }[] };
  is("the same person in another community has another name", other.messages[0].a === page.messages[0].a, false);

  part("A guessed address leads nowhere");
  const guess = pairOf(memberName(id, ana), owl);
  is("a member's key in the address shows nobody's name", (await draw(() => ThreadPage({ params: params({ pair: guess }), searchParams: query() } as never))).includes("Nightowl"), false);
  is("an address made of two keys is no conversation", await draw(() => ThreadPage({ params: params({ pair: pairOf(ana, owl) }), searchParams: query() } as never)), "REDIRECT /@membernameclub/community/messages?n=gone");

  part("Writing and answering by the name");
  const act = async (fields: Record<string, string>) => {
    const form = new FormData();
    for (const [name, value] of Object.entries({ handle: club.handle, ...fields })) form.set(name, value);
    const to = new URL((await message(request("/api/store/community/messages", { method: "POST", body: form }))).headers.get("location")!);
    return [to.pathname.replace("/@membernameclub/community/messages", ""), to.searchParams.get("n")];
  };
  is("a message is sent, and the way back carries the name", await act({ action: "send", pair: talk, text: "Yes, take some" }), [`/${talk}`, "dmsent"]);
  is("it is in the conversation", (await conversationsOf(id, ana)).some((c) => JSON.stringify(c).includes("Yes, take some")), true);
  is("a request is accepted", await act({ action: "accept", pair: pairName(id, ana, fia) }), [`/${pairName(id, ana, fia)}`, "dmaccepted"]);
  await send(id, dm, gil, ana, "Hello from Gil", club);
  const gilAgain = async () => {
    const result = await send(id, dm, gil, ana, "Hello again", club);
    return result.ok ? "sent" : result.reason;
  };
  is("a request is declined, and its writer is turned down from then on", [await act({ action: "decline", pair: pairName(id, ana, gil) }), await gilAgain()], [["", "dmdeclined"], "declined"]);
  is("until they are let write again", [await act({ action: "unblock", pair: pairName(id, ana, gil) }), await gilAgain()], [["", "dmunblocked"], "sent"]);
  is("a form from before the names writes nothing", await act({ action: "send", to: owl, text: "Old form" }), ["", "gone"]);
  is("nor does an address of two keys, whatever is asked", [await act({ action: "send", pair: pairOf(ana, owl), text: "Old" }), await act({ action: "decline", pair: pairOf(ana, owl) }), await act({ action: "unblock", pair: pairOf(ana, owl) })], [["", "gone"], ["", "gone"], ["", "gone"]]);

  part("The name itself");
  is("a name leads back to its key, only here and only for somebody in the pair", [otherNamed(id, talk, ana) === owl, otherNamed(id, talk, owl) === ana, otherNamed(id, talk, fia), otherNamed(ROOM_B, talk, ana)], [true, true, "", ""]);
  is("the creator is known as the creator", [memberName(id, CREATOR), otherNamed(id, pairName(id, ana, CREATOR), ana)], [CREATOR, CREATOR]);
  is("what is not a pair of names is nobody", ["", "a.b", `${talk}.x`, talk.toUpperCase()].map((pair) => otherNamed(id, pair, ana)), ["", "", "", ""]);
  const refused = (run: () => string) => {
    try {
      return run();
    } catch {
      return "refused";
    }
  };
  is("what is not a key is never named", ["night.owl@member-name.example", owl + owl].map((key) => refused(() => memberName(id, key))), ["refused", "refused"]);
  delete process.env.NIMBUS_DATA_KEY;
  delete process.env.STRIPE_SECRET_KEY;
  is("with no secret nobody is named", refused(() => memberName(id, owl)), "refused");
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
