/**
 * roo-extensions#5535 — export_data : le handler et la définition publiée
 * disent la même chose.
 *
 * Le lot 3 de #5341 a corrigé la description PUBLIÉE (exportDataDefinition,
 * src/tools/tool-definitions.ts). L'objet Tool du handler (exportDataTool,
 * src/tools/export/export-data.ts) gardait le texte d'avant : il offrait
 * « conversation (all formats) » et demandait taskId pour « json/csv/debug »,
 * paire que validateTargetFormat refuse.
 *
 * Les deux côtés sont épinglés ici. Les faits sont lus DEPUIS la définition
 * publiée : une modification d'un seul côté fait rougir cette suite. Le
 * dernier test relie les textes au code : les combinaisons que les textes
 * excluent sont bien refusées par le handler, celles qu'il décrit exigent
 * bien l'identifiant annoncé.
 *
 * Framework: Vitest
 *
 * @module export/export-data-description-parity.test
 * @version 1.0.0 (roo-extensions#5535)
 */

import { describe, test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { exportDataTool, handleExportData } from '../export-data.js';
import { exportDataDefinition } from '../../tool-definitions.js';

type Prop = { description?: string };
type Text = { description?: string };

const publishedProps = exportDataDefinition.inputSchema.properties as Record<string, Prop>;
const handlerProps = exportDataTool.inputSchema.properties as unknown as Record<string, Prop>;
const handlerName = exportDataTool.name;
const handlerDescription = (exportDataTool as unknown as Text).description;

// Même lecture de source que published-schema-budget.test.ts : vitest peut
// résoudre import.meta.url avec une lettre de lecteur minuscule.
const handlerSourcePath = new URL('../export-data.ts', import.meta.url).pathname.replace(
    /^\/([A-Za-z]:)/,
    '$1'
);
const handlerSource = readFileSync(handlerSourcePath, 'utf-8');

/** La phrase de `text` qui commence par `head` (jusqu'au « . » de fin de phrase). */
const sentence = (text: string, head: string): string => {
    const start = text.indexOf(head);
    expect(start, `« ${head} » absent du texte`).toBeGreaterThanOrEqual(0);
    const end = text.indexOf('. ', start);
    return text.slice(start, end === -1 ? text.length : end + 1);
};

const ID_PARAMS = ['taskId', 'conversationId', 'projectPath'] as const;

/** Appelle le handler avec les seuls arguments donnés ; les services ne servent pas aux refus. */
const call = (args: Record<string, string>) =>
    handleExportData(
        args as never,
        new Map(),
        {} as never,
        async () => {},
        async () => null
    );

describe('export_data — handler et définition publiée disent la même chose (#5535)', () => {
    test('la définition publiée porte les faits que cette suite épingle', () => {
        const d = exportDataDefinition.description;
        expect(sentence(d, 'Targets:')).toBe(
            'Targets: task (xml, debug), conversation (xml/json/csv/markdown), project (xml).'
        );
        expect(sentence(d, 'IDs:')).toBe(
            'IDs: task xml/debug and conversation json/csv -> taskId; conversation xml/markdown -> conversationId; project -> projectPath.'
        );
        expect(publishedProps.taskId?.description).toBe('Required for task target, or conversation with json/csv');
        expect(publishedProps.conversationId?.description).toBe('Required for conversation with xml/markdown');
        expect(publishedProps.projectPath?.description).toBe('Required for project');
    });

    test('le nom et la description du handler SONT ceux de la définition publiée', () => {
        expect(handlerName).toBe(exportDataDefinition.name);
        expect(handlerDescription).toBe(exportDataDefinition.description);
    });

    test('les paramètres d’identifiant du handler portent les descriptions publiées', () => {
        for (const key of ID_PARAMS) {
            expect(handlerProps[key]?.description, key).toBe(publishedProps[key]?.description);
        }
    });

    test('aucune des deux descriptions n’offre debug comme format de conversation', () => {
        for (const d of [exportDataDefinition.description, handlerDescription]) {
            expect(d).toBeDefined();
            expect(d).not.toContain('conversation (all formats)');
            expect(d).not.toContain('json/csv/debug');
        }
    });

    test('la source du handler ne porte plus le texte d’avant le lot 3', () => {
        expect(handlerSource).not.toContain('conversation (all formats)');
        expect(handlerSource).not.toContain('json/csv/debug');
    });

    test('le handler refuse les combinaisons que les textes excluent', async () => {
        const result = await call({ target: 'conversation', format: 'debug', taskId: 'task-1' });
        expect(result.isError).toBe(true);
        const text = (result.content[0] as { text: string }).text;
        expect(text).toContain("Combinaison target='conversation' / format='debug' non supportée");
        expect(text).toContain('INVALID_TARGET_FORMAT_COMBINATION');
    });

    test('chaque combinaison décrite exige l’identifiant annoncé', async () => {
        // [combinaison décrite, identifiant manquant attendu dans le refus]
        const cases: Array<[Record<string, string>, string]> = [
            [{ target: 'task', format: 'xml' }, 'taskId'],
            [{ target: 'task', format: 'debug' }, 'taskId'],
            [{ target: 'conversation', format: 'json' }, 'taskId'],
            [{ target: 'conversation', format: 'csv' }, 'taskId'],
            [{ target: 'conversation', format: 'xml' }, 'conversationId'],
            [{ target: 'conversation', format: 'markdown' }, 'conversationId'],
            [{ target: 'project', format: 'xml' }, 'projectPath']
        ];
        for (const [args, missing] of cases) {
            const result = await call(args);
            expect(result.isError, JSON.stringify(args)).toBe(true);
            const text = (result.content[0] as { text: string }).text;
            expect(text, JSON.stringify(args)).toContain(`${missing} est requis`);
            expect(text, JSON.stringify(args)).toContain('MISSING_REQUIRED_PARAM');
        }
    });

    test('avec l’identifiant annoncé, la combinaison passe la validation des textes', async () => {
        // Pas de données derrière : l'export lui-même peut échouer, mais jamais
        // pour une combinaison non supportée ni un identifiant manquant.
        const ok: Array<Record<string, string>> = [
            { target: 'task', format: 'xml', taskId: 'task-1' },
            { target: 'conversation', format: 'xml', conversationId: 'task-1' },
            { target: 'conversation', format: 'json', taskId: 'task-1' },
            { target: 'conversation', format: 'csv', taskId: 'task-1' },
            { target: 'conversation', format: 'markdown', conversationId: 'task-1' },
            { target: 'project', format: 'xml', projectPath: 'D:/some/project' }
        ];
        for (const args of ok) {
            const result = await call(args);
            const text = (result.content[0] as { text: string }).text;
            expect(text, JSON.stringify(args)).not.toContain('INVALID_TARGET_FORMAT_COMBINATION');
            expect(text, JSON.stringify(args)).not.toContain('MISSING_REQUIRED_PARAM');
        }
    });
});
