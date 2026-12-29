/**
 * SchtasksConfigService - Collect and apply Windows Scheduled Tasks declaratively
 *
 * Issue #2408 - Target schtasks pour roosync_config (VibeSync Phase 2)
 *
 * Provides collect (inventory), apply (idempotent update), and diff capabilities
 * for Windows scheduled tasks matching project patterns (Claude-*, Roo-*, RooSync-*).
 *
 * Issue #5326 - apply creates a missing task by running the installer that the
 * fleet manifest names for it (see SchtasksFleetManifest). It never builds a task
 * itself, never elevates and never lowers a run level. A task the manifest lists
 * keeps its installer's action on every later apply; only its enabled state follows
 * the source inventory.
 *
 * Reuses PowerShellExecutor for PowerShell execution.
 * @module SchtasksConfigService
 * @version 1.0.0
 */

import path from 'path';
import os from 'os';
import fs from 'fs';
import { PowerShellExecutor } from './PowerShellExecutor.js';
import { ConfigNormalizationService } from './ConfigNormalizationService.js';
import {
  FLEET_SCHTASKS_MANIFEST,
  findFleetSchtaskEntry,
  formatInstallCommand,
  resolveFleetRoot,
  resolveSchtasksInterpreter,
  unsafeDryRunReason,
  type FleetSchtaskEntry,
} from './SchtasksFleetManifest.js';
import { createLogger, type Logger } from '@vibesync/core/utils/logger';

/**
 * Represents a single scheduled task's declarative config
 */
export interface SchtaskConfig {
  /** Task name (e.g. "Claude-Worker") */
  taskName: string;
  /** Task path (e.g. "\" for root) */
  taskPath: string;
  /** Executable path */
  execute: string;
  /** Arguments string */
  arguments: string;
  /** Working directory */
  workingDirectory?: string;
  /** Enabled state */
  state: 'Ready' | 'Disabled' | 'Running' | 'Queued';
  /** Trigger description (human-readable) */
  triggers?: SchtaskTrigger[];
  /** Principal info */
  principal?: {
    userId?: string;
    logonType?: string;
    runLevel?: string;
  };
  /** Description */
  description?: string;
}

/**
 * Simplified trigger representation
 */
export interface SchtaskTrigger {
  /** Trigger type */
  type: 'Time' | 'Calendar' | 'Boot' | 'Logon' | 'Idle' | 'Registration';
  /** Human-readable schedule (e.g. "Every 60 min from 00:30") */
  schedule: string;
  /** Enabled state */
  enabled: boolean;
}

/**
 * Result of collect operation
 */
export interface SchtasksCollectResult {
  /** Machine ID that was collected */
  machineId: string;
  /** Timestamp of collection */
  timestamp: string;
  /** Collected tasks */
  tasks: SchtaskConfig[];
  /** Filter pattern used */
  filterPattern: string;
  /** Task count */
  count: number;
}

/**
 * Result of apply operation
 */
export interface SchtasksApplyResult {
  /** Number of tasks processed */
  processed: number;
  /** Number of tasks modified */
  modified: number;
  /** Number of tasks skipped (already matching) */
  skipped: number;
  /** Number of tasks created by their installer (#5326); in a dry-run, that would be */
  created: number;
  /**
   * #2406 P1-a — names of tasks ABSENT from the machine and not listed in the
   * fleet manifest, so not creatable; an apply that hits any of these is NOT a
   * success. A listed task that cannot be created is reported in `errors`.
   */
  missing: string[];
  /**
   * #2406 P1-a — false when any task is missing or errored. No silent success:
   * the caller (ConfigSharingService → roosync_config) fails loudly on false.
   */
  success: boolean;
  /**
   * #2406 P1-a — true when produced by a dry-run. In that case the counters
   * describe what WOULD happen (modified = would-update, skipped = would-skip),
   * computed against the real machine state.
   */
  dryRun: boolean;
  /** Errors encountered */
  errors: string[];
  /** Detailed changes */
  changes: SchtasksChange[];
}

export interface SchtasksChange {
  taskName: string;
  action: 'created' | 'updated' | 'skipped' | 'missing' | 'error';
  details?: string;
  /** #5326 — action fields that differ from the source and were left to the task's installer */
  kept?: string[];
}

/** What APPLY_SCRIPT found for one task */
interface TaskProbe {
  taskName: string;
  /** 'invisible' = exists, but this token may not read it */
  action: 'updated' | 'skipped' | 'missing' | 'invisible' | 'error';
  details?: string;
  /** The script's own action word; absent when its output could not be parsed */
  reported?: string;
  changes?: string[];
  /** Differences the script was told to leave alone (-KeepAction) */
  kept?: string[];
  elevated?: boolean;
  runLevel?: string;
}

/**
 * PowerShell script to apply a single task configuration
 * Uses Set-ScheduledTask for idempotent updates (preserves triggers and principal)
 */
const APPLY_SCRIPT = `
param(
    [string]$TaskName,
    [string]$Execute,
    [string]$Arguments,
    [string]$WorkingDirectory,
    [string]$State,
    [switch]$DryRun,
    [switch]$KeepAction
)
$ErrorActionPreference = 'Stop'

try {
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue

    if ($null -eq $existing) {
        # #5326 — a task this token may not read (typically RunLevel Highest seen
        # from a non-elevated process) comes back empty too. The Task Scheduler COM
        # object tells the two apart by HRESULT, whatever the display language:
        # 0x80070002 = absent, 0x80070005 = exists but access denied.
        $hresult = 0
        try {
            $scheduler = New-Object -ComObject 'Schedule.Service'
            $scheduler.Connect()
            $null = $scheduler.GetFolder('\\').GetTask($TaskName)
        } catch {
            $hresult = $_.Exception.GetBaseException().HResult
        }
        $elevated = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

        # #2406 P1-a: emitted identically in dry-run and real apply — the machine
        # state is READ either way; the caller creates the task or fails.
        if ($hresult -eq -2147024894) {
            @{ action = 'missing'; taskName = $TaskName; elevated = $elevated } | ConvertTo-Json -Compress
        } elseif ($hresult -eq 0 -or $hresult -eq -2147024891) {
            @{ action = 'invisible'; taskName = $TaskName; elevated = $elevated } | ConvertTo-Json -Compress
        } else {
            @{ action = 'error'; taskName = $TaskName; error = ('Cannot tell whether the task exists (Schedule.Service HRESULT 0x{0:X8})' -f $hresult) } | ConvertTo-Json -Compress
        }
        exit 0
    }

    $currentExe = $existing.Actions[0].Execute
    $currentArgs = $existing.Actions[0].Arguments
    $currentWd = $existing.Actions[0].WorkingDirectory

    $needsUpdate = $false
    $changes = @()

    if ($currentExe -ne $Execute) {
        $needsUpdate = $true
        $changes += "execute: '$currentExe' -> '$Execute'"
    }

    if ($Arguments -and $currentArgs -ne $Arguments) {
        $needsUpdate = $true
        $changes += "arguments updated"
    }

    if ($WorkingDirectory -and $currentWd -ne $WorkingDirectory) {
        $needsUpdate = $true
        $changes += "workingDirectory updated"
    }

    # #5326 — the action of a task its installer owns is reported, never rewritten
    $kept = @()
    if ($KeepAction) {
        $kept = $changes
        $changes = @()
        $needsUpdate = $false
    }

    $stateChange = $null
    if ($State -eq 'Disabled' -and $existing.State -ne 'Disabled') {
        $stateChange = 'state: disabled'
    } elseif ($State -eq 'Ready' -and $existing.State -eq 'Disabled') {
        $stateChange = 'state: enabled'
    }

    # #2406 P1-a — dry-run is a PURE READ: the same comparison runs, the mutations
    # (Set-/Enable-/Disable-ScheduledTask) are skipped, the planned action is emitted.
    if ($DryRun) {
        if ($needsUpdate -or $null -ne $stateChange) {
            $planned = @($changes)
            if ($null -ne $stateChange) { $planned += $stateChange }
            @{ action = 'would-update'; taskName = $TaskName; changes = $planned; kept = $kept; runLevel = "$($existing.Principal.RunLevel)" } | ConvertTo-Json -Compress
        } else {
            @{ action = 'would-skip'; taskName = $TaskName; kept = $kept; runLevel = "$($existing.Principal.RunLevel)" } | ConvertTo-Json -Compress
        }
        exit 0
    }

    if ($needsUpdate) {
        $action = New-ScheduledTaskAction -Execute $Execute -Argument $Arguments -WorkingDirectory $WorkingDirectory
        Set-ScheduledTask -TaskName $TaskName -Action $action
        @{ action = 'updated'; taskName = $TaskName; changes = $changes } | ConvertTo-Json -Compress
    } elseif ($null -ne $stateChange) {
        if ($stateChange -eq 'state: disabled') {
            Disable-ScheduledTask -TaskName $TaskName
        } else {
            Enable-ScheduledTask -TaskName $TaskName
        }
        @{ action = 'updated'; taskName = $TaskName; changes = @($stateChange); kept = $kept } | ConvertTo-Json -Compress
    } else {
        @{ action = 'skipped'; taskName = $TaskName; kept = $kept } | ConvertTo-Json -Compress
    }
} catch {
    @{ action = 'error'; taskName = $TaskName; error = $_.Exception.Message } | ConvertTo-Json -Compress
}
`;

/**
 * Default filter patterns for project scheduled tasks
 */
const DEFAULT_FILTER_PATTERNS = ['Claude-*', 'Roo-*', 'RooSync-*'];

/**
 * The script the collect pass runs on the machine. Written to a temp file for
 * PowerShellExecutor; uses the native PowerShell -like operator for glob
 * matching (no regex injection).
 *
 * #5326 — the filter used to read `($t = $_; $filterPatterns | ...)`: a
 * statement list inside parentheses, which is not an expression. PowerShell
 * refuses to PARSE it (Windows PowerShell 5.1 and 7 alike), so collect() always
 * threw, the inventory file was never written and no package could carry
 * `schtasks/schtasks-inventory.json`. `$t` is now assigned as its own
 * statement inside the script block.
 *
 * Exported for the parse guard in SchtasksConfigService.collect-script.test.ts.
 */
export function buildCollectScript(patterns: string[]): string {
  return `
$ErrorActionPreference = 'Stop'
$filterPatterns = @(${patterns.map(p => `'${p}'`).join(', ')})

$allTasks = Get-ScheduledTask | Where-Object {
    $t = $_
    $_.TaskPath -notlike '\\Microsoft\\*' -and
    (@($filterPatterns | Where-Object { $t.TaskName -like $_ }).Count -gt 0)
}

$results = @()
foreach ($task in $allTasks) {
    $action = $task.Actions | Select-Object -First 1
    $taskInfo = [ordered]@{
        taskName = $task.TaskName
        taskPath = $task.TaskPath
        execute = if ($action) { $action.Execute } else { '' }
        arguments = if ($action) { $action.Arguments } else { '' }
        workingDirectory = if ($action) { $action.WorkingDirectory } else { '' }
        state = $task.State.ToString()
        description = $task.Description
    }
    $results += $taskInfo
}

if ($results.Count -eq 0) { Write-Output '[]' } else { $results | ConvertTo-Json -Depth 5 -Compress }
`;
}

export class SchtasksConfigService {
  private logger: Logger;
  private executor: PowerShellExecutor;
  private normalizer: ConfigNormalizationService;
  private interpreter: string;
  private rooRoot: string | undefined;

  constructor(executor?: PowerShellExecutor, normalizer?: ConfigNormalizationService, rooRoot?: string) {
    this.logger = createLogger('SchtasksConfigService');
    this.interpreter = resolveSchtasksInterpreter();
    this.executor = executor ?? new PowerShellExecutor({ powershellPath: this.interpreter });
    // #5326 — where the fleet manifest and its installers are read from
    this.rooRoot = rooRoot ?? resolveFleetRoot();
    // #2406 P1-c — portabilité : collect templatise les chemins (→ %ROO_ROOT% /
    // %USERPROFILE%), apply les développe vers les chemins de la machine locale.
    // Injectable pour tester un contexte D:\ → C:\ sans dépendre du poste.
    this.normalizer = normalizer ?? new ConfigNormalizationService();
  }

  /**
   * Collect scheduled tasks matching project patterns
   *
   * @param filterPatterns - Glob patterns for task names (default: Claude-*, Roo-*, RooSync-*)
   * @returns Collected task configurations
   */
  public async collect(filterPatterns?: string[]): Promise<SchtasksCollectResult> {
    const patterns = filterPatterns ?? DEFAULT_FILTER_PATTERNS;
    this.logger.info('Collecting scheduled tasks', { patterns });

    const scriptContent = buildCollectScript(patterns);

    // #2406 P1-a — mkdtempSync, pas Date.now() : un horodatage ms n'est pas
    // unique sous concurrence (deux workers de test — ou deux process RSM sur
    // une machine — tombant sur la même ms partagent le dossier, et le rmSync
    // du finally de l'un supprime le script de l'autre en plein spawn :
    // « n'est pas reconnu comme nom d'un fichier de script »).
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'schtasks-collect-'));
    const scriptPath = path.join(tempDir, 'collect-schtasks.ps1');
    fs.writeFileSync(scriptPath, scriptContent, 'utf-8');

    try {
      const result = await this.executor.executeScript(scriptPath, [], { timeout: 30000 });

      if (!result.success) {
        throw new Error(`PowerShell collect failed: ${result.stderr}`);
      }

      const tasks = this.parseTasksOutput(result.stdout);
      // #2406 P1-c — templatise les chemins pour le partage : un package collecté
      // sur D:\dev\roo-extensions doit s'appliquer sur un checkout C:\ n'importe
      // où. Execute/arguments/workingDirectory portent les chemins absolus de la
      // machine source ; les placeholders sont résolus à l'apply (voir applySingleTask).
      // Entrées non-objets (sentinels de parse) : passthrough intact.
      const portableTasks = tasks.map((t) =>
        t && typeof t === 'object'
          ? {
              ...t,
              execute: this.normalizer.normalizeEmbeddedPaths(t.execute ?? ''),
              arguments: this.normalizer.normalizeEmbeddedPaths(t.arguments ?? ''),
              workingDirectory: this.normalizer.normalizeEmbeddedPaths(t.workingDirectory ?? ''),
            }
          : t
      );
      const collectResult: SchtasksCollectResult = {
        machineId: process.env.ROOSYNC_MACHINE_ID || process.env.COMPUTERNAME || 'unknown',
        timestamp: new Date().toISOString(),
        tasks: portableTasks,
        filterPattern: patterns.join(','),
        count: portableTasks.length,
      };

      this.logger.info(`Collected ${tasks.length} scheduled tasks`);
      return collectResult;
    } finally {
      // Cleanup temp script
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  /**
   * Apply scheduled task configurations idempotently
   *
   * @param tasks - Task configurations to apply
   * @param dryRun - If true, show what would change without modifying
   * @param options.createMissing - Create absent tasks by their fleet installer (#5326);
   *   without it an absent task is only reported as missing
   * @returns Apply result with changes made
   */
  public async apply(
    tasks: SchtaskConfig[],
    dryRun?: boolean,
    options: { createMissing?: boolean } = {},
  ): Promise<SchtasksApplyResult> {
    this.logger.info(`Applying ${tasks.length} scheduled task configs`, { dryRun });

    const result: SchtasksApplyResult = {
      processed: 0,
      modified: 0,
      skipped: 0,
      created: 0,
      // #2406 P1-a — an apply that hits missing or errored tasks is NOT a
      // success; `missing` names each absent task for the caller's report.
      missing: [],
      success: true,
      dryRun: !!dryRun,
      errors: [],
      changes: [],
    };

    // #5326 — installers run by this apply: a sibling task they registered is new too
    const installed = new Set<string>();

    for (const task of tasks) {
      result.processed++;

      try {
        // #2406 P1-a — dry-run goes through the SAME read path as the real apply
        // (APPLY_SCRIPT -DryRun): real machine state, real diff, zero mutation.
        // No more blanket "would set ..." that ignored the machine entirely.
        const change = await this.applyTask(task, !!dryRun, installed, !!options.createMissing);
        result.changes.push(change);

        switch (change.action) {
          case 'created':
            result.created++;
            break;
          case 'updated':
            result.modified++;
            break;
          case 'skipped':
            result.skipped++;
            break;
          case 'missing':
            // #2406 P1-a — a missing task is a FAILURE, not a skip: name it,
            // don't bury it in the skipped counter.
            result.missing.push(change.taskName);
            break;
          case 'error':
            // #2406 P1-a — executor-level errors previously fell through the
            // switch and were silently dropped (processed but never counted).
            result.errors.push(`Error applying ${change.taskName}: ${change.details ?? 'unknown error'}`);
            break;
        }
      } catch (error) {
        const errMsg = `Error applying ${task.taskName}: ${error instanceof Error ? error.message : String(error)}`;
        result.errors.push(errMsg);
        this.logger.error(errMsg);
      }
    }

    result.success = result.errors.length === 0 && result.missing.length === 0;
    this.logger.info(
      `Apply complete${dryRun ? ' (dry-run)' : ''}: ${result.created} created, ${result.modified} modified, ${result.skipped} skipped, ${result.missing.length} missing, ${result.errors.length} errors`,
    );
    return result;
  }

  /** One task of an apply: update it in place, or create it when it is missing (#5326). */
  private async applyTask(
    task: SchtaskConfig,
    dryRun: boolean,
    installed: Set<string>,
    createMissing: boolean,
  ): Promise<SchtasksChange> {
    // A listed task's installer owns its definition: read before any write
    const entry = findFleetSchtaskEntry(this.rooRoot, task.taskName);
    // Registered moments ago by an installer this apply ran: read it, never rewrite it
    if (entry && installed.has(path.resolve(this.rooRoot!, entry.installer))) {
      return this.verifyCreated(task, entry);
    }

    const probe = await this.applySingleTask(task, dryRun, !!entry);
    if (probe.action === 'missing') {
      return createMissing
        ? this.createMissingTask(task, probe, dryRun, installed)
        : { taskName: probe.taskName, action: 'missing', details: 'Task not found (creation not requested)' };
    }
    if (probe.action === 'invisible') return this.reportInvisibleTask(probe.taskName);
    const { taskName, action, details } = probe;
    if (!entry || !probe.kept?.length) return { taskName, action, details };

    const kept = this.changedFields(probe.kept);
    const note = `differs from the source inventory on ${kept.join(', ')} (${entry.installer} owns this definition, kept)`;
    return { taskName, action, details: details ? `${details}; ${note}` : note, kept };
  }

  /**
   * #5326 — create an absent task by running its installer: dry run first, never
   * without the elevation the task needs, then read the task back.
   */
  private async createMissingTask(
    task: SchtaskConfig,
    probe: TaskProbe,
    dryRun: boolean,
    installed: Set<string>,
  ): Promise<SchtasksChange> {
    const { taskName } = probe;
    const entry = findFleetSchtaskEntry(this.rooRoot, taskName);
    if (!entry) {
      return {
        taskName,
        action: 'missing',
        details: this.rooRoot
          ? `Task not found and not listed in ${path.join(this.rooRoot, FLEET_SCHTASKS_MANIFEST)}`
          : `Task not found and no ${FLEET_SCHTASKS_MANIFEST} next to this server (set ROO_EXTENSIONS_PATH)`,
      };
    }

    const fail = (details: string): SchtasksChange => ({ taskName, action: 'error', details });
    const installer = path.resolve(this.rooRoot!, entry.installer);
    if (!fs.existsSync(installer)) return fail(`installer not found: ${installer}`);
    const refusal = unsafeDryRunReason(installer, entry.dryRunArgs);
    if (refusal) return fail(`${refusal}; installer not run: ${installer}`);

    const preview = await this.runInstaller(installer, entry.dryRunArgs);
    if (!preview.success) {
      return fail(`installer dry run failed (${this.describeFailure(preview)}); installer not run: ${installer}`);
    }

    const command = formatInstallCommand(this.interpreter, installer, entry.installArgs);
    if ((entry.requiresElevation || entry.runLevel === 'Highest') && !probe.elevated) {
      const prefix = dryRun ? 'would create, but a real apply would fail: ' : '';
      return fail(`${prefix}creating this task requires elevation and this process is not elevated. Run in an elevated shell: ${command}`);
    }
    if (dryRun) {
      return { taskName, action: 'created', details: `would create (installer dry run passed): ${command}` };
    }

    const run = await this.runInstaller(installer, entry.installArgs ?? []);
    if (!run.success) return fail(`installer failed (${this.describeFailure(run)}): ${command}`);
    installed.add(installer);
    return this.verifyCreated(task, entry);
  }

  /** Read a task back after its installer ran. The installer's definition is kept as is. */
  private async verifyCreated(task: SchtaskConfig, entry: FleetSchtaskEntry): Promise<SchtasksChange> {
    const probe = await this.applySingleTask(task, true);
    const { taskName } = probe;
    const fail = (details: string): SchtasksChange => ({ taskName, action: 'error', details });

    if (probe.reported !== 'would-update' && probe.reported !== 'would-skip') {
      const why = probe.action === 'missing' ? 'is still missing' : `could not be read back (${probe.details ?? probe.action})`;
      return fail(`${entry.installer} ran but the task ${why}`);
    }
    if (entry.runLevel === 'Highest' && probe.runLevel !== 'Highest') {
      return fail(`${entry.installer} registered the task with RunLevel ${probe.runLevel}, the manifest says Highest`);
    }

    const differs = this.changedFields(probe.changes ?? []);
    const note = differs.length > 0 ? `; differs from the source inventory on ${differs.join(', ')} (installer's values kept)` : '';
    return { taskName, action: 'created', details: `created by ${entry.installer}${note}` };
  }

  /** 'execute: a -> b', 'arguments updated', 'state: disabled' → the field names */
  private changedFields(changes: string[]): string[] {
    return [...new Set(changes.map((c) => c.split(/[: ]/)[0]))];
  }

  /** The task exists but this token may not read it: neither missing nor updatable here. */
  private reportInvisibleTask(taskName: string): SchtasksChange {
    const entry = findFleetSchtaskEntry(this.rooRoot, taskName);
    const reinstall = entry
      ? ` To reinstall it, run in an elevated shell: ${formatInstallCommand(this.interpreter, path.resolve(this.rooRoot!, entry.installer), entry.installArgs)}`
      : '';
    return {
      taskName,
      action: 'error',
      details: `exists but is not visible without elevation (access denied); apply from an elevated session.${reinstall}`,
    };
  }

  private runInstaller(installer: string, args: string[]) {
    return this.executor.executeScript(installer, args, { timeout: 120000, cwd: this.rooRoot });
  }

  private describeFailure(run: { exitCode: number; stdout: string; stderr: string }): string {
    const tail = `${run.stdout}\n${run.stderr}`.trim().split(/\r?\n/).filter(Boolean).slice(-5).join(' / ');
    return `exit ${run.exitCode}: ${tail.slice(-600)}`;
  }

  /**
   * Apply a single task configuration
   *
   * #2406 P1-a — `dryRun` runs the SAME script with -DryRun: the machine state
   * is read and diffed, no Set-/Enable-/Disable-ScheduledTask is ever invoked.
   */
  private async applySingleTask(task: SchtaskConfig, dryRun?: boolean, keepAction?: boolean): Promise<TaskProbe> {
    // #2406 P1-c — développe les placeholders vers les chemins LOCAUX avant
    // l'exécution : le package est portable, la commande ne l'est pas.
    const localExecute = this.normalizer.denormalizeEmbeddedPaths(task.execute || '');
    const localArguments = this.normalizer.denormalizeEmbeddedPaths(task.arguments || '');
    const localWorkingDirectory = this.normalizer.denormalizeEmbeddedPaths(task.workingDirectory || '');

    // Write apply script to temp file.
    // #2406 P1-a — mkdtempSync, pas Date.now() : voir collect() — un dossier
    // horodaté à la ms n'est pas unique sous concurrence ; le rmSync du finally
    // d'un voisin de même milliseconde supprime ce script avant le spawn pwsh.
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'schtasks-apply-'));
    const scriptPath = path.join(tempDir, 'apply-schtasks.ps1');
    fs.writeFileSync(scriptPath, APPLY_SCRIPT, 'utf-8');

    try {
      const args = [
        '-TaskName', task.taskName,
        '-Execute', localExecute,
        '-Arguments', localArguments,
        '-WorkingDirectory', localWorkingDirectory,
        '-State', task.state || 'Ready',
      ];
      if (dryRun) {
        args.push('-DryRun');
      }
      if (keepAction) {
        args.push('-KeepAction');
      }

      const result = await this.executor.executeScript(scriptPath, args, { timeout: 15000 });

      if (!result.success) {
        return {
          taskName: task.taskName,
          action: 'error',
          details: result.stderr || `Exit code ${result.exitCode}`,
        };
      }

      try {
        const parsed = PowerShellExecutor.parseJsonOutput<{ action: string; taskName: string; changes?: string[]; kept?: string[]; error?: string; elevated?: boolean; runLevel?: string }>(result.stdout);
        // Map action to a known set of values.
        // #2406 P1-a — dry-run emissions ('would-update'/'would-skip') map onto
        // the same counters (modified/skipped); the result carries dryRun=true so
        // consumers read them as WOULD-modify/WOULD-skip.
        const actionMap: Record<string, TaskProbe['action']> = {
          updated: 'updated',
          skipped: 'skipped',
          missing: 'missing',
          invisible: 'invisible',
          error: 'error',
          'would-update': 'updated',
          'would-skip': 'skipped',
        };
        const mappedAction = actionMap[parsed.action] ?? 'updated';
        return {
          taskName: parsed.taskName || task.taskName,
          action: mappedAction,
          details: parsed.changes?.join('; ') || parsed.error,
          reported: parsed.action,
          changes: parsed.changes,
          kept: parsed.kept,
          elevated: parsed.elevated,
          runLevel: parsed.runLevel,
        };
      } catch {
        // Fallback: parse the raw output
        return {
          taskName: task.taskName,
          action: 'updated',
          details: result.stdout.trim(),
        };
      }
    } finally {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  /**
   * Parse the JSON output from the collect script
   */
  private parseTasksOutput(stdout: string): SchtaskConfig[] {
    try {
      // Try PowerShellExecutor.parseJsonOutput first (handles non-JSON prefixes)
      const parsed = PowerShellExecutor.parseJsonOutput<SchtaskConfig[] | SchtaskConfig>(stdout);
      if (Array.isArray(parsed)) {
        return parsed;
      }
      return [parsed];
    } catch {
      // Fallback: direct JSON parse
      try {
        const trimmed = stdout.trim();
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed;
        }
        return [parsed];
      } catch {
        this.logger.warn('Failed to parse schtasks output, returning empty array', { output: stdout.substring(0, 200) });
        return [];
      }
    }
  }

  /**
   * Get the default filter patterns
   */
  public static getDefaultFilterPatterns(): string[] {
    return [...DEFAULT_FILTER_PATTERNS];
  }
}
