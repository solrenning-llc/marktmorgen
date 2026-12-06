/**
 * The outside-review program (tooling/outside-review/, AGENTS.md rules RA (c) and (e)): its own tests run here, in CI, and
 * the reviewed SHA-256 of review.py and of sandbox.py, which runs the reviewer's tests, are kept in
 * tooling/outside-review/review.sha256 and sandbox.sha256. Every run record published on a PR gives
 * the SHA-256 of the program that ran, so a reader compares it with this file. Changing the program without updating the
 * hash file fails this test, so every change goes through a reviewed PR.
 * The program's tests replay canned replies on a throwaway git repository: no API is called and nothing real is touched.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { done, is, part } from "./check";

const program = readFileSync("tooling/outside-review/review.py");
const hash = createHash("sha256").update(program).digest("hex");

part("the reviewed SHA-256");
is("tooling/outside-review/review.sha256 is review.py's SHA-256", readFileSync("tooling/outside-review/review.sha256", "utf8"), `${hash}  review.py\n`);
const sandbox = readFileSync("tooling/outside-review/sandbox.py");
is("tooling/outside-review/sandbox.sha256 is sandbox.py's SHA-256", readFileSync("tooling/outside-review/sandbox.sha256", "utf8"),
  `${createHash("sha256").update(sandbox).digest("hex")}  sandbox.py\n`);

part("the program never reads a key");
// The key is added by the session's network (RA (d): no agent reads, copies or writes it). The program sends a fixed
// placeholder and reads no environment variable at all.
is("review.py sends only the placeholder bearer", /"Authorization": "Bearer placeholder"/.test(program.toString()), true);
is("review.py reads no environment variable", /os\.environ|getenv/.test(program.toString()), false);
// The test runs with an empty environment: only a fixed PATH, HOME, LANG and TMPDIR, never the session's variables (RA (e)).
is("sandbox.py reads no environment variable", /os\.environ|getenv/.test(sandbox.toString()), false);
is("sandbox.py starts the test with an empty environment", /"env", "-i",/.test(sandbox.toString()), true);

part("the program's own tests");
const r = spawnSync("python3", ["tooling/outside-review/test_review.py"], { encoding: "utf8", timeout: 300_000 });
const total = /(\d+) checks, all passing\./.exec(r.stdout ?? "")?.[1];
is("test_review.py passes", r.status === 0 && Boolean(total), true);
if (!(r.status === 0 && total)) console.log(`${r.stdout ?? ""}${r.stderr ?? ""}`.slice(-4000));
is("and runs at least 120 checks", Number(total ?? 0) >= 120, true);

done();
