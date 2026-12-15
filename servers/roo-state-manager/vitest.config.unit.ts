/**
 * Unit tests configuration.
 *
 * Runs only unit tests (tests/unit/ and src __tests__ dirs).
 * Fast execution, coverage enabled by default.
 *
 * Usage: npx vitest run --config vitest.config.unit.ts
 *        npm run test:unit:config
 */
import { defineConfig } from 'vitest/config'
import path from 'path'
import { fileURLToPath } from 'url'
import { pinnedTestEnvEmpty } from './tests/setup/test-env-pins.js'
import { serverPgEntry } from './tests/setup/vitest-pg-alias.js'
import { adoptEntryDriveCase } from './tests/setup/entry-drive-case.js'

// roo-extensions#5318 — the entry's drive-letter case first: a junction on the entry path x a differently-cased cwd splits the vitest runner
adoptEntryDriveCase()

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    allowImportingTsExtensions: true,
    include: [
      'tests/unit/**/*.test.ts',
      'tests/unit/**/*.test.js',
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
      '**/backups/**',
      '**/_archives/**',
      '**/vitest-migration/backups/**',
      'vitest-migration/backups/**',
      // #2639 (13e passe, réactivations) : parent-child-validation,
      // skeleton-cache-reconstruction et workspace-filtering-diagnosis ne sont plus
      // exclus — verdict mesuré sous vitest.config.ci.ts (voir census 13e passe).
      'tests/unit/services/roosync/FileLockManager.simple.test.ts',
      'tests/unit/services/roosync/PresenceManager.integration.test.ts'
    ],
    setupFiles: ['./tests/setup-env.ts', './tests/setup/jest.setup.js', './tests/setup/filelock.setup.js'],
    globalSetup: './tests/config/globalSetup.ts',
    testTimeout: 15000,
    hookTimeout: 30000,

    // #4131 item 3 (A) — default-deny : voir vitest.config.ts (même bloc, même
    // raison, même source unique : tests/setup/test-env-pins.js). Ce fichier est
    // la BASE de vitest.config.ci.ts (mergeConfig) — la CI hérite donc du pin
    // sans le répéter.
    env: pinnedTestEnvEmpty(),

    pool: 'forks',
    poolOptions: {
      forks: {
        maxForks: 4
      }
    },
    clearMocks: true,
    restoreMocks: true,
    mockReset: true,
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
      thresholds: {
        lines: 50,
        functions: 50,
        branches: 50,
        statements: 50
      }
    },
    isolate: true,
    reporters: ['default']
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      // #4886 grain 3 — résoudre `pg` comme un vintage (tests/setup/vitest-pg-alias.js)
      pg: serverPgEntry,
    },
    extensions: ['.ts', '.tsx', '.js', '.jsx', '.json']
  }
});
