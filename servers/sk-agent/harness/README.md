<!-- provenance (roo-extensions #4781 harness mutualisation)
     This file is authored here (harness index), not a copy.
     The copied modules below are tracked against jsboige/vllm @ 7a09e1caec22441d9402ab25a222206c8905bfe1
     Source of truth is THIS tree since the 22/11 cutover (#4781): fix bugs here. The
     jsboige/vllm copy is frozen at the SHA above: never re-copy it over this tree. -->

# Harness — nb_coder + nb_audit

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
| `nb_coder/nb_coder_spec.py` | read-only deterministic enumeration of Python notebooks without C# twins |
| `nb_coder/nb_coder_scheduler.py` | capacity-aware batch scheduler above the driver (in-flight cap against the live engine gauge, ramp, STOP file) |
| `nb_coder/nb_coder_seat.py` | the seat-wide slot semaphore (`--seat-dir` / `--seat-cap`): one slot file per grain in flight, shared by every scheduler of the seat; the slot follows the DRIVER's life (pid + create time), so a scheduler that exits leaves a running driver its slot; reclaimed when its holder is dead (28/11, ms#1992 review) |
| `nb_coder/nb_coder_verify.py` | stage 4 — independent verifier (producer ≠ verifier) |
| `nb_coder/nb_coder_window_replay.py` | #4816 criterion 3 — the 262 144-token window witness: replays the CoursIA#27027 morphology through the REAL turn machinery (SK OpenAI connector over real HTTP) against an engine enforcing the incident contract; red (no condensation → 400 mid-turn) vs green (seat-entry condensation → turn completes under the window). `--live-probe` pins the modeled contract against a real engine with ONE over-window request |
| `nb_coder/issue_from_finding.py` | deterministic issue body from an nb_audit finding |
| `nb_audit/nb_audit_runner.py` | hourly pre-audit runner over two sources — checklist series (`--series`) and a bot's own ledger (`--ledger OWNER=PATH`, Hermes rule (b)) — with PR-skip and record writing |
| `nb_audit/nb_audit_driver.py` | per-notebook audit driver through sk-agent (sk-agent stdio) |
| `nb_audit/nb_audit_deliver.py` | delivers new records to the owning bot (DM) |
| `nb_audit/sk_call.py` | one-shot `call_agent` smoke tool |
| `nb_audit/nb_audit_hourly.ps1` | scheduled wrapper (runner + deliver + durable state file) |
| `nb_audit/register_hourly.ps1` | registers the hourly task, **generates** the invisible VBS launcher outside the tree |
| `nb_audit/auditor_system_prompt.md` | system prompt of the `notebook-auditor` agent |
| `nb_audit/agent_entry.example.json` | sanitized example of the sk-agent config entries these tools need |

## Notebook enumeration

`nb_coder/nb_coder_spec.py enumerate --repo <checkout>` reads notebooks without modifying them.
This entry point implements `enumerate` and `classify`; `draft` remains a later grain. U0 is the whole repository; U2 restricts Python notebooks
to directories containing a C# kernelspec notebook. Language comes exclusively from `metadata.kernelspec.language`. A twin
is either the `python:` field of a first-level fiche in `scripts/notebook_tools/twin_pairs.d/`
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

Cells are not executed. Conditional imports are not distinguished; commented-out lines are not matched. An import line the rule cannot read — another language inside a cell, such as Solidity `import "x.sol";`, or an unparseable import list — is named in `errors` and the command exits 1; the classes emitted in that case are **partial** (the offending line was classed without its import), and on a moving `main` that is a finding, not a crash. The kernelspec identifies the kernel, not the content. The lists are not proof of portability. Time per spec is not measured by this grain: it writes no spec; measure that effect when `draft` exists.

The two scripts that produced the reference figures are kept under `nb_coder/provenance/`, verbatim below a header, as evidence: the harness never runs them.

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