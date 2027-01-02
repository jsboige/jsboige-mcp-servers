/**
 * Published-schema budget ratchet — roo-extensions#5341 (EPIC #5338, volet A, étape 1).
 *
 * WHAT IS MEASURED — what a client really receives from `tools/list`.
 * `registerListToolsHandler` (../registry.ts) registers ListToolsRequestSchema and
 * returns `allToolDefinitions` verbatim; this file imports that very array from
 * ../tool-definitions.js — never a copy of the list. There is one source, so a
 * tool added to the served list fails the coverage test below until its ceiling
 * is frozen here, and a tool removed from the list leaves an orphan entry that
 * fails too.
 *
 * STEP 1 CONTRACT — no tool contract changes. FROZEN is a RATCHET, not a target:
 * every number equals the value measured at the commit below, so nothing grows
 * while the #5341 compaction lots shrink it. Lower a ceiling only in the same PR
 * that shrinks the schema; adding a tool means adding its line in the same PR
 * that publishes it, so the review sees the schema it puts on the wire.
 *
 * SERIALIZATION — one function for both the measurement and the freeze:
 *     JSON.stringify(definition.inputSchema)          // compact, insertion order
 * `description` is `definition.description.length`; `properties` is
 * `Object.keys(definition.inputSchema.properties ?? {}).length`. The published
 * total is the sum over tools of `description.length + JSON.stringify(inputSchema).length`
 * — 55 972 at the frozen commit. It is NOT the EPIC #5338 headline figure: the
 * tracker's 57 099 at build e771d2ac is the sum of `JSON.stringify(tool)` over
 * the WHOLE definitions, which adds the tool names, the envelope keys and JSON
 * escapes (measured 1 127 chars for these 18 tools). Both sums were re-measured
 * on the same compiled build (sha e771d2ac) and reproduce their figure exactly.
 *
 * PROVENANCE OF THE FROZEN VALUES — repo jsboige/jsboige-mcp-servers
 * (submodule mcps/internal), commit 88f2325274013e9cc9c48dec442394425d31c721
 * (origin/main), measured 2026-12-12 from a clean worktree at that commit.
 *
 * DELIBERATE RAISE — roo-extensions#5295 (tranche 2), 2026-12-13, by arbitration
 * of the coordinator (dashboard/RooSync, 01:45Z): the schema `user_questions`
 * needs is accepted. `roosync_dashboard` publishes that action — one enum value,
 * the `type`/`action` descriptions that name it, one tool-description segment.
 * Measured on the #5295 branch: description 1709 → 1867 (+158; the coordinator
 * capped this growth at +200), inputSchema 7049 → 7226 (+177: the enum value
 * +17, the `action` description +138, the `type` description +22), properties
 * unchanged (25). The detail the description used to carry moved to
 * docs/roosync/USER-QUESTIONS-USAGE.md. The other 17 ceilings are untouched, so
 * FROZEN_TOTAL follows: 55 972 → 56 307 (+335).
 *
 * LOWERED — volet A step 3, lot 1 (roo-extensions#5341), 2026-12-14: the four
 * largest published descriptions were compacted to the wire contract (verb,
 * object, action list, one pointer line to docs/TOOL-CONTRACT-NOTES.md); what
 * they used to carry moved to that document. Measured on the lot-1 branch at
 * the commit that lowers these ceilings (description + inputSchema):
 * roosync_indexing 9 833 → 6 611, roosync_dashboard 9 093 → 5 522,
 * conversation_browser 6 021 → 5 143, roosync_messages 4 752 → 3 519. No
 * contract changed — tool and property names, order, types, enums, required
 * and defaults are identical — and no ceiling went up. FROZEN_TOTAL follows:
 * 56 307 → 47 403 (−8 904).
 *
 * LOWERED — volet A step 3, lot 2 (roo-extensions#5341), 2026-12-14: the same
 * template applied to the next four published tools (verb and object, intent,
 * action list, one pointer line to the notes document), in English; what the
 * descriptions used to carry moved to the same docs/TOOL-CONTRACT-NOTES.md.
 * Measured on the lot-2 branch at the commit that lowers these ceilings
 * (description + inputSchema): roosync_claudish_cascade 3 463 → 1 930,
 * claudish_traffic 2 722 → 1 666, roosync_config 2 689 → 2 357,
 * roosync_harmonization 2 632 → 2 445. Per tool (description, inputSchema):
 * 1 911 → 378 / 1 552 (unchanged); 1 301 → 393 / 1 421 → 1 273; 690 → 398 /
 * 1 999 → 1 959; 551 → 380 / 2 081 → 2 065. Top-level property counts are
 * unchanged (10, 6, 14, 13); the only parameter edits are description strings
 * that carried an issue number, which moved to the notes. FROZEN_TOTAL
 * follows: 47 403 → 44 295 (−3 108).
 *
 * LOWERED — volet A step 3, lot 3 (roo-extensions#5341), 2026-12-15: the two next
 * largest published descriptions were compacted to the same wire contract, their
 * pitfalls moving to docs/TOOL-CONTRACT-NOTES.md (the export_data filePath parameter
 * description lost its issue reference and its taskId parameter description no longer
 * claims a conversation `debug` format, which validateTargetFormat never accepted).
 * Measured on the lot-3 branch at the commit that lowers these ceilings (description +
 * inputSchema): export_data 645 → 400 / 1 669 → 1 656, roosync_diagnose 831 → 384 /
 * 1 461 → 1 461. No contract changed — names, order, types, enums, required and
 * defaults are identical — and no ceiling went up. FROZEN_TOTAL follows:
 * 44 295 → 43 590 (−705).
 * LOWERED — volet A step 3, lot 4 (roo-extensions#5341), 2026-12-15: the
 * descriptions of codebase_search, roosync_compare_config and
 * roosync_inventory were compacted to the same wire contract — each under the
 * 400-char description target, its issue references and pitfalls moved to
 * docs/TOOL-CONTRACT-NOTES.md (the per-level severity mapping and the
 * detail=values rendering of roosync_compare_config live there). Measured on
 * the lot-4 branch rebased on main after lot 3 (2026-12-19), at the commit
 * that lowers these ceilings (description + inputSchema): codebase_search
 * 434 → 387 / 668 → 668, roosync_compare_config 834 → 380 / 852 → 852,
 * roosync_inventory 354 → 353 / 1 152 → 1 152. No contract changed — names,
 * order, types, enums, required and defaults are identical — and no ceiling
 * went up. FROZEN_TOTAL follows: 43 590 → 43 088 (−502).
 *
 * LOWERED — volet A step 3, lot 5 (roo-extensions#5341), 2026-12-22: the PARAMETER
 * descriptions of the four largest published tools (roosync_indexing,
 * roosync_dashboard, conversation_browser, roosync_messages) were compacted — the
 * action scope as a bare prefix (`archive: …`), defaults the schema already carries
 * dropped from the prose, the rest moved to docs/TOOL-CONTRACT-NOTES.md; no top-level
 * description changed. The wire facts a caller can read nowhere else stay in the
 * descriptions (the inverted dry_run default, the priority/before_date warnings,
 * hash_path_prefix REQUIRED, the sample_size/top_n_workspaces caps in the notes).
 * Measured on the lot-5 branch at the commit that lowers these ceilings (description
 * and inputSchema): roosync_indexing 280 / 6 331 → 5 607, roosync_dashboard 321 /
 * 5 201 → 4 867, conversation_browser 239 / 4 904 → 4 831, roosync_messages 260 /
 * 3 259 → 2 989. Property counts unchanged (40, 25, 57, 33); no contract changed —
 * names, order, types, enums, required and defaults are identical — and no ceiling
 * went up. FROZEN_TOTAL follows: 43 088 → 41 687 (−1 401).
 *
 * LOWERED — volet A step 3, lot 6 (roo-extensions#5341), 2026-12-22: the last nine
 * issue references carried by published PARAMETER descriptions were removed — the
 * surrounding sentences are unchanged, the issue numbers moved to
 * docs/TOOL-CONTRACT-NOTES.md, in five new sections (roosync_search, read_vscode_logs,
 * roosync_baseline, roosync_mcp_management, roosync_storage_management) and in the
 * existing roosync_inventory one. A closure criterion of the issue is "0 issue
 * reference in a description"; after this lot, no served description (tool or
 * parameter, whole inputSchema) carries an issue number — the remaining ones live on
 * legacy objects tools/list does not serve (e.g. roosyncReadDefinition). Measured on
 * the lot-6 branch, based on main after lot 4, at the commit that lowers these
 * ceilings (description + inputSchema): roosync_search 1 544 → 1 529, read_vscode_logs
 * 437 → 423, roosync_baseline 1 902 → 1 880, roosync_inventory 1 505 → 1 497,
 * roosync_mcp_management 1 054 → 1 034, roosync_storage_management 1 265 → 1 257.
 * No contract changed — names, order, types, enums, bounds, patterns, required and
 * defaults are identical — and no ceiling went up. FROZEN_TOTAL on the lot-6 branch:
 * 43 088 → 43 001 (−87). Lots 5 and 6 touch disjoint parameters but share this header,
 * the FROZEN block, the total and two appended test blocks: a trial merge measured three
 * conflicting files (six hunks), with tool-definitions.ts merging cleanly. Whichever lands
 * second re-derives the ceilings and FROZEN_TOTAL on the combined tree; the resolution is
 * published for review on branch wt/5341-param-refs-lot6-merged, which carries this
 * combined tree and its measured numbers.
 *
 * DELIBERATE RAISE — roo-extensions#5234 (condensation summaries), 2026-12-23, by
 * arbitration of the coordinator's review (jsboige-mcp-servers PR #2371, review
 * 6474881594, CHANGES_REQUESTED): the `condensation` enum value on
 * `conversation_browser.source` is accepted (+15), the description that came with
 * it is NOT — it was dropped, the explanation lives in
 * docs/TOOL-CONTRACT-NOTES.md. Measured on the #5234 branch: description unchanged
 * (239), inputSchema 4 831 → 4 846 (+15: the enum value alone), properties
 * unchanged (57). FROZEN_TOTAL follows: 41 687 → 41 702 (+15). Merged with lot 6
 * (origin/main): FROZEN_TOTAL 41 600 → 41 615 (+15), all lot-6 ceilings kept.
 *
 * DELIBERATE RAISE — roo-extensions#5342 (bounded dashboard read), 2026-12-23, by the
 * coordinator: `roosync_dashboard` publishes two read parameters, `maxChars` and
 * `messageEnd`, and `intercomLimit` loses its "(default: all)", now false. Description
 * unchanged (321), inputSchema 4 867 → 5 165 (+298), properties 25 → 27. The schema is
 * paid once per session; the reply it bounds was up to 47 KB at each read. The first
 * draft (jsboige-mcp-servers PR #2211) asked for four parameters and +948.
 * FROZEN_TOTAL follows: 41 615 → 41 913 (+298).
 *
 * DELIBERATE LOWER — roo-extensions#5727, 2026-12-23: `messageEnd` moves from
 * `.positive()` to `.min(1)` because `zodToJsonSchema(..., { target: 'openApi3' })`
 * emitted the draft-04 boolean `exclusiveMinimum: true`, which the Anthropic API
 * rejects — the whole `roosync_dashboard` tool was dropped from the session
 * ("schema/properties/messageEnd/exclusiveMinimum must be number"). Now
 * `{"type":"integer","minimum":1}`: inputSchema 5 165 → 5 141 (-24), everything else
 * unchanged. FROZEN_TOTAL follows: 41 913 → 41 889 (-24).
 *
 * DELIBERATE RAISE — roo-extensions#5342 (bounded `inbox` read, messaging family),
 * 2026-12-26, by the coordinator's GO of 2026-12-25 18:02Z: `roosync_messages` publishes
 * one more read parameter, `maxChars` (same name and meaning as the dashboard family),
 * with the truncation pointer stated in its description. Measured: description
 * unchanged (260), inputSchema 2 989 → 3 177 (+188), properties 33 → 34. The schema is
 * paid once per session; the reply it bounds was up to 98 KB of JSON on a default read
 * and 424 KB on `deep:true` over 1 000 messages. FROZEN_TOTAL follows: 41 889 → 42 077
 * (+188).
 *
 * DELIBERATE RAISE — roo-extensions#5844, 2026-12-27, by the coordinator's written
 * checklist (ai-01, DM `ai01-web1-5844-default-source-20261227`): the default of
 * `conversation_browser.source` moves from `roo` to `all`, and "the descriptor and
 * docs/TOOL-CONTRACT-NOTES.md say the default". `source` carried no description; it
 * now reads `[list] Default: all (roo + claude).` Measured: description unchanged
 * (239), inputSchema 4 846 → 4 898 (+52: `,"description":"[list] Default: all (roo + claude)."`),
 * properties unchanged (57). FROZEN_TOTAL follows: 42 077 → 42 129 (+52).
 *
 * DELIBERATE RAISE — roo-extensions#5998, 2026-12-31: `conversation_browser`
 * publishes the anchor of the `roosync_search` drill-down (`messageTimestamp`,
 * `window`) — the search numbering (indexed JSONL lines) and the view numbering
 * (rendered sequence) are two numberings and neither converts into the other,
 * so the index handle opened another passage. Measured: description unchanged
 * (239), inputSchema 4 898 → 5 189 (+291: two properties with their
 * descriptions), properties 57 → 59. FROZEN_TOTAL follows: 42 129 → 42 420
 * (+291).
 *
 * DELIBERATE RAISE — roo-extensions#5342 (bounded `user_questions` read), 2026-12-31, by
 * myia-po-2024 under the coordinator's issue file of 2026-12-31 (point 6, case 2: a volume
 * beyond the budget, its truncation and its pointer): `roosync_dashboard` publishes one
 * more paging parameter, `lanesFrom` — the id of the first lane served, the `resume`
 * pointer of a cut `user_questions` read — and the `maxChars` description names that
 * action and its default (16 000: every page costs one collector run). Measured:
 * description unchanged (321), inputSchema 5 141 → 5 297 (+156), properties 27 → 28. The
 * schema is paid once per session; the reply it bounds was 68 439 characters on 46 lanes
 * at each read, with no bound of its own (myia-po-2024, 31/12). FROZEN_TOTAL follows:
 * 42 420 → 42 576 (+156).
 *
 * LOWERED — roo-extensions#5342 (the last three reads without a limit of their own),
 * 2027-01-02: `census`, the list of archives and `attachments_list` are bounded with the
 * parameters already published (`maxChars`, `page`, `per_page`), so nothing is added.
 * `maxChars` names the two new actions in a shorter sentence; `format` of
 * `roosync_messages` now names the two actions that answer JSON, `inbox` and `stats`
 * (it said `inbox/message`). Measured: inputSchema of `roosync_dashboard` 5 297 → 5 290
 * (−7), of `roosync_messages` 3 177 → 3 175 (−2), descriptions and property counts
 * unchanged. FROZEN_TOTAL follows: 42 576 → 42 567 (−9).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { allToolDefinitions } from '../tool-definitions.js';

/** Per-tool ceilings. Keys are the exact tool names served by ListTools. */
interface FrozenCeilings {
    /** `definition.description.length`, in characters. */
    description: number;
    /** `JSON.stringify(definition.inputSchema).length`, in characters. */
    inputSchema: number;
    /** Number of top-level `inputSchema.properties` entries. */
    properties: number;
}

/**
 * Frozen at origin/main 88f2325274013e9cc9c48dec442394425d31c721 (see header),
 * except `roosync_dashboard`, raised for roo-extensions#5295 and #5342, the four lot-1 tools,
 * the four lot-2 tools, the two lot-3 tools, the three lot-4 tools, the four lot-5
 * tools and the six lot-6 tools lowered for roo-extensions#5341, and
 * `conversation_browser` raised for roo-extensions#5234, #5844 and #5998 (see header).
 * Alphabetical, to keep review diffs trivial.
 */
const FROZEN: Record<string, FrozenCeilings> = {
    claudish_traffic: { description: 393, inputSchema: 1273, properties: 6 },
    codebase_search: { description: 387, inputSchema: 668, properties: 5 },
    conversation_browser: { description: 239, inputSchema: 5189, properties: 59 },
    export_data: { description: 400, inputSchema: 1656, properties: 21 },
    read_vscode_logs: { description: 64, inputSchema: 359, properties: 3 },
    roosync_baseline: { description: 86, inputSchema: 1794, properties: 19 },
    roosync_claudish_cascade: { description: 378, inputSchema: 1552, properties: 10 },
    roosync_compare_config: { description: 380, inputSchema: 852, properties: 6 },
    roosync_config: { description: 398, inputSchema: 1959, properties: 14 },
    roosync_dashboard: { description: 321, inputSchema: 5290, properties: 28 },
    roosync_diagnose: { description: 384, inputSchema: 1461, properties: 16 },
    roosync_harmonization: { description: 380, inputSchema: 2065, properties: 13 },
    roosync_indexing: { description: 280, inputSchema: 5607, properties: 40 },
    roosync_inventory: { description: 353, inputSchema: 1144, properties: 10 },
    roosync_mcp_management: { description: 177, inputSchema: 857, properties: 9 },
    roosync_messages: { description: 260, inputSchema: 3175, properties: 34 },
    roosync_search: { description: 173, inputSchema: 1356, properties: 15 },
    roosync_storage_management: { description: 208, inputSchema: 1049, properties: 9 },
};

/**
 * Sum of (description.length + serialized inputSchema length) over all tools.
 * Frozen at the same commit, plus the #5295 raise of `roosync_dashboard`, minus
 * the #5341 lot-1, lot-2, lot-3, lot-4, lot-5 and lot-6 lowerings, plus the #5234
 * raise of `conversation_browser`, the #5844 raise of `conversation_browser`, the #5342
 * raise of `roosync_dashboard` and the #5998 raise of `conversation_browser` (see
 * header). Asserted with equality: re-derive it in the PR that changes any ceiling.
 */
const FROZEN_TOTAL = 42_567;

/** Proposed campaign budgets (EPIC #5338 / #5341): reported here, NOT enforced by step 1. */
const TARGET_PUBLISHED_TOTAL = 20_000;
const TARGET_DESCRIPTION_PER_TOOL = 400;

interface ServedTool {
    name: string;
    description: string;
    inputSchema: unknown;
}

interface Measurement extends FrozenCeilings {
    name: string;
}

const serializeInputSchema = (schema: unknown): string => JSON.stringify(schema);

const measure = (tool: ServedTool): Measurement => {
    const schema = tool.inputSchema as { properties?: Record<string, unknown> } | null | undefined;
    return {
        name: tool.name,
        description: tool.description.length,
        inputSchema: serializeInputSchema(tool.inputSchema).length,
        properties: Object.keys(schema?.properties ?? {}).length,
    };
};

const measurements: Measurement[] = allToolDefinitions.map(measure);
const totalDescription = measurements.reduce((sum, m) => sum + m.description, 0);
const totalInputSchema = measurements.reduce((sum, m) => sum + m.inputSchema, 0);
const totalProperties = measurements.reduce((sum, m) => sum + m.properties, 0);
const total = totalDescription + totalInputSchema;

/**
 * jest.setup.js replaces console.log with a no-op vi.fn() for every suite, so
 * the report is written straight to the worker's stdout — the CI log is where
 * a reviewer reads this table (step-1 deliverable, #5341 point 5).
 */
const report = (text: string): void => {
    process.stdout.write(`${text}\n`);
};

describe('published schema budget — ratchet (roo-extensions#5341, volet A étape 1)', () => {
    it('freezes every published tool (a new tool joins FROZEN in the same PR)', () => {
        const missing = measurements
            .filter((m) => !(m.name in FROZEN))
            .map((m) => `${m.name}: { description: ${m.description}, inputSchema: ${m.inputSchema}, properties: ${m.properties} }`);
        expect(
            missing,
            'A tool served by tools/list has no frozen ceiling. Add its line to FROZEN in this same PR so the review sees the schema it publishes.'
        ).toEqual([]);
    });

    it('keeps no frozen entry for a tool that is no longer published', () => {
        const published = new Set(measurements.map((m) => m.name));
        expect(Object.keys(FROZEN).filter((name) => !published.has(name))).toEqual([]);
    });

    it('no tool exceeds its frozen ceilings', () => {
        const violations: string[] = [];
        for (const m of measurements) {
            const frozen = FROZEN[m.name];
            if (!frozen) continue; // reported by the coverage test above
            if (m.description > frozen.description) {
                violations.push(`${m.name}: description ${m.description} > frozen ${frozen.description}`);
            }
            if (m.inputSchema > frozen.inputSchema) {
                violations.push(`${m.name}: inputSchema ${m.inputSchema} > frozen ${frozen.inputSchema}`);
            }
            if (m.properties > frozen.properties) {
                violations.push(`${m.name}: properties ${m.properties} > frozen ${frozen.properties}`);
            }
        }
        expect(
            violations,
            'Nothing may grow while #5341 compacts. A deliberate growth means updating its FROZEN ceilings in the same PR.'
        ).toEqual([]);
    });

    it('the published total equals the frozen total', () => {
        // Equality, not a ceiling (review of #2200, 2026-12-18). No tool may exceed its
        // ceilings (the test above), so a total below FROZEN_TOTAL means a ceiling was
        // lowered without re-deriving the total in the same PR, and a total above means the
        // schema grew. An equal total makes "every ceiling is the measured value" mechanical.
        expect(
            total,
            `published total ${total} chars, frozen ${FROZEN_TOTAL} — every ceiling is a measured value: re-derive FROZEN_TOTAL in the PR that changes one`
        ).toBe(FROZEN_TOTAL);
    });

    it('reports distance to the proposed campaign targets (report only, not a step-1 criterion)', () => {
        const rows = [...measurements].sort(
            (a, b) => b.description + b.inputSchema - (a.description + a.inputSchema) || a.name.localeCompare(b.name)
        );
        const nameWidth = Math.max(...rows.map((r) => r.name.length), 'TOTAL'.length);
        const line = (name: string, description: string | number, inputSchema: string | number, properties: string | number, over: string) =>
            `${name.padEnd(nameWidth)}  ${String(description).padStart(11)}  ${String(inputSchema).padStart(11)}  ${String(properties).padStart(5)}  ${over}`;
        const overTarget = (description: number) =>
            description > TARGET_DESCRIPTION_PER_TOOL ? `+${description - TARGET_DESCRIPTION_PER_TOOL}` : '0';
        const aboveTarget = measurements.filter((m) => m.description > TARGET_DESCRIPTION_PER_TOOL).length;

        report(
            [
                '',
                `[#5341 schema budget] ${measurements.length} published tools, largest first — targets are #5338 proposals, reported not enforced here`,
                line('tool', 'description', 'inputSchema', 'props', 'over 400-char target'),
                ...rows.map((r) => line(r.name, r.description, r.inputSchema, r.properties, overTarget(r.description))),
                line('TOTAL', totalDescription, totalInputSchema, totalProperties, `published total ${total} chars`),
                '',
                `published total: ${total} chars (descriptions ${totalDescription} + inputSchema ${totalInputSchema}) — target ${TARGET_PUBLISHED_TOTAL}, ${total > TARGET_PUBLISHED_TOTAL ? `over by ${total - TARGET_PUBLISHED_TOTAL}` : 'within target'}`,
                `tools above the 400-char description target: ${aboveTarget}/${measurements.length}`,
                '',
                'FROZEN block (paste into the const above, alphabetical):',
                ...rows
                    .slice()
                    .sort((a, b) => a.name.localeCompare(b.name))
                    .map((r) => `    ${r.name}: { description: ${r.description}, inputSchema: ${r.inputSchema}, properties: ${r.properties} },`),
                `FROZEN_TOTAL = ${total};`,
                '',
            ].join('\n')
        );

        expect(measurements.length).toBeGreaterThan(0);
    });
});

describe('drift guard — tools/list serves allToolDefinitions from this same source', () => {
    it('registry.ts registers ListToolsRequestSchema with allToolDefinitions unfiltered', () => {
        // Same Windows drive-letter normalization as tool-definitions.test.ts:
        // vitest may resolve import.meta.url with a lowercase drive letter.
        const sourcePath = new URL('../registry.ts', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
        const source = readFileSync(sourcePath, 'utf-8');
        expect(source).toContain("import { allToolDefinitions } from './tool-definitions.js';");
        expect(source).toContain('server.setRequestHandler(ListToolsRequestSchema');
        expect(source).toContain('tools: allToolDefinitions');
    });
});

describe('published schema — exclusiveMinimum must be a number (roo-extensions#5727)', () => {
    it('no served inputSchema carries a boolean exclusiveMinimum', () => {
        const offenders: string[] = [];
        const walk = (node: unknown, path: string): void => {
            if (Array.isArray(node)) {
                node.forEach((child, i) => walk(child, `${path}[${i}]`));
                return;
            }
            if (node && typeof node === 'object') {
                for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
                    if (key === 'exclusiveMinimum' && typeof value !== 'number') {
                        offenders.push(`${path}.exclusiveMinimum = ${JSON.stringify(value)}`);
                    }
                    walk(value, `${path}.${key}`);
                }
            }
        };
        for (const tool of allToolDefinitions) walk(tool.inputSchema, tool.name);
        expect(
            offenders,
            'the Anthropic API rejects a non-numeric exclusiveMinimum and drops the whole tool from the session'
        ).toEqual([]);
    });
});