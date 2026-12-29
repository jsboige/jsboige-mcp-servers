# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Copied verbatim from jsboige/vllm @ 7a09e1caec22441d9402ab25a222206c8905bfe1
# original path: myia_vllm/scripts/adoption/nb_coder/test_nb_coder_kernel_start.py
# Source of truth is THIS tree since the 22/11 cutover (#4781): fix bugs here. The
# jsboige/vllm copy is frozen at the SHA above: never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""Pins for the kernel start retry (20/11).

The MCP server gives a kernel 30 s to answer. The evcxr `rust` kernel's first start of a
session overshoots it while the next one passes, so CoursIA#27133 died at stage 3 with
`kernel-start-failed` after 1,273 s of paid model work. A start without a kernel id is
now retried; the server cleans up the spawned process of a failed start.
"""
import asyncio
import sys
from pathlib import Path

import pytest

pytest.importorskip("mcp")

sys.path.insert(0, str(Path(__file__).resolve().parent))
import nb_coder_driver as nbcd  # noqa: E402

TIMEOUT = {"error": "Failed to start kernel 'rust': Kernel didn't respond in 30 seconds"}


def _fake(monkeypatch, answers):
    calls, sleeps = [], []

    async def fake_pm_call(pm, tool, payload, read_timeout_s=None):
        calls.append((tool, dict(payload)))
        return answers[len(calls) - 1]

    async def fake_sleep(s):
        sleeps.append(s)

    monkeypatch.setattr(nbcd, "pm_call", fake_pm_call)
    monkeypatch.setattr(nbcd, "_kernel_retry_sleep", fake_sleep)
    return calls, sleeps


def test_a_cold_start_timeout_is_retried(monkeypatch, tmp_path, capsys):
    calls, sleeps = _fake(monkeypatch, [TIMEOUT, {"kernel_id": "k-2"}])
    kid = asyncio.run(nbcd.start_kernel(None, "rust", tmp_path))
    assert kid == "k-2"
    assert len(calls) == 2 and sleeps == [nbcd.KERNEL_START_BACKOFF_S]
    # the retry sends the very same request, working dir included
    assert calls[0] == calls[1]
    assert calls[1][1]["working_dir"] == str(tmp_path)
    err = capsys.readouterr().err
    assert "didn't respond in 30 seconds" in err and "started on attempt 2" in err


def test_attempts_are_bounded_and_the_failure_stays_a_failure(monkeypatch, tmp_path):
    calls, sleeps = _fake(monkeypatch, [TIMEOUT] * 10)
    kid = asyncio.run(nbcd.start_kernel(None, "rust", tmp_path))
    assert kid is None
    assert len(calls) == nbcd.KERNEL_START_ATTEMPTS
    assert len(sleeps) == nbcd.KERNEL_START_ATTEMPTS - 1      # no sleep after the last


def test_a_first_start_that_answers_is_not_retried(monkeypatch, tmp_path, capsys):
    calls, sleeps = _fake(monkeypatch, [{"kernel_id": "k-1"}])
    assert asyncio.run(nbcd.start_kernel(None, "python3", tmp_path)) == "k-1"
    assert len(calls) == 1 and sleeps == []
    assert "[kernel]" not in capsys.readouterr().err


def test_an_unparsed_answer_counts_as_a_failed_start(monkeypatch, tmp_path):
    calls, _ = _fake(monkeypatch, [{"raw": "<html>oops</html>"}, {"kernel_id": ""},
                                   {"kernel_id": "k-3"}])
    assert asyncio.run(nbcd.start_kernel(None, "rust", tmp_path)) == "k-3"
    assert len(calls) == 3


# ---------------------------------------------------------------- env override (#1913)
def test_kernel_start_attempts_default_is_the_historical_three(monkeypatch):
    monkeypatch.delenv("NBCODER_KERNEL_START_ATTEMPTS", raising=False)
    assert nbcd._kernel_start_attempts_from_env() == 3


def test_kernel_start_attempts_read_the_env_and_refuse_garbage(monkeypatch):
    monkeypatch.setenv("NBCODER_KERNEL_START_ATTEMPTS", "5")
    assert nbcd._kernel_start_attempts_from_env() == 5
    monkeypatch.setenv("NBCODER_KERNEL_START_ATTEMPTS", "x")
    with pytest.raises(ValueError, match="must be an integer"):
        nbcd._kernel_start_attempts_from_env()
    monkeypatch.setenv("NBCODER_KERNEL_START_ATTEMPTS", "0")
    with pytest.raises(ValueError, match=">= 1"):
        nbcd._kernel_start_attempts_from_env()


def test_the_module_loads_the_overridden_count(monkeypatch):
    # A fresh instance of the driver loaded under the env: the constant itself is overridden
    # (a separate instance, never a reload of the shared module).
    import importlib.util
    monkeypatch.setenv("NBCODER_KERNEL_START_ATTEMPTS", "4")
    spec = importlib.util.spec_from_file_location(
        "nbcd_env_probe", Path(__file__).resolve().parent / "nb_coder_driver.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    assert mod.KERNEL_START_ATTEMPTS == 4


def test_start_kernel_honours_the_overridden_count(monkeypatch, tmp_path):
    calls, sleeps = _fake(monkeypatch, [TIMEOUT] * 10)
    monkeypatch.setattr(nbcd, "KERNEL_START_ATTEMPTS", 2)
    assert asyncio.run(nbcd.start_kernel(None, "rust", tmp_path)) is None
    assert len(calls) == 2 and len(sleeps) == 1


# ------------------------------------------------ host memory: the kernel waits, not the calls
# 22/12, ai-01: ROUGE capped the gate sk-agent reads before every model call. Two running
# grains stood still while the engine served one request, and no rule held their kernels.
WAIT = "NBCODER_KERNEL_MEMORY_WAIT_S"
GATE_ENV = "SWIFT_GATE_MEMORY_VERDICT"


def _levels(monkeypatch, levels):
    probes, sleeps = [], []

    def fake_gate(mode, gate_path=None):
        probes.append(mode)
        return {"verdict": "red", "host_memory": levels[min(len(probes), len(levels)) - 1]}

    async def fake_sleep(s):
        sleeps.append(s)
    monkeypatch.setattr(nbcd, "gate_call", fake_gate)
    monkeypatch.setattr(nbcd, "_memory_sleep", fake_sleep)
    return probes, sleeps


def test_without_the_option_nothing_changes(monkeypatch, tmp_path):
    monkeypatch.delenv(WAIT, raising=False)
    monkeypatch.delenv(GATE_ENV, raising=False)
    probes, _ = _levels(monkeypatch, ["ROUGE"])
    _fake(monkeypatch, [{"kernel_id": "k-1"}])
    assert asyncio.run(nbcd.start_kernel(None, "rust", tmp_path)) == "k-1"
    assert probes == []
    assert GATE_ENV not in nbcd.sk_child_env()


def test_a_kernel_waits_until_the_host_memory_leaves_red(monkeypatch, tmp_path, capsys):
    monkeypatch.setenv(WAIT, "600")
    _, sleeps = _levels(monkeypatch, ["ROUGE", "unmeasured", "ORANGE"])
    calls, _ = _fake(monkeypatch, [{"kernel_id": "k-1"}])
    assert asyncio.run(nbcd.start_kernel(None, "rust", tmp_path)) == "k-1"
    assert sleeps == [nbcd.GATE_WAIT_POLL_S] * 2 and len(calls) == 1
    assert "host memory ROUGE (0/600 s)" in capsys.readouterr().err


def test_a_red_that_outlasts_the_budget_starts_no_kernel(monkeypatch, tmp_path, capsys):
    monkeypatch.setenv(WAIT, "180")
    _, sleeps = _levels(monkeypatch, ["ROUGE"])
    calls, _ = _fake(monkeypatch, [{"kernel_id": "k-1"}])
    assert asyncio.run(nbcd.start_kernel(None, "rust", tmp_path)) is None
    assert calls == [] and sum(sleeps) == 180
    assert "not started: host memory still ROUGE after 180 s" in capsys.readouterr().err


@pytest.mark.parametrize("level", [None, "VERT", "ORANGE"])
def test_any_other_level_holds_nothing_back(monkeypatch, tmp_path, level):
    monkeypatch.setenv(WAIT, "600")
    _, sleeps = _levels(monkeypatch, [level])
    _fake(monkeypatch, [{"kernel_id": "k-1"}])
    assert asyncio.run(nbcd.start_kernel(None, "rust", tmp_path)) == "k-1"
    assert sleeps == []


def test_the_model_calls_no_longer_read_the_memory_verdict(monkeypatch):
    """The option reaches the probe two processes down, an empty value included."""
    import subprocess
    monkeypatch.setenv(WAIT, "600")
    monkeypatch.setenv(GATE_ENV, "C:/state/memory-headroom-gate.json")
    env = nbcd.sk_child_env()
    assert env["SK_AGENT_CONFIG"] == str(nbcd.SK_CONFIG)
    probe = f"import os; print(repr(os.environ.get({GATE_ENV!r}, 'default')))"
    child = f"import subprocess, sys; subprocess.run([sys.executable, '-c', {probe!r}])"
    out = subprocess.run([sys.executable, "-c", child], env=env, capture_output=True,
                         encoding="utf-8", errors="replace")
    assert out.stdout.strip() == "''", out.stderr


@pytest.mark.parametrize("value", ["-1", "1.5", "dix"])
def test_a_bound_that_is_not_a_whole_number_is_refused(monkeypatch, value):
    monkeypatch.setenv(WAIT, value)
    with pytest.raises(ValueError, match=WAIT):
        nbcd.kernel_memory_wait_s()


@pytest.mark.parametrize("levels, answers, cause", [(["ROUGE"], [], "host-memory"),
                                                    (["VERT"], [TIMEOUT] * 10, "start")])
def test_the_trace_tells_a_spent_wait_from_a_broken_kernel(monkeypatch, tmp_path, levels,
                                                           answers, cause):
    monkeypatch.setenv(WAIT, "180")
    _levels(monkeypatch, levels)
    _fake(monkeypatch, answers)
    assert asyncio.run(nbcd.start_kernel(None, "rust", tmp_path)) is None
    rec = {}
    nbcd.kernel_start_failed(rec)
    assert rec == {"verdict": "kernel-start-failed", "kernel_start_cause": cause}


def test_the_wait_reads_the_probe_given_on_the_command_line(monkeypatch, tmp_path):
    """Review of jsboige-mcp-servers#2357: with only --gate, the wait read the bundled probe,
    which reports no memory level, and no kernel was ever held."""
    probe = tmp_path / "seat_gate.py"
    probe.write_text("print('{\"verdict\": \"red\", \"host_memory\": \"ROUGE\"}')", encoding="utf-8")
    monkeypatch.setattr(nbcd, "GATE", nbcd.GATE)          # restored after the test
    monkeypatch.setattr(sys, "argv", ["nb_coder_driver.py", "--issue", "1", "--notebook", "a.ipynb",
                                      "--gate", str(probe), "--repo", ""])
    with pytest.raises(SystemExit):                       # no --repo: main stops after the parse
        nbcd.main()
    monkeypatch.setenv(WAIT, "60")

    async def fake_sleep(s):
        pass
    monkeypatch.setattr(nbcd, "_memory_sleep", fake_sleep)
    assert asyncio.run(nbcd.kernel_memory_wait("rust")) is False


def test_a_probe_without_a_memory_level_is_said(monkeypatch, tmp_path, capsys):
    monkeypatch.setenv(WAIT, "600")
    _levels(monkeypatch, [None])
    _fake(monkeypatch, [{"kernel_id": "k-1"}])
    assert asyncio.run(nbcd.start_kernel(None, "rust", tmp_path)) == "k-1"
    assert "starts unchecked" in capsys.readouterr().err
