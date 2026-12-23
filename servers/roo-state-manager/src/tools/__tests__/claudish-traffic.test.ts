/**
 * Tests for claudish-traffic.ts (#3391).
 *
 * The log-format fixtures mirror the producer read firsthand in claudish:
 * packages/cli/src/fork/middleware/request-logger.ts (request line, banner)
 * and response-capture.ts ([resp] marker). If claudish drifts, these fixtures
 * break here too — that is the point of pinning the contract on BOTH sides.
 *
 * Reliability invariants under test (issue #3391):
 *   1. Histogram rendered up to NOW (not up to last log line).
 *   3. Declarative `GAP: traffic STOPPED at <ts>` — the 02/09 incident replay.
 *   4. cron/interactive split per machine (workload/cron in ua=).
 *   5. Zero requests ≠ failure (nominal silence distinguished).
 *   6. Never throws; max_output_length bounds for real.
 *   7. Partial collection declared — GAP confidence reduced explicitly (review F1 #1080).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// The handler under test imports 'child_process'; mock it BEFORE importing the module.
// #4149 (famille ms#1630) : la frontière est execFile (argv sans shell).
vi.mock('child_process', () => ({
    execFile: vi.fn(),
}));

import {
    claudishTraffic,
    parseClaudishLogLines,
    parseSinceToEpoch,
    renderTrafficReport,
    boundOutput,
    validateClaudishArgs,
    filterRawLinesToWindow,
} from '../claudish-traffic.js';
import { execFile } from 'child_process';

// ── Fixtures (producer format, docker --timestamps prefix) ─────────────────

const REQ = (ts: string, model: string, handler: string, machine: string | null, ua: string) =>
    `${ts} [claudish] [Request] model=${model} handler=${handler} src=192.168.0.44 stream msgs=12 max_tokens=32000${machine ? ` machine=${machine}` : ''} ua=${ua}`;

const UA_CLI = 'claude-cli/2.1.51 (external, cli)';
const UA_CRON = 'claude-cli/2.1.51 (external, cli) workload/cron';

const RESP = (ts: string) =>
    `${ts}   [resp] anthropic model=glm-5.2 reqN=42 events~=38 bytes=12345 closed=true stop=end_turn 5432ms -> /captures/resp-123-0042.sse`;

const TTFT = (ts: string) =>
    `${ts}   [ttft] anthropic model=glm-5.2 reqN=42 headers=210ms firstEvent=340ms total=550ms`;

const BANNER = (ts: string) => `${ts} [Proxy] Server started on port 3000`;

// Incident replay corpus: fleet reboot straddled the window; traffic from two
// machines until 13:52:23Z, then silence.
const INCIDENT_LINES = [
    BANNER('2026-09-02T08:00:00.000000000Z'),
    REQ('2026-09-02T13:40:00.000000000Z', 'claude-opus-5', 'NativeHandler', 'myia-po-2024', UA_CLI),
    REQ('2026-09-02T13:45:10.000000000Z', 'glm-5.2', 'ComposedHandler', 'myia-po-2024', UA_CRON),
    REQ('2026-09-02T13:52:23.000000000Z', 'claude-opus-5', 'NativeHandler', 'myia-po-2023', UA_CLI),
    RESP('2026-09-02T13:52:30.000000000Z'),
    TTFT('2026-09-02T13:52:24.000000000Z'),
];

const NOW = Date.parse('2026-09-02T19:00:00.000Z'); // 5h07m after the last request

function renderIncident() {
    const parse = parseClaudishLogLines(INCIDENT_LINES);
    return renderTrafficReport(parse, {
        bucketMinutes: 30,
        since: '12h',
        container: 'claudish-proxy',
        command: 'docker logs --timestamps --since 12h claudish-proxy',
        maxOutputLength: 20000,
        now: NOW,
    });
}

// ── Parser ─────────────────────────────────────────────────────────────────

describe('parseClaudishLogLines', () => {
    it('parses requests: machine tag, handler class, cron workload from ua=', () => {
        const parse = parseClaudishLogLines(INCIDENT_LINES);
        expect(parse.requests).toHaveLength(3);
        const [r1, r2, r3] = parse.requests;
        expect(r1.machine).toBe('myia-po-2024');
        expect(r1.handler).toBe('NativeHandler');
        expect(r1.workload).toBe('interactive');
        expect(r2.workload).toBe('cron');
        expect(r2.handler).toBe('ComposedHandler');
        expect(r3.machine).toBe('myia-po-2023');
    });

    it('keeps requests without machine= as unattributed (machine=null)', () => {
        const parse = parseClaudishLogLines([REQ('2026-09-02T10:00:00.000000000Z', 'glm-5.2', 'ComposedHandler', null, UA_CLI)]);
        expect(parse.requests).toHaveLength(1);
        expect(parse.requests[0].machine).toBeNull();
    });

    it('does NOT count [resp]/[ttft] markers as requests (no machine= on them)', () => {
        const parse = parseClaudishLogLines([RESP('2026-09-02T10:00:00.000000000Z'), TTFT('2026-09-02T10:00:01.000000000Z')]);
        expect(parse.requests).toHaveLength(0);
    });

    it('detects process lifecycle banners (reqN reset boundaries)', () => {
        const parse = parseClaudishLogLines(INCIDENT_LINES);
        expect(parse.lifecycleBanners).toHaveLength(1);
        expect(parse.lifecycleBanners[0].tsIso).toBe('2026-09-02T08:00:00Z');
    });

    it('computes the observed span from docker timestamps', () => {
        const parse = parseClaudishLogLines(INCIDENT_LINES);
        expect(parse.firstLineTs).toBe(Date.parse('2026-09-02T08:00:00.000Z'));
        expect(parse.lastLineTs).toBe(Date.parse('2026-09-02T13:52:30.000Z'));
        expect(parse.totalLines).toBe(6);
    });
});

// ── since parsing ──────────────────────────────────────────────────────────

describe('parseSinceToEpoch', () => {
    it('parses compound relative windows', () => {
        const before = Date.now();
        const got = parseSinceToEpoch('1h30m')!;
        expect(got).toBeGreaterThan(before - 90 * 60_000 - 50);
        expect(got).toBeLessThan(before - 90 * 60_000 + 50);
    });
    it('parses absolute ISO timestamps', () => {
        expect(parseSinceToEpoch('2026-09-02T13:52:23Z')).toBe(Date.parse('2026-09-02T13:52:23Z'));
    });
    it('parses absolute ISO timestamps with explicit offset', () => {
        expect(parseSinceToEpoch('2026-09-02T13:52:23+02:00')).toBe(Date.parse('2026-09-02T13:52:23+02:00'));
    });
    it('parses date-only forms (UTC by spec)', () => {
        expect(parseSinceToEpoch('2026-09-02')).toBe(Date.parse('2026-09-02'));
    });
    // #4006: un datetime sans Z/offset serait lu en heure LOCALE du serveur —
    // null (non parsable) plutôt qu'une fenêtre silencieusement fausse
    it('returns null on TZ-naive datetime (would be read in server local time)', () => {
        expect(parseSinceToEpoch('2026-09-02T13:52:23')).toBeNull();
    });
    it('returns null on TZ-naive datetime without seconds', () => {
        expect(parseSinceToEpoch('2026-09-02T13:52')).toBeNull();
    });
    it('returns null on garbage (no false window)', () => {
        expect(parseSinceToEpoch('forever')).toBeNull();
    });
});

// ── Report invariants ──────────────────────────────────────────────────────

describe('renderTrafficReport — incident 02/09 replay', () => {
    const report = renderIncident();

    it('answers the incident question declaratively: GAP with the stop timestamp', () => {
        expect(report).toContain('GAP: traffic STOPPED at 2026-09-02T13:52:23Z');
    });

    it('renders the histogram up to NOW, not up to the last log line', () => {
        // A bucket covering `now` (19:00Z) MUST exist even though the last log line is 13:52Z
        expect(report).toMatch(/18:3\d:00Z-19:00:00Z/);
        expect(report).toContain('rendered to now 19:00:00Z');
    });

    it('always renders the collection mode and the observed span', () => {
        expect(report).toContain('Collection: docker logs --timestamps --since 12h claudish-proxy');
        expect(report).toContain('Observed log span: 2026-09-02T08:00:00Z → 2026-09-02T13:52:30Z');
    });

    it('states the requested-vs-observed head gap (reboot/rotation awareness)', () => {
        expect(report).toMatch(/Requested 12h but oldest log line/);
    });

    it('renders the reqN reset banner (window straddling a reboot)', () => {
        expect(report).toMatch(/process restarted at: 2026-09-02T08:00:00Z/);
    });

    it('splits native (billed) vs remapped, and cron vs interactive per machine', () => {
        expect(report).toContain('NativeHandler 2 = Anthropic-billed · 1 remapped/not-billed');
        expect(report).toMatch(/myia-po-2024\s+2 req · native\s+1 · interactive\s+1 · cron\s+1/);
        expect(report).toMatch(/myia-po-2023\s+1 req · native\s+1 · interactive\s+1 · cron\s+0/);
    });
});

describe('renderTrafficReport — states', () => {
    const baseOpts = {
        bucketMinutes: 30,
        since: '2h',
        container: 'claudish-proxy',
        command: 'docker logs --timestamps --since 2h claudish-proxy',
        maxOutputLength: 20000,
    };

    it('ACTIVE verdict when the last request is fresh (< max(2×bucket, 30min))', () => {
        const now = Date.parse('2026-09-02T19:00:00.000Z');
        const parse = parseClaudishLogLines([
            REQ('2026-09-02T18:58:00.000000000Z', 'glm-5.2', 'ComposedHandler', 'myia-po-2024', UA_CLI),
        ]);
        const report = renderTrafficReport(parse, { ...baseOpts, now });
        expect(report).toContain('VERDICT: traffic ACTIVE');
        expect(report).not.toContain('GAP: traffic STOPPED');
    });

    it('zero requests on a reachable container = NOMINAL silent, not an error', () => {
        const now = Date.parse('2026-09-02T19:00:00.000Z');
        const parse = parseClaudishLogLines([RESP('2026-09-02T18:00:00.000000000Z'), BANNER('2026-09-02T17:00:00.000000000Z')]);
        const report = renderTrafficReport(parse, { ...baseOpts, now });
        expect(report).toContain('NOMINAL (silent)');
        expect(report).toContain('CORRECT BY CONSTRUCTION');
    });

    it('empty corpus = NOMINAL no-output, still not an error', () => {
        const now = Date.parse('2026-09-02T19:00:00.000Z');
        const report = renderTrafficReport(parseClaudishLogLines([]), { ...baseOpts, now });
        expect(report).toContain('NOMINAL (no output)');
    });

    it('machine filter removes other machines from every section', () => {
        const now = Date.parse('2026-09-02T19:00:00.000Z');
        const parse = parseClaudishLogLines(INCIDENT_LINES);
        const report = renderTrafficReport(parse, { ...baseOpts, since: '12h', machineFilter: 'myia-po-2023', now });
        expect(report).toContain('machine filter: myia-po-2023');
        expect(report).not.toContain('myia-po-2024 ');
        expect(report).toContain('GAP: traffic STOPPED at 2026-09-02T13:52:23Z');
    });
});

// ── Output bounding (#3171) ────────────────────────────────────────────────

describe('boundOutput', () => {
    it('bounds over-budget output for real, with an honest marker', () => {
        const big = 'x'.repeat(10_000);
        const out = boundOutput(big, 500);
        expect(out.length).toBeLessThanOrEqual(500);
        expect(out).toContain('[TRUNCATED at max_output_length=500');
    });
    it('passes through under-budget output untouched', () => {
        expect(boundOutput('short', 500)).toBe('short');
    });

    // Review F2 (#1080): the budget is re-evaluated as rows drop. The frozen
    // `text.length` condition spliced EVERY histogram row on a marginal overflow.
    const f2Row = (i: number) =>
        `  2026-09-02T1${i}:00:00Z-1${i}:30:00Z  ${'#'.repeat(24)} ${String(i).padStart(4)}  (native ${i} · cron 0)`;
    it('drops only the oldest rows needed — recent buckets survive a marginal overflow', () => {
        const head = 'header line\nCollection: docker logs …\nHistogram (bucket=30m, rendered to now):';
        const text = [head, ...Array.from({ length: 50 }, (_, i) => f2Row(i))].join('\n');
        const budget = text.length - 80; // ~1 row of overflow
        const out = boundOutput(text, budget);
        expect(out.length).toBeLessThanOrEqual(budget);
        expect(out).toContain(f2Row(49)); // newest kept
        expect(out).toContain(f2Row(48));
        expect(out).not.toContain(f2Row(0)); // oldest dropped
        const remainingRows = out.match(/  \d+  \(native/g)?.length ?? 0;
        expect(remainingRows).toBeGreaterThan(40); // the bulk survives — not ALL dropped
    });
    it('still hard-truncates with the honest marker when rows alone cannot fit', () => {
        // Incompressible head: even dropping ALL rows cannot reach the budget
        const text = ['H'.repeat(400), 'Histogram (bucket=30m):', ...Array.from({ length: 5 }, (_, i) => f2Row(i))].join('\n');
        const out = boundOutput(text, 300);
        expect(out.length).toBeLessThanOrEqual(300);
        expect(out).toContain('[TRUNCATED at max_output_length=300');
    });

    it('relay rows (#5175) are dropped oldest-first like request rows', () => {
        const relayRow = (i: number) =>
            `  2026-09-02T1${i}:00:00Z-1${i}:30:00Z  ${'#'.repeat(24)} ${String(i).padStart(4)}  (relayed [ttft] — requested model: fict-model-alpha ${i})`;
        const text = ['Histogram (bucket=30m, counted lines: [ttft])', ...Array.from({ length: 30 }, (_, i) => relayRow(i))].join('\n');
        const budget = text.length - 80; // ~1 row of overflow
        const out = boundOutput(text, budget);
        expect(out.length).toBeLessThanOrEqual(budget);
        expect(out).toContain('fict-model-alpha 29'); // newest kept
        expect(out).not.toContain('fict-model-alpha 0)'); // oldest dropped
    });
});

// ── Collection warning (review F1, #1080) ──────────────────────────────────

describe('renderTrafficReport — collection INCOMPLETE', () => {
    it('declares partial collection next to the command line, report still renders', () => {
        const parse = parseClaudishLogLines(INCIDENT_LINES);
        const report = renderTrafficReport(parse, {
            bucketMinutes: 30,
            since: '12h',
            container: 'claudish-proxy',
            command: 'docker logs --timestamps --since 12h claudish-proxy',
            maxOutputLength: 20000,
            now: NOW,
            collectionWarning: '⚠ collection INCOMPLETE (exec: Command timed out after 60000 milliseconds) — tail of the window may be missing; GAP verdict confidence reduced.',
        });
        expect(report).toContain('⚠ collection INCOMPLETE');
        expect(report).toContain('GAP verdict confidence reduced');
        // Partial data is still data — the incident verdict renders, now with reduced confidence
        expect(report).toContain('GAP: traffic STOPPED at 2026-09-02T13:52:23Z');
    });
    it('no warning line when collection was clean', () => {
        const report = renderIncident();
        expect(report).not.toContain('collection INCOMPLETE');
    });
});

// ── Argument validation (shell-injection guard) ────────────────────────────

describe('validateClaudishArgs', () => {
    it('rejects shell metacharacters in container / since / docker_context', () => {
        expect(validateClaudishArgs({ container: 'foo; rm -rf /' })).toContain('Invalid');
        expect(validateClaudishArgs({ since: '2h && curl evil' })).toContain('Invalid');
        expect(validateClaudishArgs({ docker_context: 'ctx`id`' })).toContain('Invalid');
    });
    it('accepts legitimate values', () => {
        expect(validateClaudishArgs({ since: '1h30m', container: 'claudish-proxy', docker_context: 'hub-po-2023' })).toBeNull();
    });
    // #4006: un datetime sans Z/offset serait interprété en heure LOCALE du
    // serveur par Date.parse — rejet avec message explicite.
    it('rejects TZ-naive absolute since with a clear message (#4006)', () => {
        const err = validateClaudishArgs({ since: '2026-09-02T13:52:23' });
        expect(err).toContain('timezone');
        expect(err).toContain('2026-09-02T13:52:23'); // la valeur fautive est echoée
    });
    it('accepts absolute since with Z or explicit offset (#4006)', () => {
        expect(validateClaudishArgs({ since: '2026-09-02T13:52:23Z' })).toBeNull();
        expect(validateClaudishArgs({ since: '2026-09-02T13:52:23+02:00' })).toBeNull();
        expect(validateClaudishArgs({ since: '2026-09-02' })).toBeNull(); // date-only = UTC
        expect(validateClaudishArgs({ since: '30m' })).toBeNull();
    });
    it('treats empty/null docker_context as the local default context (#1169)', () => {
        // Causal: before #1169, '' failed NAME_RE and returned "Invalid 'docker_context'".
        expect(validateClaudishArgs({ docker_context: '' })).toBeNull();
        expect(validateClaudishArgs({ docker_context: null })).toBeNull();
        expect(validateClaudishArgs({})).toBeNull();
        // Anti-metacharacter validation stays active for any NON-EMPTY value.
        expect(validateClaudishArgs({ docker_context: 'ctx; rm' })).toContain('Invalid');
    });
    it('rejects non-string docker_context values (#1183)', () => {
        // Causal (scope, per review): the `typeof === 'string'`-headed gate
        // only ever lived in this PR's intermediate head e1c7fae4 — main's
        // pre-PR guard (`typeof !== 'string' || !NAME_RE.test(...)`) already
        // rejected non-strings. No production window was exposed; this test
        // locks the shape so the intermediate-head regression cannot recur:
        // an array like ["x; cmd"] is truthy, interpolated into the docker
        // CLI template, and reaches child_process.exec (a shell).
        expect(validateClaudishArgs({ docker_context: ['x; cmd'] })).toContain('Invalid');
        expect(validateClaudishArgs({ docker_context: 42 })).toContain('Invalid');
        expect(validateClaudishArgs({ docker_context: { cmd: 'evil' } })).toContain('Invalid');
        expect(validateClaudishArgs({ docker_context: true })).toContain('Invalid');
    });

    // #4002 — bucket_minutes / max_output_length numeric bounds.
    it('rejects NaN bucket_minutes with isError (#4002)', async () => {
        const res = await claudishTraffic.handler({ bucket_minutes: Number.NaN });
        expect(res.isError).toBe(true);
        expect(res.content[0].text).toMatch(/bucket_minutes/);
    });

    it('rejects 0 bucket_minutes with isError (#4002)', async () => {
        const res = await claudishTraffic.handler({ bucket_minutes: 0 });
        expect(res.isError).toBe(true);
        expect(res.content[0].text).toMatch(/bucket_minutes must be in/);
    });

    it('rejects float bucket_minutes like 5.5 with isError (#4002)', async () => {
        const res = await claudishTraffic.handler({ bucket_minutes: 5.5 });
        expect(res.isError).toBe(true);
        expect(res.content[0].text).toMatch(/integer/);
    });

    it('rejects bucket_minutes above 1440 with isError (#4002)', async () => {
        const res = await claudishTraffic.handler({ bucket_minutes: 2000 });
        expect(res.isError).toBe(true);
    });

    it('rejects max_output_length below 500 (#4002)', async () => {
        // The schema clamps, but the runtime guard catches NaN/0/negative bypass.
        const res = await claudishTraffic.handler({ bucket_minutes: 30, max_output_length: 100 });
        expect(res.isError).toBe(true);
        expect(res.content[0].text).toMatch(/max_output_length must be in/);
    });

    it('rejects NaN max_output_length with isError (#4002)', async () => {
        const res = await claudishTraffic.handler({ bucket_minutes: 30, max_output_length: Number.NaN });
        expect(res.isError).toBe(true);
    });
});

// ── Handler (exec mocked — never throws, distinguishes failures) ───────────

describe('claudishTraffic.handler', () => {
    beforeEach(() => {
        vi.mocked(execFile).mockReset();
    });

    it('classifies docker daemon down as an infrastructure failure (≠ nominal silence)', async () => {
        vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _opts: any, cb: any) => {
            cb(new Error('command failed'), '', 'Error response from daemon: Cannot connect to the Docker daemon');
            return {} as any;
        }) as any);
        const res = await claudishTraffic.handler({ bucket_minutes: 30 });
        const text = (res.content as any)[0].text as string;
        expect(text).toContain('DOCKER_DAEMON_UNREACHABLE');
        expect(text).toContain('infrastructure failure, NOT a silent-but-nominal sidecar');
    });

    it('renders the incident GAP report from docker logs stdout', async () => {
        vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _opts: any, cb: any) => {
            cb(null, INCIDENT_LINES.join('\n'), '');
            return {} as any;
        }) as any);
        const res = await claudishTraffic.handler({ bucket_minutes: 30, since: '12h' });
        const text = (res.content as any)[0].text as string;
        expect(text).toContain('GAP: traffic STOPPED at 2026-09-02T13:52:23Z');
        expect(text).toContain('Collection: docker logs --timestamps --since 12h claudish-proxy');
    });

    it('rejects an injected container name without executing anything', async () => {
        const res = await claudishTraffic.handler({ bucket_minutes: 30, container: 'x; rm -rf /' });
        const text = (res.content as any)[0].text as string;
        expect(text).toContain('Invalid');
        expect(execFile).not.toHaveBeenCalled();
    });

    it('renders the LOCAL collection line for empty docker_context (#1169)', async () => {
        // Causal end-to-end: before #1169 this returned "Invalid 'docker_context'"
        // (empty string failed NAME_RE); after, "" selects the local default
        // context — the rendered Collection line carries no --context flag.
        vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _opts: any, cb: any) => {
            cb(null, INCIDENT_LINES.join('\n'), '');
            return {} as any;
        }) as any);
        const res = await claudishTraffic.handler({ bucket_minutes: 30, since: '12h', docker_context: '' });
        const text = (res.content as any)[0].text as string;
        expect(text).toContain('Collection: docker logs --timestamps --since 12h claudish-proxy');
        expect(text).not.toContain('--context');
    });

    it('flags collection INCOMPLETE when exec fails with partial stdout (review F1, #1080)', async () => {
        // 60s timeout / 128MB maxBuffer kill exec AFTER stdout was emitted — the corpus
        // tail is missing and a GAP verdict on it is unreliable. Before the fix, this
        // rendered as a complete report (the incident failure mode, inverted).
        vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _opts: any, cb: any) => {
            cb(new Error('maxBuffer length exceeded'), INCIDENT_LINES.join('\n'), '');
            return {} as any;
        }) as any);
        const res = await claudishTraffic.handler({ bucket_minutes: 30, since: '12h' });
        const text = (res.content as any)[0].text as string;
        expect(text).toContain('⚠ collection INCOMPLETE (exec: maxBuffer length exceeded)');
        expect(text).toContain('GAP verdict confidence reduced');
        expect(text).toContain('GAP: traffic STOPPED at 2026-09-02T13:52:23Z');
    });

    it('rejects non-integer bucket_minutes — the message promise is now enforced', async () => {
        const res = await claudishTraffic.handler({ bucket_minutes: 2.5 });
        const text = (res.content as any)[0].text as string;
        expect(text).toContain('bucket_minutes must be an integer');
        // #4005 item 1 — the refusal must be flagged isError, or the LLM client reads it as a success
        expect((res as any).isError).toBe(true);
        expect(execFile).not.toHaveBeenCalled();
    });

    it('never throws — unexpected exec crash is returned as text', async () => {
        vi.mocked(execFile).mockImplementation((() => {
            throw new Error('boom');
        }) as any);
        const res = await claudishTraffic.handler({ bucket_minutes: 30 });
        const text = (res.content as any)[0].text as string;
        expect(text).toContain('unexpected failure');
    });

    // ── Container-name fallback (invariant 8, ai-01 05/09) ────────────────────

    it('auto-selects the single discovered claudish* container when the default is absent', async () => {
        vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _opts: any, cb: any) => {
            if (_args.includes('ps')) {
                cb(null, 'claudish-sidecar\n', '');
            } else if (_args[_args.length - 1] === 'claudish-proxy') {
                cb(new Error('exit 1'), '', 'Error response from daemon: No such container: claudish-proxy');
            } else {
                cb(null, INCIDENT_LINES.join('\n'), '');
            }
            return {} as any;
        }) as any);
        const res = await claudishTraffic.handler({ bucket_minutes: 30, since: '12h' });
        const text = (res.content as any)[0].text as string;
        expect(text).toContain("auto-selected 'claudish-sidecar'");
        expect(text).toContain('GAP: traffic STOPPED at 2026-09-02T13:52:23Z');
        expect(text).toContain('Collection: docker logs --timestamps --since 12h claudish-sidecar');
    });

    it('never silently substitutes an explicitly-passed container — suggests instead', async () => {
        vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _opts: any, cb: any) => {
            if (_args.includes('ps')) {
                cb(null, 'claudish-sidecar\n', '');
            } else {
                cb(new Error('exit 1'), '', 'Error response from daemon: No such container: claudish-proxy');
            }
            return {} as any;
        }) as any);
        const res = await claudishTraffic.handler({ bucket_minutes: 30, container: 'claudish-proxy' });
        const text = (res.content as any)[0].text as string;
        expect(text).toContain('CONTAINER_NOT_FOUND');
        expect(text).toContain('Available claudish container(s) here: claudish-sidecar');
        expect(text).not.toContain('auto-selected');
        expect(execFile).toHaveBeenCalledTimes(2);
    });

    it('lists candidates without substituting when discovery is ambiguous', async () => {
        vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _opts: any, cb: any) => {
            if (_args.includes('ps')) {
                cb(null, 'claudish-sidecar\nclaudish-relay\n', '');
            } else {
                cb(new Error('exit 1'), '', 'Error: No such container: claudish-proxy');
            }
            return {} as any;
        }) as any);
        const res = await claudishTraffic.handler({ bucket_minutes: 30 });
        const text = (res.content as any)[0].text as string;
        expect(text).toContain('CONTAINER_NOT_FOUND');
        expect(text).toContain('claudish-sidecar, claudish-relay');
        expect(text).not.toContain('auto-selected');
        expect(execFile).toHaveBeenCalledTimes(2);
    });

    it('keeps the plain failure when container discovery itself fails', async () => {
        vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _opts: any, cb: any) => {
            if (_args.includes('ps')) {
                cb(new Error('exit 1'), '', 'Error response from daemon: Cannot connect to the Docker daemon');
            } else {
                cb(new Error('exit 1'), '', 'Error: No such container: claudish-proxy');
            }
            return {} as any;
        }) as any);
        const res = await claudishTraffic.handler({ bucket_minutes: 30 });
        const text = (res.content as any)[0].text as string;
        expect(text).toContain('CONTAINER_NOT_FOUND');
        expect(text).not.toContain('Available claudish container(s)');
        expect(text).toContain('infrastructure failure, NOT a silent-but-nominal sidecar');
    });
});
// -- Rotation : docker sert l'ANCIEN fichier a `--since` -----------------------
//
// Signale par myia-ai-01:claudish (msg-20260906T111731-2sr7e4), reproduit sur
// ai-01 le 06/09/2026 : claudish-sidecar, up 13,6 h, `--tail 3` rend une ligne
// vieille de 55 s tandis que `--since 1h` ne rend RIEN. L'outil concluait alors
// "NOMINAL (no output): idle since before the window, or freshly created".
//
// Ce que ces tests gardent : l'outil ne doit affirmer AUCUN etat present quand
// son corpus s'arrete avant le processus en cours -- ni une silence nominale,
// ni un arret de trafic.
describe('renderTrafficReport -- rotated corpus (docker --since sert le fichier tourne)', () => {
    const baseOpts = {
        bucketMinutes: 30,
        since: '1h',
        container: 'claudish-sidecar',
        command: 'docker logs --timestamps --since 1h claudish-sidecar',
        maxOutputLength: 20000,
    };
    const now = Date.parse('2026-09-06T11:56:02.000Z');
    const FRESH = Date.parse('2026-09-06T11:55:07.000Z');   // sonde --tail : il y a 55 s

    it('corpus VIDE + sonde recente => UNKNOWN, jamais "NOMINAL (no output)"', () => {
        const report = renderTrafficReport(parseClaudishLogLines([]), {
            ...baseOpts, now, currentTailTs: FRESH,
        });
        expect(report).toContain('ROTATED CORPUS');
        expect(report).toContain('NOTHING AT ALL');
        expect(report).toContain('UNKNOWN: no verdict possible');
        expect(report).not.toContain('NOMINAL (no output)');
        expect(report).not.toContain('NOMINAL (silent)');
    });

    it('corpus NON vide mais perime + sonde recente => UNKNOWN, jamais "NOMINAL (silent)"', () => {
        const parse = parseClaudishLogLines([
            BANNER('2026-09-05T21:15:13.000000000Z'),
            RESP('2026-09-05T21:45:05.000000000Z'),
        ]);
        const report = renderTrafficReport(parse, { ...baseOpts, now, currentTailTs: FRESH });
        expect(report).toContain('ROTATED CORPUS');
        expect(report).toContain('2026-09-05T21:45:05Z');   // queue du corpus
        expect(report).toContain('2026-09-06T11:55:07Z');   // queue du fichier courant
        expect(report).toContain('UNKNOWN: no verdict possible');
        expect(report).not.toContain('NOMINAL (silent)');
    });

    it('invalide AUSSI le GAP -- un arret lu sur le vieux fichier est aussi faux qu une silence', () => {
        // Sans la garde, ce corpus rend "GAP: traffic STOPPED at 2026-09-02T13:52:23Z".
        // C'est une affirmation au present tiree de preuves qui s'arretent avant le
        // processus en cours : elle est fausse exactement comme le NOMINAL.
        const parse = parseClaudishLogLines(INCIDENT_LINES);
        const report = renderTrafficReport(parse, {
            ...baseOpts, since: '12h', now, currentTailTs: FRESH,
        });
        expect(report).toContain('UNKNOWN: no verdict possible');
        expect(report).not.toContain('GAP: traffic STOPPED');
        expect(report).not.toContain('VERDICT: traffic ACTIVE');
    });

    it('sonde ABSENTE => comportement anterieur intact (l absence de preuve n est pas une preuve)', () => {
        const report = renderTrafficReport(parseClaudishLogLines([]), { ...baseOpts, now });
        expect(report).toContain('NOMINAL (no output)');
        expect(report).not.toContain('ROTATED CORPUS');
        expect(report).not.toContain('UNKNOWN: no verdict possible');
    });

    it('sonde SANS horodatage (null) => pas de rotation deduite', () => {
        const report = renderTrafficReport(parseClaudishLogLines([]), {
            ...baseOpts, now, currentTailTs: null,
        });
        expect(report).toContain('NOMINAL (no output)');
        expect(report).not.toContain('ROTATED CORPUS');
    });

    it('ecart sous la tolerance de 2 min => pas de rotation (derive d horloge entre 2 lectures)', () => {
        const parse = parseClaudishLogLines([RESP('2026-09-06T11:54:30.000000000Z')]);
        const report = renderTrafficReport(parse, {
            ...baseOpts, now, currentTailTs: Date.parse('2026-09-06T11:55:07.000Z'), // +37 s
        });
        expect(report).not.toContain('ROTATED CORPUS');
        expect(report).toContain('NOMINAL (silent)');
    });

    // #5142 suivi (ai-01, point 2) — un siege simplement CALME n est pas « tourne » : avec
    // since:"2h" et une derniere ligne vieille de 3 h, --since ne rend rien et la sonde
    // montre que le fichier COURANT finit avant la fenetre. On dit l age de cette ligne.
    it('#5142 suivi — siege CALME (sonde avant la fenetre) => SEAT QUIET + age, pas ROTATED', () => {
        const quietNow = Date.parse('2026-12-23T12:00:00.000Z');
        const lastLine = Date.parse('2026-12-23T09:00:00.000Z'); // 3 h avant now
        const report = renderTrafficReport(parseClaudishLogLines([]), {
            ...baseOpts, since: '2h', now: quietNow, currentTailTs: lastLine,
        });
        expect(report).toContain('SEAT QUIET');
        expect(report).toContain('2026-12-23T09:00:00Z');
        expect(report).toContain('3h00 ago');
        expect(report).not.toContain('ROTATED CORPUS');
        expect(report).not.toContain('UNKNOWN: no verdict possible');
        expect(report).toContain('NOMINAL (no output)');
    });
});

describe('filterRawLinesToWindow (#5142)', () => {
    it('ne garde que les lignes dont l horodatage tombe dans la fenetre', () => {
        const windowStart = Date.parse('2026-12-23T10:00:00.000Z');
        const kept = filterRawLinesToWindow(
            [
                '2026-12-23T09:00:00.000000000Z   [resp] anthropic model=glm-5.2 reqN=1',
                '2026-12-23T10:00:00.000000000Z [claudish] [Request] model=m handler=ComposedHandler src=direct stream msgs=1 max_tokens=1 ua=cli',
                '2026-12-23T11:00:00.000000000Z   [ttft] anthropic model=glm-5.2 reqN=2',
                'a line without a stamp',
            ],
            windowStart
        );
        expect(kept).toHaveLength(2);
        expect(kept[0]).toContain('2026-12-23T10:00:00');
        expect(kept[1]).toContain('2026-12-23T11:00:00');
    });

    it('sans fenetre (since illisible), rend les lignes telles quelles', () => {
        const raw = ['2026-12-23T09:00:00.000000000Z x', 'y'];
        expect(filterRawLinesToWindow(raw, null)).toEqual(raw);
    });
});

describe('claudishTraffic.handler -- sonde de rotation', () => {
    beforeEach(() => {
        vi.mocked(execFile).mockReset();
    });

    it('ne sonde PAS quand la queue du corpus est fraiche (aucun exec superflu)', async () => {
        const fresh = new Date(Date.now() - 30_000).toISOString().replace('Z', '000000Z');
        vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _opts: any, cb: any) => {
            cb(null, REQ(fresh, 'glm-5.2', 'ComposedHandler', 'myia-ai-01', UA_CLI), '');
            return {} as any;
        }) as any);
        await claudishTraffic.handler({ bucket_minutes: 30, container: 'claudish-sidecar' });
        expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1);
    });

    // #5142 — la branche ROTATED CORPUS ne rend plus UNKNOWN en renvoyant a l'appelant une
    // relance `--tail` que le schema n'expose pas : l'outil relit LUI-MEME le fichier
    // courant par `--tail` borne (paliers 1 000 → 300 → 100, mesure du 15/12 sur po-2024),
    // filtre par horodatage sur la fenetre demandee, et rend le verdict sur CE corpus.
    const tailArgOf = (call: any[]) => (call[1] as string[])[(call[1] as string[]).indexOf('--tail') + 1];

    it('corpus tourne + sonde recente => relit le fichier COURANT par --tail ; le verdict vient de la relecture', async () => {
        const fresh = new Date(Date.now() - 40_000).toISOString().replace('Z', '000000Z');
        vi.mocked(execFile).mockImplementation(((file: string, args: string[], _opts: any, cb: any) => {
            // `--since` sert le fichier TOURNE (vieux), `--tail` le fichier COURANT.
            if (args.includes('--tail')) cb(null, TTFT(fresh), '');
            else cb(null, RESP('2026-09-05T21:45:05.000000000Z'), '');
            return {} as any;
        }) as any);
        const res = await claudishTraffic.handler({ bucket_minutes: 30, container: 'claudish-sidecar' });
        const text = (res.content as any)[0].text as string;
        // appel 1 = --since (tourne), appel 2 = sonde --tail 5, appel 3 = relecture --tail 1000
        expect(vi.mocked(execFile)).toHaveBeenCalledTimes(3);
        expect(tailArgOf(vi.mocked(execFile).mock.calls[1])).toBe('5');
        expect(tailArgOf(vi.mocked(execFile).mock.calls[2])).toBe('1000');
        expect(text).toContain('CORPUS SOURCE (#5142)');   // le corpus tourne est ecarte, et dit
        expect(text).toContain('--tail 1000');
        expect(text).toContain('The rotated corpus is discarded');
        expect(text).toContain('RELAY:');                   // la ligne [ttft] relue porte le verdict
        expect(text).not.toContain('UNKNOWN: no verdict possible');
        expect(text).not.toContain('NOMINAL');
    });

    it('#5142 — --since VIDE alors que le fichier courant est frais => relu par --tail, jamais UNKNOWN', async () => {
        // Critere d'acceptation de l'issue : `--since` rend rien (fichier tourne) mais le
        // fichier courant ecrit. Avant : UNKNOWN + « Re-read with a bounded --tail »
        // (inexecutable, le schema n'a pas de parametre tail).
        const fresh = new Date(Date.now() - 60_000).toISOString().replace('Z', '000000Z');
        vi.mocked(execFile).mockImplementation(((file: string, args: string[], _opts: any, cb: any) => {
            if (!args.includes('--tail')) { cb(null, '', ''); return {} as any; }   // --since: rien
            cb(null, REQ(fresh, 'glm-5.2', 'ComposedHandler', 'myia-po-2024', UA_CLI), '');
            return {} as any;
        }) as any);
        const res = await claudishTraffic.handler({ bucket_minutes: 30, since: '2h', container: 'claudish-sidecar' });
        const text = (res.content as any)[0].text as string;
        expect(text).not.toContain('UNKNOWN: no verdict possible');
        expect(text).toContain('Requests parsed: 1');
        expect(text).toContain('VERDICT: traffic ACTIVE');
        expect(text).toContain('CORPUS SOURCE (#5142)');
        expect(text).toContain('--tail 1000');
        // la fenetre reellement couverte est dite (la [Request] fraiche est dans la fenetre)
        expect(text).toMatch(/Window actually covered by the re-read: 20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z → \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/);
    });

    it('#5142 — paliers : --tail 1000 rend zero octet, --tail 300 rend les lignes => 300 est retenu', async () => {
        const fresh = new Date(Date.now() - 60_000).toISOString().replace('Z', '000000Z');
        vi.mocked(execFile).mockImplementation(((file: string, args: string[], _opts: any, cb: any) => {
            if (!args.includes('--tail')) { cb(null, RESP('2026-09-05T21:45:05.000000000Z'), ''); return {} as any; }
            const n = args[args.indexOf('--tail') + 1];
            if (n === '5') { cb(null, TTFT(fresh), ''); return {} as any; }
            if (n === '1000') { cb(null, '', ''); return {} as any; }   // mesure 15/12 : grand N -> zero octet
            cb(null, REQ(fresh, 'glm-5.2', 'ComposedHandler', 'myia-po-2024', UA_CLI), '');
            return {} as any;
        }) as any);
        const res = await claudishTraffic.handler({ bucket_minutes: 30, since: '2h', container: 'claudish-sidecar' });
        const text = (res.content as any)[0].text as string;
        const tailArgs = vi.mocked(execFile).mock.calls.map(c => c[1]).filter(a => a.includes('--tail')).map(a => a[a.indexOf('--tail') + 1]);
        expect(tailArgs).toEqual(['5', '1000', '300']);
        expect(text).toContain('--tail 300');
        expect(text).toContain('Requests parsed: 1');
        expect(text).toContain('VERDICT: traffic ACTIVE');
        expect(text).not.toContain('UNKNOWN: no verdict possible');
    });

    it('#5142 — echelle vide (1000, 300, 100 rendent zero octet) => UNKNOWN demeure, le rapport dit l echelle essayee', async () => {
        vi.mocked(execFile).mockImplementation(((file: string, args: string[], _opts: any, cb: any) => {
            if (!args.includes('--tail')) { cb(null, RESP('2026-09-05T21:45:05.000000000Z'), ''); return {} as any; }
            const n = args[args.indexOf('--tail') + 1];
            if (n === '5') { cb(null, RESP(new Date(Date.now() - 40_000).toISOString().replace('Z', '000000Z')), ''); return {} as any; }
            cb(null, '', '');   // fichier courant illisible par --tail
            return {} as any;
        }) as any);
        const res = await claudishTraffic.handler({ bucket_minutes: 30, container: 'claudish-sidecar' });
        const text = (res.content as any)[0].text as string;
        expect(text).toContain('UNKNOWN: no verdict possible');
        expect(text).toContain('the ladder --tail 1000 → 300 → 100 returned no line either');
        expect(text).toContain('UNKNOWN stands');
    });

    // #5142 suivi (ai-01, point 1) — la derniere ligne RELUE (all.lastLineTs) est comparee a
    // celle de la sonde (currentTailTs) : un palier EN RETARD compte comme un echec. Sinon
    // des lignes du fichier tourne, filtrees a vide, donneraient un faux "NOMINAL (no output)".
    it('#5142 suivi — palier 1000 EN RETARD sur la sonde => compte comme un echec, palier 300 relu', async () => {
        const nowMs = Date.now();
        const fresh = new Date(nowMs - 60_000).toISOString().replace('Z', '000000Z');
        const stale = new Date(nowMs - 8 * 3_600_000).toISOString().replace('Z', '000000Z');
        vi.mocked(execFile).mockImplementation(((file: string, args: string[], _opts: any, cb: any) => {
            if (!args.includes('--tail')) { cb(null, RESP(stale), ''); return {} as any; }   // --since: fichier tourne
            const n = args[args.indexOf('--tail') + 1];
            if (n === '5') { cb(null, TTFT(fresh), ''); return {} as any; }                   // sonde: fichier courant frais
            if (n === '1000') { cb(null, REQ(stale, 'fict-model-stale', 'ComposedHandler', 'myia-po-2024', UA_CLI), ''); return {} as any; } // retombe sur le tourne
            cb(null, REQ(fresh, 'glm-5.2', 'ComposedHandler', 'myia-po-2024', UA_CLI), '');
            return {} as any;
        }) as any);
        const res = await claudishTraffic.handler({ bucket_minutes: 30, since: '2h', container: 'claudish-sidecar' });
        const text = (res.content as any)[0].text as string;
        const tailArgs = vi.mocked(execFile).mock.calls.map(c => c[1]).filter(a => a.includes('--tail')).map(a => a[a.indexOf('--tail') + 1]);
        expect(tailArgs).toEqual(['5', '1000', '300']);
        expect(text).toContain('CORPUS SOURCE (#5142)');
        expect(text).toContain('--tail 300');
        expect(text).toContain('Rung(s) rejected as lagging the current tail: --tail 1000');
        expect(text).toContain('Requests parsed: 1');
        expect(text).toContain('VERDICT: traffic ACTIVE');
        expect(text).not.toContain('fict-model-stale');
        expect(text).not.toContain('NOMINAL (no output)');
        expect(text).not.toContain('UNKNOWN: no verdict possible');
    });

    it('#5142 suivi — tous les paliers EN RETARD => UNKNOWN, jamais un faux "NOMINAL (no output)"', async () => {
        const nowMs = Date.now();
        const fresh = new Date(nowMs - 60_000).toISOString().replace('Z', '000000Z');
        const stale = new Date(nowMs - 8 * 3_600_000).toISOString().replace('Z', '000000Z');
        vi.mocked(execFile).mockImplementation(((file: string, args: string[], _opts: any, cb: any) => {
            if (!args.includes('--tail')) { cb(null, RESP(stale), ''); return {} as any; }
            const n = args[args.indexOf('--tail') + 1];
            if (n === '5') { cb(null, TTFT(fresh), ''); return {} as any; }
            cb(null, REQ(stale, 'fict-model-stale', 'ComposedHandler', 'myia-po-2024', UA_CLI), '');
            return {} as any;
        }) as any);
        const res = await claudishTraffic.handler({ bucket_minutes: 30, since: '2h', container: 'claudish-sidecar' });
        const text = (res.content as any)[0].text as string;
        expect(text).toContain('UNKNOWN: no verdict possible');
        expect(text).toContain('returned only lines lagging the probe');
        expect(text).toContain('--tail 1000 ended at');
        expect(text).not.toContain('NOMINAL (no output)');
        expect(text).not.toContain('Requests parsed: 1');
    });

    // Garde de verdict (ai-01, point 3) : la sonde tourne (corpus vieux de 10 min, au-dela de
    // la tolerance) mais rend la MEME derniere ligne — pas de rotation. Sans la garde
    // `if (rotated)`, le handler relirait le fichier courant et ecrirait CORPUS SOURCE a tort.
    it('#5142 suivi — sonde lancee mais corpus NON tourne => aucune relecture --tail', async () => {
        const tenMin = new Date(Date.now() - 10 * 60_000).toISOString().replace('Z', '000000Z');
        vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _opts: any, cb: any) => {
            cb(null, REQ(tenMin, 'glm-5.2', 'ComposedHandler', 'myia-po-2024', UA_CLI), '');
            return {} as any;
        }) as any);
        const res = await claudishTraffic.handler({ bucket_minutes: 30, container: 'claudish-sidecar' });
        const text = (res.content as any)[0].text as string;
        expect(vi.mocked(execFile)).toHaveBeenCalledTimes(2);   // --since + sonde --tail 5 seulement
        expect(vi.mocked(execFile).mock.calls.some(c => (c[1] as string[]).includes('1000'))).toBe(false);
        expect(text).not.toContain('CORPUS SOURCE (#5142)');
        expect(text).not.toContain('ROTATED CORPUS');
        expect(text).toContain('VERDICT: traffic ACTIVE');
    });

    // Point 2 : un siege simplement calme n est pas « tourne ». since:"2h", derniere ligne
    // vieille de 3 h => --since ne rend rien, la sonde montre la ligne de 3 h : on dit son age.
    it('#5142 suivi — siege CALME (since 2h, derniere ligne il y a 3 h) => age de la ligne, pas ROTATED', async () => {
        const at = Date.now() - 3 * 3_600_000;
        const threeHoursLine = new Date(at).toISOString().replace('Z', '000000Z');
        const threeHoursIso = new Date(at).toISOString().replace(/\.\d{3}Z$/, 'Z');
        vi.mocked(execFile).mockImplementation(((file: string, args: string[], _opts: any, cb: any) => {
            if (!args.includes('--tail')) { cb(null, '', ''); return {} as any; }   // --since 2h: rien
            cb(null, TTFT(threeHoursLine), '');                                      // sonde: le fichier courant finit il y a 3 h
            return {} as any;
        }) as any);
        const res = await claudishTraffic.handler({ bucket_minutes: 30, since: '2h', container: 'claudish-sidecar' });
        const text = (res.content as any)[0].text as string;
        expect(vi.mocked(execFile)).toHaveBeenCalledTimes(2);   // --since + sonde, aucune relecture --tail
        expect(text).toContain('SEAT QUIET');
        expect(text).toContain(threeHoursIso);
        expect(text).toMatch(/3h\d{2} ago/);
        expect(text).not.toContain('ROTATED CORPUS');
        expect(text).not.toContain('UNKNOWN: no verdict possible');
        expect(text).toContain('NOMINAL (no output)');
    });

    // Point 3 : le filtre de fenetre de la relecture. La relecture rend une ligne fraiche
    // (dans la fenetre) ET une ligne de 6 h ; seule la fraiche est retenue. Sans le filtre,
    // l ancienne serait comptee ("Requests parsed: 2").
    it('#5142 suivi — le filtre de fenetre ecarte les lignes relues hors fenetre', async () => {
        const nowMs = Date.now();
        const fresh = new Date(nowMs - 60_000).toISOString().replace('Z', '000000Z');
        const old = new Date(nowMs - 6 * 3_600_000).toISOString().replace('Z', '000000Z');
        vi.mocked(execFile).mockImplementation(((file: string, args: string[], _opts: any, cb: any) => {
            if (!args.includes('--tail')) { cb(null, RESP(old), ''); return {} as any; }
            const n = args[args.indexOf('--tail') + 1];
            if (n === '5') { cb(null, TTFT(fresh), ''); return {} as any; }
            cb(
                null,
                [
                    REQ(old, 'fict-model-hors-fenetre', 'ComposedHandler', 'myia-po-2024', UA_CRON),
                    REQ(fresh, 'glm-5.2', 'ComposedHandler', 'myia-po-2024', UA_CLI),
                ].join('\n'),
                ''
            );
            return {} as any;
        }) as any);
        const res = await claudishTraffic.handler({ bucket_minutes: 30, since: '2h', container: 'claudish-sidecar' });
        const text = (res.content as any)[0].text as string;
        expect(text).toContain('CORPUS SOURCE (#5142)');
        expect(text).toContain('Requests parsed: 1');
        expect(text).toContain('1 of 2 lines read by --tail 1000 fall inside the requested window');
        expect(text).not.toContain('fict-model-hors-fenetre');
    });
});

// ── Relay mode (#4769) ─────────────────────────────────────────────────────
//
// Mesure du 16/11 sur le sidecar claudish de ce siège (relais actif) : 19
// [Request] jusqu'à 00:08:50Z, puis 3 420 lignes [ttft] en 6 h 29 SANS AUCUNE
// [Request] — le routage se fait sur le hub, et le sidecar n'écrit pas de ligne
// [Request] en relais. L'outil rendait « GAP: traffic STOPPED at 00:08:50Z »
// alors que le sidecar relayait du trafic en continu (constat #4769, ai-01).
//
// Fixture synthétique exigée par l'issue : modèles et hôte FICTIFS, aucune
// adresse réelle.
describe('relay mode (#4769) — un sidecar en relais n ecrit AUCUNE ligne [Request]', () => {
    const RELAY_SWITCH = (ts: string) =>
        `${ts} [Relay] upstream http://relay.invalid:9999 healthy again → NOMINAL (relay resumed) — queue RECOVERED→NOMINAL 61.0s = wait 60.0s (cooldown floor 60s) + probe 1.0s`;
    const LOCAL_SWITCH = (ts: string) =>
        `${ts} [Relay] upstream http://relay.invalid:9999 DOWN after 2 failure(s) (forward-connect: Error: socket closed) → AUTONOMOUS`;
    const RELAY_TTFT = (ts: string, model: string) =>
        `${ts}   [ttft] anthropic model=${model} reqN=56 headers=1200ms firstEvent=0ms total=1200ms`;

    const RELAY_LINES = [
        REQ('2026-11-16T00:00:00.000000000Z', 'fict-model-alpha', 'ComposedHandler', 'myia-po-fict', UA_CLI),
        REQ('2026-11-16T00:05:00.000000000Z', 'fict-model-beta', 'ComposedHandler', 'myia-po-fict', UA_CLI),
        RELAY_SWITCH('2026-11-16T00:06:00.000000000Z'),
        RELAY_TTFT('2026-11-16T00:10:00.000000000Z', 'fict-model-alpha'),
        RELAY_TTFT('2026-11-16T00:11:00.000000000Z', 'fict-model-gamma'),
        RELAY_TTFT('2026-11-16T00:12:00.000000000Z', 'fict-model-alpha'),
        RELAY_TTFT('2026-11-16T00:13:00.000000000Z', 'fict-model-gamma'),
    ];
    const NOW_RELAY = Date.parse('2026-11-16T00:20:00.000Z');
    const renderRelay = (lines = RELAY_LINES, now = NOW_RELAY, extra: Record<string, unknown> = {}) =>
        renderTrafficReport(parseClaudishLogLines(lines), {
            bucketMinutes: 5,
            since: '1h',
            container: 'claudish-sidecar',
            command: 'docker logs --timestamps --since 1h claudish-sidecar',
            maxOutputLength: 20000,
            now,
            ...extra,
        });

    it('rend RELAY: et ni "GAP: traffic STOPPED" ni "NOMINAL (silent)"', () => {
        const report = renderRelay();
        expect(report).toContain('RELAY: this sidecar forwards to the hub since 2026-11-16T00:06:00Z');
        expect(report).not.toContain('GAP: traffic STOPPED');
        expect(report).not.toContain('NOMINAL (silent)');
    });

    it('cite la bascule comme preuve et compte les [ttft] par modele DEMANDE', () => {
        const report = renderRelay();
        expect(report).toContain('relay resumed');            // preuve = ligne mesuree
        expect(report).toContain('fict-model-alpha 2, fict-model-gamma 2');
        expect(report).toContain('NOT the model the hub served');
        // Le modele de la periode pre-relais ne doit pas etre compte comme relaye
        expect(report).not.toContain('fict-model-beta 1');
    });

    it('une bascule locale PLUS RECENTE termine le relais : GAP redevient le verdict', () => {
        const report = renderRelay(
            [...RELAY_LINES, LOCAL_SWITCH('2026-11-16T00:15:00.000000000Z')],
            Date.parse('2026-11-16T01:00:00.000Z') // 55 min apres la derniere requete
        );
        expect(report).not.toContain('RELAY:');
        expect(report).toContain('GAP: traffic STOPPED at 2026-11-16T00:05:00Z');
    });

    // #5201 — `[Relay] forward failed (…) → this request served LOCALLY` is
    // logged PER FAILING REQUEST (claudish relay.ts:505); the mode only changes
    // when the consecutive-failure threshold logs `→ AUTONOMOUS` (relay.ts:488).
    // Reading the fallback as a switch terminated the relay state, so a single
    // transient transfer error turned a NOMINAL relay into GAP / silent.
    const PER_REQUEST_FALLBACK = (ts: string) =>
        `${ts} [Relay] forward failed (forward-connect: Error: socket closed) → this request served LOCALLY [1/2 before AUTONOMOUS]`;

    it('une ligne de repli par requete n est PAS une bascule : le relais reste RELAY', () => {
        const report = renderRelay([
            ...RELAY_LINES,
            PER_REQUEST_FALLBACK('2026-11-16T00:14:00.000000000Z'),
        ]);
        expect(report).toContain('RELAY: this sidecar forwards to the hub since 2026-11-16T00:06:00Z');
        expect(report).not.toContain('GAP: traffic STOPPED');
        expect(report).not.toContain('NOMINAL (silent)');
    });

    it('le repli par requete ne desactive pas l inference : [ttft] sans [Request] restent RELAY', () => {
        const report = renderRelay([
            PER_REQUEST_FALLBACK('2026-11-16T00:10:30.000000000Z'),
            RELAY_TTFT('2026-11-16T00:11:00.000000000Z', 'fict-model-alpha'),
            RELAY_TTFT('2026-11-16T00:12:00.000000000Z', 'fict-model-gamma'),
        ]);
        expect(report).toContain('RELAY:');
        expect(report).toContain('INFERRED');
        expect(report).not.toContain('NOMINAL (silent)');
        expect(report).not.toContain('GAP: traffic STOPPED');
    });

    it('parseur : le repli n entre pas dans modeSwitches, `→ AUTONOMOUS` y entre', () => {
        const fallback = parseClaudishLogLines([
            PER_REQUEST_FALLBACK('2026-11-16T00:14:00.000000000Z'),
        ]);
        expect(fallback.modeSwitches).toHaveLength(0);
        const down = parseClaudishLogLines([LOCAL_SWITCH('2026-11-16T00:15:00.000000000Z')]);
        expect(down.modeSwitches).toHaveLength(1);
        expect(down.modeSwitches[0].mode).toBe('local');
    });

    it('infere le relais quand la fenetre ne contient AUCUNE ligne de bascule', () => {
        // --since 30m pendant que le relais dure depuis 6 h : aucune bascule dans
        // la fenetre, mais des [ttft] sans [Request]. L'ancien rendu : NOMINAL silent.
        const report = renderRelay(RELAY_LINES.filter(l => !l.includes('[Relay]')));
        expect(report).toContain('RELAY:');
        expect(report).toContain('INFERRED');
        expect(report).not.toContain('NOMINAL');
        expect(report).not.toContain('GAP: traffic STOPPED');
    });

    it('un corpus SANS [Request] mais avec des [ttft] infere le relais (pas "NOMINAL (silent)")', () => {
        const report = renderRelay(RELAY_LINES.filter(l => !l.includes('[Request]') && !l.includes('[Relay]')));
        expect(report).toContain('RELAY:');
        expect(report).toContain('no [Request] in window');
        expect(report).not.toContain('NOMINAL (silent)');
    });

    it('un [resp] seul avec ZERO requete reste NOMINAL (silent) : response-only n est pas du relais', () => {
        const report = renderRelay([RESP('2026-11-16T00:10:00.000000000Z')]);
        expect(report).toContain('NOMINAL (silent)');
        expect(report).not.toContain('RELAY:');
    });

    it('un corpus rotationne reste UNKNOWN, jamais RELAY (le passe ne prouve pas le present)', () => {
        // Derniere ligne du corpus tres ancienne + sonde --tail recente = rotation :
        // l'invariant rotation prime, meme si la forme du corpus ressemble au relais.
        const report = renderRelay(
            [
                RELAY_SWITCH('2026-11-16T00:06:00.000000000Z'),
                RELAY_TTFT('2026-11-16T00:10:00.000000000Z', 'fict-model-alpha'),
            ],
            NOW_RELAY,
            { currentTailTs: Date.parse('2026-11-16T00:19:00.000Z') }
        );
        expect(report).toContain('ROTATED CORPUS');
        expect(report).toContain('UNKNOWN: no verdict possible');
        expect(report).not.toContain('RELAY:');
    });

    // #5175 — sur un siege en relais l'histogramme comptait 3,7 % des reponses (265
    // [Request] pour 7 227 [ttft], po-2024, 24 h ; 17 des 24 heures sans [Request]).
    // Il compte desormais les lignes [ttft] (une par reponse servie), et l'en-tete dit
    // quelle ligne est comptee.
    it('#5175 — journal de relais (reponses SANS [Request]) : l histogramme somme toutes les reponses de la fenetre', () => {
        const relayOnly = RELAY_LINES.filter(l => !l.includes('[Request]'));
        const report = renderRelay(relayOnly);
        expect(report).toContain('counted lines: [ttft] responses of the window — NOT [Request] (relay seat: [Request] lines are absent by construction)');
        expect(report).toContain('total 4 response(s) — 4 relayed + 0 local, equal to the sum of the rows');
        const rows = report.split('\n').filter(l => l.includes('(relayed [ttft] — requested model:'));
        expect(rows.length).toBeGreaterThan(0);
        const sum = rows.reduce((s, l) => s + Number(/\s(\d+)\s+\(relayed \[ttft\]/.exec(l)![1]), 0);
        expect(sum).toBe(4);   // les 4 [ttft] de la fenetre (00:10 -> 00:13), aucune ligne [Request]
        expect(report).toMatch(/relayed \[ttft\] — requested model: fict-model-alpha 2, fict-model-gamma 2/);
        // moins de la moitie des reponses en [Request] : le partage cron/interactif est NON MESURABLE
        expect(report).toContain('interactive/cron split NOT MEASURABLE');
        expect(report).not.toContain('1 # ≈ 1 req');
    });

    it('#5175 — moins de la moitie des reponses en [Request] (hors verdict RELAY) : split NON MESURABLE et histogramme sur [ttft]', () => {
        // 1 [Request] pour 5 [ttft] : le seuil de l'issue est « moins de la moitie ».
        // La bascule locale `→ AUTONOMOUS` garde relayActive=false : c'est le ratio qui decide.
        const report = renderRelay([
            REQ('2026-11-16T00:05:00.000000000Z', 'fict-model-beta', 'ComposedHandler', 'myia-po-fict', UA_CLI),
            LOCAL_SWITCH('2026-11-16T00:06:00.000000000Z'),
            RELAY_TTFT('2026-11-16T00:10:00.000000000Z', 'fict-model-alpha'),
            RELAY_TTFT('2026-11-16T00:11:00.000000000Z', 'fict-model-alpha'),
            RELAY_TTFT('2026-11-16T00:12:00.000000000Z', 'fict-model-gamma'),
            RELAY_TTFT('2026-11-16T00:13:00.000000000Z', 'fict-model-gamma'),
            RELAY_TTFT('2026-11-16T00:14:00.000000000Z', 'fict-model-gamma'),
        ]);
        expect(report).not.toContain('RELAY:');
        expect(report).toContain('interactive/cron split NOT MEASURABLE');
        expect(report).toContain('1 [Request] line(s) cover less than half of the 5 [ttft] response(s)');
        expect(report).toContain('counted lines: [ttft] responses of the window — NOT [Request] ([Request] lines cover less than half');
        expect(report).toContain('total 5 response(s), equal to the sum of the rows');
        // hors verdict RELAY : aucune etiquette « relayed » n est posee sur ces reponses
        expect(report).not.toContain('(relayed [ttft]');
        const rows = report.split('\n').filter(l => l.includes('([ttft] — requested model:'));
        expect(rows.length).toBeGreaterThan(0);
        const sum = rows.reduce((s, l) => s + Number(/\s(\d+)\s+\(\[ttft\]/.exec(l)![1]), 0);
        expect(sum).toBe(5);
    });

    // #5175 suivi (ai-01, point 4) — fenetre MIXTE : 3 reponses LOCALES (chacune ferme une
    // [Request] du corpus, moins de 2 min apres) et 2 reponses RELAYEES apres la bascule.
    // Le ratio [Request]/[ttft] (3 pour 5) ne declenche PAS le repli : seul `relayActive`
    // choisit l histogramme reponses — sans `relayActive ||`, il retomberait sur [Request].
    it('#5175 suivi — fenetre mixte : total en-tete == lignes, aucune reponse locale dite « relayed »', () => {
        const TTFT_M = (ts: string, model: string) =>
            `${ts}   [ttft] anthropic model=${model} reqN=56 headers=1200ms firstEvent=0ms total=1200ms`;
        const lines = [
            REQ('2026-11-16T00:00:00.000000000Z', 'fict-model-delta', 'ComposedHandler', 'myia-po-fict', UA_CLI),
            TTFT_M('2026-11-16T00:00:05.000000000Z', 'fict-model-delta'),
            REQ('2026-11-16T00:02:00.000000000Z', 'fict-model-delta', 'ComposedHandler', 'myia-po-fict', UA_CLI),
            TTFT_M('2026-11-16T00:02:04.000000000Z', 'fict-model-delta'),
            REQ('2026-11-16T00:04:00.000000000Z', 'fict-model-delta', 'ComposedHandler', 'myia-po-fict', UA_CLI),
            TTFT_M('2026-11-16T00:04:03.000000000Z', 'fict-model-delta'),
            RELAY_SWITCH('2026-11-16T00:06:00.000000000Z'),
            TTFT_M('2026-11-16T00:10:00.000000000Z', 'fict-model-alpha'),
            TTFT_M('2026-11-16T00:11:00.000000000Z', 'fict-model-gamma'),
        ];
        const report = renderTrafficReport(parseClaudishLogLines(lines), {
            bucketMinutes: 5,
            since: '1h',
            container: 'claudish-sidecar',
            command: 'docker logs --timestamps --since 1h claudish-sidecar',
            maxOutputLength: 20000,
            now: NOW_RELAY,
        });
        expect(report).toContain('RELAY:');
        expect(report).toContain('counted lines: [ttft] responses of the window — NOT [Request] (relay seat: [Request] lines are absent by construction)');
        expect(report).toContain('total 5 response(s) — 2 relayed + 3 local, equal to the sum of the rows');
        const rows = report.split('\n').filter(l => l.includes('— requested model:'));
        const sum = rows.reduce((s, l) => s + Number(/\s(\d+)\s+\((?:relayed |local |mixed )?\[ttft\]/.exec(l)![1]), 0);
        expect(sum).toBe(5);   // meme total que l en-tete
        expect(rows.some(l => l.includes('(local [ttft] — requested model: fict-model-delta 3)'))).toBe(true);
        expect(rows.some(l => l.includes('(relayed [ttft] — requested model: fict-model-alpha 1, fict-model-gamma 1)'))).toBe(true);
        expect(report).not.toMatch(/relayed \[ttft\] — requested model:[^\n]*fict-model-delta/);
        // l en-tete des reponses relayees ne compte que les 2 relayees
        expect(report).toMatch(/Relayed responses — .*: fict-model-alpha 1, fict-model-gamma 1 \(2 total\)/);
        expect(report).toContain('3 local response(s)');
    });

    // #5175 suivi — le filtre de fenetre de l histogramme : une [ttft] hors fenetre n est
    // ni comptee dans le total de l en-tete ni dans les lignes.
    it('#5175 suivi — une [ttft] hors fenetre n est pas comptee par l histogramme', () => {
        const lines = [
            RELAY_SWITCH('2026-11-15T22:00:00.000000000Z'),
            RELAY_TTFT('2026-11-15T22:05:00.000000000Z', 'fict-model-hors-fenetre'),
            RELAY_TTFT('2026-11-16T00:11:00.000000000Z', 'fict-model-alpha'),
        ];
        const report = renderTrafficReport(parseClaudishLogLines(lines), {
            bucketMinutes: 5,
            since: '30m',
            container: 'claudish-sidecar',
            command: 'docker logs --timestamps --since 30m claudish-sidecar',
            maxOutputLength: 20000,
            now: NOW_RELAY,
        });
        expect(report).toContain('total 1 response(s) — 1 relayed + 0 local');
        expect(report).not.toContain('fict-model-hors-fenetre');
        expect(report).toContain('(relayed [ttft] — requested model: fict-model-alpha 1)');
    });

    it('handler : un corpus de relais rend RELAY: de bout en bout', async () => {
        vi.mocked(execFile).mockReset();
        vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _opts: any, cb: any) => {
            cb(null, RELAY_LINES.join('\n'), '');
            return {} as any;
        }) as any);
        const res = await claudishTraffic.handler({ bucket_minutes: 30, since: '1h', container: 'claudish-sidecar' });
        const text = (res.content as any)[0].text as string;
        expect(text).toContain('RELAY:');
        expect(text).not.toContain('GAP: traffic STOPPED');
    });
});

// ── `src` as an X-Forwarded-For list (#5185) ───────────────────────────────
//
// Reported 07/12 by myia-po-2025:claudish on the hub: a call that arrives
// through a forwarder logs `src=<address>, <address>:<port>` — the producer
// writes its X-Forwarded-For string verbatim (request-logger.ts,
// resolveSourceIp), comma and space included. `src=(\S+)` stopped at the
// comma, `(stream|sync)` met the second address: the line was NOT recognised
// and left no trace — 30 of 882 [Request] lines in 15 min invisible, and the
// machine filter of a machine whose traffic took that path answered
// "NOMINAL (silent)".
//
// RFC 5737 documentation addresses only: no real address in these fixtures.
describe('src en liste X-Forwarded-For (#5185)', () => {
    const XFF = '203.0.113.10, 198.51.100.20:56357';
    const T = '2026-12-07T00:58:00.000000000Z';
    const NOW_XFF = Date.parse('2026-12-07T01:00:00.000Z'); // 2 min after the request
    const REQ_SRC = (src: string, mode = 'stream', machine: string | null = 'myia-po-fict', ts: string = T, ua: string = UA_CLI) =>
        `${ts} [claudish] [Request] model=glm-5.2 handler=ComposedHandler src=${src} ${mode} msgs=11 max_tokens=128000${machine ? ` machine=${machine}` : ''} ua=${ua}`;

    const OPTS = {
        bucketMinutes: 30,
        since: '1h',
        container: 'claudish-proxy',
        command: 'docker logs --timestamps --since 1h claudish-proxy',
        maxOutputLength: 20000,
        now: NOW_XFF,
    };

    it('lit une requête arrivée par le WAN : src = la liste entière, le reste intact', () => {
        const parse = parseClaudishLogLines([REQ_SRC(XFF)]);
        expect(parse.requests).toHaveLength(1);
        expect(parse.requests[0]).toMatchObject({
            src: XFF,
            mode: 'stream',
            machine: 'myia-po-fict',
            model: 'glm-5.2',
            handler: 'ComposedHandler',
            ua: UA_CLI,
            workload: 'interactive',
        });
    });

    it('une adresse seule se lit exactement comme avant', () => {
        const parse = parseClaudishLogLines([REQ_SRC('192.0.2.44', 'stream', 'myia-po-fict-2')]);
        expect(parse.requests).toHaveLength(1);
        expect(parse.requests[0].src).toBe('192.0.2.44');
        expect(parse.requests[0].machine).toBe('myia-po-fict-2');
    });

    it('trois adresses, la dernière avec port', () => {
        const list = '203.0.113.10, 198.51.100.20, 192.0.2.30:443';
        const parse = parseClaudishLogLines([REQ_SRC(list)]);
        expect(parse.requests).toHaveLength(1);
        expect(parse.requests[0].src).toBe(list);
    });

    it('le jeton de mode reste le jeton de mode : sync derrière une liste', () => {
        const parse = parseClaudishLogLines([REQ_SRC(XFF, 'sync')]);
        expect(parse.requests).toHaveLength(1);
        expect(parse.requests[0].mode).toBe('sync');
    });

    it('un ua qui cite une autre requête ne vole pas les jetons : la PREMIÈRE occurrence est la bonne', () => {
        // Le ua vient du client. Un groupe glouton `(.+)` lirait jusqu'à la DERNIÈRE
        // occurrence de ` stream msgs=… max_tokens=…` — celle de la citation — et
        // rendrait machine=null, ua="x". Ce test épingle le groupe paresseux.
        const uaQuoting = 'fict-agent/1.0 stream msgs=12 max_tokens=5 ua=x';
        const parse = parseClaudishLogLines([REQ_SRC(XFF, 'stream', 'myia-po-fict', T, uaQuoting)]);
        expect(parse.requests).toHaveLength(1);
        expect(parse.requests[0]).toMatchObject({ src: XFF, mode: 'stream', machine: 'myia-po-fict', ua: uaQuoting });
    });

    it('sans machine= la requête est lue et reste non attribuée', () => {
        const parse = parseClaudishLogLines([REQ_SRC(XFF, 'stream', null)]);
        expect(parse.requests).toHaveLength(1);
        expect(parse.requests[0].machine).toBeNull();
    });

    it('filtre machine : la machine d une requête WAN n est plus « NOMINAL (silent) »', () => {
        const parse = parseClaudishLogLines([BANNER('2026-12-07T00:50:00.000000000Z'), REQ_SRC(XFF)]);
        const report = renderTrafficReport(parse, { ...OPTS, machineFilter: 'myia-po-fict' });
        expect(report).toContain('machine filter: myia-po-fict');
        expect(report).toContain('Requests parsed: 1 (NativeHandler 0 = Anthropic-billed · 1 remapped/not-billed)');
        expect(report).toContain('VERDICT: traffic ACTIVE');
        expect(report).not.toContain('NOMINAL (silent)');
        expect(report).toMatch(/myia-po-fict\s+1 req · native\s+0 · interactive\s+1 · cron\s+0/);
    });

    it('sans filtre, la ligne WAN et la ligne LAN se comptent toutes deux', () => {
        const parse = parseClaudishLogLines([REQ_SRC(XFF), REQ_SRC('192.0.2.44', 'stream', 'myia-po-fict-2')]);
        const report = renderTrafficReport(parse, OPTS);
        expect(report).toContain('Requests parsed: 2');
        expect(report).toMatch(/myia-po-fict\s+1 req · native\s+0 · interactive\s+1 · cron\s+0/);
        expect(report).toMatch(/myia-po-fict-2\s+1 req · native\s+0 · interactive\s+1 · cron\s+0/);
    });

    it('handler : de bout en bout, la requête WAN entre dans le rapport', async () => {
        // Le handler lit l'horloge réelle : la ligne doit être FRAÎCHE (2 min). Une
        // ligne fixée dans le passé rendrait GAP — à juste titre — quelques heures plus tard.
        const d = new Date(Date.now() - 2 * 60_000);
        const fresh = `${d.toISOString().slice(0, 19)}.${String(d.getUTCMilliseconds()).padStart(3, '0')}000000Z`;
        vi.mocked(execFile).mockReset();
        vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _opts: any, cb: any) => {
            cb(null, REQ_SRC(XFF, 'stream', 'myia-po-fict', fresh), '');
            return {} as any;
        }) as any);
        const res = await claudishTraffic.handler({ bucket_minutes: 30, since: '1h', machine: 'myia-po-fict' });
        const text = (res.content as any)[0].text as string;
        expect(text).toContain('Requests parsed: 1');
        expect(text).toContain('VERDICT: traffic ACTIVE');
        expect(text).not.toContain('NOMINAL (silent)');
    });
});
