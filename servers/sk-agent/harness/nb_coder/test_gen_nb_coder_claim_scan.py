"""Unit tests of `servers/sk-agent/harness/nb_coder/nb_coder_claim_scan.py`, written by a local model, kept by execution.

A test is here because it passes on the code of commit 0161214831 and fails on at
least one modified version of the function it covers. The figure next to each
function is the share of its modified versions that these tests detect.
A failure means the behaviour changed: if that is what you wanted, update or
delete the test. Generator: jsboige/jsboige-mcp-servers, servers/sk-agent/harness/unit_tests.
"""

import importlib.util
import pytest
import sys
from pathlib import Path

SOURCE = (Path(__file__).resolve().parent / "nb_coder_claim_scan.py").resolve()


def _load():
    if str(SOURCE.parent) not in sys.path:
        sys.path.insert(0, str(SOURCE.parent))
    spec = importlib.util.spec_from_file_location("gen_nb_coder_claim_scan", SOURCE)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


mod = _load()


@pytest.fixture(autouse=True)
def _module_as_loaded():
    """What a test replaces in the module does not outlive the test."""
    before = dict(vars(mod))
    yield
    vars(mod).clear()
    vars(mod).update(before)


# _hit: 14 of 14 modified versions detected
@pytest.mark.parametrize(
    ("it", "expected"),
    [
        (
            {
                "number": "42",
                "state": "open",
                "pull_request": {"merged_at": None},
                "title": "fix bug",
            },
            {
                "number": 42,
                "state": "open",
                "kind": "pr",
                "title": "fix bug",
            },
        ),
        (
            {
                "number": "7",
                "state": None,
                "pull_request": {},
                "title": None,
            },
            {
                "number": 7,
                "state": "",
                "kind": "pr",
                "title": "",
            },
        ),
        (
            {
                "number": 10,
                "state": "",
                "pull_request": None,
                "title": "issue",
            },
            {
                "number": 10,
                "state": "",
                "kind": "issue",
                "title": "issue",
            },
        ),
        (
            {
                "number": "1",
                "state": "closed",
                "pull_request": {"url": "https://example.invalid/1"},
                "title": "",
            },
            {
                "number": 1,
                "state": "closed",
                "kind": "pr",
                "title": "",
            },
        ),
        (
            {"number": "3"},
            {
                "number": 3,
                "state": "",
                "kind": "issue",
                "title": "",
            },
        ),
        (
            {
                "number": "0",
                "state": "merged",
                "pull_request": {"merged_at": "2024-01-01T00:00:00Z"},
                "title": "   ",
            },
            {
                "number": 0,
                "state": "merged",
                "kind": "pr",
                "title": "   ",
            },
        ),
    ],
)
def test_hit_maps_and_defaults(it, expected):
    assert mod._hit(it) == expected


def test_hit_intcasts_number_and_keeps_int_input():
    assert mod._hit({"number": "123"})["number"] == 123


# status_of: 12 of 12 modified versions detected
def test_status_of_empty_hit_returns_unmarked():
    assert mod.status_of({"content": "x"}, "lane") == "unmarked"


def test_status_of_a_claim_of_another_lane_is_taken():
    """A live claim of another lane holds the issue: the status is taken."""
    hit = {"markers": [("CLAIMED", "other-lane")]}
    assert mod.status_of(hit, "my-lane") == "taken"


def test_status_of_our_own_claim_is_mine():
    """Our own claim never blocks us: the status is mine."""
    hit = {"markers": [("CLAIMED", "my-lane")]}
    assert mod.status_of(hit, "my-lane") == "mine"


def test_status_of_a_released_marker_frees_the_lane():
    """A trailing RELEASED frees the issue: the status is released."""
    hit = {"markers": [("CLAIMED", "other-lane"), ("RELEASED", "other-lane")]}
    assert mod.status_of(hit, "my-lane") == "released"
