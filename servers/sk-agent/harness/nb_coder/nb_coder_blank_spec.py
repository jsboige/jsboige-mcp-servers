#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Authored here (blank-spec generator) — no jsboige/vllm original. The lane-local
# originals (po-2028 batch generators gen-o87/o88/o89.py, 28/11, and the ai-01:vllm
# generator) hard-coded D:/dev/CoursIA, one batch directory and one spec list; this
# port takes the repository, the ref and the specs file as arguments. This tree is
# the source of truth.
# Harness base is the vllm re-copy @ 7a09e1caec22441d9402ab25a222206c8905bfe1.
# -----------------------------------------------------------------------------
"""Blank-spec generator for a parity-twin grain: the issue body IS the spec, measured from the tree.

Zero model tokens. For each spec entry (a JSON file written by the lane), the generator reads the
source notebook from a git ref (default `origin/main`) and writes the issue body of a grain that
ports it to a C# twin (or a Rust twin). Everything the body says about the notebook is MEASURED on
the blob it cites, never asserted from memory:

- the cell inventory, one row per code cell, first non-empty line VERBATIM, with an indicative
  archetype (exemple résolu / exercice / préambule / calcul);
- the import roots;
- ALÉA: the code cells that draw at random, and the literal seeds they pass
  (`default_rng(42)`, `random.seed(7)`, `manual_seed(0)`, `RandomState(3)`, `random_state=5`);
- figures: the EXECUTED code cells that display an `image/*` output, and the unexecuted ones whose
  code calls `plt.` / `sns.` / `.plot(` (SVG expected), or the measured statement that the source
  draws none;
- the libraries with no std equivalent, Rust mode and C# `from_scratch` accrétions only (scipy entropy,
  mpmath, networkx, torch, ...): « réimplémentation fidèle, jamais une substitution »;
- the twins of the same language already in the folder (`ls-tree`), or « premier de sa série ».

Refusals, measured (the entry is not written, the others still are, exit 2):
- the entry is not an object, misses a required key, or names an unknown `lang` (checked before
  the tree is read);
- the source blob is not UTF-8 notebook JSON;
- the target twin is already on the ref (not a grain);
- C# mode: the Rust twin of the source is on the ref (the body would say the opposite);
- Rust mode: the C# twin is ABSENT (a prerequisite of the Rust port: the C# port already did the
  adaptation work), unless the entry sets `"allow_no_csharp": true`.

`--out` may not hold the specs file itself (`specs.json` is written there: exit 1).

The output is a DRAFT the lane rereads before creating the issue. Mutualized from the seat
scratch generators (po-2028 batches o87 to o89, 28/11) and the ai-01:vllm generator, so that
both lanes run one tree.

Usage:
  python nb_coder_blank_spec.py --repo <coursia-checkout> --specs <specs.json> --out <dir> [--ref origin/main]

The specs file is a JSON list of entries, or {"defaults": {...}, "specs": [...]}. Keys of an entry:
  file, title, grain, parent, source, target            (required)
  lang            "csharp" (default) or "rust"
  objet           paragraph of the Objet section
  notes           list; an item is a string or {"clause": <name>, ...params} (see CLAUSES)
  readme          text of the README part of the link bullet
  deps_clause     replaces the default dependency bullet
  force_solved / force_exo / force_pre   lists of code-cell indexes overriding the archetype
  allow_no_csharp (Rust mode only)
  libraries       C# only: qualified NuGet lines {"roots": [...], "package", "version", "license", "verdict",
                  "precedent"} read from docs/reference/dotnet-ecosystem-map.md (CoursIA #34786)
  local_roots     import roots that are repository helpers, never third-party dependencies
  from_scratch    C# only: true -- an accrétion « from scratch » grain (BCL only, no NuGet line)

C# mode uses the ecosystem SOTA library first (CoursIA #34786, maintainer words 25/12: « BCL seulement
c'est pour les gestes "from scratch", idéalement en accrétion. Les jumeaux doivent utiliser les libs
SOTA »). A C# entry is REFUSED (« à qualifier d'abord ») when it declares no `libraries` line, or when a
third-party import root of the source (stdlib and `local_roots` excluded) has no qualified line: a
dependency is never silently dropped to the BCL. The BCL-only wording is written for `from_scratch`
entries only. Rust mode is unchanged (`std seulement`).
"""
from __future__ import annotations

import argparse
import ast
import io
import json
import posixpath
import re
import subprocess
import sys
import textwrap
import tokenize
import warnings
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from typing import Callable

IMPORT_FIRST = re.compile(r"^\s*(from\s+\w|import\s+\w)")
EXO = re.compile(r"(?i)exercice|\bexo\b|todo\s+etudiant|completer")
# What a cell left to the student carries. The word « exercice » alone does not say it: a solved
# exercise and a comment pointing at « exercice 1 » carry it too.
OPEN_EXO = re.compile(
    r"(?i)todo|[aà] compl[eé]ter|completer|compl[eé]tez|[aà] faire\b|votre code|your code|NotImplemented"
    r"|(?m:^\s*pass\s*(?:#.*)?$)|(?m:^\s*\.\.\.\s*$)|(?m:=\s*None\s*(?:#.*)?$)|(?m:return None)")
# An IPython magic (`%matplotlib inline`, `%%time`) or a shell escape (`!pip install x`) is not
# Python: it is removed before the cell is parsed (CoursIA #34786 review, 25/12).
MAGIC_LINE = re.compile(r"^[ \t]*[%!]")
# A whole line of comment. In the part of a cell the tokenizer did not reach, it is the only text a
# word match can tell from code.
COMMENT_LINE = re.compile(r"(?m)^[ \t]*#.*")
# The import keyword, as a word: it decides a refusal on text the tokenizer did not read.
IMPORT_WORD = re.compile(r"\b(?:from|import)\b")
# The opening of a string, prefix included: where an unterminated string starts.
OPEN_STRING = re.compile(r"(?s)^[ \t\r\n]*[rRbBuUfF]{0,2}(?:\"\"\"|'''|\"|')")
# A string opening inside a token: Python 3.11 does not stop on an unterminated string, it gives
# the quote as an ERRORTOKEN (the whole string when a backslash continues it).
STRING_START = re.compile(r"^[rRbBuUfF]{0,2}[\"']")
# What stands between two statements in the eyes of the tokenizer.
_BETWEEN_STATEMENTS = frozenset({tokenize.NEWLINE, tokenize.NL, tokenize.INDENT, tokenize.DEDENT})
# Python 3.12 and later tell an operator from a character Python does not know; 3.11 does not.
_EXACT_TYPE = sys.version_info >= (3, 12)

# A literal seed handed to a generator. Keyword forms included (`default_rng(seed=42)`).
SEED = re.compile(
    r"\b(default_rng|seed|manual_seed|RandomState|Random)\(\s*(?:seed\s*=\s*)?(\d+)\s*\)"
    r"|\b(random_state)\s*=\s*(\d+)")
# A draw. Deliberately broad on the call names, narrow on the receivers, so a plain
# `random` word in prose or a `rng` variable unrelated to randomness does not count.
DRAW = re.compile(
    r"\b(?:np\.random|numpy\.random|random|rng|torch)\.(?:rand\w*|choice\w*|shuffle|normal|uniform|"
    r"integers|sample|permutation|random\w*|gauss|binomial|poisson|exponential|beta|gamma|"
    r"multinomial|dirichlet|standard_normal|triangular)\b|\bdefault_rng\(|\bRandomState\("
    # 29/12, CoursIA#35258: seeds held in a variable, generators named `rng_a`, gym spaces.
    r"|\brandom\.Random\(|\baction_space\.sample\(|\breset\(\s*seed\s*="
    r"|\b\w*rng\w*\.(?:random|integers|choice|shuffle|permutation|normal|standard_normal|uniform|dirichlet|"
    r"multinomial|poisson|binomial|exponential|gauss|sample|randint|randrange)\(")
# The training of a neural network. Its scores hang on the draws, the initial weights and the
# floating-point kernels of the library: the same seed does not give them to a twin. The two
# specs that asked for them at strict equality got them (29/12, CoursIA#35258): RL-02 searched
# 30 000 random policies for the one that scores 465.1, RL-03 printed the scores as text.
TRAINING = re.compile(
    r"\.learn\(|\b(?:\w*optim\w*|opt)\.step\(|\bMLP(?:Classifier|Regressor)\(|"
    r"\b(?:PPO|A2C|DQN|SAC|DDPG|TD3|HER)\(\s*[\"']|\b(?:SFTTrainer|Trainer)\(|\bmodel\.compile\(")
FIGURE_CODE = re.compile(r"\bplt\.|\.plot\(|\bsns\.")

# Libraries the std (Rust) does not carry, and the BCL for a C# `from_scratch` accrétion ONLY. Each
# match is cited with its cells; the twin re-implements what the source computes, it never swaps in
# another method. A standard C# twin never gets this bullet: its libraries are the `libraries` lines.
NO_EQUIVALENT: list[tuple[re.Pattern, str]] = [
    (re.compile(r"\b(?:stats\.entropy|entropy\s*\(|rel_entr|kl_div)"), "scipy `entropy` / `rel_entr`"),
    (re.compile(r"\bscipy\.optimize\b|\bfrom\s+scipy\s+import\s+optimize\b|\bminimize\(|\blinprog\("),
     "scipy `optimize`"),
    (re.compile(r"\bscipy\.stats\b|\bfrom\s+scipy\s+import\s+stats\b"), "scipy `stats`"),
    (re.compile(r"\bcvxpy\b"), "cvxpy"),
    (re.compile(r"\bmpmath\b"), "mpmath"),
    (re.compile(r"\bnetworkx\b"), "networkx"),
    (re.compile(r"\btorch\b"), "torch"),
    (re.compile(r"\bsklearn\b"), "scikit-learn"),
    (re.compile(r"\bsympy\b"), "sympy"),
    (re.compile(r"\bpandas\b"), "pandas"),
]

# Import roots the Python standard library carries: never a dependency to qualify.
STDLIB_ROOTS = frozenset(getattr(sys, "stdlib_module_names", ())) | {"__future__"}
# The five fields of a qualified NuGet line (CoursIA #34786): package, pinned version, licence, verdict,
# precedent. `precedent` is the one optional field (default « aucun »).
LIBRARY_KEYS = ("package", "version", "license", "verdict")
VERSION_PIN = re.compile(r"^\d+(?:\.\d+)+(?:[-+][0-9A-Za-z.-]+)?$")


@dataclass(frozen=True)
class Lang:
    key: str
    label: str            # "C#" / "Rust"
    suffix: str           # notebook suffix of a twin of this language
    kernel: str
    equivalent: str       # column header of the inventory table
    preamble: str
    deps_default: str
    link: str
    pairs: str
    run: str
    figure: str
    gap: str              # name of the missing library family in the NO_EQUIVALENT bullet


LANGS = {
    "csharp": Lang(
        key="csharp", label="C#", suffix="-CSharp.ipynb", kernel="`.net-csharp`",
        equivalent="Équivalent .NET attendu",
        preamble="imports et définitions équivalents en tête du jumeau",
        deps_default="BCL seule ; aucun NuGet, réseau, Lean, solveur ni accès au compendium privé (accrétion from scratch).",
        link="Lien entrant `[Version C#]` ajouté au Python ; destinations C# réelles ; {readme} ; `_quarto.yml` inchangé.",
        pairs=("Paire `semantic` / `SOTA-OK` enregistrée dans `twin_pairs.d/` avec première attestation réelle ; "
               "hashes régénérées après normalisation/pre-commit et vérifiées contre les blobs Git committés."),
        run=("Exécution intégrale `.net-csharp`, zéro erreur, `git diff --check` propre, aucun avertissement "
             "nullable introduit ; `CATALOG-STATUS` conservé."),
        figure=("restituée en SVG par le pattern de formateur des conventions : formateur enregistré pour "
                "`image/svg+xml` ET type préféré posé "
                "(`Formatter.SetPreferredMimeTypesFor(typeof(PlotSvg), \"image/svg+xml\")`) avant le premier "
                "affichage, chaque figure affichée par `display(new PlotSvg(svg.ToString()))` ; jamais un SVG "
                "échappé dans une sortie texte, ni l'arbre `text/html` de l'objet à la place de la figure"),
        gap="BCL"),
    "rust": Lang(
        key="rust", label="Rust", suffix="-Rust.ipynb", kernel="`rust` (evcxr)",
        equivalent="Équivalent Rust attendu",
        preamble="`use`, `fn`, `struct` et `const` équivalents en tête du jumeau (ils persistent sous evcxr)",
        deps_default=("std seulement ; aucune crate, aucune cellule `:dep`, aucun pont Python, ni réseau, Lean, "
                      "solveur ni accès au compendium privé."),
        link="Lien entrant `| [jumeau Rust](…)` ajouté aux cellules de navigation du Python ; {readme}.",
        pairs=("Côté `rust:` de l'entrée `twin_pairs.d/` (avec `known_differences`) et "
               "`rust_conformance.d/<slug>.yaml`, une mesure par cellule comparée."),
        run=("Exécution intégrale sous le kernelspec `rust`, zéro erreur, aucun `execution_count` nul, aucune "
             "cellule terminée par une expression de type unité ; `git diff --check` propre ; "
             "`check_rust_notebook_contract.py` et `check_rust_conformance.py` passent."),
        figure=("restituée en SVG écrit à la main et affiché par "
                "`println!(\"EVCXR_BEGIN_CONTENT image/svg+xml\\n{}\\nEVCXR_END_CONTENT\", svg);` (un "
                "`execute_result`, jamais un SVG imprimé comme texte). evcxr émet les blocs de contenu d'une "
                "cellule en UN `execute_result` après tout son texte imprimé : la figure suit le texte de sa "
                "cellule, et un seul bloc par cellule (deux blocs fusionnent, le SVG masque l'autre au rendu)"),
        gap="std"),
}


def cell_source(cell: dict) -> str:
    src = cell.get("source", "")
    return "".join(src) if isinstance(src, list) else str(src)


def code_cells(nb: dict) -> list[tuple[int, dict]]:
    return [(i, c) for i, c in enumerate(nb.get("cells", [])) if c.get("cell_type") == "code"]


def left_to_the_student(source: str) -> bool:
    """True when the source leaves the cell open: a mark says so, or it computes almost nothing.

    Measured on 775 `-Python` notebooks (23/12): of 2 367 cells naming an exercise, 96 carry no mark.
    Three of them hold at most one line besides comments and prints; the 93 others run real code
    (solved exercises, helpers that quote one), which the twin must port in full.
    """
    if OPEN_EXO.search(source):
        return True
    work = [ln for ln in source.splitlines() if ln.strip() and not re.match(r"\s*(?:#|//|print\()", ln)]
    return len(work) <= 3


def inventory(nb: dict, lang: Lang, force_solved=(), force_exo=(), force_pre=()) -> list[dict]:
    """One row per code cell: index, first non-empty line verbatim, archetype, expected equivalent.

    Precedence: force_solved > (force_exo | EXO on the first five lines) > (force_pre | import first) > calcul.
    A cell that EXO matches but that is not `left_to_the_student` is « exemple résolu », ported in full.
    """
    rows = []
    for i, c in code_cells(nb):
        lines = [ln for ln in cell_source(c).splitlines() if ln.strip()]
        first = lines[0] if lines else ""
        named = bool(EXO.search("\n".join(lines[:5])))
        if i in force_solved or (named and i not in force_exo and not left_to_the_student(cell_source(c))):
            arch, eq = "exemple résolu", "porté entièrement (PAS un stub)"
        elif i in force_exo or named:
            arch, eq = "exercice", "stub compilable // TODO etudiant"
        elif i in force_pre or IMPORT_FIRST.match(first):
            arch, eq = "préambule", lang.preamble
        else:
            arch, eq = "calcul", "mêmes entrées, mêmes calculs, sorties affichées"
        rows.append({"index": i, "first": first.strip(), "archetype": arch, "equivalent": eq})
    return rows


def render_row(row: dict) -> str:
    first = row["first"].replace("|", "\\|")
    span = f"`` {first} ``" if "`" in first else f"`{first}`"  # a backtick in the line widens the span
    return f"| {row['index']} | {span} | {row['archetype']} | {row['equivalent']} |"


def _strip_magics(src: str) -> str:
    """Replace every IPython magic / shell-escape line by a `pass` at the same indentation."""
    out = []
    for line in src.splitlines():
        if MAGIC_LINE.match(line):
            out.append(line[: len(line) - len(line.lstrip())] + "pass")
        else:
            out.append(line)
    return "\n".join(out)


def _roots_of(tree: ast.AST) -> set[str]:
    """The third-party roots of the import statements of a parsed tree."""
    roots: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            roots.update(a.name for a in node.names)
        elif isinstance(node, ast.ImportFrom) and not node.level and node.module:
            # `level > 0` is a relative import: a local module, never a third-party root.
            roots.add(node.module)
    return roots


def _opens_statement(prev: tokenize.TokenInfo | None) -> bool:
    """Whether an import keyword follows the end of a statement, i.e. opens one itself.

    Elsewhere the keyword is not a declaration: `yield from xs`, `raise E from None`, `x.import`.
    """
    if prev is None or prev.type in _BETWEEN_STATEMENTS:
        return True
    return prev.type == tokenize.OP and prev.string in (";", ":")


def _offset(src: str, pos: tuple[int, int]) -> int:
    """The offset of a (row, column) position of the tokenizer, counted from 1 and from 0."""
    row, column = pos
    return sum(len(line) + 1 for line in src.split("\n")[: row - 1]) + column


def _is_unknown_char(tok: tokenize.TokenInfo) -> bool:
    """Whether the token is a character Python does not know (`$`, `?`, a backtick).

    Python 3.11 gives it as an ERRORTOKEN; 3.12 and later give it as an operator without an exact
    type. Such a character means the text around it is not Python: an import keyword that follows
    it may open a statement, so it cannot be read as prose.
    """
    if tok.type == tokenize.ERRORTOKEN:
        return True
    return bool(_EXACT_TYPE and tok.type == tokenize.OP and tok.exact_type == tokenize.OP)


def _line_start(toks: list[tokenize.TokenInfo], i: int) -> int:
    """The index of the first token of the logical line that holds the token at `i`."""
    j = i
    while j > 0 and toks[j - 1].type not in _BETWEEN_STATEMENTS:
        j -= 1
    return j


def _tokens_until_error(src: str) -> tuple[list[tokenize.TokenInfo], int, str]:
    """The tokens of a cell up to its end or the first tokenizing error, where the unread text
    starts, and the message of that error ("" when the cell was read to its end).

    The tokens met before an error are sound: a string or a comment closed before it is already
    told apart from code, which a word match on the raw text cannot do. The offset is where the
    reading stopped: the end of the last token met, or the start of the token that could not be
    read (the start of the cell when no token was met).

    Python 3.11 does not stop on an unterminated string: the quote comes as an ERRORTOKEN and
    what follows is read as code, as if the string were closed. The reading stops there too, so
    that a cell is read the same way on every version (review of 26/12, third round: the same
    cell, the same answer, on the 3.11 of the CI and on the 3.14 of the seat).
    """
    toks: list[tokenize.TokenInfo] = []
    failure = ""
    unread = -1
    gen = tokenize.generate_tokens(io.StringIO(src).readline)
    while True:
        try:
            tok = next(gen)
        except (tokenize.TokenError, IndentationError, SyntaxError) as exc:
            failure = str(exc)
            unread = _offset(src, toks[-1].end) if toks else 0
            break
        if tok.type == tokenize.ENDMARKER:
            break
        if tok.type == tokenize.ERRORTOKEN and STRING_START.match(tok.string.strip()):
            failure = "unterminated string literal"
            unread = _offset(src, tok.start)
            break
        toks.append(tok)
    if unread < 0:
        unread = len(src)
    return toks, unread, failure


def _unread_text(src: str, unread: int) -> str:
    """The text the tokenizer did not read, with the string it stopped in taken out.

    A string that was not closed swallows what it swallows: the rest of the cell for a triple-quoted
    one that never closes, its own line otherwise. The closing of a triple-quoted one is looked for
    in the text itself, so the reading does not depend on the message of the tokenizer, which
    differs from one version to the next.
    """
    rest = src[unread:] if 0 <= unread < len(src) else ""
    match = OPEN_STRING.match(rest)
    if not match:
        return rest
    head = match.group(0)
    quote = head[-3:] if head.endswith(('"""', "'''")) else head[-1]
    if len(quote) != 3:
        return rest.partition("\n")[2]
    end = rest.find(quote, len(head))
    return "" if end < 0 else rest[end + 3:]


def _parse(text: str) -> ast.AST:
    """`ast.parse` on a cell, without the warning of an invalid escape sequence.

    Python 3.12 and later warn on `"\\l"` where 3.11 said nothing (a DeprecationWarning then),
    and a warnings filter set to error turns that warning into the `SyntaxError` the callers
    refuse on: the same cell would then read one way on 3.11 and another on 3.12, or under
    `-W error`. What Python executes is a backslash and a letter: the reader reads that, and
    says nothing about it.
    """
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", (SyntaxWarning, DeprecationWarning))
        return ast.parse(text)


def _fragment_imports(src: str) -> tuple[set[str], str]:
    """What a cell that no form reads as a module imports, and why an import of it stayed unread.

    A cell is a fragment as often as it is a module: it may open with the body of a block the
    reader cannot see, which `ast.parse` refuses as a module (review of 26/12). The tokenizer has
    no such rule: it yields the logical lines, and each one that opens with `import` or `from` is
    handed to `ast`, which alone reads the statement.

    The second value is empty when every import of the cell was read. A cell whose import stayed
    unread is handed back with the reason, never as « no import »: an import statement that `ast`
    refuses makes the whole cell unreadable, and so does the keyword in the text the tokenizer did
    not reach (review of 26/12, third round).
    """
    toks, unread, _failure = _tokens_until_error(src)
    roots: set[str] = set()
    i, n = 0, len(toks)
    while i < n:
        tok = toks[i]
        if tok.type != tokenize.NAME or tok.string not in ("import", "from"):
            i += 1
            continue
        if not _opens_statement(toks[i - 1] if i else None):
            # The keyword opens no statement: `yield from xs`, `raise E from None`, `x.import`.
            # Unless the line holds a character Python does not know, in which case the text
            # around it is not Python at all and the keyword may open a statement after all.
            if any(_is_unknown_char(t) for t in toks[_line_start(toks, i):i]):
                return roots, "le mot-clé d'import suit un caractère que Python ne reconnaît pas"
            i += 1
            continue
        parts: list[str] = []
        j = i
        while j < n and toks[j].type not in (tokenize.NEWLINE, tokenize.ENDMARKER):
            if toks[j].type not in (tokenize.INDENT, tokenize.DEDENT, tokenize.NL,
                                    tokenize.COMMENT):
                parts.append(toks[j].string)
            j += 1
        try:
            tree = _parse(" ".join(parts))
        except SyntaxError as exc:
            return roots, f"instruction d'import illisible : {exc.__class__.__name__}: {exc.msg}"
        roots |= _roots_of(tree)
        i = j + 1
    # What the tokenizer stopped before was not read at all: the keyword is looked for there,
    # comment lines aside. What a string it stopped in swallows is prose.
    rest = _unread_text(src, unread)
    if rest and IMPORT_WORD.search(COMMENT_LINE.sub("", rest)):
        return roots, "mot-clé d'import dans un texte que le tokeniseur n'a pas pu lire"
    return roots, ""


def _parse_candidates(src: str) -> list[str]:
    """The ways a cell can be read as a module, in the order they are tried."""
    stripped = _strip_magics(src)
    bases = [src] if src == stripped else [src, stripped]
    candidates: list[str] = []
    for text in bases:
        for form in (
            text,
            "if True:\n" + textwrap.indent(text, "    "),
            "def _nb_fragment():\n" + textwrap.indent(text, "    "),
            "async def _nb_fragment():\n" + textwrap.indent(text, "    "),
        ):
            if form not in candidates:
                candidates.append(form)
    return candidates


def _cell_imports(src: str) -> tuple[list[str], str | None]:
    """The modules a cell imports, read by `ast`; why one of them stayed unread, else `None`.

    The magics are removed only when the raw source does not parse: a line of a docstring that
    begins with `!` is prose, not a shell escape. A cell no form reads as a module is read
    statement by statement, and its error is set only when that reading leaves an import behind:
    a cell that holds none, or whose imports were all read, cannot hide a root.
    """
    err = ""
    for text in _parse_candidates(src):
        try:
            tree = _parse(text)
        except SyntaxError as exc:
            if not err:
                err = f"{exc.__class__.__name__}: {exc.msg} (ligne {exc.lineno})"
            continue
        return sorted(_roots_of(tree)), None
    roots, unreadable = _fragment_imports(src)
    if not unreadable:
        return sorted(roots), None
    return [], f"{err} ; {unreadable}" if err else unreadable


def import_roots(nb: dict) -> list[str]:
    """The modules the source imports, read by `ast` (CoursIA #34786, review of 25/12).

    A pattern on the line start read one module per `import` line and mistook a docstring line for
    an import: `import os, numpy` gave `os` alone, `import numpy as np, pandas as pd` gave `numpy`
    alone, an import nested in a block gave nothing, and `from the paper of Shannon` gave `of` and
    `the`. `ast` reads the statement: every module of a multiple import, an import inside a block,
    and prose that is prose.

    A cell is read as a fragment too: a cell that opens with an indented block is valid in a
    notebook but is not a module, and `ast` refuses it as one (review of 26/12). The tokenizer
    then reads it statement by statement, under a dummy block as a last resort.

    An import that stayed unread is a named refusal — the spec may not claim that a source has no
    third-party root because one cell could not be read. The keyword decides wherever it opens a
    statement, not only at the start of a line: `if True: import numpy; f(` declares one. A cell
    that holds no import cannot hide a root.
    """
    roots: set[str] = set()
    for i, c in code_cells(nb):
        names, err = _cell_imports(cell_source(c))
        if err:
            raise SpecError(f"cellule {i} non analysable — imports illisibles : {err} ; "
                            "corriger la source ou l'analyser à la main (refus nommé, pas de silence)")
        roots.update(names)
    return sorted(roots)


def detect_alea(nb: dict) -> dict:
    """Cells that draw at random, and the literal seeds of the source (call text and cell)."""
    draws, seeds = [], []
    for i, c in code_cells(nb):
        src = cell_source(c)
        if DRAW.search(src):
            draws.append(i)
        for m in SEED.finditer(src):
            seeds.append((i, m.group(0)))
            if i not in draws:
                draws.append(i)
    return {"cells": sorted(draws), "seeds": seeds}


def detect_training(nb: dict) -> list[int]:
    """Cells that train a neural network: what they measure is not reproducible in a twin."""
    return [i for i, c in code_cells(nb) if TRAINING.search(COMMENT_LINE.sub("", cell_source(c)))]


def _has_image(cell: dict) -> bool:
    return any(k.startswith("image/") for o in cell.get("outputs", []) or [] for k in (o.get("data") or {}))


def _executed(cell: dict) -> bool:
    return cell.get("execution_count") is not None or bool(cell.get("outputs"))


def detect_figures(nb: dict) -> list[int]:
    """Cells that draw. An executed cell is measured by its outputs (an `image/*` it displays); the code
    regex is the fallback for an unexecuted cell only. Measured by ai-01:vllm on 753 executed CoursIA
    notebooks: the regex alone flagged 114 cells that display no image (setup `plt.rcParams`, comments,
    plotting `def`s) and missed one `image/svg+xml`."""
    return [i for i, c in code_cells(nb)
            if (_has_image(c) if _executed(c) else bool(FIGURE_CODE.search(cell_source(c))))]


def detect_no_equivalent(nb: dict) -> list[tuple[str, list[int]]]:
    found = []
    for pat, label in NO_EQUIVALENT:
        cells = [i for i, c in code_cells(nb) if pat.search(cell_source(c))]
        if cells:
            found.append((label, cells))
    return found


# ---- data reads (ms#2132) ----------------------------------------------------------------------
# How a call uses the path it is given, read on the `ast` of each code cell: a comment is not a
# node, and the mode of `open` is an argument. Measured on the 1 666 `-Python` notebooks of the
# CoursIA ref (01/01, 21 727 code cells), by the name of the callee: 388 `open(…)`, 7 `path.open(…)`,
# 338 `read_text`, 111 `write_text`, 977 `exists`, 205 `mkdir`, 72 `pd.read_csv`, 101 `np.load`,
# 12 `torch.load`, 17 `torch.save`.
# A write is known by its mode (`w`, `a`, `x`, `+`), by `write_text`/`write_bytes`, or by a path
# passed to a writer (`to_csv`, `save…`, `mkdir`, the file a download writes). Everything else of
# `open` is a read.
ABS = "chemin absolu"
FILE = "relatif au dossier du carnet"
CWD = "relatif au répertoire courant"
URL = "adresse URL, hors du dépôt"
OUT = "dossier temporaire ou téléchargé, hors du dépôt"
# The calls that hand back a folder the run builds outside the repo.
OUTSIDE = frozenset({"gettempdir", "mkdtemp", "snapshot_download"})
WRITE_MODE = re.compile(r"[wax+]")
OPENER = frozenset({"open", "File", "HDFStore"})
READ_METHOD = frozenset({"read_text", "read_bytes"})
WRITE_METHOD = frozenset({"write_text", "write_bytes", "mkdir", "makedirs", "to_csv", "to_json", "to_parquet",
                          "to_excel", "to_pickle", "to_hdf", "to_stata", "to_feather", "to_xml", "to_orc"})
LIST_NAME = frozenset({"glob", "rglob", "iterdir", "listdir", "scandir", "walk"})
SAME_PATH = frozenset({"resolve", "absolute", "expanduser", "as_posix", "abspath"})
UP = frozenset({"parent", "dirname"})
# A file of DATA: its absence from the ref refuses the spec (ms#2132).
DATA_EXT = frozenset({
    ".csv", ".tsv", ".json", ".parquet", ".xlsx", ".xls", ".npy", ".npz", ".pkl", ".pickle", ".h5",
    ".hdf5", ".feather", ".arrow", ".dat", ".mat", ".db", ".sqlite", ".sqlite3"})
# An asset: named in the page, never a refusal (a missing logo does not block a port).
ASSET_EXT = frozenset({".txt", ".xml", ".yaml", ".yml", ".png", ".jpg", ".jpeg", ".svg", ".pdf", ".wav",
                       ".mp3", ".gz", ".zip"})
# A folder of data has no extension: these are the words that say « data » in a path.
DATA_FOLDER_HINTS = ("data", "trace", "corpus", "fixture", "resource", "asset", "sample", "bench", "cache")


def _kind_of(name: str) -> str | None:
    """`data` (a file of data), `asset` (a file that is not data) or `dossier` (a folder of data).

    A text no file system takes as a name (longer than 4 096 signs, or holding a control sign) is
    not a path: a prose or a JSON embedded in the cell names nothing.
    """
    if len(name) > 4096 or re.search(r"[\x00-\x1f]", name):
        return None
    suffix = PurePosixPath(name).suffix.lower()
    if suffix in DATA_EXT:
        return "data"
    if suffix in ASSET_EXT:
        return "asset"
    if not suffix and any(h in name.lower() for h in DATA_FOLDER_HINTS):
        return "dossier"
    return None


def _how(name: str) -> str:
    """How a literal name resolves: from the folder the notebook runs in, from its own folder
    (`./`, `../`), from the root of the machine, or nowhere (an address)."""
    if name.startswith(("http://", "https://")):
        return URL
    if name.startswith(("/", "~")) or re.match(r"^[A-Za-z]:/", name):
        return ABS
    if name.startswith(("./", "../")):
        return FILE
    return CWD


def _say(base: str) -> str:
    """The rule the page writes for a base: one of the four known ones, or the text it is built on."""
    if base.startswith("var:"):
        return f"relatif à `{base[4:]}` (construit à l'exécution)"
    return base


def _callee(fn: ast.AST) -> tuple[str, list[ast.AST]]:
    """The name a call goes through (`Path`, `join`, `open`), and the object it is made on."""
    if isinstance(fn, ast.Attribute):
        return fn.attr, [fn.value]
    return getattr(fn, "id", ""), []


def _use(call: ast.Call, env: dict[str, ast.AST] = frozenset()) -> tuple[str, list[ast.AST]]:
    """What a call does with the paths it is given (`read`, `write`, `list`, or nothing the reading
    knows), and the expressions that carry them.

    A reader takes its path in its first argument (`read_text`: the object it is called on); a
    writer in its first argument or its object (`to_csv`), in both (`mkdir`), or in any of its
    arguments (`save…`; the file a download writes is the one after its address). `open` reads,
    unless its mode says that it writes: `open(file, mode)` takes its path first, `path.open(mode)`
    opens the object it is called on. `json.loads` reads a text, never a file.
    """
    name, on = _callee(call.func)
    args = [a for a in call.args if not isinstance(a, ast.Starred)]
    if name in OPENER:
        modes = [getattr(k.value, "value", None) for k in call.keywords if k.arg == "mode"]
        method = bool(on) and _path(on[0], env) is not None
        modes += [getattr(a, "value", None) for a in (args if method else args[1:])]
        writing = any(isinstance(m, str) and WRITE_MODE.search(m) for m in modes)
        return ("write" if writing else "read"), (on if method else args[:1])
    if name in READ_METHOD:
        return "read", on
    if name in WRITE_METHOD:
        if name in ("mkdir", "makedirs"):
            return "write", on + args[:1]
        return "write", args[:1] if name.startswith("to_") else on
    if name in LIST_NAME:
        return "list", on + args[:1]
    if name.startswith("save") or (name == "urlretrieve" and len(args) > 1):
        return "write", args[1:] if name == "urlretrieve" else args
    if (name.startswith(("read_", "load")) and name != "loads") or name in ("genfromtxt", "open_workbook"):
        return "read", args[:1]
    return "", []


def _chain(parts: list[ast.AST], env: dict[str, ast.AST], seen: frozenset[str],
           sep: str) -> tuple[str, str] | None:
    """`a / b / c` (or `a + b + c`): the names joined, on the base of the part that carries one.

    The parts the reading cannot know come first: they are the base, and the name is what hangs
    under them. A part no read can resolve AFTER a known one makes the whole name unknowable.
    """
    name: str | None = None
    base = ""
    unknown: list[str] = []
    for part in parts:
        got = _path(part, env, seen)
        if got is None:
            if name is not None:
                return None                         # a piece of the name is not a value
            unknown.append(ast.unparse(part))
            continue
        if name is None:
            name, base = got[0], ("var:" + sep.join(unknown) if unknown else got[1])
        elif name:
            name += sep + got[0]
        else:
            name = got[0]
    if name is None:
        return None
    if name.startswith(("./", "../")):
        base = FILE                               # the name says itself where it starts
    return name, base


def _up(node: ast.AST, env: dict[str, ast.AST], seen: frozenset[str]) -> tuple[str, str] | None:
    """The folder that holds the path (`…parent`, `os.path.dirname`)."""
    got = _path(node, env, seen)
    return (got[0].rsplit("/", 1)[0], got[1]) if got else None


def _path(node: ast.AST | None, env: dict[str, ast.AST],
          seen: frozenset[str] = frozenset()) -> tuple[str, str] | None:
    """The (name, base) of a path expression, or None when the expression is not a path.

    The base says how the name resolves (`ABS`, `FILE`, `CWD`, `URL`), or starts with `var:` when
    the chain hangs on something only the run knows.
    """
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        name = node.value.replace("\\", "/")
        return name, _how(name)
    if isinstance(node, ast.Name):
        if node.id == "__file__":
            return "", FILE
        if node.id in env and node.id not in seen:
            return _path(env[node.id], env, seen | {node.id})
        return None
    if isinstance(node, ast.Attribute):              # `….parent`: the chain is read upward
        return _up(node.value, env, seen) if node.attr in ("parent", "parents") else None
    if isinstance(node, ast.Subscript):              # `…parents[2]`: the chain it is taken from
        return _path(node.value, env, seen)
    if isinstance(node, ast.Call):
        name, on = _callee(node.func)
        if name == "Path":
            return _chain(list(node.args), env, seen, "/") if node.args else ("", CWD)
        if name in SAME_PATH or name in UP:          # the path is the object or the first argument
            for part in on + list(node.args):
                if (got := _path(part, env, seen)):
                    return _up(part, env, seen) if name in UP else got
            return None
        if name in OUTSIDE:
            return "", OUT
        if name in ("cwd", "getcwd"):
            return "", CWD
        if name == "home":
            return "", ABS
        if name == "join":
            return _chain(list(node.args), env, seen, "/")
        if name == "joinpath":
            return _chain(on + list(node.args), env, seen, "/")
        return None
    if isinstance(node, ast.BinOp) and isinstance(node.op, (ast.Div, ast.Add)):
        return _chain([node.left, node.right], env, seen, "/" if isinstance(node.op, ast.Div) else "")
    return None


def _assigned(node: ast.AST) -> str | None:
    """The first variable an assignment binds (`a = b = …` binds one expression to two names)."""
    if isinstance(node, ast.Assign) and isinstance(node.targets[0], ast.Name):
        return node.targets[0].id
    if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) and node.value is not None:
        return node.target.id
    return None


def _cell_tree(src: str) -> ast.AST | None:
    """The cell as `ast` reads it, or None when no form reads it as a module.

    Such a cell names nothing and refuses nothing: on the 1 666 `-Python` notebooks of the CoursIA
    ref (01/01), 0 of 21 727 code cells.
    """
    for text in _parse_candidates(src):
        try:
            return _parse(text)
        except (SyntaxError, ValueError):
            continue
    return None


def detect_data_reads(nb: dict) -> list[dict]:
    """The data files the source reads: the cell, the name, the rule that resolves it, and how the
    name was met (`lecture`: passed to a reader, directly or by its variable; `construction`: only
    built, listed or handed to a call the reading does not know).

    ms#2132: a page that ports a notebook reading a data file must name the file and say how the
    name resolves. A name the notebook writes is not read (a write is not a read), and a name that
    is neither a file of data nor a folder that says « data » is not a data read. A comment is not
    code: the cell is read as code, never as text.
    """
    cells = [(i, tree) for i, c in code_cells(nb) if (tree := _cell_tree(cell_source(c))) is not None]
    env: dict[str, ast.AST] = {}                      # the expression each variable was last given
    events: list[tuple[int, str, str, str]] = []      # cell, name, base, how the name was met
    for i, tree in cells:
        for node in ast.walk(tree):
            if (var := _assigned(node)):
                env[var] = node.value
        for call in (n for n in ast.walk(tree) if isinstance(n, ast.Call)):
            use, nodes = _use(call, env)
            for node in nodes:
                if (got := _path(node, env)):
                    events.append((i, got[0], got[1], {"read": "lecture", "list": "construction"}.get(use, use)))
        # What is left: the paths the source only builds (`OUT / "x.json"`, `Path("traces")`), the
        # outermost expression of each. They are named, and never refuse.
        stack = [tree]
        while stack:
            node = stack.pop()
            var = _assigned(node)
            value = node.value if var else node
            if isinstance(value, ast.Call) and _use(value)[0]:
                continue                             # met through its reader, its lister or its writer
            if not isinstance(value, (ast.Constant, ast.Name)) and (got := _path(value, env)):
                events.append((i, got[0], got[1], "construction"))
                continue
            stack.extend(ast.iter_child_nodes(value))
    written = {name for _i, name, _base, how in events if how == "write"}
    met: dict[tuple[int, str], dict] = {}
    for i, name, base, how in events:
        kind = _kind_of(name)
        if kind is not None and name not in written:
            met.setdefault((i, name), {"cell": i, "name": name, "resolution": _say(base), "kind": kind,
                                       "via": how})
    # A path the source only builds is hidden by the read of the same name, and by a longer name
    # built or read under it (`data` under `data/x.csv`).
    read = {r["name"] for r in met.values() if r["via"] == "lecture"}
    names = [r["name"] for r in met.values()]
    return sorted((r for r in met.values() if r["via"] == "lecture" or not (
        r["name"] in read or any(n.startswith(r["name"] + "/") for n in names))),
                  key=lambda r: (r["cell"], r["name"]))


def _ref_paths(tree) -> list[str]:
    """Every path of the ref, or none when the tree cannot list them."""
    getter = getattr(tree, "all_paths", None)
    return list(getter()) if getter is not None else []


def _stem(name: str) -> str:
    """The name of a notebook without its language suffix (`X-Python` -> `X`)."""
    for suffix in ("-Python.ipynb", "-CSharp.ipynb", "-Rust.ipynb"):
        if name.endswith(suffix):
            return name[:-len(suffix)]
    return name.rsplit(".", 1)[0]


def _resolving_twin(tree, spec: dict, folder: str, names: list[str], name: str) -> str | None:
    """The notebook of the target's folder that already reads that name (ms#2132).

    The file sits elsewhere than the target's folder: the page says so and names the jumeau that
    resolves it — the twin of the same grain first, then the first neighbour that reads it.
    """
    src = PurePosixPath(spec["source"]).name
    stem = _stem(src)
    base_names = [PurePosixPath(n).name for n in names]
    twins = [n for n in base_names if n.endswith(".ipynb") and n != src and _stem(n) == stem]
    others = [n for n in base_names if n.endswith(".ipynb") and n != src and n not in twins]
    basename = PurePosixPath(name).name
    for cand in (twins + others)[:4]:
        if tree is None or not tree.exists(f"{folder}/{cand}"):
            continue
        try:
            _sha, text = tree.blob(f"{folder}/{cand}")
        except SpecError:
            continue
        if basename in text:
            return cand
    return None


def _near(target: str) -> Callable:
    """Order of the ref paths of one name: those that share the longest start with the folder of
    the target come first (the page shows three folders at most)."""
    def key(path: str) -> tuple[int, str]:
        same = 0
        for a, b in zip(path, target):
            if a != b:
                break
            same += 1
        return -same, path
    return key


def resolve_data_reads(reads: list[dict], tree, spec: dict, folder: str,
                       names: list[str]) -> list[dict]:
    """Where each read lands on the ref: the folders that hold it, and the twin that resolves it.

    ms#2132: a relative FILE of data, PASSED TO A READER, whose file is on no path of the ref is a
    REFUSAL at the door of the spec — the page would send the coder to a file that does not exist.
    The door refuses what the source says in full: a name written in the cell, from the folder of
    the notebook or from the folder it runs in. Never refused: a name the source only builds, a
    FOLDER of data (a series often builds it at run time), an address, an absolute path, a file of
    a folder the run builds outside the repo, and a name that hangs on a variable built at run
    time — the reading cannot know the folder it lands in. `./` and `..` are read from the
    notebook's own folder, and a file under a submodule of the ref is on the ref.
    """
    paths = _ref_paths(tree)
    known = set(paths)
    dirs = sorted({str(PurePosixPath(p).parent) for p in paths})
    target = folder.rstrip("/") + "/"
    resolved = []
    for r in reads:
        name = r["name"]
        plain = re.sub(r"^(\.{1,2}/)+", "", name)     # `./` and `..` say where the name starts
        exact = None
        if r["kind"] == "dossier":                   # a folder is on the ref when a path sits under it
            hits = [d for d in dirs if d == plain or d.endswith("/" + plain)]
        else:
            # an absolute name is its own tail
            hits = [p for p in paths if p == name or p.endswith("/" + plain.lstrip("/"))]
            if r["resolution"] == FILE:               # `./` or `../`: the name says where the file sits
                exact = posixpath.normpath(posixpath.join(folder, name))
        # A folder of the name that is itself a path of the ref is a submodule: a blob holds no path.
        at = posixpath.normpath(posixpath.join(folder, plain)) if r["resolution"] in (CWD, FILE) else plain
        steps = at.split("/")
        depth = len(steps) + (r["kind"] == "dossier")     # a folder may be the submodule itself
        through = next(("/".join(steps[:k]) for k in range(depth) if "/".join(steps[:k]) in known), None)
        hits += [at] if through else []
        relative = r["resolution"] not in (ABS, URL, OUT)
        written = r["resolution"] in (CWD, FILE)
        if not hits and written and r["kind"] == "data" and r["via"] == "lecture":
            raise SpecError(
                f"{spec['file']}: à qualifier d'abord — la source lit `{name}` ({r['resolution']}, "
                f"cellule {r['cell']}) et ce fichier n'est sur aucun chemin du ref : le jumeau ne "
                "pourrait pas le lire (le fichier est sur le ref, ou la source le produit d'abord)")
        hits.sort(key=_near(target))                  # the folders nearest to the target come first
        if exact in hits:                             # the file at the place the name says is shown first
            hits = [exact] + [h for h in hits if h != exact]
        under = [h for h in hits if h.startswith(target)]
        # No folder is named twice: every hit ends with the same name, and the path added for a
        # submodule has no path of the ref under it.
        folders = [str(PurePosixPath(h).parent) for h in hits]
        resolved.append({**r, "hits": hits, "folders": folders, "through": through,
                         "outside": relative and not under, "target_folder": folder,
                         "resolver": _resolving_twin(tree, spec, folder, names, name)
                         if relative and not under else None})
    return resolved


def data_reads_bullet(resolved: list[dict], lang: Lang) -> str:
    """The « Données lues » bullet: the cells, the names, the rule that resolves each name."""
    built = ", chemin construit"
    head = " ; ".join(f"`{r['name']}` (cellule {r['cell']}, {r['resolution']}"
                      f"{built if r['via'] == 'construction' else ''})" for r in resolved)
    parts = []
    for r in resolved:
        if r["resolution"] == ABS:
            parts.append(f"`{r['name']}` : chemin ABSOLU, hors du dépôt — le jumeau le lit tel quel, "
                         "au même emplacement, et ne le recrée pas")
            continue
        if r["resolution"] == URL:
            parts.append(f"`{r['name']}` : adresse URL, hors du dépôt — le jumeau la lit au même "
                         "emplacement, et ne la recrée pas")
            continue
        if r["resolution"] == OUT:
            parts.append(f"`{r['name']}` : {OUT} — le jumeau le produit de la même façon, et ne le "
                         "recrée pas depuis la sortie de la source")
            continue
        if r["hits"]:
            where = ", ".join(f"`{f}/`" for f in r["folders"][:3])
            if len(r["folders"]) > 3:
                where += f" et {len(r['folders']) - 3} autres dossiers du ref"
            if r["through"]:
                where += f" (par le sous-module `{PurePosixPath(r['through']).name}/` du ref)"
            place = (f"sur le ref dans {where}, sous le dossier de la cible `{r['target_folder']}/`"
                     if not r["outside"] else
                     f"sur le ref dans {where}, HORS du dossier de la cible `{r['target_folder']}/`")
        else:
            place = "hors du ref : aucun chemin du ref ne porte ce nom"
        who = ""
        if r["outside"]:
            who = (f" ; le jumeau `{r['resolver']}` le résout (il le lit déjà)" if r["resolver"]
                   else " ; aucun jumeau du dossier de la cible ne le lit — le chemin est écrit dans la page")
        parts.append(f"`{r['name']}` : {place}{who}")
    many = ("un fichier ou un dossier de données" if len(resolved) == 1
            else f"{len(resolved)} fichiers ou dossiers de données")
    return (f"Données lues (mesuré) : la source lit {many} — {head} ; " + " ; ".join(parts) +
            ". Le jumeau lit les MÊMES fichiers : une donnée lue n'est jamais recopiée depuis la sortie "
            "de la source, et un fichier de données qui n'est sur aucun chemin du ref bloque la spec "
            "(à qualifier d'abord).")


def siblings(names: list[str], target: str, lang: Lang) -> list[str]:
    """Twins of the same language already in the target's folder (basenames), the target excluded."""
    tname = PurePosixPath(target).name
    return sorted(PurePosixPath(n).name for n in names
                  if PurePosixPath(n).name.endswith(lang.suffix) and PurePosixPath(n).name != tname)


def twin_of(source: str, lang_key: str) -> str:
    """Path of the source's twin in another language (`X-Python.ipynb` -> `X-CSharp.ipynb`)."""
    p = PurePosixPath(source)
    stem = p.name[:-len("-Python.ipynb")] if p.name.endswith("-Python.ipynb") else p.stem
    return str(p.with_name(stem + LANGS[lang_key].suffix))


def _cells(cells: list[int], article: bool = True) -> str:
    """`la cellule 6` / `les cellules 1, 3` (or without the article)."""
    n = ", ".join(str(i) for i in cells)
    one = len(cells) == 1
    return (("la " if one else "les ") if article else "") + ("cellule " if one else "cellules ") + n


def alea_bullet(alea: dict, lang: Lang | None = None) -> str:
    if not alea["cells"]:
        return ("ALÉA (mesuré) — aucun appel de générateur aléatoire dans les cellules de code de la source "
                "(motifs `np.random.*`, `random.*`, `rng.*`, `torch.rand*`, `default_rng(`, `RandomState(`).")
    seeds = ("graines littérales de la source : " + ", ".join(f"`{t}` (cellule {i})" for i, t in alea["seeds"])
             if alea["seeds"] else "aucune graine littérale dans la source")
    head = f"ALÉA (mesuré) — tirages aléatoires dans {_cells(alea['cells'])} ; {seeds}. "
    if lang and lang.key == "rust":
        return (head + "Une valeur que la source tire au hasard n'est pas une donnée à recopier : la note "
                "« Aléa » de ce carnet nomme la voie attendue (générateur reproduit à l'identique, ou "
                "propriétés et invariants vérifiés), sans constante copiée d'une sortie Python.")
    return (head + "Une valeur "
            "que la source tire au hasard n'est pas une donnée à recopier, et sa non-reconstruction n'est jamais "
            "une dispense de comparaison : la note « Aléa » de ce carnet nomme la voie attendue (générateur "
            "reproduit à l'identique, ou cellule jugée sur invariants déclarés).")


def training_bullet(cells: list[int]) -> str | None:
    if not cells:
        return None
    return (f"Entraînement (mesuré) : {_cells(cells)} de la source entraîne{'' if len(cells) == 1 else 'nt'} un "
            "réseau de neurones ; ses scores dépendent des poids initiaux et des tirages de la bibliothèque, et ne "
            "sont pas demandés. Le carnet entraîne SA PROPRE politique ou son propre modèle et imprime ce qu'il "
            "mesure, sous le nom de la méthode réellement codée : un algorithme annoncé (SAC, PPO…) est "
            "implémenté, réseau et mise à jour compris, et le problème garde la difficulté de la source (une "
            "politique au hasard y échoue). Sont refusés : un score "
            "du carnet Python écrit en toutes lettres dans une sortie, et une recherche (politique, graine, "
            "paramètre) dont le critère est de retomber sur ce score. Chaque cellule qui affiche un score, ici ou "
            "plus bas, porte UNE ligne « invariants » dans la table `## Tolerances` — et aucune autre ligne pour la "
            "même cellule, sinon elle reste jugée à l'égalité stricte.")


def figure_bullet(figs: list[int], lang: Lang) -> str:
    if not figs:
        return ("Figures (mesuré) : la source ne trace aucune figure (aucune sortie `image/*` dans ses cellules "
                "exécutées, ni `plt.` dans le code d'une cellule non exécutée).")
    verb = "trace" if len(figs) == 1 else "tracent"
    # 29/12, CoursIA#35257: « les valeurs sont imprimées » made the port add lines the source does
    # not print, and `rust-conformance` compares the printed text line by line.
    checks = ("les valeurs qu'elle trace se lisent dans la figure (graduations chiffrées, étiquettes `<text>`) ; "
              "la cellule n'ajoute aucune ligne imprimée à celles de la source." if lang.key == "rust" else
              "les valeurs qu'elle trace sont imprimées et assertées.")
    return (f"Figures (mesuré) : {_cells(figs)} {verb} (sortie `image/*` d'une cellule exécutée, ou `plt.` "
            "dans le code d'une cellule non exécutée) ; "
            f"chaque figure est {lang.figure} ; {checks}")


def no_equivalent_bullet(found: list[tuple[str, list[int]]], lang: Lang) -> str | None:
    if not found:
        return None
    libs = " ; ".join(f"{label} ({_cells(cells, article=False)})" for label, cells in found)
    return (f"Sans équivalent {lang.gap} (mesuré) : {libs}. Le jumeau en fait une réimplémentation fidèle de ce "
            "que la source calcule, jamais une substitution par une autre méthode ; la formule réimplémentée "
            "est écrite dans le carnet.")


def _root(name: str) -> str:
    return name.split(".")[0]


def third_party_roots(nb: dict, local_roots=()) -> list[str]:
    """Top-level import roots of the source that are neither stdlib nor a declared local helper."""
    local = {_root(r) for r in local_roots}
    return sorted({_root(r) for r in import_roots(nb)} - STDLIB_ROOTS - local)


def validate_libraries(libs, file: str) -> list[dict]:
    """Shape of the `libraries` lines: package, pinned version, licence, verdict, roots; precedent optional."""
    if not isinstance(libs, list) or not libs:
        raise SpecError(f"{file}: « Bibliothèques NuGet » requires a non-empty list of qualified lines")
    for i, lib in enumerate(libs):
        if not isinstance(lib, dict):
            raise SpecError(f"{file}: libraries[{i}] is an object, got {type(lib).__name__}")
        missing = [k for k in LIBRARY_KEYS
                   if not isinstance(lib.get(k), str) or not lib[k].strip()]
        if missing:
            raise SpecError(f"{file}: libraries[{i}] missing {', '.join(missing)} "
                            "(package, version, license, verdict)")
        if not VERSION_PIN.match(lib["version"].strip()):
            raise SpecError(f"{file}: libraries[{i}] version must be pinned (e.g. 0.24.0), got {lib['version']!r}")
        roots = lib.get("roots")
        if not isinstance(roots, list) or not roots or any(not isinstance(r, str) or not r.strip() for r in roots):
            raise SpecError(f"{file}: libraries[{i}] roots is a non-empty list of import roots, got {roots!r:.60}")
        if "precedent" in lib and not isinstance(lib["precedent"], str):
            raise SpecError(f"{file}: libraries[{i}] precedent is a string, got {type(lib['precedent']).__name__}")
    return libs


def covered_roots(libs: list[dict]) -> set[str]:
    return {_root(r) for lib in libs for r in lib["roots"]}


def csharp_library_lines(spec: dict, nb: dict) -> tuple[list[dict], list[str]]:
    """A standard C# entry's qualified NuGet lines, or the refusal « à qualifier d'abord ».

    CoursIA #34786: the SOTA library first, the BCL only for a `from_scratch` accrétion. A third-party
    dependency the entry does not qualify blocks the spec; it never falls back to the BCL. A source with
    no third-party root needs no line: there is nothing to qualify.
    """
    file = spec["file"]
    local = spec.get("local_roots", [])
    if not isinstance(local, list) or any(not isinstance(r, str) or not r.strip() for r in local):
        raise SpecError(f"{file}: local_roots is a list of import roots, got {local!r:.60}")
    try:
        third_party = third_party_roots(nb, local)
    except SpecError as exc:
        raise SpecError(f"{file}: {exc}") from exc
    libs = spec.get("libraries")
    if not third_party and libs is None:
        return [], []
    if libs is None:
        raise SpecError(
            f"{file}: à qualifier d'abord — racines tierces sans ligne « Bibliothèques NuGet » : "
            f"{', '.join(third_party)} ; la BCL seule n'est plus le défaut (carte "
            "docs/reference/dotnet-ecosystem-map.md, CoursIA #34786) — ou déclarer from_scratch: true pour une "
            "accrétion from scratch")
    validate_libraries(libs, file)
    missing = [r for r in third_party if r not in covered_roots(libs)]
    if missing:
        raise SpecError(
            f"{file}: à qualifier d'abord — racines tierces sans ligne qualifiée : {', '.join(missing)} "
            "(ligne de la carte docs/reference/dotnet-ecosystem-map.md, ou local_roots si c'est un helper du dépôt)")
    return libs, third_party


def libraries_section(libs: list[dict], third_party: list[str]) -> str:
    """The « Bibliothèques NuGet » section: one row per qualified line, derived from the ecosystem map."""
    rows = [f"| `{'`, `'.join(lib['roots'])}` | {lib['package']} | {lib['version']} | {lib['license']} | "
            f"{lib['verdict']} | {lib.get('precedent') or 'aucun'} |" for lib in libs]
    pins = " ; ".join(f"`#r \"nuget: {lib['package']}, {lib['version']}\"`" for lib in libs)
    roots = ", ".join(f"`{r}`" for r in third_party) or "aucune"
    return (
        "## Bibliothèques NuGet\n\n"
        f"Racines tierces mesurées dans la source : {roots}. Chaque ligne vient de la carte "
        "[dotnet-ecosystem-map.md](dotnet-ecosystem-map.md) (CoursIA #34786) : paquet, version épinglée, licence, "
        "verdict, précédent. Une dépendance sans ligne qualifiée bloque la spec (« à qualifier d'abord ») ; elle "
        "ne retombe pas sur la BCL.\n\n"
        "| Racine source | Paquet NuGet | Version épinglée | Licence | Verdict | Précédent |\n"
        "|---|---|---|---|---|---|\n" + "\n".join(rows) + "\n\n"
        f"Lignes `#r` de tête, une seule fois chacune avant le premier usage : {pins}. Aucune autre "
        "bibliothèque : ni réseau, ni Lean, ni solveur ni accès au compendium privé."
    )


def no_dependency_section() -> str:
    """A standard C# twin whose source carries no third-party root: no NuGet line is needed."""
    return (
        "## Bibliothèques NuGet\n\n"
        "Racines tierces mesurées dans la source : aucune (stdlib et helpers du dépôt seulement) — aucune ligne "
        "NuGet, ni réseau, ni Lean, ni solveur ni accès au compendium privé."
    )


def amorce_section(libs: list[dict], bcl_only: bool = False) -> str:
    """The specifier's amorce: written and run once under `.net-csharp` before the page goes to the coder."""
    pins = (" ; ".join(f"`#r \"nuget: {lib['package']}, {lib['version']}\"`" for lib in libs)
            if libs else ("sans objet — BCL seule" if bcl_only else "sans objet — aucune dépendance tierce"))
    return (
        "## Amorce du spécifieur\n\n"
        "Écrite et exécutée une fois sous `.net-csharp` par le spécifieur, **avant** que la page parte au codeur ; "
        "une page sans amorce exécutée ne part pas au codeur (spec de portage, ligne 6 bis).\n\n"
        f"- `#r` de tête, épinglés : {pins}\n"
        "- Types centraux : <2 ou 3 déclarations (class, record, struct, alias de type) avec leur signature>\n"
        "- Premier appel : <la ou les lignes qui ouvrent l'usage du paquet> — sortie observée : <sortie>\n"
        "- Documentation d'API : <pages learn.microsoft.com ou du dépôt amont utiles au codeur>"
    )


def siblings_bullet(sibs: list[str], lang: Lang, folder: str) -> str:
    if not sibs:
        return (f"Fratrie (mesuré) : premier {lang.label} de sa série dans `{folder}/` ; aucun jumeau {lang.label} "
                "voisin dont suivre les conventions, les conventions générales s'appliquent.")
    return (f"Fratrie (mesuré) : jumeaux {lang.label} déjà dans `{folder}/` : " + ", ".join(f"`{s}`" for s in sibs) +
            " ; le jumeau en suit les conventions (en-tête, culture, formateurs, navigation).")


# ---- named clauses, referenced from the specs file by {"clause": <name>, ...params} -------------

def _no_twin(ctx: "Context", **_: object) -> str:
    other = "Rust" if ctx.lang.key == "csharp" else "C#"
    return (f"Aucun jumeau {other} de ce carnet n'est sur `{ctx.ref}` (mesuré {ctx.today}, `{ctx.ref_sha}`) : "
            "la source de vérité est le seul carnet Python, code ET sorties.")


def _readme_defer(ctx: "Context", prs: list, path: str, **_: object) -> str:
    # the shape is checked, never guessed: a string `prs` would render its characters ("#2 et #9 ...")
    if not isinstance(prs, list) or not prs or not all(
            (isinstance(p, int) and not isinstance(p, bool)) or (isinstance(p, str) and p.isdigit()) for p in prs):
        raise SpecError(f"clause 'readme_defer': prs is a non-empty list of PR numbers, got {prs!r:.60}")
    if not isinstance(path, str) or not path:
        raise SpecError(f"clause 'readme_defer': path is a non-empty string, got {path!r:.60}")
    prs = [str(p) for p in prs]
    many = len(prs) > 1
    return ("DÉROGATION MESURÉE à la puce générique « README de série mis à jour » : "
            + ("les PR OUVERTES " if many else "la PR OUVERTE ") + " et ".join(f"#{p}" for p in prs)
            + f" (recensement des PR ouvertes du {ctx.today}) " + ("modifient" if many else "modifie")
            + f" `{path}`. Ce grain n'y touche pas : il livre le carnet {ctx.lang.label}, le lien entrant dans le "
            "carnet Python source (qu'aucune PR ouverte ne modifie) et l'entrée `twin_pairs.d/` ; la ligne README "
            "sera posée après " + ("ces fusions" if many else "cette fusion")
            + ", pour ne jamais modifier le même fichier en parallèle.")


def _prose_run(ctx: "Context", cited: str = "", **_: object) -> str:
    base = (
        "Prose et aléa : une phrase markdown de la source qui cite un nombre dépendant du tirage ou d'un solveur "
        f"borné en temps ({cited}) ne se recopie PAS et ne se remplace PAS par le chiffre d'une exécution donnée "
        "(chaque exécution imprime les siens) : elle renvoie à la valeur imprimée par la cellule qui la produit et "
        "ne qualifie rien que cette valeur ne montre. ")
    if ctx.lang.key == "rust":
        return base + ("Aucun tableau ni registre de parité dans le carnet : au plus une phrase de conclusion sur "
                       "la fidélité au jumeau.")
    return base + ("Les valeurs de la source se citent dans le TABLEAU de la « Note de parité » (une ligne par "
                   "valeur), jamais dans une phrase.")


def _const(text: str) -> Callable[..., str]:
    return lambda ctx, **_: text


CLAUSES: dict[str, Callable[..., str]] = {
    "no_twin": _no_twin,
    "readme_defer": _readme_defer,
    "culture": _const(
        "Culture invariante épinglée en tête (`CultureInfo.InvariantCulture`) : le point décimal des sorties ne "
        "dépend pas de la machine, comme dans les jumeaux C# de la série déjà sur `main`."),
    "py_repr": _const(
        "Les sorties qui reproduisent un `repr` Python le font par des fonctions de formatage EXPLICITES, jamais "
        "par le formatage par défaut : `None` pour une référence nulle, `True`/`False`, un flottant entier écrit "
        "`0.0` (jamais `0`), le flottant le plus court qui se relit à l'identique (`0.001`), les dictionnaires "
        "`{'cle': valeur, ...}` dans l'ordre d'insertion de la source. Un pourcentage `{:.2%}` s'écrit "
        "`(100 * x).ToString(\"F2\") + \"%\"` : le format `P2` de la culture invariante insère une espace "
        "(`0.00 %`) que la source n'a pas."),
    "prose_run": _prose_run,
    "ortools": lambda ctx, version="9.15.6755", **_: (
        f"NuGet `Google.OrTools` en version `{version}` SEULEMENT (`#r \"nuget: Google.OrTools, {version}\"`, la "
        "version des jumeaux C# voisins de la série sur `main`) ; aucun autre NuGet, ni réseau, ni Lean, ni accès "
        "au compendium privé."),
    "nav": _const(
        "Navigation : un lien vers le carnet Python, avec le mot que la barre de navigation du carnet Python "
        "donne déjà à ses jumeaux — sa barre nomme ses jumeaux `[Version C#]` / `[Version Rust]` : le lien se lit "
        "`[Version Python]` ; sa barre ne nomme aucun jumeau : `[jumeau Python]`. "
        "Jamais un mot qu'aucun carnet de la série n'écrit. Les liens de fratrie pointent vers le jumeau du "
        "même langage quand il existe sur `main` (mesuré au moment de l'écrire), sinon vers le carnet Python — "
        "jamais vers un jumeau absent. Ne modifie AUCUN carnet Python de la série, hormis le lien entrant dans le "
        "carnet source."),
    "executed": _const(
        "La comparaison est EXÉCUTÉE et ses données sont NON VIDES : une cellule de code dont la sortie dit « non "
        "mesuré », « non attesté », « non recalculé » ou « aucune comparaison exécutée » est un rejet, sans "
        "exception. Un fait réellement hors de portée du jumeau se dit dans une cellule MARKDOWN, jamais dans la "
        "sortie d'une cellule de code."),
    "printed": _const(
        "Tolérances : une valeur flottante imprimée s'asserte à UNE UNITÉ de son dernier chiffre imprimé "
        "(`1.83e-03` → écart ≤ 1e-5 ; `89.48` → écart ≤ 0.01), jamais plus serré : un port fidèle peut arrondir de "
        "l'autre côté du dernier chiffre. Les entiers s'assertent EXACTEMENT. Les tolérances sont des constantes "
        "nommées, déclarées avant les calculs qui les utilisent."),
}


class SpecError(ValueError):
    """An entry the generator refuses (measured reason in the message)."""


@dataclass
class Context:
    lang: Lang
    ref: str
    ref_sha: str
    today: str


def render_note(item, ctx: Context) -> str:
    if isinstance(item, str):
        return item
    if isinstance(item, dict) and "clause" in item:
        name = item["clause"]
        params = {k: v for k, v in item.items() if k != "clause"}
        fn = CLAUSES.get(name) if isinstance(name, str) else None
        if fn is None:
            raise SpecError(f"unknown clause {name!r} (known: {', '.join(sorted(CLAUSES))})")
        try:
            return fn(ctx, **params)
        except TypeError as exc:
            # review ms#1990: readme_defer without `path` raised here and stopped the whole run
            raise SpecError(f"clause {name!r}: {exc}") from exc
    raise SpecError(f"a note is a string or {{'clause': ...}}, got {item!r}")


REQUIRED = ("file", "title", "grain", "parent", "source", "target")


def validate(spec) -> None:
    """The refusals that need no measure. main() runs them BEFORE the tree is read, so a bad entry is
    refused alone instead of aborting the entries after it (review ms#1990: an unknown `lang` or a
    missing `source` raised KeyError there)."""
    if not isinstance(spec, dict):
        raise SpecError(f"an entry is a JSON object, got {type(spec).__name__}: {spec!r:.60}")
    missing = [k for k in REQUIRED if not spec.get(k)]
    if missing:
        raise SpecError(f"{spec.get('file', '?')}: missing keys {', '.join(missing)}")
    if spec.get("lang", "csharp") not in LANGS:
        raise SpecError(f"{spec['file']}: unknown lang {spec['lang']!r} (known: {', '.join(sorted(LANGS))})")
    if not isinstance(spec.get("notes", []), list):
        raise SpecError(f"{spec['file']}: notes is a list, got {type(spec['notes']).__name__}")


@dataclass
class Measure:
    sha: str                    # blob id of the source notebook on the ref
    nb: dict
    target_on_ref: bool
    rust_on_ref: bool
    csharp_on_ref: bool
    folder_names: list[str] = field(default_factory=list)
    tree: object = None         # the git reader: the data-read rules ask it what the ref holds


def check_refusals(spec: dict, m: Measure, lang: Lang) -> None:
    if m.target_on_ref:
        raise SpecError(f"{spec['file']}: target {spec['target']} is already on the ref -- not a grain")
    if lang.key == "csharp" and m.rust_on_ref:
        raise SpecError(f"{spec['file']}: the Rust twin is on the ref -- the body would claim none")
    if lang.key == "rust" and not m.csharp_on_ref and not spec.get("allow_no_csharp"):
        raise SpecError(f"{spec['file']}: no C# twin on the ref -- a Rust port starts from the C# port "
                        "(set allow_no_csharp to override, with the reason in the notes)")


def _port_acceptance() -> str:
    return (
        "Rejouer les MÊMES entrées que la source et retrouver les MÊMES valeurs : chaque quantité que la source "
        "affiche est CALCULÉE et AFFICHÉE par la cellule du jumeau (sortie réelle), jamais comparée en dur à une "
        "valeur du jumeau Python. Aucun échafaudage de vérification de parité dans le carnet (CoursIA#31679) : "
        "pas d'assertion contre une sortie du jumeau, pas de renvoi à un numéro de cellule de la source (il "
        "devient faux dès qu'une cellule y est insérée), pas de `throw` de contrôle qui empêcherait l'apprenant "
        "de changer un paramètre. La parité vit HORS du carnet — attestation `scripts/notebook_tools/"
        "twin_pairs.d/` et garde `twin-parity-changed` ; le carnet garde au plus UNE phrase de conclusion sur "
        "la fidélité au jumeau.")


def _rust_acceptance() -> str:
    return (
        "Environnement et contrôles du carnet Rust : n'imprime jamais une version de bibliothèque Python "
        "(numpy, matplotlib, networkx, pulp…) ni « Imports OK » ; si la source annonce son environnement, annonce "
        "celui du carnet Rust, par exemple « Rust, bibliothèque standard seule ; graine 7 ». Aucun nombre lu dans "
        "une sortie Python ne devient un `assert!` : vérifie une propriété vraie pour toute entrée ou une valeur "
        "retrouvée par une seconde voie (recomptage, formule fermée). Changer une graine, taille ou budget ne doit "
        "jamais faire paniquer une cellule (valeurs strictement positives : une taille ou un budget nul "
        "n'est pas un cas à traiter) ; un écart se teste avec `.abs()`, jamais une expression contre "
        "elle-même. Le carnet ne parle pas de sa vérification : ni « registre de conformité », ni numéro de "
        "cellule de la source, ni commentaire « comme en Python ». La fidélité au jumeau tient en au plus UNE "
        "phrase de conclusion.")


def render_body(spec: dict, m: Measure, ctx: Context) -> str:
    validate(spec)
    lang = ctx.lang
    check_refusals(spec, m, lang)
    nb = m.nb
    rows = inventory(nb, lang, tuple(spec.get("force_solved", ())), tuple(spec.get("force_exo", ())),
                     tuple(spec.get("force_pre", ())))
    folder = str(PurePosixPath(spec["target"]).parent)
    try:
        notes = [render_note(n, ctx) for n in spec.get("notes", [])]
    except SpecError as exc:
        raise SpecError(f"{spec['file']}: {exc}") from exc
    from_scratch = bool(spec.get("from_scratch"))
    # ms#2132: the data files the source reads are measured, named and resolved; a relative read
    # whose file is on no path of the ref refuses the spec here, at the door.
    reads = detect_data_reads(nb)
    data_bullet = None
    if reads:
        data_bullet = data_reads_bullet(
            resolve_data_reads(reads, m.tree, spec, folder, m.folder_names), lang)
    libs: list[dict] = []
    third_party: list[str] = []
    if lang.key == "csharp" and not from_scratch:
        libs, third_party = csharp_library_lines(spec, nb)
    # CoursIA #34786: the « Sans équivalent BCL » bullet is for a C# `from_scratch` accrétion only, and
    # for Rust (std) as before. A standard C# twin states its libraries in the « Bibliothèques NuGet » section.
    gap = no_equivalent_bullet(detect_no_equivalent(nb), lang) if (lang.key == "rust" or from_scratch) else None
    measured = [alea_bullet(detect_alea(nb), lang), figure_bullet(detect_figures(nb), lang)]
    training = training_bullet(detect_training(nb))
    measured += [training] if training else []
    measured += [gap] if gap else []
    measured += [data_bullet] if data_bullet else []
    measured.append(siblings_bullet(siblings(m.folder_names, spec["target"], lang), lang, folder))
    if lang.key == "rust" and m.csharp_on_ref:
        measured.append(f"Jumeau C# sur `{ctx.ref}` : `{twin_of(spec['source'], 'csharp')}` — référence d'IDIOMES "
                        "seulement (le travail d'adaptation du premier portage), sans en copier les sorties.")
    ncode = len(rows)
    readme = spec.get("readme", "ligne du README de série mise à jour")
    # CoursIA #34786: `BCL seule` is written for a C# `from_scratch` accrétion only; a standard C#
    # twin's dependencies are the « Bibliothèques NuGet » section; Rust keeps `std seulement`.
    deps_bullet = spec.get("deps_clause") or (lang.deps_default if (lang.key == "rust" or from_scratch) else None)
    bullets = [
        _rust_acceptance() if lang.key == "rust" else _port_acceptance(),
        *measured,
        f"Les données et références que le jumeau Python AFFICHE et que le carnet {lang.label} reprend telles "
        "quelles restent des données CITÉES, marquées comme telles : jamais les présenter comme recalculées ici, "
        "et jamais désignées par un numéro de cellule de la source.",
        "Les exercices de la source deviennent des stubs compilables et exécutables sans erreur volontaire, "
        "`// TODO etudiant`, sans solution et sans indice AJOUTÉ : les consignes et les indices écrits dans la "
        "source sont conservés.",
        *notes,
        *([deps_bullet] if deps_bullet else []),
        lang.link.format(readme=readme),
        lang.pairs,
        lang.run,
        "Le grain est clos sur une PR vérifiée, pas sur une tentative.",
    ]
    deps = ", ".join(import_roots(nb)) or "aucun import"
    table = "\n".join(render_row(r) for r in rows)
    extra = ""
    if lang.key == "csharp":
        if libs:
            extra = "\n\n" + libraries_section(libs, third_party) + "\n\n" + amorce_section(libs)
        elif from_scratch:
            extra = "\n\n" + amorce_section([], bcl_only=True)
        else:
            extra = "\n\n" + no_dependency_section() + "\n\n" + amorce_section([])
    return (f"{spec['title']}\nGrain: {spec['grain']}\n\nParent : #{spec['parent']}\n\n## Objet\n\n"
            f"{spec.get('objet', '')}\n\n"
            f"- Source Python : `{spec['source']}` ({len(nb.get('cells', []))} cellules, {ncode} code)\n"
            f"- Cible {lang.label} : `{spec['target']}` (à créer)\n"
            f"- Noyau canonique : {lang.kernel} ; toutes cellules code exécutées.\n\n"
            "## Cellules à porter\n\n"
            f"| Index source | Première ligne (verbatim) | Archétype | {lang.equivalent} |\n|---|---|---|---|\n"
            f"{table}{extra}\n\n## Acceptation\n\n" + "\n".join(f"- {b}" for b in bullets) +
            f"\n\nDépendances mesurées : {deps}\n\n---\n"
            f"*Depot depuis la spec a blanc (mandat user 20/11) : inventaire de cellules extrait VERBATIM du carnet "
            f"source `{m.sha[:12]}` (arbre `{ctx.ref}` = `{ctx.ref_sha}`) ; ce depot n'affirme aucune valeur "
            "numerique par lui-meme (celles des titres et des notes sont recopiees de la source). Archetype = "
            f"classification indicative, equivalents {lang.label} a affiner par le producteur.*\n")


# ---- the git reader: read-only, one repo given on the command line ------------------------------

class GitTree:
    def __init__(self, repo: str, ref: str = "origin/main") -> None:
        self.repo, self.ref = repo, ref
        self._paths: list[str] | None = None

    def _git(self, *args: str) -> subprocess.CompletedProcess:
        return subprocess.run(["git", "-C", self.repo, *args], capture_output=True)

    def short_sha(self) -> str:
        return self._git("rev-parse", "--short=10", self.ref).stdout.decode("utf-8").strip()

    def exists(self, path: str) -> bool:
        return self._git("cat-file", "-e", f"{self.ref}:{path}").returncode == 0

    def blob(self, path: str) -> tuple[str, str]:
        r = self._git("rev-parse", f"{self.ref}:{path}")
        if r.returncode != 0:
            raise SpecError(f"{path} is not on {self.ref}")
        sha = r.stdout.decode("utf-8").strip()
        try:
            return sha, self._git("cat-file", "-p", sha).stdout.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise SpecError(f"{path} on {self.ref} is not UTF-8 text ({exc.reason} at byte {exc.start})") from None

    def list_dir(self, folder: str) -> list[str]:
        r = self._git("ls-tree", "-z", "--name-only", self.ref, folder.rstrip("/") + "/")
        return [p for p in r.stdout.decode("utf-8").split("\0") if p]

    def all_paths(self) -> list[str]:
        """Every path of the ref, read once and kept (the data-read rules ask the whole tree).

        The data-read rules of ms#2132 ask whether the file a source reads is on the ref, and
        under which folder: that is a question about every path, so the tree is listed once.
        """
        if self._paths is None:
            r = self._git("ls-tree", "-r", "-z", "--name-only", self.ref)
            if r.returncode != 0:
                raise SpecError(f"cannot list the paths of {self.ref}: "
                                f"{r.stderr.decode('utf-8', 'replace').strip()[:200]}")
            self._paths = [p for p in r.stdout.decode("utf-8").split("\0") if p]
        return self._paths

    def list_tree(self, root: str) -> list[str]:
        """Every path of the ref under `root`, recursively (candidate selection reads it once).

        `-z`: without it git C-quotes a non-ASCII path (`"GenAI/.../Cr\\303\\251ateur...ipynb"`),
        which then names no blob.
        """
        r = self._git("ls-tree", "-r", "-z", "--name-only", self.ref, "--", root.rstrip("/") + "/")
        if r.returncode != 0:
            raise SpecError(f"cannot list {root} on {self.ref}: "
                            f"{r.stderr.decode('utf-8', 'replace').strip()[:200]}")
        return [p for p in r.stdout.decode("utf-8").split("\0") if p]

    def iter_blobs(self, paths):
        """Yield `(path, text)` in the given order over ONE `git cat-file --batch`.

        A per-blob `rev-parse` + `cat-file -p` pair costs two process spawns; a tree sweep of
        the CoursIA notebooks measured ~25 min with it. One batch process reads the same tree
        in seconds. A path the ref does not hold, a non-blob, and a blob that is not UTF-8 all
        yield `(path, None)` and the sweep CONTINUES: one unreadable file must not blind the
        caller to the ones after it (a generator that raised here would be dead).
        """
        paths = list(paths)
        if not paths:
            return
        proc = subprocess.Popen(["git", "-C", self.repo, "cat-file", "--batch"],
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        try:
            for path in paths:
                proc.stdin.write(f"{self.ref}:{path}\n".encode("utf-8"))
                proc.stdin.flush()
                header = proc.stdout.readline().decode("utf-8", "replace").rstrip("\n")
                parts = header.split()
                if len(parts) != 3:                  # `<spec> missing` / `ambiguous`
                    yield path, None
                    continue
                sha, kind, size = parts
                data = proc.stdout.read(int(size))
                proc.stdout.read(1)                  # the newline that follows the content
                if kind != "blob":
                    yield path, None
                    continue
                try:
                    yield path, data.decode("utf-8")
                except UnicodeDecodeError:
                    yield path, None
        finally:
            proc.stdin.close()
            proc.kill()
            proc.wait()


def _front_matter():
    """nb_coder_front_matter.py, loaded by path (same folder)."""
    import importlib.util
    module_spec = importlib.util.spec_from_file_location(
        "nb_coder_front_matter", Path(__file__).resolve().with_name("nb_coder_front_matter.py"))
    module = importlib.util.module_from_spec(module_spec)
    module_spec.loader.exec_module(module)
    return module


def measure(tree, spec: dict) -> Measure:
    sha, raw = tree.blob(spec["source"])
    try:
        nb = json.loads(raw)
    except ValueError as exc:
        raise SpecError(f"{spec['file']}: source {spec['source']} is not notebook JSON on the ref ({exc})") from None
    if not isinstance(nb, dict) or not isinstance(nb.get("cells", []), list):
        raise SpecError(f"{spec['file']}: source {spec['source']} is JSON but not a notebook (no cell list)")
    # Cells are numbered as the port numbers them: without a Quarto front-matter cell.
    nb = _front_matter().without_front_matter(nb)
    return Measure(sha=sha, nb=nb, target_on_ref=tree.exists(spec["target"]),
                   rust_on_ref=tree.exists(twin_of(spec["source"], "rust")),
                   csharp_on_ref=tree.exists(twin_of(spec["source"], "csharp")),
                   folder_names=tree.list_dir(str(PurePosixPath(spec["target"]).parent)),
                   tree=tree)


def load_specs(path: Path) -> list[dict]:
    data = json.loads(path.read_text(encoding="utf-8"))
    if isinstance(data, list):
        return data
    defaults = data.get("defaults", {})
    # a non-object entry is kept as is, for validate() to refuse it alone
    return [{**defaults, **s} if isinstance(s, dict) else s for s in data.get("specs", [])]


GRAIN_TAG_TIMEOUT_S = 60.0


def grain_tag_verdict(tag: Path, body: Path) -> dict | None:
    """Replay the repo's grain_tag.py on a draft body and keep its VERDICT, not its exit code:
    the tool returns 0 whatever the body holds and publishes `present`/`tier_valid`/
    `genre_valid`/`short_header_complete` as JSON on stdout (read in CoursIA scripts/grain_tag.py,
    29/11) — a recorded rc is therefore a structural zero. A tool that prints anything else is
    recorded by its rc alone, never silently dropped. None: no tool to replay. A tool that does not
    answer within GRAIN_TAG_TIMEOUT_S is killed and recorded as a timeout, never waited on."""
    if not tag.is_file():
        return None
    try:
        r = subprocess.run([sys.executable, "-X", "utf8", "-I", str(tag), "--body-file", str(body)],
                           capture_output=True, text=True, encoding="utf-8", errors="replace",
                           timeout=GRAIN_TAG_TIMEOUT_S)
    except subprocess.TimeoutExpired:
        return {"rc": None, "verdict": "timeout"}
    try:
        v = json.loads(r.stdout or "")
    except ValueError:
        return {"rc": r.returncode, "verdict": "unparsed"}
    if not isinstance(v, dict):
        return {"rc": r.returncode, "verdict": "unparsed"}
    return {"rc": r.returncode, "present": v.get("present"),
            "tier_valid": v.get("tier_valid"), "genre_valid": v.get("genre_valid"),
            "short_header_complete": v.get("short_header_complete")}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--repo", required=True, help="checkout of the notebook repository (read-only use)")
    ap.add_argument("--specs", required=True, type=Path)
    ap.add_argument("--out", required=True, type=Path)
    ap.add_argument("--ref", default="origin/main")
    ap.add_argument("--grain-tag", default=None,
                    help="path of grain_tag.py to run on each body (default: <repo>/scripts/grain_tag.py if present)")
    args = ap.parse_args(argv)
    if (args.out / "specs.json").resolve() == args.specs.resolve():
        print(f"--out {args.out} would overwrite the specs file {args.specs} with specs.json", file=sys.stderr)
        return 1
    tree = GitTree(args.repo, args.ref)
    ref_sha = tree.short_sha()
    if not ref_sha:
        print(f"cannot resolve {args.ref} in {args.repo}", file=sys.stderr)
        return 1
    today = datetime.now(timezone.utc).strftime("%d/%m")
    tag = Path(args.grain_tag) if args.grain_tag else Path(args.repo) / "scripts" / "grain_tag.py"
    args.out.mkdir(parents=True, exist_ok=True)
    written, refused = [], []
    for spec in load_specs(args.specs):
        try:
            validate(spec)
            ctx = Context(lang=LANGS[spec.get("lang", "csharp")], ref=args.ref, ref_sha=ref_sha, today=today)
            m = measure(tree, spec)
            body = render_body(spec, m, ctx)
        except SpecError as exc:
            refused.append(str(exc))
            print(f"REFUSED {exc}")
            continue
        p = args.out / f"{spec['file']}.md"
        p.write_text(body, encoding="utf-8", newline="\n")
        gv = grain_tag_verdict(tag, p)
        written.append({"file": spec["file"], "title": spec["title"], "source": spec["source"],
                        "target": spec["target"], "source_blob": m.sha, "ref": ref_sha, "grain_tag": gv})
        print(f"{spec['file']:<20} code={sum(1 for _ in code_cells(m.nb)):2d} bytes={len(body):5d} "
              f"blob={m.sha[:12]} grain_tag={gv}")
    (args.out / "specs.json").write_text(json.dumps(written, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"ref {args.ref}={ref_sha} | written {len(written)} | refused {len(refused)}")
    return 2 if refused else 0


if __name__ == "__main__":
    sys.exit(main())
