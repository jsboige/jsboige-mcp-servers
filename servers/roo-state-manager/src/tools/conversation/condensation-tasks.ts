/**
 * #5234 — synthetic condensation tasks of the dashboards.
 *
 * When the LLM condensation of a dashboard falls back to truncation, the
 * dashboard writes a synthetic task `_cond-<dashboard key>-<timestamp>` into the
 * first detected Roo/Zoo storage location (src/tools/roosync/dashboard.ts, #2825
 * volet A), so the background indexer emits a searchable `task_summary` chunk.
 * Its `task_metadata.json` carries `source: 'condensation-fallback'` and the
 * archive it mirrors under `condensation.archivePath`.
 *
 * These entries are NOT conversations. `conversation_browser list` rendered them
 * as `source: "zoo"` (7 of the first 100 rows on two seats), and `view` /
 * `summarize` rendered the archived dashboard body as if it were a session.
 */

import { promises as fs } from 'fs';
import path from 'path';
import { RooStorageDetector } from '../../utils/roo-storage-detector.js';

/** Prefix of the synthetic ids minted by dashboard.ts (`_cond-${key}-${stamp}`). */
export const CONDENSATION_TASK_PREFIX = '_cond-';

/**
 * The only id shape allowed to build a filesystem path: the dashboard sanitises
 * its key to `[a-zA-Z0-9_-]`, so a separator or `..` is never a synthetic id.
 */
const CONDENSATION_TASK_ID_RE = /^_cond-[A-Za-z0-9_-]+$/;

/**
 * `<key>-<stamp>`: the stamp is the start of an ISO instant whose `:` and `.`
 * became dashes (`now.replace(/[:.]/g, '-').substring(0, 19)`, dashboard.ts).
 * Greedy key + the last date-shaped suffix recovers the key.
 */
const CONDENSATION_ID_KEY_RE = /^_cond-(.+)-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}/;

/** `source` written in the synthetic task's `task_metadata.json`. */
const CONDENSATION_METADATA_SOURCE = 'condensation-fallback';

/**
 * True for a synthetic condensation summary. Keyed on the id prefix — the one
 * minted by the dashboard, which no Roo or Zoo task directory uses — so the
 * verdict holds on every tier of `list`, including rows and skeletons written
 * before this marker existed.
 */
export function isCondensationSummaryTask(taskId: string | undefined | null): boolean {
    return typeof taskId === 'string' && taskId.startsWith(CONDENSATION_TASK_PREFIX);
}

/**
 * Dashboard key a synthetic id carries, before its `-<stamp>` suffix — the key
 * as the dashboard sanitised it (`[^a-zA-Z0-9_-]` → `_`). Read from the id
 * alone, so it holds for a row served by another seat too.
 */
export function condensationDashboardKeyFromId(taskId: string): string | undefined {
    const match = CONDENSATION_ID_KEY_RE.exec(taskId);
    return match ? match[1] : undefined;
}

/** Dashboard `type` and its scope, as `roosync_dashboard` derives the key (`buildDashboardKey`). */
export interface CondensationDashboardAddress {
    type: 'global' | 'machine' | 'workspace';
    /** `workspace` (type `workspace`) or `machineId` (type `machine`); absent for `global`. */
    scope?: string;
}

/**
 * The dashboard a key names: `global`, `machine-<machineId>`,
 * `workspace-<name>` — the three shapes `buildDashboardKey` produces
 * (dashboard.ts). The scope is the key's tail as written: exact when the key
 * came from the task metadata, sanitised when it came from the id alone.
 * Undefined for a key of none of those shapes.
 */
export function condensationDashboardAddress(key: string | undefined | null): CondensationDashboardAddress | undefined {
    if (!key) return undefined;
    if (key === 'global') return { type: 'global' };
    if (key.startsWith('machine-')) return { type: 'machine', scope: key.slice('machine-'.length) };
    if (key.startsWith('workspace-')) return { type: 'workspace', scope: key.slice('workspace-'.length) };
    return undefined;
}

export interface CondensationArchiveRef {
    /** Dashboard key the archive belongs to (e.g. `workspace-roo-extensions`). */
    dashboardKey?: string;
    /** File name to hand to `roosync_dashboard(action: "read_archive", type: …, archiveFile: …)`. */
    archiveFile?: string;
}

/**
 * Read the synthetic task's `task_metadata.json` and return the dashboard
 * archive it points to (key + file name). Null when the id is not a synthetic
 * one, when the task is not stored on this seat, or when its metadata is
 * unreadable — the caller then keeps a wording that names no file. Never throws.
 */
export async function resolveCondensationArchive(taskId: string): Promise<CondensationArchiveRef | null> {
    if (!CONDENSATION_TASK_ID_RE.test(taskId)) return null;
    try {
        const locations = await RooStorageDetector.detectStorageLocations();
        for (const location of locations) {
            try {
                const raw = await fs.readFile(path.join(location, 'tasks', taskId, 'task_metadata.json'), 'utf-8');
                const metadata = JSON.parse(raw);
                if (metadata?.source !== CONDENSATION_METADATA_SOURCE) continue;
                const condensation = metadata.condensation ?? {};
                const dashboardKey = typeof condensation.originalDashboardKey === 'string'
                    ? condensation.originalDashboardKey
                    : undefined;
                const archiveFile = typeof condensation.archivePath === 'string'
                    ? path.basename(condensation.archivePath)
                    : undefined;
                return {
                    ...(dashboardKey ? { dashboardKey } : {}),
                    ...(archiveFile ? { archiveFile } : {}),
                };
            } catch {
                // Not in this location (or unreadable) — try the next one.
            }
        }
    } catch {
        // Storage detection failed — no file name to name.
    }
    return null;
}
