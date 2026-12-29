/**
 * #5326 — the real collect script, zero mocks, against the real machine.
 *
 * Every other collect test hands the service a mock executor, so the script it
 * writes was never parsed by PowerShell. It did not parse: the filter held a
 * statement list inside parentheses, `collect()` threw "PowerShell collect
 * failed" on every seat, and the `schtasks` inventory never reached a package.
 *
 * This file runs the real thing: the real PowerShellExecutor spawns the real
 * script on the real Task Scheduler. Read-only by construction — Get-ScheduledTask
 * and ConvertTo-Json only, nothing is registered, changed or removed.
 *
 * Same DI seam as SchtasksConfigService.p1a-real.test.ts (the global setup
 * mocks the executor for every file; `vi.importActual` always returns the real
 * module, and the constructor accepts an injected executor). The executor is
 * pinned to powershell.exe: Windows PowerShell 5.1 is universal on the fleet.
 *
 * `Get-ScheduledTask` exists on Windows only, so on any other platform the file
 * is skipped.
 */
import { describe, it, expect, vi } from 'vitest';
import { SchtasksConfigService } from '../SchtasksConfigService';

vi.mock('@vibesync/core/utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

async function newServiceWithRealExecutor(): Promise<SchtasksConfigService> {
  const { PowerShellExecutor: RealExecutor } = await vi.importActual<
    typeof import('../PowerShellExecutor.js')
  >('../PowerShellExecutor.js');
  return new SchtasksConfigService(new RealExecutor({ powershellPath: 'powershell.exe' }));
}

describe.skipIf(process.platform !== 'win32')('SchtasksConfigService — real collect script (#5326)', () => {
  it(
    'collect() runs the real script and returns the inventory instead of throwing',
    async () => {
      const service = await newServiceWithRealExecutor(); // real PowerShellExecutor, injected

      const result = await service.collect();

      // Before the fix this rejected with "PowerShell collect failed" (ParserError).
      expect(Array.isArray(result.tasks)).toBe(true);
      expect(result.count).toBe(result.tasks.length);
      expect(result.filterPattern).toBe('Claude-*,Roo-*,RooSync-*');
      // Only the fleet families, never a Microsoft task
      for (const task of result.tasks) {
        expect(task.taskPath).not.toMatch(/^\\Microsoft\\/);
      }
    },
    60_000,
  );

  it(
    'collect() honours a custom filter (the patterns are the only thing injected)',
    async () => {
      const service = await newServiceWithRealExecutor();

      // Deliberately absurd name: cannot exist on any machine, no wildcard metacharacter
      const result = await service.collect(['Claude-CollectReal-Absent-Fixture-DeadBeef-*']);

      expect(result.tasks).toEqual([]);
      expect(result.count).toBe(0);
    },
    60_000,
  );
});
