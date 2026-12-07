/**
 * Tests for message-helpers utility functions
 * Covers workspace-related helpers added in #434
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { basename } from 'path';

// Unmock os module (globally mocked in vitest setup for other tests)
vi.unmock('os');

import {
  getLocalMachineId,
  getLocalWorkspaceId,
  getLocalFullId,
  parseMachineWorkspace,
  matchesRecipient,
  normalizeWorkspaceId,
  canonicalMachineId,
  canonicalizeFullId,
  formatDate,
  getPriorityIcon,
  getStatusIcon,
  resolveWorkspaceFromWorktree,
  resolveCallerIdentity,
  resolveMachineIdentity,
  resolveWorkspaceIdentity,
  getLocalIdentityDiagnostic
} from '../src/utils/message-helpers.js';
import { StateManagerError } from '../src/types/errors.js';

describe('message-helpers', () => {
  describe('getLocalMachineId', () => {
    const origEnv = process.env.ROOSYNC_MACHINE_ID;

    afterEach(() => {
      if (origEnv !== undefined) {
        process.env.ROOSYNC_MACHINE_ID = origEnv;
      } else {
        delete process.env.ROOSYNC_MACHINE_ID;
      }
    });

    test('should return ROOSYNC_MACHINE_ID when set', () => {
      process.env.ROOSYNC_MACHINE_ID = 'test-machine';
      expect(getLocalMachineId()).toBe('test-machine');
    });

    test('should fallback to hostname when env not set', () => {
      delete process.env.ROOSYNC_MACHINE_ID;
      const id = getLocalMachineId();
      // #815: Verify the sanitization contract — the hostname is lowercased and
      // every non-[a-z0-9-] char is replaced. A stub returning e.g. "STUB_MACHINE"
      // (underscore) or "MyMachine" (uppercase) would fail here.
      expect(id).toMatch(/^[a-z0-9-]+$/);
      expect(typeof id).toBe('string');
    });
  });

  describe('getLocalWorkspaceId', () => {
    const origEnv = process.env.ROOSYNC_WORKSPACE_ID;
    const origWorkspacePath = process.env.WORKSPACE_PATH;

    afterEach(() => {
      if (origEnv !== undefined) {
        process.env.ROOSYNC_WORKSPACE_ID = origEnv;
      } else {
        delete process.env.ROOSYNC_WORKSPACE_ID;
      }
      if (origWorkspacePath !== undefined) {
        process.env.WORKSPACE_PATH = origWorkspacePath;
      } else {
        delete process.env.WORKSPACE_PATH;
      }
    });

    test('should return ROOSYNC_WORKSPACE_ID when set (override)', () => {
      process.env.ROOSYNC_WORKSPACE_ID = 'custom-workspace';
      expect(getLocalWorkspaceId()).toBe('custom-workspace');
    });

    test('should use WORKSPACE_PATH basename when ROOSYNC_WORKSPACE_ID not set', () => {
      delete process.env.ROOSYNC_WORKSPACE_ID;
      process.env.WORKSPACE_PATH = 'd:\\roo-extensions';
      expect(getLocalWorkspaceId()).toBe('roo-extensions');
    });

    test('should use WORKSPACE_PATH with forward slashes', () => {
      delete process.env.ROOSYNC_WORKSPACE_ID;
      process.env.WORKSPACE_PATH = 'D:/Open-WebUI/myia-open-webui';
      expect(getLocalWorkspaceId()).toBe('myia-open-webui');
    });

    test('should prefer ROOSYNC_WORKSPACE_ID over WORKSPACE_PATH', () => {
      process.env.ROOSYNC_WORKSPACE_ID = 'explicit-override';
      process.env.WORKSPACE_PATH = 'd:\\some-other-workspace';
      expect(getLocalWorkspaceId()).toBe('explicit-override');
    });

    test('should auto-detect from process.cwd() when no env vars set', () => {
      delete process.env.ROOSYNC_WORKSPACE_ID;
      delete process.env.WORKSPACE_PATH;
      const id = getLocalWorkspaceId();
      // #815: Verify it returns the deterministic auto-detected id (same
      // computation the function performs), not a stub/'default'/undefined.
      // #1364: mirror the function's FULL contract — when cwd is inside a
      // .claude/worktrees/wt-* path, step 3a resolves to the PARENT workspace,
      // not basename(cwd). Comparing against basename alone false-negatives when
      // the suite is run from a parent-repo worktree (green on GitHub Actions,
      // red only there).
      expect(id).toBe(resolveWorkspaceFromWorktree(process.cwd()) ?? basename(process.cwd()));
      expect(typeof id).toBe('string');
      expect(id).not.toBe('undefined');
    });

    test('should auto-detect even for empty string env var', () => {
      process.env.ROOSYNC_WORKSPACE_ID = '';
      delete process.env.WORKSPACE_PATH;
      const id = getLocalWorkspaceId();
      // Empty string should trigger auto-detection
      // #815/#1364: deterministic content check mirroring the function's full
      // contract (worktree cwd resolves to parent, else basename).
      expect(id).toBe(resolveWorkspaceFromWorktree(process.cwd()) ?? basename(process.cwd()));
      expect(typeof id).toBe('string');
    });
  });

  describe('getLocalFullId', () => {
    const origMachine = process.env.ROOSYNC_MACHINE_ID;
    const origWorkspace = process.env.ROOSYNC_WORKSPACE_ID;

    afterEach(() => {
      if (origMachine !== undefined) {
        process.env.ROOSYNC_MACHINE_ID = origMachine;
      } else {
        delete process.env.ROOSYNC_MACHINE_ID;
      }
      if (origWorkspace !== undefined) {
        process.env.ROOSYNC_WORKSPACE_ID = origWorkspace;
      } else {
        delete process.env.ROOSYNC_WORKSPACE_ID;
      }
    });

    test('should return machine:workspace when both env vars set', () => {
      process.env.ROOSYNC_MACHINE_ID = 'myia-ai-01';
      process.env.ROOSYNC_WORKSPACE_ID = 'roo-extensions';
      expect(getLocalFullId()).toBe('myia-ai-01:roo-extensions');
    });

    test('should return machine:auto-detected-workspace when only machine env set', () => {
      process.env.ROOSYNC_MACHINE_ID = 'myia-ai-01';
      delete process.env.ROOSYNC_WORKSPACE_ID;
      const result = getLocalFullId();
      // Should always include workspace now (auto-detected)
      expect(result).toMatch(/^myia-ai-01:.+$/);
    });
  });

  describe('parseMachineWorkspace', () => {
    test('should parse machine:workspace format', () => {
      const result = parseMachineWorkspace('myia-ai-01:roo-extensions');
      expect(result).toEqual({
        machineId: 'myia-ai-01',
        workspaceId: 'roo-extensions'
      });
    });

    test('should parse machine-only format', () => {
      const result = parseMachineWorkspace('myia-ai-01');
      expect(result).toEqual({
        machineId: 'myia-ai-01',
        workspaceId: undefined
      });
    });

    test('should handle workspace with colons (first colon is separator)', () => {
      const result = parseMachineWorkspace('myia-ai-01:workspace:with:colons');
      expect(result).toEqual({
        machineId: 'myia-ai-01',
        workspaceId: 'workspace:with:colons'
      });
    });

    test('should handle special broadcast values', () => {
      expect(parseMachineWorkspace('all')).toEqual({ machineId: 'all', workspaceId: undefined });
      expect(parseMachineWorkspace('All')).toEqual({ machineId: 'All', workspaceId: undefined });
    });
  });

  describe('matchesRecipient', () => {
    test('broadcast "all" matches any machine/workspace', () => {
      expect(matchesRecipient('all', 'myia-ai-01', 'roo-extensions')).toBe(true);
      expect(matchesRecipient('all', 'myia-po-2024', 'other-workspace')).toBe(true);
    });

    test('broadcast "All" matches any machine/workspace', () => {
      expect(matchesRecipient('All', 'myia-ai-01', 'roo-extensions')).toBe(true);
    });

    test('machine-only target matches same machine (any workspace)', () => {
      expect(matchesRecipient('myia-ai-01', 'myia-ai-01', 'roo-extensions')).toBe(true);
      expect(matchesRecipient('myia-ai-01', 'myia-ai-01', 'other-workspace')).toBe(true);
    });

    test('machine-only target does NOT match different machine', () => {
      expect(matchesRecipient('myia-ai-01', 'myia-po-2024', 'roo-extensions')).toBe(false);
    });

    test('workspace-specific target matches exact workspace', () => {
      expect(matchesRecipient('myia-ai-01:roo-extensions', 'myia-ai-01', 'roo-extensions')).toBe(true);
    });

    test('workspace-specific target does NOT match different workspace', () => {
      expect(matchesRecipient('myia-ai-01:roo-extensions', 'myia-ai-01', 'vllm-hosting')).toBe(false);
    });

    test('workspace-specific target does NOT match different machine (even with same workspace)', () => {
      expect(matchesRecipient('myia-ai-01:roo-extensions', 'myia-po-2024', 'roo-extensions')).toBe(false);
    });

    // Bug fix: full Windows path vs basename (#msg-20260223T133031-9r2dvm)
    test('workspace target with full Windows path matches basename', () => {
      expect(matchesRecipient('myia-ai-01:D:\\vllm', 'myia-ai-01', 'vllm')).toBe(true);
    });

    test('workspace target with full Windows path (forward slashes) matches basename', () => {
      expect(matchesRecipient('myia-ai-01:D:/vllm', 'myia-ai-01', 'vllm')).toBe(true);
    });

    test('workspace target with full Unix path matches basename', () => {
      expect(matchesRecipient('myia-ai-01:/home/user/roo-extensions', 'myia-ai-01', 'roo-extensions')).toBe(true);
    });

    test('workspace comparison is case-insensitive (Windows compat)', () => {
      expect(matchesRecipient('myia-ai-01:Vllm', 'myia-ai-01', 'vllm')).toBe(true);
      expect(matchesRecipient('myia-ai-01:vllm', 'myia-ai-01', 'VLLM')).toBe(true);
    });

    test('workspace target with full path does NOT match different workspace', () => {
      expect(matchesRecipient('myia-ai-01:D:\\vllm', 'myia-ai-01', 'roo-extensions')).toBe(false);
    });
  });

  describe('normalizeWorkspaceId', () => {
    test('returns basename of full Windows path', () => {
      expect(normalizeWorkspaceId('D:\\vllm')).toBe('vllm');
    });

    test('returns basename of full Unix path', () => {
      expect(normalizeWorkspaceId('/home/user/roo-extensions')).toBe('roo-extensions');
    });

    test('returns lowercase basename', () => {
      expect(normalizeWorkspaceId('D:\\MyProject')).toBe('myproject');
    });

    test('returns simple name unchanged (lowercased)', () => {
      expect(normalizeWorkspaceId('roo-extensions')).toBe('roo-extensions');
    });
  });

  describe('parseMachineWorkspace with canonicalization (#3292)', () => {
    test('short-form machine returns canonical machineId', () => {
      expect(parseMachineWorkspace('po-2024:roo-extensions')).toEqual({
        machineId: 'myia-po-2024',
        workspaceId: 'roo-extensions'
      });
      expect(parseMachineWorkspace('ai-01')).toEqual({
        machineId: 'myia-ai-01'
      });
    });

    test('case-insensitive short form', () => {
      expect(parseMachineWorkspace('AI-01:roo-extensions').machineId).toBe('myia-ai-01');
      expect(parseMachineWorkspace('Po-2024').machineId).toBe('myia-po-2024');
    });

    test('canonical input is unchanged', () => {
      expect(parseMachineWorkspace('myia-po-2024:roo-extensions')).toEqual({
        machineId: 'myia-po-2024',
        workspaceId: 'roo-extensions'
      });
    });

    test('unknown machine (e.g. agent) passes through', () => {
      expect(parseMachineWorkspace('NanoClaw')).toEqual({ machineId: 'NanoClaw' });
    });
  });

  describe('canonicalMachineId (#3292)', () => {
    test('short form (no myia- prefix) maps to canonical', () => {
      expect(canonicalMachineId('po-2024')).toBe('myia-po-2024');
      expect(canonicalMachineId('po-2023')).toBe('myia-po-2023');
      expect(canonicalMachineId('po-2025')).toBe('myia-po-2025');
      expect(canonicalMachineId('po-2026')).toBe('myia-po-2026');
      expect(canonicalMachineId('po-2027')).toBe('myia-po-2027');
      expect(canonicalMachineId('ai-01')).toBe('myia-ai-01');
      expect(canonicalMachineId('web1')).toBe('myia-web1');
    });

    test('case-insensitive lookup', () => {
      expect(canonicalMachineId('AI-01')).toBe('myia-ai-01');
      expect(canonicalMachineId('Po-2024')).toBe('myia-po-2024');
      expect(canonicalMachineId('PO-2025')).toBe('myia-po-2025');
      expect(canonicalMachineId('MyIA-AI-01')).toBe('myia-ai-01');
      expect(canonicalMachineId('Web1')).toBe('myia-web1');
      expect(canonicalMachineId('MyIA-Web1')).toBe('myia-web1');
    });

    test('already-canonical ids are unchanged', () => {
      expect(canonicalMachineId('myia-po-2024')).toBe('myia-po-2024');
      expect(canonicalMachineId('myia-ai-01')).toBe('myia-ai-01');
    });

    test('agent names pass through (no alias collision)', () => {
      expect(canonicalMachineId('NanoClaw')).toBe('NanoClaw');
      expect(canonicalMachineId('Hermes')).toBe('Hermes');
      expect(canonicalMachineId('cluster-manager')).toBe('cluster-manager');
    });

    test('SHA-like / unknown values pass through (no false positive)', () => {
      expect(canonicalMachineId('f75baded6fa94bfdc199e4aab78b3f97de86de32')).toBe(
        'f75baded6fa94bfdc199e4aab78b3f97de86de32'
      );
      expect(canonicalMachineId('head')).toBe('head');
      expect(canonicalMachineId('main')).toBe('main');
      expect(canonicalMachineId('test-machine')).toBe('test-machine');
    });

    test('empty string passes through', () => {
      expect(canonicalMachineId('')).toBe('');
    });

    test('"all" / "All" broadcast pass through', () => {
      expect(canonicalMachineId('all')).toBe('all');
      expect(canonicalMachineId('All')).toBe('All');
    });
  });

  describe('canonicalizeFullId (#3292)', () => {
    test('composite id: only machine portion is canonicalized', () => {
      expect(canonicalizeFullId('po-2024:CoursIA')).toBe('myia-po-2024:CoursIA');
      expect(canonicalizeFullId('ai-01:roo-extensions')).toBe('myia-ai-01:roo-extensions');
    });

    test('bare machine id: same as canonicalMachineId', () => {
      expect(canonicalizeFullId('po-2024')).toBe('myia-po-2024');
      expect(canonicalizeFullId('NanoClaw')).toBe('NanoClaw');
    });

    test('workspace part preserved verbatim (no lowercase / path normalization)', () => {
      expect(canonicalizeFullId('po-2024:D:\\vllm')).toBe('myia-po-2024:D:\\vllm');
      expect(canonicalizeFullId('ai-01:UPPER-WS')).toBe('myia-ai-01:UPPER-WS');
    });

    test('"all:workspace" passes through (broadcast routing)', () => {
      expect(canonicalizeFullId('all:roo-extensions')).toBe('all:roo-extensions');
      expect(canonicalizeFullId('All:roo-extensions')).toBe('All:roo-extensions');
    });

    test('id with multiple colons: only first colon splits', () => {
      // The convention is machine:workspace; workspace names containing colons
      // are not normalized by this function (preserved verbatim like before).
      expect(canonicalizeFullId('po-2024:ns:with:colons')).toBe('myia-po-2024:ns:with:colons');
    });
  });

  describe('matchesRecipient with canonicalization (#3292)', () => {
    test('short-form "to" matches canonical localMachineId', () => {
      // The bug: legacy messages with to="po-2024" never reached myia-po-2024.
      expect(matchesRecipient('po-2024', 'myia-po-2024', 'roo-extensions')).toBe(true);
      expect(matchesRecipient('ai-01', 'myia-ai-01', 'roo-extensions')).toBe(true);
      expect(matchesRecipient('web1', 'myia-web1', 'roo-extensions')).toBe(true);
    });

    test('short-form "to" with workspace matches canonical localMachineId', () => {
      expect(matchesRecipient('po-2024:roo-extensions', 'myia-po-2024', 'roo-extensions')).toBe(true);
      expect(matchesRecipient('po-2024:other-ws', 'myia-po-2024', 'roo-extensions')).toBe(false);
    });

    test('short-form localMachineId still matches canonical "to"', () => {
      // Defensive: if a test injects "po-2024" as localMachineId.
      expect(matchesRecipient('myia-po-2024', 'po-2024', 'roo-extensions')).toBe(true);
    });

    test('case-insensitive short form matches canonical localMachineId', () => {
      expect(matchesRecipient('PO-2024', 'myia-po-2024', 'roo-extensions')).toBe(true);
      expect(matchesRecipient('AI-01', 'myia-ai-01', 'roo-extensions')).toBe(true);
    });

    test('non-matching machine still does not match (canonicalization is per-side)', () => {
      expect(matchesRecipient('po-2025', 'myia-po-2024', 'roo-extensions')).toBe(false);
      expect(matchesRecipient('myia-po-2025', 'myia-po-2024', 'roo-extensions')).toBe(false);
    });

    test('SHA / unknown machine still does not match (no false positive)', () => {
      expect(matchesRecipient('f75baded6fa94bfdc199e4aab78b3f97de86de32', 'myia-po-2024', 'roo-extensions')).toBe(false);
      expect(matchesRecipient('head', 'myia-po-2024', 'roo-extensions')).toBe(false);
      expect(matchesRecipient('test-machine', 'myia-po-2024', 'roo-extensions')).toBe(false);
    });

    test('broadcast still matches any machine', () => {
      expect(matchesRecipient('all', 'myia-po-2024', 'roo-extensions')).toBe(true);
      expect(matchesRecipient('All', 'po-2024', 'roo-extensions')).toBe(true);
    });

    test('agent names still match exactly (no alias collision)', () => {
      expect(matchesRecipient('NanoClaw', 'NanoClaw', 'roo-extensions')).toBe(true);
      expect(matchesRecipient('NanoClaw', 'myia-ai-01', 'roo-extensions')).toBe(false);
    });
  });

  // ============================================================
  // #3591 — ROOSYNC_TRUSTED_CALLER_IDS : entrées machine vs machine:workspace
  // ============================================================
  describe('resolveCallerIdentity — entrées de confiance "machine" / "machine:workspace" (19/10, option b)', () => {
    const ENV = 'ROOSYNC_TRUSTED_CALLER_IDS';
    let savedEnv: string | undefined;
    let savedMachine: string | undefined;
    let savedWorkspace: string | undefined;

    beforeEach(() => {
      savedEnv = process.env[ENV];
      savedMachine = process.env.ROOSYNC_MACHINE_ID;
      savedWorkspace = process.env.ROOSYNC_WORKSPACE_ID;
      // Identité locale FIXE : les assertions ci-dessous sont toujours
      // explicites, la locality ne doit jamais entrer dans le gate. Le
      // workspace est fixé aussi — l'auto-détection dépend du cwd (worktree
      // vs checkout : cf. le piège signalé sur getLocalWorkspaceId).
      process.env.ROOSYNC_MACHINE_ID = 'myia-web1';
      process.env.ROOSYNC_WORKSPACE_ID = 'test-workspace';
    });

    afterEach(() => {
      if (savedEnv === undefined) delete process.env[ENV];
      else process.env[ENV] = savedEnv;
      if (savedMachine === undefined) delete process.env.ROOSYNC_MACHINE_ID;
      else process.env.ROOSYNC_MACHINE_ID = savedMachine;
      if (savedWorkspace === undefined) delete process.env.ROOSYNC_WORKSPACE_ID;
      else process.env.ROOSYNC_WORKSPACE_ID = savedWorkspace;
    });

    test('une entrée de voie ("machine:workspace") autorise EXACTEMENT cette voie', () => {
      process.env[ENV] = 'myia-ai-01:hermes-agent';
      const id = resolveCallerIdentity('myia-ai-01:hermes-agent');
      expect(id.machineId).toBe('myia-ai-01');
      expect(id.workspaceId).toBe('hermes-agent');
      expect(id.fullId).toBe('myia-ai-01:hermes-agent');
    });

    test('une entrée de voie refuse un AUTRE workspace de la MÊME machine', () => {
      // Cœur du choix (b) : l'entrée "myia-ai-01:hermes-agent" n'ouvre que
      // cette voie — "myia-ai-01:roo-extensions" reste refusé.
      process.env[ENV] = 'myia-ai-01:hermes-agent';
      expect(() => resolveCallerIdentity('myia-ai-01:roo-extensions')).toThrow(StateManagerError);
    });

    test('une entrée de voie refuse l\'assertion machine seule', () => {
      process.env[ENV] = 'myia-ai-01:hermes-agent';
      expect(() => resolveCallerIdentity('myia-ai-01')).toThrow(StateManagerError);
    });

    test('la comparaison du workspace est case-insensitive des DEUX côtés — l\'orthographe ENREGISTRÉE est installée', () => {
      // ms#1578 (défaut 3) : la confiance se décide sur les formes
      // normalisées, mais l'identité RETOURNÉE est l'orthographe canonique
      // du dépôt — pour une entrée lane, la graphie ENREGISTRÉE. Sinon deux
      // graphies acceptées du même workspace fourquent la destination
      // (clé de dashboard : buildDashboardKey préserve la casse).
      process.env[ENV] = 'myia-ai-01:hermes-agent';
      expect(resolveCallerIdentity('MYIA-AI-01:HERMES-AGENT').fullId).toBe('myia-ai-01:hermes-agent');
      expect(resolveCallerIdentity('myia-ai-01:HERMES-AGENT').fullId).toBe('myia-ai-01:hermes-agent');
      process.env[ENV] = 'myia-ai-01:HERMES-AGENT';
      expect(resolveCallerIdentity('myia-ai-01:hermes-agent').fullId).toBe('myia-ai-01:HERMES-AGENT');
    });

    test('une entrée machine installe le basename de l\'assertion, casse préservée (pas de lowercase)', () => {
      // Pas d\'entrée lane pour épingle la graphie : la destination du dépôt
      // (buildDashboardKey) préservant la casse, l\'identité installée la
      // préserve aussi — CoursIA asserté ne doit PAS devenir coursia.
      process.env[ENV] = 'myia-po-2024';
      expect(resolveCallerIdentity('myia-po-2024:CoursIA').workspaceId).toBe('CoursIA');
      expect(resolveCallerIdentity('myia-po-2024:C:\\dev\\CoursIA').workspaceId).toBe('CoursIA');
    });

    test('la machine de l\'entrée de voie est canonique des deux côtés (#3292)', () => {
      process.env[ENV] = 'ai-01:hermes-agent';
      expect(resolveCallerIdentity('myia-ai-01:hermes-agent').fullId).toBe('myia-ai-01:hermes-agent');
      expect(resolveCallerIdentity('ai-01:hermes-agent').fullId).toBe('myia-ai-01:hermes-agent');
    });

    test('une entrée machine seule reste inchangée : tout workspace de la machine passe', () => {
      process.env[ENV] = 'myia-po-2026';
      expect(resolveCallerIdentity('myia-po-2026').fullId).toBe('myia-po-2026');
      expect(resolveCallerIdentity('myia-po-2026:roo-extensions').fullId).toBe('myia-po-2026:roo-extensions');
      expect(resolveCallerIdentity('myia-po-2026:CoursIA').fullId).toBe('myia-po-2026:CoursIA');
    });

    test('une entrée machine seule n\'est PAS rétrécie par une entrée de voie de la même machine', () => {
      // Les deux entrées se cumulent : "myia-po-2026" continue d'ouvrir
      // toutes ses voies, la voie listée n'y change rien.
      process.env[ENV] = 'myia-po-2026, myia-po-2026:hermes-agent';
      expect(resolveCallerIdentity('myia-po-2026:roo-extensions').fullId).toBe('myia-po-2026:roo-extensions');
      expect(resolveCallerIdentity('myia-po-2026').fullId).toBe('myia-po-2026');
    });

    test('le refus nomme l\'identité assertée et le format des entrées', () => {
      process.env[ENV] = 'myia-ai-01:hermes-agent';
      try {
        resolveCallerIdentity('myia-ai-01:roo-extensions');
        expect.unreachable('must throw');
      } catch (err) {
        const e = err as StateManagerError;
        expect(e.message).toContain('myia-ai-01:roo-extensions');
        expect(e.message).toContain(ENV);
        expect(e.message).toContain('"machine:workspace"');
        expect(e.code).toBe('VALIDATION_FAILED');
      }
    });

    test('une assertion sans `as` reste l\'identité locale — la liste de confiance n\'intervient pas', () => {
      process.env[ENV] = 'myia-ai-01:hermes-agent';
      expect(resolveCallerIdentity().fullId).toBe('myia-web1:test-workspace');
    });
  });

  // ============================================================
  // #4707 — s'affirmer SOI-MÊME ne doit pas exiger une entrée de confiance
  // ============================================================
  describe('resolveCallerIdentity — assertion égale à l\'identité locale (#4707)', () => {
    const ENV = 'ROOSYNC_TRUSTED_CALLER_IDS';
    let savedEnv: string | undefined;
    let savedMachine: string | undefined;
    let savedWorkspace: string | undefined;

    beforeEach(() => {
      savedEnv = process.env[ENV];
      savedMachine = process.env.ROOSYNC_MACHINE_ID;
      savedWorkspace = process.env.ROOSYNC_WORKSPACE_ID;
      process.env.ROOSYNC_MACHINE_ID = 'myia-web1';
      process.env.ROOSYNC_WORKSPACE_ID = 'test-workspace';
      // Liste VIDE — c'est la condition du témoin : sans entrée de confiance,
      // seule la branche « identité locale » peut autoriser l'assertion.
      delete process.env[ENV];
    });

    afterEach(() => {
      if (savedEnv === undefined) delete process.env[ENV];
      else process.env[ENV] = savedEnv;
      if (savedMachine === undefined) delete process.env.ROOSYNC_MACHINE_ID;
      else process.env.ROOSYNC_MACHINE_ID = savedMachine;
      if (savedWorkspace === undefined) delete process.env.ROOSYNC_WORKSPACE_ID;
      else process.env.ROOSYNC_WORKSPACE_ID = savedWorkspace;
    });

    const expectRefused = (as: string) =>
      expect(() => resolveCallerIdentity(as)).toThrow(StateManagerError);

    test('s\'affirmer soi-même passe sans AUCUNE entrée de confiance', () => {
      const id = resolveCallerIdentity('myia-web1:test-workspace');
      expect(id.machineId).toBe('myia-web1');
      expect(id.workspaceId).toBe('test-workspace');
      expect(id.fullId).toBe('myia-web1:test-workspace');
      // L'appelant a asserté : `derived` reste absent (ms#1339), pas `false`.
      expect(id.derived).toBeUndefined();
    });

    test('la comparaison est normalisée (casse, repli de chemin)', () => {
      expect(resolveCallerIdentity('MYIA-WEB1:TEST-WORKSPACE').fullId).toBe('myia-web1:test-workspace');
      expect(resolveCallerIdentity('myia-web1:C:\\dev\\test-workspace').fullId).toBe('myia-web1:test-workspace');
    });

    test('la graphie installée est la LOCALE, pas celle de l\'appelant', () => {
      process.env.ROOSYNC_WORKSPACE_ID = 'Test-Workspace';
      // L'appelant écrit en minuscules ; la destination du dépôt garde la
      // casse locale — sinon on forke `workspace-test-workspace`.
      const id = resolveCallerIdentity('myia-web1:test-workspace');
      expect(id.workspaceId).toBe('Test-Workspace');
      expect(id.fullId).toBe('myia-web1:Test-Workspace');
    });

    test('une AUTRE machine reste refusée sans entrée de confiance', () => {
      expectRefused('myia-ai-01:test-workspace');
      expectRefused('myia-ai-01');
    });

    test('un AUTRE workspace de MA machine reste refusé sans entrée de confiance', () => {
      expectRefused('myia-web1:other-workspace');
      expectRefused('myia-web1:hermes-agent');
    });

    test('l\'assertion machine seule n\'est PAS couverte — elle n\'est pas `getLocalFullId()`', () => {
      // La branche #4707 exige la forme complète : une assertion sans
      // workspace ne dit pas quelle voie parle, et reste soumise à la liste.
      expectRefused('myia-web1');
      expectRefused('myia-web1:');
    });

    test('une entrée de confiance garde exactement son comportement #3591', () => {
      process.env[ENV] = 'myia-ai-01:hermes-agent';
      expect(resolveCallerIdentity('myia-ai-01:hermes-agent').fullId).toBe('myia-ai-01:hermes-agent');
      expectRefused('myia-ai-01:roo-extensions');
    });
  });

  describe('provenance de l\'identité locale (#4707)', () => {
    let savedMachine: string | undefined;
    let savedWorkspace: string | undefined;
    let savedEnv: string | undefined;

    beforeEach(() => {
      savedMachine = process.env.ROOSYNC_MACHINE_ID;
      savedWorkspace = process.env.ROOSYNC_WORKSPACE_ID;
      savedEnv = process.env.ROOSYNC_TRUSTED_CALLER_IDS;
    });

    afterEach(() => {
      if (savedMachine === undefined) delete process.env.ROOSYNC_MACHINE_ID;
      else process.env.ROOSYNC_MACHINE_ID = savedMachine;
      if (savedWorkspace === undefined) delete process.env.ROOSYNC_WORKSPACE_ID;
      else process.env.ROOSYNC_WORKSPACE_ID = savedWorkspace;
      if (savedEnv === undefined) delete process.env.ROOSYNC_TRUSTED_CALLER_IDS;
      else process.env.ROOSYNC_TRUSTED_CALLER_IDS = savedEnv;
    });

    test('resolveMachineIdentity nomme la source de la moitié machine', () => {
      process.env.ROOSYNC_MACHINE_ID = 'myia-web1';
      expect(resolveMachineIdentity()).toEqual({ machineId: 'myia-web1', source: 'ROOSYNC_MACHINE_ID' });
      delete process.env.ROOSYNC_MACHINE_ID;
      expect(resolveMachineIdentity().source).toBe('hostname');
    });

    test('resolveWorkspaceIdentity nomme la source de la moitié workspace', () => {
      process.env.ROOSYNC_WORKSPACE_ID = 'test-workspace';
      expect(resolveWorkspaceIdentity()).toEqual({ workspaceId: 'test-workspace', source: 'ROOSYNC_WORKSPACE_ID' });
    });

    test('getLocalIdentityDiagnostic expose l\'identité complète, les sources et l\'état de la liste', () => {
      process.env.ROOSYNC_MACHINE_ID = 'myia-web1';
      process.env.ROOSYNC_WORKSPACE_ID = 'test-workspace';
      delete process.env.ROOSYNC_TRUSTED_CALLER_IDS;
      const empty = getLocalIdentityDiagnostic();
      expect(empty.fullId).toBe('myia-web1:test-workspace');
      expect(empty.machineSource).toBe('ROOSYNC_MACHINE_ID');
      expect(empty.workspaceSource).toBe('ROOSYNC_WORKSPACE_ID');
      expect(empty.trustedCallerIds).toEqual({ present: false, entries: 0 });

      process.env.ROOSYNC_TRUSTED_CALLER_IDS = 'myia-ai-01, myia-ai-01:hermes-agent';
      expect(getLocalIdentityDiagnostic().trustedCallerIds).toEqual({ present: true, entries: 2 });
    });
  });

  describe('formatDate', () => {
    test('should format ISO date to French format', () => {
      const result = formatDate('2026-01-29T15:30:00Z');
      // #815: Verify real fr-FR date formatting (DD/MM/YYYY with the actual year),
      // not a stub. A function returning e.g. "formatted" or "" would fail here.
      expect(result).toMatch(/\d{2}\/\d{2}\/\d{4}/);
      expect(result).toContain('2026');
      expect(typeof result).toBe('string');
    });
  });

  describe('getPriorityIcon', () => {
    test('should return correct icons', () => {
      // #815: Verify the exact distinct emoji per priority. A stub that hardcodes
      // the same icon for every input would pass toBeTruthy() but fails here.
      expect(getPriorityIcon('URGENT')).toBe('🔥');
      expect(getPriorityIcon('HIGH')).toBe('⚠️');
      expect(getPriorityIcon('MEDIUM')).toBe('📝');
      expect(getPriorityIcon('LOW')).toBe('📋');
    });
  });

  describe('getStatusIcon', () => {
    test('should return correct icons', () => {
      // #815: Verify the exact distinct emoji per status. A stub that hardcodes
      // the same icon for every input would pass toBeTruthy() but fails here.
      expect(getStatusIcon('unread')).toBe('🆕');
      expect(getStatusIcon('read')).toBe('✅');
      expect(getStatusIcon('archived')).toBe('📦');
    });
  });

  describe('#1364 resolveWorkspaceFromWorktree', () => {
    test('resolves parent workspace from worktree path (Windows)', () => {
      expect(resolveWorkspaceFromWorktree(
        'c:/dev/roo-extensions/.claude/worktrees/wt-worker-myia-ai-01-20260413-110726'
      )).toBe('roo-extensions');
    });

    test('resolves parent workspace from worktree path (backslashes)', () => {
      expect(resolveWorkspaceFromWorktree(
        'c:\\dev\\roo-extensions\\.claude\\worktrees\\wt-fix-1365-get-status'
      )).toBe('roo-extensions');
    });

    test('resolves parent workspace from deeply nested worktree', () => {
      expect(resolveWorkspaceFromWorktree(
        'c:/dev/roo-extensions/.claude/worktrees/wt-1030-declutter'
      )).toBe('roo-extensions');
    });

    test('resolves parent workspace with different project name', () => {
      expect(resolveWorkspaceFromWorktree(
        'd:/projects/my-app/.claude/worktrees/wt-feature-branch'
      )).toBe('my-app');
    });

    test('returns null for non-worktree path', () => {
      expect(resolveWorkspaceFromWorktree('c:/dev/roo-extensions')).toBeNull();
    });

    test('returns null for regular project subdirectory', () => {
      expect(resolveWorkspaceFromWorktree('c:/dev/roo-extensions/src/tools')).toBeNull();
    });

    test('returns null for .claude but not worktrees', () => {
      expect(resolveWorkspaceFromWorktree('c:/dev/roo-extensions/.claude/rules')).toBeNull();
    });
  });

  describe('#1364 getLocalWorkspaceId worktree detection', () => {
    const origEnv = process.env.ROOSYNC_WORKSPACE_ID;
    const origWorkspacePath = process.env.WORKSPACE_PATH;
    const origCwd = process.cwd;

    afterEach(() => {
      if (origEnv !== undefined) {
        process.env.ROOSYNC_WORKSPACE_ID = origEnv;
      } else {
        delete process.env.ROOSYNC_WORKSPACE_ID;
      }
      if (origWorkspacePath !== undefined) {
        process.env.WORKSPACE_PATH = origWorkspacePath;
      } else {
        delete process.env.WORKSPACE_PATH;
      }
      process.cwd = origCwd;
    });

    test('resolves parent workspace when cwd is worktree (no env overrides)', () => {
      delete process.env.ROOSYNC_WORKSPACE_ID;
      delete process.env.WORKSPACE_PATH;
      // Mock process.cwd to return a worktree path
      process.cwd = () => 'c:/dev/roo-extensions/.claude/worktrees/wt-1365';

      expect(getLocalWorkspaceId()).toBe('roo-extensions');
    });

    test('env override takes precedence over worktree detection', () => {
      process.env.ROOSYNC_WORKSPACE_ID = 'custom-override';
      delete process.env.WORKSPACE_PATH;
      process.cwd = () => 'c:/dev/roo-extensions/.claude/worktrees/wt-1365';

      expect(getLocalWorkspaceId()).toBe('custom-override');
    });

    test('WORKSPACE_PATH outside worktree takes precedence over worktree cwd', () => {
      delete process.env.ROOSYNC_WORKSPACE_ID;
      process.env.WORKSPACE_PATH = 'd:/other-project';
      process.cwd = () => 'c:/dev/roo-extensions/.claude/worktrees/wt-1365';

      expect(getLocalWorkspaceId()).toBe('other-project');
    });

    test('WORKSPACE_PATH pointing inside worktree resolves to parent workspace (#1364 regression)', () => {
      delete process.env.ROOSYNC_WORKSPACE_ID;
      process.env.WORKSPACE_PATH = 'd:/roo-extensions/.claude/worktrees/wt-worker-myia-ai-01-20260417';
      process.cwd = () => 'd:/some/unrelated/cwd';

      expect(getLocalWorkspaceId()).toBe('roo-extensions');
    });

    test('WORKSPACE_PATH with backslashes inside worktree resolves to parent', () => {
      delete process.env.ROOSYNC_WORKSPACE_ID;
      process.env.WORKSPACE_PATH = 'd:\\roo-extensions\\.claude\\worktrees\\wt-1364-fix';
      process.cwd = () => 'd:/some/unrelated/cwd';

      expect(getLocalWorkspaceId()).toBe('roo-extensions');
    });
  });
});
