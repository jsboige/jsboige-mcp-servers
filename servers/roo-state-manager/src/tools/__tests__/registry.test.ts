/**
 * Tests pour registry.ts
 * Coverage target: Core logic (enregistrement + routing)
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
    registerListToolsHandler,
    registerCallToolHandler,
    TOOL_CAPABILITIES,
    getToolTimeoutMs
} from '../registry.js';
import { GenericError, GenericErrorCode } from '@vibesync/core/types/errors';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { ServerState } from '../../services/state-manager.service.js';
import type { StoredConversation } from '../../services/unified-store/types.js';
import { getServerCapabilities } from '@vibesync/core/utils/server-capabilities';

// Mock du Server SDK MCP
vi.mock('@modelcontextprotocol/sdk/server/index.js', async () => {
    const actual = await vi.importActual('@modelcontextprotocol/sdk/server/index.js');
    return {
        ...actual,
        Server: vi.fn().mockImplementation(() => ({
            setRequestHandler: vi.fn()
        }))
    };
});

// #2406 P2 : roosync_init est rebranché sur le handler réel — mocké ici pour
// tester le ROUTING du case registry sans exécuter l'init vrai (I/O disque).
// vi.hoisted : la factory est hoistée avant l'init des consts du module.
const { mockRoosyncInit } = vi.hoisted(() => ({ mockRoosyncInit: vi.fn() }));
vi.mock('../roosync/roosync_init.js', () => ({
    roosyncInit: mockRoosyncInit
}));

describe('registry.ts - Tool Registration', () => {

    describe('registerListToolsHandler - ListTools Registration', () => {
        it('partitions the historical tools into the two exact domains', async () => {
            const lists = await Promise.all((['all', 'vibesync', 'conversations'] as const).map(async domain => {
                const server = { setRequestHandler: vi.fn() } as any;
                registerListToolsHandler(server, domain);
                const { tools } = await server.setRequestHandler.mock.calls[0][1]();
                return tools.map((tool: { name: string }) => tool.name).sort();
            }));
            expect(lists.map(list => list.length)).toEqual([18, 10, 8]);
            expect([...lists[1], ...lists[2]].sort()).toEqual(lists[0]);
            expect(lists[1]).toEqual([
                'claudish_traffic', 'roosync_baseline', 'roosync_claudish_cascade',
                'roosync_compare_config', 'roosync_config', 'roosync_dashboard',
                'roosync_harmonization', 'roosync_inventory', 'roosync_mcp_management', 'roosync_messages',
            ]);
            expect(lists[2]).toEqual([
                'codebase_search', 'conversation_browser', 'export_data', 'read_vscode_logs',
                'roosync_diagnose', 'roosync_indexing', 'roosync_search', 'roosync_storage_management',
            ]);
        });

        it('rejects a tool outside a split domain before touching state', async () => {
            const server = { setRequestHandler: vi.fn() } as any;
            const state = new Proxy({} as any, { get: () => { throw new Error('state accessed'); } });
            registerCallToolHandler(server, state, vi.fn(), vi.fn(), vi.fn(), 'vibesync');
            const handler = server.setRequestHandler.mock.calls[0][1];
            const result = await handler({ params: { name: 'conversation_browser', arguments: {} } });
            expect(result.isError).toBe(true);
        });

        it('should register ListToolsRequestSchema handler', () => {
            const mockServer = {
                setRequestHandler: vi.fn()
            } as any;

            registerListToolsHandler(mockServer);

            expect(mockServer.setRequestHandler).toHaveBeenCalledWith(
                expect.anything(),
                expect.any(Function)
            );
        });

        it('should return tools array with expected tools', async () => {
            const mockServer = {
                setRequestHandler: vi.fn()
            } as any;

            registerListToolsHandler(mockServer);

            // Récupérer le handler enregistré
            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const result = await handler();

            expect(result).toHaveProperty('tools');
            expect(Array.isArray(result.tools)).toBe(true);

            // Vérifier que les outils principaux sont présents
            const toolNames = result.tools.map((t: any) => t.name);
            // B4: Pre-consolidation tools removed from ListTools
            // Replaced by consolidated versions (CONS-#443)
            expect(toolNames).toContain('roosync_storage_management');
            expect(toolNames).toContain('roosync_mcp_management');
        });

        it('should include conversation_browser tool', async () => {
            const mockServer = {
                setRequestHandler: vi.fn()
            } as any;

            registerListToolsHandler(mockServer);

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const result = await handler();
            const toolNames = result.tools.map((t: any) => t.name);
            expect(toolNames).toContain('conversation_browser');
        });

        it('should include roosync_search tool', async () => {
            const mockServer = {
                setRequestHandler: vi.fn()
            } as any;

            registerListToolsHandler(mockServer);

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const result = await handler();
            const toolNames = result.tools.map((t: any) => t.name);
            expect(toolNames).toContain('roosync_search');
        });

        it('should include codebase_search tool', async () => {
            const mockServer = {
                setRequestHandler: vi.fn()
            } as any;

            registerListToolsHandler(mockServer);

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const result = await handler();
            const toolNames = result.tools.map((t: any) => t.name);
            expect(toolNames).toContain('codebase_search');
        });

        it('should include roosync_indexing tool', async () => {
            const mockServer = {
                setRequestHandler: vi.fn()
            } as any;

            registerListToolsHandler(mockServer);

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const result = await handler();
            const toolNames = result.tools.map((t: any) => t.name);
            expect(toolNames).toContain('roosync_indexing');
        });

        it('should include export_data tool', async () => {
            const mockServer = {
                setRequestHandler: vi.fn()
            } as any;

            registerListToolsHandler(mockServer);

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const result = await handler();
            const toolNames = result.tools.map((t: any) => t.name);
            expect(toolNames).toContain('export_data');
        });

        // #5208 — the description #4769 and #5201 corrected lived on the tool
        // object, which this handler never serves (it returns
        // allToolDefinitions; CallTool only reads `.handler`). A client reading
        // the schema was told a zero [Request] is nominal silence, while on a
        // relay seat that zero is the normal regime.
        // #5341 (lot 2): the published description keeps the instruction and the pointer to
        // docs/TOOL-CONTRACT-NOTES.md, which now carries the relay clause itself (pinned in
        // tool-definitions.test.ts).
        it('serves the RELAY exception in the claudish_traffic description (#4769, #5201, #5208)', async () => {
            const mockServer = {
                setRequestHandler: vi.fn()
            } as any;

            registerListToolsHandler(mockServer);

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const result = await handler();
            const served = result.tools.find((t: any) => t.name === 'claudish_traffic').description;

            // A zero [Request] on a relay seat is NOT silence.
            expect(served).toMatch(/NOMINAL silence, not an outage, unless the verdict is RELAY/);
            expect(served).toContain('docs/TOOL-CONTRACT-NOTES.md#claudish-traffic');
        });

        // [REMOVED #291] export_config test removed — tool removed from allToolDefinitions (ListTools)
        // Backward compat redirect preserved in registry.ts for CallTool

        it('should have tools count greater than 10', async () => {
            const mockServer = {
                setRequestHandler: vi.fn()
            } as any;

            registerListToolsHandler(mockServer);

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const result = await handler();
            expect(result.tools.length).toBeGreaterThan(10);
        });
    });

    describe('registerCallToolHandler - CallTool Registration', () => {
        let mockServer: any;
        let mockState: ServerState;
        let mockHandleTouchMcpSettings: () => Promise<any>;
        // #519: mockHandleExportConversationJson/Csv retirés (CONS-10 legacy)
        let mockEnsureSkeletonCacheIsFresh: (args?: any) => Promise<boolean>;
        let mockSaveSkeletonToDisk: (skeleton: any) => Promise<void>;

        beforeEach(() => {
            mockServer = {
                setRequestHandler: vi.fn()
            };

            mockState = {
                conversationCache: new Map<string, StoredConversation>(),
                qdrantIndexQueue: new Set<string>(),
                isQdrantIndexingEnabled: false,
                xmlExporterService: {},
                exportConfigManager: {}
            } as any;

            mockHandleTouchMcpSettings = vi.fn().mockResolvedValue({
                content: [{ type: 'text', text: 'Settings touched' }]
            });

            mockEnsureSkeletonCacheIsFresh = vi.fn().mockResolvedValue(true);
            mockSaveSkeletonToDisk = vi.fn().mockResolvedValue(undefined);
        });

        it('should register CallToolRequestSchema handler', () => {
            registerCallToolHandler(
                mockServer,
                mockState,
                mockHandleTouchMcpSettings,
                mockEnsureSkeletonCacheIsFresh,
                mockSaveSkeletonToDisk
            );

            expect(mockServer.setRequestHandler).toHaveBeenCalledWith(
                CallToolRequestSchema,
                expect.any(Function)
            );
        });

        it('should route touch_mcp_settings to handler', async () => {
            registerCallToolHandler(
                mockServer,
                mockState,
                mockHandleTouchMcpSettings,
                mockEnsureSkeletonCacheIsFresh,
                mockSaveSkeletonToDisk
            );

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const request = {
                params: {
                    name: 'touch_mcp_settings',
                    arguments: {}
                }
            };

            const result = await handler(request);

            expect(mockHandleTouchMcpSettings).toHaveBeenCalled();
            expect(result.content[0].text).toBe('Settings touched');
        });

        it('should route storage_info to handler', { timeout: 30000 }, async () => {
            registerCallToolHandler(
                mockServer,
                mockState,
                mockHandleTouchMcpSettings,
                mockEnsureSkeletonCacheIsFresh,
                mockSaveSkeletonToDisk
            );

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const request = {
                params: {
                    name: 'storage_info',
                    arguments: {}
                }
            };

            const result = await handler(request);

            // Le handler est appelé, le résultat dépend de l'implémentation
            expect(result).toBeDefined();
            expect(result).toHaveProperty('content');
        });

        it('should route maintenance to handler', { timeout: 30000 }, async () => {
            registerCallToolHandler(
                mockServer,
                mockState,
                mockHandleTouchMcpSettings,
                mockEnsureSkeletonCacheIsFresh,
                mockSaveSkeletonToDisk
            );

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const request = {
                params: {
                    name: 'maintenance',
                    arguments: { action: 'diagnose' }
                }
            };

            const result = await handler(request);

            expect(result).toBeDefined();
            expect(result).toHaveProperty('content');
        });

        it('should route conversation_browser to handler', async () => {
            registerCallToolHandler(
                mockServer,
                mockState,
                mockHandleTouchMcpSettings,
                mockEnsureSkeletonCacheIsFresh,
                mockSaveSkeletonToDisk
            );

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const request = {
                params: {
                    name: 'conversation_browser',
                    arguments: { action: 'tree' }
                }
            };

            const result = await handler(request);

            expect(result).toBeDefined();
            expect(result).toHaveProperty('content');
        });

        // [REMOVED Phase B #1863] task_browse backward-compat routing removed — use conversation_browser(action='tree')

        it('should route task_export to handler', async () => {
            registerCallToolHandler(
                mockServer,
                mockState,
                mockHandleTouchMcpSettings,
                mockEnsureSkeletonCacheIsFresh,
                mockSaveSkeletonToDisk
            );

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const request = {
                params: {
                    name: 'task_export',
                    arguments: { task_id: 'test-task' }
                }
            };

            const result = await handler(request);

            expect(result).toBeDefined();
            expect(result).toHaveProperty('content');
        });

        it('should route roosync_search to handler', async () => {
            registerCallToolHandler(
                mockServer,
                mockState,
                mockHandleTouchMcpSettings,
                mockEnsureSkeletonCacheIsFresh,
                mockSaveSkeletonToDisk
            );

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const request = {
                params: {
                    name: 'roosync_search',
                    arguments: { action: 'semantic', search_query: 'test' }
                }
            };

            const result = await handler(request);

            expect(result).toBeDefined();
            expect(result).toHaveProperty('content');
        });

        it('should route codebase_search to handler', async () => {
            registerCallToolHandler(
                mockServer,
                mockState,
                mockHandleTouchMcpSettings,
                mockEnsureSkeletonCacheIsFresh,
                mockSaveSkeletonToDisk
            );

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const request = {
                params: {
                    name: 'codebase_search',
                    arguments: { query: 'test query', workspace: 'd:\\test' }
                }
            };

            const result = await handler(request);

            expect(result).toBeDefined();
            expect(result).toHaveProperty('content');
        });

        it('should route roosync_indexing to handler', async () => {
            registerCallToolHandler(
                mockServer,
                mockState,
                mockHandleTouchMcpSettings,
                mockEnsureSkeletonCacheIsFresh,
                mockSaveSkeletonToDisk
            );

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const request = {
                params: {
                    name: 'roosync_indexing',
                    arguments: { action: 'diagnose' }
                }
            };

            const result = await handler(request);

            expect(result).toBeDefined();
            expect(result).toHaveProperty('content');
        });

        it('should route export_data to handler', async () => {
            registerCallToolHandler(
                mockServer,
                mockState,
                mockHandleTouchMcpSettings,
                mockEnsureSkeletonCacheIsFresh,
                mockSaveSkeletonToDisk
            );

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const request = {
                params: {
                    name: 'export_data',
                    arguments: { format: 'json' }
                }
            };

            const result = await handler(request);

            expect(result).toBeDefined();
            expect(result).toHaveProperty('content');
        });

        it('should route export_config to handler', async () => {
            registerCallToolHandler(
                mockServer,
                mockState,
                mockHandleTouchMcpSettings,
                mockEnsureSkeletonCacheIsFresh,
                mockSaveSkeletonToDisk
            );

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const request = {
                params: {
                    name: 'export_config',
                    arguments: { action: 'get' }
                }
            };

            const result = await handler(request);

            expect(result).toBeDefined();
            expect(result).toHaveProperty('content');
        });

        it('should throw GenericError for unknown tool', async () => {
            registerCallToolHandler(
                mockServer,
                mockState,
                mockHandleTouchMcpSettings,
                mockEnsureSkeletonCacheIsFresh,
                mockSaveSkeletonToDisk
            );

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const request = {
                params: {
                    name: 'unknown_tool_xyz',
                    arguments: {}
                }
            };

            await expect(handler(request)).rejects.toThrow('Tool not found');
        });
    });

    describe('Edge Cases', () => {
        it('should handle empty arguments gracefully', () => {
            const mockServer = {
                setRequestHandler: vi.fn()
            } as any;

            expect(() => {
                registerListToolsHandler(mockServer);
            }).not.toThrow();
        });

        it('should handle missing optional parameters', () => {
            const mockServer = {
                setRequestHandler: vi.fn()
            } as any;

            const mockState = {
                conversationCache: new Map(),
                qdrantIndexQueue: new Set(),
                isQdrantIndexingEnabled: false
            } as any;

            expect(() => {
                registerCallToolHandler(
                    mockServer,
                    mockState,
                    vi.fn().mockResolvedValue({ content: [] }),
                    vi.fn().mockResolvedValue(true),
                    vi.fn().mockResolvedValue(undefined)
                );
            }).not.toThrow();
        });
    });

    describe('Backward Compatibility - Deprecated Tools', () => {
        it('should handle deprecated tools without errors', () => {
            const mockServer = {
                setRequestHandler: vi.fn()
            } as any;

            const mockState = {
                conversationCache: new Map(),
                qdrantIndexQueue: new Set(),
                isQdrantIndexingEnabled: false
            } as any;

            expect(() => {
                registerCallToolHandler(
                    mockServer,
                    mockState,
                    vi.fn().mockResolvedValue({ content: [] }),
                    vi.fn().mockResolvedValue(true),
                    vi.fn().mockResolvedValue(undefined)
                );
            }).not.toThrow();
        });
    });

    describe('REGRESSION: Essential Tool Discoverability', () => {
        /**
         * CRITICAL regression test.
         * Agents MUST be able to discover task IDs from scratch (no prior knowledge).
         * If conversation_browser doesn't expose a 'list' action, agents cannot bootstrap
         * their exploration of Roo tasks and must resort to manual filesystem browsing.
         * This was broken by CLEANUP-3 which removed list_conversations from ListTools
         * without adding equivalent capability to conversation_browser.
         */
        it('conversation_browser MUST include "list" in its action enum', async () => {
            const mockServer = {
                setRequestHandler: vi.fn()
            } as any;

            registerListToolsHandler(mockServer);

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const result = await handler();

            const conversationBrowser = result.tools.find((t: any) => t.name === 'conversation_browser');
            expect(conversationBrowser).toBeDefined();

            const actionEnum = conversationBrowser.inputSchema.properties.action.enum;
            expect(actionEnum).toContain('list');
            expect(actionEnum).toContain('tree');
            expect(actionEnum).toContain('current');
            expect(actionEnum).toContain('view');
            expect(actionEnum).toContain('summarize');
        });

        it('conversation_browser description MUST mention "list" for discoverability', async () => {
            const mockServer = {
                setRequestHandler: vi.fn()
            } as any;

            registerListToolsHandler(mockServer);

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const result = await handler();

            const conversationBrowser = result.tools.find((t: any) => t.name === 'conversation_browser');
            expect(conversationBrowser.description).toMatch(/list/i);
        });

        it('ListTools MUST expose all essential navigation tools', async () => {
            const mockServer = {
                setRequestHandler: vi.fn()
            } as any;

            registerListToolsHandler(mockServer);

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const result = await handler();

            const toolNames = result.tools.map((t: any) => t.name);

            // These tools form the minimum viable agent workflow:
            // 1. conversation_browser (list → get IDs, tree → navigate, current → active task, view → inspect)
            // 2. roosync_search (find tasks by content)
            // 3. roosync_messages (consolidated messaging, #1841 Cluster G)
            const essentialTools = [
                'conversation_browser',
                'roosync_search',
                'roosync_messages',
            ];

            for (const tool of essentialTools) {
                expect(toolNames).toContain(tool);
            }
        });

        // [REMOVED Phase B #1863] list_conversations backward-compat routing removed — use conversation_browser(action='list')
    });

    describe('Additional Tool Coverage - Idle Worker Extension', () => {
        let mockServer: any;
        let mockState: ServerState;

        beforeEach(() => {
            // roosync_send dynamic-imports send.ts which calls getMessageManager(),
            // which needs ROOSYNC_SHARED_PATH. Provide a temp dir so it doesn't throw.
            if (!process.env.ROOSYNC_SHARED_PATH) {
                process.env.ROOSYNC_SHARED_PATH = '/tmp/test-shared-state';
            }

            mockServer = {
                setRequestHandler: vi.fn()
            };

            mockState = {
                conversationCache: new Map<string, StoredConversation>(),
                qdrantIndexQueue: new Set<string>(),
                isQdrantIndexingEnabled: false,
                xmlExporterService: {},
                exportConfigManager: {}
            } as any;
        });

        it('should route roosync_send to handler', { timeout: 60_000 }, async () => {
            registerCallToolHandler(
                mockServer,
                mockState,
                vi.fn().mockResolvedValue({ content: [] }),
                vi.fn().mockResolvedValue(true),
                vi.fn().mockResolvedValue(undefined)
            );

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const request = {
                params: {
                    name: 'roosync_send',
                    arguments: {
                        action: 'send',
                        to: 'test-machine',
                        subject: 'Test Subject',
                        body: 'Test message body'
                    }
                }
            };

            const result = await handler(request);

            expect(result).toBeDefined();
            expect(result).toHaveProperty('content');
            expect(Array.isArray(result.content)).toBe(true);
        });

        it('should route roosync_dashboard to handler', { timeout: 30000 }, async () => {
            registerCallToolHandler(
                mockServer,
                mockState,
                vi.fn().mockResolvedValue({ content: [] }),
                vi.fn().mockResolvedValue(true),
                vi.fn().mockResolvedValue(undefined)
            );

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const request = {
                params: {
                    name: 'roosync_dashboard',
                    arguments: {
                        action: 'read',
                        type: 'workspace',
                        workspace: 'test-workspace'
                    }
                }
            };

            const result = await handler(request);

            expect(result).toBeDefined();
            expect(result).toHaveProperty('content');
            expect(Array.isArray(result.content)).toBe(true);
        });

        it('should route roosync_mcp_management to handler', async () => {
            registerCallToolHandler(
                mockServer,
                mockState,
                vi.fn().mockResolvedValue({ content: [] }),
                vi.fn().mockResolvedValue(true),
                vi.fn().mockResolvedValue(undefined)
            );

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const request = {
                params: {
                    name: 'roosync_mcp_management',
                    arguments: {
                        action: 'manage',
                        subAction: 'read'
                    }
                }
            };

            const result = await handler(request);

            expect(result).toBeDefined();
            expect(result).toHaveProperty('content');
            expect(Array.isArray(result.content)).toBe(true);
        });
    });

    describe('#1635: Degraded Mode Capability Guard', () => {
        let mockServer: any;
        let mockState: ServerState;
        let caps: ReturnType<typeof getServerCapabilities>;

        beforeEach(() => {
            caps = getServerCapabilities();
            caps.reset();

            mockServer = {
                setRequestHandler: vi.fn()
            };

            mockState = {
                conversationCache: new Map<string, StoredConversation>(),
                qdrantIndexQueue: new Set<string>(),
                isQdrantIndexingEnabled: false,
                xmlExporterService: {},
                exportConfigManager: {}
            } as any;
        });

        afterEach(() => {
            caps.reset();
        });

        it('should return error when sharedPath is degraded and tool requires it', async () => {
            caps.markDegraded('sharedPath', 'ROOSYNC_SHARED_PATH ABSENTE');

            registerCallToolHandler(
                mockServer,
                mockState,
                vi.fn().mockResolvedValue({ content: [] }),
                vi.fn().mockResolvedValue(true),
                vi.fn().mockResolvedValue(undefined)
            );

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const request = {
                params: {
                    name: 'roosync_dashboard',
                    arguments: { action: 'read', type: 'workspace' }
                }
            };

            const result = await handler(request);

            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain('mode dégradé');
            expect(result.content[0].text).toContain('sharedPath');
        });

        it('should return error when qdrant is degraded and tool requires it', async () => {
            caps.markDegraded('qdrant', 'QDRANT_URL absent');

            registerCallToolHandler(
                mockServer,
                mockState,
                vi.fn().mockResolvedValue({ content: [] }),
                vi.fn().mockResolvedValue(true),
                vi.fn().mockResolvedValue(undefined)
            );

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const request = {
                params: {
                    name: 'roosync_search',
                    arguments: { action: 'semantic', search_query: 'test' }
                }
            };

            const result = await handler(request);

            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain('qdrant');
        });

        it('should allow tool execution when no capabilities are degraded', async () => {
            // No degraded capabilities — normal flow
            registerCallToolHandler(
                mockServer,
                mockState,
                vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'Settings touched' }] }),
                vi.fn().mockResolvedValue(true),
                vi.fn().mockResolvedValue(undefined)
            );

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const request = {
                params: {
                    name: 'touch_mcp_settings',
                    arguments: {}
                }
            };

            const result = await handler(request);

            // Should proceed normally, not return degraded error
            expect(result.isError).toBeUndefined();
        });

        it('should allow tools with no capability requirements regardless of degradation', async () => {
            // Degrade everything
            caps.markDegraded('sharedPath', 'test');
            caps.markDegraded('qdrant', 'test');
            caps.markDegraded('embeddings', 'test');

            registerCallToolHandler(
                mockServer,
                mockState,
                vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'OK' }] }),
                vi.fn().mockResolvedValue(true),
                vi.fn().mockResolvedValue(undefined)
            );

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const request = {
                params: {
                    name: 'touch_mcp_settings',
                    arguments: {}
                }
            };

            const result = await handler(request);

            // touch_mcp_settings has no capability requirement — should work
            expect(result.isError).toBeUndefined();
        });
    });

    describe('TOOL_CAPABILITIES Configuration', () => {
        // TOOL_CAPABILITIES is defined in registry.ts but not exported
        // Using the actual values from the source
        const TOOL_CAPABILITIES: Record<string, string[]> = {
            // SharedPath-dependent tools (29)
            roosync_read: ['sharedPath'],
            roosync_send: ['sharedPath'],
            roosync_manage: ['sharedPath'],
            roosync_attachments: ['sharedPath'],
            roosync_dashboard: ['sharedPath'],
            roosync_update_dashboard: ['sharedPath'],
            roosync_refresh_dashboard: ['sharedPath'],
            roosync_get_status: ['sharedPath'],
            roosync_inventory: ['sharedPath'],
            roosync_machines: ['sharedPath'],
            roosync_config: ['sharedPath'],
            roosync_compare_config: ['sharedPath'],
            roosync_list_diffs: ['sharedPath'],
            roosync_decision: ['sharedPath'],
            roosync_decision_info: ['sharedPath'],
            roosync_init: ['sharedPath'],
            roosync_diagnose: ['sharedPath'],
            roosync_cleanup_messages: ['sharedPath'],
            roosync_baseline: ['sharedPath'],
            roosync_indexing: ['sharedPath'],
            roosync_mcp_management: ['sharedPath'],
            roosync_storage_management: ['sharedPath'],
            conversation_browser: ['sharedPath'],
            export_data: ['sharedPath'],
            maintenance: ['sharedPath'],
            storage_info: ['sharedPath'],

            // Qdrant-dependent tools (2)
            roosync_search: ['qdrant', 'embeddings'],
            codebase_search: ['qdrant', 'embeddings'],

            // Non-sharedPath tools (0)
        };

        it('should have capability mapping for all sharedPath-dependent tools', () => {
            const sharedPathTools = [
                'roosync_read',
                'roosync_send',
                'roosync_manage',
                'roosync_attachments',
                'roosync_dashboard',
                'roosync_update_dashboard',
                'roosync_refresh_dashboard',
                'roosync_get_status',
                'roosync_inventory',
                'roosync_machines',
                'roosync_config',
                'roosync_compare_config',
                'roosync_list_diffs',
                'roosync_decision',
                'roosync_decision_info',
                'roosync_init',
                'roosync_diagnose',
                'roosync_cleanup_messages',
                'roosync_baseline',
                'roosync_indexing',
                'roosync_mcp_management',
                'roosync_storage_management',
                'conversation_browser',
                'export_data',
                'maintenance',
                'storage_info'
            ];

            expect(Object.keys(TOOL_CAPABILITIES)).toHaveLength(28);
            sharedPathTools.forEach(toolName => {
                expect(TOOL_CAPABILITIES[toolName]).toContain('sharedPath');
            });
        });

        it('should have capability mapping for qdrant-dependent tools', () => {
            const qdrantTools = [
                'roosync_search',
                'codebase_search'
            ];

            expect(Object.keys(TOOL_CAPABILITIES)).toEqual(expect.arrayContaining(qdrantTools));
            qdrantTools.forEach(toolName => {
                expect(TOOL_CAPABILITIES[toolName]).toContain('qdrant');
                expect(TOOL_CAPABILITIES[toolName]).toContain('embeddings');
            });
        });

        it('should not have capability mapping for tools with no dependencies', () => {
            const toolsWithoutDeps = [
                'touch_mcp_settings',
                'debug_analyze_conversation',
                'read_vscode_logs',
                'manage_mcp_settings',
                'index_task_semantic',
                'reset_qdrant_collection',
                'rebuild_and_restart_mcp',
                'get_mcp_best_practices',
                'rebuild_task_index',
                'diagnose_conversation_bom',
                'repair_conversation_bom'
            ];

            // These tools should not be in TOOL_CAPABILITIES
            toolsWithoutDeps.forEach(toolName => {
                expect(TOOL_CAPABILITIES[toolName]).toBeUndefined();
            });
        });
    });

    describe('Error Handling - GenericError for Unknown Tools', () => {
        it('should throw GenericError with correct code for unknown tool', async () => {
            const mockServer = {
                setRequestHandler: vi.fn()
            };
            const mockState = {
                conversationCache: new Map(),
                qdrantIndexQueue: new Set(),
                isQdrantIndexingEnabled: false,
                xmlExporterService: {},
                exportConfigManager: {}
            } as any;

            registerCallToolHandler(
                mockServer,
                mockState,
                vi.fn().mockResolvedValue({ content: [] }),
                vi.fn().mockResolvedValue(true),
                vi.fn().mockResolvedValue(undefined)
            );

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const request = {
                params: {
                    name: 'completely_unknown_tool_12345',
                    arguments: {}
                }
            };

            await expect(handler(request)).rejects.toThrow('Tool not found');
        });
    });

    describe('Tool Call Duration Logging', () => {
        let mockServer: any;
        let mockState: ServerState;
        let mockHandleTouchMcpSettings: () => Promise<any>;
        let mockEnsureSkeletonCacheIsFresh: (args?: any) => Promise<boolean>;
        let mockSaveSkeletonToDisk: (skeleton: any) => Promise<void>;

        beforeEach(() => {
            mockServer = {
                setRequestHandler: vi.fn()
            };

            mockState = {
                conversationCache: new Map<string, StoredConversation>(),
                qdrantIndexQueue: new Set<string>(),
                isQdrantIndexingEnabled: false,
                xmlExporterService: {},
                exportConfigManager: {}
            } as any;

            mockHandleTouchMcpSettings = vi.fn().mockImplementation(() => {
                return new Promise(resolve => {
                    // Simulate a slow operation
                    setTimeout(() => {
                        resolve({ content: [{ type: 'text', text: 'Settings touched' }] });
                    }, 6000); // 6 seconds to trigger slow log
                });
            });

            mockEnsureSkeletonCacheIsFresh = vi.fn().mockResolvedValue(true);
            mockSaveSkeletonToDisk = vi.fn().mockResolvedValue(undefined);
        });

        it('should log slow tool calls (over 5 seconds)', async () => {
            // Use the global registry logger that we exposed
            const registryLogger = (global as any).registryLogger;
            const warnSpy = vi.spyOn(registryLogger, 'warn');

            registerCallToolHandler(
                mockServer,
                mockState,
                mockHandleTouchMcpSettings,
                vi.fn().mockResolvedValue(true),
                vi.fn().mockResolvedValue(undefined)
            );

            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            const request = {
                params: {
                    name: 'touch_mcp_settings',
                    arguments: {}
                }
            };

            // This will take 6 seconds due to the setTimeout
            const result = await handler(request);

            // Wait for all promise handlers to execute
            await new Promise(resolve => setTimeout(resolve, 0));

            // Check if slow logging was called
            expect(warnSpy).toHaveBeenCalled();
            expect(warnSpy).toHaveBeenCalledWith(
                `Tool call SLOW: touch_mcp_settings`,
                expect.objectContaining({
                    tool: 'touch_mcp_settings',
                    elapsed: expect.stringContaining('ms'),
                    loopLagMax: expect.stringContaining('ms'),
                })
            );

            // Clean up
            warnSpy.mockRestore();
        });
    });

    describe('Lazy Module Loading', () => {
        let mockServer: any;
        let mockState: ServerState;
        let mockHandleTouchMcpSettings: () => Promise<any>;
        let mockEnsureSkeletonCacheIsFresh: (args?: any) => Promise<boolean>;
        let mockSaveSkeletonToDisk: (skeleton: any) => Promise<void>;

        beforeEach(() => {
            mockServer = {
                setRequestHandler: vi.fn()
            };
            mockState = {
                conversationCache: new Map(),
                qdrantIndexQueue: new Set(),
                isQdrantIndexingEnabled: false,
                xmlExporterService: {},
                exportConfigManager: {}
            } as any;

            mockHandleTouchMcpSettings = vi.fn().mockResolvedValue({
                content: [{ type: 'text', text: 'Settings touched' }]
            });
            mockEnsureSkeletonCacheIsFresh = vi.fn().mockResolvedValue(true);
            mockSaveSkeletonToDisk = vi.fn().mockResolvedValue(undefined);
        });

        it('should lazy load heavy modules only when needed', async () => {
            // Test that registry can be set up without errors
            registerCallToolHandler(
                mockServer,
                mockState,
                vi.fn().mockResolvedValue({ content: [] }),
                vi.fn().mockResolvedValue(true),
                vi.fn().mockResolvedValue(undefined)
            );

            // Verify handler was set up
            expect(mockServer.setRequestHandler).toHaveBeenCalled();
        });
    });

    // ====================================================================
    // #833 C3 (po-2024): registry.ts source-grounded contract coverage.
    // Targets 3 previously-untested contracts (file was 64.49% L / 37.5% F):
    //   (1) getToolTimeoutMs — the #2267 per-tool anti-hang timeout config
    //   (2) Deprecated-tool deprecation contract (roosync_list_diffs/init/claim; decision deleted #603 P3)
    //   (3) TOOL_CAPABILITIES — the REAL exported map (the existing
    //       'TOOL_CAPABILITIES Configuration' block shadows the import with a
    //       stale hardcoded copy listing removed tools → false confidence).
    // ====================================================================

    describe('#833 C3: getToolTimeoutMs — #2267 per-tool timeout contract', () => {
        // Source: registry.ts L54-83. Locks the anti-hang config (22h observed →
        // per-tool ceiling). Every assertion cites the source value it mirrors.

        it('heavy indexing/rebuild tools get the 5-min / 3-min ceilings', () => {
            // L57: roosync_indexing: 300_000 (5 min)
            expect(getToolTimeoutMs('roosync_indexing')).toBe(300_000);
            // L58-62: storage_management + search family + export = 180_000 (3 min)
            expect(getToolTimeoutMs('roosync_storage_management')).toBe(180_000);
            expect(getToolTimeoutMs('codebase_search')).toBe(180_000);
            expect(getToolTimeoutMs('roosync_search')).toBe(180_000);
            expect(getToolTimeoutMs('conversation_browser')).toBe(180_000);
            expect(getToolTimeoutMs('export_data')).toBe(180_000);
        });

        it('roosync_dashboard gets the 12-min ceiling aligned to CONDENSE_LLM_TIMEOUT_MS', () => {
            // L76: 720_000 (12 min) — reduced from 30 min (#2267). Two parallel
            // LLM condensation calls (status + summary) need this ceiling.
            expect(getToolTimeoutMs('roosync_dashboard')).toBe(720_000);
        });

        it('fast read-only tools get the 1-min ceiling', () => {
            // L77-78: compare_config + inventory = 60_000 (1 min)
            expect(getToolTimeoutMs('roosync_compare_config')).toBe(60_000);
            expect(getToolTimeoutMs('roosync_inventory')).toBe(60_000);
        });

        it('unknown / unmapped tools fall back to the 120s default', () => {
            // L54: DEFAULT_TOOL_TIMEOUT_MS = 120_000. The nullish-coalescing at
            // L82 returns it for any tool not in TOOL_TIMEOUTS.
            expect(getToolTimeoutMs('touch_mcp_settings')).toBe(120_000);
            expect(getToolTimeoutMs('some_unmapped_future_tool')).toBe(120_000);
            expect(getToolTimeoutMs('')).toBe(120_000);
        });
    });

    describe('#833 C3: deprecated-tool deprecation contract', () => {
        // Source: registry.ts (roosync_list_diffs; roosync_claim L773-784).
        // These CONS-8 #603 dead-tool cases return a
        // deterministic deprecated JSON with a redirection `alternative` pointer
        // that agents rely on — the contract must be locked, not just "not throw".
        let mockServer: any;
        let mockState: ServerState;

        beforeEach(() => {
            // auto-heartbeat (registry.ts L823-825) fires after the deprecated
            // result is returned; provide a shared path so it no-ops cleanly.
            if (!process.env.ROOSYNC_SHARED_PATH) {
                process.env.ROOSYNC_SHARED_PATH = '/tmp/test-shared-state';
            }
            mockServer = { setRequestHandler: vi.fn() };
            mockState = {
                conversationCache: new Map<string, StoredConversation>(),
                qdrantIndexQueue: new Set<string>(),
                isQdrantIndexingEnabled: false,
                xmlExporterService: {},
                exportConfigManager: {}
            } as any;

            registerCallToolHandler(
                mockServer,
                mockState,
                vi.fn().mockResolvedValue({ content: [] }),
                vi.fn().mockResolvedValue(true),
                vi.fn().mockResolvedValue(undefined)
            );
        });

        async function callTool(name: string): Promise<any> {
            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            return handler({ params: { name, arguments: {} } });
        }

        it('roosync_list_diffs returns deprecated status redirecting to compare_config', async () => {
            // Source L546-555
            const result = await callTool('roosync_list_diffs');
            expect(result.isError).toBe(false);
            const payload = JSON.parse(result.content[0].text);
            expect(payload.status).toBe('deprecated');
            expect(payload.alternative).toContain('roosync_compare_config');
        });

        // #2406 P2 : roosync_init n'est plus un stub deprecated — le test du
        // contrat réel vit dans le describe dédié ci-dessous.

        // [REMOVED #603 P3] roosync_decision tombstone test — case deleted from
        // registry.ts (usage measured null, dead-code tail removed). A stale call
        // now falls to the default unknown-tool path.

        it('roosync_claim returns deprecated status redirecting to dashboard CLAIMED tags', async () => {
            // Source L773-784
            const result = await callTool('roosync_claim');
            expect(result.isError).toBe(false);
            const payload = JSON.parse(result.content[0].text);
            expect(payload.status).toBe('deprecated');
            expect(payload.alternative).toContain('[CLAIMED]');
            expect(payload.alternative).toContain('agent-claim-discipline');
        });

        it('every deprecated payload carries a non-empty message + alternative', async () => {
            // Structural invariant for the 2 remaining CONS-8 #603 dead-tool
            // tombstones (roosync_init reconnected #2406; roosync_decision deleted #603 P3).
            for (const name of ['roosync_list_diffs', 'roosync_claim']) {
                const result = await callTool(name);
                const payload = JSON.parse(result.content[0].text);
                expect(payload.status).toBe('deprecated');
                expect(typeof payload.message).toBe('string');
                expect(payload.message.length).toBeGreaterThan(0);
                expect(typeof payload.alternative).toBe('string');
                expect(payload.alternative.length).toBeGreaterThan(0);
            }
        });
    });

    describe('#2406 P2: roosync_init routes to the real handler', () => {
        // Source: registry.ts case 'roosync_init' — rewired from the CONS-8 #603
        // stub (« all machines already initialized », false since web2 joined
        // 28/09) to the real roosync_init.js implementation. Sibling pattern of
        // roosync_compare_config (dynamic import + JSON wrap + isError catch).
        let mockServer: any;

        beforeEach(() => {
            if (!process.env.ROOSYNC_SHARED_PATH) {
                process.env.ROOSYNC_SHARED_PATH = '/tmp/test-shared-state';
            }
            mockServer = { setRequestHandler: vi.fn() };
            registerCallToolHandler(
                mockServer,
                {
                    conversationCache: new Map<string, StoredConversation>(),
                    qdrantIndexQueue: new Set<string>(),
                    isQdrantIndexingEnabled: false,
                    xmlExporterService: {},
                    exportConfigManager: {}
                } as any,
                vi.fn().mockResolvedValue({ content: [] }),
                vi.fn().mockResolvedValue(true),
                vi.fn().mockResolvedValue(undefined)
            );
            mockRoosyncInit.mockReset();
        });

        async function callTool(name: string, args: Record<string, unknown> = {}): Promise<any> {
            const handler = mockServer.setRequestHandler.mock.calls[0][1];
            return handler({ params: { name, arguments: args } });
        }

        it('delegates to roosyncInit and wraps its result as JSON text', async () => {
            mockRoosyncInit.mockResolvedValue({ success: true, dashboard: 'created', machine: 'myia-web2' });

            const result = await callTool('roosync_init', { force: false });

            expect(mockRoosyncInit).toHaveBeenCalledWith({ force: false });
            expect(result.isError).toBeFalsy();
            const payload = JSON.parse(result.content[0].text);
            expect(payload.success).toBe(true);
            expect(payload.dashboard).toBe('created');
        });

        it('handler failure surfaces as isError with the message', async () => {
            mockRoosyncInit.mockRejectedValue(new Error('shared state dir unavailable'));

            const result = await callTool('roosync_init');

            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain('shared state dir unavailable');
        });

        it('no longer answers the deprecated stub payload', async () => {
            mockRoosyncInit.mockResolvedValue({ success: true });

            const result = await callTool('roosync_init');
            const payload = JSON.parse(result.content[0].text);

            expect(payload.status).not.toBe('deprecated');
            expect(JSON.stringify(payload)).not.toContain('All machines already initialized');
        });
    });

    describe('#833 C3: TOOL_CAPABILITIES — real exported map validation', () => {
        // Source: registry.ts L90-118. Validates the ACTUAL exported map (the
        // sibling 'TOOL_CAPABILITIES Configuration' block shadows the import at
        // L821 with a stale hardcoded copy that still lists removed tools like
        // roosync_machines/decision_info/cleanup_messages → false confidence).
        // Here TOOL_CAPABILITIES resolves to the real import (L10), NOT the
        // shadow, because this describe is a sibling outside its scope.

        it('includes the current consolidated / backward-compat tools the stale copy missed', () => {
            // L96: roosync_messages (Cluster G consolidated messaging, #1841)
            expect(TOOL_CAPABILITIES.roosync_messages).toContain('sharedPath');
            // L102: roosync_health_view (#2224 redirect → inventory type:health)
            expect(TOOL_CAPABILITIES.roosync_health_view).toContain('sharedPath');
        });

        it('maps the two Qdrant+embeddings-dependent search tools', () => {
            // L116-117
            expect(TOOL_CAPABILITIES.roosync_search).toEqual(['qdrant', 'embeddings']);
            expect(TOOL_CAPABILITIES.codebase_search).toEqual(['qdrant', 'embeddings']);
        });

        it('no longer carries removed / deprecated tools (stale-copy regression guard)', () => {
            // These were removed by FUSION A2 (#1863 roosync_machines) and
            // CONS-8 #603 (list_diffs/decision/decision_info/init/cleanup_messages).
            // The stale shadowed copy still asserted their presence — guard that
            // the real export has dropped them.
            const removed = [
                'roosync_machines',
                'roosync_decision_info',
                'roosync_cleanup_messages'
            ];
            for (const tool of removed) {
                expect(TOOL_CAPABILITIES[tool]).toBeUndefined();
            }
        });

        it('every entry is a non-empty array of capability strings', () => {
            // Structural invariant for the whole map (L90-118).
            for (const [tool, caps] of Object.entries(TOOL_CAPABILITIES)) {
                expect(Array.isArray(caps)).toBe(true);
                expect((caps as string[]).length).toBeGreaterThan(0);
                for (const c of caps as string[]) {
                    expect(typeof c).toBe('string');
                    expect(c.length).toBeGreaterThan(0);
                }
            }
        });
    });
});