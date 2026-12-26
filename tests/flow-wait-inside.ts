/**
 * A pipeline's database commands as the cost lines price them: each command once and, for the two scripts priced with
 * what they send inside (lib/flow-limits.ts), every command the script can send inside its EVAL too: the wait counted
 * on a run (WAIT_IF_RUN; Claude 5 ibuF's LEVE on #5347: the inner HDEL, HGET and HSET of offAt were counted by no cost
 * line) and the park counted on a run (PARK_IF_RUN; Claude 5 icFoe's LEVE on #5347: SES_COUNTED_WAIT_COMMANDS_PER_TRY
 * prices its six inside). Counted from each script's own text, so a command added to it is priced at once.
 */
import { PARK_IF_RUN, WAIT_IF_RUN } from "@/lib/flow-runs";
import { takeDataCommands } from "@/lib/store-data";

const callsIn = (script: string) => (script.match(/redis\.call\(/g) ?? []).length;
/** Every redis.call in WAIT_IF_RUN: the most commands one wait counted sends inside its EVAL. */
export const WAIT_IF_RUN_INSIDE = callsIn(WAIT_IF_RUN);
/** Every redis.call in PARK_IF_RUN: the most commands one park counted sends inside its EVAL. */
export const PARK_IF_RUN_INSIDE = callsIn(PARK_IF_RUN);

/** The commands inside a script at the most: every redis.call in its text, less those of the way it does not take. */
function insideOf(script: string): number {
  if (script.startsWith("-- marktmorgen:flow-settle:")) {
    // One of its two ways: an attempt kept as uncertain, or closed (its line pushed, or taken back out when deferred).
    const [head, uncertain, closed] = script.split(/if ARGV\[1\] == "uncertain" then|\n {2}return 1\nend\n/);
    return callsIn(head) + Math.max(callsIn(uncertain), callsIn(closed) - 1);
  }
  // The store's data room, for one slot, at what lib/store-data.ts prices it (scripts/test_store_data_redis.py measures it).
  if (script.startsWith("-- marktmorgen:store-data:")) return takeDataCommands(1) - 1;
  return callsIn(script);
}

export function commandsOf(list: (string | number)[][]): number {
  return list.reduce((sum, command) => sum + 1 + (command[0] === "EVAL" ? insideOf(String(command[1])) : 0), 0);
}
