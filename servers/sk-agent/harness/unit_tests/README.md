<!-- provenance
     Copied from jsboige/vllm @ 8c63818e22, myia_vllm/scripts/adoption/mini_tests (PRs vllm#929, #930).
     Once this tree is on main it is the single codebase: fix bugs here. The vllm copy is
     then retired to a pointer, as nb_coder and nb_audit were (roo-extensions #4781). -->

# unit_tests: unit tests written by a small model, kept by execution

A small self-hosted model writes unit tests for functions that have none. It never
judges its own work: every decision is computed.

1. `targets.py` lists the functions of a repository that no test names (pure Python,
   standard library only, at least two decision points).
2. The model writes 5 to 9 tests from the source alone.
3. A static gate (`blocks.py`) first repairs the slips a program can fix for sure (a
   function called without `mod.`, a missing fixture parameter, one test with a syntax
   error among good ones, an answer cut before its end), then refuses a test that
   imports, replaces, calls or writes what it must not. The gate runs again before
   delivery. It lowers a risk, it is not a wall: read a generated file before you merge
   it, as you would the code of a contributor.
4. The sandbox runs the tests. A test is accepted if it passes on the real code, twice,
   with two hash seeds and two time zones, and leaves no file behind.
5. The accepted tests run on modified versions of the function (`mutate.py`: a comparison
   flipped, a constant changed, a statement removed...). The versions nobody detects go
   back to the model, which writes tests aimed at them.
6. `assemble.py` keeps the smallest set of tests that detects as much, runs the files
   again as a whole, and writes one file per module. It never writes over a file.

A function is delivered when its tests detect at least 60 % of the modified versions.
Otherwise its status says why: `weak` (tests ran, and detect too little), `no-run` (no test
could be executed, so nothing was measured; `reason` gives the error), `unloadable` or
`too-few-mutants`.

## One file, on demand

The MCP tool `unit_tests_workflow(repo, path)` is the normal entry. Without the server:

```bash
python servers/sk-agent/harness/unit_tests/ask.py --repo D:/dev/some-repo --path scripts/tool.py \
  -- --base-url http://127.0.0.1:<port>/v1 --model <served name> --key-env MT_API_KEY
```

It prints one JSON answer: the test file, where to put it, what each function got, and
the tests that failed on the real code (`to_review`), with the questions to put to a
reader of a higher tier (`review_prompts`), and its questions on the delivered tests
(`delivered_prompts`). Nothing is written in the repository. Count
20 seconds to one minute per function on a 16 GB card.

## A whole repository

```bash
python servers/sk-agent/harness/unit_tests/driver.py --repo <clone> --subdirs scripts \
  --base-url http://127.0.0.1:<port>/v1 --model <served name> --key-container <container>:<variable>

python servers/sk-agent/harness/unit_tests/assemble.py --ledger .tmp/mini_tests/ledger.jsonl \
  --copy <copy> --repo <clone> --out-dir <directory of the tests>
```

`<copy>` is the frozen copy that the driver names in its first line. The driver restarts
where it stopped: a function already in the ledger for this repository, model and arm is
skipped, as long as it, its helpers and its imports read the same.

`conveyor.py --queue <file> --hours 7` does this for a list of repositories, from the most
recently changed files, and ends by itself: this is what a scheduled task runs to keep a
card busy. `queue.po2025.json` is the queue of one seat, to copy and adapt.

## What a failing test tells

A generated test that fails on the real code is dropped, but written in the ledger
(`divergences`). Most are arithmetic slips of the model. Some are defects of the code:
they need a reader of a higher tier, never the model itself. `triage.py --ledger <ledger>
--copy <copy>` prints one question per function, ready for that reader. A defect counts
once it has been reproduced by hand.

## What a passing test may hide

Execution proves that a delivered test detects something, not that it says what it checks.
Two slips remain: a false name (the model corrected the expected value and kept the name),
and a wrong behaviour recorded as expected. `triage.delivered_questions` asks a reader of a
higher tier about both, several small functions per question. The MCP tool applies the
names and reports the second kind in `to_review` (verdict `BUG`).

## Compare models or settings

The same loop is the bench. Give each run an `--arm`, the same `--targets` file, then
`report.py <ledger>... --common`: the kill rate decides, then `killed_per_1k_tokens`, on
the functions every arm has treated. The common sample is `bench16.jsonl`, 16 functions
of jsboige/vllm read at `794c38a6b4` (`--repo <vllm clone> --ref 794c38a6b4 --subdirs
myia_vllm --targets bench16.jsonl`).

Measured on 2026-12-22 with SenseNova-Loop-9B, four rounds without reasoning, 15 functions,
226 modified versions: three passes detect 79 %, 92 % and 88 % for about 33,000 tokens and
five minutes each. One pass moves by 13 points: compare settings on three passes, not one.
Reasoning in the third round gave 86 % in one pass, inside that noise, for three times the
tokens; it is off by default.

## Limits on the host

- Sandbox: no network, read-only, no capability, 1 GiB. It sees the tracked files of one
  commit, never the working copy (which may hold secrets).
- Outside requests come first: with one in flight, the driver keeps at most two.
- It waits when the local card reaches 80 °C, when free memory drops below 4 GiB, or when
  more than 85 % of the processors are in use. On Windows it also waits when less than
  12 GiB of commit charge is left (`--min-free-commit-gb`): that charge can run out while
  physical memory is still free. A value that cannot be read hides none of the others.
- Its containers have a low processor weight: an engine or a proxy on the same Docker is
  served first.
