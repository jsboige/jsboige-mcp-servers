/**
 * #4596 grain — a served module that carries the guard but NOT the
 * divergence export.
 *
 * The two exports were born in the SAME commit (the guard and the divergence
 * of #4596), so a served module without one while carrying the other is a
 * BROKEN artifact — not a vintage, and not the deliberate "module absent"
 * case (which stays silent). The CLI must say so, at WARN level, with a
 * `code` naming the class of what is missing: a seat that writes the mirror
 * and cannot say why its two names disagree is exactly what the round-3
 * review asked to be named.
 *
 * The verdict itself is pinned against the real module by
 * roosync-dashboard-reconcile-mirror-writer.test.ts.
 */
export const MIRROR_WRITER_ENV = 'ROOSYNC_DASHBOARD_MIRROR_WRITER';
export const MIRROR_WRITER_DEFAULT = 'myia-ai-01';
export const MIRROR_WRITER_ALL = '*';

export const MIRROR_SKIP_REASON_NOT_DESIGNATED =
  process.env.RSM_APPEND_TEST_MIRROR_REASON ?? 'not-designated-writer';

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

// NO `mirrorWriterDivergence` — that is the point of this fixture.
