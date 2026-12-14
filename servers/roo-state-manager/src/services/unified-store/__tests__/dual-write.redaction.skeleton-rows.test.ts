/**
 * #5195 acceptance — a `tool_result` containing `KEY=scheme://user:password@host`
 * comes out masked from the skeleton on its way to the store.
 *
 * Boundary under test (VERIFIED in code):
 * - The skeleton builder copies `tool_result` text verbatim: `extractContent`,
 *   src/utils/claude-storage-detector.ts:578-620, and that module imports no
 *   masker — the skeleton object itself still carries the credential.
 * - The masking lives one hop later, in the store row mapper:
 *   `mapSequenceToMessageRows` runs each string leaf of `content` and
 *   `tool_calls` through `createPublicationMasker()`
 *   (src/services/unified-store/dual-write.ts:122-124).
 *   `mapConversationSliceToRows` is the exported entry of that mapper
 *   (:135-141), and the heal path writes its rows through `upsertMessages`
 *   (heal-frozen-ends.ts:401).
 *
 * The fixture is a real Claude JSONL session, so the test goes through the
 * `tool_result` extraction (#2946), not just the regex helper. The primary
 * dual-write path already has its redaction test (dual-write.redaction.test.ts).
 *
 * Fictitious values only.
 */

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { ClaudeStorageDetector } from '../../../utils/claude-storage-detector.js';
import { mapConversationSliceToRows } from '../dual-write.js';
import type { MessageSkeleton } from '../../../types/conversation.js';

const SESSION = '51955195-aaaa-bbbb-cccc-dddddddddddd';
const USER = 'alice';
const PASSWORD = 's3cr3t';
const OTHER_USER = 'bob';
const OTHER_PASSWORD = 'hunter2';
const KEYED = `DATABASE_URL=postgres://${USER}:${PASSWORD}@db.example.invalid:5432/app`;
const BARE = `https://${OTHER_USER}:${OTHER_PASSWORD}@example.org/x`;

describe('#5195 — a credential in a tool_result is masked in the rows built from the skeleton', () => {
  let tmpDir: string;
  let projectDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'skel-rows-redaction-'));
    projectDir = path.join(tmpDir, 'd--dev-proj');
    await fs.mkdir(projectDir, { recursive: true });

    // A diagnostic prints a .env line and a URL in the same tool output.
    const lines = [
      { type: 'user', message: { role: 'user', content: 'Diagnostique le store' }, timestamp: '2026-12-14T09:00:00.000Z', uuid: 'u0' },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: `1:${KEYED}\n2:repli ${BARE}` }] }, timestamp: '2026-12-14T09:00:01.000Z', uuid: 'u1' },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Lecture faite.' }] }, timestamp: '2026-12-14T09:00:02.000Z', uuid: 'a1' },
    ];
    await fs.writeFile(path.join(projectDir, `${SESSION}.jsonl`), lines.map(l => JSON.stringify(l)).join('\n'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  test('the [tool_result] text is masked when the skeleton sequence becomes store rows', async () => {
    const taskId = `claude-d--dev-proj--${SESSION}`;
    const skeleton = await ClaudeStorageDetector.analyzeConversation(taskId, projectDir);
    expect(skeleton).not.toBeNull();

    const toolResult = skeleton!.sequence.find(
      (item): item is MessageSkeleton => 'role' in item && item.content.includes('[tool_result]')
    );
    expect(toolResult).toBeDefined();
    // Control and justification of the boundary: the skeleton builder keeps the
    // credential in clear; only the row mapper masks it.
    expect(toolResult!.content).toContain(`${USER}:${PASSWORD}@`);
    expect(toolResult!.content).toContain(`${OTHER_USER}:${OTHER_PASSWORD}@`);

    const rows = mapConversationSliceToRows(taskId, skeleton!.sequence, 0);
    const stored = JSON.stringify(rows);
    expect(stored).not.toContain(PASSWORD);
    expect(stored).not.toContain(OTHER_PASSWORD);
    expect(stored).not.toContain(`${USER}:${PASSWORD}@`);
    expect(stored).not.toContain(`${OTHER_USER}:${OTHER_PASSWORD}@`);

    // The row survives and stays readable: the key name and the host are kept,
    // the credential is not (measured masker output).
    const row = rows.find(r => r.content?.includes('[tool_result]'));
    expect(row).toBeDefined();
    expect(row!.content).toContain('DATABASE_URL=');
    expect(row!.content).toContain('db.example.invalid:5432/app');
    expect(row!.content).toContain('https://<redacted>@example.org/x');
    expect(row!.content).toContain('<redacted>');
  });
});