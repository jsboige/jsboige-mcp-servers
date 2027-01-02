/**
 * Tests for tool-definitions.ts — static schema validation for all 23 tool definitions.
 * Ensures structural integrity, naming conventions, and schema correctness.
 * #1863: 3 deprecated definitions (decision_info, machines, cleanup_messages) removed from tools/list.
 * #1922: 3 more deprecated removed (same as #1863 Pass 4).
 * #1841: 6 more definitions removed from allToolDefinitions (best practices, export_config, view_task_details,
 *        get_raw_conversation, refresh_dashboard, update_dashboard). Handlers preserved via registry.ts redirects.
 * #1935 Cluster D: analyze_roosync_problems removed — fused into roosync_diagnose(action: "analyze").
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { DetailLevelStrategyFactory } from '../../services/reporting/DetailLevelStrategyFactory.js';
// #4352 (a3, 31/10): the handler's OWN schema — the drift guard below compares it
// to the SERVED definition, which is the only wire contract. The handler-side
// self-check in roosync-indexing.tool.coverage.test.ts compares the handler schema
// to a hardcoded list, so it stayed green while index_code_supplement was dead on
// the wire for every conforming caller.
import { roosyncIndexingTool } from '../indexing/roosync-indexing.tool.js';
import {
    allToolDefinitions,
    conversationBrowserDefinition,
    roosyncSearchDefinition,
    roosyncIndexingDefinition,
    codebaseSearchDefinition,
    readVscodeLogsDefinition,
    claudishTrafficDefinition,
    // [REMOVED #1935 Cluster D] getMcpBestPracticesDefinition — fused into roosync_diagnose(action: "best-practices")
    exportDataDefinition,
    exportConfigDefinition,
    viewTaskDetailsDefinition,
    getRawConversationDefinition,
    // [REMOVED #1935 Cluster D] analyzeRooSyncProblemsDefinition — fused into roosync_diagnose(action: "analyze")
    roosyncInitDefinition,
    // [REMOVED #1935 Cluster E] roosyncGetStatusDefinition — fused into roosync_inventory(type: "status")
    roosyncCompareConfigDefinition,
    roosyncListDiffsDefinition,
    // [REMOVED #603 P3] roosyncDecisionDefinition — const deleted with the dead-code tail
    roosyncBaselineDefinition,
    roosyncConfigDefinition,
    roosyncHarmonizationDefinition, // #3545 — campagne d'harmonisation flotte
    roosyncClaudishCascadeDefinition, // #4427 PR3 — cascade Claudish (canon publié, apply du .env du siège)
    roosyncInventoryDefinition,
    // #1320: Lifecycle re-câblé comme action de roosync_diagnose (#512 arbitrage A). Pas de définition standalone.
    // #1609: roosyncHeartbeatDefinition removed — auto-heartbeat on any tool call
    // #1863: roosyncDecisionInfoDefinition, roosyncMachinesDefinition, roosyncCleanupMessagesDefinition removed
    roosyncMcpManagementDefinition,
    roosyncStorageManagementDefinition,
    roosyncDiagnoseDefinition,
    // #1836: roosync_claim added — pre-claim enforcement tool
    roosyncClaimDefinition,
    // #1935 Cluster B: roosyncRefreshDashboardDefinition, roosyncUpdateDashboardDefinition removed from tools/list
    // #1841 Cluster G: roosyncSend/Read/Manage/Attachments removed — fused into roosync_messages
    roosyncSendDefinition,
    roosyncReadDefinition,
    roosyncManageDefinition,
    roosyncAttachmentsDefinition,
    roosyncDashboardDefinition,
    roosyncMessagesDefinition,
} from '../tool-definitions.js';
// #3254 drift-guard: the zod schema is the handler contract; the static definition is the wire contract
import { MessagesArgsSchema } from '../roosync/messages.js';
// #3985 drift-guard: idem pour roosync_storage_management (maintenanceAction handler-orphelin)
import { StorageManagementArgsSchema } from '../roosync/storage-management.js';
import { conversationBrowserTool } from '../conversation/conversation-browser.js';
// #5208 — the handler-side object must reuse the SERVED definition: a second
// description on the tool object is one tools/list never serves.
import { claudishTraffic } from '../claudish-traffic.js';
// #4352 (ms#1660 review): enum↔union parity — the served error_class enum must
// track the IndexingErrorClass union; type-only import, no runtime edge.
import type { IndexingErrorClass } from '../../types/indexing.js';

// #4352 — exhaustive runtime mirror of the IndexingErrorClass union. Record
// forces every union member to appear as a key (a missing member = compile
// error here), so the parity test below compares the served enum against a
// list that cannot silently go stale in either direction.
const UNION_MEMBERS: Record<IndexingErrorClass, true> = {
    claude_session_not_found: true,
    file_not_found: true,
    access_denied: true,
    permission_denied: true,
    invalid_format: true,
    corrupted_data: true,
    quota_exceeded: true,
    auth_failed: true,
    network_timeout: true,
    service_503: true,
    rate_limit: true,
    connection_reset: true,
    dns_failure: true,
    embedding_timeout: true,
    embedding_incomplete: true,
    qdrant_upsert_failed: true,
    zero_points_written: true, // #4352 grain code (11/11) — set by the zero-points guard, never classified from a message
    unknown: true
};

const EXPECTED_TOOL_COUNT = 18; // #3391: claudish_traffic (15 → 16) ; #3545: roosync_harmonization (16 → 17) ; #4427: roosync_claudish_cascade (17 → 18)

// Order MUST mirror allToolDefinitions in tool-definitions.ts.
// CONS-8 #603: 4 dead tools removed from allToolDefinitions (init, claim, decision, list_diffs)
const allDefinitions = [
    conversationBrowserDefinition,
    roosyncSearchDefinition,
    roosyncIndexingDefinition,
    codebaseSearchDefinition,
    readVscodeLogsDefinition,
    claudishTrafficDefinition,
    exportDataDefinition,
    // [REMOVED CONS-8 #603] roosyncInitDefinition — dead code
    roosyncCompareConfigDefinition,
    // [REMOVED CONS-8 #603] roosyncListDiffsDefinition — thin wrapper
    // [REMOVED #603 P3] roosyncDecisionDefinition — const deleted (usage measured null)
    roosyncBaselineDefinition,
    roosyncConfigDefinition,
    // #3545 — campagne d'harmonisation flotte (canon + confirmations + relances)
    roosyncHarmonizationDefinition,
    // #4427 PR3 — cascade Claudish (canon publié, comparaison par surface, apply du .env du siège)
    roosyncClaudishCascadeDefinition,
    roosyncInventoryDefinition,
    // #1320: Lifecycle → re-câblé comme action de roosync_diagnose (#512 arbitrage A)
    roosyncMcpManagementDefinition,
    roosyncStorageManagementDefinition,
    roosyncDiagnoseDefinition,
    // [REMOVED CONS-8 #603] roosyncClaimDefinition — never adopted
    roosyncMessagesDefinition,
    roosyncDashboardDefinition
];

describe('tool-definitions.ts — Schema Validation', () => {

    describe('allToolDefinitions array', () => {
        it('should have exactly the expected number of tool definitions', () => {
            expect(allToolDefinitions).toHaveLength(EXPECTED_TOOL_COUNT);
        });

        it('should contain all individual definitions in order', () => {
            for (let i = 0; i < allDefinitions.length; i++) {
                expect(allToolDefinitions[i]).toBe(allDefinitions[i]);
            }
        });

        it('should have unique tool names', () => {
            const names = allToolDefinitions.map(d => d.name);
            const uniqueNames = new Set(names);
            expect(uniqueNames.size).toBe(names.length);
        });
    });

    describe('Each definition — structural requirements', () => {
        it.each(allDefinitions.map(d => [d.name, d]))(
            '%s should have required top-level fields',
            (_name, def) => {
                expect(def).toHaveProperty('name');
                expect(def).toHaveProperty('description');
                expect(def).toHaveProperty('inputSchema');
                expect(typeof def.name).toBe('string');
                expect(typeof def.description).toBe('string');
                expect(typeof def.inputSchema).toBe('object');
            }
        );

        it.each(allDefinitions.map(d => [d.name, d]))(
            '%s should have valid inputSchema structure',
            (_name, def) => {
                const schema = def.inputSchema;
                expect(schema.type).toBe('object');
                expect(schema).toHaveProperty('properties');
                expect(typeof schema.properties).toBe('object');
            }
        );

        it.each(allDefinitions.map(d => [d.name, d]))(
            '%s should have non-empty description',
            (_name, def) => {
                expect(def.description.length).toBeGreaterThan(10);
            }
        );

        it.each(allDefinitions.map(d => [d.name, d]))(
            '%s should have valid property types',
            (_name, def) => {
                for (const [propName, propSchema] of Object.entries(def.inputSchema.properties)) {
                    const p = propSchema as Record<string, unknown>;
                    expect(p).toHaveProperty('type');
                    const types = Array.isArray(p.type) ? p.type : [p.type];
                    expect(types.length).toBeGreaterThan(0);
                    for (const type of types) {
                        expect(['string', 'number', 'boolean', 'integer', 'object', 'array', 'null']).toContain(type);
                    }
                    if (types.includes('string') && 'enum' in p) {
                        expect(Array.isArray(p.enum)).toBe(true);
                        expect((p.enum as unknown[]).length).toBeGreaterThan(0);
                    }
                    if ('description' in p) {
                        expect(typeof p.description).toBe('string');
                    }
                }
            }
        );
    });

    describe('Tool name conventions', () => {
        it('should use snake_case for all tool names', () => {
            for (const def of allToolDefinitions) {
                expect(def.name).toMatch(/^[a-z][a-z0-9_]*$/);
            }
        });

        it('should not have duplicate names', () => {
            const names = allToolDefinitions.map(d => d.name);
            expect(new Set(names).size).toBe(names.length);
        });
    });

    describe('Tools with action parameter', () => {
        const actionTools = allDefinitions.filter(
            d => d.inputSchema.properties && 'action' in d.inputSchema.properties
        );

        it('should have action as required field (when required exists)', () => {
            for (const def of actionTools) {
                if (def.inputSchema.required) {
                    expect(def.inputSchema.required).toContain('action');
                }
            }
        });

        it('should have enum for action type', () => {
            for (const def of actionTools) {
                const actionProp = def.inputSchema.properties.action as Record<string, unknown>;
                expect(actionProp.enum).toBeDefined();
                expect(Array.isArray(actionProp.enum)).toBe(true);
            }
        });
    });

    describe('Specific tool schemas', () => {
        it('conversation_browser should have all documented actions', () => {
            const actions = (conversationBrowserDefinition.inputSchema.properties.action as Record<string, unknown>).enum as string[];
            expect(actions).toContain('list');
            expect(actions).toContain('tree');
            expect(actions).toContain('current');
            expect(actions).toContain('view');
            expect(actions).toContain('summarize');
            expect(actions).toContain('rebuild');
        });

        // #3196: drift guard — the registered detailLevel enum must expose exactly the levels
        // the factory registers. Before #3196 the schema exposed 6 while the factory had 8,
        // leaving Compact and NoToolParams unreachable via the tool.
        it('conversation_browser detailLevel enum must match DetailLevelStrategyFactory registrations (#3196)', () => {
            const detailLevelProp = conversationBrowserDefinition.inputSchema.properties.detailLevel as Record<string, unknown>;
            const schemaEnum = (detailLevelProp.enum as unknown[])
                .filter((value): value is string => typeof value === 'string' && value !== '')
                .sort();
            const factoryLevels = DetailLevelStrategyFactory.getSupportedDetailLevels().slice().sort();
            expect(schemaEnum).toEqual(factoryLevels);
            expect(schemaEnum).toContain('Compact');
            expect(schemaEnum).toContain('NoToolParams');
        });

        it('conversation_browser exposes neutral sentinels without cross-action defaults (#3174)', () => {
            const schema = conversationBrowserDefinition.inputSchema;
            expect(schema.required).toEqual(['action']);

            for (const [name, rawProperty] of Object.entries(schema.properties)) {
                if (name === 'action') continue;
                const property = rawProperty as Record<string, unknown>;
                expect(property.type, name).toEqual(expect.arrayContaining(['null']));
                expect(property, name).not.toHaveProperty('default');
                if (Array.isArray(property.enum)) {
                    expect(property.enum, name).toContain(null);
                    if ((property.type as string[]).includes('string')) {
                        expect(property.enum, name).toContain('');
                    }
                }
            }
        });

        it('conversation_browser handler metadata reuses the schema served by tools/list (#3174)', () => {
            expect(conversationBrowserTool).toBe(conversationBrowserDefinition);
        });

        it('roosync_search should support semantic, text, and diagnose', () => {
            const actions = (roosyncSearchDefinition.inputSchema.properties.action as Record<string, unknown>).enum as string[];
            expect(actions).toContain('semantic');
            expect(actions).toContain('text');
            expect(actions).toContain('diagnose');
        });

        it('roosync_indexing should have status action', () => {
            const actions = (roosyncIndexingDefinition.inputSchema.properties.action as Record<string, unknown>).enum as string[];
            expect(actions).toContain('status');
        });

        it('export_data should require target and format', () => {
            expect(exportDataDefinition.inputSchema.required).toContain('target');
            expect(exportDataDefinition.inputSchema.required).toContain('format');
        });

        it('codebase_search should require query', () => {
            expect(codebaseSearchDefinition.inputSchema.required).toContain('query');
            // #3999: le contrat annoncé (« REQUIRED, always pass explicitly ») est
            // effectif au niveau schéma — l'auto-détection pointe vers le serveur MCP.
            expect(codebaseSearchDefinition.inputSchema.required).toContain('workspace');
        });

        it('view_task_details should require task_id', () => {
            expect(viewTaskDetailsDefinition.inputSchema.required).toContain('task_id');
        });

        it('get_raw_conversation should require taskId', () => {
            expect(getRawConversationDefinition.inputSchema.required).toContain('taskId');
        });

        it('roosync_send should have action send/reply/amend', () => {
            const actions = (roosyncSendDefinition.inputSchema.properties.action as Record<string, unknown>).enum as string[];
            expect(actions).toContain('send');
            expect(actions).toContain('reply');
            expect(actions).toContain('amend');
        });

        it('roosync_read should require mode', () => {
            expect(roosyncReadDefinition.inputSchema.required).toContain('mode');
            const modes = (roosyncReadDefinition.inputSchema.properties.mode as Record<string, unknown>).enum as string[];
            expect(modes).toContain('inbox');
            expect(modes).toContain('message');
            expect(modes).toContain('attachments');
        });

        // #1609: roosync_heartbeat test removed — auto-heartbeat on any tool call

        it('roosync_diagnose should have all documented actions including health and lifecycle', () => {
            const actions = (roosyncDiagnoseDefinition.inputSchema.properties.action as Record<string, unknown>).enum as string[];
            expect(actions).toContain('env');
            expect(actions).toContain('debug');
            expect(actions).toContain('reset');
            expect(actions).toContain('test');
            expect(actions).toContain('health');
            expect(actions).toContain('lifecycle'); // #1320: re-câblé from standalone tool (#512 arbitrage A)
            expect(actions).toContain('analyze'); // #1935 Cluster D: fused from analyze_roosync_problems
            expect(actions).toContain('best-practices'); // #1935 Cluster D: fused from get_mcp_best_practices
        });

        it('roosync_diagnose should have mcp_name parameter for best-practices', () => {
            const props = roosyncDiagnoseDefinition.inputSchema.properties as Record<string, unknown>;
            expect(props).toHaveProperty('mcp_name');
            expect((props.mcp_name as Record<string, unknown>).description).toContain('best-practices');
        });

        it('roosync_diagnose should have lifecycle parameters (state, machineId, reason)', () => {
            const props = roosyncDiagnoseDefinition.inputSchema.properties as Record<string, unknown>;
            expect(props).toHaveProperty('state');
            expect(props).toHaveProperty('machineId');
            expect(props).toHaveProperty('reason');
            const stateEnum = (props.state as Record<string, unknown>).enum as string[];
            expect(stateEnum).toContain('BOOTSTRAPPING');
            expect(stateEnum).toContain('READY');
            expect(stateEnum).toContain('WORKING');
            expect(stateEnum).toContain('IDLE');
        });

        it('roosync_config should support collect/publish/apply/apply_profile', () => {
            const actions = (roosyncConfigDefinition.inputSchema.properties.action as Record<string, unknown>).enum as string[];
            expect(actions).toContain('collect');
            expect(actions).toContain('publish');
            expect(actions).toContain('apply');
            expect(actions).toContain('apply_profile');
        });

        it('roosync_dashboard should be derived from dashboard-schemas', () => {
            expect(roosyncDashboardDefinition.name).toBe('roosync_dashboard');
        });

        it('roosync_manage should support mark_read and archive', () => {
            const actions = (roosyncManageDefinition.inputSchema.properties.action as Record<string, unknown>).enum as string[];
            expect(actions).toContain('mark_read');
            expect(actions).toContain('archive');
            expect(actions).toContain('bulk_mark_read');
            expect(actions).toContain('bulk_archive');
            expect(actions).toContain('cleanup');
            expect(actions).toContain('stats');
        });

        it('roosync_mcp_management should have manage/rebuild/touch actions', () => {
            const actions = (roosyncMcpManagementDefinition.inputSchema.properties.action as Record<string, unknown>).enum as string[];
            expect(actions).toContain('manage');
            expect(actions).toContain('rebuild');
            expect(actions).toContain('touch');
        });

        it('roosync_storage_management should have storage and maintenance actions', () => {
            const actions = (roosyncStorageManagementDefinition.inputSchema.properties.action as Record<string, unknown>).enum as string[];
            expect(actions).toContain('storage');
            expect(actions).toContain('maintenance');
        });

        // #3985 drift-guard — même classe que #3254 : le handler supporte 'rebuild_index'
        // (maintenance.ts MaintenanceAction) ; le schéma statique servi doit l'exposer, sinon
        // aucun client conforme ne peut atteindre la capacité.
        it('roosync_storage_management must expose handler-supported maintenanceAction values (#3985)', () => {
            const actions = (roosyncStorageManagementDefinition.inputSchema.properties.maintenanceAction as Record<string, unknown>).enum as string[];
            expect(actions).toEqual(expect.arrayContaining(['cache_rebuild', 'diagnose_bom', 'repair_bom', 'rebuild_index']));
            // Parité fonctionnelle : le zod (contrat handler) doit parser ce que le statique expose
            expect(StorageManagementArgsSchema.safeParse({
                action: 'maintenance',
                maintenanceAction: 'rebuild_index',
                max_tasks: 10,
                dry_run: true
            }).success).toBe(true);
            // Parité de clés statique ↔ zod (une clé zod absente du statique = rejet wire silencieux)
            const staticKeys = Object.keys(roosyncStorageManagementDefinition.inputSchema.properties).sort();
            const zodKeys = Object.keys(StorageManagementArgsSchema.shape).sort();
            expect(zodKeys).toEqual(staticKeys);
        });

        it('roosync_compare_config should support full granularity', () => {
            const granularity = (roosyncCompareConfigDefinition.inputSchema.properties.granularity as Record<string, unknown>).enum as string[];
            expect(granularity).toContain('full');
            expect(granularity).toContain('mcp');
            expect(granularity).toContain('mode');
        });

        it('roosync_baseline should have all actions', () => {
            const actions = (roosyncBaselineDefinition.inputSchema.properties.action as Record<string, unknown>).enum as string[];
            expect(actions).toContain('update');
            expect(actions).toContain('version');
            expect(actions).toContain('restore');
            expect(actions).toContain('export');
        });

        // #4001 — schema/runtime homogeneity: the runtime has thrown
        // TAG_RESTORE_UNSUPPORTED on baseline-v* sources since #2983, but the
        // served schema accepted them. The wire schema must reject the prefix
        // too (JSON Schema `pattern` is unanchored; `^` pins it to position 0).
        it('roosync_baseline source must reject baseline-v* tags on the wire (#4001)', () => {
            const source = roosyncBaselineDefinition.inputSchema.properties.source as Record<string, unknown>;
            expect(source.pattern).toBe('^(?!baseline-v)');
            const pattern = new RegExp(source.pattern as string);
            expect(pattern.test('baseline-v1.0.0')).toBe(false);
            expect(pattern.test('baseline-v2.0.0-beta1')).toBe(false);
            // Backup paths (the only supported source since #2983) stay valid.
            expect(pattern.test('C:/store/.rollback/sync-config.ref.backup.2026-01-01.json')).toBe(true);
            expect(pattern.test('/mnt/g/.rollback/sync-config.ref.backup.2026-01-01.json')).toBe(true);
        });

        // [REMOVED CONS-8 #603] roosync_decision schema test — dead tool removed from tools/list

        it('roosync_attachments should require action', () => {
            expect(roosyncAttachmentsDefinition.inputSchema.required).toContain('action');
        });

        it('roosync_inventory should require type', () => {
            expect(roosyncInventoryDefinition.inputSchema.required).toContain('type');
        });

        // #2224: health type re-wired from standalone roosync_health_view
        it('roosync_inventory should support type="health"', () => {
            const types = (roosyncInventoryDefinition.inputSchema.properties.type as Record<string, unknown>).enum as string[];
            expect(types).toContain('health');
            // Also verify format and includeEnvCheck params for health
            const props = roosyncInventoryDefinition.inputSchema.properties as Record<string, unknown>;
            expect(props).toHaveProperty('format');
            expect(props).toHaveProperty('includeEnvCheck');
        });

        it('export_config should require action', () => {
            expect(exportConfigDefinition.inputSchema.required).toContain('action');
        });

        // [REMOVED CONS-8 #603] roosync_list_diffs schema test — dead tool removed from tools/list

        // #1935 Cluster B: roosync_update_dashboard definition removed — merged into roosync_dashboard
        it('roosync_dashboard should support refresh and update actions', () => {
            const actions = (roosyncDashboardDefinition.inputSchema.properties.action as Record<string, unknown>).enum as string[];
            expect(actions).toContain('refresh');
            expect(actions).toContain('update');
        });
    });

    describe('No handler imports (perf contract)', () => {
        it('should import only dashboard-schemas (no handler modules)', async () => {
            const source = await import('fs').then(fs =>
                fs.readFileSync(
                    // Accept a lowercase drive letter: vitest may resolve
                    // import.meta.url with `d:` on Windows, and `[A-Z]` then
                    // skips the strip -> ENOENT `d:\d:\…` (false red).
                    new URL('../tool-definitions.ts', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
                    'utf-8'
                )
            );
            const importLines = source.split('\n').filter(l => l.trim().startsWith('import'));
            expect(importLines).toHaveLength(1);
            expect(importLines[0]).toContain('dashboard-schemas');
        });
    });

    describe('additionalProperties: false where declared', () => {
        const strictTools = [
            // [REMOVED CONS-8 #603] roosyncInitDefinition — dead tool
            // [REMOVED #1935 Cluster E] roosyncGetStatusDefinition — fused into roosync_inventory
            roosyncCompareConfigDefinition,
            // [REMOVED CONS-8 #603] roosyncListDiffsDefinition — dead tool
            roosyncBaselineDefinition, roosyncConfigDefinition,
            roosyncInventoryDefinition,
            // #1609: roosyncHeartbeatDefinition removed
            // #1863: roosyncMachinesDefinition removed
            roosyncMcpManagementDefinition, roosyncStorageManagementDefinition,
            roosyncDiagnoseDefinition,
            // #4005 item 3 — search-side strictness, drift-guarded here (a typo'd param
            // like `workspaces` on codebase_search is wire-rejected instead of silently dropped)
            roosyncIndexingDefinition, codebaseSearchDefinition
            // [REMOVED #291] roosyncRefreshDashboardDefinition, roosyncUpdateDashboardDefinition
        ];

        it.each(strictTools.map(d => [d.name, d]))(
            '%s should have additionalProperties: false',
            (_name, def) => {
                expect(def.inputSchema.additionalProperties).toBe(false);
            }
        );
    });

    // #3254 drift-guard — 3rd occurrence of the class (#1038 wait_for_archives, #3254 filename):
    // the served schema is the STATIC tool-definitions.ts (registry.ts ListTools handler), not the
    // zod schema in messages.ts. With additionalProperties: false, any zod key missing from the
    // static is a silent wire rejection — the handler supports it, no conforming caller can reach it.
    describe('#3254 drift-guard — roosync_messages wire schema parity with Zod', () => {
        it('static inputSchema must expose exactly the keys of MessagesArgsSchema', () => {
            const zodKeys = Object.keys(MessagesArgsSchema.shape).sort();
            const staticKeys = Object.keys(
                roosyncMessagesDefinition.inputSchema.properties as Record<string, unknown>
            ).sort();
            expect(staticKeys).toEqual(zodKeys);
        });

        it('attachments_get alternative (message_id + filename, no uuid) must be reachable on the wire (#3256/#3254)', () => {
            const props = roosyncMessagesDefinition.inputSchema.properties as Record<string, unknown>;
            expect(props).toHaveProperty('filename');
            expect(props).toHaveProperty('message_id');
            expect(props).toHaveProperty('uuid');
        });

        // #3351 résiduel (06/09) : before_date/tag portaient l'avertissement bulk-only
        // mais priority — le seul des trois que les modèles envoient spontanément sur
        // inbox — n'avait AUCUNE description. Un champ saillant sans contre-indication
        // est une invitation ; la garde serveur rejette alors l'appel (fail-loud #1067),
        // laissant l'inbox illisible pour l'appelant. L'annotation doit survivre ici.
        it('priority must carry the #3351 inbox-rejection warning and an empty sentinel on the wire', () => {
            const props = roosyncMessagesDefinition.inputSchema.properties as Record<string, { description?: string; enum?: string[] }>;
            expect(props.priority?.description).toMatch(/inbox/i);
            expect(props.priority?.description).toMatch(/requires every field/i);
            // #5341: a published description carries no issue number any more — what
            // must survive on the wire is the warning itself (inbox filter, omit-or-empty).
            expect(props.priority?.description).toMatch(/omit it/i);
            // Some generated clients expose every flat-schema property as a
            // required call argument even though JSON Schema only requires
            // `action`. The handler already strips '' before Zod (#1075), but
            // without this wire value those clients can only inject a REAL
            // priority — which inbox correctly rejects as bulk-only.
            expect(props.priority?.enum).toContain('');
        });

        // #3996 suite 02/10 : le pattern ISO-8601-Z ajouté par #3996 interdisait
        // '' sur le fil — ces mêmes clients ne pouvaient plus appeler inbox du tout.
        it('before_date wire pattern must admit the empty sentinel and still reject offset-less datetimes', () => {
            const props = roosyncMessagesDefinition.inputSchema.properties as Record<string, { pattern?: string; description?: string }>;
            const re = new RegExp(props.before_date!.pattern!);
            expect(re.test('')).toBe(true);
            expect(re.test('2026-10-01T00:00:00Z')).toBe(true);
            expect(re.test('2026-10-01T00:00:00')).toBe(false);
            expect(props.before_date?.description).toMatch(/requires every field/i);
        });
    });

    // #3255 drift-guard — same class as #3254: the served schema is the STATIC
    // tool-definitions.ts, and the registry dispatch passes raw args (no key
    // normalization). The handler reads `args.waitForArchives` (camelCase) — the
    // wire key must exist on the served schema under that exact spelling, or the
    // opt-in is unreachable by every conforming caller (found by po-2023 review
    // of #1038: the PR only edited the unserved conversation-browser.ts schema).
    describe('#3255 drift-guard — conversation_browser waitForArchives reachable on the wire', () => {
        it('served schema must expose waitForArchives (camelCase, like includeArchives)', () => {
            const props = conversationBrowserDefinition.inputSchema.properties as Record<string, unknown>;
            expect(props).toHaveProperty('waitForArchives');
            expect(props).toHaveProperty('includeArchives');
            // Pin the convention: a snake_case twin would look "documented" while
            // remaining dead (handler reads camelCase only).
            expect(props).not.toHaveProperty('wait_for_archives');
        });
    });

    // jsboige-mcp-servers#2235 — same class as #5208: the pitfall lives in the notes the
    // served description points to (the published schema is under a size ratchet, so the
    // parameter descriptions cannot carry it). A `view` paged with startIndex/endIndex
    // used to render the whole thread; the handler test pins the refusal, this pins the
    // note that tells the caller which parameters page a `view`.
    describe('#2235 drift-guard — conversation_browser notes name the summarize-only range', () => {
        it('served notes say startIndex/endIndex are summarize-only and name the view bounds', () => {
            expect(conversationBrowserDefinition.description).toContain('docs/TOOL-CONTRACT-NOTES.md#conversation-browser');
            const notes = readFileSync(new URL('../../../docs/TOOL-CONTRACT-NOTES.md', import.meta.url), 'utf-8');
            expect(notes).toMatch(/`startIndex`\/`endIndex` are `summarize`-only/);
            expect(notes).toMatch(/`view` refuses them[^]*?`messageStart`[^]*?`messageEnd`/);
        });
    });

    // #5208 — same class as #1038/#3254/#4352, on the DESCRIPTION: the #4769
    // (relay mode) and #5201 (per-request fallback) corrections were written
    // into the tool object's description, which tools/list never serves. The
    // served definition said "zero requests = nominal silence" — on a relay
    // seat that zero is the normal regime.
    describe('#5208 drift-guard — claudish_traffic description served ≡ handler metadata', () => {
        // #5341 (lot 2): the published description carries no pitfall prose any more. What
        // must survive on the wire is the instruction — a zero [Request] is silence only
        // outside RELAY — plus the pointer to the notes, which now carry the relay clause
        // (switch tokens, per-request fallback).
        it('served definition carries the RELAY exception and points to the notes that carry the relay clause', () => {
            const served = claudishTrafficDefinition.description;
            expect(served).toMatch(/NOMINAL silence, not an outage, unless the verdict is RELAY/);
            expect(served).toContain('docs/TOOL-CONTRACT-NOTES.md#claudish-traffic');
            const notes = readFileSync(new URL('../../../docs/TOOL-CONTRACT-NOTES.md', import.meta.url), 'utf-8');
            expect(notes).toContain('<a id="claudish-traffic"></a>');
            expect(notes).toContain('relay resumed');
            expect(notes).toContain('→ AUTONOMOUS');
            // A zero [Request] on a relay seat is NOT silence.
            expect(notes).toMatch(/zero `\[Request\]` there is NOT silence/);
            // The per-request fallback is documented as NOT a mode switch (#5201).
            expect(notes).toMatch(/served LOCALLY[^]*?NOT a switch/);
        });

        it('handler metadata reuses the definition served by tools/list (one source)', () => {
            expect(claudishTraffic.name).toBe(claudishTrafficDefinition.name);
            expect(claudishTraffic.description).toBe(claudishTrafficDefinition.description);
            expect(claudishTraffic.inputSchema).toBe(claudishTrafficDefinition.inputSchema);
        });
    });

    // Wire-parity audit drift-guard (po-2023 c.190) — 4th/5th occurrences of the
    // #1038/#3254 class, found by a systematic sweep of handler reads vs the
    // static served schema. The tool-module schemas declare these keys and the
    // handlers read them, but the static definitions never exposed them — the
    // features were unreachable by every conforming caller.
    // Exposed since #1747 (RX46 24/09): roosync_indexing claude_code_sessions/
    // max_sessions were deliberately NOT exposed while the #1621 sanctuary guard
    // rejected them; the guard is lifted, so the params must be on the wire too.
    describe('wire-parity audit — roosync_search / roosync_indexing handler reads reachable on the wire', () => {
        it('roosync_search must expose reset_circuit_breaker (#2634 forward, diagnose action)', () => {
            const props = roosyncSearchDefinition.inputSchema.properties as Record<string, unknown>;
            expect(props).toHaveProperty('reset_circuit_breaker');
        });

        it('roosync_indexing action enum must include cleanup_failed (case implemented, dead on the wire)', () => {
            const action = roosyncIndexingDefinition.inputSchema.properties?.action as { enum?: string[] };
            expect(action?.enum).toContain('cleanup_failed');
        });

        it('roosync_indexing must expose the cleanup_failed params (error_class, max_cleanup_tasks)', () => {
            const props = roosyncIndexingDefinition.inputSchema.properties as Record<string, unknown>;
            expect(props).toHaveProperty('error_class');
            expect(props).toHaveProperty('max_cleanup_tasks');
        });

        // #1747 (RX46 24/09): guard lifted — the claude_code_sessions archive lever
        // must now be reachable by conforming callers, not just by raw handler calls.
        it('roosync_indexing must expose the claude_code_sessions archive params (guard lifted #1747)', () => {
            const props = roosyncIndexingDefinition.inputSchema.properties as Record<string, unknown>;
            expect(props).toHaveProperty('claude_code_sessions');
            expect(props).toHaveProperty('max_sessions');
            const flag = props.claude_code_sessions as { type?: string; default?: boolean };
            expect(flag?.type).toBe('boolean');
            expect(flag?.default).toBe(false);
        });

        // 6th occurrence of the class: trend_report fleet:true shipped on the
        // tool-module schema only (roosync-indexing.tool.ts), dead on the wire —
        // the served definition is the only contract (#1190 review, #2336 D3/D5).
        it('roosync_indexing must expose the trend_report fleet param (case implemented, must be on the wire)', () => {
            const props = roosyncIndexingDefinition.inputSchema.properties as Record<string, unknown>;
            expect(props).toHaveProperty('fleet');
            const fleet = props.fleet as { type?: string };
            expect(fleet?.type).toBe('boolean');
        });

        // 7th occurrence (ai-01 CHANGES on ms#1564, 28/10): the g8 marker
        // `repair:"headless"` shipped on the tool-module schema only — the
        // served definition never exposed it, so the live AFTER arming through
        // MCP would have been stripped before the handler. Enum pinned to the
        // single admitted value: a free string would invite "force"-style misuse.
        it('roosync_indexing must expose the g8 repair param (marker reachable on the wire)', () => {
            const props = roosyncIndexingDefinition.inputSchema.properties as Record<string, { enum?: string[]; type?: string }>;
            expect(props).toHaveProperty('repair');
            expect(props.repair?.type).toBe('string');
            expect(props.repair?.enum).toEqual(['headless']);
        });

        // 8th occurrence (ai-01 #4352 a3, 31/10): `index_code_supplement` was merged
        // into the HANDLER by ms#1514 (switch case, runtime allowlist, tool-module
        // schema) but never into the SERVED definition — registry.ts serves
        // allToolDefinitions, so no conforming client could ever select the action:
        // the sup- collection was unbuildable by design-shape, not by permission.
        // This equality guard is the one the handler-side test cannot provide: it
        // pins served ≡ handler, so the next action added on one side only fails CI
        // instead of silently reaching nobody.
        it('roosync_indexing action enum served ≡ handler (drift guard, #4352 a3)', () => {
            const served = (roosyncIndexingDefinition.inputSchema.properties?.action as { enum?: string[] })?.enum ?? [];
            const handler = (roosyncIndexingTool.inputSchema.properties?.action as { enum?: string[] })?.enum ?? [];
            expect([...served].sort()).toEqual([...handler].sort());
            expect(served).toContain('index_code_supplement');
        });

        // 9th occurrence of the class (ai-01 COMMENT on ms#1660, 05/11):
        // `qdrant_upsert_failed` shipped in the IndexingErrorClass union and in
        // the handler's error_class type, but never in the SERVED enum — so
        // cleanup_failed could not filter the new class (family #1038/#3254).
        // The guard pins served enum ≡ union: UNION_MEMBERS fails to COMPILE if
        // a union member goes unlisted, and the equality below goes red if the
        // served enum drifts from that mirror in either direction.
        it('roosync_indexing error_class enum served ≡ IndexingErrorClass union (drift guard, #4352)', () => {
            const served = (roosyncIndexingDefinition.inputSchema.properties?.error_class as { enum?: string[] })?.enum ?? [];
            expect(served[0]).toBe('all');
            const servedClasses = served.filter(v => v !== 'all');
            const unionValues = Object.keys(UNION_MEMBERS) as IndexingErrorClass[];
            expect([...servedClasses].sort()).toEqual([...unionValues].sort());
            expect(servedClasses).toContain('qdrant_upsert_failed');
            expect(servedClasses).toContain('embedding_incomplete');
            expect(servedClasses).toHaveLength(18); // 17 + zero_points_written (#4352 grain code, 11/11)
        });

        it('roosync_indexing must expose the index_code_supplement params on the wire (#4352 a3)', () => {
            const props = roosyncIndexingDefinition.inputSchema.properties as Record<string, { type?: string; default?: unknown }>;
            expect(props).toHaveProperty('workspace');
            expect(props.workspace?.type).toBe('string');
            expect(props.takeover).toMatchObject({ type: 'boolean', default: false });
            expect(props.max_files).toMatchObject({ type: 'number', default: 0 });
            expect(props.batch_size).toMatchObject({ type: 'number', default: 32 });
        });

        // #4736 P3: index_code_ws — the ws-* writer is unusable from a conforming
        // client without its REQUIRED id-parity param on the wire (the handler
        // refuses the call without it, so a missing property here = a tool that
        // can only ever answer "refused").
        it('roosync_indexing must expose the index_code_ws hash_path_prefix param on the wire (#4736 P3)', () => {
            const props = roosyncIndexingDefinition.inputSchema.properties as Record<string, { type?: string; description?: string }>;
            expect(props).toHaveProperty('hash_path_prefix');
            expect(props.hash_path_prefix?.type).toBe('string');
            expect(props.hash_path_prefix?.description).toMatch(/REQUIRED/i);
            // The tool-module schema (what an in-process client sees) must say it too.
            const handlerProps = (roosyncIndexingTool.inputSchema.properties as Record<string, { type?: string }>);
            expect(handlerProps).toHaveProperty('hash_path_prefix');
            expect(handlerProps.hash_path_prefix?.type).toBe('string');
        });

        // The inverted default is a behaviour, not a default value in the schema
        // (dry_run:false stays the literal default so the other actions keep their
        // meaning). A conforming caller can only learn it from the description —
        // so the description is the contract and must keep saying it.
        it('roosync_indexing dry_run description must state the inverted default for index_code_supplement', () => {
            const props = roosyncIndexingDefinition.inputSchema.properties as Record<string, { description?: string }>;
            expect(props.dry_run?.description).toMatch(/INVERTED default for index_code_supplement/i);
            expect(props.dry_run?.description).toMatch(/dry_run=TRUE/);
        });
    });
});

// #5341 lot 3 — the published descriptions of export_data and roosync_diagnose carry no
// issue number and point to the notes; what they no longer carry must live in the notes.
// Review of #2200 (NanoClaw 17/12, web1 18/12): the wire is pinned by its facts, not by
// its shape, and the notes are read section by section, one fact per assertion.
describe('#5341 lot 3 — export_data and roosync_diagnose compacted descriptions', () => {
    // CRLF in a Windows checkout, LF in CI: one line holds one fact in both.
    const notes = readFileSync(new URL('../../../docs/TOOL-CONTRACT-NOTES.md', import.meta.url), 'utf-8').replace(/\r\n/g, '\n');
    const exportAnchor = notes.indexOf('<a id="export-data"></a>');
    const diagnoseAnchor = notes.indexOf('<a id="roosync-diagnose"></a>');
    // Since lot 4 other sections follow: the section ends at the next anchor, not at the end of the file.
    const diagnoseEnd = notes.indexOf('<a id="', diagnoseAnchor + 1);

    /** The notes of one tool: from its anchor to the next anchor (to the end of the file for the last one). */
    const notesOf = (anchor: number, until: number): string => notes.slice(anchor, until);
    /** The same text on one line: a fact may wrap, its tokens must not depend on where. */
    const unwrapped = (text: string): string => text.replace(/\n\s*/g, ' ');
    const actionEnum = ((roosyncDiagnoseDefinition.inputSchema.properties as Record<string, { enum?: string[] }>).action?.enum ?? []);

    it('export_data description is compact, issue-free and points to its notes section', () => {
        const d = exportDataDefinition.description;
        expect(d.length).toBeLessThanOrEqual(400);
        expect(d).not.toMatch(/#\d{2,}/);
        expect(d).toContain('docs/TOOL-CONTRACT-NOTES.md#export-data');
        expect(d).toContain('jsonVariant:light');
    });

    it('roosync_diagnose description is compact, issue-free and points to its notes section', () => {
        const d = roosyncDiagnoseDefinition.description;
        expect(d.length).toBeLessThanOrEqual(400);
        expect(d).not.toMatch(/#\d{2,}/);
        expect(d).toContain('docs/TOOL-CONTRACT-NOTES.md#roosync-diagnose');
    });

    it('export_data filePath parameter description carries no issue reference', () => {
        const props = exportDataDefinition.inputSchema.properties as Record<string, { description?: string }>;
        expect(props.filePath?.description).not.toMatch(/#\d{2,}/);
    });

    it('export_data taskId parameter description does not claim a conversation debug format', () => {
        const props = exportDataDefinition.inputSchema.properties as Record<string, { description?: string }>;
        expect(props.taskId?.description).not.toMatch(/debug/);
    });

    // The wire — the facts a model reads without opening the notes.
    it('export_data description states which ID each target/format combination takes', () => {
        // Same facts as validateTargetFormat and validateRequiredParams (src/tools/export/export-data.ts).
        const d = exportDataDefinition.description;
        expect(d).toContain('Targets: task (xml, debug), conversation (xml/json/csv/markdown), project (xml).');
        expect(d).toContain('IDs: task xml/debug and conversation json/csv -> taskId;');
        expect(d).toContain('conversation xml/markdown -> conversationId;');
        expect(d).toContain('project -> projectPath.');
    });

    it('export_data parameter descriptions name the same required IDs as the description', () => {
        const props = exportDataDefinition.inputSchema.properties as Record<string, { description?: string }>;
        expect(props.taskId?.description).toBe('Required for task target, or conversation with json/csv');
        expect(props.conversationId?.description).toBe('Required for conversation with xml/markdown');
        expect(props.projectPath?.description).toBe('Required for project');
    });

    it('export_data description keeps the large-export pitfall on the wire', () => {
        expect(exportDataDefinition.description).toContain('Big exports may time out: prefer filePath and/or jsonVariant:light + truncationChars.');
    });

    it('roosync_diagnose description names exactly the actions its schema publishes', () => {
        const d = roosyncDiagnoseDefinition.description;
        const listed = d
            .slice(d.indexOf('Actions: ') + 'Actions: '.length, d.indexOf('. Notes & pitfalls:'))
            .replace(/\([^()]*\)/g, '')
            .split(',')
            .map((item) => item.trim());
        expect(listed).toEqual(actionEnum);
    });

    it('roosync_diagnose description keeps cluster health and the reload limit on the wire', () => {
        const d = roosyncDiagnoseDefinition.description;
        expect(d).toContain('PostgreSQL conversation tier - NOT cluster health: use roosync_inventory type="health"');
        // The pointer must name a type that roosync_inventory really serves.
        const inventoryTypes = (roosyncInventoryDefinition.inputSchema.properties as Record<string, { enum?: string[] }>).type?.enum;
        expect(inventoryTypes).toContain('health');
        expect(d).toContain('re-read .env credentials/endpoints into THIS live process; only lazily-read keys');
    });

    // The notes — read section by section, so a token of one tool cannot be served by another.
    it('the notes carry one section per tool, export_data first', () => {
        expect(exportAnchor).toBeGreaterThan(-1);
        expect(diagnoseAnchor).toBeGreaterThan(exportAnchor);
    });

    it('export_data notes keep the supported combinations', () => {
        const section = unwrapped(notesOf(exportAnchor, diagnoseAnchor));
        expect(section).toContain('`task` (xml, debug), `conversation` (xml, json, csv, markdown), `project` (xml); any other pair is refused as unsupported.');
        expect(section).toContain('(`debug` is accepted for `task` only — it is not a conversation format.)');
    });

    it('export_data notes keep the ID each combination requires, in the table and in the note', () => {
        const section = notesOf(exportAnchor, diagnoseAnchor);
        // The table: one line per combination.
        expect(section).toMatch(/^\| `task` \+ `xml` \/ `debug` \|.*takes `taskId` \|$/m);
        expect(section).toMatch(/^\| `conversation` \+ `xml` \/ `markdown` \|.*takes `conversationId` \|$/m);
        expect(section).toMatch(/^\| `conversation` \+ `json` \/ `csv` \|.*takes `taskId` \|$/m);
        expect(section).toMatch(/^\| `project` \+ `xml` \|.*takes `projectPath` \|$/m);
        // The note below says the same in prose.
        expect(section).toContain('conversation json/csv take `taskId`; conversation xml/markdown take `conversationId`;');
        expect(section).toContain('task xml/debug take `taskId`; project takes `projectPath`.');
    });

    it('export_data notes keep its three pitfalls', () => {
        const section = unwrapped(notesOf(exportAnchor, diagnoseAnchor));
        // #2307: no empty "successful" document
        expect(section).toContain('fails with `EMPTY_CONVERSATION_SEQUENCE` instead of an empty "successful" document');
        // #2307: where filePath lands, and what the path guard refuses
        expect(section).toContain('output file path — RELATIVE, resolved against the MCP server process CWD (the submodule tree), NOT the agent workspace.');
        expect(section).toContain('Absolute Windows paths are rejected by the path guard (drive letter ":"). If omitted, returns content inline.');
        // Large exports
        expect(section).toContain('large exports (full conversations/projects) can time out — prefer `filePath` output and/or `jsonVariant:light` + `truncationChars` for big targets.');
    });

    it('roosync_diagnose notes keep one line per published action', () => {
        const section = notesOf(diagnoseAnchor, diagnoseEnd === -1 ? notes.length : diagnoseEnd);
        expect(actionEnum).toHaveLength(10);
        for (const action of actionEnum) {
            expect(section, `no table line for action "${action}"`).toMatch(new RegExp(`^\\| \`${action}\` \\| .+ \\|$`, 'm'));
        }
    });

    it('roosync_diagnose notes keep what the description no longer carries', () => {
        const section = unwrapped(notesOf(diagnoseAnchor, diagnoseEnd === -1 ? notes.length : diagnoseEnd));
        // health: what it measures, and where cluster health lives
        expect(section).toContain('the measured source is named in the message');
        expect(section).toContain('PostgreSQL conversation tier state/count that `list` serves');
        expect(section).toContain('NOT cluster health, for cluster use `roosync_inventory` type="health".');
        // reset: the confirmation and the cache flag
        expect(section).toContain('(`confirm` required; `clearCache`)');
        // recovery: one auto-heal attempt before an escalation
        expect(section).toContain('get the auto-heal action to execute once before escalating');
        // reload: when to use it, and what it cannot reload
        expect(section).toContain('use after a fleet key rotation instead of restarting the session');
        expect(section).toContain('only lazily-read keys are reloadable, everything else still needs a restart.');
        // analyze: the roadmap path is detected unless the caller passes one
        expect(section).toContain('auto-detects the roadmap path via `getSharedStatePath()` — pass `roadmapPath` only if non-standard.');
    });
});

// #5341 lot 4 — the published descriptions of codebase_search,
// roosync_compare_config and roosync_inventory carry no issue number and end with
// a pointer to their notes section. Review of #2200 (NanoClaw 17/12, web1 18/12): the
// wire is pinned by its facts, one per assertion, and the notes are read section by
// section, one moved fact per assertion.
describe('#5341 lot 4 — codebase_search, roosync_compare_config, roosync_inventory compacted descriptions', () => {
    // CRLF in a Windows checkout, LF in CI: one line holds one fact in both.
    // Same drive-letter normalization as the perf-contract test above: vitest may
    // resolve import.meta.url with a lowercase drive letter on Windows.
    const notesPath = new URL('../../../docs/TOOL-CONTRACT-NOTES.md', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
    const notes = readFileSync(notesPath, 'utf-8').replace(/\r\n/g, '\n');

    /** The notes of one tool: from its anchor to the next anchor (to the end of the file for the last one). */
    const notesOf = (anchor: string): string => {
        const start = notes.indexOf(`<a id="${anchor}"></a>`);
        expect(start, `no anchor "${anchor}" in the notes`).toBeGreaterThan(-1);
        const next = notes.indexOf('<a id="', start + 1);
        return notes.slice(start, next === -1 ? undefined : next);
    };
    /** The same text on one line: a fact may wrap, its tokens must not depend on where. */
    const unwrapped = (text: string): string => text.replace(/\n\s*/g, ' ');
    /** The enum a property really publishes: a name the wire singles out must be publishable. */
    const servedEnum = (definition: { inputSchema: { properties?: Record<string, unknown> } }, property: string): string[] =>
        (definition.inputSchema.properties?.[property] as { enum?: string[] } | undefined)?.enum ?? [];

    it('codebase_search description is compact, issue-free and points to its notes section', () => {
        const d = codebaseSearchDefinition.description;
        expect(d.length).toBeLessThanOrEqual(400);
        expect(d).not.toMatch(/#\d{2,}/);
        expect(d.endsWith('Notes & pitfalls: docs/TOOL-CONTRACT-NOTES.md#codebase-search')).toBe(true);
    });

    it('roosync_compare_config description is compact, issue-free and points to its notes section', () => {
        const d = roosyncCompareConfigDefinition.description;
        expect(d.length).toBeLessThanOrEqual(400);
        expect(d).not.toMatch(/#\d{2,}/);
        expect(d.endsWith('Notes & pitfalls: docs/TOOL-CONTRACT-NOTES.md#roosync-compare-config')).toBe(true);
    });

    it('roosync_inventory description is compact, issue-free and points to its notes section', () => {
        const d = roosyncInventoryDefinition.description;
        expect(d.length).toBeLessThanOrEqual(400);
        expect(d).not.toMatch(/#\d{2,}/);
        expect(d.endsWith('Notes & pitfalls: docs/TOOL-CONTRACT-NOTES.md#roosync-inventory')).toBe(true);
    });

    // The wire — the facts a model reads without opening the notes.
    it('codebase_search description keeps its action rule on the wire: workspace, explicit, absolute', () => {
        expect(codebaseSearchDefinition.description).toContain('workspace is REQUIRED: pass it explicitly as an absolute path (auto-detection can fail).');
    });

    it('codebase_search description keeps the query language and the navigable-result rule on the wire', () => {
        const d = codebaseSearchDefinition.description;
        expect(d).toContain('Use English keywords matching the code vocabulary, not natural language.');
        expect(d).toContain('Results are navigable: a real file:line pointing at the source (source ranks above data/config copies and fixtures).');
    });

    it('roosync_compare_config description keeps the levels and the four severities on the wire', () => {
        expect(roosyncCompareConfigDefinition.description).toContain('Levels config, environment, hardware, software, system; severities CRITICAL/IMPORTANT/WARNING/INFO.');
    });

    it('roosync_compare_config description keeps what each granularity it names compares, on the wire', () => {
        const d = roosyncCompareConfigDefinition.description;
        expect(d).toContain('granularity claude-settings: ~/.claude/settings.json live vs published, no phantom diffs.');
        expect(d).toContain('granularity boot-resilience: Docker autostart, autologon, Windows Update reboot policy.');
    });

    it('roosync_compare_config description names granularities its schema really serves', () => {
        const served = servedEnum(roosyncCompareConfigDefinition, 'granularity');
        expect(served).toContain('claude-settings');
        expect(served).toContain('boot-resilience');
    });

    it('roosync_inventory description keeps what type="status" and type="health" return, on the wire', () => {
        const d = roosyncInventoryDefinition.description;
        expect(d).toContain('type="status": compact RooSync status; includeDetails:true adds full metrics incl. tool usage stats.');
        expect(d).toContain('type="health": unified CLUSTER health with a score, NOT the skeleton-cache health of roosync_diagnose action "health".');
    });

    it('roosync_inventory description names types its schema really serves', () => {
        const served = servedEnum(roosyncInventoryDefinition, 'type');
        expect(served).toContain('status');
        expect(served).toContain('health');
    });

    // The contract: the lot moves text, it adds, renames and reorders no property.
    it('codebase_search inputSchema properties are unchanged (names and order)', () => {
        const props = codebaseSearchDefinition.inputSchema.properties as Record<string, unknown>;
        expect(Object.keys(props)).toEqual(['query', 'workspace', 'directory_prefix', 'limit', 'min_score']);
    });

    it('roosync_compare_config inputSchema properties are unchanged (names and order)', () => {
        const props = roosyncCompareConfigDefinition.inputSchema.properties as Record<string, unknown>;
        expect(Object.keys(props)).toEqual(['source', 'target', 'force_refresh', 'granularity', 'filter', 'detail']);
    });

    it('roosync_inventory inputSchema properties are unchanged (names and order)', () => {
        const props = roosyncInventoryDefinition.inputSchema.properties as Record<string, unknown>;
        expect(Object.keys(props)).toEqual(['type', 'machineId', 'includeHeartbeats', 'status', 'includeDetails', 'detail', 'resetCache', 'summary', 'format', 'includeEnvCheck']);
    });

    // The notes — read section by section, so a token of one tool cannot be served by another.
    it('the notes carry one section per lot-4 tool, after roosync_diagnose, each under its tool name', () => {
        const positions = ['roosync-diagnose', 'codebase-search', 'roosync-compare-config', 'roosync-inventory'].map(
            (anchor) => notes.indexOf(`<a id="${anchor}"></a>`)
        );
        expect(positions[0]).toBeGreaterThan(-1);
        for (let i = 1; i < positions.length; i += 1) {
            expect(positions[i], `section ${i} must follow section ${i - 1}`).toBeGreaterThan(positions[i - 1]);
        }
        const lot = [
            [codebaseSearchDefinition, 'codebase-search'],
            [roosyncCompareConfigDefinition, 'roosync-compare-config'],
            [roosyncInventoryDefinition, 'roosync-inventory'],
        ] as const;
        for (const [definition, anchor] of lot) {
            expect(notes, `heading of the "${anchor}" section`).toContain(`<a id="${anchor}"></a>\n\n## ${definition.name}`);
        }
    });

    it('codebase_search notes keep the workspace rule and why the cwd fallback is disabled', () => {
        const section = unwrapped(notesOf('codebase-search'));
        expect(section).toContain('`workspace` is REQUIRED on the wire (#3999) and is an absolute path.');
        expect(section).toContain('auto-detection (#1861) resolves the MCP roots, then `WORKSPACE_PATH`, and hard-fails when neither is available.');
        expect(section).toContain('The old silent fallback to the process cwd — almost always the MCP server directory, not the agent\'s workspace — is disabled because it returned wrong results (#2307 Phase 4).');
    });

    it('codebase_search notes keep the ranking penalties, the score rule and the fixture exception', () => {
        const section = unwrapped(notesOf('codebase-search'));
        expect(section).toContain('a real `file:line` pointing at the source, not a data/config copy.');
        expect(section).toContain('data/config files (since #1180; the data/config-file malus is ×0.75, #2609 V2), fixtures under `tests/fixtures/` (since #3172; ×0.8) and test files (×0.85 since #5820 — was ×0.95; the pattern also covers the Python test names `test_*.py` and `*_test.py`).');
        expect(section).toContain("The first candidate lot is a fixed size, whatever the page asked (#5820): the vector query retrieves 500 candidates for every call (150 before #5564) — 300 when the call carries a `directory_prefix` that stays a post-filter on the lot (#5493): a prefix the workspace listing could not be read for (not a git checkout, see the `directory_prefix` bullet below) or one holding more than 10,000 files it can hold, still `limit × 10` up to the 500 cap when that is larger (the #5825 prefix on an ancestor's collection is that same post-filter).");
        expect(section).toContain('Before, the lot was `min(3 × limit, MAX_LIMIT)`: 9 to 45 candidates for a page of 3 to 15, so a target whose raw rank sat below the quoting tests, docs or copies never reached the re-ranking at all.');
        expect(section).toContain('`min_score` bounds the demoted similarity (cosine × malus), so a demoted hit can fall under the threshold.');
        expect(section).toContain('the cosine is raised by the share held — `1 - (1 - cosine) × (1 - 0.7 × share)` — before the malus.');
        expect(section).toContain('`score` reports that ranking score, not the cosine; `min_score` does not read it, so shared words order the page and let nothing in.');
        expect(section).toContain('A fixture hit carries no line fields: its stored lines point at the JSON container, not at the embedded code, so the tool omits them rather than render numbers that lead nowhere (#3172).');
    });

    it('codebase_search notes say when the lot is read further and what `candidate_lot` tells (#6091)', () => {
        const section = unwrapped(notesOf('codebase-search'));
        expect(section).toContain('The lot is enough when its last raw score is at or under the page\'s floor');
        expect(section).toContain('Above the floor, one further query reads 1,000 candidates (5 s at most, never retried) and the page is rebuilt from both lots.');
        expect(section).toContain('`complete: false` means that candidates were left unread which could belong on the page');
        expect(section).toContain('No `candidate_lot` field means the first lot was enough.');
    });

    it('codebase_search notes keep the archive segment rule and the scope of the merge counters (#5820 PR 2)', () => {
        const section = unwrapped(notesOf('codebase-search'));
        expect(section).toContain('Archived documents take the archive malus, ×0.7, wherever they sit — a path segment `archive` or `_archive` (since #5820 PR 2; was `docs/archive/` alone; segment-exact, so `archives/` and `archive-configuration/` are not in the class).');
        expect(section).toContain('the page is the one a walk of the whole lot returns, and `overlapping_chunks_merged` and `identical_chunks_merged` count the hits the walk examined — echoes past a full page are not looked at, so not counted.');
    });

    it('codebase_search notes carry the directory_prefix query-filter contract (#5824)', () => {
        const section = unwrapped(notesOf('codebase-search'));
        expect(section).toContain('`directory_prefix` goes INTO the Qdrant query (#5824): the workspace\'s own files under the prefix (the checkout\'s git-visible listing plus its first-hand submodule `mcps/internal`; each path spelled with both separators, because the payload stores the writer\'s native form) become a keyword `filePath` filter, so the vector query ranks that prefix\'s corpus and the lot is the normal one (500).');
        expect(section).toContain('The response then reports `applied: "query"`, `filter_files` (the files the filter carried) and `candidates_filtered_out: 0`.');
        expect(section).toContain('A prefix that holds NO file of the workspace answers at once, without an embedding or a vector query: `status: "success"`, `results: []`, `search_skipped: "directory_prefix_no_files"`, `applied: "none"`, `closest_directories` naming the closest existing folders (children of the deepest existing ancestor of the prefix, nearest name first) and a `directory_prefix_warning` repeating them.');
        expect(section).toContain('When the listing is unavailable or EMPTY (it proves nothing) or the prefix holds more than 10,000 files, the #5493 post-filtered pool stays the path (`applied: "filePath"`).');
    });

    it('codebase_search notes say what the no-file answer reads on the disk for the folder itself (#6075)', () => {
        const section = unwrapped(notesOf('codebase-search'));
        expect(section).toContain('That answer also says WHY nothing can be under the prefix (roo-extensions#6075): the folder is read on the disk under the served root, then git is asked about it.');
        expect(section).toContain('`directory_prefix_filter.folder` carries it once, `{on_disk, git_ignored?, not_indexed}`, and the warning says it in words');
        expect(section).toContain('`search_skipped` does not change.');
    });

    it('roosync_compare_config notes keep the per-level severity mapping of the baseline comparison', () => {
        const section = unwrapped(notesOf('roosync-compare-config'));
        expect(section).toContain('The severity is not one per level.');
        expect(section).toContain('`config` diff is CRITICAL (Roo config paths, active model profile), IMPORTANT (a different value), WARNING (a key the machine lacks) or INFO (an extra key);');
        expect(section).toContain('`software` is WARNING for PowerShell and INFO for Node/Python; `system` (os, architecture, hostname) is INFO;');
        expect(section).toContain('`hardware` is scored IMPORTANT, WARNING or INFO and then, like the other machine-specific fields, downgraded to INFO `[EXPECTED]` — a physical fact of each machine is not config drift (#2307, #752, #2963).');
    });

    it('roosync_compare_config notes keep what `environment` lists', () => {
        const section = unwrapped(notesOf('roosync-compare-config'));
        expect(section).toContain('`environment` is not a cross-machine diff: it lists the critical variables missing from the process that runs the tool — `QDRANT_URL` and `QDRANT_API_KEY` as CRITICAL, the `EMBEDDING_*` ones as WARNING (#495).');
    });

    it('roosync_compare_config notes keep the `detail` renderings and the harmonization candidates', () => {
        const section = unwrapped(notesOf('roosync-compare-config'));
        expect(section).toContain('the default `values` renders `source_value`/`target_value` on each diff — secrets masked as `<set:len=N:sha256=hash8>` digests, long values truncated in the middle to about 200 chars —');
        expect(section).toContain('a `harmonization_candidates` section that groups the value-bearing diffs as `present_absent` (one side has the value) or `divergent_value` (both have one and they differ), for direct arbitration; diffs without a value (env diagnostics, roster checks) are not candidates.');
        expect(section).toContain('`paths` is the historical lightweight render (paths + description only).');
        expect(section).toContain('the baseline comparison taken when `granularity` is omitted carries paths and descriptions only.');
    });

    it('roosync_compare_config notes keep the coverage guard of granularity claude-settings', () => {
        const section = unwrapped(notesOf('roosync-compare-config'));
        expect(section).toContain('the local side is read live, a remote side from its published snapshot.');
        expect(section).toContain('a snapshot older than the hard-stale threshold (30 days) yields ONE "non couvert" status diff (CRITICAL when invalid, WARNING otherwise) instead of phantom diffs.');
        expect(section).toContain('`missing` and `empty` are measured states, not coverage failures: they add an INFO diff and the key-by-key diffs are real; a snapshot older than 7 days adds an INFO staleness diff.');
        expect(section).toContain('a path exempted by one campaign but required by another is exposed as a WARNING `exemption-conflict` diff, never silently dropped.');
    });

    it('roosync_compare_config notes keep what granularity boot-resilience compares and flags', () => {
        const section = unwrapped(notesOf('roosync-compare-config'));
        expect(section).toContain('the Docker service `startType` (IMPORTANT — without it the machine will not relaunch Docker at reboot), Docker Desktop start-at-sign-in, autologon and the Windows Update `NoAutoRebootWithLoggedOnUsers` policy (WARNING each),');
        expect(section).toContain('Runtime fields (service status, task `lastTaskResult`) are INFO noise; a block older than 48 h is flagged WARNING;');
        expect(section).toContain('a machine whose inventory carries no `bootResilience` block yields a single WARNING `coverage` diff, not a diff list.');
    });

    it('roosync_inventory notes keep one line per published type', () => {
        const section = notesOf('roosync-inventory');
        const types = servedEnum(roosyncInventoryDefinition, 'type');
        expect(types).toHaveLength(6);
        for (const type of types) {
            expect(section, `no table line for type "${type}"`).toMatch(new RegExp(`^\\| \`${type}\` \\| .+ \\|$`, 'm'));
        }
    });

    it('roosync_inventory notes keep what type="health" and type="status" return, and who reads includeDetails', () => {
        const section = unwrapped(notesOf('roosync-inventory'));
        expect(section).toContain('unified CLUSTER health — inventory, config drift, critical env vars and capability checks (drift/score/capabilities), scored out of 100 — distinct from the skeleton-cache health of `roosync_diagnose` action `health`.');
        expect(section).toContain('`includeDetails:true` adds the full metrics, including the tool usage stats (`toolUsage`).');
        expect(section).toContain('On `type="machines"` the same flag adds each machine\'s `lastSeen`; the other types do not read it.');
    });

    it('roosync_inventory notes keep the local-only heartbeat limit and the meaning of unknown', () => {
        const section = unwrapped(notesOf('roosync-inventory'));
        expect(section).toContain('`heartbeat` and `all` return in-memory heartbeat data that reflects only the local MCP process: other machines appear UNKNOWN whatever their real activity (#2318) — use `type="status"` for cross-machine presence.');
        expect(section).toContain('`unknown` means absence of signal, not a confirmed outage; the `idle*` fields are vestigial and always empty.');
    });

    // Carried over from the review of #2200 (web1, 18/12): the clause the `reload` notes lacked.
    it('roosync_diagnose notes keep the host-owned keys rule of reload', () => {
        const section = unwrapped(notesOf('roosync-diagnose'));
        expect(section).toContain('with no readable `.env` — the nominal state under `mcp-wrapper.cjs`, where the host serves the keys — nothing is reloaded,');
        expect(section).toContain('`hostOnlyCount` says how many reloadable keys the process holds from the host: their rotation is invisible to `reload` and needs a process re-spawn.');
        expect(section).toContain('a key the host set at startup outranks `.env` on reload too: it is left untouched and named in `hostOwnedKeys`.');
    });

    // #5875 (pt 3) — the relocated-anchor contract: what `relocated` promises and when it
    // is absent. It lives in the notes the served description points to (the wire
    // description is capped at 400 chars by #5341 lot 4); the behavior itself is pinned
    // by search-codebase.tool.test.ts (relocated hit → flag + stored_match_lines;
    // within-tolerance refinement and ambiguous relocation → no flag).
    it('codebase_search notes carry the relocated-anchor contract and its absence cases (#5875 pt 3)', () => {
        const section = unwrapped(notesOf('codebase-search'));
        expect(section).toContain('the hit is re-anchored there and carries `relocated: true` plus `stored_match_lines` (the stale indexed position).');
        expect(section).toContain('`relocated` speaks about RETURNED hits only, and it is absent when:');
        expect(section).toContain('the anchor verified in place or was refined inside the ±5 tolerance (`match_lines` then carries the refined current line, no stored position is reported);');
        expect(section).toContain('the hit was not block-expanded — fixture, archive, data/config or locale file, non-source extension, non-numeric stored anchor, expansion switched off (`CODEBASE_BLOCK_EXPANSION=0`), or the file unreadable/absent/too large — and keeps its stored `start_line`/`end_line` as indexed (a fixture hit carries no line fields at all, #3172);');
        expect(section).toContain('the stored anchor failed verification and could NOT be relocated (content ambiguous, gone, or not self-corroborating) — the raw chunk is returned with its stored lines, unflagged;');
        expect(section).toContain('the candidate was relocated during the pre-pass but was merged into a higher-ranked window, or fell below the page or `min_score` — nothing is reported about it.');
        expect(section).toContain('The response\'s `stale_anchors_relocated` counts the RETURNED hits that carry `relocated: true` (a subset of `block_expansion_applied`), present only when above 0.');
    });
});

// #5341 lot 5 — the PARAMETER descriptions of the four largest published tools
// (roosync_indexing, roosync_dashboard, conversation_browser, roosync_messages) were
// compacted to the same wire contract: bare action scope as a prefix (`archive: …`),
// defaults the schema already carries dropped from the prose, the moved facts in the
// notes section named by the tool description. What the wire must keep — facts no
// other field carries — is pinned here, one assertion per fact.
describe('#5341 lot 5 — parameter descriptions of the four largest tools compacted', () => {
    // CRLF in a Windows checkout, LF in CI: one line holds one fact in both.
    const notesPath = new URL('../../../docs/TOOL-CONTRACT-NOTES.md', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
    const notes = readFileSync(notesPath, 'utf-8').replace(/\r\n/g, '\n');

    type Props = Record<string, { description?: string }>;
    const propsOf = (definition: { inputSchema: { properties?: unknown } }): Props =>
        (definition.inputSchema.properties ?? {}) as Props;

    /** The notes of one tool: from its anchor to the next anchor (to the end of the file for the last one). */
    const notesOf = (anchor: string): string => {
        const start = notes.indexOf(`<a id="${anchor}"></a>`);
        expect(start, `no anchor "${anchor}" in the notes`).toBeGreaterThan(-1);
        const next = notes.indexOf('<a id="', start + 1);
        return notes.slice(start, next === -1 ? undefined : next);
    };
    /** The same text on one line: a fact may wrap, its tokens must not depend on where. */
    const unwrapped = (text: string): string => text.replace(/\n\s*/g, ' ');

    // The contract: the lot moves text, it adds, renames and reorders no property.
    it('the four inputSchema property lists are unchanged (names and order)', () => {
        expect(Object.keys(propsOf(roosyncIndexingDefinition))).toEqual([
            'action', 'task_id', 'repair', 'confirm', 'force', 'workspace_filter', 'workspace', 'hash_path_prefix',
            'bootstrap', 'takeover', 'max_files', 'batch_size', 'max_tasks', 'dry_run', 'machine_id',
            'claude_code_sessions', 'max_sessions', 'source', 'max_age_days', 'workspace_name_filter', 'deep',
            'sample_size', 'top_n_workspaces', 'garbage_category', 'min_messages', 'max_results', 'remove_skeletons',
            'remove_vectors', 'confirm_orphan_cleanup', 'max_repair_tasks', 'max_scan_points', 'max_repair_points',
            'error_class', 'max_cleanup_tasks', 'confirm_auth_failed_reset', 'start_date', 'end_date', 'fleet',
            'error_texts', 'tool_name',
        ]);
        expect(Object.keys(propsOf(roosyncDashboardDefinition))).toEqual([
            'action', 'type', 'machineId', 'workspace', 'section', 'intercomLimit',
            'maxChars', 'messageEnd', // roo-extensions#5342, a bounded and paged read
            'mentionsOnly',
            'lanesFrom', // roo-extensions#5342, a bounded and paged user_questions read
            'format',
            'content', 'author', 'createIfNotExists', 'messageId', 'tags', 'since', 'aggregate', 'teamStage',
            'teamStageData', 'mentions', 'crossPost', 'archiveFile', 'sourceKey', 'deleteSource', 'baseline',
            'outputDir', 'mode',
        ]);
        expect(Object.keys(propsOf(conversationBrowserDefinition))).toEqual([
            'action', 'limit', 'page', 'per_page', 'sortBy', 'sortOrder', 'pendingSubtaskOnly', 'contentPattern',
            'workspacePathMatch', 'startDate', 'endDate', 'machineId', 'includeArchives', 'waitForArchives',
            'conversation_id', 'max_depth', 'include_siblings', 'output_format', 'current_task_id',
            'truncate_instruction', 'show_metadata', 'workspace', 'task_id', 'view_mode', 'detail_level', 'truncate',
            'max_output_length', 'smart_truncation', 'smart_truncation_config', 'messageStart', 'messageEnd',
            'messageTimestamp', 'window',
            'output_file', 'summarize_type', 'taskId', 'source', 'filePath', 'summarize_output_format', 'detailLevel',
            'truncationChars', 'compactStats', 'includeCss', 'generateToc', 'startIndex', 'endIndex', 'childTaskIds',
            'clusterMode', 'includeClusterStats', 'crossTaskAnalysis', 'maxClusterDepth', 'clusterSortBy',
            'includeClusterTimeline', 'clusterTruncationChars', 'showTaskRelationships', 'force_rebuild', 'task_ids',
            'sources', 'reindex',
        ]);
        expect(Object.keys(propsOf(roosyncMessagesDefinition))).toEqual([
            'action', 'to', 'subject', 'body', 'priority', 'tags', 'thread_id', 'reply_to', 'message_id', 'messageId',
            'new_content', 'reason', 'auto_destruct', 'destruct_after_read_by', 'destruct_after', 'attachments',
            'status', 'limit', 'page', 'per_page', 'maxChars', 'mark_as_read', 'deep', 'workspace', 'to_machine', 'from',
            'before_date', 'subject_contains', 'tag', 'uuid', 'filename', 'targetPath', 'as', 'format',
        ]);
    });

    it('no parameter description of the four tools carries an issue number', () => {
        const tools = {
            roosync_indexing: roosyncIndexingDefinition,
            roosync_dashboard: roosyncDashboardDefinition,
            conversation_browser: conversationBrowserDefinition,
            roosync_messages: roosyncMessagesDefinition,
        };
        for (const [name, def] of Object.entries(tools)) {
            for (const [prop, schema] of Object.entries(propsOf(def))) {
                expect(String(schema.description ?? ''), `${name}.${prop}`).not.toMatch(/#\d{2,}/);
            }
        }
    });

    // The wire — defaults that only the description states (Zod .optional() carries no
    // `default` on the wire; the compact prose must still name them).
    it('roosync_dashboard parameter descriptions keep the defaults the schema does not carry', () => {
        const p = propsOf(roosyncDashboardDefinition);
        expect(p.section?.description).toContain('default status');
        expect(p.format?.description).toContain('default markdown');
        expect(p.createIfNotExists?.description).toContain('default: true');
        expect(p.deleteSource?.description).toContain('default true');
        expect(p.baseline?.description).toContain('default: myia-ai-01');
        expect(p.intercomLimit?.description).toContain('default: all');
        expect(p.maxChars?.description).toContain('markdown default 8000, json none');
        expect(p.maxChars?.description).toContain('0 = no limit');
        expect(p.messageEnd?.description).toContain('1 = oldest');
        expect(p.outputDir?.description).toContain('<repo>/outputs');
        expect(p.mode?.description).toContain('default replace');
        expect(p.aggregate?.description).toContain('no bodies');
    });

    it('roosync_dashboard still states which actions require type and which may omit it', () => {
        expect(propsOf(roosyncDashboardDefinition).type?.description).toBe(
            'REQUIRED except for list, read_overview, refresh, census, user_questions.'
        );
    });

    it('roosync_indexing parameter descriptions keep the defaults the schema does not carry', () => {
        const p = propsOf(roosyncIndexingDefinition);
        expect(p.garbage_category?.description).toContain('default all');
        expect(p.error_class?.description).toContain('default all');
        expect(p.source?.description).toContain("default 'roo'");
        expect(p.start_date?.description).toContain('default 4 weeks ago');
        expect(p.end_date?.description).toContain('default now');
    });

    it('roosync_indexing keeps the wire-stated REQUIRED / INVERTED facts and the index_code_* action scope', () => {
        const p = propsOf(roosyncIndexingDefinition);
        expect(p.dry_run?.description).toContain('INVERTED default for index_code_supplement');
        expect(p.dry_run?.description).toContain('dry_run=TRUE');
        expect(p.hash_path_prefix?.description).toContain('REQUIRED');
        for (const prop of ['takeover', 'max_files', 'batch_size']) {
            expect(p[prop]?.description, prop).toMatch(/^index_code_\*:/);
        }
        expect(p.workspace?.description).toContain('probe_code_index');
    });

    it('conversation_browser parameter descriptions keep the defaults the schema does not carry', () => {
        const p = propsOf(conversationBrowserDefinition);
        expect(p.page?.description).toContain('default 1');
        expect(p.per_page?.description).toContain('default 10');
        expect(p.waitForArchives?.description).toContain('default false');
        expect(p.includeCss?.description).toContain('default false');
        // #5844 — the default of `source` moved from roo to all: the wire says so.
        expect(p.source?.description).toContain('Default: all');
    });

    it('roosync_messages parameter descriptions keep the inbox/bulk filters and the gateway identity env name', () => {
        const p = propsOf(roosyncMessagesDefinition);
        expect(p.from?.description).toContain('inbox/bulk');
        expect(p.subject_contains?.description).toContain('inbox/bulk');
        expect(p.tag?.description).toContain('bulk only');
        expect(p.as?.description).toContain('ROOSYNC_TRUSTED_CALLER_IDS');
        expect(p.format?.description).toContain('default markdown');
        // #5342 — the inbox bound: same parameter as the dashboard family, bounded rows + truncation.
        expect(p.maxChars?.description).toContain('markdown default 8000');
        expect(p.maxChars?.description).toContain('json none');
        expect(p.maxChars?.description).toContain('0 = no limit');
        expect(p.maxChars?.description).toContain('truncation block');
    });

    // The notes — read section by section, so a token of one tool cannot be served by another.
    it('the notes keep what the compacted parameter descriptions used to state', () => {
        const dashboard = unwrapped(notesOf('roosync-dashboard'));
        expect(dashboard).toContain('the canonical action tags — INFO, TASK, DONE, WARN, ERROR, ASK, REPLY, ACK, PROPOSAL, BLOCKED, CLAIMED, IDLE —');
        const cb = unwrapped(notesOf('conversation-browser'));
        expect(cb).toContain('`includeArchives`: includes the cross-machine GDrive archives (Tier 3)');
        const indexing = unwrapped(notesOf('roosync-indexing'));
        expect(indexing).toContain('`diagnose` with `deep=true`: `sample_size` caps at 5000 (default 1000) and `top_n_workspaces` at 100 (default 20).');
    });
});

// #5341 lot 6 — the last issue references carried by published *parameter*
// descriptions are gone; the surrounding sentences are unchanged, the issue numbers
// moved to docs/TOOL-CONTRACT-NOTES.md. Scope: roosync_search (workspace #3999,
// reset_circuit_breaker #2634), read_vscode_logs (lines, maxSessions #4002),
// roosync_baseline (createChangelog #4001, source #2983/#4001), roosync_inventory
// (type #2224), roosync_mcp_management (targetExtension #2766 S2, #3006),
// roosync_storage_management (dry_run #3984). The sweep below reads allToolDefinitions
// only: legacy objects that tools/list no longer serves (e.g. roosyncReadDefinition,
// which still cites #3292 on its `deep` parameter) are outside the wire criterion.
describe('#5341 lot 6 — no issue reference left in any served description (tool or parameter)', () => {
    const notesPath = new URL('../../../docs/TOOL-CONTRACT-NOTES.md', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
    const notes = readFileSync(notesPath, 'utf-8').replace(/\r\n/g, '\n');
    const notesOf = (anchor: string): string => {
        const start = notes.indexOf(`<a id="${anchor}"></a>`);
        expect(start, `no anchor "${anchor}" in the notes`).toBeGreaterThan(-1);
        const next = notes.indexOf('<a id="', start + 1);
        return notes.slice(start, next === -1 ? undefined : next);
    };
    const unwrapped = (text: string): string => text.replace(/\n\s*/g, ' ');

    /** Every description a client reads, wherever the schema nests it. */
    const collectDescriptions = (node: unknown, path: string, out: string[]): void => {
        if (!node || typeof node !== 'object') return;
        const record = node as Record<string, unknown>;
        if (typeof record.description === 'string') out.push(`${path}: ${record.description}`);
        for (const [key, value] of Object.entries(record)) {
            if (key === 'description') continue;
            if (value && typeof value === 'object') collectDescriptions(value, `${path}.${key}`, out);
        }
    };

    it('no served tool or parameter description carries an issue number (18 tools, whole inputSchema)', () => {
        const hits: string[] = [];
        for (const definition of allToolDefinitions) {
            if (/#\d{2,}/.test(definition.description)) hits.push(`${definition.name} (tool description)`);
            const descriptions: string[] = [];
            collectDescriptions(definition.inputSchema, `${definition.name}.inputSchema`, descriptions);
            hits.push(...descriptions.filter((entry) => /#\d{2,}/.test(entry)));
        }
        expect(hits, 'an issue reference on the wire belongs in docs/TOOL-CONTRACT-NOTES.md (#5341 closure criterion)').toEqual([]);
    });

    it('a description citing an issue number is caught by that sweep (mutation proof)', () => {
        const descriptions: string[] = [];
        collectDescriptions({ properties: { p: { type: 'string', description: 'bounded (#4002)' } } }, 'probe', descriptions);
        expect(descriptions.filter((entry) => /#\d{2,}/.test(entry))).toHaveLength(1);
    });

    it('legacy tool objects that still cite an issue are not what tools/list serves', () => {
        // The closure criterion is about the wire, not about every string in the source:
        // roosyncReadDefinition still cites #3292 on `deep`; tools/list does not serve it.
        const served = new Set(allToolDefinitions.map((definition) => definition.name));
        expect(allToolDefinitions).not.toContain(roosyncReadDefinition);
        expect(served.has(roosyncReadDefinition.name)).toBe(false);
    });

    it('a nested description (items, oneOf) is walked too', () => {
        const descriptions: string[] = [];
        collectDescriptions({ properties: { list: { type: 'array', items: { description: 'see #1234' } } } }, 'probe', descriptions);
        expect(descriptions).toHaveLength(1);
    });

    it('the six rewritten parameter descriptions keep their facts on the wire, without the issue number', () => {
        const served = (definition: { inputSchema: { properties?: Record<string, unknown> } }, property: string): string =>
            (definition.inputSchema.properties?.[property] as { description?: string } | undefined)?.description ?? '';
        expect(served(roosyncSearchDefinition, 'workspace')).toBe('Workspace name filter. NO default is applied — omitting it searches across ALL workspaces; use "*" or "all" for explicit cross-workspace search.');
        expect(served(roosyncSearchDefinition, 'reset_circuit_breaker')).toBe('Reset embeddings circuit breaker if armed (diagnose action only)');
        expect(served(readVscodeLogsDefinition, 'lines')).toBe('Bounded — slice(-NaN) and unbounded loops are rejected.');
        expect(served(readVscodeLogsDefinition, 'maxSessions')).toBe('Use 3-5 for MCP startup errors. Bounded.');
        expect(served(roosyncBaselineDefinition, 'createChangelog')).toBe('Update CHANGELOG-baseline.md; entry dated YYYY-MM-DD in machine LOCAL time');
        expect(served(roosyncInventoryDefinition, 'type')).toBe('Inventory type to query. "health" = unified cluster health view with score');
    });

    it('roosync_baseline.source and roosync_mcp_management.targetExtension keep their facts on the wire', () => {
        const baselineSource = roosyncBaselineDefinition.inputSchema.properties?.source as { description?: string } | undefined;
        expect(baselineSource?.description).toBe('Restore source: backup file path (sync-config.ref.backup.* under .rollback/). Git tag sources (baseline-v*) are rejected — restore-from-tag unsupported');
        const targetExtension = roosyncMcpManagementDefinition.inputSchema.properties?.targetExtension as { description?: string } | undefined;
        expect(targetExtension?.description).toBe('Target extension for path resolution (read AND write). "roo" = RooVeterinaryInc.roo-cline, "zoo" = ZooCodeOrganization.zoo-code. When omitted, auto-detects via filesystem probe');
        const dryRun = roosyncStorageManagementDefinition.inputSchema.properties?.dry_run as { description?: string } | undefined;
        expect(dryRun?.description).toBe('For maintenance (repair_bom, cache_rebuild, rebuild_index). Default: true — simulation; pass dry_run=false to execute.');
    });

    it('the rewritten descriptions carry no issue number themselves', () => {
        const entries = [
            [roosyncSearchDefinition, 'workspace'],
            [roosyncSearchDefinition, 'reset_circuit_breaker'],
            [readVscodeLogsDefinition, 'lines'],
            [readVscodeLogsDefinition, 'maxSessions'],
            [roosyncBaselineDefinition, 'createChangelog'],
            [roosyncBaselineDefinition, 'source'],
            [roosyncInventoryDefinition, 'type'],
            [roosyncMcpManagementDefinition, 'targetExtension'],
            [roosyncStorageManagementDefinition, 'dry_run'],
        ] as const;
        for (const [definition, property] of entries) {
            const description = (definition.inputSchema.properties?.[property] as { description?: string } | undefined)?.description ?? '';
            expect(description, `${definition.name}.${property}`).not.toMatch(/#\d{2,}/);
        }
    });

    // The contract: text moves, the schema does not — the bounds that make "bounded" true stay.
    it('read_vscode_logs bounds and defaults are unchanged', () => {
        const props = readVscodeLogsDefinition.inputSchema.properties as Record<string, { minimum?: number; maximum?: number; default?: number }>;
        expect(props.lines).toMatchObject({ minimum: 1, maximum: 10000, default: 100 });
        expect(props.maxSessions).toMatchObject({ minimum: 1, maximum: 100, default: 1 });
        expect(Object.keys(props)).toEqual(['lines', 'filter', 'maxSessions']);
    });

    it('roosync_baseline.source keeps the pattern that rejects git-tag sources', () => {
        const source = roosyncBaselineDefinition.inputSchema.properties?.source as { pattern?: string } | undefined;
        expect(source?.pattern).toBe('^(?!baseline-v)');
    });

    it('roosync_mcp_management.targetExtension enum and roosync_storage_management.dry_run default are unchanged', () => {
        const targetExtension = roosyncMcpManagementDefinition.inputSchema.properties?.targetExtension as { enum?: string[] } | undefined;
        expect(targetExtension?.enum).toEqual(['roo', 'zoo']);
        const dryRun = roosyncStorageManagementDefinition.inputSchema.properties?.dry_run as { default?: boolean } | undefined;
        expect(dryRun?.default).toBe(true);
    });

    it('roosync_inventory.type enum is unchanged (6 types)', () => {
        const type = roosyncInventoryDefinition.inputSchema.properties?.type as { enum?: string[] } | undefined;
        expect(type?.enum).toEqual(['machine', 'heartbeat', 'all', 'machines', 'status', 'health']);
    });

    // The notes — one section per tool, each holding the issue number the wire dropped.
    it('the notes carry the five new sections after roosync_inventory, each under its tool name', () => {
        const lot = [
            [roosyncSearchDefinition, 'roosync-search'],
            [readVscodeLogsDefinition, 'read-vscode-logs'],
            [roosyncBaselineDefinition, 'roosync-baseline'],
            [roosyncMcpManagementDefinition, 'roosync-mcp-management'],
            [roosyncStorageManagementDefinition, 'roosync-storage-management'],
        ] as const;
        let previous = notes.indexOf('<a id="roosync-inventory"></a>');
        expect(previous).toBeGreaterThan(-1);
        for (const [definition, anchor] of lot) {
            const position = notes.indexOf(`<a id="${anchor}"></a>`);
            expect(position, `section "${anchor}" must follow the previous one`).toBeGreaterThan(previous);
            expect(notes, `heading of the "${anchor}" section`).toContain(`<a id="${anchor}"></a>\n\n## ${definition.name}`);
            previous = position;
        }
    });

    it('roosync_search notes keep the no-default workspace rule and the circuit-breaker reset', () => {
        const section = unwrapped(notesOf('roosync-search'));
        expect(section).toContain('omitting it searches across ALL workspaces');
        expect(section).toContain('(#3999;');
        expect(section).toContain('`reset_circuit_breaker`: resets the embeddings circuit breaker if armed — `diagnose` action only (#2634)');
    });

    it('read_vscode_logs notes keep why the parameters are bounded, and the bounds', () => {
        const section = unwrapped(notesOf('read-vscode-logs'));
        expect(section).toContain('`lines` and `maxSessions` are bounded (#4002): `slice(-NaN)` and unbounded loops are rejected');
        expect(section).toContain('`lines` 1–10000 default 100, `maxSessions` 1–100 default 1');
    });

    it('roosync_baseline notes keep the LOCAL-time changelog date and the unsupported restore-from-tag', () => {
        const section = unwrapped(notesOf('roosync-baseline'));
        expect(section).toContain("the machine's LOCAL time (#4001), not UTC.");
        expect(section).toContain('restore-from-tag is unsupported (#2983/#4001); the schema pattern `^(?!baseline-v)` enforces it.');
    });

    it('roosync_inventory notes still carry the issue number its type description dropped', () => {
        const section = unwrapped(notesOf('roosync-inventory'));
        expect(section).toContain('`type="health"` (#2224)');
    });

    it('roosync_mcp_management notes keep the two extension ids and the construction-time detection', () => {
        const section = unwrapped(notesOf('roosync-mcp-management'));
        expect(section).toContain('`"roo"` = `RooVeterinaryInc.roo-cline`, `"zoo"` = `ZooCodeOrganization.zoo-code`');
        expect(section).toContain('auto-detected via a filesystem probe (#2766 S2, #3006)');
        expect(section).toContain('not frozen at module load (#2766 W1, `services/RooSettingsService.ts`)');
    });

    it('roosync_storage_management notes keep the dry_run default and what it applies to', () => {
        const section = unwrapped(notesOf('roosync-storage-management'));
        expect(section).toContain('`dry_run`: applies to maintenance (`repair_bom`, `cache_rebuild`, `rebuild_index`).');
        expect(section).toContain('Default `true` = simulation; pass `dry_run=false` to execute (#3984).');
    });
});
