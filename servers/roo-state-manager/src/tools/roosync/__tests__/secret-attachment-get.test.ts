/**
 * #6040 C — `attachments_get` n'affiche plus la valeur d'une pièce de clé.
 *
 * Avant le fix : le mode inline rendait le contenu en base64 dans le résultat
 * MCP — une pièce de clé ressortait en clair dans une conversation (#5917,
 * 31/12 19:08Z, `Q-B64-PIECE`).
 *
 * Après le fix :
 *   - sans `targetPath`, une pièce de clé est REFUSÉE : le contenu ne part pas ;
 *   - avec `targetPath`, la valeur est ÉCRITE dans le chemin demandé et le
 *     résultat ne rend que sa taille et son EMPREINTE TRONQUÉE (12 caractères
 *     hexadécimaux) — de quoi vérifier que la copie est bien celle attendue.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

const {
    mockListAttachments,
    mockGetAttachment,
    mockReadAttachment,
    mockGetAttachmentMetadata,
    mockDeleteAttachment,
    mockGetMessage,
    mockListByRefs,
    mockWriteFile,
} = vi.hoisted(() => ({
    mockListAttachments: vi.fn(),
    mockGetAttachment: vi.fn(),
    mockReadAttachment: vi.fn(),
    mockGetAttachmentMetadata: vi.fn(),
    mockDeleteAttachment: vi.fn(),
    mockGetMessage: vi.fn(),
    mockListByRefs: vi.fn(),
    mockWriteFile: vi.fn(),
}));

vi.mock('../../../services/roosync/AttachmentManager.js', () => ({
    AttachmentManager: class {
        constructor() {}
        listAttachments(...args: any[]) { return mockListAttachments(...args); }
        listAttachmentsByRefs(...args: any[]) { return mockListByRefs(...args); }
        getAttachment(...args: any[]) { return mockGetAttachment(...args); }
        readAttachment(...args: any[]) { return mockReadAttachment(...args); }
        getAttachmentMetadata(...args: any[]) { return mockGetAttachmentMetadata(...args); }
        deleteAttachment(...args: any[]) { return mockDeleteAttachment(...args); }
    },
}));

vi.mock('../../../services/MessageManager.js', () => ({
    getMessageManager: () => ({ getMessage: mockGetMessage }),
}));

vi.mock('../../../utils/server-helpers.js', () => ({
    getSharedStatePath: vi.fn().mockReturnValue('/mock/shared'),
}));

vi.mock('fs/promises', async (importOriginal) => {
    const actual = await importOriginal<typeof import('fs/promises')>();
    return { ...actual, writeFile: (...args: any[]) => mockWriteFile(...args) };
});

vi.mock('@vibesync/core/utils/logger', () => ({
    createLogger: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })),
    Logger: class {},
}));

import { roosyncGetAttachment } from '../roosync-attachments.tool.js';
import { truncatedDigest } from '../../../services/roosync/secret-attachment.js';

const SECRET_META = {
    uuid: 'uuid-secret',
    originalName: 'openai_api_key.txt',
    sizeBytes: 21,
    mimeType: 'text/plain',
    uploadedAt: '2026-12-31T20:00:00Z',
    uploaderMachineId: 'myia-po-2024',
    messageId: 'msg-6040',
};

const NEUTRAL_META = {
    ...SECRET_META,
    uuid: 'uuid-neutral',
    originalName: 'rapport.pdf',
};

describe('#6040 C — attachments_get ne rend pas la valeur d\'une pièce de clé', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockGetMessage.mockResolvedValue(null);
        mockWriteFile.mockResolvedValue(undefined);
    });

    test('sans targetPath, une pièce de clé est refusée : aucun contenu rendu', async () => {
        const value = 'sk-exemple-de-valeur-de-test';
        mockReadAttachment.mockResolvedValue({ content: Buffer.from(value), meta: SECRET_META });

        const result = await roosyncGetAttachment({ uuid: 'uuid-secret' });
        const text = result.content[0].text;

        expect(text).toContain('openai_api_key.txt');
        expect(text).toContain('targetPath');
        // La valeur ne doit pas apparaître, ni en clair ni en base64.
        expect(text).not.toContain(value);
        expect(text).not.toContain(Buffer.from(value).toString('base64'));
    });

    test('avec targetPath, la valeur est écrite et le résultat ne rend que sa taille et son empreinte tronquée', async () => {
        const value = 'sk-exemple-de-valeur-de-test';
        mockGetAttachmentMetadata.mockResolvedValue(SECRET_META);
        mockReadAttachment.mockResolvedValue({ content: Buffer.from(value), meta: SECRET_META });

        const result = await roosyncGetAttachment({ uuid: 'uuid-secret', targetPath: '/tmp/cle.txt' });
        const text = result.content[0].text;

        // La valeur est ÉCRITE dans le chemin demandé — elle ne sort pas dans le
        // résultat de l'outil.
        expect(mockWriteFile).toHaveBeenCalledTimes(1);
        const [path, written, writeOpts] = mockWriteFile.mock.calls[0];
        expect(path).toBe('/tmp/cle.txt');
        expect(written.toString()).toBe(value);
        // Revue ms#2581 : la copie naît en 0o600 — lisible par son seul propriétaire.
        expect(writeOpts).toEqual({ mode: 0o600 });

        expect(text).toContain('/tmp/cle.txt');
        expect(text).toContain('Pièce de clé');
        // L'empreinte tronquée : 12 hex, et elle correspond bien à la valeur.
        expect(text).toMatch(/sha256:[0-9a-f]{12}/);
        expect(text).toContain(`sha256:${truncatedDigest(Buffer.from(value))}`);
        // Ni la valeur, ni son base64.
        expect(text).not.toContain(value);
        expect(text).not.toContain(Buffer.from(value).toString('base64'));
    });

    test('une pièce au nom neutre garde le mode inline', async () => {
        mockReadAttachment.mockResolvedValue({ content: Buffer.from('hello'), meta: NEUTRAL_META });

        const result = await roosyncGetAttachment({ uuid: 'uuid-neutral' });
        const text = result.content[0].text;

        expect(text).toContain('inline');
        expect(text).toContain(Buffer.from('hello').toString('base64'));
    });

    test('si l\'écriture échoue, le conseil ne propose pas le mode inline (refusé)', async () => {
        const enoent = Object.assign(new Error('ENOENT: no such file or directory, open'), { code: 'ENOENT' });
        mockGetAttachmentMetadata.mockResolvedValue(SECRET_META);
        mockReadAttachment.mockResolvedValue({ content: Buffer.from('sk-exemple'), meta: SECRET_META });
        mockWriteFile.mockRejectedValueOnce(enoent);

        const result = await roosyncGetAttachment({ uuid: 'uuid-secret', targetPath: '/opt/inconnu/cle.txt' });
        const text = result.content[0].text;

        expect(text).toContain('inline est refusé');
        expect(text).not.toContain('Omettez `targetPath`');
    });

    test('une pièce au nom neutre est copiée sans changement de forme', async () => {
        mockGetAttachmentMetadata.mockResolvedValue(NEUTRAL_META);
        mockGetAttachment.mockResolvedValue(NEUTRAL_META);

        const result = await roosyncGetAttachment({ uuid: 'uuid-neutral', targetPath: '/tmp/rapport.pdf' });
        const text = result.content[0].text;

        expect(mockGetAttachment).toHaveBeenCalledWith('uuid-neutral', '/tmp/rapport.pdf');
        expect(text).toContain('/tmp/rapport.pdf');
        expect(text).not.toContain('Pièce de clé');
    });

    test('une pièce au nom neutre garde le conseil du mode inline quand la copie échoue', async () => {
        const enoent = Object.assign(new Error('ENOENT: no such file or directory, open'), { code: 'ENOENT' });
        mockGetAttachmentMetadata.mockResolvedValue(NEUTRAL_META);
        mockGetAttachment.mockRejectedValueOnce(enoent);

        const result = await roosyncGetAttachment({ uuid: 'uuid-neutral', targetPath: '/opt/inconnu/rapport.pdf' });
        const text = result.content[0].text;

        expect(text).toContain('Omettez `targetPath`');
        expect(text).not.toContain('inline est refusé');
    });
});
