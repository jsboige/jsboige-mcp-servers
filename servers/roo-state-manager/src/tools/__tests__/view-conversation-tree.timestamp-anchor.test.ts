/**
 * Tests #5998 — l'ancre par horodatage : le pointeur de la recherche doit
 * ouvrir le message qu'elle vient de citer.
 *
 * Le constat (meta-analyse myia-web2 du 30/12, 2 paires mesurees) : le
 * `drill_down` de `roosync_search` portait des BORNES D'INDICE que la vue
 * interpretait dans SA numerotation. Les deux numerotations sont differentes :
 * la recherche indexe les LIGNES JSONL retenues (message_index, 1-based), la
 * vue decoupe la SEQUENCE rendue (messages + actions d'outil, 0-based). Un
 * pointeur par indice ouvrait donc un autre passage — l'analyste lisait un
 * texte et en concluait autre chose.
 *
 * Aucun indice ne se convertit en l'autre : la session ci-dessous compte 3
 * messages VIDES (la recherche les saute, la vue les compte) et porte des
 * actions d'outil (la vue en fait une entree de plus, la recherche non).
 * L'horodatage est la seule identite que les deux cotes partagent.
 *
 * Framework: Vitest
 * @module tools/__tests__/view-conversation-tree.timestamp-anchor
 */

import { describe, test, expect } from 'vitest';
import { viewConversationTree } from '../view-conversation-tree.js';
import { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { StoredConversation } from '../../services/unified-store/types.js';

function firstText(result: CallToolResult): string {
    const first = result.content[0];
    return first && first.type === 'text' ? first.text : '';
}

/**
 * Session de reference : 8 messages (dont 3 vides) et 2 actions d'outil.
 *
 * La numerotation de la RECHERCHE (lignes JSONL indexees) ne compte que les
 * messages au contenu : l'ancre porte l'index de recherche 3, alors que sa
 * position dans la SEQUENCE de la vue est 6 (3 messages vides avant + 3
 * actions). Les deux indices designent deux messages differents — c'est
 * exactement l'ecart mesure le 30/12.
 */
const anchorTask: StoredConversation = {
    taskId: 'anchor-session',
    parentTaskId: undefined,
    metadata: {
        title: 'Session avec messages vides et actions',
        lastActivity: '2026-06-16T10:00:30Z',
        createdAt: '2026-06-16T10:00:00Z',
        messageCount: 7,
        actionCount: 3,
        totalSize: 100_000,
        workspace: '/test',
    },
    sequence: [
        { role: 'user', content: 'Question initiale du pipeline', timestamp: '2026-06-16T10:00:00Z', isTruncated: false },
        { role: 'assistant', content: '', timestamp: '2026-06-16T10:00:01Z', isTruncated: false },
        { type: 'tool', name: 'read_file', status: 'success', parameters: {}, timestamp: '2026-06-16T10:00:01Z' },
        { role: 'user', content: '', timestamp: '2026-06-16T10:00:02Z', isTruncated: false },
        { role: 'assistant', content: 'Réponse substantielle avec la décision: floor 12.17', timestamp: '2026-06-16T10:00:03Z', isTruncated: false },
        { type: 'tool', name: 'grep', status: 'success', parameters: {}, timestamp: '2026-06-16T10:00:03Z' },
        { role: 'user', content: '', timestamp: '2026-06-16T10:00:04Z', isTruncated: false },
        { role: 'assistant', content: 'Conclusion et prochaine étape', timestamp: '2026-06-16T10:00:05Z', isTruncated: false },
        { type: 'tool', name: 'write_file', status: 'success', parameters: {}, timestamp: '2026-06-16T10:00:06Z' },
        { role: 'user', content: 'Demande de suite:floor 12.17', timestamp: '2026-06-16T10:00:07Z', isTruncated: false },
    ],
};

describe('view : ancre par horodatage (#5998)', () => {
    test('l\'ancre ouvre le message cité, pas un autre passage', async () => {
        const cache = new Map([[anchorTask.taskId, anchorTask]]);
        const result = await viewConversationTree.handler(
            {
                task_id: anchorTask.taskId,
                detail_level: 'skeleton',
                messageTimestamp: '2026-06-16T10:00:03Z',
            },
            cache as any,
        );

        const text = firstText(result as CallToolResult);
        // Le message ancre est rendu...
        expect(text).toContain('floor 12.17');
        // ...et l'ancre est annoncee dans l'en-tete.
        expect(text).toContain('ancre: 2026-06-16T10:00:03Z');
    });

    test('l\'ancre prime sur messageStart/messageEnd', async () => {
        const cache = new Map([[anchorTask.taskId, anchorTask]]);
        const result = await viewConversationTree.handler(
            {
                task_id: anchorTask.taskId,
                detail_level: 'skeleton',
                messageTimestamp: '2026-06-16T10:00:05Z',
                // indice qui, dans l'ancienne convention, designait un autre
                // message : l'ancre doit l'emporter.
                messageStart: 0,
                messageEnd: 2,
            },
            cache as any,
        );

        const text = firstText(result as CallToolResult);
        expect(text).toContain('Conclusion et prochaine étape');
        expect(text).toContain('ancre: 2026-06-16T10:00:05Z');
    });

    test('la fenetre est centrée sur l\'ancre (moitié de fenêtre de part et d\'autre)', async () => {
        const cache = new Map([[anchorTask.taskId, anchorTask]]);
        const result = await viewConversationTree.handler(
            {
                task_id: anchorTask.taskId,
                detail_level: 'skeleton',
                messageTimestamp: '2026-06-16T10:00:03Z',
                window: 1,
            },
            cache as any,
        );

        const text = firstText(result as CallToolResult);
        expect(text).toContain('floor 12.17');
        // Fenêtre d=1 : le message d'avant (vide) et celui d'après (vide) ne
        // portent aucun signal ; le message ANTERIEUR au vide est hors fenêtre.
        expect(text).not.toContain('Question initiale du pipeline');
        expect(text).not.toContain('Demande de suite:floor 12.17');
    });

    test('une ancre absente échoue en nommant la cause (jamais un rendu silencieux)', async () => {
        const cache = new Map([[anchorTask.taskId, anchorTask]]);
        await expect(
            viewConversationTree.handler(
                {
                    task_id: anchorTask.taskId,
                    detail_level: 'skeleton',
                    messageTimestamp: '2020-01-01T00:00:00Z',
                },
                cache as any,
            ),
        ).rejects.toThrow(/absente des 10 entrées servies/);
    });

    test('un horodatage illisible est refusé', async () => {
        const cache = new Map([[anchorTask.taskId, anchorTask]]);
        await expect(
            viewConversationTree.handler(
                {
                    task_id: anchorTask.taskId,
                    detail_level: 'skeleton',
                    messageTimestamp: 'pas-un-horodatage',
                },
                cache as any,
            ),
        ).rejects.toThrow(/ISO 8601/);
    });

    test('un appariement approché est annoncé comme tel', async () => {
        const cache = new Map([[anchorTask.taskId, anchorTask]]);
        const result = await viewConversationTree.handler(
            {
                task_id: anchorTask.taskId,
                detail_level: 'skeleton',
                // 400 ms du message de 10:00:03 (le plus proche), 600 ms de celui
                // de 10:00:04 : le voisin le plus proche est unique.
                messageTimestamp: '2026-06-16T10:00:03.400Z',
            },
            cache as any,
        );

        const text = firstText(result as CallToolResult);
        expect(text).toContain('approché');
        expect(text).toContain('floor 12.17');
    });

    test('une ancre équidistante de deux messages est refusée, pas tranchée au hasard', async () => {
        const cache = new Map([[anchorTask.taskId, anchorTask]]);
        // 10:00:03.500 est à 500 ms de 10:00:03 ET de 10:00:04 : choisir l'un
        // ou l'autre serait arbitraire.
        await expect(
            viewConversationTree.handler(
                {
                    task_id: anchorTask.taskId,
                    detail_level: 'skeleton',
                    messageTimestamp: '2026-06-16T10:00:03.500Z',
                },
                cache as any,
            ),
        ).rejects.toThrow(/ambigu/);
    });

    test('les deux totaux de la sortie disent ce qu\'ils comptent', async () => {
        const cache = new Map([[anchorTask.taskId, anchorTask]]);
        const result = await viewConversationTree.handler(
            {
                task_id: anchorTask.taskId,
                detail_level: 'skeleton',
                messageTimestamp: '2026-06-16T10:00:03Z',
            },
            cache as any,
        );

        const text = firstText(result as CallToolResult);
        // `total` = entrees rendues (messages + actions) ; `Messages:` = messages.
        expect(text).toContain('total = entrées rendues (messages + actions d\'outil)');
        expect(text).toContain('Messages: 7 (+3 actions d\'outil dans la séquence)');
    });

    test('les deux totaux tombent juste même quand la métadonnée est périmée', async () => {
        // Mesuré le 31/12 sur une session de myia-po-2027 : `Messages: 3615` pour
        // 13 570 messages servis, à côté de `total: 18587`.
        const stale = { ...anchorTask, metadata: { ...anchorTask.metadata, messageCount: 2, actionCount: 0 } };
        const result = await viewConversationTree.handler(
            { task_id: stale.taskId, detail_level: 'skeleton', messageTimestamp: '2026-06-16T10:00:03Z' },
            new Map([[stale.taskId, stale]]) as any,
        );
        const text = firstText(result as CallToolResult);
        const total = Number(/total: (\d+)/.exec(text)?.[1]);
        const [, messages, actions] = /Messages: (\d+) \(\+(\d+) actions/.exec(text) ?? [];
        expect(total).toBe(10);
        expect(Number(messages) + Number(actions)).toBe(total);
    });

    describe('deux messages à la même milliseconde', () => {
        const at = '2026-06-16T10:00:03Z';
        const twin = (contents: string[]) => {
            const [head, ...rest] = anchorTask.sequence!;
            const twins = contents.map(content => ({ role: 'assistant' as const, content, timestamp: at, isTruncated: false }));
            const others = rest.filter(item => item.timestamp !== at);
            return { ...anchorTask, sequence: [head, ...twins, ...others] };
        };
        const open = (task: typeof anchorTask) => viewConversationTree.handler(
            { task_id: task.taskId, detail_level: 'skeleton', messageTimestamp: at, window: 0 },
            new Map([[task.taskId, task]]) as any,
        );

        test('le jumeau vide cède au message qui porte le texte, dans les deux ordres', async () => {
            for (const contents of [['', 'Le passage cité'], ['Le passage cité', '  ']]) {
                const text = firstText(await open(twin(contents)) as CallToolResult);
                expect(text).toContain('Le passage cité');
                expect(text).toContain(`ancre: ${at}`);
            }
        });

        test('deux textes à la même milliseconde restent un refus', async () => {
            await expect(open(twin(['Un texte', 'Un autre texte']))).rejects.toThrow(/2 messages .* sont à 0 ms/);
        });

        test('deux messages vides à la même milliseconde restent un refus', async () => {
            await expect(open(twin(['', '']))).rejects.toThrow(/ambigu/);
        });
    });
});
