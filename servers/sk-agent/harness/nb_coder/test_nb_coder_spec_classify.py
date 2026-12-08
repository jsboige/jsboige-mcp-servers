# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Authored for jsboige-mcp-servers #1927; synthetic classification pins.
# Sibling tests frozen at 7a09e1caec22441d9402ab25a222206c8905bfe1.
# -----------------------------------------------------------------------------
import json
from pathlib import Path
import subprocess

import pytest

import nb_coder_spec as spec


def test_classes_and_priority(tmp_path):
    sources = ['import urllib', 'import numpy', 'import torch', 'import numpy, torch',
               'import numpy, urllib', 'import mystery', 'import numpy, mystery',
               'import torch, mystery', 'from __future__ import annotations',
               'from . import sibling', '']
    paths = []
    for i, source in enumerate(sources):
        path = f's/{i:02}.ipynb'
        paths.append(path)
        target = tmp_path / path
        target.parent.mkdir(exist_ok=True)
        target.write_text(json.dumps({'metadata': {'kernelspec': {'language': 'python'}},
                                      'cells': [{'cell_type': 'code', 'source': source}]}), encoding='utf-8')
    (tmp_path / 's' / 'cs.ipynb').write_text(json.dumps({'metadata': {'kernelspec': {'language': 'C#'}}}), encoding='utf-8')
    registry = tmp_path / spec.REGISTRY / 'pairs.yaml'
    registry.parent.mkdir(parents=True)
    registry.write_text('- python: s/99.ipynb\n', encoding='utf-8')
    files = spec.read_tree(tmp_path, None)
    result, errors = spec.classify_notebooks(files, spec.enumerate_tree(files)['u2'], spec.local_index(tmp_path, None),
                                             spec.local_index(tmp_path, None, packages=False))
    assert not errors
    assert [r['class'] for r in result] == ['GREEN', 'YELLOW', 'RED', 'RED', 'YELLOW', 'UNKNOWN', 'YELLOW', 'RED', 'GREEN', 'GREEN', 'GREEN']
    assert result[5]['unknown_modules'] == result[6]['unknown_modules'] == result[7]['unknown_modules'] == ['mystery']
    assert sum(sum(r['class'] == k for r in result) for k in ('GREEN', 'YELLOW', 'RED', 'UNKNOWN')) == len(paths)


def test_local_index_and_malformed(tmp_path):
    for name in ('top/x.txt', 'nested/single.py', 'nested/package/__init__.py'):
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text('', encoding='utf-8')
    local = spec.local_index(tmp_path, None)
    files = {'a.ipynb': json.dumps({'cells': [{'cell_type': 'code', 'source': 'import top, single, package\nfrom missing'}]}).encode()}
    records, errors = spec.classify_notebooks(files, ['a.ipynb'], local, spec.local_index(tmp_path, None, packages=False))
    assert records[0]['class'] == 'GREEN'
    assert errors and 'a.ipynb' in errors[0]
    naive = spec.local_index(tmp_path, None, packages=False)
    assert {'top', 'single', '__init__'} <= naive
    assert 'package' not in naive and 'package' in local


def test_readings_and_raw_lines():
    def nb(source, cell='code'):
        return json.dumps({'cells': [{'cell_type': cell, 'source': source}]}, indent=1).encode()
    files = {'a': nb(['    import torch\n']), 'b': nb(['import os, torch\n']),
             'c': nb(['import torch\n'], 'markdown'), 'd': nb('    import torch\n'),
             'e': nb(['    import mystery\n'])}
    records, errors = spec.classify_notebooks(files, list(files), set(), set())
    assert not errors
    assert [(r['class'], r['published_class']) for r in records] == [('RED', 'GREEN'), ('RED', 'GREEN'), ('GREEN', 'RED'), ('RED', 'GREEN'), ('UNKNOWN', 'GREEN')]
    assert records[-1]['unknown_modules'] == ['mystery']
    raw = nb(['import alpha\n', '    import beta\n', 'import gamma, delta\n'])
    assert spec.published_modules(raw) == {'alpha', 'gamma'}


def test_published_reading_names_its_own_unknowns():
    """The historical '40 UNKNOWN named' must be recoverable from the output:
    a notebook whose two readings disagree names each reading's unknowns."""
    def nb(source):
        return json.dumps({'cells': [{'cell_type': 'code', 'source': source}]}, indent=1).encode()
    # unindented `import histmod` is seen by BOTH readings (indent=1 puts each source
    # line on its own JSON line, so the raw-line scan sees it); indented `import deepmod`
    # only by the documented rule. Neither is stdlib / local / listed.
    files = {'a': nb(['import histmod\n', '    import deepmod\n'])}
    records, errors = spec.classify_notebooks(files, ['a'], set(), set())
    assert not errors
    r = records[0]
    assert r['class'] == 'UNKNOWN' and r['published_class'] == 'UNKNOWN'
    assert r['unknown_modules'] == ['deepmod', 'histmod']
    assert r['published_unknown_modules'] == ['histmod']


def test_truncated_import_list_is_reported_not_green():
    """A truncated import list must not silently classify GREEN: the whole statement
    is validated, not just the matched prefix."""
    def nb(source):
        return json.dumps({'cells': [{'cell_type': 'code', 'source': source}]}).encode()
    # empty list
    records, errors = spec.classify_notebooks({'a': nb(['import ,\n'])}, ['a'], set(), set())
    assert records[0]['class'] == 'GREEN' and errors and 'unparseable import list' in errors[0]
    # quoted path after the prefix (Solidity-style), captured prefix would class GREEN
    records, errors = spec.classify_notebooks({'b': nb(['import os, "x"\n'])}, ['b'], set(), set())
    assert records[0]['class'] == 'GREEN' and errors and 'truncated import list' in errors[0]
    # non-breaking space truncates the list without a diagnostic unless validated
    records, errors = spec.classify_notebooks({'c': nb(['import os,  torch\n'])}, ['c'], set(), set())
    assert errors and 'truncated import list' in errors[0]
    # a well-formed single import yields no error
    records, errors = spec.classify_notebooks({'d': nb(['import os\n'])}, ['d'], set(), set())
    assert not errors and records[0]['class'] == 'GREEN'
    # an alias and a trailing comment are well-formed
    records, errors = spec.classify_notebooks({'e': nb(['import numpy as np\n', 'import os  # stdlib\n'])}, ['e'], set(), set())
    assert not errors and records[0]['class'] == 'YELLOW'


def test_cli_exits_one_on_truncated_list(tmp_path, capsys):
    """The command surfaces the truncated list as exit code 1, not a clean GREEN."""
    notebook = {'metadata': {'kernelspec': {'language': 'python'}},
                'cells': [{'cell_type': 'code', 'source': ['import os, "x"\n']}]}
    (tmp_path / 'a.ipynb').write_text(json.dumps(notebook, indent=1), encoding='utf-8')
    (tmp_path / 'cs.ipynb').write_text(json.dumps({'metadata': {'kernelspec': {'language': 'C#'}}, 'cells': []}), encoding='utf-8')
    assert spec.main(['classify', '--repo', str(tmp_path), '--summary']) == 1
    out = json.loads(capsys.readouterr().out)
    assert any('truncated import list' in e for e in out['errors'])


def test_reference_control(tmp_path, monkeypatch, capsys):
    def git(*args):
        return subprocess.check_output(['git', '-C', str(tmp_path), *args]).decode().strip()
    git('init')
    git('config', 'user.email', 'test@example.invalid')
    git('config', 'user.name', 'Test')
    for name, lang in [('a', 'python'), ('b', 'C#')]:
        (tmp_path / (name + '.ipynb')).write_text(json.dumps({'metadata': {'kernelspec': {'language': lang}}, 'cells': []}), encoding='utf-8')
    git('add', '.')
    git('commit', '-m', 'fixture')
    sha = git('rev-parse', 'HEAD')
    monkeypatch.setattr(spec, 'CLASSIFY_REF', sha)
    expected = {'GREEN': 1, 'YELLOW': 0, 'RED': 0, 'UNKNOWN': 0}
    monkeypatch.setattr(spec, 'CLASSIFY_EXPECTED', expected)
    monkeypatch.setattr(spec, 'PUBLISHED_EXPECTED', expected)
    args = ['classify', '--repo', str(tmp_path), '--ref', sha, '--summary']
    assert spec.main(args) == 0
    check = json.loads(capsys.readouterr().out)['reference_check']
    assert check['documented_rule']['ok'] and check['published_reading']['ok']
    monkeypatch.setattr(spec, 'CLASSIFY_EXPECTED', {})
    assert spec.main(args) == 1
    capsys.readouterr()
    git('commit', '--allow-empty', '-m', 'next')
    assert spec.main(args[:-2] + ['HEAD', '--summary']) == 0
    assert 'skipped' in json.loads(capsys.readouterr().out)['reference_check']


def test_unread_import_line_fails_the_command(tmp_path, capsys):
    """A line that starts like an import and that the rule cannot read is a finding:
    the notebook is classed without it, the line is named, the exit code is 1."""
    solidity = 'import "@openzeppelin/contracts/Ownable.sol";\n'
    notebook = {'metadata': {'kernelspec': {'language': 'python'}},
                'cells': [{'cell_type': 'code', 'source': [solidity, 'import os\n']}]}
    (tmp_path / 'a.ipynb').write_text(json.dumps(notebook, indent=1), encoding='utf-8')
    # a sibling C# notebook puts a.ipynb in U2, the default universe of the command
    (tmp_path / 'cs.ipynb').write_text(json.dumps({'metadata': {'kernelspec': {'language': 'C#'}}, 'cells': []}), encoding='utf-8')
    # published_class has one meaning: no index is silently reused for it.
    with pytest.raises(TypeError):
        spec.classify_notebooks({'a.ipynb': b'{}'}, ['a.ipynb'], set())
    assert spec.main(['classify', '--repo', str(tmp_path), '--summary']) == 1
    out = json.loads(capsys.readouterr().out)
    assert out['counts'] == {'GREEN': 1, 'YELLOW': 0, 'RED': 0, 'UNKNOWN': 0}
    assert out['errors'] == ['a.ipynb: malformed import: import "@openzeppelin/contracts/Ownable.sol";']
    (tmp_path / 'a.ipynb').write_text(json.dumps({'metadata': {'kernelspec': {'language': 'python'}}, 'cells': [{'cell_type': 'code', 'source': 'import os'}]}), encoding='utf-8')
    assert spec.main(['classify', '--repo', str(tmp_path), '--summary']) == 0
    assert json.loads(capsys.readouterr().out)['errors'] == []
