"""Tests of the conveyor itself: no model, no container."""

import argparse
import ast
import collections
import functools
import importlib.util
import json
import queue
import shlex
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))


def load(name):
    spec = importlib.util.spec_from_file_location("mini_tests_" + name, HERE / (name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


ask, assemble, blocks, driver, mutate, report, targets, triage = map(
    load, ["ask", "assemble", "blocks", "driver", "mutate", "report", "targets", "triage"])
conveyor = load("conveyor")

SOURCE = '''\
import re

LIMIT = 3


def helper(x):
    return x + LIMIT


def pick(items, low=0):
    """Docstring with a number 7."""
    kept = []
    for item in items:
        if item > low and item != 5:
            kept.append(helper(item))
    return kept or None
'''


# --- mutants ---------------------------------------------------------------

def test_mutants_are_valid_distinct_and_leave_the_rest_alone():
    mutants = mutate.make_mutants(SOURCE, "pick")
    sources = [m["source"] for m in mutants]
    assert len(mutants) >= 5
    assert len(set(sources)) == len(sources)
    for text in sources:
        ast.parse(text)
        assert text.startswith(SOURCE[: SOURCE.index("def pick")])
        assert "number 7" in text


def test_mutant_line_counts_from_the_function():
    mutants = mutate.make_mutants(SOURCE, "pick")
    lines = {m["line"] for m in mutants if m["kind"] == "compare"}
    assert lines == {5}


def test_a_name_defined_twice_means_the_last_definition(tmp_path):
    twice = "def pick(x, y):\n    return 1 if x > y and x else 2\n\n\n" + SOURCE
    mutants = mutate.make_mutants(twice, "pick")
    assert all(m["source"].startswith("def pick(x, y):\n    return 1 if x > y and x else 2\n") for m in mutants)
    (tmp_path / "s").mkdir()
    (tmp_path / "s" / "a.py").write_text(twice, "utf-8")
    assert len(targets.list_targets(tmp_path, ["s"])) == 1


def test_mutants_cap_and_seed_are_stable():
    first = [m["source"] for m in mutate.make_mutants(SOURCE, "pick", cap=3)]
    assert len(first) == 3
    assert first == [m["source"] for m in mutate.make_mutants(SOURCE, "pick", cap=3)]


# --- static gate -----------------------------------------------------------

def gate(body, head="", known=None):
    return blocks.Block(head + body, "pick", known)


def test_gate_keeps_a_plain_test():
    block = gate("def test_pick_a():\n    assert mod.pick([1]) == [4]\n", "import pytest\n")
    assert (block.imports, list(block.tests), block.refused) == (["import pytest"], ["test_pick_a"], [])


@pytest.mark.parametrize(
    "body, reason",
    [
        ("def test_a():\n    assert True\n", "never calls"),
        ("def test_a():\n    mod.pick([1])\n", "asserts nothing"),
        ("def test_a():\n    assert eval('1') == mod.pick([1])\n", "uses eval"),
        ("def test_a():\n    import subprocess\n    assert mod.pick([1]) == [4]\n", "import of subprocess"),
        ("def test_a():\n    from os import system\n    assert mod.pick([1]) == [4]\n", "import of os, system"),
        ("def test_a():\n    with mock.patch.object(mod, 'pick', len):\n        assert mod.pick([1]) == 1\n",
         "replaces the function"),
        ("@patch('mod.pick')\ndef test_a(m):\n    assert mod.pick([1]) == 1\n", "replaces the function"),
        ("def test_a():\n    open('x', 'w')\n    assert mod.pick([1]) == [4]\n", "outside tmp_path"),
        ("def test_a():\n    Path('x').write_text('')\n    assert mod.pick([1]) == [4]\n", "outside tmp_path"),
        ("def test_a(monkeypatch):\n    monkeypatch.setattr(mod, 'pick', len)\n    assert mod.pick([1]) == 1\n",
         "replaces the function"),
        ("def test_a():\n    import os\n    getattr(os, 'sys' + 'tem')('id')\n    assert mod.pick([1]) == [4]\n",
         "uses getattr"),
        ("def test_a():\n    mod.os.execv('/bin/sh', ['sh'])\n    assert mod.pick([1]) == [4]\n", "uses execv"),
        ("def test_a():\n    mod.os.remove('x')\n    assert mod.pick([1]) == [4]\n", "uses os.remove"),
        ("def test_a():\n    o = mod.os\n    assert mod.pick([o]) == [4]\n", "uses os as a value"),
        ("def test_a():\n    mod.sys.modules['re'] = None\n    assert mod.pick([1]) == [4]\n", "uses sys.modules"),
        ("def test_a():\n    import os as x\n    assert mod.pick([x.sep]) == [4]\n", "under another name"),
        ("def test_a():\n    from os import remove\n    assert mod.pick([1]) == [4]\n", "import of os, remove"),
        ("def test_a():\n    f = mod.helper.__globals__\n    assert mod.pick([f]) == [4]\n", "uses __globals__"),
        ("def test_a():\n    mod.__dict__['os']\n    assert mod.pick([1]) == [4]\n", "uses __dict__"),
        ("def test_a():\n    (Path(__file__).parent / 'x').unlink()\n    assert mod.pick([1]) == [4]\n",
         "outside tmp_path"),
    ],
)
def test_gate_refuses(body, reason):
    block = gate(body)
    assert not block.tests
    assert reason in block.refused[0]


def test_gate_accepts_mock_and_an_import_inside_a_test():
    block = gate("def test_a():\n    import os\n    with mock.patch.object(mod, 'helper', len):\n"
                 "        assert mod.pick([os.sep]) == [1]\n", "from unittest import mock\n")
    assert (block.imports, list(block.tests), block.refused) == (["from unittest import mock"], ["test_a"], [])


@pytest.mark.parametrize("line", [
    "mock.patch.object(mod.os, 'listdir', len)",
    "mock.patch.object(mod.os.path, 'exists', len)",
    "monkeypatch.setattr(mod.sys, 'argv', ['a'])",
    "monkeypatch.setattr(mod.shutil, 'which', len)",
    "mock.patch.dict(mod.__dict__, {'LIMIT': 0})",
    "mod.helper(1).__dict__.update(a=1)",
    "(tmp_path / 'x').unlink()",
    "Path('a/b.txt').name.replace('a', 'b')",
    "type(mod).__name__",
])
def test_gate_accepts_what_tests_do_every_day(line):
    block = gate("def test_a(tmp_path, monkeypatch):\n    %s\n    assert mod.pick([1]) == [4]\n" % line)
    assert (list(block.tests), block.refused) == (["test_a"], [])


def test_the_gate_of_today_judges_the_records_of_yesterday(tmp_path):
    bad = record(fingerprint="f", tests={"test_a": "def test_a():\n    assert getattr(mod, 'pick')([1]) == [4]"})
    assert blocks.refused_now(record()) is None
    assert blocks.refused_now(bad) == "uses getattr"
    assert blocks.refused_now(record(imports=["import socket"])) == "import of socket"
    assert assemble.best_records([bad]) == {}
    ledger = tmp_path / "l.jsonl"
    ledger.write_text(json.dumps({**bad, "repo": "r", "arm": ""}) + "\n", "utf-8")
    assert driver.done_already(ledger, "r", "m", "") == set()


RUNNER_MODULE = "def f(n):\n    while n > 3:\n        n -= 1\n    return n\n"


def sandboxed(tests, mutants=(), **extra):
    """One job of the runner, without the container but in its own process: it bounds its memory."""
    pytest.importorskip("resource", reason="the sandbox runs on Linux")
    job = {"path": "/repo/a.py", "name": "a", "source": RUNNER_MODULE, "tests": tests,
           "mutants": [{"id": i, "source": m} for i, m in enumerate(mutants)]}
    done = subprocess.run([sys.executable, str(HERE / "sandbox_runner.py")], input=json.dumps({**job, **extra}) + "\n",
                          capture_output=True, text=True, encoding="utf-8", timeout=120, check=True)
    return json.loads(done.stdout)


def test_an_endless_mutant_is_credited_to_the_test_that_runs_it():
    tests = ("def test_a():\n    assert mod.f(1) == 1\n\ndef test_b():\n    assert mod.f(9) == 3\n\n"
             "def test_wrong():\n    assert mod.f(8) == 0\n")
    endless = RUNNER_MODULE.replace("n -= 1", "n += 0")
    never_loads = RUNNER_MODULE + "while True:\n    pass\n"
    answer = sandboxed(tests, [endless, never_loads], timeout=5)
    assert answer["base"]["outcomes"] == {"test_a": "passed", "test_b": "passed", "test_wrong": "failed"}
    assert answer["kills"] == {"0": ["test_b"], "1": ["<import>"]}


def test_a_slow_test_is_not_an_endless_one():
    slow = "def test_a():\n    import time\n    time.sleep(2)\n    assert mod.f(9) == 3\n"
    later = RUNNER_MODULE.replace("    return n\n", "    import time\n    time.sleep(3.5)\n    return n\n")
    assert sandboxed(slow, [later], timeout=12)["kills"] == {"0": []}


def test_a_test_that_depends_on_the_time_zone_is_unstable():
    tests = ("def test_a():\n    import datetime\n    assert datetime.datetime.fromtimestamp(0).hour == mod.f(0)\n\n"
             "def test_b():\n    assert mod.f(1) == 1\n")
    answer = sandboxed(tests)
    assert set(answer["base"]["outcomes"].values()) == {"passed"} and answer["unstable"] == ["test_a"]


def test_what_a_test_replaces_in_the_module_does_not_outlive_it():
    tests = ("def test_a():\n    mod.f = lambda n: 5\n    mod.extra = 1\n    assert mod.f(1) == 5\n\n"
             "def test_b():\n    assert mod.f(1) == 1 and not hasattr(mod, 'extra')\n")
    answer = sandboxed(tests)
    assert set(answer["base"]["outcomes"].values()) == {"passed"} and answer["unstable"] == []


def test_a_test_that_leaves_a_file_next_to_its_caller_fails():
    tests = ("def test_a(tmp_path):\n    (tmp_path / 'x').write_text('')\n    assert mod.f(1) == 1\n\n"
             "def test_b():\n    name = 'left.txt'\n    open(name, 'w').close()\n    assert mod.f(1) == 1\n")
    answer = sandboxed(tests)
    assert answer["base"]["outcomes"] == {"test_a": "passed", "test_b": "failed"}
    assert "left.txt" in answer["base"]["details"]["test_b"] and answer["unstable"] == []


def test_long_failure_starts_with_what_went_wrong():
    pytest.importorskip("resource", reason="the sandbox runs on Linux")
    summary = load("sandbox_runner").summary
    text = "file x, line 1\nE       fixture 'url' not found\n" + "> available fixtures\n" * 80 + "x.py:3"
    short = summary(text)
    assert short.startswith("E       fixture 'url' not found\n...\n") and short.endswith("x.py:3")
    assert len(short) <= 900
    assert summary('Fixture "dec" called directly.\n' + "y" * 2000).startswith('Fixture "dec" called directly.\n')
    assert summary("short") == "short"


def test_gate_repairs_the_usual_slips():
    block = gate("def test_a(kind):\n    d = tmp_path / 'x' / 'y'\n    d.mkdir()\n"
                 "    assert mod.pick([__import__('types').SimpleNamespace()]) == [4]\n")
    assert block.imports == ["import types"] and not block.refused
    assert block.tests["test_a"].splitlines() == [
        "def test_a(tmp_path, kind):", "    d = tmp_path / 'x' / 'y'", "    d.mkdir(parents=True, exist_ok=True)",
        "    assert mod.pick([types.SimpleNamespace()]) == [4]"]
    assert gate("def test_a():\n    assert mod.pick([__import__('socket')]) == [4]\n").refused[0] == "import of socket"


def test_gate_repairs_patches_given_as_text():
    block = gate("def test_a(monkeypatch):\n    monkeypatch.setattr('mod.helper', len)\n"
                 "    with mock.patch(\"mod.re.compile\", len):\n        assert mod.pick([1]) == [4]\n")
    assert 'setattr(mod, "helper", len)' in block.tests["test_a"]
    assert 'mock.patch.object(mod.re, "compile", len)' in block.tests["test_a"]


def test_gate_repairs_fixtures_used_as_functions_or_as_names():
    block = gate("@pytest.fixture\ndef make():\n    return [1]\n\n@pytest.fixture\ndef one():\n    return [1]\n\n"
                 "def test_a():\n    assert mod.pick(make()) == [4]\n\ndef test_b():\n    assert mod.pick(one) == [4]\n")
    assert "fixture" not in block.helpers["make"] and "fixture" in block.helpers["one"]
    assert block.tests["test_a"].startswith("def test_a():")
    assert block.tests["test_b"].startswith("def test_b(one):")


def test_gate_qualifies_the_other_names_of_the_module():
    code = "from tool import LIMIT\n\ndef test_a():\n    assert mod.pick([helper(LIMIT)]) == [Path]\n"
    block = blocks.Block(code, "pick", None, {"helper", "LIMIT", "pick"})
    assert not block.refused
    assert block.tests["test_a"].endswith("assert mod.pick([mod.helper(mod.LIMIT)]) == [Path]")
    # a helper of the model with the same name stays its own
    block = blocks.Block("def helper(x):\n    return x\n\n" + code, "pick", None, {"helper", "LIMIT", "pick"})
    assert "mod.pick([helper(mod.LIMIT)])" in block.tests["test_a"]


def test_function_that_reads_a_control_token_is_not_a_target(tmp_path):
    body = "def cut(text, low=0):\n    if text and low:\n        return text.split('%s')[0]\n    return text\n"
    (tmp_path / "s").mkdir()
    (tmp_path / "s" / "a.py").write_text(body % "</think>", "utf-8")
    (tmp_path / "s" / "b.py").write_text(body % "</thinking>", "utf-8")
    assert [t["path"] for t in targets.list_targets(tmp_path, ["s"])] == ["s/b.py"]


def test_gate_refuses_an_import_outside_the_list():
    block = gate("def test_a():\n    assert mod.pick([1]) == [4]\n", "import socket\nimport mod\n")
    assert (block.imports, list(block.tests), block.refused) == ([], ["test_a"], ["import of socket"])


def test_gate_reports_a_syntax_error():
    assert gate("def test_a(:\n").refused[0].startswith("test_a: syntax error: ")


def test_one_broken_test_does_not_take_the_others_with_it():
    good = "def test_%s():\n    assert mod.pick([1]) == [4]\n\n"
    block = gate("@pytest.fixture\ndef one():\n    return 1\n\n" + good % "a"
                 + "def test_b():\n    assert mod.pick(['x]) == [4]\n\n" + good % "c", "import pytest\nimport math\n")
    assert sorted(block.tests) == ["test_a", "test_c"] and "one" in block.helpers
    assert block.imports == ["import pytest", "import math"]
    assert len(block.refused) == 1 and block.refused[0].startswith("test_b: syntax error: ")


def test_a_cut_answer_keeps_its_complete_tests():
    whole = "def test_a():\n    assert mod.pick([1]) == [4]\n"
    text = "Sure:\n```python\nimport re\n\n" + whole + "\ndef test_b():\n    assert mod.pick([2]) == ["
    assert list(gate(blocks.extract_code(text)).tests) == ["test_a"]
    assert blocks.extract_code("```python\ndef test_a():\n    assert mod.pick(") == ""


HELPERS = """\
BASE = [1]

def _run(items):
    return mod.pick(items)

@pytest.fixture
def numbers():
    return BASE + [2]

def _unused():
    return 0

def test_a(numbers):
    assert _run(numbers) == [4, 5]
"""


def test_helpers_and_fixtures_follow_the_tests_that_need_them():
    block = gate(HELPERS)
    assert block.refused == []
    assert block.needs == {"test_a": ["BASE", "_run", "numbers"]}
    assert block.helpers["numbers"].startswith("@pytest.fixture")


def test_a_refused_helper_refuses_the_tests_that_only_it_connects():
    block = gate(HELPERS.replace("return mod.pick(items)", "return eval('mod').pick(items)"))
    assert block.refused == ["_run: uses eval", "test_a: never calls mod.pick"]


def test_a_later_round_reuses_or_redefines_a_helper():
    known = gate(HELPERS).helpers
    again = gate("def test_b():\n    assert _run([9]) == [12]\n", known=known)
    assert again.needs == {"test_b": ["_run"]} and again.helpers == {}
    other = gate("def _run(x):\n    return mod.pick(x, 1)\n\ndef test_b():\n    assert _run([9]) == [12]\n", known=known)
    assert other.needs == {"test_b": ["_run_2"]}
    assert "_run_2([9])" in other.tests["test_b"] and other.helpers["_run_2"].startswith("def _run_2(x)")


@pytest.mark.parametrize("killed, mutants, tests, expected", [
    (6, 10, 2, True), (5, 10, 2, False), (12, 12, 1, True), (11, 12, 1, False), (0, 0, 0, False)])
def test_deliverable(killed, mutants, tests, expected):
    assert driver.deliverable(killed, mutants, tests) is expected


def test_rename_leaves_attributes_and_strings():
    code = "def f(_run):\n    s = '_run'\n    return _run(1).x._run, s, f'{_run}'"
    assert blocks.rename(code, {"_run": "z"}) == "def f(z):\n    s = '_run'\n    return z(1).x._run, s, f'{z}'"


def test_ordered_puts_a_constant_after_what_builds_it():
    helpers = {"CASES": "CASES = [_make(1)]", "_make": "def _make(x):\n    return x"}
    assert blocks.ordered(helpers) == ["def _make(x):\n    return x", "CASES = [_make(1)]"]


@pytest.mark.parametrize(
    "code",
    [
        "def test_a():\n    assert pick([1]) == [4]\n",
        "from pkg.tool import pick\ndef test_a():\n    assert pick([1]) == [4]\n",
        "from mod import pick as p, other\ndef test_a():\n    assert p([1]) == [4]\n",
        "import pkg.tool as t\ndef test_a():\n    assert t.pick([1]) == [4]\n",
        "from pkg import tool\ndef test_a():\n    assert tool.pick([1]) == [4]\n",
        "def test_a():\n    from tool import pick\n    assert pick([1]) == [4]\n",
    ],
)
def test_the_function_is_always_reached_through_mod(code):
    block = gate(code)
    assert block.refused == []
    assert "assert mod.pick([1]) == [4]" in block.tests["test_a"]


def test_a_copy_of_the_function_is_not_the_function():
    block = gate("def pick(x):\n    return x\n\ndef test_a():\n    assert pick([1]) == [1]\n")
    assert block.refused == ["test_a: never calls mod.pick"]


def test_extract_code_takes_the_longest_block():
    text = "```python\na = 1\n```\nthen\n```py\nlonger = 22\n```"
    assert blocks.extract_code(text) == "longer = 22\n"
    assert blocks.extract_code("no block") == ""


def test_suspects_are_read_from_comments():
    assert blocks.suspects("# SUSPECT test_a: the docstring says 3\n") == [("test_a", "the docstring says 3")]


# --- selection -------------------------------------------------------------

def test_minimal_keeps_every_kill_with_few_tests():
    kills = {"0": ["test_a", "test_b"], "1": ["test_b"], "2": ["test_c"], "3": ["<timeout>"], "4": []}
    assert sorted(driver.minimal(kills)) == ["test_b", "test_c"]


def test_next_round_jumps_to_another_mode_when_stuck():
    modes = ["off", "off", "default", "off"]
    assert driver.next_round(modes, 0, False) == 1
    assert driver.next_round(modes, 0, True) == 2
    assert driver.next_round(modes, 2, True) == 3
    assert driver.next_round(modes, 3, False) is None
    assert driver.next_round(["off", "off"], 0, True) is None


def test_context_shows_what_the_function_uses():
    imports, helpers, function = targets.context(SOURCE, "pick")
    assert imports == "import re"
    assert "LIMIT = 3" in helpers and "def helper" in helpers
    assert function.startswith("def pick")


def test_targets_skip_tested_third_party_and_overlays(tmp_path):
    (tmp_path / "s" / "overlay_x").mkdir(parents=True)
    (tmp_path / "s" / "a.py").write_text(SOURCE, "utf-8")
    (tmp_path / "s" / "overlay_x" / "b.py").write_text(SOURCE, "utf-8")
    (tmp_path / "s" / "c.py").write_text("import numpy\n" + SOURCE, "utf-8")
    assert [t["path"] for t in targets.list_targets(tmp_path, ["s"])] == ["s/a.py"]
    (tmp_path / "s" / "test_a.py").write_text("mod.pick", "utf-8")
    assert targets.list_targets(tmp_path, ["s"]) == []


def test_a_function_comes_back_only_when_it_or_a_helper_changes(tmp_path):
    before = targets.fingerprint(SOURCE, "pick")
    assert targets.fingerprint(SOURCE + "\n\ndef unrelated():\n    return 1\n", "pick") == before
    assert targets.fingerprint(SOURCE.replace("LIMIT = 3", "LIMIT = 4"), "pick") != before
    ledger = tmp_path / "l.jsonl"
    ledger.write_text(json.dumps(record(repo="r", arm="", fingerprint=before)), "utf-8")
    assert driver.done_already(ledger, "r", "m", "") == {("s/a.py", "pick", before)}
    assert driver.done_already(ledger, "r", "other", "") == driver.done_already(ledger, "q", "m", "") == set()
    (tmp_path / "s").mkdir()
    (tmp_path / "s" / "a.py").write_text(SOURCE, "utf-8")
    keep = assemble.unchanged(tmp_path)
    assert keep(record(fingerprint=before)) and not keep(record(fingerprint="old"))
    assert not keep(record(path="s/gone.py", fingerprint=before))


def test_a_stopped_run_starts_again(tmp_path):
    ledger = tmp_path / "l.jsonl"
    whole = record(repo="r", arm="", fingerprint="f", suspects=[{"why": "a\u2028b"}])
    crash = record(repo="r", arm="", fingerprint="g", status="crash")
    ledger.write_text(json.dumps(whole, ensure_ascii=False) + "\n" + json.dumps(crash)[:40], "utf-8")
    assert targets.read_rows(ledger) == [whole]
    driver.end_last_line(ledger)
    driver.end_last_line(ledger)
    with open(ledger, "a", encoding="utf-8") as handle:
        handle.write(json.dumps(crash) + "\n")
    assert targets.read_rows(ledger) == [whole, crash]
    assert driver.done_already(ledger, "r", "m", "") == {("s/a.py", "pick", "f")}
    with open(ledger, "a", encoding="utf-8") as handle:
        handle.write((json.dumps(crash) + "\n") * 2)
    assert len(driver.done_already(ledger, "r", "m", "")) == 2


@pytest.mark.skipif(shutil.which("git") is None, reason="needs git")
def test_a_frozen_copy_holds_the_directories_asked_for(tmp_path):
    clone = tmp_path / "clone"
    for name in ("a", "b"):
        (clone / name).mkdir(parents=True)
        (clone / name / "x.py").write_text("", "utf-8")
    git = ["git", "-C", str(clone), "-c", "user.name=t", "-c", "user.email=t@example.invalid"]
    for line in (["init", "-q"], ["add", "."], ["commit", "-q", "-m", "x"]):
        driver.subprocess.run(git + line, check=True)
    (tmp_path / "work").mkdir()
    copies = {}
    for subdirs in (["a"], ["a", "b"], ["b", "a"]):
        args = argparse.Namespace(repo=str(clone), ref="HEAD", work=str(tmp_path / "work"), repo_name="clone",
                                  subdirs=subdirs)
        copies[tuple(subdirs)] = driver.freeze(args)[1]
        assert driver.freeze(args)[1] == copies[tuple(subdirs)]
    assert not (copies["a",] / "b").exists() and (copies["a", "b"] / "b" / "x.py").exists()
    assert copies["a", "b"] == copies["b", "a"] and len(list((tmp_path / "work").iterdir())) == 2


# --- delivery --------------------------------------------------------------

def record(**extra):
    return {
        "path": "s/a.py", "function": "pick", "sha": "0" * 40, "status": "ok", "killed": 4, "mutants": 5,
        "kill_rate": 0.8, "imports": ["import re", "import pytest"], "model": "m", "delivered": 1,
        "tokens_out": 500, "suspects": [],
        "rounds": [{"written": 2, "failed": 1, "finish": "stop", "killed": 3}],
        "tests": {"test_pick_a": "def test_pick_a():\n    assert mod.pick([1]) == [4]"}, **extra,
    }


def test_best_record_wins_and_weak_ones_stay_out():
    rows = [record(), record(kill_rate=0.9), record(function="other", status="weak")]
    best = assemble.best_records(rows)
    assert list(best) == [("s/a.py", "pick")]
    assert best["s/a.py", "pick"]["kill_rate"] == 0.9


def test_rendered_file_runs_and_has_no_idle_import(tmp_path):
    (tmp_path / "s").mkdir()
    (tmp_path / "s" / "a.py").write_text(SOURCE, "utf-8")
    text = assemble.render("s/a.py", [record()], "a.py")
    assert "import re\n" not in text and "autouse=True" in text
    assert "# pick: 4 of 5 modified versions detected" in text
    namespace = {"__file__": str(tmp_path / "s" / "test_gen_a.py")}
    exec(compile(text, "generated", "exec"), namespace)  # noqa: S102 - our own text
    namespace["test_pick_a"]()


def test_render_renames_a_repeated_test_name():
    text = assemble.render("s/a.py", [record(), record(function="z")], "a.py")
    assert "def test_pick_a():" in text and "def test_pick_a_bis():" in text


def test_render_carries_helpers_and_separates_namesakes():
    helped = {"tests": {"test_a": "def test_a():\n    assert _run([1]) == [4]"},
              "helpers": {"_run": "def _run(x):\n    return mod.pick(x)"}}
    other = {"tests": {"test_b": "def test_b():\n    assert _run([2]) == [5]"},
             "helpers": {"_run": "def _run(x):\n    return mod.pick(x, 0)"}}
    text = assemble.render("s/a.py", [record(**helped), record(function="z", **other)], "a.py")
    assert text.count("def _run(x)") == 1 and text.count("def _run_bis(x)") == 1
    assert "assert _run_bis([2]) == [5]" in text
    same = assemble.render("s/a.py", [record(**helped), record(function="z", **helped)], "a.py")
    assert same.count("def _run(x)") == 1 and "def test_a_bis():\n    assert _run([1])" in same


def test_delivered_questions_group_small_functions(tmp_path):
    (tmp_path / "s").mkdir()
    (tmp_path / "s" / "a.py").write_text(SOURCE, "utf-8")
    tests = {"test_%s" % c: "def test_%s():\n    assert mod.pick([1]) == [4]" % c for c in "abcd"}
    text = assemble.render("s/a.py", [record(tests=tests), record(tests={"test_z": tests["test_a"].replace("_a", "_z")})], "a.py")
    assert [(n, t) for n, _, t in triage.delivered(text)] == [("pick", list(tests)), ("pick", ["test_z"])]
    (one,) = triage.delivered_questions(tmp_path, "s/a.py", text)
    assert one["tests"] == [*tests, "test_z"] and one["prompt"].count("def pick(") == 2
    assert [q["tests"] for q in triage.delivered_questions(tmp_path, "s/a.py", text, tests=4)] == [list(tests), ["test_z"]]
    assert triage.delivered_questions(tmp_path, "s/a.py", "") == []


def test_tests_that_create_a_symbolic_link_say_so(tmp_path):
    plain = "def test_plain():\n    assert mod.pick([1]) == [4]"
    direct = "def test_direct(tmp_path):\n    (tmp_path / 'a').symlink_to(tmp_path)"
    helped = "def test_helped(tmp_path):\n    _link(tmp_path)"
    link = "def _link(folder):\n    (folder / 'b').symlink_to(folder)"
    row = record(tests={"test_plain": plain, "test_direct": direct, "test_helped": helped}, helpers={"_link": link})
    text = assemble.render("s/a.py", [row], "a.py")
    assert text.count("@needs_symlinks\n") == 2 and "@needs_symlinks\ndef test_plain" not in text
    assert "import tempfile\n" in text
    (tmp_path / "s").mkdir()
    (tmp_path / "s" / "a.py").write_text(SOURCE, "utf-8")
    exec(compile(text, "generated", "exec"), {"__file__": str(tmp_path / "s" / "test_gen_a.py")})  # noqa: S102
    assert "needs_symlinks" not in assemble.render("s/a.py", [record()], "a.py")


def test_a_replay_that_says_nothing_is_not_a_success():
    assert assemble.verdict(0, "3 passed in 0.1s\n", "") == (set(), [], "3 passed in 0.1s")
    out = "FAILED s/t.py::test_a[1] - x\nERROR s/t.py::test_b - y\n1 failed, 1 error\n"
    assert assemble.verdict(1, out, "") == ({("s/t.py", "test_a"), ("s/t.py", "test_b")}, [], "1 failed, 1 error")
    assert assemble.verdict(1, "ERROR s/t.py\n1 error\n", "")[1] == ["s/t.py"]
    for code, out in ((125, ""), (1, "1 failed"), (2, "interrupted"), (5, "no tests ran")):
        assert "did not finish (exit %d)" % code in assemble.verdict(code, out, "boom")[1][0]
    failed, errors, last = assemble.verdict(0, "1 passed\nLEFT ./x.txt\n", "")
    assert (failed, last) == (set(), "1 passed") and errors == ["the tests write in the repository: ./x.txt"]


def test_delivery_never_writes_over_a_file(tmp_path, monkeypatch, capsys):
    copy, repo = tmp_path / "copy", tmp_path / "repo"
    twin = SOURCE[SOURCE.index("def pick"):].replace("pick", "two")
    for root in (copy, repo):
        (root / "s").mkdir(parents=True)
        (root / "s" / "a.py").write_text(SOURCE + "\n\n" + twin, "utf-8")
    (copy / ".frozen").write_text("c" * 40, "utf-8")
    source = targets.read_source(copy, "s/a.py")
    rows = [record(fingerprint=targets.fingerprint(source, "pick")),
            record(function="two", fingerprint=targets.fingerprint(source, "two"),
                   tests={"test_two": "def test_two():\n    assert mod.two([1]) == [4]"})]
    ledger = tmp_path / "l.jsonl"
    ledger.write_text("\n".join(json.dumps(r) for r in rows), "utf-8")
    monkeypatch.setattr(assemble, "replay", lambda c, files: (set(), [], "ok"))
    line = ["--ledger", str(ledger), "--copy", str(copy), "--repo", str(repo)]
    first = repo / "s" / "test_gen_a.py"
    first.write_text(assemble.render("s/a.py", rows[:1], "a.py"), "utf-8")
    before = first.read_bytes()
    assert assemble.main(line) == 0
    assert first.read_bytes() == before
    second = (repo / "s" / "test_gen_a_2.py").read_text("utf-8")
    assert "def test_two" in second and "test_pick_a" not in second
    assert assemble.main(line) == 1 and "nothing to deliver" in capsys.readouterr().out
    assert assemble.covered(repo, "s/test_gen_a.py", "s/other.py") == set()


def test_destination_next_to_the_module_or_in_one_directory():
    assert assemble.destination("x/y-z.py", None) == "x/test_gen_y_z.py"
    assert assemble.destination("x/y-z.py", "t/auto") == "t/auto/test_gen_x_y_z.py"


# --- permanent run ---------------------------------------------------------

def test_the_most_changed_files_come_first():
    items = [{"path": p, "function": f} for p, f in (("a.py", "x"), ("b.py", "z"), ("b.py", "y"))]
    ordered = driver.by_activity(items, collections.Counter({"b.py": 4, "a.py": 1}))
    assert [(t["path"], t["function"]) for t in ordered] == [("b.py", "z"), ("b.py", "y"), ("a.py", "x")]


def test_conveyor_command_carries_the_shared_options(tmp_path):
    queue = {"driver": {"model": "m", "modes": "off,default"}}
    line = conveyor.command({"repo": "R", "subdirs": ["s", "t"], "only": "x"}, queue, tmp_path, 1.5)
    assert line[2:] == ["--repo", "R", "--ref", "origin/main", "--work", str(tmp_path), "--hours", "1.500",
                        "--subdirs", "s", "t", "--only", "x", "--model", "m", "--modes", "off,default"]


def test_conveyor_runs_alone(tmp_path):
    first = conveyor.lock(tmp_path / "l")
    assert first is not None and conveyor.lock(tmp_path / "l") is None
    first.close()
    again = conveyor.lock(tmp_path / "l")
    assert again is not None
    again.close()


def test_the_queue_of_the_seat_is_readable(capsys):
    assert conveyor.main(["--queue", str(HERE / "queue.po2025.json"), "--dry-run"]) == 0
    assert "--key-container" in capsys.readouterr().out


# --- figures ---------------------------------------------------------------

def test_report_counts_and_compares_on_common_ground(tmp_path, capsys):
    rows = [record(arm="a", rounds=[{"written": 2, "failed": 1, "finish": "stop", "killed": 3}]),
            record(arm="a", function="only_a"), record(arm="b")]
    ledger = tmp_path / "l.jsonl"
    ledger.write_text("\n".join(json.dumps(r) for r in rows), "utf-8")
    assert report.main([str(ledger), "--common"]) == 0
    out = capsys.readouterr().out
    assert out.count("functions              1") == 2
    figures = report.summary(rows[:1])
    assert (figures["kill_rate"], figures["kill_rate_round_1"], figures["killed_per_1k_tokens"]) == (0.8, 0.6, 8.0)


def failure(test, error):
    return {"round": 0, "test": test, "code": "def %s(): ..." % test, "error": error}


VALUE = "test_generated.py:5: in test_a\n    assert x\nE   AssertionError: assert %d == 2"
RAISED = "test_generated.py:5: in test_b\n    mod.f()\n/repo/a.py:9: in f\n    d[0]\nE   KeyError: 0"
UNDEFINED = "test_generated.py:5: in test_c\n    _w()\nE   NameError: name '_w' is not defined"


def test_triage_sorts_what_a_failure_says():
    assert [triage.kind(e) for e in (VALUE % 1, RAISED, UNDEFINED)] == ["value", "raised", "harness"]
    assert triage.kind("file /j/test_generated.py, line 3\nE       fixture 'pair' not found") == "harness"


def test_triage_folds_equal_failures_and_puts_exceptions_first():
    rows = [
        {"path": "a.py", "function": "f", "divergences": [
            failure("test_a", VALUE % 1), failure("test_a2", VALUE % 7), failure("test_c", UNDEFINED)]},
        {"path": "b.py", "function": "g", "divergences": [failure("test_b", RAISED)]},
    ]
    found = triage.collect(rows)
    assert list(found) == [("b.py", "g"), ("a.py", "f")]
    assert [(w, i["test"]) for w, i in found["a.py", "f"]] == [("value", "test_a")]
    assert triage.collect(rows, keep=lambda row: False) == {}


def ask_rows():
    return [record(tests={"test_a": "def test_a():\n    assert mod.pick([1]) == [4]",
                          "test_b": "def test_b():\n    assert mod.pick([2]) == [5]"},
                   delivered=2, survivors=[], divergences=[failure("test_c", VALUE % 1)])]


@pytest.fixture
def frozen(tmp_path):
    """A frozen copy that holds the module of ask_rows()."""
    module = tmp_path / ask_rows()[0]["path"]
    module.parent.mkdir(parents=True)
    module.write_text("def %s(items):\n    return [i + 3 for i in items]\n" % ask_rows()[0]["function"], "utf-8")
    return tmp_path


def test_triage_asks_about_one_function_and_a_few_tests_at_a_time(frozen):
    row = ask_rows()[0]
    item = ("value", failure("test_c", VALUE % 1))
    asked = triage.questions(frozen, {(row["path"], row["function"]): [item] * 3}, size=2)
    assert [a["function"] for a in asked] == [row["function"]] * 2
    assert [a["prompt"].count("--- test_c (value)") for a in asked] == [2, 1]
    assert all(a["prompt"].startswith(triage.QUESTION) and "return [i + 3" in a["prompt"] for a in asked)


def test_ask_drops_a_test_that_fails_in_the_assembled_file(frozen):
    seen = []

    def replay(copy, files):
        seen.append(files)
        (target, text), = files.items()
        return ({(target, "test_b")} if "test_b" in text else set()), [], "done"

    path = ask_rows()[0]["path"]
    answer = ask.answer_for(ask_rows(), path, "abc", frozen, replay=replay)
    assert (len(seen), answer["ok"], "test_a" in answer["text"], "test_b" in answer["text"]) == (2, True, True, False)
    assert [r["test"] for r in answer["to_review"]] == ["test_c"]
    asked, = answer["review_prompts"]
    assert asked["function"] == ask_rows()[0]["function"] and "def test_c" in asked["prompt"]


def test_the_file_imports_what_it_uses_and_nothing_else():
    lines = {"import datetime", "from datetime import datetime, timezone", "import json", "import os.path",
             "from unittest.mock import MagicMock, patch", "from unittest.mock import patch", *assemble.HEADER_IMPORTS}
    code = "def test_a():\n    with patch('json.loads'):\n        assert os.sep and datetime.now(timezone.utc)\n"
    assert assemble.tidy_imports(lines, code) == [
        "import importlib.util", "import os.path", "import pytest", "import sys",
        "from datetime import datetime, timezone", "from pathlib import Path", "from unittest.mock import patch"]


def test_a_local_variable_does_not_bring_the_fixture_of_the_same_name():
    fixture = "@pytest.fixture\ndef holder():\n    return SEAT\n"
    nodes = {"holder": ast.parse(fixture).body[0], "SEAT": ast.parse("SEAT = 1").body[0]}
    local = ast.parse("def test_a():\n    holder = {}\n    assert mod.pick(holder)").body[0]
    fixed = ast.parse("def test_b(holder):\n    assert mod.pick(holder)").body[0]
    nested = ast.parse("def test_c():\n    assert [SEAT for _ in range(2)] == list(map(lambda x: x + SEAT, []))").body[0]
    assert [blocks.closure(n, nodes) for n in (local, fixed, nested)] == [set(), {"holder", "SEAT"}, {"SEAT"}]


def test_a_test_that_was_renamed_can_still_be_dropped():
    first = record(tests={"test_Same": "def test_Same():\n    assert mod.pick([1]) == [4]"})
    second = record(function="other", tests={"test_same": "def test_same():\n    assert mod.other(1)"})
    text = assemble.render("a.py", [first, second], "../a.py")
    assert "def test_same():\n    assert mod.other(1)" in text and "def test_same_bis():\n    assert mod.pick" in text
    text = assemble.render("a.py", [first, second], "../a.py", {"test_same_bis"})
    assert "test_same_bis" not in text and "def test_same():\n    assert mod.other(1)" in text


GOOD_ANSWER = "```python\ndef test_a():\n    assert mod.pick([1]) == [4]\n```"


@pytest.mark.parametrize("answer, base, status, reason", [
    (GOOD_ANSWER, {"outcomes": {}, "errors": ["SystemError: error return without exception set"]}, "no-run", "SystemError"),
    (GOOD_ANSWER, {"outcomes": {}, "errors": [], "timeout": True}, "no-run", "never ends"),
    ("I cannot help with that.", {}, "no-run", ""),
    (GOOD_ANSWER, {"outcomes": {"test_a": "passed"}, "errors": []}, "weak", ""),
    (GOOD_ANSWER, {"outcomes": {"test_a": "failed"}, "errors": []}, "weak", ""),
])
def test_a_function_whose_tests_never_ran_is_not_a_weak_one(tmp_path, answer, base, status, reason):
    class Box:
        def run(self, job):
            if job.get("import_only"):
                return {"outcomes": {"test_import": "passed"}}
            return {"base": base, "unstable": [], "kills": {}}

    class Model:
        def ask(self, prompt, mode):
            return {"text": answer, "finish": "stop", "in": 1, "out": 1, "seconds": 0.1}

    (tmp_path / "a.py").write_text(SOURCE, "utf-8")
    boxes = queue.Queue()
    boxes.put(Box())
    args = argparse.Namespace(repo_name="r", sha="abc", model="m", arm="", copy=tmp_path, mutants=30,
                              modes=["off", "off"], enough=0.9)
    row = driver.work({"path": "a.py", "function": "pick", "fingerprint": "f"}, args, Model(), boxes)
    assert (row["status"], bool(row.get("reason"))) == (status, status == "no-run")
    assert reason in row.get("reason", "")
    shown, = ask.answer_for([row], "a.py", "abc", tmp_path, replay=lambda c, f: (set(), [], ""))["functions"]
    assert shown.get("reason") == row.get("reason")


def test_ask_gives_no_text_when_the_file_does_not_load(frozen):
    answer = ask.answer_for(ask_rows(), ask_rows()[0]["path"], "abc", frozen, replay=lambda c, f: (set(), ["x"], "boom"))
    assert (answer["ok"], answer["text"], answer["replay"]) == (False, "", "x; boom")


def test_ask_engine_options_give_way_to_the_caller():
    options = ask.engine_options(["--model", "other", "--key-env", "K"])
    assert options.count("--model") == 1 and options[-4:] == ["--model", "other", "--key-env", "K"]
    assert "--key-container" not in options and "--base-url" in options


@pytest.mark.parametrize(("temperature", "free", "commit", "load", "reason"), [
    (60, 12.0, 30.0, 30.0, ""),
    (80, 12.0, 30.0, 30.0, "card at 80 C"),
    (60, 3.9, 30.0, 30.0, "free RAM 3.9 GiB"),
    (60, 8.5, 11.9, 30.0, "free commit 11.9 GiB"),  # memory looks free, the commit charge does not
    (60, 12.0, 30.0, 81.0, "processors at 81 %"),
    (None, 3.9, 30.0, 30.0, "free RAM 3.9 GiB"),  # no card to read: the memory still counts
    (None, None, 6.0, 30.0, "free commit 6.0 GiB"),
    (None, None, None, 95.0, "processors at 95 %"),
    (None, None, None, None, ""),
])
def test_the_conveyor_gives_way_to_the_host(monkeypatch, temperature, free, commit, load, reason):
    monkeypatch.setattr(driver, "card_temperature", lambda: temperature)
    monkeypatch.setattr(driver, "free_memory", lambda: free)
    monkeypatch.setattr(driver, "free_commit", lambda: commit)
    monkeypatch.setattr(driver, "processor_load", lambda: load)
    args = argparse.Namespace(guard=True, max_temp=80, min_free_gb=4.0, min_free_commit_gb=12.0, max_load=80)
    assert driver.host_ready(args) == (not reason, reason)
    args.guard = False
    assert driver.host_ready(args) == (True, "")


def test_the_host_can_be_read_here():
    assert driver.free_memory() > 0
    commit = driver.free_commit()
    assert commit > 0 if sys.platform == "win32" else commit is None
    idle, total = driver.processor_ticks()
    assert 0 < idle < total
    load = driver.processor_load(0.2)
    assert load is None or 0 <= load <= 100


@pytest.mark.parametrize(("printed", "expected"), [
    ("61\n", 61.0),
    ("37.69\r\n", 37.69),  # driver 621: an integer was expected, and every guard was off
    ("55\n72\n", 72.0),
    ("[N/A]\n", None),
    ("", None),
])
def test_the_temperature_is_read_as_the_driver_prints_it(monkeypatch, printed, expected):
    monkeypatch.setattr(driver.subprocess, "run", lambda *a, **k: argparse.Namespace(stdout=printed))
    assert driver.card_temperature() == expected


def test_the_replay_has_its_own_deadline_and_is_killed_by_name(monkeypatch, tmp_path):
    calls = []

    def run(command, **kwargs):
        calls.append((command, kwargs))
        if command[1] == "run":
            raise subprocess.TimeoutExpired(command, kwargs["timeout"])
        return argparse.Namespace(returncode=0)

    monkeypatch.setattr(assemble.subprocess, "run", run)
    failed, errors, _ = assemble.replay(tmp_path, {"s/test_gen_a.py": "def test_a():\n    while True: pass\n"})
    (started, options), (killed, _) = calls
    assert killed == ["docker", "kill", started[started.index("--name") + 1]]
    assert started[started.index("--pids-limit") + 1] == "128" and "myia=mini-tests" in started
    # Inside the container too: the process that started it may be killed before it gives up.
    assert started[started.index(assemble.IMAGE) + 1:][:4] == ["timeout", "-k", "10", str(assemble.REPLAY_SECONDS)]
    assert options["timeout"] > assemble.REPLAY_SECONDS
    assert failed == set() and "was killed" in errors[0]


def test_the_replay_quotes_a_path_that_holds_an_apostrophe(monkeypatch, tmp_path):
    seen = []

    def run(command, **kwargs):
        seen.append(command)
        return argparse.Namespace(returncode=0, stdout="1 passed in 0.1s\n", stderr="")

    monkeypatch.setattr(assemble.subprocess, "run", run)
    assert assemble.replay(tmp_path, {"l'outil/test_gen_a.py": ""}) == (set(), [], "1 passed in 0.1s")
    words = shlex.split(seen[0][-1])
    assert words.count("l'outil/test_gen_a.py") == 2 and "l'outil" in words


TWO_TESTS = ("```python\ndef test_a():\n    assert mod.pick([1]) == [4]\n\n\n"
             "def test_b():\n    assert mod.pick([2]) == [5]\n```")


@pytest.mark.parametrize(("share", "second_detects", "delivered", "status"), [
    (1.0, False, ["test_a"], "ok"),
    (0.7, False, ["test_a"], "weak"),  # one useful test is not enough, and an idle one does not count
    (0.7, True, ["test_a", "test_b"], "ok"),
])
def test_only_a_test_that_detects_something_is_delivered(tmp_path, share, second_detects, delivered, status):
    class Box:
        def run(self, job):
            if job.get("import_only"):
                return {"outcomes": {"test_import": "passed"}}
            ids = [str(mutant["id"]) for mutant in job["mutants"]]
            hit = ids[: round(share * len(ids))]
            kills = {i: ["test_a"] for i in hit}
            if second_detects:
                kills[hit[0]] = ["test_a", "test_b"]
            return {"base": {"outcomes": {"test_a": "passed", "test_b": "passed"}, "errors": []},
                    "unstable": [], "kills": kills}

    class Model:
        def ask(self, prompt, mode):
            return {"text": TWO_TESTS, "finish": "stop", "in": 1, "out": 1, "seconds": 0.1}

    (tmp_path / "a.py").write_text(SOURCE, "utf-8")
    boxes = queue.Queue()
    boxes.put(Box())
    args = argparse.Namespace(repo_name="r", sha="abc", model="m", arm="", copy=tmp_path, mutants=30,
                              modes=["off", "off"], enough=0.9)
    row = driver.work({"path": "a.py", "function": "pick", "fingerprint": "f"}, args, Model(), boxes)
    assert (sorted(row["tests"]), row["delivered"], row["status"]) == (delivered, len(delivered), status)


def test_a_run_cut_by_the_engine_is_not_a_whole_answer(frozen, tmp_path, monkeypatch, capsys):
    row = ask_rows()[0]
    other = dict(row, function="second", tests={}, divergences=[], status="weak")

    def drive(argv):
        Path(argv[argv.index("--ledger") + 1]).write_text(json.dumps(row) + "\n" + json.dumps(other) + "\n", "utf-8")
        return 3

    monkeypatch.setattr(ask.driver, "freeze", lambda args: ("abc", frozen))
    monkeypatch.setattr(ask.driver, "main", drive)
    monkeypatch.setattr(ask, "answer_for", functools.partial(ask.answer_for, replay=lambda c, f: (set(), [], "ok")))
    names = [row["function"], "second", "third"]
    ask.main(["--repo", str(tmp_path), "--path", row["path"], "--work", str(tmp_path / "w"),
              *["--function=" + name for name in names]])
    answer = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert answer["incomplete"] is True and [f["function"] for f in answer["functions"]] == names
    assert [(f["status"], f.get("reason")) for f in answer["functions"]][2] == ("not-run", "engine-down")
    whole = {"functions": []}
    assert ask.mark_untreated(whole, [{"function": "second"}], [other], 0) == {"functions": []}


def test_a_mutant_that_stops_loading_takes_its_earlier_credit_with_it(tmp_path):
    (tmp_path / "a.py").write_text(SOURCE, "utf-8")

    class Model:
        rounds = 0

        def ask(self, prompt, mode):
            self.rounds += 1
            test = "def test_%d():\n    assert mod.pick([4]) == [7]\n" % self.rounds
            return {"text": "```python\n" + test + "```", "finish": "stop", "in": 1, "out": 1, "seconds": 0.0}

    class Box:
        def run(self, job):
            if job.get("import_only"):
                return {"outcomes": {"test_import": "passed"}}
            (name,) = [n for n in ("test_1", "test_2") if "def %s(" % n in job["tests"]]
            ids = [str(m["id"]) for m in job["mutants"]]
            # The first test is credited with mutant 0, which the second round cannot load.
            kills = {ids[0]: ["test_1"]} if name == "test_1" else {ids[0]: ["<import>"], ids[1]: ["test_2"]}
            return {"base": {"outcomes": {name: "passed"}}, "kills": kills}

    boxes = queue.Queue()
    boxes.put(Box())
    args = argparse.Namespace(copy=tmp_path, repo_name="r", sha="abc", model="m", arm="a",
                              modes=["off", "off"], mutants=40, enough=1.0)
    record = driver.work({"path": "a.py", "function": "pick", "fingerprint": "f"}, args, Model(), boxes)
    assert record["killed"] == 1 and record["mutants"] == len(mutate.make_mutants(SOURCE, "pick")) - 1
    assert list(record["tests"]) == ["test_2"]
