#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Authored here for jsboige-mcp-servers #1927; this tree is the source of truth.
# reconcile.py (po-2028): original U0/U2 and twin enumeration reference.
# vllm-reconcile_po2028_recompute.py: independent U2 reconciliation reference.
# The vllm copy of sibling tests stays frozen at 7a09e1caec22441d9402ab25a222206c8905bfe1.
# -----------------------------------------------------------------------------
"""Read-only enumeration of Python notebooks without C# twins.

Erratum: the issue published 1497/493/72/72/29; one consistent language
rule measures 1497/504/72/72/18. 493 is 492 literal C# plus one
.net-csharp; 29 is 18 plus eight .net-csharp and four csharp counted as
unknown, minus that one. The 73 C# directories use the family rule only.

Mutation recipe: in test_nb_coder_spec_enumerate.py::test_counts replace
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
            lang = lang.lower() if isinstance(lang, str) else ""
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


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    enum = sub.add_parser("enumerate")
    enum.add_argument("--repo", required=True, type=Path)
    enum.add_argument("--ref", help="read this git revision and check the published reference counts")
    enum.add_argument("--no-registry-rule", action="store_true")
    args = parser.parse_args(argv)
    try:
        files = read_tree(args.repo, args.ref)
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
        print(f"enumerate: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
