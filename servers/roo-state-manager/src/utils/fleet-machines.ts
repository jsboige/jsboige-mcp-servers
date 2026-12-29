/**
 * Machines of the fleet — the list every author key and every presence list
 * is read against.
 *
 * #5177 — canonical machines of the fleet (`.claude/configs/fleet-manifest.json`
 * of the parent repository, 23/12: 9 seats). `ROO_FLEET_ROSTER` (env of the
 * process) extends the list without a redeploy: a machine added to the roster
 * is not refused.
 *
 * jsboige-mcp-servers#2478: moved verbatim from `tools/roosync/dashboard.ts`,
 * where the writer's author gate reads it (#5139 / #5177). `get-status` and
 * `health-view` now read the same list, so that an author name the fleet does
 * not know is refused at write time by one copy and left out of the machine
 * lists by the same copy — never two lists to drift apart.
 *
 * @module utils/fleet-machines
 */

export const FLEET_CANONICAL_MACHINES: readonly string[] = [
  'myia-ai-01', 'myia-po-2023', 'myia-po-2024', 'myia-po-2025',
  'myia-po-2026', 'myia-po-2027', 'myia-po-2028', 'myia-web1', 'myia-web2',
];

/**
 * Lowercase ids of the fleet: the canonical list, the `ROO_FLEET_ROSTER`
 * entries, and whatever the caller knows on top (`extraKnown` — the registry
 * ids for a presence reading).
 */
export function knownFleetMachines(extraKnown: Iterable<string> = []): Set<string> {
  const known = new Set<string>(FLEET_CANONICAL_MACHINES);
  for (const entry of (process.env.ROO_FLEET_ROSTER ?? '').split(',')) {
    const id = entry.trim().toLowerCase();
    if (id) known.add(id);
  }
  for (const entry of extraKnown) {
    const id = String(entry ?? '').trim().toLowerCase();
    if (id) known.add(id);
  }
  return known;
}
