/**
 * roo-extensions#5139 — drift witness for the refusal CONTRACT read by the
 * PowerShell callers (review of rx#5817, suite 2).
 *
 * Three scripts of the parent repo (jsboige/roo-extensions) decide "the CLI
 * refused" from its STDERR, by a marker regex they copy by hand:
 *   - scripts/dashboard-scheduler/dashboard-listener.ps1   (Invoke-RsmCliJson)
 *   - scripts/dashboard-scheduler/check-all-listeners.ps1  (Invoke-RsmCliJson)
 *   - scripts/diagnostic/classify-machine-usability.ps1    (Invoke-RsmCliJson)
 * The markers they match are /REFUS[^\r\n]{0,8}\(#5139\)/ (machine-key refusal,
 * `machineKeyRefusalMessage`) and /contenu\s+refus/ (refused content,
 * `usageError` in scripts/rsm-dashboard-append.mjs).
 *
 * Nothing in the build links those regexes to the message: rewording
 * `machineKeyRefusalMessage` or the `usageError` text without touching the
 * scripts would turn refusals back into a silent file fallback. This file
 * freezes the contract on THIS side: the message still carries the marker on
 * ONE line for both refusal forms; every short fleet alias the scripts'
 * `Get-MachineAliasRefusal` regex accepts is still an `alias` verdict here;
 * and the real CLI, run with a refused content, still writes "contenu refusé"
 * on stderr and exits 2.
 *
 * Changing the message is allowed — changing it without the scripts is not:
 * this file goes red first, naming the scripts to update.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { machineKeyRefusal, machineKeyRefusalMessage } from '../dashboard.js';

/** Copied from the three PowerShell scripts named above. */
const PS_REFUSAL_MARKER = /REFUS[^\r\n]{0,8}\(#5139\)/;
const PS_CONTENT_REFUSAL_MARKER = /contenu\s+refus/;
/** Copied from Get-MachineAliasRefusal (dashboard-listener.ps1). */
const PS_SHORT_ALIAS = /^(?:ai-[0-9]+|po-[0-9]{4}|web[0-9]+)$/;

const ADMISSIBLE = new Set([
  'myia-ai-01', 'myia-po-2023', 'myia-po-2024', 'myia-po-2025',
  'myia-po-2026', 'myia-po-2027', 'myia-po-2028', 'myia-web1', 'myia-web2',
]);

/** Short alias of each of the 9 fleet machines (the only ids that exist). */
const FLEET_SHORT_ALIASES = [
  'ai-01', 'po-2023', 'po-2024', 'po-2025', 'po-2026', 'po-2027', 'po-2028', 'web1', 'web2',
];

const SERVER_ROOT = path.resolve(__dirname, '../../../..');
const CLI = path.join(SERVER_ROOT, 'scripts', 'rsm-dashboard-append.mjs');

describe('#5139 drift witness — refusal contract read by the PowerShell callers', () => {
  it.each([
    ['ai-01', 'alias'],
    ['po-2024', 'alias'],
    ['myia-po-204', 'unknown'],
  ])('machineKeyRefusalMessage(%s, %s) carries the marker the scripts grep, on one line', (id, form) => {
    const refusal = machineKeyRefusal(id, ADMISSIBLE)!;
    expect(refusal.form).toBe(form);
    const message = machineKeyRefusalMessage(refusal);
    expect(message).toMatch(PS_REFUSAL_MARKER);
    expect(message).not.toMatch(/[\r\n]/);
    expect(message).toContain('(#5139)');
  });

  it('every short alias of the fleet is an `alias` verdict here (PS startup regex is a superset)', () => {
    for (const id of FLEET_SHORT_ALIASES) {
      expect(PS_SHORT_ALIAS.test(id)).toBe(true);
      expect(machineKeyRefusal(id, ADMISSIBLE)?.form).toBe('alias');
    }
    // The PS regex also accepts ids whose expansion is not a fleet machine
    // (`ai-1`, `web10`): the submodule calls those `unknown` and the listener
    // refuses to start anyway — stricter, never a silent write.
    for (const id of ['ai-1', 'web10']) {
      expect(PS_SHORT_ALIAS.test(id)).toBe(true);
      expect(machineKeyRefusal(id, ADMISSIBLE)?.form).toBe('unknown');
    }
    // the canonical form is never an alias
    expect(PS_SHORT_ALIAS.test('myia-po-2024')).toBe(false);
    expect(machineKeyRefusal('myia-po-2024', ADMISSIBLE)).toBeNull();
  });

  it('the real CLI still refuses a content on stderr with "contenu refusé" and exit 2', () => {
    // The content verdict is taken BEFORE the served build is imported: no
    // build, no .env and no store write is needed for this witness.
    const res = spawnSync(
      process.execPath,
      [CLI, '--machine', 'myia-po-2024', '--content', '[ERROR] drift witness content'],
      { encoding: 'utf8' }
    );
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(PS_CONTENT_REFUSAL_MARKER);
    expect(res.stderr).toMatch(/ERREUR:\s*contenu refus/);
  });
});
