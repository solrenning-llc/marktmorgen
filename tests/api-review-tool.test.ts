/**
 * The outside-review program by API (tooling/api-review/, AGENTS.md rule RA (c)): its own tests run here, in CI, and the
 * reviewed SHA-256 of review.py is kept in tooling/api-review/review.sha256. Changing the program without updating the
 * hash file fails this test, so every change goes through a reviewed PR.
 * For now review.py holds the read-only copies, the diff, the read tools, the requests, the form of the answers and the
 * reading of the text, the tool calls, the reasoning and the cost of one call's streamed reply, and the sending of one
 * call by a child process that its deadline ends, the request to the API with the status of its reply, and one turn's
 * call to the model, each attempt in the record with its cost or with its cost unknown, and the count of what a run
 * spends, an attempt whose cost is unknown at the most its call could cost, or at the cost its reply said when that is
 * more, and the run's point of check before every
 * attempt (RunCheck); the fetch of the model's public price listing (fetch_listing); and the read tools as the model
 * gets them, with the answer to each call and to each round of calls (tool_decls, answer_call and answer_calls); the
 * check of the links of a copy a test runs in (links_step) and the commands of a test run, chosen by the file's name,
 * with their launcher (test_steps); and the limit notices, read from their file (limit_notice); and one review's turns, from its request to its answer, with
 * the read tools, the limit notice and the answer asked for again (run_turns); and the fields of a run's record, read
 * from what run_turns gave and left (run_record), also of a run that run_turns left before it made its point of
 * check (unstarted_result), with the run's comments for the PR (record_comments); one complete
 * review, from the commits to its record and comments (review_full); and the command line, which writes them to
 * stdout as one JSON text (main and run_json); and what the model gets of a test's output, its end and the lines that
 * report a failure (output_end and fail_lines); and the copy a test runs in, with the files the model writes and
 * copies (make_test_copy and put_files); and the limits of a test's run (RunGroup, folder_bytes and
 * run_limited); and the isolated command of one step, as a user with no privileges and nothing to write but its
 * own folder and an empty /dev/shm (isolated, launch and own_copy); and the run_test tool, with what the model is given and each run's record
 * (TestRuns), and how it is offered to the model, with revisado/ (Tools, tool_decls and answer_call). The program's
 * tests run them on throwaway git repositories and folders,
 * on fake replies and on local servers on the loopback, with no network outside this machine: nothing real is touched.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { done, is, part } from "./check";
import { runShare, SHARES } from "./api-review-share";

const program = readFileSync("tooling/api-review/review.py");
const hash = createHash("sha256").update(program).digest("hex");

part("the reviewed SHA-256");
is("tooling/api-review/review.sha256 is review.py's SHA-256", readFileSync("tooling/api-review/review.sha256", "utf8"), `${hash}  review.py\n`);

part("the program never reads a key");
// The key is added by the network the program runs in (RA (d): no agent reads, copies or writes it). The program's own
// code names no environment variable, so it reads no key from one. (The libraries it imports read their own settings,
// such as PATH.)
is("review.py's own code names no environment variable", /os\.environ|getenv/.test(program.toString()), false);

part("the program's own tests, share 1 of 4");
// Shares 2 to 4 run in tests/api-review-tool-2.test.ts to -4 (#5817, #6068). The four files sort next to each other, so
// CI's TEST_SHARD, which deals the sorted files out in turn to four jobs, gives each job one of them.
const files = readdirSync("tests").filter((f) => f.endsWith(".test.ts")).sort();
const first = files.indexOf("api-review-tool-2.test.ts");
is("the four shares' files sort next to each other", files.slice(first, first + SHARES), ["api-review-tool-2.test.ts", "api-review-tool-3.test.ts", "api-review-tool-4.test.ts", "api-review-tool.test.ts"]);
runShare(1, 988);

done();
