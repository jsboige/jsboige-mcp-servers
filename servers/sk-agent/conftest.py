"""Shared pytest setup for sk-agent tests."""

import os
import tempfile

# The only modules pytest must NOT collect.  Each one is a live script, not a
# unit test: it drives a real server or a real LLM endpoint, so running it in
# CI is at best slow and at worst a hard failure.  They are named here, and
# only here, so that the CI selection cannot rot into a hand-kept list: a new
# test file is picked up by pytest's own discovery without touching any
# workflow.
#
# One reason per line.  `test_ci_selection.py` reads this mapping and fails if
# a reason is missing, if an entry names a file that does not exist, or if a
# unit test is caught in the net.
COLLECT_IGNORE_REASONS = {
    "test_agent_simple.py": (
        "live script: calls call_agent('analyst', ...) against a real LLM endpoint"
    ),
    "test_call_agent.py": (
        "live script: spawns a subprocess against a real sk-agent (hardcoded local "
        "path) and runs it at import time"
    ),
    "test_sk_agent_functional.py": (
        "live script: functional suite against real model endpoints (network, API keys)"
    ),
    "test_skagent_mcp.py": (
        "live script: spawns a subprocess that talks to sk-agent over MCP stdio"
    ),
}

collect_ignore = list(COLLECT_IGNORE_REASONS)


def pytest_configure(config):
    # Tests that call real tools would otherwise append to the developer's
    # usage log (%LOCALAPPDATA%/sk-agent/usage.jsonl) and inflate the counter
    # the telemetry exists to measure.  Set before sk_agent is imported, since
    # USAGE_LOG is resolved at import time.
    os.environ["SK_AGENT_USAGE_LOG"] = os.path.join(
        tempfile.mkdtemp(prefix="sk-agent-tests-"), "usage.jsonl"
    )
