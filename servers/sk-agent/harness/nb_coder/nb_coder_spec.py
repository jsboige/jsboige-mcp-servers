#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Authored here for jsboige-mcp-servers #1927; this tree is the source of truth.
# reconcile.py (po-2028): original U0/U2 and twin enumeration reference.
# vllm-reconcile_po2028_recompute.py: independent U2 reconciliation reference.
# Both are deposited verbatim under provenance/ next to this file (grain 2), with
# their fingerprints; they are frozen evidence, never imported or executed.
# The vllm copy of sibling tests stays frozen at 7a09e1caec22441d9402ab25a222206c8905bfe1.
# -----------------------------------------------------------------------------
"""Enumerate, classify and draft notebook parity specifications.

Draft: C# only, a Python source without a twin at the commit, and a required
objet. Dated PR census clauses require an explicit date. Bytes are a function
of commit and entry unless local refs/replace/ change Git's view; --reference checks a pinned page.
The draft mutation recipes are replayed by mutation_nb_coder_spec_draft.py (next to this file).

Erratum: the issue published 1497/493/72/72/29; one consistent language
rule measures 1497/504/72/72/18. 493 is 492 literal C# plus one
.net-csharp; 29 is 18 plus eight .net-csharp and four csharp counted as
unknown, minus that one. The 73 C# directories use the family rule only.

Classify erratum: the issue published GREEN 86 / YELLOW 114 / RED 262 for U2,
40 of the 86 GREEN carrying an unlisted import. Those figures are the reading
of vllm-reconcile_po2028_recompute.py (provenance/): a scan of the raw file
lines, so only an unindented source line counts and `import a, b` contributes
a only, on an index of top-level names and .py stems. That reading is kept
here as `published_class` and reproduces every published figure at the pinned
commit. The documented rule (the issue's regex: any indentation, every module
of the line, code cells) with the complete index measures 44/113/275/30
(GREEN/YELLOW/RED/UNKNOWN). Notebook by notebook, 14 are heavier under the
documented rule: 13 through an import on an indented line only (openai in 9
notebooks, torch in 2, requests in 2, transformers, z3, matplotlib, numpy),
1 through a module after the first of its import line. Measured 2026-12-07 on
5b0c4b98dc, Python 3.13.16. The control runs at that commit only.

Classify mutation recipe: in classify_notebooks replace `'UNKNOWN' if unknown`
by `'UNKNOWN' if unknown and False` (the UNKNOWN arm can never fire), run
python -m pytest test_nb_coder_spec_classify.py -q -p no:cacheprovider:
the fail-closed pins fail (test_classes_and_priority, test_readings_and_raw_lines).
A naive `'GREEN'` substitution instead would only prove the file does not parse.

Enumerate mutation recipe: in test_nb_coder_spec_enumerate.py::test_counts replace
spec.enumerate_tree(files) with spec.enumerate_tree(files, False), then run
python -m pytest test_nb_coder_spec_enumerate.py::test_counts -q -p no:cacheprovider.
This mutates the production default registry_rule=True, not the CLI flag.
"""
from __future__ import annotations

import argparse
from functools import lru_cache
import json
import re
import subprocess
import sys
from pathlib import Path, PurePosixPath

REGISTRY = "scripts/notebook_tools/twin_pairs.d/"
# An attestation carries an ordinal and a date (`0001-2026-08-04-...`), a fiche never does. The
# name is the only test that holds in both layouts of the registry, flat and filed by family
# (CoursIA#31742), where fiches and attestations share folders.
ATTESTATION_NAME_RE = re.compile(r"^\d{1,4}-20\d{2}-")
EXPECTED = {"u0": 1106, "u2": 462, "u2_no_registry": 471,
            "partition": {"python": 1497, "csharp": 504, "lean": 72, "rust": 72, "unknown": 18}}


def is_fiche(path: str) -> bool:
    """Is this repository path a pair file of the twin registry, at any depth?"""
    return (path.startswith(REGISTRY) and path.endswith((".yaml", ".yml"))
            and not ATTESTATION_NAME_RE.match(path.rsplit("/", 1)[-1]))


def read_tree(repo: Path, ref: str | None) -> dict[str, bytes]:
    repo = repo.resolve()
    if not repo.is_dir():
        raise ValueError(f"repository is not a directory: {repo}")
    if ref is None:
        return {p.relative_to(repo).as_posix(): p.read_bytes() for p in repo.rglob("*")
                if not p.is_symlink() and p.is_file() and (p.suffix == ".ipynb" or
                   is_fiche(p.relative_to(repo).as_posix()))}
    def git(*args: str) -> bytes:
        return subprocess.check_output(["git", "-C", str(repo), *args], stderr=subprocess.PIPE)
    top = Path(git("rev-parse", "--show-toplevel").decode("utf-8").strip()).resolve()
    if top != repo:
        raise ValueError(f"--repo must be repository root: {repo}; root is {top}")
    entries = git("ls-tree", "-r", "-z", ref).split(b"\0")
    selected = []
    for entry in entries:
        if not entry:
            continue
        metadata, raw_path = entry.split(b"\t", 1)
        mode, kind, oid = metadata.split()
        if kind != b"blob" or mode == b"120000":
            continue
        path = raw_path.decode("utf-8")
        if path.endswith(".ipynb") or is_fiche(path):
            selected.append((path, oid))
    # OIDs avoid revision/path quoting ambiguities and keep one batch process.
    proc = subprocess.Popen(["git", "-C", str(repo), "cat-file", "--batch"],
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    # communicate handles both pipes concurrently, avoiding a full-pipe deadlock.
    output, error = proc.communicate(b"".join(oid + b"\n" for _, oid in selected))
    if proc.returncode:
        raise ValueError(f"git cat-file failed: {error.decode('utf-8', 'replace')}")
    import io
    stream = io.BytesIO(output)
    result = {}
    for path, _ in selected:
        header = stream.readline().split()
        if len(header) != 3:
            raise ValueError(f"invalid git cat-file header for {path}: {header!r}")
        _, kind, size = header
        content = stream.read(int(size))
        if len(content) != int(size) or stream.read(1) != b"\n":
            raise ValueError(f"truncated git cat-file output for {path}")
        if kind == b"blob":
            result[path] = content
    return result


def notebook_language(nb):
    try:
        lang = nb.get('metadata', {}).get('kernelspec', {}).get('language', '')
        lang = lang.strip().lower() if isinstance(lang, str) else ''
    except (AttributeError, TypeError):
        lang = ''
    return ('lean' if lang.startswith('lean') else
            {'python': 'python', 'c#': 'csharp', 'csharp': 'csharp',
             '.net-csharp': 'csharp', 'rust': 'rust'}.get(lang, 'unknown'))


def registry_pairs(files):
    registry = {}
    for path, data in files.items():
        if not is_fiche(path):
            continue
        # Deliberately limited YAML subset: top-level sequence mappings only;
        # flow mappings are ignored. Indented block scalars cannot supply fields.
        in_item = False
        block_indent = None
        for line in (data.decode('utf-8') if isinstance(data, bytes) else data).splitlines():
            indent = len(line) - len(line.lstrip(" "))
            if block_indent is not None:
                if not line.strip() or indent > block_indent:
                    continue
                block_indent = None
            if re.match(r"^\s*[^#]*:\s*[|>][+-]?\s*(?:#.*)?$", line):
                block_indent = indent
                continue
            if line.startswith("-"):
                in_item = bool(re.match(r"^-\s+[^\s{]", line))
                field = re.match(r"^-\s+python:\s*(.*)$", line)
            else:
                field = re.match(r"^  python:\s*(.*)$", line) if in_item else None
            if field:
                value = field.group(1).strip()
                match = re.fullmatch(r'''(?:"([^"\n]*)"|'([^'\n]*)'|([^#\s][^#]*?))\s*(?:\s+#.*)?''', value)
                if match:
                    registry[next(part for part in match.groups() if part is not None).strip()] = path
    return registry


def enumerate_tree(files: dict[str, bytes], registry_rule: bool = True) -> dict:
    notebooks = {p: b for p, b in files.items() if p.endswith('.ipynb')}
    partition = {k: 0 for k in ('python', 'csharp', 'lean', 'rust', 'unknown')}
    languages = {}
    for path, data in notebooks.items():
        try:
            lang = notebook_language(json.loads(data))
        except (ValueError, AttributeError, TypeError):
            lang = 'unknown'
        languages[path] = lang
        partition[lang] += 1
    registry = set(registry_pairs(files))
    cs_dirs = {str(PurePosixPath(p).parent) for p, lang in languages.items() if lang == "csharp"}
    def name_twin(path: str) -> bool:
        stem = path[:-len(".ipynb")]
        if stem.endswith("-Python"):
            stem = stem[:-len("-Python")]
        return stem + "-CSharp.ipynb" in notebooks
    python = sorted(p for p, lang in languages.items() if lang == "python")
    u0 = [p for p in python if not name_twin(p) and not (registry_rule and p in registry)]
    u2 = [p for p in u0 if str(PurePosixPath(p).parent) in cs_dirs]
    return {"partition": partition, "u0": u0, "u2": u2}


# Reference is populated from the explicitly pinned revision, not a moving main.
# CoursIA 5b0c4b98dc, Python 3.13.16, RULE and INDEX below, measured 2026-12-07.
# The control compares the FULLY-RESOLVED commit by equality, never by prefix: a
# branch that points at this exact commit passes, any other object id is skipped.
# page_sha256 is the page that the sources fingerprinted in composer_sha256 write at that
# commit; the two move together (#2506). A composer change alters the page while the pin
# stays, and no CI job holds a CoursIA checkout to run the control: the test compares the
# fingerprint instead. Re-measure on a checkout that has the commit:
#   python nb_coder_spec.py draft --repo <CoursIA> --reference
CLASSIFY_REF = '5b0c4b98dcb1ece878bd0d060b56e64a4b11857a'
DRAFT_REFERENCE = {
    'ref': CLASSIFY_REF,
    'entry': {
        'title': 'Parité C# : référence draft (ms#1927)',
        'grain': 'parite-csharp/reference -- lane nb_coder',
        'parent': '1927',
        'source': 'MyIA.AI.Notebooks/GameTheory/Dynamics/Dynamics-02-Jeux-Repetes-Lean-Python.ipynb',
        'target': 'MyIA.AI.Notebooks/GameTheory/Dynamics/Dynamics-02-Jeux-Repetes-Lean-CSharp.ipynb',
        'objet': "Cette entrée est la référence du contrôle d'intégration draft (jsboige-mcp-servers #1927), jamais publiée et non un grain.",
        'notes': [],
    },
    # Re-measured 2026-12-28 from myia-po-2027 (Python 3.13.15): the composer moved in
    # #2154 (page 1e5649ac...) then #2457 (this page) while the pin stayed at #2128.
    # Again from myia-ai-01 after #2511, then after #2533: same page, the composer alone moved.
    # 2027-01-01 (ms#2132): the composer grew the data-read rules; the PAGE did not move — the
    # reference source reads no data file, so its body is the one measured above (the control
    # re-run on a CoursIA checkout holding the pinned commit still writes 9d3fd319...). Only the
    # composer fingerprint moved, and it moves with the composer (ms#2587, ms#2506). Measured
    # again from myia-po-2025 on 01/01 after the review of the PR: the reading is on `ast` now,
    # and a `./` or `../` name shows first the file at the place it says (mutation campaign).
    'page_sha256': '9d3fd319ff0c383ac5ca3169f98d066444c034bf84cfe015d6aa8d8ad3c3bb43',
    'composer_sha256': '7c1ab87f77e7a573122c3972a36edd6bb3d20507b28827aa912e400f4cc60b2d',
}
CLASSIFY_EXPECTED = {'GREEN': 44, 'YELLOW': 113, 'RED': 275, 'UNKNOWN': 30}
# Published pre-fail-closed GREEN count is 86; 40 of those become UNKNOWN.
PUBLISHED_EXPECTED = {'GREEN': 86, 'YELLOW': 114, 'RED': 262, 'UNKNOWN': 40}
PUBLISHED_RX = re.compile(r'^[ \t\r\v\f]*"?(?:from[ \t]+([A-Za-z_][\w.]*)[ \t]+import|import[ \t]+([A-Za-z_][\w.]*))')
RULE = "stdlib then local then RED/YELLOW; RED > YELLOW > UNKNOWN > GREEN"
INDEX = "top-level directories, Python file stems, and parent names of __init__.py"


def local_index(repo: Path, ref: str | None, *, packages: bool = True) -> set[str]:
    if ref:
        raw = subprocess.check_output(['git', '-C', str(repo), 'ls-tree', '-r', '-z', '--name-only', ref])
        paths = [p.decode('utf-8') for p in raw.split(b'\0') if p]
    else:
        paths = [p.relative_to(repo).as_posix() for p in repo.rglob('*') if p.is_file() and not p.is_symlink() and '.git' not in p.relative_to(repo).parts]
    names = set()
    for path in paths:
        parts = PurePosixPath(path).parts
        if len(parts) > 1:
            names.add(parts[0])
        if path.endswith('.py'):
            names.add(PurePosixPath(path).stem)
            if packages and parts[-1] == '__init__.py' and len(parts) > 1:
                names.add(parts[-2])
    return names


def published_modules(data: bytes) -> set[str]:
    modules = set()
    for line in data.decode('utf-8', 'replace').splitlines():
        match = PUBLISHED_RX.match(line)
        if match:
            modules.add((match.group(1) or match.group(2)).split('.')[0])
    return modules - {'__future__'}


def classify_notebooks(files: dict[str, bytes], paths: list[str], local: set[str], published_local: set[str]) -> tuple[list[dict], list[str]]:
    """Classify code cells and reproduce the issue's limited raw-line reading.

    Both indexes are required: `published_class` has one meaning only when it is
    computed on the published index, never on whichever index the caller holds.
    A line that starts like an import and that the rule cannot read (another
    language inside a cell, e.g. Solidity `import "x.sol";`) is reported in
    `errors`; the notebook is classed without it and the command exits 1.
    """
    lists = json.loads(Path(__file__).with_name('nb_coder_portability.json').read_text(encoding='utf-8'))
    red, yellow = set(lists['RED']), set(lists['YELLOW'])
    # Grammar retained for the documented rule: a code-cell line whose optional leading
    # whitespace is followed by `from <module> import` (word boundary, so `important`
    # is not a `from`) or `import <a>[, <b>...]` where the list is word/dot characters,
    # commas, spaces and tabs (a non-breaking space is NOT a separator: an unusual list
    # that it truncates is reported, not silently dropped). The regex is the issue's
    # `^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.,\s]+))` with the from-branch's
    # boundary tightened and \s narrowed to [ \t] in the list so a match never spans a
    # line break. The captured list must yield at least one module name: `import ,` or
    # `import os, "x"` is an unparseable list and is reported, never GREEN by silence.
    pattern = re.compile(r'^\s*(?:from\s+([\w.]+)\s+import\b|import\s+([\w., \t]+))')
    starts = re.compile(r'^\s*(?:from\s+|import(?:\s|$))')
    records, errors = [], []
    for path in sorted(paths):
        modules = set()
        try:
            notebook = json.loads(files[path])
            for cell in notebook.get('cells', []):
                if cell.get('cell_type') != 'code':
                    continue
                source = cell.get('source', '')
                source = ''.join(source) if isinstance(source, list) else source
                for line in source.splitlines():
                    match = pattern.match(line)
                    if not match:
                        if starts.match(line):
                            errors.append(f'{path}: malformed import: {line.strip()}')
                        continue
                    if match.group(1):
                        name = match.group(1)
                        if not name.startswith('.'):
                            modules.add(name.split('.')[0])
                    else:
                        captured = match.group(2)
                        # Validate the WHOLE import statement, not just the matched prefix.
                        # What follows the captured list may only be a comment, an `as`
                        # alias, or a parenthesised/continued list. Anything else — a
                        # quoted path (Solidity `import os, "x.sol";`), a non-breaking
                        # space, a stray token — means the list was truncated: report it
                        # instead of classing a partial read as GREEN.
                        tail = line[match.end():]
                        tail_clean = re.sub(r'#.*$', '', tail)              # trailing comment
                        tail_clean = re.sub(r'\bas\s+[\w.]+', '', tail_clean)  # `as alias`
                        if tail_clean.strip(' \t\\()'):
                            errors.append(f'{path}: truncated import list: {line.strip()}')
                        names = [part.strip().split()[0] for part in captured.split(',') if part.strip()]
                        names = [n for n in names if n]
                        if not names:
                            # The import branch matched but the list is empty or only
                            # separators: an unparseable list, reported like a malformed line.
                            errors.append(f'{path}: unparseable import list: {line.strip()}')
                        for name in names:
                            modules.add(name.split('.')[0])
        except (ValueError, TypeError, AttributeError) as exc:
            errors.append(f'{path}: {exc}')
        unresolved = modules - sys.stdlib_module_names - local - {'__future__'}
        rs, ys = unresolved & red, unresolved & yellow
        unknown = unresolved - red - yellow
        kind = 'RED' if rs else 'YELLOW' if ys else 'UNKNOWN' if unknown else 'GREEN'
        published = published_modules(files[path]) - sys.stdlib_module_names - published_local
        pu = published - red - yellow
        pkind = 'RED' if published & red else 'YELLOW' if published & yellow else 'UNKNOWN' if pu else 'GREEN'
        records.append({'path': path, 'class': kind, 'published_class': pkind,
                        'deciding_imports': sorted(rs if rs else ys if ys else unknown),
                        'unknown_modules': sorted(unknown),
                        'published_unknown_modules': sorted(pu)})
    return records, errors


@lru_cache(maxsize=1)
def draft_composer():
    """Load the shared composer only for the draft door."""
    import importlib.util
    name = 'nb_coder_blank_spec'
    module_spec = importlib.util.spec_from_file_location(name, Path(__file__).resolve().parent / (name + '.py'))
    module = importlib.util.module_from_spec(module_spec)
    sys.modules[name] = module
    module_spec.loader.exec_module(module)
    return module


def _has_surrogate(value) -> bool:
    """True when a nested string carries a surrogate, without recursing into hostile JSON depth."""
    pending = [value]
    while pending:
        item = pending.pop()
        if isinstance(item, str):
            if any(0xD800 <= ord(c) <= 0xDFFF for c in item):
                return True
        elif isinstance(item, dict):
            pending.extend(item.keys())
            pending.extend(item.values())
        elif isinstance(item, list):
            pending.extend(item)
    return False


def validate_draft(entry):
    from datetime import datetime
    bs = draft_composer()
    if not isinstance(entry, dict):
        raise bs.SpecError('an entry is a JSON object')
    def check_strings(value, key):
        pending = [(value, key)]
        while pending:
            item, item_key = pending.pop()
            if isinstance(item, str):
                if any(0xD800 <= ord(c) <= 0xDFFF for c in item):
                    raise bs.SpecError(f'entry has a string with a surrogate code point (key {ascii(item_key)})')
            elif isinstance(item, dict):
                for k, v in item.items():
                    pending.append((k, k))
                    pending.append((v, k))
            elif isinstance(item, list):
                pending.extend((v, item_key) for v in item)
    check_strings(entry, 'entry')
    allowed = {'file', 'title', 'grain', 'parent', 'source', 'target', 'objet', 'lang', 'notes', 'readme', 'deps_clause', 'force_solved', 'force_exo', 'force_pre', 'date', 'libraries', 'local_roots', 'from_scratch'}
    unknown = sorted(set(entry) - allowed)
    if unknown:
        raise bs.SpecError(f'unknown key {unknown[0]}')
    for key in ('title', 'grain', 'parent', 'source', 'target', 'objet'):
        if not isinstance(entry.get(key), str) or not entry[key].strip():
            raise bs.SpecError(f'{key} must be a non-empty string')
    for key in ('file', 'readme', 'deps_clause'):
        if key in entry and (not isinstance(entry[key], str) or (key == 'file' and not entry[key].strip())):
            raise bs.SpecError(f'{key} must be a string' + (' and non-empty' if key == 'file' else ''))
    for key in ('source', 'target'):
        path = entry[key]
        # A drive prefix (C:/x), a colon anywhere (ntfs alternate stream), a backslash, a control
        # character or an empty, `.` or `..` segment would all leave the repository or lie about it:
        # the path is used as a literal Git pathspec. A leading slash is an empty first segment.
        if ('\\' in path or ':' in path or
                any(ord(c) < 32 or ord(c) == 127 for c in path) or
                any(part in ('', '.', '..') for part in path.split('/')) or
                (key == 'source' and not path.endswith('.ipynb'))):
            shown = ascii(path)
            if len(shown) > 80:
                shown = shown[:80] + '...'
            raise bs.SpecError(f'{key} must be a canonical repository path: got {shown}')
    lang = entry.get('lang', 'csharp')
    if lang != 'csharp':
        shown = repr(lang)
        if len(shown) > 40:
            shown = shown[:40] + '...'
        raise bs.SpecError(f'lang must be csharp, got {shown} -- Rust is outside this grain (ms#1927)')
    if not isinstance(entry.get('notes', []), list):
        raise bs.SpecError('notes must be a list')
    # CoursIA #34786: the qualified NuGet lines of a C# entry (`libraries`, `local_roots`, `from_scratch`).
    # The shape of each line is checked by nb_coder_blank_spec.validate_libraries when the body is rendered.
    if 'from_scratch' in entry and type(entry['from_scratch']) is not bool:
        raise bs.SpecError('from_scratch must be a boolean')
    if 'local_roots' in entry and (not isinstance(entry['local_roots'], list) or
                                   any(not isinstance(x, str) for x in entry['local_roots'])):
        raise bs.SpecError('local_roots must be a list of strings')
    if 'libraries' in entry and (not isinstance(entry['libraries'], list) or
                                 any(not isinstance(x, dict) for x in entry['libraries'])):
        raise bs.SpecError('libraries must be a list of objects')
    for key in ('force_solved', 'force_exo', 'force_pre'):
        if key in entry and (not isinstance(entry[key], list) or any(type(x) is not int for x in entry[key])):
            raise bs.SpecError(f'{key} must be a list of integers')
    if 'date' in entry:
        date = entry['date']
        try:
            if not isinstance(date, str) or not re.fullmatch(r'\d{2}/\d{2}', date):
                raise ValueError()
            datetime.strptime(date + '/2000', '%d/%m/%Y')
        except ValueError:
            raise bs.SpecError('date must be a valid DD/MM date') from None
    if any(isinstance(n, dict) and n.get('clause') == 'readme_defer' for n in entry.get('notes', [])) and 'date' not in entry:
        raise bs.SpecError("date is required for readme_defer: use the date of the lane's PR census")
    result = dict(entry)
    result.setdefault('file', PurePosixPath(entry['source']).name)
    return result


def render_draft(repo: Path, resolved: str, entry: object):
    """Measure and compose a single entry at the resolved commit."""
    from datetime import datetime, timezone
    bs = draft_composer()
    entry = validate_draft(entry)
    class CheckedGitTree(bs.GitTree):
        def _git(self, *args):
            result = super()._git(*args)
            if result.returncode:
                # Name the sub-command, never a leading option (--literal-pathspecs) and never the arguments.
                operation = next((a for a in args if not a.startswith('-')), 'git')
                raise subprocess.CalledProcessError(result.returncode, operation)
            return result
        def exists(self, path):
            result = self._git('--literal-pathspecs', 'ls-tree', '-z', self.ref, '--', path)
            return any(item and item.split(b'\t', 1)[1].decode('utf-8') == path
                       for item in result.stdout.split(b'\0'))
        def iter_blobs(self, paths):
            # The shared reader yields None for a non-UTF-8 blob and the caller names that refusal; any
            # transport failure of the batch itself is a git read failure (exit 2), never an empty registry.
            if not paths:
                return
            proc = None
            try:
                # stderr is captured, never inherited: a raw Git line would bypass the exit-2 diagnostic.
                proc = subprocess.Popen(['git', '-C', self.repo, 'cat-file', '--batch'],
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                for path, oid in paths:
                    # Query the immutable OID: a registry filename may contain LF, which cannot be sent
                    # inside an LF-delimited `ref:path` request. The path remains only for attribution.
                    proc.stdin.write(oid + b'\n')
                    proc.stdin.flush()
                    header = proc.stdout.readline().decode('utf-8', 'replace').rstrip('\n')
                    parts = header.split()
                    if len(parts) != 3:              # `<spec> missing` / `ambiguous` is a read failure
                        raise subprocess.CalledProcessError(1, 'registry fiche batch')
                    _, kind, size = parts
                    data = proc.stdout.read(int(size))
                    if len(data) != int(size):       # a truncated frame is a read failure, never a short fiche
                        raise subprocess.CalledProcessError(1, 'registry fiche batch')
                    if proc.stdout.read(1) != b'\n':  # the newline that follows the content, exactly
                        raise subprocess.CalledProcessError(1, 'registry fiche batch')
                    if kind != 'blob':
                        raise subprocess.CalledProcessError(1, 'registry fiche batch')
                    try:
                        yield path, data.decode('utf-8')
                    except UnicodeDecodeError:
                        yield path, None
                try:
                    proc.stdin.close()               # end of the request list: Git now answers EOF
                except OSError as exc:               # Git died before reading every request
                    raise subprocess.CalledProcessError(exc.errno or 1, 'registry fiche batch') from None
                if proc.stdout.read(1):              # a well-formed batch answers nothing more
                    raise subprocess.CalledProcessError(1, 'registry fiche batch')
                proc.stderr.read()                   # drained, never relayed
                if proc.wait():                      # a batch that answered every frame still reports its own failure
                    raise subprocess.CalledProcessError(proc.returncode, 'registry fiche batch')
            except OSError as exc:
                raise subprocess.CalledProcessError(exc.errno or 1, 'registry fiche batch') from None
            finally:
                if proc is not None:
                    proc.kill()                      # a dead or waiting Git is not waited for any further
                    for stream in (proc.stdin, proc.stderr):
                        try:
                            stream.close()
                        except OSError:
                            pass
                    proc.wait()
    tree = CheckedGitTree(str(repo), resolved)
    # A failed listing is a git read failure (CheckedGitTree raises), never an empty registry. The
    # listing keeps mode, type and name, as enumerate does: a fiche is a non-symlink blob named *.yaml or *.yml.
    if not tree.exists(REGISTRY.rstrip('/')):
        names = []                                  # no registry directory at the commit: an empty registry
    else:
        listing = tree._git('ls-tree', '-r', '-z', resolved + ':' + REGISTRY.rstrip('/'))
        names = []
        for item in listing.stdout.split(b'\0'):
            if not item:
                continue
            metadata, raw_path = item.split(b'\t', 1)
            mode, kind, oid = metadata.split()
            path = REGISTRY + raw_path.decode('utf-8')
            if kind == b'blob' and mode != b'120000' and is_fiche(path):
                names.append((path, oid))
    registry_files = {}
    for path, text in tree.iter_blobs(names):
        if text is None:
            raise ValueError(f'cannot read registry fiche {ascii(path)}')
        registry_files[path] = text
    import posixpath
    pairs = {}
    for key, fiche in registry_pairs(registry_files).items():
        normal = posixpath.normpath(key)
        if not key.startswith('/') and normal != '..' and not normal.startswith('../'):
            pairs[normal] = fiche
    source = entry['source']
    if source in pairs:
        raise bs.SpecError(f'source {source} already has a C# twin on {resolved}: (registry fiche {ascii(pairs[source])}) -- not a grain')
    def object_type(path):
        result = tree._git('--literal-pathspecs', 'ls-tree', '-z', resolved, '--', path)
        for item in result.stdout.split(b'\0'):
            if not item:
                continue
            metadata, name = item.split(b'\t', 1)
            if name.decode('utf-8') != path:
                continue
            mode, kind, _ = metadata.split()
            return 'symlink' if mode == b'120000' else {'blob': 'file', 'tree': 'directory', 'commit': 'submodule'}.get(kind.decode(), 'unknown')
        return None
    target_kind = object_type(entry['target'])
    if target_kind:
        raise bs.SpecError(f"target {entry['target']} is already on {resolved} ({target_kind}) -- not a grain")
    # An unoccupied target can still be uncreatable: a file, a symlink or a submodule on its path
    # blocks every entry below it. Name the blocking ancestor and its type, before any notebook read.
    parts = entry['target'].split('/')
    for depth in range(1, len(parts)):
        ancestor = '/'.join(parts[:depth])
        ancestor_kind = object_type(ancestor)
        if ancestor_kind is None:
            break                      # nothing exists at or below this prefix: the rest is creatable
        if ancestor_kind != 'directory':
            raise bs.SpecError(f"target {entry['target']} is under {ancestor}, a {ancestor_kind} on {resolved} -- not a grain")
    twin = bs.twin_of(source, 'csharp')
    if object_type(twin) == 'file':
        raise bs.SpecError(f'source {source} already has a C# twin on {resolved}: {twin} (sibling name) -- not a grain')
    source_kind = object_type(source)
    if source_kind is None:
        raise bs.SpecError(f'source {source} is not on {resolved}')
    if source_kind != 'file':
        raise bs.SpecError(f'source {source} is a {source_kind} on {resolved}, not a file')
    _, raw = tree.blob(source)
    try:
        nb = json.loads(raw)
    except ValueError:
        raise bs.SpecError(f'source {source} is not notebook JSON on {resolved}') from None
    if not isinstance(nb, dict) or not isinstance(nb.get('cells'), list) or any(not isinstance(c, dict) for c in nb['cells']):
        raise bs.SpecError(f'source {source} must have a list of cell objects')
    for i, cell in enumerate(nb['cells']):
        value = cell.get('source', '')
        if not isinstance(value, str) and not (isinstance(value, list) and all(isinstance(s, str) for s in value)):
            raise bs.SpecError(f'source {source} has a malformed cell {i} (source must be text or a list of strings)')
        outputs = cell.get('outputs', [])
        if not isinstance(outputs, list) or not all(isinstance(o, dict) for o in outputs):
            raise bs.SpecError(f'source {source} has a malformed cell {i} (outputs must be a list of objects)')
        # A surrogate code point survives json.loads and fails only when the page is encoded:
        # refuse it here, as a malformed notebook, naming the cell.
        if _has_surrogate(value) or _has_surrogate(outputs) or _has_surrogate(cell.get('metadata')):
            raise bs.SpecError(f'source {source} has a malformed cell {i} (a string carries a surrogate code point)')
    if notebook_language(nb) != 'python':
        try:
            language = nb.get('metadata', {}).get('kernelspec', {}).get('language')
        except AttributeError:
            language = None
        raise bs.SpecError(f'source {source} is not a Python notebook on {resolved} (kernelspec language {language!r}) -- not a grain')
    timestamp = subprocess.check_output(['git', '-C', str(repo), 'show', '-s', '--format=%ct', resolved],
                                        stderr=subprocess.PIPE)
    today = entry.get('date') or datetime.fromtimestamp(int(timestamp), timezone.utc).strftime('%d/%m')
    try:
        measure = bs.measure(tree, entry)
        ctx = bs.Context(bs.LANGS['csharp'], resolved, resolved[:10], today)
        body = bs.render_body(entry, measure, ctx).replace('\r\n', '\n').replace('\r', '\n')
    except (AttributeError, TypeError, KeyError, IndexError) as exc:
        import traceback
        function = traceback.extract_tb(exc.__traceback__)[-1].name
        raise bs.SpecError(f'source {source} has a notebook shape the composer cannot read ({type(exc).__name__} in {function})') from None
    return body.encode('utf-8'), measure


def composer_fingerprint(composer: Path | None = None) -> str:
    """sha256 over the sources that write the page: the shared composer and render_draft.

    The control hashes a page these sources write: a pin measured with other sources compares
    a page nobody renders. CI holds no CoursIA checkout, so this fingerprint is what sees the
    drift there, and it moves as soon as the composer changes."""
    import hashlib
    import inspect
    if composer is None:
        composer = Path(__file__).resolve().parent / 'nb_coder_blank_spec.py'
    surface = composer.read_bytes().replace(b'\r\n', b'\n')
    surface += b'\n' + inspect.getsource(render_draft).replace('\r\n', '\n').encode('utf-8')
    return hashlib.sha256(surface).hexdigest()


def git_operation(cmd) -> str:
    """The operation a failed Git read names in the exit-2 diagnostic.

    CheckedGitTree._git raises with the sub-command it built. A plain subprocess call carries
    its argv, ['git', '-C', <repo>, *args]: its sub-command is the first argument that is not
    an option, the rule _git applies to its own calls, so a failed commit date read reports
    (show, git exit N) where it reported (read, git exit N). Any other shape is 'git'."""
    if isinstance(cmd, str):
        return cmd
    argv = list(cmd) if isinstance(cmd, (list, tuple)) else []
    if argv[:1] != ['git']:
        argv = []
    args = argv[3:] if argv[1:2] in (['-C'], ['-c']) else argv[1:]
    return next((word for word in args if not word.startswith('-')), 'git')


def run_draft(args, resolved: str) -> int:
    import hashlib
    if args.reference and resolved != DRAFT_REFERENCE['ref']:
        print(json.dumps({'reference_check': {'skipped': f"control requires {DRAFT_REFERENCE['ref']}; resolved {resolved}"}}))
        return 0
    if args.reference:
        entry = DRAFT_REFERENCE['entry']
    else:
        if args.entry is None:
            print('draft: --entry is required unless --reference is set', file=sys.stderr)
            return 1
        try:
            entry = json.loads(Path(args.entry).read_text(encoding='utf-8'))
        except RecursionError:
            # The depth branch must refuse here: falling through would reach the composer with no entry.
            print(f'draft: entry {args.entry}: JSON is nested too deeply', file=sys.stderr)
            return 1
        except (OSError, UnicodeError, ValueError) as exc:
            cause = exc.strerror if isinstance(exc, OSError) and exc.strerror else type(exc).__name__
            print(f'draft: entry {args.entry}: {cause}', file=sys.stderr)
            return 1
    bs = draft_composer()
    try:
        page, measure = render_draft(args.repo, resolved, entry)
    except bs.SpecError as exc:
        print(f'draft: {exc}', file=sys.stderr)
        return 1
    except RecursionError:
        # Even when Python's parser accepts a very deep notebook, the shared composer must not expose a traceback.
        print(f'draft: source {entry.get("source", "<entry>")} is nested too deeply for draft', file=sys.stderr)
        return 1
    except subprocess.CalledProcessError as exc:
        operation = git_operation(exc.cmd)
        print(f'draft: git read failed at {resolved} ({operation}, git exit {exc.returncode})', file=sys.stderr)
        return 2
    digest = hashlib.sha256(page).hexdigest()
    if args.reference:
        expected = DRAFT_REFERENCE['page_sha256']
        ok = digest == expected
        print(json.dumps({'reference_check': {'status': 'ok' if ok else 'mismatch', 'actual': digest, 'expected': expected,
                                              'composer_sha256': composer_fingerprint(),
                                              'expected_composer_sha256': DRAFT_REFERENCE.get('composer_sha256')}}))
        return int(not ok)
    cells = measure.nb.get('cells', [])
    receipt = (f'draft ref={resolved} source_blob={measure.sha} cells={len(cells)} '
               f'code_cells={len(bs.code_cells(measure.nb))} bytes={len(page)} sha256={digest} '
               f'out={args.out if args.out else "-"}')
    if args.out:
        import os
        import tempfile
        out = Path(args.out)
        temp = None
        try:
            # Write beside the target, then os.replace: a failure mid-write leaves an existing file intact.
            handle, temp = tempfile.mkstemp(prefix=out.name + '.', suffix='.tmp', dir=str(out.parent))
            with os.fdopen(handle, 'wb') as f:
                f.write(page)
                f.flush()
                os.fsync(f.fileno())
            os.replace(temp, out)
            temp = None
        except OSError as exc:
            if temp is not None:
                try:
                    os.unlink(temp)
                except OSError:
                    pass
            # An unwritable --out is an input refusal, named like the entry ones (exit 1, nothing on stdout).
            print(f'draft: --out {args.out}: {exc.strerror or type(exc).__name__}', file=sys.stderr)
            return 1
        print(receipt)
    else:
        sys.stdout.buffer.write(page)
        print(receipt, file=sys.stderr)
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    enum = sub.add_parser("enumerate")
    enum.add_argument("--repo", required=True, type=Path)
    enum.add_argument("--ref", help="read this git revision and check the published reference counts")
    enum.add_argument("--no-registry-rule", action="store_true")
    classifier = sub.add_parser('classify')
    classifier.add_argument('--repo', required=True, type=Path)
    classifier.add_argument('--ref')
    classifier.add_argument('--u0', action='store_true')
    classifier.add_argument('--summary', action='store_true')
    draft = sub.add_parser('draft')
    draft.add_argument('--repo', required=True, type=Path)
    draft.add_argument('--ref')
    draft.add_argument('--entry')
    draft.add_argument('--out')
    draft.add_argument('--reference', action='store_true')
    args = parser.parse_args(argv)
    if args.command == 'draft' and args.reference and (args.entry is not None or args.out is not None):
        print('draft: --reference cannot be combined with --entry or --out', file=sys.stderr)
        return 1
    if args.command == 'draft' and not args.repo.is_dir():
        print('draft: --repo is not a directory', file=sys.stderr)
        return 1
    if args.command == 'draft' and not args.ref:
        args.ref = DRAFT_REFERENCE['ref'] if args.reference else 'HEAD'
    try:
        # Resolve --ref ONCE to a full object id before reading anything, then read
        # that object id everywhere. A branch that moves between the resolution and
        # the reads can no longer attribute another commit's data to the pinned one,
        # and the pinned comparison below is by equality on that resolved id.
        resolved = None
        if args.ref:
            try:
                resolved = subprocess.check_output(
                    ['git', '-C', str(args.repo), 'rev-parse', '--verify', args.ref + '^{commit}'],
                    stderr=subprocess.PIPE if args.command == 'draft' else None
                ).decode('ascii').strip()
            except subprocess.CalledProcessError:
                if args.command != 'draft':
                    raise
                print(f'draft: cannot resolve ref {args.ref!r}', file=sys.stderr)
                return 1
        ref = resolved if resolved else args.ref
        if args.command == 'draft':
            return run_draft(args, resolved)
        files = read_tree(args.repo, ref)
        if args.command == 'classify':
            paths = enumerate_tree(files)['u0' if args.u0 else 'u2']
            records, errors = classify_notebooks(files, paths, local_index(args.repo, ref), local_index(args.repo, ref, packages=False))
            counts = {name: sum(r['class'] == name for r in records) for name in ('GREEN', 'YELLOW', 'RED', 'UNKNOWN')}
            published = {name: sum(r['published_class'] == name for r in records) for name in ('GREEN', 'YELLOW', 'RED', 'UNKNOWN')}
            published['GREEN'] += published['UNKNOWN']  # Historical GREEN included unknowns.
            output = {'ref': args.ref or 'working tree', 'resolved': resolved, 'rule': RULE, 'index': INDEX, 'python': sys.version, 'counts': counts, 'published_counts': published, 'notebooks': records, 'errors': errors}
            if resolved:
                if resolved == CLASSIFY_REF and not args.u0:
                    output['reference_check'] = {name: {'actual': actual, 'expected': expected, 'ok': actual == expected} for name, actual, expected in (('documented_rule', counts, CLASSIFY_EXPECTED), ('published_reading', published, PUBLISHED_EXPECTED))}
                else:
                    output['reference_check'] = {'skipped': f'control requires {CLASSIFY_REF} U2; resolved {resolved}'}
            if args.summary:
                print(json.dumps({k: v for k, v in output.items() if k != 'notebooks'}, ensure_ascii=False, indent=2))
            else:
                sys.stdout.buffer.write((json.dumps(output, ensure_ascii=False, indent=2) + '\n').encode('utf-8'))
            check = output.get('reference_check', {})
            return int(bool(errors or any(not item['ok'] for item in check.values() if isinstance(item, dict))))
        result = enumerate_tree(files, not args.no_registry_rule)
        if args.ref:
            canonical = enumerate_tree(files)
            no_registry = enumerate_tree(files, False)
            actual = {"u0": len(canonical["u0"]), "u2": len(canonical["u2"]),
                      "u2_no_registry": len(no_registry["u2"]), "partition": canonical["partition"]}
            result["reference_check"] = {"actual": actual, "expected": EXPECTED, "ok": actual == EXPECTED}
        sys.stdout.buffer.write((json.dumps(result, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))
        return int(bool(args.ref and not result["reference_check"]["ok"]))
    except (OSError, ValueError, UnicodeError, subprocess.CalledProcessError) as exc:
        print(f"{args.command}: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
