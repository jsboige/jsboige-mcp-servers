/**
 * roo-extensions#4731 lever 3 — the semantic oracle of the mailbox SQL,
 * SHARED by the count tests (step a, pg-mailbox-count.test.ts) and the
 * page tests (step b, pg-mailbox-page.test.ts).
 *
 * Both server-side reads must select the SAME rows, so they are checked
 * against ONE corpus and ONE set of executable mirrors. Moved here
 * verbatim from pg-mailbox-count.test.ts by step (b); the only addition
 * is `sqlIsRead` — the page read filters on the READ verdict too, and
 * there it is NOT the complement of the unread one (a live row whose
 * status is neither 'read' nor 'unread' is in neither page).
 */
/**
 * Semantic oracle — the SQL verdict, written out a second time in JS and
 * checked against the AUTHORITATIVE predicates (perReaderStatus +
 * matchesRecipient) on a corpus that exercises every branch.
 *
 * Why this is needed: the tests above assert the query TEXT. A shape test
 * passes on a query whose CASE is subtly wrong (e.g. testing the broadcast
 * branch against 'all' instead of the machine id, or normalizing the
 * workspace half of read_by_workspace, which canonicalizeFullId keeps
 * verbatim). There is no Docker on the review seat, so no real Postgres: this
 * second, independently written implementation is the executable spec the
 * aggregate was written against.
 *
 * The mirror answers the ONE question the aggregate answers — "is this row
 * unread for this reader?" — because that is the side the query counts; read
 * is its complement, exactly as the row-counting path divides the rows.
 *
 * Branch by branch (see PgUnifiedStoreReader.countRooSyncMailbox):
 *   broadcast  → read_by holds the canonical machine ⇒ read; a present
 *                non-empty read_by without it ⇒ unread; NULL/[] read_by ⇒
 *                global status ('unread' ⇔ status = 'unread');
 *   machine-wide (to_workspace empty), workspace reader →
 *                entry `${machine}:${workspaceId}` present ⇒ read;
 *                read_by_workspace non-empty without it ⇒ unread (#3960);
 *                nothing tracked ⇒ the global status, which perReaderStatus
 *                answers as 'unread' for any status but 'read';
 *   machine-wide, workspace-less reader → unread ⇔ status = 'unread';
 *   targeted   → unread ⇔ status = 'unread';
 *   recipient  → to_workspace empty ⇒ visible; else basename+lowercase of
 *                the stored workspace equals the reader's normalized one.
 */
import { matchesRecipient, perReaderStatus } from '../../../utils/message-helpers.js';

export type Row = {
  to_machine: string;
  to_workspace: string;
  status: string;
  read_by: string[] | null;
  read_by_workspace: string[] | null;
};

/** Executable mirror of the SQL CASE (second, independent implementation). */
export function sqlIsUnread(row: Row, machineId: string, workspaceId?: string): boolean {
  const isBroadcast = row.to_machine === 'all' || row.to_machine === 'All';
  const isMachineWide = !isBroadcast && !row.to_workspace;

  if (isBroadcast) {
    // NULL and [] are the legacy shape: mapRowToMessage drops an empty array,
    // so perReaderStatus sees `undefined` and answers null -> global status.
    if (row.read_by == null || row.read_by.length === 0) return row.status === 'unread';
    return !row.read_by.includes(machineId);                    // NOT (@> [machine])
  }
  if (isMachineWide) {
    if (!workspaceId) return row.status === 'unread';            // $2 IS NULL
    if (row.read_by_workspace == null) return row.status !== 'read';
    const entry = `${machineId}:${workspaceId}`;                 // verbatim ws half
    if (row.read_by_workspace.includes(entry)) return false;      // read
    if (row.read_by_workspace.length > 0) return true;           // #3960 unread
    return row.status !== 'read';                                // legacy global
  }
  return row.status === 'unread';                                // targeted
}

/** Executable mirror of the recipient predicate. */
export function sqlRecipientVisible(row: Row, machineId: string, workspaceId?: string): boolean {
  if (row.to_machine === 'all' || row.to_machine === 'All') {
    // matchesRecipient('all'|'All') is true, but the row is reconstructed as
    // `all:<ws>` when to_workspace is set, and that string is NOT the literal
    // broadcast — it parses to machine "all" and matches no local machine.
    return !row.to_workspace;
  }
  if (row.to_machine !== machineId) return false;               // ANY($1)
  if (!row.to_workspace) return true;                           // machine-wide
  if (!workspaceId) return false;                               // $2 IS NULL
  // normalizeWorkspaceId = path.basename, which drops trailing separators.
  const basename = (v: string) =>
    v.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop()!.toLowerCase();
  return basename(row.to_workspace) === basename(workspaceId);
}

export function jsVerdict(row: Row, machineId: string, workspaceId?: string): string | null {
  const to = row.to_workspace ? `${row.to_machine}:${row.to_workspace}` : row.to_machine;
  if (!matchesRecipient(to, machineId, workspaceId)) return null;
  // Same projection as mapRowToMessage (roosync-channel-read.ts): empty
  // read_by / read_by_workspace are DROPPED, not passed through as []. Passing
  // [] straight to perReaderStatus is exactly how the broadcast legacy row
  // escaped the oracle once already.
  const message: Parameters<typeof perReaderStatus>[0] = { to, status: row.status };
  if (row.read_by && row.read_by.length > 0) message.read_by = row.read_by;
  if (row.read_by_workspace && row.read_by_workspace.length > 0) {
    message.read_by_workspace = row.read_by_workspace;
  }
  return perReaderStatus(message, machineId, workspaceId) ?? row.status;
}

/**
 * Executable mirror of the READ verdict (step b). Compared with
 * `sqlIsUnread`, the third-status rows change side: the global arm
 * answers `status = 'read'`, never `status <> 'unread'`.
 */
export function sqlIsRead(row: Row, machineId: string, workspaceId?: string): boolean {
  const isBroadcast = row.to_machine === 'all' || row.to_machine === 'All';
  const isMachineWide = !isBroadcast && !row.to_workspace;

  if (isBroadcast) {
    if (row.read_by == null || row.read_by.length === 0) return row.status === 'read';
    return row.read_by.includes(machineId);
  }
  if (isMachineWide) {
    if (!workspaceId) return row.status === 'read';
    if (row.read_by_workspace == null || row.read_by_workspace.length === 0) {
      return row.status === 'read';
    }
    return row.read_by_workspace.includes(`${machineId}:${workspaceId}`);
  }
  return row.status === 'read';
}

/** The corpus — one row per branch, third statuses included. */
export const MAILBOX_ORACLE_CORPUS: Array<[string, Row]> = [
    ['targeted unread', { to_machine: 'myia-web2', to_workspace: '', status: 'unread', read_by: [], read_by_workspace: [] }],
    ['targeted read', { to_machine: 'myia-web2', to_workspace: '', status: 'read', read_by: [], read_by_workspace: [] }],
    ['broadcast read here', { to_machine: 'all', to_workspace: '', status: 'unread', read_by: ['myia-web2'], read_by_workspace: [] }],
    ['broadcast read elsewhere', { to_machine: 'all', to_workspace: '', status: 'unread', read_by: ['myia-po-2025'], read_by_workspace: [] }],
    ['broadcast legacy null read_by, global read', { to_machine: 'all', to_workspace: '', status: 'read', read_by: null, read_by_workspace: [] }],
    ['broadcast legacy null read_by, global unread', { to_machine: 'All', to_workspace: '', status: 'unread', read_by: null, read_by_workspace: [] }],
    // The shape the merged write path actually produces for a pre-#629 read:
    // mapRowToMessage drops [], perReaderStatus returns null, the count reads
    // the GLOBAL status. JSONB NOT NULL DEFAULT '[]' makes this the common case,
    // not an exotic one.
    ['broadcast empty read_by, global read', { to_machine: 'all', to_workspace: '', status: 'read', read_by: [], read_by_workspace: [] }],
    ['broadcast empty read_by, global unread', { to_machine: 'all', to_workspace: '', status: 'unread', read_by: [], read_by_workspace: [] }],
    // A broadcast carrying a workspace half is not the literal 'all':
    // parseMachineWorkspace('all:ws').machineId !== the local machine, so
    // matchesRecipient rejects it for every reader.
    ['broadcast with a workspace half', { to_machine: 'all', to_workspace: 'roo-extensions', status: 'unread', read_by: [], read_by_workspace: [] }],
    ['machine-wide read by a DIFFERENT machine same workspace', { to_machine: 'myia-web2', to_workspace: '', status: 'unread', read_by: [], read_by_workspace: ['myia-ai-01:roo-extensions'] }],
    ['broadcast global read but not this machine', { to_machine: 'all', to_workspace: '', status: 'read', read_by: ['myia-ai-01'], read_by_workspace: [] }],
    ['machine-wide read by this workspace', { to_machine: 'myia-web2', to_workspace: '', status: 'unread', read_by: [], read_by_workspace: ['myia-web2:roo-extensions'] }],
    ['machine-wide read by another workspace', { to_machine: 'myia-web2', to_workspace: '', status: 'unread', read_by: [], read_by_workspace: ['myia-web2:vllm'] }],
    // Discriminating row for the #3960 branch: the global status is 'read'
    // (a legacy/workspace-less reader flipped it) but ANOTHER workspace is
    // tracked, so perReaderStatus returns 'unread' for THIS reader. Falling
    // back to the global status here hides the row from every other workspace
    // of the machine — the exact divergence #3960 exists to forbid.
    ['machine-wide global read, another workspace tracked', { to_machine: 'myia-web2', to_workspace: '', status: 'read', read_by: [], read_by_workspace: ['myia-web2:vllm'] }],
    ['machine-wide legacy no ws, global read', { to_machine: 'myia-web2', to_workspace: '', status: 'read', read_by: [], read_by_workspace: [] }],
    ['machine-wide legacy no ws, global unread', { to_machine: 'myia-web2', to_workspace: '', status: 'unread', read_by: [], read_by_workspace: [] }],
    ['machine-wide null read_by_workspace, global read', { to_machine: 'myia-web2', to_workspace: '', status: 'read', read_by: [], read_by_workspace: null }],
    ['ws-targeted same workspace unread', { to_machine: 'myia-web2', to_workspace: 'roo-extensions', status: 'unread', read_by: [], read_by_workspace: [] }],
    ['ws-targeted same workspace read', { to_machine: 'myia-web2', to_workspace: 'roo-extensions', status: 'read', read_by: [], read_by_workspace: [] }],
    ['ws-targeted other workspace', { to_machine: 'myia-web2', to_workspace: 'vllm', status: 'unread', read_by: [], read_by_workspace: [] }],
    ['ws-targeted other machine', { to_machine: 'myia-ai-01', to_workspace: '', status: 'unread', read_by: [], read_by_workspace: [] }],
    ['ws-targeted path-shaped, same basename', { to_machine: 'myia-web2', to_workspace: 'C:\\dev\\Roo-Extensions', status: 'unread', read_by: [], read_by_workspace: [] }],
    // path.basename drops trailing separators; the SQL basename must too.
    ['ws-targeted trailing separator, same workspace', { to_machine: 'myia-web2', to_workspace: 'roo-extensions/', status: 'unread', read_by: [], read_by_workspace: [] }],
    // `status` is TEXT with no CHECK (migrations/002): only the type union and
    // the write paths keep live rows to read/unread. The row-counting path
    // files ANY verdict but 'unread' under read, so the SQL must too — one row
    // per branch where the global status is what decides.
    ['targeted third status', { to_machine: 'myia-web2', to_workspace: 'roo-extensions', status: 'purged', read_by: [], read_by_workspace: [] }],
    ['broadcast null read_by, third status', { to_machine: 'all', to_workspace: '', status: 'purged', read_by: null, read_by_workspace: [] }],
    ['broadcast empty read_by, third status', { to_machine: 'All', to_workspace: '', status: 'purged', read_by: [], read_by_workspace: [] }],
    ['machine-wide nothing tracked, third status', { to_machine: 'myia-web2', to_workspace: '', status: 'purged', read_by: [], read_by_workspace: [] }],
    ['machine-wide null read_by_workspace, third status', { to_machine: 'myia-web2', to_workspace: '', status: 'purged', read_by: [], read_by_workspace: null }],
    ['machine-wide another workspace tracked, third status', { to_machine: 'myia-web2', to_workspace: '', status: 'purged', read_by: [], read_by_workspace: ['myia-web2:vllm'] }],
];
