#!/usr/bin/env python3
"""Offline tests: a plugin that did not start in time defers the grain, it does not fail it.

23/12, ai-01:vllm. The host ran at 35 to 42 on 32 threads; `open_terminal` missed its 30 s
handshake on CoursIA#34126 and CoursIA#33744. Both runs ended `stage1-call-failed:
mcp_plugin_unavailable`, a terminal failure, although no model had been called."""
import importlib.util
from pathlib import Path

HERE = Path(__file__).resolve().parent


def _load(name):
    spec = importlib.util.spec_from_file_location(name, HERE / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


d = _load("nb_coder_driver")
S = _load("nb_coder_scheduler")

# The payload of sk_agent.McpPluginUnavailableError, as measured on both grains.
SLOW = {"error": "mcp_plugin_unavailable", "agent_id": "notebook-coder-spec",
        "mcp_id": "open_terminal", "reason": "handshake_timeout", "retryable": True,
        "retry_after_s": 299.9}


def test_a_slow_plugin_defers():
    v = d.defer_refusal(SLOW, probe=lambda: True)
    assert v == "deferred-by-mcp-plugin: open_terminal handshake_timeout"
    assert v.startswith(S.DEFERRED_VERDICT_PREFIXES)
    assert S.MCP_PLUGIN_VERDICT == d.MCP_PLUGIN_VERDICT


def test_a_plugin_that_waiting_cannot_cure_still_fails():
    env = {**SLOW, "reason": "not_configured", "retryable": False}
    assert d.defer_refusal(env, probe=lambda: True) == ""
    assert "mcp_plugin_unavailable" in d.call_failure(env)


def test_the_verifier_trace_carries_the_error_word_alone():
    assert d.mcp_plugin_refusal({"error": "mcp_plugin_unavailable"}) == "deferred-by-mcp-plugin: unnamed"


def test_other_errors_are_not_read():
    for err in ("", None, "mcp_unavailable_in_runtime", "mcp_config_rejected",
                "RuntimeError: mcp_plugin_unavailable was mentioned"):
        assert d.mcp_plugin_refusal({"error": err}) == ""


def test_a_grain_gives_its_plugins_more_time(monkeypatch):
    monkeypatch.delenv("SK_AGENT_MCP_CONNECT_TIMEOUT_S", raising=False)
    assert d.sk_child_env()["SK_AGENT_MCP_CONNECT_TIMEOUT_S"] == "120"
    monkeypatch.setenv("SK_AGENT_MCP_CONNECT_TIMEOUT_S", "45")
    assert d.sk_child_env()["SK_AGENT_MCP_CONNECT_TIMEOUT_S"] == "45"
