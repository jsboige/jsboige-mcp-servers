#!/usr/bin/env python3
"""The deploy script installs the declared list, and fails when one is unmet.

roo-extensions#5689: deploy-sk-agent.ps1 installed six packages written by
hand, and only when semantic-kernel was absent, while requirements.txt
declared ten. A seat that deployed that day missed four, and nothing said so
until a PDF arrived.

The behaviour of the state itself (a missing library named, an unreadable
file, extras and ranges, a foreign marker) is covered by
test_dependency_state.py, through sk_agent._dependency_state — the same
function object, since the implementation moved to sk_agent_dependencies and
sk_agent imports it. What is here is what that file does not cover: the
module boundary, the CLI the deploy script calls, and the contract of the
deploy script itself.
"""

import json
import sys
from importlib import metadata
from pathlib import Path

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE))

import sk_agent_dependencies as deps  # noqa: E402

ABSENT = "sk-agent-no-such-distribution"


def _file(tmp_path, *lines):
    path = tmp_path / "requirements.txt"
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return path


def test_the_server_and_the_deploy_script_share_one_implementation():
    """diagnostics() and the deploy read the same state, not two copies."""
    import sk_agent

    assert sk_agent._dependency_state is deps.dependency_state
    assert sk_agent._CORE_DISTRIBUTIONS == deps.CORE_DISTRIBUTIONS


def test_a_requirements_file_carrying_a_byte_order_mark_is_read(tmp_path):
    """A file edited on Windows may start with a BOM; the state must stay
    known instead of falling back to "unknown"."""
    path = tmp_path / "requirements.txt"
    path.write_bytes("\ufeffhttpx>=0.1\n".encode("utf-8"))
    versions, unmet = deps.dependency_state(path)
    assert versions["httpx"] == metadata.version("httpx")
    assert unmet == []


def test_the_cli_exits_1_when_a_library_is_unmet(tmp_path, capsys):
    path = _file(tmp_path, f"{ABSENT}>=1.24")
    assert deps.main(["--requirements", str(path)]) == 1
    out = json.loads(capsys.readouterr().out)
    assert out["dependencies_unmet"] == [
        {"name": ABSENT, "required": ">=1.24", "installed": "NOT INSTALLED"}
    ]


def test_the_cli_exits_0_when_everything_is_satisfied(tmp_path, capsys):
    path = _file(tmp_path, "httpx>=0.1")
    assert deps.main(["--requirements", str(path)]) == 0
    assert json.loads(capsys.readouterr().out)["dependencies_unmet"] == []


def test_the_cli_exits_2_when_the_state_is_unknown(tmp_path, capsys):
    assert deps.main(["--requirements", str(tmp_path / "absent.txt")]) == 2
    assert json.loads(capsys.readouterr().out)["dependencies_unmet"] is None


def test_the_shipped_requirements_file_is_satisfied_by_this_environment():
    """The check the deploy ends on: the file beside the server is satisfied
    here (the CI installs it before running the suite)."""
    _versions, unmet = deps.dependency_state()
    assert unmet == [], f"declared and not satisfied: {unmet}"


def test_the_deploy_script_installs_the_file_and_fails_on_an_unmet_list():
    """Contract on the script: the list comes from the file, the hand-written
    one is gone, and an unmet library stops the deploy."""
    script = (HERE / "deploy-sk-agent.ps1").read_text(encoding="utf-8")
    assert '@("-r", $RequirementsFile)' in script
    assert "sk_agent_dependencies.py" in script
    assert "dependencies_unmet is not empty" in script
    # the list of six packages written by hand
    assert '"semantic-kernel[mcp]>=1.39"' not in script
    assert '"qdrant-client"' not in script
    # the old gate — installed only when semantic-kernel was absent
    assert "skInstalled" not in script
