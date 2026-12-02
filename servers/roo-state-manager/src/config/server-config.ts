/**
 * Seat adapter for `@vibesync/core/config/server-config` (#4886 S2 grain 5).
 *
 * The trunk owns the `ServerConfig` shape and the four constant tables. What
 * stays here is seat knowledge: the version is read from this server's own
 * `package.json`, and `createMcpServer` needs the MCP SDK, which the trunk
 * does not depend on.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { createRequire } from 'module';
import {
    createServerConfig,
    CACHE_CONFIG,
    INDEXING_CONFIG,
    OUTPUT_CONFIG,
    ANTI_LEAK_CONFIG,
} from '@vibesync/core/config/server-config';
import type { ServerConfig } from '@vibesync/core/config/server-config';

const require = createRequire(import.meta.url);
const packageJson = require('../../package.json');

export { CACHE_CONFIG, INDEXING_CONFIG, OUTPUT_CONFIG, ANTI_LEAK_CONFIG };
export type { ServerConfig };

export const SERVER_CONFIG: ServerConfig = createServerConfig(packageJson.version);

/**
 * Crée une instance du serveur MCP
 */
export function createMcpServer(config: ServerConfig): Server {
    return new Server(
        {
            name: config.name,
            version: config.version,
        },
        {
            capabilities: config.capabilities,
        }
    );
}
