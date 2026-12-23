/**
 * Production Logger for RooSync v2 - Windows Task Scheduler Compatible
 *
 * Features:
 * - Double output: Console + File (visible in Task Scheduler)
 * - Automatic log rotation (max 10MB per file, 7 days retention)
 * - ISO 8601 timestamps
 * - Source tracking for debugging
 *
 * @see docs/roosync/convergence-v1-v2-analysis-20251022.md Phase 1.1
 */

import { existsSync, mkdirSync, appendFileSync, readdirSync, statSync, promises as fsp } from 'fs';
import { join, dirname, resolve, basename } from 'path';
import { tmpdir } from 'os';

// ANSI color codes for console output
const COLORS = {
    reset: '\x1b[0m',
    bright: '\x1b[1m',
    dim: '\x1b[2m',
    red: '\x1b[31m',
    green: '\x1b[32m',
    yellow: '\x1b[33m',
    blue: '\x1b[34m',
    magenta: '\x1b[35m',
    cyan: '\x1b[36m',
    white: '\x1b[37m',
    gray: '\x1b[90m'
};

// Icons for log levels
const LEVEL_ICONS: Record<LogLevel, string> = {
    DEBUG: '🔍',
    INFO: 'ℹ️',
    WARN: '⚠️',
    ERROR: '❌'
};

export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

/**
 * ANSI color codes for console output
 */
const ANSI_COLORS = {
    reset: '\x1b[0m',
    bright: '\x1b[1m',
    dim: '\x1b[2m',
    red: '\x1b[31m',
    green: '\x1b[32m',
    yellow: '\x1b[33m',
    blue: '\x1b[34m',
    magenta: '\x1b[35m',
    cyan: '\x1b[36m',
    white: '\x1b[40m',
    bgRed: '\x1b[41m',
    bgYellow: '\x1b[43m',
    bgBlue: '\x1b[44m'
};

/**
 * Color mapping for log levels
 */
const LEVEL_COLORS: Record<LogLevel, { prefix: string; suffix: string }> = {
    DEBUG: { prefix: ANSI_COLORS.dim + ANSI_COLORS.cyan, suffix: ANSI_COLORS.reset },
    INFO: { prefix: ANSI_COLORS.green, suffix: ANSI_COLORS.reset },
    WARN: { prefix: ANSI_COLORS.bright + ANSI_COLORS.yellow, suffix: ANSI_COLORS.reset },
    ERROR: { prefix: ANSI_COLORS.bright + ANSI_COLORS.red, suffix: ANSI_COLORS.reset }
};

/**
 * Format a log entry with colors for console output
 */
function formatWithColors(level: LogLevel, logEntry: string): string {
    const colors = LEVEL_COLORS[level];
    return `${colors.prefix}${logEntry}${colors.suffix}`;
}

export interface LoggerOptions {
    /** Base directory for logs (default: .shared-state/logs) */
    logDir?: string;
    /** Log file prefix (default: roosync) */
    filePrefix?: string;
    /** Max file size in bytes before rotation (default: 10MB) */
    maxFileSize?: number;
    /** Log retention in days (default: 7) */
    retentionDays?: number;
    /** Source identifier for log entries (e.g., 'InventoryCollector') */
    source?: string;
    /** Minimum log level to output (default: INFO) */
    minLevel?: LogLevel;
}

const LOG_LEVELS: Record<LogLevel, number> = {
    DEBUG: 0,
    INFO: 1,
    WARN: 2,
    ERROR: 3
};

/** A `{...}` literal or an `Object.create(null)` bag — not an Error, array, Date or class instance. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== 'object') return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

/**
 * JSON replacer for log metadata: an Error nested in the context (`{ error }`)
 * keeps its name/message/stack instead of serializing to `{}`, and a BigInt is
 * written as a string instead of throwing.
 */
function metadataReplacer(_key: string, value: unknown): unknown {
    if (value instanceof Error) {
        return { name: value.name, message: value.message, stack: value.stack };
    }
    if (typeof value === 'bigint') return value.toString();
    return value;
}

export const LOG_CLEANUP_DELAY_MS = 30_000;

const scheduledLogCleanups = new Set<string>();

/**
 * Schedule the retention sweep of a log directory, once per directory per process.
 * Resolves true when this call scheduled it, false when it was already scheduled.
 */
export function scheduleLogCleanup(
    logDir: string,
    filePrefix: string,
    retentionDays: number,
    delayMs: number = LOG_CLEANUP_DELAY_MS
): boolean {
    const key = resolve(logDir);
    if (scheduledLogCleanups.has(key)) {
        return false;
    }
    scheduledLogCleanups.add(key);
    // Deferred and asynchronous: the directory holds thousands of files, and a synchronous sweep at each construction blocked the event loop for seconds.
    const timer = setTimeout(() => {
        // Nothing awaits this promise: a rejection left alone would terminate the process.
        cleanupOldLogFiles(logDir, filePrefix, retentionDays).catch((error) => {
            console.error('[Logger] Error during log cleanup:', error);
        });
    }, delayMs);
    if (typeof timer.unref === 'function') {
        timer.unref();
    }
    return true;
}

function isNotFound(error: unknown): boolean {
    return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

/**
 * Remove the log files past the retention period. Resolves with the number removed.
 */
export async function cleanupOldLogFiles(logDir: string, filePrefix: string, retentionDays: number): Promise<number> {
    let removed = 0;
    let files: string[];
    try {
        files = await fsp.readdir(logDir);
    } catch (error) {
        if (!isNotFound(error)) {
            console.error('[Logger] Error during log cleanup:', error);
        }
        return removed;
    }

    const now = Date.now();
    const retentionMs = retentionDays * 24 * 60 * 60 * 1000;
    for (const file of files) {
        if (!file.startsWith(filePrefix) || !file.endsWith('.log')) {
            continue;
        }

        const filePath = join(logDir, file);
        try {
            const stats = await fsp.stat(filePath);
            if (now - stats.mtimeMs > retentionMs) {
                await fsp.unlink(filePath);
                removed++;
                console.error(`[Logger] Cleaned up old log file: ${file}`);
            }
        } catch (error) {
            // ENOENT: another process swept the same directory meanwhile.
            if (!isNotFound(error)) {
                console.error('[Logger] Error during log cleanup:', error);
            }
        }
    }
    return removed;
}

export class Logger {
    private logDir: string;
    private filePrefix: string;
    private maxFileSize: number;
    private retentionDays: number;
    private source: string;
    private minLevel: LogLevel;
    private currentLogFile: string;

    constructor(options: LoggerOptions = {}) {
        // Determine default log directory
        // FIX #371: Always use local temp dir for logs to avoid Google Drive FS
        // write conflicts when multiple MCP server instances run concurrently.
        // GDrive virtual FS (GoogleDriveFS) does not handle concurrent appendFileSync
        // from multiple processes, causing UNKNOWN/EINVAL write errors.
        // Refs #371 (grain c.34, mesure ai-01 21/10) : sous vitest, le défaut
        // devient un répertoire DISTINCT — toute exécution de test sur un siège
        // écrivait dans le MÊME roosync-YYYYMMDD.log que le serveur vivant (un
        // log de test a été relayé comme panne de production). Le chemin de
        // production ne change jamais.
        const isTestRun = process.env.NODE_ENV === 'test' || !!process.env.VITEST;
        const defaultLogDir = join(
            tmpdir(),
            isTestRun ? 'roo-state-manager-logs-test' : 'roo-state-manager-logs'
        );

        this.logDir = options.logDir || defaultLogDir;
        this.filePrefix = options.filePrefix || 'roosync';
        this.maxFileSize = options.maxFileSize || 10 * 1024 * 1024; // 10MB
        this.retentionDays = options.retentionDays || 7;
        this.source = options.source || 'RooSync';
        this.minLevel = options.minLevel || 'INFO';

        // Ensure log directory exists
        this.ensureLogDirectory();

        // Initialize current log file
        this.currentLogFile = this.getLogFilePath();

        scheduleLogCleanup(this.logDir, this.filePrefix, this.retentionDays);
    }

    /**
     * Log a DEBUG message
     */
    public debug(message: string, metadata?: Record<string, any>): void {
        this.log('DEBUG', message, metadata);
    }

    /**
     * Log an INFO message
     */
    public info(message: string, metadata?: Record<string, any>): void {
        this.log('INFO', message, metadata);
    }

    /**
     * Log a WARN message
     */
    public warn(message: string, metadata?: Record<string, any>): void {
        this.log('WARN', message, metadata);
    }

    /**
     * Log an ERROR message. The 2nd argument may be an Error, any other value
     * (stringified), or a plain context object (its fields are logged).
     */
    public error(message: string, error?: Error | unknown, metadata?: Record<string, any>): void {
        let enhancedMetadata = metadata || {};

        if (error) {
            if (error instanceof Error) {
                enhancedMetadata = {
                    ...enhancedMetadata,
                    errorName: error.name,
                    errorMessage: error.message,
                    errorStack: error.stack
                };
            } else if (isPlainObject(error)) {
                // Call sites pass their context as the 2nd argument
                // (`logger.error(msg, { key, detail })`); `String()` turned it
                // into "[object Object]" and every [DASHBOARD-FORK] alert lost
                // its key and detail. A plain object IS context: its fields are
                // kept, and explicit metadata wins on a name collision.
                enhancedMetadata = {
                    ...error,
                    ...enhancedMetadata
                };
            } else {
                enhancedMetadata = {
                    ...enhancedMetadata,
                    error: String(error)
                };
            }
        }

        this.log('ERROR', message, enhancedMetadata);
    }

    /**
     * Core logging method
     */
    private log(level: LogLevel, message: string, metadata?: Record<string, any>): void {
        // Check if level meets minimum threshold
        if (LOG_LEVELS[level] < LOG_LEVELS[this.minLevel]) {
            return;
        }

        const timestamp = new Date().toISOString();
        const icon = LEVEL_ICONS[level];
        const color = LEVEL_COLORS[level];

        // Format timestamp for better readability (YYYY-MM-DD HH:mm:ss)
        const readableTimestamp = timestamp.replace('T', ' ').replace(/\.\d+Z$/, '');

        // Format metadata with indentation for better readability
        let metadataStr = '';
        if (metadata) {
            let formattedMetadata: string | undefined;
            try {
                formattedMetadata = JSON.stringify(metadata, metadataReplacer, 2);
            } catch (serializeError) {
                // The logger is called from catch blocks: a cyclic context must
                // never turn it into a thrower that replaces the original error.
                const reason = serializeError instanceof Error ? serializeError.message : String(serializeError);
                let keys: string[] = [];
                try { keys = Object.keys(metadata); } catch { /* exotic object (Proxy): no keys */ }
                formattedMetadata = JSON.stringify({ metadataNotSerializable: reason, keys }, null, 2);
            }
            // JSON.stringify returns undefined, without throwing, for a function or a symbol.
            if (formattedMetadata === undefined) {
                formattedMetadata = JSON.stringify({ metadataNotSerializable: `${typeof metadata} value` }, null, 2);
            }
            metadataStr = '\n' + formattedMetadata.split('\n').map(line => `  ${line}`).join('\n');
        }

        // Create log entry for file (plain text, no colors).
        // The day's file is shared by every server process of the machine: without
        // the pid, a line cannot be tied to the process that wrote it (roo-extensions#5670).
        // It sits AFTER the source: readers parse `[time] [LEVEL] [source] rest`.
        const logEntry = `[${readableTimestamp}] [${level}] [${this.source}] [pid ${process.pid}] ${icon} ${message}${metadataStr}`;

        // Output to console (critical for Task Scheduler Windows visibility)
        this.logToConsole(level, logEntry);

        // Output to file (production persistence)
        this.logToFile(logEntry);

        // Check if rotation needed
        this.checkRotation();
    }

    /**
     * Output to console with appropriate method and colors
     */
    private logToConsole(level: LogLevel, logEntry: string): void {
        const coloredEntry = formatWithColors(level, logEntry);
        // ALL logs MUST go to stderr — stdout is reserved for JSON-RPC in MCP stdio transport
        console.error(coloredEntry);
    }

    /**
     * Append to log file
     */
    private logToFile(logEntry: string): void {
        try {
            appendFileSync(this.currentLogFile, logEntry + '\n', 'utf-8');
        } catch (error) {
            // Silently fail in test environments - logs are optional
            if (this.logDir.includes('fixtures') || this.logDir.includes('test')) {
                return;
            }
            // Fallback: only console if file write fails
            console.error(`[Logger] Failed to write to log file: ${error}`);
        }
    }

    /**
     * Ensure log directory exists
     */
    private ensureLogDirectory(): void {
        if (!existsSync(this.logDir)) {
            try {
                mkdirSync(this.logDir, { recursive: true });
            } catch (error) {
                // Silently fail in test environments - logs are optional
                if (this.logDir.includes('fixtures') || this.logDir.includes('test')) {
                    return;
                }
                console.error(`[Logger] Failed to create log directory ${this.logDir}:`, error);
            }
        }
    }

    /**
     * Get current log file path (format: roosync-YYYYMMDD.log)
     */
    private getLogFilePath(): string {
        const dateStr = new Date().toISOString().split('T')[0].replace(/-/g, '');
        return join(this.logDir, `${this.filePrefix}-${dateStr}.log`);
    }

    /**
     * Check if rotation needed and rotate if necessary
     */
    private checkRotation(): void {
        try {
            if (!existsSync(this.currentLogFile)) {
                return;
            }

            const stats = statSync(this.currentLogFile);
            if (stats.size >= this.maxFileSize) {
                this.rotateLog();
            }
        } catch (error) {
            console.error('[Logger] Error checking log rotation:', error);
        }
    }

    /**
     * Rotation index of a file name for `basePattern`: 0 for the dated main
     * file (`prefix-YYYYMMDD.log`), N for `prefix-YYYYMMDD-N.log`, null otherwise.
     */
    private logFileIndex(fileName: string, basePattern: string): number | null {
        if (fileName === `${basePattern}.log`) return 0;
        const prefix = `${basePattern}-`;
        if (!fileName.startsWith(prefix) || !fileName.endsWith('.log')) return null;
        const suffix = fileName.slice(prefix.length, -'.log'.length);
        return /^\d+$/.test(suffix) ? Number(suffix) : null;
    }

    /**
     * Pick the file today's writers share when the current file is full: the
     * highest-index file still under the cap, or the next index once every
     * file is full.
     *
     * Refs roo-extensions#5460: rotation used to pick `existingFiles.length + 1`
     * while every new Logger started on the (already full) dated main file, so
     * every instance opened its own numbered file (600-2250 one-line files a
     * day once the main file passed the cap). Resolving from the directory
     * makes every instance/process join the active file; files fill to the cap
     * in order. Called from rotateLog only — never at construction, which must
     * not scan a directory that may hold thousands of files.
     */
    private resolveActiveLogFile(): string {
        const dateStr = new Date().toISOString().split('T')[0].replace(/-/g, '');
        const basePattern = `${this.filePrefix}-${dateStr}`;
        const basePath = join(this.logDir, `${basePattern}.log`);

        if (!existsSync(this.logDir)) return basePath;

        const indexByName = new Map<string, number>();
        for (const name of readdirSync(this.logDir)) {
            const index = this.logFileIndex(name, basePattern);
            if (index !== null) indexByName.set(name, index);
        }

        if (indexByName.size === 0) {
            // Directory has no file for today: the current file (if today's)
            // rolls to the next index, otherwise a new day starts at base.
            const currentIndex = this.logFileIndex(basename(this.currentLogFile), basePattern);
            return currentIndex === null
                ? basePath
                : join(this.logDir, `${basePattern}-${currentIndex + 1}.log`);
        }

        const descending = [...indexByName.keys()].sort(
            (a, b) => indexByName.get(b)! - indexByName.get(a)!
        );
        for (const name of descending) {
            const filePath = join(this.logDir, name);
            try {
                if (statSync(filePath).size < this.maxFileSize) return filePath;
            } catch {
                // Vanished between readdir and stat: appending re-creates it.
                return filePath;
            }
        }

        // Every existing file of the day is at/over the cap: open highest + 1
        // (not the file count, which collides or regresses once files are purged).
        let highest = Math.max(...indexByName.values());
        const currentIndex = this.logFileIndex(basename(this.currentLogFile), basePattern);
        if (currentIndex !== null) highest = Math.max(highest, currentIndex);
        return join(this.logDir, `${basePattern}-${highest + 1}.log`);
    }

    /**
     * Rotate current log file
     */
    private rotateLog(): void {
        try {
            // Note: On Windows we don't rename a file that's being written to;
            // we move to the next numbered file. The chooser shares the active
            // (non-full) file with every other writer of the same directory.
            const nextFile = this.resolveActiveLogFile();
            if (nextFile !== this.currentLogFile) {
                this.currentLogFile = nextFile;
                console.error(`[Logger] Log rotated to: ${this.currentLogFile}`);
            }
        } catch (error) {
            console.error('[Logger] Failed to rotate log:', error);
        }
    }

    /**
     * Get current log file path (for testing/debugging)
     */
    public getCurrentLogFile(): string {
        return this.currentLogFile;
    }

    /**
     * Get logger configuration (for testing/debugging)
     */
    public getConfig(): LoggerOptions {
        return {
            logDir: this.logDir,
            filePrefix: this.filePrefix,
            maxFileSize: this.maxFileSize,
            retentionDays: this.retentionDays,
            source: this.source,
            minLevel: this.minLevel
        };
    }
}

/**
 * Create a logger instance with default settings
 */
export function createLogger(source: string, options?: Partial<LoggerOptions>): Logger {
    return new Logger({
        source,
        ...options
    });
}

/**
 * Singleton logger for shared usage
 */
let defaultLogger: Logger | null = null;

export function getDefaultLogger(): Logger {
    if (!defaultLogger) {
        defaultLogger = new Logger({ source: 'RooSync' });
    }
    return defaultLogger;
}

/**
 * Reset default logger (for testing)
 */
export function resetDefaultLogger(): void {
    defaultLogger = null;
}