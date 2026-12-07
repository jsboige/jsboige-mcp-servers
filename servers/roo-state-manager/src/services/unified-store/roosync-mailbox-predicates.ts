/**
 * #4731 lever 3 — the mailbox SQL predicates, shared by the two server-side
 * reads of the RooSync channel.
 *
 *   - lever 3 (a): `countRooSyncMailbox` — ONE aggregate, no row transfer;
 *   - lever 3 (b): `getRooSyncMailboxPage` — the SAME rows, but the page
 *     window is applied in SQL (LIMIT/OFFSET) instead of in JS.
 *
 * They MUST select the same rows: a count that disagrees with the list it
 * counts is worse than no count at all. So the predicates live HERE, once,
 * and both queries bind the same parameter layout:
 *
 *   $1 = the candidate array [machineId, 'all', 'All']  (mailbox index)
 *   $2 = the reader workspace label, as given (NULL = workspace-less reader)
 *   $3 = normalizeWorkspaceId($2)                        (NULL likewise)
 *   $4 = the canonical machine id
 *
 * The page query adds the window (LIMIT/OFFSET) and the body bound. It does
 * NOT reuse that numbering: PostgreSQL refuses a parameter it never sees
 * referenced — a bound-but-unused $4 (the canonical machine, needed only by
 * the verdict predicates) leaves a HOLE in the numbering and the server
 * rejects the whole query ("could not determine data type of parameter $4",
 * measured live on 04/12). The page therefore allocates its placeholders in
 * ONE pass, in the order it binds them, so the numbering is contiguous by
 * construction. `MailboxSqlPlaceholders` carries the names the shared
 * fragments must use.
 *
 * The verdict itself is `perReaderStatus` (message-helpers.ts) — the SINGLE
 * place that decides a row's read state for one reader. These fragments
 * reproduce it in SQL, branch for branch:
 *
 *   - broadcast ('all'/'All'): per MACHINE, via read_by (#629);
 *   - machine-wide (no workspace half): per WORKSPACE, via read_by_workspace
 *     (#3960), with the legacy global-status fallback;
 *   - targeted (a workspace half): the global status.
 *
 * `mapRowToMessage` only sets read_by / read_by_workspace when the array is
 * non-empty, so the JS path sees `undefined` for '[]' — "empty = legacy" is
 * the shape the SQL must reproduce, not an accident.
 */

/**
 * The placeholder names the shared fragments must use.
 *
 * The COUNT keeps the historical numbering ($2/$3/$4) — it is live in
 * production and its SQL must not move. The PAGE allocates its own
 * placeholders in the order it binds its values, because a parameter
 * PostgreSQL never sees referenced has no type: a bound-but-unused
 * placeholder leaves a hole in the numbering and the server refuses the
 * query outright.
 */
export interface MailboxSqlPlaceholders {
  /** The reader workspace label, as given (NULL = workspace-less reader). */
  readerWorkspace: string;
  /** normalizeWorkspaceId(readerWorkspace) (NULL likewise). */
  normalizedWorkspace: string;
  /** The canonical machine id — the verdict predicates need it; absent when no verdict is bound. */
  canonicalMachine?: string;
}

/** The COUNT's layout: $2 = the workspace label, $3 = its normalized form, $4 = the canonical machine. */
export const DEFAULT_MAILBOX_PLACEHOLDERS: MailboxSqlPlaceholders = {
  readerWorkspace: '$2',
  normalizedWorkspace: '$3',
  canonicalMachine: '$4',
};

/**
 * The canonical machine placeholder, or a loud failure.
 *
 * A verdict predicate WITHOUT it would silently compare against an empty
 * string — every broadcast would look unread. Better a thrown error than a
 * wrong verdict.
 */
function canonicalPlaceholder(ph: MailboxSqlPlaceholders): string {
  if (!ph.canonicalMachine) {
    throw new Error(
      'the canonical machine placeholder is required by the mailbox verdict predicates'
    );
  }
  return ph.canonicalMachine;
}

/** The recipient/workspace predicate — `matchesRecipient` in SQL. */
export function mailboxRecipientVisibleSql(
  ph: MailboxSqlPlaceholders = DEFAULT_MAILBOX_PLACEHOLDERS
): string {
  // A row addressed to a workspace only reaches that workspace —
  // normalizeWorkspaceId on BOTH sides (basename + lowercase: "D:\\vllm" and
  // "vllm" are one workspace). A machine-wide row is visible to every
  // workspace; a broadcast only when it carries NO workspace half. The
  // basename mirrors `path.basename` on a backslash-normalised value:
  // trailing slashes are dropped first, then everything up to the last
  // separator.
  const workspaceBasename = `regexp_replace(rtrim(replace(to_workspace, '\\', '/'), '/'), '^.*/', '')`;
  return `(to_workspace IS NULL OR to_workspace = ''
      OR (to_machine NOT IN ('all', 'All')
          AND ${ph.readerWorkspace}::text IS NOT NULL
          AND lower(${workspaceBasename}) = ${ph.normalizedWorkspace}::text))`;
}

/** The three recipient shapes — the same partition `perReaderStatus` sees. */
function mailboxBranchShapes(): {
  isBroadcast: string;
  isMachineWide: string;
  isTargeted: string;
} {
  return {
    isBroadcast: `to_machine IN ('all', 'All')`,
    isMachineWide: `to_machine NOT IN ('all', 'All') AND (to_workspace IS NULL OR to_workspace = '')`,
    isTargeted: `to_machine NOT IN ('all', 'All') AND to_workspace IS NOT NULL AND to_workspace <> ''`,
  };
}

/** The per-reader UNREAD verdict — the `effectiveUnread` of the count query. */
export function mailboxEffectiveUnreadSql(
  ph: MailboxSqlPlaceholders = DEFAULT_MAILBOX_PLACEHOLDERS
): string {
  const { isBroadcast, isMachineWide, isTargeted } = mailboxBranchShapes();
  const canonicalMachine = canonicalPlaceholder(ph);

  // Broadcast branch: read_by decides per machine (#629). NULL and '[]' are
  // both the legacy shape (mapRowToMessage drops an empty array), where the
  // verdict is the global status.
  const broadcastUnread = `(${isBroadcast} AND (CASE
      WHEN read_by IS NULL OR jsonb_typeof(read_by) = 'null' THEN status = 'unread'
      WHEN jsonb_array_length(read_by) = 0 THEN status = 'unread'
      WHEN read_by @> to_jsonb(ARRAY[${canonicalMachine}::text]) THEN false
      ELSE true
    END))`;
  // Machine-wide branch: read_by_workspace decides per workspace (#3960).
  // The JS builds the entry as canonicalizeFullId(machine + ':' + workspaceId):
  // the machine half is canonicalized, the workspace half is kept verbatim —
  // so the entry is compared as given, and only for the reader's own machine.
  // With nothing tracked, the verdict is the global status; perReaderStatus
  // answers 'unread' for any status other than 'read'.
  const workspaceEntryMatch = `EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(read_by_workspace) AS entry
        WHERE entry = (${canonicalMachine}::text || ':' || ${ph.readerWorkspace}::text)
      )`;
  const machineWideUnread = `(${isMachineWide} AND (CASE
      WHEN ${ph.readerWorkspace}::text IS NULL THEN status = 'unread'
      WHEN read_by_workspace IS NULL OR jsonb_typeof(read_by_workspace) = 'null' THEN status <> 'read'
      WHEN ${workspaceEntryMatch} THEN false
      WHEN jsonb_array_length(read_by_workspace) > 0 THEN true
      ELSE status <> 'read'
    END))`;
  // Targeted rows keep the global status (perReaderStatus returns null).
  const targetedUnread = `(${isTargeted} AND status = 'unread')`;
  // The verdict the row-counting path sends to `unread` — nothing else does:
  // read is the complement, exactly as `isUnreadForMachine` in
  // roosync-channel-read.ts divides the rows.
  return `((${broadcastUnread}) OR (${machineWideUnread}) OR (${targetedUnread}))`;
}

/**
 * The per-reader READ verdict — the EXACT complement of the JS filter.
 *
 * NOT `NOT (effectiveUnread)`: the status column is a free TEXT (no CHECK,
 * migrations/002), so a live row can carry a status outside {read, unread}.
 * The counting path files such a row under 'read' (its complement), but the
 * LIST path excludes it from both pages — `perReaderStatus` returns null for
 * it, so its effective status stays the raw value and matches neither
 * 'read' nor 'unread'. The paged read must follow the LIST, not the count:
 * a page is a slice of the list.
 */
export function mailboxEffectiveReadSql(
  ph: MailboxSqlPlaceholders = DEFAULT_MAILBOX_PLACEHOLDERS
): string {
  const { isBroadcast, isMachineWide } = mailboxBranchShapes();
  const canonicalMachine = canonicalPlaceholder(ph);

  const workspaceEntryMatch = `EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(read_by_workspace) AS entry
        WHERE entry = (${canonicalMachine}::text || ':' || ${ph.readerWorkspace}::text)
      )`;
  return `(CASE
      WHEN ${isBroadcast} THEN (CASE
        WHEN read_by IS NULL OR jsonb_typeof(read_by) = 'null' OR jsonb_array_length(read_by) = 0
          THEN status = 'read'
        ELSE read_by @> to_jsonb(ARRAY[${canonicalMachine}::text])
      END)
      WHEN ${isMachineWide} THEN (CASE
        WHEN ${ph.readerWorkspace}::text IS NULL THEN status = 'read'
        WHEN read_by_workspace IS NULL OR jsonb_typeof(read_by_workspace) = 'null' OR jsonb_array_length(read_by_workspace) = 0
          THEN status = 'read'
        ELSE ${workspaceEntryMatch}
      END)
      ELSE status = 'read'
    END)`;
}

/**
 * The explicit column projection of a mailbox read — never `SELECT *`
 * (#4131 B15). `body` is the one unbounded column; the caller states how much
 * of it it needs through the body expression it passes in.
 */
export function mailboxColumnsSql(bodyExpr: string): string {
  return `id, thread_id, from_machine, from_workspace, to_machine, to_workspace,
              subject, ${bodyExpr}, priority, status, tags, attachment_refs, created_at,
              reply_to, read_by, read_by_workspace, options, destroyed_at, destroyed_reason,
              reminder_sent_at`;
}
