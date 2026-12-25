/**
 * For tests about what people say to each other in a community and not about who is in it: whoever writes there, or is
 * written to, has their member record, as each of them has on the site (lib/community-member-write.ts). Imported for
 * its effect. A write by somebody deleted meanwhile is tests/community-words-after-deletion.test.ts.
 */
import { store as redis } from "./redis-stub";

const real = redis.pipeline.bind(redis);
redis.pipeline = (async (commands: (string | number)[][]) => {
  for (const [name, script, count, members, ...rest] of commands) {
    if (name !== "EVAL" || !String(script).startsWith("-- marktmorgen:community-member-write:")) continue;
    const words = rest.slice(Number(count) - 1);
    for (const who of words.slice(1, 1 + Number(words[0]))) {
      redis.run(["HSETNX", members, who, JSON.stringify({ k: who, e: `${String(who).slice(0, 12)}@example.com`, at: 1, removed: false, muted: false })]);
    }
  }
  return real(commands);
}) as typeof redis.pipeline;
