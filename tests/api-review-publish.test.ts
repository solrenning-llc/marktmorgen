/**
 * tooling/api-review/publish.py, which posts the comments of one run of the outside review by API on its PR (AGENTS.md,
 * RA (c)): its own tests, tooling/api-review/test_publish.py, against a GitHub of their own on this machine.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { done, is, part } from "./check";

part("the process that publishes and the one that reviews never hold each other's key");
const program = readFileSync("tooling/api-review/publish.py", "utf8");
is(
  "publish.py reads one environment variable, GITHUB_TOKEN",
  program.match(/os\.environ\S*|getenv\S*/g),
  ['os.environ.get("GITHUB_TOKEN"),'],
);
is("and its requests go to GitHub's API alone", program.match(/https?:\/\/[^"\s]*/g), ["https://api.github.com"]);

part("the program's own tests");
const r = spawnSync("python3", ["tooling/api-review/test_publish.py"], { encoding: "utf8", timeout: 120_000 });
const total = /(\d+) checks, all passing\./.exec(r.stdout ?? "")?.[1];
is("test_publish.py passes", r.status === 0 && Boolean(total), true);
if (!(r.status === 0 && total)) console.log(`${r.stdout ?? ""}${r.stderr ?? ""}`.slice(-4000) + (r.error ? `\n${r.error.message}` : ""));
is("and runs at least 35 checks", Number(total ?? 0) >= 35, true);

done();
