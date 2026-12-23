/**
 * tooling/api-review/facts.py, which reads what steps.py needs to know of a PR from a run's record and the PR's comments: its
 * own tests, tooling/api-review/test_facts.py.
 */
import { spawnSync } from "node:child_process";
import { done, is, part } from "./check";

part("the program's own tests");
const r = spawnSync("python3", ["tooling/api-review/test_facts.py"], { encoding: "utf8", timeout: 60_000 });
const total = /(\d+) checks, all passing\./.exec(r.stdout ?? "")?.[1];
is("test_facts.py passes", r.status === 0 && Boolean(total), true);
if (!(r.status === 0 && total)) console.log(`${r.stdout ?? ""}${r.stderr ?? ""}`.slice(-4000) + (r.error ? `\n${r.error.message}` : ""));
is("and runs at least 24 checks", Number(total ?? 0) >= 24, true);

done();
