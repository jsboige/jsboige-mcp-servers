/**
 * Fleet scheduled-task manifest (#5326): which installer of the roo-extensions
 * repo creates a task that `roosync_config` apply finds missing.
 *
 * @module SchtasksFleetManifest
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

/** Manifest path, relative to the roo-extensions root */
export const FLEET_SCHTASKS_MANIFEST = 'scripts/scheduling/fleet-schtasks.json';

export interface FleetSchtaskEntry {
  /** Installer path, relative to the roo-extensions root */
  installer: string;
  runLevel: 'Highest' | 'Limited';
  requiresElevation: boolean;
  /** Whole argument list of the installer's dry run */
  dryRunArgs: string[];
  /** Arguments of the real install */
  installArgs?: string[];
}

/**
 * Root the manifest and its installers are read from. Apply runs those installers, so the
 * root is never guessed from the working directory: it is ROO_EXTENSIONS_PATH when set,
 * else the checkout that holds this module. Undefined when neither has the manifest.
 */
export function resolveFleetRoot(
  moduleDir: string = path.dirname(fileURLToPath(import.meta.url)),
): string | undefined {
  if (process.env.ROO_EXTENSIONS_PATH) return process.env.ROO_EXTENSIONS_PATH;
  for (let dir = moduleDir; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, FLEET_SCHTASKS_MANIFEST))) return dir;
    if (path.dirname(dir) === dir) return undefined;
  }
}

/**
 * Entry of a task, or undefined when there is no manifest or the task is not listed.
 * Throws on a manifest that cannot be parsed: a broken file must not read as an empty one.
 */
export function findFleetSchtaskEntry(rooRoot: string | undefined, taskName: string): FleetSchtaskEntry | undefined {
  if (!rooRoot) return undefined;
  const manifestPath = path.join(rooRoot, FLEET_SCHTASKS_MANIFEST);
  if (!fs.existsSync(manifestPath)) return undefined;

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8').replace(/^\uFEFF/, '')) as {
    tasks?: Record<string, FleetSchtaskEntry>;
  };
  // Windows task names are case-insensitive
  const key = Object.keys(manifest.tasks ?? {}).find((k) => k.toLowerCase() === taskName.toLowerCase());
  return key === undefined ? undefined : manifest.tasks![key];
}

/**
 * Guard before any installer run. PowerShell silently ignores an unknown switch on
 * a script without [CmdletBinding()], so a "dry run" passing a switch the installer
 * does not declare is a real install. Returns the reason to refuse, or undefined.
 */
export function unsafeDryRunReason(installerPath: string, dryRunArgs: string[] | undefined): string | undefined {
  // Comments are dropped first: an installer may mention a switch it does not offer
  const code = fs.readFileSync(installerPath, 'utf-8').replace(/<#[\s\S]*?#>/g, '').replace(/^\s*#.*$/gm, '');
  const declared = (dryRunArgs ?? []).some(
    (arg) =>
      (/^-DryRun$/i.test(arg) && /\[switch\]\s*\$DryRun\b/i.test(code)) ||
      (/^-WhatIf$/i.test(arg) && /SupportsShouldProcess/i.test(code)),
  );
  return declared ? undefined : 'the manifest dryRunArgs name no dry-run switch that the installer declares';
}

/** pwsh when present, else Windows PowerShell 5.1 (part of the fleet has no pwsh). */
export function resolveSchtasksInterpreter(): string {
  const candidates = [
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    process.env.POWERSHELL_PATH,
    ...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, 'pwsh.exe')),
  ];
  return candidates.find((c): c is string => !!c && fs.existsSync(c)) ?? 'powershell.exe';
}

/** The command a human runs in an elevated shell to perform the install. */
export function formatInstallCommand(interpreter: string, installerPath: string, args: string[] = []): string {
  const exe = path.win32.basename(interpreter).replace(/\.exe$/i, '');
  const tail = args.map((a) => (/\s/.test(a) ? `"${a}"` : a));
  return [exe, '-ExecutionPolicy', 'Bypass', '-File', `"${installerPath}"`, ...tail].join(' ');
}
