/**
 * Server configuration contracts (#4886 S2 grain 5).
 *
 * The four constant tables and the `ServerConfig` shape are domain-neutral and
 * live here. Two things are seat knowledge and stay in the server adapter:
 * - the version, read from the server's own `package.json` — the trunk takes it
 *   as an argument (`createServerConfig`);
 * - `createMcpServer`, which needs the MCP SDK (not a dependency of the trunk).
 */

export interface ServerConfig {
    name: string;
    version: string;
    capabilities: {
        tools: Record<string, boolean>;
        resources?: Record<string, boolean>;
    };
}

/** Name of the server that this configuration describes. */
export const SERVER_NAME = 'roo-state-manager';

/**
 * Build the server descriptor for one version.
 *
 * @param version The server's version, as reported by the MCP handshake.
 */
export function createServerConfig(version: string): ServerConfig {
    return {
        name: SERVER_NAME,
        version,
        capabilities: {
            tools: {},
        },
    };
}

// Constantes de configuration
export const CACHE_CONFIG = {
    MAX_CACHE_SIZE: 1000,
    CACHE_TTL_MS: 3600000, // 1 heure
    DEFAULT_WORKSPACE: process.env.WORKSPACE_PATH || process.cwd(),
};

export const INDEXING_CONFIG = {
    BATCH_SIZE: parseInt(process.env.INDEXING_BATCH_SIZE || '50', 10) || 50,
    MAX_CONCURRENT_REQUESTS: 5,
    get EMBEDDING_MODEL() { return process.env.EMBEDDING_MODEL || 'text-embedding-3-small'; },
};

export const OUTPUT_CONFIG = {
    MAX_OUTPUT_LENGTH: 300000, // Smart Truncation Engine
    SKELETON_CACHE_DIR_NAME: '.skeletons',
};

// Constantes pour la protection anti-fuite
export const ANTI_LEAK_CONFIG = {
    CONSISTENCY_CHECK_INTERVAL: 24 * 60 * 60 * 1000, // 24h
    MIN_REINDEX_INTERVAL: 4 * 60 * 60 * 1000, // 4h minimum entre indexations
    MAX_BACKGROUND_INTERVAL: 5 * 60 * 1000, // 5min au lieu de 30s
};
