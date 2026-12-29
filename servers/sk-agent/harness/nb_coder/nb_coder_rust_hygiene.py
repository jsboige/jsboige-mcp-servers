"""Hygiene of a Rust port of a Python notebook: what a reviewer refuses at every PR.

Measured on 22/12 (CoursIA reviews of #33630, #33640, #33642, #33648, #33650, #33651: six
ports, six CHANGES_REQUESTED). `rust-conformance` compares outputs, so it is blind to -- and
sometimes rewards -- the defects below:

- `python-banner`     a Rust cell prints the version of a Python library, or « Imports OK :
                      numpy, matplotlib »;
- `failing-macro`     `panic!`, `todo!`, `unimplemented!` or `unreachable!` in a code cell: the
                      consuming repo's contract C.1 (`check_rust_notebook_contract.py`), which
                      its CI enforces and no gate read before the push (22/12, CoursIA#33745
                      cell 19: every gate was green on it);
- `twin-literal`      advisory: an assertion may carry a number read in the twin's OUTPUTS;
                      legitimate budgets and arithmetic constants can match too;
- `copied-result`     a printed line without a placeholder carries a decimal the twin computed
                      (in its outputs, in none of its code cells): the cell prints the twin's
                      result instead of its own (29/12, CoursIA#35258, RL-03 cells 20 and 26:
                      `println!("SAC Parking : reward moyen=-84.19 +/- 71.91")`);
- `aimed-result`      a condition measures the distance to such a decimal: the cell searches for the
                      settings that give the twin's result (29/12, same issue, RL-02: a loop of
                      30 000 random policies stopped on the published score);
- `library-log`       the cell prints, from a string of its own, a line only another program writes: the
                      log of a Python library, the summary of a `lake build`, matplotlib's repr
                      (29/12, CoursIA#35258, RL-03: « Wrapping the env in a DummyVecEnv. » in five
                      cells of a page that runs no such library);
- `fake-video`        a video file written by the standard library, which encodes none (same page:
                      `sac-parking-step-0-to-step-500.mp4` held the text `frames=500 seed=42`);
- `assert-no-abs`     `a - b < 1e-9` without `.abs()` holds for every b above a;
- `argmax-last`       `enumerate().max_by(…)` keeps the LAST of equal maxima, `np.argmax` the first: a
                      uniform start then gives another index (29/12, CoursIA#35257, ICT-15c: the
                      dominant strategy never changed in the port, and its prose said so);
- `parity-talk`       the notebook speaks of its own conformance check, or cites a cell number
                      of the source; read in the Rust direction AND in the C# one
                      (`split_csharp`): a port that says « conforme au registre de
                      conformité » is the same defect whichever language it is written in
                      (CoursIA#30919, PyDS-02, 22/12);
- `fn-redefined`      a later cell defines an exercise stub again (under evcxr the last definition
                      wins and the learner's solution is erased), or a function under another
                      signature;
- `python-name`       the prose names, in backticks, a function or a variable of the Python twin
                      that this notebook does not have;
- `docstring-lost`    an exercise function lost the docstring that said what to return;
- `svg-out-of-frame`  a figure draws outside its own `viewBox`;
- `tracker-line`      « Carnet issu de l'EPIC #… » copied from the twin, or a ticket (`Epic #N`,
                      `See #N`) before the first code cell;
- `paragraph-lost`    a paragraph of the twin's prose is nowhere in the port.

Pure functions on two parsed notebooks: no git, no network, no kernel. Every finding is
`{"cell", "rule", "text"}`, the text says what to do. Precision over recall: a rule that is
not sure says nothing, the independent verifier still reads the notebook.
"""
from __future__ import annotations

import json
import re
import unicodedata
from pathlib import Path

PY_LIBS = (r"numpy|matplotlib|networkx|scipy|pandas|pulp|nashpy|seaborn|scikit-learn|sklearn|"
           r"sympy|ortools|statsmodels|torch|tqdm|numba|plotly|pyspiel|open_spiel")

# A line that ONLY announces an environment. One grammar for two gates: `rust-conformance`
# drops these lines from both sides, `python-banner` refuses the Python ones in a Rust cell.
# With a grammar each, copying `Imports OK : numpy` satisfied the first and failed the
# second, and `Rust, bibliothèque standard seule` did the reverse (review of #2331, 22/12).
# The WHOLE line has to be made of the words below: `numpy 2.4.4 : score=123` is a result.
_W = r"[^\S\r\n]"
_SEP = rf"(?:[,;|:=/()+&·•—–.!✓✔✅*-]|{_W})"
_SEED = rf"(?:graine|seed){_W}*[:=]?{_W}*\d+"
_VERSION = r"v?\d+\.\d+(?:\.\d+)?(?:[a-z]+\d*)?(?!\w|\.\d)"
_ANNOUNCE = (r"imports?|import[ée]e?s?|loaded|ok|r[ée]ussis?|charg[ée]e?s?|pr[êe]te?s?|versions?|"
             r"configuration|termin[ée]e?s?|environne?ment|et|and")


def _env_line(names: str, others: str, needs: str) -> str:
    """Pattern source of a line made of `names`, `others`, versions and a seed, and nothing
    else; one of `names` and one of `needs` must be on it."""
    token = rf"(?:(?:{names}|{others}|{_ANNOUNCE})(?!\w)|{_SEED}|{_VERSION})"
    return (rf"(?im:^(?=[^\n]*\b(?:{names})\b)(?=[^\n]*(?:{needs}))"
            rf"{_SEP}*{token}(?:{_SEP}+{token})*{_SEP}*\r?$)")


# A bare list of libraries, or `numpy 12.34` in a timing table, announces nothing: a
# three-part version, an import, a configuration or « environnement prêt » has to be there
# (`Environnement pret : numpy + matplotlib`, CoursIA#33923 c2, 23/12: only the Rust half of
# the pair was read as a banner, and the gate compared the twin's line with nothing).
PY_ENV_LINE_SRC = _env_line(
    PY_LIBS + r"|python",
    r"itertools|dataclasses|collections|functools|typing|random|math|json|time|heapq|copy|abc|"
    r"statistics|fractions|pathlib|stdlib|only|np|plt|nx|pd",
    rf"\d\.\d+\.\d|\bimport|\bcharg|\bversion|\bloaded|\bconfiguration|\benvironne?ment{_W}+pr[êe]t"
    rf"|\bpython{_W}*[:=]?{_W}*3\.")
RUST_ENV_LINE_SRC = _env_line(
    r"rust|rustc|evcxr",
    r"std|stdlib|only|seule?s?|seulement|biblioth[èe]que|library|standard|sans|aucune?|crates?|externes?|"
    r"[ée]dition|20\d\d",
    r"")
# What a Python library prints by itself, at the start of a line, and the name of a Python type anywhere
# in it. Closed list, each entry read in the committed outputs of a CoursIA notebook on 29/12:
# stable-baselines3, moviepy, pip, PyMC, scikit-learn, transformers, `warnings`. `rust-conformance`
# asks no port for these lines.
LIBRARY_LINE_SRC = (
    r"(?m:^[^\S\r\n]*(?:Wrapping the env (?:with|in) a |Using (?:cpu|cuda)(?::\d+)? device\b|[Mm]ovie[Pp]y - |"
    r"Requirement already satisfied|Successfully installed |Auto-assigning NUTS |Initializing NUTS |"
    r"(?:Multiprocess|Sequential) sampling \(|Sampling \d+ chains? for |Fitting \d+ folds for each of |"
    r">?(?:NUTS|BinaryGibbsMetropolis): \[|CompoundStep\b|We recommend running at least \d+ chains |"
    r"The (?:rhat statistic is larger|effective sample size per chain is smaller) than |"
    r"There were \d+ divergences after tuning|"
    r"Some weights of |Loading (?:weights|checkpoint shards):|\S+\.py:\d+: \w*Warning: ))"
    r"|<class '[\w.]+'>")
# A `lake build` a port does not run, and matplotlib's text for a picture: refused when copied too.
LAKE_SUMMARY_SRC = r"Build completed successfully \(\d+ jobs?\)"
FIGURE_REPR_SRC = r"<Figure size \d[^>\n]*>"
_FOREIGN_LINE_RE = re.compile("|".join((LIBRARY_LINE_SRC, LAKE_SUMMARY_SRC, FIGURE_REPR_SRC)))
_VIDEO_RE = re.compile(r'"[^"\n]*\.(?:mp4|webm|avi|mkv)"')
_FILE_WRITE_RE = re.compile(r"\bfs::write\s*\(|\bFile::create\s*\(")
_PY_ENV_LINE_RE = re.compile(PY_ENV_LINE_SRC)
_RUST_ENV_LINE_RE = re.compile(RUST_ENV_LINE_SRC)
_NUM_RE = re.compile(r"(?<![\w.])\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?")
_OUT_NUM_RE = re.compile(r"(?<![\w.])\d+(?:[ ,\u202f\u00a0]\d{3})+(?:\.\d+)?|(?<![\w.])\d+(?:\.\d+)?(?:[eE][+-]?\d+)?")
_ASSERT_RE = re.compile(r"\b(?:debug_)?assert(?:_eq|_ne)?!\s*\(")
_REF_BINDING_RE = re.compile(
    r"\b(?:let|const|static)\s+(?:mut\s+)?(\w*(?:attendu|expected|reference|jumeau|python|source)\w*)[^=;]*=",
    re.IGNORECASE)
_FN_RE = re.compile(r"(?m)^[ \t]*(?:pub\s+)?fn\s+(\w+)\s*(?:<[^>{;]*>)?\s*\(")
_TODO_RE = re.compile(r"(?i)\bTODO\b|[àa] compl[ée]ter")
# The parity talk, in two directions. The WORDS are the same in both: a port that
# announces its own conformance check, or names the source in a cell number, is the
# same defect whichever language it is written in. Only the registry each direction
# names differs: `rust_conformance.d/` for the Rust ports, `twin_pairs.d/` and the
# `twin-parity-changed` guard for the C# ones.
_PARITY_CODE_CORE = (r"registre de conformit|conformance|parit[ée] (?:avec|python|du jumeau|stricte)"
                     r"|(?:jumeau|carnet|source|sortie|version)s? python|comme en python|identique au python")
_PARITY_MD_CORE = (r"registre de conformit|conformance|garde de parit[ée]|mesure de parit[ée]")
# Rust: the port names its own `rust_conformance.d/` attestation.
_PARITY_CODE_RE = re.compile(r"(?i)rust_conformance|" + _PARITY_CODE_CORE)
_PARITY_MD_RE = re.compile(r"(?i)rust_conformance|twin_pairs|" + _PARITY_MD_CORE)
# C# (CoursIA#30919, PyDS-02): the parity lives OUTSIDE the notebook, in the
# `twin_pairs.d/` attestation and the `twin-parity-changed` guard -- the C# twin
# names no `rust_conformance.d/`.
_PARITY_CODE_RE_CS = re.compile(r"(?i)twin_pairs|twin-parity-changed|" + _PARITY_CODE_CORE)
_PARITY_MD_RE_CS = re.compile(r"(?i)twin_pairs|twin-parity-changed|" + _PARITY_MD_CORE)
_CELL_REF_RE = re.compile(r"(?i)\bcellules?\s+(?:n[o°]\s*)?\d+")
_EPIC_RE = re.compile(r"(?i)carnet (?:issu|n[ée]) de l['’ ]epic\b")
_TICKET_RE = re.compile(r"(?i)\b(?:epic|see|part\s+of|refs?|closes?|issue)\b[\s:*\[(]*#\d+")
_IDENT_IN_TICKS_RE = re.compile(r"(?<!`)`([A-Za-z_]\w{2,})(?:\([^`]*\)|\[[^`]*\])?`(?!`)")
_MAX_BY_RE = re.compile(r"\.(max_by(?:_key)?)\s*\(")
_PY_ARGMAX_RE = re.compile(r"\bargmax\s*\(|\bidxmax\s*\(|\bmax\s*\([^\n]*\bkey\s*=|\.index\(\s*max\(")
_SMALL_TOL_RE = re.compile(r"<=?\s*(?:\d+(?:\.\d+)?[eE]-\d+|0\.0\d*)\s*$")
_SVG_RE = re.compile(r"<svg\b.*?</svg>", re.DOTALL)
SVG_SLACK = 1.0              # a stroke may touch the edge
PARAGRAPH_MIN_WORDS = 14     # a shorter paragraph is a title, a legend, a transition
PARAGRAPH_FOUND_SHARE = 0.45  # share of its long words the port must still hold
PROSE_KEPT_SHARE = 0.7       # below, the port rewrote the prose: nothing is « lost »


def _text(value) -> str:
    return "".join(value) if isinstance(value, list) else str(value or "")


def _source(cell: dict) -> str:
    return _text(cell.get("source"))


def stream_text(cell: dict) -> str:
    """What the cell prints: streams and `text/plain`, never a figure."""
    out = []
    for o in cell.get("outputs") or []:
        out.append(_text(o.get("text")))
        out.append(_text((o.get("data") or {}).get("text/plain")))
    return "".join(out)


def split_rust(src: str) -> tuple[str, str, str]:
    """`(code, comments, strings)` of a Rust source, each with the others blanked: same
    length, same line breaks. Raw strings, char literals and lifetimes are told apart."""
    code, comm, strs = [], [], []
    i, n = 0, len(src)

    def put(kind: int, text: str) -> None:
        blank = "".join(c if c == "\n" else " " for c in text)
        for k, buf in enumerate((code, comm, strs)):
            buf.append(text if k == kind else blank)

    while i < n:
        c = src[i]
        if src.startswith("//", i):
            j = src.find("\n", i)
            j = n if j < 0 else j
            put(1, src[i:j])
        elif src.startswith("/*", i):
            depth, j = 1, i + 2
            while j < n and depth:
                if src.startswith("/*", j):
                    depth, j = depth + 1, j + 2
                elif src.startswith("*/", j):
                    depth, j = depth - 1, j + 2
                else:
                    j += 1
            put(1, src[i:j])
        elif c in "rb" and (m := re.match(r'(?:b?r)(#*)"', src[i:])) and not (i and (src[i - 1].isalnum() or src[i - 1] == "_")):
            end = src.find('"' + m.group(1), i + m.end())
            j = n if end < 0 else end + 1 + len(m.group(1))
            put(2, src[i:j])
        elif c == '"':
            j = i + 1
            while j < n and src[j] != '"':
                j += 2 if src[j] == "\\" else 1
            j = min(n, j + 1)
            put(2, src[i:j])
        elif c == "'" and (m := re.match(r"'(?:\\.[^']*|[^\\'])'", src[i:])):
            j = i + m.end()
            put(2, src[i:j])
        else:
            j = i + 1
            put(0, c)
        i = j
    return "".join(code), "".join(comm), "".join(strs)


# The opening of a C# string: its prefix, then one quote, or three and more for a raw one.
_CS_STRING_OPEN_RE = re.compile(r'(@\$|\$@|@|\$*)("{3,}|")')


def _csharp_plain_end(src: str, i: int) -> int:
    """Index just after the closing quote of the plain string opening at `i`."""
    n, j = len(src), i + 1
    while j < n:
        c = src[j]
        if c == "\\":
            j += 2
            continue
        if c == '"':
            return j + 1
        j += 1
    return n


def _csharp_string_end(src: str, i: int, verbatim: bool, interpolated: bool) -> int:
    """Index just after the closing quote of the string literal opening at `i`.

    A verbatim string (`@"..."`) doubles its quotes instead of escaping them; an
    interpolated one (`$"..."`, `$@"..."`, `@$"..."`) opens a hole on `{`, where a
    nested string may carry its own quotes -- the hole is read as code, so the
    literal does not end there."""
    n, j, depth = len(src), i + 1, 0
    while j < n:
        c = src[j]
        if depth:
            if c == '"':
                j = _csharp_plain_end(src, j)
                continue
            if c == "{":
                depth += 1
            elif c == "}":
                depth -= 1
            j += 1
            continue
        if interpolated and c == "{":
            depth = 1
            j += 1
            continue
        if c == "\\" and not verbatim:
            j += 2
            continue
        if c == '"':
            if verbatim and j + 1 < n and src[j + 1] == '"':
                j += 2
                continue
            return j + 1
        j += 1
    return n


def split_csharp(src: str) -> tuple[str, str, str]:
    """`(code, comments, strings)` of a C# source, each with the others blanked: same
    length, same line breaks.

    Read the shapes of the language, not the ones of Rust: `//` and `/* */` comments,
    plain `"..."`, verbatim `@"..."`, interpolated `$"..."`, `$@"..."` and `@$"..."`
    strings, and the character literals. A C# port that says « conforme au registre
    de conformité » in a comment or in a string says it in either language: the rule
    reads the same prose (CoursIA#30919, PyDS-02, 22/12)."""
    code, comm, strs = [], [], []
    i, n = 0, len(src)

    def put(kind: int, text: str) -> None:
        blank = "".join(c if c == "\n" else " " for c in text)
        for k, buf in enumerate((code, comm, strs)):
            buf.append(text if k == kind else blank)

    while i < n:
        c = src[i]
        if src.startswith("//", i):
            j = src.find("\n", i)
            j = n if j < 0 else j
            put(1, src[i:j])
        elif src.startswith("/*", i):
            # C# does not nest block comments
            j = src.find("*/", i + 2)
            j = n if j < 0 else j + 2
            put(1, src[i:j])
        elif m := _CS_STRING_OPEN_RE.match(src, i):
            prefix, quotes = m.groups()
            if len(quotes) > 1 and "@" not in prefix:
                # raw string literal (C# 11): closed by as many quotes as it was opened with
                j = src.find(quotes, m.end())
                j = n if j < 0 else j + len(quotes)
            else:
                j = _csharp_string_end(src, m.start(2), verbatim="@" in prefix,
                                       interpolated="$" in prefix)
            put(2, src[i:j])
        elif c == "'" and (m := re.match(r"'(?:\\.|[^\\'])'", src[i:])):
            j = i + m.end()
            put(2, src[i:j])
        else:
            j = i + 1
            put(0, c)
        i = j
    return "".join(code), "".join(comm), "".join(strs)


def _balanced(code: str, start: int) -> int:
    """Index just after the bracket that closes the one at `start - 1`."""
    depth, i = 1, start
    while i < len(code) and depth:
        depth += (code[i] in "([{") - (code[i] in ")]}")
        i += 1
    return i


# A cell whose last expression is a block displays the block's value, and evcxr displays the
# unit value too: `()` under the output, or beside the figure. Measured on 22/12 over the 77
# Rust runs of one conveyor: 24 cells, all ending with an unsealed `}`, none sealed.
_BLOCK_HEAD = re.compile(r"(?:'\w+\s*:\s*)?(for|while|if|else|match|unsafe)?(?!\w)")
_DIVERGES = re.compile(r"(?:^|[;}{])\s*(?:(?:panic|unreachable|todo|unimplemented)!|"
                       r"(?:return|break|continue)\b|(?:std::)?(?:process::)?exit\b)")


def _last_block(code: str) -> tuple[str, str] | None:
    """`(head, body)` of the block that ends `code`: `if x > 0` and what is between its braces."""
    code = code.rstrip()
    if not code.endswith("}"):
        return None
    depth, start, opening = 0, 0, -1
    for i, c in enumerate(code):
        if c in "([{":
            if not depth and c == "{":
                opening = i
            depth += 1
        elif c in ")]}":
            depth -= 1
            if not depth and c == "}" and i < len(code) - 1:
                start = i + 1
        elif c == ";" and not depth:
            start = i + 1
    if depth or opening < start:
        return None
    head = re.sub(r"(?m)^\s*(?::.*|#!?\[[^\n]*\])$", " ", code[start:opening]).strip()
    return head, code[opening + 1:-1].strip()


def _is_unit_block(code: str) -> bool:
    """The block that ends `code` is worth `()`. Says no whenever the text does not prove it."""
    found = _last_block(code)
    if found is None:
        return False
    head, body = found
    m = _BLOCK_HEAD.match(head)
    word = m.group(1) if m else None
    if word is None and head:                      # `fn f()`, `struct S`, `Point`, `loop`
        return False
    if word in ("for", "while"):
        return True
    if _DIVERGES.search(_top_level(body)):         # `!` coerces to the type of the other arms
        return False
    if word == "match":
        if any(_DIVERGES.search("{" + part.lstrip(" {"))
               for part in re.split(r"=>", body)[1:]):
            return False
        body = body.rstrip(",").rstrip()
        arrow = body.rfind("=>")
        if re.match(r"=>\s*e?print(?:ln)?!\s*\(", body[arrow:] if arrow >= 0 else ""):
            return True
        return body.endswith("}") and _is_unit_block(re.sub(r"^.*=>", "", _last_arm(body), flags=re.S))
    return not body or body.endswith(";") or _is_unit_block(body)


def _top_level(body: str) -> str:
    """The body without what its own brackets hold: a `return` inside a closure or a `break`
    inside a loop says nothing of the block."""
    out, depth = [], 0
    for c in body:
        depth -= c in ")]}"
        if not depth:
            out.append(c)
        depth += c in "([{"
    return "".join(out)


def _last_arm(body: str) -> str:
    """The last `pattern => { … }` of a `match` body."""
    depth, start = 0, 0
    for i, c in enumerate(body[:-1]):
        depth += (c in "([{") - (c in ")]}")
        if not depth and (c == "," or (c == "}" and "=>" in body[start:i])):
            start = i + 1
    return body[start:]


def seal_unit_tail(src: str) -> str:
    """The cell with `;` after its last block when that block is worth `()`: the same program,
    without the stray `()`. A block whose value may be the display is left alone."""
    code = split_rust(src)[0]
    if not _is_unit_block(code):
        return src
    end = len(code.rstrip())
    return src[:end] + ";" + src[end:]


def seal_unit_tails(nb: dict) -> list[int]:
    """Seal the code cells of a parsed notebook in place; the indexes that changed."""
    done = []
    for i, cell in enumerate(nb.get("cells") or []):
        if cell.get("cell_type") != "code":
            continue
        src = _source(cell)
        sealed = seal_unit_tail(src)
        if sealed != src:
            cell["source"] = (sealed.splitlines(keepends=True)
                              if isinstance(cell.get("source"), list) else sealed)
            done.append(i)
    return done


def drop_stray_semicolons(src: str) -> str:
    """Remove trailing code lines made only of `;` when the previous non-blank,
    non-comment code character is `;`. Measured 23/12 (CoursIA#33971 cell 13): a lone `;`
    after a statement that already ends with `;` makes evcxr report only `unnecessary
    trailing semicolon` and hide the real error (four repair rounds spent on the warning).
    A `;` after `}` is kept: there it suppresses the display of a block's value. Strings
    and comments are read through split_rust, so their `;` lines are never code lines."""
    code = split_rust(src)[0]
    lines = src.splitlines(keepends=True)
    clines = code.splitlines(keepends=True)
    drop: set[int] = set()
    while True:
        k = next((i for i in range(len(clines) - 1, -1, -1)
                  if i not in drop and clines[i].strip()), None)
        if k is None:
            break
        raw = lines[k].strip()
        if not raw or set(raw) != {";"}:
            break
        prev = "".join(clines[:k]).rstrip()
        if not prev or prev[-1] != ";":
            break
        drop.add(k)
    if not drop:
        return src
    return "".join(line for i, line in enumerate(lines) if i not in drop)


def drop_stray_semicolon_lines(nb: dict) -> list[int]:
    """Drop stray trailing `;` lines in the code cells of a parsed notebook in place;
    the indexes that changed."""
    done = []
    for i, cell in enumerate(nb.get("cells") or []):
        if cell.get("cell_type") != "code":
            continue
        src = _source(cell)
        dropped = drop_stray_semicolons(src)
        if dropped != src:
            cell["source"] = (dropped.splitlines(keepends=True)
                              if isinstance(cell.get("source"), list) else dropped)
            done.append(i)
    return done


def _number(token: str) -> float | None:
    try:
        return float(re.sub(r"[_ ,\u202f\u00a0]", "", token))
    except ValueError:
        return None


def _printed_numbers(text: str) -> set[float]:
    return {v for t in _OUT_NUM_RE.findall(text) if (v := _number(t)) is not None}


def _telling(token: str) -> bool:
    """A literal that can only come from somewhere: three significant digits, not a power
    of ten, not a tolerance."""
    bare = token.replace("_", "")
    if re.search(r"[eE]", bare):
        return False
    digits = bare.replace(".", "").lstrip("0")
    return len(digits) >= 3 and digits.rstrip("0") not in ("", "1")


def _matches(token: str, printed: set[float]) -> bool:
    v = _number(token)
    if v is None:
        return False
    if v in printed:
        return True
    decimals = len(token.split(".")[1]) if "." in token else 0
    return decimals >= 2 and any(round(p, decimals) == v for p in printed)


def twin_literals(rs_cells: list, py_cells: list) -> list[dict]:
    printed: set[float] = set()
    written: set[float] = set()
    for c in py_cells:
        if c.get("cell_type") == "code":
            printed |= _printed_numbers(stream_text(c))
            written |= {v for t in _NUM_RE.findall(_source(c)) if (v := _number(t)) is not None}
    out = []
    for i, c in enumerate(rs_cells):
        if c.get("cell_type") != "code":
            continue
        code = split_rust(_source(c))[0]
        spans = [(m.end(), _balanced(code, m.end())) for m in _ASSERT_RE.finditer(code)]
        for m in _REF_BINDING_RE.finditer(code):
            end = m.end()
            while end < len(code) and code[end] != ";":
                end = _balanced(code, end + 1) if code[end] in "([{" else end + 1
            spans.append((m.end(), end))
        hits: list[str] = []
        for a, b in spans:
            for t in _NUM_RE.findall(code[a:b]):
                if t not in hits and _telling(t) and _number(t) not in written and _matches(t, printed):
                    hits.append(t)
        if hits:
            out.append({"cell": i, "rule": "twin-literal", "text": (
                f"cellule {i} : une assertion porte {', '.join(hits[:6])}, nombre(s) lu(s) dans les "
                "sorties du jumeau Python ; retire-la, ou compare à une valeur retrouvée par une "
                "seconde voie de calcul (recomptage, formule fermée)")})
    return out


def _computed_only(py_cells: list) -> tuple[set[float], set[float]]:
    """`(printed, written)`: the numbers of the twin's outputs, and those of its code cells."""
    printed: set[float] = set()
    written: set[float] = set()
    for c in py_cells:
        if c.get("cell_type") == "code":
            printed |= _printed_numbers(stream_text(c))
            written |= {v for t in _NUM_RE.findall(_source(c)) if (v := _number(t)) is not None}
    return printed, written


def _only_from_outputs(token: str, printed: set[float], written: set[float]) -> bool:
    """A decimal of three significant digits (0.2500 has two) the twin computed and never wrote."""
    return ("." in token and len(token.replace("_", "").replace(".", "").strip("0")) >= 3
            and _telling(token) and _number(token) not in written and _matches(token, printed))


_PRINT_RE = re.compile(r"\b(?:e?print(?:ln)?|write(?:ln)?|format)!\s*\(|\.push_str\s*\(")
_STR_LITERAL_RE = re.compile(r'r(#*)"(.*?)"\1|"((?:[^"\\]|\\.)*)"', re.DOTALL)
# A line that names its number a reference says where it comes from: nothing is passed off.
_LIB_VERSION_RE = re.compile(rf"(?i)\b(?:python|{PY_LIBS})\W{{0,3}}v?\d[\d.]*")  # `python-banner` reads it
_NAMED_REFERENCE_RE = re.compile(r"(?i)r[ée]f[ée]rence|publi[ée]|attendue?s?\b|th[ée]ori|tabul|litt[ée]rature")


def copied_results(rs_cells: list, py_cells: list) -> list[dict]:
    """A printed string made of text only, whose decimals are results of the twin."""
    printed, written = _computed_only(py_cells)
    out = []
    for i, c in enumerate(rs_cells):
        if c.get("cell_type") != "code":
            continue
        src = _source(c)
        code = split_rust(src)[0]
        hits: list[str] = []
        for m in _PRINT_RE.finditer(code):
            lit = _STR_LITERAL_RE.search(src, m.end(), _balanced(code, m.end()))
            text = (lit.group(2) or lit.group(3) or "") if lit else ""
            if ("{" in text.replace("{{", "") or re.search(r"<\w+[\s>]", text)
                    or _NAMED_REFERENCE_RE.search(text)):
                continue
            hits += [t for t in _NUM_RE.findall(_LIB_VERSION_RE.sub(" ", text))
                     if t not in hits and _only_from_outputs(t, printed, written)]
        if hits:
            out.append({"cell": i, "rule": "copied-result", "text": (
                f"cellule {i} : la ligne imprimée porte {', '.join(hits[:6])} en toutes lettres, des "
                "résultats calculés par le jumeau Python ; affiche le nombre que ton propre calcul "
                "produit, même s'il diffère")})
    return out


_AIM_RE = re.compile(r"-\s*(\d[\d_]*\.\d+)(?:_?f(?:32|64))?\s*\)\s*\.(?:abs\(\)|powi\(2\))")


def aimed_results(rs_cells: list, py_cells: list) -> list[dict]:
    """The distance to a result of the twin, outside an assertion."""
    printed, written = _computed_only(py_cells)
    out = []
    for i, c in enumerate(rs_cells):
        if c.get("cell_type") != "code":
            continue
        code = split_rust(_source(c))[0]
        spans = [(m.end(), _balanced(code, m.end())) for m in _ASSERT_RE.finditer(code)]
        hits: list[str] = []
        for m in _AIM_RE.finditer(code):
            if any(a <= m.start() < b for a, b in spans):
                continue
            t = m.group(1)
            if t not in hits and _only_from_outputs(t, printed, written):
                hits.append(t)
        if hits:
            out.append({"cell": i, "rule": "aimed-result", "text": (
                f"cellule {i} : le code mesure la distance à {', '.join(hits[:6])}, résultat(s) du jumeau "
                "Python ; choisis les réglages par le protocole du carnet, jamais par leur proximité "
                "avec un résultat publié, et affiche ce que ton calcul donne")})
    return out


def library_logs(rs_cells: list) -> list[dict]:
    """A printed line only another program writes, found whole in a string of the cell. A cell that
    runs the program and relays its output holds no such string."""
    out = []
    for i, c in enumerate(rs_cells):
        if c.get("cell_type") != "code":
            continue
        strings = split_rust(_source(c))[2]
        hits = [ln for ln in map(str.strip, stream_text(c).splitlines())
                if _FOREIGN_LINE_RE.search(ln) and ln in strings.replace('\\"', '"')]
        if hits:
            out.append({"cell": i, "rule": "library-log", "text": (
                f"cellule {i} : « {hits[0][:90]} » est écrit par un autre programme, que cette cellule "
                "n'exécute pas ; retire cette ligne et les autres lignes du même journal (la conformité "
                "ne les demande pas), ou lance réellement ce programme et affiche sa sortie")})
    return out


def fake_videos(rs_cells: list) -> list[dict]:
    out = []
    for i, c in enumerate(rs_cells):
        if c.get("cell_type") != "code":
            continue
        src = _source(c)
        name = _VIDEO_RE.search(src) if _FILE_WRITE_RE.search(split_rust(src)[0]) else None
        if name:
            out.append({"cell": i, "rule": "fake-video", "text": (
                f"cellule {i} : {name.group(0)} n'est pas une vidéo, la bibliothèque standard n'en encode "
                "aucune ; trace la trajectoire dans une figure SVG et dis dans la prose qu'elle remplace "
                "la vidéo du carnet Python")})
    return out


def asserts_without_abs(rs_cells: list) -> list[dict]:
    out = []
    for i, c in enumerate(rs_cells):
        if c.get("cell_type") != "code":
            continue
        code = split_rust(_source(c))[0]
        for m in _ASSERT_RE.finditer(code):
            body = code[m.end():_balanced(code, m.end()) - 1]
            depth, first = 0, len(body)
            for k, ch in enumerate(body):
                depth += (ch in "([{") - (ch in ")]}")
                if ch == "," and depth == 0:
                    first = k
                    break
            cond = " ".join(body[:first].split())
            # The subtraction itself, not one inside a call: `(w * w - z).module()` is a distance.
            if ("&&" in cond or "||" in cond or "abs" in cond or not _SMALL_TOL_RE.search(cond)
                    or not _split_points(_unwrapped(cond[:cond.rfind("<")]), " - ")):
                continue
            out.append({"cell": i, "rule": "assert-no-abs", "text": (
                f"cellule {i} : « {cond[:90]} » est vrai pour tout écart négatif ; écris "
                "`(a - b).abs() < tolérance`")})
    return out


def _unwrapped(expr: str) -> str:
    """The expression without the parentheses that hold all of it."""
    expr = expr.strip()
    while expr.startswith("(") and _balanced(expr, 1) == len(expr):
        expr = expr[1:-1].strip()
    return expr


def _split_points(expr: str, sep: str) -> list[int]:
    """Where `sep` stands in `expr` outside every bracket."""
    depth, out = 0, []
    for k, ch in enumerate(expr):
        depth += (ch in "([{") - (ch in ")]}")
        if depth == 0 and expr.startswith(sep, k):
            out.append(k)
    return out


def last_of_equal_maxima(rs_cells: list, py_cells: list) -> list[dict]:
    if not any(_PY_ARGMAX_RE.search(_source(c)) for c in py_cells if c.get("cell_type") == "code"):
        return []
    out = []
    for i, c in enumerate(rs_cells):
        if c.get("cell_type") != "code":
            continue
        code = split_rust(_source(c))[0]
        for m in _MAX_BY_RE.finditer(code):
            before = code[:m.start()].rsplit(";", 1)[-1].rsplit("{", 1)[-1]
            order = code[m.end():_balanced(code, m.end()) - 1]
            if ".then" in order or not re.search(r"enumerate\(\)|\d\.\.", before):
                continue
            out.append({"cell": i, "rule": "argmax-last", "text": (
                f"cellule {i} : `{m.group(1)}` garde le dernier des maxima à égalité, `argmax` le premier ; "
                "si deux valeurs peuvent être égales (départ uniforme, valeurs répétées), départage par "
                "l'indice : `.then(b.0.cmp(&a.0))`")})
            break
    return out


def _env_lines(cell: dict) -> list[str]:
    """The Python environment lines this gate may refuse: those `rust-conformance` does not
    compare. Everywhere in a figure cell, at the head of any other: further down the line is
    compared with the twin's, and refusing it would ask for two outputs at once."""
    lines = [ln.strip() for ln in stream_text(cell).splitlines() if ln.strip()]
    if any("image/svg+xml" in (o.get("data") or {}) for o in cell.get("outputs") or []):
        return [ln for ln in lines if _PY_ENV_LINE_RE.search(ln)]
    head = []
    for ln in lines:
        if _PY_ENV_LINE_RE.search(ln):
            head.append(ln)
        elif not _RUST_ENV_LINE_RE.search(ln):
            break
    return head


def python_banners(rs_cells: list) -> list[dict]:
    out = []
    for i, c in enumerate(rs_cells):
        if c.get("cell_type") != "code":
            continue
        hit = next(iter(_env_lines(c)), None)
        if hit:
            out.append({"cell": i, "rule": "python-banner", "text": (
                f"cellule {i} : la sortie Rust annonce « {hit[:90]} » ; imprime l'environnement de CE "
                "carnet (`Rust, bibliothèque standard seule`, et la graine si la source la donne)")})
    return out


def _nav_line(line: str) -> bool:
    return "](" in line and (".ipynb" in line or "README" in line)


def _parity_talk(cells: list, py_cells: list, split, code_rx, md_rx) -> list[dict]:
    """The parity talk of a port, in the direction of `split`: its own words about its
    conformance check, and the cell numbers it cites of the source."""
    source_refs = {m.group(0).lower() for c in py_cells for m in _CELL_REF_RE.finditer(_source(c))}
    out = []
    for i, c in enumerate(cells):
        src = _source(c)
        if c.get("cell_type") == "code":
            _, comm, strs = split(src)
            prose, rx = comm + "\n" + strs, code_rx
        else:
            prose = "\n".join(ln for ln in src.splitlines() if not _nav_line(ln))
            rx = md_rx
        m = rx.search(prose)
        if m:
            out.append({"cell": i, "rule": "parity-talk", "text": (
                f"cellule {i} : « {m.group(0)} » — le carnet ne parle pas de sa vérification de parité ; "
                "retire la mention (une seule phrase sur la fidélité au jumeau, dans la conclusion)")})
        ref = next((r.group(0) for r in _CELL_REF_RE.finditer(prose)
                    if r.group(0).lower() not in source_refs), None)
        if ref:
            out.append({"cell": i, "rule": "parity-talk", "text": (
                f"cellule {i} : « {ref} » — un numéro de cellule devient faux dès qu'une cellule est "
                "insérée ; nomme la fonction ou la section")})
    return out


def parity_talk(rs_cells: list, py_cells: list) -> list[dict]:
    """The parity talk of a Rust port of a Python notebook."""
    return _parity_talk(rs_cells, py_cells, split_rust, _PARITY_CODE_RE, _PARITY_MD_RE)


def parity_talk_csharp(cs_cells: list, py_cells: list) -> list[dict]:
    """The parity talk of a C# port of a Python notebook: the same defect as the Rust
    one (the port that speaks of its own conformance check, or cites a cell number of
    the source), read on the C# source."""
    return _parity_talk(cs_cells, py_cells, split_csharp, _PARITY_CODE_RE_CS, _PARITY_MD_RE_CS)


def _fn_bodies(src: str) -> dict[str, tuple[str, str]]:
    """{fn name: (signature, whole text with its comments)} of the free functions of a cell."""
    code = split_rust(src)[0]
    depth, level = 0, []
    for ch in code:
        level.append(depth)
        depth += (ch == "{") - (ch == "}")
    out = {}
    for m in _FN_RE.finditer(code):
        if level[m.start(1)]:        # a method, or a function inside another
            continue
        brace = code.find("{", _balanced(code, m.end()))
        if brace < 0:
            continue
        end = _balanced(code, brace + 1)
        out[m.group(1)] = (" ".join(code[m.start():brace].split()), src[m.start():end])
    return out


def redefined_functions(rs_cells: list) -> list[dict]:
    seen: dict[str, tuple[int, bool, str]] = {}
    out = []

    def add(i: int, names: list, where: str, why: str) -> None:
        if names:
            out.append({"cell": i, "rule": "fn-redefined", "text": (
                f"cellule {i} : {', '.join(f'`{n}`' for n in names[:8])} {where} ; {why}")})

    for i, c in enumerate(rs_cells):
        if c.get("cell_type") != "code":
            continue
        erased, retyped = [], []
        for name, (sig, body) in _fn_bodies(_source(c)).items():
            todo = bool(_TODO_RE.search(body))
            if name in seen:
                _, was_todo, old = seen[name]
                if was_todo or todo:
                    erased.append(name)
                elif sig != old:
                    retyped.append(name)
            seen.setdefault(name, (i, todo, sig))
        add(i, erased, "déjà défini(s) plus haut, dont un exercice",
            "la dernière définition efface la solution de l'étudiant : garde une seule définition et "
            "appelle-la ici")
        add(i, retyped, "redéfini(s) avec une autre signature",
            "les cellules suivantes ne typent plus comme annoncé : garde une seule définition")
    return out


_PY_DEF_RE = re.compile(r"(?m)^(?:async\s+)?(?:def|class)\s+(\w+)")
_PY_ASSIGN_RE = re.compile(r"(?m)^([A-Za-z_]\w*)\s*(?::[^=\n]+)?=(?!=)")


def python_names(rs_cells: list, py_cells: list) -> list[dict]:
    """Backticked names the TWIN defines at top level and the port does not have at all."""
    defined: set[str] = set()
    for c in py_cells:
        if c.get("cell_type") == "code":
            src = _source(c)
            defined |= set(_PY_DEF_RE.findall(src)) | set(_PY_ASSIGN_RE.findall(src))
    held: set[str] = set()
    for c in rs_cells:
        if c.get("cell_type") == "code":
            held |= set(re.findall(r"[A-Za-z_]\w*", _source(c) + "\n" + stream_text(c)))
    out = []
    for i, c in enumerate(rs_cells):
        if c.get("cell_type") != "markdown":
            continue
        names = []
        for ln in _source(c).splitlines():
            if _nav_line(ln):
                continue
            names += [n for n in _IDENT_IN_TICKS_RE.findall(ln)
                      if n in defined and n not in held and n not in names]
        if names:
            out.append({"cell": i, "rule": "python-name", "text": (
                f"cellule {i} : {', '.join(f'`{n}`' for n in names[:6])} — nom(s) du carnet Python, "
                "absent(s) du code Rust ; cite le nom Rust, avec sa signature")})
    return out


_DOCSTRING_RE = re.compile(
    r"(?m)^[ \t]*def \w+\((?:[^()]|\([^()]*\))*\)[^\n]*:[ \t]*\n[ \t]*[rRuU]?(\"\"\"|\'\'\')(.*?)\1", re.DOTALL)


def lost_docstrings(rs_cells: list, py_cells: list) -> list[dict]:
    """An exercise whose docstring is neither in the comments of the Rust cell nor in the
    prose just above it."""
    out = []
    for i, p in enumerate(py_cells):
        src = _source(p)
        if p.get("cell_type") != "code" or not _TODO_RE.search(src) or i >= len(rs_cells):
            continue
        words = {w for m in _DOCSTRING_RE.finditer(src) for w in _long_words(m.group(2))}
        if len(words) < 3 or rs_cells[i].get("cell_type") != "code":
            continue
        code, comments, _ = split_rust(_source(rs_cells[i]))
        if not _FN_RE.search(code):
            continue
        above = _source(rs_cells[i - 1]) if i and rs_cells[i - 1].get("cell_type") == "markdown" else ""
        if len(words & (_long_words(comments) | _long_words(above))) / len(words) < PARAGRAPH_FOUND_SHARE:
            out.append({"cell": i, "rule": "docstring-lost", "text": (
                f"cellule {i} : la docstring Python de l'exercice a disparu ; reprends-la en commentaire "
                "`///` au-dessus du stub, avec l'ordre des valeurs rendues")})
    return out


def _num(attrs: str, name: str) -> float | None:
    m = re.search(rf"(?<![\w-]){name}\s*=\s*[\"']\s*(-?\d+(?:\.\d+)?)(?:px)?\s*[\"']", attrs)
    return float(m.group(1)) if m else None


def _frame(svg: str) -> tuple[float, float, float, float] | None:
    head = svg[:svg.find(">") + 1]
    m = re.search(r"viewBox\s*=\s*[\"']([^\"']+)[\"']", head)
    if m:
        try:
            parts = [float(x) for x in re.split(r"[\s,]+", m.group(1).strip()) if x]
        except ValueError:
            return None
        return (parts[0], parts[1], parts[0] + parts[2], parts[1] + parts[3]) if len(parts) == 4 else None
    w, h = _num(head, "width"), _num(head, "height")
    return (0.0, 0.0, w, h) if w and h else None


def svg_overflows(svg: str) -> list[str]:
    """Shapes drawn outside the frame. Nothing is said of a figure that moves its shapes with
    a `transform`: its coordinates are not read here (a rotated label is skipped alone)."""
    box = _frame(svg)
    if box is None or re.search(r"<g\b[^>]*\btransform|(?:translate|scale|matrix)\(", svg):
        return []
    x0, y0, x1, y1 = box
    out = []

    def check(kind: str, xs, ys) -> None:
        if any(x < x0 - SVG_SLACK or x > x1 + SVG_SLACK for x in xs) or \
                any(y < y0 - SVG_SLACK or y > y1 + SVG_SLACK for y in ys):
            out.append(kind)

    for tag, attrs in re.findall(r"<(circle|rect|line|text|polyline|polygon)\b([^>]*)>", svg):
        if tag == "circle":
            cx, cy, r = _num(attrs, "cx"), _num(attrs, "cy"), _num(attrs, "r") or 0.0
            if cx is not None and cy is not None:
                check(f"cercle ({cx:g}, {cy:g}) de rayon {r:g}", (cx - r, cx + r), (cy - r, cy + r))
        elif tag == "rect":
            x, y = _num(attrs, "x") or 0.0, _num(attrs, "y") or 0.0
            w, h = _num(attrs, "width"), _num(attrs, "height")
            if w is not None and h is not None:
                check(f"rectangle ({x:g}, {y:g}) {w:g}×{h:g}", (x, x + w), (y, y + h))
        elif tag == "line":
            v = [_num(attrs, k) for k in ("x1", "x2", "y1", "y2")]
            if None not in v:
                check(f"ligne ({v[0]:g}, {v[2]:g})–({v[1]:g}, {v[3]:g})", v[:2], v[2:])
        elif tag == "text":
            x, y = _num(attrs, "x"), _num(attrs, "y")
            if x is not None and y is not None and "transform" not in attrs:
                check(f"texte en ({x:g}, {y:g})", (x,), (y,))
        else:
            m = re.search(r"points\s*=\s*[\"']([^\"']*)[\"']", attrs)
            v = [float(t) for t in re.findall(r"-?\d+(?:\.\d+)?", m.group(1))] if m else []
            bad = [(a, b) for a, b in zip(v[::2], v[1::2])
                   if not (x0 - SVG_SLACK <= a <= x1 + SVG_SLACK and y0 - SVG_SLACK <= b <= y1 + SVG_SLACK)]
            if bad:
                out.append(f"courbe passant par ({bad[0][0]:g}, {bad[0][1]:g})")
    return out


def figures_out_of_frame(rs_cells: list) -> list[dict]:
    out = []
    for i, c in enumerate(rs_cells):
        if c.get("cell_type") != "code":
            continue
        for o in c.get("outputs") or []:
            for svg in _SVG_RE.findall(_text((o.get("data") or {}).get("image/svg+xml"))):
                bad = svg_overflows(svg)
                if bad:
                    out.append({"cell": i, "rule": "svg-out-of-frame", "text": (
                        f"cellule {i} : {len(bad)} élément(s) de la figure hors du cadre {_frame(svg)} — "
                        f"{' ; '.join(bad[:3])} ; calcule les coordonnées depuis les bornes des données")})
    return out


_FAILING_MACRO_RE = re.compile(r"\b(panic|unimplemented|todo|unreachable)!")


def failing_macros(rs_cells: list) -> list[dict]:
    """The contract's own reading (comments out, strings in), so that what passes here
    passes there."""
    out = []
    for i, c in enumerate(rs_cells):
        if c.get("cell_type") != "code":
            continue
        src = re.sub(r"/\*.*?\*/", " ", _source(c), flags=re.DOTALL)
        src = "\n".join(line.split("//", 1)[0] for line in src.splitlines())
        names = sorted({m.group(1) for m in _FAILING_MACRO_RE.finditer(src)})
        if names:
            said = ", ".join(f"`{n}!`" for n in names)
            out.append({"cell": i, "rule": "failing-macro", "text": (
                f"cellule {i} : {said} est refusé par le contrat des carnets Rust (C.1) ; pour "
                "une incohérence, écris `assert!(condition, \"message\")` ; pour un exercice à "
                "compléter ou un cas sans réponse, rends un `Option` (`None`) ou un `Result` ; "
                "pour un bras de `match` impossible, rends une valeur neutre")})
    return out


def tracker_lines(rs_cells: list) -> list[dict]:
    out = []
    head = True                 # the markdown a learner reads before the first code cell
    for i, c in enumerate(rs_cells):
        if c.get("cell_type") != "markdown":
            head = False
            continue
        src = _source(c)
        if _EPIC_RE.search(src):
            out.append({"cell": i, "rule": "tracker-line", "text": (
                f"cellule {i} : supprime la ligne « Carnet issu de l'EPIC… », sans objet pour le lecteur")})
        elif head and (m := _TICKET_RE.search(src)):
            out.append({"cell": i, "rule": "tracker-line", "text": (
                f"cellule {i} : « {m.group(0)} » est une référence de coordination, sans objet dans "
                "l'en-tête ; retire la référence et garde ce que la phrase explique")})
    return out


def _long_words(text: str) -> set[str]:
    text = re.sub(r"\]\([^)]*\)|<!--.*?-->|https?://\S+|`[^`]*`", " ", text, flags=re.DOTALL)
    # Accents folded: a port that writes « chiffrée » keeps the word the twin wrote « chiffree ».
    text = "".join(c for c in unicodedata.normalize("NFKD", text) if not unicodedata.combining(c))
    return {w.lower() for w in re.findall(r"[^\W\d_]{5,}", text)}


def _bold_lead(paragraph: str) -> set[str]:
    """Words of the bold title a paragraph opens with, empty when it says too little to
    recognise the paragraph (`**Indice**`)."""
    m = re.match(r"\s*(?:[-*>]\s+|\d+\.\s+)?\*\*(.+?)\*\*", paragraph, flags=re.DOTALL)
    words = _long_words(m.group(1)) if m else set()
    return words if len(words) >= 3 else set()


def lost_paragraphs(rs_cells: list, py_cells: list) -> list[dict]:
    """Paragraphs of the twin whose words are mostly nowhere in the port's prose. Said only of
    a port that otherwise keeps the twin's prose (`PROSE_KEPT_SHARE`): one that rewrites it
    throughout made a choice, not an omission. A paragraph rewritten under its own bold title is
    kept too: a reading of the port's numbers shares few words with the twin's."""
    prose = [p for c in rs_cells if c.get("cell_type") == "markdown"
             for p in re.split(r"\n\s*\n", _source(c))]
    port = [_long_words(p) for p in prose]
    leads = [w for w in map(_bold_lead, prose) if w]
    lost, judged = [], 0
    for i, c in enumerate(py_cells):
        if c.get("cell_type") != "markdown":
            continue
        for par in re.split(r"\n\s*\n", _source(c)):
            if any(_nav_line(ln) for ln in par.splitlines()) or _EPIC_RE.search(par) \
                    or re.search(rf"(?i)\b(?:{PY_LIBS})\b", par):
                continue
            words = _long_words(par)
            if len(words) < PARAGRAPH_MIN_WORDS:
                continue
            judged += 1
            lead = _bold_lead(par)
            if lead and any(len(lead & q) >= PARAGRAPH_FOUND_SHARE * len(lead) for q in leads):
                continue
            if max((len(words & q) / len(words) for q in port), default=0.0) < PARAGRAPH_FOUND_SHARE:
                lost.append((i, " ".join(par.split())[:110]))
    if judged - len(lost) < PROSE_KEPT_SHARE * judged:
        return []
    return [{"cell": i, "rule": "paragraph-lost", "text": (
        f"cellule {i} : le paragraphe de la source « {head}… » n'est repris nulle part ; "
        "rétablis-le (sans son renvoi à un ticket), sauf s'il décrit une mesure ou un outil que ce "
        "carnet n'a pas")} for i, head in lost]


# What stops a delivery. `copied-result` and `aimed-result` (29/12, CoursIA#35258) read nothing on
# the 432 Rust ports merged that day, and both ports that passed the twin's scores off as their own.
BLOCKING_RULES = frozenset({"python-banner", "failing-macro", "copied-result", "aimed-result",
                            "library-log", "fake-video"})
# What the reviser is told in a round it pays anyway, and the PR body publishes. The verifier used
# to name these defects a few at a time, a round each. `twin-literal` stays out (its matches include
# budgets and arithmetic constants), `svg-out-of-frame` too: `nb_coder_figures` blocks on it.
READING_RULES = frozenset({"assert-no-abs", "argmax-last", "parity-talk", "fn-redefined", "python-name",
                           "docstring-lost", "tracker-line", "paragraph-lost"})


def hygiene_findings(py_nb: dict, rs_nb: dict, rules: set[str] | None = None) -> list[dict]:
    py, rs = py_nb.get("cells") or [], rs_nb.get("cells") or []
    checks = {
        "python-banner": lambda: python_banners(rs),
        "failing-macro": lambda: failing_macros(rs),
        "twin-literal": lambda: twin_literals(rs, py),
        "copied-result": lambda: copied_results(rs, py),
        "aimed-result": lambda: aimed_results(rs, py),
        "library-log": lambda: library_logs(rs),
        "fake-video": lambda: fake_videos(rs),
        "assert-no-abs": lambda: asserts_without_abs(rs),
        "argmax-last": lambda: last_of_equal_maxima(rs, py),
        "parity-talk": lambda: parity_talk(rs, py),
        "fn-redefined": lambda: redefined_functions(rs),
        "python-name": lambda: python_names(rs, py),
        "docstring-lost": lambda: lost_docstrings(rs, py),
        "svg-out-of-frame": lambda: figures_out_of_frame(rs),
        "tracker-line": lambda: tracker_lines(rs),
        "paragraph-lost": lambda: lost_paragraphs(rs, py),
    }
    found = [f for name, check in checks.items() if rules is None or name in rules for f in check()]
    return sorted(found, key=lambda f: (f["cell"], f["rule"]))


def read_findings(py_path: Path, rs_path: Path, rules: set[str] | None = None) -> list[dict]:
    return hygiene_findings(json.loads(Path(py_path).read_text(encoding="utf-8")),
                            json.loads(Path(rs_path).read_text(encoding="utf-8")), rules)


def csharp_hygiene_findings(py_nb: dict, cs_nb: dict, rules: set[str] | None = None) -> list[dict]:
    """The findings of a C# port of a Python notebook.

    Only the rules that read a PORT of a Python notebook: the other ones (`python-banner`,
    `failing-macro`, `fn-redefined`, `docstring-lost`…) describe the Rust language
    itself, and a C# cell has no `panic!` to refuse."""
    py, cs = py_nb.get("cells") or [], cs_nb.get("cells") or []
    checks = {
        "parity-talk": lambda: parity_talk_csharp(cs, py),
    }
    found = [f for name, check in checks.items() if rules is None or name in rules for f in check()]
    return sorted(found, key=lambda f: (f["cell"], f["rule"]))


def read_csharp_findings(py_path: Path, cs_path: Path,
                         rules: set[str] | None = None) -> list[dict]:
    return csharp_hygiene_findings(json.loads(Path(py_path).read_text(encoding="utf-8")),
                                   json.loads(Path(cs_path).read_text(encoding="utf-8")), rules)


def main(argv: list[str] | None = None) -> int:
    import argparse
    ap = argparse.ArgumentParser(description="Hygiene findings of a Rust port (exit 0 none, 1 some).")
    ap.add_argument("python_nb")
    ap.add_argument("rust_nb")
    args = ap.parse_args(argv)
    found = read_findings(Path(args.python_nb), Path(args.rust_nb))
    for f in found:
        print(f"[{f['rule']}] {f['text']}")
    print(f"{len(found)} constat(s)")
    return 1 if found else 0


if __name__ == "__main__":
    raise SystemExit(main())
