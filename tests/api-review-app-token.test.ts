/**
 * tooling/api-review/app_token.py, which asks GitHub for a short token of the reviewers' GitHub App: its own tests,
 * tooling/api-review/test_app_token.py, with a key made for them and a GitHub of their own on this machine.
 */
import { spawnSync } from "node:child_process";
import { done, is, part } from "./check";

part("the program's own tests");
// With a proxy that takes nothing, which the tests may not depend on.
const proxies = Object.fromEntries(["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"].map((name) => [name, "http://127.0.0.1:9"]));
const env = { ...process.env, ...proxies, NO_PROXY: "", no_proxy: "" };
const r = spawnSync("python3", ["tooling/api-review/test_app_token.py"], { encoding: "utf8", timeout: 120_000, env });
const total = /(\d+) checks, all passing\./.exec(r.stdout ?? "")?.[1];
is("test_app_token.py passes", r.status === 0 && Boolean(total), true);
if (!(r.status === 0 && total)) console.log(`${r.stdout ?? ""}${r.stderr ?? ""}`.slice(-4000) + (r.error ? `\n${r.error.message}` : ""));
is("and runs at least 21 checks", Number(total ?? 0) >= 21, true);

done();
