#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Authored here for jsboige-mcp-servers #1927; this tree is the source of truth.
# reconcile.py (po-2028): original U0/U2 and twin enumeration reference.
# vllm-reconcile_po2028_recompute.py: independent U2 reconciliation reference.
# Both are deposited verbatim under provenance/ next to this file (grain 2), with
# their fingerprints; they are frozen evidence, never imported or executed.
# The vllm copy of sibling tests stays frozen at 7a09e1caec22441d9402ab25a222206c8905bfe1.
# -----------------------------------------------------------------------------
"""Read-only enumeration of Python notebooks without C# twins.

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
import json
import re
import subprocess
import sys
from pathlib import Path, PurePosixPath

REGISTRY = "scripts/notebook_tools/twin_pairs.d/"
EXPECTED = {"u0": 1106, "u2": 462, "u2_no_registry": 471,
            "partition": {"python": 1497, "csharp": 504, "lean": 72, "rust": 72, "unknown": 18}}


def read_tree(repo: Path, ref: str | None) -> dict[str, bytes]:
    repo = repo.resolve()
    if not repo.is_dir():
        raise ValueError(f"repository is not a directory: {repo}")
    if ref is None:
        return {p.relative_to(repo).as_posix(): p.read_bytes() for p in repo.rglob("*")
                if not p.is_symlink() and p.is_file() and (p.suffix == ".ipynb" or
                   (p.parent.relative_to(repo).as_posix() == REGISTRY.rstrip("/") and p.suffix in (".yaml", ".yml")))}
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
        if path.endswith(".ipynb") or (path.startswith(REGISTRY) and
                "/" not in path[len(REGISTRY):] and path.endswith((".yaml", ".yml"))):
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


def enumerate_tree(files: dict[str, bytes], registry_rule: bool = True) -> dict:
    notebooks = {p: b for p, b in files.items() if p.endswith(".ipynb")}
    partition = {k: 0 for k in ("python", "csharp", "lean", "rust", "unknown")}
    languages = {}
    for path, data in notebooks.items():
        try:
            lang = json.loads(data).get("metadata", {}).get("kernelspec", {}).get("language", "")
            lang = lang.strip().lower() if isinstance(lang, str) else ""
        except (ValueError, AttributeError, TypeError):
            lang = ""
        # The C# family and Lean variants share buckets, case-insensitively.
        lang = ("lean" if lang.startswith("lean") else
                {"python": "python", "c#": "csharp", "csharp": "csharp",
                 ".net-csharp": "csharp", "rust": "rust"}.get(lang, "unknown"))
        languages[path] = lang
        partition[lang] += 1
    registry = set()
    for path, data in files.items():
        if not path.startswith(REGISTRY) or "/" in path[len(REGISTRY):] or not path.endswith((".yaml", ".yml")):
            continue
        # Deliberately limited YAML subset: top-level sequence mappings only;
        # flow mappings are ignored. Indented block scalars cannot supply fields.
        in_item = False
        block_indent = None
        for line in data.decode("utf-8").splitlines():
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
                    registry.add(next(part for part in match.groups() if part is not None).strip())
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
CLASSIFY_REF = '5b0c4b98dcb1ece878bd0d060b56e64a4b11857a'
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
    args = parser.parse_args(argv)
    try:
        # Resolve --ref ONCE to a full object id before reading anything, then read
        # that object id everywhere. A branch that moves between the resolution and
        # the reads can no longer attribute another commit's data to the pinned one,
        # and the pinned comparison below is by equality on that resolved id.
        resolved = None
        if args.ref:
            resolved = subprocess.check_output(
                ['git', '-C', str(args.repo), 'rev-parse', '--verify', args.ref + '^{commit}']
            ).decode('ascii').strip()
        ref = resolved if resolved else args.ref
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
