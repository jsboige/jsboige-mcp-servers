import { homedir } from 'os';
import { join, sep, isAbsolute, normalize } from 'path';
import { findRooExtensionsRoot } from '../utils/repo-root.js';
import {
  hasRedactionMarkers,
  isSensitiveQueryParamName,
  looksLikeSecretValue,
  redactUrlCredentials,
  redactAssignedSecrets,
} from './ClaudeSettingsService.js';

export type ConfigType = 'mcp_config' | 'claude_config' | 'mode_definition' | 'profile_settings' | 'roomodes_config' | 'model_config' | 'rules_config';

export interface MachineContext {
  os: 'windows' | 'linux' | 'darwin';
  homeDir: string;
  rooRoot: string;
  envVars?: Record<string, string>;
}

export interface INormalizationService {
  normalize(content: any, type: ConfigType): Promise<any>;
  denormalize(content: any, type: ConfigType, context?: MachineContext): Promise<any>;
}

export class ConfigNormalizationService implements INormalizationService {
  // Name-based masking stays; value-based masking below covers credentials under other names (#5751).
  private readonly SENSITIVE_KEYS = ['apiKey', 'token', 'password', 'secret', 'key', 'auth'];
  private readonly HOME_PLACEHOLDER = '%USERPROFILE%'; // Standardisé pour Windows/Linux dans le JSON
  private readonly ROOT_PLACEHOLDER = '%ROO_ROOT%';
  private readonly contextOverride?: MachineContext;

  constructor(contextOverride?: MachineContext) {
    this.contextOverride = contextOverride;
  }

  /**
   * Normalise une configuration pour le partage
   */
  public async normalize(content: any, type: ConfigType): Promise<any> {
    const context = this.contextOverride || this.getCurrentContext();
    const result = this.processObject(content, context, 'normalize');
    // Role prose may contain literal `NAME=value`; only MCP config gets value-based masking (#5751).
    if (type === 'mcp_config') {
      this.maskSecrets(result);
    }
    return result;
  }

  /**
   * Dénormalise une configuration pour l'application locale.
   * If no context is provided, uses the current machine context (fix #759).
   */
  public async denormalize(content: any, type: ConfigType, context?: MachineContext): Promise<any> {
    const resolvedContext = context || this.contextOverride || this.getCurrentContext();
    return this.processObject(content, resolvedContext, 'denormalize');
  }

  /**
   * Masque en place les credentials d'une configuration collectée (#5751), par
   * NOM puis par VALEUR : un mot de passe ordinaire (`"DB_PASSWORD": "abc"`) n'a
   * aucune forme reconnaissable, seul son nom le désigne. Utilisé par
   * `collectClaudeConfig`, qui recopiait `~/.claude.json` sans rédaction et ne
   * passe pas par `normalize` (ses chemins ne sont pas réécrits).
   */
  public maskSecrets(obj: any): void {
    this.maskTree(obj, null);
  }

  /** `sensitiveName` : nom sensible d'un ancêtre — toute chaîne dessous est masquée. */
  private maskTree(obj: any, sensitiveName: string | null): void {
    if (obj === null || typeof obj !== 'object') return;
    for (const [key, value] of Object.entries(obj)) {
      const name = Array.isArray(obj)
        ? sensitiveName ?? this.sensitiveFlagBefore(obj, Number(key))
        : sensitiveName ?? (this.isSensitiveKey(key) ? key : null);
      if (value !== null && typeof value === 'object') {
        this.maskTree(value, name);
      } else if (typeof value === 'string' && value.length > 0 && !this.isSecretPlaceholder(value) && !/^\$\{env:[^}]+\}$/.test(value)) {
        obj[key] = name ? `{{SECRET:${name}}}` : this.maskString(value, key);
      }
    }
  }

  /** `["--api-key", "abc"]` : la valeur est l'élément qui SUIT le drapeau sensible. */
  private sensitiveFlagBefore(items: any[], index: number): string | null {
    const flag = index > 0 && typeof items[index - 1] === 'string'
      ? /^--?([A-Za-z][A-Za-z0-9_-]*)$/.exec(items[index - 1])
      : null;
    const item = items[index];
    return flag && isSensitiveQueryParamName(flag[1]) && !(typeof item === 'string' && item.startsWith('-'))
      ? flag[1]
      : null;
  }

  private getCurrentContext(): MachineContext {
    return {
      os: process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'darwin' : 'linux',
      homeDir: homedir(),
      // #2406 P1-c — process.cwd() est le dossier du SERVEUR, pas la racine du
      // dépôt : %ROO_ROOT% templatisait un chemin interne (src/...), invérifiable
      // sur une autre machine. La racine réelle (walk-up CLAUDE.md / ROO_EXTENSIONS_PATH)
      // était déjà calculée côté inventaire — c'est elle qui fait foi.
      rooRoot: findRooExtensionsRoot(),
      envVars: process.env as Record<string, string>
    };
  }

  /**
   * #2406 P1-c — chemins embarqués dans des chaînes mixtes (arguments de schtasks
   * qui mélangent flags et chemins, etc.) : remplace au niveau SUBSTRING les
   * occurrences du repo root et du home dir par leurs placeholders. Contrairement
   * à normalizePath (valeur entière qui doit ressembler à un chemin), seul le
   * fragment path est remplacé — le reste de la chaîne est préservé tel quel
   * (backslashes compris) pour ne pas corrompre flags, regex ou séparateurs.
   */
  public normalizeEmbeddedPaths(value: string): string {
    if (typeof value !== 'string' || value.length === 0) return value;
    const ctx = this.contextOverride || this.getCurrentContext();
    let out = value;
    // Le plus long d'abord : un rooRoot niché sous homeDir doit être remplacé
    // avant que homeDir ne morde le même fragment.
    const pairs = ([
      [ctx.rooRoot, this.ROOT_PLACEHOLDER],
      [ctx.homeDir, this.HOME_PLACEHOLDER],
    ] as Array<[string, string]>).sort((a, b) => b[0].length - a[0].length);
    for (const [localPath, placeholder] of pairs) {
      if (!localPath) continue;
      // Motif insensible au style de séparateur (`/` ou `\`) et, sur Windows, à la casse.
      // #2406 P1-a2 — borne de fin de chemin : le motif ne doit mordre que si le chemin
      // se TERMINE là, c.-à-d. si le caractère suivant n'est PAS un caractère de segment
      // (lettre, chiffre, `.`, `_`, `-`, `$`…). Sans borne, `D:\roo-extensions-old` est
      // réécrit en `%ROO_ROOT%-old` (préfixe-frère) ; avec un lookahead séparateur-ou-fin
      // seul, un root suivi d'un guillemet, d'une espace ou d'un `;` (arguments schtasks
      // quotés) fuyait tel quel (review #1315).
      const pattern =
        this.escapeRegExp(localPath.replace(/\\/g, '/')).replace(/\//g, '[/\\\\]') + '(?![A-Za-z0-9._~$+-])';
      out = out.replace(new RegExp(pattern, ctx.os === 'windows' ? 'gi' : 'g'), placeholder);
    }
    return out;
  }

  /**
   * #2406 P1-c — inverse de normalizeEmbeddedPaths : développe %ROO_ROOT% et
   * %USERPROFILE% vers les chemins LOCAUX de la machine qui applique (un package
   * collecté sur D:\ s'applique avec les chemins C:\ du checkout local).
   */
  public denormalizeEmbeddedPaths(value: string): string {
    if (typeof value !== 'string' || value.length === 0) return value;
    const ctx = this.contextOverride || this.getCurrentContext();
    return value
      .split(this.ROOT_PLACEHOLDER).join(ctx.rooRoot)
      .split(this.HOME_PLACEHOLDER).join(ctx.homeDir);
  }

  private processObject(obj: any, context: MachineContext, mode: 'normalize' | 'denormalize'): any {
    if (obj === null || typeof obj !== 'object') {
      return this.processValue(obj, context, mode);
    }

    if (Array.isArray(obj)) {
      return obj.map(item => this.processObject(item, context, mode));
    }

    const result: any = {};
    for (const [key, value] of Object.entries(obj)) {
      // Value-masked placeholders can occur under any key (#5751).
      if (this.isSensitiveKey(key) || this.isSecretPlaceholder(value)) {
        if (mode === 'normalize') {
          // Si la valeur est déjà un placeholder de secret, on la laisse telle quelle
          if (typeof value === 'string' && value.startsWith('{{SECRET:') && value.endsWith('}}')) {
             result[key] = value;
          } else if (typeof value === 'string' && /^\$\{env:[^}]+\}$/.test(value)) {
             // Préserver les références d'environnement Roo (${env:VAR_NAME})
             result[key] = value;
          } else {
             result[key] = `{{SECRET:${key}}}`;
          }
        } else {
          // En mode dénormalisation, restaurer les secrets depuis les variables d'environnement
          if (typeof value === 'string' && value.startsWith('{{SECRET:') && value.endsWith('}}')) {
            const secretKey = value.slice(9, -2); // Extract key from {{SECRET:key}}
            // Try to find the value in env vars (case-insensitive match)
            const envValue = context.envVars?.[secretKey]
              || context.envVars?.[secretKey.toUpperCase()]
              || context.envVars?.[secretKey.replace(/([A-Z])/g, '_$1').toUpperCase()];
            if (envValue) {
              result[key] = envValue;
            } else {
              // Keep placeholder if no env var found — caller should handle
              result[key] = value;
            }
          } else {
            result[key] = value;
          }
        }
        continue;
      }

      result[key] = this.processObject(value, context, mode);
    }
    return result;
  }

  private maskString(value: string, key: string): string {
    const withoutUrls = redactUrlCredentials(value);
    const inline = redactAssignedSecrets(withoutUrls);
    if (inline !== withoutUrls) return inline;
    return looksLikeSecretValue(withoutUrls) && !hasRedactionMarkers(withoutUrls) ? `{{SECRET:${key}}}` : withoutUrls;
  }

  private isSecretPlaceholder(value: unknown): boolean {
    return typeof value === 'string' && value.startsWith('{{SECRET:') && value.endsWith('}}');
  }

  private processValue(value: any, context: MachineContext, mode: 'normalize' | 'denormalize'): any {
    if (typeof value !== 'string') {
      return value;
    }

    if (mode === 'normalize') {
      return this.normalizePath(value, context);
    } else {
      return this.denormalizePath(value, context);
    }
  }

  private normalizePath(value: string, context: MachineContext): string {
    // Helper: convertir tous les backslashes en forward slashes (indépendant de la plateforme)
    const toForwardSlash = (s: string) => s.replace(/\\/g, '/');

    // 0. Ne normaliser que les valeurs qui ressemblent à des chemins de fichiers
    // Les chaînes comme des regex ("\\.md$"), URLs, identifiants, etc. ne doivent PAS être modifiées
    if (!this.looksLikePath(value)) {
      return value;
    }

    // 1. Préservation des variables d'environnement existantes (ex: %APPDATA%)
    // On ne touche pas si ça ressemble déjà à une variable d'env Windows ou Unix
    if (/%[A-Z_]+%/.test(value) || /\$[A-Z_]+/.test(value)) {
        // On normalise juste les slashes
        return toForwardSlash(value);
    }

    // 2. Normalisation des séparateurs vers '/'
    let normalized = toForwardSlash(value);

    // 3. Normalisation du Home Directory
    const homeDir = toForwardSlash(context.homeDir);
    // Regex insensible à la casse pour Windows
    const homeRegex = new RegExp('^' + this.escapeRegExp(homeDir), context.os === 'windows' ? 'i' : '');

    if (homeRegex.test(normalized)) {
      normalized = normalized.replace(homeRegex, this.HOME_PLACEHOLDER);
    }

    // 4. Normalisation du Roo Root
    const rooRoot = toForwardSlash(context.rooRoot);
    const rootRegex = new RegExp('^' + this.escapeRegExp(rooRoot), context.os === 'windows' ? 'i' : '');

    if (rootRegex.test(normalized)) {
      normalized = normalized.replace(rootRegex, this.ROOT_PLACEHOLDER);
    }

    return normalized;
  }

  /**
   * Détermine si une chaîne ressemble à un chemin de fichier.
   * Retourne false pour les regex patterns, URLs simples, identifiants, etc.
   */
  private looksLikePath(value: string): boolean {
    // Chemins Windows absolus (C:\, D:\, etc.)
    if (/^[A-Za-z]:[/\\]/.test(value)) return true;
    // Chemins Unix absolus (/home/..., /opt/..., etc.)
    if (/^\/[a-zA-Z]/.test(value)) return true;
    // Chemins relatifs (./..., ../...)
    if (/^\.\.?[/\\]/.test(value)) return true;
    // Contient un placeholder de chemin connu
    if (value.includes('%USERPROFILE%') || value.includes('%ROO_ROOT%') || value.includes('%APPDATA%')) return true;
    // Variables d'environnement dans des chemins (%VAR%\path ou $VAR/path)
    if (/%[A-Z_]+%[/\\]/.test(value) || /\$[A-Z_]+\//.test(value)) return true;
    // Pas un chemin
    return false;
  }

  private denormalizePath(value: string, context: MachineContext): string {
    let denormalized = value;

    // 0. Only denormalize values that look like paths or contain known placeholders
    // Regex patterns, URLs, identifiers etc. must NOT be modified (fix #759)
    const hasPlaceholder = denormalized.includes(this.HOME_PLACEHOLDER) || denormalized.includes(this.ROOT_PLACEHOLDER);
    if (!hasPlaceholder && !this.looksLikePath(denormalized)) {
      return value;
    }

    // 1. Remplacement des placeholders (toujours convertir backslashes pour cohérence)
    if (denormalized.includes(this.HOME_PLACEHOLDER)) {
      const homeDir = context.homeDir.replace(/\\/g, '/');
      denormalized = denormalized.replace(this.HOME_PLACEHOLDER, homeDir);
    }

    if (denormalized.includes(this.ROOT_PLACEHOLDER)) {
      const rooRoot = context.rooRoot.replace(/\\/g, '/');
      denormalized = denormalized.replace(this.ROOT_PLACEHOLDER, rooRoot);
    }

    // 2. Adaptation des séparateurs à l'OS cible
    if (context.os === 'windows') {
      denormalized = denormalized.split('/').join('\\');
    } else {
      denormalized = denormalized.split('\\').join('/');
    }

    return denormalized;
  }

  private isSensitiveKey(key: string): boolean {
    return this.SENSITIVE_KEYS.some(k => key.toLowerCase().includes(k.toLowerCase()));
  }

  private escapeRegExp(string: string): string {
    return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
}