/**
 * roo-extensions#5327 — one startup daemon per (store, daemon type) on a seat.
 *
 * A seat runs several MCP hosts (one per client session, historical or split entry
 * point). The lock is a name the kernel keeps for its owner: a named pipe on Windows,
 * an abstract socket on Linux. It goes away with the process however it dies, a
 * suspended owner keeps it, and there is no stale file to reclaim. Nothing is
 * exchanged on it: a peer that connects is disconnected.
 */
import * as net from 'node:net';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { createLogger } from '@vibesync/core/utils/logger';

const logger = createLogger('SeatDaemon');

/** Bump when a build must not be taken for the daemon owner of an older one. */
const CONTRACT = 1;

export type SeatDaemonState = 'owner' | 'collision' | 'incompatible-version' | 'start-failed' | 'lock-unavailable';

export interface SeatDaemonStore {
    /** Directory the daemon works on. Aliases of one directory are one store. */
    directory: string;
    /** PostgreSQL URL it writes to, if any. Credentials are not part of the identity. */
    pgUrl?: string;
}

export interface SeatDaemonHandle {
    state(): SeatDaemonState | undefined;
    /** Stops the daemon, then releases the lock. */
    release(): Promise<void>;
}

const latest = new Map<string, SeatDaemonState>();

/** State of this process for a daemon it asked for; undefined if it never did. */
export function getSeatDaemonState(daemon: string): SeatDaemonState | undefined {
    return latest.get(daemon);
}

function storeIdentity({ directory, pgUrl }: SeatDaemonStore): string {
    let real: string;
    try {
        real = fs.realpathSync.native(directory);
    } catch {
        // Virtual drive or missing directory: exclusion still holds for one spelling.
        real = path.resolve(directory);
    }
    if (process.platform === 'win32') real = real.toLowerCase();
    if (!pgUrl) return real;
    try {
        const url = new URL(pgUrl);
        return `${real}\n${url.hostname.toLowerCase()}:${url.port || '5432'}${url.pathname}`;
    } catch {
        return `${real}\nunparsed-pg-url`;
    }
}

function lockEndpoint(id: string): string | null {
    if (process.platform === 'win32') return `\\\\.\\pipe\\rsm-seat-daemon-${id}`;
    if (process.platform === 'linux') return `\0rsm-seat-daemon-${id}`;
    return null;
}

/**
 * Runs `work.start()` only while this process holds the lock of (daemon, store), and
 * keeps trying so that a follower takes over when the owner dies. Never throws: each
 * outcome is a state, logged once per change.
 */
export function startSeatDaemon(
    daemon: string,
    store: SeatDaemonStore,
    work: { start: () => void; stop: () => void },
    options: { retryMs?: number; recordDir?: string; contract?: number; endpoint?: string | null } = {}
): SeatDaemonHandle {
    const id = createHash('sha256').update(`${daemon}\n${storeIdentity(store)}`).digest('hex').slice(0, 24);
    const endpoint = options.endpoint !== undefined ? options.endpoint : lockEndpoint(id);
    const contract = options.contract ?? CONTRACT;
    const recordDir = options.recordDir ?? path.join(os.homedir(), '.roo-state-manager', 'seat-daemons');
    const recordFile = path.join(recordDir, `${daemon}-${id}.json`);

    let state: SeatDaemonState | undefined;
    let held: net.Server | null = null;
    let attempting = false;
    let released = false;

    const report = (next: SeatDaemonState, detail = '') => {
        if (state === next) return;
        state = next;
        latest.set(daemon, next);
        const line = `${daemon}: state=${next} lock=${id}${detail}`;
        if (next === 'owner' || next === 'collision') logger.info(line);
        else logger.warn(line);
    };

    // What the holder recorded. It only words the log: the lock alone decides ownership.
    const ownerContract = (): number | undefined => {
        try {
            return JSON.parse(fs.readFileSync(recordFile, 'utf8')).contract;
        } catch {
            return undefined;
        }
    };

    const attempt = () => {
        if (held || attempting || released) return;
        if (!endpoint) {
            report('lock-unavailable', ` (no kernel lock on ${process.platform})`);
            return;
        }
        attempting = true;
        const candidate = net.createServer(peer => peer.destroy());
        candidate.on('error', (error: NodeJS.ErrnoException) => {
            attempting = false;
            if (held === candidate) {
                // The work stops before anything else may take the lock.
                work.stop();
                held = null;
                candidate.close();
                report('lock-unavailable', ` (${error.message})`);
            } else if (error.code !== 'EADDRINUSE') {
                report('lock-unavailable', ` (${error.message})`);
            } else {
                const owner = ownerContract();
                if (owner !== undefined && owner !== contract) {
                    report('incompatible-version', ` owner-contract=${owner} mine=${contract}`);
                } else {
                    report('collision', ' (held by another process)');
                }
            }
        });
        candidate.listen(endpoint, () => {
            attempting = false;
            if (released) {
                candidate.close();
                return;
            }
            candidate.unref();
            try {
                work.start();
            } catch (error) {
                // A half-started daemon must not keep running unlocked.
                try { work.stop(); } catch { /* the start error is the one to report */ }
                candidate.close();
                report('start-failed', ` (${error instanceof Error ? error.message : String(error)})`);
                return;
            }
            held = candidate;
            try {
                fs.mkdirSync(recordDir, { recursive: true });
                fs.writeFileSync(recordFile, JSON.stringify({ contract, pid: process.pid, since: new Date().toISOString() }));
            } catch (error) {
                logger.warn(`${daemon}: owner record not written (${error instanceof Error ? error.message : String(error)})`);
            }
            report('owner');
        });
    };

    attempt();
    const retry = setInterval(attempt, options.retryMs ?? 30_000);
    retry.unref();

    return {
        state: () => state,
        release: async () => {
            released = true;
            clearInterval(retry);
            const server = held;
            held = null;
            if (!server) return;
            work.stop();
            await new Promise<void>(resolve => server.close(() => resolve()));
        },
    };
}
