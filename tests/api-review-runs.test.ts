/**
 * tooling/api-review/runs.py, the runs of the reviewers' server (AGENTS.md, RA and DC): its own tests,
 * tooling/api-review/test_runs.py, with a repository and reviewers of their own on this machine.
 */
import { spawnSync } from "node:child_process";
import { done, is, part } from "./check";

part("the program's own tests");
const r = spawnSync("python3", ["tooling/api-review/test_runs.py"], { encoding: "utf8", timeout: 120_000 });
const total = /(\d+) checks, all passing\./.exec(r.stdout ?? "")?.[1];
is("test_runs.py passes", r.status === 0 && Boolean(total), true);
if (!(r.status === 0 && total)) console.log(`${r.stdout ?? ""}${r.stderr ?? ""}`.slice(-4000) + (r.error ? `\n${r.error.message}` : ""));
is("and runs at least 23 checks", Number(total ?? 0) >= 23, true);

done();
