# Tool contract notes — what the published descriptions no longer carry

Published MCP tool descriptions are deliberately short: verb and object, one line of
intent, the action list, then a one-line pointer to the section below. Everything the
wire no longer carries — pitfalls, exceptions, defaults that are behaviours rather than
schema fields, and the issue numbers that explain them — is kept here.

Written for the description-compaction campaign (roo-extensions#5341, EPIC #5338 volet A).
Referenced by `conversation_browser`, `roosync_dashboard`, `roosync_indexing` and
`roosync_messages` (lot 1), by `claudish_traffic`, `roosync_claudish_cascade`,
`roosync_config` and `roosync_harmonization` (lot 2), by `export_data` and
`roosync_diagnose` (lot 3), and by `codebase_search`, `roosync_compare_config` and
`roosync_inventory` (lot 4). Lot 5 compacted the PARAMETER descriptions of
`roosync_indexing`, `roosync_dashboard`, `conversation_browser` and `roosync_messages`
(the bullets below carry what those descriptions used to state). Lot 6 (2026-12-22)
removed the last issue references carried by *published* parameter descriptions
(descriptions served by `tools/list`), without touching the surrounding sentence:
`roosync_search`, `read_vscode_logs`, `roosync_baseline`, `roosync_inventory`,
`roosync_mcp_management` and `roosync_storage_management` — their sections below keep
the numbers. Legacy tool objects no longer served (e.g. `roosyncReadDefinition`) still
cite their issues in source; those strings reach no client. Issue numbers are
roo-extensions issues unless prefixed with `ms#`; `RX` and `CONS` labels are historical
labels of the same tracker.

Paths are relative to `servers/roo-state-manager/`.

---

<a id="conversation-browser"></a>

## conversation_browser

### Actions

| action | does |
|---|---|
| `list` | list stored conversations, one line per session (time ago, human size, short workspace, machine id, pagination) |
| `tree` | render the parent/child task tree of one conversation |
| `current` | resolve the calling session's task |
| `view` | render a task, or a chain/cluster, within the requested output budget |
| `summarize` | `trace` = stats and timeline; `cluster` = parent-child aggregate |
| `rebuild` | rebuild the skeleton cache |

### Notes and pitfalls

- Always start with `list`: every other action needs a task id discovered there.
- `summarize`: synthesis is disabled (#788) — use `trace` or `cluster`.
- `view`: use `smart_truncation: true` for conversations above 10K characters.
- Usability criteria, validated (#3174 AC4):
  - `view` renders within the requested budget and is self-sufficient (no second call needed);
  - `list` lets a caller pick a session from its output alone — `ago`, `sizeHuman`,
    `workspaceShort`, `machineId`, pagination;
  - `summarize` reports exact numbers without render noise (no `<style>` block).
- `source` (#5844): `list` defaults to `all` — Roo/Zoo tasks and Claude sessions
  together. `source: "roo"` keeps the Roo/Zoo-only listing (#5830), `"claude"` the
  Claude-only one. A `machineId` naming another seat skips the local Claude scan
  (its rows are only ever stamped with this seat's hostname); the shared cache,
  Tier 3 archives and the PG tier still serve that seat's rows.
- `pg_tier.contributed` counts the rows the PG tier added BEFORE the filters run
  (`rows_read` is what its query returned); a row counted there may be absent from
  the response — `pg_tier` is a diagnostic of the tier, not a count of results.
- `per_page` (#1245): integers 1-9 are floored to 10 at runtime; the schema accepts 1-100.
  `per_page: 1` therefore returns 10 rows — the floor is the documented behaviour, not a clamp to hide.
- `per_page`, `messageStart`, `messageEnd` (#4002): bounded — NaN, 0 or floats are
  rejected loudly at runtime, and NaN can no longer bypass the `start > end` guard.
- `startIndex`/`endIndex` are `summarize`-only (1-based, inclusive). `view` refuses them
  loudly (#2235) instead of rendering the whole thread: page a `view` with
  `messageStart` (0-based, inclusive) and `messageEnd` (0-based, exclusive).
- A conversation in progress (#6123): `view` keeps what it read in memory, and compares
  that copy with its source before serving it — the size of the local transcript, or the
  message count of the store. When the source holds more, the conversation is read again
  and the answer says so (`Conversation relue : … (N → M entrées)`, in bytes when the
  transcript is served in part). A long local
  transcript is served as its head and its last part: that last part moves when the file
  grows, so page a live session with `messageTimestamp`, not with an index kept from an
  earlier call. A session of the store is announced as such at every call; when the store
  does not answer within 3 s, the copy is served and called a copy.
- `messageTimestamp` (#5998): anchor a `view` on a message by its ISO 8601 timestamp.
  This is the pointer `roosync_search` publishes (`drill_down.messageTimestamp`) —
  the search numbering (indexed JSONL lines) and the view numbering (rendered
  sequence: messages + tool actions) are two different numberings and neither
  converts into the other, so an index published by one side opened another
  passage on the other side. The anchor wins over `messageStart`/`messageEnd`;
  `window` (default 3) is the half-window rendered around it. An anchor absent
  from the served sequence fails loudly, naming the cause (truncated local
  window, or a store without that message) — it never renders something else.
  Two messages at the same distance are refused as ambiguous, with one exception:
  at the same millisecond an empty message gives way to the one that carries text
  (the search never indexes an empty message).
- `max_output_length` (#5342) bounds `view`, `summarize` and `tree` alike: 300,000
  characters when absent; `summarize` and `tree` raise anything under 4,000 to it. What is
  over it is cut between two units, and the answer says at its top what it holds and how to
  get the rest:
  - `summarize` `trace` (markdown, html): the longest run of WHOLE messages, and the
    `startIndex` of the next call (the `endIndex` of the call is repeated). A single message
    over the limit is cut in its middle, and the notice says so. On a session still being
    written, the numbers can shift between two calls. `filePath` writes the whole trace;
    the `json` form carries counters only and is never cut;
  - `summarize` `cluster`: `content` is cut in its middle; the `json` form stays parseable,
    carries `truncation: {max_output_length, content_shown, content_total, tasks_shown,
    tasks_total, next}`, and cuts the end of `taskIndex` only when the task list is over the
    limit by itself (its other fields, about 3,000 characters, are always served);
  - `tree`: whole tasks — the way from the root to the requested task, then its descendants,
    then the rest of the family, level by level. `childrenOmitted` says where tasks are
    missing and how many; totals and depth are those of the WHOLE tree. The `json` form
    carries `truncation: {max_output_length, shown_nodes, total_nodes, next}`; the three
    text forms open with the same facts.
  `truncation` is absent from an answer that was not cut. `list` is bounded by its page
  (`per_page` ≤ 100, every text field of a row cut at the source).
- `summarize` `cluster` does not read `startIndex`, `endIndex` nor `filePath`: these belong
  to `trace`.
- A session file over the read bound is read from both ends (#6061): `trace` says so —
  « Lecture partielle » with the store's message count, `partialRead: true` in `json`.
- The view header counts messages and actions on the **served sequence** (#5998):
  their sum is `messageRange.total`, the only bound of `messageStart`/`messageEnd`.
  `list` still shows the write-time `messageCount`, which can differ.
- `includeArchives`: includes the cross-machine GDrive archives (Tier 3) in a `list`
  result; the archive cache must have been loaded (`waitForArchives` blocks until it is).
- `waitForArchives` (#3255): blocks until the Tier 3 archive cache is ready, bounded to
  45 s. Default false renders local results immediately; the response then carries the
  real `tier3.status`: `ready`, `loading`, `deferred` or `failed`. A PG-first seat
  reports `deferred`, not `loading`, when the archive tier is simply not served
  (#4151 S3).
- `detailLevel` (#881): `NoTools` is an alias of `Compact`; `NoToolParams` masks tool
  parameters and keeps tool results (debug).
- `includeCss` (#3178): opt-in, default false — CSS is included in HTML output only when
  asked.

### Identifiers — which `list` ids open where, and with which `source` (#5233, #5234)

- **Only the ids `list` prints are accepted**, verbatim:
  - Claude sessions: `claude-<project>--<sessionUuid>` (one line per session, #937), where
    `<project>` is the session directory name (`c--dev-roo-extensions`). A legacy
    `claude-<project>` line (no session suffix) still opens, as the whole project.
  - Roo/Zoo tasks: the task id `list` prints — the directory name under
    `<storage>/tasks/` (a UUID for Roo tasks).
  - Synthetic condensation summaries: `_cond-<dashboard key>-<stamp>` — last bullet.
- **A Claude session's UUID alone is not an id.** `list` never returns it; `view` answers
  `Task with ID '…' not found in cache.`; `summarize` with `source: "claude"` answers
  `Conversation avec taskId … introuvable`. `view` takes the id as `task_id` (`taskId` is
  the `summarize` alias and `view` refuses it, #3173); `summarize` takes `taskId` (or
  `task_id`).
- **`summarize` `source`**: omitted or `roo` reads the Roo/Zoo cache — a `claude-…` id is
  resolved from the Claude store, then Tier 3, then the PG copy. A local session is read
  from its transcript at every call, messages up to 2,000 characters, exactly as with
  `claude` (#6123: that call used to read the shared copy, 400 characters per message and
  the state of the first read); `claude` opens only a
  `claude-<project>` id whose project owns it locally (or its PG copy) — no other project
  is scanned, a mismatch is « introuvable » (#5233, measured 12/12: a bare UUID rendered
  an empty trace of another task); `all` resolves by prefix (`claude-` → claude, else roo).
- **Synthetic condensation tasks** (`_cond-<dashboard key>-<stamp>`, #2825 volet A) are the
  archives a dashboard fallback truncation writes for the indexer — not conversations.
  `list` leaves them out of every result, `source: "all"` included, and returns them only
  for `source: "condensation"`, each with `source: "condensation"` (never `zoo`). When rows
  are left out, the response carries `condensation_rows_omitted: <n>` beside `pagination`
  (absent at zero). `view` and `summarize` refuse them and print the complete
  `roosync_dashboard` call that reads the archive instead (`action: "read_archive"`,
  `type: "global" | "machine" | "workspace"`, `workspace` or `machineId` for those boards,
  `archiveFile`); a key read from the id alone is sanitised (`my.project` → `my_project`),
  so the message flags it as approximate. `source: "condensation"` on any action other
  than `list` is a validation error, not a silent fallback.

---

<a id="roosync-dashboard"></a>

## roosync_dashboard

### Actions

| action | does |
|---|---|
| `read` | read a dashboard section |
| `write` | replace the status section |
| `append` | append an intercom message |
| `list` | list available dashboards (no `type` needed) |
| `delete` | delete a whole dashboard |
| `merge` | merge a forked/twin key into this dashboard |
| `read_archive` | read an archive file, or list the archives |
| `read_overview` | read the fleet overview |
| `refresh` | regenerate the fleet report |
| `update` | create-or-replace the status section, or write a lane's pinned block |
| `scrub` | mask secrets in the live dashboard, file and PG mirror (#3584) |
| `census` | read archived journal rows carrying given tags (#5002) — the permanent record behind the sliding archive window |
| `user_questions` | read-only view of the questions asked to the user (#5295) |

### Notes and pitfalls

- `read` is bounded (#5342). A markdown read serves the newest intercom messages, whole
  and without a gap, up to `maxChars` characters (default 8000; `0` = no limit;
  counted as in `sizes`, content + 110 per message); `intercomLimit` bounds their
  number too, the smaller of the two wins. The newest message is always served, even
  when it is larger than the budget. When something is left out, the reply says so
  before the messages: how many, then one line per older message (position, time, lane,
  first line, size, and a flag when it names the reader; 40 lines at most). To go on:
  same call with the `messageEnd` it gives, until `resume` is `null`; one message:
  `messageEnd: n, intercomLimit: 1`. Positions change when the dashboard is condensed:
  a `messageEnd` past the end is refused, read again without it. `mentionsOnly` filters
  before the page is taken. With `format: "json"` the same facts are in `truncation`,
  absent when nothing is missing, and there is NO default budget: programs read that
  format, and a cut they do not check would look like an empty dashboard.
- `update` (v3) is create-or-replace on the status section, with the same keys as
  `write`; the intercom stays append-only through `append`.
- Workspace keys are checked at write time (#5140, ai-01 review of 23/12): an
  `append`, `write` or `update` on a `workspace` dashboard is refused, the expected
  key named in the message, when its workspace is a Claude project folder name
  (`<letter>--…`: `d--dev-claudish` → `workspace-claudish`, the longest existing key
  whose name ends the received value after a `-`, compared without case or accents)
  or the twin of an existing key (two keys that differ only by case, accents or a
  separator: the most recently written is canonical, the other is refused — PG
  `lastModified`, file mtime as fallback). Same rules per cross-post target, which
  never redirects; a retired key is left to the #3782 redirect on the primary write.
  A path, `%3A`, `machine:workspace` or `workspace-<x>` still folds as before, with
  no refusal, and `message` ends with `Clé écrite : '<key>'` when the received value
  differs from the key's name. A genuinely new key stays allowed; existing twins are
  not merged; `read` is unchanged; the guard fails open when the store or the dates
  do not answer.
- The default workspace is checked too (#5870): an `append`, `write` or `update` on
  a `workspace` dashboard is refused, the expected key named, when no `workspace` is
  given AND the default resolves INSIDE the server's own package folder
  (`roo-state-manager`) — the case where the launcher transmits its own `cwd` as
  `WORKSPACE_PATH` and the write would land on `workspace-roo-state-manager`, a
  dashboard that belongs to no workspace (seven messages written there on 27/12).
  An explicit `workspace` always passes, and so does an asserted identity
  (`request-context`, `ROOSYNC_WORKSPACE_ID`) — a `WORKSPACE_PATH` pointing at a
  real workspace passes. The expected key is the caller's own `author.workspace`
  when it has one, otherwise the message asks for an explicit `workspace`. `read` is
  unchanged: the faulty key stays readable for diagnosis.
- `scrub` (#3584) retroactively masks secrets in the LIVE dashboard (file + PG mirror).
  It only knows the secrets held in this process's environment; archives and journal
  history need the manual withdrawal procedure.
- A successful condensation replays the summaries a failed pass never wrote
  (#5015): the `append` result's `condenseDiagnostic[].fallbackReplay` lists the
  `*-fallback.md` archives of the same key that received their summary
  (`replayed`), those that did not and why (`failed`), and `deadlineReached`
  when the replay budget ran out — the next successful pass picks them up again.
  A replayed archive carries `summaryReplayedAt` / `summaryReplayedBy` in its
  frontmatter and a `## Résumé rejoué (#5015, …)` section before the archived
  status; `read_archive` still returns the original messages. An archive already
  marked `summaryReplayedAt` or `backfilledAt` (written by
  `scripts/roosync/backfill_fallback_summaries.py`) is skipped. Only archives
  present in the local archive directory are replayed, one LLM call each
  (`FALLBACK_REPLAY_BUDGET_MS`, default 120 s; a non-positive or unreadable value
  keeps 120 s). A partial read — fewer messages parsed than the header's
  `messageCount` declares — is refused (`partial-read:<read>/<declared>`) and the
  file is left untouched, so a truncated read can never rewrite the archive
  without the missing messages.
- `census` (#5002) reads the archived journal rows carrying the given tags — as a tag or
  as the leading `[TAG]` token of the body (`leadingTokens: true`) — of any age.
  `success: false` with `pgCensusWindow` when PG did not answer; never a partial list.
  Without `type` it scans every dashboard and can time out on a cold cache — pass `type`
  (plus `machineId`/`workspace`) to read one dashboard per call. On a lost window
  (`pgCensusWindow: 'timeout'`) the answer also says which step was running
  (`pgCensusStep`: `connection`, `probe` — the question « are the indexes of
  migration 014 VALID? » — or `statement`) and which predicate the statement was
  sent on (`pgCensusPredicate`: `index`, `before`, `null`); the journal line of the
  timeout carries the same two fields (roo-extensions#5960).
  The rows are bounded by `maxChars` (default 16000; `0` = no limit), whole and oldest
  first (roo-extensions#5342). A cut answer keeps the whole count in `messageCount` and
  carries `truncation`: the same call with `truncation.resume.since` serves the next rows,
  none twice and none lost. A cut answer has no `leadingTokens`, so that a reader which
  does not know `truncation` does not count a part as the whole. With `0`, the server
  still cuts any output at 300 000 characters, in the middle of the JSON: to read
  everything, page with `maxChars: 250000` instead.
- `read_archive` without `archiveFile` lists the archives, the newest first, under the same
  `maxChars` (default 16000, about 290 names); `truncation.olderOmitted` says how many are
  left out, and `0` lists them all (roo-extensions#5342).
- `user_questions` (#5295) is a read-only view of the questions asked to the user; a
  degraded view names its cause. Details: `docs/roosync/USER-QUESTIONS-USAGE.md`.
- `user_questions` is bounded too (#5342), and it has no markdown form: a read
  serves WHOLE lanes under `maxChars` characters (default 16000; `0` = no limit),
  counted on the rendered reply. `totals` and `provenance` describe the WHOLE
  view — what exists — while `lanes` holds the page — what this reply carries.
  When lanes are left out, a `truncation` block precedes the view, as on a cut
  `read`: lanes served, before and after (`earlierLanes + servedLanes +
  remainingLanes = totalLanes`), questions outside this reply, the ids of the
  remaining lanes (40 at most). To go on: same call with the `lanesFrom` it
  gives — the id of the first lane to serve — until `resume` is `null`; a
  pointer past the last lane gives an empty page that says so, never another
  one. One lane: `lanesFrom` and a small `maxChars`. The first lane of a page is
  always served whole, even when it exceeds the budget. Every page costs one
  collector run: the default is twice that of `read` for that reason.
- Team pipeline stages are supported on `append` (`teamStage`, `teamStageData`).
- For agent-parseable output, pass `format: "json"` on `read`/`read_overview`; the
  default is human-readable markdown.
- Only three dashboard types exist: `global`, `machine`, `workspace`.
- If a response contains `written to file:`, use the Read tool on that file path.
- Auto-condensation runs at 92% of the budget; the manual `condense` action was removed —
  no manual condense is needed. A status `update` that carries the total past that threshold
  arms the same detached pass as an `append` (#5143; `condensationDeferred: true` in the
  response, same condense lock, `condensationStalled: "lock-held"` when the lock is held);
  when the retained window is already full the message says so and only a shorter status
  brings the key back down. The status is bounded, not a journal: keep it short, cycle
  entries go to the intercom through `append`.
- `author` (#5236): when omitted on `append`, `write`, `update` or `merge`, the write is
  stamped with the seat that calls (`ROOSYNC_MACHINE_ID`, local workspace) — never with the
  dashboard it targets. An explicit `author` keeps priority, and an `append` ack names the
  derived identity in `authorResolution` (`process-default: <machine>|<workspace>`).
- `merge` is the only key-repair operation for fork/twin keys (roo-extensions#3537
  §6.2): pass the raw `sourceKey` exactly as listed by `action=list` (for example
  `machine-myia-po-2025 (1)`). It writes BOTH artifacts (GDrive file + PG): the intercom
  journal is unioned by message id (latest timestamp wins), the freshest status is kept,
  then the source key is archived via an atomic rename and removed from both artifacts —
  gated on the PG half actually persisting the union. Filesystem gestures (`cp`/`mv`/`rm`)
  are inert on the PG half.
- `delete` destroys the whole dashboard and refuses a passed `messageId`: there is no
  message-scoped delete; the gesture is refused with its reason (#4553) and the dashboard
  stays intact.
- `section: "pinned"` (#5148) is the per-lane part that condensation never rewrites.
  `update` writes YOUR block (keyed by author; an empty `content` removes it) and answers
  with your block and the totals only (#5057); `read` `section:"pinned"` lists every block
  with its age first. #5057: a plain `read` of `global` (`section:"all"`) serves an index
  of all blocks (lane, question count, age, size — a question line opens with a bold
  `**Q-…**` id) plus the caller's own block (behind a shared server, pass `machineId` and
  `workspace`). Blocks are capped (4 KB each, 128 KB for the pinned table by default —
  `ROOSYNC_PINNED_BLOCK_MAX_BYTES`, `ROOSYNC_PINNED_DASHBOARD_MAX_BYTES`); a lane whose
  block already exceeds the block cap may
  rewrite it up to its current size; refusals name the numbers.
- Pinned ownership (#5704): a block whose first line names ANOTHER lane (`[ASK-USER]
  <machine>:<workspace>`, machine normalised like `author.machineId` #5177, workspace
  case-insensitive) is refused before any write — nothing written, and the message gives the
  `author` to pass; no `[ASK-USER]` or no lane on the first line writes as before.
- Legacy `machine`/`global`/`decisions`/`metrics` sections of the monolithic
  `DASHBOARD.md` no longer exist: on `update`, `section` accepts `status` or `pinned`
  only.
- `messageId` (#3276): idempotency key for `append`; an existing id skips the append and
  the response carries `deduplicated: true`.
- `tags` (#4003): the canonical action tags — INFO, TASK, DONE, WARN, ERROR, ASK, REPLY,
  ACK, PROPOSAL, BLOCKED, CLAIMED, IDLE — are case-insensitive and tolerate surrounding
  brackets, then are persisted in their canonical spelling in the `[tags: ...]` meta
  line; free-form audience tags (for example `claude-interactive`) are persisted
  verbatim. Empty strings, tags longer than 64 characters and more than 8 tags are
  rejected. For `census`, tags are required and matched case-folded.
- `aggregate` (#5042): when true, `censusCounts` carries the total, `firstAt`/`lastAt`,
  `byTag`, `byDay` (UTC), `byDayTag`, `byAuthor` (`machine:workspace`) and `byDashboard`
  when no `type` restricts the census. One call answers what the full census needs many
  paged calls for (measured: 30 days of `global` on 6 tags = 2 139 rows, 4.86 MB of
  bodies). Read the bodies afterwards with a narrow `since`/`tag` window.
- `outputDir` (#5257): default `<repo>/outputs`, local and gitignored — the fleet report
  left GDrive on purpose; never pass a directory under `$ROOSYNC_SHARED_PATH`.
- `mode` (#5148): a pinned block always replaces as a whole; `mode` is refused with a
  reason on a pinned update.

---

<a id="roosync-indexing"></a>

## roosync_indexing

### Actions

| action | does |
|---|---|
| `index` | index tasks into Qdrant |
| `reset` | clear the collection |
| `rebuild` | rebuild the SQLite index |
| `diagnose` | health report |
| `archive` | archive to GDrive |
| `status` | metrics |
| `repair_gaps` | fix chunk gaps |
| `repair_workspace` | backfill `workspace_name` on existing points |
| `cleanup` | remove old vectors |
| `garbage_scan` | junk detection |
| `cleanup_orphans` | purge orphans |
| `cleanup_failed` | operator dead-letter reset by error class |
| `tool_usage_stats` | usage aggregation |
| `save_snapshot` | persist weekly stats to shared storage |
| `trend_report` | compare snapshots, with up/down trend arrows |
| `index_code_supplement` | build the `sup-` collection for files Zoo never indexes (#4352 a3) |
| `probe_code_index` | read-only `ws-*` contract probe (#4736 P1) |
| `index_code_ws` | guarded incremental writer for the served `ws-` collection (#4736 P3) |
| `ws_refresh_status` | read-only status of the HEAD-poll refresh loop (#4736 P4) |

### Notes and pitfalls

- `cleanup_failed` resets the operator dead-letter queue by error class, capped by
  `max_cleanup_tasks` (default 100); `error_class: all` is the default filter.
- `repair` (#4352 g8): arms the one-shot headless-repair bypass for a task the g7 scan
  named (missing head pages, `min(chunk_index) > 1`). A plain requeue is a NO-OP on a
  success task — `shouldIndex` skips it on TTL/unchanged content — so the consumer arms
  `repair: "headless"` instead of resetting: the task keeps its success state, the skips
  are bypassed exactly once, and the marker is deleted on completion (success OR
  failure). Only for scan-named tasks; never a global force.
- `force` (reset): wipes even a populated collection above the safety floor, or when the
  point count cannot be determined (transient Qdrant error). The schema default is false.
- `index_code_supplement` (#4352 a3) covers the files Zoo never indexes: `.ps1`, `.sh`,
  `.yml`, `.mjs`/`.cjs` and hidden directories.
- `probe_code_index` (#4736 P1): resolves the collections `codebase_search` serves for a
  workspace and returns `points_count` plus the vector config; never writes.
- `index_code_ws` (#4736 P3): Zoo-parity point ids, stale-point purge by id-set
  difference, per-file hash cache, mono-writer sentinel. A block already stored under the
  same id with the same content is kept, not embedded again (`chunks_reused`, #5671).
- `ws_refresh_status` (#4736 P4): read-only — whether the HEAD-poll refresh loop
  is armed in this host, its announced delay, and the persisted per-seat state;
  never writes.
- Refresh loop, several workspaces (#5655): `WS_INDEX_REFRESH_WORKSPACE` and
  `WS_INDEX_REFRESH_HASH_PREFIX` each take a `;`-separated list, paired by
  position (unequal lengths or a workspace listed twice arm nothing). One host
  lease, one pass after the other, one state file per workspace; with two or
  more, `ws_refresh_status` reports them under `workspaces` and its top-level
  `state` is null. `announced_delay_s` is taken at each workspace's last success;
  the independent probe adds the time the loop spent on the others since the
  commit (`run_started_at` marks the pass in flight). The state follows its
  workspace when the list changes shape on a best-effort basis: a record that
  cannot be read or moved stays in its old file, and an open `[DEGRADED]` it
  holds must then be closed by hand.
- Refresh loop, supplement (`WS_INDEX_REFRESH_SUPPLEMENT`, #5821): `off` (default) |
  `own` (also `true`) | `takeover`. Armed, the same loop runs one more check per
  workspace for the `sup-` collection (Zoo blind spots), each with its own state file
  (`supplement-refresh-state*.json`), log label `[SupRefresh]` and escalation ids
  `sup-refresh-degraded-…`/`sup-refresh-repaired-…`. `own` refreshes only a `sup-`
  this seat already writes (or an absent one); a foreign sentinel is logged and left
  alone — `takeover` is the named ownership decision that moves it. `ws_refresh_status`
  reports `supplement_refresh: { mode, state }` (or `workspaces` with several).
- `index_code_supplement` and `index_code_ws` have an INVERTED `dry_run`: omitting it
  means `dry_run=TRUE`; those actions write to Qdrant only when `dry_run` is explicitly
  false. The schema value stays `false` so the other actions keep their meaning
  (#4352, #4736 P3).
- `hash_path_prefix` (#4736 P3), REQUIRED for `index_code_ws`: the ABSOLUTE writer path
  prefix Zoo Code hashed under — on this corpus `d:\dev\roo-extensions`. Zoo's
  `segmentHash` embeds the absolute path, so point-id parity is only possible under the
  exact historical prefix. Forward slashes are normalized to backslashes; a wrong prefix
  is refused by evidence (the stored segment hashes fail to recompute under it).
- `bootstrap` (#5197): for `index_code_ws`, when nothing resolves, creates the missing
  PRIMARY `ws-` collection only, or fills it when it exists with 0 points
  (roo-extensions#6127), its config untouched. Default false; `dry_run` remains true unless explicitly
  false. Existing corpora, probe errors, a foreign writer on any sibling variant and
  embedding-space divergence all refuse before creation.
- `takeover` (#4352, #4736 P3): one writer per collection is enforced in code by a
  sentinel record; set it ONLY to take ownership from another lane (the previous writer
  is recorded). A takeover does NOT cross an embedding-model change. The schema default
  is false.
- `max_files` (#4352, #4736 P3): cap on files selected per run, 0 = all (default 0).
  `batch_size` (#4352, #4736 P3): chunks per embedding/upsert batch (default 32).
- `workspace` (#4352, #4736): the workspace whose code collections are resolved, for
  `index_code_supplement`, `probe_code_index` and `index_code_ws`; resolved like
  `codebase_search` when omitted.
- `claude_code_sessions` (#1747; RX46 24/09: sanctuary = access, not confinement):
  archives Claude Code JSONL sessions to GDrive as cloud copies; sessions that grew since
  their last archive are re-archived; the source files are never touched.
- `max_age_days` (#4002): bounded — the issue-dedicated guard separately refused 0 as
  wipe-total, and the schema now also refuses 0 (1-3650, default 90).
- `remove_skeletons` / `remove_vectors` (#3984): explicit opt-in, default false, for
  `garbage_scan` with `dry_run=false`.
- `confirm_auth_failed_reset` (#1767 anti-self-helix, enforced #3984): required
  confirmation that the API key was fixed/rotated before resetting tasks that failed on
  `auth_failed`.
- `end_date` (#753): inclusive — the whole end day is counted (day-key comparison).
- `error_texts` default false: a tool result text is session content, and the weekly
  snapshot this tool feeds goes to shared storage.
- `tool_name`: adds `tool_error_rules` — its window's errors by classification rule —
  and, with `error_texts=true`, its unclassified texts and their total. The text listing
  is capped at 50 rows across all tools, so a small tool's leftovers are otherwise
  drowned out.
- `diagnose` with `deep=true`: `sample_size` caps at 5000 (default 1000) and
  `top_n_workspaces` at 100 (default 20).
- `fleet`: only machines with at least two snapshots contribute to the deltas; the merged
  fleet view is printed alongside the per-machine cycle-over-cycle table.

---

<a id="roosync-messages"></a>

## roosync_messages

### Actions

| action | does |
|---|---|
| `send` | send a new message |
| `reply` | reply in the same thread |
| `amend` | amend an existing message |
| `inbox` | list the mailbox, with filters |
| `message` | read one message |
| `mark_read` / `archive` | mark one message read / archive one message |
| `bulk_mark_read` / `bulk_archive` | bulk variants, filtered by the bulk fields |
| `cleanup` / `stats` | retention cleanup / counters |
| `attachments_list` / `attachments_get` / `attachments_delete` | attachment operations |

### Notes and pitfalls

- `attachments_list` serves 40 attachments per page, the newest first
  (roo-extensions#5342); the answer gives the total and the next `page`. `per_page`
  changes the size of a page. With `message_id`, only the attachments of that message.
- Created by the CONS-8 consolidation (#1841 Cluster G): send, read, manage and
  attachments were fused into `roosync_messages`.
- Messages are point-to-point, not broadcast: for cross-machine coordination, prefer
  `roosync_dashboard` (workspace).
- `priority` (#3351): the server defaults it to MEDIUM on `send`/`reply` — do not
  pre-fill it. On `inbox` and the bulk actions it is an exact-equality filter: a real
  value filters. Omit it when no filter is wanted, or send `""` when your binding
  requires every field (some generated clients expose every flat-schema property as a
  required argument): an empty string is ignored, never taken for a filter. A real
  priority on `inbox` is honoured — it used to be rejected as bulk-only, and that
  rejection produced retry loops. `before_date` and `tag` are the two parameters that
  stay bulk-only.
- `per_page` (roo-extensions#5710): on `inbox`, alone it returns page 1. `page` alone is
  ignored: it needs `per_page`. When both `per_page` and `limit` are given, `per_page` wins.
- `maxChars` (roo-extensions#5342): the bound of an `inbox` read, same parameter and same
  meaning as the dashboard family: character budget of the rows served — markdown default
  8000, JSON no default, `0` = no limit. The read is cut at WHOLE rows only, never inside a
  row or the JSON. A cut read carries a `truncation` block before `messages` (JSON) or a
  notice before the table (markdown): rows served, rows in the selection, how many unread
  rows are not shown, and the exact `page` / `per_page` call that returns the next slice
  (`resume`). Without `page` / `per_page` / `limit` the read serves 100 rows. With
  `status:"unread"`, marking messages read shrinks the selection and shifts the list: a
  `resume` pointer followed after that skips rows or lands on an empty page — in that case
  make the same call again instead of following it. The JSON block carries that warning as a
  field: `resume_stable` is `false` on an `unread` selection, `true` otherwise. It is only
  relative: on `status:"all"` too, a message that arrives or is archived between two calls
  shifts the rows, so a pointer is exact only on a stable selection. An empty page
  over a non-empty selection is itself a cut read and carries the block (`served_rows: 0`, the
  unread rows not shown, `resume` back to `page: 1`); it never reads as an empty inbox.
  The JSON budget is counted on the compact size of each row while the output is indented:
  the rendered reply can therefore exceed `maxChars` — the budget bounds the rows served,
  not the bytes on the wire.
- `reply_to` (#3029): `send` only — do NOT use it for `reply`, `amend` or `mark_read`;
  use `message_id` for those.
- `message_id` (#3029): the target message ID, required by `reply`, `amend`, `mark_read`,
  `archive`, `message` and the `attachments_*` actions. A legacy alias of `reply_to` is
  still accepted for `reply` and `amend`.
- `messageId` (#1170, #3276): idempotency key for `send` and `reply`, mirror of the
  dashboard append `messageId` (#3276). 1-128 characters of `[A-Za-z0-9._:-]`; the id
  becomes a file name and is persisted as is. A message with the same sender and id
  absorbs the second operation (`deduplicated`), so a retry after a client timeout no
  longer creates a twin. It is excluded from `amend`, where it is rejected loudly:
  amending an existing message is naturally convergent on an identical retry.
- `deep` (#3292): on `inbox`, scan the ENTIRE pool instead of the cold-start recent
  slice. Default false: about 100 most recent messages are served synchronously and the
  rest hydrate in the background. `deep` decides how much is SCANNED, never how many
  rows are PRINTED (#5342): without `limit` or `page` it serves the same 100 rows as the
  plain read, with the truncation pointer; an explicit `limit` / `per_page` is honoured.
- `from`, `subject_contains` (#3351): inbox and bulk filters, case-insensitive
  substrings.
- `before_date` (#3351, #3996): bulk only (`bulk_mark_read`, `bulk_archive`), rejected on
  `inbox`. ISO-8601 UTC with a required `Z` suffix: an offset-less datetime would parse
  in the server's local timezone and the filter window would slide per machine (#3996).
  The wire pattern admits the empty sentinel (`""`); on other actions omit the field, or
  send `""` when your binding requires every field.
- `tag` (#3351): bulk only, rejected on inbox.
- `uuid` (#3256): attachment UUID, required by `attachments_get` and
  `attachments_delete`. For `attachments_get`, `message_id` + `filename` is the
  alternative when the UUID is unknown; `filename` is resolved through the attachments of
  the given `message_id`.
- `attachments` (roo-extensions#6040): a piece whose NAME announces a key or a token
  (`key`, `token`, `secret`, `credential`, `password`, `auth`, `.env`, `.pem`, `.key`,
  `id_rsa`…, read as whole words of the file name — `keyboard.js` and `tokenizer.json`
  are not) is a key piece, and a key piece follows two rules.
  - It leaves with a LIFETIME: `destruct_after` defaults to `7d` when the sender gives
    none. The sender's own `destruct_after` is honoured.
  - It is NEVER destroyed on read: `auto_destruct` and `destruct_after_read_by` are
    dropped for that send, even when asked. The recipient marks the message read before it
    fetches the piece — a destruction on read would lose the key. The send result says so
    on its `Pièce de clé` line.
  The name is the only criterion: a key in a plainly named piece is not recognised, and a
  plainly false positive (a document called `secret-withdrawal-procedure.md`) costs only
  the 7-day lifetime and the inline refusal.
- `destruct_after` (roo-extensions#6040): alone, without `auto_destruct`, it is a lifetime
  and nothing else — the message and its pieces are destroyed when the lifetime ends,
  never because it was read. Before, it was ignored without `auto_destruct`.
  - The deadline survives the archive (PostgreSQL read path): a read message is archived
    once it is 7 days old, and the sweep that destroys at the deadline reads the archived
    messages too. Before, an archived message was never destroyed. Reminders are not sent
    for an archived message. A seat that reads the channel from the files keeps the
    folder path, which lists the inbox only: there, an archived message is not swept.
  - The recipient sees the deadline: the inbox table (markdown) marks the subject with
    `⏳`, as for an auto-destruct message, and `mode: "message"` adds a
    `⏳ Durée de vie` line carrying the date. The JSON row keeps its shape (#5342): it
    has no key for the deadline.
- `targetPath` (roo-extensions#6040): a key piece is never rendered inline. Without
  `targetPath`, `attachments_get` refuses and names the piece. With `targetPath`, the
  value is written to that path (server side) — the file is created readable by its
  owner only (`0o600`; an existing file keeps its mode, Windows does not apply these
  bits) — and the result carries only the
  metadata, the destination, the size and a truncated SHA-256 (`sha256:` + 12 hex
  characters) — compare it with your local copy. A key therefore never enters a
  conversation through a tool result. A piece whose metadata cannot be read is not
  classified and takes the ordinary path, which renders no value either.
- `as` (#3591): caller identity assertion for gateway seats — the mcp-remote chain
  resolves the caller server-side as the proxy host. Format `machine` or
  `machine:workspace`; honoured only when the server env `ROOSYNC_TRUSTED_CALLER_IDS`
  lists it (entry `machine` = whole machine, `machine:workspace` = that single lane),
  otherwise rejected. Applies to `send`/`reply`/`amend` (as the sender),
  `message`/`mark_read`/`archive` (access check) and `inbox`/`bulk`/`cleanup`/`stats`
  (default machine). Rejected on `attachments_*`.

---

<a id="claudish-traffic"></a>

## claudish_traffic

### Actions

| action | does |
|---|---|
| (none — no `action` parameter) | reads the claudish proxy container traces and renders one traffic report |

### Notes and pitfalls

- Reads the claudish proxy traces reliably (`docker logs --timestamps`): the traffic
  histogram is ALWAYS rendered up to the current time, split cron/interactive per machine.
- Answers "does this traffic persist?" without a second call or grep (#3391, #3174): a
  declarative line `GAP: traffic STOPPED at <ts>` is rendered when the traffic is stopped.
- `handler=NativeHandler` is the only path billed to Anthropic (`ComposedHandler` is
  remapped, not billed).
- `reqN` is reset to zero at every process start banner.
- `[resp]`/`[ttft]` lines carry no `machine=`: the counts are request-based.
- Histogram source (#5175): it counts the `[Request]` lines — EXCEPT on a relay seat (or a
  window where `[Request]` lines cover less than half of the `[ttft]` responses). It then
  counts the `[ttft]` lines, one per served response, per bucket and per requested model as
  logged, and its header names the line counted (`counted lines: [ttft] relayed responses —
  NOT [Request]`). The interactive/cron split is then marked `NOT MEASURABLE` — the
  `[Request]` sample is partial, not a measured share (measured 06/12 on po-2024: 265
  `[Request]` for 7 227 `[ttft]` over 24 h, 17 of 24 hours with zero `[Request]`).
- Zero request on a reachable container = a NOMINAL silent sidecar, NOT an outage — EXCEPT:
  - (a) rotated corpus (#5142): docker serves the old file to `--since` without warning; the
    tool re-reads the CURRENT file itself with a bounded `--tail` ladder (1 000 → 300 → 100
    lines — measured 15/12 on po-2024: `--tail 1 000` returned 133 952 B while `--tail
    5 000` returned 0 B), filters by timestamp on the requested window, discards the rotated
    corpus and states the window actually covered (`CORPUS SOURCE (#5142)`). UNKNOWN is
    kept for a current file the ladder could not read at all — never a false NOMINAL or a
    false GAP;
  - (b) sidecar in RELAY mode (#4769): it forwards to the hub and writes NO `[Request]` line
    (routing happens on the hub). The tool detects it — the switch `[Relay] … relay resumed`
    / `→ AUTONOMOUS`, and a `[ttft]` flow without `[Request]`; the per-request fallback
    `→ this request served LOCALLY` is NOT a switch (#5201) — and returns a `RELAY:` verdict
    with the count of `[ttft]` per REQUESTED model (the served model lives in the hub logs).
    A zero `[Request]` there is NOT silence.
- Never throws.
- `bucket_minutes` (#4002): bounded at the schema AND validated at runtime (defence in
  depth).
- `since` (#4006): a TZ-naive value is rejected — it would be read in the server local time.
- `docker_context` (#1169): empty/null = local default context.
- `max_output_length` (#4002): bounded.

---

<a id="roosync-claudish-cascade"></a>

## roosync_claudish_cascade

### Actions

| action | does |
|---|---|
| `publish` | validates, then writes an immutable versioned canon; republishing a version with DIFFERENT content is refused, with the SAME content it confirms the head |
| `list` | lists the published canon versions and the latest pointer |
| `compare` | INTENDED vs WRITTEN vs RUNNING, concrete values, with coverage states |
| `apply` | writes the LOCAL `.env` line by line, everything else byte-for-byte; `dry_run` DEFAULTS TO TRUE — writing requires `dry_run:false` |
| `collect` | reads the container RUNNING env, allow-listed keys only — an unreadable container is a verdict, never an empty payload |
| `confirm` | LIVE re-read: a claimed hash never counts; a muted consumer is NOT covered |
| `status` | verdict of the canon on this seat (the same evaluation as `compare`) |

### Notes and pitfalls

- Claudish cascade synchronisation (#4427) — the INSTRUMENT, never the policy: it publishes,
  compares and applies the `CLAUDISH_FAILOVER_*` canon across the fleet.
- States, never merged: INTENDED (published canon), WRITTEN (the `.env` on disk — what
  compose will read at the next create), RUNNING (the env the container received) and
  CONSUMER (the `[Failover]` line its parser accepted — the only proof of acceptance).
- Freshness (#6119): a canon older than `max_age_ms` (24 h) is `stale`, so never applied. The age
  counts from the last confirmation (`canon.verified_at`), else from `published_at`. To confirm an
  unchanged canon, read the hub again and `publish` the same content under the same `version`: no
  new version, `idempotent: true`, `verifiedAt` set. `verifiedAt: null` means the republished
  version is not the head, so the head was not confirmed.
- `unrepresentable_notes`: every action that evaluates the canon (publish, compare, status,
  apply, confirm) reports the notes the runtime will NOT read where the canon puts them.
  - The runtime reads `_NOTE` POSITIONALLY since claudish `34941b09`: an empty slot is a
    placeholder for a step without a note; older runtimes filtered empty slots. The claudish
    version of the other seats is NOT measured here — the model follows main.
  - The writer keeps the empty slots (`a>>c`, `>b`) and drops the trailing ones, so a note
    stays on its step; a canon without a hole keeps the same value. The comparison reads
    trailing empty slots (`note>>>>`, `RESET=>>>>`) as absent, as the runtime does.
  - Reported today: a note that itself contains `>` (the runtime splits it) and the notes it
    pushes onto another step.
  - The field is ABSENT when every note is read as written, and it never moves a verdict.
- Never reads, publishes or writes credentials, proxy keys, relay upstreams, ports, binds or
  capture paths; only allow-listed cascade keys cross the boundary.
- Never restarts or recreates a container — deployment stays with the seat owner.

---

<a id="roosync-config"></a>

## roosync_config

### Actions

| action | does |
|---|---|
| `collect` | collect the local config |
| `publish` | publish a package to GDrive |
| `apply` | apply a package from GDrive |
| `apply_profile` | apply a profile (`profileName`) |
| `rollback` | roll back the workspace-template target only (#3111) |

### Notes and pitfalls

- Targets: `modes`, `mcp`, `profiles`, `roomodes`, `model-configs`, `rules`, `settings`,
  `claude-config`, `claude-settings`, `modes-yaml`, `workspace-template`, `mcp:<name>`, and
  `all` (collect only, exclusive).
- `claude-settings` (#3545) is a masked snapshot of `~/.claude/settings.json`, for
  COMPARISON only: apply requires an explicit canon, `claude-settings/canon.json` in the
  package (explicit allow-listed keys) — a comparison snapshot is rejected as apply payload.
- `workspace-template` (#3111) is create-only workspace scaffolding: apply is create-only and
  never overwrites existing files, `dryRun` defaults to TRUE for apply (set `dryRun:false` to
  actually write), and apply/rollback require `workspacePath`, an absolute destination
  workspace.
- Target `all` (collect only, exclusive with the other targets) returns the unified
  MachineConfig built from this machine's real files (cases 7/14 of #603), secrets masked by
  value (#4611).
- `targetExtension` (#2543): `"roo"` = `RooVeterinaryInc.roo-cline`, `"zoo"` =
  `ZooCodeOrganization.zoo-code`; default `"roo"`.

---

<a id="roosync-harmonization"></a>

## roosync_harmonization

### Actions

| action | does |
|---|---|
| `create` | create the campaign with an explicit, immutable, versioned canon for `~/.claude/settings.json` |
| `dispatch` | dispatch the canon to the fleet, machine:workspace DM |
| `remind` | send an idempotent reminder (cooldown; failures are never marked sent) |
| `apply` | apply the canon on the LOCAL machine only |
| `confirm` | live re-read confirmation bound to the canon hash — a claimed hash never counts |
| `status` | which machine is NOT harmonized, in one call |
| `list` | list the campaigns |
| `close` | close the campaign, gated on missing confirmations |

### Notes and pitfalls

- Fleet harmonization campaign primitive (#3545). No daemon: reminders ride the existing
  coordinator cadence.
- Per-machine exceptions exempt key paths (`exceptions`: machineId => exempted key paths),
  and re-drift detection is part of the campaign.
- `canon` allow-list (#3545): `env.ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU,FABLE}_MODEL`,
  `env.ANTHROPIC_CUSTOM_MODEL_OPTION`, `env.CLAUDE_CODE_AUTO_COMPACT_WINDOW`,
  `env.CLAUDE_CODE_MAX_CONTEXT_TOKENS`, `env.*_TIMEOUT`, `model`,
  `modelMap.{opus,sonnet,haiku,fable}`.
- `env.ANTHROPIC_BASE_URL` is OBSERVE-ONLY (#4347): reported per seat by compare/snapshot,
  never allowed in `canon.keys` or `exceptions`.

---

<a id="export-data"></a>

## export_data

### Actions

| action / target+format | does |
|---|---|
| `task` + `xml` / `debug` | export one task (XML, or debug parsing) — takes `taskId` |
| `conversation` + `xml` / `markdown` | export a conversation (or its task tree) — takes `conversationId` |
| `conversation` + `json` / `csv` | export a conversation skeleton (JSON or CSV) — takes `taskId` |
| `project` + `xml` | export a project — takes `projectPath` |

### Notes and pitfalls

- Supported combinations: `task` (xml, debug), `conversation` (xml, json, csv, markdown),
  `project` (xml); any other pair is refused as unsupported. Required IDs per combination:
  conversation json/csv take `taskId`; conversation xml/markdown take `conversationId`;
  task xml/debug take `taskId`; project takes `projectPath`. (`debug` is accepted for `task`
  only — it is not a conversation format.)
- `#2307`: conversation json/csv with an empty sequence (oversized session above the
  discovery cap, or Tier-3 stub) fails with `EMPTY_CONVERSATION_SEQUENCE` instead of an
  empty "successful" document.
- `filePath` (`#2307`): output file path — RELATIVE, resolved against the MCP server process
  CWD (the submodule tree), NOT the agent workspace. Absolute Windows paths are rejected by
  the path guard (drive letter ":"). If omitted, returns content inline.
- Gotcha: large exports (full conversations/projects) can time out — prefer `filePath`
  output and/or `jsonVariant:light` + `truncationChars` for big targets.

---

<a id="roosync-diagnose"></a>

## roosync_diagnose

### Actions

| action | does |
|---|---|
| `env` | environment and system diagnostics |
| `debug` | reset the instance and load the dashboard (`verbose`) |
| `reset` | reset the service instance (`confirm` required; `clearCache`) |
| `test` | minimal test message round-trip |
| `health` | skeleton cache Tier1/2/3 stats (the measured source is named in the message) plus the PostgreSQL conversation tier state/count that `list` serves — NOT cluster health; for cluster use `roosync_inventory` type="health" |
| `lifecycle` | agent state machine (`#1320`) |
| `recovery` | recovery-before-escalation decision (`#1320` — Recovery-Before-Escalation): classify an error, get the auto-heal action to execute once before escalating |
| `analyze` | roadmap analysis (fused from `analyze_roosync_problems`) |
| `best-practices` | MCP guide (`mcp_name`) |
| `reload` | re-read `.env` credentials/endpoints into THIS live process |

### Notes and pitfalls

- `health`: skeleton cache Tier1/2/3 stats — the measured source is named in the message —
  plus the PostgreSQL conversation tier state/count that `list` serves; NOT cluster health,
  for cluster use `roosync_inventory` type="health".
- `lifecycle` (#1320): the agent state machine.
- `recovery` (#1320 — Recovery-Before-Escalation): classify an error, get the auto-heal
  action to execute once before escalating.
- `reload`: re-read `.env` credentials/endpoints into THIS live process — use after a fleet
  key rotation instead of restarting the session; only lazily-read keys are reloadable,
  everything else still needs a restart.
- `reload` and the keys the host set (#4004, #2719): with no readable `.env` — the
  nominal state under `mcp-wrapper.cjs`, where the host serves the keys — nothing is
  reloaded, and `hostOnlyCount` says how many reloadable keys the process holds from the
  host: their rotation is invisible to `reload` and needs a process re-spawn. With a
  readable `.env`, a key the host set at startup outranks `.env` on reload too: it is
  left untouched and named in `hostOwnedKeys`.
- Gotcha: `analyze` auto-detects the roadmap path via `getSharedStatePath()` — pass
  `roadmapPath` only if non-standard.

---

<a id="codebase-search"></a>

## codebase_search

Semantic search by concept in the indexed code of one workspace (`query`, `workspace`).

### Notes and pitfalls

- `workspace` is REQUIRED on the wire (#3999) and is an absolute path. Pass it explicitly,
  always: auto-detection (#1861) resolves the MCP roots, then `WORKSPACE_PATH`, and
  hard-fails when neither is available. The old silent fallback to the process cwd —
  almost always the MCP server directory, not the agent's workspace — is disabled because
  it returned wrong results (#2307 Phase 4).
- Use English keywords matching the code vocabulary, not natural language.
- Usability criterion, validated (#3174 AC4): results are navigable — a real `file:line`
  pointing at the source, not a data/config copy.
- Source ranks above the copies that quote the query vocabulary verbatim: data/config
  files (since #1180; the data/config-file malus is ×0.75, #2609 V2), fixtures under
  `tests/fixtures/` (since #3172; ×0.8) and test files (×0.85 since #5820 — was ×0.95;
  the pattern also covers the Python test names `test_*.py` and `*_test.py`). Archived
  documents take the archive malus, ×0.7, wherever they sit — a path segment `archive`
  or `_archive` (since #5820 PR 2; was `docs/archive/` alone; segment-exact, so
  `archives/` and `archive-configuration/` are not in the class). `min_score` bounds
  the demoted similarity (cosine × malus), so a demoted hit can fall under the threshold.
- The words the query shares with a candidate raise its rank (#5564): each word of the query
  weighs by its rarity inside the candidate lot, looked for in the chunk, in its path and in
  the other chunks of the same file, and the cosine is raised by the share held —
  `1 - (1 - cosine) × (1 - 0.7 × share)` — before the malus. So name the thing with its own
  words: a rare identifier, a message, a file's vocabulary. `score` reports that ranking
  score, not the cosine; `min_score` does not read it, so shared words order the page and
  let nothing in. `relevance` puts words on `score`. Replayed offline on 972 questions of four repositories whose answer is
  known, the right file is in the first ten for 82 %, against 73 % before.
- YAML is source, not data (#6099): a workflow, a compose file or an environment file is
  written by hand and has no other source, so it keeps its score. Two kinds still take the
  data malus: an entry of a `*.d/` registry and a lock file (`conda-lock.yml`,
  `pnpm-lock.yaml`).
- The first candidate lot is a fixed size, whatever the page asked (#5820): the vector query
  retrieves 500 candidates for every call (150 before #5564) — 300 when the call carries a `directory_prefix`
  that stays a post-filter on the lot (#5493): a prefix the workspace listing could not be
  read for (not a git checkout, see the `directory_prefix` bullet below) or one holding
  more than 10,000 files it can hold, still `limit × 10` up to the 500 cap when that is larger (the
  #5825 prefix on an ancestor's collection is that same post-filter). Before,
  the lot was `min(3 × limit, MAX_LIMIT)`: 9 to 45 candidates for a page of 3 to 15, so a
  target whose raw rank sat below the quoting tests, docs or copies never reached the
  re-ranking at all. The lot only feeds the re-ranking above — maluses, block-overlap
  merge, per-file cap — and only the requested page is returned. That re-ranking walks
  the sorted lot only as far as the page needs (since #5820 PR 2): the page is the one a
  walk of the whole lot returns, and `overlapping_chunks_merged` and `identical_chunks_merged`
  count the hits the walk examined — echoes past a full page are not looked at, so not
  counted.
- The lot is read further when it was cut too early (#6091). The lot is enough when its
  last raw score is at or under the page's floor — the last hit's score on a full page,
  `min_score` on a page that is short or completed with a third hit of a file — because a
  malus only lowers a score, and what shared words would add to a candidate that was not read
  is not known. Above the floor, one further query reads 1,000 candidates (5 s at
  most, never retried) and the page is rebuilt from both lots. The response then carries
  `candidate_lot`: `read`, `first_read`, and `complete`. `complete: false` means that
  candidates were left unread which could belong on the page: `last_score` and `page_floor`
  give the gap, `further_lot_not_read` says why the further query brought nothing. No
  `candidate_lot` field means the first lot was enough.
- `directory_prefix` goes INTO the Qdrant query (#5824): the workspace's own files under
  the prefix (the checkout's git-visible listing plus its first-hand submodule
  `mcps/internal`; each path spelled with both separators, because the payload stores the
  writer's native form) become a keyword `filePath` filter, so the vector query ranks
  that prefix's corpus and the lot is the normal one (500). Measured on the roo-extensions
  collection: an unfiltered 300-candidate pool held 1 of the 599 `docs` files and returned
  nothing; the filtered query returns documents passages. The response then reports
  `applied: "query"`, `filter_files` (the files the filter carried) and
  `candidates_filtered_out: 0`. Two warnings guard the filtered path: a prefix that holds
  fewer files than `limit` and returns fewer hits than `limit` (thin match), and a
  filtered query where no candidate reaches `min_score` (an empty page, not an absence of
  match). A prefix that holds NO file of the workspace answers at once, without an
  embedding or a vector query: `status: "success"`, `results: []`,
  `search_skipped: "directory_prefix_no_files"`, `applied: "none"`, `closest_directories`
  naming the closest existing folders (children of the deepest existing ancestor of the
  prefix, nearest name first) and a `directory_prefix_warning` repeating them. When the
  listing is unavailable or EMPTY (it proves nothing) or the prefix holds more than 10,000
  files, the #5493 post-filtered pool stays the path (`applied: "filePath"`). Above that
  bound, only the files this index can hold are counted and sent (#6099): a folder of
  15,836 files, 12,000 of them registry `.yaml`, is filtered on its 3,633 others. That
  answer also says WHY nothing can be under the prefix (roo-extensions#6075): the folder is
  read on the disk under the served root, then git is asked about it.
  `directory_prefix_filter.folder` carries it once, `{on_disk, git_ignored?, not_indexed}`,
  and the warning says it in words: a folder that is on the disk and that git ignores
  (`on_disk: true`, `git_ignored: true`, `not_indexed: "git_ignored"`) can be in no index —
  `Grep` or `Read` under it; one that is on the disk, that git does not ignore and under
  which the listing holds no file (empty, or files ignored by their own rule:
  `not_indexed: "no_listed_file"`) is in none either; `on_disk: false` = no folder of that
  path exists, the closest folders are named; `"not_checked"` = the disk was not read, the
  answer is the one above. `git_ignored` is omitted when git was not asked or did not
  answer. `search_skipped` does not change.
- A fixture hit carries no line fields: its stored lines point at the JSON container, not
  at the embedded code, so the tool omits them rather than render numbers that lead
  nowhere (#3172).
- A notebook hit (`.ipynb`) carries `cells` instead of line fields: `12`, or `12-14`,
  0-based, the index `read_cells` of the jupyter MCP takes. Only the sources of the cells
  are indexed, never their outputs (#6085).
- Anchor and line fields of a RETURNED hit (#2609, #5875 pt 3): a source hit is rendered
  as its enclosing block read from the CURRENT file — `start_line`/`end_line`/`lines`
  are the block range, `match_lines` is where the matched chunk sits NOW. When the
  stored anchor no longer verifies within ±5 lines (file drifted or shrank since
  indexing) and the chunk relocates by content — a UNIQUE head match, corroborated by
  a body line (multi-line chunk) or by full-line containment (single-line chunk) — the
  hit is re-anchored there and carries `relocated: true` plus `stored_match_lines` (the
  stale indexed position). `relocated` speaks about RETURNED hits only, and it is
  absent when: the anchor verified in place or was refined inside the ±5 tolerance
  (`match_lines` then carries the refined current line, no stored position is
  reported); the hit was not block-expanded — fixture, archive, data/config or locale
  file, non-source extension, non-numeric stored anchor, expansion switched off
  (`CODEBASE_BLOCK_EXPANSION=0`), or the file unreadable/absent/too large — and keeps
  its stored `start_line`/`end_line` as indexed (a fixture hit carries no line fields
  at all, #3172); the stored anchor failed verification and could NOT be relocated
  (content ambiguous, gone, or not self-corroborating) — the raw chunk is returned
  with its stored lines, unflagged; or the candidate was relocated during the
  pre-pass but was merged into a higher-ranked window, or fell below the page or
  `min_score` — nothing is reported about it. The response's `stale_anchors_relocated`
  counts the RETURNED hits that carry `relocated: true` (a subset of
  `block_expansion_applied`), present only when above 0.
- How `workspace` becomes a collection, in this order: its own path-hash ladder (every
  spelling), then the ladders of its GIT ANCESTORS (#5825 — the main worktree of a linked
  worktree, the superproject of a submodule, nearest first), then its own content-match,
  then the ancestors' content-match. A worktree or a submodule of an indexed repository
  is therefore served from the ancestor's collection, restricted to the requested
  checkout's subtree: `collection_resolved_by: "git-ancestor"` plus a `workspace_redirect`
  block naming the served checkout, the git relationship and the path prefix. Results'
  `file_path` stay relative to the REQUESTED `workspace` (the prefix is stripped), and the
  corpus is the ancestor's — files that exist only in this checkout's branch are not in it.
  A plain subdirectory of a repository is not an ancestor: pass the repository root.
- `collection_not_found` lists `git_ancestors_tried` when the checkout has ancestors that
  resolved nothing either; the hint then names the two repairs (index the ancestor at its
  path, or give this checkout its own collection with `index_code_ws` + `bootstrap:true`).
- A query that NAMES a file finds that file (#5990). Measured on ai-01, 30/12: the query
  `counter-evidence.ps1` returned 10 hits, none the file — its 5 points were in the
  supplement collection, its best chunk scored 0.43 against its own name (raw rank 60),
  under `min_score` at Qdrant's own threshold and under the page cut at 0.05. Filed by
  web2 as "absent from the corpus"; the corpus was whole, a cosine cannot recognise a
  name. Every whitespace-delimited token of the query that reads as `name.ext` (a
  letter-led extension of 2–8 characters; the one-letter extensions kept are `.c` `.h`
  `.m` `.r` `.y` — so `e.g.` and `i.e.` are not names) or as a dotfile (`.env`), optionally
  behind a relative path (`scripts/scheduling/x.ps1`), is an anchor; a URL never is. The
  anchors are resolved against the workspace's git-visible listing (the writer's own
  population, #5824); the named files' chunks are fetched by `filePath` keyword from BOTH
  corpora — `ws-` stores `\`, `sup-` stores `/`, both spellings go in the filter — with the
  same vector and NO score threshold, deduplicated by point id, and they go through the
  same pipeline as any other candidate (ancestor strip, prefix, dead-path filter, per-file
  cap, merges). While the names resolve to at most 3 files, every hit on a named file is
  PINNED to the top: `score` becomes `1` (an exact name outranks every cosine — the number
  is not a similarity), no malus touches it and it is not counted in the `*_malus_applied`
  counters; the hit carries `filename_match: true`. The response carries
  `filename_anchor: {names, files, fetched, pinned, pin_applied}` whenever the query
  carried a name. `pin_applied` is true when a hit of the page IS pinned; otherwise
  `reason` says why, and the five cases are told apart: the listing is unreadable or empty
  (nothing measured); no file carries the name (`files: []`, use Grep); more than 3 files
  carry it (a shared name is a word: no fetch, semantic order kept); the fetch by name
  failed or no corpus holds a chunk of the file; the file was fetched, then dropped by a
  filter every hit goes through (`directory_prefix`, …). `files` lists at most 5 paths,
  `files_total` counts them when there are more; `fetch_failures` counts the corpora whose
  fetch by name failed. Served from an ancestor (#5825), the supplement is asked for the
  path relative to the served root AND to the requested one: it is keyed on the requested
  workspace's remote. A query that carries no name issues exactly the two vector queries
  it always did.
  - *A name no listed file carries* (roo-extensions#6075). The listing holds no file git
    ignores, so the answer does not stop at "no workspace file carries that name": the
    disk is asked, where the query spells the name — the ignored files are NOT listed to
    find it (one listing of roo-extensions: 24 s, 176,130 files). `filename_anchor.disk`
    then carries one entry per name, `{path, on_disk, git_ignored?}`: a file that is on
    the disk and that git ignores (`git_ignored: true`) is told apart from a spelled path
    that is nowhere (`on_disk: false`) and from a name nothing was looked at
    (`"not_checked"`: a bare name, looked for at the workspace root alone; a wildcard; a
    disk that did not answer). `git_ignored` is omitted when git did not answer, and
    `reason` says so. A name may carry a wildcard (`DL-08-…*.ipynb`): the `*` matches any
    run of characters but a separator. A wildcard only extends a name — `*.ipynb` alone is
    not read as a file name. The reader is `src/tools/search/filename-anchors.ts`;
    `roosync_search` reads names with the same one.
- A query that names a file WITHOUT its extension, or a rare identifier, finds it too
  (#6080, `src/tools/search/name-anchors.ts`). Census of one seat, 02/12 to 01/01, 355 real
  searches with a readable answer: a file named by its stem was on the page 3 times out of
  13, an identifier held by 1 to 5 tracked files 12 times out of 22.
  - *Which tokens.* A stem is a whole token, compound (`merge_ready`, `index-vibesync`) or
    camel-case (`XmlExporterService`), carried by at most 3 files (data files excluded). An
    identifier is snake-case or camel-case, six characters at least, held as a word by 1 to
    5 tracked files: `git grep -l -w -F`, one process per identifier, at most 6, started
    with the embedding and bounded to 2.5 s. Rarity is counted under `directory_prefix`. A
    more common token is a word of the project: it pins nothing and is not reported.
  - *What is pinned.* One chunk per name, `score` `0.99` (not a cosine), under a file named
    in full and above everything else, at most half the page. The chunk is taken outside the
    test files first, then the one that declares the name, then the closest to the query.
    The hit carries `name_match`, the list of the names it answers.
  - *What is said.* `name_anchor` appears when the query holds such a name: `names:
    [{name, kind, files, pinned, reason?}]`, `in_no_tracked_file` (git finds the identifier
    nowhere: misspelt, removed, or never written) and `not_measured` (git failed or ran out
    of time: never read it as absent). "No corpus holds a chunk of these files with that
    name" means the file is there and the index is not: read the file.

---

<a id="roosync-compare-config"></a>

## roosync_compare_config

Compares the configuration of two machines (`source`, `target`). Without `granularity`,
each machine is compared with the baseline; with `granularity` (`mcp`, `mode`, `settings`,
`claude-settings`, `claude`, `modes-yaml`, `boot-resilience`, `full`) the named comparison
runs instead.

### Notes and pitfalls

- Levels and severities: `config`, `environment`, `hardware`, `software` and `system`
  diffs, each CRITICAL, IMPORTANT, WARNING or INFO — the summary counts the four. The
  severity is not one per level. In the baseline comparison a `config` diff is CRITICAL
  (Roo config paths, active model profile), IMPORTANT (a different value), WARNING (a key
  the machine lacks) or INFO (an extra key); `software` is WARNING for PowerShell and INFO
  for Node/Python; `system` (os, architecture, hostname) is INFO; `hardware` is scored
  IMPORTANT, WARNING or INFO and then, like the other machine-specific fields, downgraded
  to INFO `[EXPECTED]` — a physical fact of each machine is not config drift (#2307,
  #752, #2963).
- `environment` is not a cross-machine diff: it lists the critical variables missing from
  the process that runs the tool — `QDRANT_URL` and `QDRANT_API_KEY` as CRITICAL, the
  `EMBEDDING_*` ones as WARNING (#495).
- `detail` (#3044): the default `values` renders `source_value`/`target_value` on each
  diff — secrets masked as `<set:len=N:sha256=hash8>` digests, long values truncated in
  the middle to about 200 chars — plus a `harmonization_candidates` section that groups
  the value-bearing diffs as `present_absent` (one side has the value) or
  `divergent_value` (both have one and they differ), for direct arbitration; diffs without
  a value (env diagnostics, roster checks) are not candidates. `paths` is the historical
  lightweight render (paths + description only). Values and candidates come with a
  `granularity`; the baseline comparison taken when `granularity` is omitted carries
  paths and descriptions only.
- `granularity: "claude-settings"` (#3545) compares `~/.claude/settings.json` (picker
  CC): the local side is read live, a remote side from its published snapshot. Coverage
  guard: a side with no snapshot, an unreadable or invalid file, or a snapshot older than
  the hard-stale threshold (30 days) yields ONE "non couvert" status diff (CRITICAL when
  invalid, WARNING otherwise) instead of phantom diffs. `missing` and `empty` are
  measured states, not coverage failures: they add an INFO diff and the key-by-key diffs
  are real; a snapshot older than 7 days adds an INFO staleness diff. Only the
  allow-listed key paths are compared, with secrets masked; a path exempted by an active
  harmonization campaign is skipped, and a path exempted by one campaign but required by
  another is exposed as a WARNING `exemption-conflict` diff, never silently dropped.
- `granularity: "boot-resilience"` (#3975) compares the `bootResilience` block of the two
  inventories: the Docker service `startType` (IMPORTANT — without it the machine will
  not relaunch Docker at reboot), Docker Desktop start-at-sign-in, autologon and the
  Windows Update `NoAutoRebootWithLoggedOnUsers` policy (WARNING each), and the Docker
  scheduled tasks key by name (present on one side only, or a different state: WARNING).
  Runtime fields (service status, task `lastTaskResult`) are INFO noise; a block older
  than 48 h is flagged WARNING; a machine whose inventory carries no `bootResilience`
  block yields a single WARNING `coverage` diff, not a diff list. Detects a machine that
  will not survive its next reboot.

---

<a id="roosync-inventory"></a>

## roosync_inventory

### Types

| type | does |
|---|---|
| `machine` | inventory of the local machine, or of `machineId` |
| `heartbeat` | heartbeat state of the local MCP process only |
| `all` | inventory + heartbeat |
| `machines` | fleet presence, derived from dashboard message timestamps |
| `status` | compact RooSync status with actionable flags |
| `health` | unified cluster health with a score |

### Notes and pitfalls

- `type="health"` (#2224): unified CLUSTER health — inventory, config drift, critical env
  vars and capability checks (drift/score/capabilities), scored out of 100 — distinct from
  the skeleton-cache health of `roosync_diagnose` action `health`.
- `type="status"`: `includeDetails:true` adds the full metrics, including the tool usage
  stats (`toolUsage`). On `type="machines"` the same flag adds each machine's `lastSeen`;
  the other types do not read it.
- `heartbeat` and `all` return in-memory heartbeat data that reflects only the local MCP
  process: other machines appear UNKNOWN whatever their real activity (#2318) — use
  `type="status"` for cross-machine presence.
- `type="machines"`: `unknown` means absence of signal, not a confirmed outage; the
  `idle*` fields are vestigial and always empty.

---

<a id="roosync-search"></a>

## roosync_search

### Notes and pitfalls

- `workspace`: NO default is applied — omitting it searches across ALL workspaces
  (#3999; use `"*"` or `"all"` for an explicit cross-workspace search). This parameter
  description carried the last of the published issue references removed in lot 6.
- `reset_circuit_breaker`: resets the embeddings circuit breaker if armed — `diagnose`
  action only (#2634); the reset reports the previous state (see
  `services/task-indexer/VectorIndexer.ts`).
- `action: "semantic"` degrades to text when the embedding or vector backend is down, and the
  response then ALWAYS leads with a readable `⚠️ SEMANTIC DEGRADED` banner (#4287, #4438, #4880);
  the structured block follows with `semantic_degraded: true`, `fallback_used: true`,
  `fallback_reason` (#1496) and `circuit_*` when a breaker short-circuited the search. Before
  roo-extensions#5823 the embedding-breaker short-circuit returned the bare payload (0 results,
  `fallback_used: true` buried in the JSON, no banner). Text mode matches titles and first
  instructions only: an empty or off-topic page under the banner is NOT evidence of absence —
  use `conversation_browser` or Grep for message content, or retry once the breaker has expired.
- Secrets are masked at the exit of the tool (roo-extensions#5699), with the masker of the
  dashboards and the messages: `<redacted…>` in a result means the source carried a value
  of that form, or a value this server holds in its environment.
- When the query names a file (read by the reader of `codebase_search`,
  `src/tools/search/filename-anchors.ts`), the answer carries
  `named_path: {path, on_disk, under, note}` ahead of the passages (roo-extensions#6075):
  the index holds conversations, not files — a passage that mentions a file is not the
  file, and a `.tmp/` file is in no conversation. The disk is looked at under the FOLDER
  of the call, and `under` names it: the `workspace` of the call when it is a local
  folder; otherwise the client's own root (read as `codebase_search` reads it) when
  `workspace` is absent, `"*"`, `"all"`, or the name of that root. `on_disk` is `true`
  when a file is there, and `false` only for a SPELLED path that is nowhere under that
  folder — the note says "no file at that path under …", never "absent from the disk":
  the tree is not searched deeper, and a path spelled from a submodule exists behind it.
  Anything else is `"not_checked"`, and the note says why: the name of another workspace
  or a client that answers nothing (`under: null`), a bare name (looked for at the root of
  the folder alone — "if this names a file"), a wildcard. A folder is never guessed: every
  call through the HTTP daemon leaves `not_checked` unless it passes a local folder (the
  environment of the daemon holds for no client). The field is the first key of the JSON
  payload; the rest of the payload keeps its bytes. Other named files follow in `also`.
  `diagnose` never carries it.

---

<a id="read-vscode-logs"></a>

## read_vscode_logs

### Notes and pitfalls

- `lines` and `maxSessions` are bounded (#4002): `slice(-NaN)` and unbounded loops are
  rejected; the bounds are schema fields (`lines` 1–10000 default 100, `maxSessions`
  1–100 default 1), not conventions. Use 3–5 sessions for MCP startup errors.

---

<a id="roosync-baseline"></a>

## roosync_baseline

### Notes and pitfalls

- `createChangelog`: updates `CHANGELOG-baseline.md`; the entry is dated `YYYY-MM-DD` in
  the machine's LOCAL time (#4001), not UTC.
- `source`: a backup file path (`sync-config.ref.backup.*` under `.rollback/`). Git tag
  sources (`baseline-v*`) are rejected — restore-from-tag is unsupported
  (#2983/#4001); the schema pattern `^(?!baseline-v)` enforces it.

---

<a id="roosync-mcp-management"></a>

## roosync_mcp_management

### Notes and pitfalls

- `targetExtension` (read AND write path resolution): `"roo"` =
  `RooVeterinaryInc.roo-cline`, `"zoo"` = `ZooCodeOrganization.zoo-code`. When omitted,
  auto-detected via a filesystem probe (#2766 S2, #3006) — resolution happens at
  construction time (env > filesystem probe > `roo` fallback), not frozen at module load
  (#2766 W1, `services/RooSettingsService.ts`).

---

<a id="roosync-storage-management"></a>

## roosync_storage_management

### Notes and pitfalls

- `dry_run`: applies to maintenance (`repair_bom`, `cache_rebuild`, `rebuild_index`).
  Default `true` = simulation; pass `dry_run=false` to execute (#3984).
