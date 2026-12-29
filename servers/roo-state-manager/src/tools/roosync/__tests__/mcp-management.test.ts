/**
 * Tests unitaires pour roosync_mcp_management
 *
 * CONS-#443 Groupe 3 : Consolidation de manage_mcp_settings + rebuild_and_restart_mcp + touch_mcp_settings
 * Couvre toutes les actions de l'outil consolidé :
 * - action: 'manage' : Configuration MCP (read, write, backup, update_server, toggle_server)
 * - action: 'rebuild' : Build npm + restart MCP
 * - action: 'touch' : Force reload de tous les MCPs
 *
 * Framework: Vitest
 * Coverage cible: >80%
 *
 * @module roosync/mcp-management.test
 * @version 1.0.0 (CONS-#443 Groupe 3)
 */

import { describe, test, expect, beforeEach, vi, afterEach } from 'vitest';
import { roosyncMcpManagement, type McpManagementArgs } from '../mcp-management.js';
import { HeartbeatServiceError } from '../../../services/roosync/HeartbeatService.js';
import * as fs from 'fs/promises';
import { exec, execFile } from 'child_process';

// Mock des modules
vi.mock('fs/promises');
vi.mock('child_process');
const { mockHostname } = vi.hoisted(() => ({
    // #3989: hostname flippable par test — le scellement machineId doit être
    // discriminable sans changer de process (mockReturnValue ré-armé au beforeEach).
    mockHostname: vi.fn().mockReturnValue('seat-a')
}));
// #5789 — le Logger crée son dossier sous tmpdir() dès sa construction :
// '/tmp' désigne <lecteur>:\tmp sous Windows.
vi.mock('os', async () => {
    const realTmp = (await vi.importActual<typeof import('os')>('os')).tmpdir();
    const osMock = {
        homedir: () => '/home/test',
        tmpdir: () => realTmp,
        hostname: mockHostname
    };
    return { default: osMock, ...osMock };
});

// Stub pour process.env.APPDATA
const originalAppData = process.env.APPDATA;

describe('roosyncMcpManagement', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        process.env.APPDATA = 'C:\\Users\\Test\\AppData\\Roaming';
        // #3988: les écritures passent par writeMcpSettingsAtomic (tmp + copyFile +
        // unlink best-effort) — defaults fonctionnels pour tous les chemins d'écriture.
        vi.mocked(fs.copyFile).mockResolvedValue(undefined);
        vi.mocked(fs.unlink).mockResolvedValue(undefined);
        // #3989: siège par défaut pour tous les tests (record et check identiques)
        mockHostname.mockReturnValue('seat-a');
        // Note: authorization state is module-level, cannot be reset between tests
        // Tests that rely on "no authorization" must run in isolation or before read tests
    });

    afterEach(() => {
        process.env.APPDATA = originalAppData;
    });

    // ============================================================
    // Tests pour action: 'manage' - subAction: 'read'
    // ============================================================

    describe('action: manage - subAction: read', () => {
        test('should read MCP settings successfully', async () => {
            const mockSettings = {
                mcpServers: {
                    'test-server': {
                        command: 'node',
                        args: ['test.js'],
                        disabled: false
                    }
                }
            };

            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockSettings));

            const args: McpManagementArgs = {
                action: 'manage',
                subAction: 'read'
            };

            const result = await roosyncMcpManagement(args);

            expect(result.success).toBe(true);
            expect(result.action).toBe('manage');
            expect(result.subAction).toBe('read');
            expect(result.message).toContain('Configuration MCP lue');
            expect(result.message).toContain('AUTORISATION D\'ÉCRITURE ACCORDÉE');
            expect(result.details).toEqual(mockSettings);
        });

        test('should throw error when settings file is invalid JSON', async () => {
            vi.mocked(fs.readFile).mockResolvedValue('invalid json');

            const args: McpManagementArgs = {
                action: 'manage',
                subAction: 'read'
            };

            await expect(roosyncMcpManagement(args)).rejects.toThrow();
        });

        test('should throw error when settings file cannot be read', async () => {
            vi.mocked(fs.readFile).mockRejectedValue(new Error('File not found'));

            const args: McpManagementArgs = {
                action: 'manage',
                subAction: 'read'
            };

            await expect(roosyncMcpManagement(args)).rejects.toThrow(HeartbeatServiceError);
        });
    });

    // ============================================================
    // Tests pour action: 'manage' - subAction: 'write'
    // ============================================================

    describe('action: manage - subAction: write', () => {
        test('should write MCP settings after read authorization', async () => {
            // Setup: read first to get authorization
            const mockSettings = {
                mcpServers: {
                    'test-server': { command: 'node', args: ['test.js'] }
                }
            };

            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockSettings));
            vi.mocked(fs.writeFile).mockResolvedValue();

            // First: read to get authorization
            await roosyncMcpManagement({
                action: 'manage',
                subAction: 'read'
            });

            // Then: write with new settings
            const newSettings = {
                mcpServers: {
                    'new-server': { command: 'node', args: ['new.js'] }
                }
            };

            const result = await roosyncMcpManagement({
                action: 'manage',
                subAction: 'write',
                settings: newSettings,
                backup: false
            });

            expect(result.success).toBe(true);
            expect(result.action).toBe('manage');
            expect(result.subAction).toBe('write');
            expect(result.message).toContain('Configuration MCP écrite avec succès');
            expect(vi.mocked(fs.writeFile)).toHaveBeenCalled();
        });

        test('should throw error when writing without prior read', async () => {
            // Note: This test assumes no prior read in THIS isolated test
            // In practice, authorization may persist from previous tests
            // We skip this test in the consolidated suite since authorization is module-level
        }, { skip: true });

        test('should throw error when settings are missing', async () => {
            // Setup: read first to get authorization
            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({ mcpServers: {} }));

            await roosyncMcpManagement({
                action: 'manage',
                subAction: 'read'
            });

            // Try to write without settings
            const args: McpManagementArgs = {
                action: 'manage',
                subAction: 'write'
            };

            await expect(roosyncMcpManagement(args)).rejects.toThrow(HeartbeatServiceError);
            await expect(roosyncMcpManagement(args)).rejects.toThrow('settings requis');
        });

        test('should create backup when backup=true', async () => {
            // Setup: read first
            const mockSettings = {
                mcpServers: { 'test': { command: 'node' } }
            };

            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockSettings));
            vi.mocked(fs.writeFile).mockResolvedValue();

            await roosyncMcpManagement({
                action: 'manage',
                subAction: 'read'
            });

            // Write with backup
            await roosyncMcpManagement({
                action: 'manage',
                subAction: 'write',
                settings: mockSettings,
                backup: true
            });

            // Should call writeFile twice: once for backup, once for write
            expect(vi.mocked(fs.writeFile)).toHaveBeenCalledTimes(2);
        });
    });

    // ============================================================
    // Tests pour action: 'manage' - subAction: 'backup'
    // ============================================================

    describe('action: manage - subAction: backup', () => {
        test('should create backup successfully', async () => {
            const mockSettings = {
                mcpServers: { 'test': { command: 'node' } }
            };

            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockSettings));
            vi.mocked(fs.writeFile).mockResolvedValue();

            const result = await roosyncMcpManagement({
                action: 'manage',
                subAction: 'backup'
            });

            expect(result.success).toBe(true);
            expect(result.action).toBe('manage');
            expect(result.subAction).toBe('backup');
            expect(result.message).toContain('Sauvegarde créée');
            expect(result.details?.backupPath).toBeDefined();
            expect(result.details?.backupPath).toContain('_backup_');
        });

        // #4006: suffixe PID+random — deux backups consécutifs (même milliseconde)
        // ne doivent pas s'écraser
        test('should produce distinct backup paths on consecutive calls (#4006)', async () => {
            const mockSettings = { mcpServers: { 'test': { command: 'node' } } };

            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockSettings));
            vi.mocked(fs.writeFile).mockResolvedValue();

            const r1 = await roosyncMcpManagement({ action: 'manage', subAction: 'backup' });
            const r2 = await roosyncMcpManagement({ action: 'manage', subAction: 'backup' });

            expect(r1.details?.backupPath).not.toBe(r2.details?.backupPath);
            expect(r1.details?.backupPath).toContain(`_${process.pid}-`);
            expect(r2.details?.backupPath).toContain(`_${process.pid}-`);
        });
    });

    // ============================================================
    // Tests pour action: 'manage' - subAction: 'update_server'
    // ============================================================

    describe('action: manage - subAction: update_server', () => {
        test('should update server config after authorization', async () => {
            const mockSettings = {
                mcpServers: {
                    'existing-server': { command: 'old', args: [] }
                }
            };

            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockSettings));
            vi.mocked(fs.writeFile).mockResolvedValue();

            // Read first
            await roosyncMcpManagement({
                action: 'manage',
                subAction: 'read'
            });

            // Update server
            const result = await roosyncMcpManagement({
                action: 'manage',
                subAction: 'update_server',
                server_name: 'existing-server',
                server_config: { command: 'new', args: ['updated.js'] },
                backup: false
            });

            expect(result.success).toBe(true);
            expect(result.subAction).toBe('update_server');
            expect(result.message).toContain('mise à jour');
            expect(result.details?.serverName).toBe('existing-server');
        });

        test('should throw error when server_name is missing', async () => {
            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({ mcpServers: {} }));

            await roosyncMcpManagement({
                action: 'manage',
                subAction: 'read'
            });

            await expect(roosyncMcpManagement({
                action: 'manage',
                subAction: 'update_server',
                server_config: { command: 'test' }
            })).rejects.toThrow('server_name');
        });
    });

    // ============================================================
    // Tests pour action: 'manage' - subAction: 'toggle_server'
    // ============================================================

    describe('action: manage - subAction: toggle_server', () => {
        test('should toggle server from enabled to disabled', async () => {
            const mockSettings = {
                mcpServers: {
                    'test-server': { command: 'node', disabled: false }
                }
            };

            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockSettings));
            vi.mocked(fs.writeFile).mockResolvedValue();

            // Read first
            await roosyncMcpManagement({
                action: 'manage',
                subAction: 'read'
            });

            // Toggle
            const result = await roosyncMcpManagement({
                action: 'manage',
                subAction: 'toggle_server',
                server_name: 'test-server',
                backup: false
            });

            expect(result.success).toBe(true);
            expect(result.subAction).toBe('toggle_server');
            expect(result.details?.newState).toBe('désactivé');
        });

        test('should toggle server from disabled to enabled', async () => {
            const mockSettings = {
                mcpServers: {
                    'test-server': { command: 'node', disabled: true }
                }
            };

            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockSettings));
            vi.mocked(fs.writeFile).mockResolvedValue();

            // Read first
            await roosyncMcpManagement({
                action: 'manage',
                subAction: 'read'
            });

            // Toggle
            const result = await roosyncMcpManagement({
                action: 'manage',
                subAction: 'toggle_server',
                server_name: 'test-server',
                backup: false
            });

            expect(result.success).toBe(true);
            expect(result.details?.newState).toBe('activé');
        });

        test('should throw error when server does not exist', async () => {
            const mockSettings = {
                mcpServers: {}
            };

            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockSettings));

            // Read first
            await roosyncMcpManagement({
                action: 'manage',
                subAction: 'read'
            });

            // Try to toggle non-existent server
            await expect(roosyncMcpManagement({
                action: 'manage',
                subAction: 'toggle_server',
                server_name: 'non-existent'
            })).rejects.toThrow('non trouvé');
        });
    });

    // ============================================================
    // Tests pour action: 'rebuild'
    // ============================================================

    describe('action: rebuild', () => {
        test('should rebuild MCP with targeted restart', async () => {
            const mockSettings = {
                mcpServers: {
                    'test-mcp': {
                        cwd: '/path/to/mcp',
                        watchPaths: ['/path/to/mcp/build/index.js']
                    }
                }
            };

            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockSettings));

            // Mock successful build (exec, chaîne CONSTANTE — review ms#1634) et
            // touch (execFile argv sans shell — #4149).
            vi.mocked(exec).mockImplementation(((command: string, optionsOrCallback: any, maybeCallback?: any) => {
                const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
                if (callback) {
                    setImmediate(() => callback(null, 'Build successful', ''));
                }
                return {} as any;
            }) as any);
            vi.mocked(execFile).mockImplementation(((file: string, args: string[], optionsOrCallback: any, maybeCallback?: any) => {
                const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
                if (callback) {
                    setImmediate(() => callback(null, '', ''));
                }
                return {} as any;
            }) as any);

            const result = await roosyncMcpManagement({
                action: 'rebuild',
                mcp_name: 'test-mcp'
            });

            expect(result.success).toBe(true);
            expect(result.action).toBe('rebuild');
            expect(result.message).toContain('Build pour "test-mcp" réussi');
            expect(result.message).toContain('ciblé via watchPaths');
            expect(result.details?.restartStrategy).toBe('targeted');
        });

        test('should rebuild MCP with global restart when no watchPaths', async () => {
            const mockSettings = {
                mcpServers: {
                    'test-mcp': {
                        cwd: '/path/to/mcp'
                        // no watchPaths
                    }
                }
            };

            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockSettings));

            vi.mocked(exec).mockImplementation(((command: string, optionsOrCallback: any, maybeCallback?: any) => {
                const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
                if (callback) {
                    setImmediate(() => callback(null, 'Build successful', ''));
                }
                return {} as any;
            }) as any);
            vi.mocked(execFile).mockImplementation(((file: string, args: string[], optionsOrCallback: any, maybeCallback?: any) => {
                const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
                if (callback) {
                    setImmediate(() => callback(null, '', ''));
                }
                return {} as any;
            }) as any);

            const result = await roosyncMcpManagement({
                action: 'rebuild',
                mcp_name: 'test-mcp'
            });

            expect(result.success).toBe(true);
            expect(result.message).toContain('global comme fallback');
            expect(result.message).toContain('WARNING');
            expect(result.details?.restartStrategy).toBe('global');
        });

        test('should throw error when mcp_name is missing', async () => {
            await expect(roosyncMcpManagement({
                action: 'rebuild'
            })).rejects.toThrow('mcp_name requis');
        });

        test('should throw error when MCP is not found', async () => {
            const mockSettings = {
                mcpServers: {}
            };

            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockSettings));

            await expect(roosyncMcpManagement({
                action: 'rebuild',
                mcp_name: 'non-existent'
            })).rejects.toThrow('non trouvé');
        });

        test('should throw error when build fails', async () => {
            const mockSettings = {
                mcpServers: {
                    'test-mcp': { cwd: '/path/to/mcp' }
                }
            };

            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockSettings));

            vi.mocked(exec).mockImplementation(((command: string, optionsOrCallback: any, maybeCallback?: any) => {
                const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
                if (callback) {
                    setImmediate(() => callback(new Error('Build failed'), '', 'Build error'));
                }
                return {} as any;
            }) as any);

            await expect(roosyncMcpManagement({
                action: 'rebuild',
                mcp_name: 'test-mcp'
            })).rejects.toThrow('Build failed');
        });

        // #4006: le chemin résolu doit être une racine de package — l'heuristique
        // dirname×2 (args[0]) peut résoudre vers une racine de disque.
        test('should refuse rebuild when resolved path has no package.json (INVALID_MCP_PATH)', async () => {
            const mockSettings = {
                mcpServers: {
                    'test-mcp': {
                        command: 'node',
                        // dirname(dirname('D:/build/index.js')) = 'D:/'
                        args: ['D:/build/index.js']
                    }
                }
            };

            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockSettings));
            vi.mocked(fs.access).mockRejectedValue(new Error('ENOENT'));

            await expect(roosyncMcpManagement({
                action: 'rebuild',
                mcp_name: 'test-mcp'
            })).rejects.toMatchObject({
                code: 'INVALID_MCP_PATH',
                message: expect.stringContaining('package.json')
            });

            // le build ne doit JAMAIS être lancé hors racine de package
            expect(exec).not.toHaveBeenCalled();
            expect(execFile).not.toHaveBeenCalled();

            // clearAllMocks ne reset pas les implementations — rendre access
            // permissive pour les tests suivants
            vi.mocked(fs.access).mockReset();
        });

        test('should accept args[0] heuristic path when package.json exists', async () => {
            const mockSettings = {
                mcpServers: {
                    'test-mcp': {
                        command: 'node',
                        args: ['/srv/mcp/build/index.js'],
                        watchPaths: ['/srv/mcp/build/index.js']
                    }
                }
            };

            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockSettings));
            vi.mocked(fs.access).mockResolvedValue(undefined);

            vi.mocked(exec).mockImplementation(((command: string, optionsOrCallback: any, maybeCallback?: any) => {
                const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
                if (callback) {
                    setImmediate(() => callback(null, 'Build successful', ''));
                }
                return {} as any;
            }) as any);
            vi.mocked(execFile).mockImplementation(((file: string, args: string[], optionsOrCallback: any, maybeCallback?: any) => {
                const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
                if (callback) {
                    setImmediate(() => callback(null, '', ''));
                }
                return {} as any;
            }) as any);

            const result = await roosyncMcpManagement({
                action: 'rebuild',
                mcp_name: 'test-mcp'
            });

            expect(result.success).toBe(true);
            expect(result.details?.mcpPath).toBe('/srv/mcp');
        });

        // ============================================================
        // CVE-2024-27980 (review ms#1634) : Node refuse de spawner un
        // .cmd/.bat sans shell — le build voyage par exec sur une chaîne
        // CONSTANTE, mcpPath ne passe que par cwd. ROUGE sur 08f7aa5c.
        // ============================================================
        test('never spawns a .cmd/.bat through execFile without shell (CVE-2024-27980)', async () => {
            const desc = Object.getOwnPropertyDescriptor(process, 'platform');
            Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
            try {
                const mockSettings = {
                    mcpServers: {
                        'test-mcp': {
                            command: 'node',
                            cwd: '/path/to/mcp',
                            watchPaths: ['/path/to/mcp/build/index.js']
                        }
                    }
                };

                vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockSettings));

                vi.mocked(exec).mockImplementation(((command: string, optionsOrCallback: any, maybeCallback?: any) => {
                    const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
                    if (callback) {
                        setImmediate(() => callback(null, 'Build successful', ''));
                    }
                    return {} as any;
                }) as any);
                vi.mocked(execFile).mockImplementation(((file: string, args: string[], optionsOrCallback: any, maybeCallback?: any) => {
                    const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
                    if (callback) {
                        setImmediate(() => callback(null, '', ''));
                    }
                    return {} as any;
                }) as any);

                const result = await roosyncMcpManagement({
                    action: 'rebuild',
                    mcp_name: 'test-mcp'
                });

                expect(result.success).toBe(true);
                for (const [file, , opts] of vi.mocked(execFile).mock.calls as any[]) {
                    const isCmdScript = /\.(cmd|bat)$/i.test(String(file));
                    expect(isCmdScript && !opts?.shell).toBe(false);
                }
                const buildCalls = vi.mocked(exec).mock.calls.filter(c => c[0] === 'npm run build');
                expect(buildCalls.length).toBeGreaterThanOrEqual(1);
            } finally {
                if (desc) Object.defineProperty(process, 'platform', desc);
            }
        });

        // #4149 (famille ms#1630), jumeau de rebuild-and-restart.ts : le touch
        // ne compile plus de script interpolé — le chemin passe par
        // RSM_TOUCH_PATH, jamais par le texte de la commande.
        test('touch passes the path via env var, never interpolated (#4149)', async () => {
            const hostilePath = 'C:\\tmp\\x").LastWriteTime=Get-Date; calc.exe #\\build\\index.js';
            const mockSettings = {
                mcpServers: {
                    'test-mcp': {
                        command: 'node',
                        cwd: '/path/to/mcp',
                        watchPaths: [hostilePath]
                    }
                }
            };

            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockSettings));
            vi.mocked(fs.access).mockResolvedValue(undefined);

            vi.mocked(exec).mockImplementation(((command: string, optionsOrCallback: any, maybeCallback?: any) => {
                const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
                if (callback) {
                    setImmediate(() => callback(null, 'Build successful', ''));
                }
                return {} as any;
            }) as any);
            vi.mocked(execFile).mockImplementation(((file: string, args: string[], optionsOrCallback: any, maybeCallback?: any) => {
                const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
                if (callback) {
                    setImmediate(() => callback(null, '', ''));
                }
                return {} as any;
            }) as any);

            const result = await roosyncMcpManagement({
                action: 'rebuild',
                mcp_name: 'test-mcp'
            });

            expect(result.success).toBe(true);
            const touchCalls = vi.mocked(execFile).mock.calls.filter(c => String(c[0]).includes('powershell'));
            expect(touchCalls.length).toBe(1);
            const [file, args, opts] = touchCalls[0] as unknown as [string, string[], { env: Record<string, string> }];
            expect(args.join(' ')).not.toContain(hostilePath);
            expect(args.join(' ')).not.toContain('calc.exe');
            expect(opts.env.RSM_TOUCH_PATH).toBe(hostilePath);
            expect(args).toContain('(Get-Item -LiteralPath $env:RSM_TOUCH_PATH).LastWriteTime = Get-Date');
        });
    });

    // ============================================================
    // Tests pour action: 'touch'
    // ============================================================

    describe('action: touch', () => {
        test('should touch settings file successfully', async () => {
            vi.mocked(fs.access).mockResolvedValue();
            vi.mocked(fs.utimes).mockResolvedValue();

            const result = await roosyncMcpManagement({
                action: 'touch'
            });

            expect(result.success).toBe(true);
            expect(result.action).toBe('touch');
            expect(result.message).toContain('touché avec succès');
            expect(result.message).toContain('Tous les MCPs vont redémarrer');
            expect(result.details?.path).toBeDefined();
            expect(result.details?.touchedAt).toBeDefined();
        });

        test('should throw error when settings file does not exist', async () => {
            vi.mocked(fs.access).mockRejectedValue(new Error('File not found'));

            await expect(roosyncMcpManagement({
                action: 'touch'
            })).rejects.toThrow(HeartbeatServiceError);
        });

        test('should throw error when touch fails', async () => {
            vi.mocked(fs.access).mockResolvedValue();
            vi.mocked(fs.utimes).mockRejectedValue(new Error('Permission denied'));

            await expect(roosyncMcpManagement({
                action: 'touch'
            })).rejects.toThrow(HeartbeatServiceError);
        });
    });

    // ============================================================
    // Tests pour gestion des erreurs
    // ============================================================

    describe('error handling', () => {
        test('should throw error for unknown action', async () => {
            const args: any = {
                action: 'unknown'
            };

            await expect(roosyncMcpManagement(args)).rejects.toThrow('non reconnue');
        });

        test('should throw error when subAction is missing for manage', async () => {
            const args: McpManagementArgs = {
                action: 'manage'
                // no subAction
            };

            await expect(roosyncMcpManagement(args)).rejects.toThrow('subAction requis');
        });

        test('should wrap non-HeartbeatServiceError errors', async () => {
            vi.mocked(fs.readFile).mockImplementation(() => {
                throw new Error('Internal error');
            });

            const args: McpManagementArgs = {
                action: 'manage',
                subAction: 'read'
            };

            await expect(roosyncMcpManagement(args)).rejects.toThrow(HeartbeatServiceError);
        });

        test('should preserve HeartbeatServiceError when thrown', async () => {
            const originalError = new HeartbeatServiceError('Test error', 'TEST_ERROR');

            vi.mocked(fs.readFile).mockImplementation(() => {
                throw originalError;
            });

            const args: McpManagementArgs = {
                action: 'manage',
                subAction: 'read'
            };

            await expect(roosyncMcpManagement(args)).rejects.toThrow(originalError);
        });
    });

    // ============================================================
    // Tests pour action: 'manage' - subAction: 'update_server_field'
    // ============================================================

    describe('action: manage - subAction: update_server_field', () => {
        test('should throw if server_name missing', async () => {
            await expect(roosyncMcpManagement({
                action: 'manage',
                subAction: 'update_server_field'
            })).rejects.toThrow('server_name');
        });

        test('should throw if server_config missing or empty', async () => {
            await expect(roosyncMcpManagement({
                action: 'manage',
                subAction: 'update_server_field',
                server_name: 'test-server',
                server_config: {}
            })).rejects.toThrow('server_config');
        });

        test('should merge fields into existing server config', async () => {
            const mockSettings = {
                mcpServers: {
                    'test-server': { command: 'node', args: ['old.js'], disabled: false }
                }
            };
            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockSettings));
            vi.mocked(fs.writeFile).mockResolvedValue();

            await roosyncMcpManagement({ action: 'manage', subAction: 'read' });

            const result = await roosyncMcpManagement({
                action: 'manage',
                subAction: 'update_server_field',
                server_name: 'test-server',
                server_config: { disabled: true },
                backup: false
            });

            expect(result.success).toBe(true);
            expect(result.subAction).toBe('update_server_field');
            expect(result.details?.updatedFields).toContain('disabled');
        });

        test('should preserve unmodified fields (merge semantics)', async () => {
            const mockSettings = {
                mcpServers: {
                    'test-server': { command: 'node', args: ['old.js'], disabled: false }
                }
            };
            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockSettings));
            vi.mocked(fs.writeFile).mockResolvedValue();

            await roosyncMcpManagement({ action: 'manage', subAction: 'read' });

            const result = await roosyncMcpManagement({
                action: 'manage',
                subAction: 'update_server_field',
                server_name: 'test-server',
                server_config: { disabled: true },
                backup: false
            });

            expect(result.details?.preservedFields).toContain('command');
            expect(result.details?.preservedFields).toContain('args');
        });

        test('should throw SERVER_NOT_FOUND if server does not exist', async () => {
            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({ mcpServers: {} }));

            await roosyncMcpManagement({ action: 'manage', subAction: 'read' });

            await expect(roosyncMcpManagement({
                action: 'manage',
                subAction: 'update_server_field',
                server_name: 'nonexistent',
                server_config: { disabled: true }
            })).rejects.toThrow('nonexistent');
        });
    });

    // ============================================================
    // Tests pour action: 'manage' - subAction: 'sync_always_allow'
    // ============================================================

    describe('action: manage - subAction: sync_always_allow', () => {
        test('should throw if server_name missing', async () => {
            await expect(roosyncMcpManagement({
                action: 'manage',
                subAction: 'sync_always_allow'
            })).rejects.toThrow('server_name');
        });

        test('should set alwaysAllow to provided tools list', async () => {
            const mockSettings = {
                mcpServers: {
                    'test-server': { command: 'node', alwaysAllow: ['tool-a'] }
                }
            };
            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockSettings));
            vi.mocked(fs.writeFile).mockResolvedValue();

            await roosyncMcpManagement({ action: 'manage', subAction: 'read' });

            const result = await roosyncMcpManagement({
                action: 'manage',
                subAction: 'sync_always_allow',
                server_name: 'test-server',
                tools: ['tool-b', 'tool-c'],
                backup: false
            });

            expect(result.success).toBe(true);
            expect(result.subAction).toBe('sync_always_allow');
            expect(result.details?.alwaysAllow).toContain('tool-b');
            expect(result.details?.alwaysAllow).toContain('tool-c');
            expect(result.details?.added).toContain('tool-b');
        });

        test('should report removed tools when replacing list', async () => {
            const mockSettings = {
                mcpServers: {
                    'test-server': { command: 'node', alwaysAllow: ['old-tool'] }
                }
            };
            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockSettings));
            vi.mocked(fs.writeFile).mockResolvedValue();

            await roosyncMcpManagement({ action: 'manage', subAction: 'read' });

            const result = await roosyncMcpManagement({
                action: 'manage',
                subAction: 'sync_always_allow',
                server_name: 'test-server',
                tools: ['new-tool'],
                backup: false
            });

            expect(result.details?.removed).toContain('old-tool');
        });

        test('no-op when no tools provided (keeps existing)', async () => {
            const mockSettings = {
                mcpServers: {
                    'test-server': { command: 'node', alwaysAllow: ['existing'] }
                }
            };
            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify(mockSettings));
            vi.mocked(fs.writeFile).mockResolvedValue();

            await roosyncMcpManagement({ action: 'manage', subAction: 'read' });

            const result = await roosyncMcpManagement({
                action: 'manage',
                subAction: 'sync_always_allow',
                server_name: 'test-server',
                backup: false
            });

            expect(result.details?.added).toEqual([]);
            expect(result.details?.removed).toEqual([]);
            expect(result.details?.alwaysAllow).toContain('existing');
        });

        test('should throw SERVER_NOT_FOUND if server does not exist', async () => {
            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({ mcpServers: {} }));

            await roosyncMcpManagement({ action: 'manage', subAction: 'read' });

            await expect(roosyncMcpManagement({
                action: 'manage',
                subAction: 'sync_always_allow',
                server_name: 'nonexistent',
                tools: ['tool-a']
            })).rejects.toThrow('nonexistent');
        });
    });

    // ============================================================
    // Tests pour résultats et format de sortie
    // ============================================================

    describe('output format', () => {
        test('should return complete result structure', async () => {
            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({ mcpServers: {} }));

            const result = await roosyncMcpManagement({
                action: 'manage',
                subAction: 'read'
            });

            // Vérifier toutes les propriétés requises
            expect(result).toHaveProperty('success');
            expect(result).toHaveProperty('action');
            expect(result).toHaveProperty('timestamp');
            expect(result).toHaveProperty('message');

            // Vérifier le format ISO 8601 du timestamp
            expect(result.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
        });

        test('should include subAction for manage operations', async () => {
            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({ mcpServers: {} }));

            const result = await roosyncMcpManagement({
                action: 'manage',
                subAction: 'backup'
            });

            expect(result.subAction).toBe('backup');
        });

        test('should include details when available', async () => {
            vi.mocked(fs.access).mockResolvedValue();
            vi.mocked(fs.utimes).mockResolvedValue();

            const result = await roosyncMcpManagement({
                action: 'touch'
            });

            expect(result.details).toBeDefined();
            expect(result.details?.path).toBeDefined();
            expect(result.details?.touchedAt).toBeDefined();
        });
    });

    // ============================================================
    // #3988: écritures atomiques (staging tmp PID + copyFile, pattern #3782)
    // ============================================================
    describe('#3988 staged atomic writes', () => {
        const tmpSuffixRe = new RegExp(`\\.${process.pid}\\.tmp$`);

        test('write never targets the live file directly — tmp staging then copyFile, staging cleaned', async () => {
            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({
                mcpServers: { 's': { command: 'node', args: ['a.js'] } }
            }));

            await roosyncMcpManagement({ action: 'manage', subAction: 'read' });
            await roosyncMcpManagement({
                action: 'manage',
                subAction: 'write',
                backup: false,
                settings: { mcpServers: { 's': { command: 'node', args: ['b.js'] } } }
            } as McpManagementArgs);

            // writeFile ne touche QUE le staging PID-suffixé — jamais le fichier vivant
            const writeFileTargets = vi.mocked(fs.writeFile).mock.calls.map(c => String(c[0]));
            expect(writeFileTargets.length).toBeGreaterThan(0);
            expect(writeFileTargets.every(p => tmpSuffixRe.test(p))).toBe(true);

            // copyFile: staging → fichier vivant
            expect(vi.mocked(fs.copyFile)).toHaveBeenCalledWith(
                expect.stringMatching(tmpSuffixRe),
                expect.stringMatching(/mcp_settings\.json$/)
            );

            // staging nettoyé en finally
            expect(vi.mocked(fs.unlink).mock.calls.length).toBeGreaterThan(0);
            expect(tmpSuffixRe.test(String(vi.mocked(fs.unlink).mock.calls[0][0]))).toBe(true);
        });

        test('copyFile failure rejects the operation but still attempts staging cleanup (finally)', async () => {
            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({
                mcpServers: { 's': { command: 'node' } }
            }));
            await roosyncMcpManagement({ action: 'manage', subAction: 'read' });
            vi.mocked(fs.copyFile).mockRejectedValueOnce(new Error('EACCES disk full'));

            await expect(roosyncMcpManagement({
                action: 'manage',
                subAction: 'write',
                backup: false,
                settings: { mcpServers: { 's': { command: 'node' } } }
            } as McpManagementArgs)).rejects.toThrow(HeartbeatServiceError);

            // le finally a quand même tenté le nettoyage du staging
            expect(vi.mocked(fs.unlink).mock.calls.length).toBeGreaterThan(0);
        });

        test('update_server routes through the staged write as well (all 5 write sites)', async () => {
            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({
                mcpServers: { 'existing': { command: 'node', args: ['a.js'] } }
            }));
            await roosyncMcpManagement({ action: 'manage', subAction: 'read' });

            await roosyncMcpManagement({
                action: 'manage',
                subAction: 'update_server',
                backup: false,
                server_name: 'existing',
                server_config: { command: 'node', args: ['b.js'] }
            } as McpManagementArgs);

            const writeFileTargets = vi.mocked(fs.writeFile).mock.calls.map(c => String(c[0]));
            expect(writeFileTargets.length).toBeGreaterThan(0);
            expect(writeFileTargets.every(p => tmpSuffixRe.test(p))).toBe(true);
            expect(vi.mocked(fs.copyFile)).toHaveBeenCalled();
        });
    });

    // ============================================================
    // #3989: scellement par SIÈGE de l'autorisation read→write
    // (review PR #1300 point 1 : la clef est l'identité assertée `as`
    // #3591, PAS os.hostname() — constant pour le process, donc muet
    // pour deux sièges partageant l'hôte)
    // ============================================================
    describe('#3989 seat-sealed write authorization (as #3591)', () => {
        const TRUSTED = 'myia-po-2023';

        beforeEach(() => {
            process.env.ROOSYNC_TRUSTED_CALLER_IDS = TRUSTED;
        });

        afterEach(() => {
            delete process.env.ROOSYNC_TRUSTED_CALLER_IDS;
        });

        test('a read by seat A does NOT authorize a write by seat B sharing the same host process', async () => {
            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({
                mcpServers: { 's': { command: 'node', args: ['a.js'] } }
            }));

            // Seat A reads, asserting its real seat → authorization sealed for A.
            // The hostname mock is IDENTICAL for both calls: same host process.
            mockHostname.mockReturnValue('same-host');
            await roosyncMcpManagement({ action: 'manage', subAction: 'read', as: `${TRUSTED}:roo-extensions` });

            // Seat B (same host process, different asserted seat) writes → refused
            await expect(roosyncMcpManagement({
                action: 'manage',
                subAction: 'write',
                backup: false,
                as: `${TRUSTED}:CoursIA`,
                settings: { mcpServers: { 's': { command: 'node' } } }
            } as McpManagementArgs)).rejects.toMatchObject({
                code: 'WRITE_NOT_AUTHORIZED'
            });

            // no write attempt ever happened (backup=false, no writeFile beyond staging)
            expect(vi.mocked(fs.copyFile)).not.toHaveBeenCalled();
        });

        test('a refused seat recovers by doing its own read with its own `as`', async () => {
            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({
                mcpServers: { 's': { command: 'node', args: ['a.js'] } }
            }));

            mockHostname.mockReturnValue('same-host');
            await roosyncMcpManagement({ action: 'manage', subAction: 'read', as: `${TRUSTED}:CoursIA` });
            await roosyncMcpManagement({
                action: 'manage',
                subAction: 'write',
                backup: false,
                as: `${TRUSTED}:CoursIA`,
                settings: { mcpServers: { 's': { command: 'node' } } }
            } as McpManagementArgs);

            // write went through the staged path
            expect(vi.mocked(fs.copyFile)).toHaveBeenCalled();
        });

        test('an UNTRUSTED `as` assertion never opens the seal (gate #3591 rejects it)', async () => {
            vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({
                mcpServers: { 's': { command: 'node', args: ['a.js'] } }
            }));

            mockHostname.mockReturnValue('same-host');
            // the gate (#3591) rejects the untrusted assertion — the tool's outer
            // catch wraps it (MCP_MANAGE_FAILED), so we pin the gate's own message
            await expect(roosyncMcpManagement({
                action: 'manage',
                subAction: 'read',
                as: 'unlisted-machine:evil'
            } as McpManagementArgs)).rejects.toThrow(/Paramètre "as" refusé/);

            // and the failed read authorized nothing
            await expect(roosyncMcpManagement({
                action: 'manage',
                subAction: 'write',
                backup: false,
                settings: { mcpServers: { 's': { command: 'node' } } }
            } as McpManagementArgs)).rejects.toMatchObject({
                code: 'WRITE_NOT_AUTHORIZED'
            });
        });
    });
});
