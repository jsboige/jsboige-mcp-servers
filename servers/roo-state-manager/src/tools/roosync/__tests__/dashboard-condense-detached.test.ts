/**
 * #4527 — l'append ne bloque plus l'appelant pendant la passe de condensation.
 *
 * Mesuré ai-01 03/11 ~21:0xZ : `elapsedMs: 108505` pour un append dont le
 * message était DÉJÀ persisté (WRITE-FIRST). Le timeout primaire (90 s, KV à
 * 90,1 %) était payé par l'appelant pour un résultat qui n'intéresse que la
 * condensation suivante.
 *
 * Ces tests portent les quatre cas du critère de fermeture :
 *   1. un append qui franchit 92 % rend la main AVANT la fin de la passe ;
 *   2. la passe détachée termine et le dashboard est condensé (`lastCondensedAt`) ;
 *   3. une passe détachée qui échoue laisse le message ET le statut précédent
 *      intacts ;
 *   4. deux franchissements ne lancent pas deux passes en parallèle.
 * Plus le volet secondaire : l'avis de remplissage (85 %) arrive AVANT le 92 %.
 *
 * #4536 (follow-up) — l'échec détaché laisse une trace : le warn porte le diag
 * COMPLET, et l'issue de la dernière passe (ok / error) est retenue par clé et
 * rendue à la lecture/append suivants (`condensationLastOutcome`).
 *
 * NB config : `mockReset: true` (vitest.config.ts) wipe les implémentations
 * posées dans `vi.hoisted` — chaque comportement est ré-armé dans le beforeEach
 * (pattern #2639 lot 2), pas seulement déclaré.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, readFile, readdir, writeFile } from 'fs/promises';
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
  readDashboardSharedLock: vi.fn(),
  fetchArchivedDashboardMessageIds: vi.fn(),
  getDashboardPgReader: vi.fn(),
}));

vi.mock('@/services/unified-store/roosync-dashboard-store', () => ({
  // Gate OFF + PG null : la passe ancre son delta sur le fichier local.
  ...mocks,
}));

// #4608 — spies sur l'état de santé durable de la condensation. La machine à
// états elle-même vit dans condense-health.test.ts ; ici on vérifie le CÂBLAGE :
// tentative marquée au départ de la passe, issue marquée à l'atterrissage,
// passe morte d'un hôte précédent consignée puis relancée au prochain append.
// Mêmes defaults que le module réel sans PG : « pas d'opinion ».
const condenseHealthMocks = vi.hoisted(() => ({
  markCondenseAttempt: vi.fn(async () => {}),
  markCondenseOutcome: vi.fn(async () => {}),
  markCondenseLanding: vi.fn(async () => {}),
  markDeadPassRecovered: vi.fn(async () => {}),
  isDeadPass: vi.fn(() => false),
  readCondenseHealth: vi.fn(async () => null),
  noteOverThreshold: vi.fn(async () => ({ warn: false, hoursOver: 0 })),
  noteLandingSighting: vi.fn(async () => ({ warn: false, lagMinutes: 0, seat: null, passAt: null })),
  condenseStallWarnCooldownMs: vi.fn(() => 6 * 60 * 60 * 1000),
}));
vi.mock('../condense-health.js', () => condenseHealthMocks);

// #4536 — capture du WARN de l'échec détaché : le diag complet doit voyager
// dans le log, pas seulement {key, elapsedMs, error}. `vi.hoisted` car
// `createLogger()` tourne à l'éval de dashboard.ts, avant le corps de ce
// module — un `const` nu serait en TDZ.
const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('@vibesync/core/utils/logger', () => ({
  createLogger: vi.fn(() => ({ info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() })),
}));

// #4536 — injection d'échec ARCHIVE : `writeFile` vers dashboards/archive/
// rejette à la demande. Les échecs LLM sont absorbés en interne par la passe
// (truncation fallback) ; c'est l'erreur d'écriture d'archive qui fait
// sortir `condenseIntercom` par le throw et atteint le catch détaché.
const fsFail = vi.hoisted(() => ({ archiveWriteFails: false, readFails: false }));

// #4527 review (ai-01, 04/11) — point d'injection du test de verrou : chaque
// écriture de dashboard se termine par une copie in-place (staging → copyFile).
// Le test tient OUVERTE celle de la relecture-fusion détachée : c'est la fenêtre
// où un append concurrent pouvait s'intercaler puis être écrasé. `gateAtCall`
// désigne ce numéro d'appel — les DEUX chemins d'écriture comptent (l'append
// incrémental de l'appelant, puis la fusion détachée), donc la copie #1 est
// l'append, la #2 la passe détachée. `copyAfterGateEntered` dit si un autre
// writer a franchi SON écriture pendant que celle-ci est tenue. Désactivé par
// défaut : les autres tests de ce fichier ne voient qu'un passe-plat.
const fsGate = vi.hoisted(() => ({
  enabled: false,
  gateAtCall: 0,
  copyCalls: 0,
  copyAfterGateEntered: false,
  onGatedCopy: null as null | (() => void),
  onCopyAfterGate: null as null | (() => void),
  gatedCopyBarrier: null as null | Promise<void>,
  releaseGated: null as null | (() => void),
}));

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    copyFile: async (
      src: Parameters<typeof actual.copyFile>[0],
      dest: Parameters<typeof actual.copyFile>[1]
    ) => {
      if (fsGate.enabled) {
        fsGate.copyCalls += 1;
        if (fsGate.copyCalls === fsGate.gateAtCall) {
          const barrier = fsGate.gatedCopyBarrier;
          fsGate.onGatedCopy?.();
          if (barrier) await barrier;
        } else if (fsGate.copyCalls > fsGate.gateAtCall) {
          fsGate.copyAfterGateEntered = true;
          fsGate.onCopyAfterGate?.();
        }
      }
      return actual.copyFile(src, dest);
    },
    writeFile: async (
      file: Parameters<typeof actual.writeFile>[0],
      data: Parameters<typeof actual.writeFile>[1],
      options?: Parameters<typeof actual.writeFile>[2]
    ) => {
      if (fsFail.archiveWriteFails && String(file).replace(/\\/g, '/').includes('/archive/')) {
        throw new Error('injected archive write failure (#4536)');
      }
      return actual.writeFile(file, data, options);
    },
    readFile: async (
      file: Parameters<typeof actual.readFile>[0],
      options?: Parameters<typeof actual.readFile>[1]
    ) => {
      // #4131 — le read-back de la moitié fichier doit dégrader en `unknown`
      // (pas d'opinion), jamais faire échouer la passe. Cible : les fichiers
      // dashboards/ hors archive (la passe relit aussi les archives).
      const p = String(file).replace(/\\/g, '/');
      if (fsFail.readFails && p.includes('/dashboards/') && !p.includes('/archive/')) {
        throw new Error('injected read failure (#4131)');
      }
      return actual.readFile(file, options);
    },
  };
});

// Le faux client LLM est PILOTÉ par le test : `llmGate` permet de tenir la
// passe en vol (preuve que l'append n'attend pas), `llmMode` choisit succès ou
// échec de la passe.
let llmGate: Promise<void> | null = null;
let releaseLlmGate: (() => void) | null = null;
let llmMode: 'ok' | 'throw' = 'ok';
let llmCalls = 0;
let llmTimeouts: number[] = []; // #5015 — délai accordé au moteur à chaque appel
const LLM_STATUS = 'STATUT RESUME PAR LLM (#4527)';
// #4434 G7a-3 : la jambe résumé porte le contrat 4 sections ; le même mock
// sert les deux jambes, la réponse résumé doit être conforme pour réussir en
// UN appel (llmCalls === 2 = statut + résumé).
const LLM_SUMMARY = '## Résumé\n\n### Thèmes principaux\n- #4527\n\n### Actions et résultats\n- passe détachée\n\n### Décisions et métriques\n- aucune\n\n### États transverses\n- aucun';

vi.mock('@/services/openai', () => ({
  getChatOpenAIClient: () => ({
    chat: {
      completions: {
        create: async (
          params: { messages: Array<{ role: string; content: string }> },
          options?: { timeout?: number }
        ) => {
          llmCalls += 1;
          llmTimeouts.push(options?.timeout ?? NaN);
          if (llmGate) await llmGate;
          if (llmMode === 'throw') throw new Error('injected primary failure (#4527)');
          const isSummary = (params.messages ?? [])
            .some(m => String(m.content).includes('messages retirés du dashboard à synthétiser'));
          return { choices: [{ message: { content: isSummary ? LLM_SUMMARY : LLM_STATUS } }] };
        },
      },
    },
  }),
  resetChatOpenAIClient: vi.fn(),
  getLLMModelId: () => 'test-model',
  getFallbackChatOpenAIClient: () => null,
  getFallbackLLMModelId: () => 'test-fallback-model',
}));

import { roosyncDashboard, awaitDetachedCondense, resetCondenseCircuitBreaker, resetDetachedCondenseOutcomes, verifyCondenseLanding, condenseStallSighting, condensePassBudgetMs } from '../dashboard.js';

const testTmpBase = path.join(os.tmpdir(), 'dashboard-condense-detached-');
const PREEMPTIVE_THRESHOLD = Math.floor(50 * 1024 * 0.92); // ~46 KB, cf. dashboard.ts

describe('condensation détachée de la réponse d\'append (#4527)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(testTmpBase);
    process.env.ROOSYNC_SHARED_PATH = tmpDir;
    process.env.ROOSYNC_MACHINE_ID = 'test-machine';
    process.env.ROOSYNC_WORKSPACE_ID = 'test-workspace';
    process.env.DASHBOARD_CONDENSE_STATUS_MODE = 'always';
    delete process.env.CONDENSE_DETACHED; // défaut = détaché
    delete process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_BASE_URL;
    delete process.env.OPENAI_CHAT_MODEL_ID;
    delete process.env.EMBEDDING_API_KEY;
    delete process.env.EMBEDDING_API_BASE_URL;
    llmGate = null;
    releaseLlmGate = null;
    llmMode = 'ok';
    llmCalls = 0;
    llmTimeouts = [];
    delete process.env.CONDENSE_PASS_DEADLINE_MS;
    fsFail.archiveWriteFails = false;
    fsFail.readFails = false;
    warn.mockClear();
    // #4536 — le registre des issues détachées est un état de module : sans
    // reset, un test lirait le verdict de la passe du test précédent.
    resetDetachedCondenseOutcomes();
    fsGate.enabled = false;
    fsGate.gateAtCall = 0;
    fsGate.copyCalls = 0;
    fsGate.copyAfterGateEntered = false;
    fsGate.onGatedCopy = null;
    fsGate.onCopyAfterGate = null;
    fsGate.gatedCopyBarrier = null;
    fsGate.releaseGated = null;
    // Le disjoncteur est de l'état MODULE : un test d'échec le laisserait ouvert
    // pour les suivants (passe primaire sautée → 0 appel LLM au lieu de 2).
    resetCondenseCircuitBreaker();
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
    mocks.readDashboardSharedLock.mockResolvedValue(null);
    mocks.fetchArchivedDashboardMessageIds.mockResolvedValue(null);
    mocks.getDashboardPgReader.mockReturnValue(null);
    // #4608 — re-arm des spies condense-health (mockReset wipe les impls des
    // vi.hoisted, pattern du fichier) : defaults = dégradation sans PG.
    condenseHealthMocks.markCondenseAttempt.mockReset();
    condenseHealthMocks.markCondenseAttempt.mockResolvedValue(undefined);
    condenseHealthMocks.markCondenseOutcome.mockReset();
    condenseHealthMocks.markCondenseOutcome.mockResolvedValue(undefined);
    condenseHealthMocks.markCondenseLanding.mockReset();
    condenseHealthMocks.markCondenseLanding.mockResolvedValue(undefined);
    condenseHealthMocks.markDeadPassRecovered.mockReset();
    condenseHealthMocks.markDeadPassRecovered.mockResolvedValue(undefined);
    condenseHealthMocks.isDeadPass.mockReset();
    condenseHealthMocks.isDeadPass.mockReturnValue(false);
    condenseHealthMocks.readCondenseHealth.mockReset();
    condenseHealthMocks.readCondenseHealth.mockResolvedValue(null);
    condenseHealthMocks.noteOverThreshold.mockReset();
    condenseHealthMocks.noteOverThreshold.mockResolvedValue({ warn: false, hoursOver: 0 });
    condenseHealthMocks.condenseStallWarnCooldownMs.mockReset();
    condenseHealthMocks.condenseStallWarnCooldownMs.mockReturnValue(6 * 60 * 60 * 1000);
  });

  afterEach(async () => {
    // Ne jamais laisser une passe en vol franchir l'afterEach : le gate est
    // relâché puis la passe attendue, sinon la suppression du tmpDir course
    // les écritures de la condensation (flake d'ordre, pas de logique).
    if (releaseLlmGate) {
      llmMode = 'ok';
      releaseLlmGate();
      releaseLlmGate = null;
    }
    // Même contrat pour le gate fs : un test qui expire en le tenant laisserait
    // le verrou de clé armé pour le suivant (la clé est la même d'un test à
    // l'autre) — la cascade transforme un rouge en deux.
    if (fsGate.releaseGated) {
      fsGate.enabled = false;
      fsGate.releaseGated();
      fsGate.releaseGated = null;
    }
    await rm(tmpDir, { recursive: true, force: true });
    delete process.env.ROOSYNC_SHARED_PATH;
    delete process.env.ROOSYNC_MACHINE_ID;
    delete process.env.ROOSYNC_WORKSPACE_ID;
    delete process.env.DASHBOARD_CONDENSE_STATUS_MODE;
    delete process.env.CONDENSE_DETACHED;
    delete process.env.CONDENSE_PASS_DEADLINE_MS;
  });

  function getDashboardFilePath(key: string): string {
    return path.join(tmpDir, 'dashboards', `${key}.md`);
  }

  async function readStatusSection(key: string): Promise<string> {
    const content = await readFile(getDashboardFilePath(key), 'utf8');
    const match = content.match(/## Status\n\n([\s\S]*?)\n\n## Intercom/);
    return match ? match[1] : '(section Status introuvable)';
  }

  /** Le message survit-il, dans la vue vivante OU dans une archive ? */
  async function messageSurvivesAnywhere(token: string): Promise<boolean> {
    const dashboardsDir = path.join(tmpDir, 'dashboards');
    const entries = await readdir(dashboardsDir, { recursive: true, withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const full = path.join(entry.parentPath ?? (entry as unknown as { path: string }).path, entry.name);
      const content = await readFile(full, 'utf8').catch(() => '');
      if (content.includes(token)) return true;
    }
    return false;
  }

  /** Remplit SOUS le seuil 92 %, pour que l'append final soit celui qui franchit. */
  async function populateBelowThreshold(): Promise<{ key: string; status: string }> {
    const status = 'STATUT INITIAL #4527';
    const writeResult = await roosyncDashboard({
      action: 'write',
      type: 'workspace',
      content: status,
      createIfNotExists: true,
    });
    const key = writeResult.key;
    for (let i = 0; i < 40; i++) {
      await roosyncDashboard({
        action: 'append',
        type: 'workspace',
        content: `Message ${i}: ${'x'.repeat(900)}`,
        tags: ['INFO'],
      });
    }
    return { key, status };
  }

  /** Taille du dernier append qui fait franchir le seuil de condensation. */
  function crossingContent(status: string, token: string): string {
    const statusLen = Buffer.byteLength(status, 'utf8');
    let estimated = 200 + statusLen;
    for (let i = 0; i < 40; i++) {
      estimated += 110 + Buffer.byteLength(`Message ${i}: ${'x'.repeat(900)}`, 'utf8');
    }
    const fill = Math.max(400, PREEMPTIVE_THRESHOLD - estimated + 150);
    return `${token}: ${'y'.repeat(fill)}`;
  }

  it('#5015 — budget de passe : 420 s détachée, 165 s quand un appelant attend, valeur explicite prioritaire', () => {
    expect(condensePassBudgetMs()).toBe(420000);
    process.env.CONDENSE_DETACHED = '0';
    expect(condensePassBudgetMs()).toBe(165000);
    process.env.CONDENSE_PASS_DEADLINE_MS = '50000';
    expect(condensePassBudgetMs()).toBe(50000);
    delete process.env.CONDENSE_DETACHED;
    expect(condensePassBudgetMs()).toBe(50000);
    process.env.CONDENSE_PASS_DEADLINE_MS = 'illisible';
    expect(condensePassBudgetMs()).toBe(420000);
  });

  it('#5015 — une passe détachée ne dépasse pas le TTL du verrou de condensation du siège', async () => {
    process.env.CONDENSE_LOCK_TTL_MS = '180000'; // lu au chargement du module
    vi.resetModules();
    try {
      const fresh = await import('../dashboard.js');
      expect(fresh.condensePassBudgetMs()).toBe(180000);
    } finally {
      delete process.env.CONDENSE_LOCK_TTL_MS;
      vi.resetModules();
    }
  });

  it.each([
    { mode: 'détachée', detached: undefined, min: 300000, max: 420000 },
    { mode: 'synchrone', detached: '0', min: 80000, max: 165000 },
  ])('#5015 — passe $mode : le moteur local reçoit le délai de SA voie', async ({ detached, min, max }) => {
    const { key, status } = await populateBelowThreshold();
    if (detached !== undefined) process.env.CONDENSE_DETACHED = detached;
    await roosyncDashboard({
      action: 'append', type: 'workspace', content: crossingContent(status, 'APPEND-BUDGET-5015'), tags: ['INFO'],
    });
    await awaitDetachedCondense(key);

    expect(llmTimeouts).toHaveLength(2); // statut + résumé
    for (const granted of llmTimeouts) {
      expect(granted).toBeGreaterThan(min);
      expect(granted).toBeLessThanOrEqual(max);
    }
  });

  it('rend la main avant la fin de la passe, puis condense (critère de fermeture)', async () => {
    const { key, status } = await populateBelowThreshold();
    const token = 'APPEND-CROISEMENT-4527';

    // La passe ne peut pas finir : le gate LLM est fermé. Un append synchrone
    // ne rendrait donc jamais la main — c'est le témoin négatif du test.
    llmGate = new Promise<void>(resolve => { releaseLlmGate = resolve; });

    const startedAt = Date.now();
    const result = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: crossingContent(status, token),
      tags: ['INFO'],
    });
    const elapsedMs = Date.now() - startedAt;

    expect(result.success).toBe(true);
    expect(result.condensationDeferred).toBe(true);
    expect(elapsedMs).toBeLessThan(5000); // critère de fermeture : < 5 s
    // Le message est déjà lisible AVANT que la passe ait produit quoi que ce soit.
    expect(await messageSurvivesAnywhere(token)).toBe(true);

    // …et la passe, une fois débloquée, condense bien le dashboard.
    llmMode = 'ok';
    releaseLlmGate?.();
    releaseLlmGate = null;
    await awaitDetachedCondense(key);

    expect(llmCalls).toBeGreaterThan(0);
    const finalStatus = await readStatusSection(key);
    expect(finalStatus).toContain(LLM_STATUS);
    expect(await messageSurvivesAnywhere(token)).toBe(true);
  });

  it('n\'entame pas la condensation alors que le seuil n\'est pas franchi', async () => {
    const { key } = await populateBelowThreshold();
    const result = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: 'petit message sous le seuil',
      tags: ['INFO'],
    });

    expect(result.success).toBe(true);
    expect(result.condensationDeferred).toBeUndefined();
    expect(result.condensed).toBe(false);
    await awaitDetachedCondense(key);
    expect(llmCalls).toBe(0);
  });

  it('laisse le message et le statut précédent intacts quand la passe détachée échoue', async () => {
    const { key, status } = await populateBelowThreshold();
    const token = 'APPEND-ECHEC-4527';
    llmMode = 'throw';

    const result = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: crossingContent(status, token),
      tags: ['INFO'],
    });
    expect(result.success).toBe(true);
    expect(result.condensationDeferred).toBe(true);

    await awaitDetachedCondense(key);

    // Aucune perte : le message neuf est là, et le statut métier précédent
    // n'a pas été remplacé par un artefact d'échec du modèle.
    expect(await messageSurvivesAnywhere(token)).toBe(true);
    // Le statut précédent survit : la passe en échec ne substitue pas un
    // résumé LLM, elle ajoute au plus le bandeau de repli #3962 au-dessus.
    const finalStatus = await readStatusSection(key);
    expect(finalStatus).toContain(status);
    expect(finalStatus).not.toContain(LLM_STATUS);
  });

  // ─── #5359 — un lock-held se qualifie, et ne reste jamais silencieux ────────
  //
  // Le 12/12 (roo-extensions#5359), `workspace-roo-extensions` est resté à 126 %
  // du plafond dur derrière un verrou de 728 s sans que la réponse dise si son
  // détenteur vivait, ni si le verrou avait dépassé la borne à laquelle il doit
  // être repris.

  it("#5359 lock-held d'un détenteur ÉTRANGER au-delà de la borne de reprise → condensationStallLockPastBound + le verdict de vie", async () => {
    const { key, status } = await populateBelowThreshold();

    mocks.acquireDashboardSharedLock.mockImplementation(
      async (_lockKey: string, _holder: string, _ttl: number, opts?: { holderLiveness?: string }) => {
        if (opts) opts.holderLiveness = 'alive';
        return 'held';
      }
    );
    const acquiredAt = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    mocks.readDashboardSharedLock.mockResolvedValue({
      holder: { machineId: 'myia-web2', workspace: 'roo-extensions', pid: 15972, acquiredAt },
      acquiredAt,
      ageMs: 24 * 3600 * 1000,
    });

    const res = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: crossingContent(status, 'PAST-BOUND-5359'),
      tags: ['INFO'],
    });

    expect(res.success).toBe(true);
    expect(res.condensationStalled).toBe('lock-held');
    expect(res.condensationStallLockPastBound).toBe(true);
    expect(res.condensationStallLockHolderLiveness).toBe('alive');
    expect(res.condensationStallLockOwnPass).toBeUndefined();
    expect(res.condensationLockReclaimed).toBeUndefined();
    expect(res.message).toContain('au-delà de la borne de reprise');
  });

  it("#5359 lock-held SOUS la borne → un stall ordinaire : pas de PastBound, le verdict quand même", async () => {
    const { key, status } = await populateBelowThreshold();

    mocks.acquireDashboardSharedLock.mockImplementation(
      async (_lockKey: string, _holder: string, _ttl: number, opts?: { holderLiveness?: string }) => {
        if (opts) opts.holderLiveness = 'unknown';
        return 'held';
      }
    );
    const acquiredAt = new Date(Date.now() - 60_000).toISOString();
    mocks.readDashboardSharedLock.mockResolvedValue({
      holder: { machineId: 'myia-web2', workspace: 'roo-extensions', pid: 15972, acquiredAt },
      acquiredAt,
      ageMs: 60_000,
    });

    const res = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: crossingContent(status, 'WITHIN-BOUND-5359'),
      tags: ['INFO'],
    });

    expect(res.condensationStalled).toBe('lock-held');
    expect(res.condensationStallLockPastBound).toBeUndefined();
    expect(res.condensationStallLockHolderLiveness).toBe('unknown');
    expect(res.message).not.toContain('au-delà de la borne de reprise');
  });

  it("#5359 lock-held mais PG sans row lisible → PastBound absent (on ne dit pas ce qu'on n'a pas mesuré)", async () => {
    const { key, status } = await populateBelowThreshold();

    mocks.acquireDashboardSharedLock.mockResolvedValue('held');
    // Le layer fichier a dit lock-held ; PG, lui, ne rend aucune row.
    mocks.readDashboardSharedLock.mockResolvedValue(null);

    const res = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: crossingContent(status, 'NO-ROW-5359'),
      tags: ['INFO'],
    });

    expect(res.condensationStalled).toBe('lock-held');
    expect(res.condensationStallLockPastBound).toBeUndefined();
    expect(res.condensationStallLockHolderLiveness).toBeUndefined();
  });

  it("#5359 la row d'un détenteur MORT est reprise : la passe part, et la réponse le dit (condensationLockReclaimed)", async () => {
    const { key, status } = await populateBelowThreshold();

    mocks.acquireDashboardSharedLock.mockImplementation(
      async (_lockKey: string, _holder: string, _ttl: number, opts?: { holderLiveness?: string }) => {
        if (opts) opts.holderLiveness = 'gone';
        return 'acquired';
      }
    );

    const res = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: crossingContent(status, 'RECLAIM-5359'),
      tags: ['INFO'],
    });

    expect(res.success).toBe(true);
    expect(res.condensationStalled).toBeUndefined();
    expect(res.condensationDeferred).toBe(true);
    expect(res.condensationLockReclaimed).toBe(true);

    await awaitDetachedCondense(key);
  });

  it('deux franchissements ne lancent pas deux passes en parallèle', async () => {
    const { key, status } = await populateBelowThreshold();

    llmGate = new Promise<void>(resolve => { releaseLlmGate = resolve; });

    const first = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: crossingContent(status, 'PREMIER-4527'),
      tags: ['INFO'],
    });
    expect(first.condensationDeferred).toBe(true);

    // Le verrou est tenu par la passe en vol : le second franchissement doit
    // s'arrêter au verrou, pas ouvrir une seconde passe.
    const second = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: crossingContent(status, 'SECOND-4527'),
      tags: ['INFO'],
    });
    expect(second.condensationDeferred).toBeUndefined();
    expect(second.condensationStalled).toBe('lock-held');
    // #4527 review — un lock-held causé par NOTRE passe détachée est un état
    // nominal, pas un stall étranger : la réponse le qualifie (télémétrie, sans
    // épingler d'âge ni de durée).
    expect(second.condensationStallLockOwnPass).toBe(true);
    expect(second.message).toContain('passe détachée de CE process');

    llmMode = 'ok';
    releaseLlmGate?.();
    releaseLlmGate = null;
    await awaitDetachedCondense(key);

    // Deux appels LLM = UNE passe (statut + résumé en parallèle), pas deux.
    expect(llmCalls).toBe(2);
  });

  it('l\'écriture détachée ré-entre dans le verrou de clé : un append concurrent ne peut pas être écrasé', async () => {
    const { key, status } = await populateBelowThreshold();
    const tokenB = 'APPEND-CONCURRENT-4527';

    let enteredGatedCopy!: () => void;
    const gatedCopyEntered = new Promise<void>(resolve => { enteredGatedCopy = resolve; });
    let enteredCopyAfterGate!: () => void;
    const copyAfterGateEntered = new Promise<void>(resolve => { enteredCopyAfterGate = resolve; });
    let releaseGatedCopy!: () => void;
    const gatedCopyBarrier = new Promise<void>(resolve => { releaseGatedCopy = resolve; });

    // Copie #1 = l'écriture incrémentale de l'append A (celle qui rend la main à
    // l'appelant) ; copie #2 = l'écriture FUSIONNÉE de la passe détachée, celle
    // qu'on tient ouverte pour ouvrir la fenêtre de course.
    fsGate.enabled = true;
    fsGate.gateAtCall = 2;
    fsGate.copyCalls = 0;
    fsGate.copyAfterGateEntered = false;
    fsGate.onGatedCopy = enteredGatedCopy;
    fsGate.onCopyAfterGate = enteredCopyAfterGate;
    fsGate.gatedCopyBarrier = gatedCopyBarrier;
    fsGate.releaseGated = releaseGatedCopy;

    // A franchit le seuil : sa passe détachée part, et va jusqu'à l'écriture
    // finale (relecture-fusion faite, copyFile en vol).
    const a = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: crossingContent(status, 'A-VERROU-4527'),
      tags: ['INFO'],
    });
    expect(a.condensationDeferred).toBe(true);
    await gatedCopyEntered;

    // B arrive pendant cette écriture. Sous le verrou de clé il doit ATTENDRE —
    // sans lui, il franchit sa propre copyFile sur une vue antérieure à la fusion
    // et son message est ensuite écrasé (la course reproduite par Hermes).
    const bPromise = roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: `B ${tokenB} ${'w'.repeat(800)}`,
      tags: ['INFO'],
    });
    // Témoin négatif : sous le verrou, B n'entre JAMAIS dans son écriture ; sans
    // le verrou il y entre en quelques millisecondes. La course est bornée des
    // deux côtés (signal positif vs délai), pas par un sleep nu.
    const outcome = await Promise.race([
      copyAfterGateEntered.then(() => 'entered' as const),
      new Promise<'not-entered'>(resolve => setTimeout(() => resolve('not-entered'), 300)),
    ]);
    expect(outcome).toBe('not-entered');

    releaseGatedCopy();
    fsGate.releaseGated = null;
    const b = await bPromise;
    await awaitDetachedCondense(key);

    expect(b.success).toBe(true);
    expect(await messageSurvivesAnywhere(tokenB)).toBe(true);
  });

  it('signale le remplissage avant le seuil de condensation (avis 85 %)', async () => {
    const { status } = await populateBelowThreshold();

    // Calibrage sur l'ESTIMÉ (200 + statut + Σ(110 + contenu)) comme le gate
    // needsCondense, pour atterrir entre 85 % et 92 % — sans condensation.
    const statusLen = Buffer.byteLength(status, 'utf8');
    let estimated = 200 + statusLen;
    for (let i = 0; i < 40; i++) {
      estimated += 110 + Buffer.byteLength(`Message ${i}: ${'x'.repeat(900)}`, 'utf8');
    }
    const warnThreshold = Math.floor(50 * 1024 * 0.85);
    const fill = Math.max(100, warnThreshold - estimated + 200);
    expect(estimated + 110 + Buffer.byteLength(`PRE-SEUIL: ${'z'.repeat(fill)}`, 'utf8'))
      .toBeLessThan(PREEMPTIVE_THRESHOLD);

    const result = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: `PRE-SEUIL: ${'z'.repeat(fill)}`,
      tags: ['INFO'],
    });

    expect(result.success).toBe(true);
    expect(result.warning).toContain('#4527');
    expect(result.warning).toContain('seuil d\'avis');
    expect(result.condensed).toBe(false);
    expect(result.condensationDeferred).toBeUndefined();
  });

  it('rend l\'issue de la passe ok à la lecture ET à l\'append suivants (#4536)', async () => {
    const { key, status } = await populateBelowThreshold();

    const a = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: crossingContent(status, 'SUCCES-ISSUE-4536'),
      tags: ['INFO'],
    });
    expect(a.condensationDeferred).toBe(true);
    // Au départ de la passe : son issue n'existe pas encore — rien de retenu.
    expect(a.condensationLastOutcome).toBeUndefined();

    await awaitDetachedCondense(key);

    const read = await roosyncDashboard({ action: 'read', type: 'workspace', section: 'status' });
    expect(read.condensationLastOutcome).toMatchObject({
      outcome: 'ok',
      diag: {
        phase: 'post-append',
        outcome: 'condensed',
      },
    });
    expect(read.condensationLastOutcome!.diag.archivedMessageCount).toBeGreaterThan(0);
    expect(read.condensationLastOutcome!.diag.llm).toBeDefined();
    expect(Number.isNaN(Date.parse(read.condensationLastOutcome!.finishedAt))).toBe(false);

    // Même verdict depuis l'append suivant de la même clé.
    const b = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: 'petit message après la passe',
      tags: ['INFO'],
    });
    expect(b.condensationLastOutcome).toMatchObject({ outcome: 'ok' });
  });

  it('journalise le diag COMPLET au warn d\'échec — le mutant « diag retiré du log » rougit (#4536)', async () => {
    const { key, status } = await populateBelowThreshold();
    const token = 'ECHEC-DIAG-4536';
    // Les échecs LLM sont absorbés (truncation fallback) : c'est l'écriture
    // d'archive qui fait sortir condenseIntercom par le throw et atteint le
    // catch détaché.
    fsFail.archiveWriteFails = true;

    const result = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: crossingContent(status, token),
      tags: ['INFO'],
    });
    expect(result.condensationDeferred).toBe(true);
    await awaitDetachedCondense(key);

    const failWarn = warn.mock.calls.find(([m]) => String(m).includes('Detached condensation failed'));
    expect(failWarn).toBeDefined();
    const meta = failWarn![1] as Record<string, unknown>;
    expect(meta.key).toBe(key);
    expect(meta.error).toBe('injected archive write failure (#4536)');
    // Le diag complet voyage dans le warn : sans ce champ, l'échec ne disait
    // rien de sa cause (jambe LLM, tentatives, durée de la passe).
    expect(meta.diag).toMatchObject({
      phase: 'post-append',
      outcome: 'llm-failed-injected',
    });
    expect(typeof (meta.diag as Record<string, unknown>).elapsedMs).toBe('number');
    expect((meta.diag as Record<string, unknown>).llm).toBeDefined();
    expect(typeof meta.elapsedMs).toBe('number');

    // Aucune perte : le message et le statut précédent survivent à l'échec.
    expect(await messageSurvivesAnywhere(token)).toBe(true);
    expect(await readStatusSection(key)).toContain(status);
  });

  it('rend l\'issue error à la lecture suivante quand la passe détachée échoue (#4536)', async () => {
    const { key, status } = await populateBelowThreshold();
    fsFail.archiveWriteFails = true;

    await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: crossingContent(status, 'ECHEC-ISSUE-4536'),
      tags: ['INFO'],
    });
    await awaitDetachedCondense(key);

    const read = await roosyncDashboard({ action: 'read', type: 'workspace', section: 'status' });
    expect(read.condensationLastOutcome).toMatchObject({
      outcome: 'error',
      error: 'injected archive write failure (#4536)',
      diag: {
        phase: 'post-append',
        outcome: 'llm-failed-injected',
      },
    });
  });

  it('marque la tentative au départ de la passe et l\'issue ok à l\'atterrissage (#4608)', async () => {
    const { key, status } = await populateBelowThreshold();

    const a = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: crossingContent(status, 'SANTE-4608-OK'),
      tags: ['INFO'],
    });
    expect(a.condensationDeferred).toBe(true);
    // La tentative est déjà visible à l'instant où l'append rend la main :
    // tout hôte qui touche la clé pendant le vol de la passe sait qu'elle est
    // vivante (et peut, plus tard, dire qu'elle est morte).
    expect(condenseHealthMocks.markCondenseAttempt).toHaveBeenCalledWith(key, expect.stringMatching(/\S/));

    await awaitDetachedCondense(key);

    expect(condenseHealthMocks.markCondenseOutcome).toHaveBeenCalledWith(key, 'ok', expect.stringMatching(/\S/));
    // #4131 — le read-back de la moitié fichier voit le tampon frais que la
    // passe VIENT d'écrire dans le tmpDir (fs réel du harnais) → landed, avec
    // le siège qui a vérifié. `ok` seul ne prouvait pas que le fichier avait
    // suivi (mesuré 09/11 : global ok@07:38Z, fichier lastCondensedAt 00:52Z).
    expect(condenseHealthMocks.markCondenseLanding).toHaveBeenCalledWith(key, 'landed', expect.stringMatching(/\S/));
  });

  it('marque l\'issue error durablement quand la passe détachée échoue (#4608)', async () => {
    const { key, status } = await populateBelowThreshold();
    fsFail.archiveWriteFails = true;

    await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: crossingContent(status, 'SANTE-4608-ERR'),
      tags: ['INFO'],
    });
    await awaitDetachedCondense(key);

    // L'échec doit survivre au process qui l'a lancé — c'est le cœur de #4608
    // (`detachedCondenseOutcomes` in-process ne le voyait pas).
    expect(condenseHealthMocks.markCondenseOutcome).toHaveBeenCalledWith(key, 'error', expect.stringMatching(/\S/));
  });

  it('consigne puis relance au prochain append une passe morte d\'un hôte précédent (#4608)', async () => {
    const { key, status } = await populateBelowThreshold();
    // Un hôte précédent est mort en plein vol : sa marque `attempting` dépasse
    // l'horizon de passe morte (30 min). Mesuré en prod 08/11 : la seule trace
    // était la ligne de verrou PG orpheline — aucune reprise automatique.
    condenseHealthMocks.readCondenseHealth.mockResolvedValue({
      lastAttemptAt: new Date(Date.now() - 31 * 60_000).toISOString(),
      lastOutcome: 'attempting',
      lastSuccessAt: null,
      overThresholdSince: null,
      lastWarnAt: null,
    });
    condenseHealthMocks.isDeadPass.mockReturnValue(true);

    const a = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: crossingContent(status, 'SANTE-4608-DEAD'),
      tags: ['INFO'],
    });
    expect(a.condensationDeferred).toBe(true);
    // La mort est consignée (visible pour les opérateurs), puis la nouvelle
    // passe part normalement — la relance EST la passe de cet append.
    expect(condenseHealthMocks.markDeadPassRecovered).toHaveBeenCalledWith(key);
    expect(condenseHealthMocks.markCondenseAttempt).toHaveBeenCalledWith(key, expect.stringMatching(/\S/));

    await awaitDetachedCondense(key);
    expect(condenseHealthMocks.markCondenseOutcome).toHaveBeenCalledWith(key, 'ok', expect.stringMatching(/\S/));
  });

  it('contrôle d\'atterrissage unitaire : le prédicat lit la moitié fichier seule (#4131)', async () => {
    const { key, status } = await populateBelowThreshold();
    await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: crossingContent(status, 'VERIFY-LANDING-4131'),
      tags: ['INFO'],
    });
    await awaitDetachedCondense(key);
    // La passe vient d'écrire le fichier : un tampon de passe PLUS ANCIEN (une
    // collision gagnée par une condensation concurrente) et plus récent que
    // l'an 2000 voient tous deux « landed » ; un tampon futur → stale.
    expect(await verifyCondenseLanding(key, '2000-01-01T00:00:00.000Z')).toBe('landed');
    expect(await verifyCondenseLanding(key, '2999-01-01T00:00:00.000Z')).toBe('stale');
  });

  it('contrôle d\'atterrissage : fichier absent après une écriture réussie → stale (#4131)', async () => {
    // readDashboardFromGdrive rend null (ENOENT) : le fichier n'a pas suivi.
    expect(await verifyCondenseLanding('workspace-never-written', '2026-11-09T00:00:00Z')).toBe('stale');
  });

  it('contrôle d\'atterrissage : relecture en échec → unknown, pas un verdict d\'échec (#4131)', async () => {
    fsFail.readFails = true;
    try {
      // Les 3 tentatives bornées échouent → throw capturé → pas d'opinion.
      expect(await verifyCondenseLanding('workspace-unreadable', '2026-11-09T00:00:00Z')).toBe('unknown');
    } finally {
      fsFail.readFails = false;
    }
  });

  it('contrôle d\'atterrissage : passe sans tampon → null, rien à vérifier (#4131)', async () => {
    expect(await verifyCondenseLanding('global', undefined)).toBeNull();
  });

  it('voie synchrone (CONDENSE_DETACHED=0) : atterrissage vérifié et marqué après la passe inline (#4131)', async () => {
    // Recommandation review ms#1719 — le chemin détaché avait ses témoins, le
    // synchrone n'en avait AUCUN : retirer l'appel markCondenseLanding de la
    // branche inline (dashboard.ts, chemin historique #4527) passerait en silence.
    const { key, status } = await populateBelowThreshold();
    process.env.CONDENSE_DETACHED = '0';
    const a = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: crossingContent(status, 'LANDING-SYNC-4131'),
      tags: ['INFO'],
    });
    // La passe a tourné DANS l'appel (pas de défèrement), le fichier a suivi :
    // le verdict durable doit être posé avec le siège de la passe.
    expect(a.condensationDeferred).toBeUndefined();
    expect(a.condensed).toBe(true);
    expect(condenseHealthMocks.markCondenseLanding).toHaveBeenCalledWith(key, 'landed', expect.stringMatching(/\S/));
  });

  // ─── #4608 fix racine, option b — le sweep de l'organe arme la passe ────────
  //
  // Cause racine (mesurée c.143/144) : les écrivains système (organe WARN,
  // listener FLEET-ALERT, preflight, crossPost) écrivent via withAppendLock en
  // read-modify-write direct, SANS passer par handleAppend — le bloc
  // CONDENSE-AFTER n'était donc jamais atteint sur les dashboards alimentés
  // uniquement par ces writers, aucune passe n'était jamais armée, et le WARN
  // de l'organe promettait « Au prochain append » en vain.

  /** Franchit le seuil SANS handleAppend : splice fichier direct, la surface exacte des écrivains système. */
  async function crossThresholdWithoutAppend(key: string, token: string): Promise<void> {
    const filePath = getDashboardFilePath(key);
    const raw = await readFile(filePath, 'utf8');
    const iso = new Date().toISOString();
    const block = `### [${iso}] test-machine|test-workspace\n[msg: sweep-cross-${Date.now()}]\n[tags: INFO]\n\n${token}: ${'v'.repeat(8000)}`;
    const bumped = raw
      .replace(/^(totalMessages: )(\d+)$/m, (_m, p1, p2) => `${p1}${Number(p2) + 1}`)
      .replace(/## Intercom \((\d+) messages\)/, (_m, n) => `## Intercom (${Number(n) + 1} messages)`);
    await writeFile(filePath, `${bumped.trimEnd()}\n\n---\n\n${block}\n`, 'utf8');
  }

  it('le sweep arme lui-même la passe d\'un dashboard franchi sans handleAppend (#4608)', async () => {
    const { key } = await populateBelowThreshold();
    // Le franchissement se fait par écriture directe (withAppendLock-like),
    // PAS par append : c'est l'état exact des dashboards alimentés par les
    // seuls écrivains système — celui que le CONDENSE-AFTER ne voit jamais.
    await crossThresholdWithoutAppend(key, 'SWEEP-CROSS-4608');
    // L'horloge de l'organe dit STATION (cooldown consommé → warn).
    condenseHealthMocks.noteOverThreshold.mockResolvedValue({ warn: true, hoursOver: 36 });

    const annotations = await condenseStallSighting(key, 118);

    // La passe est armée par le SWEEP — marqueur durable posé au départ.
    expect(annotations.condensationStalled).toBe(true);
    expect(annotations.condensationStalledHours).toBe(36);
    expect(annotations.condensationStallSweepArmed).toBe(true);
    expect(condenseHealthMocks.markCondenseAttempt).toHaveBeenCalledWith(key, expect.stringMatching(/\S/));

    await awaitDetachedCondense(key);

    // La passe a réellement tourné et atterri : LLM appelé, issue ok durable,
    // atterrissage vérifié sur la moitié fichier.
    expect(llmCalls).toBeGreaterThan(0);
    expect(condenseHealthMocks.markCondenseOutcome).toHaveBeenCalledWith(key, 'ok', expect.stringMatching(/\S/));
    expect(condenseHealthMocks.markCondenseLanding).toHaveBeenCalledWith(key, 'landed', expect.stringMatching(/\S/));

    // Le fichier est condensé : repassé sous le seuil de condensation.
    const finalRaw = await readFile(getDashboardFilePath(key), 'utf8');
    expect(Buffer.byteLength(finalRaw, 'utf8')).toBeLessThan(PREEMPTIVE_THRESHOLD);

    // Le WARN rapporte le FAIT (passe lancée par le sweep), pas la promesse
    // « Au prochain append » — structurellement fausse pour ces dashboards.
    expect(finalRaw).toContain('Ce sweep a lancé la passe lui-même');
    expect(finalRaw).not.toContain('Au prochain append');
    // Aucune perte : le message de franchissement survit (vue ou archive).
    expect(await messageSurvivesAnywhere('SWEEP-CROSS-4608')).toBe(true);
  });

  it('sweep sous CONDENSE_DETACHED=0 : passe refusée avec son motif, verrou rendu, WARN factuel (#4608)', async () => {
    const { key } = await populateBelowThreshold();
    await crossThresholdWithoutAppend(key, 'SWEEP-SYNC-4608');
    condenseHealthMocks.noteOverThreshold.mockResolvedValue({ warn: true, hoursOver: 36 });
    // Siège healthcheck (#4639) : passe détachée désactivée — le list ne doit
    // NI bloquer sur une passe inline, NI armer.
    process.env.CONDENSE_DETACHED = '0';

    const annotations = await condenseStallSighting(key, 118);

    expect(annotations.condensationStallSweepRefused).toBe('detached-disabled');
    // Refus AVANT le marqueur durable et le lancement : rien n'est armé.
    expect(condenseHealthMocks.markCondenseAttempt).not.toHaveBeenCalled();
    await awaitDetachedCondense(key);
    expect(llmCalls).toBe(0);

    // Le WARN nomme le motif au lieu de la promesse — l'opérateur sait où
    // reprendre (l'append reste le chemin d'armement de ce siège).
    const finalRaw = await readFile(getDashboardFilePath(key), 'utf8');
    expect(finalRaw).toContain('Passe NON lancée par ce sweep');
    expect(finalRaw).toContain('CONDENSE_DETACHED=0');
    expect(finalRaw).not.toContain('Au prochain append');

    // Le verrou pris puis rendu : un armement ultérieur (détaché réactivé)
    // ne serait pas bloqué par un résidu — le refus 'lock-held' serait un
    // silence de 6 h de plus sur la clé. Une seconde tentative ACQUIERT.
    delete process.env.CONDENSE_DETACHED;
    condenseHealthMocks.noteOverThreshold.mockResolvedValue({ warn: true, hoursOver: 37 });
    const second = await condenseStallSighting(key, 118);
    expect(second.condensationStallSweepArmed).toBe(true);
    await awaitDetachedCondense(key);
  });

  it('avis de remplissage : la formule suit needsCondense — au-dessus du seuil mais fenêtre pleine (#4527 volet #4608)', async () => {
    // Un statut immense pousse la taille AU-DESSUS du seuil de condensation
    // avec une fenêtre conservée déjà ≥ aux messages : aucune passe requise.
    // Mesuré avant fix : « 124 % du plafond … sous le seuil de condensation
    // 46 Ko » — la clause statique mentait ; elle doit suivre needsCondense.
    const bigStatus = `S`.repeat(47.5 * 1024);
    const w = await roosyncDashboard({
      action: 'write',
      type: 'workspace',
      content: bigStatus,
      createIfNotExists: true,
    });
    const r = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: 'petit message sur statut immense',
      tags: ['INFO'],
    });

    expect(r.success).toBe(true);
    // Pas de passe : la fenêtre conservée couvre déjà tous les messages.
    expect(r.condensationDeferred).toBeUndefined();
    expect(r.condensed).toBe(false);
    await awaitDetachedCondense(w.key);
    expect(llmCalls).toBe(0);
    // L'avis dit l'état RÉEL : au-dessus du seuil, fenêtre pleine, pas de
    // passe requise — jamais « sous le seuil de condensation ».
    expect(r.warning).toContain('#4527');
    expect(r.warning).toContain('fenêtre conservée déjà atteinte');
    expect(r.warning).toContain('pas de passe requise');
    expect(r.warning).not.toContain('sous le seuil de condensation');
  });

  it('sweep sur overage à fenêtre pleine : refus window-full, pas de « repassée sous le seuil » mensonger (review po-204, #4608)', async () => {
    // Même état que le test fill-notice ci-dessus : statut immense → taille
    // AU-DESSUS du seuil, fenêtre conservée ≥ messages. Mesuré avant fix : le
    // sweep refusait 'under-threshold' et le WARN disait « repassée sous le
    // seuil » juste après « resté au-dessus du seuil depuis ~36 h » — le
    // mensonge statique exact que ce PR élimine de la fill notice.
    const bigStatus = `S`.repeat(47.5 * 1024);
    const w = await roosyncDashboard({
      action: 'write',
      type: 'workspace',
      content: bigStatus,
      createIfNotExists: true,
    });
    await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: 'petit message sur statut immense',
      tags: ['INFO'],
    });
    condenseHealthMocks.noteOverThreshold.mockResolvedValue({ warn: true, hoursOver: 36 });

    const annotations = await condenseStallSighting(w.key, 118);

    // Refus DISTINCT de under-threshold : l'état est au-dessus du seuil.
    expect(annotations.condensationStallSweepRefused).toBe('window-full');
    // Refus AVANT le marqueur durable et le lancement : rien n'est armé.
    expect(condenseHealthMocks.markCondenseAttempt).not.toHaveBeenCalled();
    await awaitDetachedCondense(w.key);
    expect(llmCalls).toBe(0);

    // Le WARN reste cohérent avec lui-même : au-dessus du seuil + fenêtre
    // pleine + seule une réduction du statut peut aider — jamais l'inverse.
    const finalRaw = await readFile(getDashboardFilePath(w.key), 'utf8');
    expect(finalRaw).toContain('Passe NON lancée par ce sweep');
    expect(finalRaw).toContain('fenêtre conservée déjà pleine');
    expect(finalRaw).toContain('seule une réduction du statut');
    expect(finalRaw).not.toContain('repassée sous le seuil');
  });

  // ─── #5403 — un throw de markCondenseAttempt ne fuit plus le verrou ────────
  //
  // Le verrou condense porte une balise de vie (session PG, pool de 3). Un
  // throw entre l'acquisition et le `finally` libérateur laissait le verrou et
  // sa balise tenus ; trois throws vidaient le pool, plus aucune balise armable.

  it('#5403 append détaché : markCondenseAttempt rejette → le verrou condense (et sa balise) est rendu, pas de passe', async () => {
    const { key, status } = await populateBelowThreshold();
    mocks.acquireDashboardSharedLock.mockResolvedValue('acquired');
    condenseHealthMocks.markCondenseAttempt.mockRejectedValueOnce(new Error('injected marker failure'));

    const result = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: crossingContent(status, 'LEAK-5403-DETACHED'),
      tags: ['INFO'],
    });

    expect(result.success).toBe(true);
    expect(result.condensationDeferred).toBeUndefined();
    expect(mocks.releaseDashboardSharedLock).toHaveBeenCalledWith(
      `condense:${key}`,
      expect.any(String),
      { beacon: true }
    );
    await awaitDetachedCondense(key);
    expect(llmCalls).toBe(0);
    expect(await messageSurvivesAnywhere('LEAK-5403-DETACHED')).toBe(true);
  });

  it('#5403 voie synchrone (CONDENSE_DETACHED=0) : markCondenseAttempt rejette → le finally rend le verrou', async () => {
    const { key, status } = await populateBelowThreshold();
    process.env.CONDENSE_DETACHED = '0';
    mocks.acquireDashboardSharedLock.mockResolvedValue('acquired');
    condenseHealthMocks.markCondenseAttempt.mockRejectedValueOnce(new Error('injected marker failure'));

    const result = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: crossingContent(status, 'LEAK-5403-SYNC'),
      tags: ['INFO'],
    });

    expect(result.success).toBe(true);
    expect(result.condensed).toBe(false);
    expect(mocks.releaseDashboardSharedLock).toHaveBeenCalledWith(
      `condense:${key}`,
      expect.any(String),
      { beacon: true }
    );
    expect(condenseHealthMocks.markCondenseOutcome).toHaveBeenCalledWith(
      key,
      'error',
      expect.stringMatching(/\S/)
    );
    expect(llmCalls).toBe(0);
  });

  it('#5403 sweep : markCondenseAttempt rejette → verrou rendu, armement refusé en error, second sweep armable', async () => {
    const { key } = await populateBelowThreshold();
    await crossThresholdWithoutAppend(key, 'SWEEP-LEAK-5403');
    condenseHealthMocks.noteOverThreshold.mockResolvedValue({ warn: true, hoursOver: 36 });
    mocks.acquireDashboardSharedLock.mockResolvedValue('acquired');
    condenseHealthMocks.markCondenseAttempt.mockRejectedValueOnce(new Error('injected marker failure'));

    const annotations = await condenseStallSighting(key, 118);

    expect(annotations.condensationStallSweepRefused).toBe('error');
    expect(mocks.releaseDashboardSharedLock).toHaveBeenCalledWith(
      `condense:${key}`,
      expect.any(String),
      { beacon: true }
    );
    await awaitDetachedCondense(key);
    expect(llmCalls).toBe(0);

    // Le verrou rendu : le sweep suivant arme la passe au lieu de la refuser.
    condenseHealthMocks.noteOverThreshold.mockResolvedValue({ warn: true, hoursOver: 37 });
    const second = await condenseStallSighting(key, 118);
    expect(second.condensationStallSweepArmed).toBe(true);
    await awaitDetachedCondense(key);
  });

  // ─── #5143 — un `update` de statut qui franchit 92 % planifie la passe ─────
  //
  // Mesuré po-2026 05/12 : `machine-myia-po-2027` à 97,7 % depuis 72 h — son
  // statut grossissait par `update` (13 990 caractères), 0 archive. Le bloc
  // CONDENSE-AFTER ne vivait que dans handleAppend : ai-01 (23/12) a tranché
  // pour armer la même passe détachée, mêmes verrous, sur un `update` qui
  // porte le total au-dessus du seuil.

  /**
   * Remplit SOUS le seuil à ~100 octets près, puis construit un statut qui le
   * fait franchir SANS dépasser 200 caractères : sous ce plancher, le garde
   * « jamais pire que l'entrée » (#3962, `isModelFailureStatus`) ne protège pas
   * l'ancien statut, donc le statut court rendu par le LLM mocké est accepté
   * tel quel. Un statut qui franchit à lui seul ferait ~6 Ko, et la réponse
   * mockée (29 car.) serait rejetée `too-short` : l'archive aurait lieu, pas le
   * statut régénéré.
   */
  async function populateJustBelowThreshold(): Promise<{ key: string; crossing: string }> {
    const initial = 'STATUT INITIAL #5143';
    const w = await roosyncDashboard({
      action: 'write',
      type: 'workspace',
      content: initial,
      createIfNotExists: true,
    });
    const key = w.key;
    const target = PREEMPTIVE_THRESHOLD - 100;
    let estimated = 200 + Buffer.byteLength(initial, 'utf8');
    const count = 40;
    for (let i = 0; i < count; i++) {
      const prefix = `FILL ${i}: `;
      const budget = target - estimated;
      const contentLen = Math.max(10, Math.floor(budget / (count - i)) - 110 - Buffer.byteLength(prefix, 'utf8'));
      const content = `${prefix}${'x'.repeat(contentLen)}`;
      await roosyncDashboard({ action: 'append', type: 'workspace', content, tags: ['INFO'] });
      estimated += 110 + Buffer.byteLength(content, 'utf8');
    }
    const token = 'UPDATE-CROISEMENT-5143';
    const prefixLen = Buffer.byteLength(`${token}: `, 'utf8');
    const crossingLen = (PREEMPTIVE_THRESHOLD - estimated) + Buffer.byteLength(initial, 'utf8') + 30;
    return { key, crossing: `${token}: ${'y'.repeat(crossingLen - prefixLen)}` };
  }

  it('#5143 un update de statut, SEUL, fait franchir le seuil → passe détachée planifiée puis condensée (critère de fermeture)', async () => {
    const { key, crossing } = await populateJustBelowThreshold();
    const token = 'UPDATE-CROISEMENT-5143';
    // Le statut de franchissement reste sous le plancher du garde too-short.
    expect(Buffer.byteLength(crossing, 'utf8')).toBeLessThan(200);

    const result = await roosyncDashboard({
      action: 'update',
      type: 'workspace',
      section: 'status',
      content: crossing,
    });

    expect(result.success).toBe(true);
    expect(result.condensationDeferred).toBe(true);
    expect(result.message).toContain('#5143');
    // Marqueur durable posé au départ de la passe, comme pour l'append.
    expect(condenseHealthMocks.markCondenseAttempt).toHaveBeenCalledWith(key, expect.stringMatching(/\S/));

    await awaitDetachedCondense(key);

    // La passe a réellement tourné : statut régénéré par le LLM, et le
    // dashboard est repassé sous le seuil (les messages archivés ont quitté la
    // fenêtre vivante).
    expect(llmCalls).toBeGreaterThan(0);
    expect(await readStatusSection(key)).toContain(LLM_STATUS);
    const raw = await readFile(getDashboardFilePath(key), 'utf8');
    expect(raw).not.toContain(token);
  });

  it('#5143 un update qui laisse le total sous le seuil n\'arme rien', async () => {
    const { key } = await populateBelowThreshold();
    const result = await roosyncDashboard({
      action: 'update',
      type: 'workspace',
      section: 'status',
      content: 'statut court, sous le seuil',
    });

    expect(result.success).toBe(true);
    expect(result.condensationDeferred).toBeUndefined();
    expect(result.condensationStalled).toBeUndefined();
    expect(result.message).not.toContain('#5143');
    expect(condenseHealthMocks.markCondenseAttempt).not.toHaveBeenCalled();
    await awaitDetachedCondense(key);
    expect(llmCalls).toBe(0);
  });

  it('#5143 update au-dessus du seuil mais fenêtre conservée pleine → refus window-full nommé, aucune passe', async () => {
    const bigStatus = `S`.repeat(47.5 * 1024);
    const w = await roosyncDashboard({
      action: 'update',
      type: 'workspace',
      section: 'status',
      content: bigStatus,
    });
    expect(w.success).toBe(true);

    const r = await roosyncDashboard({
      action: 'update',
      type: 'workspace',
      section: 'status',
      content: `${bigStatus} `,
    });

    expect(r.success).toBe(true);
    expect(r.condensationDeferred).toBeUndefined();
    expect(r.condensationStalled).toBeUndefined();
    expect(r.message).toContain('fenêtre conservée déjà pleine');
    expect(r.message).toContain('seule une réduction du statut');
    expect(condenseHealthMocks.markCondenseAttempt).not.toHaveBeenCalled();
    await awaitDetachedCondense(w.key);
    expect(llmCalls).toBe(0);
  });

  it('#5143 update au-dessus du seuil, verrou condense tenu par un autre → condensationStalled lock-held, pas de passe', async () => {
    const { key, crossing } = await populateJustBelowThreshold();
    mocks.acquireDashboardSharedLock.mockImplementation(
      async (_lockKey: string, _holder: string, _ttl: number, opts?: { holderLiveness?: string }) => {
        if (opts) opts.holderLiveness = 'alive';
        return 'held';
      }
    );
    const acquiredAt = new Date(Date.now() - 60_000).toISOString();
    mocks.readDashboardSharedLock.mockResolvedValue({
      holder: { machineId: 'myia-web2', workspace: 'roo-extensions', pid: 15972, acquiredAt },
      acquiredAt,
      ageMs: 60_000,
    });

    const r = await roosyncDashboard({
      action: 'update',
      type: 'workspace',
      section: 'status',
      content: crossing,
    });

    expect(r.success).toBe(true);
    expect(r.condensationDeferred).toBeUndefined();
    expect(r.condensationStalled).toBe('lock-held');
    expect(r.message).toContain('verrou condense détenu');
    expect(condenseHealthMocks.markCondenseAttempt).not.toHaveBeenCalled();
    await awaitDetachedCondense(key);
    expect(llmCalls).toBe(0);
  });
});
