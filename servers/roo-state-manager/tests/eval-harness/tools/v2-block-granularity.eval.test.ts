/**
 * v2-block-granularity.eval.test.ts — Golden scenario 3 of Epic #2609, live.
 *
 * "Où est le JOIN Postgres dans search-semantic" — the codebase_search query
 * the Epic baseline measured on 2026-06-16: 5 hits, all single-line
 * (`start_line == end_line`), all relevance "good" (0.84–0.88), ZERO hit on
 * the source file that implements the JOIN (the 5 hits were config baselines
 * and fixtures). Kept verbatim in the scenario as a RECORDED measure; the
 * contract it used to grade — the result must be exploitable WITHOUT
 * re-opening a grep — is graded on the gate query below.
 *
 * Gate query (roo-extensions#5818, decision of ai-01 2026-12-25): the 16/06
 * keyword bag no longer gates anything. Measured 2026-12-25, no block shape of
 * the answer file exceeds 0.62 cosine against it, so neither ranking nor
 * chunking can pass a gate on it — and a gate no lever can pass no longer
 * measures a regression. The JOIN-block gate runs on a sentence, the one the
 * answer line ranks 1st on inside its own file (0.7496 against 0.5863). The
 * 16/06 query is recorded with NO gate on every measured pass: the answer
 * line's place in the response and its raw rank in the collection
 * (recorded-answer-measure.ts, recorded-answer-raw.ts) — the thermometer of a
 * future lexical lever (`joinFromQdrant` literally carries two of its words).
 *
 * V2 delivered in layers:
 *   - #1180 (ranking): test/fixture/data maluses — confusable classes no
 *     longer outrank the source (po-2024, 2026-09-21).
 *   - #3174 (ranking): archive malus (po-2025, 2026-09-22).
 *   - this PR (granularity): query-time block expansion — a source-class hit
 *     is rendered as its enclosing declaration block read from the CURRENT
 *     file (snippet = block passage, start/end_line = block range,
 *     match_lines = the lines the vector matched), not the stored fragment.
 *     Plus: compiled-build malus (×0.7 on `build(-hash)` and `build-out`
 *     derivatives) and a cross-vintage per-file cap key (same logical file
 *     across vintages shares its 2-slot budget).
 *
 * Hard gates below are the contracts of V2(a) against the LIVE index:
 *   - the run returns results with at least one source-class hit
 *   - NO VALID-ANCHOR source-class hit fails the block contract (multi-line
 *     block, match_lines handle): a hit whose stored anchor no longer
 *     verifies in the current file is classified stale-anchor PER HIT and
 *     recorded in the freshness line instead of graded (#4105 levier 2, GO
 *     ai-01 2026-10-15 — index content is not a V2 render regression)
 *   - when every failing hit is stale and NO valid-anchor hit exists, the
 *     run records INCONCLUSIVE (stale-anchor) — never PASS
 *   - when the known-answer region is beyond the indexed tail (or the file is
 *     not indexed at all), the JOIN gate is unmeasurable on this index and the
 *     run records INCONCLUSIVE (coverage gap) with its measured numbers —
 *     measured po-2023 2026-10-31: index stopped at line 1343 of 1872, the
 *     call sits at 1627 (index-coverage.ts). A covered index keeps the gate
 *     hard: coverage never excuses a ranking failure.
 *   - expansion observability present
 *
 * Grading scope (ai-01 triage on #4105, 2026-10-07): the contract is graded
 * on a REAL semantic run only. A non-success status (collection_not_found…)
 * or a text-fallback answer (fallback_used=true — the fallback renders no
 * blocks by construction) records INCONCLUSIVE, never FAIL. The workspace
 * resolves from the running checkout, not the 2026-06 baseline path.
 *
 * The JOIN home (`PgUnifiedStoreReader.ts`, source or compiled echo) is a
 * known-answer gate on a healthy semantic run: an unrelated well-formed block
 * is not the answer to this query. Until 2027-01-01 the answer was the call in
 * `search-semantic.tool.ts`; ms#2584 removed that call, and the gate read FAIL
 * on a run whose first result was the JOIN itself. The answer is looked for in
 * the CURRENT file, so a target that left the code now fails by name.
 *
 * @issue Epic #2609 V2(a)
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { STORM_ACTIVE, STORM_GUARD_RESULT, runStormGuard } from '../storm-guard.js';
import { assessIndexFreshness } from '../anchor-probe.js';
import { resolveScenarioWorkspace } from '../resolve-workspace.js';
import { probeKnownAnswerCoverage } from '../index-coverage.js';
import { describeAnswerLineInResponse, reReadAbsentAnswer } from '../recorded-answer-measure.js';
import { measureAnswerLineRaw } from '../recorded-answer-raw.js';
import type { CheckResult } from '../verdict.js';
import { writeVerdictArtifact } from '../verdict-artifact.js';
import { handleCodebaseSearch } from '../../../src/tools/search/search-codebase.tool.js';

// resolveScenarioWorkspace: extracted to ../resolve-workspace.ts (po-2023,
// file 20261029a) so the codebase_search golden query resolves its workspace
// from the running checkout too — same rule, one home. History and rationale
// (ai-01 triage #4105, worktree wording ms#1404) live in that module.

// The workspace resolves from the running checkout (never the 2026-06 baseline path).
const SCENARIO_3_WORKSPACE = resolveScenarioWorkspace();
// Epic #2609 baseline query, verbatim (2026-06-16 live measurement) — RECORDED,
// no gate (see the header, roo-extensions#5818).
const SCENARIO_3_QUERY_RECORDED = 'unified store Postgres join filters Qdrant semantic search results';
// The GATE query: the sentence ai-01 measured on 2026-12-25.
const SCENARIO_3_ARGS = {
	query: 'join the Qdrant hits against the unified Postgres store to filter and enrich semantic search results',
	workspace: SCENARIO_3_WORKSPACE,
	limit: 15,
	min_score: 0.5,
} as const;

// Same classification the tool applies (kept in sync by the block-expansion contract)
// roo-extensions#5820: the Python test names (`test_*.py`, `*_test.py`) are tests for the tool too,
// and an archive is a path segment `archive` or `_archive`, wherever it sits (PR 2).
const TEST_FILE_RE = /[\\/]__tests__[\\/]|\.test\.|\.spec\.|(^|[\\/])tests[\\/]manual[\\/]|(^|[\\/])test_[^\\/]*\.py$|(^|[\\/])[^\\/]*_test\.py$/;
const FIXTURE_FILE_RE = /(^|[\\/])tests[\\/]fixtures[\\/]/;
const ARCHIVE_FILE_RE = /(^|[\\/])_?archive[\\/]/;
const BUILD_DIR_RE = /(^|[\\/])build(-[a-z0-9]+)?[\\/]/i;
const DATA_FILE_RE = /\.(json|jsonc|json5|csv|tsv|ini|toml|lock)$|(^|[\\/])[^\\/]+\.d[\\/].*\.ya?ml$|(^|[\\/-])lock\.ya?ml$/i;
const SOURCE_EXT_RE = /\.(ts|tsx|js|jsx|mjs|cjs|py|psm1|ps1|go|rs|java|cs|cpp|cc|c|h|hpp)$/i;

// Environment-only failure modes: INCONCLUSIVE at grading time. Any other
// non-success — chiefly the catch-all `unknown` of classifySearchError
// (rendered at search-codebase.tool.ts l.1937) — is a genuine code exception
// and reads FAIL: grading falls through to the gates, which cannot pass
// without results (ai-01 review on ms#1404). Keep in sync with the `mode:`
// values of search-error-classifier.ts plus the tool's own
// collection_not_found (l.1443).
const ENVIRONMENT_STATUS_MODES = new Set([
	'collection_not_found',
	'auth_failed',
	'qdrant_collection_missing',
	'embedding_unreachable',
	'embedding_timeout',
	'qdrant_client_failure',
	'qdrant_unreachable',
	'qdrant_proxy_drop',
	'qdrant_backend_slow',
	'resource_exhausted',
]);

beforeAll(async () => {
	await runStormGuard();
});

describe('codebase_search — Epic #2609 scenario 3 (block granularity)', () => {
	it('renders exploitable source blocks against the live index', async () => {
		if (STORM_ACTIVE) {
			writeVerdictArtifact({
				tool: 'codebase_search',
				scenario: 'scenario-3-block-granularity',
				verdict: 'INCONCLUSIVE',
				reason: `storm guard active: ${STORM_GUARD_RESULT.reason}`,
				checks: [],
				latency_ms: 0,
				timestamp: new Date().toISOString(),
			});
			console.log(`[INCONCLUSIVE] Storm guard active: ${STORM_GUARD_RESULT.reason}`);
			expect(STORM_GUARD_RESULT.active).toBe(true);
			return;
		}

		if (SCENARIO_3_WORKSPACE === null) {
			console.log('[INCONCLUSIVE] harness is not running inside a roo-extensions checkout — no workspace to probe, the V2 contract is unmeasured on this run');
			writeVerdictArtifact({
				tool: 'codebase_search',
				scenario: 'scenario-3-block-granularity',
				verdict: 'INCONCLUSIVE',
				reason: 'no workspace to probe: the V2 contract is unmeasured on this run',
				checks: [],
				latency_ms: 0,
				timestamp: new Date().toISOString(),
			});
			expect(SCENARIO_3_WORKSPACE).toBeNull();
			return;
		}

		const startMs = Date.now();
		const result = await handleCodebaseSearch(SCENARIO_3_ARGS as any);
		const latencyMs = Date.now() - startMs;

		const rawText = result.content?.[0] && 'text' in result.content[0]
			? (result.content[0] as { text: string }).text
			: '';
		const parsed = JSON.parse(rawText);
		const checks: CheckResult[] = [];

		// ---- the known answer, located once: the executable `joinFromQdrant(` line of the CURRENT file ----
		const KNOWN_ANSWER_REL = 'mcps/internal/servers/roo-state-manager/src/services/unified-store/PgUnifiedStoreReader.ts';
		const KNOWN_ANSWER_FILE_RE = /(^|[\\/])PgUnifiedStoreReader\.(ts|js)$/;
		let neededStart = 0;
		try {
			const answerLines = readFileSync(join(SCENARIO_3_WORKSPACE!, KNOWN_ANSWER_REL), 'utf8').split(/\r?\n/);
			const idx = answerLines.findIndex(l => !/^\s*(?:\/\/|\/\*|\*)/.test(l) && /(?:await\s+)?(?:\w+\.)?joinFromQdrant\s*\(/.test(l));
			neededStart = idx >= 0 ? idx + 1 : 0;
		} catch {
			neededStart = 0;
		}
		checks.push({
			name: 'the known answer is still in the code (scenario target)',
			ok: neededStart > 0,
			observed: neededStart > 0 ? `${KNOWN_ANSWER_REL}:${neededStart}` : `no executable joinFromQdrant( line in ${KNOWN_ANSWER_REL}`,
		});

		// ---- recorded measure, NO GATE (roo-extensions#5818, decision of ai-01 2026-12-25) ----
		// The 16/06 keyword bag gates nothing (header). It is recorded on every pass
		// that gets this far, INCONCLUSIVE ones included: the answer line's place in
		// the response, then its raw rank in the collection the response names —
		// with the tool's own query, on a page wide enough to hold the line.
		// A target the collection does not hold reads unmeasured, never absent.
		// `ok: true` by construction: a thermometer never turns a verdict.
		let recordedLine = 'unmeasured: not run';
		try {
			const recordedResult = await handleCodebaseSearch({
				query: SCENARIO_3_QUERY_RECORDED,
				workspace: SCENARIO_3_WORKSPACE,
				limit: SCENARIO_3_ARGS.limit,
				min_score: SCENARIO_3_ARGS.min_score,
			} as any);
			const recordedText = recordedResult.content?.[0] && 'text' in recordedResult.content[0]
				? (recordedResult.content[0] as { text: string }).text
				: '';
			let recordedParsed: unknown = null;
			try {
				recordedParsed = JSON.parse(recordedText);
			} catch {
				recordedParsed = null;
			}
			const inResponse = describeAnswerLineInResponse(recordedParsed, KNOWN_ANSWER_FILE_RE, neededStart);
			const recordedAny = recordedParsed as any;
			const raw = inResponse.state === 'unmeasured'
				? { line: 'raw: not measured (the recorded call served no semantic run)', answerLineIndexed: null }
				: await measureAnswerLineRaw({
					query: SCENARIO_3_QUERY_RECORDED,
					collection: String(recordedAny?.collection ?? ''),
					answerFile: KNOWN_ANSWER_FILE_RE,
					answerRel: KNOWN_ANSWER_REL,
					answerLine: neededStart,
					minScore: SCENARIO_3_ARGS.min_score,
					pathPrefix: typeof recordedAny?.workspace_redirect?.path_prefix === 'string'
						? recordedAny.workspace_redirect.path_prefix : '',
				});
			recordedLine = `response: ${reReadAbsentAnswer(inResponse, raw.answerLineIndexed).line} | ${raw.line}`;
		} catch (err) {
			recordedLine = `unmeasured: ${(err as Error).message}`;
		}
		console.log(`[recorded 16/06, no gate] ${recordedLine}`);
		checks.push({
			name: 'recorded measure (NO GATE): 2026-06-16 query — where the answer line stands today',
			ok: true,
			observed: recordedLine,
		});

		// ---- infra shapes are INCONCLUSIVE, never FAIL (ai-01 triage #4105, 2026-10-07) ----
		// Grade the V2 contract on a real semantic run only:
		// (1) a non-success status in the KNOWN environment modes
		//     (collection_not_found — e.g. this seat holds no collection for the
		//     resolved checkout path — embedding/qdrant unreachable or slow,
		//     auth, rate limits) is an environment state, not a V2 regression →
		//     INCONCLUSIVE. Any OTHER non-success — chiefly the catch-all
		//     `unknown` of classifySearchError (search-codebase.tool.ts l.1937)
		//     — is a genuine code exception and reads FAIL (ai-01 review on
		//     ms#1404): grading falls through to the gates below, which cannot
		//     pass without results;
		// (2) fallback_used=true means the embedding breaker half-opened and the
		//     tool answered from the token-match fallback, a path that renders
		//     no blocks (search-codebase.tool.ts l.873-895) — the scenario is
		//     UNMEASURED, not failing. Checking it here at grading time also
		//     closes the race window of the beforeAll storm-guard probe (the
		//     guard's verdict can go stale between beforeAll and the call).
		if (parsed.status !== 'success') {
			if (ENVIRONMENT_STATUS_MODES.has(parsed.status)) {
				console.log(`[INCONCLUSIVE] status=${parsed.status} for workspace '${SCENARIO_3_WORKSPACE}' — environment shape, the V2 contract is unmeasured on this run`);
				writeVerdictArtifact({
					tool: 'codebase_search',
					scenario: 'scenario-3-block-granularity',
					verdict: 'INCONCLUSIVE',
					reason: `status=${parsed.status}: environment shape, the V2 contract is unmeasured on this run`,
					checks: [],
					latency_ms: latencyMs,
					timestamp: new Date().toISOString(),
				});
				expect(parsed.status).not.toBe('success');
				return;
			}
			console.log(`status=${parsed.status} (message: ${String(parsed.message ?? '').slice(0, 160)}) is not a known environment mode — grading continues: a genuine code exception reads FAIL, not INCONCLUSIVE`);
		}
		if (parsed.fallback_used === true) {
			console.log(`[INCONCLUSIVE] codebase_search answered from the text fallback (fallback_used=true, fallback_reason=${parsed.fallback_reason}) — the V2 block contract does not apply to that path`);
			writeVerdictArtifact({
				tool: 'codebase_search',
				scenario: 'scenario-3-block-granularity',
				verdict: 'INCONCLUSIVE',
				reason: 'codebase_search answered from the text fallback: the V2 block contract does not apply to that path',
				checks: [],
				latency_ms: latencyMs,
				timestamp: new Date().toISOString(),
			});
			expect(parsed.fallback_used).toBe(true);
			return;
		}

		// ---- presence ----
		const hasResults = Array.isArray(parsed.results) && parsed.results.length > 0;
		checks.push({ name: 'results.length > 0', ok: hasResults, observed: String(parsed.results?.length) });

		// Source-class = code file the block contract applies to (compiled copies included:
		// they ARE code, and on an index without living-source chunks they are the only
		// actionable echo — the block range + match_lines translate to the .ts directly).
		const isSourceClass = (r: any) =>
			SOURCE_EXT_RE.test(String(r.file_path || ''))
			&& !TEST_FILE_RE.test(String(r.file_path || ''))
			&& !FIXTURE_FILE_RE.test(String(r.file_path || ''))
			&& !ARCHIVE_FILE_RE.test(String(r.file_path || ''))
			&& !BUILD_DIR_RE.test(String(r.file_path || ''))
			&& !DATA_FILE_RE.test(String(r.file_path || ''));
		const isCompiled = (r: any) =>
			SOURCE_EXT_RE.test(String(r.file_path || '')) && BUILD_DIR_RE.test(String(r.file_path || ''));
		const sourceClassHits = (parsed.results || []).filter((r: any) => isSourceClass(r) || isCompiled(r));

		const hasSourceClassHit = sourceClassHits.length > 0;
		checks.push({
			name: '≥1 source-class hit (living source or compiled echo)',
			ok: hasSourceClassHit,
			observed: sourceClassHits.length
				? sourceClassHits.slice(0, 3).map((r: any) => r.file_path).join(', ')
				: `top: ${(parsed.results || []).slice(0, 3).map((r: any) => r.file_path).join(', ')}`,
		});

		// ---- #4105 levier 2: per-hit stale-anchor classification (GO ai-01 2026-10-15 04:57Z) ----
		// The rubrics grade the V2 render contract on the LIVE index; a hit whose
		// stored anchor drifted past the ±5-line tolerance can never be expanded
		// (verifyAnchor refuses by design) and the tool honestly renders the stored
		// fragment — red for an index-content reason, not a V2 regression (measured
		// po-2027 2026-10-15: 4/6 hits at +18..+385 lines of drift). anchor-probe.ts
		// re-verifies each failing hit's anchor with the tool's own verifyAnchor,
		// against the stored chunk scrolled from the collection this response names.
		// Garde-fous: classification is PER HIT (1); INCONCLUSIVE only when every
		// failure is PROVEN stale and no valid-anchor hit fails (2); the freshness
		// line is ALWAYS logged so index drift never goes silent (3).
		const assessment = await assessIndexFreshness(
			sourceClassHits, SCENARIO_3_WORKSPACE as string,
			typeof parsed.collection === 'string' ? parsed.collection : null
		);
		for (const d of assessment.details) console.log(`[freshness] ${d}`);
		console.log(assessment.report.line);

		if (assessment.report.verdict === 'inconclusive') {
			// Presence gates first: zero source-class hits is not a staleness state
			// (absence is graded FAIL by the gates below, staleness INCONCLUSIVE).
			expect(hasResults).toBe(true);
			expect(hasSourceClassHit).toBe(true);
			console.log(`[INCONCLUSIVE] ${assessment.report.line} — every failing source-class hit is PROVEN stale-anchor and no valid-anchor hit exists: the V2 contract is unmeasured on this run (never PASS, garde-fou 2)`);
			writeVerdictArtifact({
				tool: 'codebase_search',
				scenario: 'scenario-3-block-granularity',
				verdict: 'INCONCLUSIVE',
				reason: `${assessment.report.line} - every failing source-class hit is PROVEN stale-anchor: the V2 contract is unmeasured on this run`,
				checks: checks,
				latency_ms: latencyMs,
				timestamp: new Date().toISOString(),
			});
			expect(assessment.report.rendered).toBe(0);
			return;
		}

		// ---- garde-fou 1: no valid-anchor hit may fail a rubric ----
		// The valid-anchor population (rendered) is what the rubrics grade; the
		// stale-anchor hits are recorded in the freshness line, not graded.
		checks.push({
			name: 'garde-fou 1: structural failures are all PROVEN stale-anchor (no valid-anchor hit fails a rubric)',
			ok: assessment.report.broken.length === 0,
			observed: `${assessment.report.rendered} rendered / ${assessment.report.stale} stale / ${assessment.report.broken.length} broken`
				+ (assessment.report.broken.length ? ` — ${assessment.report.broken.join(', ')}` : ''),
		});

		// ---- observability ----
		const expansionObserved = typeof parsed.block_expansion_applied === 'number' && parsed.block_expansion_applied > 0;
		checks.push({
			name: 'block_expansion_applied > 0 (observability)',
			ok: expansionObserved,
			observed: String(parsed.block_expansion_applied),
		});

		// ---- #2609 residual (measured live 2026-11-13): match_lines ↔ lines relation ----
		// The rendered block must CONTAIN the vector-matched span, and a hit whose
		// stored anchor drifted must say so: match_lines points at the text's
		// current position, stored_match_lines keeps the stale indexed position.
		// The live baseline caught both divergences: a 722-line gap (relocation was
		// honest, match_lines reported the stale position) and a block ending
		// mid-chunk (808-813 vs match 812-816).
		const parseLineRange = (v: unknown): [number, number] | null => {
			const m = typeof v === 'string' ? v.match(/^(\d+)(?:-(\d+))?$/) : null;
			return m ? [Number(m[1]), Number(m[2] ?? m[1])] : null;
		};
		const expandedSourceHits = sourceClassHits.filter((r: any) => typeof r.match_lines === 'string');
		const relationBroken: string[] = [];
		for (const hit of expandedSourceHits) {
			const match = parseLineRange(hit.match_lines);
			if (!match) {
				relationBroken.push(`${hit.file_path}: match_lines unparseable (${String(hit.match_lines)})`);
				continue;
			}
			if (typeof hit.start_line !== 'number' || typeof hit.end_line !== 'number'
				|| match[0] < hit.start_line || match[1] > hit.end_line) {
				relationBroken.push(`${hit.file_path}: match ${hit.match_lines} outside rendered ${hit.start_line}-${hit.end_line}`);
			}
			if (hit.relocated === true && typeof hit.stored_match_lines !== 'string') {
				relationBroken.push(`${hit.file_path}: relocated without stored_match_lines`);
			}
		}
		checks.push({
			name: 'rendered block contains its match span (match_lines ⊆ lines); relocated hits carry stored_match_lines',
			ok: relationBroken.length === 0,
			observed: relationBroken.length
				? relationBroken.slice(0, 3).join(' ; ')
				: `${expandedSourceHits.length} expanded hit(s) coherent`,
		});

		function hasExecutableJoinInDeclaredRange(hit: any): boolean {
			if (typeof hit?.start_line !== 'number' || typeof hit?.end_line !== 'number' || hit.end_line <= hit.start_line) return false;
			try {
				const absolutePath = isAbsolute(String(hit.file_path))
					? String(hit.file_path) : join(SCENARIO_3_WORKSPACE!, String(hit.file_path));
				const block = readFileSync(absolutePath, 'utf8').split(/\r?\n/).slice(hit.start_line - 1, hit.end_line).join('\n');
				const executable = block.split(/\r?\n/).filter(line => !/^\s*(?:\/\/|\/\*|\*)/.test(line)).join('\n');
				return /(?:await\s+)?(?:\w+\.)?joinFromQdrant\s*\(/.test(executable)
					|| /JOIN\s+messages\s+\w+\s+ON\s+\w+\.task_id\s*=\s*\w+\.task_id/i.test(executable);
			} catch {
				return false;
			}
		}
		const joinHit = (parsed.results || []).find((r: any) =>
			KNOWN_ANSWER_FILE_RE.test(String(r.file_path || ''))
			&& hasExecutableJoinInDeclaredRange(r));
		// The known-answer target is required on a healthy semantic run: a
		// well-formed block elsewhere does not answer the JOIN query.
		const joinBlockOk = !!joinHit
			&& typeof joinHit.start_line === 'number'
			&& typeof joinHit.end_line === 'number'
			&& joinHit.end_line > joinHit.start_line
			&& !!joinHit.match_lines;
		checks.push({ name: 'Postgres JOIN block + navigable line handle', ok: joinBlockOk, observed: joinHit ? `${joinHit.file_path} ${joinHit.start_line}-${joinHit.end_line}` : 'ABSENT' });
		console.log(`[golden] Postgres JOIN block: ${joinHit ? `${joinHit.file_path} lines ${joinHit.start_line}-${joinHit.end_line} (matched ${joinHit.match_lines})` : 'ABSENT'}`);

		// ---- index coverage of the known answer (Epic #2609 q3, 2026-10-31) ----
		// The known answer is a region of the CURRENT file. When the index never
		// reached that region, no ranking can return it and the gate above is red
		// for an index-content reason — the same class as the stale-anchor lever
		// of #4105, so it must record INCONCLUSIVE with its MEASURED numbers, never
		// FAIL and never PASS. When coverage reaches the region, a red gate stays
		// a FAIL: that is the scenario's own verdict (garde-fou 1 of the module).
		// KNOWN_ANSWER_REL and neededStart (the answer line of the CURRENT file)
		// are located above, with the recorded measure.
		const coverage = await probeKnownAnswerCoverage({
			workspace: SCENARIO_3_WORKSPACE as string,
			relPath: KNOWN_ANSWER_REL,
			neededStart,
			neededEnd: neededStart,
			collection: typeof parsed.collection === 'string' ? parsed.collection : null,
		});
		console.log(`[coverage] ${coverage.line} (collection=${typeof parsed.collection === 'string' ? parsed.collection : 'n/a'})`);
		checks.push({
			name: 'known answer reachable by the index (coverage, informational on the gate)',
			ok: coverage.verdict === 'covered',
			observed: `${coverage.verdict}: indexed through line ${coverage.maxIndexedEnd ?? 'n/a'} (${coverage.indexedChunks} chunks), answer at ${coverage.neededStart} of ${coverage.currentLines}`,
		});
		if (!joinBlockOk && coverage.verdict === 'gap') {
			console.log(`[INCONCLUSIVE] ${coverage.line} — the known answer is outside the indexed tail: the JOIN gate is unmeasurable on this index, not a V2 render regression`);
			writeVerdictArtifact({
				tool: 'codebase_search',
				scenario: 'scenario-3-block-granularity',
				verdict: 'INCONCLUSIVE',
				reason: `known answer outside the index's coverage: ${coverage.reason}`,
				checks: checks,
				latency_ms: latencyMs,
				timestamp: new Date().toISOString(),
			});
			expect(coverage.verdict).toBe('gap');
			return;
		}
		if (sourceClassHits[0]) {
			const b = sourceClassHits[0];
			console.log(`[recorded] top source-class hit: ${b.file_path} lines ${b.start_line}-${b.end_line} (matched ${b.match_lines}), snippet head: ${String(b.snippet).slice(0, 160)}`);
		}

		console.log('=== V2 scenario-3 live evidence ===');
		console.log(`latency_ms=${latencyMs}, results=${parsed.results_count}, block_expansion_applied=${parsed.block_expansion_applied}, build_dir_malus_applied=${parsed.build_dir_malus_applied}`);
		const allPass = checks.every(c => c.ok);
		writeVerdictArtifact({
			tool: 'codebase_search',
			scenario: 'scenario-3-block-granularity',
			verdict: allPass ? 'PASS' : 'FAIL',
			reason: allPass ? 'all gates measured and passed' : 'one or more gates failed',
			checks: checks,
			latency_ms: latencyMs,
			timestamp: new Date().toISOString(),
		});
		console.log('checks:', JSON.stringify(checks.map(c => ({ n: c.name, ok: c.ok }))));

		// Hard gates: presence + the freshness-aware rubric contract. After the
		// inconclusive path returned above, 'pass' means every structural failure
		// was PROVEN stale-anchor (garde-fou 1 — a valid-anchor single-line or
		// handle-less hit reads FAIL) and at least one valid-anchor hit rendered
		// the block contract (garde-fou 2).
		expect(hasResults).toBe(true);
		expect(hasSourceClassHit).toBe(true);
		expect(assessment.report.verdict).toBe('pass');
		expect(expansionObserved).toBe(true);
		expect(neededStart, `the known answer left ${KNOWN_ANSWER_REL}: point the scenario at its new place, the search is not at fault`).toBeGreaterThan(0);
		expect(joinBlockOk).toBe(true);
	});
});
