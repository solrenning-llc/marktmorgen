/**
 * tooling/api-review/steps.py, which decides what the outside review by API owes a PR next (AGENTS.md, RA and DC): its
 * own tests, tooling/api-review/test_steps.py.
 */
import { spawnSync } from "node:child_process";
import { done, is, part } from "./check";

part("the program's own tests");
const r = spawnSync("python3", ["tooling/api-review/test_steps.py"], { encoding: "utf8", timeout: 60_000 });
const total = /(\d+) checks, all passing\./.exec(r.stdout ?? "")?.[1];
is("test_steps.py passes", r.status === 0 && Boolean(total), true);
if (!(r.status === 0 && total)) console.log(`${r.stdout ?? ""}${r.stderr ?? ""}`.slice(-4000) + (r.error ? `\n${r.error.message}` : ""));
is("and runs at least 54 checks", Number(total ?? 0) >= 54, true);

done();
