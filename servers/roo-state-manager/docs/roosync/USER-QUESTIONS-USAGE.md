# 📊 `roosync_dashboard(action: "user_questions")` — les questions posées au user

**Version** : tranches 1–3 de roo-extensions#5295, volets 1 et 2 de roo-extensions #5509, lecture bornée (roo-extensions #5342, case 2)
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
  grammaire des sondes (détail : « Les sondes de mort »).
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
| Grammaire des entrées et des questions | celle du collecteur — l'action ne reparse rien |
| Texte de chaque question (`question_text`) | rendu par le collecteur (roo-extensions #5295, arrêté au premier titre depuis #5509) ; l'action n'y lit que la **ligne de sonde**, et ne sert pas le texte |

L'action **n'exécute aucun second parseur des entrées** : si le collecteur
change de format, c'est lui qui fait foi. La seule grammaire parsée par le RSM
est celle des sondes de mort, dans le texte de la question.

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
| `exit-not-zero` | le collecteur a rendu un exit ≠ 0 (`exitCode` ; `outputHead` = début de sa sortie, secrets masqués). Exception : exit 1 avec une vue qui porte `degraded_source` (lecture du miroir) est **servie**, `provenance.degraded: true` et son label (#5722) |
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
| `ROOSYNC_USER_QUESTIONS_FILE_ROOTS` | racines locales des sondes `file:` — entrées `owner/name=<chemin absolu>`, séparées par `;` (détail : « Les sondes de mort ») |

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
                           probe{ verdict, cause, reason, raw? } }
off_global[] { lane, dashboard, ts, age_days, excerpt }
warnings[]
elapsed_ms
```

Dégradée (`success: false`) : `userQuestionsDegraded` = `{ cause, detail,
invocation{…}, elapsedMs, exitCode?, outputHead? }`, **aucune vue**, et `message`
= « user_questions NON servi — … ».

Les extraits (questions, hors global), les avertissements et les états de sonde
(phrase et ligne `raw`) passent par le **masqueur de publication** : un jeton
glissé dans un extrait ou dans une ligne de sonde ne sort pas. La phrase et la
ligne de sonde sont aussi **bornées** : 400 caractères, puis le suffixe
`…[tronqué]` — une ligne hors norme ne grossit pas la vue (revue indépendante du
13/12 : 2 000 000 de caractères étaient servis deux fois, dans `raw` et dans la
phrase).

Mesuré sur `myia-po-2024` le 13/12 : la sortie `--json` du collecteur pèse 76 Ko
sans les textes de questions, 225 Ko avec ; la vue servie, 67 Ko — le texte de
la question n'y entre pas.

---

## 📏 La lecture est bornée (roo-extensions #5342, case 2)

Avant cette borne, la vue partait entière : **68 439 caractères pour 46 lanes**
(109 questions, 71 ouvertes), mesuré sur `myia-po-2024` le 31/12.

| Réglage | Effet |
|---|---|
| `maxChars` | budget en caractères de la vue servie, **défaut 16 000** ; `0` = sans borne |
| `lanesFrom` | id de la première lane servie (inclus) — le pointeur `resume` d'une lecture coupée |

- **Par lanes entières** : une lane n'est jamais coupée. La première lane d'une
  page est servie même quand elle dépasse le budget — le bloc le dit alors par
  `servedChars` > `budgetChars`.
- **Les caractères se comptent sur le rendu** : le JSON indenté de deux espaces
  que renvoie le bord MCP, en-tête, `off_global` et `warnings` compris.
- **`totals` et `provenance` décrivent la vue ENTIÈRE** (ce qui existe) ;
  `lanes` porte la page (ce que cette réponse porte). Une page coupée ne se
  lit jamais « c'est tout ».
- **Un bloc `truncation` précède `userQuestions`** dès que des lanes manquent
  — une sortie coupée garde ses premières clés. Absent quand tout tient :

```text
truncation  { servedLanes, totalLanes, earlierLanes, remainingLanes,
              remainingQuestions, remainingOpen, remainingLaneIds (40 au plus),
              servedChars, budgetChars, resume: { lanesFrom } | null }
```

`earlierLanes + servedLanes + remainingLanes = totalLanes`.

- **Lire la suite** : même appel avec le `lanesFrom` de `resume`, jusqu'à
  `resume: null`. Un pointeur après la dernière lane rend une page **vide et
  dite** (`servedLanes: 0`, `remainingLanes: 0`), jamais une autre page.
- **Lire une seule lane** : `lanesFrom: "<id>"` et un `maxChars` bas — la
  première lane est toujours servie entière.
- **Tout servir** : `maxChars: 0`.

**Le défaut vaut le double de celui de `read`** (8 000), pour une raison
mesurée : chaque page coûte **un lancer du collecteur** — 3,99 s puis 18,6 s,
deux lancers sur `myia-po-2024` le 31/12 ; 15,6 à 267,7 s le 12/12. Sur la vue
mesurée, la fonction de page elle-même donne **13 pages à 8 000, 6 à 16 000**
(chaque lane servie une fois, dans les deux marches). Une lecture entière se
paie donc en lancers : choisir `maxChars` selon ce que l'on vient lire.

---

## 🧪 Les sondes de mort — lues dans `question_text`

Une question peut porter une **ligne de sonde** (roo-extensions #5295, tranche 1)
— une condition de mort qu'une machine évalue sans agent. La grammaire est
celle de `src/services/roosync/user-question-death-probe.ts` (`pr:`, `issue:`,
`file:`, `msg:`, `label:`) : neuve, écrite en classes explicites, portable par
construction.

**Où se lit la sonde.** Le collecteur rend, pour chaque question du `global`, son
texte dans `question_text` : la ligne de la question et celles qui la suivent,
jusqu'à la question suivante ou au premier titre rencontré (roo-extensions
#5509) — bornées par le parseur de déclarations lui-même, sans balise nouvelle
à écrire. Une question posée en tableau ne lit
**aucune** sonde : l'action ne donne à la grammaire que sa rangée. Le collecteur
range pourtant sous la dernière rangée d'un tableau les lignes qui le suivent,
et une rangée porte une question par issue — une sonde écrite dessous, ou dans
une cellule, ne dit pas laquelle elle vise (revue indépendante du 13/12 : sans
cette règle, toutes les questions d'une rangée lisaient la même sonde). Une
sonde en exemple, dans un clauseau de code, n'est pas dans le texte. Des marques
markdown devant la sonde (une puce `-` ou `*`, une citation `>`, chacune suivie
d'une espace) sont tolérées, autant qu'écrites : une sonde imbriquée sous sa
question se lit pareil — le raccord du 13/12 a mesuré qu'avec une seule marque
tolérée, `- - pr:…` ressortait `probe-absent`, une sonde perdue en silence.

**Règle d'écriture** (décision `myia-ai-01:roo-extensions` du 18/12,
roo-extensions #5509) : une sonde s'écrit **directement sous sa question**,
sans titre ni texte étranger entre les deux — et jamais sous un tableau ni
dans une cellule : une question posée en tableau n'en lit aucune.

**Pourquoi ce chemin** (mesuré le 13/12 sur `myia-po-2024`) : faire relire au
RSM le journal `ASK-USER` par la primitive de census existante, pour y retrouver
la ligne de sonde, ne tient pas depuis un siège exécuteur — fenêtre de 9 jours,
1 276 lignes, 3,5 Mo : 19,1 s à froid, 4,1 s et 6,0 s en chaud, pour une course
de 3 s (6 essais par la primitive, 0 servi). Le collecteur tient déjà ces textes
en mémoire.

| `probe.cause` | Quand | `probe.raw` |
|---|---|---|
| `probe-not-exposed` | le collecteur ne rend pas `question_text` (version antérieure à roo-extensions #5295) | absent |
| `probe-absent` | la question ne porte pas de ligne de sonde — ou elle est posée en tableau | absent |
| `probe-malformed` | la ligne de sonde ne respecte pas la grammaire | absent |
| `reader-absent` | la sonde se lit, mais sa forme n'a pas de lecteur branché : `pr:`, `issue:`, `label:` (aucun accès GitHub interne, mesuré le 12/12) | la ligne de sonde, sans ses marques de liste ou de citation |
| `source-unreadable` · `read-malformed` · `read-ambiguous` · `source-error` | source branchée : lecteur muet, mal formé, ambigu, ou qui lève | idem |
| `condition-met` (`CADUQUE`) · `condition-not-met` (`VIVANTE`) | source branchée : la condition de mort est vraie / fausse | idem |

**Les lecteurs locaux sont branchés en production** (volet 2 de
roo-extensions #5509, décision ai-01 du 19/12 : `file:` et `msg:` d'abord —
ils ne demandent aucun accès nouveau) : `file:` et `msg:` rendent donc
`VIVANTE` ou `CADUQUE` quand leur source répond, et `INDÉTERMINÉE` sinon
(dépôt sans racine déclarée, journal muet, lecture hors cadre). `pr:`,
`issue:` et `label:` restent `reader-absent` : une question qui porte l'une
de ces sondes reste `INDÉTERMINÉE` et `probe.raw` rend sa ligne — un appelant
sait **quoi vérifier lui-même**. `probeSource` reste l'injection des tests ;
la production construit la source locale (`createLocalProbeSource`) depuis
l'environnement.

### `file:` — existence seule, sous une racine déclarée

`file:<owner>/<name>:<path> exists|absent` lit l'**existence** du chemin
`<path>` **sous la racine déclarée** du dépôt `<owner>/<name>` sur le siège
qui sert l'appel (`ROOSYNC_USER_QUESTIONS_FILE_ROOTS`,
`owner/name=<chemin absolu>`, `;` entre entrées) :

- **le contenu n'est jamais lu** : un `stat` borné (1,5 s) décide, point ;
- `stat` **suit les liens symboliques** : un lien sous la racine répond pour
  sa cible, hors racine compris — l'oracle reste l'existence seule ;
- un chemin **absolu**, vide, ou qui ressort de la racine (`..`, disque
  différent) n'est **pas lu** : la sonde rend `source-unreadable`
  (INDÉTERMINÉE) — le refus ne se déguise pas en « absent » ;
- `/` et `\` sont l'un et l'autre des **séparateurs** de la sonde, sur tout
  siège : un chemin refusé sur Windows (`..\x`) l'est aussi sur un hôte
  POSIX, où le `path` de l'hôte le lirait comme un nom de fichier ;
- un dépôt **sans racine déclarée** rend le même silence : `file:` reste
  INDÉTERMINÉE tant qu'aucun siège ne déclare la racine — déclarer les
  racines est un geste de config de siège (fichier `.env` du RSM), pas de
  registre ;
- la **racine déclarée doit tenir** — exister et être un répertoire. Elle est
  vérifiée avant toute lecture : une fois tant qu'elle tient, et de nouveau
  avant chaque « n'existe pas ». Une racine absente (faute de frappe, lecteur
  non monté, checkout déplacé) ou qui n'est pas un répertoire rend le même
  silence pour **toute** sonde sous elle — sous une racine disparue tout
  chemin « n'existe pas », et une sonde `absent` y lisait CADUQUE sur une
  question encore ouverte (revue de ms#2268, 19/12) ;
- « n'existe pas » (`ENOENT`/`ENOTDIR`) est une réponse **sous une racine qui
  tient** : `{exists:false}` — c'est la sonde `absent` qui en fait sa
  condition de mort.

### `msg:` — le journal du `global`

`msg:<id> replied` lit le **journal PG du dashboard `global`** (les ids que
cite le corpus sont des ids d'**entrée** de dashboard, mesuré le 12/12 — pas
des ids de messages RooSync) :

- l'entrée `<id>` est cherchée par son `message_id` (index unique
  `(dashboard_key, message_id)`) ; introuvable → `source-unreadable`
  (INDÉTERMINÉE) ;
- la **réponse** est un message **ultérieur de la même lane** (même machine
  ET même workspace que l'auteur de l'entrée) dont le `reply_to` vaut l'id —
  la colonne que pose l'`append` quand ses `mentions` portent ce
  `messageId` (la forme d'un `[REPLY]` qui cite l'entrée) ;
- **un message qui cite seulement l'id dans son corps ne compte pas** : une
  re-poste de l'entrée `ASK-USER` nomme l'id qu'elle remplace sans répondre
  à aucune de ses questions — la faire compter servait `CADUQUE` sur des
  questions encore ouvertes (resserré le 19/12 sur la revue de ms#2268) ;
- les lignes archivées comptent : le journal est l'enregistrement permanent,
  une réponse condensée répond toujours ;
- la lecture est **décidée en SQL** (aucun corps ne traverse le réseau), sur
  le lecteur dédié du journal (1 connexion, 2,5 s par requête, course 3 s) —
  chaque id lu est mémoïsé pour l'appel.

Mesuré le 13/12 sur le vrai `global` : 177 questions listées, **177
`probe-absent`**, 0 `probe-malformed` — aucune question de la flotte ne porte
encore de sonde, et aucun texte réel n'en imite une.

---

## ✍️ Les champs du mandat à l'append (tranche 3)

À l'`append` d'une déclaration `ASK-USER`, le RSM lit les **quatre champs
requis** du format user du 25/09 — (1) ce qui se passe, (2) ce qui est demandé
(oui/non, a/b/c), (3) ce qui arrive sans réponse, (4) ce que la lane
recommande — et l'**échéance**, facultative (« s'il y en a une »). Une entrée à
laquelle il manque un champ requis **passe quand même** : la réponse nomme les
champs non détectés. Le refus chiffré est une décision séparée, à prendre sur
une semaine de mesure du taux d'entrées incomplètes (#5295) ; cette tranche ne
refuse rien.

| Champ de la réponse (`append`) | Contenu |
|---|---|
| `askUserMandate` | `{ missing, deadlineAbsent, split }` — présent seulement sur une déclaration ASK-USER ; absent pour une fermeture, une sonnerie, un cross-post ou un append ordinaire |
| `missing` | les champs requis non détectés, dans l'ordre du mandat (`contexte`, `demande`, `sans-reponse`, `reco`) |
| `deadlineAbsent` | l'échéance n'est pas écrite — jamais comptée dans `missing` |
| `split` | l'entrée porte un marqueur `[PART n/N]` : un champ peut être dans l'autre partie |
| `warning` · `message` | l'avis `[ASK-USER #5295] l'append est passé, sans blocage. Champs du mandat non détectés dans l'entrée : …` — absent quand l'entrée est complète |

**Ce qui est lu, et comment** (`src/services/roosync/user-question-mandate-fields.ts`,
pur et synchrone, aucune I/O ; grammaire neuve en classes explicites — pas de
`\b`, `\w`, `\d`) :

- **les trois formes d'écriture** de #5104 (champs numérotés, titre + champs,
  tableau) portent les mêmes mots ; la lecture est **généreuse** (un champ lu
  « présent » par erreur ne tait qu'un avis) ;
- **vocabulaire mesuré** : `Attendu`, `Choix`, `oui/non`, `(a) ou (b)`,
  `Je recommande` / `Recommande :`, `il se passe` ; « sans réponse depuis N j »
  est un âge (collecteur `AGE_APPROX_RE`), pas le champ 3 ;
- **le contexte** (champ 1) est lu sous son étiquette, comme titre de question
  (titre, puce, gras, tableau, `?`, `Q18`, `#NNNN`), ou dans une phrase de
  prose qui dit la situation (≥ 60 caractères, hors renvoi au registre et hors
  phrases des autres champs) ; une entrée sur une seule ligne est lue entière ;
- **aucun verdict** pour ce qui ne pose rien : fermeture `[ASK-USER][CLOS]` ou
  « plus aucune question ouverte » (sauf si la même ligne annonce une question
  ou un geste attendu), sonnerie `[ASK-USER][DEGRADED-ESCALATION]` ou tag
  `degraded-escalation`, cross-post derrière le tag `ask-user` (`[REPLY]`,
  `[DONE]`…) ;
- **l'entrée est lue comme un tout** : une entrée consolidée est complète quand
  chaque champ est écrit au moins une fois. Le découpage par question reste
  celui du collecteur — pas de second parseur.

**Point de mesure** (rejeu du module pur sur les entrées `ASK-USER` du
`global` depuis le 14/11, parties `[PART i/N]` recollées, 2 908 entrées =
2 392 appends dont 1 au corps vide, soit 2 391 lus, mesuré le 14/12) :
2 236 déclarations — **1 953 complètes, 283 signalées (12,7 %)** — et 155 sans
verdict (125 entrées non revendiquées par le déclencheur, 30 fermetures ; une
fermeture n'est pas une déclaration). Une entrée signalée est typiquement une
**vue du registre** qui liste des identifiants sans réécrire les champs du
mandat. Pour la semaine de mesure, le même rejeu se refait en important le
module TypeScript avec `node` et en lui passant `(tags, content)` de chaque
append.

Un append **dédupliqué** (même `messageId` déjà présent, `deduplicated: true`)
est ignoré : ni contrôle ni avis (`askUserMandate` absent). `split` est vrai
pour un marqueur `[PART n/N]` seul sur sa ligne ou ouvrant la ligne de
déclaration (`**[PART 1/2]** [ASK-USER] …`).

Hors périmètre : le parseur du collecteur (`collect_open_user_questions.py`,
#5104 volet 4) et tout verdict sur le fond d'une question. Le critère « comment
vérifier qu'elle est morte » (#3656) n'est pas dans la liste des cinq champs de
l'issue et n'est pas contrôlé.

---

## 🚧 Limites connues (mesurées ou dites comme supposées)

- **Les sondes `pr:`, `issue:` et `label:` n'ont pas de lecteur** (aucun
  accès GitHub interne au RSM, mesuré le 12/12) : une question qui porte l'une
  d'elles est `INDÉTERMINÉE` (`reader-absent`) — **jamais** `VIVANTE` présenté
  comme tel. `file:` et `msg:` ont leurs lecteurs locaux (volet 2, #5509).
  Un appelant branche sur `probe.cause`, jamais sur la phrase `probe.reason`
  (détail : « Les sondes de mort »).
- **Les lecteurs locaux sont bornés et mémoïsés** : `stat` 1,5 s (`file:`),
  requêtes journal 2,5 s / course 3 s (`msg:`), un id lu une fois par appel.
  Une panne de PG ne paie qu'une course (mémoïsation du silence), et le
  silence se lit `source-unreadable` (INDÉTERMINÉE), jamais VIVANTE. Une
  sonde `file:` paie au plus deux `stat` bornés — la racine, puis la cible,
  la racine étant revérifiée avant un « n'existe pas » — et son résultat
  n'est pas mémoïsé.
- **Aucun siège ne déclare encore de racine `file:`** : la variable existe,
  aucun `.env` de la flotte ne la porte — `file:` rend donc `source-unreadable`
  partout jusqu'à la première déclaration (geste de config de siège, à
  coordonner avec le propriétaire du RSM).
- **HTTP : l'action est classée comme une écriture, pas comme une lecture** —
  `user_questions` n'est **pas** dans `READ_ONLY_ACTIONS.roosync_dashboard`
  (`src/transport/http-transport.ts`, lu dans le code le 13/12, non joué sur un
  démon). Un appel sans identité reçoit `403 identity_required`. Un appel **avec
  une identité de confiance** (`ROOSYNC_TRUSTED_CALLER_IDS`) est dispatché, et
  déclenche le collecteur. Cette page disait l'inverse (reliquat 1 de la revue
  de ms#2160). La classer en lecture est la décision du propriétaire du RSM :
  non changée ici.
- **Ce qu'une sonde dit de sa question dépend du découpage du collecteur**
  (reproduit le 13/12 sur trois `global` synthétiques, canal hors ligne —
  aucune question réelle ne porte de sonde). Repris dans le collecteur
  (roo-extensions #5509, volet 1 — décision `myia-ai-01:roo-extensions` du
  18/12) :
  - les lignes écrites **après la dernière question** d'une entrée faisaient
    partie de son texte, même sous une rubrique étrangère (« Pour info »), et
    une sonde écrite là se lisait comme la sienne. **Resserré** : le texte
    d'une question s'arrête au premier **titre** rencontré — un titre ATX
    (`### Répondues`) ou une ligne tenue tout entière dans un seul gras
    (`**Pour info**`). Une sonde écrite dessous est comptée `orphan`. Une
    ligne étrangère **sans forme de titre** (une phrase, un libellé suivi de
    deux points) ne coupe pas — les champs du mandat restent dans le texte de
    leur question — et une sonde écrite dessous se lit encore comme celle de
    la question qui précède ;
  - une question d'abord posée en puce avec sa sonde, puis reprise en rangée de
    tableau, ne garde que sa rangée : la sonde de la puce n'est pas lue —
    **comptée** `lost`, elle l'était sans signal ;
  - une sonde écrite **entre la ligne de déclaration de l'entrée et sa première
    question** n'appartient à aucune question — **comptée** `orphan`.

  Le compte : `unattached_probes` sur la lane dans la sortie `--json` du
  collecteur (`{"lost": n, "orphan": m}`, absente sans écart) et une ligne dans
  `warnings`, que la vue relaie telle quelle — la vue ne reprend pas le détail.
  Une entrée close ne compte rien. Mesure du 18/12 (774 déclarations,
  2 241 questions) : 0 sonde rattachée à aucune question.

  **Ce qui reste** : une sonde écrite **sous un tableau** ou dans une cellule
  n'est ni lue ni comptée — elle entre dans le texte de la dernière rangée, et
  l'action ne donne à la grammaire que la rangée (mesuré le 18/12 sur cas
  synthétiques).

  **Condition avant de brancher un lecteur** : le volet 1 est livré côté
  collecteur — sans lui, un lecteur pouvait servir `CADUQUE` sur la sonde
  d'une autre question. La règle d'écriture (« Les sondes de mort ») couvre ce
  que le découpage ne tranche pas : un texte étranger sans forme de titre.

  **Bornes du branchement (volet 2, #5509)** : les lecteurs locaux (`file:`,
  `msg:`) sont branchés ; la condition ci-dessus est tenue depuis la fusion
  du volet 1 côté collecteur (roo-extensions #5517, 19/12). Ce qui reste est
  la borne dite ci-dessus — une sonde sous un tableau ou dans une cellule.
  Un lecteur ne sert `CADUQUE` que sur la sonde que le collecteur a rattachée
  à sa question.
- **Les préfixes de sonde ne se lisent qu'en minuscules** : `PR:…` ne se lit
  pas comme une sonde mal formée, mais comme `probe-absent`.
- **Pas de regroupement des appels simultanés** : un appel = un collecteur
  (effet non mesuré). La vue n'est pas gardée d'une page à l'autre : une marche
  complète (6 pages au défaut sur la vue du 31/12) lance le collecteur à
  chaque page — mesuré, et à peser avant de tout relire.
- **L'enfant hérite de l'environnement du serveur** : le collecteur résout
  lui-même son fichier d'environnement (risque supposé, non mesuré).

---

## 🔗 Références

- roo-extensions **#5295** — tranche 2 ; décision `myia-ai-01:roo-extensions` du
  12/12 (commentaire `7654538963`, message RooSync
  `ai01-decision-5295-t2-20261212T1540Z`).
- `src/tools/roosync/user-questions.ts` — l'implémentation et ses types.
- `src/tools/roosync/__tests__/user-questions.test.ts` — 69 tests ; le collecteur
  n'y est **jamais** lancé, le lanceur est injecté. Sa sortie réelle sur un
  dashboard synthétique y est rejouée :
  `__tests__/fixtures/user-questions-question-text.json`.
- `src/tools/roosync/__tests__/user-questions-bound.test.ts` — la lecture bornée
  (roo-extensions #5342, case 2) : 24 tests, la vue y est construite, jamais
  collectée.
- `src/services/roosync/__tests__/user-question-death-probe.test.ts` — la
  grammaire des sondes et `peekDeathProbe` (ce qu'une sonde dit avant tout
  lecteur).
- `src/services/roosync/user-question-mandate-fields.ts` et
  `__tests__/user-question-mandate-fields.test.ts` — le contrôle des champs du
  mandat (tranche 3) ; `src/tools/roosync/__tests__/dashboard-ask-user-mandate.test.ts`
  — le même contrôle à l'append.
- roo-extensions **#5341** (EPIC #5338) — cliquet de budget de schéma publié,
  descriptions compactes.
- roo-extensions **#5509** (point 4 de ms#2170) — le texte d'une question
  s'arrête au premier titre, une sonde rattachée à aucune question lue est
  comptée ; décision `myia-ai-01:roo-extensions` du 18/12.
- roo-extensions **#5509** (volet 2) — les lecteurs locaux `file:` et `msg:` :
  `src/services/roosync/local-probe-source.ts` et ses 21 tests, le prédicat
  `reply_to` du journal dans `__tests__/roosync-dashboard-entry-read.test.ts`
  (4) ; décision `myia-ai-01:roo-extensions` du 19/12.
