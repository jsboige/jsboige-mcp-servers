/**
 * rx#6061 — the header announces what the store holds.
 *
 * A skeleton read through a window (#4352 g9) counts the entries it read; that
 * count was written as `msg_count` on every refresh, so a session of 46 099
 * messages was announced as 2 162 (ai-01, 01/01). The store holds the whole
 * session, so the announced count is the greater of the two.
 *
 * The instrument is `max(seq) + 1` for ONE conversation: an index lookup. NOT a
 * `count(*)` — that one timed out over 400 conversations (#6058's neighbourhood).
 *
 * These tests pin the SHAPE of the statements (the SQL the writer sends). The
 * behaviour against the live store is measured separately, on a real long
 * conversation, in a transaction that is rolled back.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { PgUnifiedStoreWriter } from '../PgUnifiedStoreWriter.js';
import type { ConversationRow } from '../types.js';

const mockQuery = vi.fn();
const mockConnect = vi.fn();

class MockPoolClient extends EventEmitter {
    query = mockQuery;
    release = vi.fn();
}

const mockPool = new EventEmitter() as EventEmitter & {
    connect: typeof mockConnect;
    query: ReturnType<typeof vi.fn>;
    end: ReturnType<typeof vi.fn>;
};
mockPool.connect = mockConnect;
mockPool.query = vi.fn();
mockPool.end = vi.fn();

vi.mock('pg', () => ({ default: { Pool: vi.fn(() => mockPool) } }));

vi.mock('@vibesync/core/utils/logger', () => ({
    createLogger: vi.fn(() => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() })),
}));

function createWriter(): PgUnifiedStoreWriter {
    return new PgUnifiedStoreWriter({
        connectionString: 'postgres://test:test@localhost:5432/unified_store',
        poolMax: 2,
        statementTimeoutMs: 3000,
        maxRetries: 0,
        baseDelayMs: 1,
    });
}

function conversationRow(overrides?: Partial<ConversationRow>): ConversationRow {
    return {
        task_id: 'claude-project--session',
        machine_id: 'myia-po-2023',
        harness: 'claude',
        workspace: 'roo-extensions',
        parent_task_id: null,
        title: 'A long session',
        first_ts: '2026-11-01T00:00:00Z',
        last_ts: '2026-12-05T01:25:30.136Z',
        msg_count: 2_162,
        metadata: { messageCount: 2_162, partialRead: true } as unknown as ConversationRow['metadata'],
        ...overrides,
    };
}

/** The SQL the writer sent, and its params. */
function sentStatement(): { sql: string; params: unknown[] } {
    const call = mockQuery.mock.calls.at(-1);
    if (!call) throw new Error('no statement was sent');
    return { sql: String(call[0]), params: (call[1] as unknown[]) ?? [] };
}

describe('rx#6061 — the header never announces fewer messages than the store holds', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockConnect.mockResolvedValue(new MockPoolClient());
        mockQuery.mockResolvedValue({ rows: [] });
    });

    test('the header upsert announces the greater of the skeleton count and the stored top', async () => {
        await createWriter().upsertConversationOnly(conversationRow());

        const { sql, params } = sentStatement();
        // The stored top: one conversation, one index lookup.
        expect(sql).toContain('MAX(seq)');
        expect(sql).toContain('GREATEST(');
        // The skeleton's count is the floor it can be.
        expect(params[8]).toBe(2_162);
    });

    test('the header upsert never counts the rows of `messages`', async () => {
        await createWriter().upsertConversationOnly(conversationRow());

        const { sql } = sentStatement();
        // A `count(*)` over the conversations timed out (400 of them, #6058).
        expect(sql).not.toMatch(/COUNT\s*\(/i);
    });

    test('the metadata the header carries keeps the count and drops the flag once raised', async () => {
        await createWriter().upsertConversationOnly(conversationRow());

        const { sql } = sentStatement();
        expect(sql).toContain("'{messageCount}'");
        expect(sql).toContain("'partialRead'");
    });

    test('raiseHeaderMessageCount raises the header to the stored top', async () => {
        mockQuery.mockResolvedValue({ rows: [{ msg_count: 46_099 }] });

        const raised = await createWriter().raiseHeaderMessageCount('claude-project--session');

        expect(raised).toBe(46_099);
        const { sql, params } = sentStatement();
        expect(sql).toContain('MAX(seq)');
        expect(sql).not.toMatch(/COUNT\s*\(/i);
        expect(params[0]).toBe('claude-project--session');
    });

    test('raiseHeaderMessageCount answers null when the header already announces enough', async () => {
        // The UPDATE fires only when the stored top is above the announced count.
        mockQuery.mockResolvedValue({ rows: [] });

        await expect(createWriter().raiseHeaderMessageCount('claude-project--session')).resolves.toBeNull();
    });

    test('raiseHeaderMessageCount never rejects when the store is away', async () => {
        mockQuery.mockRejectedValue(new Error('connection refused'));

        await expect(createWriter().raiseHeaderMessageCount('claude-project--session')).resolves.toBeNull();
    });
});
