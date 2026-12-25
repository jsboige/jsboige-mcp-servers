/**
 * #5326 — creation path with the real APPLY_SCRIPT and a real installer process.
 * The "absent or present" branch is not mocked: the task name is unique, so the
 * Task Scheduler really answers "absent".
 *
 * Nothing is registered on the machine: the fixture installer only drops a marker
 * file next to itself (in the OS temp directory), one per kind of run.
 *
 * Windows only (the CI vitest matrix runs on ubuntu, where this is skipped). The
 * real executor is taken through importActual — see the p1a-real suite for why.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SchtasksConfigService, type SchtaskConfig } from '../SchtasksConfigService';
import { resolveSchtasksInterpreter } from '../SchtasksFleetManifest';

vi.mock('@vibesync/core/utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const isWindows = process.platform === 'win32';
const isElevated =
  isWindows &&
  String(
    spawnSync('powershell.exe', [
      '-NoProfile',
      '-Command',
      '([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)',
    ]).stdout,
  ).trim() === 'True';

const FIXTURE_INSTALLER = [
  'param([switch]$DryRun)',
  "$kind = if ($DryRun) { 'dry-run' } else { 'install' }",
  'Set-Content -LiteralPath (Join-Path $PSScriptRoot "$kind.marker") -Value $kind',
  'exit 0',
  '',
].join('\n');

describe.skipIf(!isWindows)('SchtasksConfigService — real creation path (#5326)', () => {
  let root: string;
  let installer: string;
  let taskName: string;
  let fixtureTask: SchtaskConfig;

  const ran = (kind: 'dry-run' | 'install') => fs.existsSync(path.join(root, 'scripts', `${kind}.marker`));

  async function newService(runLevel: 'Highest' | 'Limited'): Promise<SchtasksConfigService> {
    fs.writeFileSync(
      path.join(root, 'scripts', 'scheduling', 'fleet-schtasks.json'),
      JSON.stringify({
        version: 1,
        tasks: {
          [taskName]: {
            installer: 'scripts/install-fixture-schtask.ps1',
            runLevel,
            requiresElevation: runLevel === 'Highest',
            dryRunArgs: ['-DryRun'],
          },
        },
      }),
    );
    const { PowerShellExecutor: RealExecutor } = await vi.importActual<
      typeof import('../PowerShellExecutor.js')
    >('../PowerShellExecutor.js');
    const executor = new RealExecutor({ powershellPath: resolveSchtasksInterpreter(), roosyncBasePath: root });
    return new SchtasksConfigService(executor, undefined, root);
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'schtasks-fleet-real-'));
    fs.mkdirSync(path.join(root, 'scripts', 'scheduling'), { recursive: true });
    installer = path.join(root, 'scripts', 'install-fixture-schtask.ps1');
    fs.writeFileSync(installer, FIXTURE_INSTALLER);
    taskName = `Claude-5326-Absent-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    fixtureTask = { taskName, taskPath: '\\', execute: 'wscript.exe', arguments: '//B fixture.vbs', state: 'Ready' };
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.skipIf(isElevated)(
    'absent Highest task without elevation fails with the exact command to run (criterion 2)',
    async () => {
      const service = await newService('Highest');

      const result = await service.apply([fixtureTask], false, { createMissing: true });

      const interpreter = path.win32.basename(resolveSchtasksInterpreter()).replace(/\.exe$/i, '');
      expect(result.success, JSON.stringify(result)).toBe(false);
      expect(result.created).toBe(0);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toContain(`${interpreter} -ExecutionPolicy Bypass -File "${installer}"`);
      expect(result.errors[0]).toContain('requires elevation');
      expect(ran('dry-run')).toBe(true);
      expect(ran('install')).toBe(false);
    },
    60_000,
  );

  it(
    'apply dry-run on an absent Limited task reports would create and installs nothing',
    async () => {
      const service = await newService('Limited');

      const result = await service.apply([fixtureTask], true, { createMissing: true });

      expect(result.success, JSON.stringify(result)).toBe(true);
      expect(result.created).toBe(1);
      expect(ran('dry-run')).toBe(true);
      expect(ran('install')).toBe(false);
    },
    60_000,
  );

  it(
    'an installer that registers nothing is a failure, not a created task',
    async () => {
      const service = await newService('Limited');

      const result = await service.apply([fixtureTask], false, { createMissing: true });

      expect(ran('install')).toBe(true);
      expect(result.success, JSON.stringify(result)).toBe(false);
      expect(result.created).toBe(0);
      expect(result.errors[0]).toContain('still missing');
    },
    60_000,
  );
});
