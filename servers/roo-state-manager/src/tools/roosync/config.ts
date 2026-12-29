import { z } from 'zod';
import { getRooSyncService } from '../../services/lazy-roosync.js';
import { ConfigSharingServiceError, ConfigSharingServiceErrorCode } from '@vibesync/core/types/errors';
import type { ConfigTarget } from '../../types/config-sharing.js';
import { EnvRotationService } from '../../services/EnvRotationService.js';
import { collectMachineConfig } from '../../services/MachineConfigCollector.js';
import { machineConfigApplyBindings } from '../../services/MachineConfigAppliers.js';
import { hostname } from 'os';
import { promises as fs } from 'fs';
import { basename, join } from 'path';
import { isValidDottedVersion } from '@vibesync/core/utils/int-validator';

/**
 * Claude Code scope pour les configurations MCP
 * Issue #601 - Support scopes officiels Claude Code
 */
export type ClaudeCodeScope = 'user' | 'project' | 'settings';

/**
 * Vocabulaire des cibles apply de BASE (sans les formes préfixées `mcp:`,
 * `services:`, `env:`) — source unique pour la validation du schema ET pour
 * `parseTargets`. Exportée pour que les garde-dérive des tests importent le
 * VRAI vocabulaire au lieu d'une copie à la main (review ai-01 de ms#1715).
 */
export const VALID_BASE_TARGETS: readonly string[] = [
  'modes', 'mcp', 'profiles', 'roomodes', 'model-configs', 'rules',
  'settings', 'claude-config', 'claude-settings', 'modes-yaml',
  'schtasks', 'schedules', 'workspace-template',
];

/**
 * Schema Zod pour roosync_config - Outil unifié de gestion de configuration
 * Issue #601 - Ajout support scope Claude Code
 */
export const ConfigArgsSchema = z.object({
  // Action requise
  action: z.enum(['collect', 'publish', 'apply', 'apply_profile', 'rollback']).describe('Action: collect, publish, apply, apply_profile, or rollback'),

  // Paramètres communs
  machineId: z.string().optional().describe('Machine ID (default: ROOSYNC_MACHINE_ID)'),
  dryRun: z.boolean().optional().describe('Simulate without modifying files (default: false)'),

  // Scope Claude Code (#601)
  scope: z.enum(['user', 'project', 'settings']).optional().describe('Claude Code config scope: user (~/.claude.json), project (.mcp.json), settings (~/.claude/settings.json). Default: user'),

  // Pour collect et apply
  targets: z.array(z.string()).optional().refine(
    (targets) => {
      if (!targets) return true;
      // #4611 — target "all": collecte la MachineConfig unifiée (cases 7/14 de #603).
      // Collect-only, et exclusif avec les autres cibles (le vocabulaire paquets et
      // le vocabulaire MachineConfig ne se mélangent pas dans un même appel).
      if (targets.includes('all')) {
        return targets.length === 1;
      }
      return targets.every(target => {
        if (VALID_BASE_TARGETS.includes(target)) {
          return true;
        }
        if (target.startsWith('mcp:')) {
          const serverName = target.slice(4);
          return serverName && serverName.trim() !== '';
        }
        // #2409 — services:<name> target
        if (target.startsWith('services:')) {
          const serviceName = target.slice(9);
          return serviceName && serviceName.trim() !== '';
        }
        // #2410 — env:<service> target for secret rotation
        if (target.startsWith('env:')) {
          const serviceName = target.slice(4);
          return serviceName && serviceName.trim() !== '';
        }
        return false;
      });
    },
    {
      message: "Target invalide. Valeurs acceptées: all (collect uniquement, exclusif), modes, mcp, profiles, roomodes, model-configs, rules, settings, claude-config, claude-settings, modes-yaml, schtasks, schedules, workspace-template, mcp:<server>, services:<name>, env:<service>"
    }
  ).describe('Targets: all (#4611 — MachineConfig complète en un appel, collect uniquement), modes, mcp, profiles, roomodes, model-configs, rules, settings, claude-config, claude-settings (snapshot masqué de ~/.claude/settings.json, #3545), modes-yaml, schtasks, schedules (.roo/schedules.json, #2411 ID-based merge), workspace-template (#3111 — modèles de workspace, apply create-only, requis workspacePath), mcp:<server>, services:<name>, env:<service>. Default: ["modes", "mcp"]'),

  // Pour publish (requiert collect préalable OU packagePath)
  packagePath: z.string().optional().describe('Package path from collect. If omitted with publish+targets, does collect+publish atomically'),
  version: z.string().optional().describe('Config version (e.g., "2.3.0"). REQUIRED for action=publish'),
  description: z.string().optional().describe('Change description. REQUIRED for action=publish'),

  // Pour apply
  backup: z.boolean().optional().describe('Create local backup before apply (default: true). For apply and apply_profile'),

  // #2413 — Pour apply et apply_profile : validation post-apply
  validate: z.boolean().optional().describe('Validate config is effectively applied after write (default: false). For apply and apply_profile. Profile validation reads .roomodes and state.vscdb.currentApiConfigName.'),

  // Pour apply_profile (#498 Phase 2)
  profileName: z.string().optional().describe('Profile name. REQUIRED for action=apply_profile. E.g. "Production (Qwen 3.5 + GLM-5)"'),
  sourceMachineId: z.string().optional().describe('Source machine ID for model-configs.json (default: local file)'),

  // #2543 Phase 1(b) — target extension for vscdb writes
  targetExtension: z.enum(['roo', 'zoo']).optional().describe('Target extension for vscdb writes. "roo" = RooVeterinaryInc.roo-cline, "zoo" = ZooCodeOrganization.zoo-code. Default: "roo"'),

  // #3111 — workspace destination for target workspace-template
  workspacePath: z.string().optional().describe('Absolute workspace destination. REQUIRED for action=apply/rollback with target workspace-template (#3111). Apply is create-only: existing files are never overwritten, and dryRun defaults to TRUE (writing requires dryRun:false explicitly).')
}).refine(
  (data) => {
    // #4611 — la target "all" est COLLECT-ONLY : elle rend la MachineConfig unifiée
    // (un objet en mémoire), pas un paquet de fichiers. La laisser passer en
    // publish/apply enverrait `['all']` au collecteur de paquets, qui ne connaît
    // pas cette cible — l'échec serait obscur et tardif.
    if (data.targets?.includes('all') && data.action !== 'collect') {
      return false;
    }
    // #3111 — workspace-template : apply/rollback exigent un workspacePath ABSOLU.
    const wtSelected = data.targets?.includes('workspace-template') ?? false;
    if ((data.action === 'apply' || data.action === 'rollback') && wtSelected && !data.workspacePath) {
      return false;
    }
    // #3111 — rollback ne concerne QUE workspace-template (rien d'autre n'a de journal).
    if (data.action === 'rollback' && !wtSelected) {
      return false;
    }
    // Validation spécifique par action
    if (data.action === 'publish') {
      // publish requiert version et description
      if (!data.version || !data.description) {
        return false;
      }
      // publish requiert soit packagePath, soit targets (pour collect+publish atomique)
      if (!data.packagePath && !data.targets) {
        return false;
      }
    }
    if (data.action === 'apply_profile') {
      // apply_profile requiert profileName
      if (!data.profileName) {
        return false;
      }
    }
    return true;
  },
  {
    message: "Pour action=publish: 'version' et 'description' requis + 'packagePath' OU 'targets'. Pour action=apply_profile: 'profileName' requis. La target 'all' est collect-only (#4611). Pour target 'workspace-template': 'workspacePath' requis en apply/rollback (#3111), et 'rollback' exige la target workspace-template."
  }
);

export type ConfigArgs = z.infer<typeof ConfigArgsSchema>;

/**
 * Parse et valide les targets de configuration
 * @param targets - Liste des targets à parser
 * @returns Liste des targets validés
 * @throws ConfigSharingServiceError si un target est invalide
 */
function parseTargets(targets?: string[]): ('modes' | 'mcp' | 'profiles' | 'schtasks' | 'schedules' | 'workspace-template' | `mcp:${string}` | `services:${string}` | `env:${string}`)[] {
  if (!targets) return [];

  return targets.map(target => {
    if (target.startsWith('mcp:')) {
      const serverName = target.slice(4);
      if (!serverName || serverName.trim() === '') {
        throw new ConfigSharingServiceError(
          `Format de target MCP invalide: '${target}'. Le nom du serveur ne peut pas être vide.`,
          ConfigSharingServiceErrorCode.INVALID_TARGET_FORMAT,
          { target }
        );
      }
      return target as `mcp:${string}`;
    }

    // #2409 — services:<name> target
    if (target.startsWith('services:')) {
      const serviceName = target.slice(9);
      if (!serviceName || serviceName.trim() === '') {
        throw new ConfigSharingServiceError(
          `Format de target services invalide: '${target}'. Le nom du service ne peut pas être vide.`,
          ConfigSharingServiceErrorCode.INVALID_TARGET_FORMAT,
          { target }
        );
      }
      return target as `services:${string}`;
    }

    // #2410 — env:<service> target for secret rotation
    if (target.startsWith('env:')) {
      const serviceName = target.slice(4);
      if (!serviceName || serviceName.trim() === '') {
        throw new ConfigSharingServiceError(
          `Format de target env invalide: '${target}'. Le nom du service ne peut pas être vide.`,
          ConfigSharingServiceErrorCode.INVALID_TARGET_FORMAT,
          { target }
        );
      }
      return target as `env:${string}`;
    }

    if (VALID_BASE_TARGETS.includes(target)) {
      return target as any;
    }

    throw new ConfigSharingServiceError(
      `Target invalide: '${target}'. Valeurs acceptées: modes, mcp, profiles, roomodes, model-configs, rules, settings, claude-config, claude-settings, modes-yaml, schtasks, schedules, workspace-template, mcp:<nomServeur>, services:<nomService>, env:<nomService>`,
      ConfigSharingServiceErrorCode.INVALID_TARGET_FORMAT,
      { target }
    );
  });
}

// ---------------------------------------------------------------------------
// #2766 S2+ — Temp-package teardown helpers (prevent host degradation).
//
// ConfigSharingService.collectConfig() writes its package into
// `join(process.cwd(), 'temp', 'config-collect-${Date.now()}')`
// (ConfigSharingService.ts:59). Nothing tore that dir down after publish, so
// 2663 orphan dirs (4.9 MB) accumulated under servers/roo-state-manager/temp/
// on po-2023 alone. These helpers let the tool layer clean up only the dirs
// WE produced — an explicit external packagePath passed by a caller is never
// deleted.
// ---------------------------------------------------------------------------

/**
 * True iff `packagePath` is a temp dir produced by our own collectConfig.
 * Guards teardown so a caller-supplied path is never removed.
 */
function isCollectTempPackage(packagePath: string | undefined | null): boolean {
  if (!packagePath || typeof packagePath !== 'string') return false;
  if (!basename(packagePath).startsWith('config-collect-')) return false;
  // Must live under a `temp` directory (collectConfig: join(cwd, 'temp', ...)).
  // Normalize separators so the check is cross-platform.
  const normalized = packagePath.replace(/\\/g, '/');
  return /\/temp\//.test(normalized);
}

/**
 * Best-effort recursive removal of a temp package dir. Never throws: a failed
 * cleanup is preferable to failing the user's publish/collect result.
 */
async function safeCleanupTempPackage(packagePath: string): Promise<void> {
  try {
    await fs.rm(packagePath, { recursive: true, force: true });
  } catch {
    // Swallow: residual gitignored temp dir is harmless vs. breaking the call.
  }
}

// #2964 (point 3) — retention cap for collect temp packages.
// collectConfig (ConfigSharingService.ts:59) writes to `join(cwd, 'temp',
// 'config-collect-<ms>')` with no retention, so the dir grows unbounded
// (32 157 dirs observed on web1, ~150/day steady since 2025-12-27). Each collect now
// sweeps stale packages older than COLLECT_TEMP_MAX_AGE_MS. The sweep is
// throttled to one per COLLECT_TEMP_PRUNE_INTERVAL_MS so the high caller
// rate (~150/day) doesn't turn every collect into a full enumeration.
const COLLECT_TEMP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const COLLECT_TEMP_PRUNE_INTERVAL_MS = 60 * 60 * 1000; // sweep at most hourly
let lastCollectTempPruneAt = 0;

/**
 * Core sweep: remove every `config-collect-*` subdir under `tempDir` whose
 * mtime is older than `maxAgeMs` (relative to `now`). Returns the count
 * removed. Pure (no global state, no clock) so it is unit-testable with a
 * controlled tempDir + clock. Never throws.
 */
export async function sweepCollectTempPackages(
  tempDir: string,
  maxAgeMs: number,
  now: number
): Promise<number> {
  let removed = 0;
  let entries: string[];
  try {
    entries = await fs.readdir(tempDir);
  } catch {
    return 0; // temp dir missing or unreadable — nothing to sweep
  }
  for (const entry of entries) {
    if (!entry.startsWith('config-collect-')) continue;
    const dirPath = join(tempDir, entry);
    try {
      const st = await fs.stat(dirPath);
      if (now - st.mtimeMs > maxAgeMs) {
        await fs.rm(dirPath, { recursive: true, force: true });
        removed++;
      }
    } catch {
      // individual entry failure doesn't abort the sweep
    }
  }
  return removed;
}

/**
 * Throttled retention sweep run on every collect. Defers to
 * {@link sweepCollectTempPackages} with the production temp root + clock.
 */
async function pruneCollectTempPackages(): Promise<void> {
  const now = Date.now();
  if (now - lastCollectTempPruneAt < COLLECT_TEMP_PRUNE_INTERVAL_MS) return;
  lastCollectTempPruneAt = now;
  await sweepCollectTempPackages(join(process.cwd(), 'temp'), COLLECT_TEMP_MAX_AGE_MS, now);
}

/**
 * Gestion de configuration RooSync (collect, publish, apply)
 *
 * @param args - Arguments avec action ('collect', 'publish', ou 'apply')
 * @returns Résultat de l'opération avec status et données spécifiques à l'action
 * @throws ConfigSharingServiceError en cas d'erreur
 */
export async function roosyncConfig(args: ConfigArgs) {
  const { action, machineId, dryRun = false, scope } = args;

  try {
    const rooSyncService = await getRooSyncService();
    const configSharingService = rooSyncService.getConfigSharingService();

    // #2410 — Env rotation short-circuit (different workflow: encrypt direct, no file collect)
    const envTargets = (args.targets || []).filter((t: string) => t.startsWith('env:'));
    if (envTargets.length > 0) {
      const envService = new EnvRotationService();
      const configService = rooSyncService.getConfigService();
      const sharedStatePath = configService.getSharedStatePath();

      if (action === 'publish') {
        const { version, description } = args;
        if (!version || !description) {
          throw new ConfigSharingServiceError(
            "env: publish requiert 'version' et 'description'",
            ConfigSharingServiceErrorCode.INVALID_TARGET_FORMAT,
            { targets: envTargets }
          );
        }
        const results = [];
        for (const target of envTargets) {
          const serviceName = target.slice(4);
          // Default .env path: same directory as roo-state-manager
          const envPath = process.env[`${serviceName.toUpperCase()}_ENV_PATH`]
            || `config/${serviceName}/.env`;
          const result = await envService.publish({
            service: serviceName,
            envPath,
            sharedStatePath,
            version,
            description,
            machineId: machineId || process.env.ROOSYNC_MACHINE_ID || process.env.COMPUTERNAME || 'unknown',
            dryRun,
          });
          results.push(result);
        }
        return { status: 'success', results };
      }

      if (action === 'apply') {
        const { backup = true } = args;
        const results = [];
        for (const target of envTargets) {
          const serviceName = target.slice(4);
          const targetEnvPath = process.env[`${serviceName.toUpperCase()}_ENV_PATH`]
            || `config/${serviceName}/.env`;
          const result = await envService.apply({
            service: serviceName,
            targetEnvPath,
            sharedStatePath,
            backup,
            dryRun,
          });
          results.push(result);
        }
        return { status: 'success', results };
      }

      // collect not applicable for env (use publish directly)
      return {
        status: 'warning',
        message: 'env: targets use publish/apply only. Collect is not applicable for encrypted secrets.',
      };
    }

    switch (action) {
      case 'collect': {
        // Action collect: Collecte la configuration locale
        const { targets = ['modes', 'mcp'] } = args;

        // #4611 (cases 7 + 14 de #603) — targets:["all"] returns the unified
        // MachineConfig built from the real files of this machine, instead of a
        // file package. Same tool, no new MCP tool surface, so RSM stays at 18
        // exposed tools (explicit constraint of #4611).
        if (targets.includes('all')) {
          const configService = rooSyncService.getConfigService();
          const homeDir = process.env.USERPROFILE || process.env.HOME;
          const machineConfig = await collectMachineConfig({
            machineId: machineId
              || process.env.ROOSYNC_MACHINE_ID
              || process.env.COMPUTERNAME
              || hostname().toLowerCase(),
            role: process.env.ROOSYNC_ROLE === 'coordinator' ? 'coordinator' : 'executor',
            roots: {
              ...(homeDir ? { homeDir } : {}),
              projectPath: process.cwd(),
              rooExtensionsPath: process.env.ROOSYNC_WORKSPACE_PATH || process.cwd(),
              sharedStatePath: configService.getSharedStatePath(),
            },
          });

          const rooServerCount = machineConfig.roo.mcpServers.length;
          const claudeServerCount = machineConfig.claude.mcpServers?.length ?? 0;
          // #4611 case 8 — every section bound to its EXISTING apply target (or an
          // explicit read-only verdict). No new write path: applying stays
          // `action:"apply", targets:[...]` with the same vocabulary.
          const applyBindings = machineConfigApplyBindings(machineConfig);
          return {
            status: 'success',
            message: `MachineConfig collectée pour ${machineConfig.machineId} — ${rooServerCount} serveurs MCP Roo, ${claudeServerCount} serveurs MCP Claude, ${applyBindings.filter(b => b.target !== null).length}/${applyBindings.length} sections rattachées à une cible apply`,
            machineConfig,
            applyBindings,
          };
        }

        // #2964 (point 3) — best-effort retention sweep (throttled hourly).
        // Runs before collectConfig so stale packages are reclaimed even on
        // dryRun calls. Never throws; never blocks on failure.
        await pruneCollectTempPackages();

        const result = await configSharingService.collectConfig({
          targets: targets as ConfigTarget[],
          dryRun,
          scope // Issue #601 - Pass scope to collect
        });

        if (result.filesCount === 0) {
          // #2766 S2+ — Empty collect: tear down the useless temp dir instead of
          // leaving a dangling packagePath the caller can't use (and would leak).
          if (isCollectTempPackage(result.packagePath)) {
            await safeCleanupTempPackage(result.packagePath);
          }
          return {
            status: 'warning',
            message: `Aucun fichier collecté pour les targets: ${targets.join(', ')}. Vérifiez que les répertoires sources existent.`,
            totalSize: result.totalSize,
            manifest: result.manifest
          };
        }

        // #2964 — dryRun: a preview must not persist a package to disk. The service
        // ignores options.dryRun (collectConfig unconditionally mkdir+writeFile), so
        // we tear down the temp dir at the tool layer after computing the manifest.
        // Reuses the #884 teardown helpers. Returns the same manifest/filesCount/
        // totalSize as a normal collect — only packagePath is withheld.
        if (dryRun && isCollectTempPackage(result.packagePath)) {
          await safeCleanupTempPackage(result.packagePath);
          return {
            status: 'success',
            message: `Configuration collectée avec succès (${result.filesCount} fichiers) — dry-run, paquet non persisté.`,
            totalSize: result.totalSize,
            manifest: result.manifest
          };
        }

        return {
          status: 'success',
          message: `Configuration collectée avec succès (${result.filesCount} fichiers)`,
          packagePath: result.packagePath,
          totalSize: result.totalSize,
          manifest: result.manifest
        };
      }

      case 'publish': {
        // Action publish: Publie vers le stockage partagé
        const { version, description, packagePath, targets } = args;

        // #4010 : claude-settings vit sous canon semver — une version date ou
        // texte libre crée un dossier qui déclasse les lectures de snapshot.
        if (targets && (targets as string[]).includes('claude-settings')) {
          const bare = (version ?? '').replace(/^v+/, '');
          if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.+-]+)?$/.test(bare)) {
            throw new ConfigSharingServiceError(
              `version "${version}" invalide pour claude-settings : canon semver uniquement (ex. "1.1.1") — les dates/texte libre empoisonnent la résolution de snapshot (#4010)`,
              ConfigSharingServiceErrorCode.PUBLISH_FAILED,
              { args }
            );
          }
        }

        // Workflow atomique collect+publish si targets fourni sans packagePath
        let finalPackagePath = packagePath;
        let autoCollected = false;
        if (!packagePath && targets) {
          // Collect automatique
          const collectResult = await configSharingService.collectConfig({
            targets: targets as ConfigTarget[],
            dryRun,
            scope // Issue #601 - Pass scope to collect
          });
          finalPackagePath = collectResult.packagePath;
          autoCollected = true; // #2766 S2+ — we created it, we own its teardown
        }

        if (!finalPackagePath) {
          throw new ConfigSharingServiceError(
            'packagePath requis pour publish (ou fournir targets pour collect+publish atomique)',
            ConfigSharingServiceErrorCode.PUBLISH_FAILED,
            { args }
          );
        }

        // #2766 S2+ — Teardown the temp package dir after publish (success OR
        // failure). publishConfig has copied the package into shared state; the
        // temp/ source is dead weight that accumulates indefinitely. Clean up
        // dirs WE produced (auto-collected, or an explicit packagePath that
        // matches our collect temp pattern = collect→publish flow). External
        // caller paths are never deleted.
        const shouldCleanup = autoCollected || isCollectTempPackage(finalPackagePath);

        // #4695 — dryRun: a preview must not publish. publishConfig has no
        // dryRun support (it copies the package into the shared state), so the
        // tool layer short-circuits before the call — mirroring the collect
        // dryRun contract (#2964): same summary fields, packagePath withheld,
        // nothing persisted. The finally-style teardown below still reclaims
        // an auto-collected temp package (the collect DID stage one locally).
        if (dryRun) {
          const previewMachineId = machineId
            || process.env.ROOSYNC_MACHINE_ID
            || process.env.COMPUTERNAME
            || 'local';
          try {
            return {
              status: 'success',
              message: `dry-run : publication de la version ${version} pour ${previewMachineId} simulée — rien n'a été écrit dans le stockage partagé (#4695).`,
              dryRun: true,
              version,
              machineId: previewMachineId
            };
          } finally {
            if (shouldCleanup) {
              await safeCleanupTempPackage(finalPackagePath!);
            }
          }
        }

        try {
          const result = await configSharingService.publishConfig({
            packagePath: finalPackagePath,
            version: version!,
            description: description!,
            machineId,
            // #4695 — le flag est transmis au service. La preview outil
            // ci-dessus court-circuite avant cet appel (contrat ms#1746),
            // donc dryRun est toujours faux ici aujourd'hui : le garde-fou
            // effectif vit dans le service, qui couvre tout autre appelant.
            dryRun
          });

          return {
            status: 'success',
            message: `Configuration publiée avec succès pour la machine ${result.machineId || 'locale'}`,
            version: result.version,
            targetPath: result.path,
            machineId: result.machineId
          };
        } finally {
          if (shouldCleanup) {
            await safeCleanupTempPackage(finalPackagePath);
          }
        }
      }

      case 'apply': {
        // Action apply: Applique une configuration depuis le stockage
        const { version, targets, backup = true, validate } = args;

        // Vérifier la version de configuration requise
        const configService = rooSyncService.getConfigService();
        const currentVersion = await configService.getConfigVersion();

        // Bug #305: Gérer le cas où currentVersion est null
        if (version && version !== 'latest') {
          if (currentVersion) {
            // #4002 — refuse malformed version strings ('v2', 'NaN.x.x', etc.) BEFORE
            // parseInt. Without this, parseInt('v2')=NaN, NaN!==NaN triggers a
            // bogus "Incompatibilité" error and a 'vNaN.x.x' suggestion.
            if (!isValidDottedVersion(version)) {
              throw new ConfigSharingServiceError(
                `Format de version invalide: '${version}' doit etre de la forme 'MAJOR[.MINOR[.PATCH]]' (chiffres separes par des points, sans prefixe 'v').`,
                ConfigSharingServiceErrorCode.COLLECTION_FAILED,
                {
                  requestedVersion: version,
                  expectedFormat: '<digits>.<digits>[.<digits>]'
                }
              );
            }
            // Comparer les versions majeures (premier chiffre)
            const currentMajor = parseInt(currentVersion.split('.')[0], 10);
            const requestedMajor = parseInt(version.split('.')[0], 10);

            if (currentMajor !== requestedMajor) {
              throw new ConfigSharingServiceError(
                `Incompatibilité de version de configuration: actuelle=${currentVersion}, requise=${version}`,
                ConfigSharingServiceErrorCode.COLLECTION_FAILED,
                {
                  currentVersion,
                  requestedVersion: version,
                  currentMajor,
                  requestedMajor,
                  suggestion: `Utilisez 'latest' ou une version compatible (v${currentMajor}.x.x)`
                }
              );
            }
          }
        }

        const parsedTargets = parseTargets(targets);
        // #3111 — dryRun par défaut = TRUE dès que workspace-template est demandé :
        // sans valeur explicite, TOUTE la passe simule (jamais un mélange
        // « wt simulé / autres cibles écrites »). `dryRun:false` reste explicite.
        const effectiveDryRun = args.dryRun === undefined && parsedTargets.includes('workspace-template')
          ? true
          : args.dryRun;

        const result = await configSharingService.applyConfig({
          version,
          machineId,
          targets: parsedTargets,
          backup,
          // #3111 — valeur BRUTE quand elle est posée : pour target
          // workspace-template, `undefined` simule (seul `false` explicite écrit).
          dryRun: effectiveDryRun,
          scope, // Issue #601 - Pass scope to apply
          validate, // #2413 - Propagate validate flag
          workspacePath: args.workspacePath // #3111 - required for workspace-template
        });

        // #2413 — Si validation activée et drift détecté, marquer le statut comme drift
        const validationFailed = !!result.validation && result.validation.success === false;
        const overallSuccess = result.success && !validationFailed;

        const wtSimulate = result.workspaceTemplate?.simulate === true;

        let message = overallSuccess
          ? (result.validation ? 'Configuration appliquée et validée avec succès' : 'Configuration appliquée avec succès')
          : (validationFailed ? 'Configuration appliquée mais drift détecté lors de la validation' : 'Échec de l\'application de la configuration');
        if (overallSuccess && wtSimulate) {
          message = `workspace-template: dry-run — ${result.workspaceTemplate!.created.length} fichier(s) prévu(s), rien n'a été écrit (dryRun:false pour écrire)`;
        }

        return {
          status: overallSuccess ? 'success' : (validationFailed ? 'drift' : 'error'),
          message,
          filesApplied: result.filesApplied,
          backupPath: result.backupPath,
          errors: result.errors,
          validation: result.validation,
          workspaceTemplate: result.workspaceTemplate,
          schtasks: result.schtasks
        };
      }

      case 'apply_profile': {
        // Action apply_profile: Applique un profil de modèle (#498 Phase 2)
        const { profileName, sourceMachineId, backup = true, validate, targetExtension } = args;

        if (!profileName) {
          throw new ConfigSharingServiceError(
            'profileName est requis pour action=apply_profile',
            ConfigSharingServiceErrorCode.COLLECTION_FAILED,
            { args }
          );
        }

        const result = await configSharingService.applyProfile({
          profileName,
          sourceMachineId,
          backup,
          dryRun,
          targetExtension,
          validate // #2413 - Propagate validate flag
        });

        const modesMsg = result.roomodesGenerated
          ? ` + .roomodes régénéré`
          : result.errors?.some(e => e.includes('génération') || e.includes('generation'))
            ? ` (⚠️ .roomodes non régénéré)`
            : '';

        // #2413 — Si validation activée et drift détecté, statut "drift" (pas pure error)
        const validationFailed = !!result.validation && result.validation.success === false;
        const validationMsg = result.validation
          ? (result.validation.success ? ' + validation OK' : ` + drift détecté (${result.validation.drift?.length || 0} entrées)`)
          : '';

        return {
          status: !result.success
            ? 'error'
            : (validationFailed ? 'drift' : 'success'),
          message: result.success
            ? `Profil '${result.profileName}' appliqué avec succès (${result.modesConfigured} modes, ${result.apiConfigsCount} configs API${modesMsg}${validationMsg})`
            : `Échec de l'application du profil '${result.profileName}'`,
          profileName: result.profileName,
          modesConfigured: result.modesConfigured,
          apiConfigsCount: result.apiConfigsCount,
          backupPath: result.backupPath,
          changes: result.changes,
          roomodesGenerated: result.roomodesGenerated,
          vscdbWritten: result.vscdbWritten,
          errors: result.errors,
          validation: result.validation
        };
      }

      // #3111 — rollback de la cible workspace-template (journal create-only)
      case 'rollback': {
        const { targets, workspacePath } = args;

        const result = await configSharingService.rollbackWorkspaceTemplateConfig({
          targets: parseTargets(targets),
          workspacePath,
          dryRun: args.dryRun
        });

        const removed = result.filesRemoved;
        const skipped = result.filesSkippedModified;
        const skippedNote = skipped > 0
          ? ` — ${skipped} fichier(s) modifié(s) depuis l'apply épargné(s) (journal conservé)`
          : '';
        return {
          status: result.success ? 'success' : 'error',
          message: result.success
            ? (result.dryRun
              ? `Rollback workspace-template simulé — ${removed} fichier(s) seraient supprimés${skippedNote}`
              : `Rollback workspace-template effectué — ${removed} fichier(s) supprimés, ${result.dirsRemoved} répertoire(s) élagués${skippedNote}`)
            : 'Échec du rollback workspace-template',
          filesRemoved: result.filesRemoved,
          filesSkippedModified: result.filesSkippedModified,
          dirsRemoved: result.dirsRemoved,
          journalPath: result.journalPath,
          errors: result.errors
        };
      }

      default:
        throw new ConfigSharingServiceError(
          `Action invalide: ${action}. Valeurs acceptées: collect, publish, apply, apply_profile, rollback`,
          ConfigSharingServiceErrorCode.COLLECTION_FAILED,
          { action }
        );
    }
  } catch (error) {
    if (error instanceof ConfigSharingServiceError) {
      throw error;
    }
    const errorCode = action === 'publish' ? ConfigSharingServiceErrorCode.PUBLISH_FAILED
      : ConfigSharingServiceErrorCode.COLLECTION_FAILED;
    throw new ConfigSharingServiceError(
      `Erreur lors de l'opération ${action}: ${error instanceof Error ? error.message : String(error)}`,
      errorCode,
      { originalError: error instanceof Error ? error.message : String(error), args }
    );
  }
}
