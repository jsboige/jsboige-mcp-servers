/**
 * #5343 (volet C de #5338) — `conversation_browser(action: "current")` rendait une session
 * morte alors qu'une autre était vive.
 *
 * Mesuré sur po-2027 le 13/12 à 02:05Z : `current` a rendu `…--69ff2850…`, dont la dernière
 * écriture datait du 11/12 04:46Z, alors que la session appelante (`…--c9913fee…`) venait
 * d'être écrite. Cause lue dans le code : `current` classe les sessions du cache mémoire sur
 * `metadata.lastActivity`, et ce cache n'est rafraîchi que par le processus « leader » du
 * Worker A — un seul par siège (`services/worker-a-lock.ts`). Tout autre hôte RSM garde le
 * sien figé depuis son démarrage, et une session née après ce démarrage n'y entre jamais.
 *
 * Contrat fixé ici, sur le disque et non sur le cache : `current` rend la session du
 * workspace dont l'écriture est la plus récente — transcript principal OU transcripts de
 * ses sous-agents (`<session>/subagents/*.jsonl`).
 *
 * Fixture réelle : un faux HOME (`os.homedir` simulé), de vrais fichiers JSONL, des dates
 * d'écriture posées une par une (`fs.utimesSync`). Le détecteur et `fs` ne sont pas simulés.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getCurrentTaskTool } from '../get-current-task.tool.js';
import { ClaudeStorageDetector } from '../../../utils/claude-storage-detector.js';
import type { StoredConversation } from '../../../services/unified-store/types.js';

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

// #834 : `current` ne force pas le scan des tâches Roo — le scanner n'a rien à scanner ici.
vi.mock('../disk-scanner.js', () => ({
    scanDiskForNewTasks: vi.fn(),
}));

const MINUTE = 60_000;
const T0 = Date.UTC(2026, 11, 10, 9, 0, 0);

/** Dates d'écriture, de la plus ancienne à la plus récente. */
const T = {
    /** Transcript principal de la session vive — ancien. */
    liveMainOld: T0,
    /** Session morte : écrite après le transcript principal de la session vive. */
    dead: T0 + 60 * MINUTE,
    /** Un sous-agent de la session vive écrit ici. */
    liveSub: T0 + 120 * MINUTE,
    /** La session vive écrit ici. */
    live: T0 + 180 * MINUTE,
} as const;

const LIVE_WS = 'd:/workspace-live';
const PROJECT = 'd--workspace-live';
const OTHER_WS = 'c:/workspace-other';
const OTHER_PROJECT = 'c--workspace-other';
const DEAD = 'dead-session';
const LIVE = 'live-session';

const liveId = `claude-${PROJECT}--${LIVE}`;
const deadId = `claude-${PROJECT}--${DEAD}`;
const otherId = `claude-${OTHER_PROJECT}--other-session`;

interface CurrentResult {
    task_id: string;
    title?: string;
    workspace_path?: string;
    updated_at: string;
    message_count: number;
}

let home: string;
let liveDir: string;
let otherDir: string;
let savedAppData: string | undefined;

function line(type: 'user' | 'assistant', timestamp: string, cwd: string): string {
    const content = type === 'user' ? 'bonjour' : [{ type: 'text', text: 'réponse' }];
    return JSON.stringify({ type, timestamp, cwd, message: { role: type, content } });
}

function setMtime(file: string, mtimeMs: number): void {
    const seconds = mtimeMs / 1000;
    fs.utimesSync(file, seconds, seconds);
}

/** Écrit un transcript de session (2 messages) et pose sa date d'écriture. */
function writeSession(dir: string, session: string, mtimeMs: number, cwd = LIVE_WS): string {
    const file = path.join(dir, `${session}.jsonl`);
    const lines = [
        line('user', new Date(mtimeMs - 5_000).toISOString(), cwd),
        line('assistant', new Date(mtimeMs - 4_000).toISOString(), cwd),
    ];
    fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
    setMtime(file, mtimeMs);
    return file;
}

/** Écrit le transcript d'un sous-agent rattaché à une session et pose sa date d'écriture. */
function writeSubagent(dir: string, session: string, agent: string, mtimeMs: number): string {
    const subagentsDir = path.join(dir, session, 'subagents');
    fs.mkdirSync(subagentsDir, { recursive: true });
    const file = path.join(subagentsDir, `${agent}.jsonl`);
    fs.writeFileSync(file, `${line('assistant', new Date(mtimeMs - 1_000).toISOString(), LIVE_WS)}\n`, 'utf8');
    setMtime(file, mtimeMs);
    return file;
}

/** En-tête tel que le Worker A l'a mis en cache à la date `lastActivityMs`. */
function cached(taskId: string, lastActivityMs: number, workspace = LIVE_WS): StoredConversation {
    const iso = new Date(lastActivityMs).toISOString();
    return {
        taskId,
        parentTaskId: undefined,
        sequence: [],
        metadata: {
            title: taskId,
            createdAt: iso,
            lastActivity: iso,
            messageCount: 2,
            actionCount: 0,
            totalSize: 200,
            workspace,
            machineId: 'test-seat',
            dataSource: 'claude',
        },
    } as StoredConversation;
}

async function current(
    cache: Map<string, StoredConversation>,
    workspace = LIVE_WS,
): Promise<CurrentResult> {
    const result = await getCurrentTaskTool.handler({ workspace }, cache, undefined, undefined);
    expect(result.isError).toBeUndefined();
    return JSON.parse((result.content[0] as { text: string }).text) as CurrentResult;
}

describe('get-current-task — la session vive se lit sur le disque (#5343)', () => {
    beforeEach(() => {
        home = fs.mkdtempSync(path.join(os.tmpdir(), 'rsm-current-'));
        mockHomedir.mockReturnValue(home);
        // Le détecteur lit aussi %APPDATA%/Code/User/globalStorage/.claude/projects :
        // retiré pour que la fixture soit la seule source.
        savedAppData = process.env.APPDATA;
        delete process.env.APPDATA;
        liveDir = path.join(home, '.claude', 'projects', PROJECT);
        otherDir = path.join(home, '.claude', 'projects', OTHER_PROJECT);
        fs.mkdirSync(liveDir, { recursive: true });
        fs.mkdirSync(otherDir, { recursive: true });
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        vi.restoreAllMocks();
        if (savedAppData !== undefined) process.env.APPDATA = savedAppData;
        fs.rmSync(home, { recursive: true, force: true });
    });

    it('rend la session écrite en dernier, même absente du cache (défaut mesuré sur po-2027)', async () => {
        writeSession(liveDir, DEAD, T.dead);
        writeSession(liveDir, LIVE, T.live);
        // Cache d'un hôte non leader : figé au moment où la session morte était la dernière.
        const cache = new Map<string, StoredConversation>([[deadId, cached(deadId, T.dead)]]);

        const data = await current(cache);

        expect(data.task_id).toBe(liveId);
        expect(data.updated_at).toBe(new Date(T.live).toISOString());
        expect(data.workspace_path).toBe(LIVE_WS);
        // En-tête issu d'une vraie lecture du transcript, pas d'un remplissage.
        expect(data.title).toBe('bonjour');
        expect(data.message_count).toBe(2);
    });

    it('classe sur la dernière écriture du disque quand le cache est figé (hôte non leader)', async () => {
        writeSession(liveDir, DEAD, T.dead);
        writeSession(liveDir, LIVE, T.live);
        // Cache figé : l'entrée de la session vive est plus ancienne que celle de la morte.
        const cache = new Map<string, StoredConversation>([
            [deadId, cached(deadId, T.dead)],
            [liveId, cached(liveId, T.liveMainOld)],
        ]);

        const data = await current(cache);

        expect(data.task_id).toBe(liveId);
        expect(data.updated_at).toBe(new Date(T.live).toISOString());
    });

    it('compte les sous-agents : un agent qui écrit rend sa session plus récente qu’un transcript principal plus neuf', async () => {
        writeSession(liveDir, LIVE, T.liveMainOld);
        writeSubagent(liveDir, LIVE, 'agent-a', T.liveSub);
        writeSession(liveDir, DEAD, T.dead); // plus récent que le transcript principal de LIVE
        const cache = new Map<string, StoredConversation>([
            [deadId, cached(deadId, T.dead)],
            [liveId, cached(liveId, T.liveMainOld)],
        ]);

        const data = await current(cache);

        expect(data.task_id).toBe(liveId);
        expect(data.updated_at).toBe(new Date(T.liveSub).toISOString());
    });

    it('un sous-agent plus ancien que le transcript principal ne recule pas la session', async () => {
        writeSession(liveDir, LIVE, T.live);
        writeSubagent(liveDir, LIVE, 'agent-a', T.liveMainOld);
        writeSession(liveDir, DEAD, T.dead);
        const cache = new Map<string, StoredConversation>([[deadId, cached(deadId, T.dead)]]);

        const data = await current(cache);

        expect(data.task_id).toBe(liveId);
        expect(data.updated_at).toBe(new Date(T.live).toISOString());
    });

    it('ne rend pas une session plus récente d’un autre workspace', async () => {
        writeSession(liveDir, DEAD, T.dead);
        writeSession(liveDir, LIVE, T.live);
        writeSession(otherDir, 'other-session', T.live + 10 * MINUTE, OTHER_WS);
        const cache = new Map<string, StoredConversation>([
            [deadId, cached(deadId, T.dead)],
            [liveId, cached(liveId, T.liveMainOld)],
            [otherId, cached(otherId, T.live + 10 * MINUTE, OTHER_WS)],
        ]);

        expect((await current(cache)).task_id).toBe(liveId);
    });

    it('une session inconnue du cache mais rattachée à un autre workspace n’est pas rendue', async () => {
        writeSession(liveDir, DEAD, T.dead);
        // Même dossier projet, mais son transcript rattache la session à un autre workspace.
        writeSession(liveDir, LIVE, T.live, OTHER_WS);
        const cache = new Map<string, StoredConversation>([[deadId, cached(deadId, T.dead)]]);

        expect((await current(cache)).task_id).toBe(deadId);
    });

    it('insère la session rendue au cache : l’appel suivant ne relit pas son transcript', async () => {
        writeSession(liveDir, DEAD, T.dead);
        writeSession(liveDir, LIVE, T.live);
        const cache = new Map<string, StoredConversation>([[deadId, cached(deadId, T.dead)]]);

        expect((await current(cache)).task_id).toBe(liveId);
        // L'en-tête mis en cache est celui du transcript (dernière entrée : T.live − 4 s) :
        // `lastActivity` du cache reste la valeur que lit le Worker A, la date du disque
        // n'est portée que par le résultat.
        expect(cache.get(liveId)?.metadata.lastActivity).toBe(new Date(T.live - 4_000).toISOString());

        const analyze = vi.spyOn(ClaudeStorageDetector, 'analyzeConversation');
        try {
            const data = await current(cache);
            expect(data.task_id).toBe(liveId);
            expect(data.updated_at).toBe(new Date(T.live).toISOString());
            expect(analyze).not.toHaveBeenCalled();
        } finally {
            analyze.mockRestore();
        }
    });

    it('échec de la lecture disque : réponse du cache, jamais d’exception', async () => {
        writeSession(liveDir, DEAD, T.dead);
        writeSession(liveDir, LIVE, T.live);
        const cache = new Map<string, StoredConversation>([[deadId, cached(deadId, T.dead)]]);
        const detect = vi.spyOn(ClaudeStorageDetector, 'detectStorageLocations').mockRejectedValue(
            new Error('EIO: sonde disque indisponible'),
        );

        try {
            expect((await current(cache)).task_id).toBe(deadId);
        } finally {
            detect.mockRestore();
        }
    });

    it('lecture disque trop lente : la réponse du cache avant la limite de 30 s, jamais d’exception', async () => {
        writeSession(liveDir, DEAD, T.dead);
        writeSession(liveDir, LIVE, T.live);
        const cache = new Map<string, StoredConversation>([[deadId, cached(deadId, T.dead)]]);
        // La détection des emplacements ne répond jamais : le disque est bloqué.
        const detect = vi.spyOn(ClaudeStorageDetector, 'detectStorageLocations').mockReturnValue(new Promise(() => {}));

        vi.useFakeTimers();
        try {
            const pending = current(cache);
            // Bien en deçà de la limite de 30 s de `conversation_browser`.
            await vi.advanceTimersByTimeAsync(6_000);
            expect((await pending).task_id).toBe(deadId);
        } finally {
            vi.useRealTimers();
            detect.mockRestore();
        }
    });

    it('date d’activité illisible dans le cache : la réponse du cache telle quelle, jamais d’exception', async () => {
        // Aucun fichier sur le disque ; l'entrée la plus récente du cache porte une date illisible.
        const entry = cached(deadId, T.dead);
        entry.metadata.lastActivity = 'not-a-date';
        const cache = new Map<string, StoredConversation>([[deadId, entry]]);

        const data = await current(cache);

        expect(data.task_id).toBe(deadId);
        expect(data.updated_at).toBe('not-a-date');
    });

    it('date d’activité illisible dans le cache : une écriture disque plus récente gagne quand même', async () => {
        writeSession(liveDir, DEAD, T.dead);
        writeSession(liveDir, LIVE, T.live);
        const dead = cached(deadId, T.dead);
        dead.metadata.lastActivity = 'not-a-date';
        const cache = new Map<string, StoredConversation>([[deadId, dead]]);

        const data = await current(cache);

        expect(data.task_id).toBe(liveId);
        expect(data.updated_at).toBe(new Date(T.live).toISOString());
    });

    it('entrée du cache sans identifiant : ignorée, jamais d’exception', async () => {
        const nameless = cached(deadId, T.liveMainOld) as Partial<StoredConversation>;
        delete nameless.taskId;
        const cache = new Map<string, StoredConversation>([
            ['nameless', nameless as StoredConversation],
            [deadId, cached(deadId, T.dead)],
        ]);

        const data = await current(cache);

        expect(data.task_id).toBe(deadId);
        expect(data.updated_at).toBe(new Date(T.dead).toISOString());
    });

    it('fichier disparu : la session du cache est rendue telle quelle', async () => {
        // Aucun fichier sur le disque : le cache reste la seule source.
        const cache = new Map<string, StoredConversation>([[deadId, cached(deadId, T.dead)]]);

        const data = await current(cache);

        expect(data.task_id).toBe(deadId);
        expect(data.updated_at).toBe(new Date(T.dead).toISOString());
    });

    it('tâches Roo et sessions Claude : une écriture disque plus récente que la tâche Roo du cache gagne', async () => {
        writeSession(liveDir, LIVE, T.live);
        const cache = new Map<string, StoredConversation>([
            ['roo-task', cached('roo-task', T.dead)],
            [liveId, cached(liveId, T.liveMainOld)],
        ]);

        const data = await current(cache);

        expect(data.task_id).toBe(liveId);
        expect(data.updated_at).toBe(new Date(T.live).toISOString());
    });

    it('tâches Roo et sessions Claude : la tâche Roo reste devant quand son activité du cache est plus récente', async () => {
        writeSession(liveDir, LIVE, T.live);
        const cache = new Map<string, StoredConversation>([
            ['roo-task', cached('roo-task', T.live + 10 * MINUTE)],
            [liveId, cached(liveId, T.liveMainOld)],
        ]);

        const data = await current(cache);

        expect(data.task_id).toBe('roo-task');
        expect(data.updated_at).toBe(new Date(T.live + 10 * MINUTE).toISOString());
    });

    it('hors Claude : le classement du cache est inchangé', async () => {
        const cache = new Map<string, StoredConversation>([
            ['roo-old', cached('roo-old', T.dead)],
            ['roo-new', cached('roo-new', T.live)],
        ]);

        const data = await current(cache);

        expect(data.task_id).toBe('roo-new');
        expect(data.updated_at).toBe(new Date(T.live).toISOString());
    });
});
