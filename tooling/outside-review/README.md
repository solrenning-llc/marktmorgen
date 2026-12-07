# Outside review by API

The program of AGENTS.md rule RA (c): one complete review, or one conference (rule DC (e)), of one PR by one outside
model, called through the OpenRouter API. The reviewer reads two copies of the repository, the PR's head and its base,
through three read-only tools. It has no internet, and it runs nothing. The copies are written from git's own tree, so
every tracked file is there as committed, whatever `.gitattributes` says about exports, and only tracked files are there:
a tracked `node_modules/` is read like any other folder, and `.git` never. The diffs in the request follow no git
attribute and no user or system setting: no external diff, no text conversion, no size above which a file is taken as binary, and git decides by the content alone,
so a file with a NUL byte is shown as `Binary files ... differ` and a text file in full. Bytes that are not UTF-8 are
shown as U+FFFD, with a note at the end of the diff. A repository whose own `info/attributes` sets any attribute is
refused; one with only blank lines and comments there is not. Every submodule change is shown, whatever the repository's
settings say, and no replacement object (`git replace`) is ever followed, in the diffs or in the copies: both are of the
commits named. In the copies, a submodule is an empty folder: its change is seen only in the diff. A file named like
a commit never makes the diff ambiguous. Each file is copied from git in parts, so a large file takes no more memory
than a part.

The tool `search` returns every matching line, as `"<file>":<line number>:<text>`, the file name as a JSON string, so a
name holding `:` or a line break never makes two results look the same, up to the size limit, and then says it
was cut. It reads the output of `git grep` as bytes, a piece at a time, and stops `git grep` at the size limit or after
120 seconds, so a search takes no more memory than the result it shows. A file name is read whole, even with `:` or a
line break in it; a name that is not UTF-8 is read as `list_dir` reads it, so it opens that very file. A matching line
is cut at 1,500 characters. `list_dir` writes a name holding a control character or a line break (U+0085, U+2028 and U+2029
included), or starting with a double quote, as a JSON string, with a folder's `/` inside it, and says so in its first
line, so every line names one entry. No setting outside the call shapes its output: no system or user configuration, and no
repository above the trees. `read_file` also reads a file a piece at a time and keeps only the lines asked for; a line
longer than its 60,000 characters is read whole with `line_part`, in parts of 50,000 bytes, each moved to whole
characters (so at most 50,003 bytes), and every character is shown once. Both tools end a line at LF alone, as the diff
does, and show every byte before it: a CR is shown wherever it is, the CR of a CRLF line end included. In both, a byte
that is not UTF-8 is shown as U+FFFD, and the result says where, so it is never mistaken for a U+FFFD written in the
file: `read_file` says it right after the result's first line, naming every such line (a read stops before the 51st
such line, and says where to go on; a read cut at the size limit says the size limit), and `search` at the end of each matching line that has
one; so a cut at the turn's limit, which takes whole lines from the end, never takes the note and leaves the lines it is
about. The results of the tools called in one turn, refusals included, are kept within that
turn's limit: room is kept for a short refusal of each call after the one being answered; a result that would pass what
is left is cut on a line boundary and says so; and every call after a cut one, or with no room left, is refused without
running its tool. In a turn with so many calls that their refusals alone would pass the limit (more than about 1,785),
the refusals that do not fit are left empty. `search` also reads a file that has a NUL byte, as text, so no file is
left out of its matching lines. A link in the copies stays a link (one that leads out of the tree is refused when the copy
is made). `read_file` and `list_dir` follow it; `git grep` does not, so `search` refuses a path that goes through a link,
naming where it leads, and a search over a folder ends by naming the links in it that it did not search. `list_dir` shows
a link as `name -> "target"`, the target as a JSON string, and says so in its first line. Making a copy's folder and
recording it as made are one step, which a Ctrl-C cannot split, so a failed or interrupted copy never leaves a folder
behind.

- `review.py` builds the request from the reviewed text, runs the review and writes the run record.
- `publish.py` turns the record into the PR comments of RA (c) and DC (g). It writes the texts only; it does not post them,
  and it never writes over a comment file already there, nor removes one. Each text is written whole in a
  folder of its own first, and then linked to its name, so a write that fails leaves no comment file. If the first comment
  is linked and the second is not (a full disk, or another process that took the name), the first stays and the error
  names it; the same call, run again, keeps a comment file that holds exactly its text and writes the rest. A lone
  surrogate the API sent in the model, the provider or an identifier is shown escaped (`\udc80`), so it never stops the
  comments.
- `review.sha256` is the reviewed SHA-256 of `review.py`. Every record published on a PR gives the SHA-256 of the
  program that ran, so a reader can compare the two. `tests/outside-review-tool.test.ts` fails when the program changes
  without this file.
- `test_review.py` holds the program's tests. They replay canned replies (`--fake`) on a throwaway git repository, so
  no API is called. CI runs them through `tests/outside-review-tool.test.ts`.

## The conditions of use

The program is made to be run by one session, in that session's own environment, and is reviewed under these
conditions (the requests to the reviewers say so, RA (c)):
- one run per label, with an output folder (`--out`) and a trees folder that only that session writes: no other process
  makes, changes, links or removes a file there during a run;
- no environment variable set to mislead it, such as `GIT_DIR` pointing at another repository;
- the git repository (`--git`) is the session's own clone.

Within them, all that comes from outside is still hostile: the reviewed PR (its files, their names, its commits, its
diffs and its texts) and the API's replies. A full disk, a file that cannot be written, a failed call and an
interrupted run are within them too. A scenario that only happens outside these conditions is not a defect of the
program.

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

A run needs both ceilings, `--budget` (a finite number of US dollars) and `--max-turns`. A turn is a request sent, and no
request is ever sent again (below). Before each call, the program sends the limit
notice of `docs/outside-review-api-limit-notices.md` if more than 85% of the budget is spent (summed and compared in
decimal, each cost read as the API wrote it, with no rounding at all, so none moves it) or if this is the last turn.
The run is then recorded as cut by `budget` or by `turns`. A reply cut by its length that came with tool calls, on any
turn, the concluding one included, ends the run there, recorded as cut by `tokens`: its calls, which may be cut too, are never run. A negative cost, however tiny, is no cost:
the run stops, its cost marked possibly incomplete, as for a cost with more than 100 decimal places or of US$ 10^15
or more, which no real cost has, a zero included. A reply with a key twice (two costs, say) fails the call (the reply's
shape, below), its cost unknown. Token counts are summed only as whole numbers below 10^15. The body of an HTTP
error is read up to 600 bytes, and that of a refusal code (429, or a 4xx other than 408) up to 8,192 bytes (one byte more
is asked for, to tell a longer body), never whole; the record of the failure keeps at most 600 bytes of it. If the model still calls a tool after the notice, the calls
are refused, and one more call is sent with no tools, which counts as one more turn. Not when the API ended the reply that
called them for an abnormal reason (a content filter, an error, no end reason) or cut it by its length: its calls may be
cut, so nothing more is sent past the ceiling; its text, if any, is the answer, which does not count, and the run is
recorded as cut by the ceiling (as `tokens`, for a cut by length).

How the run ended is recorded in `ended`, and its last reply's end reason in `finish`. A final reply cut by the token
limit is recorded as `tokens`, also in a run already cut by a ceiling. Otherwise a run cut by a ceiling is recorded as
`budget` or `turns`, whatever its last reply's end reason. A run that no ceiling cut, whose final reply the API ended for
any other reason than a normal end (`stop`), such as a content filter or no end reason at all, did not end by itself:
it is recorded as `stopped`. A reply that the API ends for such a reason before the last turn, even an empty one, ends
the run there, as `stopped` (a reply whose cost was not read ends it as `failed` instead, below): it is never asked again, so no later answer can make the run look ended by itself; if it is
empty, the last answer the reviewer wrote before it, if any, is the answer, which does not count. Only `natural` is a run
that ended by itself; the others do not count.

The form of the answer is checked, line by line as written. A complete review ends with its three closing lines, and a
conference starts with the line `Conferência do PR #N no head <sha>` and ends with its five closing lines, with no blank
line between them, no space around them and at most one line break after them. A CRLF line end is read as a line end. An answer out of form that ended normally (`stop`) is asked for
again, twice at most, and the last one is the answer. A READY counts only for a run that ended by itself and is in form.

## The output

Each run writes these files to `--out`. A run never writes over an existing file: if any of them, or the trees folder,
is already there, the run is refused, and a new run takes a new `--label`.
- `<label>-request.md`: the request sent.
- `<label>-answer.md`: the reviewer's final text.
- `<label>-messages.json`: the whole conversation, as it was sent to the API, with the final answer added at its end when
  it is not already the last message; the reasoning sent as plain text is not in it (it is in the log).
- `<label>-log.jsonl`: one line per call, with the API's call identifiers, the usage, the reasoning the API also sent as
  plain text (it is not sent back: the reasoning blocks are) and, for a cut reply, what it dropped.
- `<label>-run.json`: the record, with the SHA-256 of the request, the answer and the program, the cost and how the run
  ended, and the exact sum of the costs in `cost_exact`, which `publish.py` publishes. It is written whatever happens to the other files: if one of them cannot be created (another process put a
  file there after the run's check, or the disk is full), the record names it in `failure`, and if it is the answer
  file, the record holds the answer in `answer_text`, which `publish.py` then publishes; a file already there is never
  written over.

The record's room is reserved when the label is taken, before anything is paid for: 1 MiB, 4 KiB per turn of
`--max-turns` and 2 MiB for an answer the record may have to hold. It is reserved with `posix_fallocate`, or, where the
system has no such call or the filesystem does not take it, by writing zeros. The record's file stays open from then
on, and the record is written into that room at the end, with no new opening of the file, so a disk that fills during
the run, or a umask that gives the owner no read, still takes it. The model and provider that served, the end reason and
the call identifiers are never longer than 300 characters in the record (a longer one fails its call, below, and is not
taken), and the failure is cut at 4,000 characters, saying how many it left out, so the record fits in its room; an answer that the record would have to hold and that does not
fit is left out of it, and the record says so in `answer_omitted`; `publish.py` then publishes the record alone, saying
the answer could not be kept and why the run failed, and never reads a partial answer file left there. With no room, the run is refused at once, and the label is given back. A Ctrl-C is held
from before the record's file is made until the run can give its label back. If the record still cannot be written, the whole record is printed, to be saved by hand as
`<label>-run.json`, and the run fails saying the file is incomplete. A log that cannot be closed (its last lines could not be written: a full disk) does not stop the record either: the
trees are removed, the record is written, and `failure` says the log may lack its last lines.

A run that failed (an API error, a refused key, empty replies, an unexpected error) still writes its record, with
`ended: failed`, the reason in `failure`, and the turns and requests for the form it had counted. If the reviewer wrote an answer before the failure, the last one is kept as
the answer and published, and the record says why the run failed. With no answer, `publish.py` writes only the record
comment, which says there was no answer and why. An empty reply is paid for and counts as a turn: the next turn tries
again, under the same ceilings and with the limit notice; three in a row, or an empty concluding reply, end the run. The run's trees folder, `<label>-trees`, must not exist: a folder already there, even one made by another process after
the run's check, is refused, never written into and never removed.

The label is taken when the run starts: `<label>-run.json` is created at once, so a second run with the same label is
refused before it writes anything; a failure before the first call removes what the run made and gives the label back.
A request is sent once. Whatever fails, the run stops there, and is recorded and published, and a new run may be made
(RA (c)). The reply is asked for whole (`"stream": false`) and read at once, never past 50,000,000 bytes: a connection
that breaks while it is read, or a reply that cannot be read, takes nothing of it, and as it was, or may have been, paid
for, it is recorded as a cut reply, its cost unknown. A redirect is never followed: the request is answered by the server it was sent to.
A 429 or an error that will not change (4xx other than 408), with the API's error alone as its body, whole (read up to 8,192
bytes, with a Content-Length that says that many bytes, or sent in chunks read to the closing one), and such a refusal given as the whole reply, with nothing else in it, refuse the request before any generation,
so the cost stays complete. A refusal code whose body is anything else (empty, not JSON, too long, cut short of its
Content-Length, with neither a Content-Length nor chunks, or with an id or a usage beside the error) proves no refusal, and its cost is unknown. Any other failure may come after the provider started, and billed, a
generation whose cost the program never read: a request that broke before any data came, a timeout (408), a server error
(5xx), a redirect (3xx), a reply accepted with no generation data at all, an unexpected error. So a run makes at most one
call of unknown cost, and then the record says the cost may be incomplete (`cost_complete: false`); the published record
shows the sum as a lower bound, with every decimal the cost has. A failed run, or one interrupted after
its first request, is recorded, with the end reason of its last call and, when it was interrupted during a call, what that
call brought, a reply read and checked whole kept as the reply it is (its tool calls never run, kept with its text in the log, marked as dropped); one interrupted before its first request leaves nothing
behind. A Ctrl-C that comes while the run's files and record are written waits until the record is written, and is
raised then. The requests and the JSON files of a run escape every character outside ASCII: a file name that is not UTF-8
reaches the reviewer escaped (`\udcff`) and, sent back, opens that very file. A lone surrogate in the answer is written as
U+FFFD, so the answer can always be written. Any value in the record that JSON cannot hold is kept as its repr, so the
record can always be written.

The reply is read strictly: only the shape both reviewers' replies had when they were checked, on 06/12/2026, asked
for whole: the blank lines the API sends to keep the connection open while the model works, then one JSON object, with
each key once, and nothing after it but blank space. The object carries its id, model and provider (each a text of at
most 300 characters), `object` (`chat.completion`), `created`, one choice, at index 0, with no logprobs, an end reason
and a message whose role is `assistant`, with no refusal, holding only the text, the reasoning as plain text and in
blocks (`reasoning.text`, `reasoning.summary` and `reasoning.encrypted`, each kept as it came, with no null value) and
the tool calls, each whole in its id, its type (`function`), its name and its arguments, with no two of one id; and its
usage, with its cost a number of dollars. A key the program does not read, a value of another type, a reply that is not
UTF-8 or one JSON object, NaN, Infinity or a number decimal cannot hold fails the call: nothing of the reply is taken,
the reason and the start of the reply go into the failure (cut), with the API's error, if the reply has one, and the
call counts as one that brought generation data, so its cost is unknown. So a call identifier is never published cut
short, and two costs never replace each other. A change in the API stops the reviews, visibly, until the program reads
it; it never makes a reply be read wrong. A reply that is the API's error fails the call with that error; a bare 429 or
other refusal (4xx other than 408), alone in the reply, leaves the cost complete, and one that comes with anything else
leaves it unknown. A rehearsal's canned end reason is held
to the same rule: one that is not a text of at most 300 characters fails the rehearsal. A call's identifier, its answer, if it brought one, and its cost are
recorded before its log line, which is written last: a log that cannot be written records nothing twice and loses none
of those, and the run stops there. Run as a script, the program reads its own file once and runs those bytes, so the SHA-256 in the
record is of the code that ran; a file that changed, before that read, to a version that would not record this is refused.
The record also says if the file changed during the run, or was gone at its end.

```bash
python3 -I tooling/outside-review/publish.py <folder> <label> "GPT-6.1 Terra (OpenAI)" "Claude 2, sessão \"revisores\""
```

## Not here yet

The `run_test` tool and the third copy, `revisado/`, used by the review with tests of RA (e), come in their own PR.
