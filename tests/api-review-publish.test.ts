/**
 * tooling/api-review/publish.py, which posts the comments of one run of the outside review by API on its PR (AGENTS.md,
 * RA (c)): its own tests, tooling/api-review/test_publish.py, against a GitHub of their own on this machine.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { done, is, part } from "./check";

part("the program that publishes asks for no key but its own");
const program = readFileSync("tooling/api-review/publish.py", "utf8");
is(
  "publish.py reads one environment variable, GITHUB_TOKEN",
  program.match(/os\.environ\S*|getenv\S*/g),
  ['os.environ.get("GITHUB_TOKEN"),'],
);
is("and its requests go to GitHub's API alone", program.match(/https?:\/\/[^"\s]*/g), ["https://api.github.com"]);

part("the program's own tests");
// With a proxy that takes nothing and a temporary folder of a long name, neither of which the tests may depend on.
const folder = mkdtempSync(join(tmpdir(), "publish-"));
const long = join(folder, "l".repeat(120));
mkdirSync(long);
const proxies = Object.fromEntries(["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"].map((name) => [name, "http://127.0.0.1:9"]));
const env = { ...process.env, ...proxies, NO_PROXY: "", no_proxy: "", TMPDIR: long };
const r = spawnSync("python3", ["tooling/api-review/test_publish.py"], { encoding: "utf8", timeout: 120_000, env });
rmSync(folder, { recursive: true, force: true });
const total = /(\d+) checks, all passing\./.exec(r.stdout ?? "")?.[1];
is("test_publish.py passes", r.status === 0 && Boolean(total), true);
if (!(r.status === 0 && total)) console.log(`${r.stdout ?? ""}${r.stderr ?? ""}`.slice(-4000) + (r.error ? `\n${r.error.message}` : ""));
is("and runs at least 103 checks", Number(total ?? 0) >= 103, true);

done();
