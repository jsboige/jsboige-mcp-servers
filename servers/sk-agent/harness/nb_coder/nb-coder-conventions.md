<!-- provenance (roo-extensions #4781 harness mutualisation, completed 13/12)
     Copied verbatim from jsboige/vllm @ 60fb92e33b72a9989eddd3639a6992e92b39b4ff (2026-11-14)
     original path: myia_vllm/docs/adoption/nb-coder-conventions.md
     Not in the 22/11 cutover set (jsboige/vllm @ 7a09e1caec22441d9402ab25a222206c8905bfe1): until 13/12 the driver and the
     verifier defaulted --conventions to the vllm repo's copy, and on a seat without that repo
     read none at all.
     Source of truth is THIS tree from 13/12: fix bugs here. The jsboige/vllm copy gets no new commit.
     This comment is for the reader of the file: read_conventions keeps it out of the prompts. -->
# Conventions de livraison des carnets (harnais nb-coder)

Source : Epic jsboige/CoursIA#20250 (phases 2-4, verbatim « une **mention ponctuelle de
provenance** (« carnet issu de l'Epic #N »), en pied de carnet ou dans une note discrète,
jamais dans le premier paragraphe ») et Epic jsboige/CoursIA#26534 (C.1-C.3).
Ce fichier est injecté tel quel dans les prompts du driver ; il ne remplace pas la lecture
de l'issue, il fixe la forme attendue quand le corps de l'issue est long.

## Prose du carnet

- Le carnet présente son état final : aucun récit de correction, de review, de cycle ou de lane.
- Le premier paragraphe annonce le contenu à l'apprenant. Aucune référence de coordination
  (`Epic #N`, `EPIC #N`, `See #N`, `Part of #N`, `lane …`) dans la cellule d'en-tête.
- Une référence de provenance ne survit qu'en **pied de carnet**, en **note discrète** :
  `> Carnet issu de l'EPIC #N.` — jamais dans le premier paragraphe, jamais en titre `##`.
- Les numéros d'issue restent utiles en pied, dans une rubrique « pour aller plus loin »,
  quand l'issue documente une question ouverte lisible.
- Prose en français.

## Exécution et sorties

- Sorties issues d'une exécution réelle, sur le noyau canonique de la série et à sa version
  (`language_info.version` égale à celle des carnets voisins).
- Aucune sortie éditée à la main. Un geste markdown seul ne ré-exécute rien : les sorties
  existantes des cellules de code restent intactes.
- Seuls les carnets modifiés sont committés.

## Carnets Rust

- Figures : axes lisibles, graduations assez précises, légende conforme aux courbes, éléments dans l'image et panneaux séparés.
- Ne fige pas un paramètre d'entrée dans une assertion : compare au paramètre ou retire l'assertion.
- Ne compare jamais une expression à elle-même dans une assertion, ni un résultat à son propre calcul réécrit : un contrôle doit pouvoir échouer. Compare à un cas connu, à une forme close ou à une propriété.
- Tout nombre mesuré que la prose cite se lit dans une sortie de ce carnet, pas dans celles du jumeau.
- N'affirme que ce qui est toujours vrai : un intervalle de bootstrap par percentiles peut ne pas contenir l'estimation, un score avec pénalité peut être négatif.
- Compare deux méthodes sur les mêmes graines et le même effectif : un écart-type sur 5 graines ne se compare pas à un écart-type sur 20.
- Chaque figure imprime ce qu'elle trace : un échantillon régulier de chaque courbe et ses extrêmes, dont une partie recalculée par un second chemin. Une ligne par courbe suffit.
- Nomme la fonction Rust qui calcule, jamais la bibliothèque du jumeau (« Nashpy trouve… »), sauf comparaison explicite avec Python.
- Écris les énoncés d'exercice et les indices en Rust, sauf comparaison explicite avec Python.
- La vérification d'un exercice accepte toute réponse juste (ordre libre, signe libre d'un vecteur propre) et refuse une réponse fausse.
- Aucune note « Carnet issu de l'EPIC » : la règle du pied de carnet ne vaut pas ici.
- Termine par `;` un bloc final de valeur unité pour éviter d'afficher `()` sous evcxr.
- Une fermeture rangée dans une variable de premier niveau ne persiste pas sous evcxr : range-la dans un `Box<dyn Fn(...) -> ...>` (`let f: Box<dyn Fn(f64) -> f64> = Box::new(move |x| …);`), écris une `fn`, ou garde-la dans un bloc `{ … }` avec ses appels ; jamais de ligne `;` seule en fin de cellule.

## Carnets C# (.NET Interactive)

- Culture invariante épinglée dans la première cellule de code : `CultureInfo.DefaultThreadCurrentCulture = CultureInfo.InvariantCulture;` et `CultureInfo.DefaultThreadCurrentUICulture = CultureInfo.InvariantCulture;`. `CultureInfo.CurrentCulture = …` et `CurrentUICulture = …` seuls ne tiennent pas d'une soumission à la suivante (lu sur le noyau du dépôt le 27/12, lot 29 : le carnet qui les pose seuls a imprimé 46 valeurs calculées à virgule — 42 par le premier motif de la porte, qui laissait échapper un nombre suivi d'un point ou d'une virgule — dans 6 cellules sur 15 comparées ; les deux qui posent les deux `DefaultThread…` impriment les leurs au point, 60 et 11 valeurs ; un carnet contre deux, la cause n'est pas mesurée à part). Chaque cellule qui utilise `CultureInfo` porte `using System.Globalization;`. Les sorties numériques prennent le point décimal, comme la source ; la porte `culture-decimal` compare chaque valeur à virgule à celle du jumeau.
- Aucun avertissement nullable (`CS8632`) dans les sorties : une cellule qui annote un type référence avec `?` commence par `#nullable enable` ; sinon elle retire le `?` (mesuré le 27/12, lot 29 : 10 avertissements dans chacun des deux carnets qui annotent sans cette directive, 0 dans celui dont les trois cellules annotées la portent).
- Quand la fiche du lot demande le pont Python.NET (`pythonnet`) : une mesure que la source obtient par un appel de bibliothèque Python vient du même appel à travers le pont, jamais d'une réécriture.
- Chaque valeur qu'une figure trace est imprimée par une sortie réelle et vérifiée par une assertion qui peut échouer.
- Figure à fond de grille : mailles voisines d'une ligne fusionnées, un seul `<path>` par classe (règle GRILLE des prompts), chaque rectangle fermé par ses quatre côtés ; un carnet exécuté plus lourd que 2 Mo est arrêté (porte `notebook-size`), un fond peint à moitié ou une forme qui dépasse l'image aussi (porte `figure-geometry`). Mesuré le 27/12 : un carnet de 12,2 Mo est revenu à 0,66 Mo par cette seule réécriture, grille de la source conservée, sorties texte identiques ; la même fusion refermée après un seul `H` et un seul `V` peignait la moitié de chaque panneau, et ni les 14 portes ni la CI ne l'avaient vu.
- Chaque axe d'une figure porte ses graduations chiffrées et son nom, comme l'axe de la figure source ; le nom de l'axe vertical, tourné, reste à 15 px au moins du bord gauche de l'image. Mesuré le 27/12 : les sept figures d'un portage avaient des axes sans graduation, la source graduait les siennes ; une figure se juge sur son rendu, à côté de celui de la source.

## Interdits (hors périmètre du harnais)

- Erreur volontaire dans un stub (C.1).
- Lean, QuantConnect, GPU lourd, renommages, catalogue, fichiers de harnais (`.claude/`,
  `CLAUDE.md`, `.github/`).