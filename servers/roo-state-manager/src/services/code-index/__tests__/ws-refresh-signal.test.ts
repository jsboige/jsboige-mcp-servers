/**
 * roo-extensions#5443 — the ws-refresh loop's degraded signal: content and
 * dispatch. The markdown contract with the escalation organ (real dashboard
 * write, parsed the way `check-degraded-escalations.py` does) lives in
 * ws-refresh-signal.dashboard.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { WsRefreshState } from '../ws-refresh-loop.js';
import { WS_REFRESH_DEGRADED_AFTER_FAILURES } from '../ws-refresh-loop.js';
import {
	buildWsRefreshDegradedContent,
	buildWsRefreshRepairedContent,
	createWsRefreshDashboardSignal,
	wsRefreshRepairedMessageId,
	WS_REFRESH_SIGNAL_TAG,
} from '../ws-refresh-signal.js';

const append = vi.hoisted(() => vi.fn());
vi.mock('../../../tools/roosync/dashboard.js', () => ({ roosyncDashboard: append }));

const ID = 'ws-refresh-degraded-myia-ai-01:coursia-20261217T180000Z';
const REPAIRED_ID = 'ws-refresh-repaired-myia-ai-01:coursia-20261217T180000Z';

function failingState(): WsRefreshState {
	return {
		workspace_root: 'D:\\CoursIA',
		writer: 'myia-ai-01:CoursIA',
		poll_seconds: 120,
		indexed_head: `3d528b47${'0'.repeat(32)}`,
		last_run: {
			started_at: '2026-12-17T17:00:00.000Z',
			finished_at: '2026-12-17T17:40:00.000Z',
			head: 'a'.repeat(40),
			status: 'partial',
			files_indexed: 241,
			files_removed: 0,
			points_written: 1900,
			points_deleted: 1700,
			elapsed_ms: 2_400_000,
		},
		last_error: `run partial: src\\a.py (fetch failed); ${'y'.repeat(600)}`,
		consecutive_failures: 99,
		retry_not_before_ms: Date.UTC(2026, 11, 17, 19, 0, 0),
		announced_delay_s: null,
		last_refresh_ms: null,
		updated_at: '2026-12-17T17:40:00.000Z',
		degraded_escalation: { message_id: ID, degraded_posted_at: null, repaired_posted_at: null },
	};
}

function repairedState(): WsRefreshState {
	return {
		...failingState(),
		indexed_head: 'b'.repeat(40),
		last_run: {
			started_at: '2026-12-17T18:00:00.000Z',
			finished_at: '2026-12-17T18:03:00.000Z',
			head: 'b'.repeat(40),
			status: 'success',
			files_indexed: 12,
			files_removed: 1,
			points_written: 40,
			points_deleted: 40,
			elapsed_ms: 180_000,
		},
		last_error: null,
		consecutive_failures: 0,
		retry_not_before_ms: 0,
		announced_delay_s: 123,
		last_refresh_ms: 185_000,
		updated_at: '2026-12-17T18:03:00.000Z',
		degraded_escalation: { message_id: ID, degraded_posted_at: '2026-12-17T17:40:01.000Z', repaired_posted_at: null },
	};
}

// The organ's two reads: a declaration is the token FIRST in the body, and a
// `[REPAIRED]` scope is the value of a `scope:` marker line at ≤3 spaces.
const DECLARATION_RE = /^\[(DEGRADED|REPAIRED)\](?![A-Za-z0-9_-])/;
const SCOPE_MARKER_RE = /^\s{0,3}(?:scope|port(?:ée|ee))\s*:\s*([^\n]+?)\s*$/gm;

function scopeMarkers(content: string): string[] {
	return [...content.matchAll(SCOPE_MARKER_RE)].map((m) => m[1]);
}

describe('buildWsRefreshDegradedContent', () => {
	it('is a [DEGRADED] declaration stating what was measured, bounded and header-free', () => {
		const content = buildWsRefreshDegradedContent(ID, failingState());
		expect(content.match(DECLARATION_RE)?.[1]).toBe('DEGRADED');
		expect(content).toContain('`D:\\CoursIA`');
		expect(content).toContain('échecs consécutifs : 99');
		expect(content).toContain(`seuil d'escalade : ${WS_REFRESH_DEGRADED_AFTER_FAILURES}`);
		expect(content).toContain('3d528b47');
		expect(content).toContain('myia-ai-01:CoursIA');
		expect(content).toContain('2026-12-17T19:00:00.000Z');
		// The error is flattened onto one bounded line — never a 600-char tail.
		expect(content).not.toContain('y'.repeat(600));
		expect(content).toContain('fetch failed');
		// The closing contract names the id a [REPAIRED] must carry.
		expect(content).toContain(`\`scope: ${ID}\``);
		// Never forges a dashboard entry or metadata line.
		for (const line of content.split('\n')) expect(line).not.toMatch(/^### \[|^\[(msg|tags|reply-to|ack):/);
	});
});

describe('buildWsRefreshRepairedContent', () => {
	it('is a [REPAIRED] declaration carrying exactly ONE scope marker: the opening id', () => {
		const content = buildWsRefreshRepairedContent(ID, repairedState());
		expect(content.match(DECLARATION_RE)?.[1]).toBe('REPAIRED');
		expect(scopeMarkers(content)).toEqual([ID]);
		expect(content).toContain('12 fichier(s) indexé(s)');
		expect(content).toContain('échecs consécutifs : 0');
		// A [REPAIRED] body must never read as a second declaration.
		expect(content).not.toContain('[DEGRADED]');
	});
});

describe('createWsRefreshDashboardSignal', () => {
	beforeEach(() => append.mockReset());

	it('posts [DEGRADED] on the dashboard of the lane that OWNS the index, under the escalation id', async () => {
		append.mockResolvedValue({ success: true });
		const state = failingState();
		await createWsRefreshDashboardSignal('myia-ai-01:CoursIA')({ kind: 'degraded', messageId: ID, state });
		expect(append).toHaveBeenCalledTimes(1);
		const args = append.mock.calls[0][0];
		// Derived from the WRITER identity, not from the host process: whichever
		// seat holds the lease, the escalation belongs to the index's lane.
		expect(args).toMatchObject({
			action: 'append',
			type: 'workspace',
			machineId: 'myia-ai-01',
			workspace: 'CoursIA',
			author: { machineId: 'myia-ai-01', workspace: 'CoursIA' },
			messageId: ID,
			tags: ['DEGRADED', 'WARN', WS_REFRESH_SIGNAL_TAG],
		});
		expect(args.content).toBe(buildWsRefreshDegradedContent(ID, state));
	});

	it('posts the closing [REPAIRED] on the same lane, under its OWN id, naming the opening one', async () => {
		append.mockResolvedValue({ success: true });
		const state = repairedState();
		await createWsRefreshDashboardSignal('myia-ai-01:CoursIA')({ kind: 'repaired', messageId: ID, state });
		const args = append.mock.calls[0][0];
		expect(args).toMatchObject({
			type: 'workspace',
			machineId: 'myia-ai-01',
			workspace: 'CoursIA',
			author: { machineId: 'myia-ai-01', workspace: 'CoursIA' },
			// The dashboard dedups on messageId: the closing post cannot reuse the id it scopes to.
			messageId: REPAIRED_ID,
		});
		expect(args.messageId).not.toBe(ID);
		expect(args.messageId).toMatch(/^[A-Za-z0-9._:-]+$/);
		expect(args.tags).toEqual(['REPAIRED', WS_REFRESH_SIGNAL_TAG]);
		expect(args.content).toBe(buildWsRefreshRepairedContent(ID, state));
		expect(scopeMarkers(args.content)).toEqual([ID]);
	});

	it('a refused append throws, so the loop retries it on the next tick', async () => {
		append.mockResolvedValue({ success: false, message: 'store injoignable' });
		await expect(
			createWsRefreshDashboardSignal('myia-ai-01:CoursIA')({ kind: 'degraded', messageId: ID, state: failingState() }),
		).rejects.toThrow(/degraded signal refused on myia-ai-01:CoursIA: store injoignable/);
	});
});
