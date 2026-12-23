/**
 * tooling/api-review/server, which installs the reviewers' server: the tests of it that need no server,
 * tooling/api-review/server/test_server.py.
 */
import { spawnSync } from "node:child_process";
import { done, is, part } from "./check";

part("the program's own tests");
const r = spawnSync("python3", ["tooling/api-review/server/test_server.py"], { encoding: "utf8", timeout: 120_000 });
const total = /(\d+) checks, all passing\./.exec(r.stdout ?? "")?.[1];
is("test_server.py passes", r.status === 0 && Boolean(total), true);
if (!(r.status === 0 && total)) console.log(`${r.stdout ?? ""}${r.stderr ?? ""}`.slice(-4000) + (r.error ? `\n${r.error.message}` : ""));
is("and runs at least 13 checks", Number(total ?? 0) >= 13, true);

done();
