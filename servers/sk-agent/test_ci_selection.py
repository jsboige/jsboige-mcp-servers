"""The `test-sk-agent` selection of `.github/workflows/ci.yml` is an explicit list.
A module missing from it never runs, and a malformed line refuses the WHOLE step.

Founder cases, measured 30/11 (po-2028): two merge resolutions of that line
(ms#1992 `026c0f57b`, ms#1917 `9b514bff8`) kept main's whole selection and added
the branch's module -- plus a stray `-m` before `-v`. Actions refused the line
before a single test could run: "python -m pytest: error: argument -m: expected
one argument". Earlier, and the other way round (the comment in `test_config.py`
records it): a stale assert sat red, unseen, because its file was not in the list.

The rule is a function so that it is proved on malformed texts too: a guard that
only ever says OK proves nothing.
"""
import pathlib

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[2]
CI = ROOT / ".github" / "workflows" / "ci.yml"
SK = ROOT / "servers" / "sk-agent"
ALLOWED_FLAGS = ["-v"]


def selection_defects(ci_text: str, sk_dir: pathlib.Path = SK) -> list[str]:
    """What is wrong with the pytest selection a ci.yml text carries; [] when sound.

    - exactly one `python -m pytest` line;
    - the flags are exactly `-v` (any other one, or a value-less one, refuses the step);
    - every module named exists, and none is named twice;
    - every test module of the harness tree is in the selection (one that is not
      never runs)."""
    lines = [l.strip() for l in ci_text.splitlines() if l.strip().startswith("python -m pytest")]
    if len(lines) != 1:
        return [f"{len(lines)} pytest lines, exactly one expected"]
    args = lines[0].split()[3:]
    flags = [a for a in args if a.startswith("-")]
    modules = [a for a in args if not a.startswith("-")]
    defects = []
    if flags != ALLOWED_FLAGS:
        defects.append(f"flags {flags}, exactly {ALLOWED_FLAGS} expected")
    defects += [f"module named but absent: {m}" for m in modules if not (sk_dir / m).is_file()]
    defects += [f"module named twice: {m}"
                for m in sorted({m for m in modules if modules.count(m) > 1})]
    on_disk = sorted(p.relative_to(sk_dir).as_posix()
                     for p in (sk_dir / "harness").rglob("test_*.py"))
    defects += [f"a harness test that never runs -- it is not in the selection: {p}"
                for p in on_disk if p not in modules]
    return defects


def test_the_ci_selection_is_sound():
    assert selection_defects(CI.read_text(encoding="utf-8")) == []


def _tree(tmp_path):
    """a small sk-agent tree: one listed top-level module, one harness module"""
    (tmp_path / "harness").mkdir()
    (tmp_path / "test_a.py").write_text("def test_a():\n    pass\n", encoding="utf-8")
    (tmp_path / "harness" / "test_h.py").write_text("def test_h():\n    pass\n", encoding="utf-8")
    return tmp_path


@pytest.mark.parametrize("case, text, expected", [
    ("sound", "run: |\n  python -m pytest test_a.py harness/test_h.py -v\n", []),
    # the measured defect: a stray flag left by a merge resolution
    ("stray-flag", "run: |\n  python -m pytest test_a.py harness/test_h.py -m -v\n", "flags ['-m', '-v']"),
    ("extra-flag", "run: |\n  python -m pytest test_a.py harness/test_h.py -v -x\n", "flags ['-v', '-x']"),
    # the founder case of test_config.py: a harness test that is not in the list
    ("harness-test-unlisted", "run: |\n  python -m pytest test_a.py -v\n",
     "a harness test that never runs -- it is not in the selection: harness/test_h.py"),
    ("module-absent", "run: |\n  python -m pytest test_nope.py harness/test_h.py -v\n",
     "module named but absent: test_nope.py"),
    ("module-twice", "run: |\n  python -m pytest test_a.py test_a.py harness/test_h.py -v\n",
     "module named twice: test_a.py"),
    ("two-lines", "run: |\n  python -m pytest test_a.py -v\n  run: |\n  python -m pytest harness/test_h.py -v\n",
     "2 pytest lines"),
])
def test_the_same_rule_refuses_a_broken_selection(tmp_path, case, text, expected):
    defects = selection_defects(text, _tree(tmp_path))
    if isinstance(expected, list):
        assert defects == expected
    else:
        # `expected in defects` would test MEMBERSHIP, not the substring: the defect
        # message carries the rule that fired, so the check is a substring match.
        assert any(expected in d for d in defects), defects


def test_this_file_is_in_the_selection():
    """The guard is no exception to the rule it carries."""
    modules = [l.strip().split()[3:] for l in CI.read_text(encoding="utf-8").splitlines()
               if l.strip().startswith("python -m pytest")][0]
    assert "test_ci_selection.py" in modules
