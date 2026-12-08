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
    const rotatedCorpus =
        opts.currentTailTs != null &&
        (parse.lastLineTs === null || opts.currentTailTs - parse.lastLineTs > ROTATION_TOLERANCE_MS);
    if (rotatedCorpus) {
        const cur = opts.currentTailTs as number;
        sections.push(
            `⚠ ROTATED CORPUS: '--since' served lines up to ${parse.lastLineTs === null ? 'NOTHING AT ALL' : toIso(parse.lastLineTs)}, but the container's CURRENT log file ends at ${toIso(cur)} (${fmtAge(now - cur)} ago). docker served the ROTATED file. This corpus does NOT describe the running process — the window is UNKNOWN, not nominal. Re-read with a bounded --tail.`
        );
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
        const countTtft = ttftLines.filter(r => r.ts > anchor);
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
        sections.push(
            `Relayed responses — [ttft] lines by REQUESTED model (the caller's model, NOT the model the hub served): ${countLine} (${countTtft.length} total). The histogram below counts only LOCALLY-logged [Request] lines, so it reads near-zero in relay mode by construction.`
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
    if (machineLines.length > 0) {
        sections.push(`By machine (cron = ua workload/cron; [resp] lines carry no machine=, so counts are request-based):`);
        sections.push(...machineLines);
    }

    // Histogram (invariant 1): from max(windowStart, firstLineTs) bucket → NOW, always
    const buckets = new Map<number, { total: number; native: number; cron: number }>();
    for (const r of requests) {
        const b = Math.floor(r.ts / bucketMs) * bucketMs;
        let e = buckets.get(b);
        if (!e) { e = { total: 0, native: 0, cron: 0 }; buckets.set(b, e); }
        e.total++;
        if (r.handler === 'NativeHandler') e.native++;
        if (r.workload === 'cron') e.cron++;
    }
    const histStartBase = Math.max(
        windowStart ?? (parse.firstLineTs ?? now - bucketMs),
        parse.firstLineTs ?? -Infinity
    );
    const histStart = Math.floor(histStartBase / bucketMs) * bucketMs;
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
            if (lines[i].startsWith('  ') && /  \d+  \(native/.test(lines[i])) {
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

// ── Tool ───────────────────────────────────────────────────────────────────

export const claudishTraffic = {
    name: 'claudish_traffic',
    description:
        'Lecture fiable des traces du proxy claudish (docker logs --timestamps) : histogramme de trafic TOUJOURS rendu jusqu\u2019à l\u2019heure courante, split cron/interactif par machine, ligne déclarative "GAP: traffic STOPPED at <ts>" quand le trafic est arrêté — répond "ce trafic persiste-t-il ?" sans second appel ni grep (#3391, #3174). handler=NativeHandler = seul chemin facturé Anthropic (ComposedHandler = remappé, non facturé). reqN est remis à zéro à chaque bannière de démarrage process. [resp]/[ttft] ne portent pas machine= — les comptages sont request-based. Zéro requête sur conteneur joignable = sidecar NOMINAL silencieux, PAS une panne — SAUF (a) corpus rotationné : docker sert l’ancien fichier à `--since` sans prévenir, l’outil sonde alors en `--tail` et rend UNKNOWN plutôt qu’un NOMINAL ou un GAP faux ; (b) sidecar en mode RELAIS (#4769) : il transmet au hub et n’écrit AUCUNE ligne [Request] (le routage se fait sur le hub) — l’outil le détecte (bascule `[Relay] … relay resumed` / `→ AUTONOMOUS`, et flux [ttft] sans [Request] ; le repli par requête `→ this request served LOCALLY` n’est PAS une bascule, #5201) et rend un verdict `RELAY:` avec le décompte des [ttft] par modèle DEMANDÉ (le modèle servi vit dans les logs du hub) ; un zéro [Request] n’y est PAS un silence. Ne throw jamais.',
    inputSchema: {
        type: 'object',
        properties: {
            bucket_minutes: { type: 'number', description: 'REQUIRED. Histogram bucket size in minutes, integer (e.g. 5, 30). Buckets are rendered up to the current time.' },
            since: { type: 'string', description: 'docker logs --since window: "30m", "2h", "1h30m", or absolute ISO timestamp WITH timezone ("2026-10-01T12:00:00Z" — a datetime without Z/offset is rejected, it would be read in the server local time). Default "2h". Hub emits 5-6k lines/h.' },
            container: { type: 'string', description: 'Container name. Default "claudish-proxy"; if the default is absent and exactly one other claudish* container runs here, it is auto-selected (with a visible note). An explicitly-passed name is never substituted — candidates are listed instead.' },
            machine: { type: 'string', description: 'Filter to a single machine tag (x-claudish-machine header value).' },
            docker_context: { type: 'string', description: 'EXPERIMENTAL (#3391, not yet fleet-validated): docker --context to query a remote hub from another machine. Empty string or null selects the local default context (no --context flag), like machine:""' },
            max_output_length: { type: 'number', description: 'Hard bound on rendered output characters (default 20000; values below 500 are rejected).' },
        },
        required: ['bucket_minutes'],
    },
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
            const corpusLagMs = parse.lastLineTs === null ? Infinity : Date.now() - parse.lastLineTs;
            if (corpusLagMs > ROTATION_TOLERANCE_MS) {
                const probe = await execDockerLogs(tailProbeCommand(container));
                const probed = parseClaudishLogLines(probe.stdout.split('\n'));
                // Absence of a probe stamp is NOT evidence of rotation: leave it undefined
                // so the report keeps its previous behaviour instead of claiming a fault.
                currentTailTs = probed.lastLineTs;
            }
            // Review F1 (#1080): exec may die (60s timeout, 128MB maxBuffer) AFTER a
            // partial stdout — the corpus tail is then missing, which makes any GAP
            // verdict unreliable (last observed request older than reality). The report
            // must say so instead of rendering a truncated corpus as complete.
            const collectionWarning = collected.errMsg
                ? `⚠ collection INCOMPLETE (exec: ${collected.errMsg.split('\n')[0]}) — tail of the window may be missing; GAP verdict confidence reduced.`
                : undefined;
            const report = boundOutput(
                renderTrafficReport(parse, {
                    bucketMinutes,
                    since,
                    container,
                    machineFilter: args.machine,
                    command: `docker ${cmdArgs.join(' ')}`,
                    maxOutputLength,
                    now: Date.now(),
                    collectionWarning,
                    containerNote,
                    currentTailTs,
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
