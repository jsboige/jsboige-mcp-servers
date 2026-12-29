// #5751: the claude-config target must not publish ~/.claude.json credentials, and
// a masked package value must never overwrite a local credential at apply time.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

const homeDir = vi.hoisted(() => ({ path: '' }));
vi.mock('os', async () => {
  const actual = await vi.importActual<any>('os');
  const homedir = () => homeDir.path;
  return { ...actual, homedir, default: { ...actual, homedir } };
});

const inventoryMock = vi.hoisted(() => ({ getMachineInventory: vi.fn() }));
vi.mock('../roosync/InventoryService', () => ({
  InventoryService: { getInstance: () => inventoryMock },
}));

import { ConfigSharingService } from '../ConfigSharingService';

const PROXY_CRED = 'f'.repeat(64) + '0a1b2c3d4e5f6a7b8';
const PACKAGE_MARKER = `<redacted:sha256=${'1'.repeat(16)}>`;
const CLEAR_HEADERS = `X-Claudish-Machine: myia-ai-01\nx-proxy-key: ${PROXY_CRED}`;
const PACKAGE_HEADERS = `X-Claudish-Machine: myia-ai-01\nx-proxy-key: ${PACKAGE_MARKER}`;
const MASKED_HEADER_LINE = /^X-Claudish-Machine: myia-ai-01\nx-proxy-key: <redacted:sha256=[0-9a-f]{16}>$/;

function hubConfig(headers: string, plain: string) {
  return { mcpServers: { hub: { command: 'node', env: { ANTHROPIC_CUSTOM_HEADERS: headers, PLAIN: plain } } } };
}

describe('ConfigSharingService — claude-config target and apply (#5751)', () => {
  let root: string;
  let service: any;

  beforeEach(async () => {
    root = await fs.mkdtemp(join(tmpdir(), 'rsm-5751-'));
    homeDir.path = join(root, 'home');
    await fs.mkdir(homeDir.path, { recursive: true });
    inventoryMock.getMachineInventory.mockResolvedValue({
      paths: { rooExtensions: join(root, 'roo-ext'), mcpSettings: join(homeDir.path, '.claude.json') },
    });
    service = new ConfigSharingService({ getSharedStatePath: () => join(root, 'shared') } as any, {} as any);
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  describe('collectClaudeConfig', () => {
    it('masks credentials of ~/.claude.json instead of copying the file raw', async () => {
      await fs.writeFile(
        join(homeDir.path, '.claude.json'),
        JSON.stringify({ userID: 'user-123', ...hubConfig(CLEAR_HEADERS, 'hello') })
      );
      const tempDir = join(root, 'collect');

      const files = await service.collectClaudeConfig(tempDir);

      expect(files).toHaveLength(1);
      expect(files[0]).toMatchObject({ path: 'claude-config/.claude.json', type: 'claude_config' });
      const collected = JSON.parse(await fs.readFile(join(tempDir, 'claude-config', '.claude.json'), 'utf-8'));
      expect(JSON.stringify(collected)).not.toContain(PROXY_CRED);
      expect(collected.mcpServers.hub.env.ANTHROPIC_CUSTOM_HEADERS).toMatch(MASKED_HEADER_LINE);
      expect(collected.mcpServers.hub.env.PLAIN).toBe('hello');
      expect(collected.userID).toBe('user-123');
    });

    it('masks an ordinary value under a sensitive name, and everything below a sensitive block', async () => {
      await fs.writeFile(join(homeDir.path, '.claude.json'), JSON.stringify({
        numStartups: 12,
        customApiKeyResponses: { approved: ['last-twenty-chars'] },
        mcpServers: { db: { args: ['--port', '5432', '--api-key', 'plain-word'], env: { DB_PASSWORD: 'plain-word', PLAIN: 'hello' } } },
      }));
      const tempDir = join(root, 'collect');

      await service.collectClaudeConfig(tempDir);

      const collected = JSON.parse(await fs.readFile(join(tempDir, 'claude-config', '.claude.json'), 'utf-8'));
      expect(collected).toEqual({
        numStartups: 12,
        customApiKeyResponses: { approved: ['{{SECRET:customApiKeyResponses}}'] },
        mcpServers: { db: {
          args: ['--port', '5432', '--api-key', '{{SECRET:api-key}}'],
          env: { DB_PASSWORD: '{{SECRET:DB_PASSWORD}}', PLAIN: 'hello' },
        } },
      });
    });

    it('never falls back to a raw copy when ~/.claude.json is not JSON', async () => {
      await fs.writeFile(join(homeDir.path, '.claude.json'), 'not json');
      const tempDir = join(root, 'collect');

      const files = await service.collectClaudeConfig(tempDir);

      expect(files).toEqual([]);
      expect(existsSync(join(tempDir, 'claude-config', '.claude.json'))).toBe(false);
    });
  });

  describe('keepLocalOverMasked', () => {
    it('keeps the local value wherever the package carries a placeholder or a digest', () => {
      const local = {
        a: 'clear',
        b: `<redacted:sha256=${'2'.repeat(16)}>`,
        args: ['-H', 'Authorization: Bearer clear-token-123'],
        nested: { k: '{{SECRET:K}}' },
      };
      const pkg = {
        a: `<redacted:sha256=${'1'.repeat(16)}>`,
        b: `<redacted:sha256=${'3'.repeat(16)}>`,
        args: ['-H', `Authorization: Bearer <redacted:sha256=${'4'.repeat(16)}>`],
        nested: { k: '{{SECRET:K}}', only: 'in-package' },
        top: `{{SECRET:TOP}}`,
      };

      expect(service.keepLocalOverMasked(pkg, local)).toEqual({
        a: 'clear',
        b: `<redacted:sha256=${'3'.repeat(16)}>`,
        args: ['-H', 'Authorization: Bearer clear-token-123'],
        nested: { k: '{{SECRET:K}}', only: 'in-package' },
        top: '{{SECRET:TOP}}',
      });
    });
  });

  it('keepLocalOverMasked keeps a local number or object that name masking turned into a placeholder', () => {
    const local = { maxTokens: 4096, headers: { authOptions: { mode: 'x' } } };
    const pkg = { maxTokens: '{{SECRET:maxTokens}}', headers: { authOptions: '{{SECRET:authOptions}}' } };

    expect(service.keepLocalOverMasked(pkg, local)).toEqual(local);
  });

  describe('applyConfig', () => {
    it('keeps the local credential when the package carries a masked value', async () => {
      const localPath = join(homeDir.path, '.claude.json');
      await fs.writeFile(localPath, JSON.stringify(hubConfig(CLEAR_HEADERS, 'local')));
      const configDir = join(root, 'shared', 'configs', 'baseline-vlatest');
      await fs.mkdir(join(configDir, 'claude-config'), { recursive: true });
      await fs.writeFile(join(configDir, 'claude-config', '.claude.json'), JSON.stringify(hubConfig(PACKAGE_HEADERS, 'from-package')));
      await fs.writeFile(join(configDir, 'manifest.json'), JSON.stringify({
        version: 'latest',
        description: 'test',
        author: 'test',
        timestamp: new Date().toISOString(),
        files: [{ path: 'claude-config/.claude.json', hash: 'x', type: 'claude_config', size: 1 }],
      }));

      const result = await service.applyConfig({ targets: ['claude-config'], dryRun: false } as any);

      expect(result.errors ?? []).toEqual([]);
      expect(result.filesApplied).toBe(1);
      const applied = JSON.parse(await fs.readFile(localPath, 'utf-8'));
      expect(applied.mcpServers.hub.env.ANTHROPIC_CUSTOM_HEADERS).toBe(CLEAR_HEADERS);
      expect(applied.mcpServers.hub.env.PLAIN).toBe('from-package');
    });
  });
});
