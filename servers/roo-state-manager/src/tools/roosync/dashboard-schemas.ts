/**
 * Dashboard Zod schemas — single source of truth for JSON Schema derivation.
 *
 * NO handler imports — safe for tool-definitions.ts to import (#1145 perf fix).
 * Eliminates dual-definition bugs (#1470): the same Zod schema feeds both
 * runtime validation (dashboard.ts handler) and MCP tool advertisement
 * (tool-definitions.ts via zodToJsonSchema).
 *
 * @module tools/roosync/dashboard-schemas
 * @issue #1470
 */

import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { PINNED_TAG } from '../../services/unified-store/types.js';

// === Author Schema ===

export const AuthorSchema = z.object({
  machineId: z.string().describe('Machine ID'),
  workspace: z.string().describe('Workspace ID'),
  worktree: z.string().optional().describe('Worktree path')
});

export type Author = z.infer<typeof AuthorSchema>;

// === Team Pipeline Stages (#1853) ===
// Structured stages for complex task execution (inspired by oh-my-claudecode Team mode)
// MUST be declared before IntercomMessageSchema which references it

export const TeamStageSchema = z.enum([
  'team-plan',    // Break down task into subtasks
  'team-prd',     // Clarify requirements and constraints
  'team-exec',    // Execute the implementation
  'team-verify',  // Verify the solution (build + tests)
  'team-fix',     // Fix any issues found in verification (loops until verify passes)
  'none'          // No team stage (simple tasks)
]).describe('Team pipeline stage');

export type TeamStage = z.infer<typeof TeamStageSchema>;

// Verification result for team-verify stage
export const VerificationResultSchema = z.object({
  buildPassed: z.boolean().optional().describe('Build succeeded'),
  testsPassed: z.boolean().optional().describe('Tests passed'),
  issuesFound: z.array(z.string()).optional().describe('Issues found during verification')
}).describe('Verification result for team-verify stage');

export type VerificationResult = z.infer<typeof VerificationResultSchema>;

// Stage transition metadata
export const TeamStageDataSchema = z.object({
  previousStage: TeamStageSchema.optional().describe('Previous team stage'),
  nextStage: TeamStageSchema.optional().describe('Next team stage'),
  verificationResult: VerificationResultSchema.optional().describe('Verification result (team-verify)')
}).describe('Team stage transition data');

export type TeamStageData = z.infer<typeof TeamStageDataSchema>;

// === Intercom Message Schema ===

export const IntercomMessageSchema = z.object({
  id: z.string().describe('Unique message ID'),
  timestamp: z.string().describe('ISO 8601 timestamp'),
  author: AuthorSchema,
  content: z.string().describe('Markdown message content'),
  teamStage: TeamStageSchema.optional().describe('Team pipeline stage'),
  teamStageData: TeamStageDataSchema.optional().describe('Team stage transition data'),
  reply_to: z.string().optional().describe('Message ID being replied to (#1956)'),
  acknowledged_at: z.record(z.string(), z.string()).optional()
    .describe('Machine ID → ISO timestamp of acknowledgment (#1956)'),
  tags: z.array(z.string()).optional()
    .describe('Message tags in normalized form (#4003) — canonical action tags + free-form audience tags, persisted in the [tags: …] meta line')
});

export type IntercomMessage = z.infer<typeof IntercomMessageSchema>;

// === Canonical dashboard tags (#4003) ===
//
// The scheduler-cycle detection (#1442) and the intercom priority conventions
// key on these. Free-form audience tags (claude-interactive, cron-worker…)
// stay accepted and are persisted verbatim — only the canonical spellings are
// normalized (case-insensitive, surrounding brackets tolerated).

export const DASHBOARD_TAG_CANONICAL = [
  'INFO', 'TASK', 'DONE', 'WARN', 'ERROR', 'ASK', 'REPLY', 'ACK', 'PROPOSAL', 'BLOCKED', 'CLAIMED', 'IDLE',
] as const;

export type CanonicalDashboardTag = (typeof DASHBOARD_TAG_CANONICAL)[number];

const CANONICAL_TAG_SET = new Set<string>(DASHBOARD_TAG_CANONICAL);

/**
 * #4003 — normalize one raw tag for persistence/detection.
 *
 * - trims, strips surrounding brackets (`[done]` → canonical `DONE`);
 * - canonical spellings (case-insensitive) fold to their canonical form;
 * - free-form tags pass through verbatim;
 * - returns null for empty or persistence-unsafe tags: the `[tags: a, b]`
 *   meta line is comma-joined and `]`-terminated, so a tag carrying either
 *   separator (or a newline) cannot round-trip.
 */
export function normalizeDashboardTag(raw: string): string | null {
  const stripped = raw.trim().replace(/^\[+|\]+$/g, '').trim();
  if (stripped === '') return null;
  if (stripped.includes(',') || stripped.includes(']') || /[\r\n]/.test(stripped)) return null;
  const upper = stripped.toUpperCase();
  return CANONICAL_TAG_SET.has(upper) ? upper : stripped;
}

/** #4003 — normalize a tag list: fold canonical forms, drop unsafe/empty, dedupe (order kept). */
export function normalizeDashboardTags(tags: string[]): string[] {
  const out: string[] = [];
  for (const raw of tags) {
    const n = normalizeDashboardTag(raw);
    if (n !== null && !out.includes(n)) out.push(n);
  }
  return out;
}

/**
 * #5148 — the pinned tag is RESERVED: pinned blocks are journal rows the
 * pinned writer creates, never intercom messages. Any spelling that would be
 * read back as a pinned row (case, surrounding brackets) is refused on
 * `append` — a condensed message must never become a phantom block.
 */
export function isReservedPinnedTag(raw: string): boolean {
  return raw.trim().replace(/^\[+|\]+$/g, '').trim().toUpperCase() === PINNED_TAG;
}

// === Mentions v3 (#1363) ===
// userId = { machineId, workspace } tuple. Exactly one of userId/messageId (XOR).

export const UserIdSchema = z.object({
  machineId: z.string().describe('Machine ID'),
  workspace: z.string().describe('Workspace ID')
});

export type UserId = z.infer<typeof UserIdSchema>;

export const MentionSchema = z.object({
  userId: UserIdSchema.optional()
    .describe('User to mention (exclusive with messageId)'),
  messageId: z.string().optional()
    .describe('Message ID to reference (resolves to author)'),
  note: z.string().optional()
    .describe('Optional note')
}).refine(
  (m) => (m.userId !== undefined) !== (m.messageId !== undefined),
  { message: 'mention: exactement un de userId ou messageId doit être fourni' }
);

export type Mention = z.infer<typeof MentionSchema>;

export const CrossPostSchema = z.object({
  type: z.enum(['global', 'machine', 'workspace'])
    .describe('Target dashboard type'),
  machineId: z.string().optional()
    .describe('Target machineId'),
  workspace: z.string().optional()
    .describe('Target workspace')
});

export type CrossPost = z.infer<typeof CrossPostSchema>;

// === Dashboard data model ===

export interface Dashboard {
  type: 'global' | 'machine' | 'workspace';
  key: string;
  lastModified: string;
  lastModifiedBy: Author;
  status: {
    markdown: string;
    lastDiffCommit?: string;
  };
  intercom: {
    messages: IntercomMessage[];
    totalMessages: number;
    lastCondensedAt?: string;
  };
}

export interface DashboardFrontmatter {
  type: Dashboard['type'];
  lastModified: string;
  lastModifiedBy: Author;
  totalMessages?: number;
  lastCondensedAt?: string;
  /**
   * #4131 G-MES — tampon d'export PG→fichier (repairDashboardMirrorFromPg
   * uniquement). Absent de toute autre écriture : c'est le marqueur qui rend
   * une écriture d'export RECONNAISSABLE depuis le système de fichiers, pour
   * que l'instrument Phase D (`measure-gdrive-write-freeze.ps1`) ne la compte
   * pas comme écrivain résiduel. Jamais persisté côté PG (clé de rendu only :
   * le Dashboard lui-même ne la porte pas).
   */
  mirrorExportAt?: string;
}

// === Dashboard Args Schema (unified for all actions) ===

export const DashboardArgsSchema = z.object({
  action: z.enum(['read', 'write', 'append', 'list', 'delete', 'merge', 'read_archive', 'read_overview', 'refresh', 'update', 'scrub', 'census', 'user_questions'])
    .describe('Action to perform. Note: "condense" removed — auto-condensation handles space management at 92% threshold. "scrub" (#3584) retroactively masks secrets in the LIVE dashboard (file + PG mirror) — only knows secrets held in this process env; archives/journal history need the manual withdrawal procedure. "census" (#5002) reads the archived journal rows carrying the given tags (as a tag or as the leading [TAG] token of the body), of ANY age — the permanent record behind the sliding archive window. "user_questions" (#5295) serves the fleet-wide view of the questions asked to the user (ASK-USER entries of the global register): it calls collect_open_user_questions.py --json and only reformats its output — a read-only view, nothing is written; when python is absent, the collector is not found, the bounded delay expires, the exit code is not 0 or the output is unreadable, the answer names that cause instead of serving an empty list; it states where the view came from (PG store or G: mirror) as the collector reports it; a view whose output states no provenance is served degraded with a named cause, never as "PG store".'),

  type: z.enum(['global', 'machine', 'workspace']).optional()
    .describe('REQUIRED for read/write/append/update/delete/read_archive. Only list/read_overview/refresh/census/user_questions may omit it.'),

  machineId: z.string().optional()
    .describe('Machine ID (default: local)'),

  workspace: z.string().optional()
    .describe('Workspace (default: current)'),

  // Pour read/update — section semantics depend on action
  section: z.enum(['status', 'intercom', 'all', 'machine', 'global', 'decisions', 'metrics', 'pinned']).optional()
    .describe('Section to read (status/intercom/all/pinned) or update (v3: status or pinned — create-or-replace on the same keys as write; legacy machine/global/decisions/metrics sections of the monolithic DASHBOARD.md no longer exist). \"pinned\" (#5148) is the per-lane part condensation never rewrites: `update` writes YOUR lane\'s block (keyed by author), `read` lists the blocks with their age. Default for update: status.'),
  intercomLimit: z.number().optional()
    .describe('Max messages to return (default: all)'),
  mentionsOnly: z.boolean().optional()
    .describe('(read) Only messages mentioning local machine/agent'),
  format: z.enum(['markdown', 'json']).optional()
    .describe('(read/read_overview) Output format: markdown (default) or json'),

  // Pour write/append
  content: z.string().optional()
    .describe('Markdown for write (replaces status), append (new message), or update (section content). With section=\"pinned\" (update): the block replaces yours as a whole; an EMPTY string removes your block (#5148).'),
  author: AuthorSchema.optional()
    .describe('Author (write/append)'),
  createIfNotExists: z.boolean().optional()
    .describe('Create if missing (default: true)'),
  messageId: z.string().optional()
    .describe('(append) Custom message ID. Idempotency key (#3276): if an entry with this id already exists, the append is skipped (deduplicated=true)'),

  // Pour append — tags
  tags: z.array(z.string().min(1).max(64)).max(8).optional()
    .describe('(append/census) Message tags. Canonical: INFO|TASK|DONE|WARN|ERROR|ASK|REPLY|ACK|PROPOSAL|BLOCKED|CLAIMED|IDLE (any case, surrounding brackets tolerated — normalized then persisted in the [tags: …] meta line, #4003). Free-form audience tags (e.g. claude-interactive) accepted verbatim; empty strings, >64 chars or >8 tags rejected. For census: required, the rows to select (case folded).'),

  // Pour census (#5002)
  since: z.string().optional()
    .describe('(census) Lower bound on the row creation time, ISO-8601. Omit to read the whole journal.'),
  aggregate: z.boolean().optional()
    .describe('(census, #5042) true = counts only, no message bodies: censusCounts = total, firstAt/lastAt, byTag, byDay (UTC), byDayTag, byAuthor (machine:workspace), and byDashboard when no type restricts the census. One call answers what the full census needs many paged calls for (30 days of global on 6 tags: 2 139 rows, 4.86 MB of bodies). Read the bodies afterwards with a narrow since/tag window.'),

  // Pour append — Team pipeline stage (#1853)
  teamStage: TeamStageSchema.optional()
    .describe('(append) Team pipeline stage'),
  teamStageData: TeamStageDataSchema.optional()
    .describe('(append) Team stage transition data'),

  // Mentions v3 (#1363)
  mentions: z.array(MentionSchema).optional()
    .describe('(append) Mentions (userId XOR messageId)'),

  // Cross-post v3 (#1363)
  crossPost: z.array(CrossPostSchema).optional()
    .describe('(append) Cross-post to other dashboards'),

  // Pour read_archive
  archiveFile: z.string().optional()
    .describe('(read_archive) Archive filename (omit to list)'),

  // Pour merge (#3537 §6.2)
  sourceKey: z.string().optional()
    .describe('(merge) Raw source key to merge INTO this dashboard (exact key as listed by action=list, e.g. "machine-myia-po-2025 (1)"). Its intercom journal is unioned into the target (by message id, latest timestamp wins), the freshest status is kept, then the source key is archived and removed from BOTH artifacts (file + PG) — gated on the PG half actually persisting the union. This is the only operation that repairs a fork key in the store; filesystem gestures (cp/mv/rm) are inert on the PG half.'),
  deleteSource: z.boolean().optional()
    .describe('(merge) Remove the source key after the merge (default: true). Set false to keep the fork key alive (its content is still unioned into the target).'),

  // Pour refresh (#1935 Cluster B)
  baseline: z.string().optional()
    .describe('(refresh) Baseline machine (default: myia-ai-01)'),
  outputDir: z.string().optional()
    .describe('(refresh) Output directory (default: <repo>/outputs, local and gitignored - #5257). Do not pass a directory under $ROOSYNC_SHARED_PATH: the report left GDrive on purpose.'),

  // Pour update (#1935 Cluster B, réécrit v3 #3549)
  mode: z.enum(['replace', 'append', 'prepend']).optional()
    .describe('(update) Update mode for the status section: replace, append, prepend (default: replace). A pinned block always replaces as a whole (mode is refused with a reason, #5148).')
}).passthrough().refine(
  // #2307 Phase 2: type is required EXCEPT for actions that don't need it.
  // #3549: update rejoint la famille v3 — même exigence de type que
  // read/write/append pour dériver la même clé.
  (data) => {
    // #5002 : `census` lit le journal ENTIER — il couvre tous les dashboards
    // quand `type` est omis (avec `type`, il se restreint à cette clé).
    // #5295 : `user_questions` lit le REGISTRE des questions posées au user
    // (entrées `ASK-USER` du `global`) — pas une clé de dashboard.
    const TYPE_OPTIONAL_ACTIONS = ['list', 'read_overview', 'refresh', 'census', 'user_questions'];
    if (TYPE_OPTIONAL_ACTIONS.includes(data.action)) return true;
    return !!data.type;
  },
  { message: 'type is required for this action (must be one of: global, machine, workspace)', path: ['type'] }
).refine(
  (data) => data.action !== 'census' || (Array.isArray(data.tags) && data.tags.length > 0),
  { message: 'tags is required for action=census (at least one tag selects the journal rows)', path: ['tags'] }
).refine(
  // #5148 — the pinned tag identifies pinned trace rows only. Accepting it on
  // an intercom message would let a condensed message resurface as a lane's
  // block (a phantom write), so the reserved tag is refused at the boundary.
  (data) => data.action !== 'append'
    || !Array.isArray(data.tags)
    || !data.tags.some(isReservedPinnedTag),
  { message: 'tags: PINNED est réservé (#5148) — un bloc épinglé s\'écrit via action=update, section="pinned", jamais comme message intercom', path: ['tags'] }
);

export type DashboardArgs = z.infer<typeof DashboardArgsSchema> & Record<string, any>;

// === Derived JSON Schema for MCP tool advertisement ===
// Used by tool-definitions.ts to advertise the tool via ListTools.
// Eliminates hand-written JSON Schema that silently diverged from the Zod source.

export const dashboardToolMetadata = {
  name: 'roosync_dashboard',
  description: 'Shared dashboards (global/machine/workspace). Actions: read, write, append, list, delete, merge, read_archive, read_overview, refresh, update (v3 create-or-replace on the status section, same keys as write; intercom is append-only via append), census (#5002: the archived journal rows carrying the given tags — as a tag or as the leading [TAG] token of the body, leadingTokens:true — of any age — success:false with pgCensusWindow when PG did not answer; never a partial list; without type it scans every dashboard and can time out on a cold cache — pass type (+ machineId/workspace) to read one dashboard per call), user_questions (#5295: the fleet-wide view of the questions asked to the user — the ASK-USER entries of the global register; it calls collect_open_user_questions.py --json and only reformats its output, writes nothing, names the cause when python/collector/timeout/exit fails instead of serving an empty list, and states where the view came from (PG store or G: mirror) as the collector reports it; a view whose output states no provenance is served degraded with a named cause, never as "PG store"). Team stages supported. For agent-parseable output, use format="json" on read/read_overview actions. Default is human-readable markdown. Gotchas: (1) Only 3 types exist: global, machine, workspace. (2) If response contains "written to file:", use Read tool on that file path. (3) Auto-condensation at 92% — no manual condense needed. (4) merge is the only key-repair operation (fork/twin keys) — pass the raw sourceKey listed by action=list; it writes BOTH artifacts (GDrive file + PG), archives the source via atomic rename, and removes the source only when the PG half verifiably holds the union. (5) delete destroys the whole dashboard and refuses a passed messageId — there is no message-scoped delete; the gesture is refused with the reason (#4553), the dashboard stays intact. (6) section="pinned" (#5148) is the per-lane part condensation NEVER rewrites: update section="pinned" writes YOUR block (keyed by author, empty content removes it), read shows the blocks with their age first; blocks are capped (4 KB each, 25% of the dashboard budget by default) and refusals name the numbers.',
  inputSchema: (() => {
    const schema = zodToJsonSchema(DashboardArgsSchema as any, { target: 'openApi3' }) as any;
    // #2307 Phase 2: Removed blanket 'type' required push — Zod .refine() now handles
    // conditional type requirement (required for read/write/append/delete, optional for list/read_overview/refresh/update)
    return schema;
  })()
};
