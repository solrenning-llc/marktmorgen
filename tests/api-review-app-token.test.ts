/**
 * tooling/api-review/app_token.py, which asks GitHub for a short token of the reviewers' GitHub App: its own tests,
 * tooling/api-review/test_app_token.py, with a key made for them and a GitHub of their own on this machine.
 */
import { spawnSync } from "node:child_process";
import { done, is, part } from "./check";

part("the program's own tests");
const r = spawnSync("python3", ["tooling/api-review/test_app_token.py"], { encoding: "utf8", timeout: 120_000 });
const total = /(\d+) checks, all passing\./.exec(r.stdout ?? "")?.[1];
is("test_app_token.py passes", r.status === 0 && Boolean(total), true);
if (!(r.status === 0 && total)) console.log(`${r.stdout ?? ""}${r.stderr ?? ""}`.slice(-4000) + (r.error ? `\n${r.error.message}` : ""));
is("and runs at least 18 checks", Number(total ?? 0) >= 18, true);

done();
