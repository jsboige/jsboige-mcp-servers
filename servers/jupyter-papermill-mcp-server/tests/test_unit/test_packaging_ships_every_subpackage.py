"""A plain ``pip install`` must ship every subpackage (roo-extensions#6104).

``packages = ["papermill_mcp"]`` names one folder: the wheel held 3 modules out
of 22 and ``papermill_mcp.main`` failed on ``papermill_mcp.tools``. An editable
install, and tests run from the source folder, never show it.

The declaration is read, not built: ``setuptools`` is absent from the CI
interpreter, and a skipped guard guards nothing.
"""

import tomllib
from fnmatch import fnmatchcase
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def test_every_source_folder_is_declared():
    with open(ROOT / "pyproject.toml", "rb") as handle:
        declared = tomllib.load(handle)["tool"]["setuptools"]["packages"]
    folders = {
        ".".join(path.parent.relative_to(ROOT).parts)
        for path in (ROOT / "papermill_mcp").rglob("*.py")
    }
    assert "papermill_mcp.tools" in folders

    if isinstance(declared, list):
        missing = folders - set(declared)
    else:
        include = declared["find"]["include"]
        missing = {f for f in folders if not any(fnmatchcase(f, p) for p in include)}
    assert missing == set()

    # ``find`` skips a folder without ``__init__.py``.
    for folder in folders:
        assert (ROOT.joinpath(*folder.split(".")) / "__init__.py").is_file(), folder
