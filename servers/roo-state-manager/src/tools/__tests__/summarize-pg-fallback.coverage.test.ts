/**
 * #5233 — `conversation_browser summarize` doit servir une conversation que le
 * palier local ne porte pas mais que `view` sert déjà depuis le unified store
 * PG (#2191).
 *
 * Bug (repro c.960) : `list` (source=claude, includeArchives) liste
 * `claude-…-b04eeb33…` (machine myia-ai-01, 3874 messages), `view` la rend
 * depuis PG (« Source: unified store (PG, machine myia-ai-01) »), mais
 * `summarize` rend « Conversation avec taskId … introuvable » — les deux
 * getters de summarize ne consultaient que le disque local (scan Claude pour
 * source=claude, resolver registry pour la source implicite/défaut).
 *
 * Contrat verrouillé ici, chemin réel CallTool handler → registry →
 * conversation-browser → roosync-summarize :
 *   - source implicite (défaut roo) sur id claude-* : local miss → palier PG
 *     (step 4 du résolveur registry) → résumé rendu, squelette budgété rendu
 *     à l'appelant SANS entrer dans le cache partagé (revue ai-01 c0374) ;
 *   - source=claude explicite : scan local miss → palier PG (createConversationGetter) ;
 *   - PG miss ou PG en panne → comportement d'avant : « introuvable », jamais
 *     une exception non gérée ;
 *   - le message d'erreur porte la piste honnête (« aucun squelette local ni
 *     copie dans le store PG »), et garde « introuvable » (classification
 *     reference_id_not_found de tool-error-classes).
 *
 * Framework: Vitest (coverage, add-only #1936)
 *
 * @module tools/__tests__/summarize-pg-fallback.coverage
 * @version 1.0.0 (#5233)
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

// --- Hoisted mocks (ESM) -------------------------------------------------
const {
    mockRooDetect,
    mockClaudeDetect,
    mockClaudeAnalyze,
    mockListProjects,
    mockFindConversationById,
    mockHydrateTier3,
    mockLoadPgBody
} = vi.hoisted(() => ({
    mockRooDetect: vi.fn(),
    mockClaudeDetect: vi.fn(),
    mockClaudeAnalyze: vi.fn(),
    mockListProjects: vi.fn(),
    mockFindConversationById: vi.fn(),
    mockHydrateTier3: vi.fn(),
    mockLoadPgBody: vi.fn()
}));

vi.mock('../../utils/roo-storage-detector.js', () => ({
    RooStorageDetector: class {
        static detectStorageLocations = mockRooDetect;
        static analyzeConversation = vi.fn(async () => null);
    }
}));

vi.mock('../../utils/claude-storage-detector.js', () => ({
    ClaudeStorageDetector: class {
        static detectStorageLocations = mockClaudeDetect;
        static analyzeConversation = mockClaudeAnalyze;
        static listProjects = mockListProjects;
        static findConversationById = mockFindConversationById;
    }
}));

vi.mock('../../utils/server-helpers.js', () => ({
    resolveFullConversationSkeleton: vi.fn(async () => null),
    hydrateTier3SkeletonFromCache: mockHydrateTier3
}));

// Le chargeur PG de `view` (#2191) — mocké pour piloter le palier.
vi.mock('../../services/unified-store/conversation-list-store.js', () => ({
    loadPgConversationBody: mockLoadPgBody
}));

// Delegates hors-summarize — isoler la chaîne sans mocker
// roosync-summarize.tool.js : le chemin réel du grain passe par lui.
vi.mock('../task/browse.js', () => ({
    handleTaskBrowse: vi.fn(async () => ({ content: [{ type: 'text', text: 'browse' }] }))
}));
vi.mock('../view-conversation-tree.js', () => ({
    viewConversationTree: { handler: vi.fn(async () => ({ content: [{ type: 'text', text: 'tree' }] })) }
}));
vi.mock('../summary/get-conversation-synthesis.tool.js', () => ({
    handleGetConversationSynthesis: vi.fn(async () => 'synthesis')
}));

import { registerCallToolHandler } from '../registry.js';
import type { StoredConversation } from '../../services/unified-store/types.js';

const CLAUDE_ID = 'claude-d--2025-Epita-Intelligence-Symbolique--b04eeb33-8df9-4232-928c-5be92625113c';

/** Squelette tel que le rend loadPgConversationBody : provenance PG, machine d'origine. */
function makePgSkeleton(taskId: string): StoredConversation {
    const now = new Date().toISOString();
    return {
        taskId,
        sequence: [
            { role: 'user', content: 'question posee sur ai-01', timestamp: now, isTruncated: false },
            { role: 'assistant', content: 'reponse de la session distante', timestamp: now, isTruncated: false }
        ],
        metadata: {
            taskId,
            title: 'session-pg',
            workspace: 'd:/dev/Epita',
            machineId: 'myia-ai-01',
            dataSource: 'unified-store-pg',
            messageCount: 2,
            actionCount: 0,
            totalSize: 64,
            createdAt: now,
            lastActivity: now
        }
    } as any;
}

describe('#5233 — summarize: palier PG quand la source locale ne porte pas la conversation', () => {
    let mockServer: any;
    let mockState: any;
    let handler: (request: any) => Promise<any>;

    function summarizeRequest(taskId: string, opts: { source?: string; type?: string } = {}): any {
        const args: Record<string, unknown> = {
            action: 'summarize',
            task_id: taskId,
            summarize_type: opts.type ?? 'trace'
        };
        if (opts.source !== undefined) args.source = opts.source;
        return { params: { name: 'conversation_browser', arguments: args } };
    }

    beforeEach(() => {
        vi.clearAllMocks();
        mockRooDetect.mockResolvedValue([]);
        mockClaudeDetect.mockResolvedValue([]);
        mockClaudeAnalyze.mockResolvedValue(null);
        mockListProjects.mockResolvedValue([]);
        mockFindConversationById.mockResolvedValue(null);
        mockHydrateTier3.mockResolvedValue(null);
        mockLoadPgBody.mockResolvedValue(null);

        mockServer = { setRequestHandler: vi.fn() };
        mockState = {
            conversationCache: new Map<string, StoredConversation>(),
            qdrantIndexQueue: new Set<string>(),
            isQdrantIndexingEnabled: false
        };
        registerCallToolHandler(
            mockServer,
            mockState,
            vi.fn(async () => ({ content: [{ type: 'text', text: 'x' }] })),
            vi.fn(async () => {}),
            vi.fn(async () => {})
        );
        handler = mockServer.setRequestHandler.mock.calls[0][1];
    });

    test('source implicite (roo) sur un id claude-* : local miss → palier PG → résumé rendu, squelette budgété NON mis en cache', async () => {
        mockLoadPgBody.mockResolvedValue(makePgSkeleton(CLAUDE_ID));

        const result = await handler(summarizeRequest(CLAUDE_ID));

        // Le résolveur a d'abord tenté le local (detector claude + Tier 3)…
        expect(mockFindConversationById).toHaveBeenCalledWith(CLAUDE_ID);
        expect(mockHydrateTier3).toHaveBeenCalled();
        // …jamais le scan disque Roo pour un id claude-* (#2191)…
        expect(mockRooDetect).not.toHaveBeenCalled();
        // …puis le palier PG, avec le budget de contenu de trace (2000).
        expect(mockLoadPgBody).toHaveBeenCalledWith(CLAUDE_ID, { maxContentLength: 2000 });

        expect(result.isError).not.toBe(true);
        const text: string = result.content?.[0]?.text ?? '';
        expect(text).not.toContain('introuvable');
        expect(text.length).toBeGreaterThan(0);

        // Revue ai-01 c0374 : le squelette PG budgété (2000 car.) n'entre PAS
        // dans le cache partagé. Sinon `view` le lirait tel quel — contenu
        // coupé, sans la ligne de provenance PG — au lieu de son chargement PG
        // non coupé (renderFromUnifiedStore), et saveSkeletonIndex pourrait
        // le persister. Le cache reste donc sans entrée pour cet id.
        expect(mockState.conversationCache.has(CLAUDE_ID)).toBe(false);
    }, 60_000);

    test('source=claude explicite sur un id absent du disque : scan local miss → palier PG → résumé rendu', async () => {
        mockLoadPgBody.mockResolvedValue(makePgSkeleton(CLAUDE_ID));

        const result = await handler(summarizeRequest(CLAUDE_ID, { source: 'claude' }));

        // Le getter claude a tenté le disque local d'abord…
        expect(mockClaudeDetect).toHaveBeenCalled();
        // …puis le palier PG avec le budget claude de trace (2000).
        expect(mockLoadPgBody).toHaveBeenCalledWith(CLAUDE_ID, { maxContentLength: 2000 });

        expect(result.isError).not.toBe(true);
        const text: string = result.content?.[0]?.text ?? '';
        expect(text).not.toContain('introuvable');
        expect(text.length).toBeGreaterThan(0);
    }, 60_000);

    test('PG miss → « introuvable » inchangé, augmenté de la piste honnête (ni squelette local ni copie PG)', async () => {
        mockLoadPgBody.mockResolvedValue(null);

        const result = await handler(summarizeRequest(CLAUDE_ID, { source: 'claude' }));

        expect(mockClaudeDetect).toHaveBeenCalled();
        expect(mockLoadPgBody).toHaveBeenCalled();
        const text: string = result.content?.[0]?.text ?? '';
        expect(text).toContain('introuvable');
        expect(text).toContain('aucun squelette local ni copie dans le store PG');
    }, 60_000);

    test('PG en panne (rejet) sur la source implicite : dégradation silencieuse → « introuvable », jamais une exception', async () => {
        mockLoadPgBody.mockRejectedValue(new Error('pg down'));

        const result = await handler(summarizeRequest(CLAUDE_ID));

        expect(mockLoadPgBody).toHaveBeenCalled();
        const text: string = result.content?.[0]?.text ?? '';
        expect(text).toContain('introuvable');
        expect(text).toContain('aucun squelette local ni copie dans le store PG');
    }, 60_000);

    test('cluster sur racine absente du local et du PG → erreur grappe avec la même piste', async () => {
        mockLoadPgBody.mockResolvedValue(null);

        const result = await handler(summarizeRequest(CLAUDE_ID, { type: 'cluster' }));

        expect(mockLoadPgBody).toHaveBeenCalledWith(CLAUDE_ID, { maxContentLength: 2000 });
        const text: string = result.content?.[0]?.text ?? '';
        expect(text).toContain(`Tâche racine avec taskId ${CLAUDE_ID} introuvable`);
        expect(text).toContain('aucun squelette local ni copie dans le store PG');
    }, 60_000);
});