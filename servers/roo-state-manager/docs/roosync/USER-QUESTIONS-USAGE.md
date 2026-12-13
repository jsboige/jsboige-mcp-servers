# 📊 `roosync_dashboard(action: "user_questions")` — les questions posées au user

**Version** : tranche 2 de roo-extensions#5295
**Serveur MCP** : roo-state-manager
**Nature** : **lecture seule** — l'action n'écrit rien, ni sur un dashboard ni ailleurs.

> Cette page porte le détail que la description de l'outil ne porte plus : la
> description publiée est plafonnée par le cliquet de budget de schéma
> (`src/tools/__tests__/published-schema-budget.test.ts`, roo-extensions #5341)
> et la campagne #5338 / #5341 vise des descriptions compactes.

---

## 🎯 Vue d'ensemble

`roosync_dashboard(action: "user_questions")` rend **la vue transverse, à l'échelle
de la flotte, des questions posées au user** : les entrées `ASK-USER` du registre
`global`, regroupées par lane.

- **Un seul parseur** : la grammaire des entrées et des questions reste celle de
  `scripts/diagnostic/collect_open_user_questions.py` (roo-extensions #4821,
  #5104). L'action appelle le collecteur en `--json` et **ne fait que reformater**
  sa sortie — décision `myia-ai-01:roo-extensions` du 12/12 (commentaire
  `7654538963`) : chemin **(a)** pour la grammaire existante, **(c)** pour la seule
  grammaire des sondes (état actuel : « Limites connues »).
- **Aucune clé de dashboard** : `type` est facultatif pour cette action — le
  registre lu est le `global`, pas une clé de machine ou d'espace de travail.
- **L'entrée `ASK-USER` de chaque lane reste l'unique état** : l'action ne
  réécrit rien, elle lit.

---

## 📥 Ce qui est lu

| Élément | Origine |
|---|---|
| Registre des questions | entrées `ASK-USER` du dashboard `global` (vue vive, journal, bloc épinglé) |
| Collecteur | `scripts/diagnostic/collect_open_user_questions.py`, chemin **dérivé de l'emplacement du serveur** (≤ 8 niveaux remontés) ; il doit désigner un **fichier**, pas un dossier |
| Grammaire | celle du collecteur — l'action ne reparse rien |

L'action **n'exécute aucun second parseur** : si le collecteur change de format,
c'est lui qui fait foi.

---

## ⚠️ Les états dégradés — jamais une liste vide

Une liste vide se lirait comme « zéro question posée ». Ce n'est jamais rendu :
un échec produit `success: false` **et** une cause nommée.

| Cause | Quand |
|---|---|
| `python-missing` | aucun interpréteur candidat n'a démarré |
| `collector-missing` | le script n'est pas trouvé sur ce siège |
| `collector-not-a-file` | le chemin désigné (surcharge ou dérivé) est un **dossier** |
| `timeout` | le délai borné a expiré — le collecteur a été tué par l'action |
| `collector-killed` | le collecteur a été tué par un signal, sans que le délai soit atteint |
| `exit-not-zero` | le collecteur a rendu un exit ≠ 0 (`exitCode` ; `outputHead` = début de sa sortie, secrets masqués) |
| `invalid-json` | la sortie n'est pas du JSON exploitable, ou sans liste `lanes` |
| `output-too-large` | la sortie a dépassé la borne tolérée (16 Mio cumulés sur `stdout` et `stderr`) |
| `spawn-error` | l'enfant n'a pas pu être lancé |

Le champ `detail` dit ce qui s'est passé **et par où le réparer** (variable
d'environnement à définir). `invocation` rend ce qui a été cherché à exécuter —
`python`, `collector`, `collectorLookedFor`, `timeoutMs`, et d'où vient chacun
(`pythonSource` : `env` ou `default` ; `collectorSource` : `env` ou `derived`) —
lisible depuis un autre siège, sans relancer.

---

## 🧭 La provenance — d'où vient la vue

`provenance.source` ∈ `store PG` | `miroir G:` | **`null`**.

- `null` : la sortie ne dit pas d'où vient la vue. **Une vue sans provenance ne
  se lit jamais « store PG »** : elle est dégradée, avec une cause nommée.
- `provenance.degraded` vaut `true` dès **qu'un** de ces défauts est présent :
  un repli déclaré par le collecteur (`label`), un journal lu mais non servi,
  un bloc épinglé non servi ou illisible, ou une provenance inconnue.
- `provenance.journal` : `read`, `served`, `reason`, `count`, `elapsed_s`,
  `pages`, `unserved` — un journal non servi se dit, il ne se cache pas.
- `provenance.pinned` : le bloc épinglé du `global` (roo-extensions #5353), quand
  le collecteur l'expose. **Absent** tant qu'il ne l'expose pas : rien n'est
  dégradé sur simple absence. Non servi ou illisible ⇒ dégradé, motif nommé.
- `provenance.lane_sources` : `live`, `journal`, et `pinned` si le bloc existe.

La phrase de synthèse commence par `VUE DÉGRADÉE — … : ne pas la lire comme une
vue complète.` dès qu'un repli, un journal non servi ou un bloc épinglé non servi
est présent ; une provenance inconnue se dit telle quelle (« provenance inconnue
(la sortie ne dit pas d'où vient la vue) »).

---

## ⏱️ Le délai borné

| Valeur | Effet |
|---|---|
| défaut | **600 000 ms** (600 s) |
| plafond | **900 000 ms** — le canon `hc-claude-settings-2.0.0` donne 900 s au client MCP ; au-delà, la cause nommée n'arriverait jamais |
| valeur acceptée | un entier strict de chiffres seuls, dans `[1, 900 000]` |
| toute autre valeur | retombe sur le défaut, sans avertissement (`600000abc`, `1e6`, `1.5`, `-5`, `0` sont refusés) |

Mesures du même collecteur sur `myia-po-2024` le 12/12, en moins de 70 minutes :
**15,6 s** (16:02Z), **158,8 s** (17:12Z, siège calme), **267,7 s** (17:03Z, suite
CI concurrente) — même vue, exit 0 chacune. Un facteur 20 entre deux mesures : une
borne serrée sur la seule mesure rapide coupait un collecteur sain (`cause:
"timeout"` à 120 038 ms, mesuré par l'action elle-même).

À l'échéance, le collecteur reçoit SIGTERM, puis SIGKILL 5 s plus tard
(`KILL_GRACE_MS`) : un collecteur qui ignore SIGTERM finit quand même.

---

## 🔧 Variables d'environnement

| Variable | Rôle |
|---|---|
| `ROOSYNC_USER_QUESTIONS_COLLECTOR` | chemin **absolu** du script `collect_open_user_questions.py` (sinon : dérivé de l'emplacement du serveur) |
| `ROOSYNC_USER_QUESTIONS_PYTHON` | interpréteur python à employer (sinon : candidats par défaut, essayés dans l'ordre) |
| `ROOSYNC_USER_QUESTIONS_TIMEOUT_MS` | délai borné (voir plus haut) |

---

## 📄 La sortie

Servie (`success: true`) : `userQuestions` = la vue, `message` = sa phrase de
synthèse (comptes, états de sonde, provenance, temps).

```text
generated_at
provenance   { source, degraded, label, journal{…}, pinned{…}?, lane_sources{…} }
totals       { lanes, questions_listed, open, closed, vivante, caduque,
               indeterminee, off_global, unparsed_lanes, superseded_entries }
lanes[]      { lane, entry{dashboard, ts, age_days, source}, locator, status,
               open, closed, unparsed_format, questions[] }
             questions[] { qid, age_days, state, excerpt,
                           probe{ verdict, cause, reason } }
off_global[] { lane, dashboard, ts, age_days, excerpt }
warnings[]
elapsed_ms
```

Dégradée (`success: false`) : `userQuestionsDegraded` = `{ cause, detail,
invocation{…}, elapsedMs, exitCode?, outputHead? }`, **aucune vue**, et `message`
= « user_questions NON servi — … ».

Les extraits (questions, hors global) et les avertissements passent par le
**masqueur de publication** : un jeton glissé dans un extrait ne sort pas.

---

## 🚧 Limites connues (mesurées ou dites comme supposées)

- **L'état de sonde n'est pas lisible par ce chemin** (mesuré sur une fixture
  rejouée sans réseau) : la sortie `--json` du collecteur ne porte aucune ligne
  de sonde — l'extrait d'une question est tronqué à 90 caractères et la ligne
  `sonde : …` n'est pas reprise. Chaque question est donc rendue `INDÉTERMINÉE`,
  avec la cause `probe-not-exposed` — **jamais** `VIVANTE` présenté comme tel
  (mesuré : 173 questions listées, 173 `INDÉTERMINÉE`, 0 `VIVANTE`, 0 `CADUQUE`).
  Un appelant branche sur `probe.cause`, jamais sur la phrase `probe.reason`.
- **Pas de surface HTTP** : `user_questions` n'est **pas** dans
  `READ_ONLY_ACTIONS.roosync_dashboard` (`src/transport/http-transport.ts`) — un
  appelant distant authentifié ne peut pas déclencher le collecteur.
  Non-changement délibéré : l'ajout est la décision du propriétaire du RSM.
- **Pas de regroupement des appels simultanés** : un appel = un collecteur
  (effet non mesuré).
- **L'enfant hérite de l'environnement du serveur** : le collecteur résout
  lui-même son fichier d'environnement (risque supposé, non mesuré).

---

## 🔗 Références

- roo-extensions **#5295** — tranche 2 ; décision `myia-ai-01:roo-extensions` du
  12/12 (commentaire `7654538963`, message RooSync
  `ai01-decision-5295-t2-20261212T1540Z`).
- `src/tools/roosync/user-questions.ts` — l'implémentation et ses types.
- `src/tools/roosync/__tests__/user-questions.test.ts` — 47 tests ; le collecteur
  n'y est **jamais** lancé, le lanceur est injecté.
- roo-extensions **#5341** (EPIC #5338) — cliquet de budget de schéma publié,
  descriptions compactes.
