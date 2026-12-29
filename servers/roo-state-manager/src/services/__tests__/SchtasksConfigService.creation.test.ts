/**
 * #5326 — apply() creates a missing task by running the installer the fleet
 * manifest names. The executor is scripted (runs on every OS); the manifest and
 * the installer files are real, under the OS temp directory.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SchtasksConfigService, type SchtaskConfig } from '../SchtasksConfigService';
import { resolveFleetRoot } from '../SchtasksFleetManifest';

vi.mock('@vibesync/core/utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const INSTALLER = 'scripts/install-fixture-schtask.ps1';

const task = (taskName: string): SchtaskConfig => ({
  taskName,
  taskPath: '\\',
  execute: 'pwsh.exe',
  arguments: '-File source.ps1',
  workingDirectory: '',
  state: 'Ready',
});

const entry = (over: Record<string, unknown> = {}) => ({
  installer: INSTALLER,
  runLevel: 'Limited',
  requiresElevation: false,
  dryRunArgs: ['-DryRun'],
  installArgs: ['-Install'],
  ...over,
});

const ok = (stdout: string) => ({ success: true, stdout, stderr: '', exitCode: 0, executionTime: 1 });
const missing = (elevated = false) => ({ action: 'missing', elevated });
const present = (over: Record<string, unknown> = {}) => ({ action: 'would-skip', runLevel: 'Limited', ...over });

describe('SchtasksConfigService — creation from the fleet manifest (#5326)', () => {
  let root: string;
  let installer: string;
  /** One entry per read of the machine, in order */
  let probes: Array<Record<string, unknown>>;
  let probeArgs: string[][];
  let installerArgs: string[][];
  let installerResult: (args: string[]) => ReturnType<typeof ok>;
  let service: SchtasksConfigService;

  const writeManifest = (tasks: Record<string, unknown>) => {
    fs.writeFileSync(path.join(root, 'scripts', 'scheduling', 'fleet-schtasks.json'), JSON.stringify({ version: 1, tasks }));
  };
  const command = () => `-ExecutionPolicy Bypass -File "${installer}" -Install`;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'schtasks-fleet-'));
    fs.mkdirSync(path.join(root, 'scripts', 'scheduling'), { recursive: true });
    installer = path.resolve(root, INSTALLER);
    fs.writeFileSync(installer, 'param([switch]$DryRun, [switch]$Install)\n');
    probes = [];
    probeArgs = [];
    installerArgs = [];
    installerResult = () => ok('done');
    const executor = {
      executeScript: vi.fn(async (script: string, args: string[]) => {
        if (path.basename(script) !== 'apply-schtasks.ps1') {
          installerArgs.push(args);
          return installerResult(args);
        }
        probeArgs.push(args);
        const taskName = args[args.indexOf('-TaskName') + 1];
        return ok(JSON.stringify({ taskName, ...probes.shift() }));
      }),
    } as any;
    service = new SchtasksConfigService(executor, undefined, root);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('runs no installer unless creation is requested', async () => {
    writeManifest({ 'Claude-Fixture': entry() });
    probes = [missing(true)];

    const result = await service.apply([task('Claude-Fixture')]);

    expect(installerArgs).toEqual([]);
    expect(result).toMatchObject({ success: false, created: 0, missing: ['Claude-Fixture'] });
  });

  it('keeps the missing report when there is no manifest', async () => {
    probes = [missing()];

    const result = await service.apply([task('Claude-Fixture')], false, { createMissing: true });

    expect(result.missing).toEqual(['Claude-Fixture']);
    expect(result.success).toBe(false);
    expect(result.errors).toEqual([]);
    expect(installerArgs).toEqual([]);
  });

  it('keeps the missing report for a task the manifest does not list', async () => {
    writeManifest({ 'Claude-Other': entry() });
    probes = [missing()];

    const result = await service.apply([task('Claude-Fixture')], false, { createMissing: true });

    expect(result.missing).toEqual(['Claude-Fixture']);
    expect(installerArgs).toEqual([]);
  });

  it('apply dry-run runs the installer dry run only and reports would create', async () => {
    writeManifest({ 'Claude-Fixture': entry() });
    probes = [missing()];

    const result = await service.apply([task('Claude-Fixture')], true, { createMissing: true });

    expect(installerArgs).toEqual([['-DryRun']]);
    expect(result).toMatchObject({ success: true, created: 1, dryRun: true });
    expect(result.changes[0].details).toContain('would create');
    expect(result.changes[0].details).toContain(command());
  });

  it('runs dry run then install, reads the task back and counts it as created', async () => {
    writeManifest({ 'claude-fixture': entry() }); // task names are case-insensitive
    probes = [missing(), present()];

    const result = await service.apply([task('Claude-Fixture')], false, { createMissing: true });

    expect(installerArgs).toEqual([['-DryRun'], ['-Install']]);
    expect(result).toMatchObject({ success: true, created: 1, modified: 0 });
    expect(result.changes[0]).toEqual({ taskName: 'Claude-Fixture', action: 'created', details: `created by ${INSTALLER}` });
    expect(probeArgs[1]).toContain('-DryRun'); // the read-back writes nothing
  });

  it('keeps the installer definition and names what differs from the source', async () => {
    writeManifest({ 'Claude-Fixture': entry() });
    probes = [missing(), present({ action: 'would-update', changes: ["execute: 'a' -> 'b'", 'arguments updated'] })];

    const result = await service.apply([task('Claude-Fixture')], false, { createMissing: true });

    expect(result).toMatchObject({ success: true, created: 1, modified: 0 });
    expect(result.changes[0].details).toContain("differs from the source inventory on execute, arguments (installer's values kept)");
  });

  it.each([
    ['real apply', false],
    ['dry-run', true],
  ])('%s: elevation required and not elevated fails with the command, installer not run', async (_label, dryRun) => {
    writeManifest({ 'Claude-Fixture': entry({ runLevel: 'Highest', requiresElevation: true }) });
    probes = [missing(false)];

    const result = await service.apply([task('Claude-Fixture')], dryRun, { createMissing: true });

    expect(installerArgs).toEqual([['-DryRun']]);
    expect(result).toMatchObject({ success: false, created: 0, missing: [] });
    expect(result.errors[0]).toContain('requires elevation');
    expect(result.errors[0]).toContain(command());
  });

  it('a Highest entry needs elevation even if requiresElevation says false', async () => {
    writeManifest({ 'Claude-Fixture': entry({ runLevel: 'Highest', requiresElevation: false }) });
    probes = [missing(false)];

    const result = await service.apply([task('Claude-Fixture')], false, { createMissing: true });

    expect(installerArgs).toEqual([['-DryRun']]);
    expect(result.success).toBe(false);
  });

  it('runs a Highest installer when the process is elevated', async () => {
    writeManifest({ 'Claude-Fixture': entry({ runLevel: 'Highest', requiresElevation: true }) });
    probes = [missing(true), present({ runLevel: 'Highest' })];

    const result = await service.apply([task('Claude-Fixture')], false, { createMissing: true });

    expect(installerArgs).toEqual([['-DryRun'], ['-Install']]);
    expect(result).toMatchObject({ success: true, created: 1 });
  });

  it('fails when a Highest installer registered a Limited task', async () => {
    writeManifest({ 'Claude-Fixture': entry({ runLevel: 'Highest', requiresElevation: true }) });
    probes = [missing(true), present({ runLevel: 'Limited' })];

    const result = await service.apply([task('Claude-Fixture')], false, { createMissing: true });

    expect(result).toMatchObject({ success: false, created: 0 });
    expect(result.errors[0]).toContain('RunLevel Limited');
  });

  it('a failing dry run is an error and the installer is not run', async () => {
    writeManifest({ 'Claude-Fixture': entry() });
    probes = [missing()];
    installerResult = () => ({ success: false, stdout: 'pwsh is required', stderr: '', exitCode: 1, executionTime: 1 });

    const result = await service.apply([task('Claude-Fixture')], false, { createMissing: true });

    expect(installerArgs).toEqual([['-DryRun']]);
    expect(result.success).toBe(false);
    expect(result.errors[0]).toContain('dry run failed (exit 1: pwsh is required)');
  });

  it.each([
    ['the installer declares no such switch', 'param([switch]$Install)\n# [switch]$DryRun\n', ['-DryRun']],
    ['WhatIf without SupportsShouldProcess', 'param([switch]$Install)\n', ['-WhatIf']],
    ['no dry-run argument', 'param([switch]$DryRun)\n', []],
  ])('runs nothing when %s', async (_label, script, dryRunArgs) => {
    fs.writeFileSync(installer, script);
    writeManifest({ 'Claude-Fixture': entry({ dryRunArgs }) });
    probes = [missing()];

    const result = await service.apply([task('Claude-Fixture')], false, { createMissing: true });

    expect(installerArgs).toEqual([]);
    expect(result.success).toBe(false);
    expect(result.errors[0]).toContain('installer not run');
  });

  it('fails when the installer exits 0 but the task is still missing', async () => {
    writeManifest({ 'Claude-Fixture': entry() });
    probes = [missing(), missing()];

    const result = await service.apply([task('Claude-Fixture')], false, { createMissing: true });

    expect(result).toMatchObject({ success: false, created: 0 });
    expect(result.errors[0]).toContain('still missing');
  });

  it('reads a sibling task of the same installer without rewriting it', async () => {
    writeManifest({ 'Claude-Fixture': entry(), 'Claude-Fixture-Fast': entry() });
    probes = [missing(), present(), present({ action: 'would-update', changes: ['arguments updated'] })];

    const result = await service.apply([task('Claude-Fixture'), task('Claude-Fixture-Fast')], false, { createMissing: true });

    expect(installerArgs).toEqual([['-DryRun'], ['-Install']]);
    expect(result).toMatchObject({ success: true, created: 2, modified: 0 });
    expect(probeArgs[2]).toContain('-DryRun');
  });

  it('a later apply leaves a listed task definition to its installer', async () => {
    writeManifest({ 'Claude-Fixture': entry() });
    probes = [{ action: 'skipped', kept: ["execute: 'a' -> 'b'", 'arguments updated'] }];

    const result = await service.apply([task('Claude-Fixture')], false, { createMissing: true });

    expect(probeArgs[0]).toContain('-KeepAction');
    expect(installerArgs).toEqual([]);
    expect(result).toMatchObject({ success: true, created: 0, modified: 0, skipped: 1 });
    expect(result.changes[0].kept).toEqual(['execute', 'arguments']);
    expect(result.changes[0].details).toBe(
      `differs from the source inventory on execute, arguments (${INSTALLER} owns this definition, kept)`,
    );
  });

  it('protects a listed task even when creation is not requested', async () => {
    writeManifest({ 'Claude-Fixture': entry() });
    probes = [{ action: 'skipped', kept: [] }];

    const result = await service.apply([task('Claude-Fixture')]);

    expect(probeArgs[0]).toContain('-KeepAction');
    expect(result.changes[0]).toEqual({ taskName: 'Claude-Fixture', action: 'skipped', details: undefined });
  });

  it('a task the manifest does not list is still updated from the source', async () => {
    writeManifest({ 'Claude-Other': entry() });
    probes = [{ action: 'updated', changes: ['arguments updated'] }];

    const result = await service.apply([task('Claude-Fixture')], false, { createMissing: true });

    expect(probeArgs[0]).not.toContain('-KeepAction');
    expect(result).toMatchObject({ success: true, modified: 1 });
  });

  it('reports an invisible task as such, not as missing, and runs no installer', async () => {
    writeManifest({ 'Claude-Fixture': entry() });
    probes = [{ action: 'invisible', elevated: false }];

    const result = await service.apply([task('Claude-Fixture')], false, { createMissing: true });

    expect(installerArgs).toEqual([]);
    expect(result).toMatchObject({ success: false, missing: [] });
    expect(result.errors[0]).toContain('not visible without elevation');
    expect(result.errors[0]).toContain(command());
  });

  it('does not read a broken manifest as an empty one', async () => {
    fs.writeFileSync(path.join(root, 'scripts', 'scheduling', 'fleet-schtasks.json'), '{ broken');
    probes = [missing()];

    const result = await service.apply([task('Claude-Fixture')], false, { createMissing: true });

    expect(result).toMatchObject({ success: false, missing: [] });
    expect(result.errors).toHaveLength(1);
    expect(installerArgs).toEqual([]);
  });
});

describe('resolveFleetRoot — installers never come from the working directory (#5326)', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'schtasks-root-'));
    vi.stubEnv('ROO_EXTENSIONS_PATH', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('walks up from the module to the checkout that holds the manifest', () => {
    const moduleDir = path.join(root, 'mcps', 'build', 'services');
    fs.mkdirSync(moduleDir, { recursive: true });
    fs.mkdirSync(path.join(root, 'scripts', 'scheduling'), { recursive: true });
    fs.writeFileSync(path.join(root, 'scripts', 'scheduling', 'fleet-schtasks.json'), '{}');

    expect(resolveFleetRoot(moduleDir)).toBe(root);
  });

  it('finds nothing when no folder above the module has the manifest', () => {
    expect(resolveFleetRoot(root)).toBeUndefined();
  });

  it('honours ROO_EXTENSIONS_PATH', () => {
    vi.stubEnv('ROO_EXTENSIONS_PATH', root);

    expect(resolveFleetRoot(os.tmpdir())).toBe(root);
  });
});
