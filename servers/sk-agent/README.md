# sk-agent - Semantic Kernel MCP Server v2.0

Agent-centric LLM proxy server for Claude Code and Roo Code.

## Features

- **Agent-centric architecture**: Agents combine model + system prompt + tools + optional memory
- **Shared resource pools**: Models and MCP plugins are shared; agents compose them
- **Multi-agent conversations**: DeepSearch (research pipeline) and DeepThink (deliberation)
- **Background trio core** (`sk_agent_trio.py`): three independent answers, six cross-critiques, bounded synthesis, complete traces, typed errors, job invocation (roo-extensions#5436)
- **Vector memory**: Per-agent persistent memory via Qdrant + embeddings
- **Tool calling**: Agents can use MCP plugins (SearXNG, Playwright, etc.)
- **Vision support**: Image, video, and document analysis
- **Dynamic descriptions**: Tool descriptions reflect live config at startup
- **Self-inclusion**: Recursive tool chaining with configurable depth limit
- **Backward compatible**: v1 configs auto-migrate; deprecated aliases still work

## Architecture

```text
Claude/Roo  --stdio-->  FastMCP server (sk_agent.py)
                              |
                              v
                         SK Agent Manager
                         +-- Shared model pool (OpenAI clients)
                         +-- Shared MCP plugin pool
                         +-- Per-agent kernels with memory
                         +-- Conversation runner (multi-agent)
                         +-- Conversation threads
```

Agents are the central abstraction. Each agent has:
- A **model** from the shared pool
- A **system prompt** defining its personality/role
- A subset of **MCP plugins** (tools)
- Optional **vector memory** (Qdrant + embeddings)

## MCP Tools

### Core Tools

#### `call_agent(prompt, agent?, attachment?, options?, conversation_id?, include_steps?, model_override?, system_prompt?, mcp_overrides?, agent_spec?, source_file?)`

Unified agent invocation. Routes to the right agent based on content type.

- `prompt`: Question or instruction
- `agent`: Agent ID (default: auto-select based on attachment)
- `attachment`: File path or URL (image, video, PDF, PPTX, DOCX, XLSX)
- `source_file`: Local **text** file (`.log`, `.md`, `.py`, `.ps1`, `.json`, …) whose content is injected **verbatim** into the prompt between `<source_file>` delimiters — the large-corpus channel (vllm#205): pass the file instead of re-typing kilobytes inline. Local files only, no URL. **`stdio` transport only** — refused over `streamable-http`, where the caller is remote and shares one Bearer with every other client, so it has no host filesystem to read. Also refused: the mounted sk-agent configuration file (it holds the per-model `api_key` values) and any file above the byte ceiling of the largest admissible cap (checked with `stat()` **before** the read, so an oversized log is never pulled into RAM). Default cap 100K chars (~25K tokens — sized for the mini tier), raised per call via `options.source_max_chars` (hard ceiling 2M chars). The response echoes `{path, chars, truncated}`; a truncated block carries an in-prompt marker so the agent knows it saw a prefix, and the delimiters carry a digest of the content so a corpus containing `</source_file>` cannot close the block early.
- `options`: JSON string with type-specific params (`region`, `mode`, `max_pages`, `page_range`, `num_frames`, `source_max_chars`)
- `conversation_id`: Continue previous conversation
- `include_steps`: Show intermediate tool/reasoning steps
- `agent_spec`: JSON string composing an agent à la carte (#3407) — model + prompt + capabilities + tools + execution, optionally specializing a preset via `extends`. Precedence per dimension: call-level override > spec > preset > server default. Only server-configured models/MCPs may be referenced; anything else is refused, as are vision-requirement violations and attempts to widen tool-enabling parameters (`github_tools`). The response carries `effective_config` (no secrets).
  - `sampling` accepts `temperature`, `top_p`, `max_tokens`, plus per-call `presence_penalty` (−2..2, OpenAI param) and `repetition_penalty` (> 0, vLLM extra riding `extra_body` without dropping the model's keys) — precedence call > model > global (#4853).

```json
{
  "extends": "analyst",
  "model": "glm-5.3",
  "system_prompt": "You are a terse summarizer.",
  "mcps": { "replace": [] },
  "memory": { "enabled": false },
  "sampling": { "temperature": 0.2, "max_tokens": 512 }
}
```

#### `run_conversation(prompt, conversation?, options?, conversation_id?, conversation_spec?)`

Run a multi-agent conversation (DeepSearch, DeepThink, or custom).

- `prompt`: Research question or topic
- `conversation`: Conversation preset ID (default: `deep-search`)
- `options`: JSON string with overrides (`max_rounds`; `model` pins every agent of the run on that configured id — an unknown id is refused with `error_code: invalid_options_model`, the shared agents keep their model)
- `conversation_spec`: JSON string composing a conversation à la carte (#3407) — agents + coordination + prompts, optionally specializing a preset via `extends`. Agent references must resolve to configured agents or `inline_agents`; `max_rounds` is capped at 50 and the cap holds even through `options`. `handoff` executes through the same round-robin group-chat path as preset-defined handoff conversations. The response carries `effective_conversation` (no secrets).

```json
{
  "extends": "deep-think",
  "type": "sequential",
  "add_agents": ["analyst"],
  "inline_agents": [
    { "id": "scribe", "system_prompt": "You take verbatim notes.", "mcps": { "replace": ["searxng"] } }
  ],
  "max_rounds": 4
}
```

#### `list_agents()`

List all configured agents with models, capabilities, tools, and memory status.

#### `list_conversations()`

List available multi-agent conversation presets.

#### `list_tools()`

List all loaded MCP plugins and their tools.

#### `end_conversation(conversation_id)`

Clean up a conversation thread.

#### `install_libreoffice(force?, custom_path?)`

Check/install LibreOffice for document conversion.

#### `unit_tests_workflow(repo, path, functions?, ref?, model?, reviewer?, timeout?, test_dir?)`

Write the missing unit tests of a Python file that has just been committed. A small
self-hosted model writes them (`model`, a model entry of this configuration, default
`frognano-4b`); execution decides what is kept. Each delivered test passes twice on
the real code, in a sandbox without network, and fails on at least one modified
version of the function. Nothing is written in the repository: the answer carries the
file and where to put it. The tests that failed on the real code are read by the agent
`reviewer` (default `analyst`); only those it does not set aside come back in
`to_review`, where a defect of the function sometimes shows.

Needs on the seat: Docker (the sandbox image is built at the first call). The harness
is [`harness/unit_tests`](harness/unit_tests/README.md), standard library only.

### Deprecated Aliases (backward compat)

These still work but delegate to `call_agent`:
`ask`, `analyze_image`, `zoom_image`, `analyze_video`, `analyze_document`, `list_models`

## Built-in Conversations

### DeepSearch (magentic)

Multi-agent research with smart manager coordination:

```
User prompt -> MagenticManager -> Researcher (search) -> Synthesizer (report) -> Critic (review)
                                       ^                                              |
                                       +---------- (if not APPROVED) -----------------+
```

Agents: `researcher` (with search tools), `synthesizer`, `critic`
Max rounds: 10

### DeepThink (group_chat)

Multi-perspective deliberation with round-robin:

```
Round 1: Optimist -> Devil's Advocate -> Pragmatist -> Synthesizer
Round 2: (deeper analysis building on Round 1)
```

Agents: `optimist`, `devils-advocate`, `pragmatist`, `synthesizer-dt`
Max rounds: 8

### Background trio (`sk_agent_trio.py`, roo-extensions#5436)

Use `trio_submit(task, writers, synthesizer, max_tokens, max_chars, corpus?, call_timeout_s?)` with three configured agent IDs and a synthesizer ID. It returns a job ID immediately; `trio_status(job_id)` reports progress and `trio_result(job_id)` returns the full trace when ready, or a typed error otherwise. Jobs and traces are held in memory and disappear on server restart; only the 20 most recently finished jobs are kept (an older one answers `unknown_job`, and running jobs are never evicted). `call_timeout_s` bounds each agent call (default 600 s). No live pilot should run before its pre-registration.

The reusable `sk_agent_trio.TrioRunner`
takes an adapter and a `TrioConfig` (3 writers, 1 synthesizer, an explicit
`SynthesisBound(max_tokens, max_chars)`, optional corpus) and runs:

1. **three independent writers** — one fresh call each, prompt = task + corpus
   only, never another writer's answer;
2. **six cross-critiques** — every writer critiques the other two answers, one
   call per ordered `(critic, target)` pair, carrying the target's answer only;
3. **one bounded synthesis** — `max_tokens` travels on the synthesis call
   (`call_agent`'s `agent_spec.sampling.max_tokens`), `max_chars` is enforced:
   an over-cap synthesis is refused with the typed `synthesis_over_cap` error,
   never truncated; no vote is implemented and the prompt forbids deciding by
   majority vote alone.

The result is a complete trace: full texts (responses, critiques, synthesis —
never an excerpt), corpus and task sha256, `model_used`, `served_model` (only
when the envelope carried it), usage and metadata of every call. A writer or
critique that raises, returns an error envelope, answers blank or times out
yields a typed error (`TrioError` payload in `errors`, `status: "error"`,
`synthesis: null`). `TrioRunner.submit(task)` returns a `TrioJob` at once
(asyncio task), observed with `job.wait(timeout)` / `runner.status(job_id)`.
`make_call_agent_adapter(sk_agent.call_agent)` is the production seam over the
existing `call_agent` JSON envelope; `TrioRunner(..., trace_path=...)` writes
the trace as LF JSON atomically. The MCP tools return the in-memory trace;
`run_conversation` integration is not included.

## Configuration

Copy `sk_agent_config.template.json` to `sk_agent_config.json` and add your API keys.

### v2 Config (agent-centric)

> The block below is validated by `python -m pytest test_inventory_validation.py`.
> Any change must keep it parseable by `sk_agent_config.validate_config()`.

```json
{
  "config_version": 2,
  "default_agent": "analyst",
  "default_vision_agent": "vision-analyst",

  "models": [
    {
      "id": "glm-5.3",
      "base_url": "${HUB_BASE_URL}",
      "api_key_env": "ZAI_API_KEY",
      "model_id": "glm-5.3",
      "vision": false,
      "context_window": 200000
    },
    {
      "id": "swift-1.5-27b",
      "base_url": "https://api.medium.text-generation-webui.myia.io/v1",
      "model_id": "swift-1.5-27b",
      "vision": false,
      "context_window": 262144
    }
  ],

  "embeddings": {
    "base_url": "https://embeddings.myia.io/v1",
    "model_id": "Qwen3-4B-AWQ-embedding",
    "dimensions": 2560
  },

  "qdrant": { "url": "http://localhost", "port": 6333 },

  "mcps": [
    { "id": "searxng", "command": "npx", "args": ["-y", "mcp-searxng"] }
  ],

  "agents": [
    {
      "id": "analyst",
      "model": "swift-1.5-27b",
      "system_prompt": "You are a helpful analyst.",
      "capabilities": ["memory"],
      "mcps": ["searxng"],
      "memory": { "enabled": true, "collection": "analyst-memory" }
    },
    {
      "id": "vision-analyst",
      "model": "swift-1.5-27b",
      "system_prompt": "You are a vision specialist.",
      "mcps": [],
      "memory": { "enabled": false }
    }
  ],

  "conversations": []
}
```

### v1 Config (backward compatible)

v1 configs (without `config_version`) are auto-migrated: each model becomes an agent with the same ID, all MCPs are shared across agents.

### Key Config Sections

| Section | Description |
|---------|-------------|
| `models` | Shared model pool (OpenAI-compatible endpoints) |
| `mcps` | Shared MCP plugin pool |
| `agents` | Agent definitions (model + prompt + tools + memory) |
| `conversations` | Custom multi-agent conversation presets |
| `embeddings` | Embeddings endpoint for vector memory |
| `qdrant` | Qdrant vector store connection |

### Per-model budget overrides (#3797)

A model entry may declare five OPTIONAL fields — absent fields keep the
current behaviour exactly (no ceiling change, global budget, sampling-only
`extra_body`):

| Field | Default | Effect |
|-------|---------|--------|
| `request_timeout_s` | `null` (= 300 s) | OpenAI client timeout for this model. Declaring it **also couples** the `call_agent` wait_for ceiling (see Timeout chain). |
| `connect_timeout_s` | `null` (= 5 s) | #4085 — separate bound for the TCP/TLS **connect phase only** (`read`/`write`/`pool` keep the request budget above). An unreachable endpoint (e.g. a LAN-only hub from an off-LAN seat) fails within this bound instead of holding the whole window with no error. |
| `max_tokens` | `null` (= global `sampling.max_tokens`, 4096) | Default output budget for the model. Precedence: per-call / `agent_spec` sampling override > model default > global. |
| `extra_body` | `{}` | Generic vLLM passthrough merged into the request `extra_body`. Model keys override sampling-derived keys (`top_k`/`min_p`/`repetition_penalty` — per-model is more specific than server-wide); `chat_template_kwargs` is deep-merged, so the code-injected `enable_thinking` keeps winning on its key without clobbering other keys. |
| `default_headers` | `null` (= none) | #4740 — extra HTTP headers sent with every request to this model, passed to `AsyncOpenAI(default_headers=…)`. Used by the `nb-*` entries for the claudish lane/seat attribution (`{"x-claudish-lane": "nb-coder", "X-Claudish-Machine": "<seat>"}`, claudish#1055 g4 §2), without which the lane budget, stop and per-lane table stay inert. Names must be HTTP tokens and values strings without CR/LF; a malformed value leaves **that model** out of the pool (fail closed: no traffic without its declared attribution), the other models stay up. #5531 — a **thinking-off** model (`thinking: false`, the default) also gets `x-claudish-no-failover: 1` on its pooled client (claudish#1839): the nominal serves, or the hub refuses 429 `[No-failover refusal]` instead of failing over to a model that answers `end_turn` with 0 output tokens. An operator-declared header of the same name wins; the pin is not written into the config. |
| `max_retries` | `null` (= 1) | #4849 — OpenAI client retry count for this model, passed to `AsyncOpenAI(max_retries=…)` (the shared `embeddings` endpoint accepts the same field). `0` disables the automatic replay: vLLM abandons the decode as soon as the client disconnects, so an identical retry restarts from zero under the same budget and load — it only doubles the wall time. Must be an int >= 0; a malformed value leaves **that model** out of the pool (fail closed), the other models stay up. |
| `fallback_model` | `""` (= none) | #5531 — model id to replay the call on **once** when the hub refuses a pinned (`x-claudish-no-failover: 1`) request: HTTP 429 carrying `[No-failover refusal]`. The result names the substitution in `fallback_from` / `fallback_reason`, and `model_used` names the model that answered. Empty keeps today's behaviour (the 429 reaches the caller); an ordinary 429 without that marker never triggers it, nor does a model whose pin an operator header turned off. One replay only — no chaining. |

Example — the notebook-auditor case: a local model under parallel load that
bumps into the 300 s client budget, with a raised thinking budget:

```json
{
  "id": "swift-1.5-27b-slow",
  "base_url": "https://api.medium.text-generation-webui.myia.io/v1",
  "model_id": "swift-1.5-27b",
  "thinking": true,
  "request_timeout_s": 600,
  "max_tokens": 8000,
  "extra_body": { "chat_template_kwargs": { "thinking_budget": 2048 } }
}
```

Deploying real values is a per-model operations decision, made one model at
a time (nothing is activated in the shipped template).

### Seat-local additions — nb-coder, and the per-model capacity gate (#4712, #4725)

The nb-coder harness (CoursIA#26534) adds four agent entries plus their
model and MCP dependencies to the seat that runs it — **myia-ai-01 first**;
other seats are not concerned until the pilot concludes. The entries live in
the LIVE `sk_agent_config.json` (gitignored, carries keys), NOT in this
template: a template entry would invalidate every other seat's config, since
`validate_config` rejects an agent whose MCPs are undeclared (so
`jupyter_papermill` must ride along) and that MCP is an ai-01-only
interpreter path. This is the `notebook-auditor` pattern — local agents and
their model/MCP dependencies survive `sync_from_template.py`
(`--prune-local` removes them).

The reviewable, sanitized source is
[`nb_coder_seat_entries.example.json`](nb_coder_seat_entries.example.json)
and [`test_nb_coder_entries.py`](test_nb_coder_entries.py) validates it with
the same `validate_config` the seat runs at load. The four agents —
`notebook-coder`, `notebook-coder-luna`, `notebook-coder-minimax`,
`notebook-coder-haiku` — are the SAME entry; the model reference is the only
difference. All four declare `github_read` only: the write function lives on
`GitHubWritePlugin` (#4725), so a read-only agent's kernel function list
does not even advertise it.

| Variant | Model entry | Backend |
|---------|-------------|---------|
| `notebook-coder` | `swift-1.5-27b-nbcoder` | Swift engine (`model_id: swift-1.5-27b`, medium vLLM) **with the declared capacity gate** |
| `notebook-coder-luna` | `nb-luna` | claudish stable alias via the **seat sidecar** (g4) |
| `notebook-coder-minimax` | `nb-minimax` | claudish stable alias via the **seat sidecar** (g4) |
| `notebook-coder-haiku` | `nb-haiku` | claudish stable alias via the **seat sidecar** (g4) — NOT PUBLISHED yet (native Anthropic path requires the client's own account) |

**The gate sits on a dedicated model id on purpose.** `capacity_gate` is
evaluated per MODEL ID (`sk_agent_capacity_gate.check_model_capacity_gate`),
before any LLM call: exit 0 green, 1 yellow (refused unless
`allow_yellow`), 2 red, anything else unknown — refused, fail-closed.
Declaring it on the shared Swift / `-audit` entry would
collaterally gate the auditor and every other Swift consumer; the
`-nbcoder` id reuses the same engine and endpoint, so a red probe refuses
only nb-coder dispatches.

**Apply on ai-01** (the seat owner merges; a seat's live config is that
seat's to change):

1. Copy the `models`, `mcps` and `agents` entries into the live
   `sk_agent_config.json`. Merge rule: **add what is absent** — a live
   declaration wins over the copy here (the fragment is self-contained only
   so `validate_config` can run on it standalone). For
   `swift-1.5-27b-nbcoder`, derive from the live auditor model entry
   (keys, endpoint, `context_window`, sampling) and add `capacity_gate`
   (#4816: the id is new, nothing else carries its window); fill the real
   `jupyter_papermill` `PYTHONPATH` and API keys. On each `nb-*` entry,
   replace `<sidecar-port>` with the seat's claudish sidecar port and
   `<seat machine name>` with the seat's machine id (e.g. `myia-ai-01`) and
   `<seat workspace name>` with the lane's workspace id (e.g. `vllm`) — the
   hub reads the pair to share the seats between nb_coder and the haiku
   lanes (claudish, po-2025, 29/12).
2. Validate (from this directory — `load_config` only LOGS warnings, so
   call the validator directly):
   `python -c "import json,sys; from sk_agent_config import validate_config; e=validate_config(json.load(open('sk_agent_config.json',encoding='utf-8'))); print('\n'.join(e) or 'OK'); sys.exit(1 if e else 0)"`
   — expect `OK`: no `[schema]` error, no unknown model/MCP reference.
3. Restart the sk-agent process so the MCP host serves the new entries.
4. Verify: `call_agent` on each variant reports the expected `model_used`;
   with a red probe the Swift variant returns
   `error_type: capacity_gate_red` and makes no LLM call; on a sandbox
   notebook a variant writes a cell (`add_cell`) and the harness runs it
   with `execute_on_kernel` on the requested kernel; the agent's tool list
   has no GitHub write function.

**#4716 prerequisite** — jupyter-papermill has two `KernelService`
registries: `execute_notebook_cell` returns "Kernel not found" on a kernel
started by `manage_kernel`. The only correct execution path is
**`execute_on_kernel`**; the system prompt names the defect so a coder
model does not rediscover it.

**claudish alias contract** (volet jsboige/claudish#1055, g3 pending): the
`nb-<model>` ids follow the existing routing-key convention (`nb-minimax`).
Until g3 publishes them the hub 404s on these three ids — expected, the
variants arm themselves once the aliases land. If g3 ships different names,
the edit is the three `model` references in the agents (one line each).

**Alias `context_window` (#4816, suite of ms#2009):** each `nb-*` entry declares
`context_window: 131072` — a **safe floor**, not a measurement of the engine's
maximum. Without it a non-vision model on a local `base_url` infers **32 000**
(`_infer_context_window`) and the BALANCED condenser fires at **22 400**
estimated tokens — the silent over-condensation ms#2009 measured on the Swift
entry (here it is worse: 22 condensations instead of 1 on the 70-round
witness). Measured on ai-01 02/12: `nb-minimax` and `nb-haiku` are both served
by **MiniMax-M3.1-Flash** and accepted **237 932** input tokens (200 OK,
non-repetitive content, `prompt_tokens` read back from the served response).
131 072 keeps ≥1.5× margin under that measurement; raising it further needs a
new measurement, and declaring **over** the real window would turn the
over-condensation into a mid-turn 400 — the failure #4816 exists to prevent.
Measured on ai-01 also: **`nb-luna` is not served** (hub 403 `unknown model
nb-luna`); its floor is inferred from the alias family, re-measure where it is
published.

**Why the sidecar, not the hub in direct (g4, CoursIA#26534
c.6885222101):** routing the `nb-*` entries at the seat sidecar
(`http://127.0.0.1:<port>/v1`) instead of the fleet hub gives two things the
direct hop cannot — the sidecar injects the **cluster key** (the entry's own
key placeholder never leaves the seat) and keeps the **AUTONOMOUS fallback**
when the hub is down. The lane/seat attribution headers themselves are
`default_headers` (#4740): the relay copies incoming headers but never adds
the machine, so the entry carries its own attribution.

### Complementary local profiles (#2002)

The local medium profile (fleet vLLM on ai-01 — since 21/12 02:30Z the engine
is text-only, reported by ai-01 22/12) is exposed as a thinking /
low-reasoning pair, and since #3401 point 1 the presets cite the **role
aliases** (`local-coding` / `local-fast`; `local-vision` for the vision arm,
disabled while no local route accepts images) — the canonical
`swift-1.5-27b` / `swift-1.5-27b-no-thinking` entries stay declared as the
direct fallback:

| Profile | Model entry (preset) | Direct fallback | Use |
|---------|----------------------|-----------------|-----|
| Thinking | `local-coding` | `swift-1.5-27b` | analysis and review — chain-of-thought (`analyst`, `qwen-local`, `fast-local-thinking`) |
| Non-thinking | `local-fast` | `swift-1.5-27b-no-thinking` | short, cheap tasks: classification, formatting (`classifier-local`, `formatter-local`, `fast`, `fast-local`, `coder`) |
| Vision + thinking | `local-vision` — **disabled** (`disabled_reason`) | `swift-1.5-27b` | no local vision while the medium engine is text-only (since 21/12 02:30Z, reported by ai-01 22/12): a call is refused typed `model_disabled` with the cause; the four presets (`vision-analyst`, `vision-local`, `vision-local-owui`, `owui-vision`) stay declared and refuse the same way |

Since the #1748 casting (11/10), `summarizer-local` runs on `frognano-4b`
(fastest measured on concise_summary: 2.5 s median vs 29.8 s on the
non-thinking pair, no oracle gap on the task); `classifier-local` and
`formatter-local` stay on the non-thinking entry.

The non-thinking entries declare `extra_body.chat_template_kwargs.enable_thinking = false`
via the #3797 passthrough. `call_agent` already injects that flag from
`thinking: false`, but `run_conversation` agents only receive what the model
entry declares — without this key, a non-thinking profile used in a
conversation preset would think anyway. On the direct fallback
`swift-1.5-27b-no-thinking` also declares `reasoning_effort: low` beside it:
since the 21/12 swap the served chat template reads `reasoning_effort`, not
`enable_thinking` (reported by ai-01, 22/12: `low` cut the direct-route
output by ≈60 %, median 316 → 117 completion tokens, 11.7 s → 4.7 s). Through
the hub relay neither switch has an effect, so `local-fast` does not carry
it.

## Timeout chain (#3797)

Every `call_agent` invocation is bounded by a chain of delays — **the
effective timeout is the minimum of the chain**, so a budget raised at one
level is dead config if a lower ceiling cuts the call first:

```
MCP caller (client-side tool timeout)          ← governs the WHOLE tool call
  └─ call_agent wait_for ceiling               ← asyncio.wait_for, sk_agent.py
       ├─ pre-LLM work (attachment conversion, memory recall, MCP plugin calls)
       └─ LLM client budget                    ← AsyncOpenAI timeout, per model
```

1. **LLM client (per model)** — `request_timeout_s` on the model entry
   (default 300 s, `#1587`: openai-python's own default of 600 s + 2 retries
   would outlive every tool ceiling). `max_retries=1`: a single attempt must
   fit under the wait_for ceiling; a pathological retry may be cut by it —
   unchanged from #1587. Since #4085 the client timeout is an
   `httpx.Timeout` with `connect` bounded separately (default 5 s,
   `connect_timeout_s` override) while `read`/`write`/`pool` carry the
   request budget — a black-holed connect (unreachable hub) fails fast
   instead of holding the whole scalar window.
2. **`call_agent` wait_for (tiers)** — the `timeout` parameter (default
   120 s, `0` = no limit); `review_pr` raises it per tier (60/300/300 s).
   **Coupling (#3797):** when the resolved model DECLARES
   `request_timeout_s`, the ceiling becomes
   `max(caller timeout, request_timeout_s + 30 s)` — the 30 s margin covers
   the pre-LLM work sharing the same window. Undeclared models keep the
   legacy ceilings untouched (non-regression).
   **Freeze watchdog (#4085):** `wait_for` cannot fire while the event loop
   itself is frozen — measured: a sync handler block outruns its ceiling and
   the call still "succeeds"; a permanent connect freeze returns nothing at
   all (the silent-deaf-spawn signature). Each call arms
   `faulthandler.dump_traceback_later(ceiling + 5 s, exit=False)`; a normal
   completion cancels it, so a stack dump on stderr means the result had not
   come back by ceiling + grace — the watchdog thread auto-documents WHERE
   the process is frozen for the next occurrence.
3. **MCP transport** — no server-side ceiling in this repo: stdio is bounded
   only by the caller's client-side MCP timeout; streamable-http (uvicorn)
   sets no request timeout either. **The caller must allow the full chain**:
   its tool timeout must exceed the call_agent ceiling it expects, plus
   margin for post-processing.

`run_conversation` has no internal `wait_for`: each LLM turn is bounded only
by the per-model client budget, and the whole conversation is bounded by the
MCP caller's tool timeout (level 3). Model `max_tokens` / `extra_body`
overrides reach conversation agents too: each agent whose model declares
one of them runs as a conversation-scoped copy carrying only those two
fields (no global sampling, no `enable_thinking` injection — conversation
agents never had either). The shared agents that `call_agent` reuses are
never modified, and a model declaring neither field runs exactly as before.

**#4742 amendment:** `run_conversation` now runs under its own ceiling —
`options {"timeout": N}` (default 900 s, `0` = no limit) — and passes the
same pre-dispatch gates as `call_agent` (per-agent rate limit, per-model
capacity gate) before any model call.

## Turn control (#4742)

Fine-grained, resumable control of `call_agent` turns, built for the vllm
nb-coder contract (live round admission, defer/resume, no in-flight kill):

- **Envelope.** Every `call_agent` response carries `conversation_id`,
  `turn_index`, `round_index`, `status` (`completed` | `paused` | `error`);
  a mid-turn pause adds `paused: true`, `resumable: true`, a non-empty
  `response` (`"[paused: <reason>] resume with options.continue ..."`, so a
  pause never reads as an empty success, #1587) and a `pause` block
  (`reason` `capacity_gate` | `round_budget`, `round_index`, gate verdict).
  A capacity-gate refusal BEFORE a fresh turn starts is `status: "paused"`
  with `retry_only: true`, `resumable: false`: nothing was committed, so
  repeat the same call (same prompt) — `options.continue` without a paused
  turn is refused as `no_paused_epoch`.
- **Round admission (pull).** The capacity gate (#4712) is evaluated
  before the first model call (as before) and after every round's tools
  complete — a red/yellow verdict mid-conversation PAUSES the turn
  instead of erroring. `options {"max_rounds": N}` bounds the tool rounds
  admitted during this call (pause when reached).
- **Pause is clean.** The pause is implemented with SK's
  `terminate`: the round's tools all complete (`asyncio.gather` finishes
  before the terminate check), the loop stops before the next model
  call, and everything is committed to the thread — nothing in flight is
  killed.
- **Resume.** `call_agent(prompt="", conversation_id=X, options={"continue":
  true})` re-enters the loop over the committed history: no new user
  message, tools already executed never re-run, and a fresh round budget
  (`max_rounds` counts the rounds of that call only).
- **Durable conversations (opt-in).** `SK_AGENT_CONVERSATION_DIR` points
  at a directory where each conversation's user/assistant messages and
  the current turn's tool journal are persisted. After a restart, a
  resumed turn rebuilds by replaying model calls; journaled tool calls
  are answered from the journal (idempotent defer — no double
  execution), and the replayed rounds are not counted again in
  `round_index` or against `max_rounds`. Files are named by the sha256 of
  the conversation id (`<h>.json`, `<h>.journal.json`); the readable id is
  stored inside and checked on load — a mismatch reads as absent.
  `end_conversation` removes the persisted state.
- **Concurrency lock.** Two concurrent turns on one conversation: the
  second is refused as `conversation_busy` — never interleaved history.
- **Timeout rollback.** A timed-out or cancelled turn is truncated back,
  under the lock, to the exact thread length it started from, and the
  error names the `conversation_id` so the caller retries clean. A
  timed-out resume (`options.continue`) keeps its paused turn — prompt,
  `turn_index` and durable journal — so it can be continued again.
- **Probe-absent is `unknown`, not `red`.** A gate probe whose script is
  missing fails inside its interpreter (python exits 2); the stderr
  launcher-failure signature reclassifies it `unknown` (still refused —
  fail-closed) instead of lying "saturated".

Implementation: `sk_agent_turns.py` (controller, filter, durable store,
journal), the `AUTO_FUNCTION_INVOCATION` filter installed on every agent
kernel, and `_begin_turn`/`_finish_turn`/`_rollback_turn` in the manager.
Tests: `test_turn_control.py` (real SK loop, scripted model — pause,
resume, restart replay, rollback, lock, gates), run by the CI job
`test-sk-agent`.

### Known limits

- **A tool run inside an interrupted turn runs again.** Executions are
  journaled durably only when a turn pauses. A resumed turn that times
  out (or is cancelled) is rolled back to its paused epoch, so a tool it
  had already executed runs again on the next `continue` (measured: 3
  executions for 2 committed rounds). A timed-out fresh turn is rolled
  back whole, and its retry re-runs every tool. Prefer idempotent tools,
  and set `timeout` above the longest expected round.
- **No eviction.** Finished conversations stay in memory, and with the
  durable store on disk (`<h>.json`), until `end_conversation` removes
  them.
- **Raw tool results on disk.** While a turn is paused, its journal
  (`<h>.journal.json`) stores raw tool results — a secret printed by a
  shell tool lands on disk. The store is opt-in: point
  `SK_AGENT_CONVERSATION_DIR` at a protected directory.
- **Replay needs identical arguments; the journal is written on pause
  only.** A journaled call is matched by tool name plus byte-identical
  arguments: a model that serializes the same arguments differently on
  replay runs the tool again. A crash before the turn pauses leaves no
  journal, so the tools of that turn re-run.
- **`run_conversation` ceiling.** It is capped at 900 s by default (see
  the #4742 amendment above).

## Vector Memory

When `memory.enabled: true` on an agent that has the `memory` capability, it gets two tools (`sk_agent_memory.py`):
- **`memory-save(text, key)`**: Store information; the same key replaces the previous text
- **`memory-recall(ask, relevance, limit)`**: Semantic search

Storage priority: Qdrant (persistent) -> VolatileMemoryStore (in-memory fallback, lost at restart).

Each agent has its own collection: `{prefix}-{collection}` (e.g., `sk-agent-analyst-memory`). The model does not choose it: it cannot read or write another agent's memory, nor any other collection the Qdrant key opens.

**Configured is not answering.** `diagnostics` → `features.memory` / `features.qdrant` only say that the libraries are installed. `diagnostics` → `memory` runs one real embedding and asks Qdrant for each agent's collection, with the same clients and keys as the agents (5 s at most):

| `memory.state` | Meaning |
|---|---|
| `ok` | both services answer |
| `down` | saves and recalls fail; `embeddings` and `qdrant` say which one and why: `refused` (401/403), `http_error`, `timeout`, `wrong_size` (vectors of another size than `embeddings.dimensions`), `failed` |
| `volatile` | works, without Qdrant: lost at restart |
| `not_configured` | no agent has a memory; nothing is asked |

The top-level `status` stays about the server itself: an agent without its memory still answers.

## Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `SK_AGENT_CONFIG` | Path to config file | `sk_agent_config.json` |
| `SK_AGENT_DEPTH` | Current recursion depth (internal) | `0` |
| `SK_AGENT_CONVERSATION_DIR` | Opt-in durable conversation store (#4742): directory where conversations and turn journals survive restarts | disabled |
| `HUB_BASE_URL` | OpenAI-compatible **fleet hub endpoint, including `/v1`** — resolves the `${HUB_BASE_URL}` model `base_url` placeholder (`glm-*`, `frognano-4b`, `local-coding`, `local-fast`, the hub `owui-*` entries) | none (#4814) |
| `ZAI_API_KEY` | z.ai API key (if using `api_key_env`) — also the **cluster hub client key** the mini lane and the local-medium role aliases ride on (`frognano-4b`, `local-coding`, `local-fast`, the hub `owui-*` entries), like the `glm-*` entries | - |
| `EMBEDDINGS_API_KEY` | Embeddings endpoint key | - |
| `OPEN_TERMINAL_URL` | Open Terminal API URL handed to the `open_terminal` MCP (stdio seats only — the plugin is `runtimes: ["stdio"]` and its launcher is absent from the container image, #4758). Set it in the **seat environment** (e.g. `http://localhost:8000`, the open-terminal container's published port) | none (#4758/#4814) |

`models[].base_url` and `mcps[].env` values may reference the sk-agent process environment as `${VAR}` (and, for MCP env only, `${VAR:-default}` — default used when `VAR` is unset or empty). The config entry still wins over the inherited environment for its key; only the placeholder is resolved. An unset `VAR` without default is passed through literally and logged as a warning. This is how one config file serves both the container and the host without publishing seat-specific endpoints (vllm#63, #4814).

**Seat `.env` (#5673).** A `.env` file beside the config (`<directory of SK_AGENT_CONFIG>/.env`, never committed) is read at startup by `sk_agent_dotenv.py` — from `load_config()` (hence the server) and by `run_benchmark.py`, `sync_from_template.py` and the nb_coder driver. It fills **only** the variables absent from the process environment; an exported variable keeps priority (even when empty), and without a `.env` nothing changes. A stale `.env` can therefore replace a working key: when a `.env` value differs from the plaintext `api_key` of a `models[]`, `embeddings` or `qdrant` entry naming it, the loader logs one warning per variable name, and `diagnostics` returns the same names in `dotenv_shadowed_keys` (names only, never a value) - check it before restarting a host. `python migrate_secrets_to_dotenv.py` moves the clear-text keys of a seat config into that `.env`: dry-run by default (names and counts only, never a value), `--apply` to write — models, `embeddings` and `qdrant` drop the literal `api_key` for an `api_key_env` variable, an MCP `env` secret becomes a `${VAR}` placeholder (a setting such as `PYTHONPATH` stays in its entry: the `.env` fills the whole process), identical values share one variable, and an existing `.env` entry holding another value stops the run without writing. `sync_from_template.py` keeps those bindings instead of writing the template's `YOUR_*` placeholders.

## Requirements

- Python 3.11+
- **`requirements.txt` is the list** — semantic-kernel, mcp, uvicorn, openai, Pillow, httpx, qdrant-client, PyMuPDF (PDF to images/text), python-docx (DOCX text extraction) and pydantic. `deploy-sk-agent.ps1` installs it at every run and fails when the environment does not satisfy it, so the declared set and the installed set cannot drift apart (#5689). A list written here, or inside a script, is a third list — and it is the one that was wrong: it held six of the ten, and PyMuPDF was missing from it while the docs called it optional.

**Optional** (not declared in `requirements.txt`):
- `pandas` + `openpyxl` - Excel to CSV
- `ffmpeg` - Video frame extraction

## Installation

```bash
cd mcps/internal/servers/sk-agent
pip install -r requirements.txt

# Optional: document/video support
pip install PyMuPDF python-docx pandas openpyxl
```

## Running

```bash
# As an MCP server (stdio)
python sk_agent.py

# Or via npx inspector (debugging)
npx -y @modelcontextprotocol/inspector python sk_agent.py
```

## Testing

```bash
cd mcps/internal/servers/sk-agent
python -m pytest test_sk_agent.py test_config.py -v
```

## Available Models (16 — 14 enabled, 2 disabled with a reason)

### GLM via fleet hub (2) — claudish `${HUB_BASE_URL}` (incl. `/v1`, set per seat — #4814), key = hub client key (#3574)

| ID | Model | Vision | Thinking | Context |
|----|-------|--------|----------|---------|
| `glm-5.3` | GLM-5.3 | ❌ | ✅ | 200K |
| `glm-5.3-flash` | GLM-5.3-Flash | ❌ | ❌ | 131K |

Vision is **not** served through the hub: it strips `image_url` parts before they reach z.ai (VERIFIED, roo-extensions#794). **No local vision route is open on 2026-12-22**: since 21/12 02:30Z the medium engine on ai-01 is text-only (reported by ai-01, 22/12 — the direct route refuses images with HTTP 400, and the relay refuses them on the local route too), so the vision arm `local-vision` is disabled with a `disabled_reason`, and a call to any vision preset is refused typed (`model_disabled`, with the cause).

### Mini tier — SenseNova-Loop-9B-AWQ, two profiles (`frognano-4b`) — economy routing (#4107, volet C of #4085)

The mini tier is the cheapest budget in the fleet: it takes the reading and the mechanical recomputation with objective criteria, while judgement and decisions stay on the medium (doctrine #63). Served from po-2025 through the **hub route** — its `/v1/models` lists the bare ids `frognano-4b`, `mini` and `sensenova-9b` (measured 2026-12-05, 39 ids). Since 2026-12-03 the engine behind those aliases is **SenseNova-Loop-9B-AWQ** (jsboige/vllm#667), not FrogNano-4B. Do **not** point `base_url` at po-2025's direct `:5003`: it would hand the hub transport key to every client and bypass the hub's capture and attribution.

| ID | Model | Vision | Thinking | Context |
|----|-------|--------|----------|---------|
| `frognano-4b` | SenseNova-Loop-9B-AWQ (aliases `mini`, `sensenova-9b`) | ❌ | ❌ | 64K |
| `frognano-4b-thinking` | same engine — thinking arm, the four mini presets resolve to it | ❌ | ✅ | 64K |

One deployment, two profiles (the `swift-1.5-27b` pair pattern). The **no-thinking** entry stays the fast arm: it carries the #2002 cheap-task lane (`summarizer-local`, the pool readers, `mini-log-triager`), which buys latency, and its flag is declared via `extra_body` too so it holds on the conversation path. The **thinking** entry is what the four spec presets use, and it is the measured winner on quality tasks — po-2025:vllm, 2026-12-05 at T = 0, corpus `ed3016c3775f`: **ON 116/120 vs OFF 88/120** (29 won, 1 lost), and 83.5/91 vs 73.0/91 on the 91-item mini bench (p = 0.0029). The old blanket "thinking must stay false" rule was measured on the FrogNano-4B engine on 2026-10-07 (#4085 c.6022769664 — the 4B spent the whole budget on reasoning and returned an empty answer) and is not a property of the 9B; per-call opt-out stays available as `sampling_override` / `chat_template_kwargs {enable_thinking: false}`.

`max_tokens: 4096` on both entries is the output-budget **floor**: 1024 never yields content and 2048 is stochastic (2026-10-07), and on the 2026-12-05 bench `ON@4096` was item-for-item identical to `ON@8192` (median reasoning ~178 tokens, 2 runaway items in both arms), so 8192 would only buy a longer worst case. It lives on the model because the runtime resolves budgets per-call/`agent_spec` > model > global sampling and does not read a preset's `execution.max_tokens`.

**Observing that it thinks**: `call_agent` exposes **no `reasoning` field** — the payload carries `usage.completion_tokens`, and the hub returns `completion_tokens_details: null`. Use the differential instead: same agent, same prompt, an item that needs arithmetic → thinking OFF returns ~12 completion tokens and a wrong answer, ON returns ~90-450 and the right one (measured 2026-12-05 on `mini-summarizer`).

Key: `ZAI_API_KEY` (`api_key_env`) — the **cluster hub client key**, the same env var as the `glm-*` entries; **never** the MINI key, which is the hub→vLLM transport credential and must not leave the hub. The template ships a placeholder only.

### Local medium by ROLE ALIAS (3) — `local-coding` / `local-fast` on the fleet hub, `local-vision` disabled (#3401 point 1; ms#2327)

The template names the **role**; the routing names the engine. When the local model changes, **one hub routing line** moves and this template does not (user arbitration 04/09: « le swap devient 1 ligne routeur »).

| ID | Role | Route | Vision | Thinking | Context |
|----|------|-------|--------|----------|---------|
| `local-coding` | Local medium, thinking arm | hub `${HUB_BASE_URL}`, wire `local-coding` | ❌ | ✅ | 262K |
| `local-fast` | Local medium, no-thinking arm — `enable_thinking=false` also declared via `extra_body` (#2002) | hub `${HUB_BASE_URL}`, wire `local-fast` | ❌ | ❌ | 262K |
| `local-vision` | Local medium, vision arm — **disabled**, `disabled_reason` says why | **direct** `https://api.medium.text-generation-webui.myia.io/v1`, wire `swift-1.5-27b` (route leaves kept for re-enable) | ❌ (disabled) | ✅ | 262K |

**The hub arms declare `vision: false` — measured 2026-12-22 (web2)**: the relay answers HTTP 400 `"This step accepts at most 0 image(s) per prompt"` on `local-coding` and on the raw engine id alike. `_validate_vision` only reads the entry's flag, so a `vision: true` relay entry would pass the gate and fail on every image. **There is no local vision route today**: since 2026-12-21 02:30Z the medium engine is text-only (reported by ai-01, 22/12 — the direct medium route refuses images with HTTP 400 `At most 0 image(s) may be provided in one prompt`, and the relay refuses them on the local route too; profile `myia_vllm/configs/docker/profiles/medium-muse-glimmer-15.yml`). `local-vision` is therefore **disabled with a `disabled_reason`** (option b of the ms#2327 review): a call naming it — or an image call resolving to `vision-analyst` — is refused typed `model_disabled` with that reason, before any LLM call, instead of falling through to the text default. The four vision presets stay declared and cite this role: when a local route measured to accept images exists, set `enabled: true` and `vision: true`, remove `disabled_reason`, and they serve again (if that route is the hub relay, three leaves of the one entry move: `base_url`, `api_key_env`/`api_key`, `model_id`). Measured the same day: the relay also ignores `enable_thinking=false` (`local-fast` thinks with and without the flag) — reported to the hub owner (`ai-01:claudish`).

Every local-medium preset runs on these three ids — `analyst` (fleet default), `vision-analyst` (default vision agent), `coder`, `fast`, the LOT E presets, `swift-delegator`, the `pool-verify` verifier — and the three former OWUI entries below resolve to `local-coding`. Precondition (04/09): **nobody points an alias before the hub's `/v1/models` announces it** — both hub ids measured present (web2, 22/12).

At sync (`sync_from_template.py`): an alias that is new to a seat takes the hub client key from any local entry bound to the same `api_key_env` (step 5) — a seat that already holds `ZAI_API_KEY` on `glm-5.3` does not ship the alias keyless. A same-id local entry that serves **another** `model_id` (an option-B seat keeps `swift-1.5-27b` as the id of its hub-aliased entry) never lends its endpoint, key or env binding to the template entry of that id, and a re-pointed alias lends nothing to its declared successor (step 4): on such a seat `local-vision` keeps its placeholder — the missing-keys banner still counts the disabled entry — and the sync exits 1 instead of borrowing an endpoint from an entry that serves another model.

### vLLM Local Direct (2) — the direct fallback

Since #3401 point 1 these two entries are the **direct fallback** (« la cible de repli reste directe »): no preset references them — the presets run on the role aliases above (`local-vision` is disabled while the engine is text-only; its route leaves name this same direct endpoint). They are what a caller names for a direct call when the hub route is down.

Since 21/12 02:30Z the served medium engine on ai-01 is text-only (reported by ai-01, 22/12: the route answers model `qwen4-35b-a3b` and refuses images with HTTP 400; profile `myia_vllm/configs/docker/profiles/medium-muse-glimmer-15.yml`). The served name `swift-1.5-27b` is kept as an alias across engine swaps — the engine name lives in the hub/compose routing, not in this template (#3401). The earlier engine, Swift-1.5-27B (`ukisai/Swift-1.5-Qwen3.8-27b-W4A16-AWQ`), was served from 25/09; Qwen3.6 35B MoE is retired. Since 11/10 (#3411 option A) the template's canonical ids are the served engine names; the pre-rename alias entries were **retired from the template on 2026-11-15 (#3401)** — a live config that still cites an old id renames the reference to the canonical id (same engine, same endpoint). The canonical entries declare `"succeeds": "<pre-rename id>"` — on a seat that has not synced since the rename and whose local medium `base_url` diverges from the template, the sync inherits the old entry's local key AND endpoint, so a renamed id never deploys keyless (ms#1421 review).

| ID | Model | Vision | Thinking | Context |
|----|-------|--------|----------|---------|
| `swift-1.5-27b` | served id `swift-1.5-27b` (engine since 21/12: text-only, reported by ai-01) | ❌ | ✅ | 262K |
| `swift-1.5-27b-no-thinking` | same route, low-reasoning arm — `enable_thinking=false` + `reasoning_effort=low` via `extra_body` | ❌ | ❌ | 262K |

### Former OWUI entries (4) — re-pointed onto `local-coding` (#3401 option B, 02/12), one entry disabled with a reason

The entries that used to route through the OWUI proxy (OWUI key family, never provisioned on most seats) now take the hub role alias `local-coding` — three of the four. **Entry ids are kept**, so the presets that cite them keep resolving. The OWUI-side persona is **not** carried: the `owui-*` agents keep their prompts verbatim — carry a persona that matters in the agent definition, not through OWUI (ai-01 decision 02/12).

| ID | Serves | Vision | Thinking | Context |
|----|--------|--------|----------|---------|
| `owui-swift-1.5-27b` | `local-coding` (hub) — `coder-local` | ❌ | ✅ | 262K |
| `owui-expert-analyste` | `local-coding` (hub) — `owui-analyst` | ❌ | ✅ | 131K |
| `owui-redacteur-technique` | `local-coding` (hub) — `owui-writer` | ❌ | ✅ | 131K |
| `owui-vision-expert` | **direct** medium route, wire `swift-1.5-27b` — **disabled**, `disabled_reason` says why; no preset cites it | ❌ (disabled) | ✅ | 131K |

`owui-vision-expert` follows the role alias `local-vision` off the relay: no local route accepts images while the medium engine is text-only (HTTP 400 — relay measured 22/12, direct route reported by ai-01), so a `vision: true` entry here would pass sk-agent's own gate and fail on every image. It is disabled with a `disabled_reason` (ms#2327 review, option b) — a call naming it gets the typed `model_disabled` refusal — and shares `local-vision`'s re-enable condition. `coder-local`, which cites `owui-swift-1.5-27b`, had its prompt corrected: the entry serves `local-coding` without vision.

Purged (dead): `omnicoder-9b` + `owui-omnicoder-9b` (GPU 2 freed 30/04), `owui-glm-4.7-flash-*` (local GLM archived), `glm-5.1`/`glm-5`/`glm-4.6v`/`glm-4.7-flash` direct z.ai entries (superseded by glm-5.3/glm-5.3-flash via hub, user mandate 22/09).

## Available Agents (42)

### Core Agents (13)

| ID | Model | Vision | Thinking | Tools | Memory | Description |
|----|-------|--------|----------|-------|--------|-------------|
| `analyst` | local-coding | ❌ | ✅ | searxng, playwright, markitdown | ✅ | General analyst — **fleet default, local** (user mandate 22/09; role alias since #3401). No vision on the relay route (22/12): an image goes to `vision-analyst` (the default vision agent), which today refuses typed — no silent text answer |
| `analyst-glm5` | glm-5.3 | ❌ | ✅ | searxng, playwright, markitdown | ✅ | Cloud twin of analyst (heavy tasks, local-down fallback) |
| `analyst-fast` | glm-5.3-flash | ❌ | ❌ | searxng | ❌ | Fast analyst (hub) |
| `fast-responder` | glm-5.3-flash | ❌ | ❌ | — | ❌ | Quick answers / triage (hub) |
| `vision-analyst` | local-vision | ❌ (disabled) | ✅ | searxng, playwright, markitdown | ❌ | Vision specialist — **default vision agent, currently DISABLED with `local-vision`**: no local route accepts images while the medium engine is text-only (reported by ai-01 22/12); a call is refused typed `model_disabled` with the reason |
| `vision-local` | local-vision | ❌ (disabled) | ✅ | searxng, playwright, markitdown | ❌ | Local vision+thinking — role alias `local-vision`, **disabled** while the medium engine is text-only (refused typed with the cause) |
| `vision-local-owui` | local-vision | ❌ (disabled) | ✅ | — | ❌ | Local vision — role alias `local-vision`, **disabled** while the medium engine is text-only (refused typed with the cause; #3401) |
| `coder` | local-fast | ❌ | ❌ | open_terminal, searxng | ❌ | Local coding (hub role alias local-fast) |
| `coder-local` | owui-swift-1.5-27b | ❌ | ✅ | — | ❌ | Local coding, thinking (hub role alias local-coding via the former OWUI entry — no vision on the relay, 22/12) |
| `fast` | local-fast | ❌ | ❌ | — | ❌ | Fastest reliable (local no-thinking) |
| `fast-local` | local-fast | ❌ | ❌ | — | ❌ | Fast local (hub role alias local-fast) |
| `fast-local-thinking` | local-coding | ❌ | ✅ | — | ❌ | Local with thinking (hub role alias local-coding) |
| `qwen-local` | local-coding | ❌ | ✅ | — | ❌ | Local medium (hub role alias local-coding; id kept; no vision on the relay route) |

### Operational Agents (4)

| ID | Model | Role |
|----|-------|------|
| `config-auditor` | glm-5.3 | Configuration audit |
| `log-analyzer` | glm-5.3 | Log analysis |
| `commit-reviewer` | glm-5.3-flash | Code review (#1748 casting: oracle top score, 4.60) |
| `guardian-sentinel` | glm-5.3 | System health surveillance |

### Deep Search Agents (3)

| ID | Model | Tools | Memory |
|----|-------|-------|--------|
| `researcher` | glm-5.3 | searxng, playwright, open_terminal, markitdown | ✅ |
| `synthesizer` | glm-5.3-flash | — | ❌ |
| `critic` | glm-5.3 | — | ❌ |

### Deep Think Agents (4)

| ID | Model | Role |
|----|-------|------|
| `optimist` | glm-5.3 | Opportunity finder |
| `devils-advocate` | glm-5.3 | Risk identifier |
| `pragmatist` | glm-5.3 | Implementation planner |
| `mediator` | glm-5.3-flash | Consensus builder |

### PR Review Agents (5, #1587)

| ID | Model | Role |
|----|-------|------|
| `fast-reviewer` | glm-5.3-flash | Tier 1 diff-only reviewer |
| `integration-reviewer` | glm-5.3 | Tier 2 context-aware reviewer |
| `context-explorer` | glm-5.3 | Code context around PR changes |
| `regression-hunter` | glm-5.3 | Git-history regression risks |
| `security-executor` | glm-5.3 | Deep security analysis |

### OWUI Custom Agents (3)

| ID | Model | Role |
|----|-------|------|
| `owui-analyst` | owui-expert-analyste (hub role alias local-coding) | Structured French analysis |
| `owui-writer` | owui-redacteur-technique (hub role alias local-coding) | Technical documentation |
| `owui-vision` | local-vision (**disabled** — no local vision while the medium engine is text-only) | Vision analysis (refused typed `model_disabled` with the cause) |

### Mini tier presets (4) — delegate the mechanical work

Each preset states in its own `description` what the calling agent may hand over, and that **source code goes in the prompt** (sk-agent *attachments* accept office/media only — `.py`/`.ps1` are refused; hand code over as a `source_file`, which injects the content verbatim, instead). All four run `frognano-4b` (no-thinking) and carry the economy rule (#63).

| ID | Tools | What to delegate | Budget floor |
|----|-------|------------------|--------------|
| `mini-coder-fix` | open_terminal | Single-file corrective diagnosis; code pasted in the prompt | 4096 |
| `mini-repo-scan` | open_terminal (read-only by instruction) | Repository inventory: structure, dependencies, risks | 4096 |
| `mini-summarizer` | markitdown | Faithful condensation to a fixed shape — the flagship token-economy delegation | 4096 |
| `mini-web-research` | searxng | Source collection against a precise question, no synthesis | 4096 |

### Delegating preset (1) — the medium works by delegation

| ID | Model | Tools | Description |
|----|-------|-------|-------------|
| `swift-delegator` | local-coding | sk_agent | Fleet medium (hub role alias local-coding) that keeps the judgement and delegates short, tooled, verifiable sub-tasks to the mini presets through the self-inclusion plugin. A child failure is reported and finished by the medium — never a silent gap. |

## Usage Guide — which agent for what (#4085 volet D)

Short guide for callers. Defaults are right most of the time: `call_agent` without
`agent` runs `analyst` (local, full tool belt). Deviate only when a row says so.

| You need | Call | Why |
| -------- | ---- | --- |
| General analysis | `analyst` (default) | Local medium via hub role alias `local-coding`, searxng + playwright + markitdown |
| Heavy analysis while local is down | `analyst-glm5` | Cloud twin, same tool belt |
| Quick triage, cheap | `fast-responder`, `analyst-fast` | Hub flash models, minimal tools |
| Images / screenshots | none today | No local vision route: `local-vision` is disabled while the medium engine is text-only (reported by ai-01 22/12) — `vision-analyst` and the other vision presets are refused typed `model_disabled` with the cause; the hub strips images (#794) |
| Code edit or verify on this machine | `coder` | Carries `open_terminal` |
| PR review | `review_pr` | Picks its review tier itself — three tiers (#1587) |
| Structured French deliverable | `owui-analyst`, `owui-writer` | Expert presets — persona in the agent prompt, served on hub role alias `local-coding` |
| Multi-perspective deliberation | `run_conversation` + `deep-think` | 4-agent group chat |
| Sourced research | `run_conversation` + `deep-search` | researcher → synthesizer → critic |
| Cheap mechanical sub-tasks | via `swift-delegator` | Delegates to `frognano-4b` mini presets (#4107) |

**stdio vs mcp-tools.** Every entry in `mcps` is spawned by sk-agent itself as a
**local stdio subprocess** — plugin isolation is free (`venv-markitdown` runs mcp 2.x
while the main venv stays on 1.x). An agent's `mcps` list is the **default** set for its
turns: a single call can narrow or swap it with `mcp_overrides` (`{"add": …}`,
`{"remove": …}`, `{"replace": …}`) or `agent_spec.mcps`, and can never widen beyond the
agent's capabilities. `list_agents` reports each agent's configured `mcps`;
`list_tools` shows the tools loaded in the **first initialised kernel** — useful for
debugging plugin wiring, not for a per-agent inventory.

**Known limits.**

- **No local vision today** — the hub strips images (#794), the relay refuses them on the local route (HTTP 400, measured 22/12) and the direct medium route is text-only since 21/12 02:30Z (reported by ai-01 22/12): `local-vision` and `owui-vision-expert` are disabled with a `disabled_reason`, and an image call is refused typed `model_disabled` with the cause instead of silently reaching a text model.
- **Attachments accept office/media only** — `.py`/`.ps1` are refused as attachments; text corpora go through the `source_file` channel (verbatim prompt injection, capped) or inline in the prompt (the mini presets enforce this).
- **Images need a model configured with vision, on every path** (roo-extensions#5938) — an image or a video whose resolved model declares `vision: false` is refused typed `{"error": "model_no_vision", "agent_id", "model_id", "reason"}` before any engine call (the reason carries the model's `disabled_reason` when declared); the engine's raw `400 At most 0 image(s)` no longer reaches the caller.
- **In `auto` mode the document decides its agent** (roo-extensions#5938) — the text layer is probed BEFORE the agent is resolved: a textual PDF is read by the default text agent (it used to be routed to the vision agent, so a seat with `local-vision` disabled refused it although the text sufficed); a scanned one keeps the vision requirement and is refused with the vision agent's reason (#3389 stays closed). `mode=text` still lifts it. A document by URL is fetched once for the probe and once for the extraction.
- **A URL with no known extension is typed by its Content-Type** (roo-extensions#5938) — `https://arxiv.org/pdf/1706.03762` reads as `.03762` from the path; a bounded HEAD (GET headers as fallback) decides: `application/pdf` is read, `text/html` is refused. A known extension keeps the extension routing; a LOCAL file with an unknown extension keeps the refusal.
- **Thinking doubles latency** on the medium engine — prefer the `-no-thinking` variants (`coder`, `fast`, `fast-local`) unless reasoning is needed. On the direct fallback the low-reasoning arm declares `reasoning_effort: low` (since the 21/12 swap the chat template reads it instead of `enable_thinking`, reported by ai-01 22/12).
- **Timeouts and budgets** follow the timeout chain (#3797) and per-model budget overrides; the mini-tier budget floor is 4096 tokens (#4107).
- **Prompt cache: stable content first, the question last** — every provider behind sk-agent keys its cache on the exact prefix of the request and needs no session id from the caller. Document pages, video frames and the `source_file` block are therefore sent before the prompt, and the `source_file` delimiter is a digest of the content: a second question on the same file re-reads it instead of re-paying. Inline text follows the same rule on the caller's side: corpus first, question last.
- **Usage telemetry** (`usage.jsonl`) records tool, duration, agent, model and token usage (prompt/completion, summed over every completion of a call, plus `prompt_tokens_max`, the largest single prompt, and `cached_tokens`, the part read from the provider's cache — absent when the provider reports none; `call_agent` only; `run_conversation`/group chat are not instrumented) — never content (ms#1387, ms#1612, ms#1790).

## Changelog

### v2.7 (2026-12-22) — the template names a ROLE, not a model (#3401 point 1)

- **Local medium by role alias**: `local-coding` (thinking) and `local-fast` (no-thinking) on the fleet hub; `local-vision` (vision) stays declared on the direct route, **disabled with a `disabled_reason`** while no local route accepts images. Every local-medium preset cites a role alias — a model swap is one hub routing line and the template does not move
- **No local vision route — declared (ms#2327 review, option b)**: the hub relay refuses images on the local route (HTTP 400, measured from web2 22/12) and ignores `enable_thinking=false`; since 21/12 02:30Z the direct medium route is text-only too (HTTP 400 reported by ai-01, 22/12). The hub arms and the direct fallback declare `vision: false`; `local-vision` and `owui-vision-expert` are `enabled: false` with a `disabled_reason`; the four vision presets (`vision-analyst`, `vision-local`, `vision-local-owui`, `owui-vision`) stay declared and cite the disabled role
- **Typed refusal for a deliberately disabled model**: a model entry may carry `disabled_reason`; a call naming it — or an image call resolving to the default vision agent — gets `{"error": "model_disabled", "agent_id", "model_id", "reason"}` (`agent_spec` reports the reason in its `details`), before any LLM call, instead of falling through to the text default; `list_agents` drops agents whose model is disabled
- **Low-reasoning arm on the direct fallback**: `swift-1.5-27b-no-thinking` declares `reasoning_effort: low` beside `enable_thinking: false` — the 21/12 chat template reads `reasoning_effort` (low cut direct output ≈60 %: median 316 → 117 completion tokens, reported by ai-01 22/12); through the hub neither switch has an effect
- **OWUI entries re-pointed** (option B, 02/12): `owui-swift-1.5-27b`, `owui-expert-analyste`, `owui-redacteur-technique` → `local-coding` on the hub, ids kept; `coder-local` prompt corrected (no vision on the relay route)
- **Direct fallback kept**: `swift-1.5-27b` / `swift-1.5-27b-no-thinking` stay declared, referenced by no preset
- **Sync** (`sync_from_template.py`): step 5 — an entry naming `api_key_env` inherits the key from a local entry bound to the same env var; step 4 — a re-pointed alias (local `model_id` differs from the template's) lends nothing to its declared successor; same-id entries serving another `model_id` lend neither endpoint nor env binding
- **Tests**: retired-identifier scan on every routing field (`qwen3.6-35b`, `Local.qwen3.6`), role-alias and vision-path assertions, sync guards, typed `model_disabled` witnesses (template + synthetic) — 16 models (14 enabled) / 49 agents

### v2.6 (2026-12-05) — mini tier: engine identity, 64K context, twin budget (#4085, #4107)

- **Engine identity corrected**: the served id `frognano-4b` is **SenseNova-Loop-9B-AWQ** since 2026-12-03 (jsboige/vllm#667), not FrogNano-4B; the hub publishes the bare ids `frognano-4b`, `mini`, `sensenova-9b` (measured 2026-12-05, 39 ids). The "thinking must stay false" rule was measured on the 4B and is scoped in the config to the fast arm + #2002 lane — the thinking arm is the existing `frognano-4b-thinking` entry, which the four mini presets already resolve to
- **`context_window` 32768 → 65536** on both mini entries — what the engine reports; the hub side already declares 65 536
- **`max_tokens` 8192 → 4096** on both mini entries; on the 2026-12-05 bench (thinking arm), `ON@4096` was item-for-item identical to `ON@8192` (median reasoning ~178 tokens, 2 runaway items in both arms), so 8192 only bought a longer worst case; 4096 stays the measured floor (2048 cut 1.6 % of items with empty content)
- **No preset re-pointing in the template** — it already bound the four mini presets to the thinking twin; a seat whose live config still points them at the no-thinking entry measures the −28-item tier and must be resynced (that was the whole gap)
- 11 models / 48 agents

### v2.5 (2026-11-15) — alias retirement + OWUI rename (#3401 item 3)

- **Aliases retired**: the template no longer ships the deprecated `qwen3.6-35b-a3b` / `qwen3.6-35b-no-thinking` entries (30-day window from v2.4 closed). A live config still citing an old id renames the reference to the canonical id — the `succeeds` fields stay so a not-yet-synced seat inherits its local pre-rename key AND endpoint (ms#1421)
- **OWUI entry renamed**: `owui-qwen3.6-35b` → `owui-swift-1.5-27b` with `"succeeds": "owui-qwen3.6-35b"` for key inheritance; the three `owui-*` agents citing it follow. `model_id` audited to `Local.swift-1.5-27b` — verified chat-level 200 by ai-01 15/11 12:10Z with an unknown-name 404 control (no fallback; `Local.*` ids are served by the OWUI→vLLM connection, which is why earlier preset-table reads missed them)
- **nb-coder example**: the gated Swift entry is `swift-1.5-27b-nbcoder` (`model_id: swift-1.5-27b`); a seat already carrying the old id renames its live entry in place
- `deploy-sk-agent.ps1` inline fallback and `benchmark_models.py` roster aligned; 9 models / 42 agents

### v2.4 (2026-10-11) — canonical swift-1.5-27b ids (#3411, fleet audit option A)

- **New canonical ids**: `swift-1.5-27b` (+ `swift-1.5-27b-no-thinking` preset) — the served engine name, so `list_agents` states what actually runs
- **Deprecated aliases**: `qwen3.6-35b-a3b` and `qwen3.6-35b-no-thinking` kept ~30 days (removal ~2026-11-10) — ad hoc agent_specs (extends + model) citing them keep resolving; the server keeps serving both names
- **Successor key inheritance** (sync, ms#1421 review): the canonical ids carry `"succeeds": "<alias id>"` — on a seat whose local medium `base_url` diverges from the template (ai-01 `host.docker.internal`), `sync_from_template.py` step 4 inherits the alias's local key AND endpoint, so a renamed id never deploys keyless against an unreachable URL
- **Presets re-pointed**: the 8 thinking and 7 no-thinking medium presets (incl. the pr-review-tier1 inline synthesizer) now cite the canonical ids; OWUI entries unchanged (OWUI-side naming, changes when OWUI renames)
- 9 models / 42 agents

### v2.3 (2026-10-07) — mini tier + delegation (#4107, volet C of #4085)

- **New model**: `frognano-4b` (FrogNano-4B, alias `mini`, served from po-2025) — `thinking: false` by correctness (at `thinking: true` the 4B returns an empty answer), 32K context, `max_tokens: 4096` output-budget floor **measured through the hub** (2026-10-07), key through the cluster hub client key `ZAI_API_KEY` (never the MINI transport key)
- **4 mini presets**: `mini-coder-fix`, `mini-repo-scan`, `mini-summarizer`, `mini-web-research` — each description states what the caller may delegate, that code goes in the prompt, and the economy rule (#63)
- **Delegating preset**: `swift-delegator` (fleet medium + the `sk_agent` self-inclusion plugin) — delegates short, tooled, verifiable sub-tasks; a child failure is reported and finished by the medium
- **Guards**: tests drive the template's own self-inclusion entry through the recursion ceiling (refusal before plugin construction, no orphan bookkeeping) and assert a failing child degrades without wedging the parent
- 9 models / 42 agents

### v2.2 (2026-09-23) — user mandate 22/09 (glm-5.3 era)

- **Local by default**: `analyst` (default_agent) and `vision-analyst` (default_vision_agent) now run `qwen3.6-35b-a3b` locally; `analyst-glm5` is the explicit cloud twin (fallback when :5002 is down)
- **GLM lineup**: glm-5.1/glm-5/glm-5-fast/glm-4.7-flash (direct z.ai) superseded by `glm-5.3` + `glm-5.3-flash` via the fleet hub (#3574)
- **Vision stays local**: the hub strips `image_url` parts (roo-extensions#794) — cloud GLM vision deferred until the claudish passthrough fix
- **Purged dead models**: `omnicoder-9b`, `owui-omnicoder-9b`, `owui-glm-4.7-flash-*`
- 8 models / 32 agents

### v2.1 (2026-04-09) — Issue #894

- **13 models**: z.ai cloud (4) + vLLM direct (2) + OWUI proxy (4) + OWUI custom (3)
- **25 agents**: Full coverage of thinking/vision combinations across all model sources
- **New model field**: `thinking` flag on ModelConfig for reasoning capability tracking
- **New agents**: `fast-local`, `fast-local-thinking`, `analyst-glm5`, `coder-local`, `vision-local-owui`, `qwen-local`
- **OWUI proxy models**: Separate entries for thinking vs non-thinking variants
- **151 tests**: Config (51) + agent/integration (100), all passing

### v2.0 (2026-02-16)

- **Agent-centric architecture**: Models/MCPs are shared pools, agents compose them
- **Multi-agent conversations**: `run_conversation` tool with DeepSearch and DeepThink presets
- **Vector memory**: Per-agent Qdrant memory with TextMemoryPlugin
- **Unified API**: `call_agent` replaces ask/analyze_image/zoom_image/analyze_video/analyze_document
- **Dynamic descriptions**: Tool descriptions generated from live config
- **Config v2**: New schema with agents, embeddings, qdrant, conversations sections
- **Backward compatible**: v1 configs auto-migrate, deprecated aliases still work
- **125 tests**: Config (51) + agent/integration (74), all passing

### v1.x (2026-02-12 to 2026-02-16)

- Multi-model support with per-model kernels
- Vision, video, and document analysis
- Self-inclusion with depth-limited recursion
- MCP plugin integration (SearXNG, Playwright)
- Intermediate step visibility
