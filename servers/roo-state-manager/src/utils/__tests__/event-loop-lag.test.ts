/**
 * Event-loop lag monitor: a stall of the thread is read by any monitor that
 * was running while it happened, and by none started after it.
 *
 * Real timers: the stall is a synchronous busy wait, which no callback can
 * run through.
 */

import { describe, test, expect, vi } from 'vitest';
import { startEventLoopLagMonitor } from '../event-loop-lag.js';

/** Blocks the event loop synchronously for `ms`. */
function blockLoopFor(ms: number): void {
    const end = performance.now() + ms;
    while (performance.now() < end) { /* busy */ }
}

/** Real time for the 200 ms heartbeat to tick at least once. */
const untilHeartbeatTicks = () => new Promise<void>((resolve) => setTimeout(resolve, 250));

describe('startEventLoopLagMonitor', () => {
    test('answers a small value when the loop was never blocked', async () => {
        const monitor = startEventLoopLagMonitor();
        await untilHeartbeatTicks();

        expect(monitor.read()).toBeLessThan(200);
    });

    test('a stall still under way is folded into the reading', () => {
        const monitor = startEventLoopLagMonitor();
        blockLoopFor(600);

        expect(monitor.read()).toBeGreaterThanOrEqual(300);
    });

    test('a stall that ended before the reading is reported once the heartbeat has resumed', async () => {
        const monitor = startEventLoopLagMonitor();
        blockLoopFor(600);
        await untilHeartbeatTicks();

        expect(monitor.read()).toBeGreaterThanOrEqual(300);
    });

    test('a monitor started after the stall does not report it', async () => {
        blockLoopFor(600);
        await untilHeartbeatTicks();
        const monitor = startEventLoopLagMonitor();
        await untilHeartbeatTicks();

        expect(monitor.read()).toBeLessThan(200);
    });

    test('the reading is an integer number of milliseconds', async () => {
        const monitor = startEventLoopLagMonitor();
        await untilHeartbeatTicks();
        const reading = monitor.read();

        expect(Number.isInteger(reading)).toBe(true);
        expect(reading).toBeGreaterThanOrEqual(0);
    });

    test('a heartbeat started long after the module was loaded does not read the loading time as a stall', async () => {
        // A fresh copy: its heartbeat has not started yet, as in a process whose
        // first tool call comes seconds after its modules were evaluated.
        vi.resetModules();
        const fresh = await import('../event-loop-lag.js');
        await new Promise<void>((resolve) => setTimeout(resolve, 1_200));

        const monitor = fresh.startEventLoopLagMonitor();
        await untilHeartbeatTicks();

        expect(monitor.read()).toBeLessThan(200);
    });
});
