/**
 * Détecteur automatique du stockage Claude Code
 * Identifie et analyse les emplacements de stockage des conversations Claude Code
 *
 * Architecture compatible avec RooStorageDetector pour réutilisation maximale
 * des services existants (summary, indexing, etc.)
 */

import * as fs from 'fs/promises';
import { createReadStream, existsSync } from 'fs';
import * as readline from 'readline';
import * as path from 'path';
import * as os from 'os';
import { stripBOM } from './encoding-helpers.js';
import type { MessageSkeleton, ActionMetadata } from '../types/conversation.js';
import type { StoredConversation } from '../services/unified-store/types.js';
import {
    ClaudeStorageLocation,
    ClaudeEntryType,
    ClaudeJsonlEntry,
    ClaudeDetectionResult,
    ClaudeParsingOptions,
} from '../types/claude-storage.js';

/**
 * Détecteur pour les conversations Claude Code
 */
export class ClaudeStorageDetector {
    // Skeleton is metadata-only; cap line count to bound memory under truly huge files.
    private static readonly MAX_SKELETON_LINES = 20000;
    // #4352 g9: the skeleton keeps the HEAD (createdAt, first user message, cwd) and
    // the TAIL (lastActivity, current ai-title, recent content) of a session. Keeping
    // only the first MAX_SKELETON_LINES entries froze lastActivity at entry 20 000: a
    // live session stopped looking modified, so it was never re-queued for indexing
    // (41 sessions on ai-01, 01/11).
    private static readonly SKELETON_HEAD_ENTRIES = 50;
    // #4352 g9: past this size, only the head entries and the last window of the file
    // are streamed. This replaces the 500 MiB skip, which left a growing session frozen
    // at the skeleton it had when it crossed the cap (ai-01 01/11: two live coordinator
    // sessions, 625 MB and 1 064 MB, seen as 499.9 MB with a lastActivity of 24-25/10).
    // The window also bounds what one refresh tick (every 2 min, per changed live
    // session) reads. Env CLAUDE_SKELETON_TAIL_WINDOW_BYTES overrides the window size.
    private static readonly DEFAULT_SKELETON_TAIL_WINDOW_BYTES = 32 * 1024 * 1024;
    // #5266: entry types that become an action attached to the message before them —
    // a streamed chunk must never be cut between such an action and its message.
    private static readonly CONTINUES_PREVIOUS_ENTRY: ReadonlySet<ClaudeEntryType> = new Set([
        'command_result', 'read_result', 'tool_result',
    ]);
    // Nom du répertoire de stockage Claude Code
    private static readonly CLAUDE_PROJECTS_DIR = 'projects';
    private static readonly CLAUDE_CONFIG_DIR = '.claude';

    /**
     * #5925 — the bound every message of a skeleton is cut at. The list and
     * the skeleton cache keep it; only a `view` window is read again, uncapped.
     */
    public static readonly SKELETON_CONTENT_BOUND = 400;

    // Patterns pour détecter les noms de projets Claude
    // Format: {drive-letter}--{project-name} (e.g., d--roo-extensions, D--roo-extensions--worktree)
    // or {drive-letter}--{path-segments} (e.g., g--Mon-Drive-MyIA-Comptes-LivresAgit-s)
    private static readonly PROJECT_NAME_PATTERNS = [
        /^[a-zA-Z]--.+$/,   // Format: {letter}--project-name (any drive letter)
        /^[a-f0-9-]{36}$/,   // UUID
    ];

    /**
     * Détecte les emplacements de stockage Claude Code
     * @returns Promesse avec la liste des emplacements trouvés
     */
    public static async detectStorageLocations(): Promise<ClaudeStorageLocation[]> {
        const locations: ClaudeStorageLocation[] = [];

        // Chercher dans le home directory
        const homeDir = os.homedir();
        const claudePath = path.join(homeDir, ClaudeStorageDetector.CLAUDE_CONFIG_DIR, ClaudeStorageDetector.CLAUDE_PROJECTS_DIR);

        try {
            await fs.access(claudePath);
            const projects = await this.listProjects(claudePath);

            for (const projectName of projects) {
                const projectPath = path.join(claudePath, projectName);
                locations.push({
                    path: claudePath,
                    type: 'local',
                    projectName,
                    projectPath,
                });
            }
        } catch {
            // Le répertoire n'existe pas, ignorer
        }

        // Chercher dans les chemins alternatifs (Windows)
        const appDataPath = process.env.APPDATA
            ? path.join(process.env.APPDATA, 'Code', 'User', 'globalStorage', ClaudeStorageDetector.CLAUDE_CONFIG_DIR, ClaudeStorageDetector.CLAUDE_PROJECTS_DIR)
            : null;

        if (appDataPath) {
            try {
                await fs.access(appDataPath);
                const projects = await this.listProjects(appDataPath);

                for (const projectName of projects) {
                    const projectPath = path.join(appDataPath, projectName);
                    // Éviter les doublons
                    if (!locations.some(l => l.projectPath === projectPath)) {
                        locations.push({
                            path: appDataPath,
                            type: 'local',
                            projectName,
                            projectPath,
                        });
                    }
                }
            } catch {
                // Le répertoire n'existe pas, ignorer
            }
        }

        return locations;
    }

    /**
     * Liste tous les projets dans un répertoire donné
     */
    public static async listProjects(projectsPath: string): Promise<string[]> {
        try {
            const entries = await fs.readdir(projectsPath, { withFileTypes: true });
            return entries
                .filter(entry => entry.isDirectory())
                .map(entry => entry.name)
                .filter(name => this.isLikelyClaudeProject(name));
        } catch {
            return [];
        }
    }

    /**
     * Vérifie si un nom ressemble à un projet Claude
     */
    private static isLikelyClaudeProject(name: string): boolean {
        return this.PROJECT_NAME_PATTERNS.some(pattern => pattern.test(name));
    }

    /**
     * Valide un chemin de stockage personnalisé
     */
    public static async validateCustomPath(customPath: string): Promise<boolean> {
        try {
            const normalizedPath = path.resolve(customPath);
            const stats = await fs.stat(normalizedPath);
            return stats.isDirectory();
        } catch {
            return false;
        }
    }

    /**
     * Parse une ligne JSONL
     */
    public static async parseJsonlLine(line: string): Promise<ClaudeJsonlEntry | null> {
        try {
            const trimmed = line.trim();
            if (!trimmed) {
                return null;
            }

            const entry = JSON.parse(trimmed) as ClaudeJsonlEntry;

            // Validation basique
            // #3174: ai-title entries carry no timestamp — accept them on aiTitle alone.
            // Before this, every ai-title line was counted as invalid and dropped, so
            // the session's real title never reached the skeleton and extractTitle fell
            // back to the first user message (a command wrapper) — all sessions of the
            // same workspace/slash-command were indistinguishable in `list`.
            if (!entry.type) {
                return null;
            }
            if (entry.type === 'ai-title') {
                return entry.aiTitle ? entry : null;
            }
            if (!entry.timestamp) {
                return null;
            }

            return entry;
        } catch {
            return null;
        }
    }

    /**
     * Analyse une conversation et la transforme en StoredConversation
     * Compatible avec l'architecture Roo existante
     */
    public static async analyzeConversation(
        taskId: string,
        projectPath: string,
        options: ClaudeParsingOptions = {}
    ): Promise<StoredConversation | null> {
        const {
            includeToolResults = true,
            maxContentLength = this.SKELETON_CONTENT_BOUND,
            maxToolInputLength = maxContentLength,
            includeExtendedMetadata = false,
        } = options;

        try {
            // Vérifier que le répertoire existe
            const stats = await fs.stat(projectPath);
            if (!stats.isDirectory()) {
                return null;
            }

            // Lister les fichiers JSONL dans le répertoire
            const entries = await fs.readdir(projectPath);
            let jsonlFiles = entries.filter(e => e.endsWith('.jsonl'));

            if (jsonlFiles.length === 0) {
                // Aucun fichier JSONL trouvé
                return this.createMinimalSkeleton(taskId, projectPath);
            }

            // #2734: per-session taskId (`claude-{project}--{sessionUuid}`) must analyze
            // ONLY that session's `.jsonl`, not aggregate the whole project directory.
            // Callers build per-session taskIds since #937 (background-services
            // loadClaudeCodeSessions → the `list` cache, and findConversationById → `view`)
            // but pass the project dir here, so every session inherited the project-level
            // cumulative `totalSize`/`messageCount` → byte-identical inflated metadata
            // across distinct task_ids.
            //
            // #2191 (sound discriminator + honest miss): splitting the taskId on its
            // LAST `--` is not a sound session discriminator — project names may
            // themselves contain `--` (c--dev-x--worktree) and PROJECT_NAME_PATTERNS
            // accepts bare-uuid project dirs, so a uuid-shaped suffix proves nothing
            // (the ambiguity documented in #1345). The caller that resolved this
            // taskId already matched the project directory, so the sound anchor is
            // basename(projectPath) — the exact inverse of the discovery construction
            // `claude-${basename}--${sessionUuid}`:
            //   taskSuffix === basename                 → per-project: aggregate (legacy)
            //   taskSuffix startsWith basename + '--'   → per-session: sessionPart is
            //                                             everything after that anchor
            //   anything else (cross-wired callers such → aggregate (legacy fallback,
            //   as claude-task-extractor, foreign ids)    behavior unchanged)
            // On the per-session MISS (session file absent) return null: the previous
            // fall-through aggregated the project's OTHER sessions under the missing
            // session's id (the #2734 shape on the miss path, #1345: 181 ms for
            // 4 sessions) and made findConversationById stop at the prefix project
            // instead of reaching the longer project dir that owns the id.
            const projectBasename = path.basename(projectPath);
            const taskSuffix = taskId.startsWith('claude-') ? taskId.substring(7) : null;
            if (taskSuffix !== null && taskSuffix.startsWith(projectBasename + '--')) {
                const sessionPart = taskSuffix.substring(projectBasename.length + 2);
                const sessionFile = `${sessionPart}.jsonl`;
                if (jsonlFiles.includes(sessionFile)) {
                    jsonlFiles = [sessionFile];
                } else {
                    return null;
                }
            }

            // Parser tous les fichiers JSONL
            const allEntries: ClaudeJsonlEntry[] = [];
            let totalSize = 0;
            let complete = true;

            for (const file of jsonlFiles) {
                const filePath = path.join(projectPath, file);
                const fileStats = await fs.stat(filePath);
                totalSize += fileStats.size;

                const parsed = await this.parseJsonlFile(filePath, fileStats.size);
                allEntries.push(...parsed.entries);
                complete = complete && parsed.complete;
            }

            if (allEntries.length === 0) {
                return this.createMinimalSkeleton(taskId, projectPath, totalSize);
            }

            // Transformer les entrées en séquence
            const sequence = await this.buildSequenceFromEntries(allEntries, {
                includeToolResults,
                maxContentLength,
                maxToolInputLength,
            });

            // Extraire les métadonnées
            const metadata = this.extractMetadata(allEntries, taskId, projectPath, totalSize, complete);

            // Détecter le workspace
            const workspace = await this.detectWorkspace(allEntries, projectPath);

            return {
                taskId,
                sequence,
                metadata: {
                    ...metadata,
                    workspace,
                    machineId: os.hostname(), // Ajouter l'identifiant de la machine
                },
            };
        } catch (error) {
            console.error(`[ClaudeStorageDetector] Error analyzing conversation ${taskId}:`, error);
            return null;
        }
    }

    /**
     * #5925 — read a Claude session WITHOUT the 400-char bound of the skeleton.
     *
     * The skeleton (and the store it feeds) keeps every message cut at 400
     * chars — right for a list, wrong for a `view` that asks for the real text
     * of a window. This reads the SAME entries (same file, same windowing,
     * same order) with no bound on the message content, so the item at index i
     * is the same message as in the skeleton.
     *
     * The tool inputs stay bounded: an input can be a whole file, and the
     * point of this read is the message text, not the tool payloads.
     */
    public static async analyzeConversationUncut(
        taskId: string,
        projectPath: string,
        options: ClaudeParsingOptions = {}
    ): Promise<StoredConversation | null> {
        return this.analyzeConversation(taskId, projectPath, {
            ...options,
            maxContentLength: Number.POSITIVE_INFINITY,
            maxToolInputLength: options.maxToolInputLength ?? this.SKELETON_CONTENT_BOUND,
        });
    }

    /**
     * Parse un fichier JSONL en streaming (readline).
     *
     * P1 fix: previously `fs.readFile` + `content.split('\n')` would crash on
     * 100MB+ traces (CoursIA 103MB, large roo-extensions sessions 24-26MB).
     * Pattern mirrored from ChunkExtractor.ts:471-488.
     *
     * #4352 g9: keeps at most MAX_SKELETON_LINES entries — the first
     * SKELETON_HEAD_ENTRIES and the LAST ones (ring buffer), so lastActivity is the
     * session's real last entry. A file larger than the tail window is read as its
     * head plus its last window only: the I/O stays bounded however large the session
     * grows. Entries in between are omitted — the skeleton is metadata, not content.
     *
     * rx#6061 — `complete` says whether EVERY entry of the file was read. When it
     * is false the counts the skeleton derives from `entries` are a floor: the
     * callers that announce a size (the store header, the view) take the
     * session's real one from the store, never from this extract.
     */
    private static async parseJsonlFile(filePath: string, fileSize: number): Promise<{ entries: ClaudeJsonlEntry[]; complete: boolean }> {
        const headCap = this.SKELETON_HEAD_ENTRIES;
        const tailCap = this.MAX_SKELETON_LINES - headCap;
        const head: ClaudeJsonlEntry[] = [];
        const tail: ClaudeJsonlEntry[] = [];
        let tailOldest = 0; // index of the oldest tail entry once the ring is full
        let omitted = 0;
        const keep = (entry: ClaudeJsonlEntry): boolean => {
            if (head.length < headCap) {
                head.push(entry);
            } else if (tail.length < tailCap) {
                tail.push(entry);
            } else {
                tail[tailOldest] = entry;
                tailOldest = (tailOldest + 1) % tailCap;
                omitted++;
            }
            return true;
        };

        const windowBytes = this.getTailWindowBytes();
        const windowed = fileSize > windowBytes;
        let skippedEntries = 0;
        let failed = false;
        if (windowed) {
            // The head pass covers [0, tailOffset). The tail pass starts one byte
            // early and always drops its first line: that line is either the one cut
            // by the offset, or empty when the offset fell right after a newline. So
            // the tail pass begins at the first line starting at or after tailOffset,
            // and no entry is read twice.
            const tailOffset = fileSize - windowBytes;
            const headPass = await this.streamJsonlEntries(filePath, 0, tailOffset - 1, false, (entry) => {
                head.push(entry);
                return head.length < headCap;
            });
            const tailPass = await this.streamJsonlEntries(filePath, tailOffset - 1, undefined, true, keep);
            skippedEntries = headPass.skipped + tailPass.skipped;
            failed = headPass.failed || tailPass.failed;
        } else {
            const whole = await this.streamJsonlEntries(filePath, 0, undefined, false, keep);
            skippedEntries = whole.skipped;
            failed = whole.failed;
        }

        if (skippedEntries > 0) {
            console.warn(`[ClaudeStorageDetector] ⚠️ ${skippedEntries} invalid JSONL lines skipped in ${path.basename(filePath)}`);
        }
        if (windowed || omitted > 0) {
            const detail = windowed
                ? `only the last ${(windowBytes / 1048576).toFixed(0)} MiB of ${(fileSize / 1048576).toFixed(0)} MiB read`
                : `${omitted} in between omitted`;
            console.warn(`[ClaudeStorageDetector] ⚠️ ${path.basename(filePath)}: skeleton keeps the first ${head.length} and the last ${tail.length} entries (${detail}; skeleton metadata only)`);
        }

        return { entries: [...head, ...tail.slice(tailOldest), ...tail.slice(0, tailOldest)], complete: !windowed && omitted === 0 && !failed };
    }

    /** #4352 g9: tail window size, env CLAUDE_SKELETON_TAIL_WINDOW_BYTES (positive integer) or the default. */
    private static getTailWindowBytes(): number {
        const raw = Number.parseInt(process.env.CLAUDE_SKELETON_TAIL_WINDOW_BYTES ?? '', 10);
        return Number.isFinite(raw) && raw > 0 ? raw : this.DEFAULT_SKELETON_TAIL_WINDOW_BYTES;
    }

    /**
     * #4352 g9: stream the valid entries of [start, end] (end inclusive, undefined =
     * end of file) to `onEntry`, which returns false to stop early.
     */
    private static async streamJsonlEntries(
        filePath: string,
        start: number,
        end: number | undefined,
        dropFirstLine: boolean,
        onEntry: (entry: ClaudeJsonlEntry) => boolean | Promise<boolean>
    ): Promise<{ skipped: number; failed: boolean }> {
        let skipped = 0;
        let failed = false;
        let pendingInvalid = false;
        let lineCount = 0;

        const fileStream = createReadStream(filePath, { encoding: 'utf-8', start, ...(end !== undefined ? { end } : {}) });
        const rl = readline.createInterface({ input: fileStream, crlfDelay: Infinity });

        try {
            for await (const rawLine of rl) {
                lineCount++;
                if (lineCount === 1 && dropFirstLine) continue;
                if (pendingInvalid) {
                    skipped++;
                    pendingInvalid = false;
                }
                // stripBOM on the file's first line only (handles UTF-8 BOM at file start)
                const line = lineCount === 1 && start === 0 ? stripBOM(rawLine) : rawLine;

                const entry = await this.parseJsonlLine(line);
                if (entry) {
                    if (!(await onEntry(entry))) break;
                } else if (line.trim()) {
                    pendingInvalid = true;
                }
            }
            // A bounded pass may cut its last line: a parse failure there is the cut, not bad data.
            if (pendingInvalid && end === undefined) skipped++;
        } catch (error) {
            failed = true;
            console.error(`[ClaudeStorageDetector] Error streaming JSONL file ${filePath}:`, error);
        } finally {
            rl.close();
            fileStream.destroy();
        }

        return { skipped, failed };
    }

    /**
     * #5266: stream ONE transcript end to end — in file order, no head/tail
     * windowing — and hand bounded chunks of its sequence to `onChunk`.
     *
     * `parseJsonlFile` keeps only the head and the last window of a large file, so
     * a windowed skeleton cannot say what the store missed between two windows.
     * Catching a frozen session up needs the whole file, which must not be held
     * at once: hence chunks of about `chunkEntries` entries, never cut between a
     * message and an action that continues it. `onChunk` returns false to stop.
     * `complete` is false when the read failed midway or was stopped.
     */
    public static async streamSessionChunks(
        filePath: string,
        options: ClaudeParsingOptions & { chunkEntries?: number } = {},
        onChunk: (sequence: (MessageSkeleton | ActionMetadata)[]) => boolean | void | Promise<boolean | void>
    ): Promise<{ entries: number; invalid: number; complete: boolean }> {
        const chunkEntries = Math.max(1, options.chunkEntries ?? 2000);
        const parseOptions = {
            includeToolResults: options.includeToolResults ?? true,
            maxContentLength: options.maxContentLength ?? 400,
            maxToolInputLength: options.maxToolInputLength ?? options.maxContentLength ?? 400,
        };
        let buffer: ClaudeJsonlEntry[] = [];
        let entries = 0;
        let stopped = false;
        const flush = async (): Promise<boolean> => {
            if (buffer.length === 0) return true;
            const sequence = await this.buildSequenceFromEntries(buffer, parseOptions);
            buffer = [];
            if ((await onChunk(sequence)) === false) {
                stopped = true;
                return false;
            }
            return true;
        };
        const { skipped, failed } = await this.streamJsonlEntries(filePath, 0, undefined, false, async (entry) => {
            if (buffer.length >= chunkEntries && !this.CONTINUES_PREVIOUS_ENTRY.has(entry.type)) {
                if (!(await flush())) return false;
            }
            buffer.push(entry);
            entries++;
            return true;
        });
        if (!stopped) await flush();
        return { entries, invalid: skipped, complete: !failed && !stopped };
    }

    /**
     * Construit une séquence à partir des entrées JSONL
     */
    private static async buildSequenceFromEntries(
        entries: ClaudeJsonlEntry[],
        options: { includeToolResults: boolean; maxContentLength: number; maxToolInputLength: number }
    ): Promise<(MessageSkeleton | ActionMetadata)[]> {
        const sequence: (MessageSkeleton | ActionMetadata)[] = [];

        // #5266: `entries` is in file order (head, then the tail window). The sort
        // below is by timestamp, which is not monotone in a transcript; fileOrder
        // lets the store keep the file order without touching the sorted sequence
        // every other consumer reads.
        for (const [fileOrder, entry] of entries.entries()) {
            // #3174: ai-title = titre seulement, pas d'entrée de séquence
            if (entry.type === 'ai-title') {
                continue;
            }
            // garanti non-undefined par parseJsonlLine pour tout type ≠ ai-title
            const timestamp = entry.timestamp!;

            // Messages user/assistant
            if (entry.type === 'user' || entry.type === 'assistant') {
                if (entry.message) {
                    const content = this.extractContent(entry.message.content, options.maxContentLength);
                    const isTruncated = this.getContentLength(entry.message.content) > options.maxContentLength;

                    sequence.push({
                        role: entry.message.role,
                        content,
                        timestamp,
                        isTruncated,
                        fileOrder,
                    });

                    // #253: Extract tool_use blocks from assistant message content
                    // #2191: real Claude Code transcripts carry the Anthropic block shape
                    // `{type:'tool_use', id, name, input}` at top level — the nested
                    // `toolUse` form never occurs on disk (measured: 2 508/2 508 tool_use
                    // blocks of a CoursIA session, 0 with `toolUse`), so no Claude skeleton
                    // ever held an action. The nested form stays accepted (legacy fixtures).
                    // Inputs are bounded like message content: a Write/Edit input is a whole
                    // file, and the skeleton is metadata, not content.
                    if (entry.type === 'assistant' && Array.isArray(entry.message.content)) {
                        for (const block of entry.message.content) {
                            if (block.type !== 'tool_use') continue;
                            const name = block.name ?? block.toolUse?.name;
                            if (!name) continue;
                            sequence.push({
                                type: 'tool',
                                name,
                                status: 'success',
                                parameters: this.boundToolInput(
                                    block.input ?? block.toolUse?.input ?? {},
                                    options.maxToolInputLength
                                ),
                                timestamp,
                            });
                        }
                    }
                }
            }
            // Résultats de commande
            else if (entry.type === 'command_result' && entry.command) {
                sequence.push({
                    type: 'command',
                    name: entry.command.command,
                    status: entry.command.exitCode === 0 ? 'success' : 'failure',
                    parameters: { exitCode: entry.command.exitCode },
                    timestamp,
                    line_count: entry.command.output.split('\n').length,
                    content_size: entry.command.output.length,
                });
            }
            // Résultats de lecture
            else if (entry.type === 'read_result' && entry.readResult) {
                sequence.push({
                    type: 'tool',
                    name: 'read_file',
                    status: 'success',
                    parameters: { filePath: entry.readResult.filePath },
                    timestamp,
                    file_path: entry.readResult.filePath,
                    line_count: entry.readResult.lineCount,
                    content_size: entry.readResult.content.length,
                });
            }
            // Résultats d'outil
            else if (entry.type === 'tool_result' && entry.toolResult && options.includeToolResults) {
                sequence.push({
                    type: 'tool',
                    name: entry.toolResult.name,
                    status: 'success',
                    parameters: {},
                    timestamp,
                    content_size: JSON.stringify(entry.toolResult.result).length,
                });
            }
        }

        // Trier par timestamp
        return sequence.sort((a, b) =>
            new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
        );
    }

    /**
     * Extrait le contenu textuel d'un message Claude
     */
    private static extractContent(content: string | any[], maxLength: number): string {
        let text = '';

        if (typeof content === 'string') {
            text = content;
        } else if (Array.isArray(content)) {
            // Extraire le texte des blocks text
            const textBlocks = content
                .filter((block: any) => block.type === 'text' && block.text)
                .map((block: any) => block.text);

            // #2946: tool_result blocks (Anthropic format — user messages that return
            // tool output) carry type:'tool_result' with a `content` field (NOT type:'text').
            // Previously these were silently dropped → skeleton stored content:'' →
            // ContentClassifier.determineUserSubType fell back to 'UserMessage' →
            // summarize(trace) reported "Résultats d'outils: 0" for every Claude session.
            // Verified firsthand on session 0e4740f9: 483/483 tool_result blocks → ''.
            // Serialize with a `[tool_result] Result:` marker so the existing classifier
            // regex (^\[([^\]]+)\] Result:) detects them as ToolResult. Emitted FIRST so
            // the leading anchor holds even when text blocks coexist in the same message.
            const toolResultBlocks = content
                .filter((block: any) => block.type === 'tool_result')
                .map((block: any) => {
                    const rc = typeof block.content === 'string'
                        ? block.content
                        : Array.isArray(block.content)
                            ? block.content
                                .map((b: any) => (b && typeof b.text === 'string') ? b.text : '')
                                .join('')
                            : '';
                    return `[tool_result] Result: ${rc}`;
                });

            text = [...toolResultBlocks, ...textBlocks].join('\n\n');
        }

        if (text.length > maxLength) {
            const half = Math.floor(maxLength / 2);
            return `${text.substring(0, half)}...${text.substring(text.length - half)}`;
        }

        return text;
    }

    /**
     * #2191: bound every string leaf of a tool input with the same head...tail cut as
     * message content, keeping keys and structure (a tool_calls filter matches on keys).
     */
    private static boundToolInput(value: any, maxLength: number): any {
        if (typeof value === 'string') {
            if (value.length <= maxLength) return value;
            const half = Math.floor(maxLength / 2);
            return `${value.substring(0, half)}...${value.substring(value.length - half)}`;
        }
        if (Array.isArray(value)) {
            return value.map(v => this.boundToolInput(v, maxLength));
        }
        if (value && typeof value === 'object') {
            const bounded: Record<string, any> = {};
            for (const [k, v] of Object.entries(value)) {
                bounded[k] = this.boundToolInput(v, maxLength);
            }
            return bounded;
        }
        return value;
    }

    /**
     * Calcule la longueur réelle du contenu
     */
    private static getContentLength(content: string | any[]): number {
        if (typeof content === 'string') {
            return content.length;
        } else if (Array.isArray(content)) {
            return JSON.stringify(content).length;
        }
        return 0;
    }

    /**
     * Extrait les métadonnées des entrées
     *
     * rx#6061 — `complete` false (head + tail extract): `messageCount` and
     * `actionCount` are what was READ. `partialRead` says so; the store's
     * header replaces the number by the session's size.
     */
    private static extractMetadata(
        entries: ClaudeJsonlEntry[],
        taskId: string,
        projectPath: string,
        totalSize: number,
        complete: boolean
    ): StoredConversation['metadata'] {
        const messageCount = entries.filter(e => e.type === 'user' || e.type === 'assistant').length;
        const actionCount = entries.filter(e =>
            e.type === 'command_result' ||
            e.type === 'read_result' ||
            e.type === 'tool_result'
        ).length;

        // Timestamps (les entrées ai-title sans timestamp donnent NaN → filtrées)
        const timestamps = entries
            .map(e => (e.timestamp ? new Date(e.timestamp).getTime() : NaN))
            .filter(t => !isNaN(t));
        const createdAt = timestamps.length > 0
            ? new Date(Math.min(...timestamps)).toISOString()
            : new Date().toISOString();
        const lastActivity = timestamps.length > 0
            ? new Date(Math.max(...timestamps)).toISOString()
            : new Date().toISOString();

        // Titre (dernier ai-title, sinon premier message utilisateur)
        const title = this.extractTitle(entries);

        return {
            title,
            createdAt,
            lastActivity,
            messageCount,
            ...(complete ? {} : { partialRead: true }),
            actionCount,
            totalSize,
            dataSource: projectPath,
        };
    }

    /**
     * Extrait le titre de la conversation
     */
    private static extractTitle(entries: ClaudeJsonlEntry[]): string | undefined {
        // #3174: Claude Code writes one ai-title entry per prompt; the LAST one is the
        // session's current title. It discriminates sessions far better than the first
        // user message, which for slash-command sessions is an indistinguishable
        // command wrapper (<command-message>executor</command-message>…).
        const lastAiTitle = [...entries].reverse().find(e => e.type === 'ai-title' && e.aiTitle);
        if (lastAiTitle?.aiTitle) {
            return lastAiTitle.aiTitle.split('\n')[0].substring(0, 80);
        }
        const firstUserEntry = entries.find(e => e.type === 'user');
        if (firstUserEntry?.message?.content) {
            const content = this.extractContent(firstUserEntry.message.content, 100);
            return content.split('\n')[0].substring(0, 80);
        }
        return undefined;
    }

    /**
     * Détecte le workspace depuis les entrées
     */
    private static async detectWorkspace(
        entries: ClaudeJsonlEntry[],
        projectPath: string
    ): Promise<string | undefined> {
        // PRIORITÉ 1: Chercher le champ cwd direct (le plus fiable)
        for (const entry of entries) {
            if (entry.cwd) {
                // Normaliser le chemin (backslashes → forward slashes)
                return entry.cwd.replace(/\\/g, '/');
            }
        }

        // PRIORITÉ 2: Chercher dans les métadonnées des fichiers
        for (const entry of entries) {
            if (entry.metadata?.files && entry.metadata.files.length > 0) {
                const firstFile = entry.metadata.files[0];
                // Extraire le workspace depuis le chemin du fichier
                const match = firstFile.match(/([\\/][^\\/]+[\\/][^\\/]+)/);
                if (match) {
                    return match[1].replace(/^[\\/]+/, '');
                }
            }

            // Chercher dans readResult
            if (entry.readResult?.filePath) {
                const match = entry.readResult.filePath.match(/([\\/][^\\/]+[\\/][^\\/]+)/);
                if (match) {
                    return match[1].replace(/^[\\/]+/, '');
                }
            }

            // Chercher dans le contenu des messages
            if (entry.message?.content && typeof entry.message.content === 'string') {
                const workspaceMatch = entry.message.content.match(/Current working directory[^\n]*\n([^\n]+)/);
                if (workspaceMatch && workspaceMatch[1]) {
                    return workspaceMatch[1].trim();
                }
            }
        }

        // FALLBACK: essayer d'extraire depuis le nom du projet
        const projectName = path.basename(projectPath);
        if (projectName.startsWith('c--')) {
            return projectName.replace(/^c--/, '').replace(/-/g, '/');
        }

        return undefined;
    }

    /**
     * Crée un squelette minimal pour les conversations vides
     */
    private static createMinimalSkeleton(
        taskId: string,
        projectPath: string,
        totalSize: number = 0
    ): StoredConversation {
        const now = new Date().toISOString();
        return {
            taskId,
            sequence: [],
            metadata: {
                createdAt: now,
                lastActivity: now,
                messageCount: 0,
                actionCount: 0,
                totalSize,
                dataSource: projectPath,
                machineId: os.hostname(),
            },
        };
    }

    /**
     * Analyse une conversation par son ID
     * #852 FIX: Only return the conversation if the project name matches the taskId
     */
    public static async findConversationById(taskId: string): Promise<StoredConversation | null> {
        const locations = await this.detectStorageLocations();

        // #852: Extract project name from taskId (format: claude-{projectName})
        // #937: Also handle per-session format: claude-{projectName}--{sessionUuid}
        if (!taskId.startsWith('claude-')) {
            return null;
        }
        const suffix = taskId.substring(7); // Remove 'claude-' prefix

        for (const location of locations) {
            // Chercher dans tous les projets
            const projects = await this.listProjects(location.path);

            for (const projectName of projects) {
                // #852 FIX: Only check projects that match the taskId
                // #937 FIX: Match both per-project (exact) and per-session (--{uuid}) formats
                if (projectName !== suffix && !suffix.startsWith(projectName + '--')) {
                    continue;
                }

                const projectPath = path.join(location.path, projectName);

                // Vérifier si c'est la bonne conversation
                const skeleton = await this.analyzeConversation(taskId, projectPath);
                if (skeleton) {
                    return skeleton;
                }
            }
        }

        return null;
    }

    /**
     * Obtient les statistiques de stockage
     */
    public static async getStorageStats(): Promise<{
        totalLocations: number;
        totalConversations: number;
        totalSize: number;
    }> {
        const locations = await this.detectStorageLocations();
        let totalConversations = 0;
        let totalSize = 0;

        for (const location of locations) {
            const projects = await this.listProjects(location.path);

            for (const projectName of projects) {
                const projectPath = path.join(location.path, projectName);

                try {
                    const entries = await fs.readdir(projectPath);
                    const jsonlFiles = entries.filter(e => e.endsWith('.jsonl'));

                    for (const file of jsonlFiles) {
                        const filePath = path.join(projectPath, file);
                        const stats = await fs.stat(filePath);
                        totalSize += stats.size;
                        totalConversations++;
                    }
                } catch {
                    // Ignorer les erreurs
                }
            }
        }

        return {
            totalLocations: locations.length,
            totalConversations,
            totalSize,
        };
    }
}
