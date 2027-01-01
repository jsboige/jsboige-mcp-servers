# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Authored for jsboige-mcp-servers #1927 on the harness base @
# 7a09e1caec22441d9402ab25a222206c8905bfe1; synthetic draft pins.
# Mutation recipes: mutation_nb_coder_spec_draft.py, next to this file, replays them.
# -----------------------------------------------------------------------------
import datetime
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path, PurePosixPath

import pytest
import nb_coder_spec as spec

ENTRY = {'title': 'Énergie — tâche', 'grain': 'g', 'parent': '1', 'source': 's/a-Python.ipynb',
         'target': 's/a-CSharp.ipynb', 'objet': 'Porter.', 'notes': [{'clause': 'no_twin'}],
         # CoursIA #34786: the fixture's `import z` / `import a` are declared helpers, not dependencies to qualify.
         'local_roots': ['a', 'z']}
NB = {'metadata': {'kernelspec': {'language': 'python'}}, 'cells': [{'cell_type': 'markdown', 'source': 'text'},
                {'cell_type': 'code', 'source': '  Énergie — tâche  \n'},
                {'cell_type': 'raw', 'source': 'text'},
                {'cell_type': 'code', 'source': '  x = a | b\nimport z\nimport a'},
                {'cell_type': 'code', 'source': 'print(`x`)'},
                {'cell_type': 'code', 'source': ''}]}

@pytest.fixture
def repo(tmp_path):
    if not shutil.which('git'):
        pytest.skip('git absent')
    root = tmp_path / 'repo'
    (root / 's').mkdir(parents=True)
    (root / ENTRY['source']).write_text(json.dumps(NB, ensure_ascii=False), encoding='utf-8')
    for name in ('Z-CSharp.ipynb', 'Other-CSharp.ipynb'):
        (root / 's' / name).write_text('{}', encoding='utf-8')
    registry = root / spec.REGISTRY / 's.yaml'
    registry.parent.mkdir(parents=True)
    registry.write_text('- csharp: other-CSharp.ipynb\n  python: other-Python.ipynb\n', encoding='utf-8')
    def git(*args, env=None, input=None):
        return subprocess.check_output(['git', '-C', str(root), *args], stderr=subprocess.PIPE, env=env,
                                       input=input).decode().strip()
    git('init', '-q'); git('add', '.')
    date = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=2)
    env = os.environ.copy(); env['GIT_COMMITTER_DATE'] = date.isoformat(); env['GIT_AUTHOR_DATE'] = date.isoformat()
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture', env=env)
    entry = tmp_path / 'entry.json'; entry.write_text(json.dumps(ENTRY, ensure_ascii=False), encoding='utf-8')
    return root, entry, git('rev-parse', 'HEAD'), date.strftime('%d/%m'), git


def call(repo, *extra):
    root, entry, _, _, _ = repo
    return spec.main(['draft', '--repo', str(root), '--entry', str(entry), *extra])


@pytest.mark.parametrize('bad', ['./s/a-Python.ipynb', 's//a-Python.ipynb', 's/./a-Python.ipynb', 's/../s/a-Python.ipynb', '/s/a-Python.ipynb', 's\\\\a-Python.ipynb', 's/a-Python.ipynb/', ':s/a-Python.ipynb', 's/a\x00.ipynb', 's/a\n.ipynb', 's/a.txt'])
def test_canonical_source(repo, capsys, tmp_path, bad):
    repo[1].write_text(json.dumps({**ENTRY, 'source': bad}), encoding='utf-8')
    out = tmp_path / 'out'
    assert call(repo, '--out', str(out)) == 1
    result = capsys.readouterr()
    assert 'canonical repository path' in result.err and not result.out and not out.exists()


def test_registry_alias(repo, capsys, tmp_path):
    commit_file(repo, spec.REGISTRY + 's.yaml', '- python: ./s/a-Python.ipynb\n')
    assert call(repo, '--out', str(tmp_path / 'out')) == 1
    assert 'registry fiche' in capsys.readouterr().err


def test_shape(repo, capsys):
    assert call(repo) == 0
    page = capsys.readouterr().out
    rows = [line for line in page.splitlines() if line.startswith('| ') and not line.startswith('| Index')]
    assert [r.split('|')[1].strip() for r in rows] == ['1', '3', '4', '5']
    assert '(6 cellules, 4 code)' in page and '| 5 | `` | calcul |' in page


def test_first_lines(repo, capsys):
    assert call(repo) == 0
    page = capsys.readouterr().out
    rows = [line for line in page.splitlines() if line.startswith('| ') and not line.startswith('| Index')]
    for row, cell in zip(rows, (c for c in NB['cells'] if c['cell_type'] == 'code')):
        span = row.split(' | ', 2)[1]
        decoded = span[3:-3] if span.startswith('`` ') else span[1:-1]
        decoded = decoded.replace('\\|', '|')
        expected = next((line.strip() for line in cell['source'].splitlines() if line.strip()), '')
        assert decoded == expected


def test_byte_identity(repo, capsys, monkeypatch):
    bs = spec.draft_composer()
    original = bs.GitTree.list_dir
    monkeypatch.setattr(spec, 'draft_composer', lambda: bs)
    monkeypatch.setattr(bs.GitTree, 'list_dir', lambda self, folder: list(reversed(original(self, folder))))
    assert call(repo) == 0
    first = capsys.readouterr().out.encode('utf-8')
    assert call(repo) == 0
    assert capsys.readouterr().out.encode('utf-8') == first
    root, entry, _, _, _ = repo
    run = subprocess.run([sys.executable, str(Path(spec.__file__)), 'draft', '--repo', str(root), '--entry', str(entry)], capture_output=True, check=True)
    assert run.stdout == first and b'\r' not in first and 'Énergie'.encode() in first
    text = first.decode('utf-8')
    assert text.index('Other-CSharp.ipynb') < text.index('Z-CSharp.ipynb')
    assert 'Dépendances mesurées : a, z' in text


def test_purity(repo, capsys):
    assert call(repo, '--ref', 'HEAD') == 0
    first = capsys.readouterr()
    assert call(repo, '--ref', repo[2]) == 0
    second = capsys.readouterr()
    assert first.out == second.out and first.err == second.err
    assert repo[3] in first.out and str(repo[0].parent) not in first.out + first.err
    assert datetime.datetime.now(datetime.timezone.utc).strftime('%d/%m') not in first.out + first.err


@pytest.mark.parametrize('bad,reason', [({k:v for k,v in ENTRY.items() if k != 'objet'}, 'objet'),
    ([], 'object'), ({k:v for k,v in ENTRY.items() if k != 'source'}, 'source'),
    ({**ENTRY, 'target': 's/Other-CSharp.ipynb'}, 'already on'),
    ({**ENTRY, 'notes': [{'clause':'unknown'}]}, 'unknown clause')])
def test_refusals(repo, capsys, tmp_path, bad, reason):
    repo[1].write_text(json.dumps(bad), encoding='utf-8')
    out = tmp_path / 'out'
    assert call(repo, '--out', str(out)) == 1
    captured = capsys.readouterr()
    assert reason in captured.err and not captured.out and not out.exists() and str(repo[0]) not in captured.err


def test_receipt_and_out(repo, capsys, tmp_path):
    assert call(repo) == 0
    result = capsys.readouterr(); page = result.out.encode('utf-8')
    blob = repo[4]('rev-parse', 'HEAD:' + ENTRY['source'])
    prefix = (f'draft ref={repo[2]} source_blob={blob} cells=6 code_cells=4 bytes={len(page)} '
              f'sha256={hashlib.sha256(page).hexdigest()}')
    assert result.err == prefix + ' out=-\n'
    out = tmp_path / 'out'
    assert call(repo, '--out', str(out)) == 0
    assert out.read_bytes() == page and capsys.readouterr().out == prefix + f' out={out}\n'
    assert str(out).encode() not in page
    # The receipt echoes --out AS TYPED: a raw spelling with `./` is not normalised, and the page still lands.
    # Built by concatenation: pathlib would drop the `./`.
    typed = (tmp_path / 'out').as_posix()[:-3] + './literal.md'
    assert '/./' in typed
    assert call(repo, '--out', typed) == 0
    result = capsys.readouterr()
    assert result.out.startswith(prefix.split(' out=')[0]) and result.out.endswith(f' out={typed}\n')
    assert (tmp_path / 'literal.md').read_bytes() == page


@pytest.mark.parametrize('newline', ['\r\n', '\r'])
def test_lf(repo, capsys, tmp_path, newline):
    repo[1].write_text(json.dumps({**ENTRY, 'objet': 'a' + newline + 'b'}), encoding='utf-8')
    assert call(repo) == 0
    result = capsys.readouterr(); page = result.out.encode('utf-8')
    assert b'\r' not in page and result.err.split('sha256=')[1].split()[0] == hashlib.sha256(page).hexdigest()
    out = tmp_path / 'page'
    assert call(repo, '--out', str(out)) == 0
    receipt = capsys.readouterr().out
    assert out.read_bytes() == page and receipt.split('sha256=')[1].split()[0] == hashlib.sha256(out.read_bytes()).hexdigest()


def test_draft_date(repo, capsys):
    repo[1].write_text(json.dumps({**ENTRY, 'date': '01/02'}), encoding='utf-8')
    assert call(repo) == 0
    assert '01/02' in capsys.readouterr().out
    repo[1].write_text(json.dumps({**ENTRY, 'notes': [{'clause': 'readme_defer', 'prs': [1], 'path': 'x'}]}), encoding='utf-8')
    assert call(repo) == 1 and 'date' in capsys.readouterr().err


@pytest.mark.parametrize('change,reason', [({'lang':'rust'}, 'lang'), ({'lang':[]}, 'lang'), ({'lang':1}, 'lang'),
    ({'notes':'x'}, 'notes'), ({'force_exo':[True]}, 'force_exo'), ({'force_pre':'x'}, 'force_pre'),
    ({'date':'8/12'}, 'date'), ({'date':'31/02'}, 'date'), ({'date':'13/45'}, 'date'), ({'date':'08-12'}, 'date'),
    ({'objet':'  '}, 'objet'), ({'title':''}, 'title'), ({'force_sovled':[]}, 'unknown key')])
def test_entry_shapes(repo, capsys, tmp_path, change, reason):
    repo[1].write_text(json.dumps({**ENTRY, **change}), encoding='utf-8')
    out = tmp_path / 'page'
    assert call(repo, '--out', str(out)) == 1
    captured = capsys.readouterr()
    assert reason in captured.err and not captured.out and not out.exists() and str(repo[0]) not in captured.err


def commit_file(repo, path, text):
    file = repo[0] / path
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(text, encoding='utf-8')
    repo[4]('add', '.')
    repo[4]('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'change')


@pytest.mark.parametrize('kind,reason', [('csharp','not a Python'), ('missing','not a Python'),
    ('sibling','sibling name'), ('registry','registry fiche'), ('invalid','not notebook JSON'),
    ('no_cells','cell objects'), ('bad_cells','cell objects'), ('cells_string','cell objects'),
    ('rust','Rust twin'), ('absent','is not on'), ('registry_no_source','registry fiche'),
    ('source_dir','is a directory'), ('source_symlink','is a symlink'), ('source_gitlink','is a submodule')])
def test_source_refusals(repo, capsys, tmp_path, kind, reason):
    if kind == 'csharp':
        commit_file(repo, ENTRY['source'], json.dumps({**NB, 'metadata': {'kernelspec': {'language': 'C#'}}}))
    elif kind == 'missing':
        commit_file(repo, ENTRY['source'], json.dumps({'cells': []}))
    elif kind == 'sibling':
        commit_file(repo, 's/a-CSharp.ipynb', '{}')
        repo[1].write_text(json.dumps({**ENTRY, 'target': 's/different-CSharp.ipynb'}), encoding='utf-8')
    elif kind == 'registry':
        commit_file(repo, spec.REGISTRY + 's.yaml', '- python: s/a-Python.ipynb\n')
    elif kind == 'registry_no_source':
        # the fiche names the source and the source itself is gone from the ref: the registry leg
        # refuses before anything reads the source (a door that read first would say "is not on")
        commit_file(repo, spec.REGISTRY + 's.yaml', '- python: s/a-Python.ipynb\n')
        repo[4]('rm', '-q', ENTRY['source'])
        repo[4]('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'remove source')
    elif kind == 'invalid':
        commit_file(repo, ENTRY['source'], '{')
    elif kind == 'rust':
        commit_file(repo, 's/a-Rust.ipynb', '{}')
    elif kind == 'absent':
        repo[1].write_text(json.dumps({**ENTRY, 'source': 's/absent.ipynb'}), encoding='utf-8')
    elif kind.startswith('source_'):
        # the name of the source is taken by something that is not a file
        repo[4]('rm', '-q', ENTRY['source'])
        if kind == 'source_dir':
            commit_file(repo, ENTRY['source'] + '/marker', 'x')
        else:
            commit_index_entry(repo, '120000' if kind == 'source_symlink' else '160000', ENTRY['source'], text='{}',
                               oid=repo[2] if kind == 'source_gitlink' else None)
    elif kind == 'cells_string':
        commit_file(repo, ENTRY['source'], json.dumps({'metadata': NB['metadata'], 'cells':'bad'}))
    else:
        commit_file(repo, ENTRY['source'], json.dumps({'metadata': NB['metadata'], **({'cells':[1]} if kind == 'bad_cells' else {})}))
    out = tmp_path / 'page'
    assert call(repo, '--out', str(out)) == 1
    result = capsys.readouterr()
    assert reason in result.err and not result.out and not out.exists() and str(repo[0]) not in result.err


def test_out_write_failure(repo, capsys, tmp_path):
    """An unwritable --out is a named input refusal: exit 1, the typed path once, nothing on stdout, no leftover."""
    out = tmp_path / 'missing' / 'page'
    assert call(repo, '--out', str(out)) == 1
    result = capsys.readouterr()
    assert result.err.startswith(f'draft: --out {out}: ') and result.err.endswith('\n') and not result.out
    assert not out.exists()
    if (tmp_path / 'missing').is_dir():
        assert list((tmp_path / 'missing').glob('*')) == []


@pytest.mark.parametrize('already', [False, True])
def test_out_atomic(repo, capsys, tmp_path, already):
    """A successful --out writes the page beside its target and leaves nothing but the target behind."""
    out = tmp_path / 'page'
    if already:
        out.write_bytes(b'old content')
    assert call(repo, '--out', str(out)) == 0
    leftovers = [p.name for p in out.parent.iterdir() if p.name != out.name and p.suffix == '.tmp']
    assert leftovers == [] and out.read_bytes().startswith('Énergie'.encode('utf-8'))


def test_out_target_is_directory(repo, capsys, tmp_path):
    out = tmp_path / 'page'
    out.mkdir()
    (out / 'marker').write_text('keep', encoding='utf-8')
    assert call(repo, '--out', str(out)) == 1
    result = capsys.readouterr()
    assert result.err.startswith(f'draft: --out {out}: ') and not result.out
    assert (out / 'marker').read_text(encoding='utf-8') == 'keep'
    assert [p.name for p in out.iterdir()] == ['marker']
    assert [p.name for p in out.parent.iterdir() if p.suffix == '.tmp'] == []


def test_out_failure_keeps_existing(repo, capsys, tmp_path, monkeypatch):
    out = tmp_path / 'page'
    out.write_bytes(b'old content')
    import os as real_os
    def fail(src, dst):
        raise OSError(28, 'No space left on device')
    monkeypatch.setattr(real_os, 'replace', fail)
    assert call(repo, '--out', str(out)) == 1
    result = capsys.readouterr()
    assert result.err.startswith(f'draft: --out {out}: ') and not result.out
    assert out.read_bytes() == b'old content'
    assert [p.name for p in out.parent.iterdir() if p.suffix == '.tmp'] == []


def host_spellings(path):
    """Every spelling of a checkout path that a diagnostic could leak."""
    text = str(path)
    variants = {text, path.as_posix(), text.replace('\\', '/'), text.replace('/', '\\'),
                text.lower(), path.as_posix().lower(), text.replace('\\', '/').lower(), text.replace('/', '\\').lower()}
    return [v for v in variants if v]


@pytest.mark.parametrize('spelling_index', [0, 1])
def test_no_host_path_in_diagnostics(repo, capsys, tmp_path, spelling_index):
    """Neither a refusal, a git failure nor a page carries the checkout path, in any spelling.

    `spelling_index` selects the raw spelling of --repo that is PASSED: index 0 the native one
    (backslashes), index 1 a non-canonical one (`./` and forward slashes). Both must give the same
    relative-only diagnostic, so a leak of the argument as typed is caught too.
    """
    native = str(repo[0])
    # Built by concatenation: pathlib would drop the `./`.
    passed = [native, (tmp_path / 'x').as_posix()[:-1] + '/./repo']
    assert '/./' in passed[1] and passed[1] != native and Path(passed[1]).samefile(repo[0])
    out = tmp_path / 'page'
    repo[1].write_text(json.dumps({**ENTRY, 'source': 's/absent.ipynb'}), encoding='utf-8')
    assert spec.main(['draft', '--repo', passed[spelling_index], '--entry', str(repo[1]), '--out', str(out)]) == 1
    first = capsys.readouterr()
    for spelling in host_spellings(repo[0]) + [passed[spelling_index]]:
        assert spelling not in first.err and spelling not in first.out, f'leaked {spelling!r} in refusal'
    assert 'Traceback' not in first.err
    assert first.err == f'draft: source s/absent.ipynb is not on {repo[2]}\n'
    bs = spec.draft_composer()
    import subprocess as sp
    orig = bs.GitTree._git
    bs.GitTree._git = lambda self, *args: sp.CompletedProcess(args, 9)
    try:
        assert spec.main(['draft', '--repo', passed[spelling_index], '--entry', str(repo[1]), '--out', str(out)]) == 2
        second = capsys.readouterr()
        for spelling in host_spellings(repo[0]) + [passed[spelling_index]]:
            assert spelling not in second.err and spelling not in second.out, f'leaked {spelling!r} in git failure'
        assert 'Traceback' not in second.err and '-C' not in second.err and "'git'" not in second.err
        assert second.err == f'draft: git read failed at {repo[2]} (ls-tree, git exit 9)\n'
    finally:
        bs.GitTree._git = orig


def test_bad_ref(repo, capsys, tmp_path):
    out = tmp_path / 'page'
    assert call(repo, '--ref', 'no-such-ref', '--out', str(out)) == 1
    result = capsys.readouterr()
    assert 'cannot resolve ref' in result.err and not result.out and str(repo[0]) not in result.err and not out.exists()


@pytest.mark.parametrize('bad,field', [({'outputs':[1]}, 'outputs'), ({'outputs':{'a':1}}, 'outputs'), ({'source':[1]}, 'source')])
def test_malformed_cell(repo, capsys, tmp_path, bad, field):
    nb = {'metadata': NB['metadata'], 'cells': [{'cell_type':'code', 'source':'x', **bad}]}
    commit_file(repo, ENTRY['source'], json.dumps(nb))
    assert call(repo, '--out', str(tmp_path / 'out')) == 1
    result = capsys.readouterr()
    assert f'malformed cell 0 ({field}' in result.err and 'Traceback' not in result.err and not result.out


def test_composer_shape_fallback(repo, capsys, tmp_path, monkeypatch):
    bs = spec.draft_composer()
    def fail(*args):
        raise TypeError('bad')
    monkeypatch.setattr(bs, 'render_body', fail)
    assert call(repo, '--out', str(tmp_path / 'out')) == 1
    result = capsys.readouterr()
    assert 'composer cannot read (TypeError in fail)' in result.err and 'Traceback' not in result.err


def test_git_failure_filtered(repo, capsys, tmp_path, monkeypatch):
    bs = spec.draft_composer()
    monkeypatch.setattr(bs.GitTree, '_git', lambda self, *args: subprocess.CompletedProcess(args, 7))
    assert call(repo, '--out', str(tmp_path / 'out')) == 2
    result = capsys.readouterr()
    assert result.err == f'draft: git read failed at {repo[2]} (ls-tree, git exit 7)\n'
    assert not result.out and str(repo[0]) not in result.err and 'Traceback' not in result.err


def test_registry_read_failure(repo, capsys, tmp_path, monkeypatch):
    bs = spec.draft_composer()
    # CheckedGitTree overrides iter_blobs; patch at the subprocess level so the registry batch fails.
    monkeypatch.setattr(bs.GitTree, '_git', lambda self, *args: subprocess.CompletedProcess(args, 7))
    out = tmp_path / 'out'
    assert call(repo, '--out', str(out)) == 2
    result = capsys.readouterr()
    assert 'git read failed' in result.err and not result.out and not out.exists()


def registry_blob_oid(repo):
    """The object id of the committed registry fiche, to break exactly that object."""
    return repo[4]('rev-parse', f'{repo[2]}:{spec.REGISTRY}s.yaml')


def test_registry_batch_failure_after_listing(repo, capsys, tmp_path):
    """The listing succeeds and the batch itself fails: exit 2, the filtered diagnostic alone on stderr.

    The fiche's blob is removed from the object store after a successful commit, so `ls-tree` (which
    reads the tree) still answers and `cat-file --batch` alone fails. A patched `_git` cannot reach
    this branch: it stops at the listing.
    """
    objects = repo[0] / '.git' / 'objects'
    oid = registry_blob_oid(repo)
    candidate = objects / oid[:2] / oid[2:]
    if not candidate.exists():
        pytest.skip('fixture blob is not a loose object')
    # Git writes its objects read-only; the fiche is broken inside the test's own throwaway repository only.
    candidate.chmod(0o644)
    candidate.unlink()
    out = tmp_path / 'out'
    assert call(repo, '--out', str(out)) == 2
    result = capsys.readouterr()
    assert result.err == f'draft: git read failed at {repo[2]} (registry fiche batch, git exit 1)\n'
    assert not result.out and not out.exists() and 'Traceback' not in result.err
    assert 'error:' not in result.err and 'fatal:' not in result.err     # no raw Git line is relayed


def commit_bytes(repo, path, data):
    """Commit raw bytes (a notebook JSON carrying escaped surrogates, which write_text cannot round-trip)."""
    file = repo[0] / path
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_bytes(data)
    repo[4]('add', '.')
    repo[4]('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'change')


def commit_index_entry(repo, mode, path, text=None, oid=None, allow_unwritable=False):
    """Commit an entry built from the index (a symlink or a gitlink): no working-tree counterpart is needed,
    Git being the only reader of the fixture. `text` is written as a blob; `oid` is used as it is."""
    if oid is None:
        oid = subprocess.check_output(['git', '-C', str(repo[0]), 'hash-object', '-w', '--stdin'],
                                      input=text.encode('utf-8')).decode('ascii').strip()
    if '\n' in path:
        # -z --index-info keeps a legal LF in a Git path out of both argv and an LF-delimited format.
        info = f'{mode} {oid}\t{path}\0'.encode('utf-8')
        repo[4]('update-index', '--add', '-z', '--index-info', input=info)
    else:
        repo[4]('update-index', '--add', '--cacheinfo', f'{mode},{oid},{path}')
    if allow_unwritable:
        # A filename Windows cannot create: rebuild every tree from the registry leaf to the root.
        parts = PurePosixPath(path).parts
        leaf = subprocess.check_output(['git', '-C', str(repo[0]), 'ls-tree', '-z',
                                        'HEAD:' + '/'.join(parts[:-1])])
        leaf += f'100644 blob {oid}\t{parts[-1]}\0'.encode('utf-8')
        tree = repo[4]('mktree', '-z', input=leaf)
        for depth in range(len(parts) - 2, -1, -1):
            folder = '/'.join(parts[:depth])
            ref = 'HEAD' + (':' + folder if folder else '')
            raw = subprocess.check_output(['git', '-C', str(repo[0]), 'ls-tree', '-z', ref])
            child = parts[depth].encode('utf-8')
            records = [item for item in raw.split(b'\0') if item and not item.endswith(b'\t' + child)]
            records.append(f'040000 tree {tree}\t'.encode('ascii') + child)
            tree = repo[4]('mktree', '-z', input=b'\0'.join(records) + b'\0')
        parent = repo[4]('rev-parse', 'HEAD')
        commit = repo[4]('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
                         'commit-tree', tree, '-p', parent, '-m', 'index entry')
        repo[4]('symbolic-ref', 'HEAD', 'refs/heads/master')
        repo[4]('update-ref', 'refs/heads/master', commit)
    else:
        repo[4]('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'index entry')


@pytest.mark.parametrize('kind', ['directory', 'symlink', 'gitlink', 'binary'])
def test_registry_non_fiche_entry_is_ignored(repo, capsys, tmp_path, kind):
    """Only a non-symlink blob named *.yaml/*.yml directly in the registry directory is a fiche, as in enumerate.

    The entries named like a fiche would name the source if they were fiches. A directory would fail the
    batch (a `tree` frame) and block a valid grain; a symlink would be read as a fiche although no door treats
    a link as a registry entry; a gitlink (a submodule named like a fiche) is listed by the recursive listing
    as a `commit`, never as a blob (ms#2132, recipe M25: the `blob` test was not told apart before this case).
    The file that is not YAML at all is not UTF-8: read as a fiche, it would be an unreadable fiche.
    """
    text = '- python: ' + ENTRY['source'] + '\n'
    if kind == 'directory':
        commit_file(repo, spec.REGISTRY + 'folder.yaml/marker', text)
    elif kind == 'symlink':
        commit_index_entry(repo, '120000', spec.REGISTRY + 'link.yaml', text)
    elif kind == 'gitlink':
        commit_index_entry(repo, '160000', spec.REGISTRY + 'sub.yaml', oid=repo[4]('rev-parse', 'HEAD'))
    else:
        commit_bytes(repo, spec.REGISTRY + 'logo.png', b'\xff\xfe\x00')
    out = tmp_path / 'out'
    assert call(repo, '--out', str(out)) == 0
    result = capsys.readouterr()
    assert 'draft ref=' in result.out and out.exists() and not result.err


def test_registry_absent_directory(repo, capsys, tmp_path):
    """No registry directory at the commit is an empty registry, never a failed listing."""
    repo[4]('rm', '-q', spec.REGISTRY + 's.yaml')
    repo[4]('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'remove registry')
    out = tmp_path / 'out'
    assert call(repo, '--out', str(out)) == 0
    result = capsys.readouterr()
    assert 'draft ref=' in result.out and out.exists() and not result.err


@pytest.mark.parametrize('kind,reason', [('file', 'file'), ('directory', 'directory'), ('symlink', 'symlink'),
    ('gitlink', 'submodule')])
def test_occupied_target_of_any_type(repo, capsys, tmp_path, kind, reason):
    """An occupied target is refused whatever its Git type, and the type is named (exit 1, no page)."""
    path = ENTRY['target']
    if kind == 'file':
        commit_file(repo, path, '{}')
    elif kind == 'directory':
        commit_file(repo, path + '/marker', 'x')
    else:
        commit_index_entry(repo, '120000' if kind == 'symlink' else '160000', path, text='x',
                           oid=repo[2] if kind == 'gitlink' else None)
    out = tmp_path / 'out'
    assert call(repo, '--out', str(out)) == 1
    result = capsys.readouterr()
    assert result.err == f"draft: target {path} is already on {repo[4]('rev-parse', 'HEAD')} ({reason}) -- not a grain\n"
    assert not result.out and not out.exists()


@pytest.mark.parametrize('kind,reason', [('file', 'file'), ('symlink', 'symlink'), ('gitlink', 'submodule')])
def test_target_under_a_non_directory_is_a_named_refusal(repo, capsys, tmp_path, kind, reason):
    """An unoccupied target whose ancestor is not a directory cannot be created: name the ancestor (exit 1)."""
    ancestor = 's/blocker'
    if kind == 'file':
        commit_file(repo, ancestor, '{}')
    else:
        commit_index_entry(repo, '120000' if kind == 'symlink' else '160000', ancestor, text='x',
                           oid=repo[2] if kind == 'gitlink' else None)
    target = ancestor + '/a-CSharp.ipynb'
    repo[1].write_text(json.dumps({**ENTRY, 'target': target}), encoding='utf-8')
    out = tmp_path / 'out'
    assert call(repo, '--out', str(out)) == 1
    result = capsys.readouterr()
    assert result.err == (f"draft: target {target} is under {ancestor}, a {reason} on "
                          f"{repo[4]('rev-parse', 'HEAD')} -- not a grain\n")
    assert not result.out and not out.exists()


def test_target_under_the_source_file_is_a_named_refusal(repo, capsys, tmp_path):
    """The source notebook is a file: no target can live below it, whatever the source reads."""
    target = ENTRY['source'] + '/child-CSharp.ipynb'
    repo[1].write_text(json.dumps({**ENTRY, 'target': target}), encoding='utf-8')
    out = tmp_path / 'out'
    assert call(repo, '--out', str(out)) == 1
    result = capsys.readouterr()
    assert result.err == (f"draft: target {target} is under {ENTRY['source']}, a file on "
                          f"{repo[4]('rev-parse', 'HEAD')} -- not a grain\n")
    assert not result.out and not out.exists()


def test_target_under_a_directory_is_accepted(repo, capsys, tmp_path):
    """The ancestor walk stops at the first absent prefix: an existing directory is not a refusal."""
    target = 's/sub/a-CSharp.ipynb'
    commit_file(repo, 's/sub/keep.txt', 'x')
    repo[1].write_text(json.dumps({**ENTRY, 'target': target}), encoding='utf-8')
    out = tmp_path / 'out'
    assert call(repo, '--out', str(out)) == 0
    result = capsys.readouterr()
    assert 'draft ref=' in result.out and out.exists() and not result.err


@pytest.mark.parametrize('kind', ['directory', 'symlink', 'gitlink'])
def test_twin_sibling_of_another_type_is_not_a_twin(repo, capsys, tmp_path, kind):
    """The C# sibling is a twin when it is a non-symlink FILE, as in enumerate: anything else at that name is not."""
    twin = spec.draft_composer().twin_of(ENTRY['source'], 'csharp')
    assert twin == ENTRY['target'] and twin != 's/other-CSharp.ipynb'
    if kind == 'directory':
        commit_file(repo, twin + '/marker', 'x')
    else:
        commit_index_entry(repo, '120000' if kind == 'symlink' else '160000', twin, text='{}',
                           oid=repo[2] if kind == 'gitlink' else None)
    repo[1].write_text(json.dumps({**ENTRY, 'target': 's/other-CSharp.ipynb'}), encoding='utf-8')
    out = tmp_path / 'out'
    assert call(repo, '--out', str(out)) == 0
    result = capsys.readouterr()
    assert 'draft ref=' in result.out and out.exists() and not result.err


@pytest.mark.parametrize('field,value', [('lang', 'r' * 60), ('source', './' + 'a' * 100 + '.ipynb')])
def test_long_value_is_abbreviated(repo, capsys, tmp_path, field, value):
    """A refused long value is shown abbreviated, with the ellipsis that says so."""
    repo[1].write_text(json.dumps({**ENTRY, field: value}), encoding='utf-8')
    assert call(repo, '--out', str(tmp_path / 'out')) == 1
    result = capsys.readouterr()
    assert value not in result.err and '...' in result.err and len(result.err) < 200 and not result.out


def test_registry_newline_filename_uses_oid(repo, capsys, tmp_path):
    """A legal LF in a registry filename never enters the LF-delimited cat-file request."""
    name = spec.REGISTRY + 'a\nb.yaml'
    commit_index_entry(repo, '100644', name, text='- python: ' + ENTRY['source'] + '\n', allow_unwritable=True)
    listing = repo[4]('ls-tree', '-r', '-z', 'HEAD')
    assert name in listing
    assert call(repo, '--out', str(tmp_path / 'out')) == 1
    result = capsys.readouterr()
    assert 'registry fiche' in result.err and ascii(name) in result.err
    assert 'git read failed' not in result.err and 'Traceback' not in result.err and not result.out


def test_deep_entry_is_a_named_refusal(repo, capsys, tmp_path):
    deep = tmp_path / 'deep.json'
    raw = json.dumps({**ENTRY, 'notes': []})
    marker = '"notes": []'
    assert raw.count(marker) == 1
    deep.write_text(raw.replace(marker, '"notes": ' + '[' * 5000 + '0' + ']' * 5000), encoding='ascii')
    out = tmp_path / 'out'
    run = run_cli(repo, '--entry', str(deep), '--out', str(out))
    assert run.returncode == 1
    result = run.stderr.decode('utf-8')
    # json.loads itself raises RecursionError here: the branch must refuse, never fall through unbound.
    # splitlines() keeps the assertion exact while tolerating the CRLF a Windows pipe adds.
    assert result.splitlines() == [f'draft: entry {deep}: JSON is nested too deeply']
    assert len(result) < 3000 and not run.stdout and not out.exists() and 'Traceback' not in result


def test_deep_cell_is_a_named_refusal(repo, capsys, tmp_path, monkeypatch):
    def deep(_value):
        raise RecursionError()
    monkeypatch.setattr(spec, '_has_surrogate', deep)
    out = tmp_path / 'out'
    assert call(repo, '--out', str(out)) == 1
    result = capsys.readouterr()
    assert 'nested too deeply for draft' in result.err
    assert not result.out and not out.exists() and 'Traceback' not in result.err and str(repo[0]) not in result.err


def test_entry_surrogate(repo, capsys, tmp_path):
    """A surrogate code point in the entry is refused by key: uncaught, it fails only when a diagnostic is written."""
    repo[1].write_bytes(json.dumps({**ENTRY, 'objet': 'a\ud800b'}).encode('ascii'))
    out = tmp_path / 'out'
    assert call(repo, '--out', str(out)) == 1
    result = capsys.readouterr()
    assert result.err == "draft: entry has a string with a surrogate code point (key 'objet')\n"
    assert not result.out and not out.exists()


def run_cli(repo, *extra):
    """Run the door as a real process, from the module as imported (a mutation replay runs its mutated copy)."""
    root, entry, _, _, _ = repo
    command = [sys.executable, '-X', 'utf8', '-B', str(Path(spec.__file__)), 'draft',
               '--repo', str(root), '--entry', str(entry), *extra]
    return subprocess.run(command, capture_output=True, timeout=90)


def test_registry_batch_terminates(repo, tmp_path):
    """The door returns: the registry batch is never left waiting on a request stream nobody closed.

    `git cat-file --batch` answers end of file only at the end of its requests, so a reader that waits for
    that end before closing stdin never returns. The bound turns that hang into a failure.
    """
    out = tmp_path / 'out'
    try:
        run = run_cli(repo, '--out', str(out))
    except subprocess.TimeoutExpired:
        pytest.fail('draft did not return within the bound: the registry batch was left open')
    assert run.returncode == 0 and out.exists(), run.stderr.decode('utf-8', 'replace')


def test_registry_corrupt_object_leaks_no_git_line(repo, tmp_path):
    """A corrupt fiche object: the real process writes the filtered diagnostic alone on stderr.

    Git's own `error:`/`fatal:` lines go to its stderr: a door that inherits that stream would relay them
    around its exit-2 diagnostic. Only a real process shows this, an in-process capture never sees the
    inherited handle of a child.
    """
    oid = registry_blob_oid(repo)
    candidate = repo[0] / '.git' / 'objects' / oid[:2] / oid[2:]
    if not candidate.exists():
        pytest.skip('fixture blob is not a loose object')
    # Git writes its objects read-only; the object is broken inside the test's own throwaway repository only.
    candidate.chmod(0o644)
    candidate.write_bytes(b'not a zlib stream')
    out = tmp_path / 'out'
    run = run_cli(repo, '--out', str(out))
    assert run.returncode == 2
    assert run.stderr.decode('utf-8', 'replace').splitlines() == [
        f'draft: git read failed at {repo[2]} (registry fiche batch, git exit 1)']
    assert not run.stdout and not out.exists()


class _Answers(io.BytesIO):
    """The answers of a fake batch.

    Reading past them while the request stream is still open would block with the real Git (it answers end of
    file only at the end of its requests): that read fails here instead, at once.
    """
    def __init__(self, payload, requests):
        super().__init__(payload)
        self.requests = requests

    def _past_end(self, result, asked):
        if asked and not result and not self.requests.closed:
            raise AssertionError('read past the last answer while the request stream is still open')
        return result

    def read(self, size=-1):
        return self._past_end(super().read(size), size != 0)

    def readline(self, size=-1):
        return self._past_end(super().readline(size), True)


class _FakeBatch:
    """A stand-in for the `git cat-file --batch` process, whose frames are the object under test."""
    def __init__(self, payload, returncode=0):
        self.stdin = io.BytesIO()
        self.stdout = _Answers(payload, self.stdin)
        self.stderr = io.BytesIO(b'raw git line that must not be relayed')
        self.returncode = returncode

    def kill(self):
        pass

    def wait(self):
        return self.returncode


@pytest.mark.parametrize('case,code', [('ok', 1), ('truncated', 1), ('tree', 1), ('trailing', 1), ('exit', 128),
                                      ('no_separator', 1), ('wrong_separator', 1)])
def test_registry_batch_frame(repo, capsys, tmp_path, monkeypatch, case, code):
    """Every frame of the registry batch is checked: a bad one is a git read failure (exit 2), never a fiche.

    `ok` is the control. The fake answers a well-formed frame whose fiche names the source, and the door
    refuses the grain as it does with the real Git: everything after the frame is exercised.
    """
    body = ('- python: ' + ENTRY['source'] + '\n').encode('utf-8')
    frame = b'0123456789abcdef0123456789abcdef01234567 blob ' + str(len(body)).encode('ascii') + b'\n' + body + b'\n'
    payload = {'ok': frame,
               'truncated': b'0123456789abcdef0123456789abcdef01234567 blob ' + str(len(body) + 5).encode('ascii') + b'\n' + body,
               'tree': frame.replace(b' blob ', b' tree '),
               'trailing': frame + b'x',
               'exit': frame,
               'no_separator': frame[:-1] + b' ',
               'wrong_separator': frame[:-1] + b'X'}[case]
    real = subprocess.Popen

    def popen(args, *more, **kwargs):
        if list(args[:1]) == ['git'] and 'cat-file' in args and '--batch' in args:
            return _FakeBatch(payload, code if case == 'exit' else 0)
        return real(args, *more, **kwargs)
    monkeypatch.setattr(subprocess, 'Popen', popen)
    out = tmp_path / 'out'
    seen = call(repo, '--out', str(out))
    result = capsys.readouterr()
    if case == 'ok':
        assert seen == 1 and 'registry fiche' in result.err
    else:
        assert seen == 2
        assert result.err == f'draft: git read failed at {repo[2]} (registry fiche batch, git exit {code})\n'
    assert not result.out and not out.exists() and 'raw git line' not in result.err and 'Traceback' not in result.err


@pytest.mark.parametrize('field,bad', [('source', 'C:/a-Python.ipynb'), ('target', 'C:/a-CSharp.ipynb'),
    ('target', 's/a.ipynb:stream'), ('target', 's/a\x7f.ipynb'), ('source', 'c:a.ipynb'), ('target', '\\\\server\\share\\a.ipynb')])
def test_drive_and_colon_paths_are_refused(repo, capsys, tmp_path, field, bad):
    """A drive prefix or any colon leaves the repository: refused at the door (exit 1), never a git failure."""
    repo[1].write_text(json.dumps({**ENTRY, field: bad}), encoding='utf-8')
    out = tmp_path / 'out'
    assert call(repo, '--out', str(out)) == 1
    result = capsys.readouterr()
    assert f'{field} must be a canonical repository path' in result.err
    assert 'git read failed' not in result.err and 'Traceback' not in result.err and not result.out and not out.exists()


@pytest.mark.parametrize('where', ['source', 'outputs', 'metadata'])
def test_surrogate_in_cell(repo, capsys, tmp_path, where):
    """A surrogate code point survives json.loads and fails only at page encoding: a named refusal (exit 1)."""
    cell = {'cell_type': 'code', 'source': 'x', 'outputs': [], 'metadata': {}}
    cell[where] = {'source': 'a\ud800b', 'outputs': [{'text': ['\udfff']}], 'metadata': {'k': ['\ud800']}}[where]
    raw = json.dumps({'metadata': NB['metadata'], 'cells': [{'cell_type': 'code', 'source': 'ok'}, cell]}).encode('ascii')
    assert b'\\ud800' in raw or b'\\udfff' in raw          # the fixture really carries the escape
    commit_bytes(repo, ENTRY['source'], raw)
    out = tmp_path / 'out'
    assert call(repo, '--out', str(out)) == 1
    result = capsys.readouterr()
    assert 'malformed cell 1 (a string carries a surrogate code point)' in result.err
    assert 'Traceback' not in result.err and 'git read failed' not in result.err
    assert not result.out and not out.exists()


def test_invalid_repo(capsys, tmp_path):
    assert spec.main(['draft', '--repo', str(tmp_path / 'missing'), '--reference']) == 1
    result = capsys.readouterr()
    assert result.err == 'draft: --repo is not a directory\n' and not result.out


@pytest.mark.parametrize('kind', ['missing', 'directory', 'empty', 'invalid', 'utf8'])
def test_input_file_refusals(repo, capsys, tmp_path, kind):
    path = tmp_path / 'input'
    if kind == 'directory': path.mkdir()
    if kind == 'empty': path.write_bytes(b'')
    if kind == 'invalid': path.write_bytes(b'{')
    if kind == 'utf8': path.write_bytes(b'\xff')
    out = tmp_path / 'out'
    assert spec.main(['draft', '--repo', str(repo[0]), '--entry', str(path), '--out', str(out)]) == 1
    result = capsys.readouterr()
    assert result.err.count(str(path)) == 1 and not result.out and not out.exists()


def test_reference_invariants():
    import re
    ref = spec.DRAFT_REFERENCE
    assert ref['ref'] == spec.CLASSIFY_REF and re.fullmatch('[0-9a-f]{40}', ref['ref'])
    assert re.fullmatch('[0-9a-f]{64}', ref['page_sha256'])
    assert re.fullmatch('[0-9a-f]{64}', ref['composer_sha256'])
    assert spec.validate_draft(ref['entry'])['source'] == ref['entry']['source']


def test_reference_pin_names_the_sources_that_write_the_page():
    """#2506: the pin moves with the composer that writes the page. No CI job holds a CoursIA
    checkout, so this comparison is what sees the drift: a composer change would otherwise leave
    page_sha256 stale, and the control would go red on the next seat that runs it."""
    assert spec.composer_fingerprint() == spec.DRAFT_REFERENCE['composer_sha256'], (
        'the sources that write the page changed since DRAFT_REFERENCE was measured: re-measure '
        'it on a CoursIA checkout that holds the pinned commit and set page_sha256 and '
        'composer_sha256 together')


def test_composer_fingerprint_sees_a_changed_composer(tmp_path):
    """The detector must not be vacuous: a changed composer moves the fingerprint, a changed
    line ending does not (the same source, checked out on another platform)."""
    composer = Path(spec.__file__).resolve().parent / 'nb_coder_blank_spec.py'
    changed = tmp_path / 'nb_coder_blank_spec.py'
    changed.write_bytes(composer.read_bytes() + b'\n# drift\n')
    assert spec.composer_fingerprint(changed) != spec.composer_fingerprint()
    crlf = tmp_path / 'crlf.py'
    crlf.write_bytes(composer.read_bytes().replace(b'\r\n', b'\n').replace(b'\n', b'\r\n'))
    assert spec.composer_fingerprint(crlf) == spec.composer_fingerprint()


def test_reference_control_on_a_coursia_checkout(capsys):
    """The real control needs the pinned CoursIA commit: it runs where a checkout is present and
    is skipped elsewhere. The fingerprint comparison above is what CI can see."""
    repo = os.environ.get('COURSIA_REPO')
    if not repo:
        pytest.skip('no CoursIA checkout: set COURSIA_REPO to run the control')
    path = Path(repo)
    if not path.is_dir():
        pytest.skip(f'COURSIA_REPO is not a directory: {repo}')
    probe = subprocess.run(['git', '-C', str(path), 'cat-file', '-e', spec.CLASSIFY_REF + '^{commit}'],
                            capture_output=True)
    if probe.returncode:
        pytest.skip('the checkout does not hold the pinned commit')
    assert spec.main(['draft', '--repo', str(path), '--reference']) == 0
    assert '"status": "ok"' in capsys.readouterr().out


def test_reference_skip_does_not_load(repo, capsys):
    spec.draft_composer.cache_clear()
    sys.modules.pop('nb_coder_blank_spec', None)
    assert spec.main(['draft', '--repo', str(repo[0]), '--reference', '--ref', 'HEAD']) == 0
    assert 'skipped' in capsys.readouterr().out
    assert spec.draft_composer.cache_info().misses == 0 and 'nb_coder_blank_spec' not in sys.modules


def test_composer_identity():
    assert spec.draft_composer() is spec.draft_composer()


def test_reference_control(repo, capsys, monkeypatch):
    """Pins the mechanism; the real-clone run pins content independently."""
    page, _ = spec.render_draft(repo[0], repo[2], ENTRY)
    pin = {'ref': repo[2], 'entry': ENTRY, 'page_sha256': hashlib.sha256(page).hexdigest()}
    monkeypatch.setattr(spec, 'DRAFT_REFERENCE', pin)
    args = ['draft', '--repo', str(repo[0]), '--reference']
    assert spec.main(args) == 0 and 'ok' in capsys.readouterr().out
    pin['page_sha256'] = 'wrong'
    assert spec.main(args) == 1 and 'mismatch' in capsys.readouterr().out
    repo[4]('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'next')
    assert spec.main(args + ['--ref', 'HEAD']) == 0 and 'skipped' in capsys.readouterr().out


def test_registry_non_utf8_is_exit_2_with_named_message(repo, capsys):
    """Pins the reviewed behaviour: a registry fiche that is not UTF-8 is a registry-batch failure.
    The outer handler of main names the fiche by its relative path and returns 2, never a traceback."""
    path = spec.REGISTRY + 'invalid.yaml'
    (repo[0] / path).write_bytes(b'\xff')
    repo[4]('add', '.')
    repo[4]('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'invalid registry')
    assert call(repo) == 2
    result = capsys.readouterr()
    assert path in result.err and 'cannot read registry fiche' in result.err
    assert 'Traceback' not in result.err and str(repo[0]) not in result.err and not result.out


def test_target_may_differ_from_conventional_twin(repo, capsys, tmp_path):
    """The registry holds pairs whose C# notebook sits in another directory under another name
    (the Infer.NET twins of the PyMC notebooks): the door checks that the target is free and
    never compares its name to the source's."""
    source = 'Probas/DecPyMC/DecPyMC-01-Utility-Foundations.ipynb'
    target = 'Probas/DecInfer/DecInfer-01-Utility-Foundations.ipynb'
    assert spec.draft_composer().twin_of(source, 'csharp') != target
    commit_file(repo, source, json.dumps(NB))
    repo[1].write_text(json.dumps({**ENTRY, 'source': source, 'target': target}), encoding='utf-8')
    out = tmp_path / 'out'
    assert call(repo, '--out', str(out)) == 0
    result = capsys.readouterr()
    assert 'draft ref=' in result.out and out.exists() and not result.err


@pytest.mark.parametrize('option', ['--entry', '--out'])
def test_reference_rejects_ignored_options(repo, capsys, option):
    """--reference takes its entry from the pin and writes to stdout: an --entry or --out that would
    be silently ignored is a refusal, aligned on the refused combinations of merge_ready --pr."""
    assert spec.main(['draft', '--repo', str(repo[0]), '--reference', option, 'unused']) == 1
    result = capsys.readouterr()
    assert '--reference cannot be combined' in result.err and option in result.err and not result.out


def test_commit_date_read_failure_names_its_sub_command(repo, capsys, tmp_path, monkeypatch):
    """The commit date read is a plain subprocess call, so its argv reaches the exit-2 diagnostic as
    a list. The diagnostic names its sub-command by the rule CheckedGitTree._git applies to its own
    calls, never a generic 'read'."""
    real = subprocess.check_output

    def failing(cmd, *args, **kwargs):
        if cmd[:4] == ['git', '-C', str(repo[0]), 'show']:
            raise subprocess.CalledProcessError(7, cmd)
        return real(cmd, *args, **kwargs)

    monkeypatch.setattr(subprocess, 'check_output', failing)
    out = tmp_path / 'out'
    assert call(repo, '--out', str(out)) == 2
    result = capsys.readouterr()
    assert result.err == f'draft: git read failed at {repo[2]} (show, git exit 7)\n'
    assert not result.out and not out.exists()


@pytest.mark.parametrize('cmd,operation', [
    pytest.param(['git', '-C', 'r', 'show', '-s', '--format=%ct', 'abc'], 'show', id='timestamp'),
    pytest.param(['git', '-C', 'r', '--literal-pathspecs', 'ls-tree', '-z', 'abc', '--', 's/a-Python.ipynb'],
                 'ls-tree', id='leading-option'),
    pytest.param(['git', '-c', 'user.name=x', 'show', '-s'], 'show', id='config'),
    pytest.param('registry fiche batch', 'registry fiche batch', id='named'),
    pytest.param(['git'], 'git', id='no-argument'),
    pytest.param(['C:/Git/cmd/git.exe', '-C', 'r', 'show', '-s'], 'git', id='executable-by-path'),
    pytest.param(None, 'git', id='not-a-command'),
    pytest.param(7, 'git', id='not-a-sequence'),
])
def test_git_operation_is_a_sub_command_never_an_option_or_a_path(cmd, operation):
    assert spec.git_operation(cmd) == operation
