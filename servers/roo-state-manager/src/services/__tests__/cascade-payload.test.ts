/**
 * #4427 PR1 — tests du schéma de payload cascade Claudish.
 *
 * Fixture dorée : le canon LIVE verbatim publié par po-2025 le 29/10
 * (dashboard global, valeurs exactes, aucun secret). Chaque règle dérive de
 * l'issue #4427 (AC) ou de la barre d'acceptation indépendante de po-2027
 * (c.6504913006) — rien d'inventé.
 *
 * RÉFÉRENCE DE GRAMMAIRE : le parser RUNTIME (`packages/cli/src/fork/failover.ts`)
 * fait foi, pas le fixture. Les tests ci-dessous encodent sa sémantique :
 * `splitSteps` filtre les vides (un scalaire n'atteint que le step 0),
 * `parseStepResets` est positionnel, STEP_EXCLUDE groupe par entrée,
 * ACTIVE separe sur `/[,\s]+/`.
 *
 * @module services/__tests__/cascade-payload
 */

import { describe, test, expect } from 'vitest';
import {
    parseCascadeCanon,
    validateCascadePayload,
    computeCanonicalHash,
    CASCADE_PAYLOAD_SCHEMA_VERSION,
    type CascadePayload,
} from '../cascade-payload.js';
import { redactSecrets } from '@vibesync/core/utils/secret-redaction';

/** Canon live verbatim (po-2025, 29/10 ~19:3xZ) — fixture dorée non-secrète. */
const CANON = [
    'SONNET = mistral@zai-glm-5-3 > kc@k3 > mmc@MiniMax-M3.1-Flash > qwen-token-plan@deepseek-v4.1-flash-1017 > ds@deepseek-flash',
    '   LABEL     = Mistral GLM>Kimi K3>MiniMax M3.1>Qwen prepaid>DeepSeek Flash PAYG',
    '   DIRECTION = degraded>lateral>lateral>lateral>lateral',
    '   NOTE      = pas de thinking, raisonne en clair>>>>',
    '   RESET     = >>>>',
    'OPUS  = cx@gpt-6.1-sol > role:sonnet        (lateral>degraded)',
    'FABLE = cx@gpt-6-astra > role:opus          (lateral>degraded)',
    'HAIKU = vllm-myia@swift-1.5-27b!own > role:sonnet   (degraded>improved)',
    'STEP_EXCLUDE = vllm-myia@swift-1.5-27b:myia-ai-01 myia-po-2028',
    'ACTIVE       = haiku@myia-po-2027,haiku@myia-po-2023,haiku@myia-po-2024,haiku@myia-po-2028',
    'AUTO = 1',
    'ROLE_MODELS  = glm-5.1:sonnet,glm-5.2:sonnet,glm-5.3:sonnet,glm-4.7:sonnet,minimax-m3:haiku,',
    '               gpt-6-sol:opus,gpt-6.1-sol:opus,gpt-5.6-sol:opus,gpt-6-astra:fable',
    'QWEN_THINKING = budget:4096',
].join('\n');

/** Complète provenance + drapeaux pour obtenir un payload validable. */
function withProvenance(payload: CascadePayload, readAt = '2026-10-29T19:35:00.000Z'): CascadePayload {
    return { ...payload, provenance: { source: 'hub-live', readAt, instanceId: '877f42cb-72b5-4a0a-a6ce-a3b08e353268' } };
}

function goldenPayload(): CascadePayload {
    const { payload, errors } = parseCascadeCanon(CANON);
    expect(errors).toEqual([]);
    expect(payload).not.toBeNull();
    return withProvenance(payload!);
}

describe('cascade payload #4427 — parseCascadeCanon (fixture dorée = canon live)', () => {
    test('parse le canon réel complet sans erreur', () => {
        const { payload, errors } = parseCascadeCanon(CANON);
        expect(errors).toEqual([]);
        expect(payload?.schemaVersion).toBe(CASCADE_PAYLOAD_SCHEMA_VERSION);
    });

    test('SONNET : 5 barreaux ordonnés, LABEL/DIRECTION alignés', () => {
        const sonnet = goldenPayload().roles.SONNET;
        expect(sonnet.steps.map(s => s.ref)).toEqual([
            'mistral@zai-glm-5-3', 'kc@k3', 'mmc@MiniMax-M3.1-Flash',
            'qwen-token-plan@deepseek-v4.1-flash-1017', 'ds@deepseek-flash',
        ]);
        expect(sonnet.steps.map(s => s.label)).toEqual([
            'Mistral GLM', 'Kimi K3', 'MiniMax M3.1', 'Qwen prepaid', 'DeepSeek Flash PAYG',
        ]);
        expect(sonnet.steps.map(s => s.direction)).toEqual([
            'degraded', 'lateral', 'lateral', 'lateral', 'lateral',
        ]);
    });

    test('un scalaire n\'atteint QUE le step 0 — pas de diffusion', () => {
        // La NOTE du canon live est un scalaire : le runtime l'applique au step 0
        // seulement. La diffusion à tous les barreaux était une invention.
        const sonnet = goldenPayload().roles.SONNET;
        expect(sonnet.steps.map(s => s.note)).toEqual([
            'pas de thinking, raisonne en clair', undefined, undefined, undefined, undefined,
        ]);
    });

    test('NOTE est POSITIONNELLE (`splitStepNotes`) : une case vide garde son barreau', () => {
        const parse = (note: string) => parseCascadeCanon(`SONNET = a@1 > b@2 > c@3\n   NOTE = ${note}`);
        const notes = (note: string) => parse(note).payload?.roles.SONNET.steps.map(s => s.note);
        expect(notes('un > > trois')).toEqual(['un', undefined, 'trois']);
        expect(notes('> deux >')).toEqual([undefined, 'deux', undefined]);
        expect(notes('>>')).toEqual([undefined, undefined, undefined]);
        // `> deux` ne couvre ni la chaîne ni un scalaire : refusé. Filtrer la case
        // vide posait « deux » sur le barreau 0, sans le dire.
        expect(parse('> deux').errors).toEqual(['rôle SONNET : NOTE a 2 entrées pour 3 barreaux']);
    });

    test('le marqueur `>>>>` collé ne crée pas de barreaux fantômes, et RESET vide ne pose aucune date', () => {
        const sonnet = goldenPayload().roles.SONNET;
        expect(sonnet.steps).toHaveLength(5);
        expect(sonnet.steps.every(s => s.resetAt === undefined)).toBe(true);
    });

    test('rôles courts : directions INLINE, indirection role:, suffixe !own (classe)', () => {
        const p = goldenPayload();
        expect(p.roles.OPUS.steps.map(s => s.ref)).toEqual(['cx@gpt-6.1-sol', 'role:sonnet']);
        expect(p.roles.OPUS.steps.map(s => s.direction)).toEqual(['lateral', 'degraded']);
        expect(p.roles.FABLE.steps.map(s => s.ref)).toEqual(['cx@gpt-6-astra', 'role:opus']);
        // La classe `!own` est une CLASSE (failover.ts: splitStepClass), pas
        // une partie du nom de la cible.
        expect(p.roles.HAIKU.steps[0]).toMatchObject({ ref: 'vllm-myia@swift-1.5-27b', class: 'own' });
        expect(p.roles.HAIKU.steps.map(s => s.direction)).toEqual(['degraded', 'improved']);
    });

    test('sans bloc LABEL, l\'étiquette effective est la CIBLE (labels[i] ?? target)', () => {
        const p = goldenPayload();
        expect(p.roles.OPUS.steps.map(s => s.label)).toEqual(['cx@gpt-6.1-sol', 'role:sonnet']);
    });

    test('STEP_EXCLUDE : UNE entrée, deux machines (grammaire du runtime)', () => {
        const p = goldenPayload();
        expect(p.stepExclude).toEqual([
            { stepTarget: 'vllm-myia@swift-1.5-27b', machines: ['myia-ai-01', 'myia-po-2028'] },
        ]);
    });

    test('ACTIVE : quatre pièces, séparateur virgule ou espace (le runtime lit /[,\s]+/)', () => {
        const p = goldenPayload();
        expect(p.active).toEqual([
            'haiku@myia-po-2027', 'haiku@myia-po-2023', 'haiku@myia-po-2024', 'haiku@myia-po-2028',
        ]);
        expect(p.auto).toBe(1);
        expect(p.qwenThinking).toBe('budget:4096');
        expect(Object.keys(p.roleModels)).toContain('glm-5.3');
        expect(p.roleModels['glm-5.3']).toBe('sonnet');
        expect(p.roleModels['gpt-6-astra']).toBe('fable');
    });

    test('longueurs parallèles incohérentes : rejet AVANT écriture (AC #4427)', () => {
        const canon = CANON.replace(
            '   DIRECTION = degraded>lateral>lateral>lateral>lateral',
            '   DIRECTION = degraded>lateral',
        );
        const { errors } = parseCascadeCanon(canon);
        expect(errors.some(e => e.includes('DIRECTION') && e.includes('2 entrées'))).toBe(true);
    });

    test('B5 — un RESET dont la longueur diffère du nombre de barreaux : rejet', () => {
        // Le RESET est positionnel comme les autres blocs : une longueur qui ne
        // correspond pas est une INTENTION PERDUE, pas un détail.
        const ok = ['SONNET = a@b > c@d', 'RESET = >2026-08-25T22:28:00Z'].join('\n');
        expect(parseCascadeCanon(ok).errors).toEqual([]);

        const bad = ['SONNET = a@b > c@d', 'RESET = >2026-08-25T22:28:00Z>2026-09-01T00:00:00Z'].join('\n');
        const { errors } = parseCascadeCanon(bad);
        expect(errors.some(e => e.includes('RESET') && e.includes('3 entrées'))).toBe(true);
    });

    test('B8 — un reset ILLISIBLE est un verdict, pas un reset absent', () => {
        const canon = ['SONNET = a@b', 'RESET = pas-une-date'].join('\n');
        const { payload, errors } = parseCascadeCanon(canon);
        expect(payload).toBeNull();
        expect(errors.some(e => e.includes('reset illisible'))).toBe(true);
    });

    test('DIRECTION en ligne ET bloc DIRECTION : refus (la seconde écraserait la première)', () => {
        const canon = ['SONNET = a@b (lateral>lateral)', 'DIRECTION = degraded>degraded'].join('\n');
        const { payload, errors } = parseCascadeCanon(canon);
        expect(payload).toBeNull();
        expect(errors.some(e => e.includes('DIRECTION en ligne'))).toBe(true);
    });

    test('bloc positionnel avant tout rôle : rejet', () => {
        const { errors } = parseCascadeCanon('LABEL = a>b');
        expect(errors.some(e => e.includes('avant toute déclaration'))).toBe(true);
    });

    test('rôle inconnu : rejet', () => {
        const { errors } = parseCascadeCanon('TURBO = a@b');
        expect(errors.some(e => e.includes('rôle inconnu'))).toBe(true);
    });

    test('bloc positionnel rattaché au DERNIER rôle DÉCLARÉ DANS LE TEXTE (pas à l\'ordre canonique)', () => {
        // Ordre de déclaration INVERSE de CASCADE_ROLE_NAMES : le LABEL qui suit
        // OPUS lui appartient, le LABEL qui suit SONNET lui appartient.
        const canon = [
            'OPUS = a@b > c@d',
            'LABEL = OL1>OL2',
            'SONNET = e@f',
            'LABEL = SL1',
        ].join('\n');
        const { payload, errors } = parseCascadeCanon(canon);
        expect(errors).toEqual([]);
        expect(payload!.roles.OPUS.steps.map(s => s.label)).toEqual(['OL1', 'OL2']);
        expect(payload!.roles.SONNET.steps.map(s => s.label)).toEqual(['SL1']);
    });

    test('RESET positionnel : une case vide compte, la date tombe sur le bon step', () => {
        const canon = [
            'SONNET = a@b > c@d',
            'RESET = >2026-08-25T22:28:00Z',
        ].join('\n');
        const { payload, errors } = parseCascadeCanon(canon);
        expect(errors).toEqual([]);
        expect(payload!.roles.SONNET.steps[0].resetAt).toBeUndefined();
        expect(payload!.roles.SONNET.steps[1].resetAt).toBe('2026-08-25T22:28:00.000Z');
    });
});

describe('cascade payload #4427 — validateCascadePayload', () => {
    test('le canon réel daté est VALIDE, hash canonique recalculé et rendu', () => {
        const result = validateCascadePayload(goldenPayload());
        expect(result.errors).toEqual([]);
        expect(result.ok).toBe(true);
        expect(result.canonicalHash).toMatch(/^[0-9a-f]{32}$/);
    });

    test('le validateur ne LANCE JAMAIS (payloads malformés → verdict, pas exception)', () => {
        const base = goldenPayload() as unknown as Record<string, unknown>;
        for (const broken of [
            null,
            undefined,
            [],
            'a string',
            42,
            { ...base, stepExclude: null },
            { ...base, active: null },
            { ...base, roles: null },
            { ...base, exceptions: null },
            { ...base, roleModels: null },
            { ...base, provenance: null },
            { ...base, roles: { SONNET: null } },
            { ...base, roles: { SONNET: { steps: null } } },
            { ...base, roles: { SONNET: { steps: [null] } } },
            { ...base, stepExclude: [null] },
            { ...base, exceptions: [null] },
        ]) {
            const result = validateCascadePayload(broken);
            expect(result.ok).toBe(false);
            expect(Array.isArray(result.errors)).toBe(true);
            expect(result.errors.length).toBeGreaterThan(0);
        }
    });

    test('schemaVersion différent : rejet', () => {
        const p = { ...goldenPayload(), schemaVersion: 2 } as unknown as CascadePayload;
        expect(validateCascadePayload(p).errors.some(e => e.includes('schemaVersion'))).toBe(true);
    });

    test('provenance non-live (checkout périmé) : rejet — AC « sourced from fresh hub live values »', () => {
        const p = goldenPayload();
        (p.provenance as any).source = 'stale-checkout';
        expect(validateCascadePayload(p).errors.some(e => e.includes('hub-live'))).toBe(true);
    });

    test('readAt absent : rejet (snapshot invérifiable)', () => {
        const p = goldenPayload();
        delete (p.provenance as any).readAt;
        expect(validateCascadePayload(p).errors.some(e => e.includes('readAt'))).toBe(true);
    });

    test('SECRETS : sk-, sk-ant-, ghp_, et noms PRÉFIXÉS (API_KEY=, PASSWORD=, _TOKEN=) : rejet', () => {
        const cases = [
            'key sk-abcdefghijklmnopqrstuvw',
            'ANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnop',
            'DB_PASSWORD=hunter2hunter2hunter2',
            'MY_API_KEY=abcdefghijklmnopqrst',
            'AWS_SECRET_ACCESS_KEY=abcdefghijklmnopqrstuvwxyz',
            'HF_TOKEN=abcdefghijklmnopqrstuvwxyz',
        ];
        for (const value of cases) {
            const p = goldenPayload();
            p.roles.SONNET.steps[0].note = value;
            expect(validateCascadePayload(p).errors.some(e => e.includes('secrète') || e.includes('secret')))
                .toBe(true);
        }
    });

    test('un .env COMPLET glissé dans un champ string autorisé : rejet', () => {
        const p = goldenPayload();
        p.roles.SONNET.steps[0].note = [
            'ANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnop',
            'DB_PASSWORD=hunter2hunter2',
            'HF_TOKEN=abcdefghijklmnopqrstuvwxyz',
        ].join('\n');
        const result = validateCascadePayload(p);
        expect(result.ok).toBe(false);
        // Un motif = une erreur par chaîne : le champ visé est nommé, et les
        // deux familles (clé sk-, assignation de secret) sont détectées.
        const secretErrors = result.errors.filter(e => e.includes('secrète'));
        expect(secretErrors.length).toBeGreaterThanOrEqual(2);
        expect(secretErrors.some(e => e.includes('steps[0].note'))).toBe(true);
    });

    test('allow-list DESCENDANTE : une clé inconnue imbriquée est refusée', () => {
        const p = goldenPayload() as unknown as Record<string, any>;
        p.roles.TURBO = { steps: [] };
        p.roles.SONNET.steps[0].envFile = 'FOO=bar';
        p.provenance.extraEnv = 'FOO=bar';
        const result = validateCascadePayload(p);
        expect(result.ok).toBe(false);
        expect(result.errors.some(e => e.includes('hors allow-list') && e.includes('roles.TURBO'))).toBe(true);
        expect(result.errors.some(e => e.includes('steps[0].envFile'))).toBe(true);
        expect(result.errors.some(e => e.includes('provenance.extraEnv'))).toBe(true);
    });

    test('allow-list top-level : une clé inconnue est refusée (jamais de .env complet)', () => {
        const p = goldenPayload() as unknown as Record<string, unknown>;
        p.envFile = 'FOO=bar';
        const result = validateCascadePayload(p);
        expect(result.errors.some(e => e.includes('hors allow-list') && e.includes('envFile'))).toBe(true);
        expect(result.ok).toBe(false);
    });

    test('STEP_EXCLUDE : machines invalides : rejet ; cible inconnue : rejet', () => {
        const p = goldenPayload();
        p.stepExclude = [{ stepTarget: 'vllm-myia@swift-1.5-27b', machines: ['not_a_machine!!'] }];
        expect(validateCascadePayload(p).errors.some(e => e.includes('machine'))).toBe(true);

        const q = goldenPayload();
        q.stepExclude = [{ stepTarget: 'ghost@model', machines: ['myia-ai-01'] }];
        expect(validateCascadePayload(q).errors.some(e => e.includes('inconnu des rôles'))).toBe(true);
    });

    test('STEP_EXCLUDE : une cible `role:<rôle>` est acceptée (le runtime indexe les deux formes)', () => {
        const p = goldenPayload();
        p.stepExclude = [{ stepTarget: 'role:sonnet', machines: ['myia-po-2027'] }];
        expect(validateCascadePayload(p).errors.some(e => e.includes('inconnu des rôles'))).toBe(false);
    });

    test('B11 — une exclusion qui couvre TOUS les barreaux d\'un rôle : refus (il serait désactivé)', () => {
        // Exclure tous les barreaux d'un rôle pour une machine = DÉSACTIVER ce
        // rôle sur cette machine, en silence. Un rôle à moitié exclu reste
        // accepté — la règle ne vise que la perte TOTALE de capacité.
        const p = goldenPayload();
        p.stepExclude = [
            { stepTarget: 'vllm-myia@swift-1.5-27b', machines: ['myia-po-2027'] },
            { stepTarget: 'role:sonnet', machines: ['myia-po-2027'] },
        ];
        expect(validateCascadePayload(p).errors.some(e => e.includes('INTÉGRALEMENT'))).toBe(true);

        const q = goldenPayload();
        q.stepExclude = [{ stepTarget: 'vllm-myia@swift-1.5-27b', machines: ['myia-po-2027'] }];
        expect(validateCascadePayload(q).errors.some(e => e.includes('INTÉGRALEMENT'))).toBe(false);
    });

    test('B11 — la CASSE de la machine ne permet pas d\'échapper au refus (MACHINE_RE est /i)', () => {
        // La même machine écrite dans deux casses, chaque entrée couvrant une
        // partie des barreaux : sans normalisation de la clé, deux ensembles
        // distincts, chacun incomplet, aucun refus — et le rôle désactivé en
        // silence. `MyIA-PO-2027` est un payload VALIDE (MACHINE_RE = /i).
        const p = goldenPayload();
        p.stepExclude = [
            { stepTarget: 'vllm-myia@swift-1.5-27b', machines: ['MyIA-PO-2027'] },
            { stepTarget: 'role:sonnet', machines: ['myia-po-2027'] },
        ];
        expect(validateCascadePayload(p).errors.some(e => e.includes('INTÉGRALEMENT'))).toBe(true);

        // Contrôle négatif : une casse homogène et une couverture PARTIELLE
        // restent acceptées — la normalisation ne doit pas élargir le refus.
        const q = goldenPayload();
        q.stepExclude = [
            { stepTarget: 'vllm-myia@swift-1.5-27b', machines: ['MyIA-PO-2027'] },
        ];
        expect(validateCascadePayload(q).errors.some(e => e.includes('INTÉGRALEMENT'))).toBe(false);
    });

    test('ACTIVE : la machine est validée, et le rôle doit exister', () => {
        const p = goldenPayload();
        p.active = ['haiku@not_a_machine!!'];
        expect(validateCascadePayload(p).errors.some(e => e.includes('machine'))).toBe(true);

        const q = goldenPayload();
        q.active = ['turbo@myia-po-2024'];
        expect(validateCascadePayload(q).errors.some(e => e.includes('rôle'))).toBe(true);
    });

    test('ACTIVE séparé par des ESPACES : accepté (le runtime lit /[,\s]+/)', () => {
        const { payload, errors } = parseCascadeCanon([
            'SONNET = a@b',
            'ACTIVE = haiku@myia-po-2027 haiku@myia-po-2023',
        ].join('\n'));
        expect(errors).toEqual([]);
        expect(payload!.active).toEqual(['haiku@myia-po-2027', 'haiku@myia-po-2023']);
    });

    test('graphe — barreau dupliqué dans un rôle : rejet', () => {
        const p = goldenPayload();
        p.roles.SONNET.steps = [
            p.roles.SONNET.steps[0],
            { ...p.roles.SONNET.steps[0] },
        ];
        expect(validateCascadePayload(p).errors.some(e => e.includes('dupliqué'))).toBe(true);
    });

    test('graphe — direction inconnue : rejet', () => {
        const p = goldenPayload();
        p.roles.OPUS.steps[0].direction = 'sideways' as any;
        expect(validateCascadePayload(p).errors.some(e => e.includes('direction inconnue'))).toBe(true);
    });

    test('graphe — délégation `role:` vers un rôle INCONNU : rejet', () => {
        const p = goldenPayload();
        p.roles.OPUS.steps[1].ref = 'role:turbo';
        expect(validateCascadePayload(p).errors.some(e => e.includes('rôle inconnu'))).toBe(true);
    });

    test('graphe — délégation `role:` CYCLIQUE : rejet (le runtime refuse un cycle au LOAD)', () => {
        const p = goldenPayload();
        p.roles.SONNET.steps.push({ ref: 'role:opus', label: 'role:opus', direction: 'degraded' });
        p.roles.OPUS.steps.push({ ref: 'role:sonnet', label: 'role:sonnet', direction: 'degraded' });
        expect(validateCascadePayload(p).errors.some(e => e.includes('cycle'))).toBe(true);
    });

    test('exceptions par siège : une exception SANS raison est rejetée (documentée ou rien)', () => {
        const p = goldenPayload();
        p.exceptions = [{ machine: 'myia-po-2028', reason: '' }];
        expect(validateCascadePayload(p).errors.some(e => e.includes('raison absente'))).toBe(true);
    });

    test('exception documentée portant un STEP_EXCLUDE canonique : acceptée', () => {
        const p = goldenPayload();
        p.exceptions = [{
            machine: 'myia-po-2028',
            reason: 'haiku armé + swift exclu → tombe sur role:sonnet (décision durable 20/10)',
            stepExclude: ['vllm-myia@swift-1.5-27b'],
        }];
        expect(validateCascadePayload(p).ok).toBe(true);
    });

    test('H1 — un snapshotHash revendiqué ≠ hash recalculé : rejet (un hash revendiqué ne confirme jamais)', () => {
        const p = goldenPayload();
        p.provenance.snapshotHash = 'deadbeefdeadbeefdeadbeefdeadbeef';
        const result = validateCascadePayload(p);
        expect(result.errors.some(e => e.includes('H1'))).toBe(true);
        expect(result.canonicalHash).not.toBe('deadbeefdeadbeefdeadbeefdeadbeef');
    });

    test('le hash canonique est PRÉSENT même quand le payload est invalide', () => {
        const p = { ...goldenPayload(), schemaVersion: 9 } as unknown as CascadePayload;
        const result = validateCascadePayload(p);
        expect(result.ok).toBe(false);
        expect(result.canonicalHash).toMatch(/^[0-9a-f]{32}$/);
    });

    test('hash canonique : stable sous réordonnancement des clés et des listes', () => {
        const a = goldenPayload();
        const b = goldenPayload();
        b.roleModels = Object.fromEntries(Object.entries(b.roleModels).reverse());
        b.active = [...b.active].reverse();
        expect(computeCanonicalHash(a)).toBe(computeCanonicalHash(b));
    });

    test('hash canonique : sensible aux exceptions par siège (F1 — une exception non documentée fausserait la comparaison)', () => {
        const a = goldenPayload();
        const b = goldenPayload();
        a.exceptions = [{ machine: 'myia-po-2028', reason: 'x' }];
        b.exceptions = [{ machine: 'myia-po-2028', reason: 'y' }];
        expect(computeCanonicalHash(a)).not.toBe(computeCanonicalHash(b));
    });

    test('hash canonique : change quand une VALEUR change (compare values, not counts)', () => {
        const a = goldenPayload();
        const b = goldenPayload();
        b.roles.SONNET.steps[0].ref = 'mistral@zai-glm-5-4';
        expect(computeCanonicalHash(a)).not.toBe(computeCanonicalHash(b));
    });

    test('contrat de casse — deux casses d’une machine stepExclude : UN SEUL hash (2 casses = 2 hashes = dérive fantôme)', () => {
        // Le chemin payload valide MACHINE_RE /i sans normaliser ; le chemin
        // texte (parseStepExcludeRaw) lowercasse tout. Sans normalisation au
        // niveau du hash, un canon publié à la main en casse mixte puis
        // recollecté via l’env (lowercassé) rapporterait une dérive FANTÔME :
        // mêmes machines, deux hashes.
        const a = goldenPayload();
        const b = goldenPayload();
        a.stepExclude = [{ stepTarget: 'vllm-myia@swift-1.5-27b', machines: ['MyIA-PO-2027'] }];
        b.stepExclude = [{ stepTarget: 'vllm-myia@swift-1.5-27b', machines: ['myia-po-2027'] }];
        expect(computeCanonicalHash(a)).toBe(computeCanonicalHash(b));
    });

    test('contrat de casse — exceptions[].machine : non-vide SUFFIT (siège hors motif myia-* accepté)', () => {
        // Une exception vise un SIÈGE opaque : ni MACHINE_RE ni normalisation.
        // Un siège hors flotte myia (vibe, nanoclaw…) doit pouvoir être exempté
        // sans que le canon le rejette.
        const p = goldenPayload();
        p.exceptions = [{ machine: 'vibe-seat-42', reason: 'siège hors flotte myia — pas de cascade' }];
        expect(validateCascadePayload(p).ok).toBe(true);
    });

    test('contrat de casse — exceptions[].machine n’est PAS normalisée : deux casses = deux exceptions au hash', () => {
        // Contre-pied délibéré du contrat stepExclude : l’exception ne fait
        // PAS l’aller-retour runtime, son identifiant est opaque — le canon le
        // compare tel qu’écrit. Normaliser ici fusionnerait en silence deux
        // exceptions que l’opérateur a écrites distinctes.
        const a = goldenPayload();
        const b = goldenPayload();
        a.exceptions = [{ machine: 'Myia-po-2028', reason: 'x' }];
        b.exceptions = [{ machine: 'myia-po-2028', reason: 'x' }];
        expect(computeCanonicalHash(a)).not.toBe(computeCanonicalHash(b));
    });

    test('exception avec machine NON textuelle ou blanche : rejet (« non-vide » est un contrat de chaîne)', () => {
        const p = goldenPayload();
        p.exceptions = [{ machine: 123, reason: 'x' }] as unknown as CascadePayload['exceptions'];
        expect(validateCascadePayload(p).errors.some(e => e.includes('sans machine'))).toBe(true);

        const q = goldenPayload();
        q.exceptions = [{ machine: '   ', reason: 'x' }];
        expect(validateCascadePayload(q).errors.some(e => e.includes('sans machine'))).toBe(true);
    });
});

/**
 * #1957 point 2 — parité entre les deux couches qui reconnaissent un jeton `sk-`.
 *
 * La couche de PUBLICATION (`@vibesync/core/utils/secret-redaction`) fait autorité
 * sur la FORME du jeton (ms#1619 : le préfixe n'est pas précédé d'une LETTRE).
 * Le rejet d'écriture n'en diffère que par un seuil VOULU, plus bas. Ce qui est
 * pinné : tout ce que le masqueur masque est refusé ici — une correction de
 * borne qui n'atterrirait que d'un côté fait échouer cette suite.
 */
describe('cascade payload #1957 — parité masquage / rejet du jeton sk-', () => {
    const masked = (text: string): boolean => redactSecrets(text) !== text;
    const rejected = (text: string): boolean => {
        const p = goldenPayload();
        p.roles.SONNET.steps[0].note = text;
        return validateCascadePayload(p).errors.some(e => e.includes('clé API sk-'));
    };
    /** Un corps de `n` caractères pris dans TOUTE la classe du motif (lettres, chiffres, `-`, `_`). */
    const skToken = (n: number): string => 'sk-' + 'aZ0-_b9C'.repeat(6).slice(0, n);
    /** Ce qui précède le préfixe : début de chaîne, séparateur, chiffre, `_`, lettre. */
    const LEFT_CONTEXTS: Array<[string, string]> = [
        ['', 'début'], [' ', 'espace'], ['=', 'égal'], ['-', 'tiret'], ['/', 'barre'],
        ['9', 'chiffre'], ['_', 'underscore'], ['x', 'lettre'],
    ];

    test('tout jeton sk- que le masqueur masque est refusé à l\'écriture', () => {
        const holes: string[] = [];
        for (const [prefix, label] of LEFT_CONTEXTS) {
            for (let n = 1; n <= 48; n++) {
                const text = prefix + skToken(n);
                if (masked(text) && !rejected(text)) holes.push(`« ${label} » + ${n} car.`);
            }
        }
        expect(holes).toEqual([]);
    });

    test('la borne gauche est la MÊME dans les deux couches', () => {
        // ms#1619 : `task-`, `disk-`, `risk-`, `desk-` ne sont pas des clés — ni masqués, ni refusés.
        for (const word of ['task-', 'disk-', 'risk-', 'desk-']) {
            expect(masked(word + 'a'.repeat(24))).toBe(false);
            expect(rejected(word + 'a'.repeat(24))).toBe(false);
        }
        // Collé après un chiffre ou un `_` : la couche partagée le masque, donc l'écriture le refuse.
        for (const prefix of ['9', '_']) {
            expect(masked(prefix + skToken(24))).toBe(true);
            expect(rejected(prefix + skToken(24))).toBe(true);
        }
    });

    test('seul écart, VOULU : le seuil du rejet (16) est plus bas que celui du masquage (20)', () => {
        // 16 à 19 caractères : refusé à l'écriture, laissé tel quel par le masqueur.
        for (let n = 16; n <= 19; n++) {
            expect(rejected(skToken(n))).toBe(true);
            expect(masked(skToken(n))).toBe(false);
        }
        // 20 et plus : les deux couches.
        for (let n = 20; n <= 40; n++) {
            expect(rejected(skToken(n))).toBe(true);
            expect(masked(skToken(n))).toBe(true);
        }
        // Sous 16 : aucune couche n'y voit une clé.
        for (let n = 1; n <= 15; n++) {
            expect(rejected(skToken(n))).toBe(false);
            expect(masked(skToken(n))).toBe(false);
        }
    });
});

/**
 * #1957 (arbitrage ai-01 du 29/11 : GO (a)) — parité des deux couches sur les 44 formes mesurées.
 *
 * Deux couches reconnaissent un jeton : la PUBLICATION (`@vibesync/core/utils/secret-redaction`,
 * qui MASQUE) et l'ÉCRITURE du canon cascade (`SECRET_PATTERNS` de cascade-payload.ts, qui
 * REFUSE). Mesuré le 28/11 : sur 44 formes, 29 étaient masquées sans être refusées (`ghp_`/`gho_`
 * collés, `ghs_`/`ghu_`/`ghr_`, `xoxb-`/`xoxp-`, `Bearer` collé) et 2 refusées sans être masquées
 * (`github_pat_`, `Basic`).
 *
 * Les 44 formes = 11 familles × 4 contextes de gauche. Ce qui est pinné :
 *  - une forme secrète est masquée ET refusée, une forme qui n'est un jeton pour aucune des deux
 *    couches n'est ni l'une ni l'autre (les 4 contextes) ;
 *  - propriété balayée, au-delà des 44 formes : TOUT ce que le masqueur masque est refusé ;
 *  - le refus est fermé : `ok === false`, le payload n'est pas validable.
 *
 * Toutes les valeurs ci-dessous sont SYNTHÉTIQUES — construites par répétition d'un alphabet,
 * aucune valeur réelle ne figure dans ce fichier.
 */
describe('cascade payload #1957 — parité masquage / refus des 44 formes mesurées', () => {
    const masked = (text: string): boolean => redactSecrets(text) !== text;
    /** Refus PAR MOTIF DE SECRET, et refus FERMÉ : le payload n'est plus validable. */
    const refused = (text: string): boolean => {
        const p = goldenPayload();
        p.roles.SONNET.steps[0].note = text;
        const result = validateCascadePayload(p);
        return result.ok === false && result.errors.some(e => e.includes('valeur secrète'));
    };
    /** Un corps de `n` caractères pris dans l'alphabet de la famille, par répétition. */
    const body = (alphabet: string, n: number): string => alphabet.repeat(Math.ceil(n / alphabet.length)).slice(0, n);

    /** Les 11 familles mesurées : préfixe, alphabet du corps, longueur réaliste du corps. */
    const FAMILIES: Array<{ family: string; token: (n: number) => string; realistic: number }> = [
        { family: 'sk-', token: n => 'sk-' + body('aZ0-_b9C', n), realistic: 24 },
        { family: 'ghp_', token: n => 'ghp_' + body('A1b2C3d4', n), realistic: 36 },
        { family: 'gho_', token: n => 'gho_' + body('A1b2C3d4', n), realistic: 36 },
        { family: 'ghs_', token: n => 'ghs_' + body('A1b2C3d4', n), realistic: 36 },
        { family: 'ghu_', token: n => 'ghu_' + body('A1b2C3d4', n), realistic: 36 },
        { family: 'ghr_', token: n => 'ghr_' + body('A1b2C3d4', n), realistic: 36 },
        { family: 'xoxb-', token: n => 'xoxb-' + body('A1b2-C3d4', n), realistic: 20 },
        { family: 'xoxp-', token: n => 'xoxp-' + body('A1b2-C3d4', n), realistic: 20 },
        { family: 'Bearer', token: n => 'Bearer ' + body('A1.b2_C3-d4', n), realistic: 32 },
        { family: 'github_pat_', token: n => 'github_pat_' + body('A1_b2C3d4', n), realistic: 40 },
        { family: 'Basic', token: n => 'Basic ' + body('A1b2C3d4+/=', n), realistic: 32 },
    ];
    /** Les 4 contextes de gauche de la mesure : début, lettre, chiffre, `_`. */
    const FOUR_CONTEXTS: Array<[string, string]> = [
        ['', 'début'], ['x', 'lettre'], ['9', 'chiffre'], ['_', 'underscore'],
    ];
    /** Les 8 contextes du balayage (mêmes que la suite `sk-` ci-dessus). */
    const EIGHT_CONTEXTS: Array<[string, string]> = [
        ['', 'début'], [' ', 'espace'], ['=', 'égal'], ['-', 'tiret'], ['/', 'barre'],
        ['9', 'chiffre'], ['_', 'underscore'], ['x', 'lettre'],
    ];

    test('les 44 formes (11 familles × 4 contextes) : une forme secrète est masquée ET refusée', () => {
        const notBoth: string[] = [];
        for (const { family, token, realistic } of FAMILIES) {
            for (const [prefix, context] of FOUR_CONTEXTS) {
                const text = prefix + token(realistic);
                // ms#1619 : un `sk-` collé à une LETTRE n'est pas une clé pour la couche partagée
                // (`task-`, `disk-`, `risk-`, `desk-`) — donc pour aucune des deux. C'est la seule
                // forme des 44 qui n'est pas secrète.
                const isSecret = !(family === 'sk-' && context === 'lettre');
                if (isSecret && !(masked(text) && refused(text))) notBoth.push(`${family} « ${context} »`);
                if (!isSecret && (masked(text) || refused(text))) notBoth.push(`${family} « ${context} » (devrait être ignoré des deux côtés)`);
            }
        }
        expect(notBoth).toEqual([]);
    });

    test('propriété balayée : TOUT ce que le masqueur masque est refusé (8 contextes × corps de 1 à 48)', () => {
        const holes: string[] = [];
        for (const { family, token } of FAMILIES) {
            for (const [prefix, context] of EIGHT_CONTEXTS) {
                for (let n = 1; n <= 48; n++) {
                    const text = prefix + token(n);
                    if (masked(text) && !refused(text)) holes.push(`${family} « ${context} » + ${n} car.`);
                }
            }
        }
        expect(holes).toEqual([]);
    });

    test('classe Slack complète, celle du masqueur : `xoxa-`, `xoxr-`, `xoxs-` aussi, pas seulement les deux mesurés', () => {
        // L'arbitrage écrit `xox[bp]-` ; le masqueur reconnaît `xox[baprs]-`. Ne couvrir que
        // `[bp]` laisserait trois préfixes masqués et non refusés — la même famille de défaut.
        const holes: string[] = [];
        for (const prefix of ['xoxb-', 'xoxp-', 'xoxa-', 'xoxr-', 'xoxs-']) {
            for (const [left, context] of EIGHT_CONTEXTS) {
                for (let n = 10; n <= 48; n++) {
                    const text = left + prefix + body('A1b2-C3d4', n);
                    if (masked(text) && !refused(text)) holes.push(`${prefix} « ${context} » + ${n} car.`);
                }
            }
        }
        expect(holes).toEqual([]);
        // Ce n'est un jeton Slack pour aucune des deux couches : `xoxo-`, `xox-`, corps sous le seuil (10).
        for (const text of ['xoxo-' + body('A1b2C3d4', 24), 'xox-' + body('A1b2C3d4', 24), 'xoxb-' + body('A1b2-C3d4', 9)]) {
            expect(masked(text), text).toBe(false);
            expect(refused(text), text).toBe(false);
        }
    });

    test('la valeur COMMENCE par un caractère de sa classe : `-`, `_`, `.`, `+`, `/`, `=` en tête', () => {
        // Un refus n'a besoin que d'un PRÉFIXE de valeur : une classe de refus trop étroite ne
        // se voit que lorsque la valeur commence par le caractère qui lui manque.
        const cases: Array<[string, string]> = [
            ['Bearer', 'Bearer ' + '.' + body('A1.b2_C3-d4', 32)],
            ['Bearer', 'Bearer ' + '-' + body('A1.b2_C3-d4', 32)],
            ['Bearer', 'Bearer ' + '_' + body('A1.b2_C3-d4', 32)],
            ['Bearer', 'Bearer ' + '=' + body('A1.b2_C3-d4', 32)],
            ['xoxb-', 'xoxb-' + '-' + body('A1b2-C3d4', 20)],
            ['github_pat_', 'github_pat_' + '_' + body('A1_b2C3d4', 40)],
            ['Basic', 'Basic ' + '+' + body('A1b2C3d4+/=', 32)],
            ['Basic', 'Basic ' + '/' + body('A1b2C3d4+/=', 32)],
            ['Basic', 'Basic ' + '=' + body('A1b2C3d4+/=', 32)],
        ];
        for (const [family, text] of cases) {
            expect(masked(text), `${family} — masquage`).toBe(true);
            expect(refused(text), `${family} — refus`).toBe(true);
        }
        // Sens strict seulement : une valeur `Bearer` qui commence par `+` ou `/` n'est pas dans
        // la classe du masqueur (donc pas masquée) mais reste refusée à l'écriture.
        for (const first of ['+', '/']) {
            const text = 'Bearer ' + first + body('A1.b2_C3-d4', 32);
            expect(masked(text), `Bearer ${first}`).toBe(false);
            expect(refused(text), `Bearer ${first}`).toBe(true);
        }
    });

    test('le refus est FERMÉ : chaque forme secrète rend le payload non validable, en nommant le champ', () => {
        for (const { family, token, realistic } of FAMILIES) {
            for (const [prefix, context] of FOUR_CONTEXTS) {
                if (family === 'sk-' && context === 'lettre') continue;
                const p = goldenPayload();
                p.roles.SONNET.steps[0].note = prefix + token(realistic);
                const result = validateCascadePayload(p);
                expect(result.ok, `${family} « ${context} »`).toBe(false);
                expect(result.errors.some(e => e.includes('valeur secrète') && e.includes('steps[0].note')), `${family} « ${context} »`).toBe(true);
            }
        }
    });

    test('deux formes que le masqueur GAGNE : `github_pat_` et `Basic` sont désormais masqués, collés compris', () => {
        const pat = FAMILIES.find(f => f.family === 'github_pat_')!.token(40);
        const basic = FAMILIES.find(f => f.family === 'Basic')!.token(32);
        for (const prefix of ['', 'x', '9', '_']) {
            expect(redactSecrets(prefix + pat), `github_pat_ « ${prefix || 'début'} »`).not.toContain(pat);
            expect(redactSecrets(prefix + pat)).toContain('<redacted-gh-pat>');
            expect(redactSecrets(prefix + basic), `Basic « ${prefix || 'début'} »`).not.toContain(basic.slice('Basic '.length));
            expect(redactSecrets(prefix + basic)).toContain('Basic <redacted>');
        }
    });

    test('formes qui ne sont un jeton pour AUCUNE des deux couches : ni masquées, ni refusées', () => {
        const controls: Array<[string, string]> = [
            ['task-' + 'a'.repeat(24), 'task- n\'est pas une clé (ms#1619)'],
            ['disk-' + 'a'.repeat(24), 'disk-'],
            ['risk-' + 'a'.repeat(24), 'risk-'],
            ['desk-' + 'a'.repeat(24), 'desk-'],
            ['ghost_' + body('A1b2C3d4', 24), '`ghost_` n\'est aucun des cinq préfixes GitHub'],
            ['ghp_' + body('A1b2C3d4', 19), 'un `ghp_` de 19 caractères : sous le seuil du rejet (20)'],
            ['xoxo-' + body('A1b2C3d4', 24), '`xoxo-` n\'est aucun des préfixes Slack'],
            ['Basic auth', '« Basic » suivi d\'un mot court : prose, sous le seuil (20)'],
            ['Authorization: Basic', '« Basic » sans valeur'],
        ];
        for (const [text, label] of controls) {
            expect(masked(text), `masquage — ${label}`).toBe(false);
            expect(refused(text), `refus — ${label}`).toBe(false);
        }
    });

    test('#5700 — quoted JSON secret names masked by the publication layer are refused here too', () => {
        const forms = [
            '{"api_key": "abcd1234efgh"}',
            '{"api_key":"abcd1234efgh"}',
            "{'api_key': 'abcd1234efgh'}",
            '{\\"api_key\\": \\"abcd1234efgh\\"}',
        ];
        for (const text of forms) {
            expect(masked(text), `masquage — ${text}`).toBe(true);
            expect(refused(text), `refus — ${text}`).toBe(true);
        }
    });

    test('#5700 — la valeur ENTIÈRE est refusée, whatever it holds (rows of the review)', () => {
        const forms = [
            '{"api_key": "QWxhZGRpbjpvcGVuIHNlc2FtZQ=="}',
            '{"token": "123456789:AAFakeFakeFakeFakeFake"}',
            '{"password": "p@ssw0rd-1234"}',
            '{"password": "abcd1234!efgh"}',
            '{"private_key": "-----BEGIN RSA PRIVATE KEY-----\\nMIIEowIBAAKCAQEA\\n-----END-----"}',
            '{\\"password\\": \\"p@ss\\\\\\"w0rd-1234\\"}',
        ];
        for (const text of forms) {
            expect(masked(text), `masquage — ${text}`).toBe(true);
            expect(refused(text), `refus — ${text}`).toBe(true);
        }
    });

    test('#5700 — a URL path is not a secret; a URL that carries a password still is', () => {
        const path = '{"url": "docs/harness/readme.md"}';
        expect(masked(path), 'masquage — un chemin d\'URL').toBe(false);
        expect(refused(path), 'refus — un chemin d\'URL').toBe(false);
        const creds = '{"url": "https://user:invented-pass@host/db"}';
        expect(masked(creds), 'masquage — des identifiants dans une URL').toBe(true);
        expect(refused(creds), 'refus — des identifiants dans une URL').toBe(true);
    });
});
