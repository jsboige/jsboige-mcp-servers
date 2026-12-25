# 📚 Scripts Consolidés roo-state-manager

## 🎯 Vue d'ensemble

Ce répertoire contient les scripts consolidés et paramétrables qui remplacent les multiples scripts existants dans le projet roo-state-manager. L'objectif est de simplifier la maintenance, réduire la duplication et fournir une interface unifiée pour toutes les opérations courantes.

### 📊 Réduction de complexité

| Scripts originaux | Scripts consolidés | Réduction |
|------------------|-------------------|------------|
| 60+ scripts | 6 scripts principaux | **90%** |
| 4 scripts de test | `roo-tests.ps1` | **75%** |
| 2 scripts de déploiement | `roo-deploy.ps1` | **50%** |
| 6+ scripts de diagnostic | `roo-diagnose.ps1` | **83%** |
| 3 scripts de cache | `roo-cache.ps1` | **67%** |

---

## 💥 Preuves Crashpad (roo-extensions#5481)

Deux outils **en lecture seule**, sans collecte distante — détail (quel outil répond à quelle question) plus bas, § « 🪟 Crashpad ».

- `crashpad-dumps.mjs --json` : l'inventaire **brut** des dumps d'un siège — classes, versions VS Code / Electron, plages de temps, ce qui n'a pas pu être lu. ⚠️ **Ce fichier porte les annotations lues (dont la pile `v8-oom-stack`) : il ne doit pas circuler.**
- `crashpad-compare.mjs --a <r1.json> --b <r2.json> [--json] [--out <fichier>]` : la comparaison de **deux rapports sauvegardés** (siège affecté / siège témoin) — **c'est celui-ci qui est exportable**. Une valeur absente d'un côté s'écrit `not measured`, jamais « no difference » ; `--out` n'écrase jamais un fichier existant.

---

## 🚀 Scripts Principaux

### 1. 🧪 `roo-tests.ps1` - Tests Unifiés

Script principal pour l'exécution des tests, remplaçant :
- `run-tests.ps1`
- `run-tests-simple.ps1`
- `run-validation-tests.ps1`
- `diagnose-tests-with-logging.ps1`

#### 🎯 Utilisation de base

```powershell
# Commande SIMPLE ET MÉMORABLE pour les tests unitaires
.\roo-tests.ps1 -Type unit
```

#### 📋 Paramètres disponibles

| Paramètre | Valeurs | Description |
|-----------|----------|-------------|
| `-Type` | `unit`, `integration`, `e2e`, `detector`, `all` | Type de tests à exécuter |
| `-Output` | `console`, `json`, `markdown`, `all` | Format de sortie |
| `-Diagnostic` | - | Active le diagnostic système complet |
| `-Audit` | - | Génère un audit complet de l'arborescence |
| `-Verbose` | - | Active le logging verbeux |
| `-Config` | chemin | Fichier de configuration (défaut: `config/test-config.json`) |

#### 💡 Exemples pratiques

```powershell
# Tests unitaires avec sortie détaillée
.\roo-tests.ps1 -Type unit -Verbose

# Tous les tests avec rapports multiples
.\roo-tests.ps1 -Type all -Output all

# Diagnostic complet avant tests
.\roo-tests.ps1 -Diagnostic -Type unit

# Audit complet avec rapport markdown
.\roo-tests.ps1 -Audit -Report
```

---

### 2. 🚀 `roo-deploy.ps1` - Déploiement Unifié

Script pour le déploiement complet, remplaçant :
- `deploy.ps1`
- `deploy-simple.ps1`

#### 🎯 Utilisation de base

```powershell
# Installation complète
.\roo-deploy.ps1 -Deploy
```

#### 📋 Paramètres disponibles

| Paramètre | Description |
|-----------|-------------|
| `-Install` | Installe les dépendances npm |
| `-Build` | Compile le projet TypeScript |
| `-Test` | Lance les tests de validation |
| `-Configure` | Configure le serveur MCP |
| `-Deploy` | Installation complète (install + build + test) |
| `-SkipPrereqs` | Saute la vérification des prérequis |
| `-Verbose` | Active le logging verbeux |

#### 💡 Exemples pratiques

```powershell
# Déploiement complet
.\roo-deploy.ps1 -Deploy

# Étapes séparées
.\roo-deploy.ps1 -Install -Build -Test

# Tests uniquement
.\roo-deploy.ps1 -Test -Verbose

# Configuration MCP uniquement
.\roo-deploy.ps1 -Configure
```

---

### 3. 🔍 `roo-diagnose.ps1` - Diagnostic Unifié

Script pour le diagnostic complet, remplaçant :
- `diagnose-skeleton-cache.ps1`
- `diagnose-skeleton-cache.mjs`
- `audit-tests.ps1`
- `diagnose-tests-with-logging.ps1`

#### 🎯 Utilisation de base

```powershell
# Diagnostic complet du système
.\roo-diagnose.ps1 -Type system
```

#### 📋 Paramètres disponibles

| Paramètre | Valeurs | Description |
|-----------|----------|-------------|
| `-Type` | `cache`, `tests`, `environment`, `system`, `all` | Type de diagnostic |
| `-Output` | `console`, `json`, `markdown`, `all` | Format de sortie |
| `-Detailed` | - | Active le mode détaillé |
| `-Verbose` | - | Active le logging verbeux |

#### 💡 Exemples pratiques

```powershell
# Diagnostic complet
.\roo-diagnose.ps1

# Diagnostic du cache avec rapport
.\roo-diagnose.ps1 -Type cache -Output markdown

# Validation environnement
.\roo-diagnose.ps1 -Type environment -Verbose
```

---

### 4. 💾 `roo-cache.ps1` - Gestion Cache Unifiée

Script pour la gestion du cache skeleton, remplaçant :
- `build-cache-direct.mjs`
- `test-build-skeleton-cache-direct.ps1`
- `diagnose-skeleton-cache.ps1`

#### 🎯 Utilisation de base

```powershell
# Construction du cache
.\roo-cache.ps1 -Build
```

#### 📋 Paramètres disponibles

| Paramètre | Valeurs | Description |
|-----------|----------|-------------|
| `-Action` | `Build`, `Validate`, `Clean`, `Diagnose`, `Status` | Action à effectuer |
| `-Force` | - | Force la reconstruction complète |
| `-Output` | `console`, `json`, `markdown`, `all` | Format de sortie |
| `-Verbose` | - | Active le logging verbeux |

#### 💡 Exemples pratiques

```powershell
# Construire le cache
.\roo-cache.ps1 -Build

# Forcer la reconstruction
.\roo-cache.ps1 -Build -Force

# Valider le cache existant
.\roo-cache.ps1 -Validate -Verbose

# Nettoyer le cache
.\roo-cache.ps1 -Clean

# Diagnostic complet du cache
.\roo-cache.ps1 -Diagnose -Output markdown
```

---

## 📁 Structure des Fichiers

```
scripts/
├── 📁 consolidated/          # Scripts consolidés (NOUVEAU)
│   ├── roo-tests.ps1       # Tests unifiés
│   ├── roo-deploy.ps1      # Déploiement unifié
│   ├── roo-diagnose.ps1    # Diagnostic unifié
│   └── roo-cache.ps1       # Gestion cache unifiée
├── 📁 config/               # Fichiers de configuration
│   ├── test-config.json     # Configuration des tests
│   └── deploy-config.json   # Configuration déploiement
├── 📁 legacy/               # Scripts originaux archivés
│   └── [tous les scripts existants]
└── 📄 README.md            # Cette documentation
```

---

## 🎯 Commandes Essentielles

### 🧪 **COMMANDE SPÉCIFIQUE POUR LES TESTS UNITAIRES**

```powershell
# LA COMMANDE LA PLUS SIMPLE ET MÉMORABLE
.\roo-tests.ps1 -Type unit
```

### 🚀 **Workflow de Développement Complet**

```powershell
# 1. Nettoyer l'environnement
.\roo-cache.ps1 -Clean

# 2. Construire le cache
.\roo-cache.ps1 -Build

# 3. Lancer les tests unitaires
.\roo-tests.ps1 -Type unit -Verbose

# 4. Diagnostic si problèmes
.\roo-diagnose.ps1 -Type system
```

### 🔧 **Workflow de Déploiement**

```powershell
# Déploiement complet en une commande
.\roo-deploy.ps1 -Deploy

# Ou étape par étape
.\roo-deploy.ps1 -Install
.\roo-deploy.ps1 -Build
.\roo-deploy.ps1 -Test
```

---

## 📊 Fichiers de Configuration

### `config/test-config.json`

Configuration pour les types de tests, sorties et logging :

```json
{
  "testTypes": {
    "unit": {
      "pattern": "tests/unit/**/*.test.ts",
      "timeout": 30000,
      "description": "Tests unitaires isolés"
    },
    "integration": {
      "pattern": "tests/integration/**/*.test.ts",
      "timeout": 60000,
      "description": "Tests d'intégration système"
    }
  },
  "output": {
    "formats": ["console", "json", "markdown"],
    "directory": "./test-results"
  }
}
```

### `config/deploy-config.json`

Configuration pour les étapes de déploiement et prérequis :

```json
{
  "prerequisites": {
    "node": { "minVersion": "18.0.0", "required": true },
    "npm": { "minVersion": "8.0.0", "required": true }
  },
  "steps": {
    "install": {
      "command": "npm install",
      "description": "Installation des dépendances",
      "timeout": 300000
    }
  }
}
```

---

## 🔄 Migration depuis les Anciens Scripts

### Tableau de correspondance

| Ancien script | Nouveau script | Commande équivalente |
|---------------|----------------|---------------------|
| `run-tests.ps1` | `roo-tests.ps1` | `.\roo-tests.ps1` |
| `run-tests-simple.ps1` | `roo-tests.ps1` | `.\roo-tests.ps1 -Output console` |
| `deploy.ps1` | `roo-deploy.ps1` | `.\roo-deploy.ps1 -Deploy` |
| `deploy-simple.ps1` | `roo-deploy.ps1` | `.\roo-deploy.ps1 -Deploy` |
| `diagnose-skeleton-cache.ps1` | `roo-diagnose.ps1` | `.\roo-diagnose.ps1 -Type cache` |
| `build-cache-direct.mjs` | `roo-cache.ps1` | `.\roo-cache.ps1 -Build` |

### 🚨 Actions requises pour la migration

1. **Mettre à jour les scripts CI/CD** :
   ```bash
   # Ancien
   ./scripts/run-tests.ps1
   
   # Nouveau
   ./scripts/consolidated/roo-tests.ps1 -Type unit
   ```

2. **Mettre à jour la documentation locale** :
   - Remplacer les références aux anciens scripts
   - Ajouter les nouvelles commandes dans les README

3. **Former l'équipe** :
   - Partager cette documentation
   - Organiser une session de démonstration

---

## 🛠️ Dépannage et FAQ

### ❌ Problèmes courants

**Q: Les scripts ne se lancent pas avec l'erreur "fichier non trouvé"**
```powershell
# Solution : Vérifier le répertoire courant
Set-Location (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
```

**Q: Les tests échouent avec "module non trouvé"**
```powershell
# Solution : Installer les dépendances
.\roo-deploy.ps1 -Install
```

**Q: Le cache ne se construit pas**
```powershell
# Solution : Forcer la reconstruction
.\roo-cache.ps1 -Build -Force
```

### 🔧 Diagnostic rapide

```powershell
# Diagnostic complet du système
.\roo-diagnose.ps1 -Type system -Verbose

# Validation du cache
.\roo-cache.ps1 -Validate

# Test des prérequis
.\roo-deploy.ps1 -Install -SkipPrereqs
```

---

## 📈 Avantages de la Consolidation

### ✅ **Pour les développeurs**

1. **Commandes simplifiées** : Une seule commande à mémoriser
2. **Paramètres unifiés** : Mêmes options sur tous les scripts
3. **Logging cohérent** : Format de sortie standardisé
4. **Documentation centralisée** : Un seul fichier à consulter

### ✅ **Pour la maintenance**

1. **Réduction du code** : 90% de lignes de code en moins
2. **Moins de bugs** : Logique centralisée et testée
3. **Mises à jour facilitées** : Un seul fichier à modifier
4. **Tests automatisés** : Validation intégrée

### ✅ **Pour l'écosystème**

1. **Intégration continue** : Scripts compatibles CI/CD
2. **Monitoring** : Métriques et rapports standardisés
3. **Extensibilité** : Architecture modulaire et évolutive

---

## 🪟 Crashpad — which tool answers which question (roo-extensions#5481)

The full page: [`../docs/CRASHPAD-EVIDENCE.md`](../docs/CRASHPAD-EVIDENCE.md).

Read-only instruments for the grey-screen differential. Run from this directory
with `node`; they never write to VS Code, never restart anything, never upload.
They read at most 256 KB per dump, so the cost stays local and bounded.

| Question | Tool | Command |
|----------|------|---------|
| What crashed on THIS seat, of which process type, with which VS Code / Electron / extension versions, and when? | `crashpad-dumps.mjs` | `node scripts/crashpad-dumps.mjs --json > report.json` |
| How do two SAVED reports differ — versions side by side, dumps by class, time ranges, unreadable inputs? | `crashpad-compare.mjs` | `node scripts/crashpad-compare.mjs --a reportA.json --b reportB.json` |
| Renderer, extension host and window logs (a renderer OOM can be silent there) | `read_vscode_logs` MCP tool | `(?i)` is NOT a flag of its regex engine: it is read as a literal with a warning — use `[Rr]enderer`-style classes |
| Available / committed memory and its system limit, memory per process, GPU counters, Windows events (boots, shutdowns, WER) | The **Maintenance** workspace probes | [Maintenance#633](https://github.com/jsboige/Maintenance/issues/633), [Maintenance#634](https://github.com/jsboige/Maintenance/issues/634) |

**Not in these two scripts**: memory, GPU and Windows events are out of this
slice. The Maintenance probes already collect them; do not build a second
instrument here.

### Save one report per seat

```bash
node scripts/crashpad-dumps.mjs --json > report-po-affected.json
# an ISO date, or YYYY-MM-DD (UTC midnight); --max-files caps the list, newest kept
node scripts/crashpad-dumps.mjs --since 2026-12-01 --json > report-po-control.json
```

`status: "measured"` means the directory was read, possibly with zero dump.
`status: "unmeasured"` means it was not. An unreadable or empty directory, a
file left out by `--since`, and a dump that could not be parsed are NOT
evidence of "no crash".

### Compare the two reports

```bash
node scripts/crashpad-compare.mjs --a report-po-affected.json --b report-po-control.json
node scripts/crashpad-compare.mjs --a report-po-affected.json --b report-po-control.json \
    --label-a po-affected --label-b po-control --json --out comparison.json
```

- The governing rule: **a value missing on one side prints `not measured`,
  never "no difference"**. A class absent from a MEASURED side is `0`; on an
  unmeasured side it is `not measured`. Versions of one kind are compared only
  when both sides measured a version of that kind.
- A capped list (`--max-files`) or a `--since` window is named on the side that
  carries it, and `collectedTheSameWay` turns false: a count difference may be a
  collection difference.
- Instants are compared in UTC only; each side also lists the local UTC offsets
  its dumps carried, so a two-seat comparison never shifts an instant.
- A difference is only a difference when both sides were counted exactly: a dump
  that could not be read makes the class counts lower bounds, so the delta is
  `not measured` and the reason is named.

### Exportability (criterion 4)

The comparison carries derived facts: no dump name, no reports directory, no
conversation text. A value taken from a dump is printed **only when it has a
known shape** — a class of the vocabulary, a version, an extension folder with
its version; any other value is **counted, never printed** (bounding or redacting
it would not be enough: a secret fits in 200 characters). The `publisher.name` of
an extension is copied from the dump: read that line before sharing a report. A
side that could not be read is named by its error code only. Home directories are
replaced with `<home>` for ANY user, in `\`, `/` and `%5C` forms, labels
included. Nothing on stderr ever echoes a
path. `--out` writes UTF-8 without BOM, never overwrites an existing file and
never targets an input. A saved comparison can be pasted into an issue; sharing
it stays a human decision.

The **raw inventory** produced by `crashpad-dumps.mjs --json` is NOT exportable:
it carries the annotations it read, including the `v8-oom-stack` one, which can
hold a file path or text shaped like a conversation. It stays on the seat.

### Exit codes

| Code | Meaning |
|------|---------|
| 0 | Comparison produced (a side may still be `not measured`) |
| 1 | An input file cannot be read, or an internal failure: nothing was compared |
| 2 | Usage error, a file that is not an inventory saved by `crashpad-dumps.mjs --json`, or `--out` that could not be written |

---

## 🚀 Évolutions Futures

### 📋 Roadmap prévue

1. **Phase 1** : Stabilisation des scripts actuels
2. **Phase 2** : Ajout des scripts d'analyse et de workflow
3. **Phase 3** : Interface web et monitoring
4. **Phase 4** : Intelligence artificielle pour les diagnostics

### 🛠️ Contribuer

Pour proposer des améliorations :

1. Créer une issue dans le projet
2. Décrire le cas d'usage et le problème
3. Proposer une solution avec exemples
4. Soumettre une pull request avec tests

---

## 📞 Support et Assistance

### 📚 Ressources

- **Documentation principale** : Ce fichier README.md
- **Configuration** : Fichiers dans `config/`
- **Exemples** : Scripts dans `consolidated/`

### 🆘 Obtenir de l'aide

```powershell
# Aide détaillée pour chaque script
.\roo-tests.ps1 -Help
.\roo-deploy.ps1 -Help
.\roo-diagnose.ps1 -Help
.\roo-cache.ps1 -Help
```

### 🐛 Signaler un problème

1. Exécuter avec `-Verbose` pour obtenir des détails
2. Consulter les logs générés dans les répertoires de sortie
3. Utiliser le diagnostic système : `.\roo-diagnose.ps1 -Type system`
4. Créer une issue avec les logs complets

---

## 📜 Licence et Maintenance

Ce projet est maintenu par l'équipe roo-state-manager et suit les principes de :

- **Simplicité** : Interfaces claires et minimales
- **Robustesse** : Gestion d'erreurs complète
- **Documentation** : Auto-documentation intégrée
- **Évolutivité** : Architecture modulaire

---

**Dernière mise à jour** : 06/11/2025  
**Version** : 1.0.0  
**Statut** : Production ✅