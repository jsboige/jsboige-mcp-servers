# Recensement des exclusions CI — `vitest.config.ci.ts`

**Dernier audit :** 2026-12-24 (jsboige/jsboige-mcp-servers#2276 — la dernière entrée déclarée du config unit, le glob `**/_archives/**`, sort après réparation de ses 8 fichiers : 249/249 verts sous `vitest.config.ci.ts` ; registre 8 / 8 justifiées)
**Audit précédent :** 2026-12-19 (roo-extensions#5343, résidu — les 3 entrées déclarées du config unit, héritées par la CI, entrent au registre : 11 / 11 justifiées)
**Audit précédent :** 2026-12-12 (roo-extensions#5343 — les 17 entrées déclarées du config CI auditées une à une : 9 no-op retirées, 8 justifiées)
**Dernière mesure :** 2026-12-24 (jsboige/jsboige-mcp-servers#2276 — glob `**/_archives/**` levé du config unit, 8 fichiers de test archivés exécutés sous `vitest.config.ci.ts` : 249 tests, 249 verts, 0 rouge)
**Jambe Windows :** 2026-12-13 (roo-extensions#5348 — job `roo-state-manager-windows` ; mesure : [§ POWERSHELL](#powershell--6-entrées-toutes-effectives-159-tests))
**Mesure canonique :** `node scripts/count-ci-exclusions.mjs` (script, jamais à la main)
**Drift-guard :** `tests/unit/ci-exclusion-drift-guard.test.ts` — échoue si le header du config dérive ou si une entrée ghost apparaît
**Garde de justification :** `tests/unit/ci-exclusion-justification.test.ts` — échoue si une exclusion déclarée (fichier, glob **ou** dossier) n'a pas sa ligne au [registre des justifications](#registre-des-justifications) (issue de traqueur + condition de retour), si un numéro d'issue n'est pas qualifié par son dépôt, ou si une ligne est périmée

---

## Mesures canoniques

| Mesure | Valeur (date de la mesure) | Méthode |
|---|---|---|
| **Entrées fichiers de test déclarées** | **8** (2026-12-12) — 12 avant | parse du tableau `exclude` du config |
| **Entrées glob/dossier déclarées** (toute racine : `tests/`, `src/`) | **0** (2026-12-12) — 5 avant | idem |
| **Entrées justifiées** (ligne au registre : issue + condition de retour) — config CI **et** entrées déclarées héritées du config unit | **8 / 8** (2026-12-24) — 9 / 9 le 2026-12-22, 11 / 11 le 2026-12-19, 8 / 8 le 2026-12-12, 0 / 17 avant | `node scripts/count-ci-exclusions.mjs --json`, champ `justification` |
| **Entrées qui excluent quelque chose** (le reste est no-op) | **7 sur 8** — 165 tests (2026-12-12) | entrées levées une à une (2 LIVE) et par lot (6 POWERSHELL), `vitest list --config vitest.config.ci.ts` avant/après |
| Entrées structurelles (node_modules/build/dist/backups) | 9 (2026-12-12) | idem — hygiène, pas des exclusions de tests |
| Fichiers effectivement non collectés en CI (vs run local) | **7** (2026-10-20) | `node scripts/count-ci-exclusions.mjs --collect` (diff `vitest list` unit vs CI) |
| Delta brut tests (`unit − ci`, lecture W1 ci-dessous) | **140** (2026-10-20) | idem — `vitest list` : unit=811, ci=806 |

**Pourquoi deux nombres.** Le compte *déclaré* ne change que quand on édite le config — c'est lui que le
drift-guard verrouille et que les docs citent. Le compte *effectif* (7 fichiers / 165 tests) dépend
aussi des patterns `include` et du contenu des fichiers (ex. `dashboard-llm-live` collecte 0 test sans
`LLM_LIVE_INTEGRATION=1`) : il dérive sans toucher au config, donc il n'est pas gardé et se mesure à la
demande via `--collect`. **Contrôle croisé (14e réactivation, mesuré)** : 8 − 7 = **1** fichier et
175 − 165 = **10** tests vs la mesure 13e, soit exactement l'entrée `stress-large-inbox` réactivée —
le config unit ne l'excluait pas, sa réactivation côté CI la fait collecter des deux côtés : ses 10
tests passent désormais **exécutés** en CI (plus de skip du tout, contrairement à `skepticism-protocol`
en 12e qui reste skipée hors parent). `vitest list` : unit=795, ci=788. **Suite CI complète sur la même
tête** : cf. historique 14e ci-dessous.
**Lecture W1 (2026-10-20, mesuré)** : le delta brut passe de 165 à **140** tests — mais cette
mesure est désormais **bidirectionnelle** : `unit − ci` mêle les 165 tests des 7 fichiers exclus
(— côté CI) et les **25 tests e2e** (17 error-handling + 8 workflow) collectés **seulement** côté
CI depuis l'include nominal W1 (+ côté CI). 165 − 25 = 140 ✓. Les 7 fichiers du delta effectif
sont inchangés ; le compte *déclaré* seul (8 + 0) est gardé par le drift-guard.

## Registre des justifications

**Lu par un test** (`tests/unit/ci-exclusion-justification.test.ts`, roo-extensions#5343) : chaque entrée déclarée
du tableau `exclude` du config CI **et** du config unit (celles-ci sont héritées par `mergeConfig`, donc en vigueur
en CI ; auditées depuis le 2026-12-19) — **fichier de test, glob ou dossier, sous `tests/` comme sous `src/`** — a **exactement une
ligne**, et chaque ligne porte une **issue de traqueur qualifiée par son dépôt** (`jsboige/roo-extensions#N` ou
`jsboige/jsboige-mcp-servers#N` : un numéro nu désigne deux objets différents selon le dépôt) et une **condition de
retour** — ce qui doit être vrai pour que l'exclusion disparaisse. Une exclusion ajoutée sans ligne, un numéro nu,
une condition vide ou « statu quo », une ligne périmée : la CI est rouge. Seules les entrées **structurelles**
(hygiène : `node_modules`, `build`, `dist`, `backups`) sont exemptes de ligne — une exclusion de dossier ou de glob
qui retire des fichiers collectés en est donc **une entrée déclarée comme une autre**, pas une entrée d'hygiène.

L'issue citée doit rester **ouverte** tant que l'entrée existe, et se fermer quand la condition de retour est
remplie. Le test ne lit pas GitHub : l'ouverture se contrôle à chaque audit
(`gh issue view N --repo <dépôt qualifié par la ligne> --json state`).

| Entrée | Issue de traqueur | Condition de retour |
|---|---|---|
| `src/services/__tests__/PowerShellExecutor.test.ts` | jsboige/roo-extensions#5348 | Le job `roo-state-manager-windows` (`windows-latest`) l'exécute vert sous `vitest.config.ci.windows.ts` ; l'entrée reste en vigueur sur le job Linux seul, et l'entrée comme cette ligne sont retirées quand le fichier passe sous `ubuntu-22.04`. |
| `tests/unit/services/PowerShellExecutor.test.ts` | jsboige/roo-extensions#5348 | Le job `roo-state-manager-windows` (`windows-latest`) l'exécute vert sous `vitest.config.ci.windows.ts` ; l'entrée reste en vigueur sur le job Linux seul, et l'entrée comme cette ligne sont retirées quand le fichier passe sous `ubuntu-22.04`. |
| `tests/unit/services/powershell-executor.test.ts` | jsboige/roo-extensions#5348 | Le job `roo-state-manager-windows` (`windows-latest`) l'exécute vert sous `vitest.config.ci.windows.ts` ; l'entrée reste en vigueur sur le job Linux seul, et l'entrée comme cette ligne sont retirées quand le fichier passe sous `ubuntu-22.04`. |
| `tests/unit/services/InventoryCollector.test.ts` | jsboige/roo-extensions#5348 | Le job `roo-state-manager-windows` (`windows-latest`) l'exécute vert sous `vitest.config.ci.windows.ts` ; l'entrée reste en vigueur sur le job Linux seul, et l'entrée comme cette ligne sont retirées quand le fichier passe sous `ubuntu-22.04`. |
| `tests/unit/services/InventoryCollectorWrapper.test.ts` | jsboige/roo-extensions#5348 | Le job `roo-state-manager-windows` (`windows-latest`) l'exécute vert sous `vitest.config.ci.windows.ts` ; l'entrée reste en vigueur sur le job Linux seul, et l'entrée comme cette ligne sont retirées quand le fichier passe sous `ubuntu-22.04`. |
| `src/tools/roosync/__tests__/inventory.integration.test.ts` | jsboige/roo-extensions#5348 | Le job `roo-state-manager-windows` (`windows-latest`) l'exécute vert sous `vitest.config.ci.windows.ts` ; l'entrée reste en vigueur sur le job Linux seul, et l'entrée comme cette ligne sont retirées quand le fichier passe sous `ubuntu-22.04`. |
| `src/services/__tests__/cascade-env-file.windows-acl.test.ts` | jsboige/roo-extensions#5876 (jambe Windows : roo-extensions#5348) | Le job `roo-state-manager-windows` (`windows-latest`) l'exécute vert sous `vitest.config.ci.windows.ts` — il pose une ACL Windows réelle (`icacls`) qu'un runner `ubuntu-22.04` ne peut ni poser ni relire ; l'entrée reste en vigueur sur le job Linux seul, et l'entrée comme cette ligne sont retirées quand le fichier passe sous `ubuntu-22.04`. |
| `src/tools/roosync/__tests__/dashboard-llm-live.integration.test.ts` | jsboige/roo-extensions#5349 | Décision du 2026-12-13 (option b) : opt-in manuel uniquement, commande au README du serveur. L'entrée devient inutile quand un nightly sur un siège qui héberge les services l'exécute avec `LLM_LIVE_INTEGRATION=1` (roo-extensions#5274), ou le fichier est retiré avec preuve de préservation. |
| `src/tools/search/__tests__/search-live.integration.test.ts` | jsboige/roo-extensions#5349 | Décision du 2026-12-13 (option b) : opt-in manuel uniquement, commande au README du serveur. L'entrée devient inutile quand un nightly sur un siège qui héberge les services exécute ses 6 tests contre Qdrant et le service d'embeddings (roo-extensions#5274). |

**Plus aucune ligne du config unit** (dernière sortie le 2026-12-24, jsboige/jsboige-mcp-servers#2276) : le glob
`**/_archives/**` — ajouté au registre le 2026-12-19 (roo-extensions#5343), quand il était la dernière entrée
déclarée du tableau `exclude` de `vitest.config.unit.ts`, héritée par la CI à travers `mergeConfig` — a quitté ce
tableau le 2026-12-24 après réparation des chemins d'import de ses 8 fichiers (249/249 verts sous
`vitest.config.ci.ts`, mesure en section ARCHIVES) ; sa ligne part avec lui. Les deux autres lignes du config unit
étaient sorties le 2026-12-22 (jsboige/jsboige-mcp-servers#2277) : `FileLockManager.simple` passe 14 sur 14
après le correctif de l'updater async de `updateJsonWithLock`, et `PresenceManager.integration` est retiré, ses cinq
scénarios étant couverts par `src/services/roosync/__tests__/PresenceManager.test.ts`. La garde continue de lire le
tableau du config unit (`parseUnitExclusions`) : il ne contient plus que des entrées d'hygiène, exemptes de ligne.
Le registre compte donc **8 lignes pour 8 entrées** (celles du config CI).

**Décision datée du 2026-12-13 (roo-extensions#5349, option b) — `dashboard-llm-live` et `search-live` :**
opt-in manuel uniquement ; les deux lignes ci-dessus portent la décision. Aucun workflow ni script de tâche planifiée des
deux dépôts ne les exécute (grep du même jour) ; les commandes et les variables requises sont au README du serveur
(« Live integration tests »). Le nightly qui les automatiserait reste porté par roo-extensions#5274 (même remède,
même siège) : tant qu'il n'existe pas, les deux entrées restent.

**Mesure du 2026-12-12, avant ce registre :** 17 entrées déclarées, 17 sans condition de retour ; 9 portaient un
numéro d'issue, tous fermés à cette date et aucun qualifié par son dépôt. Neuf entrées étaient des **no-op**
(hors `include` : lever l'exclusion ne collecte rien — `vitest list` identique sans elles) et ont été retirées.
`dashboard-llm-live` collecte 0 test sans son opt-in mais reste dans `include`, d'où sa ligne.

### Limites mesurées de la garde (2026-12-12 ; limite 1 levée le 2026-12-19)

1. **Le tableau `exclude` de `vitest.config.ci.ts` est couvert ; celui de `vitest.config.unit.ts` l'est depuis le
   2026-12-19** (roo-extensions#5343, résidu). Les `exclude` du config unit sont fusionnés par `mergeConfig` et sont
   donc **en vigueur en CI**. Limite mesurée le 2026-12-12 : **3 entrées** du config unit (`**/_archives/**`,
   `tests/unit/services/roosync/FileLockManager.simple.test.ts`,
   `tests/unit/services/roosync/PresenceManager.integration.test.ts`) retiraient **10 fichiers** que l'`include` seul
   collecterait (`vitest list` : include-only = 1032 fichiers, CI = 1014 ; les 18 fichiers perdus se répartissent en
   8 avec ligne — les entrées déclarées du config CI — et 10 sans ligne), sans ligne au registre. Levée le
   2026-12-19 : la garde lit aussi ce tableau (`parseUnitExclusions`) et compte ses entrées déclarées comme les
   autres (union sans doublon) ; les 3 ont leur ligne (traqueurs `jsboige/jsboige-mcp-servers#2276` et
   `jsboige/jsboige-mcp-servers#2277`), la mesure en les levant est dans chaque ligne. Les 3 lignes sont depuis
   sorties (2 le 2026-12-22 #2277, la dernière — `**/_archives/**` — le 2026-12-24 #2276) : le config unit ne
   déclare plus aucune entrée, la garde n'y trouve que de l'hygiène. Restent hors garde, par
   construction : les entrées d'**hygiène** du config unit (exemptées comme côté CI) et le contrôle ghost de ses
   entrées (le ghost lit le seul config CI : une entrée du config unit qui ne correspond à aucun fichier n'est pas
   signalée).
2. **La garde contrôle la FORME d'une ligne, pas la vérité de son fond.** Elle vérifie qu'une issue qualifiée est
   citée et qu'une condition de retour est écrite (ni placeholder, ni renvoi sans échéance, ni remplissage) ; elle ne
   lit ni GitHub, ni ne juge la condition elle-même.
3. **Le parseur échoue fermé** sur une construction qu'il ne sait pas lire : un élément spread (`...`) dans le
   tableau `exclude` lève une erreur au lieu d'être ignoré en silence.
4. **Formes refusées** (fail closed, à réécrire plutôt qu'à contourner) : un numéro d'issue non qualifié par son
   dépôt (`#5349`), un numéro nul (`roo-extensions#0`), le dépôt d'un autre owner (`someone-else/roo-extensions#1`),
   une sous-table `###` dans la section du registre, une ligne qui n'a pas exactement 3 cellules. Un `|` échappé
   (`\|`) dans une cellule est accepté.

## Historique de la dérive (avant #3322)

| Source | Claim | Verdict au 2026-08-31 |
|---|---|---|
| Header `vitest.config.ci.ts` | « 29 files excluded — 2026-03-14 (#699) » | périmé (>5 mois, 2 ghosts non détectés) |
| `.claude/rules/ci-guardrails.md` (parent) | « exclut 32 tests platform-dependants » | faux — mauvaise unité (tests ≠ fichiers) et mauvaise valeur |
| `mcps/internal/README.md` (2 emplacements) | « excludes 32 platform-dependent tests » | idem |
| `servers/roo-state-manager/README.md` | « 33 platform-dependent test files » | comptait 2 ghosts ; « platform-dependent » inexact (GDrive/live/stress ≠ plateforme) |

Alignement #3322 : toutes les sources citent désormais **« 31 fichiers de tests déclarés »** (unité :
entrées de fichiers déclarées dans le config CI). **#3549 (2026-09-09) :** `update-dashboard.integration.test.ts`
retiré avec son module (update v3-native, couvert en CI) → **30 entrées**. **#2639 (2026-10-03) :**
`get-status.smoke.test.ts` réactivé (réécriture #2639 : chaque scénario tourne sur un tmpdir
`ROOSYNC_SHARED_PATH` créé par le test — plus de dépendance GDrive réelle) → **29 entrées**. **#2639 (2026-10-03, 2e réactivation) :** `machines.smoke.test.ts` réactivé (même méthode : tmpdir `os.tmpdir()` remplaçant le chemin `/tmp` POSIX-only + contrat d'isolation) → **28 entrées**. **#2639 (2026-10-04, 3e réactivation) :** `send.smoke.test.ts` réactivé
(l'isolation tmpdir était déjà en place depuis la réécriture #564/#815 — l'exclusion blanket posée à sa
création `e514937d` était périmée ; ajout d'un contrat d'isolation explicite) → **27 entrées**.
**#2639 (2026-10-04, 4e réactivation) :** `storage-management.smoke.test.ts` réactivé (**isolation
mock-based**, écart documenté à la méthode tmpdir : les détecteurs scannent des chemins machine réels
via un cache global 5 min sans routage env — pattern CI établi `baseline.test.ts` #2967 ; fraîcheur #564
préservée sur état mock) → **26 entrées**. **#2639 (2026-10-04, 5e réactivation) :**
`list-diffs.smoke.test.ts` réactivé (isolation tmpdir déjà en place — baseline + inventaires écrits
dans le tmpdir, `ROOSYNC_SHARED_PATH` routé, cleanup ENOTEMPTY-retry ; contrat d'isolation ajouté,
écriture de fichier debug permanente retirée) → **25 entrées**.
**#2639 (2026-10-04, 6e réactivation — audit des 8 entrées restantes) :** les 8 entrées ont été
**mesurées une par une**, en levant l'exclusion et en exécutant le fichier sous `vitest.config.ci.ts`
(la config qui fait autorité — pas `vitest.config.ts`, dont le verdict diffère). **2 réactivées** :
`baseline.integration.test.ts` (12/12) et `diagnose.integration.test.ts` (23/23) — elles routent
`ROOSYNC_SHARED_PATH` vers un tmpdir **`mkdtemp(os.tmpdir())` monté en `beforeAll`** (racine hors
arbre du dépôt ; `baseline.integration` l'avait déjà, `diagnose.integration` l'a reçue du fix #1355
— le census disait « déjà … en `beforeEach` », inexact des deux côtés), ne portent **aucune**
référence APPDATA/GDrive/chemin Windows (grep
`APPDATA|process.platform|win32|C:\|G:\|RooStorageDetector|globalStorage` → **0 hit** sur les deux, et
sur **11 des 12** `*.integration.test.ts` de `src/tools/roosync/__tests__/` — le 12ᵉ,
`mcp-management.integration.test.ts`, est le seul à toucher `process.env.APPDATA` et il **n'est pas
exclu`) et créent elles-mêmes leurs répertoires de fixture (hors arbre du dépôt, via `mkdtemp`) :
l'exclusion blanket du 2026-07-26 était périmée, même classe que les SMOKE.
**Les 6 autres restent exclues, chacune pour une raison MESURÉE** (section dédiée ci-dessous) — la
catégorie « APPDATA/GDRIVE » ne décrivait correctement **aucune** des trois qui y figuraient →
**23 entrées**. **#2639 (2026-10-05, 7e réactivation) :** `decision.integration.test.ts` réactivé —
le fichier `D` de 0 octet du CWD était un **flux ADS NTFS** : le nom de backup pré-fix conservait le
`:` du lecteur (`D:_dev_…json` = flux porté par un fichier de base `D`), et le `copyFileSync(…, 'D')`
du restore copiait ce `D` vide dans le CWD (root-cause #1358 : nom déterministe, restauration pilotée
par manifeste). Mesuré 28/28 verts sous config CI sur Windows — la plateforme **native** du flux ADS,
donc le cas défavorable — sans aucun `D` avant ni après → **22 entrées**. (**Suivi #603 P3, 2026-10-18 :**
`decision.integration.test.ts` **supprimé** avec le pipeline decision — usage nul mesuré sur toutes les
jambes ; le compte d'exclusions ne bouge pas, le fichier n'y figurait plus depuis cette réactivation.)
**#2639 (2026-10-05, 8e réactivation) :**
`config.integration.test.ts` réactivé — l'unique rouge (`apply_profile` « profile not found ») tenait à
ce que la branche source-locale résout `model-configs.json` via **`InventoryService`** (inventaire frais
de la machine réelle), pas via le `getSharedStatePath` mocké : vert **par accident** sur les machines
qui ont le fichier, rouge une branche plus tôt ailleurs. Correctif : inventaire épinglé sur le tmpdir
(spy prototype) + fixture `model-configs.json` + racine fixtures déplacée **hors arbre** (`mkdtemp`,
classe #1355) — rouge d'abord puis 41/41 mesurés sous config CI → **21 entrées**. **#2639 (2026-10-05, 9e réactivation) :**
`tests/unit/tools/roosync/baseline.test.ts` réactivé — entrée **mal catégorisée** dès l'origine (tests de
schéma purs, zéro référence APPDATA/GDrive). Les 2 rouges passaient au schéma vivant exactement ce
qu'il refuse depuis **#4001** : des sources `baseline-v*` (tags Git), rejetées car restore-from-tag non
supporté (#2983 — le contenu baseline vit sur GDrive). Tests réalignés sur des chemins
`sync-config.ref.backup.*` + un nouveau cas **assertant le rejet** `baseline-v*` (21 tests) → **20 entrées**.
**#2639 (2026-10-05, 10e réactivation) :** `compare-config.integration.test.ts` réactivé — les 3 rouges
partageaient **une seule cause racine, mal diagnostiquée par la tranche 6**. Ce n'était pas un comptage
attrapé par la sous-chaîne `manquante` : la fixture roster #833 (`remote-machine,test-machine`) datait de
l'ère où `checkRosterPartitionDrift()` référençait le **dashboard**. Le check prend désormais le
**registre vivant** (`.machine-registry.json`, écrit dans le shared path au runtime — ici `test-machine`
seul) et ne retombe sur le dashboard que s'il manque (`compare-config.ts` l.1978-1987) → mismatch de
**taille 2 vs 1** → CRITICAL, dépendant de l'état. Resserrer le filtre (`path.startsWith('env.')` +
`severity`) **n'aurait rien corrigé** : le diff de drift EST `env.*` + CRITICAL, donc *dans* le prédicat
proposé. Correctif réel = aligner la fixture roster sur la référence registre (1 ligne) ; le drift émet
alors le signal INFO « consistant » que les tests assertent déjà — rouge d'abord 3/39 puis **39/39**
mesurés sous config CI → **19 entrées**. **#2639 (2026-10-05, 11e réactivation) :**
`refresh-dashboard.integration.test.ts` réactivé — deuxième correction de diagnostic consécutive.
L'entrée était étiquetée « dépendance plateforme dure, shell vers `pwsh` » : **faux**. Mesure en
clone **standalone** (la condition CI : aucun `CLAUDE.md` ancêtre, donc aucun dépôt parent) :
**13/13 rouges**, et la commande fautive le dit elle-même —
`pwsh … "& '<submodule>/servers/roo-state-manager/scripts/roosync/generate-mcp-dashboard.ps1'"`,
c'est-à-dire `pwsh` **exécuté** sur un **chemin de script inexistant**. Le shell n'est pas le
problème, l'artefact du **dépôt parent** l'est (`findRooExtensionsRoot()` l.23-46 retombe sur
`process.cwd()`). Correctif = mocker la **seule** frontière extérieure (`child_process.exec`,
l.114-119) en reproduisant le **contrat du script** (création de l'outputDir, écriture de
`mcp-dashboard.md`, stdout `Fichier: <chemin>`) : plus de `pwsh`, plus de dépôt parent. Le fichier
passe de 13 à **16 tests** (3 ajoutés : construction de la commande, échec du shell emballé, stdout
sans marqueur) et les métriques sont désormais assertées **exactes** (avant : `expect.any(Number)`),
ce que la fixture rend possible — mutation `✅`→`❌` dans le prédicat des métriques tuée par
exactement 1 test. Mesuré : 13/13 rouges standalone avant, **16/16 verts** après → **18 entrées**.
**#2639 (2026-10-05, 12e réactivation) :** `skepticism-protocol.test.ts` réactivé — **la dernière
entrée PARENT_REPO**. Ses 13 tests validaient le format de la règle du parent via
`resolve(__dirname, 7×'..')` : en checkout submodule autonome, le chemin clampe à la racine du lecteur
(`D:\.claude\rules\…` mesuré) → ENOENT, **13/13 rouges** (mesuré). Correctif = **détection explicite
du parent** (remontée jusqu'au répertoire portant à la fois `CLAUDE.md` et `mcps/` — même walk que
`findRooExtensionsRoot`) + `describe.skipIf` quand il est absent. Choix assumé : pas de fixture (une
copie vendue dans le submod testerait la copie, pas la règle — tautologie). Les 13 tests **tournent**
là où les fichiers vivent (dev imbriqué et **CI parent**, qui checkoute le submod dans `mcps/` — le
garde-fou de format redevient automatique précisément là) et se **skipent proprement** en CI submodule
autonome, jamais un rouge d'environnement. Mesuré : 13/13 rouges standalone avant ; 13 skipés / 0 échec
standalone après (config CI) ; **13/13 verts** dans le checkout parent (config locale, même instrument
que le rouge d'abord) → **17 entrées**, effectif **8 fichiers / 175 tests**.
**#2639 (2026-10-05, 13e passe — hygiène + 3 réactivations) :** les **8 entrées no-op** retirées du
config CI (5 doublons du config unit — le merge `mergeConfig` **concatène** les excludes, la
re-liste n'excluait rien de plus ; 2 fichiers `tests/integration` hors `include` ; 1 doublon du glob
`**/_archives/**` du config unit). **3 réactivations dans la foulée** (retrait du config unit, le
vrai locus) : `parent-child-validation` (6 tests), `skeleton-cache-reconstruction` (6) et
`workspace-filtering-diagnosis` (3) — verdict mesuré sous `vitest.config.ci.ts` : **15/15 verts**,
l'exclusion datait d'avant les réécritures. `FileLockManager.simple` et `PresenceManager.integration`
restent exclues **au config unit** (raison #307 proper-lockfile/threads — documentée là) →
**9 entrées** CI déclarées. **Mesures** : suite CI complète sur la tête — **787 fichiers passés +
4 skipés (791), 14 996 tests passés + 45 skipés (15 044 collectés), 0 échec** (delta vs tête 12e :
+3 fichiers, +15 tests — exactement les 3 réactivations) ; drift-guard 4/4. **Note de lecture** : le
delta *effectif* (`--collect`, 8 fichiers / 175 tests) est **inchangé** — les 3 fichiers sont
désormais collectés **des deux côtés** (ils sortent de l'ensemble exclu, pas du delta unit-vs-CI) ;
c'est la suite exécutée, pas le delta, qui porte la preuve des réactivations.
**Post-scriptum CI ubuntu (fix 2026-10-06)** : premier passage du fichier réactivé sur runner Linux →
1 test rouge (`devrait normaliser correctement les chemins de workspace`) — `path.normalize` sur POSIX
ne replie pas les backslashes alors que la prod (`build-skeleton-cache.tool.ts:381-382`) porte exactement
cette sémantique win32 : test fidèle, non portable. Gate `it.skipIf(process.platform !== 'win32')` posé
sur **ce cas seul** (mesuré 15/15 en local win32 ; les 5 autres tests du fichier restent actifs en CI ;
**aucun retour d'exclusion — le compte 9 tient à cette passe**, l'adjudicateur est le runner ubuntu de cette PR).
**#2639 (2026-10-05, 14e réactivation — grain 4) :**
`stress-large-inbox.test.ts` réactivé — **seuils proportionnels au matériel** : chaque run
calibre un micro-benchmark I/O de la même forme de charge que les tests (écriture puis relecture
de 200 petits JSON en `mkdtemp`, référence 550 ms mesurée sur po-2027) et multiplie les 5 seuils
de timing par le facteur obtenu, **clampé [1, 5]** (une machine rapide ne gagne pas de seuil
resserré ; au-delà de 5× plus lent c'est une régression, pas du matériel). La fixture quitte
l'arbre du dépôt (`src/__test-data__/` → `mkdtemp`) et le cleanup devient best-effort. Mesuré :
**10/10 verts** sous config CI (5,3 s, facteur 1 en local) — la CI submodule (ubuntu, I/O plus
lente) exerce le facteur > 1 au premier run → **8 entrées**. **Mesures** : suite CI complète sur la tête — **788 fichiers passés +
4 skipés (792), 15 006 tests passés + 45 skipés + 3 todo (15 054), 0 échec** (delta vs tête 13e :
+1 fichier, +10 tests — exactement cette réactivation) ; drift-guard 4/4. **Épisode RPC vitest
(mesuré, qualifié ambient)** : les runs de suite complète sur Windows local rendaient parfois
« [vitest-worker]: Timeout calling onTaskUpdate » (exit 0/1, tests 100 % verts). Attribution au
fichier ÉCARTÉE : timeout birpc de 60 s alors que ce fichier ne porte aucun bloc synchrone de
60 s (max ~2 s) ; des rendements `setImmediate` dans les générateurs (posés, conservés — hygiène)
n'ont rien changé ; le même timeout est apparu sur la tête 13e SANS ce fichier (2e run A/B) —
flake RPC vitest-Windows corrélé à la charge (précédents deftai/directive#2546, vitest#8164).
Adjudicateur : la CI ubuntu (verte à cette échelle en 12e/13e).
**Note de lecture** : le delta *effectif* (`--collect`) passe de 8 fichiers / 175 tests (13e) à
**7 fichiers / 165 tests** — le config unit n'excluait pas ce fichier, sa réactivation côté CI le
fait collecter des deux côtés (contrôle croisé 14e en tête de document) ; le fichier est désormais
**exécuté** en CI, pas collecté-skipé.
**#2639 (2026-10-20, W1 — e2e error-handling + workflow entrent en CI) :** la levée de l'exclusion
s'est faite en **deux gestes**, le premier seul étant insuffisant — c'est la découverte de la passe.
(1) Le glob blanket `tests/e2e/**` est remplacé par **6 entrées nominales** (4 fichiers + 2 globs)
pour les seuls fichiers restants → 12 entrées fichiers + 5 globs déclarés. (2) **L'include du
config unit (`tests/unit/**` + `src/**/__tests__/**`) ne couvre pas `tests/e2e/`** : lever
l'exclusion n'aurait jamais collecté les 2 fichiers réparés au lot 2 (ms#1458) — ils sont donc
**ajoutés nominalement à l'include du config CI** (`mergeConfig` concatène les `include` comme les
`exclude`). Mesuré sous `vitest.config.ci.ts` : drift-guard 9/9, `roosync-error-handling` 17/17,
`roosync-workflow` 8/8 ; suite CI complète : 15 199 passés + 44 skipés + 3 todo, **2 échecs dans
`backfill-channel-attachments.test.ts` — préexistants et étrangers à W1** (passe sur le checkout
principal et en CI ubuntu ; reproduits à l'identique sur la tête du retrait `011841c2` **sans les
changements W1**, stash posé pour la preuve ; déjà documentés hors-lot-2 au cycle précédent).
Les 6 nouvelles entrées nominales conservent le **statu quo** pour les fichiers qu'elles couvrent
(couverts par le blanket avant, nommés après) — leur réactivation est le sujet des rangs suivants
de #2639.
**2026-12-22 (jsboige/jsboige-mcp-servers#2277 — les 2 dernières entrées nommées du config unit sortent) :**
`FileLockManager.simple.test.ts` réactivé — l'updater de `updateJsonWithLock` est typé
`(data: T | undefined) => T | Promise<T>` et **awaité avant la rotation des backups** (avant, un updater
`async` compilait avec `T` inféré comme `Promise` et le fichier était écrit `JSON.stringify(<Promise>)`,
soit `{}` : contenu silencieusement détruit) ; un updater qui rejette laisse le fichier intact et retourne
`{ success: false, error }`. Mesuré : **14/14 verts** sous `vitest.config.ci.ts` (le rouge
`should handle concurrent operations with delays` passait un updater async). `PresenceManager.integration.test.ts`
**retiré** avec son setup `tests/setup/presence.setup.js` (seul importateur) — PresenceManager n'écrit plus sur
disque depuis roo-extensions#2121 phase 2.1 (délégation à `HeartbeatService`, en mémoire) ; ses 5 scénarios
sont couverts par `src/services/roosync/__tests__/PresenceManager.test.ts`, qui reçoit les 2 assertions sans
contrepartie (`conflictDetected === false` dans `updatePresence`, et « n'écrit rien sous sharedPath » sur un
vrai répertoire temporaire). → **1 entrée héritée** du config unit (`**/_archives/**`), **9 lignes au registre
pour 9 entrées** (8 du config CI + 1 héritée).

**2026-12-24 (jsboige/jsboige-mcp-servers#2276 — la dernière entrée héritée sort) :** le glob `**/_archives/**`
quitte le tableau `exclude` du config unit. Ses 8 fichiers de test archivés passent tous sous
`vitest.config.ci.ts` après réparation des chemins d'import (détail : section ARCHIVES) : **8 fichiers, 249 tests,
249 verts, 0 rouge**, aucune attente modifiée, aucun fichier supprimé, déplacé ou renommé. → **0 entrée héritée** du
config unit, **8 lignes au registre pour 8 entrées** (celles du config CI). Les 8 fichiers sont collectés des deux
côtés (unit et CI) ; les autres répertoires `_archives` restent hors `include`. Garde de justification et
drift-guard verts (`node scripts/count-ci-exclusions.mjs` : 9 fichiers + 0 glob, 0 héritée, 9/9 justifiées, 0 ligne
périmée).

---

## Les 9 entrées fichiers de test

### POWERSHELL — 6 entrées, toutes effectives (159 tests)

Le job Linux tourne sur `ubuntu-22.04` ; ces tests requièrent Windows PowerShell / APPDATA. Mesuré le
2026-12-12 : lever les 6 entrées ajoute 159 tests au job Linux.

**Exécution automatisée depuis le 2026-12-13 (roo-extensions#5348, option a)** : le job
`roo-state-manager-windows` (`.github/workflows/ci.yml`, `windows-latest`) exécute ces 6 fichiers et eux
seuls, sous `vitest.config.ci.windows.ts` — la config CI (mêmes `setupFiles`, même environnement), avec
l'`include` limité à cette liste (`scripts/windows-only-tests.mjs`) et l'exclusion de ces 6 fichiers levée
pour ce job seul. Son `exclude` ne garde que l'hygiène (le classificateur de ce censier décide) : aucune
exclusion déclarée du config CI ni du config unit n'est héritée, sans quoi un glob qui matcherait un fichier
de la liste réduirait la jambe en silence. Les entrées restent donc au tableau `exclude` du job Linux ; la liste, le tableau, le
registre et le job sont liés par la garde `Windows job guard` de
`tests/unit/ci-exclusion-justification.test.ts`. Le contrôle d'exécution manuel entre deux runs
(roo-extensions#4194 point 3, arbitrage ai-01 du 14/10) est doublé d'un contrôle automatisé, pas retiré :
l'arbitrage du 14/10 écartait une passe locale périodique, pas un job de CI.

**Premier tir sur `windows-latest`** (run
[49135720340](https://github.com/jsboige/jsboige-mcp-servers/actions/runs/49135720340), job `151148889477`,
2026-12-13, image « Microsoft Windows Server 2025 ») : job vert en 88 s (16:46:27Z → 16:47:55Z) — checkout
10 s, Node 8 s, `npm ci` 38 s, build core 3 s, build roo-state-manager 19 s, tests 5 s (vitest : 6 fichiers,
`Test Files 6 passed (6)`, `Tests 159 passed (159)`, `Duration 2.82s`). Les 6 fichiers passent avec, dans
l'ordre du tableau ci-dessous, 29 / 65 / 21 / 28 / 3 / 13 tests. Le job Linux du même run dure 436 s
(16:49:07Z → 16:56:23Z) : il a démarré après la fin de la jambe Windows, donc ce run n'a pas allongé le
workflow — ce qui vaut tant que les runners ne sont pas le goulot, pas en général.

| Entrée | Tests | Datée |
|---|---|---|
| `src/services/__tests__/PowerShellExecutor.test.ts` | 29 | non |
| `tests/unit/services/PowerShellExecutor.test.ts` | 65 | non |
| `tests/unit/services/powershell-executor.test.ts` | 21 | non |
| `tests/unit/services/InventoryCollector.test.ts` | 28 | non |
| `tests/unit/services/InventoryCollectorWrapper.test.ts` | 3 | non |
| `src/tools/roosync/__tests__/inventory.integration.test.ts` | 13 | non |

### WINDOWS ACL — 1 entrée (#5876)

`src/services/__tests__/cascade-env-file.windows-acl.test.ts` pose une ACL Windows RÉELLE (`icacls
/inheritance:r` + `/grant:r`) sur un `.env` temporaire, écrit par le chemin atomique, et relit les
droits du fichier final : ils doivent être inchangés. Un runner `ubuntu-22.04` ne peut ni poser
une DACL ni la relire — l'entrée est donc levée sur la jambe Windows seule
(`vitest.config.ci.windows.ts`), comme les 6 fichiers PowerShell. Le témoin du correctif est la
contre-mesure : sur le code d'avant #5876, ce test est ROUGE (les droits de la cible sont
remplacés par ceux du dossier).

### SMOKE — 0 entrée (toutes réactivées, #2639)

Les 5 anciennes exclusions smoke dépendaient de l'état réel GDrive/RooSync partagé (production) —
l'isolation de chaque fichier a été rétablie ou constatée déjà en place, une par une.

*(`get-status.smoke.test.ts` réactivé en CI le 2026-10-03 (#2639) : la réécriture tourne chaque
scénario sur un tmpdir `ROOSYNC_SHARED_PATH` créé par le test — 11/11 vérifiés sous config CI.
`machines.smoke.test.ts` réactivé le même jour, même méthode — tmpdir `os.tmpdir()` + contrat
d'isolation, 4/4 vérifiés sous config CI. `send.smoke.test.ts` réactivé le 2026-10-04 : isolation
tmpdir déjà en place (réécriture #564/#815, l'exclusion blanket de sa création était périmée),
contrat d'isolation ajouté — 4/4 vérifiés sous config CI. `storage-management.smoke.test.ts` réactivé
le 2026-10-04 : isolation **mock-based** — les détecteurs ne routent pas par env, les mocks
`baseline.test.ts` #2967 font tourner la fraîcheur #564 sur état mock — 4/4 vérifiés sous config CI.
`list-diffs.smoke.test.ts` réactivé le 2026-10-04, même classe que send : isolation tmpdir déjà en
place (baseline + inventaires écrits dans le tmpdir, `ROOSYNC_SHARED_PATH` routé, `SHARED_STATE_PATH`
supprimé en beforeEach, cleanup ENOTEMPTY-retry), contrat d'isolation ajouté, écriture de fichier
debug permanente retirée — 4/4 vérifiés sous config CI.)*

Plus aucune entrée : les cinq fichiers smoke tournent sous config CI.

### État-dépendant / opt-in — 1 entrée

Cette entrée **ne dépend pas de GDrive** : le libellé de section « APPDATA/GDRIVE » ne la décrivait
pas. Elle porte sa raison propre, **mesurée le 2026-10-04** (#2639, tranche 6) en levant son
exclusion et en exécutant le fichier **sous `vitest.config.ci.ts`** — la config qui fait autorité
(le verdict sous `vitest.config.ts` diffère et ne vaut pas).
*(`decision.integration`, `config.integration`, `baseline.test`, `compare-config.integration` puis
`refresh-dashboard.integration` ont quitté cette section le 2026-10-05 — 7e-11e réactivations #2639,
voir historique.)*

| Entrée | Tests | Raison mesurée |
|---|---|---|
| `src/tools/roosync/__tests__/dashboard-llm-live.integration.test.ts` | 0 (no-op) | Opt-in via `LLM_LIVE_INTEGRATION=1` (repro 502 #1578) — 0 test collecté sans la variable ; exclusion déclarative, **sans effet** sur le delta. |

**Traqueur depuis le 2026-12-12 :** roo-extensions#5349 (nightly documenté ou décision datée). Le « #1578 » de la
raison n'est pas qualifié par son dépôt et n'a pas été résolu à cette date : ni roo-extensions#1578 (nettoyage d'un
worktree orphelin) ni mcp-servers#1578 (transport HTTP du démon) ne portent cette repro.

**Décision du 2026-12-13 :** opt-in manuel uniquement (option b) — la commande est au README du serveur, la condition de
retour au registre des justifications. Le fichier n'a pas été exécuté à cette date : il dépense des jetons réels, et la
décision ne dépend pas de son verdict.

**Correction de diagnostic (11e réactivation).** `refresh-dashboard.integration.test.ts` figurait
ici comme « **plateforme dure** … seule entrée dont le label "platform-dependent" était exact ».
**C'est faux, et mesuré faux** : `pwsh` n'est pas en cause — il s'exécute (Windows local *et*
runner ubuntu). Ce qui manque est le **script du dépôt parent**
(`scripts/roosync/generate-mcp-dashboard.ps1`). `findRooExtensionsRoot()`
(`refresh-dashboard.ts` l.23-46) remonte l'arbre à la recherche d'un `CLAUDE.md` ; dans un
checkout **submodule autonome** (la CI) il n'en trouve aucun, retombe sur `process.cwd()`
(= `servers/roo-state-manager`) et vise donc un script inexistant. Rouge d'abord mesuré en clone
standalone : **13/13** `Command failed: pwsh …\roo-state-manager\scripts\roosync\generate-mcp-dashboard.ps1`.
**Classe réelle = PARENT_REPO** (même famille que `skepticism-protocol`), pas plateforme —
la plateforme est un faux prédicat : un checkout Windows *standalone* échouerait à l'identique.

**Constat transversal.** Les 7 fichiers d'intégration roosync ne référencent **aucun** chemin Windows
ni GDrive en propre : la catégorie « APPDATA/GDRIVE » héritée du 2026-07-26 décrivait une dépendance
**indirecte** qui n'existe plus après les réécritures #564/#815. C'est elle qui avait aussi masqué le
caractère périmé de **7 exclusions** (les 5 SMOKE des tranches 3-5 et les 2 intégrations réactivées
ici) : le label de section a été renommé d'après les raisons **mesurées**, et non conservé par inertie.

### Inherited (doublons du config unit / hors include) — 0 entrée (13e passe, #2639)

*(Les 7 doublons no-op ont été retirés du config CI le 2026-10-05 : le merge **concatène** les
excludes du config unit, la re-liste n'excluait rien de plus. Les 2 fichiers `tests/integration`
restent hors `include` (jamais collectés, aucune entrée nécessaire). **3 des 5 fichiers exclues au
config unit ont été réactivées** — retrait du config unit aussi, verdict 15/15 verts sous config CI
(voir historique 13e passe). `FileLockManager.simple` et `PresenceManager.integration` restent
exclues au config unit, raison #307 proper-lockfile/threads documentée à cet endroit.)*

**Sorties le 2026-12-22 (jsboige/jsboige-mcp-servers#2277)** — `FileLockManager.simple.test.ts` est réactivé,
`PresenceManager.integration.test.ts` est retiré ; cause, correctif et couverture : entrée du 2026-12-22 de l'historique
ci-dessus.

**Mesure du 2026-12-19 (roo-extensions#5343, résidu)** — les 2 entrées levées sous `vitest.config.ci.ts` :
`FileLockManager.simple.test.ts` 14 tests, 13 verts, 1 rouge (`should handle concurrent operations with delays`,
`expected undefined to be 5`, l.248) ; `PresenceManager.integration.test.ts` 5 tests, 5 rouges (`Cannot read
properties of undefined (reading 'registerHeartbeat')`, `src/services/roosync/PresenceManager.ts:100`). Les deux ont
leur ligne au registre depuis cette date — traqueur : jsboige/jsboige-mcp-servers#2277.

### ARCHIVES — 0 entrée fichier (13e passe, #2639)

*(L'entrée `BaselineService.ci-excluded.test.ts` était un doublon du glob `**/_archives/**` du
config unit — retirée ; le fichier reste couvert par le glob, superseded par la version
`src/services/__tests__` (#1143).)*

**Mesure du 2026-12-19 (roo-extensions#5343, résidu)** — le glob `**/_archives/**` du config unit couvre 8 fichiers
de test archivés : 4 sous `src/services/__tests__/_archives/`, 4 sous `tests/unit/services/_archives/`. Levé sous
`vitest.config.ci.ts` : **7 ne se chargent pas** (`Cannot find module`) — les 4 de `src/services/__tests__/_archives/`
importent le module à son ancien emplacement (`../X.js` : déplacé vers `src/services/_archives/` par `056a8db8b`) ;
sous `tests/unit/services/_archives/`, `SmartCleanerService` et `TwoLevelProcessingOrchestrator` visent le mauvais
dossier à une profondeur fausse, `BaselineService.ci-excluded` une profondeur trop courte — et **1 passe**
(`EnrichContentClassifier.test.ts`, 90 tests). Le glob a sa ligne au registre depuis cette date — traqueur :
jsboige/jsboige-mcp-servers#2276.

**Mesure du 2026-12-24 (jsboige/jsboige-mcp-servers#2276) — glob levé, 8/8 fichiers verts.** Aucun fichier
supprimé, déplacé ou renommé. Dans les tests : imports des modules déplacés vers `src/services/_archives/`
(`../../_archives/X.js` depuis `src/services/__tests__/_archives/`, `../../../../src/services/_archives/X.js`
depuis `tests/unit/services/_archives/`) et profondeurs fausses (`BaselineService.ci-excluded` :
`../../../../src/...`). Dans une seule source archivée, `TwoLevelProcessingOrchestrator.ts` (hors `tsc`), les trois
imports que le déplacement avait cassés sont corrigés ; ses deux fichiers de test chargent désormais les vrais
modules et n'ont plus de doublure pour les énumérations ni pour `StateManagerError`. Exécutés sous
`vitest.config.ci.ts` après `npm run build` : **8 fichiers, 249 tests, 249 verts, 0 rouge**
(10 + 14 + 47 + 14 côté `src/services/__tests__/_archives/`, 16 + 90 + 23 + 35 côté
`tests/unit/services/_archives/`). Les autres répertoires `_archives` (`tests/integration/`, `tests/performance/`,
`_archives/` racine) restent hors `include`, jamais collectés. Aucune attente de test n'a été modifiée.

### PARENT_REPO — 0 entrée (dernière réactivée, #2639 12e)

*(`skepticism-protocol.test.ts` réactivé le 2026-10-05 : détection du parent par remontée
`CLAUDE.md`+`mcps/` + `skipIf` standalone — les 13 tests s'exécutent en dev imbriqué et en **CI
parent** (le submod y est checkouté dans `mcps/`, donc le parent est présent), se skipent en CI
submodule autonome. La famille PARENT_REPO n'a plus **aucune** entrée déclarée :
`refresh-dashboard` l'a quittée par mock de frontière shell (11e), `skepticism-protocol` par skip
conditionnel (12e).)*

### LIVE SERVICES — 1 entrée, effective (6 tests)

| Entrée | Tests | Raison |
|---|---|---|
| `src/tools/search/__tests__/search-live.integration.test.ts` | 6 | requiert Qdrant + service d'embeddings vivants |

**Traqueur depuis le 2026-12-12 :** roo-extensions#5349 (nightly documenté ou décision datée). Mesure du même jour :
0 test collecté avec l'entrée, 6 en la levant.

**Décision du 2026-12-13 :** opt-in manuel uniquement (option b), commande au README du serveur. Mesure du même jour depuis
myia-po-2027, hors config CI, contre Qdrant et le service d'embeddings réels : 6 tests collectés, 6 verts, 11,8 s.

### STRESS — 0 entrée (réactivée, #2639 14e — grain 4)

*(`stress-large-inbox.test.ts` réactivé le 2026-10-05 : seuils de timing **proportionnels au
matériel** — micro-benchmark de calibration I/O de la même forme de charge (référence 550 ms),
facteur clampé [1, 5] — plus fixture `mkdtemp` hors arbre et cleanup best-effort. 10/10 verts
mesurés sous config CI en local ; la CI submodule (ubuntu) exerce le facteur > 1.)*

### E2E — 0 entrée (retirées le 2026-12-12, roo-extensions#5343)

Jusqu'au 2026-12-12, 4 fichiers et 2 globs de `tests/e2e/` figuraient au tableau `exclude` (« statu quo » W1) :
`roosync-compare-validate-apply`, `roosync-conflict-management`, `roosync-conflict-resolution`, `synthesis.e2e`,
`tests/e2e/scenarios/**`, `tests/e2e/manual-test-storage/**`. **Ils n'excluaient rien** : hors `include` (unitaire
+ 2 fichiers nominaux), un fichier n'est jamais collecté, exclusion ou pas. Mesure : `vitest list --config
vitest.config.ci.ts` sur `tests/e2e`, identique avec les 6 entrées neutralisées (25 tests, les 2 fichiers réparés).
Un e2e réparé entre en CI par `include`, jamais en levant une exclusion.

Les 2 fichiers réparés du lot 2 (`roosync-error-handling`, 17 tests ; `roosync-workflow`, 8 tests)
ne sont **plus exclus** et tournent désormais en CI (include nominal du config CI — voir historique W1).

**Total déclaré : 6+0+1+0+0+0+1+0+0 = 8 fichiers (+0 glob/dossier) · qui excluent quelque chose : 7 fichiers / 165 tests (mesuré le 2026-12-12)**

**Hors de ce total, héritées du `vitest.config.unit.ts` : 0 entrée** (depuis le 2026-12-24, #2276 — le glob
`**/_archives/**`, dernière entrée héritée, est sorti après que ses 8 fichiers sont passés 249/249 sous
`vitest.config.ci.ts` ; voir section ARCHIVES et registre). **Historique** — elle était en vigueur sur le job
Linux par `mergeConfig`, au registre depuis le 2026-12-19 (section « Registre des justifications ») :
`**/_archives/**` (8 fichiers archivés : 7 ne se chargent pas, 1 passe — 90 tests ; traqueur :
jsboige/jsboige-mcp-servers#2276). **Mesure du 2026-12-19 (historique)** — les 3 entrées alors présentes, levées
ensemble sous `vitest.config.ci.ts` : **10 fichiers, 109 tests — 103 verts, 6 rouges** ; les 3 excluaient donc
quelque chose (`FileLockManager.simple` : 14 tests, 13 verts, 1 rouge ; `PresenceManager.integration` : 5 tests,
5 rouges ; traqueur commun jsboige/jsboige-mcp-servers#2277). Ces deux dernières sont sorties du config unit le
2026-12-22 (#2277) — voir le registre et la section « Inherited ».

---

## Les globs et répertoires — 0 (retirés le 2026-12-12, roo-extensions#5343)

Les 5 globs d'archives, d'eval-harness et d'e2e listés jusqu'au 2026-12-12 étaient **tous hors `include`** — ils
n'excluaient rien (mesure : `vitest list` identique sans eux) et sont retirés du tableau `exclude`. Les 2 globs
d'archives étaient de plus déjà couverts par le glob `**/_archives/**` du config unit. Historique, pour mémoire :

| Ancien glob | Contenu au 2026-10-20 | Date d'origine |
|---|---|---|
| `tests/integration/_archives/**` | 2 fichiers archivés | 2026-05-14 (roo-extensions#1143) |
| `tests/performance/_archives/**` | 1 fichier archivé (concurrency) | 2026-05-14 (roo-extensions#1143) |
| `tests/eval-harness/**` | harnais d'éval (services vivants) | non datée |
| `tests/e2e/scenarios/**` | scénarios e2e (statu quo W1, ex-blanket) | 2026-10-20 (roo-extensions#2639 W1) |
| `tests/e2e/manual-test-storage/**` | stockage manuel e2e (statu quo W1, ex-blanket) | 2026-10-20 (roo-extensions#2639 W1) |

Un glob ou un répertoire qui revient au tableau `exclude` — **quelle que soit sa racine** (`tests/`, `src/`, un
dossier nommé) — doit être déclaré dans l'en-tête du config (« + N glob-and-directory entries ») **et** avoir sa
ligne au registre des justifications : seule l'hygiène (`node_modules`, `build`, `dist`, `backups`) en est exemptée.
Une exclusion de dossier qui retire des fichiers collectés est une entrée déclarée, pas une entrée d'hygiène.

## Entrées structurelles (9) — hygiène, hors périmètre tests

`node_modules`, `build`, `dist`, `**/node_modules/**`, `**/build/**`, `**/dist/**`, `**/backups/**`,
`**/vitest-migration/backups/**`, `vitest-migration/backups/**`

## Ghosts retirés le 2026-08-31 (#3322)

- `tests/unit/services/roosync/FileLockManager.test.ts` — fichier supprimé par #1843 (dead code), exclusion restée
- `tests/unit/services/roosync/FileLockManager.diagnostic.test.ts` — idem

(Retirés du config legacy `vitest.config.ts` le 2026-10-05, repli #2639 — `vitest list` avant/après
identique, exclusion d'un fichier absent = no-op. Le bloc `ci:` mort du même config liste encore
2 autres ghosts — `PresenceManager.test.ts`, `file-lock-manager-integration.test.ts` — mais ce bloc
n'est jamais lu par vitest : clés top-level inconnues ignorées, nettoyable dans un grain futur.)

## Candidats à la réactivation

Exclusions **sans raison datée** — à re-auditer avant d'en ajouter de nouvelles :

1. **POWERSHELL (6)** — plateforme légitime (job Linux = ubuntu). Job dédié depuis le 2026-12-13 :
   `roo-state-manager-windows` (`windows-latest`) les exécute sous `vitest.config.ci.windows.ts` — traqueur :
   roo-extensions#5348. Lever les entrées du job Linux est l'option (b) de ce traqueur (frontière PowerShell
   simulée, fichiers indépendants de la plateforme).
2. **État-dépendant / opt-in (1)** — `dashboard-llm-live` est un no-op (opt-in
   `LLM_LIVE_INTEGRATION=1`) : exclusion déclarative sans effet sur le delta, ni à réactiver ni à
   retirer sans décision d'hygiène (cf. § Hygiène) — traqueur : roo-extensions#5349.
   (`decision.integration`, `config.integration`, `baseline.test`, `compare-config.integration`,
   `refresh-dashboard.integration` puis `skepticism-protocol` ont été réactivées le 2026-10-05 —
   7e-12e réactivations #2639. `refresh-dashboard` était classé « plateforme dure » :
   **diagnostic corrigé**, cf. section dédiée — sa vraie classe est PARENT_REPO, et le correctif est
   le mock de la frontière shell ; `skepticism-protocol` l'a suivie par skipIf conditionnel — la
   famille PARENT_REPO est vide.)
   **SMOKE est clos** : les 5 fichiers smoke ont été réactivés (2026-10-03/04, #2639), et plus aucune
   entrée de cette catégorie ne dépend réellement de GDrive.
3. **Inherited no-op (7)** — **clos le 2026-10-05 (13e passe)** : les 7 doublons retirés du config
   CI ; les 3 sans raison documentée (parent-child-validation, skeleton-cache-reconstruction,
   workspace-filtering-diagnosis) ont été **réactivées** (15/15 verts sous config CI), les 2 #307
   restent exclues au config unit avec leur raison, les 2 `tests/integration` restent hors `include`.
4. **STRESS (1)** — seuils à re-calibrer ou à rendre proportionnels au hardware.

## Leçon de méthode (2026-10-04, #2639 tranche 6)

**Mesurer sous la config qui fait autorité.** Un premier passage sous `vitest.config.ts` (racine,
« local dev ») rendait 5 fichiers verts ; sous `vitest.config.ci.ts` — qui **étend
`vitest.config.unit.ts`** — seuls 3 le sont. Les deux configs n'ont ni les mêmes `setupFiles`, ni les
mêmes `include` : un verdict rendu par la mauvaise pousse à lever une exclusion que la CI refusera.
**Exception à documenter, pas exclusion à poser** : quand un fichier n'est pas isolable, écrire la
raison *mesurée* (quelle assertion, quelle ligne) plutôt que de reconduire la catégorie héritée —
c'est la reconduction qui avait laissé 3 exclusions périmées sous un label « APPDATA ».

## Maintenance

Après toute modification du tableau `exclude` — celui du config CI **ou** celui du config unit (ses entrées
déclarées sont héritées par la CI et auditées comme les autres ; le compte de l'en-tête, lui, ne bouge pas) :

```bash
node scripts/count-ci-exclusions.mjs          # vérifier le nouveau compte + ghosts + justifications
# mettre à jour les 4 surfaces du même chiffre :
#   1. header de vitest.config.ci.ts
#   2. servers/roo-state-manager/README.md (table des configs)
#   3. README.md racine du submodule (2 emplacements : section CI + « Avant de committer »)
#   4. ce census
# ajouter ou retirer la ligne de l'entrée au « Registre des justifications » ci-dessus
#   (issue de traqueur qualifiée par son dépôt + condition de retour) — sans ligne, la CI est rouge
npx vitest run tests/unit/ci-exclusion-drift-guard.test.ts tests/unit/ci-exclusion-justification.test.ts --config vitest.config.ci.ts
```

Un fichier Windows-only entre ou sort par **trois gestes du même mouvement** : sa ligne dans
`scripts/windows-only-tests.mjs`, son entrée au tableau `exclude` du config CI et sa ligne au registre des
justifications. La garde `Windows job guard` (`tests/unit/ci-exclusion-justification.test.ts`) rend la CI rouge
dès que les trois, ou le job `roo-state-manager-windows`, ne disent plus la même chose.
