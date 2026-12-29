/**
 * Each mailbox read logs its decomposition on one line: the pool connect,
 * the query, the whole read, the JS filter, the pool state at connect and
 * the longest event-loop stall over the read.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';
import type { IUnifiedStoreReader, MailboxQueryTiming, RooSyncMessageRow } from '../UnifiedStoreReader.js';

const { mockInfo, mockWarn } = vi.hoisted(() => ({ mockInfo: vi.fn(), mockWarn: vi.fn() }));

vi.mock('@vibesync/core/utils/logger', () => ({
    createLogger: () => ({ debug: vi.fn(), info: mockInfo, warn: mockWarn, error: vi.fn() }),
}));

vi.mock('../writer-factory.js', () => ({
    getUnifiedStoreWriter: () => ({}),
    resetWriterInstance: vi.fn(),
}));

import { readChannelInboxFromPg, readChannelInboxPageFromPg } from '../roosync-channel-read.js';

const WARM: MailboxQueryTiming = { connectMs: 12, queryMs: 3, reused: true, totalCount: 1, idleCount: 0, waitingCount: 0, failed: false };
const NEW: MailboxQueryTiming = { connectMs: 47, queryMs: 5, reused: false, totalCount: 2, idleCount: 1, waitingCount: 0, failed: false };

const ROW: RooSyncMessageRow = {
    id: 'msg-1',
    thread_id: null,
    from_machine: 'myia-po-2023',
    from_workspace: null,
    to_machine: 'myia-ai-01',
    to_workspace: null,
    subject: 'subject',
    body: 'hello',
    priority: 'MEDIUM',
    status: 'unread',
    tags: [],
    attachment_refs: [],
    created_at: '2026-12-15T10:00:00.000Z',
    reply_to: null,
    read_by: [],
    read_by_workspace: [],
    options: null,
    destroyed_at: null,
    destroyed_reason: null,
    reminder_sent_at: null,
};

const mockGetRooSyncMailbox = vi.fn();
const mockGetRooSyncMailboxPage = vi.fn();
const mockTakeTiming = vi.fn();

function reader(timed: boolean): IUnifiedStoreReader {
    const double: Record<string, unknown> = {
        isNull: () => false,
        getRooSyncMailbox: mockGetRooSyncMailbox,
        getRooSyncMailboxPage: mockGetRooSyncMailboxPage,
    };
    if (timed) double.takeLastMailboxQueryTiming = mockTakeTiming;
    return double as unknown as IUnifiedStoreReader;
}

beforeEach(() => {
    vi.clearAllMocks();
    mockGetRooSyncMailbox.mockResolvedValue([ROW]);
    mockGetRooSyncMailboxPage.mockResolvedValue([ROW]);
});

describe('mailbox read detail line', () => {
    test('a list read logs both halves, the pool state and the stall', async () => {
        mockTakeTiming.mockReturnValue(WARM);

        const items = await readChannelInboxFromPg(reader(true), 'myia-ai-01', 'unread', 'roo-extensions');

        expect(items).toHaveLength(1);
        expect(mockTakeTiming).toHaveBeenCalledTimes(1);
        expect(mockInfo).toHaveBeenCalledTimes(1);
        expect(mockInfo.mock.calls[0][0]).toMatch(
            /^\[channel-pg\] inbox list read detail: connect=12ms query=3ms conn=warm pool\(total=1 idle=0 waiting=0\) read=\d+ms filter=\d+ms rows=1 loopLagMax=\d+ms$/,
        );
    });

    test('a page read logs the same decomposition, tagged page', async () => {
        mockTakeTiming.mockReturnValue(NEW);

        await readChannelInboxPageFromPg(reader(true), 'myia-ai-01', 'unread', 'roo-extensions', { limit: 20, offset: 0 });

        expect(mockInfo.mock.calls[0][0]).toMatch(
            /^\[channel-pg\] inbox page read detail: connect=47ms query=5ms conn=new pool\(total=2 idle=1 waiting=0\) read=\d+ms filter=\d+ms rows=1 loopLagMax=\d+ms$/,
        );
    });

    test('a reader without the timing answers question marks', async () => {
        await readChannelInboxFromPg(reader(false), 'myia-ai-01', 'unread', 'roo-extensions');

        expect(mockInfo.mock.calls[0][0]).toMatch(
            /^\[channel-pg\] inbox list read detail: connect=\?ms query=\?ms conn=\? read=\d+ms filter=\d+ms rows=1 loopLagMax=\d+ms$/,
        );
    });

    test('a failed read logs its timings with the failure instead', async () => {
        mockGetRooSyncMailbox.mockRejectedValue(new Error('down'));
        mockTakeTiming.mockReturnValue({ ...WARM, failed: true });

        await expect(readChannelInboxFromPg(reader(true), 'myia-ai-01', 'unread', 'roo-extensions')).resolves.toBeNull();

        expect(mockInfo).not.toHaveBeenCalled();
        expect(mockWarn).toHaveBeenCalledWith(
            '[channel-pg] mailbox read failed — caller should fall back to GDrive',
            expect.objectContaining({
                error: expect.stringContaining('down'),
                readMs: expect.any(Number),
                timing: expect.objectContaining({ failed: true }),
                loopLagMax: expect.stringMatching(/^\d+ms$/),
            }),
        );
    });
});
