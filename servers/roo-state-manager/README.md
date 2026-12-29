# Roo State Manager MCP

**Version:** 1.0.14 · **Tools:** 15 (post-CONS) · **Wrapper:** mcp-wrapper.cjs v2.5.0 · **CI:** `vitest.config.ci.ts`

Serveur MCP (Model Context Protocol) unifié pour la gestion des conversations et configurations Roo.

## WS refresh independent probe

From `servers/roo-state-manager`, run `node scripts/probe-ws-refresh.mjs [env-file] [factor]` on the writer seat.
The optional env-file defaults to this server's `.env`; the positive factor defaults to 3. The probe reads the
configured workspace, local lease and refresh state without modifying them. Exit 0 means disabled, current, or
within the allowed divergence delay; exit 2 means no lease, an invalid lease, a dead holder, a stale live holder,
or no progress; exit 3 means the verdict is undetermined. A missing indexed HEAD in the reflog is undetermined,
not green. Lease alarms include the lease path and PID when valid; no-progress includes the two short commit IDs.
For a stale live holder, verify the PID is not an RSM host and no writer is running before an authorized operator
removes the lease file. Never remove a malformed lease until its holder and writer are independently ruled out.
The age of a divergence is measured from the first subsequent move in this clone's HEAD reflog, not the commit date.
This local probe does not establish exclusion across different machines.

## 🔒 CI & Branch Protection

**Branch `main` is protected.** The `roo-state-manager` CI job must pass before merging.

### Before pushing to main

```bash
cd servers/roo-state-manager
npm run build && npx vitest run --config vitest.config.ci.ts
```

### Vitest configs

| Config | Who uses it | Selection |
|--------|-------------|-----------|
| `vitest.config.ts` | Local dev default (`npx vitest run`) | `tests/unit`, `tests/integration`, `tests/performance`, `src/**/__tests__` + the 2 named e2e files |
| `vitest.config.ci.ts` | Linux CI job (`/.github/workflows/ci.yml`, `roo-state-manager`) | the unit selection, plus 2 e2e files, minus 8 declared test-file exclusions, each with a registry row — tracking issue + return condition (census: [docs/CI-EXCLUSIONS-CENSUS.md](./docs/CI-EXCLUSIONS-CENSUS.md)) |
| `vitest.config.unit.ts` | Base of the CI config (`mergeConfig`), `npm run test:unit:config` | `tests/unit` + `src/**/__tests__` |
| `vitest.config.ci.windows.ts` | Windows CI job (`roo-state-manager-windows`, `windows-latest`) | the 6 Windows-only files, CI exclusions of those files lifted |
| `vitest.config.integration.ts` | `npm run test:integration:config` | `tests/integration` + `tests/performance`: 7 files, 3 of them archived (local only, not run by CI) |
| `vitest.config.eval-harness.ts` | `npm run eval:harness`, parent `scripts/claude/run-eval-harness.ps1` | `tests/eval-harness/**/*.eval.test.ts` (7 files), live services |

**Authority:** `vitest.config.ci.ts` decides what the Linux job runs; its Windows leg runs `vitest.config.ci.windows.ts`.
The 6 Windows-only files need Windows PowerShell / APPDATA and are excluded on Linux; the Windows config narrows the
`include` to that list and keeps only the hygiene exclusions (no declared exclusion is inherited). Run it locally on
Windows with `npx vitest run --config vitest.config.ci.windows.ts`.

**Inherited from `vitest.config.unit.ts`:** none left (since 2026-12-24, `jsboige/jsboige-mcp-servers#2276`) — the
last declared exclusion (`**/_archives/**`) left after its 8 archived test files passed 249/249 under
`vitest.config.ci.ts`; the unit config's exclude array now carries only hygiene entries — 8 registry rows for
8 entries (the CI config's own). History: the two named files left on 2026-12-22
(`jsboige/jsboige-mcp-servers#2277`): `FileLockManager.simple` green 14/14 after the async-updater fix in
`updateJsonWithLock`, `PresenceManager.integration` retired, its 5 scenarios covered by
`src/services/roosync/__tests__/PresenceManager.test.ts`. (Measured 2026-12-19 with the three then
present lifted under `vitest.config.ci.ts`: 10 files, 109 tests, 103 green / 6 red.)

**Removed 2026-12-14 (roo-extensions#5343, no caller left, history preserved by git):**
- `vitest.config.filelock.ts` — added by `757fffb8e` (2026-01-09). Referenced by no script, workflow or doc in either
  repository, only by its own header. The need it met — the real filesystem for proper-lockfile — is met inside the
  other configs by `tests/setup/filelock.setup.js` (`vi.unmock('fs')`, `vi.unmock('fs/promises')`), added by the same
  commit and still wired into the default, unit and integration configs. Last touched by `dc71cc26d` (2026-12-14, the
  drive-case sweep of roo-extensions#5318 across the config files — not a use).
- `vitest.config.minimal.ts` — added by `912a43b02`, reporter changed by `7cdb0abb9` (both 2026-03-24), untouched
  since. Referenced by nothing in either repository outside its own header. Its purpose was to bound the vitest output
  read by an LLM; no launcher selects it.

**Dead code in `vitest.config.ts` (not removed here):** its root-level `ci: { ... }` block (~75 lines, extra excludes,
timeouts, coverage) is never read by Vitest 3.2.4 — the resolved config carries no `ci` key even with `CI=true`,
measured through `createVitest()`. Those excludes name `tests/unit/services/roosync/PresenceManager.test.ts` and
`tests/integration/file-lock-manager-integration.test.ts`, neither of which is tracked.

**Dangling:** `tests/e2e/run-real-machines-tests.ps1` invokes `./vitest.config.real-machines.ts`, a file no commit of
this repository has ever tracked (`git log --all -- <file>`: empty).

**Real services in CI: no test runs against one (measured 2026-12-15, roo-extensions#5343 step 4).** No workflow of
either repository starts a PostgreSQL or a Qdrant container, and none names an address for one (`services:`,
`container:`, `docker run`, `ROOSYNC_E2E_PG`, `QDRANT_URL`, `EMBEDDING_API`, `LLM_LIVE_INTEGRATION`: 0 hit under
`.github/` of both). `main` is green without them (run 49537309584 on `8f936af38`). Of the 1,032 test files the
Linux CI config selects (at `d6d8a0362`), the share that runs against a real PostgreSQL or a real Qdrant is **0**:

- **Needs a real PostgreSQL — 3 files, 13 tests, collected then skipped.** All under
  `src/services/unified-store/__tests__/`: `dashboard-lock-store.e2e.test.ts` (6),
  `roosync-dashboard-pinned.e2e.test.ts` (5) and `pg-list-conversations-date.e2e.test.ts` (2). They match the CI
  include; the gate is `ROOSYNC_E2E_PG=1` **and** `ROOSYNC_E2E_PG_URL`, which no workflow sets. Measured with
  `vitest.config.ci.ts` and neither set: `Test Files  3 skipped (3)`, `Tests  13 skipped (13)`.
- **Needs a real Qdrant and embedding service, or a live LLM — 2 files, declared CI exclusions:**
  `search-live.integration.test.ts` (6 tests) and `dashboard-llm-live.integration.test.ts`. Manual opt-in only
  (roo-extensions#5349) — see "Live integration tests" below.
- **Named `e2e` but needing no server:** `pg-connection-timeout.e2e.test.ts` (2 tests) runs in CI with the real driver
  against an unreachable address. In the other test files of that directory the `pg` module is mocked (27 files) or
  built without a connection (`pg-application-name.driver.test.ts`), and the CI config empties the seat's connection
  variables (`pinnedTestEnvEmpty()`).
- **Outside CI:** `vitest.config.integration.ts` (7 files, local only) and `vitest.config.eval-harness.ts` (7 files,
  live services) — see the table above.

**Nightly.** The 13 gated tests are the only ones that exercise a real PostgreSQL, so they belong to a seat rather
than to CI. Proposal — roo-extensions#5274, whose pull request roo-extensions#5419 (open on 2026-12-15) runs the
three PostgreSQL suites daily against a throwaway container. The Qdrant, embedding and live-LLM files have no
nightly yet: the return condition of their two registry rows is a nightly on a seat that hosts the services, along
the same lines (a scheduled run, a recorded verdict), the live-LLM file staying opt-in until a token budget is set.

### CI failure notifications

When CI fails on `main`, an issue is auto-created with the `ci-failure` label. Fix the issue and close the notification — or let it close itself: the next green run of `main`'s head closes it automatically, with the run URL as evidence (job `close-on-success` in `/.github/workflows/ci-notify.yml`).

---

## 🎯 Objectif

Le Roo State Manager résout les problèmes de perte de conversations Roo en fournissant :
- Détection automatique du stockage Roo existant
- Gestion unifiée des conversations et configurations
- Sauvegarde et restauration des données
- Interface MCP pour l'intégration avec d'autres outils

## 🆕 Architecture SDDD Enhanced Export

**✅ NOUVELLE FONCTIONNALITÉ - DOCUMENTATION COMPLÈTE DISPONIBLE**

Le Roo State Manager intègre maintenant l'architecture SDDD (Semantic-Driven Development and Documentation) qui transforme le système de génération de rapports en une plateforme flexible et extensible.

### 📖 Documentation SDDD Complète

Une documentation technique complète est maintenant disponible dans [`docs/`](./docs/) :

- **[📋 Guide Principal](./docs/README.md)** - Index complet de la documentation SDDD
- **🎯 Document de Référence** - Vue d'ensemble consolidée de l'architecture
- **🏗️ Architecture** - Principes et spécifications techniques
- **👥 Utilisation** - Guides d'utilisation et déploiement
- **[🔧 Maintenance](./docs/BUGS-ET-RESOLUTIONS.md)** - Maintenance et résolution de problèmes
- **[📊 Rapports](./docs/reports/)** - Rapports exécutifs et validation

### 🚀 Nouvelles Capacités SDDD

- **6 niveaux de détail** avec ratios de compression jusqu'à 23.7x
- **Formats HTML et Markdown** avec CSS avancé et navigation interactive
- **Architecture modulaire extensible** basée sur le Strategy Pattern
- **Génération de grappes de tâches** pour l'analyse de workflows complexes
- **Performance optimisée** : <305ms pour tous les scénarios
- **Rétrocompatibilité totale** préservée

### 🎯 Exemples de Démarrage Rapide

Voir [`examples/`](./examples/) pour les scripts de démonstration :
- **[demo-sddd-complete.js](./examples/demo-sddd-complete.js)** - Démonstration complète des fonctionnalités
- **[performance-benchmark.js](./examples/performance-benchmark.js)** - Benchmarks de performance
- **Rapport de validation** - Validation technique complète

## 🧠 Système de Synthèse de Conversations

**✅ NOUVELLE FONCTIONNALITÉ - PHASE 3 LLM OPÉRATIONNELLE**

Le Roo State Manager intègre un système avancé de synthèse automatique de conversations utilisant l'IA pour analyser et résumer intelligemment les traces d'interactions Roo.

**Documentation technique complète :** `docs/architecture/conversation-synthesis/`

**API disponible :** `get_conversation_synthesis` - Synthèse LLM réelle avec OpenAI structured outputs

---

## 🔔 Système de Notifications Push

**✅ NOUVELLE FONCTIONNALITÉ - NOTIFICATIONS EVENT-DRIVEN OPÉRATIONNELLES**

Le Roo State Manager intègre un système de notifications push générique qui déclenche automatiquement des événements lors de l'usage de n'importe quel outil MCP.

**Documentation technique complète :** [`docs/notifications/PUSH-NOTIFICATION-SYSTEM.md`](./docs/notifications/PUSH-NOTIFICATION-SYSTEM.md)

### Fonctionnalités Clés

- **Interception automatique** de tous les appels d'outils MCP
- **Indexation temps réel** des nouvelles conversations détectées sur disque
- **Vérification boîte de réception RooSync** pour nouveaux messages inter-machines
- **Filtrage configurable** des notifications via règles firewall-like
- **Architecture event-driven** basée sur le pattern Observer

### Activation Rapide

```bash
# Dans .env
NOTIFICATIONS_ENABLED=true
NOTIFICATIONS_CHECK_INBOX=true
NOTIFICATIONS_MIN_PRIORITY=HIGH

# Footer push notification dans tool response (#2192)
NOTIFICATIONS_FOOTER_ENABLED=true        # default true
NOTIFICATIONS_MAX_COUNT=5                # cap display "5+" beyond this
```

**Configuration avancée :** Voir [`config/notification-filters.json`](./config/notification-filters.json) pour personnaliser les règles de filtrage.

### Footer Push Notification (#2192)

Quand des messages non lus existent dans l'inbox **adressés à la machine locale ET au workspace courant**, chaque tool response MCP est annexée d'un footer compact :

```
[NOTIF] 3 message(s) non lu(s) en inbox (1 URGENT). myia-po-2025:roo-extensions. Use roosync_messages action:"inbox".
```

- ✅ Filtre strict `(machineId, workspaceId)` — pas de fuite cross-machine ni cross-workspace
- ✅ Background interval 60s pré-construit le footer (zéro I/O sur le hot path)
- ✅ Cap configurable via `NOTIFICATIONS_MAX_COUNT` (default 5)
- ✅ Désactivable via `NOTIFICATIONS_FOOTER_ENABLED=false`
- ✅ Display priorité URGENT/HIGH si présents
- ✅ Compatible string, MCP text array, et object results

**Détail implémentation :** [`docs/notifications/PUSH-NOTIFICATION-SYSTEM.md`](./docs/notifications/PUSH-NOTIFICATION-SYSTEM.md#footer-push-notification-2192)

---

## 📁 Structure du Projet

```
roo-state-manager/
├── src/
│   ├── types/
│   │   └── conversation.ts      # Interfaces TypeScript
│   ├── utils/
│   │   └── roo-storage-detector.ts  # Détecteur de stockage
│   ├── services/
│   │   ├── TraceSummaryService.ts   # Service de génération de résumés
│   │   └── ConversationSkeleton.ts  # Squelette de conversation parsé
│   └── index.ts                 # Serveur MCP principal
├── tests/
│   └── test-storage-detector.js # Tests de validation
├── package.json
├── tsconfig.json
└── README.md
```

## 🚀 Installation

```bash
# Installation des dépendances
npm install

# Compilation TypeScript
npm run build

# Test du détecteur de stockage
npm run test:detector

# Lancer la suite de tests complète
npm test

# Tests avec coverage
npm run test:coverage
```

## 🔍 Fonctionnalités

### Détection Automatique du Stockage Roo

Le détecteur recherche automatiquement les emplacements de stockage Roo dans :
- `~/.vscode/extensions/*/globalStorage/`
- `~/AppData/Roaming/Code/User/globalStorage/` (Windows)
- `~/.config/Code/User/globalStorage/` (Linux)
- `~/Library/Application Support/Code/User/globalStorage/` (macOS)

### Outils MCP Disponibles

#### `detect_roo_storage`
Détecte automatiquement les emplacements de stockage Roo et scanne les conversations existantes.

```json
{
  "found": true,
  "locations": [...],
  "conversations": [...],
  "totalConversations": 42,
  "totalSize": 1048576,
  "errors": []
}
```

#### `get_storage_stats`
Obtient les statistiques globales du stockage Roo.

```json
{
  "totalLocations": 1,
  "totalConversations": 42,
  "totalSize": 1048576,
  "oldestConversation": "task-123",
  "newestConversation": "task-456"
}
```

#### `find_conversation`
Recherche une conversation spécifique par son ID de tâche.

```json
{
  "taskId": "task-123",
  "path": "/path/to/conversation",
  "metadata": {...},
  "messageCount": 15,
  "lastActivity": "2025-05-26T10:00:00Z",
  "hasApiHistory": true,
  "hasUiMessages": true,
  "size": 2048
}
```

#### `list_conversations`
Liste toutes les conversations avec filtres et tri.

Paramètres :
- `limit` : Nombre maximum de résultats (défaut: 50)
- `sortBy` : Critère de tri (`lastActivity`, `messageCount`, `size`)
- `sortOrder` : Ordre de tri (`asc`, `desc`)
- `hasApiHistory` : Filtrer par présence d'historique API
- `hasUiMessages` : Filtrer par présence de messages UI

### 🐛 Outils de Debug

Le roo-state-manager inclut des outils de diagnostic avancés pour analyser et résoudre les problèmes de parsing et de hiérarchie des tâches.

#### `debug_task_parsing`
Analyse détaillée du parsing des tâches pour diagnostiquer les problèmes hiérarchiques.

**Fonctionnalités :**
- Analyse ligne par ligne du parsing d'une tâche
- Identification des patterns `newTask` et leurs extractions
- Vérification des relations parent-enfant via RadixTree
- Diagnostic complet avec métriques de succès

**Exemple d'utilisation :**
```json
{
  "tool_name": "debug_task_parsing",
  "server_name": "roo-state-manager",
  "arguments": {
    "task_id": "task-abc123"
  }
}
```

#### `debug_analyze_conversation`
Debug approfondi d'une conversation avec analyse des données brutes.

**Fonctionnalités :**
- Retourne les données brutes non filtrées d'une conversation
- Analyse détaillée des métadonnées de tâche
- Inspection des messages API et UI
- Identification des incohérences structurelles

**Exemple d'utilisation :**
```json
{
  "tool_name": "debug_analyze_conversation",
  "server_name": "roo-state-manager",
  "arguments": {
    "taskId": "task-def456"
  }
}
```

#### `view_task_details`
Affiche les détails techniques complets (métadonnées des actions) pour une tâche spécifique.

**Fonctionnalités :**
- Métadonnées complètes de chaque action
- Index optionnel pour examiner une action spécifique
- Troncature configurable pour contenus volumineux
- Analyse technique approfondie

**Paramètres :**
- `task_id` (string) : ID de la tâche à examiner
- `action_index` (number, optionnel) : Index d'une action spécifique
- `truncate` (number, optionnel) : Nombre de lignes à conserver (0 = complet)

**Exemple d'utilisation :**
```json
{
  "tool_name": "view_task_details",
  "server_name": "roo-state-manager",
  "arguments": {
    "task_id": "task-ghi789",
    "action_index": 5,
    "truncate": 50
  }
}
```

---

---

## 📋 Liste Complète des Outils MCP (18 outils)

Le roo-state-manager propose **18 outils MCP consolidés** organisés en 11 catégories fonctionnelles (après consolidations CONS-1 à CONS-13 + claudish_traffic #3391 + roosync_harmonization #3545 + roosync_claudish_cascade #4427). Nomenclature des numéros CONS : [docs/CONS-CONSOLIDATION-HISTORY.md](docs/CONS-CONSOLIDATION-HISTORY.md).

### 💬 Conversations & Navigation (1 outil)
| Outil | Description |
|-------|-------------|
| `conversation_browser` | Navigate, visualize and summarize conversations (actions: list, tree, current, view, summarize, rebuild) |

### 🔍 Recherche & Indexation (3 outils)
| Outil | Description |
|-------|-------------|
| `roosync_search` | Recherche unifiée dans les tâches Roo (semantic, text, index diagnostics) |
| `roosync_indexing` | Manage semantic index, cache, and archiving (index, reset, rebuild, diagnose, archive, status, repair_gaps, cleanup) |
| `codebase_search` | Recherche sémantique dans le code par concept (workspace requis) |

### 📊 Exports (1 outil)
| Outil | Description |
|-------|-------------|
| `export_data` | Export data as XML, JSON, CSV, or Markdown (targets: task, conversation, project) |

### 🛠️ VSCode & Debug (1 outil)
| Outil | Description |
|-------|-------------|
| `read_vscode_logs` | Read latest VSCode Extension Host, Renderer, and Roo-Code logs |

### ⚙️ Configuration (4 outils)
| Outil | Description |
|-------|-------------|
| `roosync_compare_config` | Compare configs between machines (levels: Config, Environment, Hardware, Software, System; granularity `claude-settings` pour ~/.claude/settings.json avec statuts de couverture, #3545) |
| `roosync_config` | Config management (actions: collect, publish, apply, apply_profile; targets: modes, mcp, profiles, claude-settings, etc.) |
| `roosync_harmonization` | Campagne d'harmonisation flotte (~/.claude/settings.json) : canon immuable versionné, dispatch machine:workspace, confirmations par relecture live, relances idempotentes, re-détection de drift, close gating (#3545) |
| `roosync_mcp_management` | MCP server management (actions: manage, rebuild, touch; subactions: read, write, backup, update_server, toggle_server) |

### 📋 Inventory & Baseline (2 outils)
| Outil | Description |
|-------|-------------|
| `roosync_inventory` | Machine inventory, heartbeat status, system snapshot, cluster health (type: status/health/machines) |
| `roosync_baseline` | Baseline management (actions: update, version, restore, export, list_versions, current_version) |

### 🔧 Maintenance (2 outils)
| Outil | Description |
|-------|-------------|
| `roosync_storage_management` | Storage inspection and maintenance (actions: storage, maintenance; subactions: detect, stats, cache_rebuild, diagnose_bom, repair_bom) |
| `roosync_diagnose` | Diagnostics and debug (actions: env, debug, reset, test, health, lifecycle, analyze, best-practices) |

### 💬 Messaging (1 outil)
| Outil | Description |
|-------|-------------|
| `roosync_messages` | Messagerie inter-machines (actions: send, reply, amend, inbox, message, mark_read, archive, bulk_*, cleanup, stats, attachments_*) |

### 📊 Dashboard (1 outil)
| Outil | Description |
|-------|-------------|
| `roosync_dashboard` | Shared dashboards (global/machine/workspace) with auto-condensation at 92% (actions: read, write, append, list, delete, read_archive, read_overview, refresh, update, user_questions) — `user_questions` (read-only view of the questions asked to the user): [USER-QUESTIONS-USAGE.md](docs/roosync/USER-QUESTIONS-USAGE.md) |

### 🌀 Cascade Claudish (1 outil)
| Outil | Description |
|-------|-------------|
| `roosync_claudish_cascade` | Instrument de cascade Claudish : canon publié versionné (immuable, rétention 5), comparaison par SURFACE (INTENDED / WRITTEN / RUNNING / CONSUMER), `apply` du `.env` du siège en `dry_run` par défaut avec sauvegarde, `confirm` uniquement sur relecture live (un hash revendiqué ne confirme rien, un consommateur muet est « non couvert »). Ne choisit aucune politique, ne recrée aucun conteneur |

### 📈 Traffic Monitoring (1 outil)
| Outil | Description |
|-------|-------------|
| `claudish_traffic` | Lecture fiable des traces du proxy claudish (docker logs --timestamps) : histogramme TOUJOURS rendu jusqu'à l'heure courante, split cron/interactif par machine, « GAP: traffic STOPPED at <ts> » déclaratif — répond « ce trafic persiste-t-il ? » sans second appel ni grep. Zéro requête sur conteneur joignable = sidecar NOMINAL silencieux, pas une panne. Ne throw jamais |

**Total : 18 outils MCP consolidés** organisés pour couvrir l'ensemble du cycle de vie de gestion des conversations Roo.

---

#### `validate_custom_path`
Valide un chemin de stockage Roo personnalisé.
|
#### `diagnose_roo_state`
Exécute le script d'audit des tâches Roo (`scripts/audit/audit-roo-tasks.ps1`) et retourne sa sortie JSON. Cet outil est essentiel pour obtenir un diagnostic complet de l'état des tâches, y compris les chemins de workspace invalides, les métadonnées manquantes ou les incohérences.
|
**Exemple d'utilisation avec `use_mcp_tool` :**
```json
{
  "tool_name": "diagnose_roo_state",
  "server_name": "roo-state-manager",
  "arguments": {}
}
```
|
#### `repair_workspace_paths`
Exécute le script de réparation des chemins de workspace (`scripts/repair/repair-roo-tasks.ps1`). Cet outil permet de corriger en masse les chemins de workspace invalides dans les métadonnées des tâches, ce qui est crucial après une migration de projet ou un changement de structure de répertoires.
|
**Paramètres :**
- `path_pairs` (array[string]): Une liste de paires de chaînes de caractères, où chaque chaîne contient l'ancien chemin et le nouveau chemin séparés par un `=`. Par exemple : `["C:\\old\\path=D:\\new\\path", "/mnt/old_location=/home/user/new_location"]`.
- `whatIf` (boolean, optionnel, défaut: `false`): Si `true`, le script s'exécute en mode simulation et affiche les changements qu'il aurait effectués sans les appliquer réellement.
- `non_interactive` (boolean, optionnel, défaut: `true`): Si `true`, le script s'exécute sans demander de confirmation à l'utilisateur.
|
**Exemple d'utilisation avec `use_mcp_tool` (mode simulation) :**
```json
{
  "tool_name": "repair_workspace_paths",
  "server_name": "roo-state-manager",
  "arguments": {
    "path_pairs": ["d:\\Dev\\roo-v2-archive=d:\\Dev\\roo-extensions\\archive"],
    "whatIf": true
  }
}
```

#### `generate_trace_summary`
Génère un résumé intelligent et formaté d'une trace de conversation Roo avec contenu conversationnel complet.

**Fonctionnalités principales :**
- **Contenu conversationnel complet** : Rendu de tous les messages (user, assistant, tools)
- **Progressive Disclosure Pattern** : Sections `<details>/<summary>` pour les environment_details et blocs techniques
- **8 modes de détail** (#3196) : Full, NoTools, NoToolParams, Compact, NoResults, Messages, Summary, UserOnly
- **CSS intégré** : Styling avancé avec classes pour chaque type de message
- **Navigation interactive** : Table des matières et liens de retour
- **Architecture modulaire** : Service TypeScript robuste et extensible

**Paramètres :**
- `taskId` (string) : ID de la tâche (ou "current" pour la tâche actuelle)
- `detailLevel` (string, optionnel) : Mode de rendu ('Full', 'NoTools', 'NoToolParams', 'Compact', 'NoResults', 'Messages', 'Summary', 'UserOnly') — NoTools = alias de Compact, NoToolParams = params masqués + résultats conservés (#881, exposés #3196)
- `outputFormat` (string, optionnel) : Format de sortie ('markdown', 'html')
- `truncationChars` (number, optionnel) : Limite de troncature (0 = pas de limite)
- `compactStats` (boolean, optionnel) : Utiliser format compact pour statistiques
- `includeCss` (boolean, optionnel) : Inclure CSS embarqué (défaut: true)
- `generateToc` (boolean, optionnel) : Générer table des matières (défaut: true)

**Exemple d'utilisation :**
```json
{
  "tool_name": "generate_trace_summary",
  "server_name": "roo-state-manager",
  "arguments": {
    "taskId": "current",
    "detailLevel": "Full",
    "outputFormat": "markdown",
    "includeCss": true,
    "generateToc": true
  }
}
```

**Modes de détail disponibles :**
- `Full` : Tout le contenu avec Progressive Disclosure
- `NoTools` : Masque les paramètres d'outils mais garde les résultats
- `NoResults` : Masque les résultats d'outils mais garde les paramètres
- `Messages` : Seulement les messages utilisateur/assistant (pas d'outils)
- `Summary` : Seulement métadonnées et statistiques (pas de contenu)
- `UserOnly` : Seulement les messages utilisateur

**Sortie :**
```json
{
  "success": true,
  "content": "# RÉSUMÉ DE TRACE D'ORCHESTRATION ROO\n\n...",
  "statistics": {
    "totalSections": 25,
    "userMessages": 8,
    "assistantMessages": 12,
    "toolResults": 5,
    "totalContentSize": 45678,
    "compressionRatio": 2.3
  }
}
```

---

## 📦 Exports JSON/CSV

En complément des exports XML et Markdown, le roo-state-manager propose des exports au format JSON et CSV pour l'analyse de données et l'intégration avec des outils externes.

### `export_conversation_json`
Exporte une conversation au format JSON avec variantes light ou full.

**Variantes disponibles :**
- **`light`** : Squelette multi-conversations optimisé pour l'aperçu
- **`full`** : Détail complet avec tout le contenu des messages

**Paramètres :**
- `taskId` (string) : ID de la tâche à exporter
- `filePath` (string, optionnel) : Chemin de destination du fichier
- `jsonVariant` (string, optionnel) : 'light' ou 'full' (défaut: 'light')
- `truncationChars` (number, optionnel) : Limite de troncature (0 = pas de limite)
- `startIndex` / `endIndex` (number, optionnel) : Plage de messages à traiter

**Exemple d'utilisation :**
```json
{
  "tool_name": "export_conversation_json",
  "server_name": "roo-state-manager",
  "arguments": {
    "taskId": "task-abc123",
    "jsonVariant": "full",
    "filePath": "./exports/conversation-full.json"
  }
}
```

### `export_conversation_csv`
Exporte une conversation au format CSV avec 3 variantes spécialisées.

**Variantes disponibles :**
- **`conversations`** : Vue table de toutes les conversations (aperçu global)
- **`messages`** : Détail de chaque message (analyse temporelle)
- **`tools`** : Appels d'outils uniquement (analyse technique)

**Paramètres :**
- `taskId` (string) : ID de la tâche à exporter
- `filePath` (string, optionnel) : Chemin de destination du fichier
- `csvVariant` (string, optionnel) : 'conversations', 'messages', ou 'tools' (défaut: 'conversations')
- `truncationChars` (number, optionnel) : Limite de troncature (0 = pas de limite)
- `startIndex` / `endIndex` (number, optionnel) : Plage de messages à traiter

**Exemple d'utilisation :**
```json
{
  "tool_name": "export_conversation_csv",
  "server_name": "roo-state-manager",
  "arguments": {
    "taskId": "task-def456",
    "csvVariant": "messages",
    "filePath": "./exports/messages-timeline.csv"
  }
}
```

**Cas d'usage :**
- Import dans Excel/Google Sheets pour analyse quantitative
- Traitement par scripts Python/R pour data science
- Intégration avec outils BI (Tableau, Power BI)
- Analyse de patterns temporels et métriques de performance

---

## 🗂️ Gestion Hiérarchique des Tâches

Le roo-state-manager implémente un système avancé de reconstruction hiérarchique des tâches avec relations parent-enfant automatiques.

### Fonctionnalités Hiérarchiques

**Relations Parent-Enfant Automatiques**
- Extraction automatique des instructions `newTask` depuis les conversations
- Matching intelligent via RadixTree pour associer tâches parentes et enfantes
- Navigation multi-niveaux avec profondeur configurable (`max_depth`)
- Support des grappes de tâches complexes

**RadixTree Matching**
Le système utilise un algorithme RadixTree pour matcher les patterns `newTask` extraits des conversations avec les IDs de tâches réelles :
- Matching fuzzy avec tolérance aux variations
- Score de confiance pour chaque relation détectée
- Gestion des cas ambigus avec logs détaillés

**Navigation Arborescente**
- `get_task_tree` : Récupère l'arbre hiérarchique complet d'une conversation
- `view_conversation_tree` : Vue condensée avec filtres et tri
- `export_task_tree_markdown` : Export Markdown hiérarchique avec statuts

### Outils de Navigation

#### `get_task_tree`
Récupère une vue arborescente et hiérarchique des tâches avec relations parent-enfant.

**Paramètres :**
- `conversation_id` (string) : ID de la conversation racine
- `max_depth` (number, optionnel) : Profondeur maximale de l'arbre
- `include_siblings` (boolean, optionnel) : Inclure les tâches sœurs
- `current_task_id` (string, optionnel) : Marquer la tâche actuelle

**Sortie :**
```json
{
  "root": {
    "id": "task-abc123",
    "title": "Tâche principale",
    "children": [
      {
        "id": "task-def456",
        "title": "Sous-tâche 1",
        "parentId": "task-abc123"
      }
    ]
  }
}
```

#### `export_task_tree_markdown`
Exporte un arbre de tâches au format Markdown hiérarchique avec statuts de complétion.

**Format de sortie :**
```markdown
# Arbre de Tâches: Projet XYZ

## Tâche Principale (task-abc123) ✅
- Status: Completed
- Messages: 25
- Created: 2025-10-15

### Sous-tâche 1 (task-def456) 🔄
- Status: In Progress
- Messages: 12
- Created: 2025-10-15
```

**Documentation complète** : [`docs/tests/hierarchie-reconstruction-validation.md`](docs/tests/hierarchie-reconstruction-validation.md)

---

## ⚡ Cache & Performance

Le système de cache du roo-state-manager est conçu pour optimiser les performances tout en garantissant la fraîcheur des données.

### `build_skeleton_cache`
Reconstruit le cache de squelettes de conversations de manière différentielle ou complète.

**Fonctionnalités :**
- **Reconstruction différentielle** : Ne reconstruit que les squelettes obsolètes (rapide)
- **Reconstruction complète** : Force la reconstruction de tous les squelettes (lent, avec `force_rebuild: true`)
- **Filtrage par workspace** : Limite la reconstruction à un workspace spécifique
- **Détection automatique de fraîcheur** : Compare timestamps pour éviter les rebuilds inutiles

**Paramètres :**
- `force_rebuild` (boolean, optionnel) : Force la reconstruction complète (défaut: false)
- `workspace_filter` (string, optionnel) : Filtre par workspace spécifique

**Exemple d'utilisation :**
```json
{
  "tool_name": "build_skeleton_cache",
  "server_name": "roo-state-manager",
  "arguments": {
    "force_rebuild": false,
    "workspace_filter": "d:/roo-extensions"
  }
}
```

**Performance :**
- Reconstruction différentielle : ~2-5s pour 100 conversations
- Reconstruction complète : ~30-60s pour 1000+ conversations
- Détection fraîcheur : <100ms

### Gestion de la Mémoire

**Anti-leak Management**
Le système intègre des mécanismes de gestion mémoire pour éviter les fuites :
- Libération automatique des caches volumineux après traitement
- Limits configurables sur la taille des caches en mémoire
- Garbage collection proactive pour les objets temporaires

**Métriques de Performance**
Le cache maintient des métriques de performance accessibles via les outils de monitoring :
- Hit rate du cache
- Temps moyen de reconstruction
- Taille totale du cache sur disque

---

## 🛠️ Outils VSCode & MCP

Le roo-state-manager inclut des outils spécialisés pour la gestion du serveur MCP, la maintenance VSCode et le débogage.

### Gestion MCP

#### `manage_mcp_settings`
Gère le fichier `mcp_settings.json` en lecture et écriture sécurisée.

**Actions disponibles :**
- **`read`** : Lit la configuration actuelle
- **`write`** : Écrit une nouvelle configuration complète (avec backup automatique)
- **`backup`** : Crée une sauvegarde manuelle
- **`update_server`** : Met à jour la configuration d'un serveur spécifique
- **`toggle_server`** : Active/désactive un serveur MCP

**Exemple d'utilisation :**
```json
{
  "tool_name": "manage_mcp_settings",
  "server_name": "roo-state-manager",
  "arguments": {
    "action": "toggle_server",
    "server_name": "quickfiles",
    "backup": true
  }
}
```

#### `rebuild_and_restart_mcp`
Rebuild un MCP spécifique et déclenche un redémarrage ciblé ou global.

**Stratégie de Redémarrage :**
- **Ciblé** : Touche le premier fichier dans `watchPaths` si configuré (recommandé)
- **Global** : Touche le fichier de settings global (fallback)

**Paramètres :**
- `mcp_name` (string) : Nom du MCP à rebuilder (selon `mcp_settings.json`)

**Exemple d'utilisation :**
```json
{
  "tool_name": "rebuild_and_restart_mcp",
  "server_name": "roo-state-manager",
  "arguments": {
    "mcp_name": "roo-state-manager"
  }
}
```

⚠️ **Important** : Le MCP doit avoir `watchPaths` configuré pour un redémarrage ciblé fiable.

#### `touch_mcp_settings`
Force le rechargement de tous les MCPs en touchant le fichier de settings global.

**Utilisation :** Simple outil sans paramètres qui déclenche un rechargement global.

```json
{
  "tool_name": "touch_mcp_settings",
  "server_name": "roo-state-manager",
  "arguments": {}
}
```

### Diagnostics VSCode

#### `read_vscode_logs`
Scanne et lit automatiquement les logs VSCode les plus récents (Extension Host, Renderer, Roo-Code Output).

**Fonctionnalités :**
- Détection automatique du répertoire de logs VSCode
- Lecture des 3 types de logs principaux
- Filtrage par mot-clé ou regex
- Support multi-sessions pour débogage de démarrage MCP

**Paramètres :**
- `lines` (number, optionnel) : Nombre de lignes à lire depuis la fin (défaut: 100)
- `filter` (string, optionnel) : Mot-clé ou regex pour filtrer les lignes
- `maxSessions` (number, optionnel) : Nombre de sessions récentes à scanner (défaut: 1, utiliser 3-5 pour erreurs de démarrage MCP)

**Exemple d'utilisation :**
```json
{
  "tool_name": "read_vscode_logs",
  "server_name": "roo-state-manager",
  "arguments": {
    "lines": 200,
    "filter": "error|warning|roo-state-manager",
    "maxSessions": 3
  }
}
```

**Cas d'usage :**
- Débogage des erreurs de démarrage MCP
- Analyse des crashes d'Extension Host
- Investigation des problèmes de performance
- Traçage des interactions serveur MCP

---

## 📚 Best Practices MCP

### `get_mcp_best_practices`
Guide de référence sur les patterns de configuration et de débogage pour les MCPs.

**Contenu du guide :**
- ✅ **Patterns de Configuration** : Best practices pour `mcp_settings.json`, `watchPaths`, versioning
- ✅ **Stratégies de Débogage** : Techniques éprouvées pour diagnostiquer les problèmes MCP
- ✅ **Hot-Reload Fiable** : Configuration optimale pour rechargement rapide et stable
- ✅ **Gestion Dépendances** : Patterns pour dependencies TypeScript/ESM
- ✅ **Monitoring & Logs** : Configuration logging pour production
- ✅ **Performance** : Optimisations pour temps de démarrage et réponse

**Paramètres :**
- `mcp_name` (string, optionnel) : Nom du MCP spécifique à analyser (inclut arborescence + config si fourni)

**Exemple d'utilisation :**
```json
{
  "tool_name": "get_mcp_best_practices",
  "server_name": "roo-state-manager",
  "arguments": {
    "mcp_name": "roo-state-manager"
  }
}
```

**Sortie :**
Le guide retourne un document Markdown structuré avec :
- 🏗️ Architecture recommandée
- ⚙️ Configuration optimale
- 🐛 Techniques de débogage
- 🚀 Optimisations de performance
- 📖 Références vers documentation développeur

**Note** : Ce guide est basé sur l'expérience de stabilisation du roo-state-manager et des patterns éprouvés en production.

---

#### `generate_cluster_summary`
Génère un résumé intelligent et formaté d'une grappe (groupe) de tâches Roo liées, permettant d'analyser des workflows complexes avec tâches parent-enfant.

**Fonctionnalités principales :**
- **Analyse de grappe multi-tâches** : Traite une tâche racine et ses tâches enfantes comme une unité cohérente
- **3 modes de clustering** : Aggregated, Detailed, Comparative pour différents besoins d'analyse
- **Statistiques de grappe avancées** : Métriques spécialisées pour l'analyse de clusters (durée totale, distribution des tâches, patterns croisés)
- **Timeline chronologique** : Vue temporelle de l'évolution de la grappe
- **Relations parent-enfant** : Cartographie explicite des liens hiérarchiques entre tâches
- **Analyse cross-task** : Détection de patterns et tendances communes entre tâches liées
- **Formats multi-sorties** : Support markdown et HTML avec styling intégré

**Paramètres :**
- `rootTaskId` (string) : ID de la tâche racine (parent principal) de la grappe
- `childTaskIds` (array[string], optionnel) : Liste des IDs des tâches enfantes (auto-détecté via parentTaskId si non fourni)
- `detailLevel` (string, optionnel) : Mode de rendu ('Full', 'NoTools', 'NoToolParams', 'Compact', 'NoResults', 'Messages', 'Summary', 'UserOnly')
- `outputFormat` (string, optionnel) : Format de sortie ('markdown', 'html')
- `truncationChars` (number, optionnel) : Limite de troncature globale (0 = pas de limite)
- `compactStats` (boolean, optionnel) : Utiliser format compact pour statistiques
- `includeCss` (boolean, optionnel) : Inclure CSS embarqué (défaut: true)
- `generateToc` (boolean, optionnel) : Générer table des matières interactive (défaut: true)
- `clusterMode` (string, optionnel) : Mode de génération de grappe ('aggregated', 'detailed', 'comparative')
- `includeClusterStats` (boolean, optionnel) : Inclure statistiques spécifiques aux grappes (défaut: true)
- `crossTaskAnalysis` (boolean, optionnel) : Activer analyse des patterns croisés entre tâches (défaut: false)
- `maxClusterDepth` (number, optionnel) : Profondeur maximale de hiérarchie à analyser (défaut: 10)
- `clusterSortBy` (string, optionnel) : Critère de tri ('chronological', 'size', 'activity', 'alphabetical')
- `includeClusterTimeline` (boolean, optionnel) : Inclure timeline chronologique de la grappe (défaut: false)
- `clusterTruncationChars` (number, optionnel) : Troncature spécifique pour contenu des tâches en mode agrégé
- `showTaskRelationships` (boolean, optionnel) : Montrer relations parent-enfant explicitement (défaut: true)

**Exemple d'utilisation :**
```json
{
  "tool_name": "generate_cluster_summary",
  "server_name": "roo-state-manager",
  "arguments": {
    "rootTaskId": "task-abc123-parent",
    "childTaskIds": ["task-def456-child1", "task-ghi789-child2"],
    "detailLevel": "Full",
    "outputFormat": "markdown",
    "clusterMode": "detailed",
    "includeClusterStats": true,
    "crossTaskAnalysis": true,
    "includeClusterTimeline": true,
    "showTaskRelationships": true
  }
}
```

**Modes de clustering disponibles :**
- `aggregated` : Vue synthétique avec statistiques consolidées et contenu condensé
- `detailed` : Vue exhaustive de chaque tâche avec contenu complet et analyse individuelle
- `comparative` : Vue comparative mettant en évidence les différences et similitudes entre tâches

**Spécificités par rapport à `generate_trace_summary` :**
- **Scope multi-tâches** : Analyse plusieurs conversations liées vs. une conversation unique
- **Métriques de grappe** : Statistiques spécialisées (durée totale de grappe, distribution des modes, patterns croisés)
- **Relations hiérarchiques** : Cartographie explicite des liens parent-enfant
- **Timeline consolidée** : Vue chronologique de l'évolution de toute la grappe
- **Analyse comparative** : Identification des patterns communs entre tâches liées

**Sortie :**
```json
{
  "success": true,
  "content": "# 🔗 Grappe de Tâches: Projet XYZ\n\n...",
  "clusterStatistics": {
    "totalTasks": 3,
    "totalSections": 87,
    "totalDuration": 245,
    "averageTaskSize": 156.7,
    "clusterComplexity": "High",
    "taskModeDistribution": {
      "code": 2,
      "architect": 1
    },
    "crossTaskPatterns": ["file-editing", "testing", "documentation"]
  },
  "taskBreakdown": {
    "rootTask": {...},
    "childTasks": [...]
  }
}
```

## 📊 Format des Données Roo

### Structure de Stockage Détectée

```
{globalStoragePath}/
├── tasks/
│   └── {taskId}/
│       ├── api_conversation_history.json  # Messages API (format Anthropic)
│       ├── ui_messages.json              # Messages UI (ClineMessage)
│       └── task_metadata.json            # Métadonnées de la tâche
└── settings/                             # Configurations Roo
```

### Types de Messages

#### Messages API (Anthropic)
```typescript
interface ApiMessage {
  role: 'user' | 'assistant';
  content: string | Array<{
    type: 'text' | 'image';
    text?: string;
    source?: {...};
  }>;
  timestamp?: string;
}
```

#### Messages UI (Cline)
```typescript
interface ClineMessage {
  id: string;
  type: 'ask' | 'say' | 'completion_result' | 'tool_use' | 'tool_result';
  text?: string;
  tool?: string;
  toolInput?: any;
  toolResult?: any;
  timestamp: string;
  isError?: boolean;
}
```

## 🧪 Tests

### 🆕 Architecture de Scripts Consolidés

**✅ NOUVELLE FONCTIONNALITÉ - SCRIPTS UNIFIÉS OPÉRATIONNELS**

Le roo-state-manager inclut désormais une architecture de scripts PowerShell consolidés qui unifient toutes les opérations de développement, de test et de déploiement en une seule interface cohérente.

#### Scripts Principaux Disponibles

Les scripts sont situés dans [`scripts/consolidated/`](./scripts/consolidated/) et fournissent une interface unifiée pour toutes les opérations :

| Script | Fonctionnalités Principales | Usage |
|--------|---------------------------|-------|
| **[`roo-tests.ps1`](./scripts/consolidated/roo-tests.ps1)** | Exécution complète des tests unitaires, d'intégration et E2E | `.\roo-tests.ps1` |
| **[`roo-deploy.ps1`](./scripts/consolidated/roo-deploy.ps1)** | Déploiement automatisé avec validation et rollback | `.\roo-deploy.ps1` |
| **[`roo-diagnose.ps1`](./scripts/consolidated/roo-diagnose.ps1)** | Diagnostic complet système et performance | `.\roo-diagnose.ps1` |
| **[`roo-cache.ps1`](./scripts/consolidated/roo-cache.ps1)** | Gestion optimisée des caches et nettoyage | `.\roo-cache.ps1` |

#### Commande Standard pour les Tests

**Pour lancer les tests unitaires :**
```bash
.\roo-tests.ps1 test unit
```

**Options de test disponibles :**
- `test unit` : Tests unitaires uniquement
- `test integration` : Tests d'intégration
- `test e2e` : Tests end-to-end
- `test all` : Tous les tests (défaut)
- `test coverage` : Tests avec couverture de code

#### Configuration des Scripts

Les scripts utilisent les fichiers de configuration situés dans [`scripts/config/`](./scripts/config/) :
- `test-config.json` : Configuration des tests
- `deploy-config.json` : Configuration du déploiement
- `diagnose-config.json` : Configuration du diagnostic

#### Avantages de l'Architecture Consolidée

- **Interface unifiée** : Une seule commande par type d'opération
- **Configuration centralisée** : Tous les paramètres dans des fichiers JSON
- **Logging structuré** : Logs détaillés avec timestamps et niveaux
- **Gestion d'erreurs** : Gestion robuste des erreurs avec rollback automatique
- **Extensibilité** : Architecture modulaire pour ajouter de nouvelles fonctionnalités

### Test du Détecteur de Stockage

```bash
npm run test:detector
```

- Détecte automatiquement les emplacements de stockage Roo
- Analyse la structure des dossiers de conversations
- Valide l'intégrité des fichiers JSON
- Affiche des statistiques sur les conversations trouvées

### Suite de Tests Complète

Le projet inclut une suite de tests robuste couvrant :

#### Tests Unitaires
- `manage-mcp-settings.test.ts` : Tests pour la gestion des paramètres MCP
- `read-vscode-logs.test.ts` : Tests pour la lecture des logs VSCode
- `view-conversation-tree.test.ts` : Tests pour l'affichage des conversations
- `versioning.test.ts` : Tests pour la lecture de version depuis package.json
- `timestamp-parsing.test.ts` : Tests pour le parsing des timestamps
- `bom-handling.test.ts` : Tests pour la gestion des fichiers avec BOM UTF-8

#### Tests E2E
- `semantic-search.test.ts` : Tests de recherche sémantique
- `task-navigation.test.ts` : Tests de navigation dans les tâches

#### Tests de Reconstruction Hiérarchique ⚠️

**✅ NOUVELLE FONCTIONNALITÉ - Mission SDDD Triple Grounding**

Suite de tests pour valider le système de reconstruction hiérarchique des tâches parent-enfant :

**Tests Unitaires (Jest - ❌ Configuration corrompue) :**
- `production-format-extraction.test.ts` : Validation Pattern 5 newTask production
- `skeleton-cache-reconstruction.test.ts` : Test buildHierarchicalSkeletons complet
- `parent-child-validation.test.ts` : Validation relations RadixTree

**Scripts de Diagnostic (Node.js - ✅ Fonctionnels) :**
- `test-pattern-extraction.mjs` : Diagnostic patterns extraction
- `direct-diagnosis.mjs` : Diagnostic système complet (métriques détaillées)
- `test-radixtree-matching.mjs` : Test spécifique RadixTree matching

**Exécution recommandée (workaround Jest) :**
```bash
# Diagnostic complet système
node scripts/direct-diagnosis.mjs

# Test spécifique RadixTree
node scripts/test-radixtree-matching.mjs

# Test patterns extraction
node scripts/test-pattern-extraction.mjs
```

**Métriques Actuelles :**
- Tâches workspace cible : 7 (sur 3870 total = 0.18%)
- Instructions newTask extraites : 2
- Relations parent-enfant : 0 ❌ (taux succès RadixTree = 0%)

📋 **Documentation complète :** [`docs/tests/hierarchie-reconstruction-validation.md`](docs/tests/hierarchie-reconstruction-validation.md)

### Commandes de Test

```bash
# Lancer tous les tests
npm test

# Tests avec setup automatique
npm run test:setup && npm test

# Tests avec coverage
npm run test:coverage

# Test spécifique
npx jest tests/specific-test.test.ts --verbose

# Tests avec plus de mémoire (si problèmes de heap)
NODE_OPTIONS="--max-old-space-size=4096" npm test
```

### Live integration tests (manual opt-in only)

Two test files talk to real services. No workflow or scheduled-job script of the two repositories runs them
(grep, 2026-12-13): the CI config excludes both. Decision of 2026-12-13, roo-extensions#5349, option (b):
**manual opt-in only**. Three opt-in suites also talk to a real PostgreSQL (13 tests, skipped in CI — see "Real
services in CI" under "Vitest configs"). From `servers/roo-state-manager`, with the service credentials in its `.env`:

```bash
# Qdrant + embedding service: QDRANT_URL, EMBEDDING_API_BASE_URL, EMBEDDING_API_KEY.
# 6 tests, read-only on the collections. Measured 2026-12-13 from myia-po-2027: 6 passed (6).
npx vitest run src/tools/search/__tests__/search-live.integration.test.ts

# Live LLM condensation repro (IIS 502 investigation, 2026-04-20): spends real tokens and writes
# src/tools/roosync/__tests__/artifacts/llm-repro-<timestamp>.{json,html} (gitignored).
LLM_LIVE_INTEGRATION=1 npx vitest run src/tools/roosync/__tests__/dashboard-llm-live.integration.test.ts
```

Under PowerShell, set the opt-in on its own line first: `$env:LLM_LIVE_INTEGRATION = '1'`. The decision is
reversed by a nightly on a seat that hosts the services (roo-extensions#5274 — same remedy, same seat); the
two registry rows and their return condition live in
[docs/CI-EXCLUSIONS-CENSUS.md](./docs/CI-EXCLUSIONS-CENSUS.md).

### Configuration Jest

Le projet utilise Jest avec support ESM et TypeScript via `ts-jest`. Configuration optimisée pour :
- Modules ES natives
- Support TypeScript complet
- Mocking sécurisé avec `jest.unstable_mockModule`
- Gestion mémoire optimisée (un seul worker)
- Isolation complète des tests

## 🛠️ Troubleshooting

### Problèmes Courants et Solutions

#### 1. Crash du Serveur au Démarrage

**Erreur :** `OpenAI API key is not configured...`

**Cause :** Le serveur utilise une initialisation paresseuse (lazy loading) du client OpenAI pour éviter les crashes lors du démarrage.

**Solution :**
- Vérifiez que le fichier `.env` existe avec `OPENAI_API_KEY=your_key`
- Le serveur ne crash plus au démarrage même sans clé API
- La clé n'est requise que pour les fonctionnalités de recherche sémantique

#### 2. Problèmes de Serveurs MCP

**Erreur :** `Invalid configuration for MCP server "xxx"`

**Solutions :**
```bash
# Désactiver un serveur problématique
use_mcp_tool "roo-state-manager" "manage_mcp_settings" {"action": "toggle_server", "server_name": "problematic-server"}

# Voir la configuration actuelle
use_mcp_tool "roo-state-manager" "manage_mcp_settings" {"action": "read"}
```

#### 3. Erreurs de Tests Jest

**Erreur :** `Cannot use import statement outside a module`

**Solutions :**
- Configuration Jest ESM correcte dans `jest.config.js`
- Utilisation de `jest.unstable_mockModule` pour les modules ES
- Variable `NODE_OPTIONS=--experimental-vm-modules`

**Erreur :** `JavaScript heap out of memory`

**Solutions :**
```bash
NODE_OPTIONS="--max-old-space-size=4096" npm test
```

#### 4. Problèmes de Fichiers Corrompus

**Erreur :** Fichiers JSON avec BOM UTF-8

**Solution :**
```bash
# Diagnostic
use_mcp_tool "roo-state-manager" "diagnose_conversation_bom" {}

# Réparation
use_mcp_tool "roo-state-manager" "repair_conversation_bom" {}
```

### Outils de Diagnostic

#### `diagnose_roo_state`
```bash
use_mcp_tool "roo-state-manager" "diagnose_roo_state" {}
```

#### `read_vscode_logs`
```bash
use_mcp_tool "roo-state-manager" "read_vscode_logs" {"lines": 100, "filter": "error"}
```

### Variables d'Environnement

Créez un fichier `.env` dans le répertoire du serveur :

```env
# Requis pour la recherche sémantique
OPENAI_API_KEY=your_openai_api_key_here

# Configuration Qdrant (optionnel)
QDRANT_URL=http://localhost:6333
QDRANT_COLLECTION_NAME=roo_tasks_semantic_index

# Mode debug (optionnel)
DEBUG=roo-state-manager:*
```

### Structure des Tests

```
tests/
├── setup-env.ts              # Configuration environnement test
├── jest.setup.ts             # Setup Jest global
├── manage-mcp-settings.test.ts    # Tests gestion MCP
├── read-vscode-logs.test.ts       # Tests lecture logs
├── view-conversation-tree.test.ts # Tests navigation conversations  
├── versioning.test.ts             # Tests versioning
├── timestamp-parsing.test.ts      # Tests timestamps
├── bom-handling.test.ts           # Tests BOM UTF-8
├── task-navigator.test.ts         # Tests navigation tâches
└── e2e/
    ├── semantic-search.test.ts    # Tests recherche sémantique
    ├── task-navigation.test.ts    # Tests navigation E2E
    └── placeholder.test.ts        # Tests placeholder
```
Ce test :
1. Détecte automatiquement le stockage Roo
2. Affiche les emplacements trouvés
3. Liste les conversations récentes
4. Calcule les statistiques globales
5. Teste la recherche de conversations
6. Valide des chemins personnalisés

### Exemple de Sortie

```
🔍 Test du détecteur de stockage Roo

📍 Test 1: Détection automatique du stockage Roo...
✅ Détection terminée:
   - Stockage trouvé: OUI
   - Emplacements détectés: 1
   - Conversations trouvées: 15
   - Taille totale: 2.5 MB

📂 Emplacements de stockage détectés:
   1. C:\Users\User\AppData\Roaming\Code\User\globalStorage\saoudrizwan.claude-dev-1.0.0
      - Tasks: ...\tasks
      - Settings: ...\settings

💬 Conversations récentes (5 dernières):
   1. task-abc123
      - Messages: 25
      - Dernière activité: 26/05/2025 10:30:00
      - Taille: 512 KB
      - API: ✅ | UI: ✅
```

### Tests Unitaires

La suite de tests unitaires peut être lancée pour valider les `handlers` des outils de manière isolée.

```bash
npm run test
```

Cette commande exécute tous les fichiers `*.test.ts` dans les répertoires `src/` et `tests/`. Les tests pour les outils qui dépendent de scripts externes (comme `diagnose_roo_state`) sont moqués pour assurer des tests rapides et indépendants de l'environnement.

## 🔧 Configuration

### Intégration MCP

Ajoutez le serveur à votre configuration MCP :

```json
{
  "roo-state-manager": {
    "enabled": true,
    "command": "node",
    "args": [
      "--import=./dist/dotenv-pre.js",
      "./dist/index.js"
    ],
    "version": "1.0.2"
  }
}
```

**Note importante sur la configuration :**
- **`--import=./dist/dotenv-pre.js`** : Cet argument est crucial pour précharger les variables d'environnement (`.env`) dans un contexte de module ESM (ECMAScript Modules) sous Node.js.
- **`version`** : Ce champ est essentiel pour le mécanisme de rechargement à chaud (hot-reload). Assurez-vous de l'incrémenter dans `package.json` et de le refléter ici après chaque modification du code pour garantir que les changements sont bien pris en compte.

### Variables d'Environnement

- `ROO_STORAGE_PATH` : Chemin personnalisé vers le stockage Roo
- `ROO_DEBUG` : Active les logs de débogage

## 🔧 Dépannage

### Le serveur ne se met pas à jour après modification (Hot-Reload)

**Symptôme** : Après avoir modifié le code source, recompilé (`npm run build`), et redémarré les MCPs, les modifications ne sont pas prises en compte.

**Cause** : Le mécanisme de détection de changement se base sur le champ `version` dans la configuration. Si cette version n'est pas mise à jour, le gestionnaire de MCPs considère que le serveur n'a pas changé et ne recharge pas le nouveau code.

**Solution** :
1.  Après chaque modification du code, **incrémentez la version** dans le fichier `package.json`.
2.  Assurez-vous que la nouvelle version est reportée dans le champ `version` de la configuration du serveur dans `mcp_settings.json` (voir l'exemple de configuration ci-dessus).
3.  Recompilez le projet avec `npm run build`.
4.  Redémarrez les serveurs MCPs.

Cette pratique de versioning garantit un cycle de développement fiable.

### Instabilité de l'Extension Host VSCode - Diagnostic et Solution

**Symptôme** : Le MCP exécute du code obsolète malgré la recompilation et le redémarrage, avec des erreurs mystérieuses lors du rechargement.

**Cause racine** : L'Extension Host VSCode peut être dans un état instable qui empêche le chargement correct des nouveaux MCPs. Cette instabilité se manifeste par :
- Erreurs au démarrage (`RangeError: path should be a path.relative()d string`)
- État d'extension volumineux (>1MB) causant des ralentissements
- Messages "Extension host is unresponsive" fréquents

**Diagnostic** :
1. **Vérifiez les logs de l'Extension Host VSCode** :
   - Ouvrir la palette de commandes (`Ctrl+Shift+P`)
   - Rechercher `Developer: Open Extension Host Log`
   - Examiner les erreurs récentes, particulièrement :
     ```
     [error] [Fenêtre] [Extension Host] Error checking protection for [...]: RangeError: path should be a `path.relative()`d string
     [warning] [Fenêtre] [mainThreadStorage] large extension state detected (extensionId: RooVeterinaryInc.roo-cline, global: true): >1000kb
     [info] [Fenêtre] Extension host (LocalProcess pid: [...]) is unresponsive
     ```

2. **Utilisez l'outil de diagnostic intégré** :
   ```bash
   use_mcp_tool "roo-state-manager" "read_vscode_logs" {"lines": 50, "filter": "error"}
   ```

**Solutions** :
1. **Redémarrage complet de l'Extension Host** :
   - Palette de commandes → `Developer: Reload Extension Host`
   - Si persistant : Redémarrer complètement VSCode

2. **Nettoyage de l'état d'extension** :
   - Vérifier la taille des fichiers dans `globalStorage/RooVeterinaryInc.roo-cline/`
   - Sauvegarder et nettoyer les gros fichiers d'état si nécessaire

3. **En dernier recours** : Réinstallation de l'extension Roo

**Note importante** : Cette instabilité peut masquer complètement les problèmes de rechargement MCP normaux (versioning, build). Toujours diagnostiquer l'Extension Host en premier lieu avant d'investiguer d'autres causes.

## 🛠️ Développement

### Scripts Disponibles

- `npm run build` : Compilation TypeScript
- `npm run dev` : Compilation en mode watch
- `npm run test` : Tests Jest
- `npm run test:detector` : Test du détecteur de stockage
- `npm run start` : Démarrage du serveur MCP

### Architecture

Le projet suit l'architecture MCP standard avec :
- **Types** : Interfaces TypeScript pour la cohérence des données
- **Utils** : Utilitaires de détection et manipulation du stockage
- **Services** : Services métier pour traitement avancé des conversations
  - `TraceSummaryService` : Génération de résumés avec Progressive Disclosure Pattern
  - `ConversationSkeleton` : Structure de données optimisée pour l'analyse
- **Server** : Serveur MCP principal avec gestion des outils

#### TraceSummaryService - Architecture Technique

Le `TraceSummaryService` implémente une architecture modulaire pour le rendu de conversations avec support étendu pour l'analyse de grappes de tâches :

**Classes principales :**
- `TraceSummaryService` : Service principal avec méthodes publiques étendues
- `ConversationSkeleton` : Structure de données pré-parsée optimisée
- `ClusterSummaryOptions` : Configuration spécialisée pour l'analyse de grappes
- `ClusterSummaryResult` : Structure de résultat enrichie avec métadonnées de grappe

**Méthodes de rendu modulaires (existantes) :**
- `renderConversationContent()` : Point d'entrée principal pour le contenu
- `renderUserMessage()` : Messages utilisateur avec Progressive Disclosure
- `renderAssistantMessage()` : Messages assistant avec formatage Markdown
- `renderToolResult()` : Résultats d'outils avec gestion des erreurs
- `renderTechnicalBlocks()` : Blocs `<details>/<summary>` pour contenu technique

**Nouvelles méthodes pour grappes de tâches :**
- `generateClusterSummary()` : Génération de résumés multi-tâches
- `analyzeClusterStatistics()` : Calcul de métriques spécialisées pour grappes
- `buildClusterTimeline()` : Construction de timeline chronologique consolidée
- `detectCrossTaskPatterns()` : Analyse des patterns transversaux
- `renderClusterContent()` : Rendu spécialisé pour contenu de grappe

**Fonctionnalités avancées :**
- **Progressive Disclosure** : Masquage automatique des `environment_details` volumineux
- **Modes de détail adaptatifs** : 6 modes pour différents cas d'usage
- **CSS intégré** : Styling complet avec classes sémantiques
- **Nettoyage intelligent** : Suppression des markers de début/fin automatiques
- **🆕 Analyse de grappes** : Métriques spécialisées et relations hiérarchiques
- **🆕 Timeline consolidée** : Vue chronologique multi-tâches
- **🆕 Patterns croisés** : Détection automatique de tendances communes

## 🔄 Configuration RooSync

**✅ NOUVELLE VERSION v2.1 - Architecture Baseline-Driven (Oct 2025)**

RooSync v2.1 représente une révolution architecturale avec le paradigme **baseline-driven**, remplaçant la synchronisation machine-à-machine par une approche basée sur un fichier de configuration de référence unique.

### 🎯 Vue d'Ensemble v2.1

RooSync v2.1 implémente une architecture **baseline-driven** avec workflow obligatoire en 3 phases :

1. **🔍 Compare** - Détection des différences contre le baseline `sync-config.ref.json`
2. **👤 Human Validation** - Validation via `sync-roadmap.md` (approbation/rejet)
3. **⚡ Apply** - Application des décisions validées par l'utilisateur

**Concepts Clés :**
- **Baseline** : Fichier de configuration unique faisant autorité (`sync-config.ref.json`)
- **Roadmap** : Document Markdown interactif pour la validation des changements
- **Décisions** : Changements détectés qui nécessitent validation humaine

### 🏗️ Architecture v2.1 Baseline-Driven

**Composants Principaux (3 services) :**

**BaselineService** (Nouveau - 450 lignes)
- Service central orchestrant le workflow baseline-driven
- Chargement et validation du fichier baseline `sync-config.ref.json`
- Détection des différences avec scoring de sévérité
- Gestion du cycle de vie des décisions (création → validation → application)
- Intégration avec `sync-roadmap.md` pour l'interface utilisateur

**RooSyncService** (Refactorisé)
- Maintient l'API existante pour rétrocompatibilité
- Délègue les opérations core au nouveau BaselineService
- Gère les messages inter-machines et la boîte de réception
- Interface de façade pour les outils MCP

**Decision Engine** (Nouveau)
- Création automatique de décisions depuis les différences détectées
- Gestion des états : PENDING → APPROVED/REJECTED → APPLIED/ROLLED_BACK
- Support des décisions groupées et dépendances
- Historique complet et audit trail

### 📊 Métriques v2.1

| Métrique | Valeur | Requis | Statut |
|----------|--------|--------|--------|
| **Workflow complet** | 3-5s | <10s | ✅ |
| **Détection différences** | ~1s | <2s | ✅ |
| **Validation roadmap** | Manuel | Variable | ✅ |
| **Application décisions** | ~2s | <5s | ✅ |
| **Tests réussis** | 28/30 (93%) | >90% | ✅ |

**Documentation complète v2.1 (~12000 lignes) :**
- Architecture : `roosync-v2-baseline-driven-architecture-design-20251020.md` (2100 lignes)
- Synthèse : `roosync-v2-baseline-driven-synthesis-20251020.md` (1200 lignes)
- Guides : [`docs/roosync-v2-1-*.md`](../../../../../docs/) (déploiement, développeur, utilisateur)

### 🛠️ Outils MCP RooSync v2.1 (12 outils)

#### `roosync_detect_diffs`
**✨ NOUVEAU v2.1** - Détecte automatiquement les différences contre le baseline et crée des décisions.

**Fonctionnalités v2.1 :**
- ✅ Compare configuration système contre baseline `sync-config.ref.json`
- ✅ Détection 4 niveaux (Roo/Hardware/Software/System)
- ✅ Scoring sévérité automatique (CRITICAL/IMPORTANT/WARNING/INFO)
- ✅ Création automatique de décisions dans `sync-roadmap.md`
- ✅ Filtrage par seuil de sévérité configurable

**Paramètres :**
- `sourceMachine` (string, optionnel) : ID machine source (défaut: local_machine)
- `targetMachine` (string, optionnel) : ID machine cible (défaut: première autre disponible)
- `forceRefresh` (boolean, optionnel) : Force collecte inventaire fraîche
- `severityThreshold` (string, optionnel) : Seuil min pour créer décisions (défaut: IMPORTANT)

**Exemple d'utilisation :**
```json
{
  "tool_name": "roosync_detect_diffs",
  "server_name": "roo-state-manager",
  "arguments": {
    "severityThreshold": "IMPORTANT",
    "forceRefresh": false
  }
}
```

**Sortie v2.1 :**
```json
{
  "success": true,
  "differencesDetected": 8,
  "decisionsCreated": 5,
  "summary": {
    "bySeverity": {
      "CRITICAL": 2,
      "IMPORTANT": 3,
      "WARNING": 2,
      "INFO": 1
    }
  },
  "nextSteps": [
    "Consultez sync-roadmap.md pour valider les décisions",
    "Utilisez roosync_approve_decision pour approuver",
    "Utilisez roosync_apply_decision pour appliquer"
  ]
}
```

#### `roosync_compare_config`
**Version v2.1** - Compare configurations réelles entre machines (outil de diagnostic).

**Fonctionnalités v2.1 :**
- ✅ Détection 4 niveaux (Roo/Hardware/Software/System)
- ✅ Scoring sévérité automatique
- ✅ Collecte inventaire via PowerShell
- ✅ Cache intelligent TTL 1h
- ✅ **Ne crée pas de décisions** (diagnostic pur)

Pour les autres outils RooSync (init, get_status, list_diffs, approve_decision, reject_decision, apply_decision, rollback_decision, get_decision_details, send_message, read_inbox), voir la section dédiée ci-dessous.

---

RooSync v2.1 est intégré dans roo-state-manager pour permettre la synchronisation de configurations via le paradigme baseline-driven avec validation humaine obligatoire.

### Variables d'Environnement

Les variables suivantes doivent être définies dans le fichier `.env` :

#### ROOSYNC_SHARED_PATH
- **Type :** Chemin absolu
- **Requis :** **OBLIGATOIRE** (Pas de valeur par défaut)
- **Description :** Chemin vers le répertoire Google Drive partagé contenant les états synchronisés
- **Exemple Windows :** `G:/Mon Drive/Synchronisation/RooSync/.shared-state`
- **Exemple Mac/Linux :** `~/Google Drive/Synchronisation/RooSync/.shared-state`
- **Note :** Depuis la version 2.2.0, le chemin par défaut codé en dur a été supprimé. Vous DEVEZ définir cette variable.

#### ROOSYNC_MACHINE_ID
- **Type :** String (alphanumeric + tirets/underscores)
- **Requis :** Oui
- **Description :** Identifiant unique de cette machine
- **Format :** `[A-Z0-9_-]+`
- **Exemples :** `PC-PRINCIPAL`, `MAC-DEV`, `LAPTOP-WORK`

#### ROOSYNC_AUTO_SYNC
- **Type :** Boolean
- **Requis :** Oui
- **Valeurs :** `true` | `false`
- **Défaut Recommandé :** `false`
- **Description :** Active la synchronisation automatique en arrière-plan

#### ROOSYNC_CONFLICT_STRATEGY
- **Type :** Enum
- **Requis :** Oui
- **Valeurs :** `manual` | `auto-local` | `auto-remote`
- **Défaut Recommandé :** `manual`
- **Description :** Stratégie de résolution des conflits de synchronisation
  - `manual` : L'utilisateur doit approuver chaque décision
  - `auto-local` : Préférence automatique pour les changements locaux
  - `auto-remote` : Préférence automatique pour les changements distants

#### ROOSYNC_LOG_LEVEL
- **Type :** Enum
- **Requis :** Oui
- **Valeurs :** `debug` | `info` | `warn` | `error`
- **Défaut Recommandé :** `info`
- **Description :** Niveau de verbosité des logs RooSync

### Validation de la Configuration

La configuration est automatiquement validée au démarrage du serveur. Si une variable est manquante ou invalide, une erreur `RooSyncConfigError` est levée.

Pour tester la configuration, utilisez la suite de tests unitaires :

```bash
npm test src/config/roosync-config.test.ts
```

### Outils MCP RooSync

Les outils suivants seront disponibles une fois l'implémentation complète :

- `roosync_get_status` : Obtenir l'état de synchronisation
- `roosync_compare_config` : Comparer configurations entre machines
- `roosync_list_diffs` : Lister les différences détectées
- `roosync_get_decision` : Récupérer une décision spécifique
- `roosync_approve_decision` : Approuver une décision
- `roosync_reject_decision` : Rejeter une décision
- `roosync_apply_decision` : Appliquer une décision
- `roosync_rollback_decision` : Annuler une décision appliquée

### Architecture

RooSync utilise une architecture 5 couches :

1. **Configuration Layer** : Validation et chargement des variables .env
2. **Read/Analysis Layer** : Lecture et parsing des fichiers RooSync
3. **Presentation Layer** : Formatage et présentation des données
4. **Decision Layer** : Gestion du workflow de décisions
5. **Execution Layer** : Application et rollback des changements

### Intégration PowerShell Réelle

**✅ PHASE 8 TÂCHE 40 - INTÉGRATION COMPLÈTE**

Le roo-state-manager inclut désormais une intégration PowerShell complète avec RooSync :

**Composants d'intégration :**
- **PowerShellExecutor** : Wrapper Node.js → PowerShell avec `child_process.spawn`
  - Gestion timeout configurable (défaut 30s, 60s pour Apply-Decisions)
  - Parsing JSON output automatique
  - Isolation processus et gestion erreurs robuste
  - Support chemins avec espaces et caractères spéciaux

- **RooSyncService Extended** : 3 nouvelles méthodes PowerShell
  - `executeDecision()` : Approbation auto roadmap + invoke Apply-Decisions
  - `createRollbackPoint()` : Backup manuel dans .rollback/
  - `restoreFromRollbackPoint()` : Restore depuis backup
  - Invalidation cache après modifications
  - Support dryRun via backup temporaire

**Tests E2E (1182 lignes) :**
- `tests/e2e/roosync-workflow.test.ts` : Workflow complet detect → approve → apply
- `tests/e2e/roosync-error-handling.test.ts` : 20+ tests robustesse et erreurs
- `tests/e2e/run-e2e-tests.ps1` : Script automatisation exécution

**Quick Start Tests E2E :**
```bash
cd tests/e2e
.\run-e2e-tests.ps1 -All        # Tous les tests
.\run-e2e-tests.ps1 -Workflow   # Tests workflow uniquement
```

### Documentation Complète

Pour plus de détails, consultez :
- **Plan d'intégration E2E** - Architecture et stratégie
- **Résultats tests E2E** - Métriques et validation
- **Guide utilisation outils** - Documentation 8 outils MCP
- Architecture d'intégration
- Points d'intégration
- CHANGELOG RooSync

## 📊 Métriques & Performance

Le roo-state-manager est maintenant un système de classe production avec des métriques de performance exceptionnelles suite à la refactorisation majeure (oct 2025).

### Métriques Globales

| Métrique | Valeur | Statut |
|----------|--------|--------|
| **Code TypeScript** | ~14 000 lignes | ✅ Production |
| **Services** | 30+ services | ✅ Modulaire |
| **Outils MCP** | 42 outils | ✅ Complet |
| **Tests** | ~40 unitaires + E2E | ✅ Couverture |
| **Documentation** | >20 000 lignes | ✅ Exhaustive |
| **RooSync Performance** | <5s workflow complet | ✅ Optimisé |
| **Tests Succès** | 92% (24/26) | ⚠️ En cours |
| **Duplication Code** | 0.33% | ✅ Excellent (<5%) |
| **Imports Circulaires** | 0 | ✅ Parfait |

### Performance Refactorisation

**Transformation architecturale majeure (13-14 oct 2025) :**
- **Réduction code** : 3896 → 221 lignes dans [`index.ts`](src/index.ts) (**-94.3%**)
- **Modularité** : 1 fichier → 142 fichiers organisés
- **Tests** : Jest cassé → Vitest fonctionnel (372/478 tests)
- **Qualité** : 0.33% duplication (benchmark excellent)

### Performance RooSync v2.1

| Métrique Workflow | Temps | Requis | Statut |
|-------------------|-------|--------|--------|
| **Workflow complet** | 3-5s | <10s | ✅ |
| **Détection différences** | ~1s | <2s | ✅ |
| **Validation humaine** | Manuel | Variable | ✅ |
| **Application décisions** | ~2s | <5s | ✅ |
| **Cache inventaire** | 1h TTL | Configurable | ✅ |

**Documentation complète v2.1** :
- Architecture : `roosync-v2-baseline-driven-architecture-design-20251020.md`
- Guides : [`docs/roosync-v2-1-*.md`](../../../../../docs/)

---

##  Roadmap

- [ ] Sauvegarde automatique des conversations
- [ ] Restauration sélective de conversations
- [ ] Synchronisation entre machines
- [ ] Interface web de gestion
- [ ] Export vers formats standards
- [ ] Compression et archivage automatique

## 🤝 Contribution

1. Fork le projet
2. Créez une branche feature (`git checkout -b feature/nouvelle-fonctionnalite`)
3. Committez vos changements (`git commit -am 'Ajout nouvelle fonctionnalité'`)
4. Push vers la branche (`git push origin feature/nouvelle-fonctionnalite`)
5. Créez une Pull Request

## 📄 Licence

MIT License - voir le fichier LICENSE pour plus de détails.