# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Authored here for jsboige-mcp-servers #1927; this tree is the source of truth.
# The vllm copy of sibling tests stays frozen at 7a09e1caec22441d9402ab25a222206c8905bfe1.
# -----------------------------------------------------------------------------
"""Synthetic enumeration pins.

Mutation: replace `spec.enumerate_tree(files)` in test_counts with
`spec.enumerate_tree(files, False)` to mutate the production default
(registry_rule=True), not the --no-registry-rule flag. Run
`python -m pytest test_nb_coder_spec_enumerate.py::test_counts -q -p no:cacheprovider
--tb=short`: the U2 pin fails (471 != 462). Restore the original call.
"""
import json
import subprocess
import sys
from pathlib import Path

import pytest
import nb_coder_spec as spec


@pytest.fixture(scope="module")
def tree(tmp_path_factory):
    root = tmp_path_factory.mktemp("enumeration")
    def nb(path, language):
        target = root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps({"metadata": {"kernelspec": {"language": language}}}), encoding="utf-8")
    # Categories describe actual files, not expected output counts.
    for folder, pairs in (("series", 300), ("other", 82)):
        for i in range(pairs):
            nb(f"{folder}/pair{i:04}-Python.ipynb", "python")
            nb(f"{folder}/pair{i:04}-CSharp.ipynb", "C#")
    for i in range(471):
        nb(f"series/free{i:04}.ipynb", "python")
    for i in range(644):
        nb(f"outside/free{i:04}.ipynb", "python")
    for i in range(111):
        nb(f"series/extra{i:04}.ipynb", "C#")
    for lang, count in (("lean", 72), ("rust", 72), ("", 29)):
        for i in range(count):
            nb(f"misc/{lang or 'unknown'}{i:04}.ipynb", lang)
    registry = root / spec.REGISTRY / "pairs.yaml"
    registry.parent.mkdir(parents=True)
    registry.write_text("".join(f'- python: "series/free{i:04}.ipynb"\n' for i in range(9)), encoding="utf-8")
    return root


def test_counts(tree):
    files = spec.read_tree(tree, None)
    actual = spec.enumerate_tree(files)
    # This synthetic fixture pins the historical partition, not the corrected real-tree partition.
    assert actual["partition"] == {"python": 1497, "csharp": 493, "lean": 72, "rust": 72, "unknown": 29}
    assert len(actual["u2"]) == 462
    assert len(actual["u0"]) == 1106
    assert len(spec.enumerate_tree(files, False)["u2"]) == 471


def test_cli_bytes(tree):
    cmd = [sys.executable, str(Path(spec.__file__)), "enumerate", "--repo", str(tree)]
    assert subprocess.check_output(cmd) == subprocess.check_output(cmd)


def test_registry_mutation(tree):
    cmd = [sys.executable, str(Path(spec.__file__)), "enumerate", "--repo", str(tree), "--no-registry-rule"]
    data = json.loads(subprocess.check_output(cmd))
    assert len(data["u2"]) == 471


def notebook(language):
    return json.dumps({"metadata": {"kernelspec": {"language": language}}}).encode()


def test_discriminating_cases():
    files = {
        "s/marker.ipynb": notebook("C#"),
        "s/fake-CSharp.ipynb": notebook("python"),
        "s/paired.ipynb": notebook("python"),
        "s/paired-CSharp.ipynb": notebook("C#"),
        "s/comment.ipynb": notebook("python"),
        "s/flow.ipynb": notebook("python"),
        "s/block.ipynb": notebook("python"),
        "s/nested.ipynb": notebook("python"),
        "s/attested.ipynb": notebook("python"),
        "parent/alone.ipynb": notebook("python"),
        "parent/child/cs.ipynb": notebook("C#"),
        spec.REGISTRY + "pairs.yaml": b'- python: "s/comment.ipynb"  # comment\n- {python: "s/flow.ipynb"}\n- note: |\n    python: s/block.ipynb\n',
        # A fiche is read at any depth (filed registry); an attestation names a pair without declaring it.
        spec.REGISTRY + "nested/pairs.yaml": b'- python: s/nested.ipynb\n',
        spec.REGISTRY + "nested/0001-2026-08-04-a.yaml": b'- python: s/attested.ipynb\n',
    }
    result = spec.enumerate_tree(files)
    assert set(result["u0"]) == {"parent/alone.ipynb", "s/fake-CSharp.ipynb", "s/flow.ipynb", "s/block.ipynb", "s/attested.ipynb"}
    assert set(result["u2"]) == {"s/fake-CSharp.ipynb", "s/flow.ipynb", "s/block.ipynb", "s/attested.ipynb"}
    assert json.dumps(result).encode() == json.dumps(spec.enumerate_tree(dict(reversed(list(files.items()))))).encode()


def test_language_whitespace():
    files = {'s/cs.ipynb': notebook('C#'), 's/py.ipynb': notebook(' python ')}
    assert spec.enumerate_tree(files)['u2'] == ['s/py.ipynb']


def test_normalization():
    values = ['C#', 'csharp', '.net-csharp', 'lean', 'lean4', 'F#', 'pwsh', '']
    files = {f'{i}.ipynb': notebook(value) for i, value in enumerate(values)}
    assert spec.enumerate_tree(files)['partition'] == {'python': 0, 'csharp': 3, 'lean': 2, 'rust': 0, 'unknown': 3}


def test_ref_and_errors(tmp_path, monkeypatch, capsys):
    def git(*args):
        return subprocess.check_output(['git', '-C', str(tmp_path), *args], stderr=subprocess.PIPE)
    git('init')
    git('config', 'user.email', 'test@example.invalid')
    git('config', 'user.name', 'Test')
    (tmp_path / 'a.ipynb').write_bytes(notebook('python'))
    (tmp_path / 'b.ipynb').write_bytes(notebook('C#'))
    registry = tmp_path / spec.REGISTRY / 'pairs.yaml'
    registry.parent.mkdir(parents=True)
    registry.write_text('- python: a.ipynb\n', encoding='utf-8')
    git('add', '.')
    git('commit', '-m', 'fixture')
    # Override the historical reference only to pin the matching exit-0 branch.
    monkeypatch.setattr(spec, 'EXPECTED', {'u0': 0, 'u2': 0, 'u2_no_registry': 1, 'partition': {'python': 1, 'csharp': 1, 'lean': 0, 'rust': 0, 'unknown': 0}})
    args = ['enumerate', '--repo', str(tmp_path), '--ref', 'HEAD']
    assert spec.main(args) == 0
    monkeypatch.setattr(spec, 'EXPECTED', {})
    assert spec.main(args) == 1
    assert spec.main(args[:-1] + ['bad-ref']) == 2
    assert spec.main(['enumerate', '--repo', str(tmp_path / 'missing')]) == 2
    nonrepo = tmp_path.parent / (tmp_path.name + '-nonrepo')
    nonrepo.mkdir()
    assert spec.main(['enumerate', '--repo', str(nonrepo), '--ref', 'HEAD']) == 2
    assert spec.main(['enumerate', '--repo', str(registry.parent), '--ref', 'HEAD']) == 2
    assert str(registry.parent) in capsys.readouterr().err


def test_local_symlink_skipped(tmp_path):
    original = tmp_path / 'original.ipynb'
    original.write_bytes(notebook('python'))
    try:
        (tmp_path / 'link.ipynb').symlink_to(original)
    except OSError:
        pytest.skip('symlink creation unavailable on this seat')
    assert set(spec.read_tree(tmp_path, None)) == {'original.ipynb'}


def test_ref_symlink_skipped(tmp_path):
    def git(*args, **kwargs):
        return subprocess.check_output(['git', '-C', str(tmp_path), *args], stderr=subprocess.PIPE, **kwargs)
    git('init')
    git('config', 'user.email', 'test@example.invalid')
    git('config', 'user.name', 'Test')
    (tmp_path / 'a.ipynb').write_bytes(notebook('python'))
    git('add', 'a.ipynb')
    oid = git('hash-object', '-w', '--stdin', input=b'a.ipynb').decode().strip()
    git('update-index', '--add', '--cacheinfo', f'120000,{oid},link.ipynb')
    git('commit', '-m', 'fixture')
    assert set(spec.read_tree(tmp_path, 'HEAD')) == {'a.ipynb'}


def test_gitlink_skipped(tmp_path):
    def git(*args):
        return subprocess.check_output(['git', '-C', str(tmp_path), *args], stderr=subprocess.PIPE)
    git('init')
    git('config', 'user.email', 'test@example.invalid')
    git('config', 'user.name', 'Test')
    (tmp_path / 'a.ipynb').write_bytes(notebook('python'))
    git('add', 'a.ipynb')
    git('commit', '-m', 'fixture')
    oid = git('rev-parse', 'HEAD').decode().strip()
    git('update-index', '--add', '--cacheinfo', f'160000,{oid},link.ipynb')
    git('commit', '-m', 'gitlink')
    assert set(spec.read_tree(tmp_path, 'HEAD')) == {'a.ipynb'}
