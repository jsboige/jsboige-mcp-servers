# Tool contract notes — what the published descriptions no longer carry

Published MCP tool descriptions are deliberately short: verb and object, one line of
intent, the action list, then a one-line pointer to the section below. Everything the
wire no longer carries — pitfalls, exceptions, defaults that are behaviours rather than
schema fields, and the issue numbers that explain them — is kept here.

Written for the description-compaction campaign (roo-extensions#5341, EPIC #5338 volet A).
Referenced by `conversation_browser`, `roosync_dashboard`, `roosync_indexing` and
`roosync_messages`. Issue numbers are roo-extensions issues unless prefixed with `ms#`;
`RX` and `CONS` labels are historical labels of the same tracker.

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
- `per_page` (#1245): integers 1-9 are floored to 10 at runtime; the schema accepts 1-100.
- `per_page`, `messageStart`, `messageEnd` (#4002): bounded — NaN, 0 or floats are
  rejected loudly at runtime, and NaN can no longer bypass the `start > end` guard.
- `waitForArchives` (#3255): blocks until the Tier 3 archive cache is ready, bounded to
  45 s. Default false renders local results immediately; the response then carries the
  real `tier3.status`: `ready`, `loading`, `deferred` or `failed`. A PG-first seat
  reports `deferred`, not `loading`, when the archive tier is simply not served
  (#4151 S3).
- `detailLevel` (#881): `NoTools` is an alias of `Compact`; `NoToolParams` masks tool
  parameters and keeps tool results (debug).
- `includeCss` (#3178): opt-in, default false — CSS is included in HTML output only when
  asked.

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

- `update` (v3) is create-or-replace on the status section, with the same keys as
  `write`; the intercom stays append-only through `append`.
- `scrub` (#3584) retroactively masks secrets in the LIVE dashboard (file + PG mirror).
  It only knows the secrets held in this process's environment; archives and journal
  history need the manual withdrawal procedure.
- `census` (#5002) reads the archived journal rows carrying the given tags — as a tag or
  as the leading `[TAG]` token of the body (`leadingTokens: true`) — of any age.
  `success: false` with `pgCensusWindow` when PG did not answer; never a partial list.
  Without `type` it scans every dashboard and can time out on a cold cache — pass `type`
  (plus `machineId`/`workspace`) to read one dashboard per call.
- `user_questions` (#5295) is a read-only view of the questions asked to the user; a
  degraded view names its cause. Details: `docs/roosync/USER-QUESTIONS-USAGE.md`.
- Team pipeline stages are supported on `append` (`teamStage`, `teamStageData`).
- For agent-parseable output, pass `format: "json"` on `read`/`read_overview`; the
  default is human-readable markdown.
- Only three dashboard types exist: `global`, `machine`, `workspace`.
- If a response contains `written to file:`, use the Read tool on that file path.
- Auto-condensation runs at 92% of the budget; the manual `condense` action was removed —
  no manual condense is needed.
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
  `update` writes YOUR block (keyed by author; an empty `content` removes it); `read`
  lists the blocks with their age first. Blocks are capped (4 KB each, 25% of the
  dashboard budget by default) and refusals name the numbers.
- Legacy `machine`/`global`/`decisions`/`metrics` sections of the monolithic
  `DASHBOARD.md` no longer exist: on `update`, `section` accepts `status` or `pinned`
  only.
- `messageId` (#3276): idempotency key for `append`; an existing id skips the append and
  the response carries `deduplicated: true`.
- `tags` (#4003): canonical action tags are case-insensitive and tolerate surrounding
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
  difference, per-file hash cache, mono-writer sentinel.
- `ws_refresh_status` (#4736 P4): read-only — whether the HEAD-poll refresh loop
  is armed in this host, its announced delay, and the persisted per-seat state;
  never writes.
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
  PRIMARY `ws-` collection only. Default false; `dry_run` remains true unless explicitly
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
  rest hydrate in the background.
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
- `as` (#3591): caller identity assertion for gateway seats — the mcp-remote chain
  resolves the caller server-side as the proxy host. Format `machine` or
  `machine:workspace`; honoured only when the server env `ROOSYNC_TRUSTED_CALLER_IDS`
  lists it (entry `machine` = whole machine, `machine:workspace` = that single lane),
  otherwise rejected. Applies to `send`/`reply`/`amend` (as the sender),
  `message`/`mark_read`/`archive` (access check) and `inbox`/`bulk`/`cleanup`/`stats`
  (default machine). Rejected on `attachments_*`.
