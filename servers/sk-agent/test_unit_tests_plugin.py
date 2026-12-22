"""unit_tests_workflow: runner, typed refusals and what reaches the harness.

Offline: the harness home points at a stub ask.py, so no engine and no Docker.
"""

import asyncio
import json
import os
import sys
import types
from pathlib import Path

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import unit_tests_plugin as plugin

ENGINE = {"base_url": "http://127.0.0.1:1/v1", "model": "mini", "api_key": "k-123"}

ECHO = """
import json, os, sys
print("some log line")
print(json.dumps({"ok": True, "argv": sys.argv[1:], "key": os.environ.get("MT_API_KEY"),
                  "stdin": sys.stdin.read()}))
"""


@pytest.fixture
def home(tmp_path, monkeypatch):
    directory = tmp_path / "harness"
    directory.mkdir()
    monkeypatch.setenv("SK_AGENT_UNIT_TESTS_HOME", str(directory))

    def write(source):
        (directory / "ask.py").write_text(source, encoding="utf-8")
        return directory

    return write


def run(repo, path="scripts/tool.py", **kw):
    return asyncio.run(plugin.run_unit_tests_workflow(str(repo), path, **kw))


def test_default_home_is_a_sibling_of_the_module(monkeypatch):
    monkeypatch.delenv("SK_AGENT_UNIT_TESTS_HOME", raising=False)
    assert plugin.harness_home() == Path(plugin.__file__).resolve().parent / "harness" / "unit_tests"


def test_missing_harness_names_the_probed_directory(tmp_path, monkeypatch):
    monkeypatch.setenv("SK_AGENT_UNIT_TESTS_HOME", str(tmp_path))
    out = run(tmp_path)
    assert out["error"] == "unit_tests_harness_unresolved"
    assert str(tmp_path) in out["detail"]


@pytest.mark.parametrize("path", ["", "../x.py", "a/../../x.py", "C:/x.py", "/etc/x.py", "--ref=x"])
def test_path_stays_in_the_repository(home, tmp_path, path):
    home(ECHO)
    assert run(tmp_path, path)["error"] == "unit_tests_bad_params"


@pytest.mark.parametrize("test_dir", ["../t", "/t", "\\t", "D:/t", "--ref=x"])
def test_test_dir_stays_in_the_repository(home, tmp_path, test_dir):
    home(ECHO)
    assert run(tmp_path, test_dir=test_dir)["error"] == "unit_tests_bad_params"


def test_test_dir_reaches_the_harness(home, tmp_path):
    home(ECHO)
    argv = run(tmp_path, test_dir="scripts\\tests")["argv"]
    assert argv[argv.index("--out-dir") + 1] == "scripts/tests"
    assert "--out-dir" not in run(tmp_path)["argv"]


def test_repo_and_ref_are_checked(home, tmp_path):
    home(ECHO)
    assert run(tmp_path / "absent")["error"] == "unit_tests_bad_params"
    assert run(tmp_path, ref="--work=x")["error"] == "unit_tests_bad_params"


def test_key_travels_in_the_environment_and_stdin_is_closed(home, tmp_path):
    home(ECHO)
    out = run(tmp_path, functions=["f", "g"], engine=ENGINE)
    argv = out["argv"]
    assert out["key"] == "k-123" and out["stdin"] == ""
    assert "k-123" not in " ".join(argv)
    assert "--function=f" in argv and "--function=g" in argv
    assert argv[argv.index("--") + 1:] == ["--base-url", ENGINE["base_url"], "--model", "mini",
                                          "--key-env", "MT_API_KEY"]


def test_without_engine_the_seat_settings_apply(home, tmp_path):
    home(ECHO)
    assert "--" not in run(tmp_path)["argv"]


def test_work_directory_is_never_the_one_of_the_server(home, tmp_path):
    home(ECHO)
    argv = run(tmp_path)["argv"]
    assert Path(argv[argv.index("--work") + 1]).is_absolute()
    argv = run(tmp_path, work="D:/w")["argv"]
    assert argv[argv.index("--work") + 1] == "D:/w"


def test_answer_is_returned_even_on_a_failing_exit(home, tmp_path):
    home("import sys\nprint('{\"ok\": false, \"error\": \"nothing\"}')\nsys.exit(1)\n")
    assert run(tmp_path) == {"ok": False, "error": "nothing"}


@pytest.mark.parametrize("source", ["raise SystemExit('boom')", "print('12')", "print('not json')"])
def test_no_answer(home, tmp_path, source):
    home(source)
    assert run(tmp_path)["error"] == "unit_tests_no_answer"


def test_timeout(home, tmp_path):
    home("import time\ntime.sleep(60)\n")
    assert run(tmp_path, timeout=1) == {"error": "unit_tests_timeout", "timeout_s": 1}


def failed(*names):
    return {"ok": True, "to_review": [{"function": "f", "test": n} for n in names],
            "review_prompts": [{"function": "f", "prompt": p} for p in ("p1", "p2")]}


def review(answer, *replies, producer="mini"):
    queue = list(replies)

    async def ask(prompt):
        reply = queue.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return reply

    return asyncio.run(plugin.review_answer(answer, ask, producer))


def test_review_sets_wrong_tests_aside_and_puts_defects_first():
    out = review(
        failed("test_a", "test_b", "test_c", "test_d"),
        {"model_used": "big", "response": "test_a | TEST-WRONG\ntest_b | UNSPECIFIED | nothing | says\nnoise"},
        {"model_used": "big", "response": "`test_c` | **DEFECT** | f(1) returns 2, should return 3"})
    assert [(i["test"], i["verdict"]) for i in out["to_review"]] == [
        ("test_c", "DEFECT"), ("test_b", "UNSPECIFIED"), ("test_d", None)]
    assert out["to_review"][1]["reason"] == "nothing | says"
    assert out["review"] == {"models": ["big"], "failed_tests": 4, "set_aside": 1, "delivered_tests": 0, "renamed": 0}
    assert "review_prompts" not in out


def test_two_functions_may_have_a_test_of_the_same_name():
    answer = {"ok": True, "to_review": [{"function": f, "test": "test_empty"} for f in "gh"],
              "review_prompts": [{"function": f, "prompt": f} for f in "gh"]}
    out = review(answer, {"model_used": "big", "response": "test_empty | TEST-WRONG"},
                 {"model_used": "big", "response": "test_empty | DEFECT | h([]) raises"})
    assert [(i["function"], i["verdict"]) for i in out["to_review"]] == [("h", "DEFECT")]


def delivered(text, *tests):
    return {"ok": True, "text": text, "to_review": [], "review_prompts": [],
            "delivered_prompts": [{"tests": list(tests), "prompt": "read"}]}


def test_false_names_are_corrected_and_recorded_bugs_are_reported():
    text = "def test_a():\n    pass\n\n\ndef test_ab(x):\n    pass\n\n\ndef test_c():\n    test_ab\n"
    out = review(delivered(text, "test_a", "test_ab", "test_c"), {
        "model_used": "big",
        "response": "test_a | NAME | `test_empty_input_returns_none`\ntest_ab | OK\ntest_c | BUG | f(0) returns 1"})
    assert out["text"] == text.replace("def test_a(", "def test_empty_input_returns_none(")
    assert out["to_review"] == [{"test": "test_c", "kind": "delivered", "verdict": "BUG", "reason": "f(0) returns 1"}]
    assert out["review"] == {"models": ["big"], "failed_tests": 0, "set_aside": 0, "delivered_tests": 3, "renamed": 1}
    assert "delivered_prompts" not in out


@pytest.mark.parametrize("name", ["test_b", "check_a", "test_a b", "test_", ""])
def test_a_name_that_is_taken_or_not_a_name_is_ignored(name):
    text = "def test_a():\n    pass\n\n\ndef test_b():\n    pass\n"
    out = review(delivered(text, "test_a", "test_b"), {"model_used": "big", "response": f"test_a | NAME | {name}"})
    assert out["text"] == text and out["review"]["renamed"] == 0


def test_questions_are_asked_together_within_a_limit():
    running, peak = [], []

    async def ask(prompt):
        running.append(prompt)
        peak.append(len(running))
        await asyncio.sleep(0.01)
        running.remove(prompt)
        return {"model_used": "big", "response": ""}

    answer = failed("test_a")
    answer["review_prompts"] = [{"function": "f", "prompt": str(n)} for n in range(8)]
    asyncio.run(plugin.review_answer(answer, ask))
    assert max(peak) == plugin.READERS and len(peak) == 8


def test_a_failed_review_keeps_every_test():
    out = review(failed("test_a"), RuntimeError("engine down"), {"error": "timeout"})
    assert [i["test"] for i in out["to_review"]] == ["test_a"]
    assert len(out["review"]["errors"]) == 2 and out["ok"] is True


def test_the_producer_does_not_read_its_own_tests():
    reply = {"model_used": "mini", "response": "test_a | TEST-WRONG"}
    out = review(failed("test_a"), reply, reply)
    assert [i["verdict"] for i in out["to_review"]] == [None]
    assert out["review"]["models"] == [] and "mini wrote" in out["review"]["errors"][0]


def test_nothing_to_review():
    assert review({"error": "unit_tests_timeout"}) == {"error": "unit_tests_timeout"}


class TestTool:
    """The MCP tool itself: engine taken from the configuration."""

    @pytest.fixture
    def server(self, monkeypatch):
        sk_agent = pytest.importorskip("sk_agent")
        seen = {}

        async def no_manager():
            return None

        async def fake_run(repo, path, functions, ref, engine, timeout, test_dir):
            seen.update(repo=repo, path=path, functions=functions, ref=ref, engine=engine, timeout=timeout,
                        test_dir=test_dir)
            return {"ok": True}

        def entry(**kw):
            fields = dict(enabled=True, base_url="http://hub/v1", base_url_error=None, model_id="served",
                          resolve_api_key=lambda: "k")
            return types.SimpleNamespace(**{**fields, **kw})

        models = {"mini": entry(), "off": entry(enabled=False), "broken": entry(base_url_error="HUB_BASE_URL unset")}
        monkeypatch.setattr(sk_agent, "_get_manager", no_manager)
        monkeypatch.setattr(sk_agent, "_config", types.SimpleNamespace(get_model=models.get))
        monkeypatch.setattr(sk_agent, "run_unit_tests_workflow", fake_run)
        return sk_agent.unit_tests_workflow, seen

    def test_engine_comes_from_the_model_entry(self, server):
        tool, seen = server
        out = json.loads(asyncio.run(tool("D:/r", "a.py", " f, g ,", model="mini", test_dir="t")))
        assert out == {"ok": True} and seen["test_dir"] == "t"
        assert seen["functions"] == ["f", "g"]
        assert seen["engine"] == {"base_url": "http://hub/v1", "model": "served", "api_key": "k"}

    @pytest.mark.parametrize("name", ["off", "broken", "absent"])
    def test_unavailable_model_is_refused(self, server, name):
        tool, seen = server
        out = json.loads(asyncio.run(tool("D:/r", "a.py", model=name)))
        assert out["error"] == "unit_tests_model_unavailable" and not seen

    def test_reviewer_is_called_without_tools_and_can_be_switched_off(self, server, monkeypatch):
        tool, _ = server
        sk_agent = sys.modules["sk_agent"]
        calls = []

        async def fake_run(*args, **kw):
            return failed("test_a")

        async def fake_agent(**kw):
            calls.append(kw)
            return json.dumps({"model_used": "big", "response": "test_a | TEST-WRONG"})

        monkeypatch.setattr(sk_agent, "run_unit_tests_workflow", fake_run)
        monkeypatch.setattr(sk_agent, "call_agent", fake_agent)
        out = json.loads(asyncio.run(tool("D:/r", "a.py", model="mini")))
        assert out["to_review"] == [] and out["review"]["set_aside"] == 1
        assert {c["agent"] for c in calls} == {"analyst"} and calls[0]["mcp_overrides"] == '{"replace": []}'
        calls.clear()
        out = json.loads(asyncio.run(tool("D:/r", "a.py", model="mini", reviewer="")))
        assert not calls and len(out["to_review"]) == 1
