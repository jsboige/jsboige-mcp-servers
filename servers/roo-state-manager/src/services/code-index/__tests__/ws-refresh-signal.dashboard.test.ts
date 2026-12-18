/**
 * roo-extensions#5443 — the ws-refresh degraded signal against the REAL
 * roosync_dashboard, on a throwaway store: what lands on disk must be what the
 * escalation organ (`scripts/diagnostic/check-degraded-escalations.py`) parses —
 * an entry header carrying the lane, a `[msg: id]` line, a declaration tag, and
 * for the `[REPAIRED]` a single `scope:` marker naming the opening id.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createWsRefreshDashboardSignal, wsRefreshRepairedMessageId } from '../ws-refresh-signal.js';
import type { WsRefreshState } from '../ws-refresh-loop.js';

const ID = 'ws-refresh-degraded-myia-ai-01:coursia-20261217T180000Z';

function state(overrides: Partial<WsRefreshState>): WsRefreshState {
	return {
		workspace_root: 'D:\\CoursIA',
		writer: 'myia-ai-01:CoursIA',
		poll_seconds: 120,
		indexed_head: null,
		last_run: null,
		last_error: 'run failed: fetch failed',
		consecutive_failures: 12,
		retry_not_before_ms: Date.UTC(2026, 11, 17, 19, 0, 0),
		announced_delay_s: null,
		last_refresh_ms: null,
		updated_at: '2026-12-17T18:00:00.000Z',
		degraded_escalation: null,
		...overrides,
	};
}

// The organ's reads, ported from check-degraded-escalations.py (JS named-group spelling).
const ENTRY = /^### \[(\d{4}-\d{2}-\d{2}T[^\]]+)\] (\S+)\s*$/m;
const MSG_ID = /^\[msg:\s*([^\]\n]+?)\s*\]$/m;
const TAGS = /^\[tags:\s*([^\]]*)\]/m;
const SCOPE = /^\s{0,3}(?:scope|port(?:ée|ee))\s*:\s*([^\n]+?)\s*$/gm;

function entries(markdown: string): string[] {
	return markdown.split(/(?=^### \[)/m).filter((block) => block.startsWith('### ['));
}

/** The organ's `declaration_text`: the body once the header, the meta lines and the blanks are skipped. */
function declarationText(block: string): string {
	const lines = block.split('\n').slice(1);
	let index = 0;
	while (index < lines.length) {
		const stripped = lines[index].trim();
		if (stripped && !/^\[(?:msg|reply-to|ack|tags):[^\]]*\]$/.test(stripped)) break;
		index++;
	}
	return lines.slice(index).join('\n').trimStart();
}

describe('ws-refresh-signal × roosync_dashboard — the escalation organ reads it', () => {
	let tmpDir: string;
	const SAVED: Record<string, string | undefined> = {};

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), 'ws-refresh-signal-'));
		for (const k of ['ROOSYNC_SHARED_PATH', 'ROOSYNC_MACHINE_ID', 'ROOSYNC_WORKSPACE_ID', 'ROOSYNC_TRUSTED_CALLER_IDS']) {
			SAVED[k] = process.env[k];
		}
		process.env.ROOSYNC_SHARED_PATH = tmpDir;
		process.env.ROOSYNC_MACHINE_ID = 'myia-ai-01';
		// The HOST is another lane of the same machine (fallback A of #5443):
		// the signal must still land on the writer's dashboard.
		process.env.ROOSYNC_WORKSPACE_ID = 'roo-extensions';
		delete process.env.ROOSYNC_TRUSTED_CALLER_IDS;
	});

	afterEach(() => {
		for (const [k, v] of Object.entries(SAVED)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		rmSync(tmpDir, { recursive: true, force: true });
	});

	it('writes the [DEGRADED]/[REPAIRED] pair on the writer lane, same id, scoped closure', async () => {
		const signal = createWsRefreshDashboardSignal('myia-ai-01:CoursIA');
		await signal({ kind: 'degraded', messageId: ID, state: state({}) });
		await signal({
			kind: 'repaired',
			messageId: ID,
			state: state({
				consecutive_failures: 0,
				indexed_head: 'b'.repeat(40),
				last_error: null,
				degraded_escalation: { message_id: ID, degraded_posted_at: '2026-12-17T18:00:01.000Z', repaired_posted_at: null },
			}),
		});

		const file = join(tmpDir, 'dashboards', 'workspace-CoursIA.md');
		expect(existsSync(file)).toBe(true);
		expect(existsSync(join(tmpDir, 'dashboards', 'workspace-roo-extensions.md'))).toBe(false);

		const blocks = entries(readFileSync(file, 'utf8'));
		expect(blocks).toHaveLength(2);
		// Same lane on both: the organ pairs a [REPAIRED] only with its own lane.
		expect(blocks.map((b) => b.match(ENTRY)?.[2])).toEqual(['myia-ai-01|CoursIA', 'myia-ai-01|CoursIA']);
		// Two posts: the closing one under its own id (a shared id would be deduplicated away).
		expect(blocks.map((b) => b.match(MSG_ID)?.[1])).toEqual([ID, wsRefreshRepairedMessageId(ID)]);
		const tags = blocks.map((b) => (b.match(TAGS)?.[1] ?? '').split(',').map((t) => t.trim().toLowerCase()));
		expect(tags[0]).toEqual(expect.arrayContaining(['degraded', 'warn']));
		expect(tags[1]).toEqual(expect.arrayContaining(['repaired']));
		// Declaration = the token first in the useful body, meta lines skipped.
		expect(declarationText(blocks[0]).startsWith('[DEGRADED]')).toBe(true);
		expect(declarationText(blocks[1]).startsWith('[REPAIRED]')).toBe(true);
		// The scope marker of the [REPAIRED] names the opening post, and nothing else.
		expect([...blocks[1].matchAll(SCOPE)].map((m) => m[1])).toEqual([ID]);
	});

	it('re-posting under the same id is deduplicated — a retry never opens a second escalation', async () => {
		const signal = createWsRefreshDashboardSignal('myia-ai-01:CoursIA');
		await signal({ kind: 'degraded', messageId: ID, state: state({}) });
		await signal({ kind: 'degraded', messageId: ID, state: state({}) });
		const blocks = entries(readFileSync(join(tmpDir, 'dashboards', 'workspace-CoursIA.md'), 'utf8'));
		expect(blocks).toHaveLength(1);
		expect(blocks[0].match(MSG_ID)?.[1]).toBe(ID);
	});
});
