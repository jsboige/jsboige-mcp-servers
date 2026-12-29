/**
 * Fonctions utilitaires partagées pour les outils RooSync de messagerie
 *
 * @module utils/message-helpers
 * @version 1.2.0 - #1364 Worktree detection: resolve parent workspace from .claude/worktrees/*
 */

import os from 'os';
import path from 'path';
import { StateManagerError } from '../types/errors.js';
import { getCallerContext } from '../transport/caller-context.js';

/** Provenance de la machine résolue (#4707) — ordre de précédence de `resolveMachineIdentity`. */
export type MachineIdentitySource = 'request-context' | 'ROOSYNC_MACHINE_ID' | 'hostname';

/**
 * Résout la machine locale ET sa provenance (#4707).
 *
 * Une seule définition de la chaîne de précédence : `getLocalMachineId()` en
 * est le projection valeur, et `roosync_diagnose` action `env` lit la source
 * pour dire à une lane ce que le serveur pense qu'elle est, et pourquoi.
 */
export function resolveMachineIdentity(): { machineId: string; source: MachineIdentitySource } {
  // #4149 F2 : identité de la requête courante (daemon HTTP) — prioritaire.
  const caller = getCallerContext();
  if (caller?.machineId) {
    return { machineId: caller.machineId.toLowerCase(), source: 'request-context' };
  }

  // Priorité à la variable d'environnement (pour les tests)
  // Normalisation lowercase pour cohérence (évite doublons case-sensitive)
  if (process.env.ROOSYNC_MACHINE_ID) {
    return { machineId: process.env.ROOSYNC_MACHINE_ID.toLowerCase(), source: 'ROOSYNC_MACHINE_ID' };
  }

  // Fallback vers le hostname OS
  return {
    machineId: os.hostname().toLowerCase().replace(/[^a-z0-9-]/g, '-'),
    source: 'hostname',
  };
}

/**
 * Récupère l'ID de la machine locale depuis le hostname OS
 *
 * #4149 F2 (amendement 1 d'ai-01) : sur le transport HTTP (daemon), l'identité
 * vient de la REQUÊTE (en-tête `x-roosync-as`), pas du process — la requête
 * est prioritaire sur l'env et sur le hostname. Le point d'injection est ici,
 * et non dans `resolveCallerIdentity` : une vingtaine de fichiers lisent ces
 * deux helpers directement (dashboard, MessageManager, claims, health-view…),
 * et tous doivent suivre l'identité du client.
 *
 * @returns ID de la machine locale (hostname normalisé)
 *
 * @example
 * ```typescript
 * const machineId = getLocalMachineId();
 * // Returns: "myia-po-2023"
 * ```
 */
export function getLocalMachineId(): string {
  return resolveMachineIdentity().machineId;
}

/** Provenance du workspace résolu (#4707) — ordre de précédence de `resolveWorkspaceIdentity`. */
export type WorkspaceIdentitySource =
  | 'request-context'
  | 'ROOSYNC_WORKSPACE_ID'
  | 'WORKSPACE_PATH'
  | 'cwd'
  | 'default';

/**
 * Résout le workspace local ET sa provenance (#4707).
 *
 * Une seule définition de la chaîne de précédence : `getLocalWorkspaceId()` en
 * est la projection valeur, et `roosync_diagnose` action `env` lit la source
 * pour dire à une lane ce que le serveur pense qu'elle est, et pourquoi.
 */
export function resolveWorkspaceIdentity(): {
  workspaceId: string;
  source: WorkspaceIdentitySource;
  /**
   * Chemin BRUT qui a produit le nom (`WORKSPACE_PATH` ou `cwd`), tel quel —
   * absent quand la source est une assertion explicite (`request-context`,
   * `ROOSYNC_WORKSPACE_ID`) ou le repli final.
   *
   * #5870 : la garde serveur a besoin du chemin, pas seulement du nom — le
   * dossier du serveur lui-même se reconnaît par son contenu, pas par son
   * basename (un workspace peut porter le même nom).
   */
  sourcePath?: string;
} {
  // 0. #4149 F2 : identité de la requête courante (daemon HTTP) — prioritaire.
  //    Le workspace asserté par le client (`x-roosync-as: machine:workspace`)
  //    prime sur l'env et sur le cwd : sur un daemon, le cwd est celui du
  //    daemon, pas celui du client.
  const caller = getCallerContext();
  if (caller?.workspaceId) {
    return { workspaceId: caller.workspaceId, source: 'request-context' };
  }

  // 1. Override manuel via env var (pour tests ou cas spéciaux)
  if (process.env.ROOSYNC_WORKSPACE_ID) {
    return { workspaceId: process.env.ROOSYNC_WORKSPACE_ID, source: 'ROOSYNC_WORKSPACE_ID' };
  }

  // 2. WORKSPACE_PATH from launcher (mcp-wrapper captures original cwd,
  //    or Roo injects ${workspaceFolder} via config)
  if (process.env.WORKSPACE_PATH) {
    const normalized = process.env.WORKSPACE_PATH.replace(/\\/g, '/');
    // Worktree detection (#1364 regression fix): WORKSPACE_PATH may itself
    // point inside .claude/worktrees/* (when the wrapper captured cwd from
    // a worktree). Resolve to parent workspace before using basename.
    const worktreeWorkspace = resolveWorkspaceFromWorktree(normalized);
    if (worktreeWorkspace) {
      return { workspaceId: worktreeWorkspace, source: 'WORKSPACE_PATH', sourcePath: normalized };
    }
    const wsName = path.basename(normalized);
    if (wsName && wsName !== '.' && wsName.length >= 2) {
      return { workspaceId: wsName, source: 'WORKSPACE_PATH', sourcePath: normalized };
    }
  }

  // 3. Auto-détection depuis le répertoire courant
  const cwd = process.cwd();

  // 3a. Worktree detection (#1364): if cwd is inside .claude/worktrees/,
  //     resolve to the parent workspace name instead of the worktree name.
  const worktreeWorkspace = resolveWorkspaceFromWorktree(cwd);
  if (worktreeWorkspace) {
    return { workspaceId: worktreeWorkspace, source: 'cwd', sourcePath: cwd };
  }

  // 3b. Standard: use basename of current directory
  const workspaceName = path.basename(cwd);

  // Validation basique : le nom doit être significatif
  if (workspaceName && workspaceName !== '.' && workspaceName.length >= 2) {
    return { workspaceId: workspaceName, source: 'cwd', sourcePath: cwd };
  }

  // 4. Fallback ultime (ne devrait jamais arriver en production)
  return { workspaceId: 'default', source: 'default' };
}

/**
 * Récupère l'ID du workspace local
 *
 * Stratégie de détection (par ordre de priorité) :
 * 1. Variable d'environnement ROOSYNC_WORKSPACE_ID (override manuel)
 * 2. Variable d'environnement WORKSPACE_PATH (basename) - set by mcp-wrapper or ${workspaceFolder}
 * 3. Nom du répertoire courant (process.cwd()) - AUTO-DETECTION (fallback)
 *
 * Note: process.cwd() is unreliable when the MCP server runs with cwd set to its
 * own directory (e.g., mcp-wrapper.cjs uses cwd: __dirname). WORKSPACE_PATH is
 * set by the wrapper from the original cwd (which is the VS Code workspace folder).
 *
 * @returns ID du workspace (jamais undefined, utilise 'default' si impossible à détecter)
 *
 * @example
 * ```typescript
 * // WORKSPACE_PATH=d:/roo-extensions (set by wrapper)
 * getLocalWorkspaceId(); // "roo-extensions"
 * // Override manuel
 * // ROOSYNC_WORKSPACE_ID=my-custom-workspace
 * getLocalWorkspaceId(); // "my-custom-workspace"
 * ```
 */
export function getLocalWorkspaceId(): string {
  return resolveWorkspaceIdentity().workspaceId;
}

/**
 * Detects if a path is inside a git worktree (.claude/worktrees/*) and
 * resolves the parent workspace name.
 *
 * #1364: Agents running in worktrees pollute dashboards with keys like
 * `workspace-wt-worker-*` instead of posting to the parent workspace dashboard.
 *
 * Detection patterns:
 * - Path contains `.claude/worktrees/wt-*` → extract parent workspace from
 *   the path before `.claude/` (e.g., `c:/dev/roo-extensions/.claude/worktrees/wt-X`
 *   → parent is `roo-extensions`)
 *
 * @param cwd Current working directory path
 * @returns Parent workspace name if in worktree, null otherwise
 */
export function resolveWorkspaceFromWorktree(cwd: string): string | null {
  const normalized = cwd.replace(/\\/g, '/');

  // Match pattern: <parent-path>/.claude/worktrees/wt-<name>
  const worktreeMatch = normalized.match(/(.+)\/\.claude\/worktrees\/wt-[^/]+/);
  if (worktreeMatch) {
    const parentPath = worktreeMatch[1];
    const parentName = path.basename(parentPath);
    if (parentName && parentName !== '.' && parentName.length >= 2) {
      return parentName;
    }
  }

  return null;
}

/**
 * Récupère l'identifiant complet local (machine + workspace)
 *
 * @returns "machineId:workspaceId" - toujours avec workspace depuis auto-détection
 *
 * @example
 * ```typescript
 * // Sur myia-ai-01 dans d:/dev/roo-extensions
 * getLocalFullId(); // "myia-ai-01:roo-extensions"
 * // Sur myia-po-2023 dans c:/projects/my-app
 * getLocalFullId(); // "myia-po-2023:my-app"
 * ```
 */
export function getLocalFullId(): string {
  const machineId = getLocalMachineId();
  const workspaceId = getLocalWorkspaceId();
  return `${machineId}:${workspaceId}`;
}

/**
 * Full local identity + provenance of each half (#4707).
 *
 * `roosync_diagnose` action `env` renders this so a lane can see what the
 * server thinks it is, and WHY — an identity resolved from a stale inherited
 * environment variable looks exactly like a correct one until the source is
 * named. Read-only, no side effects: safe to call from any diagnostic path.
 */
export function getLocalIdentityDiagnostic(): {
  machineId: string;
  workspaceId: string;
  fullId: string;
  machineSource: MachineIdentitySource;
  workspaceSource: WorkspaceIdentitySource;
  trustedCallerIds: { present: boolean; entries: number };
} {
  const machine = resolveMachineIdentity();
  const workspace = resolveWorkspaceIdentity();
  const rawTrusted = process.env[TRUSTED_CALLER_IDS_ENV];
  return {
    machineId: machine.machineId,
    workspaceId: workspace.workspaceId,
    fullId: `${machine.machineId}:${workspace.workspaceId}`,
    machineSource: machine.source,
    workspaceSource: workspace.source,
    trustedCallerIds: {
      present: Boolean(rawTrusted && rawTrusted.trim()),
      entries: parseTrustedCallerIds().length,
    },
  };
}

/**
 * Resolve the caller identity for one tool call (#3591).
 *
 * Gateway seats (mcp-remote → myia-mcp-proxy chain) run their RSM process on
 * the proxy host, so every local-identity resolution below returns the proxy
 * host's identity — the caller gets read as "myia-ai-01:roo-extensions" no
 * matter what its own ROOSYNC_MACHINE_ID says. `as` lets such a seat state
 * its real identity per call; THIS function is the single choke point that
 * gates it against ROOSYNC_TRUSTED_CALLER_IDS (#3591, review #1154) — every
 * consumer of `as` goes through here, including the legacy registry path
 * that bypasses the roosync_messages dispatcher.
 *
 * When `as` is absent the identity is exactly the local resolution — zero
 * behavior change for seats that don't assert.
 *
 * @param as Asserted identity, "machine" or "machine:workspace" (raw —
 *           canonicalized + trust-checked here). Machine-only
 *           assertions keep workspaceId undefined: workspace-scoped checks
 *           then behave as "any workspace of that machine" (matchesRecipient
 *           semantics), and workspace fallbacks stay on the local resolution.
 *           Trust is read from ROOSYNC_TRUSTED_CALLER_IDS, whose entries are
 *           "machine" (the whole machine is trusted) or "machine:workspace"
 *           (that single lane only — the machine-only assertion and every
 *           other workspace of that machine stay refused).
 * @returns machine / workspace parts + the full id to use as callerId/from
 */
export const TRUSTED_CALLER_IDS_ENV = 'ROOSYNC_TRUSTED_CALLER_IDS';

/**
 * One ROOSYNC_TRUSTED_CALLER_IDS entry, parsed.
 *
 * - `workspaceId` undefined — the entry is a bare MACHINE: the whole machine
 *   is trusted, any `as` on it passes with or without a workspace (historical
 *   behaviour, #3591).
 * - `workspaceId` set — the entry is a LANE ("machine:workspace"): only an
 *   `as` naming exactly that workspace passes. The machine-only assertion and
 *   every other workspace of that machine stay refused (decision user
 *   19/10/2026, option b: a whole-machine entry for a hub host would open
 *   every workspace inbox of that host to any bearer of the shared fleet
 *   token).
 */
interface TrustedCallerEntry {
  /** Canonical machine id (#3292 canonicalMachineId), lowercased. */
  machineId: string;
  /** Workspace basename lowercased (normalizeWorkspaceId) — undefined = whole machine. */
  workspaceId?: string;
  /**
   * Orthographe ENREGISTRÉE du workspace (basename, casse préservée) — la
   * sémantique de destination du dépôt. `buildDashboardKey` replie sur un
   * basename SANS lowercaser précisément parce que les clés existantes
   * préservent la casse (CoursIA, Argumentum) : l'identité installée après
   * la décision de confiance doit être cette orthographe-là, pas la graphie
   * brute de l'appelant (revue ms#1578, défaut 3).
   */
  rawWorkspaceId?: string;
}

/**
 * Parse ROOSYNC_TRUSTED_CALLER_IDS into a canonical list of trust entries.
 * Single parser for every "assertable identity" check (#3591 `as` gate,
 * #4135 dashboard author-stamp gate) — two consumers, one definition.
 *
 * An entry is "machine" (whole machine trusted) or "machine:workspace" (that
 * single lane trusted). Both sides are canonicalized: the machine through
 * canonicalMachineId (#3292 short forms), the workspace through
 * normalizeWorkspaceId (basename, case-insensitive — the same normalization
 * the recipient matching already uses).
 */
function parseTrustedCallerIds(): TrustedCallerEntry[] {
  return (process.env[TRUSTED_CALLER_IDS_ENV] ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry): TrustedCallerEntry | null => {
      const { machineId, workspaceId } = parseMachineWorkspace(entry);
      const canonicalMachine = machineId.toLowerCase();
      if (!canonicalMachine) return null;
      // An entry WITHOUT a workspace trusts the whole machine; an entry WITH
      // one trusts that lane only. An empty workspace part ("machine:") stays
      // a lane entry with an empty workspace — it matches nothing, exactly as
      // before this change (the whole entry never equalled a bare machine id).
      return {
        machineId: canonicalMachine,
        workspaceId: workspaceId === undefined ? undefined : normalizeWorkspaceId(workspaceId.trim()),
        rawWorkspaceId: workspaceId === undefined ? undefined : canonicalWorkspaceLabel(workspaceId),
      };
    })
    .filter((entry): entry is TrustedCallerEntry => entry !== null);
}

/**
 * Gate a machine id about to be STAMPED as a dashboard author (#4135).
 *
 * Mirrors the #3591 `as` gate onto the dashboard path: `author`/`machineId`
 * on write/append/update are client-side assertions resolved server-side, and
 * an unvalidated one creates a phantom "online" machine in fleet health
 * (measured: appends stamped `myia-po-204` from the NanoClaw ai-01 lane —
 * a decommissioned/typo'd id that then carried a fresh `lastSeen`).
 *
 * Local machine always passes (zero behavior change for seats that don't
 * assert). A foreign machine must be listed in ROOSYNC_TRUSTED_CALLER_IDS —
 * same fail-closed list, same operator remedy as #3591.
 *
 * @param machineId Machine id as asserted by the caller (raw — canonicalized here)
 * @param rejectedParam Name of the rejected parameter for the error payload
 *                      ('author' or 'machineId' on the dashboard path)
 * @throws StateManagerError VALIDATION_FAILED when the machine is neither
 *                          local nor trusted
 */
export function assertStampsMachine(machineId: string, rejectedParam: string): void {
  const local = getLocalMachineId().toLowerCase();
  const canonical = canonicalMachineId(machineId.trim()).toLowerCase();
  if (!canonical || canonical === local) return;
  const trusted = parseTrustedCallerIds();
  // Machine-level gate, DELIBERATELY: only a whole-machine entry
  // ("myia-po-2024") authorizes stamping that machine. A lane-scoped entry
  // ("myia-ai-01:hermes-agent") must NOT widen the stamp to the whole host:
  // the dashboard author-stamp asserts a MACHINE — it has no lane dimension —
  // so honoring a lane entry here would re-open the very hole the 19/10
  // decision closed. A lane entry therefore stays INERT on this path (it
  // never equals a bare canonical machine id).
  if (trusted.some((entry) => entry.workspaceId === undefined && entry.machineId === canonical)) return;
  throw new StateManagerError(
    `Paramètre "${rejectedParam}" refusé : la machine « ${canonical} » n'est pas assertable sur ce process ` +
      `(${TRUSTED_CALLER_IDS_ENV} ${trusted.length > 0 ? 'ne la liste pas' : 'non défini'}). ` +
      `#4135 (mirror #3591) : le stamp d'auteur du dashboard est résolu côté serveur — une machine ` +
      `périmée ou typoïée y devient une machine « online » fantôme dans le health flotte. ` +
      `Faire lister la machine par l'opérateur du process RSM, ou corriger la source de l'assertion.`,
    'VALIDATION_FAILED',
    'MessageHelpers',
    { rejectedParam, envVar: TRUSTED_CALLER_IDS_ENV, asserted: canonical }
  );
}

export function resolveCallerIdentity(as?: string): {
  machineId: string;
  workspaceId: string | undefined;
  fullId: string;
  /**
   * ms#1339 — true quand l'identité vient du process hôte (`as` absent/blanc),
   * pas d'une assertion du caller. Les acks qui attribuent du contenu (send,
   * reply messages ; append dashboard) l'exposent : une dérivation invisible a
   * estampillé des messages du nom de la lane passerelle (occurrences 03/10,
   * classe #3591/#3230). Délibérément absent (pas false) quand `as` est
   * asserté — même forme que `summaryFailed` (#2719).
   */
  derived?: true;
} {
  // Blank (empty OR whitespace-only) = no assertion, exactly like absent.
  // The raw test must match what the canonicalization below consumes: `as:" "`
  // slipped past `!as`, then `.trim()` produced machine «» → confusing
  // TRUSTED_CALLER_IDS refusal (CoursIA-2 po-2025, 11/10). A provided-but-blank
  // assertion carries no identity content to honor or reject (#3177).
  if (!as?.trim()) {
    return {
      machineId: getLocalMachineId(),
      workspaceId: getLocalWorkspaceId(),
      fullId: getLocalFullId(),
      derived: true,
    };
  }
  // #3591 (review #1154) : le contrôle de confiance vit ICI — étranglement
  // unique. Les sous-outils (roosync_send/read/manage) sont aussi joignables
  // directement par le registre hérité, sans passer par le dispatcher
  // roosync_messages : tout consommateur de `as` traverse cette fonction,
  // donc le gate n'a qu'un seul endroit à vivre.
  const canonical = canonicalizeFullId(as.trim());
  const parsed = parseMachineWorkspace(canonical);
  const machine = parsed.machineId.toLowerCase();
  // The asserted workspace, normalized like the trust entries (basename,
  // case-insensitive). No workspace part — or an empty one — means a
  // machine-only assertion: "myia-ai-01" and "myia-ai-01:" behave alike.
  const assertedWorkspace = parsed.workspaceId === undefined
    ? undefined
    : normalizeWorkspaceId(parsed.workspaceId.trim()) || undefined;
  // #4707 : une identité assertée ÉGALE à celle que le serveur calcule lui-même
  // est acceptée sans entrée dans ROOSYNC_TRUSTED_CALLER_IDS. Le gate #3591
  // empêche un siège d'affirmer une identité qu'il n'a pas ; il n'a rien à
  // protéger contre une lane qui affirme exactement la sienne — jusqu'ici cette
  // lane devait obtenir une entrée de confiance pour se nommer elle-même.
  // Comparaison sur la forme normalisée (machine canonique, workspace en
  // basename insensible à la casse) ; l'assertion doit porter un workspace —
  // une assertion machine seule n'est pas `getLocalFullId()` et reste soumise
  // à la liste. La graphie RETOURNÉE est la locale, jamais celle de
  // l'appelant : la destination du dépôt préserve la casse, et réinstaller la
  // graphie brute forkerait les clés (`workspace-coursia` vs `workspace-CoursIA`).
  const localMachine = getLocalMachineId().toLowerCase();
  const localWorkspace = normalizeWorkspaceId(getLocalWorkspaceId());
  if (
    machine === localMachine &&
    assertedWorkspace !== undefined &&
    assertedWorkspace === localWorkspace
  ) {
    return {
      machineId: getLocalMachineId(),
      workspaceId: getLocalWorkspaceId(),
      fullId: getLocalFullId(),
    };
  }
  const trusted = parseTrustedCallerIds();
  // Trust matrix:
  //   entry "machine"           → any `as` on that machine passes, with or
  //                               without a workspace (historical #3591).
  //   entry "machine:workspace" → ONLY that lane passes: the machine-only
  //                               assertion and every other workspace of the
  //                               same machine stay refused (19/10, option b).
  // On garde l'entrée QUI a autorisé (pas juste un booléen) : l'orthographe
  // canonique du workspace s'en déduit — une entrée lane épingle la graphie
  // ENREGISTRÉE, une entrée machine garde le basename de l'assertion, casse
  // préservée dans les deux cas (revue ms#1578, défaut 3).
  let matched: TrustedCallerEntry | undefined;
  const allowed = trusted.some((entry) => {
    if (entry.machineId !== machine) return false;
    if (entry.workspaceId === undefined) {
      matched = entry;
      return true;
    }
    if (assertedWorkspace !== undefined && entry.workspaceId === assertedWorkspace) {
      matched = entry;
      return true;
    }
    return false;
  });
  if (!allowed) {
    const assertedLabel = assertedWorkspace ? `${machine}:${assertedWorkspace}` : machine;
    throw new StateManagerError(
      `Paramètre "as" refusé : l'identité « ${assertedLabel} » n'est pas assertable sur ce process ` +
      `(${TRUSTED_CALLER_IDS_ENV} ${trusted.length > 0 ? 'ne la liste pas' : 'non défini'}). ` +
      `#3591 : un siège gateway (chaîne mcp-remote/myia-mcp-proxy) doit faire lister son identité par ` +
      `l'opérateur du process RSM pour assert son identité réelle ; sans cela l'appelant reste résolu côté serveur. ` +
      `Entrée de confiance : "machine" (toute la machine) ou "machine:workspace" (cette seule voie).`,
      'VALIDATION_FAILED',
      'MessageHelpers',
      { rejectedParam: 'as', envVar: TRUSTED_CALLER_IDS_ENV, asserted: canonical }
    );
  }
  // Orthographe canonique APRÈS la décision de confiance (ms#1578, défaut 3) :
  // une entrée lane épingle l'orthographe ENREGISTRÉE dans
  // ROOSYNC_TRUSTED_CALLER_IDS (opérateur = la source de vérité de la casse) ;
  // une entrée machine installe le basename de l'assertion, casse préservée.
  // Dans les deux cas le repli de chemin s'applique ("C:\dev\CoursIA" →
  // "CoursIA") mais JAMAIS le lowercasing : la destination du dépôt
  // (buildDashboardKey) préserve la casse, et l'ancien retour de la graphie
  // brute laissait `coursia` asserté forker vers `workspace-coursia`.
  const canonicalWorkspace = matched?.workspaceId !== undefined && matched?.rawWorkspaceId
    ? matched.rawWorkspaceId
    : parsed.workspaceId !== undefined
      ? canonicalWorkspaceLabel(parsed.workspaceId)
      : undefined;
  return {
    machineId: machine,
    workspaceId: canonicalWorkspace,
    fullId: canonicalWorkspace ? `${machine}:${canonicalWorkspace}` : machine,
  };
}

/**
 * Alias map for machine ID canonicalization (#3292 sharding precondition).
 *
 * Historical messages in the shared inbox used short forms ("po-2024", "ai-01",
 * "po-2023") without the "myia-" prefix; a few stray entries used SHAs, "head",
 * "main", or fixture names ("test-machine"). Without canonicalization:
 * - `parseMachineWorkspace("po-2024:roo-extensions").machineId` = "po-2024"
 *   ≠ localMachineId "myia-po-2024" → `matchesRecipient` returns false → message
 *   is silently unreadable by its legitimate recipient.
 * - The future shard layout (one directory per `to` machine) would store these
 *   under non-canonical keys, breaking the shard lookup entirely.
 *
 * Aliases here resolve to a single canonical form per fleet machine. Names not
 * in the map are returned unchanged — they may be deliberate agent names
 * ("NanoClaw", "Hermes") or future machine additions.
 *
 * Scope is intentionally narrow: this is a recipient-side alias map, not a
 * fleet roster. Adding a new fleet machine requires updating this constant AND
 * `inventoryCollector` separately.
 */
const MACHINE_ID_ALIASES: ReadonlyMap<string, string> = new Map<string, string>([
  // Short forms (no myia- prefix) → canonical
  ['po-2023', 'myia-po-2023'],
  ['po-2024', 'myia-po-2024'],
  ['po-2025', 'myia-po-2025'],
  ['po-2026', 'myia-po-2026'],
  ['po-2027', 'myia-po-2027'],
  ['ai-01', 'myia-ai-01'],
  ['web1', 'myia-web1'],
  // Capitalization variants observed in pool
  ['MyIA-AI-01', 'myia-ai-01'],
  ['MyIA-PO-2024', 'myia-po-2024'],
  ['MyIA-Web1', 'myia-web1'],
  ['Web1', 'myia-web1'],
  // 8-char abbreviations observed in legacy dashboard mentions
  ['nano', 'nanoclaw'],
  ['nano-cluster', 'cluster-manager:nanoclaw-cluster'],
]);

/**
 * Canonicalize a machine identifier.
 *
 * Returns the canonical form if `raw` matches a known alias, otherwise returns
 * `raw` unchanged. Case-insensitive lookup so callers don't have to pre-lowercase.
 *
 * @param raw Machine identifier as written in a message's `to`/`from` field
 * @returns Canonical machine identifier
 *
 * @example
 * ```typescript
 * canonicalMachineId("po-2024");      // "myia-po-2024"
 * canonicalMachineId("AI-01");        // "myia-ai-01"
 * canonicalMachineId("NanoClaw");     // "NanoClaw" (unchanged — agent name)
 * canonicalMachineId("myia-po-2024"); // "myia-po-2024" (already canonical)
 * canonicalMachineId("f75baded...");  // unchanged (SHA — caught by unrecognized branch)
 * ```
 */
export function canonicalMachineId(raw: string): string {
  if (!raw) return raw;
  const canonical = MACHINE_ID_ALIASES.get(raw);
  if (canonical !== undefined) return canonical;
  const lower = raw.toLowerCase();
  const canonicalLower = MACHINE_ID_ALIASES.get(lower);
  if (canonicalLower !== undefined) return canonicalLower;
  return raw;
}

/**
 * Canonicalize a composite "machine[:workspace]" id (#3292).
 *
 * Only the machine portion is rewritten; the workspace part is preserved
 * verbatim (workspaces have their own normalization via `normalizeWorkspaceId`).
 * "all" / "All" pass through unchanged — broadcast is a routing primitive,
 * not a machine identifier.
 *
 * @param fullId Raw id, possibly with ":workspace" suffix
 * @returns Canonical id, or `fullId` unchanged if it can't be split / not an alias
 *
 * @example
 * ```typescript
 * canonicalizeFullId("po-2024:CoursIA");     // "myia-po-2024:CoursIA"
 * canonicalizeFullId("ai-01");              // "myia-ai-01"
 * canonicalizeFullId("NanoClaw");           // "NanoClaw" (unchanged)
 * canonicalizeFullId("all:roo-extensions"); // "all:roo-extensions"
 * ```
 */
export function canonicalizeFullId(fullId: string): string {
  if (!fullId) return fullId;
  const colonIndex = fullId.indexOf(':');
  if (colonIndex === -1) {
    return canonicalMachineId(fullId);
  }
  const machine = fullId.substring(0, colonIndex);
  const rest = fullId.substring(colonIndex);
  return canonicalMachineId(machine) + rest;
}

/**
 * Parse un identifiant composite "machineId:workspaceId" ou simple "machineId"
 *
 * Applies machine-id canonicalization (#3292) so legacy short forms ("po-2024")
 * parse to the same machineId as their canonical counterparts.
 *
 * @param id L'identifiant à parser
 * @returns Objet avec machineId (canonical) et workspaceId optionnel
 *
 * @example
 * ```typescript
 * parseMachineWorkspace("myia-ai-01:roo-extensions");
 * // { machineId: "myia-ai-01", workspaceId: "roo-extensions" }
 * parseMachineWorkspace("po-2024:roo-extensions");
 * // { machineId: "myia-po-2024", workspaceId: "roo-extensions" } (#3292)
 * parseMachineWorkspace("ai-01");
 * // { machineId: "myia-ai-01", workspaceId: undefined } (#3292)
 * ```
 */
export function parseMachineWorkspace(id: string): { machineId: string; workspaceId?: string } {
  const colonIndex = id.indexOf(':');
  if (colonIndex === -1) {
    return { machineId: canonicalMachineId(id) };
  }
  return {
    machineId: canonicalMachineId(id.substring(0, colonIndex)),
    workspaceId: id.substring(colonIndex + 1)
  };
}

/**
 * Normalise un identifiant de workspace pour comparaison.
 *
 * Gère les cas où l'expéditeur utilise un chemin complet (ex: "D:\vllm")
 * alors que le récepteur utilise un basename (ex: "vllm").
 * Comparaison case-insensitive pour compatibilité Windows.
 *
 * @param workspaceId Identifiant brut du workspace
 * @returns Basename normalisé en lowercase
 */
export function normalizeWorkspaceId(workspaceId: string): string {
  // Replace backslashes with forward slashes for cross-platform compatibility
  // (path.basename on Linux doesn't handle Windows backslashes)
  return path.basename(workspaceId.replace(/\\/g, '/')).toLowerCase();
}

/**
 * Orthographe CANONIQUE d'un workspace pour IDENTITÉ, pas pour comparaison.
 *
 * Même repli de chemin que `normalizeWorkspaceId` (backslashes → basename) mais
 * SANS lowercaser : la sémantique de destination du dépôt préserve la casse —
 * `buildDashboardKey` (tools/roosync/dashboard.ts) écrit `workspace-CoursIA`,
 * pas `workspace-coursia`, et les clés existantes en dépendent. L'identité
 * installée après la décision de confiance (`resolveCallerIdentity`, puis le
 * contexte ALS du transport HTTP) doit être cette orthographe-là, sinon une
 * assertion en minuscules fourche l'état vers une clé fantôme (revue ms#1578,
 * défaut 3 : `myia-web2:CoursIA` asserté `coursia` → `workspace-coursia`).
 *
 * @param workspaceId Identifiant brut (assertion ou entrée de confiance)
 * @returns Basename, casse préservée
 */
export function canonicalWorkspaceLabel(workspaceId: string): string {
  return path.basename(workspaceId.trim().replace(/\\/g, '/'));
}

/**
 * Vérifie si un message correspond au destinataire local
 *
 * Règles de matching :
 * - "all" / "All" → match tous
 * - "machineId" (sans workspace) → match toutes les instances sur cette machine
 * - "machineId:workspaceId" → match UNIQUEMENT ce workspace spécifique
 *   (comparaison normalisée : basename, case-insensitive)
 *
 * @param messageTo Destinataire du message
 * @param localMachineId ID machine locale
 * @param localWorkspaceId ID workspace local (auto-détecté)
 * @returns true si le message correspond au destinataire local
 */
export function matchesRecipient(
  messageTo: string,
  localMachineId: string,
  localWorkspaceId: string | undefined
): boolean {
  // Broadcast
  if (messageTo === 'all' || messageTo === 'All') {
    return true;
  }

  const parsed = parseMachineWorkspace(messageTo);

  // Machine must match (after canonicalization on both sides — #3292 handles
  // legacy short forms like "po-2024" stored before the prefix was enforced).
  const localCanonical = canonicalMachineId(localMachineId);
  if (parsed.machineId !== localCanonical) {
    return false;
  }

  // If message targets a specific workspace, only that workspace should see it
  // Normalize both sides: basename + lowercase (handles "D:\vllm" vs "vllm")
  if (parsed.workspaceId) {
    if (!localWorkspaceId) return false;
    return normalizeWorkspaceId(localWorkspaceId) === normalizeWorkspaceId(parsed.workspaceId);
  }

  // Message targets the whole machine (no workspace specified) → all workspaces see it
  return true;
}

/**
 * True when the caller's MACHINE is the message's machine, whatever the
 * workspace half says — i.e. this machine carries a copy of the message.
 *
 * Sibling of `matchesRecipient`, for the one caller that must not use it:
 * **archiving**. A message addressed to `X:<half>` whose workspace half
 * resolves to nothing (a dashboard key, a Claude project key like
 * `c--dev-roo-extensions`, a workspace since renamed) is carried by X's inbox
 * and readable by nobody: `matchesRecipient` rejects every workspace of X, so
 * `getMessage` throws ACCESS_DENIED and **no caller can ever archive it** — the
 * message is immortal in the store. Measured on ai-01 (#4131 B8):
 * `hermes-dm-condense-lock-20260927T1358Z` targets
 * `myia-ai-01:workspace-cluster-coordination`, a dashboard key and not a
 * workspace, and no caller could archive it.
 *
 * Reading stays workspace-scoped: archiving is housekeeping — it moves a
 * message, it does not return its content to a new reader — and every
 * workspace of one machine is one host, one user, one RSM process tree.
 */
export function matchesMachineTarget(messageTo: string, localMachineId: string): boolean {
  // A broadcast is copied into every machine's mailbox, so every machine may
  // archive its own copy (matchesRecipient already allows the read).
  if (messageTo === 'all' || messageTo === 'All') return true;
  return parseMachineWorkspace(messageTo).machineId === canonicalMachineId(localMachineId);
}

/**
 * True when `messageTo` names a machine WITHOUT a workspace (e.g. "myia-ai-01"),
 * excluding the "all"/"All" broadcast.
 *
 * Such a message is visible to EVERY workspace on that machine (see
 * `matchesRecipient` above). Its read state must therefore be tracked per
 * reader, exactly as broadcasts already are per machine - a global
 * `status: 'read'` would hide it from workspaces that never saw it.
 */
export function isMachineWideTarget(messageTo: string): boolean {
  if (messageTo === 'all' || messageTo === 'All') return false;
  return !parseMachineWorkspace(messageTo).workspaceId;
}

/**
 * Read state FOR ONE READER, or `null` when the message uses the global `status`.
 *
 * Two classes track their readers individually instead of flipping a global
 * status, because every one of their recipients receives the same file:
 *   - broadcasts ("all"/"All")    - per MACHINE,   via `read_by` (#629);
 *   - machine-wide ("myia-ai-01") - per WORKSPACE, via `read_by_workspace`.
 *
 * This is the SINGLE place that decides it. Any consumer computing
 * `status === 'read'` on its own diverges from what readInbox, getFilteredCount
 * and roosync_manage report - the exact divergence this function prevents.
 * It lives here, beside `matchesRecipient` and `isMachineWideTarget`, because
 * it is a pure predicate over a message and a reader identity: the tool layer
 * must be able to ask the question without depending on the manager class.
 *
 * Typed structurally on purpose - importing `Message` from the service would
 * make this module depend on its own consumer.
 */
export function perReaderStatus(
  message: { to: string; status?: string; read_by?: string[]; read_by_workspace?: string[] },
  machineId: string,
  workspaceId?: string
): 'read' | 'unread' | null {
    if (message.to === 'all' || message.to === 'All') {
      if (!message.read_by) return null;
      const readerMachineId = parseMachineWorkspace(machineId).machineId;
      return message.read_by.includes(readerMachineId) ? 'read' : 'unread';
    }
    if (isMachineWideTarget(message.to)) {
      // No workspace on the reader side -> cannot discriminate; fall back to the
      // global status rather than report every such message as unread forever.
      if (!workspaceId) return null;
      const full = canonicalizeFullId(parseMachineWorkspace(machineId).machineId + ':' + workspaceId);
      const readers = message.read_by_workspace ?? [];
      if (readers.includes(full)) return 'read';
      // A message flipped GLOBALLY with NO per-workspace record at all was
      // consumed under the old semantics, before this tracking existed. Honour
      // that flag, or every machine-wide message ever read on the fleet
      // resurfaces as unread the day this ships. But once ANY workspace is
      // tracked, the per-workspace record owns the verdict: the global status
      // is also flipped by workspace-less readers and by the PG-primary write
      // path, so falling back to it here hides the message from every other
      // workspace of the machine (#3960).
      if (readers.length === 0 && message.status === 'read') return null;
      return 'unread';
    }
    return null;
}

/**
 * Formatte la date en format français lisible
 *
 * @param isoDate Date au format ISO-8601
 * @returns Date formatée en français
 *
 * @example
 * ```typescript
 * formatDate('2026-01-29T15:30:00Z');
 * // Returns: "29/01/2026 15:30"
 * ```
 */
export function formatDate(isoDate: string): string {
  const date = new Date(isoDate);
  return date.toLocaleString('fr-FR', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}

/**
 * Obtient l'icône correspondant à la priorité d'un message
 *
 * @param priority Priorité du message
 * @returns Emoji représentant la priorité
 *
 * @example
 * ```typescript
 * getPriorityIcon('URGENT'); // Returns: "🔥"
 * getPriorityIcon('HIGH');   // Returns: "⚠️"
 * getPriorityIcon('MEDIUM'); // Returns: "📝"
 * getPriorityIcon('LOW');    // Returns: "📋"
 * ```
 */
export function getPriorityIcon(priority: string): string {
  switch (priority) {
    case 'URGENT': return '🔥';
    case 'HIGH': return '⚠️';
    case 'MEDIUM': return '📝';
    case 'LOW': return '📋';
    default: return '📝';
  }
}

/**
 * Obtient l'icône correspondant au statut d'un message
 *
 * @param status Statut du message
 * @returns Emoji représentant le statut
 *
 * @example
 * ```typescript
 * getStatusIcon('unread');   // Returns: "🆕"
 * getStatusIcon('read');     // Returns: "✅"
 * getStatusIcon('archived'); // Returns: "📦"
 * ```
 */
export function getStatusIcon(status: string): string {
  switch (status) {
    case 'unread': return '🆕';
    case 'read': return '✅';
    case 'archived': return '📦';
    default: return '📧';
  }
}

/**
 * Formatte la date en format français complet avec jour de la semaine
 *
 * @param isoDate Date au format ISO-8601
 * @returns Date formatée en français avec jour de la semaine
 *
 * @example
 * ```typescript
 * formatDateFull('2026-01-29T15:30:00Z');
 * // Returns: "jeudi 29 janvier 2026 à 15:30:00"
 * ```
 */
export function formatDateFull(isoDate: string): string {
  const date = new Date(isoDate);
  return date.toLocaleString('fr-FR', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
}
