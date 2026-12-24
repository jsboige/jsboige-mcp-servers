/**
 * InventoryCollector - Collecte l'inventaire système via Get-MachineInventory.ps1
 *
 * Wrapper TypeScript pour orchestrer l'appel au script PowerShell de collecte d'inventaire
 * avec cache TTL pour optimiser les performances.
 *
 * @module InventoryCollector
 * @version 1.0.0
 */

import { promises as fs } from 'fs';
import { join, dirname } from 'path';
import { existsSync, readFileSync } from 'fs';
import { promisify } from 'util';
import { exec } from 'child_process';
import { fileURLToPath } from 'url';
import os from 'os';
import { createLogger, Logger } from '@vibesync/core/utils/logger';
import { getGitHelpers, type GitHelpers } from '../utils/git-helpers.js';
import { getSharedStatePath, ensureStoreSubdir } from '../utils/shared-state-path.js';
import type { BootResilienceInfo } from '../types/inventory.js';
import { inventoryMetaKey, readStoreMetaValue, storeMetaUrl } from './unified-store/store-meta.js';
import { isPgFlagExplicitlyOff } from '@vibesync/core/services/unified-store/pg-flags';
import { INVENTORY_PG_PRIMARY_ENV } from './roosync/InventoryService.js';
// #4131 Phase D (décision ai-01, 04/12 19:46Z) — retry borné sur les pannes
// PG transitoires, et refus du repli fichier sous PG_PRIMARY (ce writer est
// le second chemin de publication de l'inventaire : il doit décider comme
// `InventoryService.saveToSharedState`, sinon l'un des deux reste un
// écrivain G: après un échec PG).
import { formatPgSaveFailedLog, saveInventoryToPgWithBoundedRetry } from './roosync/inventory-pg-save.js';
import { maskSecretTextForPublication } from '@vibesync/core/utils/secret-redaction';
import { describeError } from '../utils/error-format.js';

const execAsync = promisify(exec);
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/**
 * Interface pour l'inventaire d'une machine
 */
export interface MachineInventory {
  machineId: string;
  timestamp: string;
  system: {
    hostname: string;
    os: string;
    architecture: string;
    uptime: number;
  };
  hardware: {
    cpu: { name: string; cores: number; threads: number };
    memory: { total: number; available: number };
    disks: Array<{ drive: string; size: number; free: number }>;
    gpu?: Array<{ name: string; memory: number }>;
  };
  software: {
    powershell: string;
    node?: string;
    python?: string;
  };
  roo: {
    mcpServers: Array<{
      name: string;
      enabled: boolean;
      command?: string;
      transportType?: string;
      alwaysAllow?: any[];
      description?: string;
    }>;
    modes: Array<{
      slug: string;
      name: string;
      defaultModel?: string;
      tools?: any[];
      allowedFilePatterns?: string[];
    }>;
    sdddSpecs?: any[];
    scripts?: any;
    /**
     * #498: Profil de modèle Roo actif
     * Capturé depuis model-configs.json pour détecter la dérive de configuration
     */
    modelProfile?: {
      /** Hash SHA256 du fichier model-configs.json (16 premiers caractères) */
      hash: string;
      /** Liste des noms de profils disponibles */
      profiles: string[];
      /** Liste des noms d'API configs */
      apiConfigs: string[];
      /** Mapping mode -> apiConfigId */
      modeApiConfigs: Record<string, string>;
      /** Seuils de condensation par profil */
      profileThresholds?: Record<string, number>;
      /** Date de dernière modification du fichier */
      lastModified?: string;
    };
  };
  paths: {
    rooExtensions?: string;
    mcpSettings?: string;
    rooConfig?: string;
    scripts?: string;
  };
  /**
   * #1746: VS Code Claude settings (nouveau)
   * Collecte ~/.claude.json et .claude.json (workspace)
   */
  vscodeConfig?: {
    claudeJson?: {
      exists: boolean;
      path?: string;
      mcpServersCount?: number;
      mcpServers?: Array<{
        name: string;
        command?: string;
        args?: string[];
        env?: string[];
      }>;
    };
    workspaceSettings?: {
      exists: boolean;
      path?: string;
      mcpServersCount?: number;
      mcpServers?: Array<{
        name: string;
        command?: string;
        args?: string[];
      }>;
    };
  };
  /**
   * #1746: WSL distros (nouveau)
   * Liste des distributions WSL installées
   */
  wslDistros?: Array<{
    name: string;
    state: string;
    version: string;
    path: string;
  }>;
  /**
   * #1746: Docker engine details (nouveau)
   * Containers, images, volumes
   */
  dockerDetails?: {
    containers?: {
      total: number;
      running: number;
      list?: Array<{
        id: string;
        name: string;
        status: string;
        image: string;
      }>;
    };
    images?: {
      total: number;
      list?: Array<{
        name: string;
        size: string;
        created: string;
      }>;
    };
    volumes?: {
      total: number;
      list?: Array<{
        name: string;
        driver: string;
        mountpoint: string;
      }>;
    };
    status?: string;
  };
  /**
   * #1746: Python virtual environments (nouveau)
   * Conda environments et venvs
   */
  pythonEnvs?: {
    conda?: Array<{
      name: string;
      path: string;
    }>;
    venv?: Array<{
      path: string;
      pythonVersion: string;
    }>;
  };
  /**
   * #1746: Windows critical services (nouveau)
   * Services Windows critiques (Docker, WSL, NVIDIA, etc.)
   */
  windowsServices?: Array<{
    name: string;
    displayName: string;
    status: string;
    startType?: string;
  }>;
  /**
   * #1746: GPU details from nvidia-smi (nouveau)
   * GPU détaillés avec nvidia-smi ou fallback WMI
   */
  gpuDetails?: Array<{
    index: number;
    name: string;
    memoryTotal: number; // MB
    memoryFree: number; // MB
    memoryUsed: number; // MB
    driverVersion?: string;
    temperature?: number;
    source: 'nvidia-smi' | 'WMI';
  }>;
  /**
   * #1746: Listening ports (nouveau)
   * Ports TCP/UDP en écoute avec processus associé
   */
  listeningPorts?: Array<{
    protocol: 'TCP' | 'UDP';
    localAddress: string;
    localPort: number;
    state: string;
    processName: string;
    processId: number;
  }>;
  /**
   * #3975: Résilience au redémarrage (non sensible)
   * Docker autostart, tâches planifiées, autologon, politique Windows Update
   */
  bootResilience?: BootResilienceInfo;
}

/**
 * Interface pour une entrée de cache
 */
interface CachedInventory {
  data: MachineInventory;
  timestamp: number;
}

/**
 * Classe InventoryCollector pour orchestrer la collecte d'inventaire système
 */
export class InventoryCollector {
  private cache: Map<string, CachedInventory>;
  private readonly cacheTTL = 3600000; // 1h en ms (3600 * 1000)
  private logger: Logger;
  private gitHelpers: GitHelpers;

  /**
   * Constructeur
   */
  constructor() {
    this.cache = new Map<string, CachedInventory>();
    this.logger = createLogger('InventoryCollector');
    this.gitHelpers = getGitHelpers();
    this.logger.info(`Instance créée avec cache TTL de ${this.cacheTTL}ms`);

    // Vérifier Git au démarrage
    this.verifyGitOnStartup();
  }

  /**
   * Vérifier la disponibilité de Git au démarrage
   */
  private async verifyGitOnStartup(): Promise<void> {
    try {
      const gitCheck = await this.gitHelpers.verifyGitAvailable();
      if (!gitCheck.available) {
        this.logger.warn('Git NOT available - inventory collection may be limited', { error: gitCheck.error });
      } else {
        this.logger.info(`Git verified: ${gitCheck.version}`);
      }
    } catch (error) {
      this.logger.error('Failed to verify Git', error);
    }
  }

  /**
   * Collecte l'inventaire d'une machine (avec cache)
   *
   * Stratégie optimisée :
   * 1. Vérifier cache en mémoire (TTL 1h)
   * 2. Charger depuis .shared-state/inventories/ (synchronisé Google Drive)
   * 3. Si pas trouvé ET machine locale : exécuter script PowerShell
   *
   * @param machineId - Identifiant de la machine
   * @param forceRefresh - Forcer la collecte même si cache valide
   * @returns Inventaire structuré ou null en cas d'échec
   */
  async collectInventory(machineId: string, forceRefresh = false): Promise<MachineInventory | null> {
    this.logger.info(`🔍 Collecte inventaire pour machine: ${machineId}`, { forceRefresh });

    // Vérifier le cache si pas de forceRefresh
    if (!forceRefresh && this.isCacheValid(machineId)) {
      this.logger.info(`✅ Cache valide trouvé pour ${machineId}`);
      return this.cache.get(machineId)!.data;
    }

    // CORRECTION Bug #322 : TOUJOURS essayer de charger depuis .shared-state/inventories/ (prioritaire)
    // Même avec forceRefresh, on essaie d'abord le shared state avant d'exécuter le script
    this.logger.info(`📂 Tentative de chargement depuis .shared-state/inventories/`);
    const sharedInventory = await this.loadFromSharedState(machineId);

    if (sharedInventory) {
      this.logger.info(`✅ Inventaire chargé depuis .shared-state pour ${machineId}`);
      return sharedInventory;
    }

    if (forceRefresh) {
      this.logger.info(`🔄 ForceRefresh activé mais aucun inventaire dans .shared-state, exécution du script`);
    }

    // STRATÉGIE 2 : Si pas trouvé, vérifier si machine locale et exécuter script PowerShell
    const localHostname = os.hostname().toLowerCase();
    const isLocalMachine = machineId.toLowerCase() === localHostname ||
                          machineId.toLowerCase().includes('myia-ai-01');

    if (!isLocalMachine) {
      this.logger.error(`❌ Machine distante ${machineId} sans inventaire dans .shared-state`);
      return null;
    }

    this.logger.info(`🔧 Machine locale détectée, exécution du script PowerShell en fallback`);

    try {
      // CORRECTION Bug #322 : Utiliser le même chemin que getSharedStatePath()
      // Le __dirname en production = .../roo-state-manager/build/src/services/
      // Il faut remonter 5 niveaux pour atteindre le workspace racine
      const projectRoot = join(__dirname, '..', '..', '..', '..', '..');
      this.logger.debug(`📂 Project root calculé: ${projectRoot}`);
      this.logger.debug(`📂 __dirname actuel: ${__dirname}`);

      // Construire chemin absolu du script PowerShell
      const inventoryScriptPath = join(projectRoot, 'scripts', 'inventory', 'Get-MachineInventory.ps1');
      this.logger.debug(`📄 Script path: ${inventoryScriptPath}`);

      // Vérifier que le script existe
      if (!existsSync(inventoryScriptPath)) {
        this.logger.error(`❌ Script NON TROUVÉ: ${inventoryScriptPath}`);
        return null;
      }
      this.logger.info(`✅ Script trouvé`);

      // Commande PowerShell directe (comme init.ts) - PAS de -OutputPath
      // CORRECTION: Passer le shared state path explicitement pour éviter les problèmes de variables d'environnement
      const sharedStatePath = getSharedStatePath();
      const inventoryCmd = `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${inventoryScriptPath}" -MachineId "${machineId}" -SharedStatePath "${sharedStatePath}"`;
      this.logger.debug(`🔧 Commande: ${inventoryCmd}`);
      this.logger.debug(`📂 Working directory: ${projectRoot}`);

      // Exécuter avec execAsync (comme init.ts)
      this.logger.info('⏳ Exécution du script PowerShell...');
      const { stdout, stderr } = await execAsync(inventoryCmd, {
        // rx#5736: a run that collects every section takes about 25 s under Windows
        // PowerShell 5.1; past the limit the whole inventory is lost, not just a section.
        timeout: 120000,
        cwd: projectRoot
      });

      this.logger.debug(`📊 stdout length: ${stdout.length} bytes`);
      if (stderr && stderr.trim()) {
        this.logger.warn(`⚠️ stderr: ${stderr}`);
      }

      // Le script retourne le chemin du fichier JSON en dernière ligne de stdout
      const lines = stdout.trim().split('\n').filter(l => l.trim());
      const inventoryFilePathRaw = lines[lines.length - 1]?.trim();
      this.logger.debug(`📄 Dernière ligne stdout: ${inventoryFilePathRaw}`);
      this.logger.debug(`📝 Total lignes stdout: ${lines.length}`);

      // Résoudre chemin relatif en absolu si nécessaire
      const inventoryFilePath = inventoryFilePathRaw.includes(':')
        ? inventoryFilePathRaw
        : join(projectRoot, inventoryFilePathRaw);
      this.logger.debug(`📁 Chemin absolu calculé: ${inventoryFilePath}`);

      if (!inventoryFilePath || !existsSync(inventoryFilePath)) {
        this.logger.error(`❌ Fichier JSON non trouvé: '${inventoryFilePath}'`);
        return null;
      }

      this.logger.info(`✅ Fichier JSON trouvé`);

      // Lire et parser avec strip BOM UTF-8 (comme init.ts)
      let inventoryContent = readFileSync(inventoryFilePath, 'utf-8');
      if (inventoryContent.charCodeAt(0) === 0xFEFF) {
        inventoryContent = inventoryContent.slice(1);
        this.logger.debug('🔧 BOM UTF-8 détecté et supprimé');
      }

      const rawInventory = JSON.parse(inventoryContent);
      this.logger.info(`📦 JSON parsé avec succès`);

      // Mapper vers notre interface MachineInventory
      const inventory: MachineInventory = {
        machineId: rawInventory.machineId,
        timestamp: rawInventory.timestamp,
        system: {
          hostname: rawInventory.inventory?.systemInfo?.hostname || os.hostname(),
          os: rawInventory.inventory?.systemInfo?.os || os.platform(),
          architecture: rawInventory.inventory?.systemInfo?.architecture || os.arch(),
          uptime: rawInventory.inventory?.systemInfo?.uptime || os.uptime()
        },
        hardware: {
          cpu: {
            name: rawInventory.inventory?.systemInfo?.processor || 'Unknown',
            cores: rawInventory.inventory?.systemInfo?.cpuCores || os.cpus().length,
            threads: rawInventory.inventory?.systemInfo?.cpuThreads || os.cpus().length
          },
          memory: {
            total: rawInventory.inventory?.systemInfo?.totalMemory || os.totalmem(),
            available: rawInventory.inventory?.systemInfo?.availableMemory || os.freemem()
          },
          disks: rawInventory.inventory?.systemInfo?.disks || [],
          gpu: rawInventory.inventory?.systemInfo?.gpu
        },
        software: {
          powershell: rawInventory.inventory?.tools?.powershell?.version || 'Unknown',
          node: rawInventory.inventory?.tools?.node?.version,
          python: rawInventory.inventory?.tools?.python?.version
        },
        roo: {
          mcpServers: (rawInventory.inventory?.mcpServers || []).map((mcp: any) => ({
            name: mcp.name,
            enabled: mcp.enabled,
            command: mcp.command,
            transportType: mcp.transportType,
            alwaysAllow: mcp.alwaysAllow,
            description: mcp.description
          })),
          modes: (rawInventory.inventory?.rooModes || []).map((mode: any) => ({
            slug: mode.slug,
            name: mode.name,
            defaultModel: mode.defaultModel,
            tools: mode.tools,
            allowedFilePatterns: mode.allowedFilePatterns
          })),
          sdddSpecs: rawInventory.inventory?.sdddSpecs,
          scripts: rawInventory.inventory?.scripts,
          // #498: Profil de modèle Roo depuis model-configs.json
          modelProfile: rawInventory.inventory?.rooConfig?.modelProfile ? {
            hash: rawInventory.inventory.rooConfig.modelProfile.hash,
            profiles: rawInventory.inventory.rooConfig.modelProfile.profiles,
            apiConfigs: rawInventory.inventory.rooConfig.modelProfile.apiConfigs,
            modeApiConfigs: rawInventory.inventory.rooConfig.modelProfile.modeApiConfigs,
            profileThresholds: rawInventory.inventory.rooConfig.modelProfile.profileThresholds,
            lastModified: rawInventory.inventory.rooConfig.modelProfile.lastModified
          } : undefined
        },
        paths: rawInventory.paths,
        // #1746: Nouveaux champs étendus
        vscodeConfig: rawInventory.inventory?.vscodeConfig,
        wslDistros: rawInventory.inventory?.wslDistros || [],
        dockerDetails: rawInventory.inventory?.dockerDetails,
        pythonEnvs: rawInventory.inventory?.pythonEnvs,
        windowsServices: rawInventory.inventory?.windowsServices || [],
        gpuDetails: rawInventory.inventory?.gpuDetails || [],
        listeningPorts: rawInventory.inventory?.listeningPorts || [],
        bootResilience: rawInventory.inventory?.bootResilience // #3975
      };

      this.logger.info(`✅ Inventaire structuré pour ${inventory.machineId}`);

      // Mettre à jour le cache
      this.cache.set(machineId, {
        data: inventory,
        timestamp: Date.now()
      });
      this.logger.info(`💾 Cache mis à jour pour ${machineId}`);

      // Sauvegarder dans .shared-state/inventories/
      await this.saveToSharedState(inventory);

      return inventory;

    } catch (error) {
      this.logger.error(`❌ ERREUR collecte inventaire`, error);
      return null; // Graceful degradation
    }
  }

  /**
   * Vérifie si le cache est valide pour une machine
   * @param machineId - Identifiant de la machine
   * @returns true si cache valide et non expiré
   */
  private isCacheValid(machineId: string): boolean {
    const cached = this.cache.get(machineId);

    if (!cached) {
      return false;
    }

    const age = Date.now() - cached.timestamp;
    const isValid = age < this.cacheTTL;

    if (!isValid) {
      this.logger.debug(`⏰ Cache expiré pour ${machineId}`, { age: Math.round(age / 1000) });
      this.cache.delete(machineId);
    }

    return isValid;
  }

  /**
   * Charge l'inventaire d'une machine distante depuis .shared-state/inventories/
   * @param machineId - Identifiant de la machine
   * @returns Inventaire ou null si non trouvé
   */
  private async loadFromSharedState(machineId: string): Promise<MachineInventory | null> {
    // #4131 Phase D : la ligne PG `inventory:{machineId}` d'abord — depuis la
    // fin du double-écriture, le fichier GDrive n'est plus réécrit après un
    // succès PG et vieillit. Ligne absente ou PG injoignable → fichier, comme
    // avant ; ligne présente mais illisible → null, jamais le fichier périmé.
    if (storeMetaUrl()) {
      try {
        const row = await readStoreMetaValue(inventoryMetaKey(machineId));
        if (row !== null) {
          return this.parseInventoryContent(row, machineId, `PG inventory:${machineId}`, true);
        }
      } catch (error) {
        this.logger.warn(`⚠️ Lecture PG inventory:${machineId} impossible — repli fichier GDrive`, { error });
      }
    }

    try {
      const sharedStatePath = getSharedStatePath();
      const inventoriesDir = join(sharedStatePath, 'inventories');

      // CORRECTION Bug #322 : Logger le chemin pour debug
      this.logger.debug(`📂 sharedStatePath: ${sharedStatePath}`);
      this.logger.debug(`📂 inventoriesDir: ${inventoriesDir}`);
      this.logger.debug(`📂 machineId: ${machineId}`);

      if (!existsSync(inventoriesDir)) {
        this.logger.debug(`❌ Répertoire inventories non trouvé: ${inventoriesDir}`);
        return null;
      }

      // CORRECTION Bug #322 : D'abord essayer le fichier exact {machineId}.json
      // (format utilisé par InventoryService.loadRemoteInventory)
      // CORRECTION Bug #322 : Rendre la recherche insensible à la casse
      const exactFilePath = join(inventoriesDir, `${machineId}.json`);
      const exactFilePathLower = join(inventoriesDir, `${machineId.toLowerCase()}.json`);
      if (existsSync(exactFilePath)) {
        this.logger.info(`📂 Fichier exact trouvé: ${exactFilePath}`);
        return await this.loadInventoryFile(exactFilePath, machineId);
      } else if (existsSync(exactFilePathLower)) {
        this.logger.info(`📂 Fichier exact trouvé (insensible à la casse): ${exactFilePathLower}`);
        return await this.loadInventoryFile(exactFilePathLower, machineId);
      }

      // Ensuite chercher les fichiers avec timestamp (format {machineId}-*.json)
      const files = await fs.readdir(inventoriesDir);
      const machineIdLower = machineId.toLowerCase();
      
      // CORRECTION Bug #322 : Inclure explicitement le fichier exact en minuscules
      const machineFiles = files
        .filter(f => {
          const fLower = f.toLowerCase();
          // Inclure les fichiers qui commencent par machineId (avec ou sans timestamp)
          // OU qui contiennent machineId (pour les fichiers comme myia-web1.json)
          return (fLower.startsWith(machineIdLower) || fLower.includes(machineIdLower)) &&
                 f.endsWith('.json');
        })
        .sort()
        .reverse(); // Plus récent en premier

      if (machineFiles.length === 0) {
        this.logger.debug(`❌ Aucun inventaire trouvé pour ${machineId}`);
        return null;
      }

      // Charger le fichier le plus récent (format timestamp)
      const latestFile = machineFiles[0];
      const filepath = join(inventoriesDir, latestFile);
      return await this.loadInventoryFile(filepath, machineId);

    } catch (error) {
      this.logger.error(`❌ Erreur chargement depuis .shared-state`, error);
      return null;
    }
  }

  /**
   * Charge un fichier d'inventaire spécifique
   * @param filepath - Chemin complet du fichier
   * @param machineId - Identifiant de la machine (pour le cache)
   * @returns Inventaire ou null en cas d'erreur
   */
  private async loadInventoryFile(filepath: string, machineId: string): Promise<MachineInventory | null> {
    let content: string;
    try {
      this.logger.info(`📂 Chargement depuis: ${filepath}`);
      content = await fs.readFile(filepath, 'utf-8');
    } catch (error) {
      this.logger.error(`❌ Erreur lecture fichier inventaire: ${filepath}`, error);
      return null;
    }
    return this.parseInventoryContent(content, machineId, filepath);
  }

  /**
   * Interprète le texte d'un inventaire (fichier GDrive ou ligne PG #4131)
   * @param content - JSON de l'inventaire
   * @param machineId - Identifiant de la machine (pour le cache)
   * @param source - Origine du texte, pour le journal
   * @param checkIdentity - Refuser un contenu dont le machineId n'est pas celui demandé
   * @returns Inventaire ou null si le texte est illisible
   */
  private parseInventoryContent(content: string, machineId: string, source: string, checkIdentity = false): MachineInventory | null {
    try {
      // Strip BOM UTF-8 si présent
      if (content.charCodeAt(0) === 0xFEFF) {
        content = content.slice(1);
        this.logger.debug('🔧 BOM UTF-8 détecté et supprimé');
      }

      const raw = JSON.parse(content);
      
      // CORRECTION Bug #322 : Gérer les deux formats d'inventaire
      // Format 1: "raw" du script PowerShell avec champ "inventory" imbriqué
      // Format 2: "baseline" direct avec champs machineId, timestamp, etc.
      let inventory: MachineInventory;
      
      if (raw.inventory && raw.machineId && raw.timestamp && raw.paths) {
        // Format "raw" - extraire les champs de niveau supérieur
        this.logger.debug(`📦 Format "raw" détecté avec champ inventory imbriqué`);
        inventory = {
          machineId: raw.machineId,
          timestamp: raw.timestamp,
          system: raw.inventory?.systemInfo ? {
            hostname: raw.inventory.systemInfo.hostname || os.hostname(),
            os: raw.inventory.systemInfo.os || os.platform(),
            architecture: raw.inventory.systemInfo.architecture || os.arch(),
            uptime: raw.inventory.systemInfo.uptime || os.uptime()
          } : {
            hostname: os.hostname(),
            os: os.platform(),
            architecture: os.arch(),
            uptime: os.uptime()
          },
          hardware: raw.inventory?.systemInfo ? {
            cpu: {
              name: raw.inventory.systemInfo.processor || 'Unknown',
              cores: raw.inventory.systemInfo.cpuCores || os.cpus().length,
              threads: raw.inventory.systemInfo.cpuThreads || os.cpus().length
            },
            memory: {
              total: raw.inventory.systemInfo.totalMemory || os.totalmem(),
              available: raw.inventory.systemInfo.availableMemory || os.freemem()
            },
            disks: raw.inventory.systemInfo.disks || [],
            gpu: raw.inventory.systemInfo.gpu
          } : {
            cpu: {
              name: 'Unknown',
              cores: os.cpus().length,
              threads: os.cpus().length
            },
            memory: {
              total: os.totalmem(),
              available: os.freemem()
            },
            disks: [],
            gpu: undefined
          },
          software: raw.inventory?.tools ? {
            powershell: raw.inventory.tools.powershell?.version || 'Unknown',
            node: raw.inventory.tools.node?.version,
            python: raw.inventory.tools.python?.version
          } : {
            powershell: 'Unknown',
            node: undefined,
            python: undefined
          },
          roo: {
            mcpServers: (raw.inventory?.mcpServers || []).map((mcp: any) => ({
              name: mcp.name,
              enabled: mcp.enabled,
              command: mcp.command,
              transportType: mcp.transportType,
              alwaysAllow: mcp.alwaysAllow,
              description: mcp.description
            })),
            modes: (raw.inventory?.rooModes || []).map((mode: any) => ({
              slug: mode.slug,
              name: mode.name,
              defaultModel: mode.defaultModel,
              tools: mode.tools,
              allowedFilePatterns: mode.allowedFilePatterns
            })),
            sdddSpecs: raw.inventory?.sdddSpecs,
            scripts: raw.inventory?.scripts,
            // #498: Profil de modèle Roo depuis model-configs.json
            modelProfile: raw.inventory?.rooConfig?.modelProfile ? {
              hash: raw.inventory.rooConfig.modelProfile.hash,
              profiles: raw.inventory.rooConfig.modelProfile.profiles,
              apiConfigs: raw.inventory.rooConfig.modelProfile.apiConfigs,
              modeApiConfigs: raw.inventory.rooConfig.modelProfile.modeApiConfigs,
              profileThresholds: raw.inventory.rooConfig.modelProfile.profileThresholds,
              lastModified: raw.inventory.rooConfig.modelProfile.lastModified
            } : undefined
          },
          paths: raw.paths,
          // #1746: Nouveaux champs étendus
          vscodeConfig: raw.inventory?.vscodeConfig,
          wslDistros: raw.inventory?.wslDistros || [],
          dockerDetails: raw.inventory?.dockerDetails,
          pythonEnvs: raw.inventory?.pythonEnvs,
          windowsServices: raw.inventory?.windowsServices || [],
          gpuDetails: raw.inventory?.gpuDetails || [],
          listeningPorts: raw.inventory?.listeningPorts || [],
          bootResilience: raw.inventory?.bootResilience // #3975
        };
      } else if (raw.machineId && raw.timestamp && raw.paths) {
        // Format "baseline" direct
        this.logger.debug(`📦 Format "baseline" direct détecté`);
        inventory = raw as MachineInventory;
      } else {
        this.logger.error(`❌ Format d'inventaire non reconnu`);
        return null;
      }

      // #4131 (review ms#1621, Hermes 🟠) : même garde que loadRemoteInventory —
      // une ligne dont le contenu nomme une autre machine n'est pas servie (ni
      // cachée) sous le nom demandé. Insensible à la casse, comme la clé.
      if (checkIdentity && String(inventory.machineId).toLowerCase() !== machineId.toLowerCase()) {
        this.logger.error(`❌ Incohérence ${source} : machineId du contenu (${inventory.machineId}) ≠ demandé (${machineId})`);
        return null;
      }

      this.logger.info(`✅ Inventaire chargé pour ${inventory.machineId}`);

      // Mettre à jour le cache
      this.cache.set(machineId, {
        data: inventory,
        timestamp: Date.now()
      });

      return inventory;
    } catch (error) {
      this.logger.error(`❌ Erreur lecture inventaire: ${source}`, error);
      return null;
    }
  }

  /**
   * Sauvegarde l'inventaire — ligne PG d'abord, fichier horodaté en repli.
   * @param inventory - Inventaire à sauvegarder
   *
   * #4131 (file d, ai-01) : ce writer écrivait `inventories/{id}-{ts}.json`
   * sans aucune porte PG — après le 03/11, tout siège local sans ligne PG ni
   * fichier (collecte fraîche, `:291-310`) serait reparti sur G:. Même gating
   * que `InventoryService.saveToSharedState` : la ligne PG (contenu masqué)
   * est la surface ; le fichier horodaté n'est écrit que si PG n'est PAS
   * configuré, ou kill-switch `UNIFIED_STORE_INVENTORY_PG_PRIMARY=0`.
   *
   * Décision ai-01 (04/12 19:46Z, commentaire 7422365817) : sous PG_PRIMARY,
   * un ÉCHEC PG n'écrit PLUS le fichier horodaté — le repli était un écrivain
   * G: comme un autre. Une ligne de log nommée le dit, la sauvegarde suivante
   * réessaie, et un retry borné (2 tentatives) ne rejoue que les pannes
   * transitoires. Le kill-switch garde le chemin fichier historique, inchangé.
   *
   * Même règle (a) qu'InventoryService : une publication non canonique
   * (majuscules) n'écrit NULLE part — la clé est normalisée en minuscules et
   * l'écrasement silencieux est le défaut que la garde ferme.
   */
  private async saveToSharedState(inventory: MachineInventory): Promise<void> {
    if (inventory.machineId !== inventory.machineId.toLowerCase()) {
      this.logger.error(
        `[inventory] publication REFUSÉE : machineId non canonique '${inventory.machineId}' ` +
        `(minuscules attendues) — aucune écriture, ni PG ni fichier (#4131)`
      );
      return;
    }
    if (storeMetaUrl()) {
      const pgPrimary = !isPgFlagExplicitlyOff(INVENTORY_PG_PRIMARY_ENV);
      const masked = maskSecretTextForPublication(JSON.stringify(inventory, null, 2));
      // #4131 Phase D (décision ai-01, 04/12 19:46Z) : retry BORNÉ sur les
      // pannes transitoires (2 tentatives, backoff court) ; une erreur de
      // requête (contrainte, schéma) n'est pas rejouée.
      const outcome = await saveInventoryToPgWithBoundedRetry(
        inventoryMetaKey(inventory.machineId),
        masked
      );
      if (outcome.saved) {
        if (pgPrimary) {
          this.logger.info(`💾 Inventaire sauvegardé dans PG: ${inventoryMetaKey(inventory.machineId)} (#4131)`);
          return;
        }
      } else if (pgPrimary) {
        // Sous PG_PRIMARY, l'échec PG n'écrit PLUS le fichier horodaté : le
        // repli était un écrivain G: comme un autre. Le kill-switch
        // `PG_PRIMARY=0` garde le chemin fichier historique.
        this.logger.error('[inventory] sauvegarde PG impossible', {
          machineId: inventory.machineId,
          attempts: outcome.attempts,
          error: describeError(outcome.error)
        });
        this.logger.error(formatPgSaveFailedLog(outcome.attempts));
        return;
      } else {
        // Kill-switch `PG_PRIMARY=0` : chemin historique INCHANGÉ — une seule
        // ligne, le warn d'origine ; la cause reste lisible.
        this.logger.warn(`⚠️ Sauvegarde PG impossible — repli fichier horodaté`, {
          error: describeError(outcome.error)
        });
      }
    }
    try {
      // Construire le chemin .shared-state/inventories/
      const sharedStatePath = getSharedStatePath();
      const inventoriesDir = join(sharedStatePath, 'inventories');

      // #3459 (b): création sous la racine via le helper sanctionné
      ensureStoreSubdir(sharedStatePath, 'inventories');

      // Générer le nom de fichier avec timestamp
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const filename = `${inventory.machineId}-${timestamp}.json`;
      const filepath = join(inventoriesDir, filename);

      // Sauvegarder le fichier
      await fs.writeFile(filepath, JSON.stringify(inventory, null, 2), 'utf-8');
      this.logger.info(`💾 Inventaire sauvegardé: ${filepath}`);

    } catch (error) {
      // Non-bloquant : on log mais on ne throw pas
      this.logger.warn(`⚠️ Impossible de sauvegarder dans .shared-state`, { error: describeError(error) });
    }
  }

  /**
   * Vider le cache (utile pour les tests ou forcer rafraîchissement global)
   */
  public clearCache(): void {
    this.logger.info(`🗑️ Cache vidé (${this.cache.size} entrées)`);
    this.cache.clear();
  }

  /**
   * Obtenir les statistiques du cache
   */
  public getCacheStats(): { size: number; entries: Array<{ machineId: string; age: number }> } {
    const entries = Array.from(this.cache.entries()).map(([machineId, cached]) => ({
      machineId,
      age: Date.now() - cached.timestamp
    }));

    return {
      size: this.cache.size,
      entries
    };
  }
}