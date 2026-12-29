"""``pytest.ini`` is the server's pytest configuration, and pytest reads it (#5438).

The file opened with ``[tool:pytest]`` since its creation: that is the
``setup.cfg`` spelling, and in a ``pytest.ini`` pytest reads ``[pytest]`` only.
The file still took precedence over ``pyproject.toml``, so neither source ever
applied -- ``--strict-markers`` was off, ``unit`` was an unknown mark, asyncio
ran in strict mode. These tests read what pytest loaded for the run they are
part of: the defect cannot come back as a green run.
"""

import re
from pathlib import Path

SERVER_DIR = Path(__file__).resolve().parents[2]


def test_pytest_ini_is_the_loaded_config_file(pytestconfig):
    assert pytestconfig.inipath is not None
    assert pytestconfig.inipath.name == "pytest.ini"


def test_declared_marks_are_registered(pytestconfig):
    registered = {line.split(":", 1)[0].strip() for line in pytestconfig.getini("markers")}
    assert {
        "unit",
        "integration",
        "e2e",
        "slow",
        "kernel",
        "requires_kernels",
        "requires_dotnet",
    } <= registered


def test_strict_markers_is_on(pytestconfig):
    assert pytestconfig.getoption("strict_markers") is True


def test_asyncio_runs_in_auto_mode(pytestconfig):
    # "AUTO" or "Mode.AUTO" depending on the pytest-asyncio version.
    assert str(pytestconfig.getoption("asyncio_mode")).upper().endswith("AUTO")


def test_pyproject_carries_no_second_pytest_section():
    pyproject = (SERVER_DIR / "pyproject.toml").read_text(encoding="utf-8")
    # A table header starts its line; a comment may still name the section.
    assert re.search(r"(?m)^[ \t]*\[tool\.pytest\.ini_options\]", pyproject) is None
