// #5751: synthetic credentials must never reach a collected MCP package in clear.

import { describe, test, expect } from 'vitest';
import { ConfigNormalizationService, MachineContext } from '../ConfigNormalizationService.js';

const windowsContext: MachineContext = {
  os: 'windows',
  homeDir: 'C:\\Users\\TestUser',
  rooRoot: 'D:\\Dev\\roo-extensions',
  envVars: {},
};

const PROXY_CRED = 'e'.repeat(64) + 'a1b2c3d4e5f6a7b8';
const GITHUB_TOKEN = ['ghp', 'a1B2'.repeat(10)].join('_');
const URL_PASSWORD = 'p@ssw0rd' + 'zz';
const HEX_SECRET = 'abcdef0123456789'.repeat(3);

function userScopePackage(): any {
  return {
    mcpServers: {
      'roo-state-manager': {
        command: 'node',
        args: ['build/index.js'],
        env: {
          ANTHROPIC_CUSTOM_HEADERS: `X-Claudish-Machine: myia-ai-01\nx-proxy-key: ${PROXY_CRED}`,
          ROO_FLEET_ROSTER: 'myia-ai-01,myia-web2',
          EMBEDDING_API_BASE_URL: 'http://127.0.0.1:8000/v1',
          QDRANT_URL: 'http://localhost:6333',
          ROO_INDEX_CLAUDE_SESSIONS: 'true',
          INDEX_TASK_TIMEOUT_MS: '60000',
          ROO_AUTO_DISABLE_PREWARM: '0',
          ROO_INSTRUMENT_BOOT: '1',
          ROOSYNC_TRUSTED_CALLER_IDS: 'myia-ai-01:roo-extensions',
        },
      },
    },
  };
}

describe('ConfigNormalizationService — value-based secret masking (#5751)', () => {
  test('credentials embedded in MCP argument arrays are masked inline', async () => {
    const service = new ConfigNormalizationService(windowsContext);
    const opaqueCredential = 's' + 'k-ant-' + 'a1B2'.repeat(6);
    const out = await service.normalize(
      { mcpServers: { hub: { args: ['--api-key=' + opaqueCredential, '-H', 'Authorization: Bearer abcdefgh12345678', '--design=dark', '--author=jd'] } } },
      'mcp_config'
    );
    const args = out.mcpServers.hub.args;
    expect(args[0]).toMatch(/^--api-key=<redacted:sha256=[0-9a-f]{16}>$/);
    expect(args[2]).toMatch(/^Authorization: Bearer <redacted:sha256=[0-9a-f]{16}>$/);
    expect(args.slice(3)).toEqual(['--design=dark', '--author=jd']);
    expect(JSON.stringify(out)).not.toContain(opaqueCredential);
    expect(JSON.stringify(out)).not.toContain('abcdefgh12345678');
  });

  test('a credential under a name outside SENSITIVE_KEYS never reaches the package in clear', async () => {
    const service = new ConfigNormalizationService(windowsContext);
    const out = await service.normalize(userScopePackage(), 'mcp_config');

    expect(JSON.stringify(out)).not.toContain(PROXY_CRED);
    const headers = out.mcpServers['roo-state-manager'].env.ANTHROPIC_CUSTOM_HEADERS;
    expect(headers).toContain('X-Claudish-Machine: myia-ai-01');
    expect(headers).toMatch(/x-proxy-key: <redacted:sha256=[0-9a-f]{16}>/);
  });

  test('non-secret env configuration values stay verbatim (no over-redaction)', async () => {
    const service = new ConfigNormalizationService(windowsContext);
    const input = userScopePackage();
    const out = await service.normalize(input, 'mcp_config');

    for (const [name, expected] of Object.entries(input.mcpServers['roo-state-manager'].env)) {
      if (name === 'ANTHROPIC_CUSTOM_HEADERS') continue;
      expect(out.mcpServers['roo-state-manager'].env[name], name).toBe(expected);
    }
    expect(out.mcpServers['roo-state-manager'].command).toBe('node');
    expect(out.mcpServers['roo-state-manager'].args).toEqual(['build/index.js']);
  });

  test('a whole-value credential shape under an innocent name becomes {{SECRET:<key>}}', async () => {
    const service = new ConfigNormalizationService(windowsContext);
    const out = await service.normalize(
      { mcpServers: { hub: { env: { GITHUB_PAT: GITHUB_TOKEN, DEPLOY_REF: HEX_SECRET } } } },
      'mcp_config'
    );
    expect(out.mcpServers.hub.env.GITHUB_PAT).toBe('{{SECRET:GITHUB_PAT}}');
    expect(JSON.stringify(out)).not.toContain(GITHUB_TOKEN);
    expect(out.mcpServers.hub.env.DEPLOY_REF).toBe('{{SECRET:DEPLOY_REF}}');
  });

  test('{{SECRET:<key>}} produced by value masking round-trips through denormalize', async () => {
    const service = new ConfigNormalizationService();
    const normalized = await new ConfigNormalizationService(windowsContext).normalize(
      { mcpServers: { hub: { env: { GITHUB_PAT: GITHUB_TOKEN } } } },
      'mcp_config'
    );
    expect(normalized.mcpServers.hub.env.GITHUB_PAT).toBe('{{SECRET:GITHUB_PAT}}');

    const restored = await service.denormalize(normalized, 'mcp_config', {
      ...windowsContext,
      envVars: { GITHUB_PAT: GITHUB_TOKEN },
    });
    expect(restored.mcpServers.hub.env.GITHUB_PAT).toBe(GITHUB_TOKEN);
  });

  test('userinfo of an embedded URL is digested even under a non-secret name', async () => {
    const service = new ConfigNormalizationService(windowsContext);
    const out = await service.normalize(
      { mcpServers: { db: { env: { SERVICE_ENDPOINT: `http://user:${URL_PASSWORD}@example.invalid:5432/db` } } } },
      'mcp_config'
    );
    const endpoint = out.mcpServers.db.env.SERVICE_ENDPOINT;
    expect(endpoint).not.toContain(URL_PASSWORD);
    // Le mot de passe contient un '@' cru : le fragment situé APRÈS le premier
    // '@' ne doit pas survivre (frontière = dernier '@' de l'autorité).
    expect(endpoint).not.toContain('ssw0rd');
    expect(endpoint).toMatch(/<credentials:sha256=[0-9a-f]{16}>@/);
  });

  test('userinfo of a non-http(s) URL is digested under a non-secret name (#5751)', async () => {
    const service = new ConfigNormalizationService(windowsContext);
    for (const scheme of ['postgres', 'postgresql', 'mysql', 'mongodb+srv', 'redis', 'amqp']) {
      const out = await service.normalize(
        { mcpServers: { db: { env: { SERVICE_ENDPOINT: `${scheme}://user:${URL_PASSWORD}@example.invalid:5432/db` } } } },
        'mcp_config'
      );
      const endpoint = out.mcpServers.db.env.SERVICE_ENDPOINT;
      expect(endpoint, scheme).not.toContain(URL_PASSWORD);
      expect(endpoint, scheme).not.toContain('ssw0rd');
      expect(endpoint, scheme).toMatch(/<credentials:sha256=[0-9a-f]{16}>@/);
    }
  });

  test('a URL without userinfo stays verbatim whatever the scheme', async () => {
    const service = new ConfigNormalizationService(windowsContext);
    const out = await service.normalize(
      { mcpServers: { db: { env: { SERVICE_ENDPOINT: 'postgres://example.invalid:5432/db', PLAIN_URL: 'https://example.invalid/v1' } } } },
      'mcp_config'
    );
    expect(out.mcpServers.db.env.SERVICE_ENDPOINT).toBe('postgres://example.invalid:5432/db');
    expect(out.mcpServers.db.env.PLAIN_URL).toBe('https://example.invalid/v1');
  });

  test('denormalize leaves real values alone (no redaction on the apply path)', async () => {
    const service = new ConfigNormalizationService();
    const out = await service.denormalize(userScopePackage(), 'mcp_config', windowsContext);
    expect(out.mcpServers['roo-state-manager'].env.ANTHROPIC_CUSTOM_HEADERS).toContain(PROXY_CRED);
  });

  test('name-based masking behavior is unchanged', async () => {
    const service = new ConfigNormalizationService(windowsContext);
    const out = await service.normalize(
      { apiKey: 'sk-123456789', openAiApiKey: '${env:OPENAI_API_KEY}', publicInfo: 'public' },
      'mcp_config'
    );
    expect(out.apiKey).toBe('{{SECRET:apiKey}}');
    expect(out.openAiApiKey).toBe('${env:OPENAI_API_KEY}');
    expect(out.publicInfo).toBe('public');
  });

  test('a clear credential beside an existing redaction marker is still masked', async () => {
    const service = new ConfigNormalizationService(windowsContext);
    const opaqueMarker = `<redacted:sha256=${'0'.repeat(16)}>`;
    const out = await service.normalize(
      { mcpServers: { hub: { env: { ANTHROPIC_CUSTOM_HEADERS: `X-Opaque: ${opaqueMarker}\nx-proxy-key: ${PROXY_CRED}` } } } },
      'mcp_config'
    );

    const headers = out.mcpServers.hub.env.ANTHROPIC_CUSTOM_HEADERS;
    expect(JSON.stringify(out)).not.toContain(PROXY_CRED);
    expect(headers).toContain(`X-Opaque: ${opaqueMarker}`);
    expect(headers).toMatch(/x-proxy-key: <redacted:sha256=[0-9a-f]{16}>/);
  });

  test('opaque legacy redaction markers are not digested again', async () => {
    const service = new ConfigNormalizationService(windowsContext);
    const out = await service.normalize(
      { mcpServers: { hub: { env: { MASKED_URL: 'https://<credentials@>@example.invalid' } } } },
      'mcp_config'
    );
    expect(out.mcpServers.hub.env.MASKED_URL).toBe('https://<credentials@>@example.invalid');
  });

  test('a URL whose query already carries a digest marker is not re-digested', async () => {
    const service = new ConfigNormalizationService(windowsContext);
    const maskedUrl = `https://db.example.invalid/v1?token=<redacted:sha256=${'a'.repeat(16)}>&mode=fast`;
    const out = await service.normalize(
      { mcpServers: { db: { env: { SERVICE_ENDPOINT: maskedUrl } } } },
      'mcp_config'
    );
    expect(out.mcpServers.db.env.SERVICE_ENDPOINT).toBe(maskedUrl);
  });

  test('a value mixing a clear secret and an existing marker loses only the clear part', async () => {
    const service = new ConfigNormalizationService(windowsContext);
    const opaqueMarker = `<redacted:sha256=${'0'.repeat(16)}>`;
    const out = await service.normalize(
      { mcpServers: { hub: { env: { ANTHROPIC_CUSTOM_HEADERS: `x-proxy-key: ${PROXY_CRED}${opaqueMarker}` } } } },
      'mcp_config'
    );
    const headers = out.mcpServers.hub.env.ANTHROPIC_CUSTOM_HEADERS;
    expect(JSON.stringify(out)).not.toContain(PROXY_CRED);
    expect(headers).toMatch(/^x-proxy-key: <redacted:sha256=[0-9a-f]{16}>/);
    expect(headers).toContain(opaqueMarker);
    const twice = await service.normalize(out, 'mcp_config');
    expect(twice).toEqual(out);
  });

  test('an already-masked value is not re-digested (idempotence)', async () => {
    const service = new ConfigNormalizationService(windowsContext);
    const once = await service.normalize(userScopePackage(), 'mcp_config');
    const twice = await service.normalize(once, 'mcp_config');
    expect(twice).toEqual(once);
  });

  test('value-based masking is scoped to mcp_config: role prose keeps its NAME=value text', async () => {
    const service = new ConfigNormalizationService(windowsContext);
    const roleDefinition = 'Never log credentials. A request line such as password=x is text, not a secret.';
    const out = await service.normalize(
      { slug: 'code', roleDefinition, description: 'token: abcdef example' },
      'mode_definition'
    );
    expect(out.roleDefinition).toBe(roleDefinition);
    expect(out.description).toBe('token: abcdef example');
  });

  test('denormalize still restores a {{SECRET:…}} placeholder under a non-sensitive key', async () => {
    const service = new ConfigNormalizationService();
    const out = await service.denormalize(
      { mcpServers: { hub: { env: { GITHUB_PAT: '{{SECRET:GITHUB_PAT}}' } } } },
      'mcp_config',
      { ...windowsContext, envVars: { GITHUB_PAT: GITHUB_TOKEN } }
    );
    expect(out.mcpServers.hub.env.GITHUB_PAT).toBe(GITHUB_TOKEN);
  });
});
