/**
 * lib/community-dm.ts send between two people who are members of the community, as its route has made sure by then: a
 * message is written only while the record of each is there (DM_SEND_IF_MEMBERS, #4672), and the creator has none. A
 * test about something else than that record gives them one here.
 */
import { CREATOR } from "@/lib/community";
import { send as sendPrivately } from "@/lib/community-dm";
import { store as redis } from "./redis-stub";

export const send: typeof sendPrivately = (id, setting, from, to, ...rest) => {
  for (const who of [from, to]) if (who !== CREATOR) redis.run(["HSETNX", `nl:cm:${id}:m`, who, "{}"]);
  return sendPrivately(id, setting, from, to, ...rest);
};
