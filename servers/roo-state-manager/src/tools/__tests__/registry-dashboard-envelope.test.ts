/**
 * roo-extensions #5342 (volet B de #5338) — enveloppe de transport de
 * `roosync_dashboard` au bord MCP, phase 1 : figer avant de changer.
 *
 * `dashboard-json-contract.test.ts` fige ce que rend le handler. Ce fichier
 * fige ce qu'en fait le registre — l'unique traduction entre le résultat et
 * le fil (`registry.ts`, case `roosync_dashboard`) :
 *   - `markdownContent` véridique -> ce texte brut, sans enveloppe (#1832 :
 *     `read` et `read_overview` en markdown, le format par défaut) ;
 *   - sinon -> `JSON.stringify(résultat, null, 2)`, clés dans l'ordre du résultat ;
 *   - exception -> `Error: <message>` et `isError: true` ;
 *   - un refus (`success: false`) n'est PAS une erreur de transport : payload
 *     normal, sans `isError`.
 * Dans tous les cas : un seul bloc, de type `text`, et pas de `structuredContent`.
 *
 * Le contrat d'écriture (append, merge) est hors de #5342 : aucun cas ici ne
 * l'écrit et aucun ne le fige.
 *
 * Le handler est le VRAI (magasin fichier sur tmpdir, semé par le vrai chemin
 * d'écriture), seulement doublé d'un espion : le fil est comparé au résultat
 * exact que le registre a reçu — sans second appel.
 *
 * @module tools/__tests__/registry-dashboard-envelope
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { registerCallToolHandler } from '../registry.js';
import { getServerCapabilities } from '@vibesync/core/utils/server-capabilities';

vi.mock('../roosync/dashboard.js', async (importOriginal) => {
    const actual = await importOriginal<any>();
    return { ...actual, roosyncDashboard: vi.fn(actual.roosyncDashboard) };
});

vi.mock('@/services/openai', () => ({
    getChatOpenAIClient: () => { throw new Error('No chat API key configured'); },
    resetChatOpenAIClient: vi.fn(),
    getLLMModelId: () => 'test-model',
    getFallbackChatOpenAIClient: () => null,
    getFallbackLLMModelId: () => 'test-fallback-model',
}));

vi.mock('../roosync/heartbeat-activity.js', () => ({
    recordRooSyncActivityAsync: vi.fn(),
    recordSchedulerRunAsync: vi.fn(),
}));

import { roosyncDashboard } from '../roosync/dashboard.js';

const dashboardHandler = vi.mocked(roosyncDashboard);

const MACHINE = 'test-machine';
const WORKSPACE = 'test-workspace';
const WS = { type: 'workspace', workspace: WORKSPACE } as const;
const AUTHOR = { machineId: MACHINE, workspace: WORKSPACE };

const WATCHED_ENV = [
    'ROOSYNC_SHARED_PATH',
    'ROOSYNC_MACHINE_ID',
    'ROOSYNC_WORKSPACE_ID',
    'UNIFIED_STORE_PG_URL',
    'UNIFIED_STORE_DASHBOARD_READ_PG',
    'UNIFIED_STORE_DASHBOARD_PG_PRIMARY',
    'UNIFIED_STORE_DUAL_WRITE',
] as const;
let savedEnv: Record<string, string | undefined> = {};
let storePath = '';

let handler: (request: { params: { name: string; arguments: Record<string, unknown> } }) => Promise<any>;

/**
 * Un appel MCP `roosync_dashboard` : ce qui part sur le fil, et le résultat
 * exact que le registre a reçu. Le résultat de l'espion se lit APRÈS le
 * retour du handler : le registre attend (`ensureBackfillMarkersFresh`,
 * import dynamique) avant d'appeler, et `.at(-1)` lu trop tôt rend le
 * dernier appel du semis.
 */
async function call(args: Record<string, unknown>) {
    const result = await handler({ params: { name: 'roosync_dashboard', arguments: args } });
    const handed = dashboardHandler.mock.results.at(-1)!.value as Promise<Record<string, unknown>>;
    return { result, handed };
}

function expectSingleTextBlock(result: any): string {
    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe('text');
    expect(result).not.toHaveProperty('structuredContent');
    return result.content[0].text as string;
}

beforeEach(async () => {
    savedEnv = {};
    for (const envKey of WATCHED_ENV) savedEnv[envKey] = process.env[envKey];
    storePath = await mkdtemp(path.join(os.tmpdir(), 'registry-dashboard-envelope-'));
    process.env.ROOSYNC_SHARED_PATH = storePath;
    process.env.ROOSYNC_MACHINE_ID = MACHINE;
    process.env.ROOSYNC_WORKSPACE_ID = WORKSPACE;
    // Pas de moitié PG : l'enveloppe périmètre ici est celle du magasin fichier.
    delete process.env.UNIFIED_STORE_PG_URL;
    delete process.env.UNIFIED_STORE_DASHBOARD_READ_PG;
    delete process.env.UNIFIED_STORE_DASHBOARD_PG_PRIMARY;
    delete process.env.UNIFIED_STORE_DUAL_WRITE;
    getServerCapabilities().reset();
    dashboardHandler.mockClear();

    const mockServer = { setRequestHandler: vi.fn() } as any;
    const mockState = {
        conversationCache: new Map(),
        qdrantIndexQueue: new Set(),
        isQdrantIndexingEnabled: false,
        xmlExporterService: {},
        exportConfigManager: {}
    } as any;
    registerCallToolHandler(
        mockServer,
        mockState,
        vi.fn().mockResolvedValue({ content: [] }),
        vi.fn().mockResolvedValue(true),
        vi.fn().mockResolvedValue(undefined)
    );
    handler = mockServer.setRequestHandler.mock.calls[0][1];

    await roosyncDashboard({ action: 'write', ...WS, content: '# Statut de contrat\n\n- borne : oui', author: AUTHOR });
    await roosyncDashboard({ action: 'write', type: 'global', content: '# Statut global de contrat', author: AUTHOR });
    await roosyncDashboard({ action: 'write', type: 'machine', content: '# Statut machine de contrat', author: AUTHOR });
});

afterEach(async () => {
    getServerCapabilities().reset();
    await rm(storePath, { recursive: true, force: true });
    for (const envKey of WATCHED_ENV) {
        if (savedEnv[envKey] === undefined) delete process.env[envKey];
        else process.env[envKey] = savedEnv[envKey];
    }
});

describe('registry — enveloppe de transport de roosync_dashboard (roo-extensions #5342)', { timeout: 30_000 }, () => {
    it('read en markdown (format par défaut) : le texte brut, sans enveloppe ni isError', async () => {
        const { result, handed } = await call({ action: 'read', ...WS });
        const direct = await handed;
        expect(typeof direct.markdownContent, 'la branche markdown doit être exercée').toBe('string');

        const wire = expectSingleTextBlock(result);
        expect(wire).toBe(direct.markdownContent);
        expect(wire).toContain('# Statut de contrat');
        expect(result.isError).not.toBe(true);
    });

    it.each([
        { name: 'read en json', args: { action: 'read', ...WS, format: 'json' } },
        { name: 'read_overview en json', args: { action: 'read_overview', format: 'json' } },
        { name: 'list (sans type)', args: { action: 'list' } },
    ])('$name : JSON.stringify(résultat, null, 2), clés dans le même ordre, sans isError', async ({ args }) => {
        const { result, handed } = await call(args);
        const direct = JSON.parse(JSON.stringify(await handed)) as Record<string, unknown>;
        expect(direct.success).toBe(true);
        expect(direct).not.toHaveProperty('markdownContent');

        const wire = expectSingleTextBlock(result);
        expect(wire).toBe(JSON.stringify(direct, null, 2));
        expect(Object.keys(JSON.parse(wire))).toEqual(Object.keys(direct));
        expect(result.isError).not.toBe(true);
    });

    it('read_overview en markdown (format par défaut) : le texte brut', async () => {
        const { result, handed } = await call({ action: 'read_overview' });
        const direct = await handed;
        expect(typeof direct.markdownContent).toBe('string');

        const wire = expectSingleTextBlock(result);
        expect(wire).toBe(direct.markdownContent);
        expect(result.isError).not.toBe(true);
    });

    it('un refus (success false) part en payload JSON normal, sans isError', async () => {
        const { result, handed } = await call({ action: 'read', type: 'machine', machineId: 'absent-machine', format: 'json' });
        const direct = JSON.parse(JSON.stringify(await handed)) as Record<string, unknown>;
        expect(direct.success).toBe(false);

        const wire = expectSingleTextBlock(result);
        expect(wire).toBe(JSON.stringify(direct, null, 2));
        expect(result.isError).not.toBe(true);
    });

    it('un refus de schéma (exception) part en `Error: <message>` avec isError true', async () => {
        const { result } = await call({ action: 'census' });

        const wire = expectSingleTextBlock(result);
        expect(result.isError).toBe(true);
        expect(wire).toMatch(/^Error: Invalid arguments: /);
    });
});
