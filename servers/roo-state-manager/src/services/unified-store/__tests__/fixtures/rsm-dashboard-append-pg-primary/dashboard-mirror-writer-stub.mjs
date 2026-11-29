/**
 * #4596 — test double of the SERVED `services/unified-store/dashboard-mirror-writer.js`.
 *
 * The verdict ITSELF (unset → `myia-ai-01`, explicit seat, `*`, case folding,
 * call-time read, the two seat names — the declaration `ROOSYNC_MACHINE_ID`
 * else `COMPUTERNAME` → `HOSTNAME`, and the hostname) is pinned against the
 * REAL module by `roosync-dashboard-reconcile-mirror-writer.test.ts`. This
 * double exists to pin what the CLI does with the answer: consult the served
 * module on the PG-success path, publish no file when it says no, and keep
 * the previous behaviour when the module is absent (pre-#4596 build — the
 * harness simply does not copy this file in that scenario).
 *
 * The harness drives the verdict with `RSM_APPEND_TEST_MIRROR_DESIGNATED`
 * (`0` = this seat is not the writer). `dashboardMirrorWriter()` and
 * `MIRROR_WRITER_ENV` feed the machine-readable reason.
 */
export const MIRROR_WRITER_ENV = 'ROOSYNC_DASHBOARD_MIRROR_WRITER';
export const MIRROR_WRITER_DEFAULT = 'myia-ai-01';
export const MIRROR_WRITER_ALL = '*';

// #4596 grain — the machine-readable word of the non-designated refusal, the
// one the MCP tool and the CLI must share. The harness may replace it with a
// SENTINEL: the CLI must report the SERVED module's value, never a word of
// its own — a CLI that spelled the refusal itself would pass the nominal
// witness and drift the day the module's word changes.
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

// #4596 grain — the CLI's DIVERGENCE branch needs a witness: the stub
// reports a divergence when the harness asks for one. The real verdict is
// pinned against the real module in
// roosync-dashboard-reconcile-mirror-writer.test.ts; here only the CLI's
// reaction to it is pinned.
export function mirrorWriterDivergence() {
  if ((process.env.RSM_APPEND_TEST_MIRROR_DIVERGENCE ?? '').trim() === '') return undefined;
  return {
    electedBy: 'declared',
    seat: 'myia-po-2024',
    host: 'MYIA-PO-2024',
    writer: 'myia-ai-01',
  };
}
