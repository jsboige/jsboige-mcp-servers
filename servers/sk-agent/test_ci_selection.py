"""The `test-sk-agent` selection of `.github/workflows/ci.yml` is pytest's own
discovery: the workflow names no test file, and `servers/sk-agent/conftest.py`
names only what it excludes.

Founder cases, measured 30/11 (po-2028): two merge resolutions of that line
(ms#1992 `026c0f57b`, ms#1917 `9b514bff8`) kept main's whole selection and added
the branch's module -- plus a stray `-m` before `-v`. Actions refused the line
before a single test could run: "python -m pytest: error: argument -m: expected
one argument". Earlier, and the other way round (the comment in `test_config.py`
records it): a stale assert sat red, unseen, because its file was not in the list.

That list is gone (#5648).  It was 5 895 characters on ONE line: every PR that
added a test touched it, so two open PRs conflicted as soon as one of them was
merged.  It also had a hole -- 145 files named, 153 on disk, and four of the
eight missing files were unit test files (41 tests) the job never ran.

What this guard checks is therefore NOT what pytest collects -- that is pytest's
own business, and it detects a broken tree by itself (two modules sharing a base
name abort the collection: "import file mismatch", reproduced on pytest 9.0.3).
The guard checks the two things a discovery cannot check for us: that the
workflow still says what it must say, and that what is excluded from the
collection is excluded on purpose.

The rule below is a function so that it is proved on malformed texts too: a
guard that only ever says OK proves nothing.
"""
import importlib.util
import pathlib

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[2]
CI = ROOT / ".github" / "workflows" / "ci.yml"
SK = ROOT / "servers" / "sk-agent"
CONFTEST = SK / "conftest.py"
ALLOWED_FLAGS = ["-v"]

# The scripts that must never be collected: each one drives a real server or a
# real LLM endpoint.  This set is tiny and reviewed on purpose -- it is NOT the
# test list, which pytest discovers on its own.
LIVE_SCRIPTS = {
    "test_agent_simple.py",
    "test_call_agent.py",
    "test_sk_agent_functional.py",
    "test_skagent_mcp.py",
}

# Unit test files the hand-kept list had dropped (#5648): 41 tests that never
# ran.  They must be collected.
UNIT_FILES_THE_LIST_DROPPED = {
    "test_call_agent_timeout.py",
    "test_http_security.py",
    "test_mcp_overrides.py",
    "test_model_base_url_placeholder.py",
}


def _load_conftest(conftest_path: pathlib.Path = CONFTEST):
    """Execute conftest.py as a module to read what it excludes, and why."""
    spec = importlib.util.spec_from_file_location(
        "sk_agent_conftest_under_test", conftest_path
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def read_ignore_reasons(conftest_path: pathlib.Path = CONFTEST) -> dict:
    """The name -> reason mapping conftest.py carries for what it excludes."""
    return dict(_load_conftest(conftest_path).COLLECT_IGNORE_REASONS)


def selection_defects(
    ci_text: str,
    ignore_reasons: dict,
    sk_dir: pathlib.Path = SK,
) -> list[str]:
    """What is wrong with the way the CI selects the sk-agent tests; [] when sound.

    - exactly one `python -m pytest` line;
    - the flags are exactly `-v` (any other one, or a value-less one, refuses the step);
    - the line names NO test module: pytest discovers them, so a hand-kept list
      cannot rot -- and cannot put two open PRs in conflict;
    - the step runs from `servers/sk-agent`, so discovery covers the sk-agent
      tree and not the whole repository;
    - every excluded module exists on disk and carries a reason;
    - the excluded set is exactly the live scripts, and no unit test is caught
      in the net."""
    lines = [l.strip() for l in ci_text.splitlines() if l.strip().startswith("python -m pytest")]
    if len(lines) != 1:
        return [f"{len(lines)} pytest lines, exactly one expected"]
    args = lines[0].split()[3:]
    flags = [a for a in args if a.startswith("-")]
    modules = [a for a in args if not a.startswith("-")]
    defects = []
    if flags != ALLOWED_FLAGS:
        defects.append(f"flags {flags}, exactly {ALLOWED_FLAGS} expected")
    if modules:
        defects.append(f"the CI names test modules {modules}, pytest discovery is expected")
    raw = ci_text.splitlines()
    idx = next(i for i, l in enumerate(raw) if l.strip().startswith("python -m pytest"))
    window = "\n".join(raw[max(0, idx - 5):idx])
    if "cd servers/sk-agent" not in window:
        defects.append(
            "the pytest step does not cd servers/sk-agent -- discovery would "
            "cover the whole repository"
        )
    for name in sorted(ignore_reasons):
        if not (sk_dir / name).is_file():
            defects.append(f"excluded but absent: {name}")
        if not str(ignore_reasons[name]).strip():
            defects.append(f"excluded without a reason: {name}")
    for name in sorted(LIVE_SCRIPTS - set(ignore_reasons)):
        defects.append(f"live script not excluded -- it would run against a real server: {name}")
    for name in sorted(set(ignore_reasons) - LIVE_SCRIPTS):
        defects.append(f"excluded but not a known live script: {name}")
    for name in sorted(UNIT_FILES_THE_LIST_DROPPED & set(ignore_reasons)):
        defects.append(f"a unit test is excluded -- it would never run: {name}")
    return defects


def test_the_ci_selection_is_sound():
    assert selection_defects(CI.read_text(encoding="utf-8"), read_ignore_reasons()) == []


def test_collect_ignore_is_exactly_the_reasons():
    """What pytest ignores is what the reasons describe -- no more, no less."""
    module = _load_conftest()
    assert module.collect_ignore == list(module.COLLECT_IGNORE_REASONS)


def test_every_excluded_script_carries_its_reason():
    """A file excluded without a reason is a file nobody can review."""
    for name, reason in read_ignore_reasons().items():
        assert str(reason).strip(), f"{name} is excluded without a reason"


def test_this_file_is_not_excluded():
    """The guard is no exception to the rule it carries."""
    assert "test_ci_selection.py" not in read_ignore_reasons()


def _base_tree(tmp_path):
    """a small sk-agent tree: the live scripts, the dropped unit files, a module"""
    (tmp_path / "harness").mkdir()
    for name in sorted(LIVE_SCRIPTS) + sorted(UNIT_FILES_THE_LIST_DROPPED):
        (tmp_path / name).write_text("def test_a():\n    pass\n", encoding="utf-8")
    (tmp_path / "test_a.py").write_text("def test_a():\n    pass\n", encoding="utf-8")
    (tmp_path / "harness" / "test_h.py").write_text("def test_h():\n    pass\n", encoding="utf-8")
    return tmp_path


def _reasons(**overrides) -> dict:
    """the sound set of exclusions, with the given overrides applied"""
    reasons = {name: "live script: drives a real server" for name in LIVE_SCRIPTS}
    reasons.update(overrides)
    return reasons


def _without(name: str) -> dict:
    """the sound set of exclusions, minus one"""
    return {n: r for n, r in _reasons().items() if n != name}


@pytest.mark.parametrize("case, text, reasons, expected", [
    ("sound", "run: |\n  cd servers/sk-agent\n  python -m pytest -v\n",
     _reasons(), []),
    # the measured defect: a stray flag left by a merge resolution
    ("stray-flag", "run: |\n  cd servers/sk-agent\n  python -m pytest -m -v\n",
     _reasons(), "flags ['-m', '-v']"),
    ("extra-flag", "run: |\n  cd servers/sk-agent\n  python -m pytest -v -x\n",
     _reasons(), "flags ['-v', '-x']"),
    # the list is gone: naming a module again is the defect the issue closes
    ("names-a-module", "run: |\n  cd servers/sk-agent\n  python -m pytest test_a.py -v\n",
     _reasons(), "the CI names test modules"),
    ("two-lines", "run: |\n  python -m pytest -v\n  run: |\n  python -m pytest -v\n",
     _reasons(), "2 pytest lines"),
    ("wrong-directory", "run: |\n  cd servers\n  python -m pytest -v\n",
     _reasons(), "does not cd servers/sk-agent"),
    ("live-script-not-excluded", "run: |\n  cd servers/sk-agent\n  python -m pytest -v\n",
     _without("test_call_agent.py"), "live script not excluded"),
    ("not-a-live-script", "run: |\n  cd servers/sk-agent\n  python -m pytest -v\n",
     _reasons(**{"test_extra.py": "because"}),
     "excluded but not a known live script"),
    ("unit-test-excluded", "run: |\n  cd servers/sk-agent\n  python -m pytest -v\n",
     _reasons(**{"test_mcp_overrides.py": "oops"}),
     "a unit test is excluded"),
    ("excluded-without-reason", "run: |\n  cd servers/sk-agent\n  python -m pytest -v\n",
     _reasons(**{"test_call_agent.py": "   "}),
     "excluded without a reason"),
    ("excluded-but-absent", "run: |\n  cd servers/sk-agent\n  python -m pytest -v\n",
     _reasons(**{"test_nowhere.py": "because"}),
     "excluded but absent"),
])
def test_the_same_rule_refuses_a_broken_selection(tmp_path, case, text, reasons, expected):
    defects = selection_defects(text, reasons, _base_tree(tmp_path))
    if isinstance(expected, list):
        assert defects == expected
    else:
        # `expected in defects` would test MEMBERSHIP, not the substring: the defect
        # message carries the rule that fired, so the check is a substring match.
        assert any(expected in d for d in defects), defects
