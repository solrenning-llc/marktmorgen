# Outside review by API

The program of AGENTS.md rule RA (c): one complete review, or one conference (rule DC (e)), of one PR by one outside
model, called through the OpenRouter API. The reviewer reads two copies of the repository, the PR's head and its base,
through three read-only tools. It has no internet, and it runs nothing. The copies are written from git's own tree, so
every tracked file is there as committed, whatever `.gitattributes` says about exports, and only tracked files are there:
a tracked `node_modules/` is read like any other folder, and `.git` never. The diffs in the request ignore
`.gitattributes` too: no external diff, no text conversion, and every file shown as text.

- `review.py` builds the request from the reviewed text, runs the review and writes the run record.
- `publish.py` turns the record into the PR comments of RA (c) and DC (g). It writes the texts only; it does not post them.
- `review.sha256` is the reviewed SHA-256 of `review.py`. Every record published on a PR gives the SHA-256 of the
  program that ran, so a reader can compare the two. `tests/outside-review-tool.test.ts` fails when the program changes
  without this file.
- `test_review.py` holds the program's tests. They replay canned replies (`--fake`) on a throwaway git repository, so
  no API is called. CI runs them through `tests/outside-review-tool.test.ts`.

## The key

The program never reads a key. It sends `Bearer placeholder`, and the session's network adds the key on the way out
(RA (d): no agent reads, copies or writes the key's value). The key's own spending limit, set by the owner, is the hard
limit; a refused call ends the run with no answer, and the run is still published.

## A complete review

```bash
python3 -I tooling/outside-review/review.py full --git . --pr 5600 \
  --head <40-character head> --base <40-character base> \
  --model openai/gpt-6.1-terra \
  --provider '{"order":["openai/flex","openai"],"allow_fallbacks":false,"data_collection":"deny"}' \
  --max-tokens 64000 --budget 0.60 --max-turns 25 --out <folder> --label terra-5600-full
```

The request is `docs/outside-review-api-full-request.md`, with its markers filled. `{{ROUNDS}}` is `--max-turns` minus
one, and the diff from the base to the head goes in last, so nothing inside the diff is ever taken for a marker.

## A conference

```bash
python3 -I tooling/outside-review/review.py conference --git . --pr 5600 \
  --head <current head> --reviewed <reviewed head> --base <base> \
  --review completa:<head of the review>=<file> --review 'conferencia!<why it did not count>:<head>=<file>' \
  --answer <file with the author's answer, as published> \
  --model ... --provider ... --max-tokens ... --budget ... --max-turns ... --out <folder> --label <name>
```

The request is `docs/outside-review-api-conference-request.md`. Its markers are filled, and its four blocks are pasted
as they are: every review and conference by this reviewer, oldest first, the author's answer, the diff from the base to
the reviewed head and the diff from the reviewed head to the current head. A run that did not count is passed with
`!<why>` and is marked in the request with its reason. A focal review (RV (a)) is passed as
`focal:<head>=<file>`, with no closing lines required. Every text is pasted as written, spaces and line breaks included.
The reviewed head is the head of this reviewer's last run that counted (DC, "Quatro termos").

## The ceilings

A run needs both ceilings, `--budget` (a finite number of US dollars) and `--max-turns`. Before each call, the program sends the limit
notice of `docs/outside-review-api-limit-notices.md` if more than 85% of the budget is spent or if this is the last turn.
The run is then recorded as cut by `budget` or by `turns`. If the model still calls a tool after the notice, the calls
are refused, and one more call is sent with no tools, which counts as one more turn. A final reply cut by the token limit is recorded as cut by `tokens`.

The form of the answer is checked, line by line as written. A complete review ends with its three closing lines, and a
conference starts with the line `Conferência do PR #N no head <sha>` and ends with its five closing lines, with no blank
line between them, no space around them and at most one line break after them. A CRLF line end is read as a line end. An answer out of form is asked for again,
twice at most, and the last one is the answer. A READY counts only for a run that ended by itself and is in form.

## The output

Each run writes these files to `--out`. A run never overwrites another run's record: a new run takes a new `--label`.
- `<label>-request.md`: the request sent.
- `<label>-answer.md`: the reviewer's final text.
- `<label>-messages.json`: the whole conversation.
- `<label>-log.jsonl`: one line per call, with the API's call identifiers, the usage and the retries.
- `<label>-run.json`: the record, with the SHA-256 of the request, the answer and the program, the cost and how the run
  ended.

A run that failed (an API error, a refused key, empty replies, an unexpected error) still writes its record, with
`ended: failed`, the reason in `failure`, and the turns and requests for the form it had counted. If the reviewer wrote an answer before the failure, the last one is kept as
the answer and published, and the record says why the run failed. With no answer, `publish.py` writes only the record
comment, which says there was no answer and why. An empty reply is paid for and counts as a turn: the next turn tries
again, under the same ceilings and with the limit notice; three in a row, or an empty concluding reply, end the run. The run's trees folder, `<label>-trees`, must not exist: a folder already there is never removed.

The label is taken when the run starts: `<label>-run.json` is created at once, so a second run with the same label is
refused before it writes anything. A stream that breaks, or ends with neither its end mark nor an end reason, after a
generation began was, or may have been, paid for, so it is never sent again: it is recorded as a cut empty reply, with its
cost; if its cost never came, the run stops, and the record says the cost is incomplete (`cost_complete: false`), which
the published record shows as a lower bound. Only a request that brought no generation data is tried again. The record
gives the SHA-256 of the program as loaded, and says if the file changed during the run.

```bash
python3 -I tooling/outside-review/publish.py <folder> <label> "GPT-6.1 Terra (OpenAI)" "Claude 2, sessão \"revisores\""
```

## The review with tests (RA (e))

`--tests N` gives the reviewer a fourth tool, `run_test`, that runs one test file at most N times in all, and uses the
requests with tests, `docs/outside-review-api-full-request-tests.md` and
`docs/outside-review-api-conference-request-tests.md`, with `{{RUNS}}` or `@@RUNS@@` set to N. A conference with tests
also gets a third copy, `revisado/`: the repository at the reviewed head.

`sandbox.py` runs each test in a throwaway copy of one tree, as an unprivileged user, in an empty network namespace,
with an empty environment, and with time, memory, process, file-size and disk limits; every process the run leaves is
killed at the end. The copy leaves out `.git`, and its root `node_modules` is the installed one, linked in; a
`node_modules` tracked deeper in the tree is copied like any other folder. The command is chosen by the file's name,
never written by the model. The record lists every run:
the tree, the file, the files written or copied, the exit codes and the SHA-256 of the output the reviewer saw. Annex
comments hold each file the reviewer wrote and each output. The record also gives the SHA-256 of `sandbox.py`, which a
reader compares with `sandbox.sha256`, its reviewed SHA-256; `tests/outside-review-tool.test.ts` fails when `sandbox.py`
changes without that file.

### The sandbox

`review.py --tests` runs as root, because it creates the namespace and the control groups. The test itself runs as the
user `ortest`. The machine is set up once, as root:

```bash
useradd --system --no-create-home --shell /usr/sbin/nologin ortest
```

```bash
install -d -m 0755 -o root -g root /var/tmp/ort
```

It also needs cgroup v1 with the `memory` and `pids` controllers, and `unshare`, `runuser`, `prlimit` and `timeout`.
`sandbox.ready()` says what is missing, and `review.py --tests` refuses to start without it. The sandbox checks in
`test_review.py` run only on such a machine. Elsewhere, CI included, the test output says they were not run.
