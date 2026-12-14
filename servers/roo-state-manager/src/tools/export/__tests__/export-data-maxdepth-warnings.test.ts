/**
 * Regression tests for jsboige/roo-extensions#5400 (recovery of e1290860).
 *
 * Two behaviours were lost when the orphaned commit e1290860 was pushed two
 * minutes after its PR (ms#498) had merged, so it never landed:
 *   (a) the handler collected maxDepth for the conversation tree but never
 *       forwarded it to XmlExporterService.generateConversationXml, which then
 *       recursed with its own default (Infinity);
 *   (b) option parameters ignored by the chosen target/format were dropped
 *       silently — the caller had no way to learn the export did not honour
 *       their request.
 *
 * The XML service is stubbed: these tests lock the ARG-MAPPING from
 * handleExportData to the exporter, not the exporter's own recursion (covered
 * by src/services/__tests__/XmlExporterService.test.ts).
 *
 * @module tools/export/__tests__/export-data-maxdepth-warnings
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';
import { handleExportData } from '../export-data.js';
import type { ExportDataArgs } from '../export-data.js';
import type { StoredConversation } from '../../../services/unified-store/types.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

/** Minimal skeleton — the export service is stubbed, only taskId/parentTaskId matter. */
function skeleton(taskId: string, parentTaskId?: string): StoredConversation {
    return { taskId, parentTaskId } as unknown as StoredConversation;
}

/** Root + child + grandchild: enough to observe the collected tree. */
function conversationCache(): Map<string, StoredConversation> {
    return new Map<string, StoredConversation>([
        ['root', skeleton('root')],
        ['child', skeleton('child', 'root')],
        ['grandchild', skeleton('grandchild', 'child')]
    ]);
}

function textOf(result: CallToolResult): string {
    const first = result.content[0];
    return first && first.type === 'text' ? first.text : '';
}

/** Text of every content entry after the payload (where warnings go). */
function trailerOf(result: CallToolResult): string {
    return result.content
        .slice(1)
        .map(c => (c.type === 'text' ? c.text : ''))
        .join('\n');
}

describe('handleExportData — maxDepth reaches the exporter (#5400)', () => {
    let xmlService: {
        generateTaskXml: ReturnType<typeof vi.fn>;
        generateConversationXml: ReturnType<typeof vi.fn>;
        generateProjectXml: ReturnType<typeof vi.fn>;
        saveXmlToFile: ReturnType<typeof vi.fn>;
    };
    const ensureFresh = vi.fn().mockResolvedValue(undefined);
    const getSkeleton = vi.fn().mockResolvedValue(null);

    beforeEach(() => {
        vi.clearAllMocks();
        xmlService = {
            generateTaskXml: vi.fn(() => '<task/>'),
            generateConversationXml: vi.fn(() => '<conversation/>'),
            generateProjectXml: vi.fn(() => '<project/>'),
            saveXmlToFile: vi.fn()
        };
    });

    test('forwarding maxDepth to generateConversationXml', async () => {
        const args: ExportDataArgs = {
            target: 'conversation',
            format: 'xml',
            conversationId: 'root',
            maxDepth: 2
        };

        await handleExportData(
            args,
            conversationCache(),
            xmlService as never,
            ensureFresh,
            getSkeleton
        );

        expect(xmlService.generateConversationXml).toHaveBeenCalledTimes(1);
        const [, children, options] = xmlService.generateConversationXml.mock.calls[0];
        // The collector already bounds the tree; the exporter must receive the
        // same bound instead of falling back to its Infinity default.
        expect(options).toMatchObject({ maxDepth: 2, includeContent: false, prettyPrint: true });
        // maxDepth=2 → root(0) + child(1) collected, grandchild(2) excluded.
        expect(children.map((t: StoredConversation) => t.taskId)).toEqual(['child']);
    });

    test('does not inject maxDepth when the caller omitted it', async () => {
        const args: ExportDataArgs = {
            target: 'conversation',
            format: 'xml',
            conversationId: 'root'
        };

        await handleExportData(
            args,
            conversationCache(),
            xmlService as never,
            ensureFresh,
            getSkeleton
        );

        const [, children, options] = xmlService.generateConversationXml.mock.calls[0];
        expect(options).not.toHaveProperty('maxDepth');
        expect(children.map((t: StoredConversation) => t.taskId)).toEqual(['child', 'grandchild']);
    });

    test('maxDepth 0 keeps meaning "unlimited": not forwarded, full tree', async () => {
        const args: ExportDataArgs = {
            target: 'conversation',
            format: 'xml',
            conversationId: 'root',
            maxDepth: 0
        };

        await handleExportData(
            args,
            conversationCache(),
            xmlService as never,
            ensureFresh,
            getSkeleton
        );

        // The exporter numbers depth from 1: a forwarded 0 would render an
        // empty root, where the collector reads 0 as no bound at all.
        const [, children, options] = xmlService.generateConversationXml.mock.calls[0];
        expect(options).not.toHaveProperty('maxDepth');
        expect(children.map((t: StoredConversation) => t.taskId)).toEqual(['child', 'grandchild']);
    });
});

describe('handleExportData — ignored option warnings (#5400)', () => {
    let xmlService: {
        generateTaskXml: ReturnType<typeof vi.fn>;
        generateConversationXml: ReturnType<typeof vi.fn>;
        generateProjectXml: ReturnType<typeof vi.fn>;
        saveXmlToFile: ReturnType<typeof vi.fn>;
    };
    const ensureFresh = vi.fn().mockResolvedValue(undefined);

    beforeEach(() => {
        vi.clearAllMocks();
        xmlService = {
            generateTaskXml: vi.fn(() => '<task/>'),
            generateConversationXml: vi.fn(() => '<conversation/>'),
            generateProjectXml: vi.fn(() => '<project/>'),
            saveXmlToFile: vi.fn()
        };
    });

    test('reports options the chosen format ignores', async () => {
        const args: ExportDataArgs = {
            target: 'conversation',
            format: 'xml',
            conversationId: 'root',
            csvVariant: 'messages',
            outputFormat: 'markdown'
        };

        const result = await handleExportData(
            args,
            conversationCache(),
            xmlService as never,
            ensureFresh,
            vi.fn().mockResolvedValue(null)
        );

        const warnings = trailerOf(result);
        expect(result.isError).toBeFalsy();
        expect(warnings).toContain('**Warnings:**');
        expect(warnings).toContain('csvVariant is only effective for format=csv');
        expect(warnings).toContain('outputFormat is only effective for format=markdown');
        // The export itself still ran, and its payload entry is left intact:
        // the document ends the first entry, nothing is appended after it.
        const payload = textOf(result);
        expect(payload).toContain('<conversation/>');
        expect(payload).not.toContain('Warnings');
        expect(payload.trimEnd().endsWith('<conversation/>')).toBe(true);
    });

    test('reports maxDepth when the target/format combination ignores it', async () => {
        const args: ExportDataArgs = {
            target: 'task',
            format: 'xml',
            taskId: 't1',
            maxDepth: 5
        };

        const result = await handleExportData(
            args,
            new Map<string, StoredConversation>([['t1', skeleton('t1')]]),
            xmlService as never,
            ensureFresh,
            vi.fn().mockResolvedValue(skeleton('t1'))
        );

        expect(trailerOf(result)).toContain(
            'maxDepth is only effective for target=conversation format=xml|markdown, not target=task format=xml'
        );
        expect(xmlService.generateTaskXml).toHaveBeenCalledTimes(1);
    });

    test('adds no warning block when every option is effective', async () => {
        const args: ExportDataArgs = {
            target: 'conversation',
            format: 'xml',
            conversationId: 'root',
            maxDepth: 3,
            includeContent: true
        };

        const result = await handleExportData(
            args,
            conversationCache(),
            xmlService as never,
            ensureFresh,
            vi.fn().mockResolvedValue(null)
        );

        expect(textOf(result)).not.toContain('Warnings');
        expect(result.content).toHaveLength(1);
    });
});