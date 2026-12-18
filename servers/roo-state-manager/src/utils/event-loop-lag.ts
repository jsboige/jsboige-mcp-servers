/**
 * @module utils/event-loop-lag
 *
 * Longest stall of the event loop since a monitor started. An `elapsed`
 * measured inside a handler cannot see the time a request spent waiting in
 * the stdin pipe or behind another callback; the heartbeat can.
 */

const HEARTBEAT_MS = 200;
/** Timer resolution: a heartbeat this late is not a stall. */
const SLACK_MS = 20;
/** Stalls are kept this long, for a monitor that reads late. */
const RETENTION_MS = 10 * 60 * 1000;

export interface EventLoopLagMonitor {
    /** Longest stall in ms since the monitor started, a stall still under way included. */
    read(): number;
}

const stalls: Array<{ at: number; lagMs: number }> = [];
/** Set when the heartbeat starts: a heartbeat reads stalls since it started, never since the module was loaded. */
let lastTickAt = 0;
let heartbeatStarted = false;

function startHeartbeat(): void {
    heartbeatStarted = true;
    lastTickAt = performance.now();
    const timer = setInterval(() => {
        const now = performance.now();
        const lagMs = now - lastTickAt - HEARTBEAT_MS - SLACK_MS;
        lastTickAt = now;
        if (lagMs > 0) stalls.push({ at: now, lagMs });
        while (stalls.length > 0 && now - stalls[0].at > RETENTION_MS) stalls.shift();
    }, HEARTBEAT_MS);
    // A heartbeat is never what keeps a process alive.
    if (typeof timer.unref === 'function') {
        timer.unref();
    }
}

export function startEventLoopLagMonitor(): EventLoopLagMonitor {
    if (!heartbeatStarted) startHeartbeat();
    const startedAt = performance.now();
    return {
        read(): number {
            const now = performance.now();
            let max = now - lastTickAt - HEARTBEAT_MS - SLACK_MS;
            for (let i = stalls.length - 1; i >= 0 && stalls[i].at >= startedAt; i--) {
                if (stalls[i].lagMs > max) max = stalls[i].lagMs;
            }
            return Math.max(0, Math.round(max));
        },
    };
}
