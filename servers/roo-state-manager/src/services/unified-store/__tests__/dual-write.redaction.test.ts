/**
 * #5195 — a secret that shows in a tool output does not reach the unified store in clear.
 *
 * The skeleton of a Claude Code session copies `tool_result` text (#2946), and the
 * dual-write upserts it row by row (#2957). Before this fix nothing masked that path:
 * 48 rows in 44 conversations carried the store's own connection credentials.
 *
 * Fictitious values only. No pg connection: NullUnifiedStoreWriter (env-gate OFF), spied.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { ClaudeStorageDetector } from '../../../utils/claude-storage-detector.js';
import { dualWriteConversationToStore } from '../dual-write.js';
import { resetWriterInstance } from '../writer-factory.js';
import { NullUnifiedStoreWriter } from '../UnifiedStoreWriter.js';
import type { ConversationRow, MessageRow } from '../types.js';

const FAKE_USER = 'fixtureuser';
const FAKE_PASSWORD = 'Fixture-Pw-7c41d2';
const LEAK = `UNIFIED_STORE_PG_URL=postgres://${FAKE_USER}:${FAKE_PASSWORD}@db.example.invalid:5432/store`;

function clearUnifiedStoreEnv(): void {
  delete process.env.UNIFIED_STORE_DUAL_WRITE;
  delete process.env.UNIFIED_STORE_PG_URL;
  delete process.env.UNIFIED_STORE_POOL_MAX;
  delete process.env.UNIFIED_STORE_TIMEOUT_MS;
}

describe('#5195 — the store write boundary masks secrets', () => {
  let tmpDir: string;
  let projectDir: string;
  let msgSpy: ReturnType<typeof vi.spyOn>;
  let convSpy: ReturnType<typeof vi.spyOn>;
  let infoSpy: ReturnType<typeof vi.spyOn>;

  const SESSION = '51955195-aaaa-bbbb-cccc-dddddddddddd';

  beforeEach(async () => {
    resetWriterInstance();
    vi.unstubAllEnvs();
    clearUnifiedStoreEnv();
    infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    convSpy = vi.spyOn(NullUnifiedStoreWriter.prototype, 'upsertConversationOnly');
    msgSpy = vi.spyOn(NullUnifiedStoreWriter.prototype, 'upsertMessages');

    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-redaction-'));
    projectDir = path.join(tmpDir, 'd--dev-proj');
    await fs.mkdir(projectDir, { recursive: true });

    // The shape of the finding: a diagnostic prints a .env line inside a tool output,
    // and a command carries a credential in its parameters.
    const lines = [
      { type: 'user', message: { role: 'user', content: 'Diagnostique le store' }, timestamp: '2026-12-07T13:30:00.000Z', uuid: 'u0' },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_a', name: 'Bash', input: { command: `psql "postgres://${FAKE_USER}:${FAKE_PASSWORD}@db.example.invalid/store" -c 'select 1'` }, caller: { type: 'direct' } }] }, timestamp: '2026-12-07T13:30:01.000Z', uuid: 'a1' },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_a', content: `12:${LEAK}\n13:UNIFIED_STORE_DUAL_WRITE=1` }] }, timestamp: '2026-12-07T13:30:02.000Z', uuid: 'u1' },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Le store répond.' }] }, timestamp: '2026-12-07T13:30:03.000Z', uuid: 'a2' },
    ];
    await fs.writeFile(path.join(projectDir, `${SESSION}.jsonl`), lines.map(l => JSON.stringify(l)).join('\n'));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    infoSpy.mockRestore();
    convSpy.mockRestore();
    msgSpy.mockRestore();
    resetWriterInstance();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  test('a tool_result carrying KEY=scheme://user:password@host comes out of the skeleton masked', async () => {
    const taskId = `claude-d--dev-proj--${SESSION}`;
    const skeleton = await ClaudeStorageDetector.analyzeConversation(taskId, projectDir);
    expect(skeleton).not.toBeNull();
    // The skeleton itself still carries the leak: the boundary under test is the store write.
    expect(JSON.stringify(skeleton!.sequence)).toContain(FAKE_PASSWORD);

    await expect(dualWriteConversationToStore(taskId, skeleton!)).resolves.toEqual({ ok: true });
    expect(msgSpy).toHaveBeenCalledTimes(1);
    const rows = msgSpy.mock.calls[0][0] as MessageRow[];
    const stored = JSON.stringify(rows);

    expect(stored).not.toContain(FAKE_PASSWORD);
    expect(stored).not.toContain(`${FAKE_USER}:`);
    // The row is still there and still readable: only the credential is gone.
    const toolResultRow = rows.find(r => r.content.includes('[tool_result]'));
    expect(toolResultRow).toBeDefined();
    expect(toolResultRow!.content).toContain('<redacted>');
    expect(toolResultRow!.content).toContain('UNIFIED_STORE_DUAL_WRITE=1');
  });

  test('tool_calls parameters are masked, the tool name the reader filters on is kept', async () => {
    const taskId = `claude-d--dev-proj--${SESSION}`;
    const skeleton = await ClaudeStorageDetector.analyzeConversation(taskId, projectDir);
    await dualWriteConversationToStore(taskId, skeleton!);
    const rows = msgSpy.mock.calls[0][0] as MessageRow[];

    const withTools = rows.filter(r => r.tool_calls !== null);
    expect(withTools).toHaveLength(1);
    const call = withTools[0].tool_calls![0] as { name: string; parameters: { command: string } };
    expect(call.name).toBe('Bash');
    expect(call.parameters.command).not.toContain(FAKE_PASSWORD);
    expect(call.parameters.command).toContain('postgres://<redacted>@db.example.invalid');
  });

  test('a conversation title cut from a pasted command is masked', async () => {
    const taskId = 'claude-title-case';
    await dualWriteConversationToStore(taskId, {
      taskId,
      metadata: { title: `export ${LEAK}`, source: 'claude-code' },
      sequence: [],
    } as never);
    expect(convSpy).toHaveBeenCalledTimes(1);
    const row = convSpy.mock.calls[0][0] as ConversationRow;
    expect(row.title).not.toContain(FAKE_PASSWORD);
    expect(row.title).toContain('<redacted>');
    // web2 review (08/12): the same title also lives in metadata.
    expect(String(row.metadata!.title)).toContain('<redacted>');
    expect(JSON.stringify(row)).not.toContain(FAKE_PASSWORD);
  });

  test('a value held by the environment is masked in every leaf of one write; a Date stays a Date', async () => {
    const KNOWN = 'Known-Value-9f3e21aa';
    vi.stubEnv('FIXTURE_API_KEY', KNOWN);
    const createdAt = new Date('2026-12-08T16:00:00.000Z');
    const taskId = 'claude-known-value-case';
    await dualWriteConversationToStore(taskId, {
      taskId,
      metadata: { title: 'plain', source: 'claude-code', note: { nested: `key ${KNOWN}` }, createdAtDate: createdAt },
      sequence: [
        { role: 'assistant', content: `echo ${KNOWN}`, timestamp: '2026-12-08T16:00:00.000Z', isTruncated: false },
        { type: 'tool', name: 'Bash', parameters: { command: `curl -H ${KNOWN}` }, status: 'success', timestamp: '2026-12-08T16:00:01.000Z' },
      ],
    } as never);
    const row = convSpy.mock.calls[0][0] as ConversationRow;
    const rows = msgSpy.mock.calls[0][0] as MessageRow[];
    expect(JSON.stringify(row)).not.toContain(KNOWN);
    expect(JSON.stringify(rows)).not.toContain(KNOWN);
    expect(rows[0].content).toBe('echo <redacted:FIXTURE_API_KEY>');
    expect(JSON.stringify(rows[0].tool_calls)).toContain('<redacted:FIXTURE_API_KEY>');
    expect(row.metadata!.createdAtDate).toBe(createdAt);
  });

  test('text without a secret is stored unchanged', async () => {
    const taskId = 'claude-plain-case';
    await dualWriteConversationToStore(taskId, {
      taskId,
      metadata: { title: 'Lis https://github.com/jsboige/roo-extensions', source: 'claude-code' },
      sequence: [
        { role: 'user', content: 'SHA 4a99bc642aa889706fd5b3e83dc1017175e12359, voir https://example.invalid/a?b=1', timestamp: '2026-12-07T13:30:00.000Z', isTruncated: false },
      ],
    } as never);
    const row = convSpy.mock.calls[0][0] as ConversationRow;
    expect(row.title).toBe('Lis https://github.com/jsboige/roo-extensions');
    const rows = msgSpy.mock.calls[0][0] as MessageRow[];
    expect(rows[0].content).toBe('SHA 4a99bc642aa889706fd5b3e83dc1017175e12359, voir https://example.invalid/a?b=1');
  });
});
