/**
 * rx#6061 — the scan of the local transcripts announces a count it guessed.
 *
 * Measured on myia-ai-01, 01/01/2027, on the served tool: a live session of
 * 11 570 messages (the store's rows) was announced with 80 128 — the scan reads
 * the first and the last 48 KB of a file, divides the file's size by the mean
 * line length of that sample, and counts LINES. It also announced 2 user
 * messages: the previews put in `sequence`, counted as if they were the session.
 * The store's row held the right number and was dropped, the local row winning.
 *
 * The fixtures are real JSONL files read by the real scan; only the two PG
 * seams are doubled, as in list-conversations.tool.test.ts.
 */

import { describe, test, expect, beforeEach, beforeAll, afterAll, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

const { mockDetectClaudeLocations, mockPgReader, mockLoadPgTier } = vi.hoisted(() => ({
  mockDetectClaudeLocations: vi.fn().mockResolvedValue([]),
  mockPgReader: vi.fn((): unknown => null),
  mockLoadPgTier: vi.fn(),
}));

vi.mock('../../task/disk-scanner.js', () => ({
  scanDiskForNewTasks: vi.fn(async () => []),
  evictGoneLocalTasks: vi.fn(async () => ({ evicted: [], skippedRemote: 0, failOpenRoo: true, failOpenClaude: true })),
}));

vi.mock('../../../utils/claude-storage-detector.js', () => ({
  ClaudeStorageDetector: {
    detectStorageLocations: (...args: unknown[]) => mockDetectClaudeLocations(...args),
    analyzeConversation: vi.fn(),
  },
}));

vi.mock('../../../services/unified-store/conversation-list-store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../services/unified-store/conversation-list-store.js')>()),
  getConversationListPgReader: mockPgReader,
  loadPgConversationTier: mockLoadPgTier,
}));

import { listConversationsTool } from '../list-conversations.tool.js';
import { RooStorageDetector } from '../../../utils/roo-storage-detector.js';

const TS = '2027-01-01T11:00:00.000Z';
const LONG_ID = 'claude-scan-count--long';
const SHORT_ID = 'claude-scan-count--short';

const line = (type: 'user' | 'assistant', content: string) =>
  JSON.stringify({ type, timestamp: TS, cwd: 'D:/virtual/scan-count', message: { role: type, content } });
// What a transcript holds besides messages — counted as messages by the guess.
const bookkeeping = () => JSON.stringify({ type: 'attachment', timestamp: TS, pad: 'x'.repeat(200) });

/** 1 200 messages and 2 400 bookkeeping lines: several times the 48 KB sample. */
const LONG_MESSAGES = 1_200;
function longSession(): string {
  const lines: string[] = [];
  for (let i = 0; i < LONG_MESSAGES / 2; i++) {
    lines.push(line('user', `question ${i}`), bookkeeping(), bookkeeping());
    lines.push(line('assistant', `answer ${i}`), bookkeeping(), bookkeeping());
  }
  return lines.join('\n') + '\n';
}

function shortSession(): string {
  return [
    line('user', 'one'), line('assistant', 'two'),
    line('user', 'three'), line('assistant', 'four'),
    line('user', 'five'), line('assistant', 'six'),
  ].join('\n') + '\n';
}

async function list(): Promise<Map<string, any>> {
  const result = await listConversationsTool.handler({ source: 'claude' } as any, new Map());
  const response = JSON.parse((result.content[0] as any).text);
  return new Map((response.conversations ?? response).map((c: any) => [c.taskId, c]));
}

function storeAnnounces(counts: Array<{ taskId: string; msgCount: number }>): void {
  mockPgReader.mockReturnValue({ isNull: () => false });
  mockLoadPgTier.mockResolvedValue({
    status: 'ready', rows_read: counts.length, truncated: false, skeletons: [], epoch1970_filtered: 0,
    ...(counts.length > 0 ? { headerCounts: counts } : {}),
  });
}

describe('rx#6061 — the count of a scanned local session', () => {
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'list-scan-count-'));
    await writeFile(path.join(tmpDir, 'long.jsonl'), longSession(), 'utf8');
    await writeFile(path.join(tmpDir, 'short.jsonl'), shortSession(), 'utf8');
  });

  afterAll(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    mockDetectClaudeLocations.mockResolvedValue([{ projectPath: tmpDir, projectName: 'scan-count' }]);
    vi.spyOn(RooStorageDetector, 'detectStorageLocations').mockResolvedValue([]);
    mockPgReader.mockReturnValue(null);
    mockLoadPgTier.mockReset();
  });

  test('without the store the guess is served, and says it is one', async () => {
    const meta = (await list()).get(LONG_ID).metadata;

    // The guess counts lines: this is why it needs a better source.
    expect(meta.messageCount).toBeGreaterThan(LONG_MESSAGES * 1.5);
    expect(meta.messageCountEstimated).toBe(true);
  });

  test("the store's count replaces a guess that is too HIGH", async () => {
    storeAnnounces([{ taskId: LONG_ID, msgCount: LONG_MESSAGES }]);

    const meta = (await list()).get(LONG_ID).metadata;

    expect(meta.messageCount).toBe(LONG_MESSAGES);
    expect(meta.messageCountEstimated).toBeUndefined();
  });

  test("the store's count replaces a guess that is too LOW", async () => {
    storeAnnounces([{ taskId: LONG_ID, msgCount: 900_000 }]);

    expect((await list()).get(LONG_ID).metadata.messageCount).toBe(900_000);
  });

  test('a store row without messages does not turn the guess into zero', async () => {
    storeAnnounces([{ taskId: LONG_ID, msgCount: 0 }]);

    const meta = (await list()).get(LONG_ID).metadata;

    expect(meta.messageCount).toBeGreaterThan(0);
    expect(meta.messageCountEstimated).toBe(true);
  });

  test('a file read whole keeps its own count, whatever the store announces', async () => {
    storeAnnounces([{ taskId: SHORT_ID, msgCount: 4 }]);

    const meta = (await list()).get(SHORT_ID).metadata;

    expect(meta.messageCount).toBe(6);
    expect(meta.messageCountEstimated).toBeUndefined();
  });

  test('per-role counts: exact on a file read whole, absent on a sampled one', async () => {
    const byTask = await list();

    // Was 2 and 1: the previews of `sequence`, not the session.
    expect(byTask.get(SHORT_ID).metadata.userMessageCount).toBe(3);
    expect(byTask.get(SHORT_ID).metadata.assistantMessageCount).toBe(3);
    expect(byTask.get(LONG_ID).metadata.userMessageCount).toBeUndefined();
    expect(byTask.get(LONG_ID).metadata.assistantMessageCount).toBeUndefined();
    // The previews themselves are still served.
    expect(byTask.get(LONG_ID).firstUserMessage).toBe('question 0');
    expect(byTask.get(LONG_ID).lastMessage).toBe(`answer ${LONG_MESSAGES / 2 - 1}`);
  });

  test('the cached scan is not rewritten by the store answer of one call', async () => {
    storeAnnounces([{ taskId: LONG_ID, msgCount: LONG_MESSAGES }]);
    await list();
    mockPgReader.mockReturnValue(null);

    expect((await list()).get(LONG_ID).metadata.messageCountEstimated).toBe(true);
  });
});
