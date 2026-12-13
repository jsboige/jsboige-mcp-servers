/**
 * #5343 — sonde disque de la dernière écriture des sessions Claude Code.
 *
 * Le classement de `conversation_browser current` est couvert par
 * `src/tools/task/__tests__/get-current-task.liveness.test.ts` ; ici ce sont les
 * propriétés de la sonde elle-même : quels dossiers elle sonde, et ce qu'elle rend.
 *
 * Fixture réelle : un faux HOME (`os.homedir` simulé), de vrais fichiers JSONL, des
 * dates d'écriture posées une par une (`fs.utimesSync`).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { probeClaudeSessionWrites } from '../claude-session-liveness.js';
import { ClaudeStorageDetector } from '../claude-storage-detector.js';

const { mockHomedir } = vi.hoisted(() => ({
    mockHomedir: vi.fn((): string => '/nonexistent-home'),
}));

vi.mock('os', async () => {
    const actual = await vi.importActual<typeof import('os')>('os');
    return {
        ...actual,
        default: { ...actual, homedir: mockHomedir },
        homedir: mockHomedir,
    };
});

const MINUTE = 60_000;
const T0 = Date.UTC(2026, 11, 10, 9, 0, 0);
const T = { first: T0, second: T0 + 60 * MINUTE, third: T0 + 120 * MINUTE } as const;

const PROJECT = 'd--workspace-live';
/** Dossier réel du dépôt : le nom du projet contient lui-même `--` (#2191). */
const NESTED = `${PROJECT}--nested`;

let home: string;
let projectsDir: string;
let liveDir: string;
let savedAppData: string | undefined;

function setMtime(file: string, mtimeMs: number): void {
    const seconds = mtimeMs / 1000;
    fs.utimesSync(file, seconds, seconds);
}

function writeSession(dir: string, session: string, mtimeMs: number): string {
    const file = path.join(dir, `${session}.jsonl`);
    fs.writeFileSync(file, `${JSON.stringify({ type: 'user', timestamp: new Date(mtimeMs).toISOString() })}\n`, 'utf8');
    setMtime(file, mtimeMs);
    return file;
}

function writeSubagent(dir: string, session: string, agent: string, mtimeMs: number): string {
    const subagentsDir = path.join(dir, session, 'subagents');
    fs.mkdirSync(subagentsDir, { recursive: true });
    const file = path.join(subagentsDir, `${agent}.jsonl`);
    fs.writeFileSync(file, '{}\n', 'utf8');
    setMtime(file, mtimeMs);
    return file;
}

describe('probeClaudeSessionWrites — dernière écriture des sessions Claude (#5343)', () => {
    beforeEach(() => {
        home = fs.mkdtempSync(path.join(os.tmpdir(), 'rsm-liveness-'));
        mockHomedir.mockReturnValue(home);
        // Le détecteur lit aussi %APPDATA%/Code/User/globalStorage/.claude/projects :
        // retiré pour que la fixture soit la seule source.
        savedAppData = process.env.APPDATA;
        delete process.env.APPDATA;
        projectsDir = path.join(home, '.claude', 'projects');
        liveDir = path.join(projectsDir, PROJECT);
        fs.mkdirSync(liveDir, { recursive: true });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        if (savedAppData !== undefined) process.env.APPDATA = savedAppData;
        fs.rmSync(home, { recursive: true, force: true });
    });

    it('sans tâche Claude dans les ancres : rien n’est sondé', async () => {
        writeSession(liveDir, 'session-a', T.first);
        const detect = vi.spyOn(ClaudeStorageDetector, 'detectStorageLocations');

        expect(await probeClaudeSessionWrites(['roo-task-1', 'roo-task-2'])).toEqual([]);
        expect(detect).not.toHaveBeenCalled();
    });

    it('rend une entrée par session, à la date la plus récente entre son transcript et ses sous-agents', async () => {
        writeSession(liveDir, 'session-a', T.first);
        writeSubagent(liveDir, 'session-a', 'agent-a', T.third);
        writeSession(liveDir, 'session-b', T.second);

        const writes = await probeClaudeSessionWrites([`claude-${PROJECT}--session-a`]);

        expect([...writes].sort((a, b) => b.lastWriteMs - a.lastWriteMs)).toEqual([
            { taskId: `claude-${PROJECT}--session-a`, projectPath: liveDir, lastWriteMs: T.third },
            { taskId: `claude-${PROJECT}--session-b`, projectPath: liveDir, lastWriteMs: T.second },
        ]);
    });

    it('un dossier dont le nom prolonge celui de l’ancre n’est pas sondé', async () => {
        const nestedDir = path.join(projectsDir, NESTED);
        fs.mkdirSync(nestedDir, { recursive: true });
        writeSession(liveDir, 'session-a', T.first);
        writeSession(nestedDir, 'session-nested', T.third);

        const writes = await probeClaudeSessionWrites([`claude-${PROJECT}--session-a`]);

        expect(writes.map(write => write.taskId)).toEqual([`claude-${PROJECT}--session-a`]);
    });

    it('une ancre d’un dossier imbriqué ne sonde pas le dossier parent', async () => {
        const nestedDir = path.join(projectsDir, NESTED);
        fs.mkdirSync(nestedDir, { recursive: true });
        writeSession(liveDir, 'session-a', T.first);
        writeSession(nestedDir, 'session-nested', T.third);

        // L'ancre appartient au dossier imbriqué : le dossier parent ne doit pas être sondé.
        const writes = await probeClaudeSessionWrites([`claude-${NESTED}--session-nested`]);

        expect(writes.map(write => write.taskId)).toEqual([`claude-${NESTED}--session-nested`]);
    });

    it('la frontière `--` fait foi : un dossier dont le nom prolonge un préfixe de l’ancre ne la capture pas', async () => {
        // Dossier `…--ses`, session `ses-am` : sans la frontière, `…--ses` serait le plus long
        // préfixe de l'ancre `…--ses-am` et capturerait une session qui n'est pas la sienne.
        fs.mkdirSync(path.join(projectsDir, `${PROJECT}--ses`), { recursive: true });
        writeSession(liveDir, 'ses-am', T.first);

        const writes = await probeClaudeSessionWrites([`claude-${PROJECT}--ses-am`]);

        expect(writes.map(write => write.taskId)).toEqual([`claude-${PROJECT}--ses-am`]);
    });

    it('les sessions d’un dossier ancré par une seule d’entre elles sont toutes rendues', async () => {
        writeSession(liveDir, 'session-a', T.first);
        writeSession(liveDir, 'session-b', T.second);

        const writes = await probeClaudeSessionWrites([`claude-${PROJECT}--session-a`]);

        expect(writes.map(write => write.taskId).sort()).toEqual([
            `claude-${PROJECT}--session-a`,
            `claude-${PROJECT}--session-b`,
        ]);
    });

    it('un emplacement `subagents` illisible : la date du transcript principal fait foi, sans exception', async () => {
        writeSession(liveDir, 'session-a', T.second);
        // Un fichier là où un dossier est attendu : `readdir` échoue (ENOTDIR).
        const sessionDir = path.join(liveDir, 'session-a');
        fs.mkdirSync(sessionDir, { recursive: true });
        fs.writeFileSync(path.join(sessionDir, 'subagents'), 'pas un dossier\n', 'utf8');

        const writes = await probeClaudeSessionWrites([`claude-${PROJECT}--session-a`]);

        expect(writes).toEqual([
            { taskId: `claude-${PROJECT}--session-a`, projectPath: liveDir, lastWriteMs: T.second },
        ]);
    });
});
