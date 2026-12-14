import { defineConfig } from 'vitest/config'
import path from 'path'
import { fileURLToPath } from 'url'
import { pinnedTestEnvEmpty } from './tests/setup/test-env-pins.js'
import { serverPgEntry } from './tests/setup/vitest-pg-alias.js'
import { adoptEntryDriveCase } from './tests/setup/entry-drive-case.js'

// roo-extensions#5318 — the entry's drive-letter case first: a junction on the entry path x a differently-cased cwd splits the vitest runner
adoptEntryDriveCase()

// Obtenir le chemin du fichier courant (ESM)
const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    allowImportingTsExtensions: true,
    // Restore explicit include patterns — without them, vitest defaults to
    // `**/*.{test,spec}.?(c|m)[jt]s?(x)` and picks up `src/tests/BaselineService.test.ts`
    // which has broken mocks (global.mockFs undefined). The test file is never meant
    // to run in CI — it lives outside `src/**/__tests__/`.
    include: [
      'tests/unit/**/*.test.ts',
      'tests/unit/**/*.test.js',
      'tests/integration/**/*.test.ts',
      'tests/integration/**/*.test.js',
      'tests/performance/**/*.test.ts',
      'tests/performance/**/*.test.js',
      // #2639 lot 2 : e2e réparés (vrai service + mocks fs/PowerShell locaux,
      // ré-armés par test) — exécutables en local ; la CI les exclut toujours
      // (vitest.config.ci.ts, 'tests/e2e/**'). Les AUTRES fichiers tests/e2e/
      // restent hors include jusqu'à leur rang #2639 respectif.
      'tests/e2e/roosync-error-handling.test.ts',
      'tests/e2e/roosync-workflow.test.ts',
      'src/**/__tests__/**/*.test.ts',
      'src/**/__tests__/**/*.test.js'
    ],
    exclude: [
      'node_modules',
      'build',
      'dist',
      '**/node_modules/**',
      '**/build/**',
      '**/dist/**',
      // Archived code — tests reference removed/renamed services
      '**/_archives/**',
      // Backups vitest-migration - anciennes sauvegardes à ne pas exécuter
      // Chemin: vitest-migration/backups/tests-DATE/heures/tests/
      // IMPORTANT: Exclure avant que include ne les matche
      '**/backups/**',
      '**/vitest-migration/backups/**',
      'vitest-migration/backups/**',
      // Eval harness — runs only via vitest.config.eval-harness.ts (live services required)
      'tests/eval-harness/**',
      // Fichiers causant des boucles infinies ou timeouts (scan massif de 3870+ tâches)
      'tests/unit/parent-child-validation.test.ts',
      'tests/unit/skeleton-cache-reconstruction.test.ts',
      'tests/unit/workspace-filtering-diagnosis.test.ts',
      'tests/integration/hierarchy-real-data.test.ts',
      'tests/integration/integration.test.ts',
      // Issue #307: FileLockManager échoue en mode threads à cause de proper-lockfile
      // Cause: proper-lockfile cache mtime dans Symbol partagé entre threads
      // Exclure tous les tests FileLockManager et PresenceManager sur Windows
      // (#2639 repli, 05/10 : FileLockManager.test.ts et .diagnostic.test.ts retirés —
      // fichiers supprimés par #1843, exclusions fantômes, list avant/après identique)
      'tests/unit/services/roosync/FileLockManager.simple.test.ts',
      'tests/unit/services/roosync/PresenceManager.integration.test.ts'
    ],
    // Setup files (équivalent à setupFilesAfterEnv)
    setupFiles: ['./tests/setup-env.ts', './tests/setup/jest.setup.js', './tests/setup/filelock.setup.js'],
    // Global setup (création du stockage temporaire)
    globalSetup: './tests/config/globalSetup.ts',
    // Timeout pour environnement de développement (30 secondes comme Jest)
    testTimeout: 15000,
    hookTimeout: 30000,

    // #4131 item 3 (A) — default-deny : le `.env` d'un siège ne doit atteindre
    // AUCUN fichier de test. Deux vecteurs le chargent (src/index.ts:49 à
    // l'import de l'entrée, tests/setup-env.ts pour les clés manquantes) ;
    // dotenv n'écrase jamais une clé existante, donc l'épingler ici AVANT tout
    // import ferme les deux. La liste vit dans UN seul endroit
    // (tests/setup/test-env-pins.js) — copiée ici, dans le config unit, dans
    // jest.setup.js et dans le tripwire jusqu'à la revue ms#1558, elle pouvait
    // dériver de `pg-read-gates.ts` sans que rien ne rougisse ; le test de
    // couverture du tripwire le vérifie désormais. Mesuré 28/10 (ms#1553) :
    // dashboard-key-listing et dashboard-merge rouges sur un siège portant
    // PG_PRIMARY=1, verts en CI. Un fichier qui VEUT tester un chemin gaté pose
    // SA valeur (pin file-scope, ms#1551) — ce bloc ne refuse que l'HÉRITAGE
    // des valeurs de siège.
    env: pinnedTestEnvEmpty(),

    // Pool configuration - forks is faster for isolated tests with heavy setup
    pool: 'forks',
    poolOptions: {
      forks: {
        maxForks: 4
      }
    },

    // Mocks
    clearMocks: true,
    restoreMocks: true,
    mockReset: true,

    // Coverage configuration
    coverage: {
      reportOnFailure: true,
      provider: 'v8',
      reporter: ['text', 'json', 'html', 'lcov'],
      reportsDirectory: './coverage',
      exclude: [
        'node_modules/',
        'build/',
        'dist/',
        'tests/',
        '**/*.d.ts',
        '**/*.config.*',
        '**/mockData/',
        'coverage/**',
        '**/__tests__/**',
        '**/vitest-migration/**'
      ],
      // Seuils de couverture (optionnel) - syntaxe Vitest v3
      thresholds: {
        lines: 50,
        functions: 50,
        branches: 50,
        statements: 50
      }
    },

    // Isolate pour éviter les fuites entre tests
    isolate: true,

    // Reporters
    reporters: ['default']
  },

  // Configuration CI (exclut les tests platform-dependants)
  ci: {
    // Sélection automatique si CI=true dans l'environnement
    ...(process.env.CI === 'true' ? {
      // Exclure les tests qui dépendent de l'environnement Windows
      exclude: [
        'tests/unit/services/roosync/PresenceManager.test.ts',
        'tests/integration/file-lock-manager-integration.test.ts'
      ]
    } : {}),

    // Timeout pour CI (plus long pour les tests lents)
    testTimeout: 90000, // 90 seconds
    hookTimeout: 120000, // 120 seconds

    // Setup files (nécessaire pour CI)
    setupFiles: ['./tests/setup-env.ts', './tests/setup/jest.setup.js', './tests/setup/filelock.setup.js'],

    // Global setup (nécessaire pour CI)
    globalSetup: './tests/config/globalSetup.ts',

    // Pool configuration
    pool: 'forks',
    poolOptions: {
      forks: {
        maxForks: 4
      }
    },

    // Mocks
    clearMocks: true,
    restoreMocks: true,
    mockReset: true,

    // Coverage configuration
    coverage: {
      reportOnFailure: true,
      provider: 'v8',
      reporter: ['text', 'json', 'html', 'lcov'],
      reportsDirectory: './coverage',
      exclude: [
        'node_modules/',
        'build/',
        'dist/',
        'tests/',
        '**/*.d.ts',
        '**/*.config.*',
        '**/mockData/',
        'coverage/**',
        '**/__tests__/**',
        '**/vitest-migration/**'
      ],
      // Seuils de couverture (optionnel) - syntaxe Vitest v3
      thresholds: {
        lines: 50,
        functions: 50,
        branches: 50,
        statements: 50
      }
    },

    // Isolate pour éviter les fuites entre tests
    isolate: true,

    // Reporters
    reporters: ['default'],

    // Optimize dependency pre-bundling for faster collection
    deps: {
      optimizer: {
        ssr: {
          enabled: true
        }
      }
    }
  },

  // Résolution des modules (équivalent à moduleNameMapper)
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      // #4886 grain 3 — résoudre `pg` comme un vintage (tests/setup/vitest-pg-alias.js)
      pg: serverPgEntry,
    },
    // Permettre l'import de .js qui résolvent vers .ts (compatibilité ESM)
    extensions: ['.ts', '.tsx', '.js', '.jsx', '.json']
  }
});