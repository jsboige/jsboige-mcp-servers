/**
 * Tests for extractChunksFromClaudeSession — Claude Code JSONL format.
 *
 * Covers:
 * - tool_use block extraction → tool_interaction chunks (#2336 Step A)
 * - Mixed content (text + tool_use) → both message_exchange + tool_interaction
 * - tool_result (user) entries → tool_interaction chunks (#5853 volet B)
 * - Non-indexable entry types (system, queue-operation) filtered out
 * - Metadata propagation (workspace, title, source, model)
 *
 * @module tests/unit/services/task-indexer/ChunkExtractor.claude-session
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { extractChunksFromClaudeSession, splitChunk } from '../../../../src/services/task-indexer/ChunkExtractor.js';
import { promises as fs, createReadStream as realCreateReadStream } from 'fs';
import { Readable } from 'stream';

// Mock fs — extractChunksFromClaudeSession reads JSONL files via promises + createReadStream.
// createReadStream returns a real Readable that emits the JSONL content from a queue.
vi.mock('fs', () => {
    const { Readable } = require('stream');
    const _jsonlQueue: string[] = [];
    return {
        promises: {
            readFile: vi.fn(),
            stat: vi.fn(),
            readdir: vi.fn(),
        },
        createReadStream: (_path: string, _encoding: string) => {
            const content = _jsonlQueue.shift();
            if (content !== undefined) {
                return Readable.from([content]);
            }
            return Readable.from(['']);
        },
        __setJsonl: (jsonl: string) => { _jsonlQueue.push(jsonl); },
    };
});

// Mock os (hostname used in getHostIdentifier)
vi.mock('os', () => ({
    hostname: vi.fn().mockReturnValue('test-host'),
    platform: vi.fn().mockReturnValue('test-platform'),
    arch: vi.fn().mockReturnValue('test-arch'),
}));

// Mock uuid
vi.mock('uuid', () => ({
    v4: vi.fn().mockReturnValue('uuid-v4'),
    v5: vi.fn().mockReturnValue('uuid-v5'),
}));

const mockReadFile = vi.mocked(fs.readFile);
const mockStat = vi.mocked(fs.stat);
const mockReaddir = vi.mocked(fs.readdir);

// Access the fs mock's __setJsonl function for createReadStream side-channel
import * as fsMock from 'fs';
const fsMockAny = fsMock as any;

/**
 * Build a Claude Code JSONL string from an array of entries.
 * Each entry becomes one line.
 */
function buildJsonl(entries: Record<string, any>[]): string {
    return entries.map(e => JSON.stringify(e)).join('\n');
}

/**
 * Set the JSONL content for both readFile mock and createReadStream mock.
 * createReadStream uses __setJsonl to return a Readable with the content.
 */
function setJsonlContent(jsonl: string): void {
    mockReadFile.mockResolvedValue(jsonl);
    fsMockAny.__setJsonl(jsonl);
}

/**
 * Helper: create a Claude Code JSONL entry.
 */
function entry(
    type: string,
    role: string,
    content: any,
    extra: Record<string, any> = {}
): Record<string, any> {
    return {
        type,
        timestamp: '2024-06-15T10:00:00.000Z',
        ...extra,
        message: {
            role,
            content,
            ...(extra.message || {}),
        },
    };
}

function textEntry(role: 'user' | 'assistant', text: string, extra: Record<string, any> = {}): Record<string, any> {
    return entry(role === 'user' ? 'user' : 'assistant', role, text, extra);
}

function toolUseEntry(toolName: string, input: Record<string, any>, extra: Record<string, any> = {}): Record<string, any> {
    return entry('assistant', 'assistant', [
        { type: 'tool_use', id: `call_${toolName}_001`, name: toolName, input }
    ], extra);
}

function toolResultEntry(toolUseId: string, content: string, isError = false): Record<string, any> {
    return entry('user', 'user', [
        { type: 'tool_result', tool_use_id: toolUseId, content, is_error: isError }
    ]);
}

describe('extractChunksFromClaudeSession', () => {
    const taskId = 'claude-test-session';
    const jsonlPath = '/projects/test/session.jsonl';
    const metadata = { workspace: '/test/workspace', title: 'Test Session' };

    beforeEach(() => {
        vi.clearAllMocks();
        // Default: stat says it's a file (not directory)
        mockStat.mockResolvedValue({ isDirectory: () => false } as any);
    });

    // ============================================================
    // Basic extraction
    // ============================================================

    it('extracts text message_exchange chunk from assistant entry', async () => {
        const jsonl = buildJsonl([
            textEntry('assistant', 'Hello, I can help with that.'),
        ]);
        setJsonlContent(jsonl);

        const chunks = await extractChunksFromClaudeSession(taskId, jsonlPath, metadata);

        expect(chunks).toHaveLength(1);
        expect(chunks[0].chunk_type).toBe('message_exchange');
        expect(chunks[0].content).toBe('Hello, I can help with that.');
        expect(chunks[0].role).toBe('assistant');
        expect(chunks[0].source).toBe('claude-code');
    });

    it('extracts text message_exchange chunk from user entry', async () => {
        const jsonl = buildJsonl([
            textEntry('user', 'Please run the tests.'),
        ]);
        setJsonlContent(jsonl);

        const chunks = await extractChunksFromClaudeSession(taskId, jsonlPath, metadata);

        expect(chunks).toHaveLength(1);
        expect(chunks[0].chunk_type).toBe('message_exchange');
        expect(chunks[0].content).toBe('Please run the tests.');
        expect(chunks[0].role).toBe('user');
    });

    it('filters out non-user/assistant entry types', async () => {
        const jsonl = buildJsonl([
            { type: 'queue-operation', timestamp: '2024-06-15T10:00:00Z' },
            { type: 'attachment', timestamp: '2024-06-15T10:00:01Z' },
            { type: 'system', message: { role: 'system', content: 'System prompt' } },
            textEntry('user', 'Only this should appear'),
        ]);
        setJsonlContent(jsonl);

        const chunks = await extractChunksFromClaudeSession(taskId, jsonlPath, metadata);

        expect(chunks).toHaveLength(1);
        expect(chunks[0].content).toBe('Only this should appear');
    });

    // ============================================================
    // #2336 Step A: tool_use → tool_interaction chunks
    // ============================================================

    it('extracts tool_interaction from tool_use blocks (#2336 Step A)', async () => {
        const jsonl = buildJsonl([
            toolUseEntry('Bash', { command: 'npm test' }),
        ]);
        setJsonlContent(jsonl);

        const chunks = await extractChunksFromClaudeSession(taskId, jsonlPath, metadata);

        // Code emits empty message_exchange + tool_interaction when no text
        const toolChunks = chunks.filter(c => c.chunk_type === 'tool_interaction');
        expect(toolChunks).toHaveLength(1);
        const toolChunk = toolChunks[0];
        expect(toolChunk.tool_details).toBeDefined();
        expect(toolChunk.tool_details!.tool_name).toBe('Bash');
        expect(toolChunk.tool_details!.parameters).toEqual({ command: 'npm test' });
        expect(toolChunk.tool_name).toBe('Bash');
        expect(toolChunk.indexed).toBe(true);
        expect(toolChunk.source).toBe('claude-code');
    });

    it('extracts multiple tool_use blocks from a single message', async () => {
        const jsonl = buildJsonl([
            entry('assistant', 'assistant', [
                { type: 'text', text: 'Running checks' },
                { type: 'tool_use', id: 'call_read_001', name: 'Read', input: { file_path: '/src/a.ts' } },
                { type: 'tool_use', id: 'call_bash_001', name: 'Bash', input: { command: 'npm test' } },
            ]),
        ]);
        setJsonlContent(jsonl);

        const chunks = await extractChunksFromClaudeSession(taskId, jsonlPath, metadata);

        // 1 message_exchange (text) + 2 tool_interaction
        expect(chunks).toHaveLength(3);

        const msgChunks = chunks.filter(c => c.chunk_type === 'message_exchange');
        const toolChunks = chunks.filter(c => c.chunk_type === 'tool_interaction');

        expect(msgChunks).toHaveLength(1);
        expect(msgChunks[0].content).toBe('Running checks');

        expect(toolChunks).toHaveLength(2);
        expect(toolChunks[0].tool_details!.tool_name).toBe('Read');
        expect(toolChunks[0].tool_details!.parameters).toEqual({ file_path: '/src/a.ts' });
        expect(toolChunks[1].tool_details!.tool_name).toBe('Bash');
        expect(toolChunks[1].tool_details!.parameters).toEqual({ command: 'npm test' });
    });

    it('handles tool_use with string input (JSON parse)', async () => {
        const jsonl = buildJsonl([
            entry('assistant', 'assistant', [
                { type: 'tool_use', id: 'call_1', name: 'Edit', input: '{"file_path":"/a.ts","old":"x","new":"y"}' },
            ]),
        ]);
        setJsonlContent(jsonl);

        const chunks = await extractChunksFromClaudeSession(taskId, jsonlPath, metadata);

        const toolChunks = chunks.filter(c => c.chunk_type === 'tool_interaction');
        expect(toolChunks).toHaveLength(1);
        expect(toolChunks[0].tool_details!.tool_name).toBe('Edit');
        // String input should be parsed via JSON.parse
        expect(toolChunks[0].tool_details!.parameters).toEqual({ file_path: '/a.ts', old: 'x', new: 'y' });
    });

    it('handles tool_use with unparseable string input gracefully', async () => {
        const jsonl = buildJsonl([
            entry('assistant', 'assistant', [
                { type: 'tool_use', id: 'call_1', name: 'Bash', input: 'not-valid-json{' },
            ]),
        ]);
        setJsonlContent(jsonl);

        const chunks = await extractChunksFromClaudeSession(taskId, jsonlPath, metadata);

        const toolChunks = chunks.filter(c => c.chunk_type === 'tool_interaction');
        expect(toolChunks).toHaveLength(1);
        expect(toolChunks[0].tool_details!.tool_name).toBe('Bash');
        // Unparseable → raw fallback
        expect(toolChunks[0].tool_details!.parameters).toEqual({ raw: 'not-valid-json{' });
    });

    it('preserves tool_name in Qdrant filterable field', async () => {
        const jsonl = buildJsonl([
            toolUseEntry('roosync_dashboard', { action: 'read', type: 'workspace' }),
        ]);
        setJsonlContent(jsonl);

        const chunks = await extractChunksFromClaudeSession(taskId, jsonlPath, metadata);

        const toolChunks = chunks.filter(c => c.chunk_type === 'tool_interaction');
        const toolChunk = toolChunks[0];
        expect(toolChunk.tool_name).toBe('roosync_dashboard');
        expect(toolChunk.tool_details!.parameters).toEqual({ action: 'read', type: 'workspace' });
    });

    // ============================================================
    // tool_result entries (user role)
    // ============================================================

    it('creates a tool_interaction from a tool_result entry (#5853 volet B)', async () => {
        // tool_result blocks are in user messages; the output is folded into the chunk
        // content (#2949) and the chunk carries the type of a tool output (#5853 B) —
        // the search drops those BEFORE reading them.
        const jsonl = buildJsonl([
            entry('user', 'user', [
                { type: 'tool_result', tool_use_id: 'call_001', content: 'Tests passed. 10/10 tests OK.' },
            ]),
        ]);
        setJsonlContent(jsonl);

        const chunks = await extractChunksFromClaudeSession(taskId, jsonlPath, metadata);

        expect(chunks.length).toBe(1);
        expect(chunks[0].chunk_type).toBe('tool_interaction');
        expect(chunks[0].content.startsWith('[tool_result] Result:')).toBe(true);
        expect(chunks[0].content).toContain('10/10 tests OK.');
    });

    // ============================================================
    // Mixed conversation flow
    // ============================================================

    it('handles full conversation flow: user → assistant (text + tool_use) → tool_result', async () => {
        const jsonl = buildJsonl([
            textEntry('user', 'Run the tests and fix any failures.'),
            entry('assistant', 'assistant', [
                { type: 'text', text: 'I will run the tests now.' },
                { type: 'tool_use', id: 'call_bash_001', name: 'Bash', input: { command: 'npx vitest run' } },
            ]),
            toolResultEntry('call_bash_001', 'Tests: 10 passed, 0 failed'),
        ]);
        setJsonlContent(jsonl);

        const chunks = await extractChunksFromClaudeSession(taskId, jsonlPath, metadata);

        const msgChunks = chunks.filter(c => c.chunk_type === 'message_exchange');
        const toolChunks = chunks.filter(c => c.chunk_type === 'tool_interaction');

        // user text msg + assistant text msg (message_exchange)
        expect(msgChunks.length).toBeGreaterThanOrEqual(2);
        // the tool CALL and the tool RESULT both carry the tool_interaction type
        // (#5853 volet B): the search excludes them BEFORE reading them.
        expect(toolChunks).toHaveLength(2);
        const call = toolChunks.find(c => c.tool_details !== null && c.tool_details !== undefined);
        expect(call).toBeDefined();
        expect(call!.tool_details!.tool_name).toBe('Bash');
        const result = toolChunks.find(c => c.tool_details === null || c.tool_details === undefined);
        expect(result).toBeDefined();
        expect(result!.content.startsWith('[tool_result] Result:')).toBe(true);
    });

    // ============================================================
    // Metadata propagation
    // ============================================================

    it('propagates workspace and title metadata to chunks', async () => {
        const jsonl = buildJsonl([
            textEntry('assistant', 'Hello'),
        ]);
        setJsonlContent(jsonl);

        const chunks = await extractChunksFromClaudeSession(taskId, jsonlPath, {
            workspace: '/dev/roo-extensions',
            title: 'My Session',
        });

        expect(chunks[0].workspace).toBe('/dev/roo-extensions');
        expect(chunks[0].workspace_name).toBe('roo-extensions');
        expect(chunks[0].task_title).toBe('My Session');
    });

    it('sets source to claude-code on all chunks', async () => {
        const jsonl = buildJsonl([
            textEntry('user', 'Query'),
            toolUseEntry('Read', { file_path: '/a.ts' }),
        ]);
        setJsonlContent(jsonl);

        const chunks = await extractChunksFromClaudeSession(taskId, jsonlPath, metadata);

        for (const chunk of chunks) {
            expect(chunk.source).toBe('claude-code');
        }
    });

    it('extracts model from entry-level field', async () => {
        const jsonl = buildJsonl([
            textEntry('assistant', 'Response', { model: 'claude-sonnet-4-20250514' }),
        ]);
        setJsonlContent(jsonl);

        const chunks = await extractChunksFromClaudeSession(taskId, jsonlPath, metadata);

        expect(chunks[0].model).toBe('claude-sonnet-4-20250514');
    });

    // ============================================================
    // Directory mode (multiple JSONL files)
    // ============================================================

    it('scans directory for JSONL files', async () => {
        mockStat.mockResolvedValue({ isDirectory: () => true } as any);
        mockReaddir.mockResolvedValue(['session1.jsonl', 'session2.jsonl', 'notes.txt'] as any);
        // Queue both JSONL contents for the streaming reader (createReadStream is called per-file)
        setJsonlContent(buildJsonl([textEntry('user', 'From session 1')]));
        setJsonlContent(buildJsonl([textEntry('user', 'From session 2')]));
        mockReadFile
            .mockResolvedValueOnce(buildJsonl([textEntry('user', 'From session 1')]))
            .mockResolvedValueOnce(buildJsonl([textEntry('user', 'From session 2')]));

        const chunks = await extractChunksFromClaudeSession(taskId, '/projects/test/', metadata);

        // 2 JSONL files → 2 messages
        expect(chunks).toHaveLength(2);
        expect(chunks.map(c => c.content)).toContain('From session 1');
        expect(chunks.map(c => c.content)).toContain('From session 2');
    });

    it('returns empty for directory with no JSONL files', async () => {
        mockStat.mockResolvedValue({ isDirectory: () => true } as any);
        mockReaddir.mockResolvedValue(['notes.txt', 'readme.md'] as any);

        const chunks = await extractChunksFromClaudeSession(taskId, '/projects/test/', metadata);

        expect(chunks).toHaveLength(0);
    });

    // ============================================================
    // Edge cases
    // ============================================================

    it('skips empty/whitespace lines in JSONL', async () => {
        const jsonl = [
            '',
            '  ',
            JSON.stringify(textEntry('user', 'Hello')),
            '',
        ].join('\n');
        setJsonlContent(jsonl);

        const chunks = await extractChunksFromClaudeSession(taskId, jsonlPath, metadata);

        expect(chunks).toHaveLength(1);
        expect(chunks[0].content).toBe('Hello');
    });

    it('skips unparseable JSON lines gracefully', async () => {
        const jsonl = [
            'not-json',
            JSON.stringify(textEntry('user', 'Valid')),
            '{broken json',
        ].join('\n');
        setJsonlContent(jsonl);

        const chunks = await extractChunksFromClaudeSession(taskId, jsonlPath, metadata);

        expect(chunks).toHaveLength(1);
        expect(chunks[0].content).toBe('Valid');
    });

    it('handles message with null/undefined content', async () => {
        const jsonl = buildJsonl([
            { type: 'assistant', timestamp: '2024-06-15T10:00:00Z', message: { role: 'assistant' } },
            textEntry('user', 'After null'),
        ]);
        setJsonlContent(jsonl);

        const chunks = await extractChunksFromClaudeSession(taskId, jsonlPath, metadata);

        // First entry has no content → skipped. Only the second survives.
        expect(chunks).toHaveLength(1);
        expect(chunks[0].content).toBe('After null');
    });

    it('sorts chunks by sequence_order', async () => {
        const jsonl = buildJsonl([
            toolUseEntry('Bash', { command: 'test' }),
            textEntry('assistant', 'Done'),
        ]);
        setJsonlContent(jsonl);

        const chunks = await extractChunksFromClaudeSession(taskId, jsonlPath, metadata);

        // Should be sorted by sequence_order ascending
        for (let i = 1; i < chunks.length; i++) {
            expect(chunks[i].sequence_order).toBeGreaterThan(chunks[i - 1].sequence_order);
        }
    });

    it('handles tool_use block with missing name (defaults to unknown)', async () => {
        const jsonl = buildJsonl([
            entry('assistant', 'assistant', [
                { type: 'tool_use', id: 'call_1', input: {} }, // no name field
            ]),
        ]);
        setJsonlContent(jsonl);

        const chunks = await extractChunksFromClaudeSession(taskId, jsonlPath, metadata);

        const toolChunks = chunks.filter(c => c.chunk_type === 'tool_interaction');
        expect(toolChunks).toHaveLength(1);
        expect(toolChunks[0].tool_details!.tool_name).toBe('unknown');
    });

    it('handles tool_use block with missing input (defaults to empty)', async () => {
        const jsonl = buildJsonl([
            entry('assistant', 'assistant', [
                { type: 'tool_use', id: 'call_1', name: 'Glob' }, // no input field
            ]),
        ]);
        setJsonlContent(jsonl);

        const chunks = await extractChunksFromClaudeSession(taskId, jsonlPath, metadata);

        const toolChunks = chunks.filter(c => c.chunk_type === 'tool_interaction');
        expect(toolChunks).toHaveLength(1);
        expect(toolChunks[0].tool_details!.tool_name).toBe('Glob');
        expect(toolChunks[0].tool_details!.parameters).toEqual({});
    });

    // ============================================================
    // #5367 — the user turns the harness wrote
    // ============================================================

    /** The invocation record Claude Code writes before a command body: no `isMeta` flag. */
    function commandInvocationEntry(command: string): Record<string, any> {
        return entry('user', 'user',
            `<command-message>${command.slice(1)}</command-message>\n<command-name>${command}</command-name>\n<command-args></command-args>`);
    }

    function harnessTextEntry(text: string): Record<string, any> {
        return entry('user', 'user', [{ type: 'text', text }], { isMeta: true });
    }

    it('#5367 stamps a command expansion and its invocation record as command_expansion', async () => {
        const jsonl = buildJsonl([
            textEntry('user', 'Peux-tu coordonner la flotte ce matin ?'),
            commandInvocationEntry('/coordinate'),
            harnessTextEntry('# Coordination Multi-Agent RooSync\nLis les tableaux de bord.'),
        ]);
        setJsonlContent(jsonl);

        const chunks = await extractChunksFromClaudeSession(taskId, jsonlPath, metadata);

        expect(chunks.map(c => [c.role, c.harness_turn_kind])).toEqual([
            ['user', undefined],
            ['user', 'command_expansion'],
            ['user', 'command_expansion'],
        ]);
    });

    it('#5367 stamps a harness-written user turn that is not a command as meta_turn', async () => {
        const jsonl = buildJsonl([
            textEntry('assistant', 'Je relève les files.'),
            harnessTextEntry('<system-reminder>\nUne nouvelle issue est ouverte.\n</system-reminder>'),
        ]);
        setJsonlContent(jsonl);

        const chunks = await extractChunksFromClaudeSession(taskId, jsonlPath, metadata);

        expect(chunks.map(c => [c.role, c.harness_turn_kind])).toEqual([
            ['assistant', undefined],
            ['user', 'meta_turn'],
        ]);
    });

    it('#5367 does not read a message that merely quotes the <command-name> tag as an invocation record', async () => {
        // Measured 13/12: the launcher prompt of the session that wrote this fix
        // quotes the tag in the issue text — 5 505 chars, `isMeta: false`.
        const jsonl = buildJsonl([
            textEntry('user', 'Issue #5367 : le corps de <command-name>/coordinate</command-name> est classé comme de la prose.'),
            harnessTextEntry('Une autre session t\'écrit : la lane est libre.'),
        ]);
        setJsonlContent(jsonl);

        const chunks = await extractChunksFromClaudeSession(taskId, jsonlPath, metadata);

        expect(chunks.map(c => c.harness_turn_kind)).toEqual([undefined, 'meta_turn']);
    });

    it('#5367 recognises a command body only right after its invocation record', async () => {
        const jsonl = buildJsonl([
            commandInvocationEntry('/coordinate'),
            textEntry('assistant', 'Je prends le cycle.'),
            harnessTextEntry('Rappel : consigne le rapport en fin de session.'),
        ]);
        setJsonlContent(jsonl);

        const chunks = await extractChunksFromClaudeSession(taskId, jsonlPath, metadata);

        expect(chunks.map(c => c.harness_turn_kind)).toEqual(['command_expansion', undefined, 'meta_turn']);
    });

    it('#5367 carries the kind on every part of a split harness turn', async () => {
        const body = Array.from({ length: 60 }, (_, i) =>
            `Étape ${i + 1} : relire le tableau de bord de la lane et consigner le résultat obtenu.`
        ).join('\n');
        const jsonl = buildJsonl([
            commandInvocationEntry('/coordinate'),
            harnessTextEntry(body),
        ]);
        setJsonlContent(jsonl);

        const chunks = await extractChunksFromClaudeSession(taskId, jsonlPath, metadata);
        const expansion = chunks.find(c => c.content.startsWith('Étape 1'));
        expect(expansion?.harness_turn_kind).toBe('command_expansion');

        const parts = splitChunk(expansion!, 800);
        expect(parts.length).toBeGreaterThan(1);
        expect(parts.map(p => p.harness_turn_kind)).toEqual(parts.map(() => 'command_expansion'));
    });
});
