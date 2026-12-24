#!/usr/bin/env python3
"""diagnostics() names a declared library this environment does not satisfy.

roo-extensions#5689, measured on ai-01 on 2026-12-23: requirements.txt asked
for PyMuPDF since February, the seat's environment never had it, and every PDF
failed while diagnostics() answered healthy. It listed five hard-coded names,
and the missing one was not among them.
"""

import asyncio
import json
import sys
from importlib import metadata
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))

import sk_agent  # noqa: E402

ABSENT = "sk-agent-no-such-distribution"


def _file(tmp_path, *lines):
    path = tmp_path / "requirements.txt"
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return path


def test_absent_and_too_old_libraries_are_named(tmp_path):
    have = metadata.version("httpx")
    path = _file(
        tmp_path,
        "# a comment line",
        "",
        "httpx>=0.1  # satisfied",
        "openai>=999",
        f"{ABSENT}>=1.24",
        f"{ABSENT}-bare",
    )
    versions, unmet = sk_agent._dependency_state(path)
    assert versions["httpx"] == have
    assert versions[ABSENT] == "NOT INSTALLED"
    assert unmet == [
        {"name": "openai", "required": ">=999", "installed": metadata.version("openai")},
        {"name": ABSENT, "required": ">=1.24", "installed": "NOT INSTALLED"},
        {"name": f"{ABSENT}-bare", "required": "any", "installed": "NOT INSTALLED"},
    ]


def test_a_half_installed_library_is_unmet_and_does_not_crash(tmp_path, monkeypatch):
    """An interrupted pip leaves a .dist-info without METADATA: the version lookup
    then answers None or raises, depending on the finder this process carries."""
    (tmp_path / "site" / "sk_half-1.0.dist-info").mkdir(parents=True)
    monkeypatch.syspath_prepend(str(tmp_path / "site"))
    versions, unmet = sk_agent._dependency_state(_file(tmp_path, "sk-half>=1"))
    assert versions == {"sk-half": "UNREADABLE"}
    assert unmet == [{"name": "sk-half", "required": ">=1", "installed": "UNREADABLE"}]
    monkeypatch.setattr(metadata, "version", lambda name: None)
    assert sk_agent._dependency_state(_file(tmp_path, "sk-half>=1")) == (versions, unmet)


def test_extras_and_ranges_are_read_and_a_foreign_marker_is_skipped(tmp_path):
    path = _file(
        tmp_path,
        "semantic-kernel[mcp]>=1.0",
        "mcp>=1.0,<999",
        f'{ABSENT}>=1; sys_platform == "no-such-platform"',
    )
    versions, unmet = sk_agent._dependency_state(path)
    assert unmet == []
    assert set(versions) == {"semantic-kernel", "mcp"}


@pytest.mark.parametrize("content", [None, "this is not a requirement line !!\n"])
def test_an_unreadable_file_is_unknown_not_nothing_missing(tmp_path, content):
    path = tmp_path / "requirements.txt"
    if content is not None:
        path.write_text(content, encoding="utf-8")
    versions, unmet = sk_agent._dependency_state(path)
    assert unmet is None
    assert set(versions) == set(sk_agent._CORE_DISTRIBUTIONS)


def test_diagnostics_reads_the_shipped_file(monkeypatch):
    """The real file parses, and every library it declares is reported."""
    monkeypatch.setattr(sk_agent, "_manager", None)
    data = json.loads(asyncio.run(sk_agent.diagnostics()))
    assert isinstance(data["dependencies_unmet"], list)
    assert {"semantic-kernel", "mcp", "PyMuPDF", "Pillow"} <= set(data["dependencies"])


def test_diagnostics_names_the_library_the_seat_missed(monkeypatch):
    """The incident itself: PyMuPDF absent, everything else in place."""
    real = metadata.version

    def without_pymupdf(name):
        if name == "PyMuPDF":
            raise metadata.PackageNotFoundError(name)
        return real(name)

    monkeypatch.setattr(sk_agent, "_manager", None)
    monkeypatch.setattr(metadata, "version", without_pymupdf)
    data = json.loads(asyncio.run(sk_agent.diagnostics()))
    assert {"name": "PyMuPDF", "required": ">=1.24", "installed": "NOT INSTALLED"} in data[
        "dependencies_unmet"
    ]
