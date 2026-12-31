/**
 * #6040 B — la livraison d'une pièce de clé porte une durée de vie.
 *
 * Avant le fix : `destruct_after` seul ne faisait RIEN (la durée de vie était
 * ignorée sans `auto_destruct`) et rien n'imposait de durée de vie à une
 * livraison de clé — la pièce restait dans le store pour toujours, lisible par
 * tout siège qui y a accès (#6040).
 *
 * Après le fix :
 *   - une pièce dont le NOM annonce une clé part avec une durée de vie (7 jours
 *     par défaut, ou celle que l'expéditeur demande) ;
 *   - la destruction À LA LECTURE est désactivée pour cette livraison : le
 *     destinataire marque le message lu AVANT de récupérer la pièce — une
 *     destruction à la lecture perdrait la clé.
 *
 * Scaffold calqué sur messages-reply-attachments.test.ts (vrai send.ts,
 * services mockés).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const {
    mockGetMessageManager,
    mockGetLocalFullId,
    mockGetRooSyncService,
    mockGetSharedStatePath,
    mockSendMessage,
    mockGetMessage,
    mockUpdateMessageAttachments,
    mockRegisterHeartbeat,
    mockRecordActivity,
    mockUploadAttachment,
} = vi.hoisted(() => ({
    mockGetMessageManager: vi.fn(),
    mockGetLocalFullId: vi.fn(() => 'myia-po-2024:roo-extensions'),
    mockGetRooSyncService: vi.fn(),
    mockGetSharedStatePath: vi.fn(() => '/tmp/shared'),
    mockSendMessage: vi.fn(),
    mockGetMessage: vi.fn(),
    mockUpdateMessageAttachments: vi.fn(),
    mockRegisterHeartbeat: vi.fn(() => Promise.resolve()),
    mockRecordActivity: vi.fn(),
    mockUploadAttachment: vi.fn(),
}));

vi.mock('../../../../src/services/MessageManager.js', () => ({
    getMessageManager: mockGetMessageManager,
    MessageManagerError: class extends Error {
        code: string;
        constructor(msg: string, code: string) {
            super(msg);
            this.code = code;
            this.name = 'MessageManagerError';
        }
    },
    MessageManagerErrorCode: {
        INVALID_MESSAGE_FORMAT: 'INVALID_MESSAGE_FORMAT',
        INVALID_RECIPIENT: 'INVALID_RECIPIENT',
    },
}));

vi.mock('../../../../src/services/roosync/AttachmentManager.js', () => ({
    AttachmentManager: class {
        constructor(_sharedStatePath: string) {}
        uploadAttachment(...args: unknown[]) { return mockUploadAttachment(...args); }
    },
}));

vi.mock('../../../../src/utils/message-helpers.js', () => {
    const helpers: Record<string, unknown> = {
        getLocalMachineId: vi.fn(() => 'myia-po-2024'),
        getLocalFullId: mockGetLocalFullId,
        getLocalWorkspaceId: vi.fn(() => 'roo-extensions'),
        formatDate: vi.fn((d: string) => d?.substring(0, 10) || ''),
        formatDateFull: vi.fn((d: string) => d || ''),
        getPriorityIcon: vi.fn(() => '📌'),
        getStatusIcon: vi.fn(() => ''),
        parseMachineWorkspace: vi.fn((id: string) => {
            const idx = id.indexOf(':');
            if (idx === -1) return { machineId: id };
            return { machineId: id.substring(0, idx), workspaceId: id.substring(idx + 1) };
        }),
    };
    return {
        ...helpers,
        resolveCallerIdentity: vi.fn((as?: string) => {
            if (!as) {
                return {
                    machineId: (helpers.getLocalMachineId as () => string)(),
                    workspaceId: (helpers.getLocalWorkspaceId as () => string)(),
                    fullId: (helpers.getLocalFullId as () => string)(),
                };
            }
            const idx = as.indexOf(':');
            return idx === -1
                ? { machineId: as, workspaceId: undefined, fullId: as }
                : { machineId: as.substring(0, idx), workspaceId: as.substring(idx + 1), fullId: as };
        }),
    };
});

vi.mock('../../../../src/services/lazy-roosync.js', () => ({
    getRooSyncService: mockGetRooSyncService,
}));

vi.mock('../../../../src/utils/shared-state-path.js', () => ({
    getSharedStatePath: mockGetSharedStatePath,
    assertSharedStoreAccessible: () => {},
}));

vi.mock('../../../../src/tools/roosync/heartbeat-activity.js', () => ({
    recordRooSyncActivityAsync: mockRecordActivity,
}));

vi.mock('@vibesync/core/utils/logger', () => ({
    createLogger: () => ({
        info: vi.fn(),
        debug: vi.fn(),
        error: vi.fn(),
        warn: vi.fn(),
    }),
}));

/** Options passées à sendMessage (9e argument) par le dernier envoi. */
function sentOptions(): Record<string, unknown> | undefined {
    const call = mockSendMessage.mock.calls.at(-1);
    return call ? (call[8] as Record<string, unknown> | undefined) : undefined;
}

describe('#6040 B — durée de vie d\'une livraison de pièce de clé', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockGetMessageManager.mockReturnValue({
            sendMessage: mockSendMessage,
            getMessage: mockGetMessage,
            updateMessageAttachments: mockUpdateMessageAttachments,
            markAsRead: vi.fn(),
        });
        mockGetRooSyncService.mockResolvedValue({
            getHeartbeatService: () => ({ registerHeartbeat: mockRegisterHeartbeat }),
        });
        mockSendMessage.mockResolvedValue({
            id: 'msg-6040',
            from: 'myia-po-2024:roo-extensions',
            to: 'myia-po-2027:roo-extensions',
            subject: 'Clé de service',
            body: 'la pièce jointe porte la clé',
            priority: 'MEDIUM',
            timestamp: '2026-12-31T22:00:00.000Z',
            status: 'unread',
        });
        mockUpdateMessageAttachments.mockResolvedValue(true);
        mockUploadAttachment.mockResolvedValue({ uuid: 'uuid-6040', filename: 'key.txt', sizeBytes: 32 });
    });

    it('une pièce de clé part avec 7 jours de vie, sans que l\'expéditeur le demande', async () => {
        const { roosyncMessages } = await import('../../../../src/tools/roosync/messages.js');
        await roosyncMessages({
            action: 'send',
            to: 'myia-po-2027:roo-extensions',
            subject: 'Clé de service',
            body: 'la pièce jointe porte la clé',
            attachments: [{ path: '/tmp/openai_api_key.txt', filename: 'openai_api_key.txt' }],
        } as any);

        const options = sentOptions();
        expect(options).toBeDefined();
        expect(options!.destruct_after).toBe('7d');
        // PAS de destruction à la lecture : le message est marqué lu avant que
        // la pièce soit récupérée — la clé serait perdue.
        expect(options!.auto_destruct).toBeUndefined();
    });

    it('la durée de vie demandée par l\'expéditeur est respectée', async () => {
        const { roosyncMessages } = await import('../../../../src/tools/roosync/messages.js');
        await roosyncMessages({
            action: 'send',
            to: 'myia-po-2027:roo-extensions',
            subject: 'Clé de service',
            body: 'la pièce jointe porte la clé',
            destruct_after: '2h',
            attachments: [{ path: '/tmp/token.txt', filename: 'token.txt' }],
        } as any);

        expect(sentOptions()!.destruct_after).toBe('2h');
    });

    it('la destruction à la lecture est désactivée même si l\'expéditeur la demande', async () => {
        const { roosyncMessages } = await import('../../../../src/tools/roosync/messages.js');
        await roosyncMessages({
            action: 'send',
            to: 'myia-po-2027:roo-extensions',
            subject: 'Clé de service',
            body: 'la pièce jointe porte la clé',
            auto_destruct: true,
            attachments: [{ path: '/tmp/secret.json', filename: 'secret.json' }],
        } as any);

        const options = sentOptions()!;
        expect(options.auto_destruct).toBeUndefined();
        expect(options.destruct_after).toBe('7d');
    });

    it('une pièce au nom neutre ne change rien à la livraison', async () => {
        const { roosyncMessages } = await import('../../../../src/tools/roosync/messages.js');
        await roosyncMessages({
            action: 'send',
            to: 'myia-po-2027:roo-extensions',
            subject: 'Notes',
            body: 'rien de secret',
            attachments: [{ path: '/tmp/rapport.pdf', filename: 'rapport.pdf' }],
        } as any);

        expect(sentOptions()).toBeUndefined();
    });

    it('l\'expéditeur VOIT la durée de vie de sa pièce de clé', async () => {
        const { roosyncMessages } = await import('../../../../src/tools/roosync/messages.js');
        const result = await roosyncMessages({
            action: 'send',
            to: 'myia-po-2027:roo-extensions',
            subject: 'Clé de service',
            body: 'la pièce jointe porte la clé',
            attachments: [{ path: '/tmp/openai_api_key.txt', filename: 'openai_api_key.txt' }],
        } as any);

        const text = (result as { content: Array<{ text: string }> }).content[0].text;
        expect(text).toContain('openai_api_key.txt');
        expect(text).toContain('7d');
        expect(text).toContain('destruction à la lecture désactivée');
    });
});
