/**
 * claudish_traffic — reliable reading of claudish proxy traces (#3391).
 *
 * Incident 02/09 (po-2023): manual grep over `docker logs` with a window that
 * straddled a fleet reboot read OLD traffic as CURRENT — a false "leak
 * persists" alert pushed to two machines while the traffic had stopped at
 * 13:52:23Z, 5h earlier. #2609 pattern (falling back to grep = tool failure)
 * applied to a corpus no RSM tool could reach.
 *
 * Reliability is by CONSTRUCTION, not by caller discipline:
 *   1. Histogram is mandatory and rendered up to NOW, never up to the last
 *      log line — an empty trailing bucket is the answer, not a missing one.
 *   2. Observed span + exact collection command always rendered; gap between
 *      requested window and observed span is stated (restart/rotation).
 *   3. `GAP: traffic STOPPED at <ts>` declarative line as soon as the last
 *      request is older than max(2×bucket, 30 min).
 *   4. Cron/interactive split per machine (workload/cron token in ua=).
 *   5. Zero requests ≠ failure: docker down / container absent / silent
 *      NOMINAL sidecar (correct by construction) are distinguished.
 *   6. Never throws; max_output_length bounds the output for real (#3171).
 *   7. Partial collection (exec timeout/maxBuffer with stdout emitted) is
 *      DECLARED in the report — a missing tail degrades GAP confidence
 *      explicitly, never silently (review F1, #1080).
 *   8. Container-name drift (ai-01 05/09): the default 'claudish-proxy' is
 *      absent on hosts naming the deployment differently (e.g. 'claudish-sidecar').
 *      On CONTAINER_NOT_FOUND the tool discovers running claudish* containers and
 *      auto-substitutes when the default was NOT explicitly pinned and discovery
 *      is unambiguous (exactly one other candidate); otherwise it names the
 *      candidates instead of reporting a blind infrastructure failure.
 *   9. Relay mode is NOT silence (#4769, measured 16/11 on po-2028 and ai-01):
 *      a sidecar in relay mode forwards to the hub and writes NO `[Request]`
 *      line at all (routing happens on the hub) — only `[ttft]`/`[resp]` lines.
 *      Counting only `[Request]` made the tool declare "GAP: traffic STOPPED"
 *      (or "NOMINAL silent") while thousands of requests were being relayed;
 *      that zero was then relayed as a finding in a retrospective. The relay
 *      mode gets a DEDICATED verdict that outranks GAP/NOMINAL, carrying the
 *      [ttft] counts by REQUESTED model with the explicit caveat that the
 *      served model lives in the hub logs.
 *  10. A rotated corpus is re-read, not handed back (#5142): when docker served
 *      the ROTATED json-file to `--since`, the tool re-reads the CURRENT file
 *      itself with a bounded `--tail` ladder (1 000 → 300 → 100 lines — measured
 *      15/12 on po-2024: 1 000 returned 133 952 B while 5 000 returned 0 B) and
 *      filters by timestamp on the requested window; the report and its
 *      histogram cover the window actually read. A rung whose last line LAGS the
 *      probe's current tail (beyond the 2 min tolerance) counts as a FAILED rung:
 *      large `--tail` values can fall back to the rotated file, and filtering
 *      such stale lines down to nothing would print a false "NOMINAL (no output)".
 *      UNKNOWN is kept for a current file the ladder could not read at all. A
 *      simply QUIET seat is not rotated: when the probe's newest line predates
 *      the requested window, the report states that line's age instead of
 *      announcing ROTATED CORPUS.
 *  11. On a relay seat the histogram counts the responses (`[ttft]`, one per
 *      served response) — not the `[Request]` lines, absent by construction
 *      (#5175) — and its header says which line is counted, with the total that
 *      equals the histogram rows. A response closing a `[Request]` logged in the
 *      corpus (within the in-flight tolerance) is LOCAL and is labelled so; a
 *      mixed window labels each bucket local / relayed. When `[Request]` lines
 *      cover less than half of the `[ttft]` responses of the window, the
 *      cron/interactive split is marked NOT MEASURABLE instead of being shown as
 *      a measured share.
 *
 * Format contract (producer read firsthand: claudish
 * packages/cli/src/fork/middleware/request-logger.ts + response-capture.ts):
 *   - Request line (the ONLY machine-attributed line — x-claudish-machine header):
 *       [claudish] [Request] model=<m> handler=<Class> src=<ip> stream|sync
 *                  msgs=<n> max_tokens=<n>  [machine=<id>]  ua=<ua ≤80 chars>
 *     `src` is what the producer's `resolveSourceIp` returns, verbatim: the
 *     `x-forwarded-for` header, else `x-real-ip`, else the peer address, else
 *     `direct`. A call that arrives through a forwarder therefore logs a
 *     comma-separated LIST (`a, b:port`), not one address (#5185).
 *   - handler=NativeHandler is the ONLY Anthropic-billed path; ComposedHandler
 *     (and any other handler class) is remapped upstream, NOT billed.
 *   - reqN is a per-process counter reset at each lifecycle banner
 *     (`Server started on port <p>`); reqN alone is never globally unique.
 *   - `[resp]` / `[ttft]` lines carry NO machine=; their label is the PARSER
 *     (anthropic/openai/gemini/ollama), not the provider — which is why this
 *     histogram is request-based, never response-based.
 *   - Relay-mode switches (measured verbatim, po-2028 claudish-proxy 16/11):
 *       `[Relay] upstream http://… healthy again → NOMINAL (relay resumed) — …`
 *       `[Relay] upstream http://… DOWN after 2 failure(s) (…) → AUTONOMOUS`
 *     Capital `[Relay]` = mode switch; lowercase `[claudish] [relay] upstream-nonok`
 *     is a traffic line and is NOT a switch.
 *   - NOT a switch (#5201):
 *       `[Relay] forward failed (…) → this request served LOCALLY [2/2 before AUTONOMOUS]`
 *     is logged per failing request (relay.ts:505); the mode changes only when
 *     the consecutive-failure threshold logs `→ AUTONOMOUS` (relay.ts:488).
 */
import { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { execFile } from 'child_process';
import { sanitizeInt } from '@vibesync/core/utils/int-validator';
// #5208 -- ONE source for name/description/inputSchema: the definition ListTools
// serves (registry.ts returns allToolDefinitions). The object below spreads it;
// the registry only ever calls `.handler`.
import { claudishTrafficDefinition } from './tool-definitions.js';

// #3391: docker logs maxBuffer. Node default is 1 MB; the hub emits 5-6k
// lines/h (~14 MB for --since 12h). 128 MB keeps --since 12h+ safe.
const DOCKER_LOGS_MAX_BUFFER = 128 * 1024 * 1024;
const DOCKER_EXEC_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT_LENGTH = 20_000;
const DEFAULT_CONTAINER = 'claudish-proxy';
const DEFAULT_SINCE = '2h';

// ── Parsing ────────────────────────────────────────────────────────────────

const DOCKER_TS_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z)/;
// #5185 — reported 07/12 by myia-po-2025:claudish on the hub: 30 of 882
// [Request] lines in 15 min never parsed, and a machine whose traffic took
// that path read "NOMINAL (silent)" under a machine filter. `src` is what the
// producer's `resolveSourceIp` returns (request-logger.ts): the request's
// `x-forwarded-for` header verbatim, else `x-real-ip`, else the peer address,
// else `direct`. Behind a forwarder (the form reported on the hub) that is a
// comma-separated LIST (`a, b:port`). `src=(\S+)` stopped at the space after
// the comma, `(stream|sync)` then met the second address, and the line was
// dropped without a trace.
// Lazy group: it stops at the FIRST ` (stream|sync) msgs=<digits>
// max_tokens=` of the line. A list a forwarder emits never carries that token;
// `src` is a client-supplied header, so a forged one can — and then it wins.
const REQUEST_RE =
    /\[Request\] model=(\S+) handler=(\S+) src=(.+?) (stream|sync) msgs=(\d+) max_tokens=(\S+)(?: machine=(\S+))? ua=(.*)$/;
const BANNER_RE = /Server started on port \d+/;
const UA_WORKLOAD_RE = /workload\/([a-zA-Z0-9_-]+)/;
// Response lines (#4769) — measured shape (po-2028, 16/11):
//   `  [ttft] anthropic model=claude-haiku-5-5 reqN=56 headers=1875ms firstEvent=0ms total=1875ms`
//   `  [resp] anthropic model=glm-5.2 reqN=42 events~=38 bytes=12345 closed=true stop=end_turn 5432ms -> …`
const TTFT_RE = /\[ttft\] (\S+) model=(\S+)/;
const RESP_RE = /\[resp\] (\S+) model=(\S+)/;
// Relay-mode switches (#4769): capital `[Relay]` is a MODE line; the lowercase
// `[claudish] [relay] upstream-nonok …` traffic line must not match.
const RELAY_RESUMED_RE = /\[Relay\].*relay resumed/i;
// #5201 — only `→ AUTONOMOUS` is a MODE switch (relay.ts:488, after N
// consecutive failures). `[Relay] forward failed (…) → this request served
// LOCALLY` (relay.ts:505) is a PER-REQUEST fallback: the relay stays NOMINAL
// until the failure threshold is reached. Reading it as a switch terminated the
// relay state, so one transient transfer error turned a NOMINAL relay into
// `GAP: traffic STOPPED` / `NOMINAL (silent)`. The trailing `[2/2 before
// AUTONOMOUS]` of that line carries no arrow, so it cannot match here.
const RELAY_LOCAL_RE = /\[Relay\].*→\s*AUTONOMOUS/;

export interface ClaudishRequest {
    ts: number;
    tsIso: string;
    model: string;
    handler: string;
    src: string;
    mode: string;
    machine: string | null;
    ua: string;
    workload: string; // 'cron' | 'interactive' | other workload token
}

export interface ClaudishResponseLine {
    ts: number;
    tsIso: string;
    kind: 'ttft' | 'resp';
    /** Parser label + model as logged. The model is the REQUESTED one — the
     *  served model lives in the hub logs when the sidecar is in relay mode. */
    model: string;
}

export interface ClaudishModeSwitch {
    ts: number;
    tsIso: string;
    /** 'relay' = a `relay resumed` switch; 'local' = `→ AUTONOMOUS` — never the per-request `served LOCALLY` fallback (#5201). */
    mode: 'relay' | 'local';
    line: string;
}

export interface ClaudishParseResult {
    requests: ClaudishRequest[];
    lifecycleBanners: { ts: number; tsIso: string; line: string }[];
    responses: ClaudishResponseLine[];
    modeSwitches: ClaudishModeSwitch[];
    firstLineTs: number | null;
    lastLineTs: number | null;
    totalLines: number;
}

/** Pure parser over `docker logs --timestamps` output (one entry per line). */
export function parseClaudishLogLines(lines: string[]): ClaudishParseResult {
    const res: ClaudishParseResult = {
        requests: [],
        lifecycleBanners: [],
        responses: [],
        modeSwitches: [],
        firstLineTs: null,
        lastLineTs: null,
        totalLines: 0,
    };
    for (const raw of lines) {
        const line = raw.replace(/\r$/, '');
        if (!line.trim()) continue;
        res.totalLines++;
        const tsMatch = DOCKER_TS_RE.exec(line);
        const ts = tsMatch ? Date.parse(tsMatch[1]) : NaN;
        if (!Number.isNaN(ts)) {
            if (res.firstLineTs === null || ts < res.firstLineTs) res.firstLineTs = ts;
            if (res.lastLineTs === null || ts > res.lastLineTs) res.lastLineTs = ts;
        }
        const body = tsMatch ? line.slice(tsMatch[0].length).trim() : line;
        const banner = BANNER_RE.test(body);
        if (banner && !Number.isNaN(ts)) {
            res.lifecycleBanners.push({ ts, tsIso: toIso(ts), line: body });
        }
        const m = REQUEST_RE.exec(body);
        if (m) {
            const ua = m[8] ?? '';
            const wl = UA_WORKLOAD_RE.exec(ua);
            res.requests.push({
                ts,
                tsIso: toIso(ts),
                model: m[1],
                handler: m[2],
                src: m[3],
                mode: m[4],
                machine: m[7] ?? null,
                ua,
                workload: wl ? wl[1] : 'interactive',
            });
            continue;
        }
        // Response lines (#4769): the ONLY trace a relay-mode sidecar leaves.
        const ttft = TTFT_RE.exec(body);
        if (ttft) {
            res.responses.push({ ts, tsIso: toIso(ts), kind: 'ttft', model: ttft[2] });
            continue;
        }
        const resp = RESP_RE.exec(body);
        if (resp) {
            res.responses.push({ ts, tsIso: toIso(ts), kind: 'resp', model: resp[2] });
            continue;
        }
        // Relay-mode switches (#4769). A switch without a usable timestamp is
        // dropped rather than guessed: ordering is what decides the mode.
        if (!Number.isNaN(ts) && RELAY_RESUMED_RE.test(body)) {
            res.modeSwitches.push({ ts, tsIso: toIso(ts), mode: 'relay', line: body });
        } else if (!Number.isNaN(ts) && RELAY_LOCAL_RE.test(body)) {
            res.modeSwitches.push({ ts, tsIso: toIso(ts), mode: 'local', line: body });
        }
    }
    return res;
}

function toIso(ts: number): string {
    return new Date(ts).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * True when `since` carries a time-of-day but no timezone designator ('Z' or
 * ±HH:MM offset): Date.parse would read it in the SERVER's local timezone,
 * not UTC (#4006). Date-only forms are UTC by spec and are not naive.
 */
function isTzNaiveDatetime(since: string): boolean {
    const trimmed = since.trim();
    return /\d{2}:\d{2}/.test(trimmed) && !/(z|[+-]\d{2}:?\d{2})$/i.test(trimmed);
}

/** Relative (`1h30m`, `45s`, `2d`) or absolute ISO `--since` → epoch ms. Null if unparseable. */
export function parseSinceToEpoch(since: string, now: number = Date.now()): number | null {
    const trimmed = since.trim();
    // Relative: sequence of <n><unit>, must consume the whole string
    if (/^\d+[smhd]([0-9]+[smhd])*$/.test(trimmed)) {
        let ms = 0;
        for (const part of trimmed.matchAll(/(\d+)([smhd])/g)) {
            const mult = part[2] === 's' ? 1000 : part[2] === 'm' ? 60_000 : part[2] === 'h' ? 3_600_000 : 86_400_000;
            ms += parseInt(part[1], 10) * mult;
        }
        return now - ms;
    }
    const abs = Date.parse(trimmed);
    if (Number.isNaN(abs)) return null;
    // #4006: TZ-naive datetimes resolve in local time — treat as unparseable.
    if (isTzNaiveDatetime(trimmed)) return null;
    return abs;
}

// ── Argument validation (shell-injection guard — exec runs through a shell) ─

const SINCE_RE = /^[0-9a-zA-Z:@.\/+-]+$/; // 30m, 1h30m, ISO, @epoch
const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/; // container / docker context names

export function validateClaudishArgs(args: {
    since?: unknown;
    container?: unknown;
    docker_context?: unknown;
}): string | null {
    if (args.since !== undefined && (typeof args.since !== 'string' || !SINCE_RE.test(args.since))) {
        return `Invalid 'since' (shell metacharacters rejected): ${JSON.stringify(args.since)}`;
    }
    // #4006: absolute datetimes without 'Z' or an explicit ±HH:MM offset are
    // parsed in the server's local timezone (Date.parse) — reject with a clear
    // message instead of silently reading the wrong window.
    if (typeof args.since === 'string' && isTzNaiveDatetime(args.since)) {
        return `Invalid 'since': absolute timestamps must carry a timezone ('2026-10-01T12:00:00Z' or '+02:00' offset) — ${JSON.stringify(args.since)} would be read in the server's local timezone. Relative windows ('30m', '1h30m') need none.`;
    }
    if (args.container !== undefined && (typeof args.container !== 'string' || !NAME_RE.test(args.container))) {
        return `Invalid 'container' (shell metacharacters rejected): ${JSON.stringify(args.container)}`;
    }
    // #1169/#1183: null/undefined/'' means "local default context" (same
    // convention as machine:"" = no filter). Every OTHER non-string value
    // falls on the REJECTING side: `typeof === 'string'` as the head of the
    // conjunction let arrays/numbers through — the value is interpolated into
    // a docker CLI template that reaches child_process.exec (a shell).
    if (
        args.docker_context !== undefined &&
        args.docker_context !== null &&
        args.docker_context !== '' &&
        (typeof args.docker_context !== 'string' || !NAME_RE.test(args.docker_context))
    ) {
        return `Invalid 'docker_context' (shell metacharacters rejected): ${JSON.stringify(args.docker_context)}`;
    }
    return null;
}

// ── Report rendering (pure) ────────────────────────────────────────────────

/**
 * #5142 — outcome of the bounded `--tail` re-read of the CURRENT file, run when
 * docker served the ROTATED file to `--since`. Present only when `renderTrafficReport`
 * receives the corpus of that re-read (or when the ladder returned nothing).
 */
export interface CurrentFileRead {
    /** `--tail N` of the rung that returned lines; null when every rung was empty. */
    tailLines: number | null;
    /** The ladder tried, in order (largest first, stepping down). */
    ladder: number[];
    /** Lines parsed from the tail output BEFORE the requested-window filter. */
    lines: number;
    /** Lines kept inside the requested window (>= windowStart). */
    keptLines: number;
    /** True when no rung of the ladder returned a current line. */
    failed: boolean;
    /** The exact command that produced the re-read corpus. */
    command?: string;
    /**
     * Rungs whose last line lagged the probe's current tail (beyond the 2 min
     * tolerance): a large `--tail` can fall back to the rotated file, so such a
     * rung is not a read of the CURRENT file and counts as a failed rung.
     */
    laggingRungs?: { tailLines: number; lastLineTs: number | null }[];
}

export interface RenderOptions {
    bucketMinutes: number;
    since: string;
    container: string;
    machineFilter?: string;
    command: string;
    maxOutputLength: number;
    now: number;
    /** Review F1 (#1080): exec died (timeout/maxBuffer) AFTER emitting partial stdout. */
    collectionWarning?: string;
    /** Invariant 8: default container absent — a claudish* container was auto-selected. */
    containerNote?: string;
    /**
     * Newest line of the container's CURRENT log file, from a bounded `--tail`
     * probe. `--since` and `--tail` do not read the same file once json-file has
     * rotated: docker serves the ROTATED file to `--since`, silently and without
     * concatenating. Undefined when the probe was not run or produced no stamp.
     */
    currentTailTs?: number | null;
    /**
     * #5142 — set when the ROTATED CORPUS branch re-read the CURRENT file by a bounded
     * `--tail` ladder: the corpus handed to the report is then that re-read (filtered on
     * the requested window), the rotated one is discarded, and the note states the window
     * really covered. `failed` = every rung was empty: the UNKNOWN verdict stands.
     */
    currentFileRead?: CurrentFileRead;
}

function fmtAge(ms: number): string {
    if (ms < 0) ms = 0;
    const m = Math.floor(ms / 60_000);
    if (m < 60) return `${m}m`;
    return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`;
}

function fmtClock(ts: number): string {
    return new Date(ts).toISOString().slice(11, 19) + 'Z'; // HH:MM:SSZ
}

/** Newest switch of a given mode (#4769). Ordering is decided by timestamp, never by line order. */
function lastModeSwitch(switches: ClaudishModeSwitch[], mode: 'relay' | 'local'): ClaudishModeSwitch | null {
    let last: ClaudishModeSwitch | null = null;
    for (const s of switches) {
        if (s.mode === mode && (last === null || s.ts > last.ts)) last = s;
    }
    return last;
}

/**
 * Builds the full text report. Invariants (see file header): histogram up to
 * `now`, span + collection mode always rendered, GAP declarative line,
 * nominal-silence distinguished from failure, output hard-bounded.
 */
export function renderTrafficReport(parse: ClaudishParseResult, opts: RenderOptions): string {
    const { bucketMinutes, now, maxOutputLength } = opts;
    const bucketMs = Math.max(1, bucketMinutes) * 60_000;
    const windowStart = parseSinceToEpoch(opts.since, now);
    const gapThresholdMs = Math.max(2 * bucketMs, 30 * 60_000);

    let requests = parse.requests;
    if (opts.machineFilter) {
        requests = requests.filter(r => r.machine === opts.machineFilter);
    }

    const native = requests.filter(r => r.handler === 'NativeHandler').length;
    const remapped = requests.length - native;

    // Per-machine aggregate
    const byMachine = new Map<string, { total: number; native: number; cron: number; interactive: number; lastTs: number }>();
    for (const r of requests) {
        const key = r.machine ?? '(unattributed)';
        let e = byMachine.get(key);
        if (!e) { e = { total: 0, native: 0, cron: 0, interactive: 0, lastTs: 0 }; byMachine.set(key, e); }
        e.total++;
        if (r.handler === 'NativeHandler') e.native++;
        if (r.workload === 'cron') e.cron++; else e.interactive++;
        if (r.ts > e.lastTs) e.lastTs = r.ts;
    }

    const sections: string[] = [];
    sections.push(`claudish traffic — container=${opts.container}${opts.machineFilter ? ` (machine filter: ${opts.machineFilter})` : ''}`);
    if (opts.containerNote) {
        sections.push(opts.containerNote);
    }
    sections.push(`Collection: ${opts.command}`);
    if (opts.collectionWarning) {
        sections.push(opts.collectionWarning);
    }
    sections.push(`Requested window: --since ${opts.since}${windowStart !== null ? ` (from ${toIso(windowStart)} to now ${toIso(now)})` : ''}`);
    sections.push(
        parse.totalLines > 0
            ? `Observed log span: ${toIso(parse.firstLineTs ?? 0)} → ${toIso(parse.lastLineTs ?? 0)} (${parse.totalLines} lines, ${parse.lifecycleBanners.length} process lifecycle banner(s))`
            : `Observed log span: EMPTY — container produced no output in the window`
    );

    // Requested-vs-observed gap (invariant 2): rotation/restart ate the head of the window
    if (windowStart !== null && parse.firstLineTs !== null && parse.firstLineTs - windowStart > 120_000) {
        sections.push(
            `⚠ Requested ${opts.since} but oldest log line is ${toIso(parse.firstLineTs)} — ${fmtAge(parse.firstLineTs - windowStart)} missing at the head (container restarted/created, or rotation). Pre-head traffic is UNKNOWABLE from this corpus.`
        );
    }
    if (parse.lifecycleBanners.length > 0) {
        const times = parse.lifecycleBanners.slice(-5).map(b => b.tsIso);
        sections.push(`reqN resets at each banner — process restarted at: ${times.join(', ')}${parse.lifecycleBanners.length > 5 ? ' (+older)' : ''}`);
    }

    // Rotation guard: the head check above only looks at the OLDEST line. A corpus
    // can be complete-looking and still not describe the running process — that is
    // what turns "NOMINAL" from a reading into a false assertion. The discriminant
    // is the CURRENT file's newest line (bounded `--tail` probe), not the corpus.
    // Measured 2026-09-06 on claudish-sidecar (ai-01): `--tail 3` returned a line 55 s
    // old while `--since 1h` returned NOTHING on the same container, up for 13.6 h.
    // #5142 follow-up: a seat that is simply QUIET is NOT a rotated corpus. With
    // `since:"2h"` and a last line 3 h old, `--since` returns nothing and the probe
    // shows the CURRENT file ends before the window: say the age of that line.
    const probeBeforeWindow =
        opts.currentTailTs != null && windowStart !== null && opts.currentTailTs < windowStart;
    if (probeBeforeWindow && parse.lastLineTs === null) {
        const cur = opts.currentTailTs as number;
        sections.push(
            `ℹ SEAT QUIET: no line in the requested window; the container's CURRENT log file ends at ${toIso(cur)} (${fmtAge(now - cur)} ago) — before the window start ${toIso(windowStart as number)}. A quiet seat is not a rotated corpus.`
        );
    }
    const rotatedCorpus =
        opts.currentTailTs != null &&
        !probeBeforeWindow &&
        (parse.lastLineTs === null || opts.currentTailTs - parse.lastLineTs > ROTATION_TOLERANCE_MS);
    if (rotatedCorpus) {
        const cur = opts.currentTailTs as number;
        sections.push(
            `⚠ ROTATED CORPUS: '--since' served lines up to ${parse.lastLineTs === null ? 'NOTHING AT ALL' : toIso(parse.lastLineTs)}, but the container's CURRENT log file ends at ${toIso(cur)} (${fmtAge(now - cur)} ago). docker served the ROTATED file. This corpus does NOT describe the running process — the window is UNKNOWN, not nominal.`
        );
    }
    // #5142 — the tool re-reads the CURRENT file itself when `--since` served the rotated one.
    // The corpus handed to this function is then the re-read (filtered on the requested
    // window), the rotated one is discarded, and the note states the window really covered.
    if (opts.currentFileRead) {
        const r = opts.currentFileRead;
        if (r.failed) {
            if (r.laggingRungs && r.laggingRungs.length > 0) {
                const where = r.laggingRungs
                    .map(x => `--tail ${x.tailLines} ended at ${x.lastLineTs === null ? 'no timestamped line' : toIso(x.lastLineTs)}`)
                    .join('; ');
                sections.push(
                    `Bounded --tail re-read of the CURRENT file: every rung of the ladder --tail ${r.ladder.join(' → ')} returned only lines lagging the probe's current tail (${opts.currentTailTs != null ? toIso(opts.currentTailTs) : 'unknown'}; tolerance ${Math.round(ROTATION_TOLERANCE_MS / 60_000)} min) — ${where}. UNKNOWN stands (no rung read the CURRENT file).`
                );
            } else {
                sections.push(
                    `Bounded --tail re-read of the CURRENT file: the ladder --tail ${r.ladder.join(' → ')} returned no line either — UNKNOWN stands (the current file could not be read by --tail on this container).`
                );
            }
        } else {
            const covered =
                parse.totalLines > 0
                    ? `Window actually covered by the re-read: ${toIso(parse.firstLineTs ?? 0)} → ${toIso(parse.lastLineTs ?? 0)} (${r.keptLines} of ${r.lines} lines read by --tail ${r.tailLines} fall inside the requested window)`
                    : `Window actually covered by the re-read: EMPTY — ${r.lines} line(s) read by --tail ${r.tailLines}, none inside the requested window`;
            const headNote =
                windowStart !== null && parse.firstLineTs !== null && parse.firstLineTs - windowStart > 120_000
                    ? ` A tail covers only the last ${r.tailLines} lines: the head of the requested window (${toIso(windowStart)} → ${toIso(parse.firstLineTs)}) is NOT covered.`
                    : '';
            const lagNote =
                r.laggingRungs && r.laggingRungs.length > 0
                    ? ` Rung(s) rejected as lagging the current tail: ${r.laggingRungs.map(x => `--tail ${x.tailLines}`).join(', ')}.`
                    : '';
            sections.push(
                `ℹ CORPUS SOURCE (#5142): '--since' served the ROTATED file — re-read of the CURRENT file with a bounded --tail (ladder ${r.ladder.join(' → ')} lines, first current rung: ${r.tailLines})${r.command ? `: ${r.command}` : ''}. ${covered}.${headNote}${lagNote} The rotated corpus is discarded.`
            );
        }
    }

    // Verdict (invariant 3) — the incident question answered without a second call
    const lastReq = requests.length > 0 ? requests.reduce((a, r) => (r.ts > a.ts ? r : a)) : null;
    // Relay mode (#4769) — decided on the UNFILTERED corpus: it is a container
    // mode, not a per-machine property, and a machine filter would otherwise
    // hide the very requests whose absence defines the mode.
    const unfilteredLastReq =
        parse.requests.length > 0 ? parse.requests.reduce((a, r) => (r.ts > a.ts ? r : a)) : null;
    const lastRelaySwitch = lastModeSwitch(parse.modeSwitches, 'relay');
    const lastLocalSwitch = lastModeSwitch(parse.modeSwitches, 'local');
    const explicitRelay =
        lastRelaySwitch !== null && (lastLocalSwitch === null || lastRelaySwitch.ts > lastLocalSwitch.ts);
    const ttftLines = parse.responses.filter(r => r.kind === 'ttft');
    // Response lines a relay-mode sidecar leaves with no local [Request] line.
    // A response normally follows its own [Request] by seconds — the 02/09
    // fixture has a [ttft] 1 s and a [resp] 7 s after the last request, and that
    // corpus MUST keep rendering GAP — so only traces beyond the tolerance count
    // as relay evidence. One lone [resp] past the tolerance can be a long
    // generation closing late; TWO of them cannot belong to the same request.
    const relayTraces =
        unfilteredLastReq === null
            ? ttftLines
            : parse.responses.filter(r => r.ts - unfilteredLastReq.ts > RELAY_TRAIL_TOLERANCE_MS);
    // Shape inference is a FALLBACK: when the window carries switch lines at all,
    // their ordering is the fact (a later `→ AUTONOMOUS` ends the relay even
    // though the relay period's [ttft] lines are still in the corpus).
    const inferredRelay =
        parse.modeSwitches.length > 0
            ? false
            : unfilteredLastReq === null
              ? ttftLines.length > 0
              : relayTraces.some(r => r.kind === 'ttft') ||
                relayTraces.filter(r => r.kind === 'resp').length >= 2;
    const relayActive = explicitRelay || inferredRelay;
    // #5175 — the histogram's source line. A relay seat logs no [Request] line (routing
    // happens on the hub), so a [Request]-based histogram shows a few percent of the
    // responses (po-2024, 06/12: 265 [Request] for 7 227 [ttft] over 24 h, 17 of 24 hours
    // with zero [Request]). The [ttft] lines are one per served response and complete by
    // construction; they carry no machine= nor ua=, so the per-bucket detail is the
    // REQUESTED model as logged, not cron/native. Same switch when the [Request] lines of
    // the window cover less than half of its [ttft] responses — then the cron/interactive
    // split is NOT MEASURABLE, not a measured share.
    const inWindow = (ts: number) => windowStart === null || ts >= windowStart;
    const ttftInWindow = ttftLines.filter(r => inWindow(r.ts));
    const reqInWindow = parse.requests.filter(r => inWindow(r.ts));
    // #5175 follow-up — a response that closes a [Request] logged in the corpus (within
    // the in-flight tolerance) is a LOCAL response: the sidecar handled it itself. One
    // with no such [Request] is RELAYED. A mixed window holds both, and a local response
    // must never be labelled "relayed".
    const localResponse = (r: ClaudishResponseLine): boolean =>
        parse.requests.some(q => !Number.isNaN(q.ts) && q.ts <= r.ts && r.ts - q.ts <= RELAY_TRAIL_TOLERANCE_MS);
    const localInWindow = ttftInWindow.filter(localResponse);
    const relayedInWindow = ttftInWindow.filter(r => !localResponse(r));
    const responsesOutnumberRequests = ttftInWindow.length > 0 && reqInWindow.length * 2 < ttftInWindow.length;
    const splitMeasurable = !responsesOutnumberRequests;
    const histogramFromResponses = ttftInWindow.length > 0 && (relayActive || responsesOutnumberRequests);
    if (rotatedCorpus) {
        // First branch on purpose: a rotated corpus invalidates EVERY verdict below,
        // not just the nominal ones. "GAP: traffic STOPPED at <ts>" read off the old
        // file is exactly as false as "NOMINAL silent" — both assert a present-tense
        // state from evidence that stops before the current process. Saying "I do not
        // know" is a different, and more useful, answer than a confident wrong one.
        sections.push(`UNKNOWN: no verdict possible — this corpus does not cover the running process (see ROTATED CORPUS above). Neither silence nor a stop can be concluded from it.`);
    } else if (relayActive) {
        // #4769 — a relay sidecar logs NO [Request] line (routing happens on the
        // hub). "STOPPED" and "silent" are both false assertions here; the zero
        // is structural, and the response lines prove the traffic exists.
        const anchor = Math.max(
            unfilteredLastReq?.ts ?? -Infinity,
            explicitRelay ? lastRelaySwitch!.ts : -Infinity
        );
        // Relayed responses of the requested window — the same set the histogram counts
        // as relayed, so the header total and the histogram rows agree in a mixed window.
        const countTtft = relayedInWindow;
        const counts = new Map<string, number>();
        for (const r of countTtft) counts.set(r.model, (counts.get(r.model) ?? 0) + 1);
        const countLine =
            [...counts.entries()]
                .sort((a, b) => b[1] - a[1])
                .slice(0, 8)
                .map(([m, n]) => `${m} ${n}`)
                .join(', ') || 'none in window';
        const relaySince = explicitRelay
            ? lastRelaySwitch!.tsIso
            : relayTraces.length > 0
              ? relayTraces.reduce((a, r) => (r.ts < a.ts ? r : a)).tsIso
              : toIso(anchor);
        sections.push(
            `RELAY: this sidecar forwards to the hub since ${relaySince}; [Request] lines are absent BY CONSTRUCTION (routing happens on the hub); served models and per-machine counts live in the HUB logs.`
        );
        sections.push(
            explicitRelay
                ? `Relay evidence: mode switch "${lastRelaySwitch!.line}" at ${lastRelaySwitch!.tsIso}${lastLocalSwitch ? ` (last local switch: ${lastLocalSwitch.tsIso})` : ''}.`
                : `Relay evidence: relay mode INFERRED — no [Relay] switch line in this window; ${relayTraces.length} response line(s) beyond ${Math.round(RELAY_TRAIL_TOLERANCE_MS / 60_000)} min after the last [Request] (${unfilteredLastReq ? unfilteredLastReq.tsIso : 'no [Request] in window'}).`
        );
        const localNote =
            localInWindow.length > 0
                ? ` ${localInWindow.length} local response(s) ([ttft] closing a local [Request]) are in the same window and counted as local, never as relayed, in the histogram below.`
                : '';
        sections.push(
            `Relayed responses — [ttft] lines by REQUESTED model (the caller's model, NOT the model the hub served): ${countLine} (${countTtft.length} total). ${
                histogramFromResponses
                    ? `The histogram below counts every [ttft] response of the window (${relayedInWindow.length} relayed + ${localInWindow.length} local, one per served response; its header total equals the rows), NOT the locally-logged [Request] lines.`
                    : 'The histogram below counts only LOCALLY-logged [Request] lines, so it reads near-zero in relay mode by construction.'
            }${localNote}`
        );
    } else if (lastReq) {
        const age = now - lastReq.ts;
        if (age > gapThresholdMs) {
            sections.push(`GAP: traffic STOPPED at ${lastReq.tsIso} — ${fmtAge(age)} before now. Any tail-read suggesting "still flowing" is STALE.`);
        } else {
            sections.push(`VERDICT: traffic ACTIVE — last request ${fmtAge(age)} ago (${lastReq.tsIso})`);
        }
    } else if (parse.totalLines > 0) {
        sections.push(`NOMINAL (silent): 0 requests in window on a reachable container. A silent claudish — hub or sidecar — is CORRECT BY CONSTRUCTION; silence is not a failure.`);
    } else {
        sections.push(`NOMINAL (no output): 0 log lines at all in window — idle since before the window, or freshly created. Not an error.`);
    }

    sections.push(`Requests parsed: ${requests.length} (NativeHandler ${native} = Anthropic-billed · ${remapped} remapped/not-billed)`);

    // By-machine table (invariant 4)
    const machineLines: string[] = [];
    for (const [key, e] of [...byMachine.entries()].sort((a, b) => b[1].total - a[1].total)) {
        machineLines.push(`  ${key.padEnd(24)} ${String(e.total).padStart(4)} req · native ${String(e.native).padStart(3)} · interactive ${String(e.interactive).padStart(4)} · cron ${String(e.cron).padStart(4)} · last ${e.lastTs ? fmtClock(e.lastTs) : '-'}`);
    }
    if (!splitMeasurable) {
        sections.push(
            `⚠ interactive/cron split NOT MEASURABLE: ${reqInWindow.length} [Request] line(s) cover less than half of the ${ttftInWindow.length} [ttft] response(s) in the window — the [Request] sample is partial, so the per-machine interactive/cron columns below are NOT a measured share (#5175).`
        );
    }
    if (machineLines.length > 0) {
        sections.push(`By machine (cron = ua workload/cron; [resp] lines carry no machine=, so counts are request-based):`);
        sections.push(...machineLines);
    }

    // Histogram (invariant 1): from max(windowStart, firstLineTs) bucket → NOW, always
    const histStartBase = Math.max(
        windowStart ?? (parse.firstLineTs ?? now - bucketMs),
        parse.firstLineTs ?? -Infinity
    );
    const histStart = Math.floor(histStartBase / bucketMs) * bucketMs;
    if (histogramFromResponses) {
        // #5175 — a relay seat (or a window where [Request] lines cover less than half of
        // the responses): count the [ttft] lines, one per served response. They carry no
        // machine= nor ua=, so the per-bucket detail is the REQUESTED model as logged.
        // Follow-up: under a relay verdict each response is classified LOCAL (it closes a
        // [Request] logged in the corpus) or RELAYED, so a local response is never
        // labelled "relayed"; outside a relay verdict no relay claim is made.
        const respBuckets = new Map<number, { total: number; relayed: number; local: number; models: Map<string, number> }>();
        for (const r of ttftInWindow) {
            const b = Math.floor(r.ts / bucketMs) * bucketMs;
            let e = respBuckets.get(b);
            if (!e) { e = { total: 0, relayed: 0, local: 0, models: new Map() }; respBuckets.set(b, e); }
            e.total++;
            if (relayActive) {
                if (localResponse(r)) e.local++;
                else e.relayed++;
            }
            e.models.set(r.model, (e.models.get(r.model) ?? 0) + 1);
        }
        const bucketLabel = (e: { total: number; relayed: number; local: number } | undefined): string => {
            if (!relayActive || !e || e.total === 0) return '[ttft]';
            if (e.local === 0) return 'relayed [ttft]';
            if (e.relayed === 0) return 'local [ttft]';
            return `mixed [ttft] (local ${e.local}, relayed ${e.relayed})`;
        };
        const respMax = Math.max(1, ...[...respBuckets.values()].map(b => b.total));
        const respScale = Math.max(1, Math.ceil(respMax / 24));
        const respRows: string[] = [];
        for (let b = histStart; b < now; b += bucketMs) {
            const e = respBuckets.get(b);
            const bar = '#'.repeat(Math.min(24, Math.ceil((e?.total ?? 0) / respScale)));
            const models = e
                ? [...e.models.entries()]
                      .sort((a, c) => c[1] - a[1] || a[0].localeCompare(c[0]))
                      .slice(0, 4)
                      .map(([m, n]) => `${m} ${n}`)
                      .join(', ') + (e.models.size > 4 ? ` (+${e.models.size - 4} more)` : '')
                : 'none';
            respRows.push(
                `  ${fmtClock(b)}-${fmtClock(Math.min(b + bucketMs, now))}  ${bar.padEnd(24)} ${String(e?.total ?? 0).padStart(4)}  (${bucketLabel(e)} — requested model: ${models})`
            );
        }
        const why = relayActive
            ? ' (relay seat: [Request] lines are absent by construction)'
            : ' ([Request] lines cover less than half of the [ttft] responses in the window)';
        const totalClause = relayActive
            ? `; total ${ttftInWindow.length} response(s) — ${relayedInWindow.length} relayed + ${localInWindow.length} local, equal to the sum of the rows`
            : `; total ${ttftInWindow.length} response(s), equal to the sum of the rows`;
        sections.push(
            `Histogram (bucket=${bucketMinutes}m, 1 # ≈ ${respScale} response(s), counted lines: [ttft] responses of the window — NOT [Request]${why}; model = requested model as logged (the served model lives in the hub logs)${totalClause}${opts.machineFilter ? '; relayed responses carry NO machine=, so the machine filter does not narrow this histogram' : ''}; rendered to now ${fmtClock(now)} — empty trailing buckets are the answer):`
        );
        sections.push(...respRows);
    } else {
        const buckets = new Map<number, { total: number; native: number; cron: number }>();
        for (const r of requests) {
            const b = Math.floor(r.ts / bucketMs) * bucketMs;
            let e = buckets.get(b);
            if (!e) { e = { total: 0, native: 0, cron: 0 }; buckets.set(b, e); }
            e.total++;
            if (r.handler === 'NativeHandler') e.native++;
            if (r.workload === 'cron') e.cron++;
        }
        const rows: string[] = [];
        const maxCount = Math.max(1, ...[...buckets.values()].map(b => b.total));
        const scale = Math.max(1, Math.ceil(maxCount / 24));
        for (let b = histStart; b < now; b += bucketMs) {
            const e = buckets.get(b);
            const bar = '#'.repeat(Math.min(24, Math.ceil((e?.total ?? 0) / scale)));
            rows.push(
                `  ${fmtClock(b)}-${fmtClock(Math.min(b + bucketMs, now))}  ${bar.padEnd(24)} ${String(e?.total ?? 0).padStart(4)}  (native ${e?.native ?? 0} · cron ${e?.cron ?? 0})`
            );
        }
        sections.push(`Histogram (bucket=${bucketMinutes}m, 1 # ≈ ${scale} req, rendered to now ${fmtClock(now)} — empty trailing buckets are the answer):`);
        sections.push(...rows);
    }

    return sections.join('\n');
}

/** Bounds the report for real (#3171): drop oldest histogram buckets first, then hard-truncate with an honest marker. */
export function boundOutput(text: string, maxOutputLength: number): string {
    if (text.length <= maxOutputLength) return text;
    const lines = text.split('\n');
    // Keep head (metadata/verdict) and tail (recent buckets); drop oldest histogram rows first.
    // Review F2 (#1080): the budget must be RE-EVALUATED as rows drop — testing the
    // frozen pre-drop `text.length` spliced every row on a marginal overflow. Dropping
    // a line frees its length + 1 (the newline that joined it).
    const histIdx = lines.findIndex(l => l.startsWith('Histogram (bucket='));
    if (histIdx >= 0) {
        let len = text.length;
        for (let i = histIdx + 1; i < lines.length && len > maxOutputLength; i++) {
            // Request rows carry `(native N · cron M)`; response rows (#5175) carry
            // `(relayed [ttft] | local [ttft] | mixed [ttft] | [ttft] — requested model: …)`.
            if (lines[i].startsWith('  ') && /  \d+  \((?:native|relayed \[ttft\]|local \[ttft\]|mixed \[ttft\]|\[ttft\])/.test(lines[i])) {
                len -= lines[i].length + 1;
                lines.splice(i, 1);
                i--;
            }
        }
        text = lines.join('\n');
    }
    if (text.length <= maxOutputLength) return text;
    const marker = `\n[TRUNCATED at max_output_length=${maxOutputLength} — narrow 'since' or raise the budget for full buckets]`;
    return text.slice(0, Math.max(0, maxOutputLength - marker.length)) + marker;
}

// Same 2 min tolerance as the head-gap guard above: below that, clock skew
// between the two reads is a likelier explanation than a rotation.
const ROTATION_TOLERANCE_MS = 120_000;
// #4769: how far past its [Request] a response line can still be that same
// request's in-flight completion. Beyond this, response lines with no matching
// [Request] line are relay evidence (a relay sidecar writes none at all).
const RELAY_TRAIL_TOLERANCE_MS = 120_000;
// One timestamp is all the probe needs; a small N also keeps docker on the
// current file — large --tail values fall back to the rotated one (measured).
const TAIL_PROBE_LINES = 5;
// #5142 — when `--since` served the ROTATED json-file, re-read the CURRENT file with a
// bounded `--tail` ladder. Measured 15/12 on po-2024 (claudish-sidecar, journal driver
// local, max-file 4): --tail 100 → 11 510 B, 300 → 34 923 B, 1 000 → 133 952 B,
// 5 000 → 0 B, 6 000 → 0 B. The ladder starts at the largest size measured to return
// lines and steps DOWN until a rung returns something: a single large N (20 000) would
// have returned an empty corpus and one more UNKNOWN.
export const TAIL_REREAD_LADDER: readonly number[] = [1000, 300, 100];

// ── Docker exec ────────────────────────────────────────────────────────────

// #4149 (famille ms#1630) : la ligne de commande est un argv, pas une chaîne
// shell — les valeurs validées (since, container, docker_context) restent des
// littéraux même si un jour un métacaractère passe la regex de garde.
function execDockerLogs(args: string[]): Promise<{ stdout: string; stderr: string; errMsg: string | null }> {
    return new Promise(resolve => {
        execFile(
            'docker',
            args,
            { maxBuffer: DOCKER_LOGS_MAX_BUFFER, windowsHide: true, timeout: DOCKER_EXEC_TIMEOUT_MS, encoding: 'utf8' },
            (error, stdout, stderr) => {
                resolve({ stdout: stdout ?? '', stderr: stderr ?? '', errMsg: error ? error.message || String(error) : null });
            }
        );
    });
}

function classifyDockerFailure(errMsg: string, stderr: string): string {
    const all = `${errMsg}\n${stderr}`;
    if (/Cannot connect to the Docker daemon/i.test(all)) return 'DOCKER_DAEMON_UNREACHABLE';
    if (/No such container/i.test(all)) return 'CONTAINER_NOT_FOUND';
    if (/context .* not found|no such context/i.test(all)) return 'DOCKER_CONTEXT_INVALID';
    if (/not recognized|not found.*docker|ENOENT/i.test(all)) return 'DOCKER_CLI_MISSING';
    return 'DOCKER_EXEC_ERROR';
}

// Invariant 8. Names come from docker itself, but they are re-validated by NAME_RE
// before any of them can reach a command string — same guard as user input.
async function discoverClaudishContainers(contextArgs: string[]): Promise<string[]> {
    const { stdout } = await execDockerLogs([...contextArgs, 'ps', '--format', '{{.Names}}']);
    return stdout
        .split('\n')
        .map(l => l.trim())
        .filter(n => n.length > 0 && NAME_RE.test(n) && n.toLowerCase().includes('claudish'));
}

/**
 * #5142 — keeps the `docker logs --timestamps` lines whose stamp falls inside the
 * requested window (`>= windowStart`); a line without a readable stamp is dropped
 * when a window is set. Pure, so the window filter is testable on its own.
 */
export function filterRawLinesToWindow(raw: string[], windowStart: number | null): string[] {
    if (windowStart === null) return raw;
    return raw.filter(rawLine => {
        const m = DOCKER_TS_RE.exec(rawLine.replace(/\r$/, ''));
        if (!m) return false;
        const ts = Date.parse(m[1]);
        return Number.isNaN(ts) || ts >= windowStart;
    });
}

/**
 * #5142 — bounded `--tail` re-read of the CURRENT file, filtered by timestamp on the
 * requested window. Returns the first CURRENT rung of TAIL_REREAD_LADDER (null when
 * every rung returned no line, or only lines lagging the probe's current tail). A
 * lagging rung counts as a FAILED rung (ai-01 follow-up): a large `--tail` can fall
 * back to the rotated file, and filtering those stale lines to nothing would print a
 * false "NOMINAL (no output)". `lines` = parsed lines of the tail output, `keptLines` =
 * those falling inside the requested window.
 */
async function readCurrentFileByTail(
    container: string,
    contextArgs: string[],
    windowStart: number | null,
    probeTs: number | null | undefined
): Promise<{
    parse: ClaudishParseResult | null;
    tailLines: number | null;
    lines: number;
    keptLines: number;
    laggingRungs: { tailLines: number; lastLineTs: number | null }[];
}> {
    const laggingRungs: { tailLines: number; lastLineTs: number | null }[] = [];
    for (const n of TAIL_REREAD_LADDER) {
        const out = await execDockerLogs([...contextArgs, 'logs', '--timestamps', '--tail', String(n), container]);
        const raw = out.stdout.split('\n');
        const all = parseClaudishLogLines(raw);
        if (all.totalLines === 0) continue;
        if (probeTs != null && (all.lastLineTs === null || probeTs - all.lastLineTs > ROTATION_TOLERANCE_MS)) {
            laggingRungs.push({ tailLines: n, lastLineTs: all.lastLineTs });
            continue;
        }
        const parse = parseClaudishLogLines(filterRawLinesToWindow(raw, windowStart));
        return { parse, tailLines: n, lines: all.totalLines, keptLines: parse.totalLines, laggingRungs };
    }
    return { parse: null, tailLines: null, lines: 0, keptLines: 0, laggingRungs };
}

// ── Tool ───────────────────────────────────────────────────────────────────

// #5208 -- metadata comes from the served definition. A description written here
// is one no client receives (the #4769 / #5201 corrections were).
export const claudishTraffic = {
    ...claudishTrafficDefinition,
    async handler(args: {
        bucket_minutes?: number;
        since?: string;
        container?: string;
        machine?: string;
        docker_context?: string;
        max_output_length?: number;
    }): Promise<CallToolResult> {
        try {
            const invalid = validateClaudishArgs(args);
            if (invalid) {
                return { content: [{ type: 'text' as const, text: `claudish_traffic: ${invalid}` }] };
            }
            // #4002 — schema now bounds bucket_minutes + max_output_length; runtime
            // guard catches NaN/float that the schema bypass could pass through
            // and the older plain-text error path lacked `isError: true`.
            const bucketCheck = sanitizeInt('bucket_minutes', args.bucket_minutes, { min: 1, max: 24 * 60, fallback: 30 });
            if (!bucketCheck.ok) {
                return { isError: true, content: [{ type: 'text' as const, text: `claudish_traffic: ${bucketCheck.error}` }] };
            }
            const maxLenCheck = sanitizeInt('max_output_length', args.max_output_length, { min: 500, max: 1_000_000, fallback: DEFAULT_MAX_OUTPUT_LENGTH });
            if (!maxLenCheck.ok) {
                return { isError: true, content: [{ type: 'text' as const, text: `claudish_traffic: ${maxLenCheck.error}` }] };
            }
            const bucketMinutes = bucketCheck.value;
            const since = args.since ?? DEFAULT_SINCE;
            let container = args.container ?? DEFAULT_CONTAINER;
            // Values below 500 cannot fit the metadata header — rejected (#4002,
            // documented in the schema; the old silent clamp-up is gone).
            const maxOutputLength = maxLenCheck.value;
            const contextArgs = args.docker_context ? ['--context', args.docker_context] : [];
            const logsCommand = (name: string) => [...contextArgs, 'logs', '--timestamps', '--since', since, name];
            // Rotation probe: `--tail` is the ONLY mode that reads the CURRENT json-file
            // segment once docker has rotated (measured on claudish-sidecar, ai-01,
            // 2026-09-06). N is small on purpose — we need one timestamp, not a corpus.
            const tailProbeCommand = (name: string) => [...contextArgs, 'logs', '--timestamps', '--tail', String(TAIL_PROBE_LINES), name];
            let cmdArgs = logsCommand(container);

            let collected = await execDockerLogs(cmdArgs);
            let containerNote: string | undefined;

            if (collected.errMsg && collected.stdout.trim() === '') {
                const kind = classifyDockerFailure(collected.errMsg, collected.stderr);
                const detail = (collected.stderr || collected.errMsg).split('\n').filter(l => l.trim()).slice(0, 3).join('\n');
                let candidatesHint = '';
                if (kind === 'CONTAINER_NOT_FOUND') {
                    const candidates = await discoverClaudishContainers(contextArgs);
                    const others = candidates.filter(c => c !== container);
                    // Auto-substitute ONLY the unpinned default, ONLY when discovery is
                    // unambiguous. An explicitly-passed name is never silently replaced —
                    // the caller keeps the choice, with the candidates named.
                    if (args.container === undefined && others.length === 1) {
                        const retry = await execDockerLogs(logsCommand(others[0]));
                        if (!retry.errMsg || retry.stdout.trim() !== '') {
                            containerNote = `ℹ container '${container}' not found — auto-selected '${others[0]}' (docker ps discovery; pass container= to pin).`;
                            container = others[0];
                            cmdArgs = logsCommand(container);
                            collected = retry;
                        }
                    }
                    if (containerNote === undefined && candidates.length > 0) {
                        candidatesHint = `\nAvailable claudish container(s) here: ${candidates.join(', ')} — retry with container=<name>.`;
                    }
                }
                if (containerNote === undefined) {
                    return {
                        content: [{
                            type: 'text' as const,
                            text: `claudish_traffic: collection FAILED (${kind}) — zero-request states are distinguished from this:\nCommand: docker ${cmdArgs.join(' ')}\n${detail}${candidatesHint}\nNote: ${kind === 'DOCKER_CLI_MISSING' ? 'docker CLI not available here — use docker_context to target the hub remotely (experimental).' : 'This is an infrastructure failure, NOT a silent-but-nominal sidecar.'}`,
                        }],
                    };
                }
            }

            const parse = parseClaudishLogLines(collected.stdout.split('\n'));
            // Probe only when the corpus could produce a WRONG verdict: no lines at all,
            // or a tail that already lags. A corpus whose last line is recent is served
            // from the current file by construction — nothing to discriminate, no exec.
            let currentTailTs: number | null | undefined;
            let effectiveParse = parse;
            let currentFileRead: CurrentFileRead | undefined;
            const callNow = Date.now();
            const windowStart = parseSinceToEpoch(since, callNow);
            const corpusLagMs = parse.lastLineTs === null ? Infinity : callNow - parse.lastLineTs;
            if (corpusLagMs > ROTATION_TOLERANCE_MS) {
                const probe = await execDockerLogs(tailProbeCommand(container));
                const probed = parseClaudishLogLines(probe.stdout.split('\n'));
                // Absence of a probe stamp is NOT evidence of rotation: leave it undefined
                // so the report keeps its previous behaviour instead of claiming a fault.
                currentTailTs = probed.lastLineTs;
                // #5142 — rotation: docker served the ROTATED file to `--since`. The tool
                // re-reads the CURRENT file itself (bounded `--tail` ladder, then timestamp
                // filter on the requested window) instead of returning UNKNOWN with a
                // `--tail` instruction the schema does not expose.
                // Follow-up (ai-01): a simply QUIET seat is not rotated. When the probe's
                // newest line predates the requested window (`since:"2h"`, last line 3 h
                // old), there is nothing to re-read: the report states that line's age.
                const probeBeforeWindow =
                    currentTailTs != null && windowStart !== null && currentTailTs < windowStart;
                const rotated =
                    currentTailTs != null &&
                    !probeBeforeWindow &&
                    (parse.lastLineTs === null || currentTailTs - parse.lastLineTs > ROTATION_TOLERANCE_MS);
                if (rotated) {
                    const read = await readCurrentFileByTail(container, contextArgs, windowStart, currentTailTs);
                    const lagging = read.laggingRungs.length > 0 ? { laggingRungs: read.laggingRungs } : {};
                    if (read.parse !== null) {
                        effectiveParse = read.parse;
                        currentFileRead = {
                            tailLines: read.tailLines,
                            ladder: [...TAIL_REREAD_LADDER],
                            lines: read.lines,
                            keptLines: read.keptLines,
                            failed: false,
                            command: `docker ${[...contextArgs, 'logs', '--timestamps', '--tail', String(read.tailLines), container].join(' ')}`,
                            ...lagging,
                        };
                        // The corpus now describes the running process: the rotation guard
                        // (old corpus tail vs probe stamp) must not fire on it.
                        currentTailTs = undefined;
                    } else {
                        currentFileRead = {
                            tailLines: null,
                            ladder: [...TAIL_REREAD_LADDER],
                            lines: 0,
                            keptLines: 0,
                            failed: true,
                            ...lagging,
                        };
                    }
                }
            }
            // Review F1 (#1080): exec may die (60s timeout, 128MB maxBuffer) AFTER a
            // partial stdout — the corpus tail is then missing, which makes any GAP
            // verdict unreliable (last observed request older than reality). The report
            // must say so instead of rendering a truncated corpus as complete.
            const collectionWarning = collected.errMsg
                ? `⚠ collection INCOMPLETE (exec: ${collected.errMsg.split('\n')[0]}) — tail of the window may be missing; GAP verdict confidence reduced.`
                : undefined;
            const report = boundOutput(
                renderTrafficReport(effectiveParse, {
                    bucketMinutes,
                    since,
                    container,
                    machineFilter: args.machine,
                    command: `docker ${cmdArgs.join(' ')}`,
                    maxOutputLength,
                    now: callNow,
                    collectionWarning,
                    containerNote,
                    currentTailTs,
                    currentFileRead,
                }),
                maxOutputLength
            );
            return { content: [{ type: 'text' as const, text: report }] };
        } catch (error) {
            // Invariant 6: never throw
            return { content: [{ type: 'text' as const, text: `claudish_traffic: unexpected failure (no throw by contract): ${(error as Error).message}` }] };
        }
    },
};
