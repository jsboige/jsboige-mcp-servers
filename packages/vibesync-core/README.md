# @vibesync/core

Domain-neutral contracts and utilities shared by the VibeSync MCP servers
(step 2 of the #2190 split plan, issue #4886).

## Scope

Grain 1 extracted the modules that carry **no RSM-domain state**:

| Module | Source before |
|---|---|
| `types/errors` | `servers/roo-state-manager/src/types/errors.ts` |
| `utils/int-validator` | `servers/roo-state-manager/src/utils/int-validator.ts` |
| `utils/server-capabilities` | `servers/roo-state-manager/src/utils/server-capabilities.ts` |
| `utils/secret-redaction` (+ `utils/known-value-masker`) | `servers/roo-state-manager/src/utils/` |
| `config/tool-timeouts` | `servers/roo-state-manager/src/config/tool-timeouts.ts` |

Grain 2 added the shared logger, which only imports `fs`, `path` and `os`:

| Module | Source before |
|---|---|
| `utils/logger` | `servers/roo-state-manager/src/utils/logger.ts` |

Grain 3 added the PG cutover gates, which read only the process environment and
the backfill completeness marker:

| Module | Source before |
|---|---|
| `services/unified-store/pg-flags` | `servers/roo-state-manager/src/services/unified-store/pg-flags.ts` |
| `services/unified-store/pg-backfill-marker` | `servers/roo-state-manager/src/services/unified-store/pg-backfill-marker.ts` |
| `services/unified-store/pg-read-gates` | `servers/roo-state-manager/src/services/unified-store/pg-read-gates.ts` |

Grain 4 added the shared-state resolver — its resolution from the environment,
its fail-closed error and the one sanctioned store-subdirectory writer:

| Module | Source before |
|---|---|
| `utils/shared-state-path` | `servers/roo-state-manager/src/utils/shared-state-path.ts` |

The #1628 `.env` fallback did **not** move. It reads the server's own `.env`
from two levels above its own file, so moved byte for byte it would have looked
for a `packages/vibesync-core/.env` that does not exist, without any error. The
RSM keeps a thin adapter at the old path (`src/utils/shared-state-path.ts`):
it registers its reader through `registerDotenvFallback()` at import time and
re-exports this module, so no import site changed. With no reader registered the
module reads the environment only.

Grain 5 added the server configuration — the `ServerConfig` shape and the four
constant tables (`CACHE_CONFIG`, `INDEXING_CONFIG`, `OUTPUT_CONFIG`,
`ANTI_LEAK_CONFIG`):

| Module | Source before |
|---|---|
| `config/server-config` | `servers/roo-state-manager/src/config/server-config.ts` |

Two parts did **not** move. The version comes from the server's own
`package.json`, so the trunk builds the descriptor from a version it is given
(`createServerConfig(version)`) and exports the name as `SERVER_NAME`. And
`createMcpServer()` needs the MCP SDK, which is not a dependency of this
package. The RSM keeps a thin adapter at the old path
(`src/config/server-config.ts`) that owns both and re-exports the trunk, so no
import site and no `vi.mock` changed.

Grain 6 added the messaging helpers — machine/workspace identity resolution,
the `as` trust gate, the recipient predicates and the message formatting. Their
closure travelled with them:

| Module | Source before |
|---|---|
| `utils/message-helpers` | `servers/roo-state-manager/src/utils/message-helpers.ts` |
| `transport/caller-context` | `servers/roo-state-manager/src/transport/caller-context.ts` |

Grain 7 added the chat and embedding clients with their credential lifecycle.
The one seat-specific fact stayed in the seat: `chat-key-refresh` resolves the
`.env` of the server that imports it, so `src/services/chat-key-refresh.ts`
registers its own package root through `setChatEnvRoot()` before re-exporting.

| Module | Source before |
|---|---|
| `services/openai` | `servers/roo-state-manager/src/services/openai.ts` |
| `services/chat-key` | `servers/roo-state-manager/src/services/chat-key.ts` |
| `services/chat-key-refresh` | `servers/roo-state-manager/src/services/chat-key-refresh.ts` |
| `services/embedding-endpoints` | `servers/roo-state-manager/src/services/embedding-endpoints.ts` |
| `services/host-env-snapshot` | `servers/roo-state-manager/src/services/host-env-snapshot.ts` |

`services/openai` and `services/chat-key-refresh` are reachable by subpath only:
importing them from the barrel would pull the OpenAI SDK into every consumer,
and the refresh module stats a `.env` at load.

Grain 8 added the storage and indexing vocabulary. Every file left at the
historical path is a pure `export *` adapter — `export type *` would have dropped
the runtime values below — so no import site changed:

| Module | Runtime values it carries |
|---|---|
| `types/conversation` (+ its closure `types/indexing`) | `RooStorageError` and its two subclasses |
| `types/indexing` | `INDEX_VERSION_CURRENT`, the retry/backoff defaults, `getReindexChangedAfterMs`, `isStuckRetry` |
| `services/unified-store/types` | `PINNED_TAG` |
| `models/synthesis/SynthesisModels` | none (types only) |

These four are subpath-only too. They are the storage, indexing and synthesis
vocabulary — callers reach them by subpath, and the barrel stays the shared
*utility* surface rather than a re-export of every contract the package holds.

What remains in the RSM are the `unified-store/*` stores and the
conversation/indexing services that read them: their fan-in measured 1000+
import sites, which is not reviewable as one change.

## Consuming it

Package subpaths mirror the module layout; the RSM imports them by package name:

```ts
import { StateManagerError } from '@vibesync/core/types/errors';
import { getToolTimeoutMs } from '@vibesync/core/config/tool-timeouts';
import { createLogger } from '@vibesync/core/utils/logger';
```

The package compiles to `dist/` (`npm run build`, also run by `prepare` on install).
`exports` maps `./*` to `./dist/*.js`, so a new module needs no export-map edit.

## Build and test

```bash
npm run build --workspace @vibesync/core   # from the mcps/internal root
npm run test  --workspace @vibesync/core
```

The package's only runtime dependency is `pg`, imported lazily by
`pg-backfill-marker` for its one marker lookup; `vitest`, `typescript`, `@types/node`
and `@types/pg` are dev-only. The workspace lockfile keeps a second copy of `pg` and
its transitive dependencies under `servers/roo-state-manager/node_modules/` on
purpose: `ensure-build-fresh.ps1` only reconciles an install under live RSM hosts
when the lockfile removes nothing (#4918).