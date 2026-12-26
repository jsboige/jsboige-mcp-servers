/**
 * Tests ClaudeSettingsService — #3545
 *
 * Couverture exigée par l'issue :
 *  - discrimination missing / valid-empty / invalid / ok
 *  - projection + hash canoniques (déterministes, exemptés exclus)
 *  - snapshot de comparaison : secrets JAMAIS publiés (digests), autres clés
 *    top-level par NOM seulement
 *  - canon : allow-list, valeurs secrètes/URLs suspectes rejetées
 *  - apply : préservation (ensure-present), enforce-value explicite, dry-run
 *    sans write, idempotence, fail-closed sur fichier invalide, détection
 *    concurrent-edit, backup + re-read validation, contrôle positif canon
 *
 * Tout se joue sur des répertoires FAKE (tmpdir) — jamais le settings réel.
 */

import { describe, it, test, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  redactUrlCredentials,
  URL_CANDIDATE_RE,
  readClaudeSettingsFile,
  projectSettings,
  projectSettingsSafe,
  redactValue,
  hashProjection,
  buildSnapshot,
  validateCanon,
  applyCanonToFile,
  findLatestClaudeSettingsSnapshot,
  isAllowedKeyPath,
  isObserveOnlyKeyPath,
  maskSecretValue,
  deletePath,
  ALLOWED_KEY_PATHS,
  OBSERVE_ONLY_KEY_PATHS,
  KEY_PATH_SEVERITY,
  CanonPayload,
} from '../ClaudeSettingsService.js';

let fakeDir: string;
let settingsPath: string;

beforeEach(() => {
  fakeDir = mkdtempSync(join(tmpdir(), 'claude-settings-test-'));
  settingsPath = join(fakeDir, 'settings.json');
});

afterEach(() => {
  rmSync(fakeDir, { recursive: true, force: true });
});

function writeSettings(obj: unknown): void {
  mkdirSync(join(settingsPath, '..'), { recursive: true });
  writeFileSync(settingsPath, JSON.stringify(obj, null, 2), 'utf-8');
}

describe('readClaudeSettingsFile — discrimination des états', () => {
  test('missing : fichier absent', async () => {
    const r = await readClaudeSettingsFile(settingsPath);
    expect(r.state).toBe('missing');
    expect(r.settings).toEqual({});
  });

  test('empty : fichier valide à 0 clés (≠ missing)', async () => {
    writeSettings({});
    const r = await readClaudeSettingsFile(settingsPath);
    expect(r.state).toBe('empty');
    expect(r.settings).toEqual({});
  });

  test('invalid : JSON cassé', async () => {
    writeFileSync(settingsPath, '{not json', 'utf-8');
    const r = await readClaudeSettingsFile(settingsPath);
    expect(r.state).toBe('invalid');
    expect(r.error).toMatch(/JSON invalide/);
  });

  test('invalid : racine non objet (array)', async () => {
    writeSettings([1, 2, 3]);
    const r = await readClaudeSettingsFile(settingsPath);
    expect(r.state).toBe('invalid');
    expect(r.error).toMatch(/racine non objet/);
  });

  test('ok : fichier valide avec clés + contentHash stable', async () => {
    writeSettings({ env: { ANTHROPIC_BASE_URL: 'https://relay.example' } });
    const r1 = await readClaudeSettingsFile(settingsPath);
    const r2 = await readClaudeSettingsFile(settingsPath);
    expect(r1.state).toBe('ok');
    expect(r1.contentHash).toBeDefined();
    expect(r1.contentHash).toBe(r2.contentHash);
  });

  test('tolère un BOM UTF-8 (#664)', async () => {
    writeFileSync(settingsPath, '﻿{"model": "sonnet"}', 'utf-8');
    const r = await readClaudeSettingsFile(settingsPath);
    expect(r.state).toBe('ok');
    expect(r.settings.model).toBe('sonnet');
  });
});

describe('projection + hash', () => {
  const settings = {
    env: {
      ANTHROPIC_BASE_URL: 'https://a.example',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: 280000,
      ANTHROPIC_API_KEY: 'sk-secret-value',       // hors allow-list => jamais projeté
      SOMETHING_UNRELATED: 'x',
    },
    model: 'opus',
    permissions: { allow: ['Bash'] },               // hors allow-list
  };

  test('projette uniquement les chemins allow-listés présents', () => {
    const p = projectSettings(settings);
    expect(p).toEqual({
      'env.ANTHROPIC_BASE_URL': 'https://a.example',
      'env.CLAUDE_CODE_AUTO_COMPACT_WINDOW': 280000,
      'model': 'opus',
    });
  });

  test('les exemptés sont exclus (canon par machine)', () => {
    const p = projectSettings(settings, ['env.CLAUDE_CODE_AUTO_COMPACT_WINDOW']);
    expect(p).not.toHaveProperty('env.CLAUDE_CODE_AUTO_COMPACT_WINDOW');
  });

  test('hash déterministe : ordre des clés indifférent', () => {
    const a = { 'model': 'opus', 'env.ANTHROPIC_BASE_URL': 'https://a.example' };
    const b = { 'env.ANTHROPIC_BASE_URL': 'https://a.example', 'model': 'opus' };
    expect(hashProjection(a)).toBe(hashProjection(b));
  });

  test('isAllowedKeyPath : allow-list stricte', () => {
    expect(isAllowedKeyPath('env.ANTHROPIC_BASE_URL')).toBe(true);
    expect(isAllowedKeyPath('env.ANTHROPIC_API_KEY')).toBe(false);   // sensible + hors liste
    expect(isAllowedKeyPath('permissions.allow')).toBe(false);
    expect(isAllowedKeyPath('hooks')).toBe(false);
    expect(ALLOWED_KEY_PATHS).not.toContain('env.ANTHROPIC_API_KEY');
  });

  test('#4347 isObserveOnlyKeyPath : observé mais jamais imposé — sous-ensemble de l allow-list', () => {
    expect(isObserveOnlyKeyPath('env.ANTHROPIC_BASE_URL')).toBe(true);
    expect(isObserveOnlyKeyPath('env.ANTHROPIC_DEFAULT_HAIKU_MODEL')).toBe(false);
    expect(isObserveOnlyKeyPath('model')).toBe(false);
    expect(isObserveOnlyKeyPath('env.ANTHROPIC_API_KEY')).toBe(false); // hors allow-list, pas observe-only
    // invariant structurel : tout chemin observe-only DOIT rester allow-listé
    // (sinon compare/snapshot perdent l'observation).
    for (const p of OBSERVE_ONLY_KEY_PATHS) {
      expect(isAllowedKeyPath(p)).toBe(true);
    }
  });
});

describe('buildSnapshot — non-divulgation des secrets à la sérialisation', () => {
  test('clés env sensibles masquées en digest, jamais la valeur', async () => {
    const read = await readClaudeSettingsFileFrom(settingsPath, {
      env: {
        ANTHROPIC_API_KEY: 'sk-ant-supersecret-value-123',
        ANTHROPIC_AUTH_TOKEN: 'tok_abc',
        ANTHROPIC_BASE_URL: 'https://relay.example',
      },
      permissions: { allow: ['Bash(ls*)'] },
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [] }] },
      apiKeyHelper: '/usr/local/bin/helper.sh',
      model: 'sonnet',
    });
    const snap = buildSnapshot(read, 'machine-x', '2026-09-08T10:00:00Z');

    const serialized = JSON.stringify(snap);
    // Le secret ne doit JAMAIS apparaître dans la sérialisation
    expect(serialized).not.toContain('sk-ant-supersecret');
    expect(serialized).not.toContain('tok_abc');
    expect(serialized).not.toContain('helper.sh');
    expect(serialized).not.toContain('Bash(ls*)');

    // Présence attestée par digest
    expect(snap.maskedEnvKeys['ANTHROPIC_API_KEY']).toMatch(/^<set:len=\d+:sha256=[0-9a-f]{8}>$/);
    expect(snap.maskedEnvKeys['ANTHROPIC_AUTH_TOKEN']).toMatch(/^<set:len=\d+:sha256=[0-9a-f]{8}>$/);

    // Autres clés top-level : NOMS seulement
    expect(snap.otherTopLevelKeys).toContain('permissions');
    expect(snap.otherTopLevelKeys).toContain('hooks');
    expect(snap.otherTopLevelKeys).toContain('apiKeyHelper');

    // Harmonisation : allow-list uniquement, valeurs claires
    expect(snap.harmonization).toEqual({
      'env.ANTHROPIC_BASE_URL': 'https://relay.example',
      'model': 'sonnet',
    });
    expect(snap.state).toBe('ok');
    expect(snap.projectionHash).toBe(hashProjection(snap.harmonization));
  });

  test('#4186 : clé allow-listée au nom contenant TOKEN (MAX_CONTEXT_TOKENS) non masquée', async () => {
    const read = await readClaudeSettingsFileFrom(settingsPath, {
      env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: 280000 },
    });
    const snap = buildSnapshot(read, 'machine-x', '2026-09-08T10:00:00Z');
    // La valeur (un entier non secret) reste observable à distance
    expect(snap.maskedEnvKeys['CLAUDE_CODE_MAX_CONTEXT_TOKENS']).toBeUndefined();
    expect(snap.harmonization['env.CLAUDE_CODE_MAX_CONTEXT_TOKENS']).toBe(280000);
    expect(snap.state).toBe('ok');
  });

  test('état missing snapshoté tel quel (couverture détectable côté compare)', async () => {
    const read = await readClaudeSettingsFile(settingsPath); // absent
    const snap = buildSnapshot(read, 'machine-x', '2026-09-08T10:00:00Z');
    expect(snap.state).toBe('missing');
    expect(snap.harmonization).toEqual({});
  });
});

describe('buildSnapshot — couverture des hooks (#4243)', () => {
  test('aucun hooks : coverage vide (≠ champ absent d’un ancien collecteur)', async () => {
    const read = await readClaudeSettingsFileFrom(settingsPath, { env: {} });
    const snap = buildSnapshot(read, 'machine-x', '2026-10-22T10:00:00Z');
    expect(snap.hookCoverage).toEqual([]);
    // Le champ est SÉRIALISÉ : c’est ce qui distingue « pas de hook » de
    // « collecteur antérieur qui ne savait pas regarder ».
    expect(JSON.stringify(snap)).toContain('hookCoverage');
  });

  test('garde câblé : événement + matcher + basename, digest à la place du raw', async () => {
    const command = 'node "D:/dev/roo-extensions/scripts/hooks/guard-bash-composite.js"';
    const read = await readClaudeSettingsFileFrom(settingsPath, {
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }] },
    });
    const snap = buildSnapshot(read, 'machine-x', '2026-10-22T10:00:00Z');

    expect(snap.hookCoverage).toEqual([
      {
        event: 'PreToolUse',
        matcher: 'Bash',
        scripts: ['guard-bash-composite.js'],
        commandDigest: expect.stringMatching(/^[0-9a-f]{16}$/),
      },
    ]);
    // Le chemin complet et la ligne de commande ne sortent jamais.
    const serialized = JSON.stringify(snap);
    expect(serialized).not.toContain('D:/dev/roo-extensions');
    expect(serialized).not.toContain('node ');
  });

  test('un token dans la commande n’est jamais publié', async () => {
    const read = await readClaudeSettingsFileFrom(settingsPath, {
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'node C:/h/guard.js --token=sk-live-supersecret' }] },
        ],
      },
    });
    const snap = buildSnapshot(read, 'machine-x', '2026-10-22T10:00:00Z');
    const serialized = JSON.stringify(snap);
    expect(serialized).not.toContain('sk-live-supersecret');
    expect(serialized).not.toContain('C:/h/guard.js');
    expect(snap.hookCoverage?.[0].scripts).toEqual(['guard.js']);
  });

  test('deux hooks de même basename restent distinguables par le digest', async () => {
    const read = await readClaudeSettingsFileFrom(settingsPath, {
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'node a/guard.js' }] },
          { matcher: 'Write', hooks: [{ type: 'command', command: 'node b/guard.js' }] },
        ],
      },
    });
    const snap = buildSnapshot(read, 'machine-x', '2026-10-22T10:00:00Z');
    const digests = (snap.hookCoverage || []).map(e => e.commandDigest);
    expect(digests).toHaveLength(2);
    expect(new Set(digests).size).toBe(2);
  });

  test('formes inattendues : jamais d’exception, jamais de contenu', async () => {
    const shapes: unknown[] = [
      { hooks: 'not-an-object' },
      { hooks: [] },
      { hooks: { PreToolUse: 'not-an-array' } },
      { hooks: { PreToolUse: [null, 42, { matcher: 7, hooks: [{ command: 123 }] }] } },
      { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '' }] }] } },
    ];
    for (const shape of shapes) {
      const read = await readClaudeSettingsFileFrom(settingsPath, shape as Record<string, unknown>);
      const snap = buildSnapshot(read, 'machine-x', '2026-10-22T10:00:00Z');
      expect(snap.hookCoverage).toEqual([]);
    }
  });

  test('matcher absent → null, événements et entrées rendus dans un ordre stable', async () => {
    const read = await readClaudeSettingsFileFrom(settingsPath, {
      hooks: {
        PostToolUse: [{ hooks: [{ type: 'command', command: 'bash /s/post.sh' }] }],
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'bash /s/pre.sh' }] }],
      },
    });
    const snap = buildSnapshot(read, 'machine-x', '2026-10-22T10:00:00Z');
    expect(snap.hookCoverage?.map(e => [e.event, e.matcher, e.scripts])).toEqual([
      ['PostToolUse', null, ['post.sh']],
      ['PreToolUse', 'Bash', ['pre.sh']],
    ]);
  });
});

describe('validateCanon — allow-list + valeurs sûres', () => {
  // #4347 — env.ANTHROPIC_BASE_URL n'est plus un exemple de clé canon
  // (observe-only) : le fixture de contrôle positif porte une clé imposable.
  const baseCanon: CanonPayload = {
    version: '2026.09.08-1',
    mode: 'ensure-present',
    keys: { 'env.ANTHROPIC_DEFAULT_HAIKU_MODEL': 'claude-haiku-5-5[1m]' },
  };

  test('contrôle positif : canon valide produit un hash', () => {
    const v = validateCanon(baseCanon);
    expect(v.valid).toBe(true);
    expect(v.canonHash).toMatch(/^[0-9a-f]{64}$/);
  });

  test('chemin hors allow-list rejeté', () => {
    const v = validateCanon({ ...baseCanon, keys: { 'permissions.allow': ['x'] } });
    expect(v.valid).toBe(false);
    expect(v.problems.join()).toMatch(/non allow-listé/);
  });

  test('chemin sensible rejeté même s il était allow-listé', () => {
    const v = validateCanon({ ...baseCanon, keys: { 'env.ANTHROPIC_API_KEY': 'whatever' } });
    expect(v.valid).toBe(false);
  });

  // #4186 — non-régression : clé allow-listée dont le nom contient la
  // sous-chaine `TOKEN` (dans `TOKENS`) doit être ACCEPTÉE, pas rejetée
  // par le détecteur de secrets /TOKEN/i.
  test('#4186 : env.CLAUDE_CODE_MAX_CONTEXT_TOKENS allow-listée passe la validation', () => {
    const v = validateCanon({ ...baseCanon, keys: { 'env.CLAUDE_CODE_MAX_CONTEXT_TOKENS': 1000000 } });
    expect(v.valid).toBe(true);
  });

  test('valeur au pattern secret rejetée (sk-, ghp_, hex64, BEGIN KEY)', () => {
    for (const bad of ['sk-ant-123', 'ghp_abcdef', 'a'.repeat(64), '-----BEGIN PRIVATE KEY-----']) {
      const v = validateCanon({ ...baseCanon, keys: { 'model': bad } });
      expect(v.valid).toBe(false);
      expect(v.problems.join()).toMatch(/secret/);
    }
  });

  test('BASE_URL : credentials inline rejetés', () => {
    const v = validateCanon({ ...baseCanon, keys: { 'env.ANTHROPIC_BASE_URL': 'https://user:pass@relay.example' } });
    expect(v.valid).toBe(false);
    expect(v.problems.join()).toMatch(/credentials inline/);
  });

  test('BASE_URL : query avec paramètre token rejeté', () => {
    const v = validateCanon({ ...baseCanon, keys: { 'env.ANTHROPIC_BASE_URL': 'https://relay.example/?token=abc' } });
    expect(v.valid).toBe(false);
    expect(v.problems.join()).toMatch(/paramètre de query interdit/);
  });

  test('BASE_URL : protocole non http(s) rejeté', () => {
    const v = validateCanon({ ...baseCanon, keys: { 'env.ANTHROPIC_BASE_URL': 'file:///etc/passwd' } });
    expect(v.valid).toBe(false);
  });

  test('#4347 BASE_URL : refusée dans un canon (observe-only), les DEUX modes — même URL propre', () => {
    // Le chemin reste allow-listé (observation) mais aucun canon ne peut
    // l'imposer : la topologie de routage est par machine.
    expect(isAllowedKeyPath('env.ANTHROPIC_BASE_URL')).toBe(true);
    for (const mode of ['ensure-present', 'enforce-value'] as const) {
      const v = validateCanon({ ...baseCanon, mode, keys: { 'env.ANTHROPIC_BASE_URL': 'https://relay.example/v1' } });
      expect(v.valid).toBe(false);
      expect(v.problems.join()).toMatch(/observé seulement \(routage machine\), interdit dans un canon : env\.ANTHROPIC_BASE_URL/);
    }
  });

  test('objets/valeurs composites rejetés (scalaires uniquement)', () => {
    const v = validateCanon({ ...baseCanon, keys: { 'model': { nested: true } } });
    expect(v.valid).toBe(false);
    expect(v.problems.join()).toMatch(/type non supporté/);
  });

  test('version et mode requis', () => {
    expect(validateCanon({ ...baseCanon, version: '' }).valid).toBe(false);
    expect(validateCanon({ ...baseCanon, mode: 'overwrite-everything' as any }).valid).toBe(false);
  });
});

describe('clés harnais serré #3657 (canon settings #3924) — v2 allow-list', () => {
  const harnessKeys: Record<string, unknown> = {
    'env.ENABLE_TOOL_SEARCH': 'true',
    'disableBundledSkills': true,
    'disableClaudeAiConnectors': true,
    'disableRemoteControl': true,
    'outputStyle': 'Proactive',
  };

  test('les 5 clés harnais scalaires passent la validation canon (booléens inclus)', () => {
    const v = validateCanon({ version: '2026.09.29-1', mode: 'enforce-value', keys: harnessKeys });
    expect(v.valid).toBe(true);
    expect(v.canonHash).toMatch(/^[0-9a-f]{64}$/);
  });

  test('les clés harnais sont allow-listées et couvertes par la projection', () => {
    for (const p of Object.keys(harnessKeys)) {
      expect(isAllowedKeyPath(p)).toBe(true);
      expect(ALLOWED_KEY_PATHS).toContain(p);
    }
    const settings = {
      env: { ENABLE_TOOL_SEARCH: 'true' },
      disableBundledSkills: true,
      disableClaudeAiConnectors: true,
      disableRemoteControl: true,
      outputStyle: 'Proactive',
      model: 'sonnet[1m]',
    };
    const proj = projectSettings(settings as Record<string, unknown>);
    expect(proj['env.ENABLE_TOOL_SEARCH']).toBe('true');
    expect(proj['disableBundledSkills']).toBe(true);
    expect(proj['disableClaudeAiConnectors']).toBe(true);
    expect(proj['disableRemoteControl']).toBe(true);
    expect(proj['outputStyle']).toBe('Proactive');
  });

  test('permissions.*/hooks restent hors allow-list (séparation des pouvoirs — le deny/mode sont portés par Deploy-GlobalConfig.ps1 #3924)', () => {
    for (const p of ['permissions.mode', 'permissions.deny', 'permissions.allow', 'hooks.PreToolUse']) {
      const v = validateCanon({ version: '2026.09.29-1', mode: 'ensure-present', keys: { [p]: 'auto-approve' } });
      expect(v.valid).toBe(false);
      expect(v.problems.join()).toMatch(/non allow-listé/);
    }
  });
});

describe('env.CLAUDE_CODE_SUBAGENT_MODEL — publié en clair dans le snapshot (rx#5065)', () => {
  const PATH = 'env.CLAUDE_CODE_SUBAGENT_MODEL';

  test('allow-listé et classé CRITICAL (même classe que les ANTHROPIC_DEFAULT_*_MODEL)', () => {
    expect(isAllowedKeyPath(PATH)).toBe(true);
    expect(ALLOWED_KEY_PATHS).toContain(PATH);
    expect(KEY_PATH_SEVERITY[PATH]).toBe('CRITICAL');
    expect(isObserveOnlyKeyPath(PATH)).toBe(false);
  });

  test('le snapshot porte le nom ET la valeur, jamais un digest masqué', async () => {
    writeSettings({
      env: {
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-5.2[1m]',
        CLAUDE_CODE_SUBAGENT_MODEL: 'sonnet',
        ANTHROPIC_API_KEY: 'sk-ant-should-stay-masked-0123456789',
      },
    });
    const read = await readClaudeSettingsFile(settingsPath);
    const snap = buildSnapshot(read, 'test-seat', '2026-12-01T00:00:00.000Z');

    expect(snap.harmonization[PATH]).toBe('sonnet');
    expect(snap.harmonization['env.ANTHROPIC_DEFAULT_SONNET_MODEL']).toBe('glm-5.2[1m]');
    expect(snap.maskedEnvKeys).not.toHaveProperty('CLAUDE_CODE_SUBAGENT_MODEL');
    expect(snap.maskedEnvKeys.ANTHROPIC_API_KEY).toMatch(/^<set:len=\d+:sha256=[0-9a-f]{8}>$/);
    expect(snap.otherTopLevelKeys).not.toContain(PATH);
  });

  test('absent du fichier => absent de la projection (pas de valeur fabriquée)', async () => {
    writeSettings({ env: { ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-5.2[1m]' } });
    const read = await readClaudeSettingsFile(settingsPath);
    const snap = buildSnapshot(read, 'test-seat', '2026-12-01T00:00:00.000Z');
    expect(snap.harmonization).not.toHaveProperty(PATH);
    expect(Object.keys(snap.harmonization)).toEqual(['env.ANTHROPIC_DEFAULT_SONNET_MODEL']);
  });

  test('un canon peut imposer la clé (apply write), comme les autres chemins de modèle', async () => {
    writeSettings({ env: { ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-5.2[1m]' } });
    const v = validateCanon({ version: '2026.12.01-1', mode: 'enforce-value', keys: { [PATH]: 'sonnet' } });
    expect(v.valid).toBe(true);
    const res = await applyCanonToFile(
      settingsPath,
      { version: '2026.12.01-1', mode: 'enforce-value', keys: { [PATH]: 'sonnet' } },
      { dryRun: false }
    );
    expect(res.applied).toBe(true);
    const onDisk = JSON.parse(readFileSync(settingsPath, 'utf-8')) as Record<string, { env: Record<string, string> }>;
    expect(onDisk.env.CLAUDE_CODE_SUBAGENT_MODEL).toBe('sonnet');
    expect(onDisk.env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('glm-5.2[1m]');
  });
});

describe('libellés /model + sémantique « absent » (ASK claudish 22/10)', () => {
  const labelPaths = [
    'env.ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION',
    'env.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME',
    'env.ANTHROPIC_DEFAULT_FABLE_MODEL_DESCRIPTION',
    'env.ANTHROPIC_DEFAULT_FABLE_MODEL_NAME',
    'env.ANTHROPIC_DEFAULT_HAIKU_MODEL_DESCRIPTION',
    'env.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME',
    'env.ANTHROPIC_DEFAULT_OPUS_MODEL_DESCRIPTION',
    'env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME',
    'env.ANTHROPIC_DEFAULT_SONNET_MODEL_DESCRIPTION',
    'env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME',
  ];

  test('les 10 chemins de libellés sont allow-listés, projetés et CRITICAL', () => {
    for (const p of labelPaths) {
      expect(isAllowedKeyPath(p)).toBe(true);
      expect(ALLOWED_KEY_PATHS).toContain(p);
      expect(KEY_PATH_SEVERITY[p]).toBe('CRITICAL');
    }
    const settings = {
      env: {
        ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: 'GLM 5.2 (z.ai)',
        ANTHROPIC_DEFAULT_SONNET_MODEL_DESCRIPTION: 'Coding plan via gc@',
      },
    };
    const proj = projectSettings(settings as Record<string, unknown>);
    expect(proj['env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME']).toBe('GLM 5.2 (z.ai)');
    expect(proj['env.ANTHROPIC_DEFAULT_SONNET_MODEL_DESCRIPTION']).toBe('Coding plan via gc@');
  });

  test('canon de libellés complet passe la validation', () => {
    const keys: Record<string, unknown> = {
      'env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME': 'Opus relay',
      'env.ANTHROPIC_DEFAULT_OPUS_MODEL_DESCRIPTION': 'Opus-class via relay',
      'env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME': 'GLM 5.2 (z.ai)',
      'env.ANTHROPIC_DEFAULT_SONNET_MODEL_DESCRIPTION': 'Coding plan',
      'env.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME': 'qwen-flash',
      'env.ANTHROPIC_DEFAULT_HAIKU_MODEL_DESCRIPTION': 'Haiku-class',
      'env.ANTHROPIC_DEFAULT_FABLE_MODEL_NAME': 'fable-relay',
      'env.ANTHROPIC_DEFAULT_FABLE_MODEL_DESCRIPTION': 'Fable-class',
    };
    const v = validateCanon({ version: '2026.10.22-1', mode: 'enforce-value', keys });
    expect(v.valid).toBe(true);
    expect(v.canonHash).toMatch(/^[0-9a-f]{64}$/);
  });

  test('null accepté comme marqueur de suppression ; undefined toujours rejeté ; chaîne vide toujours rejetée', () => {
    const withNull = validateCanon({
      version: '2026.10.22-1', mode: 'enforce-value',
      keys: { 'env.ANTHROPIC_CUSTOM_MODEL_OPTION': null as unknown as string },
    });
    expect(withNull.valid).toBe(true);
    expect(withNull.problems).toHaveLength(0);

    const withUndefined = validateCanon({
      version: '2026.10.22-1', mode: 'enforce-value',
      keys: { 'env.ANTHROPIC_CUSTOM_MODEL_OPTION': undefined as unknown as string },
    });
    expect(withUndefined.valid).toBe(false);
    expect(withUndefined.problems.join()).toMatch(/undefined interdit/);

    const withEmpty = validateCanon({
      version: '2026.10.22-1', mode: 'enforce-value',
      keys: { 'env.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME': '' },
    });
    expect(withEmpty.valid).toBe(false);
    expect(withEmpty.problems.join()).toMatch(/chaîne vide interdite/);
  });

  test('hash canon : les marqueurs null sont OMIS (un canon « clé absente » converge vers un fichier sans la clé)', () => {
    // Canon A : null sur CUSTOM_MODEL_OPTION + valeurs sur deux autres clés.
    const canonA = validateCanon({
      version: 'v', mode: 'enforce-value',
      keys: {
        'env.ANTHROPIC_CUSTOM_MODEL_OPTION': null as unknown as string,
        'env.ANTHROPIC_DEFAULT_SONNET_MODEL': 'glm-5.2[1m]',
        'env.CLAUDE_CODE_AUTO_COMPACT_WINDOW': 280000,
      },
    });
    // Canon B : même chose SANS l'entrée null du tout.
    const canonB = validateCanon({
      version: 'v', mode: 'enforce-value',
      keys: {
        'env.ANTHROPIC_DEFAULT_SONNET_MODEL': 'glm-5.2[1m]',
        'env.CLAUDE_CODE_AUTO_COMPACT_WINDOW': 280000,
      },
    });
    expect(canonA.valid).toBe(true);
    expect(canonB.valid).toBe(true);
    expect(canonA.canonHash).toBe(canonB.canonHash);
    // Et ce hash est atteignable par un fichier réel sans la clé :
    const onDisk = {
      env: {
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-5.2[1m]',
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: 280000,
      },
    };
    expect(hashProjection(projectSettings(onDisk))).toBe(canonA.canonHash);
  });

  test('apply : null SUPPRIME la clé (les deux modes), les voisines hors allow-list intactes', async () => {
    writeSettings({
      env: {
        ANTHROPIC_CUSTOM_MODEL_OPTION: 'glm-5.2-opus',
        ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: 'Opus GLM',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.2[1m]',
        UNRELATED_SECRET_KEY: 'keep-me',
      },
    });
    const removalCanon: CanonPayload = {
      version: '2026.10.22-1',
      mode: 'ensure-present', // la suppression est le dual de la présence : mode-indépendante
      keys: {
        'env.ANTHROPIC_CUSTOM_MODEL_OPTION': null as unknown as string,
        'env.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME': null as unknown as string,
      },
    };
    const res = await applyCanonToFile(settingsPath, removalCanon, { now: () => '2026-10-22T18:00:00Z', backup: false });

    const after = JSON.parse(readFileSync(settingsPath, 'utf-8'));
    expect(after.env).not.toHaveProperty('ANTHROPIC_CUSTOM_MODEL_OPTION');
    expect(after.env).not.toHaveProperty('ANTHROPIC_CUSTOM_MODEL_OPTION_NAME');
    expect(after.env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('glm-5.2[1m]');   // voisin allow-listé intact
    expect(after.env.UNRELATED_SECRET_KEY).toBe('keep-me');               // hors allow-list : jamais touché

    const removed = res.changes.filter(c => c.action === 'removed');
    expect(removed).toHaveLength(2);
    expect(removed.map(c => c.path).sort()).toEqual([
      'env.ANTHROPIC_CUSTOM_MODEL_OPTION',
      'env.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME',
    ]);
    expect(removed[0].before).toBeDefined();
    expect(removed[0].after).toBeNull();
    // La vérification post-write converge (projection sans les clés supprimées).
    expect(res.verification?.success).toBe(true);
  });

  test('apply : null sur clé déjà absente = no-op idempotent (aucune réécriture)', async () => {
    writeSettings({ env: { ANTHROPIC_BASE_URL: 'https://stable.example' } });
    const before = readFileSync(settingsPath, 'utf-8');
    const removalCanon: CanonPayload = {
      version: '2026.10.22-1', mode: 'enforce-value',
      keys: { 'env.ANTHROPIC_CUSTOM_MODEL_OPTION': null as unknown as string },
    };
    const res = await applyCanonToFile(settingsPath, removalCanon, { now: () => '2026-10-22T18:00:00Z', backup: false });
    // Contrat no-op préexistant (#4185) : applied=true (la passe a tourné et
    // VÉRIFIÉ par relecture), fichier inchangé, skip explicite.
    expect(readFileSync(settingsPath, 'utf-8')).toBe(before);
    expect(res.skipped.some(s => s.reason === 'déjà absent (null)')).toBe(true);
    expect(res.verification?.performed).toBe(true);
    expect(res.verification?.success).toBe(true);
  });

  test('apply : dry-run rapporte la suppression SANS écrire', async () => {
    writeSettings({ env: { ANTHROPIC_CUSTOM_MODEL_OPTION: 'glm-5.2-opus' } });
    const removalCanon: CanonPayload = {
      version: '2026.10.22-1', mode: 'enforce-value',
      keys: { 'env.ANTHROPIC_CUSTOM_MODEL_OPTION': null as unknown as string },
    };
    const res = await applyCanonToFile(settingsPath, removalCanon, { dryRun: true });
    expect(res.applied).toBe(false);
    expect(res.changes.some(c => c.action === 'removed')).toBe(true);
    const after = JSON.parse(readFileSync(settingsPath, 'utf-8'));
    expect(after.env.ANTHROPIC_CUSTOM_MODEL_OPTION).toBe('glm-5.2-opus'); // intact
  });

  test('deletePath : supprime la feuille, préserve parents et voisins ; false si absent', () => {
    const target: Record<string, unknown> = {
      env: { A: 1, B: 2 },
      model: 'x',
    };
    expect(deletePath(target, 'env.A')).toBe(true);
    expect((target.env as Record<string, unknown>).A).toBeUndefined();
    expect((target.env as Record<string, unknown>).B).toBe(2);   // voisin intact
    expect(target.env).toEqual({ B: 2 });                          // parent préservé
    expect(deletePath(target, 'env.A')).toBe(false);               // déjà absent
    expect(deletePath(target, 'modelMap.opus')).toBe(false);       // parent inexistant
  });
});

describe('applyCanonToFile', () => {
  // #4347 — le fixture canon ne porte plus BASE_URL (observe-only, refusé en
  // validation) ; la clé imposable exemplaire est le rôle haiku.
  const canon: CanonPayload = {
    version: '2026.09.08-1',
    mode: 'ensure-present',
    keys: {
      'env.ANTHROPIC_DEFAULT_HAIKU_MODEL': 'claude-haiku-5-5[1m]',
      'env.CLAUDE_CODE_AUTO_COMPACT_WINDOW': 280000,
    },
  };

  test('ensure-present : pose les absentes, PRÉSERVE les existantes (choix machine)', async () => {
    writeSettings({
      env: {
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-4-5-20251001[1m]',
        ANTHROPIC_BASE_URL: 'https://local-choice.example',
        OTHER: 'keep',
      },
      permissions: { allow: ['Bash'] },
    });
    const res = await applyCanonToFile(settingsPath, canon, { now: () => '2026-09-08T10:00:00Z' });

    const after = JSON.parse(readFileSync(settingsPath, 'utf-8'));
    expect(after.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('claude-haiku-4-5-20251001[1m]'); // préservé
    expect(after.env.ANTHROPIC_BASE_URL).toBe('https://local-choice.example');             // jamais appliqué (#4347)
    expect(after.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe(280000);                        // posé
    expect(after.env.OTHER).toBe('keep');                                                  // intact
    expect(after.permissions).toEqual({ allow: ['Bash'] });                                // jamais touché

    const preserved = res.changes.find(c => c.action === 'preserved');
    expect(preserved?.path).toBe('env.ANTHROPIC_DEFAULT_HAIKU_MODEL');
    expect(preserved?.before).toBe('claude-haiku-4-5-20251001[1m]');
  });

  test('enforce-value : écrase explicitement', async () => {
    writeSettings({ env: { ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-4-5-20251001[1m]' } });
    await applyCanonToFile(settingsPath, { ...canon, mode: 'enforce-value' }, { now: () => '2026-09-08T10:00:00Z' });
    const after = JSON.parse(readFileSync(settingsPath, 'utf-8'));
    expect(after.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('claude-haiku-5-5[1m]');
  });

  test('dry-run : AUCUN write, AUCUN backup', async () => {
    writeSettings({ env: { ANTHROPIC_BASE_URL: 'https://old.example' } });
    const before = readFileSync(settingsPath, 'utf-8');
    const res = await applyCanonToFile(settingsPath, canon, { dryRun: true });
    expect(res.applied).toBe(false);
    expect(readFileSync(settingsPath, 'utf-8')).toBe(before);
    expect(existsSync(`${settingsPath}.backup-2026-09-08T10-00-00Z`)).toBe(false);
  });

  test('idempotent : second apply ne réécrit pas (déjà conforme)', async () => {
    writeSettings({});
    await applyCanonToFile(settingsPath, canon, { now: () => '2026-09-08T10:00:00Z', backup: false });
    const first = readFileSync(settingsPath, 'utf-8');
    const res2 = await applyCanonToFile(settingsPath, canon, { now: () => '2026-09-08T10:00:00Z', backup: false });
    expect(readFileSync(settingsPath, 'utf-8')).toBe(first);
    expect(res2.skipped.some(s => s.reason === 'déjà conforme')).toBe(true);
  });

  test('#4185 défaut 2 : apply no-op RELIT le fichier (observé depuis une relecture, pas recopié)', async () => {
    // Chemin !wouldWrite : l'ancien code recopiait observedHash = expectedHash SANS
    // relire (vérification tautologique). La fix relit le fichier et hashe la
    // projection réellement observée.
    //
    // Note de méthode : à no-op, expectedHash est calculé sur `working` qui egale
    // toujours le contenu fichier (clés conformes ou préservées) — AUCUN état
    // on-disk statique ne discrimine l'ancien du nouveau code. Le cas
    // discriminant est une mutation on-disk ENTRE la lecture de préparation et la
    // vérification (le test falsifiable ai-01), non déterministe en unitaire sans
    // injection de la fonction de lecture. Ce test épingle le contrat observable :
    // observedHash = hash de la projection RELUE du disque, recalculée
    // indépendamment.
    const enforceCanon: CanonPayload = {
      version: '2026.09.08-1',
      mode: 'enforce-value',
      keys: { 'env.CLAUDE_CODE_AUTO_COMPACT_WINDOW': 280000 },
    };
    // Fichier déjà conforme => no-op (!wouldWrite).
    writeSettings({ env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: 280000 } });
    const res = await applyCanonToFile(settingsPath, enforceCanon, { now: () => '2026-09-08T10:00:00Z', backup: false });
    expect(res.verification?.performed).toBe(true);
    expect(res.verification?.success).toBe(true);
    // L'observé est le hash de la projection relue du fichier réel — recalculé
    // ici indépendamment depuis le disque, pas une recopie de expectedHash.
    const onDisk = JSON.parse(readFileSync(settingsPath, 'utf-8'));
    const expectedObserved = hashProjection(projectSettings(onDisk));
    expect(res.verification?.observedHash).toBe(expectedObserved);
  });

  test('fail closed : fichier invalide => aucun write', async () => {
    writeFileSync(settingsPath, '{broken', 'utf-8');
    await expect(applyCanonToFile(settingsPath, canon)).rejects.toThrow(/fail closed/);
    expect(readFileSync(settingsPath, 'utf-8')).toBe('{broken');
  });

  test('backup créé puis re-read validé (verification.success)', async () => {
    writeSettings({ env: {} });
    const res = await applyCanonToFile(settingsPath, canon, { now: () => '2026-09-08T10:00:00Z' });
    expect(res.backupPath).toMatch(/backup-2026-09-08T10-00-00Z/);
    expect(existsSync(res.backupPath!)).toBe(true);
    expect(res.verification?.performed).toBe(true);
    expect(res.verification?.success).toBe(true);
  });

  test('#3998 verification échoue + backup:false → rollback depuis le snapshot mémoire', async () => {
    writeSettings({ env: { ANTHROPIC_BASE_URL: 'https://pre-state.example', KEEP: 'yes' } });
    // Corrompre le write de l'apply (tmp) : le re-read post-write voit un JSON
    // invalide → hash mismatch → rollback. backup:false = aucun backupPath —
    // avant #3998, l'état corrompu restait sur disque.
    const fsMod = await import('fs');
    const originalWriteFile = fsMod.promises.writeFile;
    let corrupted = false;
    (fsMod.promises as any).writeFile = async function patched(pathP: any, data: any, opts: any) {
      if (!corrupted && String(pathP).includes('.tmp-')) {
        corrupted = true;
        return originalWriteFile.call(fsMod.promises, pathP, '{"corrupted-not-json', 'utf-8');
      }
      return originalWriteFile.call(fsMod.promises, pathP, data, opts);
    };
    try {
      await expect(
        applyCanonToFile(settingsPath, { ...canon, mode: 'enforce-value' }, { now: () => '2026-09-08T10:00:00Z', backup: false })
      ).rejects.toThrow(/restauré/);
    } finally {
      (fsMod.promises as any).writeFile = originalWriteFile;
    }
    // L'état pré-apply doit être restauré, pas laissé corrompu
    const after = JSON.parse(readFileSync(settingsPath, 'utf-8'));
    expect(after.env.ANTHROPIC_BASE_URL).toBe('https://pre-state.example');
    expect(after.env.KEEP).toBe('yes');
  });

  test("#3998 verification échoue + fichier absent avant apply → rollback restaure l'absence", async () => {
    // Pas de writeSettings : le fichier n'existe pas avant l'apply. Le rollback
    // doit supprimer le fichier créé (état pré-apply = absent), pas y laisser
    // du contenu non vérifié.
    const fsMod = await import('fs');
    const originalWriteFile = fsMod.promises.writeFile;
    let corrupted = false;
    (fsMod.promises as any).writeFile = async function patched(pathP: any, data: any, opts: any) {
      if (!corrupted && String(pathP).includes('.tmp-')) {
        corrupted = true;
        return originalWriteFile.call(fsMod.promises, pathP, '{"corrupted-not-json', 'utf-8');
      }
      return originalWriteFile.call(fsMod.promises, pathP, data, opts);
    };
    try {
      await expect(
        applyCanonToFile(settingsPath, { ...canon, mode: 'enforce-value' }, { now: () => '2026-09-08T10:00:00Z', backup: false })
      ).rejects.toThrow(/restauré/);
    } finally {
      (fsMod.promises as any).writeFile = originalWriteFile;
    }
    expect(existsSync(settingsPath)).toBe(false);
  });

  test('concurrent edit détecté : fichier modifié entre lecture et write => abort', async () => {
    writeSettings({ env: {} });
    // Course déterministe : le backup (copyFile) s'exécute ENTRE la lecture initiale
    // et la relecture pré-write de applyCanonToFile — on y injecte une mutation
    // externe du settings ; la garde pré-write doit voir un hash différent et avorter.
    const fsMod = await import('fs');
    const originalCopyFile = fsMod.promises.copyFile;
    let injected = false;
    (fsMod.promises as any).copyFile = async function patched(...args: any[]) {
      if (!injected) {
        injected = true;
        writeFileSync(settingsPath, JSON.stringify({ env: { INJECTED: true } }), 'utf-8');
      }
      return originalCopyFile.apply(fsMod.promises, args as any);
    };
    try {
      await expect(
        applyCanonToFile(settingsPath, canon, { now: () => '2026-09-08T10:00:00Z' })
      ).rejects.toThrow(/concurrent edit/i);
    } finally {
      (fsMod.promises as any).copyFile = originalCopyFile;
    }
    // L'apply n'a PAS écrasé la mutation externe
    const after = JSON.parse(readFileSync(settingsPath, 'utf-8'));
    expect(after.env.INJECTED).toBe(true);
  });

  test('fichier absent : apply ensure-present crée le fichier avec les clés canon', async () => {
    const res = await applyCanonToFile(settingsPath, canon, { now: () => '2026-09-08T10:00:00Z' });
    expect(res.applied).toBe(true);
    const after = JSON.parse(readFileSync(settingsPath, 'utf-8'));
    expect(after.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('claude-haiku-5-5[1m]');
    expect(after.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe(280000);
  });

  test('#4347 : chemin observe-only JAMAIS appliqué — skip explicite, valeur locale intacte (défense en profondeur)', async () => {
    // Simule le « file mode » : un canon construit sans repasser par
    // validateCanon (qui refuserait déjà) atteint applyCanonToFile direct.
    // applyCanonToFile doit sauter le chemin de son propre chef.
    writeSettings({ env: { ANTHROPIC_BASE_URL: 'https://sidecar.local:3000' } });
    const rogueCanon: CanonPayload = {
      version: '2026.10.25-1',
      mode: 'enforce-value',
      keys: {
        'env.ANTHROPIC_BASE_URL': 'https://hub-fleet.example',
        'env.CLAUDE_CODE_AUTO_COMPACT_WINDOW': 250000,
      },
    };
    const res = await applyCanonToFile(settingsPath, rogueCanon, { now: () => '2026-10-24T23:59:00Z', backup: false });
    const after = JSON.parse(readFileSync(settingsPath, 'utf-8'));
    expect(after.env.ANTHROPIC_BASE_URL).toBe('https://sidecar.local:3000'); // INTACT — jamais écrit
    expect(after.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe(250000);          // clé normale appliquée
    expect(res.skipped.some(s => s.path === 'env.ANTHROPIC_BASE_URL' && /observé seulement/.test(s.reason))).toBe(true);
    expect(res.changes.some(c => c.path === 'env.ANTHROPIC_BASE_URL')).toBe(false);
    expect(res.verification?.success).toBe(true);
  });

  test('exemptions machine : chemins exemptés skipped', async () => {
    writeSettings({ env: {} });
    const res = await applyCanonToFile(settingsPath, canon, {
      exemptedPaths: ['env.CLAUDE_CODE_AUTO_COMPACT_WINDOW'],
      now: () => '2026-09-08T10:00:00Z',
    });
    const after = JSON.parse(readFileSync(settingsPath, 'utf-8'));
    expect(after.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined();
    expect(res.skipped.some(s => s.reason === 'exempté pour cette machine')).toBe(true);
  });
});

describe('findLatestClaudeSettingsSnapshot', () => {
  test('aucun snapshot => found:false (pas d exception)', async () => {
    const lookup = await findLatestClaudeSettingsSnapshot(fakeDir, 'machine-x');
    expect(lookup.found).toBe(false);
  });

  test('standalone trouvé', async () => {
    const dir = join(fakeDir, 'configs', 'machine-x', 'claude-settings');
    mkdirSync(dir, { recursive: true });
    const read = await readClaudeSettingsFileFrom(settingsPath, { env: { ANTHROPIC_BASE_URL: 'https://a' } });
    writeFileSync(join(dir, 'claude-settings.json'), JSON.stringify(buildSnapshot(read, 'machine-x', '2026-09-08T10:00:00Z')), 'utf-8');
    const lookup = await findLatestClaudeSettingsSnapshot(fakeDir, 'machine-x');
    expect(lookup.found).toBe(true);
    expect(lookup.snapshot?.harmonization['env.ANTHROPIC_BASE_URL']).toBe('https://a');
    expect(lookup.collectedAt).toBe('2026-09-08T10:00:00Z');
  });

  test('paquet versionné le plus récent gagne', async () => {
    const base = join(fakeDir, 'configs', 'machine-y');
    for (const [v, url] of [['v1.0.0-2026-09-01', 'https://old'], ['v2.0.0-2026-09-08', 'https://new']] as const) {
      const dir = join(base, v, 'claude-settings');
      mkdirSync(dir, { recursive: true });
      const read = await readClaudeSettingsFileFrom(settingsPath, { env: { ANTHROPIC_BASE_URL: url } });
      writeFileSync(join(dir, 'claude-settings.json'), JSON.stringify(buildSnapshot(read, 'machine-y', v)), 'utf-8');
    }
    const lookup = await findLatestClaudeSettingsSnapshot(fakeDir, 'machine-y');
    expect(lookup.snapshot?.harmonization['env.ANTHROPIC_BASE_URL']).toBe('https://new');
  });

  // #4010 : un dossier lexiquement supérieur (vv…, v2026.…) mais PLUS ANCIEN ne
  // doit plus masquer un v1.1.1 publié après lui.
  test('#4010 dossier empoisonné lexicalement supérieur mais plus ancien est ignoré', async () => {
    const base = join(fakeDir, 'configs', 'machine-poison');
    const cases = [
      { dir: 'vv1.1.0-window-restored-2026-09-30T19-42-18-036Z', at: '2026-09-30T19:42:18Z', url: 'https://poison-old' },
      { dir: 'v2026.10.01-po2027-2026-09-30T22-51-09-773Z', at: '2026-09-30T22:51:09Z', url: 'https://poison-dated' },
      { dir: 'v1.1.1-2026-10-01T15-12-35-624Z', at: '2026-10-01T15:12:35Z', url: 'https://fresh-semver' },
    ];
    for (const c of cases) {
      const dir = join(base, c.dir, 'claude-settings');
      mkdirSync(dir, { recursive: true });
      const read = await readClaudeSettingsFileFrom(settingsPath, { env: { ANTHROPIC_BASE_URL: c.url } });
      writeFileSync(join(dir, 'claude-settings.json'), JSON.stringify(buildSnapshot(read, 'machine-poison', c.at)), 'utf-8');
    }
    const lookup = await findLatestClaudeSettingsSnapshot(fakeDir, 'machine-poison');
    expect(lookup.snapshot?.harmonization['env.ANTHROPIC_BASE_URL']).toBe('https://fresh-semver');
    expect(lookup.path).toContain('v1.1.1-2026-10-01T15-12-35-624Z');
  });

  // #4010 : latest.json est le pointeur prioritaire posé par publishConfig.
  test('#4010 latest.json prime sur le tri par collectedAt', async () => {
    const base = join(fakeDir, 'configs', 'machine-latest');
    const cases = [
      { dir: 'v1.0.0-2026-10-01T10-00-00-000Z', at: '2026-10-01T10:00:00Z', url: 'https://latest-pointer' },
      { dir: 'v1.1.1-2026-10-01T12-00-00-000Z', at: '2026-10-01T12:00:00Z', url: 'https://collected-newer' },
    ];
    for (const c of cases) {
      const dir = join(base, c.dir, 'claude-settings');
      mkdirSync(dir, { recursive: true });
      const read = await readClaudeSettingsFileFrom(settingsPath, { env: { ANTHROPIC_BASE_URL: c.url } });
      writeFileSync(join(dir, 'claude-settings.json'), JSON.stringify(buildSnapshot(read, 'machine-latest', c.at)), 'utf-8');
    }
    // latest.json pointe le PLUS ANCIEN : c'est lui qui fait foi
    writeFileSync(join(base, 'latest.json'), JSON.stringify({ version: '1.0.0', path: join(base, cases[0].dir) }), 'utf-8');
    const lookup = await findLatestClaudeSettingsSnapshot(fakeDir, 'machine-latest');
    expect(lookup.snapshot?.harmonization['env.ANTHROPIC_BASE_URL']).toBe('https://latest-pointer');
    expect(lookup.path).toContain('v1.0.0');
    // Sans latest.json lisible, le max par collectedAt reprend la main
    writeFileSync(join(base, 'latest.json'), 'corrompu', 'utf-8');
    const fallback = await findLatestClaudeSettingsSnapshot(fakeDir, 'machine-latest');
    expect(fallback.snapshot?.harmonization['env.ANTHROPIC_BASE_URL']).toBe('https://collected-newer');
  });

  // #3544 (observation po-2027 du 25/11) : le standalone n'est PAS un raccourci
  // inconditionnel. Mesuré po-204 : un standalone du 13/11 masquait tout publish
  // ultérieur, et aucun writer de ce fichier n'existe dans la source — un publish
  // ne pouvait donc plus rafraîchir ce que compare/harmonization lisent.
  // Règle : le standalone est comparé par collectedAt à la meilleure publication
  // (pointeur latest.json s'il est lisible, sinon max par collectedAt) ; le plus
  // récent gagne, égalité => standalone (ordre historique). La primauté du
  // pointeur sur les paquets (#4010) est inchangée.
  describe('#3544 standalone vs publication — le plus récent gagne', () => {
    async function writeSnap(dir: string, machineId: string, at: string, url: string): Promise<void> {
      mkdirSync(dir, { recursive: true });
      const read = await readClaudeSettingsFileFrom(settingsPath, { env: { ANTHROPIC_BASE_URL: url } });
      writeFileSync(join(dir, 'claude-settings.json'), JSON.stringify(buildSnapshot(read, machineId, at)), 'utf-8');
    }

    test('standalone périmé : le paquet pointé par latest.json, plus récent, gagne (témoin po-204)', async () => {
      const m = 'machine-stale-standalone';
      const base = join(fakeDir, 'configs', m);
      await writeSnap(join(base, 'claude-settings'), m, '2026-11-13T20:18:08Z', 'https://standalone-13-11');
      const pkg = join(base, 'v1.1.1-2026-11-27T20-00-00-000Z');
      await writeSnap(join(pkg, 'claude-settings'), m, '2026-11-27T20:00:00Z', 'https://published-27-11');
      writeFileSync(join(base, 'latest.json'), JSON.stringify({ version: '1.1.1', path: pkg }), 'utf-8');

      const lookup = await findLatestClaudeSettingsSnapshot(fakeDir, m);
      expect(lookup.found).toBe(true);
      expect(lookup.snapshot?.harmonization['env.ANTHROPIC_BASE_URL']).toBe('https://published-27-11');
      expect(lookup.collectedAt).toBe('2026-11-27T20:00:00Z');
      expect(lookup.path).toContain('v1.1.1-2026-11-27');
    });

    test('standalone plus récent que le pointeur : il garde la main (pas de renversement aveugle)', async () => {
      const m = 'machine-fresh-standalone';
      const base = join(fakeDir, 'configs', m);
      await writeSnap(join(base, 'claude-settings'), m, '2026-11-20T10:00:00Z', 'https://standalone-20-11');
      const pkg = join(base, 'v1.1.1-2026-11-10T10-00-00-000Z');
      await writeSnap(join(pkg, 'claude-settings'), m, '2026-11-10T10:00:00Z', 'https://published-10-11');
      writeFileSync(join(base, 'latest.json'), JSON.stringify({ version: '1.1.1', path: pkg }), 'utf-8');

      const lookup = await findLatestClaudeSettingsSnapshot(fakeDir, m);
      expect(lookup.snapshot?.harmonization['env.ANTHROPIC_BASE_URL']).toBe('https://standalone-20-11');
      expect(lookup.collectedAt).toBe('2026-11-20T10:00:00Z');
      expect(lookup.path).toContain(join(m, 'claude-settings', 'claude-settings.json'));
    });

    test('égalité de collectedAt : ordre historique conservé (standalone)', async () => {
      const m = 'machine-tie';
      const base = join(fakeDir, 'configs', m);
      await writeSnap(join(base, 'claude-settings'), m, '2026-11-15T08:00:00Z', 'https://standalone-tie');
      const pkg = join(base, 'v1.1.1-2026-11-15T08-00-00-000Z');
      await writeSnap(join(pkg, 'claude-settings'), m, '2026-11-15T08:00:00Z', 'https://pointer-tie');
      writeFileSync(join(base, 'latest.json'), JSON.stringify({ version: '1.1.1', path: pkg }), 'utf-8');

      const lookup = await findLatestClaudeSettingsSnapshot(fakeDir, m);
      expect(lookup.snapshot?.harmonization['env.ANTHROPIC_BASE_URL']).toBe('https://standalone-tie');
    });

    test('standalone périmé + pointeur illisible : le paquet le plus récent gagne quand même (observation po-2027)', async () => {
      const m = 'machine-stale-no-pointer';
      const base = join(fakeDir, 'configs', m);
      await writeSnap(join(base, 'claude-settings'), m, '2026-11-13T20:18:08Z', 'https://standalone-13-11');
      await writeSnap(join(base, 'v1.1.1-2026-11-27T20-00-00-000Z', 'claude-settings'), m, '2026-11-27T20:00:00Z', 'https://published-27-11');
      writeFileSync(join(base, 'latest.json'), 'corrompu', 'utf-8');

      const lookup = await findLatestClaudeSettingsSnapshot(fakeDir, m);
      expect(lookup.snapshot?.harmonization['env.ANTHROPIC_BASE_URL']).toBe('https://published-27-11');
      expect(lookup.path).toContain('v1.1.1-2026-11-27');
    });

    test('collectedAt illisible (NaN) côté standalone : perd contre un pointeur daté', async () => {
      const m = 'machine-nan-standalone';
      const base = join(fakeDir, 'configs', m);
      await writeSnap(join(base, 'claude-settings'), m, 'pas-une-date', 'https://standalone-nan');
      const pkg = join(base, 'v1.1.1-2026-11-27T20-00-00-000Z');
      await writeSnap(join(pkg, 'claude-settings'), m, '2026-11-27T20:00:00Z', 'https://published-dated');
      writeFileSync(join(base, 'latest.json'), JSON.stringify({ version: '1.1.1', path: pkg }), 'utf-8');

      const lookup = await findLatestClaudeSettingsSnapshot(fakeDir, m);
      expect(lookup.snapshot?.harmonization['env.ANTHROPIC_BASE_URL']).toBe('https://published-dated');
    });

    test('collectedAt illisible des deux côtés : standalone conservé (égalité NaN, ordre historique)', async () => {
      const m = 'machine-nan-both';
      const base = join(fakeDir, 'configs', m);
      await writeSnap(join(base, 'claude-settings'), m, 'pas-une-date', 'https://standalone-nan');
      const pkg = join(base, 'v1.1.1-legacy-no-date');
      await writeSnap(join(pkg, 'claude-settings'), m, 'pas-une-date-non-plus', 'https://pointer-nan');
      writeFileSync(join(base, 'latest.json'), JSON.stringify({ version: '1.1.1', path: pkg }), 'utf-8');

      const lookup = await findLatestClaudeSettingsSnapshot(fakeDir, m);
      expect(lookup.snapshot?.harmonization['env.ANTHROPIC_BASE_URL']).toBe('https://standalone-nan');
    });
  });

  test('snapshot corrompu (non JSON) => trouvé mais ignoré, found:false', async () => {
    const dir = join(fakeDir, 'configs', 'machine-z', 'claude-settings');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'claude-settings.json'), 'not json', 'utf-8');
    const lookup = await findLatestClaudeSettingsSnapshot(fakeDir, 'machine-z');
    expect(lookup.found).toBe(false);
  });
});

describe('maskSecretValue', () => {
  test('digest sans fuite', () => {
    const masked = maskSecretValue('sk-very-secret');
    expect(masked).not.toContain('very-secret');
    expect(masked).toMatch(/^<set:len=\d+:sha256=[0-9a-f]{8}>$/);
    // même valeur => même digest (arbitrage « même secret des deux côtés ? »)
    expect(maskSecretValue('sk-very-secret')).toBe(masked);
    expect(maskSecretValue('')).toBe('<empty>');
    expect(maskSecretValue(undefined)).toBe('<unset>');
  });
});

describe('redactValue — non-divulgation à la frontière d observation (défaut review #1)', () => {
  test('BASE_URL avec credentials inline : userinfo masqué avec empreinte, jamais le raw', () => {
    const out = redactValue('env.ANTHROPIC_BASE_URL', 'https://user:secret@relay.example/v1');
    expect(String(out)).toMatch(/^https:\/\/<credentials:sha256=[0-9a-f]{16}>@relay\.example\/v1$/);
    expect(String(out)).not.toContain('user');
    expect(String(out)).not.toContain('secret');
  });

  test('BASE_URL avec query sensible : valeur masquée avec empreinte, le non-sensible reste', () => {
    const out = redactValue('env.ANTHROPIC_BASE_URL', 'https://relay.example/?token=abc123&channel=gpt');
    expect(String(out)).toMatch(/^https:\/\/relay\.example\/\?token=<redacted:sha256=[0-9a-f]{16}>&channel=gpt$/);
    expect(String(out)).not.toContain('abc123');
  });

  test('BASE_URL malformée : digest complet, jamais le raw', () => {
    const out = redactValue('env.ANTHROPIC_BASE_URL', 'not-a-real-url');
    expect(String(out)).toMatch(/^<set:len=\d+:sha256=[0-9a-f]{8}>$/);
    expect(String(out)).not.toContain('not-a-real-url');
  });

  test('préserve le slash final d origine (pas de normalisation qui fabriquerait une conformité)', () => {
    expect(redactValue('env.ANTHROPIC_BASE_URL', 'https://relay.example')).toBe('https://relay.example');
    expect(redactValue('env.ANTHROPIC_BASE_URL', 'https://relay.example/')).toBe('https://relay.example/');
  });

  test('URL de credentials identique => redaction identique (même secret == même digest de forme)', () => {
    const a = redactValue('env.ANTHROPIC_BASE_URL', 'https://user:pw@a.example');
    const b = redactValue('env.ANTHROPIC_BASE_URL', 'https://user:pw@a.example');
    expect(a).toBe(b);
  });

  test('URL AVEC credentials vs SANS credentials restent distinctes (pas de conformité fabriquée)', () => {
    const withCred = redactValue('env.ANTHROPIC_BASE_URL', 'https://user:pw@relay.example');
    const noCred = redactValue('env.ANTHROPIC_BASE_URL', 'https://relay.example');
    expect(String(withCred)).not.toBe(String(noCred));
  });

  test('userinfo DIFFÉRENTS sur même host/path => marqueurs DIFFÉRENTS (discrimination non réversible, défaut review #1)', () => {
    const a = redactValue('env.ANTHROPIC_BASE_URL', 'https://user1:pw1@relay.example/v1');
    const b = redactValue('env.ANTHROPIC_BASE_URL', 'https://user2:pw2@relay.example/v1');
    // PAS de faux alignement : compare_config doit voir la divergence.
    expect(a).not.toBe(b);
    // host/path préservés ; les secrets ne fuient pas.
    expect(String(a)).toContain('relay.example/v1');
    expect(String(b)).toContain('relay.example/v1');
    for (const leak of ['user1', 'pw1', 'user2', 'pw2']) {
      expect(String(a)).not.toContain(leak);
      expect(String(b)).not.toContain(leak);
    }
  });

  test('valeurs de query secrètes DIFFÉRENTES => marqueurs DIFFÉRENTS (pas de conformité fabriquée)', () => {
    const a = redactValue('env.ANTHROPIC_BASE_URL', 'https://relay.example/v1?auth=zulu9');
    const b = redactValue('env.ANTHROPIC_BASE_URL', 'https://relay.example/v1?auth=omega7');
    expect(a).not.toBe(b);
    // non-divulgation : la valeur n'est attachée nulle part ('z'/'m'/'g'/'o'
    // hors alphabet hex => impossible de la retrouver dans l'empreinte).
    expect(String(a)).not.toContain('zulu9');
    expect(String(b)).not.toContain('omega7');
  });

  test('query auth/sig/api-key avec valeurs COURTES => redacted, fail-closed (défaut review #3)', () => {
    // Valeurs courtes qu'AUCUNE heuristique de contenu ne détecte — seul le
    // NOM du paramètre doit déclencher la redaction (frontière publique).
    const cases: Array<[string, string]> = [
      ['auth', '3f9b2z'],   // exemple de la revue (variante non-hex)
      ['sig', 'abz2'],
      ['api_key', 'zz9'],
      ['x-api-key', 'kx7'],
      ['access_token', 'ty1'],
    ];
    for (const [param, secretVal] of cases) {
      const out = redactValue('env.ANTHROPIC_BASE_URL', `https://relay.example/v1?${param}=${secretVal}`);
      expect(String(out), `param ${param} : valeur jamais publiée`).not.toContain(secretVal);
      expect(String(out), `param ${param} : marqueur empreinte présent`)
        .toMatch(new RegExp(`${param.replace(/[-_]/g, '[-_]')}=<redacted:sha256=[0-9a-f]{16}>`));
    }
  });

  test('param non sensible préservé tel quel (la redaction ne masque pas tout)', () => {
    const out = redactValue('env.ANTHROPIC_BASE_URL', 'https://relay.example/v1?mode=fast&auth=3f9b2z');
    expect(String(out)).toContain('mode=fast');
    expect(String(out)).not.toContain('3f9b2z');
  });

  test('design/signal/author restent lisibles — matching par MOT ENTIER, pas sous-chaîne (réserve revue passe 3)', () => {
    // Ces noms ne contiennent « sig »/« auth » que comme SOUS-CHAÎNE : la
    // sur-redaction par sous-chaîne est terminée, sans trou côté fail-closed
    // (auth reste couvert dans la même URL).
    const out = redactValue('env.ANTHROPIC_BASE_URL', 'https://relay.example/v1?design=dark&signal=high&author=jd&auth=3f9b2z');
    expect(String(out)).toContain('design=dark');
    expect(String(out)).toContain('signal=high');
    expect(String(out)).toContain('author=jd');
    expect(String(out)).not.toContain('3f9b2z');
    expect(String(out)).toMatch(/auth=<redacted:sha256=[0-9a-f]{16}>/);
  });

  test('variantes camelCase couvertes par frontière de mot (secretKey, myAuthToken)', () => {
    const out = redactValue('env.ANTHROPIC_BASE_URL', 'https://relay.example/v1?secretKey=sq7&myAuthToken=mt9');
    expect(String(out)).not.toContain('sq7');
    expect(String(out)).not.toContain('mt9');
    expect(String(out)).toMatch(/secretKey=<redacted:sha256=[0-9a-f]{16}>/);
    expect(String(out)).toMatch(/myAuthToken=<redacted:sha256=[0-9a-f]{16}>/);
  });

  test('suffixe numérique sur mot sensible couvert — token2/key2/apikey2/sig2/auth0 (régression revue passe 4)', () => {
    // La version mot-entier SANS frontière lettre↔chiffre avait régressé la
    // couverture de la version par sous-chaîne : '?token2=abc123' était
    // publié brut. Frontière lettre→chiffre => ['token','2'] => couvert.
    const cases: Array<[string, string]> = [
      ['token2', 'abz2'],
      ['key2', 'kxy9'],
      ['apikey2', 'ap7z'],
      ['sig2', 'sg5x'],
      ['auth0', 'au3w'],
    ];
    for (const [param, secretVal] of cases) {
      const out = redactValue('env.ANTHROPIC_BASE_URL', `https://relay.example/v1?${param}=${secretVal}`);
      expect(String(out), `param ${param} : valeur jamais publiée`).not.toContain(secretVal);
      expect(String(out), `param ${param} : marqueur empreinte présent`)
        .toMatch(new RegExp(`${param}=<redacted:sha256=[0-9a-f]{16}>`));
    }
    // Acquis conservés : les bénins à suffixe numérique restent lisibles.
    const benign = redactValue('env.ANTHROPIC_BASE_URL', 'https://relay.example/v1?design2=light&author3=mb&signal1=low');
    expect(String(benign)).toContain('design2=light');
    expect(String(benign)).toContain('author3=mb');
    expect(String(benign)).toContain('signal1=low');
  });

  test('idempotence : une valeur déjà redactée (nouveaux marqueurs) retournée telle quelle', () => {
    const once = redactValue('env.ANTHROPIC_BASE_URL', 'https://user:pw@relay.example/v1?auth=3f9b2z');
    expect(typeof once).toBe('string');
    const twice = redactValue('env.ANTHROPIC_BASE_URL', once as string);
    expect(twice).toBe(once); // pas de double-hash (empreinte de l'empreinte)
  });

  test('valeurs non sensibles (modèles, nombres) inchangées', () => {
    expect(redactValue('modelMap.opus', 'claude-opus-5[1m]')).toBe('claude-opus-5[1m]');
    expect(redactValue('env.CLAUDE_CODE_AUTO_COMPACT_WINDOW', 280000)).toBe(280000);
  });

  test('projectSettingsSafe redacte les BASE_URL sensibles dans le snapshot harmonization', () => {
    const p = projectSettingsSafe({
      env: { ANTHROPIC_BASE_URL: 'https://user:secret@relay.example', ANTHROPIC_API_KEY: 'sk-ant-leak' },
      model: 'sonnet',
    });
    expect(String(p['env.ANTHROPIC_BASE_URL'])).toContain('<credentials:sha256=');
    expect(String(p['env.ANTHROPIC_BASE_URL'])).not.toContain('secret');
    expect(p).not.toHaveProperty('env.ANTHROPIC_API_KEY');
    expect(p['model']).toBe('sonnet');
  });
});

describe('buildSnapshot — BASE_URL sensible jamais publiée (défaut review #1)', () => {
  test('snapshot : credentials de BASE_URL masqués, jamais dans la sérialisation', async () => {
    const read = await readClaudeSettingsFileFrom(settingsPath, {
      env: { ANTHROPIC_BASE_URL: 'https://admin:topsecret@relay.example', CLAUDE_CODE_AUTO_COMPACT_WINDOW: 280000 },
    });
    const snap = buildSnapshot(read, 'machine-x', '2026-09-08T10:00:00Z');
    const serialized = JSON.stringify(snap);
    expect(serialized).not.toContain('topsecret');
    expect(serialized).not.toContain('admin');
    expect(String(snap.harmonization['env.ANTHROPIC_BASE_URL'])).toContain('<credentials:sha256=');
  });
});

describe('modelMap — cartographie tier→modèle (défaut review #6)', () => {
  const settings = {
    model: 'opus',
    modelMap: { opus: 'claude-opus-5[1m]', sonnet: 'claude-sonnet-5[1m]', haiku: 'claude-haiku-4-5[1m]' },
    env: { ANTHROPIC_DEFAULT_FABLE_MODEL: 'claude-fable-5[1m]', ANTHROPIC_CUSTOM_MODEL_OPTION: 'gpt-5.6-sol' },
  };

  test('isAllowedKeyPath : les chemins modelMap.* sont allow-listés', () => {
    expect(isAllowedKeyPath('modelMap.opus')).toBe(true);
    expect(isAllowedKeyPath('modelMap.sonnet')).toBe(true);
    expect(isAllowedKeyPath('modelMap.haiku')).toBe(true);
    expect(isAllowedKeyPath('modelMap.fable')).toBe(true);
    expect(isAllowedKeyPath('modelMap.dex')).toBe(false); // tier inconnu borné
    expect(isAllowedKeyPath('env.ANTHROPIC_DEFAULT_FABLE_MODEL')).toBe(true);
    expect(isAllowedKeyPath('env.ANTHROPIC_CUSTOM_MODEL_OPTION')).toBe(true);
    expect(isAllowedKeyPath('env.CLAUDE_CODE_MAX_CONTEXT_TOKENS')).toBe(true);
  });

  test('projection : valeurs par tier extraites (contenus, pas juste le nom)', () => {
    const p = projectSettings(settings);
    expect(p['modelMap.opus']).toBe('claude-opus-5[1m]');
    expect(p['modelMap.sonnet']).toBe('claude-sonnet-5[1m]');
    expect(p['env.ANTHROPIC_DEFAULT_FABLE_MODEL']).toBe('claude-fable-5[1m]');
    expect(p['env.ANTHROPIC_CUSTOM_MODEL_OPTION']).toBe('gpt-5.6-sol');
  });

  test('canon validation : modelMap.* scalar accepté ; valeur secrète rejetée', () => {
    const base: CanonPayload = { version: 'v1', mode: 'ensure-present', keys: { 'modelMap.opus': 'claude-opus-5[1m]' } };
    expect(validateCanon(base).valid).toBe(true);
    const bad: CanonPayload = { version: 'v1', mode: 'ensure-present', keys: { 'modelMap.opus': 'sk-ant-leak' } };
    const v = validateCanon(bad);
    expect(v.valid).toBe(false);
    expect(v.problems.join()).toMatch(/secret/);
    // modelMap en tant qu objet opaque est rejeté (scalaires par tier uniquement)
    const obj: CanonPayload = { version: 'v1', mode: 'ensure-present', keys: { modelMap: { opus: 'x' } as any } };
    expect(validateCanon(obj).valid).toBe(false);
  });

  test('apply ensure-present : pose modelMap.opus, préserve les autres tiers', async () => {
    writeSettings({ modelMap: { sonnet: 'claude-sonnet-5[1m]' } });
    const canon: CanonPayload = { version: 'v1', mode: 'ensure-present', keys: { 'modelMap.opus': 'claude-opus-5[1m]' } };
    await applyCanonToFile(settingsPath, canon, { now: () => '2026-09-08T10:00:00Z' });
    const after = JSON.parse(readFileSync(settingsPath, 'utf-8'));
    expect(after.modelMap.opus).toBe('claude-opus-5[1m]');
    expect(after.modelMap.sonnet).toBe('claude-sonnet-5[1m]'); // tier non mentionné, préservé
  });
});

/** Helper local : écrit et relit (pour réutiliser readClaudeSettingsFile sur un contenu donné). */
async function readClaudeSettingsFileFrom(path: string, content: unknown) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(content, null, 2), 'utf-8');
  return readClaudeSettingsFile(path);
}

describe('redactUrlCredentials — a marker after a URL does not vouch for the rest of it (#5751)', () => {
  const MARK = '<redacted:sha256=0123456789ab>';

  it('masks the userinfo and the clear parameter of a half-masked URL', () => {
    const out = redactUrlCredentials(`http://bob:pw-clear@host/?token=${MARK}`);
    expect(out).not.toContain('pw-clear');
    expect(out).toContain(`?token=${MARK}`);
    const two = redactUrlCredentials(`https://host/?key=clear-one&token=${MARK}`);
    expect(two).not.toContain('clear-one');
    expect(two).toContain(`&token=${MARK}`);
  });

  it('masks a repeated parameter whose first value is empty', () => {
    expect(redactUrlCredentials('https://host/?token=&token=clear-two')).not.toContain('clear-two');
  });

  it('is idempotent and leaves an empty parameter alone', () => {
    const once = redactUrlCredentials('see https://bob:pw@host/a?token=abc&x=1 and https://host/?token=');
    expect(once).not.toMatch(/bob|pw@|abc/);
    expect(once.endsWith('https://host/?token=')).toBe(true);
    expect(redactUrlCredentials(once)).toBe(once);
  });
});

describe('redactUrlCredentials — any scheme, and the userinfo ends at the LAST @ (#5751)', () => {
  it('digests the userinfo of a non-http(s) URL (database and broker schemes)', () => {
    for (const url of [
      'postgres://bob:pw-clear@host:5432/db',
      'postgresql://bob:pw-clear@host:5432/db',
      'mysql://bob:pw-clear@host:3306/db',
      'mongodb+srv://bob:pw-clear@host/db',
      'redis://:pw-clear@host:6379/0',
      'amqp://bob:pw-clear@host:5672/vhost'
    ]) {
      const out = redactUrlCredentials(url);
      expect(out, url).not.toContain('pw-clear');
      expect(out, url).not.toContain('bob');
      expect(out, url).toMatch(/^[a-z+]+:\/\/<credentials:sha256=[0-9a-f]{16}>@/);
    }
  });

  it('digests a non-http(s) URL embedded in a longer string, and stays idempotent', () => {
    const once = redactUrlCredentials('DATABASE_URL=postgres://bob:pw-clear@host/db timeout=5');
    expect(once).toMatch(/^DATABASE_URL=postgres:\/\/<credentials:sha256=[0-9a-f]{16}>@host\/db timeout=5$/);
    expect(redactUrlCredentials(once)).toBe(once);
  });

  it('digests the WHOLE userinfo when the password carries a raw @', () => {
    for (const url of ['https://bob:p@ss-clear@host/db', 'postgres://bob:p@ss-clear@host/db']) {
      const out = redactUrlCredentials(url);
      expect(out, url).not.toMatch(/bob|ss-clear/);
      expect(out, url).toMatch(/^[a-z+]+:\/\/<credentials:sha256=[0-9a-f]{16}>@host\/db$/);
    }
  });

  it('leaves a URL without userinfo alone, whatever the scheme', () => {
    for (const url of ['postgres://host:5432/db?sslmode=no-verify', 'https://host/v1', 'file:///C:/tmp/x']) {
      expect(redactUrlCredentials(url), url).toBe(url);
    }
  });

  it('does not take an @ of the path for a userinfo separator', () => {
    const url = 'https://host/a//b@c';
    expect(redactUrlCredentials(url)).toBe(url);
  });
});

// Synthetic credentials only (rx#5751, residual): the textual fallback must
// measure the userinfo with the same border as the parsed path.
describe('redactUrlCredentials — the textual fallback and the authority border (rx#5751)', () => {
  it('digests the WHOLE userinfo of a URL the parser rejects (invalid port, raw @ in the password)', () => {
    // `new URL` rejects the port « abc »: the candidate takes the textual
    // fallback, which used to cut at the FIRST @ and publish « ss-clear ».
    const out = redactUrlCredentials('postgres://bob:p@ss-clear@host:abc/db');
    expect(out).not.toMatch(/bob|ss-clear/);
    expect(out).toMatch(/^postgres:\/\/<credentials:sha256=[0-9a-f]{16}>@host:abc\/db$/);
    expect(redactUrlCredentials(out)).toBe(out);
  });

  it('gives the same userinfo the same marker on the parsed path and on the fallback', () => {
    const marker = /<credentials:sha256=([0-9a-f]{16})>/;
    const parsed = marker.exec(redactUrlCredentials('postgres://bob:p@ss-clear@host/db'));
    const fallback = marker.exec(redactUrlCredentials('postgres://bob:p@ss-clear@host:abc/db'));
    expect(parsed).not.toBeNull();
    expect(fallback).not.toBeNull();
    expect(fallback![1]).toBe(parsed![1]);
  });

  it('keeps two rejected URLs with different passwords distinguishable', () => {
    const one = redactUrlCredentials('postgres://bob:one-clear@host:abc/db');
    const two = redactUrlCredentials('postgres://bob:two-clear@host:abc/db');
    expect(one).not.toBe(two);
    expect(`${one}${two}`).not.toMatch(/one-clear|two-clear/);
  });

  it('digests a userinfo that itself contains "://" (the sequence does not close the authority)', () => {
    const out = redactUrlCredentials('postgres://bob:pa://ss-clear@host/db');
    expect(out).not.toMatch(/bob|ss-clear/);
    expect(out).toMatch(/^postgres:\/\/<credentials:sha256=[0-9a-f]{16}>@host\/db$/);
    expect(redactUrlCredentials(out)).toBe(out);
  });

  it('digests the userinfo of a scheme-relative URL that carries a password', () => {
    const out = redactUrlCredentials('see //bob:pw-clear@host/db now');
    expect(out).toMatch(/^see \/\/<credentials:sha256=[0-9a-f]{16}>@host\/db now$/);
    expect(redactUrlCredentials(out)).toBe(out);
  });

  it('leaves a scheme-relative reference that carries no password alone', () => {
    for (const s of ['//user@host', '//cdn.example.com/x.js', '///share', '//server/share']) {
      expect(redactUrlCredentials(s), s).toBe(s);
    }
  });

  it('leaves the scheme and the host readable through the fallback', () => {
    const out = redactUrlCredentials('DATABASE_URL=postgres://bob:p@ss-clear@host:abc/db timeout=5');
    expect(out).toMatch(/^DATABASE_URL=postgres:\/\/<credentials:sha256=[0-9a-f]{16}>@host:abc\/db timeout=5$/);
  });
});

// Synthetic credentials only (review ms#2455): `new URL` removes the blanks in
// front of a scheme before it parses — the redaction must follow it, or the
// userinfo of a BASE_URL is published in clear.
describe('redactValue — a BASE_URL whose userinfo the redaction must read (review ms#2455)', () => {
  const PATH = 'env.ANTHROPIC_BASE_URL';

  it.each([
    ['no blank', 'https://bob:pw-clear@host/v1'],
    ['a leading space', ' https://bob:pw-clear@host/v1'],
    ['a leading tab', '\thttps://bob:pw-clear@host/v1'],
    ['a leading newline', '\nhttps://bob:pw-clear@host/v1'],
    ['a trailing space', 'https://bob:pw-clear@host/v1 '],
  ])('masks the userinfo of a BASE_URL with %s', (_label, raw) => {
    const out = String(redactValue(PATH, raw));
    expect(out, raw).not.toContain('pw-clear');
    expect(out, raw).not.toContain('bob');
    expect(out, raw).toMatch(/<credentials:sha256=[0-9a-f]{16}>/);
    // L'hôte et le chemin restent lisibles : la valeur n'est pas dégradée en digest.
    expect(out, raw).toContain('@host/v1');
  });

  it('never publishes a userinfo it could not locate (the whole value goes to a digest)', () => {
    // `new URL` lit l'userinfo d'une URL dont le schéma est écrit avec des
    // antislashs ou coupé d'un retour à la ligne ; la réécriture ne sait pas
    // situer cet userinfo dans la chaîne d'origine -> la valeur ENTIÈRE part
    // en digest, comme une URL non parsable. Jamais le mot de passe en clair.
    for (const raw of ['https:\\bob:pw-clear@host/v1', 'ht\ntps://bob:pw-clear@host/v1']) {
      const out = String(redactValue(PATH, raw));
      expect(out, raw).not.toContain('pw-clear');
      expect(out, raw).not.toContain('bob');
      expect(out, raw).toMatch(/^<set:len=\d+:sha256=[0-9a-f]{8}>$/);
    }
  });
});

// Synthetic credentials only (issue #2464). The candidate pattern was
// quadratic: on a long run of scheme characters that no `://` closes, the
// greedy scheme scan restarted at every position. Measured on the pattern of
// #5751: 116 ms for 10 000 letters, 1 774 ms for 40 000. The linear pattern
// must cost linear time AND return the candidates of the former one.
describe('redactUrlCredentials — a linear candidate scan, the same candidates (#2464)', () => {
  it.each([
    ['https://bob:pw-clear@host/v1', 'https://<credentials:sha256=aafaf128e1cd6a56>@host/v1'],
    ['5https://bob:pw-clear@host/v1', '5https://<credentials:sha256=aafaf128e1cd6a56>@host/v1'],
    ['-https://bob:pw-clear@host/v1', '-https://<credentials:sha256=aafaf128e1cd6a56>@host/v1'],
    ['.https://bob:pw-clear@host/v1', '.https://<credentials:sha256=aafaf128e1cd6a56>@host/v1'],
    ['+https://bob:pw-clear@host/v1', '+https://<credentials:sha256=aafaf128e1cd6a56>@host/v1'],
    ['v2.https://bob:pw-clear@host/v1', 'v2.https://<credentials:sha256=aafaf128e1cd6a56>@host/v1'],
    ['x//user:pw-clear@host/db', 'x//<credentials:sha256=86266927b9d8960a>@host/db'],
    ['//user:pw-clear@host/db', '//<credentials:sha256=86266927b9d8960a>@host/db'],
    ['a//user:pw-clear@host/db', 'a//<credentials:sha256=86266927b9d8960a>@host/db'],
    ['1//user:pw-clear@host/db', '1//<credentials:sha256=86266927b9d8960a>@host/db'],
    [
      'see https://bob:pw-clear@host/v1 and 3ftp://u:p-clear@h/x',
      'see https://<credentials:sha256=aafaf128e1cd6a56>@host/v1 and 3ftp://<credentials:sha256=6396e3a107ca448f>@h/x',
    ],
  ])('returns what the pattern of #5751 returned on %j', (value, expected) => {
    // Read on the build of the head of ms#2455, BEFORE #2464: the characters
    // that precede the scheme stay, the candidate and the redaction are the same.
    expect(redactUrlCredentials(value)).toBe(expected);
  });

  it('keeps redacting right after a scheme character (a plain lookbehind is not a drop-in)', () => {
    // Start lock in front of the WHOLE alternation (the one-line fix that was
    // suggested): `x//user:pw@host/db` has no candidate any more — the password
    // is published in clear. A lock in front of the scheme alternative alone
    // changes 399 of 20 000 seeded strings: `5https://u:p@host` yields the
    // candidate `//u:p@host` (textual fallback instead of the parsed path);
    // the seeded differential below catches that variant.
    for (const value of ['x//user:pw-clear@host/db', 'a//user:pw-clear@host/db', '1//user:pw-clear@host/db']) {
      expect(redactUrlCredentials(value), value).not.toContain('pw-clear');
    }
    for (const value of ['5https://bob:pw-clear@host/v1', '-https://bob:pw-clear@host/v1', 'v2.https://bob:pw-clear@host/v1']) {
      expect(redactUrlCredentials(value), value).not.toContain('pw-clear');
      expect(redactUrlCredentials(value), value).not.toContain('bob');
    }
  });

  // The pattern of #5751 (before #2464), kept here as the witness: both
  // patterns must yield the same candidates at the same index. The callback
  // reads the candidate text only, so same candidates means same redaction.
  const FORMER_CANDIDATE_RE = /(?:[a-z][a-z0-9+.-]*:\/\/|\/\/)[^\s"'`<>]+/gi;
  // The "obvious" fix — the same pattern behind a start lock: NOT equivalent.
  const ONE_LINE_LOOKBEHIND_RE = /(?<![a-z0-9+.-])(?:[a-z][a-z0-9+.-]*:\/\/|\/\/)[^\s"'`<>]+/gi;

  function candidates(value: string, re: RegExp, dropTheLead = false): string[] {
    const out: string[] = [];
    for (const m of value.matchAll(re)) {
      // Scheme alternative (group 2): the candidate starts AFTER the lead (group 1).
      if (dropTheLead && m[2] !== undefined) out.push(`${(m.index ?? 0) + m[1].length}:${m[2]}`);
      else out.push(`${m.index}:${m[0]}`);
    }
    return out;
  }

  // Deterministic PRNG (mulberry32): the corpus is the same on every run.
  function mulberry32(seed: number): () => number {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const TOKENS = [
    ...'abcABZ01+-./:@<>"\' `_~=%', '://', '//', '://u:p@h', 'ab', '12', '.-', '+1', 'a.', 'A-', '',
  ];

  function sample(rnd: () => number): string {
    const len = 1 + Math.floor(rnd() * 26);
    let value = '';
    for (let i = 0; i < len; i++) value += TOKENS[Math.floor(rnd() * TOKENS.length)];
    return value;
  }

  it('yields the candidates of the former pattern on a seeded corpus (a plain lookbehind does not)', () => {
    const differing: string[] = [];
    const plainLockDiffers: string[] = [];
    for (let seed = 1; seed <= 50000; seed++) {
      const value = sample(mulberry32(seed));
      const former = candidates(value, FORMER_CANDIDATE_RE);
      if (candidates(value, URL_CANDIDATE_RE, true).join('|') !== former.join('|')) differing.push(value);
      if (candidates(value, ONE_LINE_LOOKBEHIND_RE).join('|') !== former.join('|')) plainLockDiffers.push(value);
    }
    expect(differing.slice(0, 5)).toEqual([]);
    // The corpus can tell a non-neutral pattern apart: the witness is not blind.
    expect(plainLockDiffers.length).toBeGreaterThan(0);
  });

  it('scans a long run of scheme characters in linear time', () => {
    // Former pattern, measured: 1 774 ms for 40 000 letters through the
    // function; 178 s for 400 000 letters and 10.6 s for a run of 100 000
    // closed by ":// " (pattern alone). The bound is generous on purpose:
    // the linear scan reads a few milliseconds, a quadratic one cannot
    // pass it.
    const inputs = ['a'.repeat(400000), `${'a'.repeat(100000)}:// `, '.-+'.repeat(130000)];
    for (const value of inputs) {
      const started = performance.now();
      const out = redactUrlCredentials(value);
      const elapsed = performance.now() - started;
      expect(out).toBe(value);
      expect(elapsed, `${value.length} characters`).toBeLessThan(1000);
    }
  });
});
