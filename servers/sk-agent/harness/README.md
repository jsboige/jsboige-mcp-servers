<!-- provenance (roo-extensions #4781 harness mutualisation)
     This file is authored here (harness index), not a copy.
     The copied modules below are tracked against jsboige/vllm @ 7a09e1caec22441d9402ab25a222206c8905bfe1
     Source of truth is THIS tree since the 22/11 cutover (#4781): fix bugs here. The
     jsboige/vllm copy is frozen at the SHA above: never re-copy it over this tree. -->

# Harness — nb_coder + nb_audit + unit_tests

Deterministic harnesses that extend sk-agent: they drive the local model through
`call_agent` (stdio MCP) over a **fresh conversation per grain**, so a work unit can never
approach the model window, and they keep the engine work bounded and observable.

Moved here from `jsboige/vllm` under roo-extensions **#4781** (user arbitration 2026-11-16:
"le harnais qui étend les capacités de sk-agent y a toute sa place"). The copy is verbatim;
the only added lines are the provenance headers.

**Cutover (2026-11-22): this tree is the single codebase.** The last re-copy pinned
jsboige/vllm @ `7a09e1ca` (byte-proof 66/66 modulo header). From then on harness fixes land
here, by PR on this repo, and every seat runs from here. The vllm copy
(`myia_vllm/scripts/adoption/nb_coder` and `nb_audit`) is frozen and gets no new commits.
It is retired to a pointer once its last runner has switched. No change is mirrored back
to vllm, and no re-copy from vllm overwrites this tree. User, 22/11: three private copies
of one harness was the mistake this cutover ends.

## Layout

| path | role |
|---|---|
| `nb_coder/INVOCATION.md` | **the single invocation doc** (#4832): steps, closed param sets, envelope, presets |
| `nb_coder/nb_coder_invoke.py` | the ONE entry for every caller — spec/code/audit, JSON in, envelope JSON out (#4832) |
| `nb_coder/nb_coder_driver.py` | stages 0-5 of issue → notebook → PR (claim, plan, build, gates, verify, harness PR) |
| `nb_coder/nb_coder_spec.py` | deterministic notebook `enumerate`, `classify`, and single-pair `draft` |
| `nb_coder/nb_coder_scheduler.py` | capacity-aware batch scheduler above the driver (in-flight cap against the live engine gauge, ramp, STOP file) |
| `nb_coder/nb_coder_seat.py` | the seat-wide slot semaphore (`--seat-dir` / `--seat-cap`): one slot file per grain in flight, shared by every scheduler of the seat; the slot follows the DRIVER's life (pid + create time), so a scheduler that exits leaves a running driver its slot; reclaimed when its holder is dead (28/11, ms#1992 review) |
| `nb_coder/nb_coder_verify.py` | stage 4 — independent verifier (producer ≠ verifier) |
| `nb_coder/nb_coder_window_replay.py` | #4816 criterion 3 — the 262 144-token window witness: replays the CoursIA#27027 morphology through the REAL turn machinery (SK OpenAI connector over real HTTP) against an engine enforcing the incident contract; red (no condensation → 400 mid-turn) vs green (seat-entry condensation → turn completes under the window). `--live-probe` pins the modeled contract against a real engine with ONE over-window request |
| `nb_coder/issue_from_finding.py` | deterministic issue body from an nb_audit finding |
| `nb_coder/nb-coder-conventions.md` | the delivery conventions injected into the builder's, the repairer's and the verifier's prompts (`--conventions`, `''` disables) — **bundled 13/12** from jsboige/vllm `60fb92e33b72`; its leading provenance comment stays out of the prompts. `''` is read on the driver's and the verifier's command line only: the scheduler drops an empty value, so a scheduler-driven run carries the bundled text unless the seat's launcher passes its own |
| `swift_capacity_gate.py` | the capacity probe the scheduler launches (`--gate`, else `$NBCODER_GATE`): green / yellow / red / unknown over the engine's `/metrics`, capped by the host commit when the engine runs on this host — **bundled 13/12** from jsboige/vllm `1013fb72ad64`, at the path the default always named. The driver runs the same file when it is launched without `--gate`. A seat that declares no engine (`SWIFT_GATE_ENGINE=none`) answers `not-applicable` with exit 0, but the scheduler launches only on the literal `green`: there use the scheduler's `--gate-mode off` |
| `nb_audit/nb_audit_runner.py` | hourly pre-audit runner over two sources — checklist series (`--series`) and a bot's own ledger (`--ledger OWNER=PATH`, Hermes rule (b)) — with PR-skip and record writing |
| `nb_audit/nb_audit_driver.py` | per-notebook audit driver through sk-agent (sk-agent stdio) |
| `nb_audit/nb_audit_deliver.py` | delivers new records to the owning bot (DM) |
| `nb_audit/sk_call.py` | one-shot `call_agent` smoke tool |
| `nb_audit/nb_audit_hourly.ps1` | scheduled wrapper (runner + deliver + durable state file) |
| `nb_audit/register_hourly.ps1` | registers the hourly task, **generates** the invisible VBS launcher outside the tree |
| `nb_audit/auditor_system_prompt.md` | system prompt of the `notebook-auditor` agent |
| `nb_audit/agent_entry.example.json` | sanitized example of the sk-agent config entries these tools need |
| `unit_tests/` | unit tests written by a small model and kept by execution, behind the `unit_tests_workflow` tool — see [`unit_tests/README.md`](unit_tests/README.md) |

## Notebook enumeration

`nb_coder/nb_coder_spec.py enumerate --repo <checkout>` reads notebooks without modifying them.
This entry point also implements `classify` and `draft`. U0 is the whole repository; U2 restricts Python notebooks
to directories containing a C# kernelspec notebook. Language comes exclusively from `metadata.kernelspec.language`. A twin
is either the `python:` field of a fiche in `scripts/notebook_tools/twin_pairs.d/`, at any depth,
or a sibling named `<stem>-CSharp.ipynb` (the `-Python` suffix is removed first). The
registry reader accepts block-style mappings with simple quoted or plain values; flow-style
mappings are ignored. `--no-registry-rule` disables the registry leg. `--ref <sha>` reads
tracked non-symlink blobs at that revision without checkout and checks the reference counts.
`cat-file --batch` requires a full clone for practical performance; partial clones may fetch blobs slowly.

Language mapping is case-insensitive: `python` → Python; `c#`, `csharp`, `.net-csharp` →
C#; any language starting with `lean` → Lean; `rust` → Rust; all others → unknown.

Historical invocation:
`python -X utf8 -I servers/sk-agent/harness/nb_coder/nb_coder_spec.py enumerate --repo <checkout of jsboige/CoursIA> --ref 5b0c4b98dc`

Expected U2 / U0 / U2 without registry: 462 / 1 106 / 471. Erratum: the issue published
partition 1 497/493/72/72/29; measured under one consistent rule it is
1 497/504/72/72/18 (Python/C#/Lean/Rust/unknown). 493 = 492 literal `C#` plus one
`.net-csharp` notebook; 29 = 18 plus the eight `.net-csharp` and four `csharp` notebooks
counted as unknown minus that one. The 73 C# directories are reproduced only by the family
rule. A kernelspec describes the kernel, not necessarily the cell content: Python notebooks
can contain Lean magics. Counts depend on the revision.

## Notebook portability classification

`python -X utf8 -I servers/sk-agent/harness/nb_coder/nb_coder_spec.py classify --repo <checkout> --ref 5b0c4b98dc --summary` classifies U2. `--u0` selects U0. Without `--ref`, it reads the working tree. The control checks counts only at the pinned commit.

The documented rule reads import lines in code cells, including indented imports and each comma-separated module. It matches case-sensitively. Resolution is the running Python's stdlib, then local (top-level directory, any Python file stem, or parent of `__init__.py`), then the versioned lists. RED dominates YELLOW. Otherwise unknown imports yield UNKNOWN; no unknown imports yields GREEN. RED and YELLOW retain their named unknowns. The output includes `sys.version`.

`published_class` reproduces the issue's historical raw-file reading with a local index without package parents. It does not see indented imports or modules after the first in `import a, b`. It may see markdown or output lines. Each record also carries `published_unknown_modules`, so the historical "40 UNKNOWN named" are recoverable from the output: in that reading UNKNOWN is a sub-count of GREEN (46 clean + 40 unknown-bearing = 86), not a fourth disjoint class, which is why the summary adds it back into GREEN. On commit `5b0c4b98dc`, Python 3.13.16, documented rule and complete index yield GREEN 44, YELLOW 113, RED 275, UNKNOWN 30. The historical reading and naive index yield GREEN 86, YELLOW 114, RED 262, including 40 unknown-bearing GREEN notebooks. These figures are tied to the commit, rule and index; main moves.

The control resolves `--ref` to a full object id once, reads that id everywhere, prints it as `resolved`, and pins the counts only when it equals the pinned commit `5b0c4b98dcb1ece878bd0d060b56e64a4b11857a` — compared by equality, never by prefix, so a branch that points at exactly that commit passes and any other object id is reported `skipped`.

The import grammar is the issue's `^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.,\s]+))`, with the from-branch's word boundary tightened (so `important` is not a `from`) and the list narrowed to `[ \t]` separators (a non-breaking space is not a separator). The captured list must yield at least one module name: `import ,` or `import os, "x"` is reported as an unparseable import list, never GREEN by silence.

Cells are not executed. Conditional imports are not distinguished; commented-out lines are not matched. An import line the rule cannot read — another language inside a cell, such as Solidity `import "x.sol";`, or an unparseable import list — is named in `errors` and the command exits 1; the classes emitted in that case are **partial** (the offending line was classed without its import), and on a moving `main` that is a finding, not a crash. The kernelspec identifies the kernel, not the content. The lists are not proof of portability. The time per spec must be measured under the issue's criterion; the `draft` command does not measure it.

The two scripts that produced the reference figures are kept under `nb_coder/provenance/`, verbatim below a header, as evidence: the harness never runs them.

## Notebook spec draft (`draft`)

`python -X utf8 -I servers/sk-agent/harness/nb_coder/nb_coder_spec.py draft --repo <checkout> [--ref <commit>] --entry <entry.json> [--out <file>]` writes one UTF-8/LF page. Without `--out`, stdout carries the page and stderr the receipt; with it, the file is overwritten and stdout carries the receipt. The parent must exist: an unwritable `--out` is a named refusal (exit 1) and nothing reaches stdout. The receipt includes the path as typed, resolved commit, blob, counts, bytes and SHA-256. Normal mode defaults to `HEAD`.

The entry requires nonblank strings `title`, `grain`, `parent`, `source`, `target`, `objet`. Optional keys are `file`, `lang`, `notes`, `readme`, `deps_clause`, `force_solved`, `force_exo`, `force_pre`, and `date`; any other key is refused by name. See the generator docstring for notes and clauses. For example:

```json
{"title":"Parity", "grain":"parite-csharp/example", "parent":"1927", "source":"s/a-Python.ipynb", "target":"s/a-CSharp.ipynb", "objet":"Porter le carnet."}
```

As in `enumerate`, the source kernelspec must be Python and there must be no C# twin. The sibling is a twin only as a non-symlink file; a registry fiche is a non-symlink `*.yaml` or `*.yml` blob directly under the registry directory, and registry keys are normalized before comparison. Source and target must be canonical relative POSIX paths: a backslash, a colon (so a drive prefix too), a control character or an empty, `.` or `..` segment is refused at the door, before any Git read. An occupied target of any Git type is refused and its type named; so is an unoccupied target under an ancestor that is not a directory (a file, a symlink, a submodule), naming the blocker — the walk stops at the first absent prefix, so a genuinely new directory is accepted; the source must be a file. The target need not be the conventional sibling `<source stem>-CSharp.ipynb`: the registry holds pairs whose C# notebook sits in another directory under another name, so the door checks that the target is free and never compares its name to the source's. Cell `source` must be text or a list of strings and `outputs` a list of objects. Other cell fields, including `metadata`, keep their notebook-defined shape: they are traversed iteratively only to refuse a string carrying a surrogate code point, naming the cell; excessive parser or composer nesting is also a named refusal. The ref is resolved before entry validation, but validation precedes tree reads. Rust is outside this grain; the composer's Rust twin check treats any object at that path as present. Nonblank `objet` is this door's rule. The single-pair and batch doors share one composer and inventory.

The table has one row per code cell, not per total cell (the issue uses both denominators). Only the first nonempty line appears: surrounding whitespace is stripped, interior whitespace retained; `|` becomes reversible `\|`; a single-backtick span widens to two when needed. Consecutive double backticks are not safely protected. Later-line indentation and a divergent cell body are not visible in the table.

The indicative archetypes are `exemple résolu`, `exercice`, `préambule`, `calcul`, in that precedence: `force_solved`, then `force_exo` or exercise regex in the first five nonempty lines, then `force_pre` or first-line import, otherwise calcul. Overrides name cell indexes. Unlike the issue's three first-line values and 110-character truncation, the generator has four values and no truncation; a rule change belongs in the generator.

`date` is the lane's measurement date for dated clauses; without it the UTC committer date attests the tree, not a PR census. `readme_defer` requires `date`. Cite the resolved commit, not a moving `main`.

`draft --repo <checkout> --reference [--ref <commit>]` defaults to the pinned commit, refuses `--entry` and `--out` by name (exit 1) rather than ignore them, and emits one JSON line. The pin is computed by the code it pins; a second seat must run the control and report `actual` on ms#1927, which that seat did on 2026-12-28.

`DRAFT_REFERENCE` carries two hashes and they move together (#2506): `page_sha256` is the page the pinned commit yields, `composer_sha256` is the fingerprint of the sources that write it (`nb_coder_blank_spec.py` and `render_draft`, line endings aside). The JSON line reports both, so a mismatch says whether the page moved or the composer did. No CI job holds a CoursIA checkout, so the control cannot run there: `test_nb_coder_spec_draft.py` compares the fingerprint instead, and a composer change without a re-measurement turns that test red. Re-measure on a checkout that holds the pinned commit, then set both hashes together.

Exit 0 means a page or reference `ok`/`skipped`; 1 means an input refusal (entry, source, malformed notebook, `--out` path) or reference `mismatch`; 2 means a git read failure, and its line names the Git operation (the sub-command, or `registry fiche batch`). That includes the registry batch: a fiche missing from the object store, a truncated or non-blob frame, a fiche that is not valid UTF-8, or a batch that reports its own failure. A failed listing is never read as an empty registry; an absent registry directory is one. Exit 1 never prints a traceback; exit 2 never prints a command line, the checkout path or a raw Git line. `--out` is written atomically: the page lands in a temporary file beside the target and is `os.replace`d into place, so a failure mid-write leaves an existing target intact.

The tests carry mutation recipes, replayed by `python -X utf8 -I servers/sk-agent/harness/nb_coder/mutation_nb_coder_spec_draft.py <nb_coder dir> <scratch dir>` with a scratch directory outside the checkout. The script mutates a copy and names a recipe killed only when its selected test fails with a coherent pytest exit status and no setup error. A contradictory, unexecuted or errored test is not a kill or a survival. **Both verdicts are read from pytest's JUnit XML report, never from its human summary**: the selected test is a `<testcase>` element named after the test or its `test[param]` ids, so a `<failure>` or `<error>` child is a kill and its absence is a survival. A summary lies in both directions — `1 passed` can belong to another test, and pytest exits 0 when a test is skipped, collected only, deselected, or replaced by a plugin-supplied test. A non-strict `xfail` that *passes* (`XPASS`) is written as an ordinary passing testcase with no child of its own, so the report cannot tell it from a pass. The campaign therefore refuses a corpus that mentions `xfail` at all (`misuse`, exit 2) rather than measure one it cannot read; the copy's `pytest.ini` also sets `xfail_strict = true`, and a log guard (run on colour-stripped output, with `PY_COLORS`/`NO_COLOR`/`TERM` forced plain) can only move a verdict down to `errored`, never up. The limit is stated, not hidden: a corpus that hides its own marker from a literal scan (say `getattr(pytest.mark, "x" + "fail")`) is out of scope, like a hostile plugin — the harness refuses the honest corpora instead of guessing at an adversarial one. `PYTEST_ADDOPTS`, `PYTEST_PLUGINS` and `PYTEST_DEBUG` are dropped from the child environment so the campaign measures the copy, not the caller's options. The classifier replays its own cases before any recipe runs; a case that disagrees is a `misuse` exit, never a verdict.

Acceptance bullets measure code text with regexes for imports, random draws and literal seeds, and libraries without BCL/std equivalents. Figures in executed cells are measured from `image/*` outputs, regex only for unexecuted cells. The notebook is never executed; archetypes and equivalents are indicative, and the lane's editorial block is not checked. `draft` posts nothing. Local Git `refs/replace/` can change the tree seen under the same commit SHA for all three commands.

## Path resolution (no seat binding)

Every path the harness needs resolves in this order:

1. environment — `NB_AUDIT_SK_DIR` / `NB_AUDIT_SK_PY` / `NB_AUDIT_SK_CONFIG`,
   `NBCODER_SK_DIR` / `NBCODER_SK_PY` / `NBCODER_SK_CONFIG`,
   `NBCODER_PM_PY` / `NBCODER_PM_CWD`, `NBCODER_GATE`, `NBCODER_LANE`,
   `NBCODER_ENGINE_METRICS`;
2. **the sibling layout this copy lives in** — the sk-agent root is `../..` from
   `harness/nb_coder/` and `harness/nb_audit/`, recognised by the presence of `sk_agent.py`
   (so an unrelated `../..` cannot shadow it), and the papermill MCP server is
   `../../../jupyter-papermill-mcp-server`;
3. the legacy absolute paths of the original seat, kept only until the cutover completes.

**What the harness READS is bundled, never looked up in another repository.** Measured 13/12:
the scheduler's default `--gate` named `harness/swift_capacity_gate.py` and no file was there
(ai-01 passed `NBCODER_GATE`, pointing into jsboige/vllm), and `--conventions` defaulted to a
path of that repository which reads as an **empty** conventions text on any seat without it.
Both files now live in this tree and are the defaults; `$NBCODER_GATE` and `--conventions`
still override them.

The hourly wrapper's interpreter cascade is the same spirit: `-Python`, then
`NB_AUDIT_PYTHON`, then the sibling venv (only when `../../sk_agent.py` exists), then
whatever `python` resolves to.

**One path is deliberately NOT resolved here: the CoursIA checkout.** `--repo` (or
`NB_AUDIT_REPO` / `NBCODER_REPO`) is an **input of the run**, not a harness binding — the
harness refuses to start without it rather than inventing a per-seat default. Same for the
claim lane: `NBCODER_LANE` has no default, so `--claim` fails loud instead of claiming under
another seat's identity (vllm#438). The hourly wrapper carries the seat's checkout as its
own `-Repo` parameter — launcher configuration, not harness configuration.

## Preflight refusals (what a launch answers before it pays anything)

`nb_coder_driver.py` refuses at launch, writes a trace + ledger line, and exits 2 with the
remedy on stderr (a scheduled loop reads the refusal back instead of mistaking it for a
quiet run). Five families, each with its own verdict, asked in this order:

| verdict | what it means | the remedy it names |
|---|---|---|
| `refused-wiring-unresolved` | one of the five wired paths above does not exist here | point the env var at a real path |
| `refused-server-drift` | `NBCODER_SK_DIR` points the sk-agent **server** at another checkout than the tree this driver runs from, and a module that server loads differs (line endings ignored) — a fix merged into the driver's tree would not reach it | point `NBCODER_SK_DIR` at the driver's own sk-agent root (`NBCODER_SK_PY` / `NBCODER_SK_CONFIG` keep the seat's venv and config) |
| `refused-credential-unresolved` | a model this launch calls reads its key through `api_key_env`, and that variable is empty here (sk-agent would send `no-key` and the first call would answer `401 invalid proxy authentication`) | export the named variable in the launching shell |
| `refused-target-unresolved` | the launch's own target cannot be reached from a freshly fetched `origin/main` — absent with no twin, a named twin absent, a creation flag on an existing target, a `--meta-from` absent | fix the queue line (`--source-nb`, `--from-spec`, or the path) |
| `refused-agent-unknown` | `--agent` or `--verifier-agent` names an id the seat's config does not define, or names none. Every call sends the id as `agent_spec.extends`, which the server looks up exactly as written: a non-empty unknown id (a typo, an `id[model]` suffix) is refused by the server on the FIRST call — after the worktree and the claim — and an EMPTY id makes it serve the config's DEFAULT agent, with no refusal at all | name an id of that config; a per-step model is `--coder-model` / `--verifier-model` |

Only names are printed — role, agent, model entry, variable, path — never a value. Every
check fails OPEN on what it cannot read (unreadable config, a config that defines no agent
at all, literal key, a
git ref it cannot resolve, a path git reports as `exists on disk` with another spelling),
and the target check never speaks for a resume (`--revise-from` / `--verify-from` read
their creation mode from the trace). `NBCODER_PREFLIGHT_CREDENTIALS=0` disables the credential check
alone, for a seat whose endpoint deliberately serves without a key;
`NBCODER_PREFLIGHT_SERVER_DRIFT=0` disables the server check alone, for a seat that runs
an older server on purpose. The server check compares only the modules `sk_agent.py`
loads (the closure of its local imports, read with `ast`), and only when the override is
set and the driver has a sibling server to compare with (28/11: two grains died on a
MiniMax `400 … (2013)` that the merged #1978 prevents, because their server came from a
checkout without it).

## Resuming a run

Two flags re-enter a trace, and each reads its creation mode from it (a resume is never
asked `--from-spec` / `--source-nb` / `--meta-from`, and the two flags exclude each
other):

- `--revise-from <trace>`: a fresh model round on the draft the trace already built.
- `--verify-from <trace>`: no model turn. On `verify-error` the scheduler requeues it
  once by itself (`--verify-recoveries`, default 1). On a stage-5 refusal of an APPROVED
  build -- `source-drifted`, `pr-branch-failed`, `pr-git-failed`, `pr-push-failed`,
  `pr-repo-unresolved`, `pr-create-failed`, `pr-rebase-failed` -- it re-runs stage 5
  alone, and **only a hand-written queue item reaches it**, one carrying
  `verify_from: <trace>`; the scheduler never writes that line.

The stage-5 resume is admitted on a proof that the build on disk is the one approved (the
`sha256` bound at approval, or written by the graft); an older trace is held to its last
verify record. It recreates its branch from today's `origin/main` and measures the drift
from the build's own base, never from wherever a previous attempt left the worktree. Its
push is leased: a resume from `pr-create-failed` finds the branch its previous attempt
pushed and replaces it only while origin still sits on the commit recorded at that push.

## Requirements

- Python 3.11+; the **sk-agent venv** is the intended interpreter (it carries `mcp`).
- `gh` CLI authenticated for the claim / PR stages (`nb_coder`), REST only.
- **Claim stage, rc=3 only — the occupation belt** (`nb_coder_driver.py`, `feed_occupation`).
  The CoursIA guard's IMPLICIT leg keeps, for a lane that already holds its claim, only the
  open PRs anterior to that claim (#26751). A PR of another lane opened LATER, which may
  hold the notebook, therefore never reaches `implicit_occupation` (CoursIA#27130 / PR
  #28250, 25/11). On rc=3 the harness lists the open PRs **through the guard's own
  reader**, with no date filter, reads their files, and hands the result to
  `implicit_verdict` — the single decision point, unchanged. It is **not a second guard**:
  it refuses nothing itself, it reads at most 20 PRs' files per pass under one deadline
  (measured 25/11: 4 REST calls, under 5 s, 277 open PRs), and a failed leg adds nothing
  and traces `[claim] occupation_check: unavailable`. Same `gh` identity as the rest of the
  run; no nominal-path cost (rc=0 never enters it). **The rc=0 CLEAR the guard gives when
  no anterior PR is left — the answer #27130 got on 25/11 — is not covered**: that face
  stays with the preflight bar and the guard's own fix.
  **It disappears when the guard itself reports the PR posterior to the claim** in
  `implicit_occupation` — that fix is the guard's, not the harness's.
- For `nb_coder`: a jupyter-papermill MCP server reachable — `NBCODER_PM_PY` (defaults to
  the ai-01 conda env when present, else the running interpreter) and `NBCODER_PM_CWD`.

## Running

```bash
# pre-audit, one pass (dry-run: nothing written)
<sk-agent venv python> harness/nb_audit/nb_audit_runner.py --series 17107 --per-series 2 --dry-run

# audit one notebook through sk-agent
<sk-agent venv python> harness/nb_audit/nb_audit_driver.py --records-dir <dir> NB_PATH

# nb_coder, full stage 1-2 pass (dry)
<sk-agent venv python> harness/nb_coder/nb_coder_driver.py --issue N --notebook MyIA.AI.Notebooks/... --claim

# hourly task (dry-run by default)
powershell.exe -NoProfile -File harness/nb_audit/register_hourly.ps1
```

## Tests

`test_harness_portable.py` (at `servers/sk-agent/`, added to the closed list of the
`test-sk-agent` CI job) is the guard that the copy carries **no seat binding**: it loads
the modules from this tree, asserts the sibling resolution, the env override, and the
writer contract that keeps notebook sources in list-of-lines form (CoursIA convention).

## What the verifier reads (producer ≠ verifier, 24/11)

`nb_coder_verify.py` judges on the issue **title, body and a filtered thread** plus the source,
the deliverable, the mechanical facts and its own previous round. The filter
(`fetch_issue(..., voices="non-bot")` → `thread_voice_kept`) sorts by **word first, by account
only otherwise** (review 6104883650 of ms#1917):

| The comment carries… | Rendered to the verifier? |
|---|---|
| an amendment, an `[OVERRIDE]` or an `[ASK]` | **Yes**, whatever the account — the 23/11 08:10:28Z `[OVERRIDE]` of #28079 was lane-bot-posted and carried the criteria the 11:52Z amendment amends |
| an own lifecycle word (`[CLAIMED]`, `[CLAIMED-AMEND]`, `[RELEASED]`, `[DELIVERED]`, `[INFO]`) | **No**, whatever the account |
| only lifecycle lines as **quotations** (`> [CLAIMED] …`) | falls through to the account rule — citing a lane's word is not saying it |
| no coordination marker | by account: a `[bot]` suffix stays out, anything else stays in |

So "independent" is not just a rule on models. The prompt names the rules to the verifier: an
amendment and an `[OVERRIDE]` carry the weight of the body, an `[ASK]` is an **open question**
that decides nothing. Spec drafts are bot-posted by design and are unaffected: the selection
of a target's spec still reads every comment.

The reviser (`revision_prompt`) gets the same thread tail as the build prompts, so it can contest
a finding an amendment has struck instead of bending the notebook to it. The driver forwards its
`--conventions` to the verifier: the builder and the verifier judge delivery against one text.

Pins: `nb_coder/test_nb_coder_acceptance_thread.py` (measured on CoursIA#28079 — the 23/11 11:52Z
amendment, then two rejects resting on the ground it had struck).