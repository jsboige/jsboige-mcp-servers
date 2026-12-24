import * as net from 'node:net';

// Machine-local kernel-owned sockets: unlike expiring leases, a paused owner
// cannot lose ownership while it is still running. A collision fails closed.
const PORTS: Record<string, number> = {
    'auto-archive': 39171,
    'channel-reconcile': 39172,
    'dashboard-reconcile': 39173,
};

function seatDaemonPort(name: string): number | undefined {
    const testOffset = process.env.NODE_ENV === 'test' ? Number(process.env.RSM_TEST_DAEMON_PORT_OFFSET || 0) : 0;
    return PORTS[name] ? PORTS[name] + testOffset : undefined;
}

export function startSeatDaemon(name: string, start: () => void, options: {
    port?: number;
    retryMs?: number;
    status?: () => unknown;
} = {}): void {
    const port = options.port ?? seatDaemonPort(name);
    if (!port) throw new Error(`Unknown seat daemon: ${name}`);
    let owned = false;
    let attempting = false;
    const attempt = () => {
        if (owned || attempting) return;
        attempting = true;
        const server = net.createServer(socket => {
            socket.on('error', () => {});
            try {
                socket.end(JSON.stringify({ protocol: 'rsm-seat-daemon-v1', name, status: options.status?.() ?? null }) + '\n');
            } catch {
                socket.destroy();
            }
        });
        server.on('error', (error) => {
            attempting = false;
            if (owned) {
                console.error(`[SeatDaemon:${name}] owner socket failed; exiting`, error);
                process.exit(1);
            }
            const state = (error as NodeJS.ErrnoException).code === 'EADDRINUSE' ? 'follower-or-collision' : 'listen-error';
            console.error(`[SeatDaemon:${name}] ${state} pid=${process.pid}: ${error.message}`);
        });
        server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
            owned = true;
            attempting = false;
            server.unref();
            console.error(`[SeatDaemon:${name}] owner pid=${process.pid}`);
            try {
                start();
            } catch (error) {
                // No running daemon may survive the lock that protects it.
                console.error(`[SeatDaemon:${name}] startup failed; exiting`, error);
                process.exit(1);
            }
        });
    };
    attempt();
    const retry = setInterval(attempt, options.retryMs ?? 30_000);
    retry.unref();
}

/** Read the owner's live status, or return null if no compatible owner answers. */
export function readSeatDaemonStatus<T>(name: string, options: { port?: number; timeoutMs?: number } = {}): Promise<T | null> {
    const port = options.port ?? seatDaemonPort(name);
    if (!port) return Promise.resolve(null);
    return new Promise(resolve => {
        const socket = net.createConnection({ host: '127.0.0.1', port });
        let data = '';
        let settled = false;
        const deadline = setTimeout(() => finish(null), options.timeoutMs ?? 500);
        const finish = (value: T | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(deadline);
            socket.destroy();
            resolve(value);
        };
        socket.setTimeout(options.timeoutMs ?? 500, () => finish(null));
        socket.on('error', () => finish(null));
        socket.on('data', chunk => {
            data += chunk.toString();
            if (data.length > 65536) return finish(null);
            if (!data.includes('\n')) return;
            try {
                const response = JSON.parse(data.slice(0, data.indexOf('\n')));
                finish(response.protocol === 'rsm-seat-daemon-v1' && response.name === name ? response.status as T : null);
            } catch { finish(null); }
        });
        socket.on('end', () => finish(null));
    });
}
