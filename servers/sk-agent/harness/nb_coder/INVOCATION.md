<!-- Canonical home is sk-agent: new harness fixes belong here, not in vllm. -->
<!-- Harness base is the vllm re-copy @ 7a09e1caec22441d9402ab25a222206c8905bfe1. -->
# nb_coder — invocation à la demande (#4832)

**Un seul contrat d'invocation** pour les trois workflows du harnais nb_coder.
Tout appelant — siège schedulé (po-2028, ai-01:vllm), agent MCP quelconque,
shell humain — passe par la même enveloppe et les mêmes presets : **un seul état**.

| Étape | Preset `call_agent` | Fonction plugin | Script sous-jacent |
|---|---|---|---|
| **spec** (prémâchage d'issue) | `nb-coder-spec` | `nb_coder_spec` | `issue_from_finding.py` |
| **code** (production) | `nb-coder-code` | `nb_coder_code` | `nb_coder_driver.py` (stages 0-5) |
| **audit** (vérification indépendante) | `nb-coder-audit` | `nb_coder_audit` | `nb_coder_verify.py` |

L'entrée canonique de tout : `nb_coder_invoke.py --step <spec|code|audit> --params '<JSON>'`
(les presets et l'outil MCP ne font que l'appeler). Il valide les paramètres contre
un **ensemble fermé** par étape, exécute le script, et rend **une seule ligne JSON** :

```json
{"step":"code","ok":true,"verdict":"built-executed-ok","exit":0,"issue":26997,
 "notebook":"MyIA.AI.Notebooks/Physique/X.ipynb","pr":27123,
 "pr_url":"https://github.com/jsboige/CoursIA/pull/27123",
 "trace":"D:/vllm/.tmp/nbcoder/issue-26997.json","seconds":412.3,
 "command":["...","nb_coder_driver.py","--issue","26997","..."],"tail":"..."}
```

`ok` résume le verdict ; `pr_url` n'existe qu'après un `--max-stage 5` livré.
Une valeur `refused:*` = la demande était mal formée ou un garde a refusé
(claim tenu par une autre lane, capacité, wiring) — **on ne relance pas** : on
rend l'enveloppe, l'arbitrage appartient à l'appelant.

## 1. Invocation par un agent MCP (la voie prescrite)

Tout client MCP du sk-agent **du siège qui porte le harnais** :

```
nb_coder_workflow(step="code", issue=26997,
                  notebook="MyIA.AI.Notebooks/Physique/X.ipynb",
                  params='{"repo":"D:/CoursIA","lane":"myia-ai-01:nb-coder","max_stage":2}',
                  timeout=3600)
```

Ou, depuis un tour de modèle (`call_agent`, preset par étape) :

```
call_agent(agent="nb-coder-code",
           prompt="issue 26997, notebook MyIA.AI.Notebooks/Physique/X.ipynb, repo D:/CoursIA, max_stage 2")
```

L'opérateur rend l'enveloppe telle quelle — verdict et URL de PR viennent du
harnais, jamais du modèle. Les presets vivent dans
`nb_coder_seat_entries.example.json` (même fichier que les variants constructeurs
`notebook-coder-*`) : **le schedulé et l'à-la-demande partagent exactement ces
entrées — il n'existe pas de second état.**

**Sièges sans harnais** (pas de checkout CoursIA / venv / clés) : l'outil rend
l'erreur typée `nb_coder_harness_unresolved` — jamais de run dégradé, jamais de
fallback silencieux. Invoquer depuis un siège porteur (ai-01, po-2028) ou
provisionner le siège (voir §4).

**Asymétrie de garde, voulue** (tranchage po-2028/po-2027, review ms#1820) :
les fonctions kernel `nb_coder_*` n'apparaissent que sur les agents qui
déclarent `parameters.nb_coder_tools` **et** la capacité `shell` ; l'outil
serveur `nb_coder_workflow`, lui, n'a **aucune garde** — tout client MCP du
siège porteur peut l'invoquer jusqu'à `max_stage 5`. C'est le mandat (#4832,
user 18/11 : workflows « librement invocables à la demande par tous les agents
munis du MCP sk-agent »). Le gate `shell` ne protège pas l'accès au harnais :
il protège la **liste de fonctions du modèle** (un agent sans capacité
d'exécution ne voit jamais les fonctions kernel) ; les credentials restent
côté serveur (`NBCODER_*`), et les gardes qui comptent — claims, ensembles
fermés, refus typés — vivent dans le harnais lui-même, identiques pour les
deux voies.

## 2. Paramètres (ensembles fermés)

Une clé hors ensemble = refus `refused:unknown ... param(s)`. Types : `int`,
`bool`, `str`. Jamais de secret dans les params — **les clés passent par
l'environnement** (`NBCODER_GH_APP_ID`, `NBCODER_GH_KEY`, `NBCODER_LANE`, …),
hérité tel quel.

### spec — brouillon d'issue depuis un finding d'audit (déterministe, 0 token)

| clé | requis | sens |
|---|---|---|
| `record` | ✔ | chemin du JSON d'enregistrement nb_audit |
| `notebook` | ✔ | chemin du carnet, relatif au dépôt |
| `ref` | ✔ | SHA que l'audit a lue |
| `out` | — | fichier de sortie du brouillon (défaut : stdout) |

Sortie : `verdict=draft-produced`, `draft_chars`, `draft` (chemin si `out`).
Le brouillon doit être **relu par la lane** avant création de l'issue (garde
qualité anti-faux-positifs, pilote 09-22).

### code — production issue → carnet → PR

| clé | requis | sens |
|---|---|---|
| `issue` | ✔ (int) | numéro de l'issue CoursIA |
| `notebook` | ✔ | carnet cible, relatif au dépôt (ou cible de création avec `source_nb`) |
| `repo` | ✔* | chemin du checkout CoursIA (*ou `NBCODER_REPO` env) |
| `source_nb` | — | mode création : jumeau Python source du carnet |
| `lane` | —* | identité de claim `<machine>:nb-coder` (*exigée avec `claim`) |
| `claim` | — (bool) | poste le `[CLAIMED]` sur l'issue |
| `max_stage` | — (int 0-5) | 0 claim+issue · 1 plan · 2 build/exec (défaut) · 3 gates · 4 verify · 5 PR |
| `agent` | — | preset constructeur (défaut `notebook-auditor` ; variants `-luna/-minimax/-haiku`) |
| `verifier_agent` | — | preset vérificateur (défaut `critic` — modèle DIFFÉRENT du constructeur) |
| `write_mode` | — | `json` (défaut, 1 écriture harnais) · `mcp` (outils papermill ; en création, un seul écrivain, un appel après l'autre ; la révision garde son aléa) |
| `exec_mode` | — | `auto` (défaut) · `all` · `plan` |
| `gate_mode` | — | `warn` (défaut) · `block` · `off` (capacité gérée côté serveur) |
| `grain_tier` | — | `SM` · `LARGE` |
| `out_dir` / `worktree` / `fresh_worktree` | — | scratch du run |
| `conventions` / `intention` | — | règles maison / texte de claim |
| `timeout` / `max_tokens` / `verify_timeout` / `repair_rounds` | — (int) | budgets |
| `pr_base` / `pr_repo` / `pr_branch` / `allow_foreign_origin` | — | gardes GitHub |

Verdicts `ok` : `built-executed-ok`, `gates-ok`, `stage0-only`, `stage1-only`,
`verify-approved`, `pr-created`, `branch-held`. Sous `max_stage 5` le run est **sec** : ni
branche, ni commit, ni push, ni PR.

### Une PR par série

`--hold-pr` (champ `hold_pr` d'une ligne de file, avec `max_stage` 5) : l'étape 5 fait tout ce
qu'elle fait d'habitude (intégration, attestation, gardes, push de la branche) et n'ouvre **aucune
PR**. Le verdict est `branch-held` ; `pr.branch`, `pr.title` et `pr.body_file` sont dans la trace.
La lane fusionne les branches d'une série dans une branche commune et ouvre une seule PR. La
réservation `[CLAIMED]` reste posée jusque-là, et aucun `[DELIVERED]` n'est écrit. Une révision
d'une PR déjà ouverte ignore ce mode.

### Révision après livraison

Pour une PR encore ouverte, une reprise `--revise-from` de sa trace `pr-created` exige
`--operator-cells`, `--revise-rounds 0` et `--max-stage 5` — le `--max-stage 5` est exigé
par le code (relecture c0377) : un `max_stage` inférieur à 5 est refusé à l'admission par
`refused-pr-revision-max-stage:<n>` (exit 1, avant tout appel modèle, tout git et toute
frappe GitHub) — la révision se termine par le push de la PR ouverte, un acte d'étape 5 ;
admise sous 5 elle s'arrêterait à `verify-approved` en laissant `stages.pr_revision`
dans la trace, et toute reprise générique répondrait ensuite
`refused-pr-revision-recovery-required`. Le driver recontrôle la PR, sa branche et son
SHA avant d'appliquer les cellules, puis met à jour la PR existante. Le `--revise-rounds 0` est lui aussi exigé par le code : un `--revise-rounds N`
explicite (N ≠ 0, un négatif compris) est refusé à l'admission par `refused-pr-revision-revise-rounds:<N>`, sous la
même forme — la charge opérateur est la réparation, un tour de modèle réécrirait les cellules
qu'elle vient de restaurer (#30168).
Pour le scheduler, retirer explicitement la ligne du grain `done`, puis reposer une ligne
avec `revise_from`, `operator_cells`, `revise_rounds: 0`, `max_stage: 5` après validation
avec le `load_queue` de production sur une copie. Le scheduler ne relance jamais un grain
`done` par simple modification de sa ligne : c'est une protection contre les relances
accidentelles. Le retrait doit laisser au moins une ligne dans la file : `load_queue` refuse
une file vide. Le retrait/réajout conserve les compteurs ; vérifier qu'ils restent sous
`max_attempts` et `max_gate_refusals` avant de compter sur le lancement. Après un échec
de révision, `refused-pr-revision-recovery-required` interdit les reprises génériques :
la branche peut déjà être poussée, donc la lane doit d'abord inspecter la trace et la PR.

Le fichier `--operator-cells` accepte aussi `known_differences`, une liste de phrases d'une
ligne : l'étape 5 les ajoute à la fiche `twin_pairs.d/` de la paire, sous la ligne mesurée par
le harnais, dans le même push. Une phrase déjà présente n'est pas répétée.

**Tête qui a bougé après la livraison (ms#2271, 19/12).** Si la PR porte, après la tête
livrée, un commit de la lane (typiquement la ligne README demandée en revue), l'admission
l'accepte comme base seulement si `compare/<livrée>...<vivante>` est une avance rapide
(`ahead`, `behind_by` 0, au plus 3 commits), que **tous** les commits ont pour auteur
l'auteur de la PR et qu'aucun fichier touché n'est un carnet (`.ipynb`) ni une entrée de
`rust_conformance.d/`. La trace l'enregistre (`pr_revision.head_rebased` : de, vers,
commits, fichiers) et le corps de la PR le dit (ligne « Base : … »). Toute autre forme
— illisible, en retard, réécrite, d'un autre auteur, touchant un carnet — garde
`refused-pr-revision-head-moved:<sha>`, avec la raison dans `head_moved.reason`.
Toujours à l'admission, la référence locale `refs/heads/<branche>` du dépôt du tapis doit
valoir la tête retenue : une référence en retard (commit de la lane poussé depuis un autre
clone) qui en est un ancêtre et qu'aucune worktree n'a extraite est avancée par
`update-ref` gardé par l'ancienne valeur (`pr_revision.local_ref_ff`) ; une référence
divergente, extraite ou illisible rend `refused-pr-revision-local-branch-mismatch`
(raison dans `local_branch.reason`) avant tout appel modèle — ce refus tombait avant à
l'étape 5, après le modèle et le vérificateur (726 s perdues sur CoursIA#32893).

### Une révision refusée n'est jamais une livraison (18/12)

`--revise-from` sur une trace qui n'a jamais été rejetée rend, avant tout appel modèle,
`refused-revise-not-rejected:<verdict de contenu de la trace>`. Avec `verify-approved`, ce
verdict se termine par un suffixe « ok » et le scheduler comptait le grain `done` : sous
`max_stage 5`, c'est un build approuvé que l'étape 5 n'a pas livré (mesuré sur la trace de
CoursIA#32861, `pr-integration-red:twin-parity-changed`). La récolte (`_reap`) lit désormais le
verdict de tête de la trace dans l'enregistrement du lancement. `done` seulement si cette
trace était déjà `done` (le refus a rejoué un grain fini : rien ne change pour un siège
dont la dernière étape est la vérification). Sinon le grain échoue, sans changement de
classe (`run`), et un build approuvé sans PR garde son claim
(`claim-release-skipped:approved-build-undelivered`) : l'événement `failed` porte
`prior_verdict`, le grain porte `deliverable_trace` — la reprise est un `--verify-from`
seul (étape 5 seule), une fois la cause de l'échec réparée. Un enregistrement illisible ne
compte jamais `done`. Sur les relances successives de la même ligne de file, le nom de
fichier de la trace est occupé par l'enregistrement du lancement refusé précédent : le
maillage `kept_as` est suivi jusqu'au premier enregistrement non `refused-*` (relecture
c0377, borné et sans cycle) — un maillon illisible ou manquant n'approuve rien.

Même lecture pour un `--verify-from` reporté avant tout travail (porte de capacité, garde de
claim, quota GitHub, arbre en attente) : son enregistrement prend le nom de la trace reprise et dit
seulement « plus tard ». La relance suivante juge l'enregistrement qui est derrière
(`record_behind_deferrals`), pas le report. Sans cela, un vérificateur planté puis une porte
rouge finissaient en `refused-verify-not-crashed:deferred-by-capacity-gate`
(CoursIA#33897, 23/12).

Un grain approuvé par une ligne plafonnée à `max_stage: 4` se livre de la même façon : une ligne
`verify_from` sur sa trace, avec `max_stage: 5` (et `hold_pr: true` pour une branche tenue). Seule
l'étape 5 tourne, sur le build approuvé, sans noyau ni appel de modèle ; un build modifié depuis
l'approbation est refusé (`refused-pr-resume-build-changed`). La ligne d'origine du grain, déjà
`done`, se retire d'abord de la file.

**Commit posé à la main sur la branche de livraison (ms#2213).** La reprise recoupe la branche
à partir d'`origin/main` (`checkout -B`). Les commits qu'elle porte en plus — un rescellement
d'opérateur, ou simplement ceux de la tentative précédente — sont d'abord gardés sur
`<branche>-preserved-<sha10>`, listés dans la trace (`pr.preserved.commits`) et annoncés d'une
ligne sur stdout. Ils ne sont **pas** rejoués dans la livraison : le geste manuel se refait
après la reprise. Si git ne peut ni les lister ni écrire la référence, la branche n'est pas
touchée (`pr-branch-failed`). Rien ne supprime ces références.

### Boucle de révision — un majeur contesté passe à l'opérateur (03/12, roo-extensions #5098)

Mesuré sur CoursIA#29955 (o136) : le producteur conteste le même majeur à chaque tour et en
introduit un autre — deux appels, deux ré-exécutions réelles, deux vérifications, sans
arbitrage. Trois règles, depuis :

- **Un seul tour contesté sur un même majeur est payé.** Le vérificateur ayant maintenu un
  `major` sur une cellule que le producteur a **contestée** (édition de cellules ou réponse
  sans édition), la boucle s'arrête : `verdict` reste `verify-reject` (la reprise et le motif
  de release le lisent) et la trace porte `state: "needs-operator"` avec un bloc
  `needs_operator` — les affirmations du producteur (`contested`), l'arbitrage du
  vérificateur (`contests`), les majeurs qui tiennent (`standing`), et la **ligne de file
  prête** (`queue_line` : `revise_from` sur cette trace + `operator_cells`). Un gabarit
  `operator-cells-issue-<N>-r<tour>.json` est écrit à côté de la trace, `cells` **vide** :
  `load_operator_cells` le refuse (« no cells ») jusqu'à ce que l'opérateur le remplisse —
  jamais une source substitut ne s'applique. Un constat contesté que le vérificateur
  **lève** ne passe rien : la boucle continue (CoursIA#27742). Un défaut de porte cité sur
  la cellule contestée n'est pas un constat du vérificateur : il garde ses tours.
- **Le vérificateur arbitre chaque contestation** (option (a) de l'issue : la vérification
  contre les clauses de conservation de sa propre référence — SPEC en mode création, SOURCE
  et critères d'acceptation sinon — plutôt qu'une ligne de précédence ajoutée à la spec).
  Sa réponse porte `contests: [{cell, ruling: upheld|rejected, detail}]`, et une
  contestation qui contredit une clause de conservation est refusée en citant la clause.
  Le `detail` est ce que l'opérateur lit pour trancher.
- **Le mint App est journalisé** (`token_mint` dans la trace du driver et du vérificateur,
  `state` et `token_mint` dans `ledger.jsonl`) : code de retour et queue de stderr de
  `github_app_token.py` (`DEFECT:` clé morte, `UNREACHABLE:` mur de quota, délai dépassé).
  Jusqu'ici un 401 sur `fetch_issue` ne laissait que le 401. Le jeton, la clé et stdout
  n'y entrent jamais ; un motif de jeton dans stderr est masqué.

Le scheduler expose l'état sur le grain (`needs_operator`), l'événement `failed` et le
motif de release (`needs operator cells: …`). La politique de claim est inchangée : première
défaillance de contenu, le claim est gardé et `resumable_trace` nomme la trace ; sur un
lancement déjà repris, il est libéré comme avant.

### Reprise opérateur — sa contestation est arbitrée, et aucun tour coder n'est payé par défaut (04/12, roo-extensions #5114)

Mesuré sur CoursIA#30168 (`Search-05d-TSP`) : le vérificateur exigeait « une nouvelle cellule
finale distincte » — impossible, `verify_structure_create` impose le compte et la signature de
types de la SOURCE, et une révision ne réécrit qu'une cellule existante — et déplaçait la
même exigence entre deux cellules d'un tour à l'autre. Quatre règles, depuis :

- **Le compte est imposé, et le prompt le dit.** Un bullet du bloc « Périmètre — ce qui ne
  justifie PAS un rejet » (mode SOURCE), une clause du plan en mode SPEC, et dans l'arbitre
  ms#2068 : une clause de conservation qui ne laisse aucun placement physiquement possible
  ne fonde jamais un `rejected` — accueillir la contestation, ou nommer le placement
  EXÉCUTABLE (le pied de la dernière cellule existante, sous sa navigation ; forme approuvée
  CoursIA#29805 / PR #30292).
- **L'auteur du tour précédent est nommé.** Sur une reprise `--operator-cells`, le bloc
  « Tour précédent » dit que la réponse vient de l'OPÉRATEUR, pas du producteur ; ses
  `contested` sont écrites sur l'entrée `operator_revisions`, et l'arbitrage du vérificateur
  est relu dessus (`contest_ruling` : `claimed`, `ruled`, `rulings`, `unruled`).
- **Aucun tour coder par défaut.** `--revise-rounds` absent vaut 0 dès que `--operator-cells`
  est là — ms#2070 n'admettait qu'un 0 EXPLICITE, si bien que le défaut du driver (2) et
  celui du scheduler, écrit sur chaque ligne de commande, armaient encore deux tours sur les
  cellules que l'opérateur venait de restaurer. Le scheduler transmet 0 à une ligne
  `operator_cells` qui ne déclare pas de budget, et refuse au chargement un budget nul sur
  une ligne `revise_from` sans `operator_cells`. Un tour coder au-dessus du payload reste un
  choix explicite (`--revise-rounds N`).
- **Une contestation d'opérateur non arbitrée ne paie rien.** Si le payload porte un
  `contested` et que le vérificateur n'a pas tranché TOUTES ces cellules (au moins une reste
  sans `upheld` ni `rejected`), le tour coder est refusé : `state: "needs-operator"`,
  `reason: "operator-contest-unarbitrated"`, et le motif de release le dit en propres termes
  (`needs operator: the operator contested …`). Le remède est le **PAYLOAD** : corriger et
  re-soumets la contestation — un `--revise-rounds N` explicite ne paie pas le tour tant que
  la contestation n'est pas tranchée (le producteur n'est pas consulté).

Tests : `test_nb_coder_operator_cells.py`, `test_nb_coder_revise.py`,
`test_nb_coder_gh_pin.py`, `test_nb_coder_verify.py`, `test_nb_coder_claim_release.py`.

### Carnet opérateur (ms#2208)

La dérive du jumeau source sur une reprise est mesurée par la révision elle-même
(`resume_source_drift`, refus `source-drifted:<drift>` avant le noyau et le
vérificateur — #2353) ; rien ici ne la devance.

- **`--operator-notebook <notebook.ipynb>`** : sur un run de création neuf (`--source-nb`,
  hors reprise), le carnet complet fourni par l'opérateur remplace le codeur. Admis seulement
  si `verify_structure_create` répond `ok` contre le jumeau source à `origin/main` et si
  son kernelspec et sa version de langage égalent les métadonnées canoniques de la cible
  (absence de version comprise). Un écart est refusé avant réservation, claim ou jeton et
  détaillé dans `operator_notebook_gap` ; les métadonnées sont recontrôlées au lancement.
  `--max-stage` doit valoir au moins 2. Ensuite le harnais l'exécute en noyau neuf, passe les portes,
  appelle le vérificateur indépendant et livre comme un build : `calls: []`, zéro tour coder
  par défaut, `operator_notebook = {path, sha256, cells, code_cells}` dans la trace, ligne
  « Carnet opérateur » dans le corps de la PR.

Tests : `test_nb_coder_operator_notebook.py`, `test_nb_coder_preflight.py`.

### audit — vérification indépendante (producteur ≠ vérificateur)

| clé | requis | sens |
|---|---|---|
| `issue` | ✔ (int) | numéro de l'issue |
| `source_nb` | ✔ | carnet d'origine (origin/main) |
| `built_nb` | ✔ | livrable produit par le harnais |
| `facts` | — | trace JSON du constructeur (contre-vérification des claims) |
| `agent` | — | preset vérificateur (défaut `critic`) |
| `out_dir` / `timeout` / `max_tokens` | — | scratch / budgets |

Verdicts : `approve` (ok=true) · `reject` · `error:*` avec
`instrument_error=true` — **une erreur d'instrument n'est JAMAIS un rejet**.

## 3. Exemple bout-en-bout

```bash
# 1. spec — brouillon depuis le finding d'audit (relire avant création !)
d:/roo-extensions/mcps/internal/servers/sk-agent/venv/Scripts/python.exe \
  harness/nb_coder/nb_coder_invoke.py --step spec \
  --params '{"record":"D:/records/nb-26997.json","notebook":"MyIA.AI.Notebooks/Physique/X.ipynb","ref":"abc1234"}'

# 2. après création de l'issue (n° 26997), code — dry d'abord
... nb_coder_invoke.py --step code --params '{"issue":26997,
  "notebook":"MyIA.AI.Notebooks/Physique/X.ipynb","repo":"D:/CoursIA",
  "lane":"myia-ai-01:nb-coder","max_stage":2}'

# 3. livraison — max_stage 5 + claim
... nb_coder_invoke.py --step code --params '{"issue":26997,
  "notebook":"MyIA.AI.Notebooks/Physique/X.ipynb","repo":"D:/CoursIA",
  "lane":"myia-ai-01:nb-coder","max_stage":5,"claim":true}'
# → enveloppe : verdict=pr-created, pr=27123, pr_url=https://github.com/jsboige/CoursIA/pull/27123
```

Le même chemin par MCP depuis n'importe quel agent du siège :
`nb_coder_workflow(step="code", issue=26997, params='{...}')`.

## 4. Prérequis du siège porteur

- checkout **roo-extensions** avec sous-module `mcps/internal` peuplé (le home
  canonique `servers/sk-agent/harness/nb_coder/` en découle) ;
- le **venv sk-agent** (porte `mcp`, `semantic_kernel`) ;
- un **checkout CoursIA** (`repo`, entrée du run — jamais une liaison du harnais) ;
- **`gh`** authentifié pour claim/PR (stages 0 et 5) — REST uniquement ;
- le MCP **jupyter-papermill** installé (`NBCODER_PM_PY` / `NBCODER_PM_CWD`,
  défaut : layout sibling) ;
- clés GitHub App dans l'**environnement** : `NBCODER_GH_APP_ID`, `NBCODER_GH_KEY`
  — jamais dans les params, jamais dans les corps ;
- `NBCODER_LANE` ou le param `lane` : le refus sans identité est voulu (F1/vllm#438).

Variables de wiring (`NBCODER_SK_DIR/SK_PY/SK_CONFIG`, `NBCODER_GATE`,
`NBCODER_ENGINE_METRICS`, `NBCODER_KERNEL_MAP`, `SK_AGENT_NB_CODER_HOME`,
`NBCODER_KERNEL_START_ATTEMPTS` — tentatives de démarrage de noyau, défaut 3 ;
`NBCODER_WORKTREE_TIMEOUT_S` — budget d'un `git worktree add`/`remove`, défaut 1800 ;
`SK_AGENT_MCP_CONNECT_TIMEOUT_S` — délai de démarrage d'un plugin MCP, 120 s pour un grain et
30 s ailleurs ; passé ce délai, le grain est différé (`deferred-by-mcp-plugin`) ;
`NBCODER_KERNEL_MEMORY_WAIT_S` — défaut 0 ; à N > 0, le verdict mémoire de l'hôte ne bloque
plus les appels au modèle d'un grain en cours, et chaque démarrage de noyau attend jusqu'à
N secondes que ce verdict quitte ROUGE ; l'attente épuisée, la trace porte
`kernel-start-failed` et `kernel_start_cause: host-memory`, le grain est différé avec son claim
et son arbre, et la relance (`verify_from`) exécute le carnet déjà écrit ; une sonde qui ne
rend pas de niveau mémoire laisse partir le noyau, le journal dit `starts unchecked`) :
résolution sibling par défaut, surchargeables — détail dans `harness/README.md`.

**Prévol (24/11, 28/11, 29/11)** : avant toute dépense, le pilote refuse cinq familles de défaut —
chemin câblé absent (`refused-wiring-unresolved`), serveur sk-agent pris dans un autre
arbre que le pilote et différent de lui (`refused-server-drift`, désarmé par
`NBCODER_PREFLIGHT_SERVER_DRIFT=0`), variable de clé vide nommée par
`api_key_env` (`refused-credential-unresolved`), cible/tumeur/métadonnée injoignable sur
un `origin/main` fraîchement récupéré (`refused-target-unresolved`), identifiant d'agent
(`--agent`, `--verifier-agent`) absent de la configuration du siège ou vide
(`refused-agent-unknown` : le serveur refuse un id inconnu seulement au premier appel, après
le claim, et sert l'agent par défaut sur un id vide). Trace + ligne de
journal, sortie 2, remède sur stderr ; `NBCODER_PREFLIGHT_CREDENTIALS=0` désarme le seul
contrôle de crédit. Détail : `harness/README.md` §Preflight refusals.

**Worktree interrompu (22/12)** : un `git fetch`, une lecture ou un `git worktree add`/`remove`
qui dépasse son budget pendant la préparation du worktree (clone partagé en cours de `repack`)
diffère le grain (`deferred-by-worktree-timeout`), il ne le tue plus (`crashed:TimeoutExpired`).
Au lancement suivant, l'arbre à moitié écrit (témoin `<worktree>.partial`) et celui auquel il ne
manque que des fichiers suivis par `HEAD` sont refaits ; un dossier **sans `.git`**, ou dont
l'enregistrement a disparu, est mis de côté sous `<worktree>.stale-<UTC>`, **jamais supprimé** —
au siège de le relire puis de le retirer ; un enregistrement resté sans dossier est retiré. Un
arbre qui porte un fichier modifié ou non suivi reste refusé (`worktree-refused:dirty`), un arbre
que git ne sait pas lire aussi (`worktree-refused:unreadable`). Une reprise (`revise_from`/
`verify_from`) ne refait que l'arbre absent ou marqué `.partial`.

**Cible déjà sur `main` (22/12, ms#2316)** : une ligne de **création** (`source_nb` ou
`from_spec`) dont la cible existe déjà sur `origin/main` finit `superseded`, sans lancement et
hors du compte `failed` ; un grain déjà lancé rend alors son claim et son worktree. Une ligne de
reprise n'est jamais reclassée. `same-path` = livrée au même chemin. `moved` = un carnet du même nom
existe à **un autre** chemin : grain mis en attente, chemin nommé dans l'événement et dans
`last_verdict` ; si c'est un homonyme, reposer la ligne avec `"retry": N+1` et
`"create_anyway": true`. `origin/main` illisible : le grain part, le prévol du pilote tranche.

## 5. Schedulé vs à-la-demande — un seul état

- **po-2028 (MiniMax), ai-01:vllm (swift)** : le planificateur
  (`nb_coder_scheduler.py`, file JSONL de grains) appelle **les mêmes scripts
  sous le même wrapper** ; les presets constructeurs (`notebook-coder-*`)
  sont ceux du même fichier d'entrées.
- **À la demande** : l'outil MCP `nb_coder_workflow` / les presets
  `nb-coder-{spec,code,audit}` appellent le même `nb_coder_invoke.py`.
- Divergence interdite : toute nouvelle option du driver se fraie un chemin par
  l'ensemble fermé ci-dessus AVANT d'être utilisée ailleurs ; les tests
  (`test_nb_coder_invoke.py`, `test_nb_coder_plugin.py`,
  `test_nb_coder_entries.py`) pinne le contrat.

Produit par #4832 (mandat user 18/11). Product-owner du filon : CoursIA.

## 6. Témoin fenêtre 262 144 (#4816 critère 3)

`nb_coder_window_replay.py` n'est PAS une voie d'invocation : c'est
l'instrument de preuve du critère 3 de roo-extensions#4816. Il rejoue la
morphologie CoursIA#27027 (un tour, des rounds `update_cell` multi-Ko) sur
la VRAIE machinerie de tour (connecteur SK OpenAI sur HTTP réel, filtre de
tour réel, condenseur réel) contre un moteur local qui applique le contrat
de l'incident (262 144 jetons, 400 `context_length_exceeded`).

- `--mode both` : rouge (condensation absente → le tour meurt sur le 400
  réel, à l'échelle de l'incident ~1,0 M car.) puis vert (contrat
  condensation des entrées de siège → tour complet, sous fenêtre) ;
- `--live-probe --base-url … --api-key-env … --model …` : UNE requête
  volontairement hors-fenêtre contre un moteur réel, pour pincer le
  contrat modelé contre le vrai (jamais en test).

Le verdict JSON (`replay_report`) est la pièce jointe de l'issue ; les
assertions vivent dans `test_nb_coder_window_replay.py` (CI).

## 7. Relance du tapis — feeder puis scheduler (#1913)

Le feeder (`nb_coder_feeder.py`) est **le seul observateur des créneaux libres** du tapis :
il ajoute à la file du scheduler au plus `NBCODER_FEEDER_CAP` lignes de son `pending.jsonl`,
dans son ordre. Il vit dans ce dossier depuis le portage #1913 ; aucune copie locale
(`feeder.py`, `unfold.py`, `live_reserve.py`, `check_leaf.py`) ne doit tourner hors de
l'arbre.

**Un clone du dépôt cible réservé au tapis** (22/12). Sur un clone que toutes les lanes
partagent, un repack ou des dizaines de milliers de packs font sortir `git worktree add` et la
garde de claim de leurs budgets (mesuré : > 300 s, contre 41 s sur un clone neuf). Le tapis
peut avoir le sien : `git clone --filter=blob:none --no-tags`, HEAD détachée sur
`origin/main`, `git config nbcoder.dedicated true`, et le hook `pre-commit` du clone d'origine
(le driver commite sans `--no-verify`). Il se passe en `--repo` au scheduler et en
`--checkout` au feeder. Les scripts du dépôt cible (garde de claim, portes) se lisent depuis
ses FICHIERS : `NBCODER_FEEDER_SYNC_CHECKOUT_S=600` les ramène à `origin/main` toutes les dix
minutes. Un clone sans la marque n'est jamais déplacé ; un fichier modifié n'est jamais écrasé.

### 7.1 Ordre : feeder, puis scheduler

1. **Arrêter l'ancienne paire.** `TaskStop` tue **l'arbre** du processus : vérifier que
   l'ancien pid du feeder **et** ses drivers (`nb_coder_driver`, noyaux jupyter) ne tournent
   plus — un driver orphelin continue d'écrire son `driver.log`, et le scheduler marquerait
   ses grains `orphaned` au lieu de les relancer.
2. **Revalider** chaque ligne de la file et de `pending.jsonl` sur données vivantes (§7.2).
3. **Démarrer le feeder.** Il relit `state.json` à chaque poll et **attend** tant que ce
   fichier manque ou est illisible (`state-unreadable waiting` dans `feeder.log`) : c'est ce
   qui lui interdit de re-nourrir un grain que le scheduler connaît déjà (trap 1).
4. **Démarrer le scheduler** : il adopte la file au premier merge. Un scheduler ne démarre
   pas sur une file vide (`queue is empty`), d'où l'ordre — sur un tapis **sans état**
   (premier démarrage), écrire à la main la première ligne de la file, démarrer le
   scheduler, puis le feeder.

```bash
python nb_coder_feeder.py --pending <dir>/pending.jsonl --queue <dir>/queue.jsonl \
  --state-dir <dir>/state --repo jsboige/CoursIA --checkout <clone> --lane <machine>:<lane>
python nb_coder_scheduler.py --queue <dir>/queue.jsonl --state-dir <dir>/state \
  --repo <clone> --lane <machine>:<lane> --watch --timeout-s 86400
```

### 7.2 Revalider chaque ligne sur données vivantes

Toute ligne de `pending.jsonl` est un cache **périmé par définition** (trap 5). Le feeder la
revalide juste avant de la nourrir et **jette** (jamais rejouée : trap 4) une feuille fermée,
livrée, tenue par une autre lane, dont la cible est déjà sur `origin/main` ou le jumeau
source absent ; une lecture GitHub indisponible **garde** la ligne pour le poll suivant. Une
réserve écrite à la main se **reconstruit**, elle ne se consomme pas telle quelle (trap 6) :

```bash
python nb_coder_reserve.py --repo jsboige/CoursIA --checkout <clone> --lane <machine>:<lane> --json reserve.json
python nb_coder_leaf_check.py --issue <N> --repo jsboige/CoursIA --checkout <clone> --lane <machine>:<lane>
```

`nb_coder_leaf_check.py` sort 0 (nourrissable), 1 (rejet mesuré, voir `reject_reason`), 2
(données vivantes indisponibles). `reserve_stale(ts)` dit qu'une réserve datée de plus de
12 h — ou dans le futur — n'est plus digne de confiance. `NBCODER_KERNEL_START_ATTEMPTS`
(défaut 3) borne les tentatives de démarrage de noyau du driver ; il est lu **à l'import**
du driver, donc une valeur non entière ou < 1 refuse **tout** point d'entrée qui l'importe.

### 7.3 Invariants du feeder (chacun un test de non-régression)

- jamais re-nourrir un grain connu du scheduler, `withdrawn` compris, sans `"retry": N+1` ;
- un `retry` **rajoute** la ligne si elle a quitté la file et la retient dans
  `fed_lines.json` ;
- un grain `deferred` ne compte pas contre `CAP` ;
- un grain `superseded` sort du suivi sans compter dans la série d'échecs ni être ré-offert ;
- aucune ligne que le chargeur fermé du scheduler refuserait n'entre dans la file : c'est
  **son propre chargeur** (`nb_coder_scheduler.load_queue`) qui la juge, pas une seconde liste
  de règles tenue à la main — champ inconnu, type faux, mais aussi `issue` ou `notebook`
  manquant, chemin hors du dépôt, combinaisons interdites (`from_spec`/`claim_late`,
  `revise_from`/`verify_from`) ;
- cette vérification a lieu **à l'entrée de `pending.jsonl`**, avant tout appel GitHub
  (`rejected <issue> bad-line <défaut> <ligne>`, `rejected unparseable-line …`) : une ligne
  fausse qui attendrait dans `pending` tuerait le démon au poll suivant (revue du 28/11) ;
- aucune page déjà dans `specs.txt` du kit n'est republiée, aucune feuille livrée rouverte.

### 7.4 Une ligne d'unfold ne tue jamais le démon (revue du 27/11)

Une lecture d'`origin/main` indisponible, un kit en échec (rc ≠ 0) ou qui écrit une bannière
sur sa sortie : la ligne d'attente est **gardée** (`unfold-unmeasured`, ou
`unfold-no-queue-line <clé> kit-error`), jamais jetée sur une supposition. Deux cas à
connaître pour lire `feeder.log` :

- **`rejected <issue> held-by-another-lane <lane>`** : la ligne est **jetée** (le journal
  disait `skip`, qui se lit « on y reviendra »). La tenue n'a pas d'âge : un `[CLAIMED]`
  d'une autre lane jette la ligne, quelle que soit sa date.
- **Publication sans ligne de file** : `publish.py` sort 0 puis le kit ne rend pas exactement
  une ligne (`unfold-no-queue-line`). La ligne d'attente est gardée **marquée
  `"published": true`** ; au poll suivant le feeder relit la ligne du kit
  (`unfold-resume-published`) **sans republier**. Tant que le kit ne la rend pas, la ligne
  reste et le même message revient à chaque poll : c'est au kit de corriger son index, pas au
  feeder de deviner. Une page publiée *avant* la ligne d'attente (sans la marque) reste
  jetée : `unfold-rejected page-already-published`.

### 7.5 Une réouverture écrit son commentaire avant de changer l'état (revue du 28/11)

Une réouverture de feuille (`unfold.kind = reopen`) écrit deux fois sur GitHub : le
**commentaire** `**Redépliée (c0021)** — … prise par le tapis nb_coder de la lane <lane>`,
puis le passage de la feuille en `open`. **Le commentaire va toujours en premier** : il nomme
la lane, c'est la seule marque qui dise, au poll suivant, si une feuille ouverte est *notre*
réouverture. L'état va en dernier : une coupure entre les deux (limite secondaire, démon
tué) laisse une feuille **fermée portant notre commentaire**, que le poll suivant termine
sans second commentaire. L'ordre inverse laissait une feuille **ouverte sans commentaire**,
indiscernable d'une feuille rouverte par une autre lane : le poll suivant la jetait
`reopen-already-open` — feuille rouverte, sans commentaire, sans coche du lot, sans grain.

`leaf_verdict` lit `reopened_by` : la lane nommée par le dernier commentaire de réouverture
de la feuille. Pour une feuille **ouverte**, trois cas :

- sans notre commentaire → `reopen-already-open`, **jetée** : une autre lane l'a rouverte, on
  ne la prend pas et on ne commente pas deux fois ;
- avec notre commentaire → notre réouverture, finie ou interrompue : la ligne est nourrie,
  sans aucune écriture sur la feuille (la règle du scheduler sur les grains connus fait le
  reste) ;
- avec notre commentaire **puis** un `[CLAIMED]` d'une autre lane →
  `reopen-held-by-another-lane`, jetée : la tenue se lit après la marque.

Tests : `test_nb_coder_unfold.py` (`Seat`), `test_nb_coder_feeder.py` (`ReopenSeat`),
`test_nb_coder_leaf_check.py` (`test_a_reopen_comment_names_the_lane_that_reopened_the_leaf`).

## 8. Spec à blanc d'un grain de jumeau — `nb_coder_blank_spec.py`

Le corps de l'issue d'un grain **est** sa spec (mandat user 20/11). Ce générateur l'écrit sans
modèle, à partir du carnet source lu sur un ref (`origin/main` par défaut), et **mesure** tout ce
qu'il en dit sur le blob qu'il cite :

- l'inventaire des cellules de code, première ligne **verbatim**, archétype indicatif
  (`force_solved` > `force_exo` ou motif « exercice » > `force_pre` ou import en tête > calcul) ;
- l'ALÉA : les cellules qui tirent au hasard et les graines **littérales** de la source
  (`default_rng(42)`, `seed(7)`, `manual_seed(0)`, `random_state=5`) ;
- les figures : une cellule **exécutée** se mesure à ses sorties (une sortie `image/*`) ; le motif
  `plt.` / `sns.` / `.plot(` ne décide que pour une cellule non exécutée (SVG attendu), sinon la
  phrase mesurée « la source ne trace aucune figure » ;
- les bibliothèques sans équivalent std (scipy `entropy`/`rel_entr`, cvxpy, mpmath, networkx,
  torch…) : « réimplémentation fidèle, jamais une substitution » — **mode Rust et mode C#
  `from_scratch` seulement** (CoursIA #34786 : côté C#, une dépendance tierce se qualifie par une
  ligne de la carte `docs/reference/dotnet-ecosystem-map.md` ; la BCL seule n'est plus le défaut) ;
- la fratrie : jumeaux du même langage déjà dans le dossier (`ls-tree`), ou « premier de sa série ».

Refus mesurés (entrée non écrite, les autres le sont, sortie 2) : entrée qui n'est pas un objet,
clé requise absente ou `lang` inconnu (vérifiés avant toute lecture de l'arbre) ; blob source qui
n'est pas un carnet JSON UTF-8 ; cible déjà sur le ref ; en mode C#, jumeau Rust présent ; en mode
Rust, jumeau C# **absent** (prérequis du portage Rust, levable par `allow_no_csharp` avec le motif
dans les notes). Un `--out` qui contient le fichier de specs lui-même est refusé (sortie 1).

**Lecture des imports (CoursIA #34786, revues des 25 et 26/12).** Les racines tierces d'une source
sont lues par `ast`, cellule par cellule : chaque instruction `import`/`from` est lue, y compris
`import os, numpy` (tous les modules d'une ligne), un import dans un bloc, une importation relative
(`level > 0` = locale). Une cellule qui n'est pas un module — un fragment, une cellule magique, un
corps illisible — est lue instruction par instruction par le tokeniseur ; le refus « cellule N non
analysable — imports illisibles » est nommé dès qu'un import n'a pas pu être lu, et « aucune racine »
n'est jamais écrit à la place. Le mot-clé décide partout où il ouvre une instruction
(`if True: import numpy; f(`), pas seulement en début de ligne. La lecture s'arrête là où le texte
cesse d'être du Python : une chaîne jamais fermée — Python 3.11 ne s'y arrête pas (la quote y vient
comme un `ERRORTOKEN` et la suite est lue comme du code) ; la lecture s'y arrête quand même, pour
que la réponse d'une cellule ne dépende pas de la version de l'interpréteur —, ou un caractère que
Python ne connaît pas (`$`, `?`) : un mot-clé d'import qui suit un caractère inconnu est refusé,
jamais compté comme de la prose. **Limites de la lecture statique** :
`importlib.import_module('x')`, `__import__('x')` et un import écrit sur une ligne de magic IPython
(`%time import numpy`) ne sont pas vus ; une cellule illisible est à analyser à la main.

**Mode C# — la bibliothèque SOTA d'abord (CoursIA #34786, paroles du mainteneur 25/12).** Une entrée
C# standard porte `libraries` : une ligne par paquet `{"roots": [...], "package", "version",
"license", "verdict", "precedent"}` (version épinglée obligatoire, `precedent` facultatif), dérivée de
la carte `docs/reference/dotnet-ecosystem-map.md`. Le corps porte alors la section « Bibliothèques
NuGet » (racine source, paquet, version épinglée, licence, verdict, précédent) et la section « Amorce
du spécifieur » (ligne 6 bis de la spec Rust : écrite et exécutée une fois sous `.net-csharp` par le
spécifieur, **avant** que la page parte au codeur ; une page sans amorce exécutée ne part pas au
codeur). Refus « à qualifier d'abord » (l'entrée seule, sortie 2) : racine tierce de la source
(stdlib et `local_roots` exclus) sans ligne qualifiée, ligne incomplète, version non épinglée. Une
source sans racine tierce n'a besoin d'aucune ligne (section « aucune »). `from_scratch: true` déclare
une accrétion « from scratch » : la BCL seule s'écrit pour elle, les lignes `libraries` sont ignorées
— c'est le seul cas où « BCL seule » s'écrit côté C#.

```bash
python -X utf8 nb_coder_blank_spec.py --repo <checkout CoursIA> --specs specs.json --out <dossier>
```

`specs.json` est une liste d'entrées, ou `{"defaults": {...}, "specs": [...]}`. Une note est une
chaîne, ou une clause nommée `{"clause": "readme_defer", "prs": [29124], "path": "…/README.md"}`
(clauses : `no_twin`, `readme_defer`, `culture`, `py_repr`, `prose_run`, `ortools`, `nav`,
`executed`, `printed`). La sortie est un **brouillon** que la lane relit avant de créer l'issue ;
`grain_tag.py` du dépôt est rejoué sur chaque corps quand il existe. Tests :
`test_nb_coder_blank_spec.py` (carnets synthétiques, plus un dépôt git jetable pour le lecteur réel).

## 9. Sélection des candidats — `nb_coder_candidates.py`

L'étape **avant** la spec à blanc : quels carnets sources valent un grain. Lecture seule de l'arbre
git (un seul `git cat-file --batch`) et **une** lecture en bloc des issues de parité du dépôt, aucun
token modèle — ~30 s sur l'arbre CoursIA, plus le temps des appels de recherche. L'éligibilité est
`check_refusals()` de `nb_coder_blank_spec.py` **appelé**, jamais recopié ;
le sélecteur ajoute seulement le jugement de qualité : noyau non Python exclu (le suffixe ne dit pas
la langue), carnet sans cellule de code ou trop gros exclu, palier `a`/`b`/`c` selon le code réseau
(`!pip`, `%conda`, `urlopen`, `requests`…) et les familles sans équivalent BCL/std.

```bash
python -X utf8 nb_coder_candidates.py --repo <checkout CoursIA> --lang both --limit 20 \
  --known deja_servis.txt --report r.json --specs specs.json --parent <lot>
python -X utf8 nb_coder_blank_spec.py --repo <checkout CoursIA> --specs specs.json --out <dossier>
```

`--known` (un chemin source par ligne) rend un cycle idempotent ; `--exclude-network` exclut au
lieu de pénaliser. Sorties : 0 rapport écrit ; 2 rien d'éligible ou `--specs` sans `--parent` ; 1
lecture vivante impossible (ref ou dépôt introuvable, **ou jeu d'issues illisible**) — jamais une
sélection vide par accident. Le choix du lot parent et la création des issues restent des gestes de
la lane. Tests : `test_nb_coder_candidates.py`.

### Le jeu d'issues de parité (une lecture, jamais une par candidat)

Deux lanes tirent dans le même vivier : le 06/12, 3 issues créées sur 6 étaient des doublons
(CoursIA#30875 doublon de #30765). Le sélecteur lit donc **avant** d'émettre l'ensemble des issues
qui peuvent nommer une cible — 3 requêtes de recherche paginées (`"CSharp.ipynb"`, `"Rust.ipynb"`,
`"parité"` dans le corps), ouvertes **et** fermées, ~20 appels API — et refuse un candidat dont la
cible est déjà nommée, comme les autres refus : raison `issue-exists #N` (le compte reste la clé
stable `issue-exists`). L'appariement est sur le **chemin** de la cible ou sur son **stem** (le stem
seul s'il distingue un carnet d'un autre : 56 carnets s'appellent `research`) — jamais sur un format
de titre, les deux lanes n'écrivent pas le même. Si la lecture échoue (limite de débit), le
sélecteur **échoue** (sortie 1, aucun rapport) : il n'émet jamais « comme si » le jeu avait été lu.
`--skip-issue-check` désactive la lecture, et le rapport dit alors que le contrôle n'a pas eu lieu ;
`--issues-repo` vise un autre dépôt.
