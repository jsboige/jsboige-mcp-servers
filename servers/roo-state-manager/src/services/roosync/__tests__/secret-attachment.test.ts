/**
 * #6040 — la FORME d'une pièce de clé (le NOM).
 *
 * Le nom est le seul critère retenu par #6040 : une clé dans une pièce au nom
 * neutre n'est pas comptée. Le découpage sur les séparateurs évite les faux
 * positifs d'une recherche par sous-chaîne (`keyboard.js`, `monkey.txt`).
 */

import { describe, test, expect } from 'vitest';
import {
    isSecretShapedFilename,
    truncatedDigest,
    SECRET_ATTACHMENT_DEFAULT_TTL,
} from '../secret-attachment.js';

describe('#6040 — forme d\'une pièce de clé', () => {
    test('la durée de vie par défaut est de 7 jours', () => {
        expect(SECRET_ATTACHMENT_DEFAULT_TTL).toBe('7d');
    });

    test('un nom qui annonce une clé ou un jeton est reconnu', () => {
        const shaped = [
            'openai_api_key.txt',
            'x-api-key.json',
            'APIKEY.txt',
            'token.txt',
            'tokens.json',
            'secret.env',
            'credentials.json',
            'password.txt',
            'passwd',
            'oauth-client.json',
            'bearer.txt',
            'jwt.txt',
            '.env',
            'env.production',
            'server.pem',
            'private.key',
            'id_rsa',
            'vault.kdbx',
            'asc.asc',
            'auth.json',
        ];
        for (const name of shaped) {
            expect(isSecretShapedFilename(name), name).toBe(true);
        }
    });

    test('un nom neutre n\'est PAS une pièce de clé', () => {
        const neutral = [
            'notes.txt',
            'rapport-2026-12-31.pdf',
            'keyboard.js',
            'monkey.txt',
            'tokenizer.json',
            'secretary.docx',
            'passport-scan.png',
            'envoy.conf',
            'environment.md',
            'README.md',
        ];
        for (const name of neutral) {
            expect(isSecretShapedFilename(name), name).toBe(false);
        }
    });

    test('seul le dernier segment du chemin porte le signal', () => {
        expect(isSecretShapedFilename('/tmp/keys/openai_api_key.txt')).toBe(true);
        expect(isSecretShapedFilename('C:\\Users\\x\\Downloads\\token.txt')).toBe(true);
        // Un dossier qui parle de clé ne fait pas une pièce de clé.
        expect(isSecretShapedFilename('/tmp/api-key/notes.txt')).toBe(false);
    });

    test('un nom absent n\'est pas une pièce de clé', () => {
        expect(isSecretShapedFilename(undefined)).toBe(false);
        expect(isSecretShapedFilename(null)).toBe(false);
        expect(isSecretShapedFilename('')).toBe(false);
    });

    test('l\'empreinte tronquée est stable, courte et ne porte pas la valeur', () => {
        const value = Buffer.from('sk-exemple-de-valeur-de-test');
        const digest = truncatedDigest(value);

        expect(digest).toMatch(/^[0-9a-f]{12}$/);
        expect(digest).toBe(truncatedDigest(Buffer.from('sk-exemple-de-valeur-de-test')));
        expect(digest).not.toBe(truncatedDigest(Buffer.from('une-autre-valeur')));
        // Une empreinte n'est pas une forme de la valeur.
        expect(digest).not.toContain('exemple');
    });
});
