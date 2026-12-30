/**
 * Tests #5998 — le pointeur de la recherche et la numerotation de la vue,
 * mesures sur la MEME source.
 *
 * Le constat (meta-analyse myia-web2, 30/12) comparait deux sorties d'outils
 * sans les relier entre elles : « la vue saute les messages vides » etait une
 * HYPOTHESE. Ce test-la verifie : il fait tourner les DEUX lectures sur le
 * meme fichier de session et compare les rangs.
 *
 * La session de reference porte les trois ecarts qui font diverger :
 * - une ligne assistant qui ne porte QUE du `thinking` (texte vide, pas de
 *   tool_use) : la RECHERCHE la saute, la VUE la compte (message vide) ;
 * - une ligne assistant qui ne porte qu'un `tool_use` : la RECHERCHE la
 *   compte (message + chunk tool_interaction), la VUE en fait un message
 *   PLUS une entree d'action ;
 * - une ligne user qui ne porte qu'un `tool_result` : les deux la comptent.
 *
 * Le pointeur par horodatage est ce qui referme l'ecart : l'horodatage est
 * la seule identite que les deux lectures partagent.
 *
 * Framework: Vitest
 * @module tools/__tests__/drill-down-anchor.cross-check
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { extractChunksFromClaudeSession } from '../../services/task-indexer/ChunkExtractor.js';
import { ClaudeStorageDetector } from '../../utils/claude-storage-detector.js';
import { viewConversationTree } from '../view-conversation-tree.js';
import type { StoredConversation } from '../../services/unified-store/types.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

const ANCHOR_TEXT = 'Réponse avec la décision: floor 12.17';
const ANCHOR_TIMESTAMP = '2026-06-16T10:00:04.000Z';

const SESSION_LINES = [
    { type: 'user', timestamp: '2026-06-16T10:00:00.000Z', cwd: 'd:/test', message: { role: 'user', content: 'Question initiale sur le pipeline' } },
    // assistant qui ne porte QUE du thinking : la recherche la saute, la vue la compte
    { type: 'assistant', timestamp: '2026-06-16T10:00:01.000Z', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'raisonnement interne' }] } },
    // assistant qui ne porte qu'un tool_use : la recherche la compte, la vue en fait un message + une action
    { type: 'assistant', timestamp: '2026-06-16T10:00:02.000Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read_file', input: { filePath: 'x' } }] } },
    // user qui ne porte qu'un tool_result
    { type: 'user', timestamp: '2026-06-16T10:00:03.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'contenu du fichier' }] } },
    // le message ancre
    { type: 'assistant', timestamp: ANCHOR_TIMESTAMP, message: { role: 'assistant', content: [{ type: 'text', text: ANCHOR_TEXT }] } },
    { type: 'user', timestamp: '2026-06-16T10:00:05.000Z', message: { role: 'user', content: 'Demande de suite' } },
];

function firstText(result: CallToolResult): string {
    const first = result.content[0];
    return first && first.type === 'text' ? first.text : '';
}

describe('#5998 — le pointeur de la recherche et la numerotation de la vue, sur la meme source', () => {
    let projectDir: string;
    let taskId: string;
    let searchMessageIndex: number | undefined;
    let viewAnchorIndex: number;

    beforeAll(async () => {
        projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rsm-5998-'));
        await fs.writeFile(
            path.join(projectDir, 'session.jsonl'),
            SESSION_LINES.map(l => JSON.stringify(l)).join('\n') + '\n',
            'utf-8',
        );
        taskId = 'claude-d--test--5998';

        // --- la lecture RECHERCHE : l'index des chunks ---
        const chunks = await extractChunksFromClaudeSession(taskId, projectDir);
        const anchorChunk = chunks.find(c => c.content.includes('floor 12.17'));
        searchMessageIndex = anchorChunk?.message_index;

        // --- la lecture VUE : la sequence rendue ---
        const stored = await ClaudeStorageDetector.analyzeConversation(taskId, projectDir);
        expect(stored).toBeTruthy();
        const sequence = stored!.sequence;
        viewAnchorIndex = sequence.findIndex(
            item => ('role' in item) && item.timestamp === ANCHOR_TIMESTAMP,
        );
    });

    afterAll(async () => {
        if (projectDir) await fs.rm(projectDir, { recursive: true, force: true });
    });

    test('les deux numerotations DIVERGENT : l\'indice de la recherche ne designe pas le message', () => {
        // La recherche compte 6 lignes retenues (le thinking seul est saute) ;
        // la vue en compte 7 (message vide + action).
        expect(searchMessageIndex).toBe(4);
        expect(viewAnchorIndex).toBe(5);
        // L'indice de la recherche (base 0 pour la vue) tombe sur une AUTRE
        // entree que le message cite : c'est le defaut mesure le 30/12.
        expect(searchMessageIndex! - 1).not.toBe(viewAnchorIndex);
    });

    test('l\'ancre par horodatage ouvre le message que la recherche a cite', async () => {
        const stored = (await ClaudeStorageDetector.analyzeConversation(taskId, projectDir))!;
        const cache = new Map<string, StoredConversation>([[taskId, stored]]);

        const result = await viewConversationTree.handler(
            {
                task_id: taskId,
                detail_level: 'skeleton',
                messageTimestamp: ANCHOR_TIMESTAMP,
                window: 1,
            },
            cache as any,
        );

        const text = firstText(result as CallToolResult);
        expect(text).toContain(ANCHOR_TEXT);
        expect(text).toContain(`ancre: ${ANCHOR_TIMESTAMP}`);
        // La fenetre est centree sur l'ancre (d=1) : l'entree qui la precede
        // (le tool_result) est rendue, l'entree de tete de session non.
        expect(text).toContain('[tool_result] Result: contenu du fichier');
        expect(text).not.toContain('[👤 User]: Question initiale sur le pipeline');
    });

    test('les deux totaux de la sortie disent ce qu\'ils comptent', async () => {
        const stored = (await ClaudeStorageDetector.analyzeConversation(taskId, projectDir))!;
        const cache = new Map<string, StoredConversation>([[taskId, stored]]);

        const result = await viewConversationTree.handler(
            { task_id: taskId, detail_level: 'skeleton', messageTimestamp: ANCHOR_TIMESTAMP },
            cache as any,
        );

        const text = firstText(result as CallToolResult);
        // 6 messages (lignes user/assistant) et 7 entrees rendues (une action).
        expect(text).toContain('Messages: 6 (+1 actions d\'outil dans la séquence)');
        expect(text).toContain('total = entrées rendues (messages + actions d\'outil)');
    });
});

/**
 * #5998 — critere 2 de l'issue : une SECONDE session, avec 3 messages vides,
 * verifie que l'ecart entre les deux numerotations CROIT avec les messages
 * vides (la recherche les saute, la vue les compte) et que l'ancre reste
 * exacte.
 */
describe('#5998 — session a 3 messages vides : l\'ecart croit, l\'ancre reste exacte', () => {
    const ANCHOR2_TEXT = 'Reponse avec la decision: floor 12.18';
    const ANCHOR2_TIMESTAMP = '2026-06-16T11:00:04.000Z';
    const SESSION2_LINES = [
        { type: 'user', timestamp: '2026-06-16T11:00:00.000Z', cwd: 'd:/test', message: { role: 'user', content: 'Question initiale' } },
        // trois lignes assistant qui ne portent QUE du thinking : la recherche les saute, la vue les compte
        { type: 'assistant', timestamp: '2026-06-16T11:00:01.000Z', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'interne 1' }] } },
        { type: 'assistant', timestamp: '2026-06-16T11:00:02.000Z', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'interne 2' }] } },
        { type: 'assistant', timestamp: '2026-06-16T11:00:03.000Z', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'interne 3' }] } },
        { type: 'assistant', timestamp: ANCHOR2_TIMESTAMP, message: { role: 'assistant', content: [{ type: 'text', text: ANCHOR2_TEXT }] } },
        { type: 'user', timestamp: '2026-06-16T11:00:05.000Z', message: { role: 'user', content: 'Demande de suite' } },
    ];

    let projectDir: string;
    let taskId: string;

    beforeAll(async () => {
        projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rsm-5998-empty-'));
        await fs.writeFile(
            path.join(projectDir, 'session.jsonl'),
            SESSION2_LINES.map(l => JSON.stringify(l)).join('\n') + '\n',
            'utf-8',
        );
        taskId = 'claude-d--test--5998-empty';
    });

    afterAll(async () => {
        if (projectDir) await fs.rm(projectDir, { recursive: true, force: true });
    });

    test('l\'ecart entre les numerotations croit avec les messages vides', async () => {
        const chunks = await extractChunksFromClaudeSession(taskId, projectDir);
        const anchorChunk = chunks.find(c => c.content.includes('floor 12.18'));
        const searchMessageIndex = anchorChunk?.message_index;

        const stored = (await ClaudeStorageDetector.analyzeConversation(taskId, projectDir))!;
        const viewAnchorIndex = stored.sequence.findIndex(
            item => ('role' in item) && item.timestamp === ANCHOR2_TIMESTAMP,
        );

        // Le message ancre est le 2e retenu par la recherche (user=1, ancre=2 :
        // les 3 thinking sont sautes) et la 5e entree de la vue (index 4).
        expect(searchMessageIndex).toBe(2);
        expect(viewAnchorIndex).toBe(4);
        // L'ancien pointeur (search - 1) tombe 3 entrees avant le message cite.
        expect(viewAnchorIndex - (searchMessageIndex! - 1)).toBe(3);
    });

    test('l\'ancre par horodatage ouvre le message cite dans la session a 3 messages vides', async () => {
        const stored = (await ClaudeStorageDetector.analyzeConversation(taskId, projectDir))!;
        const cache = new Map<string, StoredConversation>([[taskId, stored]]);

        const result = await viewConversationTree.handler(
            { task_id: taskId, detail_level: 'skeleton', messageTimestamp: ANCHOR2_TIMESTAMP, window: 0 },
            cache as any,
        );

        const text = firstText(result as CallToolResult);
        expect(text).toContain(ANCHOR2_TEXT);
        expect(text).toContain(`ancre: ${ANCHOR2_TIMESTAMP}`);
        // la fenetre d=0 rend la seule entree ancree : le message de tete n'est pas rendu
        expect(text).not.toContain('[👤 User]: Question initiale');
    });
});
