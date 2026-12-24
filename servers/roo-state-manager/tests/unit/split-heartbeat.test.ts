import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ heartbeat: vi.fn(async () => {}), handler: vi.fn(async () => ({ content: [{ type: 'text', text: 'ok' }] })) }));
vi.mock('../../src/utils/auto-heartbeat.js', () => ({ autoHeartbeat: mocks.heartbeat }));
vi.mock('../../src/tools/read-vscode-logs.js', () => ({ readVscodeLogs: { handler: mocks.handler } }));
import { registerCallToolHandler } from '../../src/tools/registry.js';

describe('conversation-domain heartbeat', () => {
  it('records the heartbeat after a successful conversation tool call', async () => {
    const server = { setRequestHandler: vi.fn() } as any;
    registerCallToolHandler(server, { conversationCache: new Map() } as any, vi.fn(), vi.fn(), vi.fn(), 'conversations');
    const handler = server.setRequestHandler.mock.calls[0][1];
    const result = await handler({ params: { name: 'read_vscode_logs', arguments: {} } });
    expect(result.isError).not.toBe(true);
    expect(mocks.heartbeat).toHaveBeenCalledWith('read_vscode_logs');
  });
});
