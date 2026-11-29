/**
 * #4596 grain — a served module that carries the guard but NOT the skip
 * reason constant.
 *
 * The constant was born WITH the guard (same commit), so a served module
 * carrying one and not the other is a BROKEN artifact — not a vintage. The
 * CLI cannot fall back to a word of its own here (that is exactly the drift
 * the constant exists to prevent), so it must fail OPEN and SAY SO, with a
 * `code` naming the class of what is missing.
 *
 * The verdict itself is pinned against the real module by
 * roosync-dashboard-reconcile-mirror-writer.test.ts.
 */
export const MIRROR_WRITER_ENV = 'ROOSYNC_DASHBOARD_MIRROR_WRITER';
export const MIRROR_WRITER_DEFAULT = 'myia-ai-01';
export const MIRROR_WRITER_ALL = '*';

export function dashboardMirrorWriter() {
  const raw = (process.env[MIRROR_WRITER_ENV] ?? '').trim();
  return raw === '' ? MIRROR_WRITER_DEFAULT : raw;
}

export function mirrorWriterMachineId() {
  const configured = (process.env.ROOSYNC_MACHINE_ID ?? '').trim();
  if (configured !== '') return configured.toLowerCase();
  return process.env.COMPUTERNAME ?? process.env.HOSTNAME ?? 'unknown';
}

export function isDesignatedMirrorWriter() {
  return process.env.RSM_APPEND_TEST_MIRROR_DESIGNATED !== '0';
}

export function mirrorWriterDivergence() {
  return undefined;
}

// NO `MIRROR_SKIP_REASON_NOT_DESIGNATED` — that is the point of this fixture.
