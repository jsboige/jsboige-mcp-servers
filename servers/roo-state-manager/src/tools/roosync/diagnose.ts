/**
 * Outil MCP : roosync_diagnose
 *
 * Diagnostic et debug complet du système RooSync.
 *
 * @module tools/roosync/diagnose
 * @version 1.0.0
 */

import { z } from 'zod';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { fileURLToPath } from 'url';
import { getEmbeddingMetrics } from '../../services/task-indexer/VectorIndexer.js';
import { tryGetSharedStatePath } from '../../utils/shared-state-path.js';
import { getServerCapabilities } from '@vibesync/core/utils/server-capabilities';
import { getLocalIdentityDiagnostic } from '../../utils/message-helpers.js';

import { getDiagnoseVibeSyncPort } from '../../services/diagnose-registry.js';
import type { MessageAppendCounters, WriteOutcomeCounters } from '../../services/unified-store/writer-factory.js';
import type { WorkerAReading } from '../../services/worker-a-status.js';
import type { ProcessMemoryMb } from '../../services/worker-a-status.js';

// V-side adapters remain lazy (#1910), behind the core diagnostic contract.

// ====================================================================
// SCHEMAS DE VALIDATION
// ====================================================================

export const DiagnoseArgsSchema = z.object({
  action: z.enum(['env', 'debug', 'reset', 'test', 'health', 'lifecycle', 'recovery', 'analyze', 'best-practices', 'reload'])
    .describe('Operation: env, debug, reset, test, health (skeleton cache Tier1/2/3 stats — measured source named in the message — plus the PostgreSQL conversation tier state/count that `list` serves; NOT cluster health, for cluster use roosync_inventory type="health"), lifecycle (agent state #1320), recovery (recovery-before-escalation decision #1320), analyze (roadmap), best-practices (MCP guide), reload (re-read .env credentials/endpoints into this live process)'),
  // Paramètres pour action: 'env'
  checkDiskSpace: z.boolean().optional()
    .describe('Inclure espace disque libre/total par répertoire critique (fs.statfs, action: env — #3993)'),

  // Paramètres pour action: 'debug'
  verbose: z.boolean().optional()
    .describe('Mode verbeux pour debug (action: debug)'),

  // Paramètres pour action: 'reset'
  clearCache: z.boolean().optional()
    .describe('Vider le cache lors du reset (action: reset)'),
  confirm: z.boolean().optional()
    .describe('Confirmation requise pour reset (action: reset)'),

  // Paramètres pour action: 'test'
  message: z.string().optional()
    .describe('Message de test personnalisé (action: test)'),

  // #1935 Cluster D: Paramètres pour action: 'analyze' (fused from analyze_roosync_problems)
  roadmapPath: z.string().optional()
    .describe('Chemin vers sync-roadmap.md (action: analyze, auto-détecté si omis)'),
  generateReport: z.boolean().optional()
    .describe('Générer un rapport dans roo-config/reports (action: analyze)'),

  // #1935 Cluster D: Paramètres pour action: 'best-practices' (fused from get_mcp_best_practices)
  mcp_name: z.string().optional()
    .describe('Nom du MCP spécifique à analyser (action: best-practices)'),

  // #1320: Paramètres pour action: 'lifecycle' (re-câblé depuis standalone tool, #512 arbitrage A)
  state: z.enum(['BOOTSTRAPPING', 'READY', 'CLAIMED', 'WORKING', 'REPORTING', 'IDLE', 'ERROR', 'RECOVERING'])
    .optional()
    .describe('Target lifecycle state (action: lifecycle)'),
  machineId: z.string().optional()
    .describe('Machine ID (action: lifecycle, default: hostname)'),
  reason: z.string().optional()
    .describe('Reason for lifecycle transition (action: lifecycle)'),

  // #1320: Paramètres pour action: 'recovery' (Recovery-Before-Escalation)
  errorMessage: z.string().optional()
    .describe('Error message to classify (action: recovery — returns matched auto-heal action or no_match)'),
  success: z.boolean().optional()
    .describe('Outcome of the executed recovery action (action: recovery, with outcomeAction)'),
  outcomeAction: z.enum(['rebuild_mcp', 'rebase_git', 'reset_submodule', 'retry_once']).optional()
    .describe('Executed recovery action to record the outcome of (action: recovery)'),
  limit: z.number().int().positive().optional()
    .describe('Max recovery history entries (action: recovery, no errorMessage/outcomeAction)')
}).refine(data => !(data.action === 'lifecycle' && !data.state), {
  message: 'state is required when action is "lifecycle"',
  path: ['state'],
});

export type DiagnoseArgs = z.infer<typeof DiagnoseArgsSchema>;

export const DiagnoseResultSchema = z.object({
  success: z.boolean()
    .describe('Indique si l\'opération a réussi'),
  action: z.enum(['env', 'debug', 'reset', 'test', 'health', 'lifecycle', 'recovery', 'analyze', 'best-practices', 'reload'])
    .describe('Type d\'opération effectuée'),
  timestamp: z.string()
    .describe('Timestamp de l\'opération (ISO 8601)'),
  message: z.string().optional()
    .describe('Message de résultat'),
  data: z.any().optional()
    .describe('Données retournées par l\'opération')
});

export type DiagnoseResult = z.infer<typeof DiagnoseResultSchema>;

// ====================================================================
// IMPLÉMENTATION PRINCIPALE
// ====================================================================

/**
 * Outil principal de diagnostic RooSync
 * Combine diagnose_env, debug_reset, et minimal_test_tool
 *
 * @param args Arguments de l'outil
 */
export async function roosyncDiagnose(args: DiagnoseArgs): Promise<DiagnoseResult> {
  try {
    const { action } = args;
    const timestamp = new Date().toISOString();

    switch (action) {
      case 'env':
        return await handleEnvAction(args, timestamp);

      case 'debug':
        return await handleDebugAction(args, timestamp);

      case 'reset':
        return await handleResetAction(args, timestamp);

      case 'test':
        return await handleTestAction(args, timestamp);

      case 'health':
        return await handleHealthAction(args, timestamp);

      // #1320: Lifecycle state machine (re-câblé depuis standalone tool, #512 arbitrage A)
      case 'lifecycle': {
        const m = await getDiagnoseVibeSyncPort();
        const lcResult = await m.reportLifecycle({
          state: args.state!,
          machineId: args.machineId,
          reason: args.reason,
        });
        return {
          success: lcResult.success,
          action: 'lifecycle',
          timestamp,
          message: lcResult.success
            ? `Lifecycle: ${lcResult.fromState} → ${lcResult.toState}`
            : `Lifecycle transition failed: ${lcResult.error}`,
          data: lcResult,
        };
      }

      // #1320: Recovery-Before-Escalation decision endpoint (mirrors lifecycle wiring)
      case 'recovery': {
        const m = await getDiagnoseVibeSyncPort();
        const rResult = await m.reportRecovery({
          errorMessage: args.errorMessage,
          outcomeAction: args.outcomeAction,
          success: args.success,
          machineId: args.machineId,
          limit: args.limit,
        });
        return {
          success: rResult.success,
          action: 'recovery',
          timestamp,
          message: rResult.error
            ? `Recovery failed: ${rResult.error}`
            : rResult.mode === 'matched'
              ? `Recovery matched: ${rResult.matchedAction} — ${rResult.description}`
              : rResult.mode === 'no_match'
                ? 'No recovery pattern matched — escalate'
                : rResult.mode === 'outcome_recorded'
                  ? `Recovery outcome recorded: ${rResult.matchedAction} → ${rResult.description}`
                  : 'Recovery history',
          data: rResult,
        };
      }

      // #1935 Cluster D: fused from analyze_roosync_problems
      case 'analyze': {
        const m = await import('../diagnostic/analyze_problems.js');
        const analyzeResult = await m.analyzeRooSyncProblems(args as any) as any;
        // The MCP envelope carries the report as JSON in content[0].text, not
        // in a success field — reading `analyzeResult.success` was always true
        // (#2307), turning ROADMAP_NOT_FOUND into a green envelope.
        let payload: any = null;
        try {
          payload = JSON.parse(analyzeResult?.content?.[0]?.text ?? 'null');
        } catch {
          payload = null;
        }
        return {
          success: payload?.success === true && analyzeResult?.isError !== true,
          action: 'analyze',
          timestamp,
          data: analyzeResult
        };
      }

      // #1935 Cluster D: fused from get_mcp_best_practices
      case 'best-practices': {
        const m = await import('../get_mcp_best_practices.js');
        const result = await m.getMcpBestPractices.handler({ mcp_name: args.mcp_name }) as any;
        return {
          success: !result?.isError,
          action: 'best-practices',
          timestamp,
          data: result
        };
      }

      // Hot reload of .env credentials/endpoints into this live process.
      // Lazy import, like the actions above: config-reload pulls the search tool
      // (for its embedding-client resetter) and there is no reason to load that
      // graph for an unrelated action.
      case 'reload': {
        const m = await import('../../services/config-reload.js');
        const r = m.reloadConfig();
        const message = !r.envFileFound
          ? (r.hostOnlyCount ?? 0) > 0
            ? `Aucun .env lisible en ${r.envPath} — rien rechargé. ${r.hostOnlyCount} clé(s) rechargeable(s) servie(s) par l'hôte (état nominal sous mcp-wrapper.cjs) : une rotation de ces clés est INVISIBLE pour ce reload — elle exige un re-spawn du process.`
            : `Aucun .env lisible en ${r.envPath} — rien rechargé, aucun client réinitialisé.`
          : r.changed.length === 0
            ? `.env relu (${r.unchangedCount} clé(s) rechargeable(s) identiques) — aucun changement, aucun client réinitialisé.`
            : `${r.changed.length} clé(s) changée(s) → ${r.clientsReset.length} client(s) réinitialisé(s).`;
        const hostNote = r.hostOwnedKeys?.length
          ? ` ${r.hostOwnedKeys.length} clé(s) laissée(s) à l'env hôte (priorité de démarrage) : ${r.hostOwnedKeys.join(', ')}.`
          : '';
        return {
          success: true,
          action: 'reload',
          timestamp,
          message: message + hostNote,
          data: r,
        };
      }

      default:
        throw new Error(`Action non reconnue: ${action}`);
    }
  } catch (error) {
    throw new Error(`Erreur lors du diagnostic ${args.action}: ${(error as Error).message}`);
  }
}

/**
 * Vintage du build servi par CE processus.
 *
 * Le serveur MCP est un enfant stdio : **un processus par session**, et un
 * processus charge ses modules une seule fois. Une session interactive longue
 * continue donc de servir le build qui existait à son démarrage, pendant que
 * `build/` avance sous elle. Sans cette information, un agent ne peut pas
 * distinguer « l'outil est cassé » de « mon processus précède le correctif » —
 * les deux produisent exactement le même symptôme côté appelant (#3351).
 */
export interface BuildVintage {
  sha: string | null;
  shortSha: string | null;
  dirty: boolean | null;
  builtAt: string | null;
  version: string | null;
  processStartedAt: string;
  /** true => le processus a démarré AVANT le build sur disque. null si indéterminable. */
  processPrecedesBuild: boolean | null;
  /** SHA de la source présente au moment de la lecture (git HEAD du paquet). null si indéterminable. */
  sourceSha: string | null;
  /** true => le binaire a été compilé depuis la source présente. null si indéterminable. */
  buildMatchesSource: boolean | null;
  /** Note portant sur processus↔build. */
  note?: string;
  /** Note portant sur build↔source — question ORTHOGONALE à `note`, les deux peuvent coexister. */
  sourceNote?: string;
}

/**
 * Dérive le verdict de millésime. Fonction pure — exportée pour les tests.
 *
 * `processPrecedesBuild: true` ne signifie pas « sert uniformément l'ancien
 * code » : les modules déjà chargés restent à leur millésime d'origine, mais
 * tout module chargé paresseusement APRÈS le build est lu depuis le disque, à
 * jour. Le processus sert donc un **mélange** — c'est précisément ce qui rend
 * ces incidents irreproductibles d'une machine à l'autre.
 */
export function deriveBuildVintage(
  stamp: Partial<
    Omit<
      BuildVintage,
      'processStartedAt' | 'processPrecedesBuild' | 'note' | 'sourceSha' | 'buildMatchesSource' | 'sourceNote'
    >
  > | null,
  processStartedAt: Date,
  sourceSha: string | null
): BuildVintage {
  const builtAt = stamp?.builtAt ?? null;
  const builtMs = builtAt ? Date.parse(builtAt) : NaN;
  const processPrecedesBuild = Number.isNaN(builtMs)
    ? null
    : processStartedAt.getTime() < builtMs;

  // `processPrecedesBuild` répond « mon processus est-il plus vieux que le binaire ? ».
  // Elle ne dit RIEN de « ce binaire correspond-il à la source que j'ai sous les yeux ? ».
  // Sous la consigne « pull + submodule update, jamais de rebuild », le retard du
  // binaire sur la source est l'état NORMAL de la flotte : sans cette seconde
  // comparaison, un processus frais sur un build en retard se lit « à jour ».
  const stampSha = stamp?.sha ?? null;
  const buildMatchesSource =
    stampSha === null || sourceSha === null ? null : stampSha === sourceSha;

  const vintage: BuildVintage = {
    sha: stampSha,
    shortSha: stamp?.shortSha ?? null,
    dirty: stamp?.dirty ?? null,
    builtAt,
    version: stamp?.version ?? null,
    processStartedAt: processStartedAt.toISOString(),
    processPrecedesBuild,
    sourceSha,
    buildMatchesSource
  };

  if (processPrecedesBuild === true) {
    vintage.note =
      'Ce processus a démarré avant le build présent sur disque : il sert un mélange de millésimes ' +
      '(modules déjà chargés = ancien, modules chargés paresseusement ensuite = nouveau). ' +
      "Un défaut observé ici peut avoir été corrigé depuis. Le geste qui aligne est le redémarrage de la session, pas un rebuild.";
  } else if (stamp === null) {
    vintage.note =
      "Aucun stamp de build (build/build-info.json absent) : exécution depuis les sources, ou build antérieur à l'introduction du stamp.";
  } else if (processPrecedesBuild === null) {
    // Stamp présent mais date inexploitable : ne jamais laisser un `null` nu.
    // Un null sans explication est précisément le mode d'échec que cet outil
    // existe pour supprimer (review Hermes, #1076).
    vintage.note =
      `Stamp de build présent mais \`builtAt\` inexploitable (${JSON.stringify(builtAt)}) : ` +
      "aucun ordre ne peut être affirmé entre le démarrage du processus et le build. " +
      'Millésime **indéterminé** — ne pas en conclure que le processus est à jour.';
  }

  // Notes build↔source. Indépendantes des notes processus↔build ci-dessus :
  // les deux conditions peuvent être vraies en même temps, et les fondre en une
  // seule chaîne perdrait l'un des deux signaux.
  const short = (v: string) => v.slice(0, 8);
  if (buildMatchesSource === false) {
    vintage.sourceNote =
      `Le binaire servi a été compilé depuis ${short(stampSha!)}, mais la source présente est ${short(sourceSha!)} : ` +
      "la source a avancé sans recompilation. C'est l'état NORMAL sous la consigne « pull + submodule update, " +
      'jamais de rebuild » — donc un correctif mergé peut être **absent du binaire**. ' +
      'Ne pas conclure « à jour » de `processPrecedesBuild: false`. ' +
      "L'alignement demande build ET redémarrage dans le même geste ([INTERACTIVE-ONLY]) — jamais un rebuild seul sur un processus vivant.";
  } else if (stamp !== null && stampSha === null) {
    vintage.sourceNote =
      "Stamp présent mais sans SHA : il a été écrit hors d'un build (le script de stamp refuse de nommer " +
      "un commit qu'il n'a pas compilé). Le binaire est daté mais non identifié — " +
      'aucune correspondance avec la source ne peut être affirmée.';
  } else if (sourceSha === null && stampSha !== null) {
    vintage.sourceNote =
      'SHA de la source indéterminable (git indisponible depuis le serveur) : aucune comparaison ' +
      "build↔source possible — ne pas en conclure que le binaire correspond à la source.";
  }

  return vintage;
}

/** Lit le SHA de la source présente (git HEAD du paquet). Jamais fatal, jamais bloquant. */
async function readSourceSha(): Promise<string | null> {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    // build/tools/roosync/diagnose.js -> racine du paquet
    const pkgRoot = path.resolve(here, '../../..');
    const { execFile } = await import('child_process');
    const { promisify } = await import('util');
    const run = promisify(execFile);
    const { stdout } = await run('git', ['rev-parse', 'HEAD'], {
      cwd: pkgRoot,
      timeout: 2000,
      windowsHide: true
    });
    const sha = stdout.trim();
    return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/** Lit `build/build-info.json` à côté du module compilé. Jamais fatal. */
async function readBuildStamp(): Promise<Partial<BuildVintage> | null> {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const raw = await fs.readFile(path.resolve(here, '../../build-info.json'), 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Gère l'action 'env' (diagnostic d'environnement)
 * Anciennement diagnose_env
 */
async function handleEnvAction(
  args: DiagnoseArgs,
  timestamp: string
): Promise<DiagnoseResult> {
  const report: any = {
    timestamp,
    system: {
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      hostname: os.hostname(),
      uptime: os.uptime(),
      totalMemory: os.totalmem(),
      freeMemory: os.freemem()
    },
    build: deriveBuildVintage(
      await readBuildStamp(),
      new Date(Date.now() - process.uptime() * 1000),
      await readSourceSha()
    ),
    container: {
      dockerHost: process.env.DOCKER_HOST || null,
      isWSL: !!process.env.WSL_DISTRO_NAME,
      isCI: !!(process.env.CI || process.env.GITHUB_ACTIONS),
      containerEnv: process.env.container || null
    },
    directories: {},
    envVars: {
      hasPath: !!process.env.PATH,
      cwd: process.cwd()
    },
    // #4707 : l'identité que le serveur calcule, AVEC sa provenance. Une lane
    // qui se voyait attribuer une identité inattendue (héritage d'env, cwd du
    // daemon, worktree) n'avait aucun moyen de la lire : le rapport nomme
    // maintenant chaque moitié et la source qui l'a produite.
    identity: getLocalIdentityDiagnostic(),
    status: 'OK'
  };

  // Resolve directories using configured sharedPath instead of MCP CWD.
  // .shared-state, roo-config, logs live at the RooSync shared state location (GDrive).
  // . and mcps are MCP-server-local and use process.cwd().
  const sharedPath = tryGetSharedStatePath();
  const sharedBase = sharedPath ? path.dirname(sharedPath) : null;

  // #3993: `key` = rapport, `segment` = chemin résolu contre `base`. Avant, deux
  // entrées `name: '.'` (cwd + sharedPath) écrasaient la même clé directories['.']
  // — le check de process.cwd() n'apparaissait jamais dans le rapport.
  const criticalDirs: Array<{ key: string; segment: string; base: string | null }> = [
    { key: 'cwd', segment: '.', base: process.cwd() },
    { key: 'sharedState', segment: '.', base: sharedPath }, // sharedPath already points to .shared-state directory
    { key: 'roo-config', segment: 'roo-config', base: sharedBase },
    { key: 'mcps', segment: 'mcps', base: process.cwd() },
    { key: 'logs', segment: 'logs', base: sharedBase },
  ];

  // #3993: checkDiskSpace n'était lu nulle part (paramètre fantôme) — un agent
  // diagnostiquant un ENOSPC obtenait un rapport sans aucune donnée disque.
  const { checkDiskSpace = false } = args;

  for (const { key, segment, base } of criticalDirs) {
    if (!base) {
      report.directories[key] = { exists: false, error: 'ENOENT', note: 'sharedPath not configured' };
      report.status = 'WARNING';
      continue;
    }
    const fullPath = path.resolve(base, segment);
    try {
      await fs.access(fullPath, fs.constants.R_OK | fs.constants.W_OK);
      const entry: any = { exists: true, writable: true, resolvedPath: fullPath };
      if (checkDiskSpace) {
        // fs.statfs (fs/promises, Node ≥ 19.6) : bsize/blocks/bavail par volume
        // du chemin — cross-platform (Windows incluse). Échec non fatal : certains
        // volumes réseau/DriveFS ne l'exposent pas.
        try {
          const st = await fs.statfs(fullPath);
          const freeBytes = st.bavail * st.bsize;
          const totalBytes = st.blocks * st.bsize;
          entry.disk = {
            freeBytes,
            totalBytes,
            freePct: totalBytes > 0 ? Math.round((freeBytes / totalBytes) * 1000) / 10 : null
          };
        } catch {
          entry.disk = { error: 'STATFS_UNAVAILABLE', note: 'volume n’expose pas statfs' };
        }
      }
      report.directories[key] = entry;
    } catch (err: any) {
      report.directories[key] = { exists: false, error: err.code, resolvedPath: fullPath };
      report.status = 'WARNING';
    }
  }

  const criticalFiles = [
    'package.json',
    'tsconfig.json'
  ];

  for (const file of criticalFiles) {
    try {
      await fs.access(path.resolve(process.cwd(), file));
    } catch {
      report.status = 'WARNING';
      report.missingFiles = report.missingFiles || [];
      report.missingFiles.push(file);
    }
  }

  // #2195: Surface embedding pipeline metrics
  report.embeddings = getEmbeddingMetrics();

  // #1746-D: Surface degraded capability status
  const caps = getServerCapabilities();
  report.capabilities = {
    degraded: caps.getAllDegraded().map(e => ({ capability: e.capability, reason: e.reason, since: e.since })),
    available: caps.isDegraded() ? false : true,
    report: caps.getReport(),
  };
  if (caps.isDegraded()) {
    report.status = 'DEGRADED';
  }

  // #4095 lever 2: condensation key fingerprint probe — served vs canonical.
  // Lazy import like the actions above: it pulls the openai SDK graph and the
  // env action should not pay for it (nor inherit its mocks) when unset.
  try {
    const { probeChatKeyState } = await import('../../services/openai.js');
    const chatKey = probeChatKeyState();
    report.chatKey = {
      ...chatKey,
      note: 'empreinte servie == empreinte canon ? (prints only: 8-hex pair, 12-hex key; source = env var NAME, jamais la valeur)',
    };
    if (
      (chatKey.primary.inSync === false || chatKey.fallback.inSync === false)
      && report.status === 'OK'
    ) {
      // Rotation on disk that the served singleton has not picked up yet. It
      // self-heals at the next condensation, but the drift belongs in the
      // report, not buried — never downgrade an existing WARNING/DEGRADED.
      report.status = 'WARNING';
    }
  } catch {
    report.chatKey = { error: 'PROBE_UNAVAILABLE' };
  }

  // #2766 S2+ (P3): success reflects whether the diagnostic COMPLETED, not whether
  // it found issues. WARNING/DEGRADED are diagnostic findings surfaced in the report
  // body (status, directories, capabilities) — a warning is not a failure. A genuine
  // inability to run surfaces as a thrown error (caught by the caller), not success:false.
  return {
    success: true,
    action: 'env',
    timestamp,
    message: `Diagnostic d'environnement ${report.status}`,
    data: report
  };
}

/**
 * #1267: Retry polling with exponential backoff instead of fixed setTimeout.
 * Polls getInstance until it succeeds or max retries exhausted.
 */
async function getInstanceWithRetry(
  options: { enabled: boolean },
  maxRetries = 5,
  baseDelayMs = 100
) {
  const { RooSyncService } = await (await getDiagnoseVibeSyncPort()).loadRooSyncModule();
  let lastError: unknown;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const service = await RooSyncService.getInstance(options);
      if (service) return service;
    } catch (err) {
      lastError = err;
    }
    if (attempt < maxRetries - 1) {
      const delay = baseDelayMs * Math.pow(2, attempt);
      console.warn(`[DEBUG] getInstance attempt ${attempt + 1}/${maxRetries} failed, retrying in ${delay}ms...`);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  throw new Error(
    `Failed to create RooSyncService instance after ${maxRetries} retries`
  );
}

/**
 * Gère l'action 'debug' (debug du dashboard)
 * Anciennement debug_reset avec action='debug'
 */
async function handleDebugAction(
  args: DiagnoseArgs,
  timestamp: string
): Promise<DiagnoseResult> {
  const { RooSyncService } = await (await getDiagnoseVibeSyncPort()).loadRooSyncModule();
  await RooSyncService.resetInstance();

  const service = await getInstanceWithRetry({ enabled: false });

  const dashboard = await service.loadDashboard();

  const config = service.getConfig();

  return {
    success: true,
    action: 'debug',
    timestamp,
    message: 'Dashboard debuggé avec succès',
    data: {
      machineId: config.machineId,
      debugInfo: {
        instanceForced: true,
        cacheDisabled: true,
        dashboard: args.verbose ? dashboard : '(use verbose: true pour voir)'
      }
    }
  };
}

/**
 * Gère l'action 'reset' (réinitialisation du service)
 * Anciennement debug_reset avec action='reset'
 */
async function handleResetAction(
  args: DiagnoseArgs,
  timestamp: string
): Promise<DiagnoseResult> {
  if (!args.confirm) {
    return {
      success: false,
      action: 'reset',
      timestamp,
      message: 'Veuillez confirmer avec confirm: true pour réinitialiser le service'
    };
  }

  const { RooSyncService, getRooSyncService } = await (await getDiagnoseVibeSyncPort()).loadRooSyncModule();
  await RooSyncService.resetInstance();

  if (args.clearCache) {
    const service = await getRooSyncService();
    service.clearCache();
  }

  const service = await getRooSyncService();
  const config = service.getConfig();

  return {
    success: true,
    action: 'reset',
    timestamp,
    message: 'Instance RooSyncService réinitialisée avec succès',
    data: {
      machineId: config.machineId,
      debugInfo: {
        instanceForced: true,
        cacheDisabled: false,
        cacheCleared: args.clearCache || false
      }
    }
  };
}

/**
 * Gère l'action 'test' (test minimal)
 * Anciennement minimal_test_tool
 */
async function handleTestAction(
  args: DiagnoseArgs,
  timestamp: string
): Promise<DiagnoseResult> {
  const message = args.message || 'Test minimal OK';

  return {
    success: true,
    action: 'test',
    timestamp,
    message: 'Test minimal réussi',
    data: {
      testMessage: message,
      mcpStatus: 'OK',
      note: 'Cet outil vérifie que le MCP roo-state-manager fonctionne correctement'
    }
  };
}

function appendCountersFields(counters: MessageAppendCounters | null) {
    return {
        anchored: counters?.anchored ?? null,
        held: counters?.held ?? null,
        ambiguous: counters?.ambiguous ?? null,
        preAnchorSkipped: counters?.preAnchorSkipped ?? null,
        preAnchorAbsent: counters?.preAnchorAbsent ?? null,
    };
}

function formatAppendCounters(counters: MessageAppendCounters): string {
    return `anchored ${counters.anchored}, held ${counters.held} (ambiguous ${counters.ambiguous}), ` +
        `pre-anchor skips ${counters.preAnchorSkipped} (absent ${counters.preAnchorAbsent}; per append, not distinct rows)`;
}

/**
 * #5616 — the writer's durable failures (`upsertsFailed`, `lastErrorTs`) and the
 * Claude sessions refused for good (`deterministic`, cursor NOT frozen), for the
 * health summary. Empty string when there is nothing to say.
 * #5616 review: sessions whose message rows were HELD by the #5312 split (write
 * succeeded, budget spent, nothing refused) get their own segment — never "refused".
 */
function formatWriteOutcome(
    writeFailures: WriteOutcomeCounters | null,
    deterministicRefused: Record<string, string>,
    heldClaudeSessions: Record<string, string>,
): string {
    const parts: string[] = [];
    if (writeFailures) {
        parts.push(
            `write failures ${writeFailures.upsertsFailed}` +
            (writeFailures.lastErrorTs ? ` (last ${writeFailures.lastErrorTs})` : '')
        );
    }
    const refused = Object.keys(deterministicRefused);
    if (refused.length > 0) {
        parts.push(`refused for good (deterministic, cursor not frozen): ${refused.join(', ')}`);
    }
    const held = Object.keys(heldClaudeSessions);
    if (held.length > 0) {
        parts.push(`rows held (budget spent, cursor not frozen): ${held.join(', ')}`);
    }
    return parts.length ? `; ${parts.join('; ')}` : '';
}

function formatAge(ageMs: number): string {
    return ageMs < 120_000
        ? `${Math.max(0, Math.round(ageMs / 1000))}s`
        : `${Math.round(ageMs / 60_000)} min`;
}

/**
 * #5324 — the message-append counters `health` reports are the machine's Worker A
 * LEADER's: the refresh that appends runs on the leader alone, so a follower's own
 * counters read `counted` with zeros while the leader appends (ai-01, 11/12 22:33Z).
 * The leader answers live; any other process reads what the leader published.
 */
function messageAppendsForHealth(
    workerA: WorkerAReading,
    own: MessageAppendCounters | null,
    writeFailures: WriteOutcomeCounters | null,
    processStartedAt: string,
): { block: Record<string, unknown>; summary: string } {
    if (workerA.thisProcessIsLeader) {
        // #5616: the leader's live counters; the refused-for-good list comes from
        // its own last published tick (the state lives in the refresh worker).
        const deterministicRefused = workerA.published?.deterministicRefused ?? {};
        const heldClaudeSessions = workerA.published?.heldClaudeSessions ?? {};
        return {
            block: {
                scope: 'machine-leader',
                role: 'leader',
                pid: process.pid,
                leaderPid: process.pid,
                source: 'this-process',
                status: own ? 'counted' : 'no-pg-writer',
                since: processStartedAt,
                publishedAt: null,
                stale: null,
                currentLeader: true,
                ...appendCountersFields(own),
                writeFailures,
                deterministicRefused,
                heldClaudeSessions,
                thisProcess: null,
            },
            summary: `Message appends (this process is the Worker A leader of this machine, PID ${process.pid}, since ${processStartedAt}): ` +
                (own ? formatAppendCounters(own) : 'not counted (no PG writer in this process)') +
                formatWriteOutcome(writeFailures, deterministicRefused, heldClaudeSessions),
        };
    }

    // A follower's own counts are the lazy-load appends it made itself: kept
    // apart, never mixed into the leader's.
    const thisProcess = { status: own ? 'counted' : 'no-pg-writer', ...appendCountersFields(own) };
    const published = workerA.published;

    if (!published) {
        const leader = workerA.lockPid !== null
            ? `(PID ${workerA.lockPid}), which published no counters (leader on a build without #5324, indexing disabled, or no tick completed yet)`
            : '— no readable Worker A lock on this machine — and no leader published counters';
        return {
            block: {
                scope: 'machine-leader',
                role: 'follower',
                pid: process.pid,
                leaderPid: workerA.lockPid,
                source: 'none',
                status: 'no-leader-status',
                since: null,
                publishedAt: null,
                stale: null,
                currentLeader: null,
                ...appendCountersFields(null),
                writeFailures: null,
                deterministicRefused: {},
                heldClaudeSessions: {},
                thisProcess,
            },
            summary: `Message appends: NOT COUNTED — this process (PID ${process.pid}) is a Worker A follower; the counts belong to the machine's leader ${leader}`,
        };
    }

    const caveats: string[] = [];
    if (published.stale) {
        caveats.push(`STALE: no leader tick completed within the ${published.staleAfterMs / 60_000}-min lock window`);
    }
    if (published.fromCurrentLeader === false) {
        caveats.push(`from the PREVIOUS leader: the lock is now held by PID ${workerA.lockPid}, which has not completed a tick yet`);
    } else if (published.fromCurrentLeader === null) {
        caveats.push('Worker A lock unreadable: cannot tell whether this leader is current');
    }

    return {
        block: {
            scope: 'machine-leader',
            role: 'follower',
            pid: process.pid,
            leaderPid: published.pid,
            source: 'leader-status',
            status: published.counters ? 'counted' : 'no-pg-writer',
            since: published.since,
            publishedAt: new Date(published.updatedAt).toISOString(),
            stale: published.stale,
            currentLeader: published.fromCurrentLeader,
            ...appendCountersFields(published.counters),
            writeFailures: published.writeFailures,
            deterministicRefused: published.deterministicRefused,
            heldClaudeSessions: published.heldClaudeSessions,
            thisProcess,
        },
        summary: `Message appends (Worker A leader of this machine, PID ${published.pid}, since ${published.since}, published ${formatAge(published.ageMs)} ago` +
            (caveats.length ? ` — ${caveats.join('; ')}` : '') +
            `; this process, PID ${process.pid}, is a follower: these are the leader's counts, not its own): ` +
            (published.counters ? formatAppendCounters(published.counters) : 'not counted (no PG writer in the leader process)') +
            formatWriteOutcome(published.writeFailures, published.deterministicRefused, published.heldClaudeSessions),
    };
}

function formatMemory(memory: ProcessMemoryMb): string {
    return `${memory.rss} MB (heap used ${memory.heapUsed} of ${memory.heapTotal}, external ${memory.external})`;
}

/**
 * roo-extensions#5670 — memory of the answering process and of the machine's
 * Worker A leader. On a seat with N server processes one of them weighed
 * 1.2 GB against 150-280 MB for the others, and nothing read from a tool said
 * that it was the leader.
 */
function memoryForHealth(workerA: WorkerAReading, own: ProcessMemoryMb): { block: Record<string, unknown>; summary: string } {
    const mine = `this process (PID ${process.pid}) ${formatMemory(own)}`;
    if (workerA.thisProcessIsLeader) {
        return {
            block: { thisProcess: { pid: process.pid, isLeader: true, ...own }, leader: null },
            summary: `Memory: ${mine}, Worker A leader of this machine`,
        };
    }
    const published = workerA.published;
    const memory = published?.memory ?? null;
    return {
        block: {
            thisProcess: { pid: process.pid, isLeader: false, ...own },
            leader: published && memory
                ? {
                    pid: published.pid,
                    publishedAt: new Date(published.updatedAt).toISOString(),
                    stale: published.stale,
                    currentLeader: published.fromCurrentLeader,
                    ...memory,
                }
                : null,
        },
        summary: `Memory: ${mine}; Worker A leader ` + (published && memory
            ? `(PID ${published.pid}) ${formatMemory(memory)}, published ${formatAge(published.ageMs)} ago${published.stale ? ' — STALE' : ''}` +
                (published.fromCurrentLeader === false ? ` — PREVIOUS leader, the lock is now held by PID ${workerA.lockPid}` : '')
            : workerA.lockPid !== null
                ? `(PID ${workerA.lockPid}) NOT MEASURED (it published no memory)`
                : 'NOT MEASURED (no readable leader lock, no published memory)'),
    };
}

/**
 * #1747 sub-issue B: Health-check du cache skeleton 3-tier.
 * Retourne le nombre de skeletons par tier et la configuration active.
 *
 * #4701 — l'action nomme la source qu'elle mesure (le cache mémoire des
 * squelettes) et mesure aussi la source que `list` sert : le tier PostgreSQL.
 * Sans lui, un cache jamais rafraîchi rendait « Total: 0 » à côté d'un `list`
 * à 4 753 conversations (ai-01, 13/11), et un opérateur lisait « 0 conversation ».
 */
async function handleHealthAction(
  _args: DiagnoseArgs,
  timestamp: string
): Promise<DiagnoseResult> {
  const { SkeletonCacheService } = await import('../../services/skeleton-cache.service.js');
  const instance = SkeletonCacheService.getInstance();
  const stats = await instance.getCacheTierStats();

  // #4701 — état du tier PostgreSQL, compté par une requête d'agrégat (le
  // choix est expliqué dans `getPgConversationTierStatus`). Never throws.
  const { getPgConversationTierStatus } = await import('../../services/unified-store/conversation-list-store.js');
  const pgTier = await getPgConversationTierStatus();
  const pgSummary = pgTier.status === 'ready'
    ? `ready — ${pgTier.conversations} conversations`
    : pgTier.status === 'failed'
      ? `failed — ${pgTier.error}`
      : 'disabled (gate off or no store URL)';

  const tierSummary =
    `Tier1(Roo): ${stats.tier1_roo} | ` +
    `Tier2(Claude): ${stats.config.enableClaudeTier ? stats.tier2_claude : 'OFF'} | ` +
    // #3661 (stubs) — resident = stubs + corps hydratés ; l'index est la
    // couche complète (les échecs de lecture stub laissent un écart visible).
    `Tier3(Archives): ${stats.config.enableArchiveTier ? `${stats.tier3_archives} (index ${stats.tier3_index_count}, hydratés ${stats.tier3_hydrated_count}/${stats.tier3_cap_mb} Mo)` : 'OFF'}` +
    // #1747 E — le snapshot a semé le cache ce boot : données servies depuis
    // l'état persisté pendant que le scan GDrive rattrape (ou a rattrapé).
    (stats.tier3_snapshot.seeded
      ? ` | Tier3 snapshot: seeded ${stats.tier3_snapshot.entries} (savedAt ${stats.tier3_snapshot.ageMs !== null ? Math.round(stats.tier3_snapshot.ageMs / 1000) : '?'}s ago)`
      : '');

  // #2766 S2+ (P2): surface cache freshness. Health no longer blocks on a refresh,
  // so the counts reflect the current in-memory snapshot — the consumer sees how
  // fresh that snapshot is (a warm cache returns fresh; a cold one returns total:0
  // + stale:true, which itself is useful health info rather than a 2-minute hang).
  //
  // #2963: Distinguish "not yet measured" from "measured". When the cache has
  // never been refreshed, cacheAgeMs is null — rendering it as "age 0s" was the
  // exact false-positive (56-year cache age computed as Date.now() - 0) that
  // misled operators into thinking the probe had completed.
  const ageSec = stats.cacheAgeMs != null ? Math.round(stats.cacheAgeMs / 1000) : null;
  const freshness = stats.cacheAgeMs === null
    ? ' — NOT YET MEASURED (cache never refreshed; tier counts reflect in-memory snapshot only)'
    : stats.stale
      ? ` — STALE (age ${ageSec}s; refreshes on next read)`
      : ` — fresh (age ${ageSec}s)`;

  // #5278/#5324 — a batch held for long was visible only through a console.warn
  // limited to one line per task per hour. The counts are the machine's Worker A
  // leader's (see messageAppendsForHealth), read without creating any writer.
  const { readMessageAppendCounters, readWriteOutcomeCounters } = await import('../../services/unified-store/writer-factory.js');
  const { readWorkerAStatus, resolveWorkerAMachineId, processStartedAtIso } = await import('../../services/worker-a-status.js');
  const workerA = await readWorkerAStatus(resolveWorkerAMachineId());
  const appends = messageAppendsForHealth(workerA, readMessageAppendCounters(), readWriteOutcomeCounters(), processStartedAtIso());

  // roo-extensions#5670
  const { readProcessMemoryMb } = await import('../../services/worker-a-status.js');
  const memory = memoryForHealth(workerA, readProcessMemoryMb());

  return {
    success: true,
    action: 'health',
    timestamp,
    message: `Skeleton cache health (measured source: memory skeleton cache): ${tierSummary} — Total: ${stats.total}${freshness} | PostgreSQL conversation tier (source served by list when enabled): ${pgSummary} | ${appends.summary} | ${memory.summary}`,
    data: {
      measuredSource: 'memory-skeleton-cache',
      pgConversationTier: pgTier,
      messageAppends: appends.block,
      memoryMb: memory.block,
      tiers: {
        tier1_roo: { enabled: true, count: stats.tier1_roo },
        tier2_claude: { enabled: stats.config.enableClaudeTier, count: stats.tier2_claude },
        tier3_archives: {
          enabled: stats.config.enableArchiveTier,
          count: stats.tier3_archives,
          index_count: stats.tier3_index_count,
          hydrated_count: stats.tier3_hydrated_count,
          estimated_mb: stats.tier3_estimated_mb,
          cap_mb: stats.tier3_cap_mb,
          snapshot: stats.tier3_snapshot,
        },
      },
      totalSkeletons: stats.total,
      envConfig: {
        SKELETON_CLAUDE_TIER: stats.config.enableClaudeTier,
        SKELETON_ARCHIVE_TIER: stats.config.enableArchiveTier,
      },
      cacheAgeMs: stats.cacheAgeMs,
      stale: stats.stale,
    },
  };
}
