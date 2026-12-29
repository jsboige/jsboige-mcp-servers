/**
 * Point d'entrée du serveur MCP roo-state-manager
 *
 * Ce fichier orchestre l'initialisation et le démarrage du serveur.
 * Toute la logique métier est dans src/tools/, src/services/, src/config/
 *
 * ARCHITECTURE STARTUP (#1140):
 * 1. Load dotenv + validate env vars (sync, fast)
 * 2. Import ONLY: server-config, registry, logger (minimal deps)
 * 3. Create server + register handlers + connect transport ASAP
 * 4. Heavy imports (StateManager, Notifications, Background) load in background
 */

// #2312: graceful-fs monkey-patch MUST be first — before any other import touches fs.
// Queues open() calls instead of throwing EMFILE under FD pressure (Qdrant reindex burst).
import gracefulFs from 'graceful-fs';
import realFs from 'fs';
gracefulFs.gracefulify(realFs);

// f801b2a9: Redirect console.log → stderr to keep stdout clean for MCP JSON-RPC.
// 730+ console.log calls across 63 source files pollute stdout, breaking the
// MCP stdio handshake (client expects only Content-Length framed JSON-RPC).
console.log = (...args) => console.error(...args);

// FIX #373: TLS bypass now opt-in via QDRANT_SKIP_TLS_VERIFY env var
if (process.env.QDRANT_SKIP_TLS_VERIFY === 'true') {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
}
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import path from 'path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createRequire } from 'module';
import { captureHostEnvKeys, applyEnvFileForNonHostKeys } from './services/host-env-snapshot.js';
import { recordEmbeddingFileConfig } from './services/embedding-endpoints.js';
import { isPgFlagOn } from '@vibesync/core/services/unified-store/pg-flags';
// #4352 W2: static import of the participation flags ONLY (dependency-free
// module). background-services / worker-a-lock stay dynamically imported —
// the point of the gate is to NOT load them in processes that never entered
// an election.
import { wasAnyLockAttempted } from './services/lock-participation.js';

// Obtenir le répertoire du fichier actuel
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Charger les variables d'environnement AVANT tout autre import
const envPath = path.join(__dirname, '..', '.env');
// #2719: remember what the HOST set before `.env` fills the gaps, so a later
// `roosync_diagnose reload` keeps this precedence instead of inverting it.
captureHostEnvKeys();
// #1140: quiet: true prevents dotenv v17 from writing to stdout,
// which would corrupt the MCP JSON-RPC stdio transport.
const envResult = dotenv.config({ path: envPath, quiet: true });
if (envResult.error) {
  console.error('🔧 [DEBUG] dotenv.config error:', envResult.error);
}
// #2719: under mcp-wrapper.cjs the env already holds the `.env` the WRAPPER read at
// its own start; a hot-swapped child must see today's file, as a restart would.
const envRefreshed = applyEnvFileForNonHostKeys(envResult.parsed);
if (envRefreshed.length > 0) {
  console.error(`🔧 .env re-applied over the wrapper's older copy: ${envRefreshed.join(', ')}`);
}
// #4352 (deadep): remember what the `.env` FILE names for embedding endpoints, so
// the plan builder can arm the file canonical as failover when a host-set value
// (dead LAN address inherited from the VS Code host) shadows it.
recordEmbeddingFileConfig(envResult.parsed);

// #1635: Resilient env validation — degrade instead of crash.
// Missing env vars are tracked as degraded capabilities; tools return errors instead.
import { getServerCapabilities } from '@vibesync/core/utils/server-capabilities';
import { resolveChatApiKey } from './services/chat-key.js';

const ENV_VAR_CAPABILITIES: Record<string, 'sharedPath' | 'qdrant' | 'embeddings'> = {
    ROOSYNC_SHARED_PATH: 'sharedPath',
    QDRANT_URL: 'qdrant',
    QDRANT_API_KEY: 'qdrant',
    QDRANT_COLLECTION_NAME: 'qdrant',
};
const EMBEDDING_VARS = ['EMBEDDING_API_KEY', 'OPENAI_API_KEY'];

const REQUIRED_ENV_VARS: Array<{ name: string; hint: string }> = [
    { name: 'QDRANT_URL', hint: 'Ex: https://qdrant.myia.io (remote) ou http://localhost:6333 (local)' },
    { name: 'QDRANT_API_KEY', hint: 'Clé API Qdrant. Ne PAS laisser vide. Ex: 4f89edd5-...' },
    { name: 'QDRANT_COLLECTION_NAME', hint: 'Ex: roo_tasks_semantic_index' },
    { name: 'ROOSYNC_SHARED_PATH', hint: 'Ex: G:/Mon Drive/Synchronisation/RooSync/.shared-state' },
];

const problems: Array<{ name: string; issue: string; hint: string }> = [];
const capabilities = getServerCapabilities();

for (const { name, hint } of REQUIRED_ENV_VARS) {
    const value = process.env[name];
    if (value === undefined || value === '') {
        const issue = value === undefined ? 'ABSENTE (non définie)' : 'VIDE (définie mais vide)';
        problems.push({ name, issue, hint });
        const cap = ENV_VAR_CAPABILITIES[name];
        if (cap) {
            capabilities.markDegraded(cap, `${name} ${issue}`);
        }
    }
}

const hasEmbeddingKey = process.env.EMBEDDING_API_KEY || process.env.OPENAI_API_KEY;
if (!hasEmbeddingKey) {
    capabilities.markDegraded('embeddings', 'Aucune clé d\'embedding configurée');
    console.error('⚠️ WARNING: Aucune clé d\'embedding configurée. Recherche sémantique indisponible.');
    console.error('   Définir EMBEDDING_API_KEY (préféré) ou OPENAI_API_KEY dans le .env.');
}

// Condensation reliability banner (#2719 / #2557 visibility): report whether the
// primary + cloud-fallback LLM keys are loaded for THIS process. Condensation
// failures are dominated by "LLM client init failed" (missing OPENAI_API_KEY);
// this makes a key-less process obvious at boot instead of surfacing later as
// silent truncation + circuit-breaker trips in the logs.
{
    const primaryModel = process.env.OPENAI_CHAT_MODEL_ID || 'qwen3.6-35b-a3b';
    const primaryEndpoint = process.env.OPENAI_BASE_URL || '(OpenAI cloud default)';
    const chatKey = resolveChatApiKey();
    const fbModel = process.env.FALLBACK_LLM_MODEL_ID || 'glm-5.3-flash';
    const hasFallbackKey = !!(process.env.ZAI_API_KEY || process.env.FALLBACK_API_KEY);
    getDefaultLogger().info(`🧊 Condensation LLM config: primary=${primaryModel} @ ${primaryEndpoint} key=${chatKey ? chatKey.source : 'MISSING'} | cloud-fallback=${fbModel} key=${hasFallbackKey ? 'OK' : 'MISSING'}`);
    if (!chatKey && !hasFallbackKey) {
        getDefaultLogger().warn('   ⚠️ NI clé primaire NI fallback configurées → la condensation échouera systématiquement (truncation-only).');
    } else if (!chatKey) {
        getDefaultLogger().warn('   ⚠️ Clé chat absente (ni VLLM_API_KEY_MEDIUM ni OPENAI_API_KEY) → chaque condensation passera par la fallback cloud. EMBEDDING_API_KEY n\'est pas une clé chat.');
    } else if (!hasFallbackKey) {
        getDefaultLogger().warn('   ⚠️ Clé fallback (FALLBACK_API_KEY) MANQUANTE → pas de filet si le LLM primaire (vLLM) tombe; échec primaire = truncation.');
    }
    // Cohérence modèle/endpoint (#2963, mesuré sur ai-01 les 27-28/07). Les deux
    // valeurs par défaut ci-dessus sont mutuellement incohérentes : le modèle par
    // défaut est auto-hébergé, l'endpoint par défaut est le cloud OpenAI. Quand
    // les DEUX variables manquent, la condensation part vers api.openai.com avec
    // un nom de modèle qu'OpenAI ne sert pas → 401/404 à chaque passage. Chaque
    // champ du bandeau reste individuellement exact, donc rien ne le signale :
    // c'est la conjonction qui est impossible, et personne ne l'asserte.
    // Test indépendant de la chaîne ci-dessus : le défaut survient aussi (et
    // surtout) quand les deux clés sont présentes.
    if (!process.env.OPENAI_BASE_URL && !process.env.OPENAI_CHAT_MODEL_ID) {
        getDefaultLogger().warn(`   ⚠️ OPENAI_BASE_URL ET OPENAI_CHAT_MODEL_ID absentes → le SDK route vers api.openai.com en demandant le modèle auto-hébergé "${primaryModel}". Combinaison impossible: la condensation échouera à chaque passage. Définir OPENAI_BASE_URL (endpoint vLLM) dans le .env.`);
    }
}

if (problems.length > 0) {
    console.error('');
    console.error('═══════════════════════════════════════════════════════════════');
    console.error('⚠️ MODE DÉGRADÉ: Configuration .env incomplète');
    console.error('═══════════════════════════════════════════════════════════════');
    console.error(`📄 Fichier .env: ${envPath}`);
    console.error('');
    for (const { name, issue, hint } of problems) {
        console.error(`   ⚠️ ${name} — ${issue}`);
        console.error(`      → ${hint}`);
    }
    console.error('');
    console.error('🔧 Le serveur démarre en mode dégradé. Les outils utilisant ces');
    console.error('   variables retourneront une erreur explicative.');
    console.error('═══════════════════════════════════════════════════════════════');
    console.error('');
} else {
    console.error(`✅ Configuration .env validée (${envPath})`);
}

// #1894: ONLY import what's needed for MCP server creation.
// registry.ts (and its zod/zod-to-json-schema chain) loads dynamically in run().
// This cuts static module evaluation from ~5s to <1s.
import { createMcpServer, SERVER_CONFIG } from './config/server-config.js';
import { createLogger, getDefaultLogger } from '@vibesync/core/utils/logger';
import { recordToolCall } from './utils/tool-call-metrics.js';

// #2267 / #3205: the global guard's tables moved to ./config/tool-timeouts.js,
// next to the per-tool budget they race in the registry. Static import is safe
// for the #1894 startup budget: that module has ZERO imports of its own, so it
// pulls in no dependency chain (unlike registry.ts and its zod chain, which
// stays dynamic below).
import { getMcpToolTimeoutMs } from '@vibesync/core/config/tool-timeouts';

const logger = createLogger('RooStateManagerServer');
const require = createRequire(import.meta.url);
const packageJson = require('../package.json');

// #1140: Lazy imports — loaded on first use, not at startup
// These modules pull in heavy dependency chains (RooSyncService, MessageManager, etc.)
let _stateManagerModule: typeof import('./services/state-manager.service.js') | null = null;
let _serverHelpersModule: typeof import('./utils/server-helpers.js') | null = null;
let _backgroundServicesModule: typeof import('./services/background-services.js') | null = null;
// #1244: _rooStorageModule and _claudeStorageModule removed — the synchronous
// failsafe that loaded them is gone. Worker A in background-services handles
// all freshness via 2-min incremental mtime scans.

async function getStateManager() {
    if (!_stateManagerModule) _stateManagerModule = await import('./services/state-manager.service.js');
    return _stateManagerModule;
}
async function getServerHelpers() {
    if (!_serverHelpersModule) _serverHelpersModule = await import('./utils/server-helpers.js');
    return _serverHelpersModule;
}
async function getBackgroundServices() {
    if (!_backgroundServicesModule) _backgroundServicesModule = await import('./services/background-services.js');
    return _backgroundServicesModule;
}

/**
 * Classe principale du serveur MCP
 */
class RooStateManagerServer {
    private readonly domain: import('./tools/registry.js').ToolDomain;
    private readonly fallbackCache = new Map();
    private initStarted = false;
    private readonly requestedSeatDaemons = new Set<string>();
    private server: ReturnType<typeof createMcpServer>;
    // #4149 F2 : handle du transport HTTP (daemon) — null en mode stdio.
    private httpTransport: import('./transport/http-transport.js').HttpTransportHandle | null = null;
    private stateManager: import('./services/state-manager.service.js').StateManager | null = null;
    private toolInterceptor: import('./notifications/ToolUsageInterceptor.js').ToolUsageInterceptor | null = null;
    // #883: Throttle cache freshness checks to avoid repeated I/O scans
    private lastCacheCheckAt: number = 0;
    private static readonly CACHE_CHECK_THROTTLE_MS = 60_000; // 1 minute minimum between checks
    private _initPromise: Promise<void>;
    private _initError: Error | null = null;
    private _resolveInit!: () => void;
    private _rejectInit!: (error: Error) => void;
    // #2993(b): when init has failed, allow a one-shot retry on the next ensureInitialized()
    // call (after a cooldown) so that a transient GDrive/G: outage at startup doesn't
    // permanently lock all 16 tools for the session. _initRetryPromise is non-null while
    // a retry is in flight — concurrent ensureInitialized() callers share the same retry.
    private _initRetryPromise: Promise<void> | null = null;
    private _lastInitRetryAt: number = 0;
    // #3001 item 3: idempotence guard for background services. If initializeAsync fails
    // AFTER StateManager construction (e.g. in initializeBackgroundServices), the retry
    // path re-enters initializeAsync. Without this flag, the retry re-executes
    // initializeBackgroundServices on the same state, starting duplicate interval workers
    // (skeleton refresh, Qdrant indexer) while the old ones keep running against the
    // same ServerState conversationCache.
    private _bgServicesInitialized = false;
    // Cooldown matches RooSyncService #2017 backoff (30s) — prevents thrashing on
    // every tool call when the underlying issue persists.
    private static readonly INIT_RETRY_COOLDOWN_MS = 30_000;

    constructor(domain: import('./tools/registry.js').ToolDomain = 'all') {
        this.domain = domain;
        // Create MCP server IMMEDIATELY — no heavy imports yet
        this.server = createMcpServer(SERVER_CONFIG);

        // #1894: Handlers registered dynamically in run() via registerHandlersAsync().
        // Static import of registry.ts removed — saves ~2-4s of zod/zod-to-json-schema eval.
        this._initPromise = new Promise((resolve, reject) => {
            this._resolveInit = resolve;
            this._rejectInit = reject;
        });
    }

    /**
     * Start heavy initialization AFTER the MCP handshake completes.
     *
     * #1110 originally used setImmediate, but dynamic import() blocks the event loop
     * during module evaluation. Even with setImmediate, the import could block BEFORE
     * the stdin data (initialize request) was processed → client sees timeout.
     *
     * 511396f0: Fixed by using server.oninitialized — the SDK calls this AFTER the client
     * sends the `notifications/initialized` message, which happens AFTER the server
     * responds to the initialize request. This guarantees the handshake completes
     * before heavy imports block the event loop.
     *
     * Fallback: if oninitialized doesn't fire within 5s (e.g., client doesn't send
     * the notification), start anyway to avoid hanging forever.
     */
    startBackgroundInit(): void {
        const startInit = () => {
            if (this.initStarted) return;
            this.initStarted = true;
            this.initializeAsync()
                .then(() => this._resolveInit())
                .catch((error: Error) => {
                    logger.error("Error during async initialization:", { error });
                    this._initError = error;
                    this._rejectInit(error);
                });
        };

        // Primary path: wait for MCP handshake to complete.
        // Use setImmediate to yield to the event loop — the client sends
        // tools/list right after initialized, and if we start the heavy
        // init (dynamic import → synchronous ESM graph evaluation) here,
        // it blocks the event loop and tools/list never gets answered.
        this.server.oninitialized = () => {
            logger.info("[511396f0] MCP handshake complete, scheduling heavy initialization after event loop yield");
            setImmediate(startInit);
        };

        // Fallback: if client doesn't send initialized notification within 5s, start anyway
        setTimeout(() => {
            if (!this.initStarted) {
                logger.warn("[511396f0] oninitialized timeout (5s) — starting init without handshake confirmation");
                startInit();
            }
        }, 5000);
    }

    /**
     * Heavy initialization — runs in background after transport connects
     */
    private async initializeAsync(): Promise<void> {
        // #3001 item 3: on retry after partial init failure, reuse the existing
        // StateManager instead of creating a new one. A failure in the steps
        // below (initializeNotificationSystem, initializeBackgroundServices)
        // leaves stateManager set and _initError posed. Without this guard,
        // the retry creates a second StateManager, orphaning the first one's
        // background workers (skeleton refresh interval, Qdrant indexer) which
        // keep running against the old ServerState.
        if (this.domain !== 'vibesync' && !this.stateManager) {
            const { StateManager } = await getStateManager();
            this.stateManager = new StateManager();
            // #4352: capture for gracefulShutdown's lock release (see release site).
            _shutdownMachineId = this.stateManager.getState().machineId;
        }

        // #883: Log workspace detection
        const wsPath = process.env.WORKSPACE_PATH;
        const cwd = process.cwd();
        logger.info(`[Workspace] WORKSPACE_PATH env: ${wsPath || '(not set)'}`);
        logger.info(`[Workspace] process.cwd(): ${cwd}`);
        logger.info(`[Workspace] DEFAULT_WORKSPACE resolves to: ${wsPath || cwd}`);
        if (!wsPath) {
            logger.warn(`[Workspace] ⚠️ WORKSPACE_PATH not set — falling back to process.cwd()`);
        }

        // #3292: rotation de l'inbox partagée AVANT les notifications — le daemon
        // d'auto-archive ne doit pas être otage de NOTIFICATIONS_ENABLED ni d'un
        // échec de l'init notification (une machine qui désactive les notifications
        // ne doit pas perdre la rotation silencieusement).
        if (this.domain !== 'conversations') {
            await this.initializeAutoArchive();

            // #3292: reconcile GDrive→PG du canal — referme en continu les classes
            // de perte dual-write (hard kill, outage PG, régression d'état machine)
            // qui bloquent la bascule lecture PG #3151. Étape propre, même motif
            // que l'auto-archive ci-dessus : indépendante des notifications.
            await this.initializeChannelReconcile();

            // #3151 Phase C residual: reconcile GDrive→PG des dashboards — le
            // symétrique exact du canal ci-dessus. La dette de parité s'accumule
            // sans borne depuis la mesure du 13/09 et bloque l'armement de
            // UNIFIED_STORE_DASHBOARD_READ_PG (#3230).
            await this.initializeDashboardReconcile();
        }

        // #4736 P4 — post-commit refresh loop for the ws-* code index.
        // OPT-IN per seat (env-gated, default off): exactly one seat is the
        // writer of a served collection, and that seat's host polls its
        // workspace HEAD and runs one incremental writer pass per new commit.
        // Non-fatal: a misconfigured seat logs and boots without the loop.
        if (this.domain !== 'vibesync') await this.initializeWsRefreshLoop();

        // #4131 + review ms#1540 — the backfill COMPLETENESS MARKERS decide
        // whether the DEFAULT read surface is PG or GDrive (a default gated on
        // DATA, not on a human flag). Awaited: the tool handlers wait on
        // `_initPromise`, so the FIRST request already sees a resolved marker
        // (an unresolved marker means "unknown" ⇒ GDrive path, and on a
        // PG-primary seat that would be an empty inbox for that one read).
        // Bounded (3 s connect timeout) and non-fatal: a store that is down
        // leaves the GDrive path in charge, which is the safe answer anyway.
        await this.initializeBackfillMarkers();

        // Initialize notification system (deferred — pulls in MessageManager 3.8s)
        await this.initializeNotificationSystem();

        // #3001 item 3: guard background services against double-init on retry.
        // initializeBackgroundServices starts interval-based workers
        // (startSkeletonRefreshWorker, startQdrantIndexingBackgroundProcess).
        // On a retry after partial failure, these would be started a second time.
        // The inner guards (if(state.skeletonRefreshInterval)) only work when
        // the SAME state object is reused — which the StateManager guard above
        // now ensures. This flag is the outer guard for the service init itself.
        if (this.domain !== 'vibesync' && !this._bgServicesInitialized && this.stateManager) {
            const { initializeBackgroundServices } = await getBackgroundServices();
            const state = this.stateManager.getState();
            await initializeBackgroundServices(state);
            this._bgServicesInitialized = true;
        }

        // #1495: Preload RooSyncService so dashboard/heartbeat are ready on first call.
        // Without this, getRooSyncService() only loads on first tool call → "Not connected".
        // #2993(a): the preload is a latency optimization, NOT a correctness requirement —
        // getRooSyncService() is lazy and carries its own #2017 backoff, so it recovers on the
        // first real tool call even if the preload fails here. A transient ROOSYNC_SHARED_PATH
        // outage at startup (e.g. GoogleDriveFS killed by memory pressure) must NOT be fatal to
        // the whole server: previously a thrown preload propagated to startInit's catch, set
        // _initError, and locked all 16 tools (incl. semantic search, conversation history) for
        // the entire session even after G: recovered. Non-fatal now — recovery happens lazily.
        if (this.domain !== 'conversations') try {
            const { getRooSyncService: preloadRooSync } = await import('./services/lazy-roosync.js');
            await preloadRooSync();
            logger.info('✅ [ColdStart] RooSyncService preloaded — dashboard/heartbeat ready');
        } catch (e) {
            logger.warn(`[ColdStart] RooSync preload failed (non-fatal, will retry lazily via #2017 backoff): ${e instanceof Error ? e.message : String(e)}`);
        }

        // #4003: one-shot sweep of the orphan `*.md.<pid>.tmp` staging files
        // (writers killed between copyFile and unlink — no later run recognizes
        // them, DriveFS accumulation). Un-awaited and non-fatal: the sweep must
        // never gate the init path nor the first tool call.
        if (this.domain !== 'conversations') void import('./tools/roosync/dashboard.js')
            .then(({ sweepOrphanDashboardTmpFiles, sweepCondenseCbTestFiles }) => {
                // #4434: vitest workers write a per-pid condensation-breaker file and
                // nothing removed it when the worker was killed (1 441 leftovers on
                // ai-01, 639 on po-2028). Only the `-test-` names are candidates.
                sweepCondenseCbTestFiles();
                return sweepOrphanDashboardTmpFiles();
            })
            .catch((e) => logger.warn('[TmpSweep #4003] sweep failed (non-fatal)', { error: e instanceof Error ? e.message : String(e) }));
    }

    /**
     * Ensures stateManager is ready. Called by handlers that need state.
     *
     * #2993(b): if init has previously failed (e.g. transient GDrive outage at startup),
     * attempt a one-shot retry on this call — gated by a cooldown so persistent failures
     * don't cause thrashing. The retry is shared across concurrent ensureInitialized()
     * callers via _initRetryPromise.
     */
    private async ensureInitialized(): Promise<import('./services/state-manager.service.js').StateManager | null> {
        if (!this.stateManager) {
            try {
                await this._initPromise;
            } catch {
                // Init previously failed — the _initError check below drives the retry path.
                // Swallow here so the retry attempt can execute before reporting failure.
            }
        }
        if (this._initError) {
            // #2993(b): schedule a one-shot retry if cooldown has elapsed and no retry
            // is already in flight. Multiple concurrent callers share the same retry.
            // _initError is left set until the retry resolves — this way concurrent
            // callers all enter the same `else if` branch and wait on _initRetryPromise
            // rather than racing to the cooldown gate (which would fire a second retry).
            const now = Date.now();
            if (
                this._initRetryPromise === null &&
                now - this._lastInitRetryAt >= RooStateManagerServer.INIT_RETRY_COOLDOWN_MS
            ) {
                this._lastInitRetryAt = now;
                logger.warn(`[#2993(b)] Retrying initialization after previous failure: ${this._initError.message}`);
                // Rebuild _initPromise — initializeAsync() will resolve it on success
                // or reject it on failure. _initError is cleared only on success so
                // concurrent callers continue to see "retry in progress" via the
                // _initRetryPromise !== null branch.
                this._initPromise = new Promise<void>((resolve, reject) => {
                    this._resolveInit = resolve;
                    this._rejectInit = reject;
                });
                this._initRetryPromise = this.initializeAsync()
                    .then(() => {
                        this._initError = null;
                        this._resolveInit();
                    })
                    .catch((error: Error) => {
                        logger.error('[#2993(b)] Init retry failed:', { error });
                        this._initError = error;
                        this._rejectInit(error);
                    })
                    .finally(() => {
                        this._initRetryPromise = null;
                    });
                try {
                    await this._initPromise;
                } catch {
                    // Settled as a rejection — _initError carries the cause; the
                    // final check below will throw the wrapped message.
                }
            } else if (this._initRetryPromise !== null) {
                // A retry is already running — wait for it.
                try {
                    await this._initPromise;
                } catch {
                    // Same as above — catch the retry-side rejection; the final
                    // check below produces the wrapped error.
                }
            }
        }
        if (this._initError) {
            throw new Error(`MCP server initialization failed: ${this._initError.message}`);
        }
        if (!this.stateManager && this.domain !== 'vibesync') {
            throw new Error('StateManager not available after initialization');
        }
        return this.stateManager;
    }

    /**
     * #5327: initializeAsync() runs again after a failed attempt. A second request
     * would find this process's own lock taken and report a collision.
     */
    private async requestSeatDaemon(
        daemon: string,
        store: import('./services/seat-daemon-lock.js').SeatDaemonStore,
        work: { start: () => void; stop: () => void }
    ): Promise<void> {
        const { startSeatDaemon } = await import('./services/seat-daemon-lock.js');
        if (this.requestedSeatDaemons.has(daemon)) return;
        this.requestedSeatDaemons.add(daemon);
        startSeatDaemon(daemon, store, work);
    }

    /**
     * Démarre le daemon d'auto-archive de l'inbox partagée (#809 + #3150).
     *
     * #3292: ce démarrage vivait DANS initializeNotificationSystem(), sous le
     * garde NOTIFICATIONS_ENABLED et après la construction de NotificationService.
     * Une machine qui désactive les notifications — ou dont l'init notification
     * échoue avant d'atteindre le bloc — perdait la rotation SILENCIEUSEMENT,
     * et le pool inbox/ repartait à la hausse (3 921 fichiers à l'ouverture de
     * #3292). Étape propre : la rotation est indépendante des notifications.
     * MessageManager reste à chargement différé (import dynamique) — il n'est
     * payé qu'une fois, ici, avant l'init notification qui le réutilise.
     */
    private async initializeAutoArchive(): Promise<void> {
        const sharedStatePath = process.env.ROOSYNC_SHARED_PATH;
        if (!sharedStatePath) {
            logger.warn('⚠️ [AutoArchive] ROOSYNC_SHARED_PATH non défini, rotation inbox désactivée');
            return;
        }
        // #809: Start auto-archive daemon to prevent inbox unbounded growth.
        // Volume grew x100 between Jan and May 2026 (~30/month → ~140/day),
        // causing 2m+ cold scans on 4000-file inboxes. Daemon archives read
        // messages older than maxAgeDays every intervalHours.
        // #3150: the read-only criterion never fired — inbox/ is shared fleet-wide,
        // so mail addressed to another machine stays unread forever. Messages nobody
        // opened in UNREAD_MAX_AGE_DAYS are archived too (moved, never deleted).
        if (process.env.MESSAGE_AUTO_ARCHIVE_ENABLED === 'false') {
            logger.info('📴 [AutoArchive] Désactivé via MESSAGE_AUTO_ARCHIVE_ENABLED=false');
            return;
        }
        const { getMessageManager } = await import('./services/MessageManager.js');
        const maxAgeDays = parseInt(process.env.MESSAGE_AUTO_ARCHIVE_MAX_AGE_DAYS || '30', 10);
        const intervalHours = parseInt(process.env.MESSAGE_AUTO_ARCHIVE_INTERVAL_HOURS || '6', 10);
        const unreadMaxAgeDays = parseInt(process.env.MESSAGE_AUTO_ARCHIVE_UNREAD_MAX_AGE_DAYS || '90', 10);
        await this.requestSeatDaemon('auto-archive', { directory: sharedStatePath }, {
            start: () => getMessageManager().startAutoArchiveDaemon(maxAgeDays, intervalHours, unreadMaxAgeDays),
            stop: () => getMessageManager().stopAutoArchiveDaemon(),
        });
    }

    /**
     * Démarre le daemon de reconcile GDrive→PG du canal (#3292).
     *
     * Ne démarre QUE sur un process dont le dual-write est armé — sinon le
     * daemon serait un scan périodique vers un NullUnifiedStoreWriter (le
     * reconcile lui-même re-vérifie la gate à chaque passe : un process qui
     * perd son .env en cours de route passe en skipped-not-armed, pas en erreur).
     * UNIFIED_STORE_CHANNEL_RECONCILE_ENABLED=false l'éteint sans toucher au
     * dual-write (diagnostic, isolation d'incident).
     */
    private async initializeChannelReconcile(): Promise<void> {
        if (process.env.UNIFIED_STORE_CHANNEL_RECONCILE_ENABLED === 'false') {
            logger.info('📴 [ChannelReconcile] Désactivé via UNIFIED_STORE_CHANNEL_RECONCILE_ENABLED=false');
            return;
        }
        if (!isPgFlagOn('UNIFIED_STORE_DUAL_WRITE')) {
            logger.info('📴 [ChannelReconcile] Dual-write non armé — daemon non démarré');
            return;
        }
        const sharedStatePath = process.env.ROOSYNC_SHARED_PATH;
        if (!sharedStatePath) {
            logger.warn('⚠️ [ChannelReconcile] ROOSYNC_SHARED_PATH non défini, daemon non démarré');
            return;
        }
        const { getMessageManager } = await import('./services/MessageManager.js');
        const intervalHours = parseInt(process.env.UNIFIED_STORE_CHANNEL_RECONCILE_INTERVAL_HOURS || '6', 10);
        const lookbackDays = parseInt(process.env.UNIFIED_STORE_CHANNEL_RECONCILE_LOOKBACK_DAYS || '7', 10);
        await this.requestSeatDaemon('channel-reconcile', { directory: sharedStatePath, pgUrl: process.env.UNIFIED_STORE_PG_URL }, {
            start: () => getMessageManager().startChannelReconcileDaemon(intervalHours, lookbackDays),
            stop: () => getMessageManager().stopChannelReconcileDaemon(),
        });
    }

    /**
     * Démarre le daemon de reconcile GDrive→PG des dashboards (#3151 Phase C
     * residual — symétrique du canal #3292).
     *
     * Mêmes règles que le canal : ne démarre QUE sur un process dual-write
     * armé (la passe re-vérifie la gate à chaque run), et
     * UNIFIED_STORE_DASHBOARD_RECONCILE_ENABLED=false l'éteint sans toucher
     * au dual-write (diagnostic, isolation d'incident).
     */
    private async initializeDashboardReconcile(): Promise<void> {
        if (process.env.UNIFIED_STORE_DASHBOARD_RECONCILE_ENABLED === 'false') {
            logger.info('📴 [DashboardReconcile] Désactivé via UNIFIED_STORE_DASHBOARD_RECONCILE_ENABLED=false');
            return;
        }
        if (!isPgFlagOn('UNIFIED_STORE_DUAL_WRITE')) {
            logger.info('📴 [DashboardReconcile] Dual-write non armé — daemon non démarré');
            return;
        }
        const [{ getSharedStatePath }, { join }] = await Promise.all([
            import('./utils/shared-state-path.js'),
            import('path'),
        ]);
        const { startDashboardReconcileDaemon, stopDashboardReconcileDaemon } = await import(
            './services/unified-store/roosync-dashboard-reconcile.js'
        );
        const intervalHours = parseInt(
            process.env.UNIFIED_STORE_DASHBOARD_RECONCILE_INTERVAL_HOURS || '6',
            10
        );
        const dashboardsDir = join(getSharedStatePath(), 'dashboards');
        // #4131 demande 2 — mirror repair (PG → file). The VibeSync service
        // owns the append-locked file write; the daemon retains injection.
        const { repairDashboardMirrorFromPg } = await import('./services/roosync/DashboardMirrorService.js');
        await this.requestSeatDaemon('dashboard-reconcile', { directory: dashboardsDir, pgUrl: process.env.UNIFIED_STORE_PG_URL }, {
            start: () => startDashboardReconcileDaemon({
                dashboardsDir,
                intervalHours,
                writeMirror: (key, dashboard) => repairDashboardMirrorFromPg(key, dashboard),
            }),
            stop: stopDashboardReconcileDaemon,
        });
    }

    /**
     * #4736 P4 — the post-commit refresh loop for the ws-* code index.
     *
     * Arms ONLY on explicit env (default off — the loop belongs on the one
     * writer seat of a served collection, nowhere else):
     *   WS_INDEX_REFRESH_ENABLED=true
     *   WS_INDEX_REFRESH_WORKSPACE=<absolute workspace root to watch>
     *   WS_INDEX_REFRESH_HASH_PREFIX=<historical Zoo prefix, e.g. d:\dev\roo-extensions>
     *   WS_INDEX_REFRESH_POLL_SECONDS=<cadence, default 120>
     *
     * Several workspaces (#5655): WORKSPACE and HASH_PREFIX each take a
     * `;`-separated list, paired by position.
     *
     * The writer pass itself is injected here (the loop module stays free of
     * the qdrant/embedding chains) and is the SAME runWsIndexWriter the
     * index_code_ws tool action runs — guards included: a foreign writer, a
     * wrong prefix or an embedding-model switch refuses the run, the loop
     * records it, backs off and retries; it never writes past a guard. From
     * WS_REFRESH_DEGRADED_AFTER_FAILURES failed runs on, it escalates on the
     * dashboard of the lane that owns the index (roo-extensions#5443).
     */
    private async initializeWsRefreshLoop(): Promise<void> {
        try {
            if (process.env.WS_INDEX_REFRESH_ENABLED !== 'true') {
                return; // default off — not a warning, the loop is opt-in per seat
            }
            const {
                parseWsRefreshTargets,
                buildWsRefreshLoopConfig,
                parseSupplementRefreshMode,
                supplementRefreshStatePathFor,
                decideSupplementRefresh,
            } = await import('./services/code-index/ws-refresh-targets.js');
            const { targets, error: configError } = parseWsRefreshTargets(process.env);
            if (configError) {
                logger.warn(`⚠️ [WsRefresh] WS_INDEX_REFRESH_ENABLED=true mais ${configError} — boucle non démarrée`);
                return;
            }
            const pollSeconds = Math.max(
                10,
                parseInt(process.env.WS_INDEX_REFRESH_POLL_SECONDS || '120', 10) || 120,
            );
            const [
                { startWsRefreshLoopWithRetry },
                { runWsIndexWriter },
                { getQdrantClient },
                { embedCodebaseTexts, getCodebaseEmbeddingModel, getCodebaseEmbeddingEndpoint },
                { resolveWsMachineId, resolveWsWriterIdentity },
                { createWsRefreshDashboardSignal },
            ] = await Promise.all([
                import('./services/code-index/ws-refresh-loop.js'),
                import('./services/code-index/ws-index-writer.js'),
                import('./services/qdrant.js'),
                import('./services/code-index/embedding-client.js'),
                import('./services/code-index/ws-writer-identity.js'),
                import('./services/code-index/ws-refresh-signal.js'),
            ]);
            // Review ms#1782, B1: ONE writer identity for both paths. The loop
            // used to derive it from raw COMPUTERNAME (UPPERCASE on Windows)
            // while index_code_ws derives it from the STATE machineId
            // (lowercased) — the sentinel compares exactly, so every loop pass
            // was refused on real seats. The shared helper derives it from the
            // state first, exactly like the tool action does.
            const stateMachineId = this.stateManager?.getState()?.machineId ?? null;
            const machineId = resolveWsMachineId(stateMachineId);
            if (machineId === 'unknown-machine') {
                // An unidentified host must not hold the host lease while every
                // writer pass is refused — fail loudly at start instead.
                logger.warn(
                    '⚠️ [WsRefresh] machineId non résolvable (ni state, ni ROOSYNC_MACHINE_ID, ni hostname) — boucle non démarrée'
                );
                return;
            }
            const qdrant = getQdrantClient() as any;
            const config = buildWsRefreshLoopConfig(targets, {
                pollSeconds,
                writerIdentity: (workspaceRoot) => resolveWsWriterIdentity(workspaceRoot, stateMachineId),
                runWriter: ({ workspaceRoot, hashPathPrefix, writer }) => runWsIndexWriter({
                    client: qdrant,
                    workspaceRoot,
                    writer,
                    hashPathPrefix,
                    dryRun: false, // the loop IS the live writer — never dry here
                    embeddingModelId: getCodebaseEmbeddingModel(),
                    embeddingEndpoint: getCodebaseEmbeddingEndpoint(),
                    embed: embedCodebaseTexts,
                }),
                signal: createWsRefreshDashboardSignal,
                log: (message) => logger.info(message),
            });
            // #5821 — the `sup-` collection (Zoo blind spots) had no refresh path at
            // all: one manual run, then a frozen snapshot. Armed by its own env
            // (default off, like the loop): WS_INDEX_REFRESH_SUPPLEMENT=own|takeover.
            const supplementMode = parseSupplementRefreshMode(process.env);
            if (supplementMode !== 'off') {
                const [
                    { runSupplementIndex, readWriterRecord, supplementCollectionName, pickLargestCollection },
                    { readOriginUrl },
                    { getWorkspaceCollectionVariants },
                ] = await Promise.all([
                    import('./services/code-index/supplement-index.js'),
                    import('./services/code-index/git-visible.js'),
                    import('./services/code-index/collection-naming.js'),
                ]);
                for (const target of targets) {
                    const writer = resolveWsWriterIdentity(target.workspaceRoot, stateMachineId);
                    const remote = await readOriginUrl(target.workspaceRoot);
                    const collection = supplementCollectionName(remote);
                    if (!collection) {
                        logger.warn(
                            `⚠️ [WsRefresh] supplément de ${target.workspaceRoot} non rafraîchi: ` +
                            `pas de remote git exploitable (${JSON.stringify(remote)})`
                        );
                        continue;
                    }
                    let record: { writer: string } | null;
                    try {
                        record = await readWriterRecord(qdrant, collection);
                    } catch (error) {
                        // #5821 review (P2): an unreadable sentinel is NOT "no writer" —
                        // arming here would run against a collection another lane owns.
                        logger.warn(
                            `⚠️ [SupRefresh] ${target.workspaceRoot} (${collection}) non rafraîchi: ` +
                            `sentinelle illisible (${error instanceof Error ? error.message : String(error)})`
                        );
                        continue;
                    }
                    const decision = decideSupplementRefresh({
                        mode: supplementMode,
                        seatWriter: writer,
                        sentinelWriter: record?.writer ?? null,
                    });
                    if (!decision.arm) {
                        logger.warn(`⚠️ [SupRefresh] ${target.workspaceRoot} (${collection}) non rafraîchi: ${decision.reason}`);
                        continue;
                    }
                    config.moreWorkspaces = [
                        ...(config.moreWorkspaces ?? []),
                        {
                            workspaceRoot: target.workspaceRoot,
                            writer,
                            // Unused by a supplement check — the `sup-` key is the remote.
                            hashPathPrefix: '',
                            pollSeconds,
                            kind: 'supplement' as const,
                            statePath: supplementRefreshStatePathFor(target.workspaceRoot, targets.length),
                            runWriter: async () => {
                                const templateCollection = await pickLargestCollection(
                                    qdrant,
                                    getWorkspaceCollectionVariants(target.workspaceRoot)
                                );
                                return runSupplementIndex({
                                    client: qdrant,
                                    workspaceRoot: target.workspaceRoot,
                                    writer,
                                    dryRun: false,
                                    takeover: decision.takeover,
                                    templateCollection,
                                    embeddingModelId: getCodebaseEmbeddingModel(),
                                    embeddingEndpoint: getCodebaseEmbeddingEndpoint(),
                                    embed: embedCodebaseTexts,
                                });
                            },
                            signal: createWsRefreshDashboardSignal(writer, 'supplement'),
                            log: (message: string) =>
                                logger.info(
                                    targets.length > 1 && !message.endsWith(`[${target.workspaceRoot}]`)
                                        ? `${message} [${target.workspaceRoot}]`
                                        : message
                                ),
                        },
                    ];
                    logger.info(
                        `🧩 [SupRefresh] supplément ${collection} de ${target.workspaceRoot} armé ` +
                        `(mode ${supplementMode}${decision.takeover ? ', takeover' : ''}, writer ${writer})`
                    );
                }
            }
            startWsRefreshLoopWithRetry(config);
            const checks = [config, ...(config.moreWorkspaces ?? [])];
            logger.info(
                `🔄 [WsRefresh] boucle armée sur ${checks.map((c) => `${c.workspaceRoot} (${c.kind ?? 'ws'}, writer ${c.writer})`).join(', ')} ` +
                `(poll ${pollSeconds}s)`
            );
        } catch (error) {
            // Non-fatal by design: the loop is an accelerator, never a boot dependency.
            logger.error(
                `❌ [WsRefresh] démarrage impossible: ${error instanceof Error ? error.message : String(error)}`
            );
        }
    }

    /**
     * Initialise le système de notifications push (lazy)
     */
    /**
     * #4131 + review ms#1540 — lit les marqueurs de complétude du backfill
     * (channel + dashboards) dans PG.
     *
     * Le marqueur décide si la LECTURE par défaut se fait sur PG ou sur
     * GDrive : un défaut conditionné à la DONNÉE (le store est-il complet ?),
     * pas à un drapeau humain. Un seul tour de lecture, borné par le TTL du
     * cache (pg-backfill-marker.ts) — jamais une requête par appel.
     *
     * Non bloquant pour le démarrage : un store injoignable laisse la voie
     * GDrive en charge, qui est de toute façon la réponse sûre.
     */
    private async initializeBackfillMarkers(): Promise<void> {
        try {
            const { refreshBackfillMarkers } = await import(
                '@vibesync/core/services/unified-store/pg-backfill-marker'
            );
            await refreshBackfillMarkers();
        } catch (error) {
            console.error('[backfill-marker] marker refresh failed — PG reads stay on GDrive:', error);
        }
    }

    private async initializeNotificationSystem(): Promise<void> {        try {
            const notificationsEnabled = process.env.NOTIFICATIONS_ENABLED !== 'false';
            if (!notificationsEnabled) {
                logger.info('📴 [Notifications] Système désactivé via NOTIFICATIONS_ENABLED=false');
                return;
            }
            const sharedStatePath = process.env.ROOSYNC_SHARED_PATH;
            if (!sharedStatePath) {
                logger.warn('⚠️ [Notifications] ROOSYNC_SHARED_PATH non défini, notifications push désactivées');
                return;
            }

            // Dynamic imports — these pull in heavy chains
            const { NotificationService } = await import('./notifications/NotificationService.js');
            const { ToolUsageInterceptor } = await import('./notifications/ToolUsageInterceptor.js');
            const { getMessageManager } = await import('./services/MessageManager.js');

            const notificationService = new NotificationService();
            const messageManager = getMessageManager();

            const minPriority = process.env.NOTIFICATIONS_MIN_PRIORITY || 'MEDIUM';
            notificationService.loadFilterRules([
                {
                    id: 'min-priority-filter',
                    eventType: 'new_message',
                    condition: {
                        priority: minPriority === 'URGENT' ? ['URGENT']
                                : minPriority === 'HIGH' ? ['URGENT', 'HIGH']
                                : minPriority === 'MEDIUM' ? ['URGENT', 'HIGH', 'MEDIUM']
                                : ['URGENT', 'HIGH', 'MEDIUM', 'LOW']
                    },
                    action: 'allow',
                    notifyUser: true
                }
            ]);

            // #2993(c): use this.stateManager directly — do NOT re-enter ensureInitialized().
            // initializeNotificationSystem() is only ever called from initializeAsync() (L278),
            // where this.stateManager is already constructed (L265). Calling ensureInitialized()
            // here re-enters the init gate from *within* init. That is harmless today (stateManager
            // truthy → the _initPromise await is skipped; _initError null → no throw), but it is a
            // latent circular wait: once an _initError retry path exists (#914), the re-entrant call
            // awaits _initPromise, which only resolves when this very initializeAsync() finishes —
            // and it is blocked right here. The notification step needs only state, already built.
            const sm = this.stateManager;
            if (!sm) {
                // Only the vibesync entry point runs without a StateManager (#5327).
                if (this.domain !== 'vibesync') {
                    throw new Error('initializeNotificationSystem called before StateManager construction (caller invariant violated)');
                }
            }
            const conversationCache = sm?.getState().conversationCache ?? this.fallbackCache;
            const machineId = process.env.ROOSYNC_MACHINE_ID || 'local_machine';
            this.toolInterceptor = new ToolUsageInterceptor(
                notificationService,
                messageManager,
                conversationCache,
                {
                    enabled: true,
                    checkInbox: process.env.NOTIFICATIONS_CHECK_INBOX !== 'false',
                    // #3226(a): global dashboard [NOTIF] footer. Master kill switch
                    // NOTIFICATIONS_FOOTER_ENABLED=false disables every footer,
                    // GLOBAL_NOTIF_ENABLED=false disables the global one alone.
                    checkGlobal:
                        process.env.GLOBAL_NOTIF_ENABLED !== 'false' &&
                        process.env.NOTIFICATIONS_FOOTER_ENABLED !== 'false',
                    // #5139: machine dashboard [NOTIF] footer — same two switches,
                    // its own one (MACHINE_NOTIF_ENABLED=false disables it alone).
                    checkMachine:
                        process.env.MACHINE_NOTIF_ENABLED !== 'false' &&
                        process.env.NOTIFICATIONS_FOOTER_ENABLED !== 'false',
                    refreshCache: this.domain !== 'vibesync',
                    machineId
                }
            );
            logger.info('✅ [Notifications] Système initialisé avec succès');
        } catch (error) {
            logger.error('❌ [Notifications] Erreur lors de l\'initialisation:', { error });
            logger.warn('⚠️ [Notifications] Le serveur continuera sans notifications push');
        }
    }

    /**
     * Register all tool handlers — called from run() BEFORE connect().
     * #1894: Uses dynamic import of registry.ts to avoid loading zod/zod-to-json-schema
     * during static module evaluation. The tool definitions themselves are still static
     * JSON objects — the dynamic import only defers their module evaluation to just
     * before the server starts listening.
     */
    private async registerHandlersAsync(): Promise<void> {
        const { registerListToolsHandler, registerCallToolHandler } = await import('./tools/registry.js');

        // Register ListTools handler (static definitions — zero handler imports)
        registerListToolsHandler(this.server, this.domain);

        // Register CallTool handler with lazy state access
        // We pass a proxy that lazily initializes state
        const getState = async () => {
            const sm = await this.ensureInitialized();
            return sm?.getState();
        };

        // Create a lazy state proxy for registerCallToolHandler
        // The handler needs state synchronously for the cache, but actual tool calls are async
        const lazyState = new Proxy({} as any, {
            get: (_target, prop) => {
                if (prop === 'conversationCache') {
                    // Return the actual cache if stateManager is ready, empty map otherwise
                    return this.stateManager?.getState().conversationCache ?? new Map();
                }
                // For other properties, delegate to stateManager if available
                return (this.stateManager?.getState() as any)?.[prop as string];
            }
        });

        registerCallToolHandler(
            this.server,
            lazyState,
            // Lazy handleTouchMcpSettings
            async (...args: any[]) => {
                const helpers = await getServerHelpers();
                return (helpers.handleTouchMcpSettings as any)(...args);
            },
            this.ensureSkeletonCacheIsFresh.bind(this),
            // Lazy saveSkeletonToDisk
            async (...args: any[]) => {
                const bg = await getBackgroundServices();
                return (bg.saveSkeletonToDisk as any)(...args);
            },
            this.domain
        );

        // Wrapper pour tronquer les résultats, mesurer la durée d'exécution,
        // et activer l'intercepteur de notifications
        const originalCallTool = this.server['_requestHandlers'].get('tools/call');
        if (originalCallTool) {
            this.server['_requestHandlers'].set('tools/call', async (request: any) => {
                // #1245: Measure wall-clock duration of every tool call (visible in output)
                const startMs = Date.now();
                const toolName: string | undefined = request?.params?.name;

                // Ensure state is initialized before first tool call
                await this.ensureInitialized();

                const helpers = await getServerHelpers();

                let result;
                let hadError = false;
                // #2267 (mécanisme du per-call guard) / #3654 (symptôme 14/09
                // po-2025 : timeout client alors que le write avait déjà atterri).
                // L'anti-hang garde la structure d'origine ; le message
                // d'erreur client référence les deux issues pour que le caller
                // puisse distinguer « le write a probablement atterri malgré le
                // timeout, dédupliquez avec messageId » (#3654) de « l'anti-hang
                // a tué un write qui n'aurait pas dû prendre aussi longtemps »
                // (#2267).
                let timeoutHandle: NodeJS.Timeout | undefined;
                try {
                    const timeoutMs = getMcpToolTimeoutMs(toolName ?? '');
                    const timeoutPromise = new Promise<never>((_, reject) => {
                        timeoutHandle = setTimeout(() => {
                            reject(new Error(
                                `[#2267/#3654] Tool "${toolName}" timed out after ${timeoutMs}ms. ` +
                                `Likely cause: GDrive I/O stall or dead TBXark proxy session. ` +
                                `Override timeout via MCP_TOOL_TIMEOUT_MS env var. ` +
                                `IMPORTANT (#3654): le timeout client n'est PAS un signal d'échec fiable — ` +
                                `pour \`roosync_messages action=send\` et \`roosync_dashboard action=append\`, ` +
                                `le write peut quand même atterrir après ce timeout. Utilisez un \`messageId\` / \`messageId\` ` +
                                `explicite côté caller : un retry avec le même id sera absorbé par l'idempotence.`
                            ));
                        }, timeoutMs);
                        if (typeof timeoutHandle?.unref === 'function') timeoutHandle.unref();
                    });
                    const toolCallPromise = this.toolInterceptor
                        ? this.toolInterceptor.interceptToolCall(
                            request.params.name,
                            request.params.arguments,
                            async () => await originalCallTool(request)
                          )
                        : originalCallTool(request);
                    result = await Promise.race([toolCallPromise, timeoutPromise]);
                } catch (toolError) {
                    hadError = true;
                    const msg = toolError instanceof Error ? toolError.message : String(toolError);
                    if (msg.includes('[#2267/#3654]')) {
                        // Timeout: surface as structured error result, not an unhandled throw
                        result = { content: [{ type: 'text', text: msg }], isError: true };
                    } else {
                        throw toolError;
                    }
                } finally {
                    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
                }

                const durationMs = Date.now() - startMs;
                if (toolName) {
                    recordToolCall(toolName, durationMs, hadError);
                }
                // Inject duration AFTER truncation so the footer is never cut off.
                return helpers.injectDuration(helpers.truncateResult(result), durationMs, toolName);
            });
        }
    }

    /**
     * #1244: Fast freshness check (formerly synchronous failsafe).
     *
     * The actual heavy work — scanning task directories for modified files,
     * rebuilding skeletons, regenerating the index — is done by Worker A
     * (`startSkeletonRefreshWorker` in `services/background-services.ts`) on a
     * 2-minute interval. Worker A is started at MCP startup via
     * `initializeBackgroundServices()` and uses `state.lastSkeletonRefreshAt`
     * as a checkpoint for incremental mtime-based scans (only files newer than
     * the last tick are read).
     *
     * This method is now a fast no-op safety net:
     *   - Throttled to once per minute.
     *   - If state is not initialized yet, return immediately. The CallTool
     *     wrapper already awaits `ensureInitialized()` before any tool runs.
     *   - If the cache is empty (rare edge case: first run, index missing,
     *     background load not finished), schedule a background populate via
     *     `setImmediate`. NEVER await it.
     *   - Otherwise, return immediately (< 5ms total).
     *
     * Foreground tools must NOT depend on this method to provide freshness.
     * Freshness is guaranteed by Worker A's 2-minute periodic refresh.
     */
    private async ensureSkeletonCacheIsFresh(args?: { workspace?: string }): Promise<boolean> {
        try {
            // #883: Throttle to avoid burning cycles on repeated checks
            const checkTime = Date.now();
            if (this.lastCacheCheckAt > 0 && (checkTime - this.lastCacheCheckAt) < RooStateManagerServer.CACHE_CHECK_THROTTLE_MS) {
                return false;
            }
            this.lastCacheCheckAt = checkTime;

            // Do NOT await ensureInitialized() here — that's the caller's job
            // (the CallTool wrapper already does it). We work with whatever
            // state is currently ready, no blocking I/O on the foreground path.
            const sm = this.stateManager;
            if (!sm) return false;

            const state = sm.getState();

            // Happy path: Worker A is keeping the cache fresh. Nothing to do.
            if (state.conversationCache.size > 0) {
                return false;
            }

            // Edge case: cache empty — first run, missing index, or background
            // load still in progress. Schedule a background populate so the next
            // tool call has data. NEVER await it.
            logger.info('[FAILSAFE] Cache empty — scheduling background populate (non-blocking)');
            setImmediate(() => {
                (async () => {
                    try {
                        const { handleBuildSkeletonCache } = await import('./tools/index.js');
                        await handleBuildSkeletonCache({
                            force_rebuild: false,
                            workspace_filter: args?.workspace
                        }, state.conversationCache as any);
                        logger.info('[FAILSAFE] Background populate complete');
                    } catch (error) {
                        logger.warn('[FAILSAFE] Background populate failed (non-blocking):', { error });
                    }
                })();
            });

            return false;
        } catch (error) {
            logger.error('[FAILSAFE] Error in fast freshness check:', { error });
            return false;
        }
    }

    /**
     * Démarre le serveur — register handlers then connect transport ASAP
     */
    async run(): Promise<void> {
        const t0 = Date.now();
        // #1894: Register handlers dynamically (loads registry.ts + tool-definitions + zod chain).
        // This takes ~100-500ms but happens BEFORE connect() so tools/list responds immediately.
        await this.registerHandlersAsync();
        logger.info(`[#1894] Handler registration: ${Date.now() - t0}ms`);

        // #4149 F2 : deux modes de service, choisis par l'env.
        //  - `ROOSYNC_HTTP_PORT` défini → daemon HTTP (loopback + clé bearer) :
        //    plusieurs clients (workspaces) partagent UN process, chacun portant
        //    son identité dans l'en-tête `x-roosync-as` (résolue par requête).
        //  - sinon → stdio, comportement historique inchangé.
        const httpPortRaw = process.env.ROOSYNC_HTTP_PORT;
        if (httpPortRaw !== undefined && httpPortRaw.trim() !== '') {
            const httpPort = Number(httpPortRaw);
            if (!Number.isInteger(httpPort) || httpPort < 0 || httpPort > 65535) {
                throw new Error(`ROOSYNC_HTTP_PORT invalide : « ${httpPortRaw} » (entier 0-65535 attendu).`);
            }
            // startHttpTransport refuse de démarrer sans clé bearer ou sur un
            // bind non-loopback (fail-closed) : pas de daemon en clair.
            const { startHttpTransport } = await import('./transport/http-transport.js');
            this.httpTransport = await startHttpTransport({
                server: this.server,
                port: httpPort,
                bindHost: process.env.ROOSYNC_HTTP_HOST ?? '127.0.0.1',
                apiKey: process.env.ROOSYNC_HTTP_API_KEY ?? '',
            });
            logger.info(`Roo State Manager Server started (HTTP) - ${this.httpTransport.url} - v${packageJson.version} (${Date.now() - t0}ms total)`);
        } else {
            const transport = new StdioServerTransport();
            await this.server.connect(transport);
            logger.info(`Roo State Manager Server started - v${packageJson.version} (${Date.now() - t0}ms total)`);
        }

        // 511396f0: Start heavy initialization AFTER MCP handshake completes.
        // server.oninitialized fires after client confirms connection.
        this.startBackgroundInit();
    }

    /**
     * Arrête le serveur
     */
    async stop(): Promise<void> {
        // #4149 F2 : ferme le daemon HTTP (le cas stdio passe par le transport).
        if (this.httpTransport) {
            await this.httpTransport.close();
            this.httpTransport = null;
        }
        if (this.stateManager) {
            const state = this.stateManager.getState();
            if (state.qdrantIndexInterval) {
                clearInterval(state.qdrantIndexInterval);
                state.qdrantIndexInterval = null;
            }
        }
        if (this.server && (this.server as any).transport) {
            (this.server as any).transport.close();
        }
    }
}

// Gestion des erreurs globales
// #1918: Classify errors — I/O errors on shared path degrade instead of crash.
const uncaughtIoErrors = new Set(['EIO', 'ENODEV', 'ENOTCONN', 'ENOENT']);

process.on('uncaughtException', (error) => {
    const isIoError = error && (error as NodeJS.ErrnoException).code &&
        uncaughtIoErrors.has((error as NodeJS.ErrnoException).code!);
    const involvesSharedPath = error?.message?.includes('ROOSYNC_SHARED_PATH') ||
        error?.message?.includes('.shared-state');

    if (isIoError || involvesSharedPath) {
        // Shared-path I/O error (GDrive offline) — degrade, don't crash
        logger.error('#1918 Shared-path I/O error (degrading, NOT crashing):', {
            errorMessage: error?.message || String(error),
            errorCode: (error as NodeJS.ErrnoException).code,
            errorName: error?.constructor?.name,
        });
        capabilities.markDegraded('sharedPath', `GDrive offline: ${error?.message || 'I/O error'}`);
        return;
    }

    // Fatal error — crash as before
    logger.error('Uncaught exception (FATAL):', {
        errorMessage: error?.message || String(error),
        errorStack: error?.stack,
        errorName: error?.constructor?.name,
    });
    process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
    const reasonInfo = reason instanceof Error
        ? { message: reason.message, stack: reason.stack, name: reason.constructor.name }
        : { reason: String(reason) };

    const isIoError = reason instanceof Error &&
        (reason as NodeJS.ErrnoException).code &&
        uncaughtIoErrors.has((reason as NodeJS.ErrnoException).code!);
    const involvesSharedPath = reason instanceof Error &&
        (reason.message?.includes('ROOSYNC_SHARED_PATH') ||
         reason.message?.includes('.shared-state'));

    if (isIoError || involvesSharedPath) {
        logger.error('#1918 Shared-path I/O rejection (degrading, NOT crashing):', { ...reasonInfo });
        capabilities.markDegraded('sharedPath', `GDrive offline: ${reason instanceof Error ? reason.message : String(reason)}`);
        return;
    }

    logger.error('Unhandled rejection (FATAL) at:', { promise: String(promise), ...reasonInfo });
    process.exit(1);
});

// T3.6: Graceful shutdown avec timeout
const SHUTDOWN_TIMEOUT_MS = parseInt(process.env.SHUTDOWN_TIMEOUT_MS || '10000', 10);
let isShuttingDown = false;
let serverInstance: RooStateManagerServer | null = null;
// #4352: machineId the process ran under, captured at StateManager construction
// so gracefulShutdown can release OUR leader locks without reaching into the
// (private) stateManager. Null until construction — a shutdown before that
// holds no locks.
let _shutdownMachineId: string | null = null;

async function gracefulShutdown(signal: string): Promise<void> {
    if (isShuttingDown) {
        logger.warn(`Shutdown already in progress, ignoring ${signal}`);
        return;
    }
    isShuttingDown = true;
    const shutdownStart = Date.now();
    logger.info(`Received ${signal}, starting graceful shutdown (timeout: ${SHUTDOWN_TIMEOUT_MS}ms)...`);

    const forceExitTimeout = setTimeout(() => {
        logger.error(`Graceful shutdown timed out after ${SHUTDOWN_TIMEOUT_MS}ms, forcing exit`);
        process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);

    try {
        if (serverInstance) {
            logger.info('Stopping MCP server...');
            await serverInstance.stop();
            logger.info('MCP server stopped');
        }

        // #4352: release OUR leader locks (Qdrant indexer + Worker A) so the
        // next starter does not wait out a stale window after a clean stop —
        // stdin-close under a vanishing MCP client is the common Windows path.
        // Both releases are no-ops unless the lock carries this process's pid
        // and never throw; a failure costs at most one stale window. Dynamic
        // import per #1140 (background-services pulls Qdrant/embeddings; on the
        // normal path it is already loaded and the import resolves instantly).
        // #4352 W2 (ms#1683 review): SKIP the imports entirely in processes
        // that never entered an election (wasAnyLockAttempted) — previously
        // they ran in EVERY process and consumed #3151's shutdown drain budget
        // for nothing. A process that did participate already has the modules
        // in memory, so its import resolves from the ESM cache at ~no cost.
        if (_shutdownMachineId && wasAnyLockAttempted()) {
            try {
                const [{ releaseLeaderLockIfOurs }, { releaseWorkerALockIfOurs }] = await Promise.all([
                    import('./services/background-services.js'),
                    import('./services/worker-a-lock.js'),
                ]);
                await releaseLeaderLockIfOurs(_shutdownMachineId);
                await releaseWorkerALockIfOurs(_shutdownMachineId);
            } catch (error) {
                logger.warn('[shutdown] leader-lock release skipped:', { error });
            }
        }

        // #4736 P4 (review ms#1782, same-push item): stop the ws refresh loop
        // so no tick fires mid-shutdown and the HOST lease is released for the
        // next starter. Gated on the arming env for the same budget discipline
        // as the lock releases above — a process that never armed the loop
        // pays nothing (the module itself imports node builtins only).
        if (process.env.WS_INDEX_REFRESH_ENABLED === 'true') {
            try {
                const { stopWsRefreshLoop } = await import(
                    './services/code-index/ws-refresh-loop.js'
                );
                stopWsRefreshLoop();
                logger.info('[shutdown] ws refresh loop and retries asked to stop');
            } catch {
                // Never fatal to shutdown; another host can take over after this PID exits.
            }
        }

        // #3151: hold the door for in-flight PG mirror writes. Before this,
        // process.exit() dropped them (repro 2026-09-01: send + stdin-end →
        // GDrive PRESENT / PG ABSENT — the graceful path lost the write too,
        // because nothing ever drained the writer). The drain budget is what
        // remains of SHUTDOWN_TIMEOUT_MS; the force-exit timer above stays the
        // hard backstop either way. Dynamic import per #1140: the chain pulls
        // `pg` via writer-factory → PgUnifiedStoreWriter, which has no business
        // in the startup budget.
        const { drainPendingDualWrites } = await import(
            './services/unified-store/roosync-channel-dual-write.js'
        );
        const drainBudget = Math.max(1000, SHUTDOWN_TIMEOUT_MS - (Date.now() - shutdownStart) - 1000);
        const drained = await drainPendingDualWrites(drainBudget);
        if (!drained) {
            logger.warn('[shutdown] dual-write drain incomplete — some PG mirror writes may be lost');
        }

        clearTimeout(forceExitTimeout);
        logger.info(`Graceful shutdown completed successfully after ${signal}`);
        process.exit(0);
    } catch (error) {
        clearTimeout(forceExitTimeout);
        logger.error('Error during graceful shutdown:', { error });
        process.exit(1);
    }
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGHUP', () => gracefulShutdown('SIGHUP'));

// Orphan-leak fix (incident 2026-05-26, 73 orphans on ai-01 hammering embeddings):
// Windows has no parent-death signal, and the signal handlers above never fire
// when the MCP client (Claude Code / Roo) just disappears. The only reliable
// notification is stdin EOF / close from our wrapper (which itself watches for
// parent death). Without these listeners, qdrantIndexInterval + _gdriveHealthInterval
// + Qdrant client pin the event loop forever → the server becomes an orphan
// that keeps emitting embedding requests against embeddings.myia.io.
process.stdin.on('end', () => {
    void gracefulShutdown('stdin-end');
});
process.stdin.on('close', () => {
    void gracefulShutdown('stdin-close');
});

// #1918: Periodic GDrive health check — when sharedPath is degraded,
// probe every 30s and recover when GDrive comes back online.
let _gdriveHealthInterval: ReturnType<typeof setInterval> | null = null;
function startGDriveHealthCheck(): void {
    if (_gdriveHealthInterval) return;
    _gdriveHealthInterval = setInterval(() => {
        if (capabilities.isAvailable('sharedPath')) {
            // Not degraded — stop checking
            clearInterval(_gdriveHealthInterval!);
            _gdriveHealthInterval = null;
            return;
        }
        // Probe: try to access shared path
        const sharedPath = process.env.ROOSYNC_SHARED_PATH;
        if (sharedPath) {
            try {
                const { existsSync: probe } = require('fs');
                if (probe(sharedPath)) {
                    logger.info('#1918 GDrive recovered — sharedPath accessible again');
                    capabilities.recover('sharedPath');
                    clearInterval(_gdriveHealthInterval!);
                    _gdriveHealthInterval = null;
                }
            } catch {
                // Still offline — next tick will retry
            }
        }
    }, 30_000);
}
// Start health check when sharedPath is first marked degraded
const origMarkDegraded = capabilities.markDegraded.bind(capabilities);
capabilities.markDegraded = (cap: any, reason: string) => {
    origMarkDegraded(cap, reason);
    if (cap === 'sharedPath') startGDriveHealthCheck();
};

// Démarrage du serveur — connect transport ASAP, heavy init in background
// #1894: Track startup phases for diagnostics using process.uptime()
(async () => {
    try {
        const staticEvalMs = Math.round(process.uptime() * 1000);
        logger.info(`[#1894] Static module eval + env validation: ${staticEvalMs}ms`);
        const domain = (globalThis as typeof globalThis & { __rsmToolDomain?: 'vibesync' | 'conversations' }).__rsmToolDomain ?? 'all';
        serverInstance = new RooStateManagerServer(domain);
        serverInstance.run().catch((error) => {
            logger.error('Fatal error during server execution:', { error });
            process.exit(1);
        });
    } catch (error) {
        logger.error('Fatal error during server initialization:', { error });
        process.exit(1);
    }
})();

export { RooStateManagerServer };
