/**
 * #5015 — rejeu des résumés sur les archives `*-fallback.md` lors d'une passe
 * réussie suivante de la MÊME clé.
 *
 * Une passe ratée (LLM indisponible → executeTruncationFallback) garde les
 * messages en entier dans l'archive `-fallback.md` ; ce qui manque est leur
 * résumé. Contrat épinglé ici :
 *   (r1) `listFallbackArchiveNames` — exactement les archives fallback de LA
 *        clé, en ordre chronologique (ni archives normales, ni autres clés) ;
 *   (r2) `markFallbackArchiveSummarised` — `summaryReplayedAt`/`summaryReplayedBy`
 *        au frontmatter, section `## Résumé rejoué` AVANT le statut archivé,
 *        `^### [` échappé (pas de message fantôme), sans frontmatter inchangé ;
 *   (r3) `replayFallbackArchiveSummaries` — marque l'archive non résumée, garde
 *        lisible le message d'origine ; déjà marquée → jamais rejouée ; autre
 *        clé intouchée ; LLM en échec → `failed`, fichier inchangé ; deadline
 *        passée → `deadlineReached`, rien d'écrit ; réserve cloud explicite plus
 *        grande que le reste de passe → refus avant tout appel (#2485) ;
 *   (r4) end-to-end « passe ratée puis passe réussie » : archive fallback née
 *        sans résumé → passe réussie suivante → l'archive porte le résumé qui
 *        COUVRE les messages de la passe ratée (le marqueur n'existe que dans
 *        la passe ratée).
 *
 * @module tools/roosync/__tests__/dashboard-fallback-replay
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, readFile, writeFile, mkdir, readdir } from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

const mocks = vi.hoisted(() => ({
  isDashboardPgPrimary: vi.fn(),
  readDashboardFromPgUngated: vi.fn(),
  readDashboardFromPg: vi.fn(),
  probeDashboardJournalForHydration: vi.fn(),
  dualWriteDashboardSync: vi.fn(),
  dualWriteDashboardDelete: vi.fn(),
  getDashboardRetirement: vi.fn(),
  listRetiredDashboardKeys: vi.fn(),
  retireDashboardKeyChecked: vi.fn(),
  acquireDashboardSharedLock: vi.fn(),
  releaseDashboardSharedLock: vi.fn(),
  fetchArchivedDashboardMessageIds: vi.fn(),
}));

vi.mock('@/services/unified-store/roosync-dashboard-store', () => ({
  ...mocks,
}));

const llm = vi.hoisted(() => ({
  /** Passe ratée → true : tout appel LLM échoue. */
  down: false,
  /** Prompts des appels « résumé » vus par le mock. */
  summaryPrompts: [] as string[],
}));

vi.mock('@/services/openai', () => ({
  getChatOpenAIClient: () => ({
    chat: {
      completions: {
        create: async (req: { messages?: unknown }) => {
          if (llm.down) throw new Error('LLM DOWN (test #5015)');
          const prompt = JSON.stringify(req?.messages ?? []);
          const isSummary = prompt.includes('communications inter-agents');
          if (isSummary) llm.summaryPrompts.push(prompt);
          const content = isSummary
            ? (prompt.includes('MARQUEUR-PASSE-RATEE-5015')
              ? [
                  '## Thèmes principaux',
                  '- RESUME-REJOUE-5015 : MARQUEUR-PASSE-RATEE-5015 archivé par la passe ratée',
                  '',
                  '## Actions et résultats',
                  '- rejeu du résumé hors passe (#5015)',
                  '',
                  '## Décisions et métriques',
                  '- aucun',
                  '',
                  '## États transverses',
                  '- aucun',
                ].join('\n')
              : [
                  '## Thèmes principaux',
                  '- messages courants de la passe réussie',
                  '',
                  '## Actions et résultats',
                  '- condensation courante',
                  '',
                  '## Décisions et métriques',
                  '- aucun',
                  '',
                  '## États transverses',
                  '- aucun',
                ].join('\n'))
            : `STATUT RESUME PAR LLM (#5015) — ${'état courant stable; '.repeat(40)}`;
          return { choices: [{ message: { content }, finish_reason: 'stop' }] };
        },
      },
    },
  }),
  resetChatOpenAIClient: vi.fn(),
  getLLMModelId: () => 'test-model',
  getFallbackChatOpenAIClient: () => null,
  getFallbackLLMModelId: () => 'test-fallback-model',
}));

// La passe ratée tente aussi d'écrire une tâche synthétique dans un stockage
// Roo détecté : aucune location en test → aucun effet hors du tmp.
vi.mock('../../../utils/roo-storage-detector.js', () => ({
  RooStorageDetector: { detectStorageLocations: async () => [] },
}));

import {
  listFallbackArchiveNames,
  markFallbackArchiveSummarised,
  replayFallbackArchiveSummaries,
  resolveFallbackReplayBudgetMs,
  parseArchiveMessagesFromMarkdown,
  buildArchiveMessagesMarkdown,
  resetCondenseCircuitBreaker,
  roosyncDashboard,
} from '../dashboard.js';
import type { IntercomMessage } from '../dashboard.js';

const testTmpBase = path.join(os.tmpdir(), 'dashboard-fallback-replay-');
const KEY = 'workspace-test-machine-test-workspace';
const OTHER_KEY = 'workspace-test-machine-other-workspace';

function msg(id: string, content: string, tags?: string[]): IntercomMessage {
  return {
    id,
    timestamp: '2026-12-23T05:00:00.000Z',
    author: { machineId: 'test-machine', workspace: 'test-workspace' },
    content,
    ...(tags ? { tags } : {}),
  };
}

/** Archive fallback telle que executeTruncationFallback l'écrit (corps + messages). */
function fallbackArchiveContent(key: string, messages: IntercomMessage[], archivedAt = '2026-12-23T05:10:00.000Z'): string {
  return `---
type: archive
originalKey: ${key}
archivedAt: ${archivedAt}
messageCount: ${messages.length}
llmGenerated: false
fallbackTruncation: true
circuitBreakerOpen: false
condensedBy: test-machine
fallbackError: not-attempted-or-unconfigured
hostTruncationCount: 1
---

# Archive (fallback): ${key}

Archived: ${archivedAt}
Messages: ${messages.length}
Method: Truncation fallback (LLM unavailable)

[FALLBACK TRUNCATION] ${messages.length} messages archived without LLM summary.

---

## Statut avant condensation (#3962)

STATUT AVANT LA PASSE RATEE ${key}

---
${buildArchiveMessagesMarkdown(messages)}
`;
}

describe('#5015 — rejeu des résumés des archives fallback', () => {
  let tmpDir: string;
  let archiveDir: string;

  async function resetPgMocks(): Promise<void> {
    mocks.isDashboardPgPrimary.mockReturnValue(false);
    mocks.readDashboardFromPgUngated.mockResolvedValue(null);
    mocks.readDashboardFromPg.mockResolvedValue(null);
    mocks.probeDashboardJournalForHydration.mockResolvedValue({ kind: 'empty' });
    mocks.dualWriteDashboardSync.mockResolvedValue(undefined);
    mocks.dualWriteDashboardDelete.mockResolvedValue(undefined);
    mocks.getDashboardRetirement.mockResolvedValue(null);
    mocks.listRetiredDashboardKeys.mockResolvedValue(new Set<string>());
    mocks.retireDashboardKeyChecked.mockResolvedValue({ ok: true, reason: 'written' });
    mocks.acquireDashboardSharedLock.mockResolvedValue('unavailable');
    mocks.releaseDashboardSharedLock.mockResolvedValue(undefined);
    mocks.fetchArchivedDashboardMessageIds.mockResolvedValue(null);
  }

  beforeEach(async () => {
    llm.down = false;
    llm.summaryPrompts.length = 0;
    resetCondenseCircuitBreaker();
    // #2485 — tests/setup-env.ts charge le .env du siège. Un siège qui y fixe la réserve
    // cloud (75 000 ms sur po-2024) fait refuser le primaire de toute passe de 60 s de ce
    // fichier avant tout appel (`budget-exhausted`), sans tiers cloud pour reprendre la
    // jambe. Même effacement que les fichiers voisins ; (r3g) épingle le refus lui-même.
    delete process.env.CONDENSE_CLOUD_RESERVE_MS;
    tmpDir = await mkdtemp(testTmpBase);
    process.env.ROOSYNC_SHARED_PATH = tmpDir;
    process.env.ROOSYNC_MACHINE_ID = 'test-machine';
    process.env.ROOSYNC_WORKSPACE_ID = 'test-workspace';
    archiveDir = path.join(tmpDir, 'dashboards', 'archive');
    await mkdir(archiveDir, { recursive: true });
  });

  afterEach(async () => {
    resetCondenseCircuitBreaker();
    delete process.env.ROOSYNC_SHARED_PATH;
    delete process.env.ROOSYNC_MACHINE_ID;
    delete process.env.ROOSYNC_WORKSPACE_ID;
    delete process.env.DASHBOARD_CONDENSE_STATUS_MODE;
    delete process.env.CONDENSE_CLOUD_RESERVE_MS;
    await rm(tmpDir, { recursive: true, force: true });
  });

  describe('listFallbackArchiveNames (pur)', () => {
    it('(r1) exactement les archives fallback de LA clé, en ordre chronologique', () => {
      const names = [
        `${KEY}-2026-12-23T05-20-00-fallback.md`,
        `${KEY}-2026-12-23T05-10-00-fallback.md`,
        `${KEY}-2026-12-23T05-10-00.md`,            // archive normale
        `${OTHER_KEY}-2026-12-23T05-10-00-fallback.md`, // autre clé
        `${KEY}-2026-12-23T05-10-00-fallback.md.bak`,
        `${KEY}-fallback.md`,
      ];
      expect(listFallbackArchiveNames(names, KEY)).toEqual([
        `${KEY}-2026-12-23T05-10-00-fallback.md`,
        `${KEY}-2026-12-23T05-20-00-fallback.md`,
      ]);
    });
  });

  describe('markFallbackArchiveSummarised (pur)', () => {
    it('(r2) marque le frontmatter, insère le résumé avant le statut archivé, échappe `### [`', () => {
      const content = fallbackArchiveContent(KEY, [msg('m1', 'corps de la passe ratée')]);
      const marked = markFallbackArchiveSummarised(
        content,
        '## Thèmes principaux\n### [fake] machine|ws\n- résumé',
        '2026-12-23T06:00:00.000Z',
        'myia-po-2026'
      );
      const fm = marked.match(/^---\n([\s\S]+?)\n---\n/);
      expect(fm).not.toBeNull();
      expect(fm![1]).toMatch(/^summaryReplayedAt: '?2026-12-23T06:00:00.000Z'?$/m);
      expect(fm![1]).toMatch(/^summaryReplayedBy: myia-po-2026$/m);
      const idxSummary = marked.indexOf('## Résumé rejoué (#5015, 2026-12-23T06:00:00.000Z)');
      const idxStatut = marked.indexOf('## Statut avant condensation');
      const idxCorps = marked.indexOf('### [2026-12-23T05:00:00.000Z]');
      expect(idxSummary).toBeGreaterThan(0);
      expect(idxSummary).toBeLessThan(idxStatut);
      expect(idxStatut).toBeLessThan(idxCorps);
      // `### [` du résumé échappé → le parseur d'archive ne fabrique pas de message
      expect(marked).toContain('\\#\\#\\# [fake]');
      const parsed = parseArchiveMessagesFromMarkdown(marked.slice(fm![0].length));
      expect(parsed.map(m => m.id)).toEqual(['m1']);
    });

    it('(r2b) contenu sans frontmatter → inchangé', () => {
      expect(markFallbackArchiveSummarised('# pas de frontmatter', 'résumé', 'now', 'm')).toBe('# pas de frontmatter');
    });
  });

  describe('replayFallbackArchiveSummaries (FS réel)', () => {
    it('(r3) rejoue une archive non résumée, ne la rejoue jamais deux fois, garde l’autre clé', async () => {
      process.env.ROOSYNC_MACHINE_ID = 'test-machine';
      const name = `${KEY}-2026-12-23T05-10-00-fallback.md`;
      const otherName = `${OTHER_KEY}-2026-12-23T05-10-00-fallback.md`;
      const original = fallbackArchiveContent(KEY, [
        msg('m1', 'MARQUEUR-PASSE-RATEE-5015 premier message', ['INFO']),
        msg('m2', 'second message de la passe ratée'),
      ]);
      await writeFile(path.join(archiveDir, name), original, 'utf8');
      await writeFile(path.join(archiveDir, otherName), 'contenu autre clé', 'utf8');

      const first = await replayFallbackArchiveSummaries(KEY, { passDeadlineMs: Date.now() + 60000 });
      expect(first.replayed).toEqual([name]);
      expect(first.failed).toEqual([]);
      expect(first.deadlineReached).toBeUndefined();

      const marked = await readFile(path.join(archiveDir, name), 'utf8');
      expect(marked).toMatch(/^summaryReplayedAt:/m);
      expect(marked).toMatch(/^summaryReplayedBy: test-machine$/m);
      expect(marked).toContain('## Résumé rejoué (#5015,');
      expect(marked).toContain('RESUME-REJOUE-5015');
      // les messages d'origine restent lisibles par le parseur d'archive
      const fm = marked.match(/^---\n([\s\S]+?)\n---\n/)!;
      const parsed = parseArchiveMessagesFromMarkdown(marked.slice(fm[0].length));
      expect(parsed.map(m => m.id)).toEqual(['m1', 'm2']);
      expect(parsed[0].tags).toEqual(['INFO']);
      // l'autre clé n'est pas touchée
      expect(await readFile(path.join(archiveDir, otherName), 'utf8')).toBe('contenu autre clé');
      // read_archive relit l'archive rejouée : les messages d'origine, inchangés
      const readBack = await roosyncDashboard({ action: 'read_archive', type: 'workspace', archiveFile: name });
      expect(readBack.success).toBe(true);
      const readMessages = (readBack as unknown as { archiveData: { messages: IntercomMessage[] } }).archiveData.messages;
      expect(readMessages.map(m => m.id)).toEqual(['m1', 'm2']);
      expect(readMessages[0].content).toContain('MARQUEUR-PASSE-RATEE-5015');
      expect(readMessages[0].tags).toEqual(['INFO']);

      // Idempotence : déjà marquée → aucun nouvel appel LLM, aucune réécriture.
      const promptsAfterFirst = llm.summaryPrompts.length;
      const second = await replayFallbackArchiveSummaries(KEY, { passDeadlineMs: Date.now() + 60000 });
      expect(second.replayed).toEqual([]);
      expect(second.failed).toEqual([]);
      expect(llm.summaryPrompts.length).toBe(promptsAfterFirst);
      expect(await readFile(path.join(archiveDir, name), 'utf8')).toBe(marked);
    });

    it('(r3b) LLM en échec → failed, fichier inchangé', async () => {
      llm.down = true;
      const name = `${KEY}-2026-12-23T05-10-00-fallback.md`;
      const original = fallbackArchiveContent(KEY, [msg('m1', 'message')]);
      await writeFile(path.join(archiveDir, name), original, 'utf8');
      const outcome = await replayFallbackArchiveSummaries(KEY, { passDeadlineMs: Date.now() + 60000 });
      expect(outcome.replayed).toEqual([]);
      expect(outcome.failed).toHaveLength(1);
      expect(outcome.failed[0].archive).toBe(name);
      expect(outcome.failed[0].reason).toMatch(/^llm:/);
      expect(await readFile(path.join(archiveDir, name), 'utf8')).toBe(original);
    });

    it('(r3d) lecture partielle — en-tête à 5 messages, corps à 2 → aucun appel LLM, fichier inchangé octet pour octet', async () => {
      const name = `${KEY}-2026-12-23T05-10-00-fallback.md`;
      const declared5 = fallbackArchiveContent(KEY, [msg('m1', 'message 1'), msg('m2', 'message 2')])
        .replace('messageCount: 2', 'messageCount: 5');
      const original = Buffer.from(declared5, 'utf8');
      await writeFile(path.join(archiveDir, name), original);
      const outcome = await replayFallbackArchiveSummaries(KEY, { passDeadlineMs: Date.now() + 60000 });
      expect(outcome.replayed).toEqual([]);
      expect(outcome.failed).toEqual([{ archive: name, reason: 'partial-read:2/5' }]);
      expect(llm.summaryPrompts.length).toBe(0);
      expect(await readFile(path.join(archiveDir, name))).toEqual(original);
      expect(Buffer.compare(await readFile(path.join(archiveDir, name)), original)).toBe(0);
    });

    it('(r3g) réserve cloud explicite plus grande que le reste de passe → refus avant tout appel, fichier inchangé (#2485)', async () => {
      // Ce que voit un siège dont le .env fixe CONDENSE_CLOUD_RESERVE_MS : la passe garde
      // 60 s, la réserve en réclame 75 (#3962 piste 2) — le primaire ne démarre pas, et
      // sans tiers cloud l'archive n'est pas résumée. D'où l'effacement du beforeEach.
      process.env.CONDENSE_CLOUD_RESERVE_MS = '75000';
      const name = `${KEY}-2026-12-23T05-10-00-fallback.md`;
      const original = fallbackArchiveContent(KEY, [msg('m1', 'message')]);
      await writeFile(path.join(archiveDir, name), original, 'utf8');
      const outcome = await replayFallbackArchiveSummaries(KEY, { passDeadlineMs: Date.now() + 60000 });
      expect(outcome).toEqual({
        replayed: [],
        failed: [{ archive: name, reason: 'llm:budget-exhausted' }],
      });
      expect(llm.summaryPrompts.length).toBe(0);
      expect(await readFile(path.join(archiveDir, name), 'utf8')).toBe(original);
    });

    it('(r3e) archive déjà résumée par backfill_fallback_summaries.py (`backfilledAt`) → sautée, fichier inchangé', async () => {
      const name = `${KEY}-2026-12-23T05-10-00-fallback.md`;
      const backfilled = fallbackArchiveContent(KEY, [msg('m1', 'message')])
        .replace('llmGenerated: false', "llmGenerated: false\nbackfilledAt: '2026-12-22T10:00:00.000Z'");
      await writeFile(path.join(archiveDir, name), backfilled, 'utf8');
      const outcome = await replayFallbackArchiveSummaries(KEY, { passDeadlineMs: Date.now() + 60000 });
      expect(outcome).toEqual({ replayed: [], failed: [] });
      expect(llm.summaryPrompts.length).toBe(0);
      expect(await readFile(path.join(archiveDir, name), 'utf8')).toBe(backfilled);
    });

    it('(r3f) budget illisible → la limite par défaut de 120 000 ms s’applique', () => {
      expect(resolveFallbackReplayBudgetMs('abc')).toBe(120000);
      expect(resolveFallbackReplayBudgetMs(undefined)).toBe(120000);
      expect(resolveFallbackReplayBudgetMs('')).toBe(120000);
      expect(resolveFallbackReplayBudgetMs('0')).toBe(120000);
      expect(resolveFallbackReplayBudgetMs('-5')).toBe(120000);
      expect(resolveFallbackReplayBudgetMs('5000')).toBe(5000);
    });

    it('(r3c) deadline déjà passée → deadlineReached, rien d’écrit', async () => {
      const name = `${KEY}-2026-12-23T05-10-00-fallback.md`;
      const original = fallbackArchiveContent(KEY, [msg('m1', 'message')]);
      await writeFile(path.join(archiveDir, name), original, 'utf8');
      const outcome = await replayFallbackArchiveSummaries(KEY, { passDeadlineMs: Date.now() - 1 });
      expect(outcome).toEqual({ replayed: [], failed: [], deadlineReached: true });
      expect(await readFile(path.join(archiveDir, name), 'utf8')).toBe(original);
      expect(llm.summaryPrompts.length).toBe(0);
    });
  });

  describe('end-to-end — passe ratée puis passe réussie', { timeout: 90000 }, () => {
    async function appendFiller(tag: string): Promise<void> {
      const filler = 'x'.repeat(900);
      for (let i = 0; i < 40; i++) {
        await roosyncDashboard({
          action: 'append',
          type: 'workspace',
          content: `Message ${tag} ${i}: ${filler}`,
          tags: ['INFO'],
        });
      }
    }

    async function crossThreshold(estimatedBefore: number, tag: string) {
      const PREEMPTIVE_THRESHOLD = Math.floor(50 * 1024 * 0.92);
      const fill = Math.max(400, PREEMPTIVE_THRESHOLD - estimatedBefore + 150);
      return roosyncDashboard({
        action: 'append',
        type: 'workspace',
        content: `Final ${tag}: ${'y'.repeat(fill)}`,
        tags: ['INFO'],
      });
    }

    it('(r4) l’archive fallback de la passe ratée reçoit le résumé de la passe réussie suivante', async () => {
      process.env.ROOSYNC_MACHINE_ID = 'test-machine';
      process.env.ROOSYNC_WORKSPACE_ID = 'test-workspace';
      process.env.DASHBOARD_CONDENSE_STATUS_MODE = 'always';
      process.env.CONDENSE_DETACHED = '0';
      delete process.env.OPENAI_API_KEY;
      delete process.env.OPENAI_BASE_URL;
      delete process.env.OPENAI_CHAT_MODEL_ID;
      delete process.env.EMBEDDING_API_KEY;
      delete process.env.EMBEDDING_API_BASE_URL;
      await resetPgMocks();

      const writeResult = await roosyncDashboard({
        action: 'write',
        type: 'workspace',
        content: 'STATUT INITIAL #5015',
        createIfNotExists: true,
      });
      expect(writeResult.success).toBe(true);
      const key = writeResult.key;

      // ── Passe 1 (RATÉE) : LLM injoignable → archive `-fallback.md` sans résumé ──
      llm.down = true;
      await roosyncDashboard({
        action: 'append',
        type: 'workspace',
        content: 'MARQUEUR-PASSE-RATEE-5015 — message archivé par la passe ratée',
        tags: ['INFO'],
      });
      await appendFiller('P1');
      let estimated = 200 + Buffer.byteLength('STATUT INITIAL #5015', 'utf8')
        + 110 + Buffer.byteLength('MARQUEUR-PASSE-RATEE-5015 — message archivé par la passe ratée', 'utf8');
      const filler = 'x'.repeat(900);
      for (let i = 0; i < 40; i++) estimated += 110 + Buffer.byteLength(`Message P1 ${i}: ${filler}`, 'utf8');
      const pass1 = await crossThreshold(estimated, 'P1');
      expect(pass1.success).toBe(true);

      const archivesAfter1 = await readdir(archiveDir);
      const fallbackNames = archivesAfter1.filter(n => n.startsWith(`${key}-`) && n.endsWith('-fallback.md'));
      expect(fallbackNames).toHaveLength(1);
      const fallbackPath = path.join(archiveDir, fallbackNames[0]);
      const fbAfter1 = await readFile(fallbackPath, 'utf8');
      expect(fbAfter1).toContain('MARQUEUR-PASSE-RATEE-5015');
      expect(fbAfter1).not.toMatch(/^summaryReplayedAt:/m);
      expect(fbAfter1).not.toContain('## Résumé rejoué (#5015');

      // ── Passe 2 (RÉUSSIE) : LLM rétabli → condensation, puis rejeu du résumé ──
      llm.down = false;
      resetCondenseCircuitBreaker();
      await appendFiller('P2');
      // Calibré sur le contenu réellement sur disque : le dashboard vivant a
      // été tronqué à la passe 1 et la boucle de remplissage a pu le faire
      // franchir déjà — un append final complète le franchissement sinon.
      const livePath = path.join(tmpDir, 'dashboards', `${key}.md`);
      const pass2 = await crossThreshold(Buffer.byteLength(await readFile(livePath, 'utf8'), 'utf8'), 'P2');
      expect(pass2.success).toBe(true);

      // L'archive fallback porte maintenant le résumé rejoué…
      const fbAfter2 = await readFile(fallbackPath, 'utf8');
      expect(fbAfter2).toMatch(/^summaryReplayedAt:/m);
      const idxSummary = fbAfter2.indexOf('## Résumé rejoué (#5015,');
      const idxStatut = fbAfter2.indexOf('## Statut avant condensation');
      expect(idxSummary).toBeGreaterThan(0);
      expect(idxSummary).toBeLessThan(idxStatut);
      // …qui COUVRE le message de la passe ratée (le marqueur n'apparaît que là)
      expect(fbAfter2).toContain('RESUME-REJOUE-5015');
      expect(fbAfter2).toContain('MARQUEUR-PASSE-RATEE-5015');
      const replaySection = fbAfter2.slice(idxSummary, idxStatut);
      expect(replaySection).toContain('RESUME-REJOUE-5015');
      expect(replaySection).toContain('MARQUEUR-PASSE-RATEE-5015');
      // Le rejeu a bien appelé le LLM sur les messages de la passe ratée
      expect(llm.summaryPrompts.some(p => p.includes('MARQUEUR-PASSE-RATEE-5015'))).toBe(true);
      // Une archive ordinaire de la passe réussie est née à côté, sans marque de rejeu
      const archivesAfter2 = await readdir(archiveDir);
      const plainArchives = archivesAfter2.filter(
        n => n.startsWith(`${key}-`) && n.endsWith('.md') && !n.endsWith('-fallback.md')
      );
      expect(plainArchives.length).toBeGreaterThan(0);
    });
  });
});
