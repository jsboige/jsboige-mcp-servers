/**
 * jsboige-mcp-servers#2478 — `utils/fleet-machines`: the one fleet list.
 *
 * Moved verbatim from `tools/roosync/dashboard.ts` (#5177), where the writer's
 * author gate reads it. `get-status` and `health-view` now read the same copy:
 * an author name the fleet does not know is refused at write time by one list
 * and left out of the machine lists by the same list — never two lists to
 * drift apart.
 *
 * @module utils/__tests__/fleet-machines
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { FLEET_CANONICAL_MACHINES, knownFleetMachines } from '../fleet-machines.js';

describe('knownFleetMachines (#5177, moved by #2478)', () => {
  let savedRoster: string | undefined;

  beforeEach(() => {
    savedRoster = process.env.ROO_FLEET_ROSTER;
    delete process.env.ROO_FLEET_ROSTER;
  });
  afterEach(() => {
    if (savedRoster === undefined) delete process.env.ROO_FLEET_ROSTER;
    else process.env.ROO_FLEET_ROSTER = savedRoster;
  });

  it('lists the 9 canonical seats of the fleet manifest', () => {
    expect(FLEET_CANONICAL_MACHINES).toEqual([
      'myia-ai-01', 'myia-po-2023', 'myia-po-2024', 'myia-po-2025',
      'myia-po-2026', 'myia-po-2027', 'myia-po-2028', 'myia-web1', 'myia-web2',
    ]);
    expect(knownFleetMachines().size).toBe(9);
  });

  it('does not know an author name outside the canonical list (the four measured in the journal)', () => {
    // 26/12 journal measure: the `myia-po-2025-win32-x64` shape is
    // `hostname-platform-arch`; the three others are short or mistyped ids.
    for (const offFleet of ['myia-po-2025-win32-x64', 'myia-po-2022026', 'myia-po-203', 'myia-po-204']) {
      expect(knownFleetMachines().has(offFleet)).toBe(false);
    }
  });

  it('a registry id handed over is fleet — a registry machine is never set aside', () => {
    const known = knownFleetMachines(['MyIA-Po-2029', ' ', '']);
    // Any case folds to the lowercase key; blank entries are dropped.
    expect(known.has('myia-po-2029')).toBe(true);
    expect(known.has('myia-ai-01')).toBe(true);
    expect(known.size).toBe(10);
  });

  it('ROO_FLEET_ROSTER extends the list — trimmed, lowercase, empty entries dropped', () => {
    // Closed-when box 4 of the issue: a machine added through the roster is
    // not filtered, whatever its name.
    process.env.ROO_FLEET_ROSTER = ' MyIA-Po-2029 ,, myia-po-2025-win32-x64';
    const known = knownFleetMachines();
    expect(known.has('myia-po-2029')).toBe(true);
    expect(known.has('myia-po-2025-win32-x64')).toBe(true);
    expect(known.size).toBe(11);
  });
});
