import * as os from 'os';
import * as fs from 'fs/promises';
import * as path from 'path';
import { execSync, exec } from 'child_process';
import { promisify } from 'util';
import { FullInventory, InventoryData, McpServerInfo, RooModeInfo, ScriptInfo, ClaudeConfigInfo, BootResilienceInfo } from '../../types/inventory';
import { PowerShellExecutor } from '../PowerShellExecutor';
import { readJSONFileWithoutBOM } from '../../utils/encoding-helpers.js';
import { InventoryCollectorError, InventoryCollectorErrorCode } from '@vibesync/core/types/errors';
import { getSharedStatePath, ensureStoreSubdir } from '../../utils/shared-state-path.js';
import { maskSecretTextForPublication } from '@vibesync/core/utils/secret-redaction';
import { getActiveMcpSettingsPath } from '../../utils/extension-paths.js';
import { findRooExtensionsRoot as findRepoRoot } from '../../utils/repo-root.js';
// #4131 Phase D — inventaires PG-premier (roosync_store_meta, migrations/012)
import {
  inventoryMetaKey,
  readStoreMetaValue,
  storeMetaUrl
} from '../unified-store/store-meta.js';
import { isPgFlagExplicitlyOff } from '@vibesync/core/services/unified-store/pg-flags';
// #4131 Phase D (décision ai-01, 04/12 19:46Z) — retry borné sur les pannes
// PG transitoires, et refus du repli miroir sous PG_PRIMARY.
import {
  formatPgSaveFailedLog,
  saveInventoryToPgWithBoundedRetry
} from './inventory-pg-save.js';
import { describeError } from '../../utils/error-format.js';
import { createLogger } from '@vibesync/core/utils/logger';

/**
 * #4131 Phase D (fin du double-écriture, 03/11) — kill-switch du miroir GDrive
 * des inventaires. Non défini (défaut) : après une écriture PG réussie, le
 * fichier `inventories/{machineId}.json` n'est plus écrit. `=0` (ou une autre
 * graphie OFF de pg-flags) : le miroir est réécrit comme avant.
 */
export const INVENTORY_PG_PRIMARY_ENV = 'UNIFIED_STORE_INVENTORY_PG_PRIMARY';

/**
 * #4131 grain G-INV — verdict d'une publication d'inventaire, consommé par le
 * CLI `scripts/rsm-inventory-save.mjs` : la tâche planifiée d'inventaire doit
 * savoir si PG a pris l'écriture (le journal seul ne se parse pas).
 * `refused` ne peut venir que d'un appel DIRECT à saveToSharedState avec une
 * casse non canonique — publishExternalInventory normalise avant.
 */
export interface InventorySaveOutcome {
  pgSaved: boolean;
  mirrorSaved: boolean;
  refused?: 'machineId-non-canonical';
}

/**
 * Lazy logger — ce module est importé par des tests qui mockent `fs` avec un
 * double partiel, et `createLogger` touche le système de fichiers dans son
 * constructeur (même raison que conversation-list-store.ts). Les lignes
 * PG/miroir passent par le journal RSM (mesurables, #4131 Phase D).
 */
let cachedInvLogger: ReturnType<typeof createLogger> | null = null;
function invLogger(): ReturnType<typeof createLogger> {
  if (!cachedInvLogger) cachedInvLogger = createLogger('InventoryService');
  return cachedInvLogger;
}

// #3975: promisify paresseux — des tests mockent child_process avec execSync seul
// (export exec absent) ; un promisify(exec) top-level y explose au chargement module.
type ExecAsyncFn = (cmd: string, opts: any) => Promise<{ stdout: string; stderr: string }>;
let execAsyncFn: ExecAsyncFn | null = null;

export class InventoryService {
  private static instance: InventoryService;
  private readonly ROO_EXTENSIONS_PATH: string;
  private readonly ROO_CONFIG_PATH: string;
  private readonly SCRIPTS_PATH: string;
  private readonly CLAUDE_JSON_PATH: string; // #489: Ajout chemin vers ~/.claude.json
  private readonly PROJECT_MCP_JSON_PATH: string; // #601: Ajout chemin vers .mcp.json (project scope)
  private readonly CLAUDE_SETTINGS_PATH: string; // #601: Ajout chemin vers ~/.claude/settings.json (settings scope)
  // #3975: cache de la sonde bootResilience — un spawn PowerShell par heure de process max
  private static readonly BOOT_RESILIENCE_TTL_MS = 60 * 60 * 1000;
  private bootResilienceCache?: { data: BootResilienceInfo; at: number };

  /**
   * Détecte la racine roo-extensions en remontant l'arborescence depuis process.cwd()
   * Recherche un répertoire contenant CLAUDE.md (fichier caractéristique de roo-extensions)
   * #2406 P1-c — délègue à l'util partagé (aussi consommé par ConfigNormalizationService)
   */
  private static findRooExtensionsRoot(): string {
    return findRepoRoot();
  }

  private constructor() {
    // Define paths relative to the assumed workspace root or user home
    // In a real scenario, these might be configurable or auto-detected
    const userHome = os.homedir();
    this.ROO_EXTENSIONS_PATH = InventoryService.findRooExtensionsRoot();
    this.ROO_CONFIG_PATH = path.join(this.ROO_EXTENSIONS_PATH, 'roo-config');
    this.SCRIPTS_PATH = path.join(this.ROO_EXTENSIONS_PATH, 'scripts');
    this.CLAUDE_JSON_PATH = path.join(userHome, '.claude.json'); // #489: Ajout chemin ~/.claude.json
    // #601: Claude Code scopes - project and settings
    this.PROJECT_MCP_JSON_PATH = path.join(this.ROO_EXTENSIONS_PATH, '.mcp.json'); // Project MCPs
    this.CLAUDE_SETTINGS_PATH = path.join(userHome, '.claude', 'settings.json'); // Settings scope (env, hooks, permissions)
  }

  /**
   * Chemin du fichier mcp_settings.json de l'extension VS Code ACTIVE (Roo ou Zoo).
   *
   * Accesseur (et non champ) pour deux raisons, dans cet ordre d'importance :
   *
   * 1. `getActiveMcpSettingsPath()` sonde le disque pour déterminer l'extension
   *    installée (Roo `rooveterinaryinc.roo-cline` vs Zoo `zoocodeorganization.zoo-code`).
   *    L'ancien `getMcpSettingsPath()` était env-only et retombait toujours sur Roo :
   *    sur une machine migrée vers Zoo, `paths.mcpSettings` pointait vers un répertoire
   *    inexistant, et `collectMcpServers()` / `ConfigSharingService.collectMcpSettings()`
   *    renvoyaient silencieusement un inventaire vide.
   *
   * 2. La résolution doit avoir lieu à l'APPEL, pas au chargement du module ni à la
   *    construction du singleton — `process.env` et l'état du disque peuvent changer
   *    après l'instanciation. Voir la même mise en garde dans
   *    `src/tools/manage-mcp-settings.ts` (incidents 2026-03-08 ai-01 et 2026-03-10 po-2026).
   */
  private get MCP_SETTINGS_PATH(): string {
    return getActiveMcpSettingsPath();
  }

  public static getInstance(): InventoryService {
    if (!InventoryService.instance) {
      InventoryService.instance = new InventoryService();
    }
    return InventoryService.instance;
  }

  public async getMachineInventory(machineId?: string): Promise<FullInventory> {
  const finalMachineId = machineId || os.hostname();
  const localHostname = os.hostname();

  // Normaliser le machineId en minuscules pour correspondre au nom de fichier
  const normalizedMachineId = finalMachineId.toLowerCase();

  // Si machineId est fourni et différent de l'hôte local, charger l'inventaire distant
  if (machineId && machineId.toLowerCase() !== localHostname.toLowerCase()) {
    return await this.loadRemoteInventory(normalizedMachineId);
  }

  // Pour la machine locale, toujours collecter l'inventaire frais
  // FIX: L'ancien code chargeait le fichier GDrive en cache et ne le rafraîchissait jamais
  // car loadRemoteInventory réussissait si le fichier existait (même périmé)
  // Collecter l'inventaire local
  const inventoryData: InventoryData = {
    mcpServers: await this.collectMcpServers(),
    slashCommands: [], // Not implemented in script
    terminalCommands: { allowed: [], restricted: [] }, // Not implemented in script
    rooModes: await this.collectRooModes(),
    sdddSpecs: [], // #1843 LOW #9: stubs inlined (never collected, bloats inventory)
    scripts: { categories: {}, all: [] },
    tools: {}, // Skipped in script
    systemInfo: {
      os: `${os.type()} ${os.release()}`,
      hostname: os.hostname().toLowerCase(),
      username: os.userInfo().username,
      powershellVersion: await this.getPowershellVersion()
    },
    claudeConfig: await this.collectClaudeConfig(), // #489: Ajout collecte ~/.claude.json
    bootResilience: await this.collectBootResilience() // #3975
  };

  const inventory: FullInventory = {
    machineId: normalizedMachineId,
    timestamp: new Date().toISOString(),
    inventory: inventoryData,
    paths: {
      rooExtensions: this.ROO_EXTENSIONS_PATH,
      mcpSettings: this.MCP_SETTINGS_PATH,
      rooConfig: this.ROO_CONFIG_PATH,
      scripts: this.SCRIPTS_PATH,
      claudeJson: this.CLAUDE_JSON_PATH, // #489: Ajout chemin ~/.claude.json
      // #601: Claude Code scopes - project and settings
      projectMcpJson: this.PROJECT_MCP_JSON_PATH, // Project scope (.mcp.json)
      claudeSettings: this.CLAUDE_SETTINGS_PATH // Settings scope (~/.claude/settings.json)
    }
  };

  // CORRECTION #322: Sauvegarder l'inventaire dans le shared state pour permettre à compare_config de fonctionner
  await this.saveToSharedState(inventory);

  return inventory;
}

/**
 * Charge l'inventaire d'une machine distante depuis le partage RooSync
 * @param machineId - Identifiant de la machine distante
 * @returns L'inventaire complet de la machine distante
 * @throws Error si l'inventaire n'existe pas ou si le chemin de partage n'est pas configuré
 */
private async loadRemoteInventory(machineId: string): Promise<FullInventory> {
  const sharedPath = process.env.ROOSYNC_SHARED_PATH;

  // #4131 Phase D (bloqueur 03/11) : la ligne PG (`roosync_store_meta`,
  // clé `inventory:{machineId}`) est la nouvelle surface ; le fichier
  // GDrive ne sert que lorsque la ligne est absente (contrat migration-012 :
  // la DONNÉE décide). Une ligne PG corrompue est une erreur TYPIÉE, jamais
  // un repli silencieux vers un fichier périmé. Review ms#1563 (Hermes 🟡) :
  // la branche PG passe AVANT la garde ROOSYNC_SHARED_PATH — « le service
  // démarre sans GDrive » (03/11) doit tenir même si l'exploitant retire la
  // variable en même temps que le montage, pas seulement le répertoire.
  if (storeMetaUrl()) {
    try {
      const raw = await readStoreMetaValue(inventoryMetaKey(machineId));
      if (raw !== null) {
        let inventory: FullInventory;
        try {
          inventory = JSON.parse(raw) as FullInventory;
        } catch {
          // Review ms#1563 (Hermes 🟡) : une ligne EXISTANTE mais illisible
          // n'est pas une absence — le repli fichier servirait un inventaire
          // périmé à la place d'une vérité endommagée, en silence.
          throw new InventoryCollectorError(
            `Ligne PG inventory:${machineId} illisible (JSON invalide) — pas de repli fichier`,
            InventoryCollectorErrorCode.INVENTORY_PARSE_FAILED,
            { machineId, rawPreview: String(raw).slice(0, 80) }
          );
        }
        // ms#1622 : l'écrivain normalise la CLÉ (`inventory:{id minuscule}`)
        // mais laisse la casse NATIVE dans le contenu. Comparer à l'identique
        // refuse donc une ligne que les lecteurs servent — même idiome que
        // InventoryCollector/InventoryCollectorWrapper (#4131).
        if (String(inventory.machineId).toLowerCase() !== String(machineId).toLowerCase()) {
          throw new InventoryCollectorError(
            `Incohérence dans l'inventaire (PG): machineId de la ligne (${inventory.machineId}) ` +
            `diffère du machineId demandé (${machineId})`,
            InventoryCollectorErrorCode.INVENTORY_PARSE_FAILED,
            { requestedMachineId: machineId, actualMachineId: inventory.machineId }
          );
        }
        invLogger().info(`[inventory] '${machineId}' servi depuis PG (#4131)`);
        return inventory;
      }
      invLogger().info(`[inventory] '${machineId}' absent de PG — repli fichier GDrive`);
    } catch (error: any) {
      if (error instanceof InventoryCollectorError) {
        throw error;
      }
      // PG injoignable : repli fichier si configuré, dit dans le journal.
      invLogger().warn('[inventory] lecture PG impossible — repli fichier GDrive', {
        machineId,
        error: String(error)
      });
    }
  }

  if (!sharedPath) {
    throw new InventoryCollectorError(
      'ROOSYNC_SHARED_PATH n\'est pas configuré. Impossible de charger l\'inventaire distant.',
      InventoryCollectorErrorCode.SHARED_STATE_NOT_ACCESSIBLE,
      { machineId, method: 'loadRemoteInventory' }
    );
  }

  // CORRECTION #340 : Utiliser le nouveau format {machineId}.json (aligné avec InventoryCollector)
  const inventoryPath = path.join(sharedPath, 'inventories', `${machineId}.json`);

  try {
    const inventory: FullInventory = await readJSONFileWithoutBOM<FullInventory>(inventoryPath);

    // Vérifier que l'inventaire chargé correspond bien au machineId demandé
    // (casse-insensible ici aussi : le nom de fichier est déjà normalisé par le
    // système de fichiers, le contenu garde la casse native — #4131)
    if (String(inventory.machineId).toLowerCase() !== String(machineId).toLowerCase()) {
      throw new InventoryCollectorError(
        `Incohérence dans l'inventaire: machineId du fichier (${inventory.machineId}) ` +
        `diffère du machineId demandé (${machineId})`,
        InventoryCollectorErrorCode.INVENTORY_PARSE_FAILED,
        { requestedMachineId: machineId, actualMachineId: inventory.machineId, inventoryPath }
      );
    }

    return inventory;
  } catch (error: any) {
    // Propager les erreurs typées
    if (error instanceof InventoryCollectorError) {
      throw error;
    }
    if (error.code === 'ENOENT') {
      throw new InventoryCollectorError(
        `L'inventaire pour la machine '${machineId}' n'existe pas dans le partage RooSync. ` +
        `Chemin recherché: ${inventoryPath}`,
        InventoryCollectorErrorCode.REMOTE_MACHINE_NOT_FOUND,
        { machineId, inventoryPath }
      );
    }
    throw new InventoryCollectorError(
      `Erreur lors du chargement de l'inventaire distant pour '${machineId}': ${error.message}`,
      InventoryCollectorErrorCode.INVENTORY_PARSE_FAILED,
      { machineId, inventoryPath },
      error
    );
  }
}

private async collectMcpServers(): Promise<McpServerInfo[]> {
    try {
      if (await this.fileExists(this.MCP_SETTINGS_PATH)) {
        const settings = await readJSONFileWithoutBOM<any>(this.MCP_SETTINGS_PATH);
        const servers: McpServerInfo[] = [];

        if (settings.mcpServers) {
          for (const [name, config] of Object.entries(settings.mcpServers) as [string, any][]) {
            servers.push({
              name,
              enabled: !config.disabled,
              autoStart: config.autoStart,
              description: config.description,
              command: config.command,
              transportType: config.transportType,
              alwaysAllow: config.alwaysAllow
            });
          }
        }
        return servers;
      } else {
        return [{ name: 'mcp_settings.json not found', enabled: false, autoStart: false, status: 'absent' }];
      }
    } catch (error: any) {
      return [{ name: 'Error reading MCP settings', enabled: false, autoStart: false, status: 'error', error: error.message }];
    }
  }

  private async collectRooModes(): Promise<RooModeInfo[]> {
    const modesPath = path.join(this.ROO_CONFIG_PATH, 'settings/modes.json');
    try {
      if (await this.fileExists(modesPath)) {
        const config = await readJSONFileWithoutBOM<any>(modesPath);
        return config.modes || [];
      } else {
        return []; // Return empty if file not found, similar to script handling
      }
    } catch (error: any) {
       console.error(`Error reading modes: ${error.message}`);
       return [];
    }
  }


  private async getPowershellVersion(): Promise<string> {
      try {
          const output = execSync('pwsh -NoProfile -Command "$PSVersionTable.PSVersion.ToString()"', {
              timeout: 5000,
              encoding: 'utf-8'
          }).trim();
          return output || 'Unknown';
      } catch {
          try {
              const output = execSync('powershell -NoProfile -Command "$PSVersionTable.PSVersion.ToString()"', {
                  timeout: 5000,
                  encoding: 'utf-8'
              }).trim();
              return output || 'Unknown';
          } catch {
              return 'Unknown';
          }
      }
  }

  /**
   * #3975: Collecte le bloc bootResilience (non sensible) via une sonde PowerShell unique.
   * Docker service StartType/Status, tâches planifiées Docker, autostart Docker Desktop,
   * autologon (flag seul), politique Windows Update de reboot automatique.
   * Cache TTL 1h en mémoire — l'inventaire local est collecté à chaque appel outil,
   * la sonde ne doit pas ajouter un spawn PowerShell à chacun d'eux.
   */
  private async collectBootResilience(): Promise<BootResilienceInfo | undefined> {
    if (process.platform !== 'win32') {
      return undefined;
    }
    // Garde tests (pattern mcp-management.ts) — pas de spawn PowerShell sous vitest
    if (process.env.NODE_ENV === 'test' || process.env.VITEST) {
      return undefined;
    }
    const cached = this.bootResilienceCache;
    if (cached && Date.now() - cached.at < InventoryService.BOOT_RESILIENCE_TTL_MS) {
      return cached.data;
    }

    // PS 5.1 compatible — pas de ternaire, pas d'opérateur de coalescence
    const probe = [
      "$r = @{ collectedAt = (Get-Date).ToUniversalTime().ToString('o'); scheduledTasks = @() }",
      "$svc = Get-CimInstance Win32_Service -Filter \"Name='com.docker.service'\" -ErrorAction SilentlyContinue",
      "if ($svc) { $r.dockerService = @{ name = 'com.docker.service'; status = [string]$svc.State; startType = [string]$svc.StartMode } }",
      "Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -like '*Docker*' } | ForEach-Object {",
      "  $i = $_ | Get-ScheduledTaskInfo -ErrorAction SilentlyContinue",
      "  $t = @{ name = [string]$_.TaskName; state = [string]$_.State }",
      "  if ($i) {",
      "    if ($i.LastRunTime -and $i.LastRunTime.Year -ge 2000) { $t.lastRunTime = $i.LastRunTime.ToUniversalTime().ToString('o') } else { $t.lastRunTime = $null }",
      "    $t.lastTaskResult = [int]$i.LastTaskResult",
      "  }",
      "  $r.scheduledTasks += $t",
      "}",
      "$run = Get-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -ErrorAction SilentlyContinue",
      "if ($run -and $run.PSObject.Properties['Docker Desktop']) { $r.dockerDesktopAutoStart = @{ enabled = $true } } else { $r.dockerDesktopAutoStart = @{ enabled = $false } }",
      "$wl = Get-ItemProperty -Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon' -ErrorAction SilentlyContinue",
      "if ($wl -and $wl.AutoAdminLogon -eq '1') { $r.autoLogon = @{ enabled = $true } } else { $r.autoLogon = @{ enabled = $false } }",
      "$au = Get-ItemProperty -Path 'HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsUpdate\\AU' -ErrorAction SilentlyContinue",
      "$w = @{ policyKeyPresent = [bool]$au }",
      "if ($au -and $null -ne $au.NoAutoRebootWithLoggedOnUsers) { $w.noAutoRebootWithLoggedOnUsers = [int]$au.NoAutoRebootWithLoggedOnUsers } else { $w.noAutoRebootWithLoggedOnUsers = $null }",
      "$r.windowsUpdate = $w",
      "$r | ConvertTo-Json -Depth 4 -Compress"
    ].join('; ');

    try {
      if (!execAsyncFn) {
        execAsyncFn = promisify(exec) as unknown as ExecAsyncFn;
      }
      // exec async (pas execSync) — la sonde ne doit pas bloquer l'event loop du serveur MCP
      const { stdout } = await execAsyncFn!(
        `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "${probe.replace(/"/g, '\\"')}"`,
        { timeout: 15000, encoding: 'utf-8' }
      );
      const output = stdout.trim();
      const parsed = JSON.parse(output) as BootResilienceInfo;
      this.bootResilienceCache = { data: parsed, at: Date.now() };
      return parsed;
    } catch (error: any) {
      // Non-bloquant : inventaire sans bloc bootResilience plutôt qu'échec complet
      console.warn(`[InventoryService] ⚠️ Sonde bootResilience échouée: ${error.message}`);
      return undefined;
    }
  }

  private async fileExists(filePath: string): Promise<boolean> {
    try {
      await fs.access(filePath);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * #489: Collecte la configuration Claude Code globale depuis ~/.claude.json
   * Permet de détecter la dette technique entre machines (modèles, env vars, MCPs)
   */
  private async collectClaudeConfig(): Promise<ClaudeConfigInfo | undefined> {
    try {
      if (await this.fileExists(this.CLAUDE_JSON_PATH)) {
        const claudeJson = await readJSONFileWithoutBOM<any>(this.CLAUDE_JSON_PATH);

        // Extraire les champs pertinents pour la comparaison
        const config: ClaudeConfigInfo = {};

        // Modèle par défaut (si défini)
        if (claudeJson.model) {
          config.model = claudeJson.model;
        }

        // Variables d'environnement globales (pour les MCPs)
        // Regrouper les env vars des MCPs (ROOSYNC_*, QDRANT_*, etc.)
        const envVars: Record<string, string> = {};
        if (claudeJson.mcpServers) {
          for (const [mcpName, mcpConfig] of Object.entries(claudeJson.mcpServers) as [string, any][]) {
            if (mcpConfig.env) {
              // Filtrer seulement les vars "système" (ROOSYNC_*, QDRANT_*, OPENAI_*)
              for (const [key, value] of Object.entries(mcpConfig.env)) {
                // #2307 : un nom marquant un secret ne se publie JAMAIS, même sur
                // un préfixe surveillé — la valeur ne doit pas quitter la machine.
                // Liste étendue (dispatch ai-01 05/10) : PASS/PWD/PASSPHRASE/
                // CREDENTIAL/BEARER/AUTHORIZATION/PRIVATE en plus des 4 d'origine.
                if (/(KEY|TOKEN|SECRET|PASSWORD|PASS|PWD|PASSPHRASE|CREDENTIAL|BEARER|AUTHORIZATION|PRIVATE)/i.test(key)) continue;
                if (key.startsWith('ROOSYNC_') || key.startsWith('QDRANT_') ||
                    key.startsWith('OPENAI_') || key.startsWith('EMBEDDING_')) {
                  // Éviter les doublons : si plusieurs MCPs utilisent la même var
                  if (!(key in envVars)) {
                    envVars[key] = value as string;
                  }
                }
              }
            }
          }
        }
        if (Object.keys(envVars).length > 0) {
          config.env = envVars;
        }

        // Nombre de MCPs configurés — et leurs NOMS (#2307) : sur une machine
        // sans Roo/Zoo (mcp_settings.json vide), c'est la seule flotte MCP
        // visible ; la granularité `claude` de compare_config diffe alors les
        // listes. Triés : flottes identiques ⇒ aucun diff fantôme. Noms seuls,
        // jamais command/env.
        if (claudeJson.mcpServers) {
          const names = Object.keys(claudeJson.mcpServers);
          config.mcpServersCount = names.length;
          config.mcpServers = [...names].sort();
        }

        // Skills utilisés (pour détecter l'activité)
        if (claudeJson.skillUsage) {
          config.skillUsage = claudeJson.skillUsage;
        }

        // Migrations complétées (pour détecter la version Claude Code)
        const migrations: string[] = [];
        if (claudeJson.sonnet45MigrationComplete) migrations.push('sonnet45');
        if (claudeJson.opus45MigrationComplete) migrations.push('opus45');
        if (claudeJson.thinkingMigrationComplete) migrations.push('thinking');
        if (claudeJson.opusProMigrationComplete) migrations.push('opusPro');
        if (claudeJson.sonnet1m45MigrationComplete) migrations.push('sonnet1m45');
        if (migrations.length > 0) {
          config.migrationsComplete = migrations;
        }

        return config;
      } else {
        // ~/.claude.json n'existe pas (peut arriver sur certaines machines)
        return undefined;
      }
    } catch (error: any) {
      console.warn(`[InventoryService] ⚠️ Erreur lecture ~/.claude.json: ${error.message}`);
      return undefined;
    }
  }

  /**
   * #4131 grain G-INV — publie un inventaire PRODUIT À L'EXTÉRIEUR du service
   * (Get-MachineInventory.ps1 via le CLI scripts/rsm-inventory-save.mjs) : la
   * donnée du fichier fait foi, la collecte n'est PAS relancée. Même chemin
   * que la collecte interne — PG d'abord (clé inventory:{machineId}), miroir
   * GDrive seulement si PG n'est pas configuré ou kill-switch `PG_PRIMARY=0`
   * (#4131 Phase D ; décision ai-01 04/12 : un échec PG n'écrit plus le
   * miroir).
   *
   * La clé est normalisée (trim + minuscules) AVANT la garde d'identité : un
   * fichier produit avec une casse mixte ou des blancs en bordure publie la
   * forme canonique, il n'est pas refusé (la règle asymétrique ms#1628 vise
   * les writers du service, pas ses éditeurs externes). Le trim n'est pas
   * cosmétique : un blanc en bordure passe la garde « minuscules » puis fait
   * échouer la clé PG ET le nom de fichier miroir (Windows refuse les espaces
   * finales), rendant « les deux en échec » pour une faute de frappe (réserve
   * NanoClaw, review ms#1662).
   */
  public async publishExternalInventory(raw: FullInventory): Promise<InventorySaveOutcome> {
    const inventory: FullInventory = { ...raw, machineId: String(raw.machineId).trim().toLowerCase() };
    return await this.saveToSharedState(inventory);
  }

  /**
   * CORRECTION #322: Sauvegarde l'inventaire dans le shared state pour permettre à compare_config de fonctionner
   * @param inventory - L'inventaire à sauvegarder
   *
   * #4131 Phase D : la ligne PG (`inventory:{machineId}`) est la surface ;
   * le fichier GDrive n'est écrit que si PG n'est PAS configuré — fin du
   * double-écriture du 03/11, nouveau défaut.
   *
   * Décision ai-01 (04/12 19:46Z, commentaire 7422365817) : sous PG_PRIMARY,
   * un ÉCHEC PG ne réécrit plus le miroir — le repli était un écrivain G:
   * comme un autre. Une ligne de log nommée le dit, et la sauvegarde suivante
   * réessaie. Échec transitoire (`timeout expired`, `Connection terminated
   * unexpectedly`) : un retry borné (2 tentatives) avant de conclure à l'échec.
   *
   * Kill-switch `UNIFIED_STORE_INVENTORY_PG_PRIMARY=0` (lu à l'appel) : le
   * chemin fichier historique — le miroir est réécrit après chaque tentative
   * PG, en succès comme en échec. C'est le levier de retour arrière. Sur ce
   * chemin, les DEUX en échec = une ligne d'erreur, jamais un silence.
   */
  private async saveToSharedState(inventory: FullInventory): Promise<InventorySaveOutcome> {
    const masked = maskSecretTextForPublication(JSON.stringify(inventory, null, 2));

    // #4131 — garde d'identité, RÈGLE ASYMÉTRIQUE (review ms#1628, ai-01) : le
    // writer publie toujours la forme canonique (minuscules, `getMachineInventory`
    // normalise avant l'appel), donc une collision ne peut venir que (a) d'un
    // writer qui ne normalise pas, ou (b) d'une ligne existante non canonique
    // (ancien vintage). Refuser symétriquement les deux garderait la MAUVAISE
    // ligne pour toujours et figerait l'inventaire du siège — l'inventaire figé
    // est précisément ce qui a masqué la panne po-2025 (#3975). D'où :
    //   (a) publication non canonique → REFUS (le vrai défaut d'un writer) ;
    //   (b) ligne non canonique + publication canonique → on PUBLIE, la ligne
    //       guérit, et un WARN nomme les deux graphies (traçabilité) ;
    //   (c) relecture impossible → on publie : la garde ne bloque jamais sur sa
    //       propre panne. La relecture n'est plus dans le chemin critique du
    //       refus — elle ne sert qu'au WARN de (b).
    if (inventory.machineId !== inventory.machineId.toLowerCase()) {
      invLogger().error(
        `[inventory] publication REFUSÉE : machineId non canonique '${inventory.machineId}' ` +
        `(minuscules attendues) — aucune écriture, ni PG ni miroir (#4131)`
      );
      return { pgSaved: false, mirrorSaved: false, refused: 'machineId-non-canonical' };
    }
    if (storeMetaUrl()) {
      try {
        const existing = await readStoreMetaValue(inventoryMetaKey(inventory.machineId));
        if (existing !== null) {
          const published = (JSON.parse(existing) as Partial<FullInventory>)?.machineId;
          if (
            typeof published === 'string' &&
            published !== inventory.machineId &&
            published.toLowerCase() === inventory.machineId
          ) {
            invLogger().warn(
              `[inventory] ligne non canonique GUÉRIE : ${inventoryMetaKey(inventory.machineId)} ` +
              `portait '${published}', la publication '${inventory.machineId}' la remplace (#4131)`
            );
          }
        }
      } catch (error) {
        invLogger().warn("[inventory] garde d'identité : relecture impossible, publication maintenue", {
          machineId: inventory.machineId,
          error: describeError(error)
        });
      }
    }

    let pgSaved = false;
    let pgAttempts = 0;
    const pgAttempted = storeMetaUrl() !== null;
    if (pgAttempted) {
      // #4131 Phase D (décision ai-01, 04/12 19:46Z) : retry BORNÉ sur les
      // pannes transitoires (2 tentatives, backoff court). Une erreur de
      // requête (contrainte, schéma) n'est pas rejouée.
      const outcome = await saveInventoryToPgWithBoundedRetry(
        inventoryMetaKey(inventory.machineId),
        masked
      );
      pgAttempts = outcome.attempts;
      if (outcome.saved) {
        pgSaved = true;
        invLogger().info(`[inventory] '${inventory.machineId}' sauvegardé dans PG (#4131)`);
      } else {
        // #4131 (file d, ai-01) : `String(error)` rend "[object Object]" pour un
        // rejet non-Error (mesuré au journal 02/11 12:10:40Z) — la cause doit
        // rester lisible au moment où elle sert.
        invLogger().error('[inventory] sauvegarde PG impossible', {
          machineId: inventory.machineId,
          attempts: outcome.attempts,
          error: describeError(outcome.error)
        });
      }
    }

    const pgPrimary = !isPgFlagExplicitlyOff(INVENTORY_PG_PRIMARY_ENV);

    if (pgSaved && pgPrimary) {
      invLogger().info(
        `[inventory] miroir GDrive non écrit : la ligne PG fait foi (${INVENTORY_PG_PRIMARY_ENV}=0 le rétablit)`
      );
      return { pgSaved: true, mirrorSaved: false };
    }

    // #4131 Phase D (décision ai-01, 04/12 19:46Z) : sous PG_PRIMARY, un
    // ÉCHEC PG ne réécrit plus le miroir. Le repli était un écrivain G: comme
    // un autre — il rendait le gel de la Phase D intenable par construction.
    // La ligne PG reste la surface ; la sauvegarde suivante réessaie.
    // PG NON CONFIGURÉ n'est pas un échec : le chemin fichier historique
    // reste le seul canal disponible sur ce siège.
    if (!pgSaved && pgAttempted && pgPrimary) {
      invLogger().error(formatPgSaveFailedLog(pgAttempts));
      return { pgSaved: false, mirrorSaved: false };
    }

    let mirrorSaved = false;
    try {
      const sharedStatePath = getSharedStatePath();
      const inventoriesDir = path.join(sharedStatePath, 'inventories');

      // #3459 (b): création sous la racine via le helper sanctionné
      ensureStoreSubdir(sharedStatePath, 'inventories');

      // Sauvegarder avec un nom simple (sans timestamp) pour que loadRemoteInventory puisse le trouver
      // Format: {machineId}.json
      const filename = `${inventory.machineId}.json`;
      const filepath = path.join(inventoriesDir, filename);

      // Sauvegarder le fichier
      // #2307 (dispatch ai-01 05/10) : la publication d'inventaire franchit la
      // même frontière que dashboard/messages — URI à credentials (#3545 §5.1)
      // et valeurs connues masquées par le masque CANONIQUE (#3584), jamais une
      // copie locale. L'URL sans userinfo et le reste du JSON passent intacts.
      await fs.writeFile(filepath, masked, 'utf-8');
      mirrorSaved = true;
    } catch (error) {
      // Non-bloquant : on log mais on ne throw pas
      invLogger().warn('[inventory] écriture miroir GDrive impossible (toléré)', {
        machineId: inventory.machineId,
        error: String(error)
      });
    }

    if (!pgSaved && !mirrorSaved) {
      invLogger().error(
        `[inventory] AUCUNE sauvegarde réussie pour '${inventory.machineId}' (PG et GDrive en échec)`
      );
    }
    return { pgSaved, mirrorSaved };
  }
}