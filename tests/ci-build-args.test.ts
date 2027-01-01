/**
 * The heap that the CI build gives its processes, by platform (scripts/ci-build-args.mjs, ciBuildNodeEnvironment).
 * Without it, Next's type check ran out of memory at random on the hosted machines (#6230), and a change that took the
 * heap away would pass whenever the build happened to fit in Node's own.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { ciBuildNodeEnvironment } from "../scripts/ci-build-args.mjs";
import { done, is, part } from "./check";

part("the build is given the heap of its platform");
const source = readFileSync("scripts/ci-build.mjs", "utf8");
is("the build reads it from there", source.includes('import { ciBuildNodeEnvironment } from "./ci-build-args.mjs";'), true);
is("and hands it on", source.includes("...ciBuildNodeEnvironment(process.platform, process.env.NODE_OPTIONS),"), true);

const copy = readFileSync("tests/e2e/reviewed-mail-app.mjs", "utf8");
is("so does the copy of the site that the browser tests build with a mail service of their own", [
  copy.includes("import {ciBuildNodeEnvironment} from '../../scripts/ci-build-args.mjs';"),
  copy.includes("env:{...env,...ciBuildNodeEnvironment(process.platform,env.NODE_OPTIONS)}"),
], [true, true]);

part("macOS and Linux have one of their own, and keep the options already there");
for (const [platform, heap] of [["darwin", 4096], ["linux", 6144]] as const) {
  is(`${platform}`, ciBuildNodeEnvironment(platform), { NODE_OPTIONS: `--max-old-space-size=${heap}` });
  is(`${platform}, with an option already there`, ciBuildNodeEnvironment(platform, "--trace-warnings"), { NODE_OPTIONS: `--trace-warnings --max-old-space-size=${heap}` });
}
is("Windows keeps Node's own", ciBuildNodeEnvironment("win32"), {});
is("so does a name that is no platform", ciBuildNodeEnvironment("toString" as NodeJS.Platform), {});

part("a child of a child of the build has it");
const grandchild = [
  'import { spawnSync } from "node:child_process";',
  'const child = spawnSync(process.execPath, ["--input-type=module", "--eval", "import { getHeapStatistics } from \'node:v8\'; console.log(getHeapStatistics().heap_size_limit)"], { encoding: "utf8" });',
  "process.stdout.write(child.stdout);",
  "process.stderr.write(child.stderr);",
  "process.exitCode = child.status ?? 1;",
].join("\n");
for (const [platform, above] of [["darwin", 3], ["linux", 5]] as const) {
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", grandchild], {
    encoding: "utf8",
    // Without the options that this test itself was started with: a heap of their own would pass for the build's.
    env: { ...process.env, NODE_OPTIONS: undefined, ...ciBuildNodeEnvironment(platform) },
  });
  is(`${platform}: it ran`, [child.status, child.stderr], [0, ""]);
  is(`${platform}: its heap is above ${above} GiB`, Number(child.stdout.trim()) > above * 1024 ** 3, true);
}

done();
