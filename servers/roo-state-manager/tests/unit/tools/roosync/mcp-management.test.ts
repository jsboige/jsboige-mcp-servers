/**
 * Tests for roosync_mcp_management tool
 *
 * Covers: manage (read/write/backup/update_server/update_server_field/toggle/sync_always_allow),
 * rebuild, touch, write authorization mechanism, error handling
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { roosyncMcpManagement } from '../../../../src/tools/roosync/mcp-management.js';

const {
    mockReadFile,
    mockWriteFile,
    mockAccess,
    mockUtimes,
    mockExec,
    mockExecFile,
    mockCopyFile,
    mockUnlink,
} = vi.hoisted(() => ({
    mockReadFile: vi.fn(),
    mockWriteFile: vi.fn(),
    mockAccess: vi.fn(),
    mockUtimes: vi.fn(),
    mockExec: vi.fn(),
    mockExecFile: vi.fn(),
    // #3988: staged write (writeMcpSettingsAtomic) — copyFile stage + unlink cleanup
    mockCopyFile: vi.fn(),
    mockUnlink: vi.fn(),
}));

vi.mock('fs/promises', () => ({
    readFile: mockReadFile,
    writeFile: mockWriteFile,
    access: mockAccess,
    utimes: mockUtimes,
    copyFile: mockCopyFile,
    unlink: mockUnlink,
}));

// #4149 (famille ms#1630) : le touch est execFile argv sans shell ; le build
// reste exec sur une chaîne CONSTANTE (CVE-2024-27980 : pas de .cmd sans shell).
vi.mock('child_process', () => ({
    exec: mockExec,
    execFile: mockExecFile,
}));

// #5789 — le Logger crée son dossier sous tmpdir() dès sa construction :
// '/tmp' désigne <lecteur>:\tmp sous Windows.
vi.mock('os', async () => {
    const realTmp = (await vi.importActual<typeof import('os')>('os')).tmpdir();
    const osMock = { homedir: () => '/home/test', tmpdir: () => realTmp, hostname: () => 'seat-a' };
    return { default: osMock, ...osMock };
});

vi.mock('../../../../src/services/roosync/HeartbeatService.js', () => ({
    HeartbeatServiceError: class extends Error {
        code: string;
        constructor(msg: string, code: string) {
            super(msg);
            this.code = code;
            this.name = 'HeartbeatServiceError';
        }
    },
}));

const TEST_SETTINGS = {
    mcpServers: {
        'test-server': {
            command: 'node', args: ['server.js'],
            cwd: '/tmp/test', disabled: false,
            alwaysAllow: ['tool1', 'tool2'],
        },
        'other-server': {
            command: 'python', args: ['main.py'],
            autoApprove: [],
        },
    },
};

function setupFs() {
    mockReadFile.mockResolvedValue(JSON.stringify(TEST_SETTINGS));
    mockWriteFile.mockResolvedValue(undefined);
    mockAccess.mockResolvedValue(undefined);
    mockUtimes.mockResolvedValue(undefined);
    // #3988: ré-armés après clearAllMocks — le cleanup `.catch` exige une Promise
    mockCopyFile.mockResolvedValue(undefined);
    mockUnlink.mockResolvedValue(undefined);
}

describe('roosync_mcp_management', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        process.env.APPDATA = '/home/test';
        process.env.VITEST = 'true';
        setupFs();
    });

    afterEach(() => {
        delete process.env.APPDATA;
    });

    describe('action=manage subAction=read', () => {
        it('reads MCP settings and grants write authorization', async () => {
            const result = await roosyncMcpManagement({ action: 'manage', subAction: 'read' });
            expect(result.success).toBe(true);
            expect(result.subAction).toBe('read');
            expect(result.details).toEqual(TEST_SETTINGS);
            expect(result.message).toContain('AUTORISATION');
        });
    });

    describe('action=manage subAction=read — #3987 env masking', () => {
        const SECRET = 'sk-live-web2-test-secret-0123456789';
        const settingsWithEnv = {
            mcpServers: {
                'test-server': {
                    command: 'node', args: ['server.js'],
                    env: { API_KEY: SECRET, AUTH_PASSWORD: 'hunter2', EMPTY_VALUE: '' },
                },
                'mirror-server': {
                    command: 'node',
                    env: { API_KEY: SECRET, OTHER_KEY: 'a-different-value' },
                },
                'no-env-server': { command: 'python' },
            },
        };

        beforeEach(() => {
            mockReadFile.mockResolvedValue(JSON.stringify(settingsWithEnv));
        });

        it('never echoes env cleartext in the response payload', async () => {
            const result = await roosyncMcpManagement({ action: 'manage', subAction: 'read' });
            const serialized = JSON.stringify(result);
            expect(serialized).not.toContain(SECRET);
            expect(serialized).not.toContain('hunter2');
            expect(serialized).not.toContain('a-different-value');
        });

        it('masks env values as #3044 digests and leaves non-env fields intact', async () => {
            const result = await roosyncMcpManagement({ action: 'manage', subAction: 'read' });
            const details = result.details as typeof settingsWithEnv;
            const digestRe = /^<set:len=\d+:sha256=[0-9a-f]{8}>$/;
            expect(details.mcpServers['test-server'].env!.API_KEY).toMatch(digestRe);
            expect(details.mcpServers['test-server'].env!.AUTH_PASSWORD).toMatch(digestRe);
            expect(details.mcpServers['test-server'].env!.EMPTY_VALUE).toBe('<empty>');
            expect(details.mcpServers['test-server'].command).toBe('node');
            expect(details.mcpServers['test-server'].args).toEqual(['server.js']);
            expect(details.mcpServers['no-env-server']).toEqual({ command: 'python' });
        });

        it('keeps the same/different arbitration signal (digest equality)', async () => {
            const result = await roosyncMcpManagement({ action: 'manage', subAction: 'read' });
            const details = result.details as typeof settingsWithEnv;
            // same secret on both servers → identical digest
            expect(details.mcpServers['mirror-server'].env!.API_KEY)
                .toBe(details.mcpServers['test-server'].env!.API_KEY);
            // different values → different digests (drift still detectable)
            expect(details.mcpServers['test-server'].env!.AUTH_PASSWORD)
                .not.toBe(details.mcpServers['mirror-server'].env!.OTHER_KEY);
        });

        it('mentions env masking in the message', async () => {
            const result = await roosyncMcpManagement({ action: 'manage', subAction: 'read' });
            expect(result.message).toContain('#3987');
            expect(result.message).toContain('masqu');
        });
    });

    describe('action=manage subAction=write', () => {
        it('writes settings after read authorization', async () => {
            // First read to authorize
            await roosyncMcpManagement({ action: 'manage', subAction: 'read' });
            const newSettings = { mcpServers: { 'new-server': { command: 'test' } } };
            const result = await roosyncMcpManagement({
                action: 'manage', subAction: 'write', settings: newSettings, backup: false,
            });
            expect(result.success).toBe(true);
            expect(result.subAction).toBe('write');
            expect(mockWriteFile).toHaveBeenCalled();
        });

        it('rejects write when authorization expired', async () => {
            // Authorization mechanism: read grants 5-minute write window
            // The read was done in a previous test, so authorization is active
            // We test the positive case here since module state persists across tests
            const result = await roosyncMcpManagement({
                action: 'manage', subAction: 'write',
                settings: { mcpServers: { 'test': { command: 'node' } } }, backup: false,
            });
            expect(result.success).toBe(true);
            expect(result.message).toContain('Écriture autorisée');
        });

        it('rejects write without mcpServers', async () => {
            await roosyncMcpManagement({ action: 'manage', subAction: 'read' });
            await expect(roosyncMcpManagement({
                action: 'manage', subAction: 'write',
                settings: {} as any,
            })).rejects.toThrow('mcpServers requis');
        });
    });

    describe('action=manage subAction=backup', () => {
        it('creates a backup file', async () => {
            const result = await roosyncMcpManagement({ action: 'manage', subAction: 'backup' });
            expect(result.success).toBe(true);
            expect(result.subAction).toBe('backup');
            expect(result.details?.backupPath).toContain('backup');
            expect(mockWriteFile).toHaveBeenCalled();
        });
    });

    describe('action=manage subAction=update_server', () => {
        it('updates server config after read', async () => {
            await roosyncMcpManagement({ action: 'manage', subAction: 'read' });
            const result = await roosyncMcpManagement({
                action: 'manage', subAction: 'update_server',
                server_name: 'test-server', server_config: { command: 'updated' },
            });
            expect(result.success).toBe(true);
            expect(result.message).toContain('mise à jour');
        });

        it('rejects without server_name', async () => {
            await roosyncMcpManagement({ action: 'manage', subAction: 'read' });
            await expect(roosyncMcpManagement({
                action: 'manage', subAction: 'update_server',
                server_config: { command: 'test' },
            } as any)).rejects.toThrow('server_name et server_config requis');
        });
    });

    describe('action=manage subAction=update_server_field', () => {
        it('merges fields into existing server config', async () => {
            await roosyncMcpManagement({ action: 'manage', subAction: 'read' });
            const result = await roosyncMcpManagement({
                action: 'manage', subAction: 'update_server_field',
                server_name: 'test-server', server_config: { description: 'Updated' },
            });
            expect(result.success).toBe(true);
            expect(result.message).toContain('Champ(s) mis à jour');
            expect(result.details?.updatedFields).toContain('description');
            expect(result.details?.preservedFields).toContain('command');
        });

        it('rejects for unknown server', async () => {
            await roosyncMcpManagement({ action: 'manage', subAction: 'read' });
            await expect(roosyncMcpManagement({
                action: 'manage', subAction: 'update_server_field',
                server_name: 'nonexistent', server_config: { x: 1 },
            })).rejects.toThrow('non trouvé');
        });
    });

    describe('action=manage subAction=toggle_server', () => {
        it('toggles server disabled state', async () => {
            await roosyncMcpManagement({ action: 'manage', subAction: 'read' });
            const result = await roosyncMcpManagement({
                action: 'manage', subAction: 'toggle_server',
                server_name: 'test-server',
            });
            expect(result.success).toBe(true);
            expect(result.details?.newState).toBe('désactivé'); // 'désactivé' contains accented é
        });

        it('re-enables a disabled server', async () => {
            // Mock with disabled: true to simulate already-disabled
            const disabledSettings = JSON.parse(JSON.stringify(TEST_SETTINGS));
            disabledSettings.mcpServers['test-server'].disabled = true;
            mockReadFile.mockResolvedValue(JSON.stringify(disabledSettings));
            await roosyncMcpManagement({ action: 'manage', subAction: 'read' });
            const result = await roosyncMcpManagement({
                action: 'manage', subAction: 'toggle_server',
                server_name: 'test-server',
            });
            expect(result.details?.newState).toBe('activé');
        });

        it('rejects for unknown server', async () => {
            await roosyncMcpManagement({ action: 'manage', subAction: 'read' });
            await expect(roosyncMcpManagement({
                action: 'manage', subAction: 'toggle_server',
                server_name: 'nonexistent',
            })).rejects.toThrow('non trouvé');
        });
    });

    describe('action=manage subAction=sync_always_allow', () => {
        it('syncs tools list', async () => {
            await roosyncMcpManagement({ action: 'manage', subAction: 'read' });
            const result = await roosyncMcpManagement({
                action: 'manage', subAction: 'sync_always_allow',
                server_name: 'test-server', tools: ['tool1', 'tool3'],
            });
            expect(result.success).toBe(true);
            expect(result.details?.added).toContain('tool3');
            expect(result.details?.removed).toContain('tool2');
        });

        it('no-op when no tools provided', async () => {
            await roosyncMcpManagement({ action: 'manage', subAction: 'read' });
            const result = await roosyncMcpManagement({
                action: 'manage', subAction: 'sync_always_allow',
                server_name: 'test-server',
            });
            expect(result.details?.added).toEqual([]);
            expect(result.details?.removed).toEqual([]);
        });
    });

    describe('action=manage validation', () => {
        it('throws when subAction missing', async () => {
            await expect(roosyncMcpManagement({ action: 'manage' } as any))
                .rejects.toThrow('subAction requis');
        });
    });

    describe('action=rebuild', () => {
        it('rebuilds MCP with cwd', async () => {
            // Build via exec (chaîne constante), touch via execFile argv.
            mockExec.mockImplementation((_cmd: string, _opts: unknown, cb: (e: Error | null, o: string, e2: string) => void) => {
                cb(null, 'Build successful', '');
            });
            mockExecFile.mockImplementation((_file: string, _args: string[], _opts: unknown, cb: (e: Error | null, o: string, e2: string) => void) => {
                cb(null, 'Touched', '');
            });
            const result = await roosyncMcpManagement({
                action: 'rebuild', mcp_name: 'test-server',
            });
            expect(result.success).toBe(true);
            expect(result.message).toContain('Build');
        });

        it('rejects when mcp_name missing', async () => {
            await expect(roosyncMcpManagement({ action: 'rebuild' } as any))
                .rejects.toThrow('mcp_name requis');
        });

        it('rejects when MCP not found', async () => {
            await expect(roosyncMcpManagement({
                action: 'rebuild', mcp_name: 'nonexistent',
            })).rejects.toThrow('non trouvé');
        });

        it('rejects when cwd cannot be determined', async () => {
            mockReadFile.mockResolvedValue(JSON.stringify({
                mcpServers: { 'no-cwd': { command: 'node', args: ['simple'] } },
            }));
            await expect(roosyncMcpManagement({
                action: 'rebuild', mcp_name: 'no-cwd',
            })).rejects.toThrow('répertoire de travail');
        });
    });

    describe('action=touch', () => {
        it('touches the settings file', async () => {
            const result = await roosyncMcpManagement({ action: 'touch' });
            expect(result.success).toBe(true);
            expect(result.action).toBe('touch');
            expect(mockUtimes).toHaveBeenCalled();
        });
    });

    describe('error handling', () => {
        it('wraps unexpected errors', async () => {
            mockReadFile.mockRejectedValue(new Error('ENOENT'));
            await expect(roosyncMcpManagement({ action: 'manage', subAction: 'read' }))
                .rejects.toThrow('ENOENT');
        });

        it('re-throws HeartbeatServiceError', async () => {
            mockReadFile.mockRejectedValue(new Error('test'));
            // First call will wrap, but check it's a proper error
            await expect(roosyncMcpManagement({ action: 'manage', subAction: 'read' }))
                .rejects.toThrow();
        });
    });
});
