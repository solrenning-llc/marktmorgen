import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
const root = process.cwd();
const { testAliases, testEnvironment } = await import(join(root, "tests/test-config.mjs"));
let bad = 0;
for (const f of process.argv.slice(2)) {
  const dir = mkdtempSync(join(tmpdir(), "t1-")), out = join(dir, "b.cjs");
  await build({ entryPoints: [join(root, "tests", f)], bundle: true, platform: "node", format: "cjs", outfile: out, alias: testAliases(f, root, join(root, "tests")), logLevel: "error", external: ["esbuild"] }).catch(e => { console.log("BUILD", f, e.message); bad++; });
  try { const o = execFileSync("node", [out], { cwd: root, env: testEnvironment(process.env), encoding: "utf8", maxBuffer: 1e8 }); console.log(f, o.trim().split("\n").filter(l => /^# (pass|fail|tests)/.test(l)).join(" ")); }
  catch (e) { bad++; console.log(f, "FAILED", (e.stdout || "").split("\n").filter(l => !/^ *(ok|PASS)/.test(l)).slice(0, 80).join("\n")); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}
process.exit(bad ? 1 : 0);
