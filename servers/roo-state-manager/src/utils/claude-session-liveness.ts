/**
 * Dernière écriture des sessions Claude Code, lue sur le disque (roo-extensions #5343).
 *
 * `conversation_browser current` classait les sessions d'un workspace sur
 * `metadata.lastActivity`, une valeur du cache mémoire de l'hôte. Or ce cache n'est
 * rafraîchi que par le processus « leader » du Worker A — un seul par siège
 * (`services/worker-a-lock.ts`). Dans tout autre hôte il est figé depuis son
 * démarrage : une session née après n'y entre jamais, et l'activité d'une session
 * connue n'y est plus visible. Mesuré sur po-2027 le 13/12 à 02:05Z : `current` a
 * rendu une session dont la dernière écriture datait de 45 h.
 *
 * La sonde lit ce qui fait qu'une session est vivante : la date d'écriture de son
 * transcript (`<projet>/<session>.jsonl`) ET de ceux de ses sous-agents
 * (`<projet>/<session>/subagents/*.jsonl`) — une session qui attend un agent en
 * arrière-plan n'écrit plus son transcript principal. Un `stat` par fichier, aucun
 * contenu lu.
 *
 * Elle ne sonde que les dossiers projet que le cache connaît déjà pour les tâches
 * reçues (ancres) : une session d'un dossier sans ancre n'est donc pas vue.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { ClaudeStorageDetector } from './claude-storage-detector.js';

/** Préfixe des identifiants de tâche par session Claude Code (#937). */
const CLAUDE_TASK_PREFIX = 'claude-';

const JSONL_SUFFIX = '.jsonl';

export interface ClaudeSessionWrite {
    /** `claude-{projet}--{session}` : l'identifiant sous lequel le cache connaît la session. */
    taskId: string;
    /** Dossier du projet Claude (`~/.claude/projects/<projet>`), attendu par `analyzeConversation`. */
    projectPath: string;
    /** Date de la dernière écriture en millisecondes : transcript principal et sous-agents confondus. */
    lastWriteMs: number;
}

/**
 * Date de dernière écriture, sur le disque, des sessions des dossiers projet anchorés
 * par `anchorTaskIds`.
 *
 * @param anchorTaskIds identifiants de tâches `claude-*` ; le dossier projet de chacune est sondé
 * @returns une entrée par transcript de session lisible ; vide sans ancre Claude
 * @throws si la détection des emplacements de stockage échoue — un fichier ou un dossier
 *   illisible est sauté, jamais remonté
 */
export async function probeClaudeSessionWrites(anchorTaskIds: Iterable<string>): Promise<ClaudeSessionWrite[]> {
    // Ancrage par le nom du projet (#2191) : le nom peut lui-même contenir `--`
    // (`c--dev-x--worktree`), découper l'identifiant sur un séparateur serait ambigu.
    const anchors: string[] = [];
    for (const taskId of anchorTaskIds) {
        if (taskId.startsWith(CLAUDE_TASK_PREFIX)) {
            anchors.push(taskId.substring(CLAUDE_TASK_PREFIX.length));
        }
    }
    if (anchors.length === 0) return [];

    const locations = await ClaudeStorageDetector.detectStorageLocations();
    // Un même nom de projet peut exister sous deux racines (home, %APPDATA%) : on garde les deux.
    const projectPathsByName = new Map<string, string[]>();
    for (const location of locations) {
        const name = path.basename(location.projectPath);
        const known = projectPathsByName.get(name);
        if (known) {
            known.push(location.projectPath);
        } else {
            projectPathsByName.set(name, [location.projectPath]);
        }
    }

    // Le dossier qui porte l'ancre est celui dont le nom est le plus long préfixe à
    // frontière `--` : un nom de projet peut lui-même contenir `--` (`c--dev-x--worktree`),
    // et le plus long gagne — sinon l'ancre d'un dossier imbriqué sonderait aussi son parent.
    const anchoredPaths = new Set<string>();
    for (const suffix of anchors) {
        let owner: string | undefined;
        for (const name of projectPathsByName.keys()) {
            if (suffix !== name && !suffix.startsWith(`${name}--`)) continue;
            if (owner === undefined || name.length > owner.length) owner = name;
        }
        if (owner === undefined) continue;
        for (const projectPath of projectPathsByName.get(owner)!) {
            anchoredPaths.add(projectPath);
        }
    }

    const writes: ClaudeSessionWrite[] = [];
    for (const projectPath of anchoredPaths) {
        writes.push(...(await probeProject(projectPath, path.basename(projectPath))));
    }
    return writes;
}

async function probeProject(projectPath: string, projectName: string): Promise<ClaudeSessionWrite[]> {
    const entries = await fs.readdir(projectPath, { withFileTypes: true }).catch(() => []);

    const sessionDirs = new Set(entries.filter(entry => entry.isDirectory()).map(entry => entry.name));
    const sessionFiles = entries.filter(entry => entry.isFile() && entry.name.endsWith(JSONL_SUFFIX));

    const probed = await Promise.all(sessionFiles.map(async (entry): Promise<ClaudeSessionWrite | undefined> => {
        const filePath = path.join(projectPath, entry.name);
        try {
            const stat = await fs.stat(filePath);
            const sessionUuid = entry.name.substring(0, entry.name.length - JSONL_SUFFIX.length);
            const subagentWriteMs = await newestSubagentWrite(projectPath, sessionUuid, sessionDirs);
            return {
                taskId: `${CLAUDE_TASK_PREFIX}${projectName}--${sessionUuid}`,
                projectPath,
                lastWriteMs: Math.max(stat.mtimeMs, subagentWriteMs),
            };
        } catch {
            // Fichier parti ou illisible entre `readdir` et `stat` : la session n'est pas sondée.
            return undefined;
        }
    }));

    return probed.filter((write): write is ClaudeSessionWrite => write !== undefined);
}

async function newestSubagentWrite(projectPath: string, sessionUuid: string, sessionDirs: Set<string>): Promise<number> {
    if (!sessionDirs.has(sessionUuid)) return 0;

    const subagentsPath = path.join(projectPath, sessionUuid, 'subagents');
    let agents: string[];
    try {
        agents = await fs.readdir(subagentsPath);
    } catch {
        return 0;
    }

    let newest = 0;
    for (const agent of agents) {
        if (!agent.endsWith(JSONL_SUFFIX)) continue;
        try {
            newest = Math.max(newest, (await fs.stat(path.join(subagentsPath, agent))).mtimeMs);
        } catch {
            // Transcript de sous-agent parti ou illisible : les autres font foi.
        }
    }
    return newest;
}
