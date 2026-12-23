"""Guard: sync_from_template.py must not degrade silently to template placeholders.

Thread 27/09 (po-2026 medium-key incident): a resync ran with no matching local key,
the written config kept the template `YOUR_*` placeholder in api_key, the warning
drowned in stdout and the script exited 0 — the server then 401'd at runtime. The
contract under test: missing keys still WRITE the file (no refusal — that would break
the resync flow) but emit a loud stderr banner and exit non-zero.

The bench copies the REAL script into a tmp dir with fixture template/local configs
(paths inside the script are Path(__file__).parent-based) and runs it via subprocess.
"""

import json
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

SK_AGENT_DIR = Path(__file__).resolve().parent
SCRIPT_NAME = "sync_from_template.py"

TEMPLATE = {
    "models": [
        {
            "id": "glm-5.3",
            "base_url": "${HUB_BASE_URL}",
            "api_key": "YOUR_HUB_CLIENT_KEY_HERE",
            "api_key_env": "ZAI_API_KEY",
        },
        {
            "id": "swift-1.5-27b",
            "base_url": "https://api.medium.text-generation-webui.myia.io/v1",
            "api_key": "YOUR_MEDIUM_API_KEY_HERE",
        },
    ],
    "agents": [],
    "conversations": [],
    "mcps": [],
}

LOCAL_HEALTHY = {
    "models": [
        {
            "id": "glm-5.3-local",
            "base_url": "${HUB_BASE_URL}",
            "api_key": "sk-hub-real-key",
        },
        {
            "id": "swift-1.5-27b-local",
            "base_url": "https://api.medium.text-generation-webui.myia.io/v1",
            "api_key": "sk-medium-real-key",
        },
    ],
    "agents": [],
    "conversations": [],
    "mcps": [],
}

LOCAL_NO_MEDIUM = {
    "models": [
        {
            "id": "glm-5.3-local",
            "base_url": "${HUB_BASE_URL}",
            "api_key": "sk-hub-real-key",
        },
    ],
    "agents": [],
    "conversations": [],
    "mcps": [],
}


def _run_sync(tmp_path, local, extra_args=(), template=TEMPLATE, dotenv=None):
    """Copy the real script + fixtures into tmp, run it, return (proc, config_path)."""
    shutil.copy2(SK_AGENT_DIR / SCRIPT_NAME, tmp_path / SCRIPT_NAME)
    # #5673: sync_from_template imports the seat .env reader from its own dir.
    shutil.copy2(SK_AGENT_DIR / "sk_agent_dotenv.py", tmp_path / "sk_agent_dotenv.py")
    (tmp_path / "sk_agent_config.template.json").write_text(
        json.dumps(template, indent=2), encoding="utf-8"
    )
    if dotenv is not None:
        (tmp_path / ".env").write_text(dotenv, encoding="utf-8")
    config_path = tmp_path / "sk_agent_config.json"
    config_path.write_text(json.dumps(local, indent=2), encoding="utf-8")
    proc = subprocess.run(
        [sys.executable, str(tmp_path / SCRIPT_NAME), *extra_args],
        capture_output=True,
        text=True, encoding="utf-8", errors="replace",
        cwd=tmp_path,
    )
    return proc, config_path


def test_missing_key_writes_file_but_exits_nonzero_with_stderr_banner():
    with tempfile.TemporaryDirectory() as td:
        proc, config_path = _run_sync(Path(td), LOCAL_NO_MEDIUM)
        assert proc.returncode == 1, (
            f"degraded sync must exit 1 — got {proc.returncode} "
            f"(stdout={proc.stdout!r}, stderr={proc.stderr!r})"
        )
        assert "MISSING API KEYS" in proc.stderr, f"no banner on stderr: {proc.stderr!r}"
        assert "swift-1.5-27b" in proc.stderr, (
            f"banner must name the degraded model: {proc.stderr!r}"
        )
        # The file IS written (no refusal) — placeholder left visible for hand-fixing.
        written = json.loads(config_path.read_text(encoding="utf-8"))
        by_id = {m["id"]: m for m in written["models"]}
        assert by_id["swift-1.5-27b"]["api_key"] == "YOUR_MEDIUM_API_KEY_HERE"
        # The healthy model still got its key injected.
        assert by_id["glm-5.3"]["api_key"] == "sk-hub-real-key"
        # Backup of the previous local config exists.
        assert (config_path.with_suffix(".json.bak")).exists()


def test_missing_key_hint_cites_api_key_env_when_present():
    with tempfile.TemporaryDirectory() as td:
        local = {
            "models": [
                {
                    "id": "medium-only",
                    "base_url": "https://api.medium.text-generation-webui.myia.io/v1",
                    "api_key": "sk-medium-real-key",
                }
            ],
            "agents": [],
            "conversations": [],
            "mcps": [],
        }
        proc, _ = _run_sync(Path(td), local)
        assert proc.returncode == 1
        # glm-5.3 carries api_key_env=ZAI_API_KEY in the template — the banner must
        # cite it so the operator knows which var to provision.
        assert "ZAI_API_KEY" in proc.stderr, f"hint missing: {proc.stderr!r}"
        assert "glm-5.3" in proc.stderr


def test_healthy_sync_exits_zero_without_banner():
    with tempfile.TemporaryDirectory() as td:
        proc, config_path = _run_sync(Path(td), LOCAL_HEALTHY)
        assert proc.returncode == 0, (
            f"healthy sync must exit 0 — stderr={proc.stderr!r}"
        )
        assert "MISSING API KEYS" not in proc.stderr
        written = json.loads(config_path.read_text(encoding="utf-8"))
        by_id = {m["id"]: m for m in written["models"]}
        assert by_id["glm-5.3"]["api_key"] == "sk-hub-real-key"
        assert by_id["swift-1.5-27b"]["api_key"] == "sk-medium-real-key"


def test_same_id_local_model_keeps_local_endpoint():
    """#3411 web2 cell: off-LAN seat, same model id, different base_url.

    web2 (VPS) serves glm-5.3 from https://models.myia.io/v1 with a real key;
    the template points at the fleet hub via the `${HUB_BASE_URL}` runtime
    placeholder (#4814). The old matcher only
    paired by base_url, so the key stayed a placeholder (exit 1) AND a
    successful sync would have regressed the URL to one unreachable from
    that seat. Same-id + real local key must take key, base_url AND enabled
    from local, exit 0, and say so on stderr — never silently.
    """
    local = {
        "models": [
            {
                "id": "glm-5.3",
                "base_url": "https://models.myia.io/v1",
                "api_key": "sk-glm-real-key",
                "enabled": False,
            },
            {
                "id": "swift-1.5-27b-local",
                "base_url": "https://api.medium.text-generation-webui.myia.io/v1",
                "api_key": "sk-medium-real-key",
            },
        ],
        "agents": [],
        "conversations": [],
        "mcps": [],
    }
    with tempfile.TemporaryDirectory() as td:
        proc, config_path = _run_sync(Path(td), local)
        assert proc.returncode == 0, (
            f"same-id key must inject — stderr={proc.stderr!r}"
        )
        assert "MISSING API KEYS" not in proc.stderr
        written = json.loads(config_path.read_text(encoding="utf-8"))
        by_id = {m["id"]: m for m in written["models"]}
        glm = by_id["glm-5.3"]
        assert glm["api_key"] == "sk-glm-real-key", "id-direct key injection"
        assert glm["base_url"] == "https://models.myia.io/v1", (
            "off-LAN seat endpoint must NOT regress to the template LAN URL"
        )
        assert glm["enabled"] is False, "local enabled flag is the seat's reality"
        # The divergence is visible next to the report, not silent.
        assert "PRESERVED LOCAL ENDPOINTS" in proc.stderr, (
            f"preserved-endpoint note missing: {proc.stderr!r}"
        )
        assert "glm-5.3" in proc.stderr
        # Sibling models unaffected: URL matching still serves the medium key.
        assert by_id["swift-1.5-27b"]["api_key"] == "sk-medium-real-key"
        # Review note (ai-01): banner carries ids and field names only —
        # no endpoint values on stderr.
        assert "models.myia.io" not in proc.stderr
        assert "HUB_BASE_URL" not in proc.stderr


# --- Declared successor (renamed id) key/endpoint inheritance (ms#1421) --
# "medium-alias-retired" is a synthetic predecessor id (test artifact,
# #3401): the real retired aliases left the template, but step 4 only
# fires on a DISTINCT id — a self-referential succeeds is short-circuited
# by the same-id step 0 and proves nothing.

TEMPLATE_WITH_SUCCESSOR = {
    "models": [
        {
            "id": "glm-5.3",
            "base_url": "${HUB_BASE_URL}",
            "api_key": "YOUR_HUB_CLIENT_KEY_HERE",
            "api_key_env": "ZAI_API_KEY",
        },
        {
            "id": "swift-1.5-27b",
            "base_url": "https://api.medium.text-generation-webui.myia.io/v1",
            "api_key": "YOUR_MEDIUM_API_KEY_HERE",
            "succeeds": "medium-alias-retired",
        },
        {
            "id": "medium-alias-retired",
            "base_url": "https://api.medium.text-generation-webui.myia.io/v1",
            "api_key": "YOUR_MEDIUM_API_KEY_HERE",
        },
    ],
    "agents": [],
    "conversations": [],
    "mcps": [],
}

# ai-01-shaped seat (ms#1421 review): the local medium endpoint diverges from
# the template (docker-network URL) and only the OLD id exists locally.
LOCAL_DIVERGENT_ALIAS = {
    "models": [
        {
            "id": "glm-5.3-local",
            "base_url": "${HUB_BASE_URL}",
            "api_key": "sk-hub-real-key",
        },
        {
            "id": "medium-alias-retired",
            "base_url": "http://host.docker.internal:5002/v1",
            "api_key": "sk-medium-real-key",
        },
    ],
    "agents": [],
    "conversations": [],
    "mcps": [],
}


def test_new_id_succeeding_alias_inherits_key_and_divergent_base_url():
    """ms#1421 blocker: a renamed id on a seat whose local medium base_url
    diverges from the template. Steps 0-3 all miss (new id, different URL,
    no api_key_env) — without the successor step the renamed id deploys
    keyless AND against a URL the seat may not even reach."""
    with tempfile.TemporaryDirectory() as td:
        proc, config_path = _run_sync(
            Path(td), LOCAL_DIVERGENT_ALIAS, template=TEMPLATE_WITH_SUCCESSOR
        )
        assert proc.returncode == 0, (
            f"successor must inherit a key — stderr={proc.stderr!r}"
        )
        assert "MISSING API KEYS" not in proc.stderr
        written = json.loads(config_path.read_text(encoding="utf-8"))
        by_id = {m["id"]: m for m in written["models"]}
        swift = by_id["swift-1.5-27b"]
        assert swift["api_key"] == "sk-medium-real-key", (
            "renamed id must inherit the local alias key"
        )
        assert swift["base_url"] == "http://host.docker.internal:5002/v1", (
            "renamed id must inherit the alias's local endpoint, not the template URL"
        )
        # The alias itself keeps its own key + endpoint via the same-id path.
        alias = by_id["medium-alias-retired"]
        assert alias["api_key"] == "sk-medium-real-key"
        assert alias["base_url"] == "http://host.docker.internal:5002/v1"
        # Sibling model unaffected (exact URL match still serves the hub key).
        assert by_id["glm-5.3"]["api_key"] == "sk-hub-real-key"
        # Visibility: the inheritance is announced — ids and field names
        # only, no endpoint values on stderr.
        assert "PRESERVED LOCAL ENDPOINTS" in proc.stderr
        assert "swift-1.5-27b" in proc.stderr
        assert "medium-alias-retired" in proc.stderr
        assert "host.docker.internal" not in proc.stderr


def test_dry_run_divergent_seat_lists_no_missing_keys_for_successor():
    """Review exit criterion (ms#1421): --dry-run against a diverging
    config no longer lists the renamed id under MISSING-KEYS."""
    with tempfile.TemporaryDirectory() as td:
        proc, config_path = _run_sync(
            Path(td),
            LOCAL_DIVERGENT_ALIAS,
            extra_args=("--dry-run",),
            template=TEMPLATE_WITH_SUCCESSOR,
        )
        assert proc.returncode == 0, (
            f"dry-run on divergent seat must exit 0 — stderr={proc.stderr!r}"
        )
        assert "[DRY RUN]" in proc.stdout
        assert "MISSING API KEYS" not in proc.stderr
        # Dry-run leaves the local config untouched.
        assert json.loads(config_path.read_text(encoding="utf-8")) == LOCAL_DIVERGENT_ALIAS


def test_successor_without_local_alias_still_fails_loud():
    """No local alias to inherit from (fresh seat, or alias already removed
    locally): the successor step must not mask the missing-key guard."""
    with tempfile.TemporaryDirectory() as td:
        proc, _ = _run_sync(
            Path(td), LOCAL_NO_MEDIUM, template=TEMPLATE_WITH_SUCCESSOR
        )
        assert proc.returncode == 1
        assert "MISSING API KEYS" in proc.stderr
        assert "swift-1.5-27b" in proc.stderr


# --- Local-only agent preservation (#3411, ai-01 spec c.6105550181) ------

LOCAL_WITH_AUDITOR = {
    "models": [
        {
            "id": "glm-5.3-local",
            "base_url": "${HUB_BASE_URL}",
            "api_key": "sk-hub-real-key",
        },
        {
            "id": "swift-1.5-27b-local",
            "base_url": "https://api.medium.text-generation-webui.myia.io/v1",
            "api_key": "sk-medium-real-key",
        },
        # Template-absent model referenced ONLY by the local-only agent.
        {
            "id": "swift-1.5-27b-audit",
            "base_url": "https://api.medium.text-generation-webui.myia.io/v1",
            "api_key": "sk-audit-real-key",
            "request_timeout_s": 600,
        },
    ],
    "agents": [
        {
            "id": "notebook-auditor",
            "description": "seat-local campaign agent",
            "model": "swift-1.5-27b-audit",
            "system_prompt": "audit notebooks",
            "mcps": ["desktop_commander", "jupyter_papermill"],
            "memory": {"enabled": False},
        },
        {
            "id": "mini-assistant",
            "description": "stopgap",
            "model": "glm-5.3-local",  # resolves via URL-matched template model
            "system_prompt": "x",
            "mcps": [],
            "memory": {"enabled": False},
        },
    ],
    "conversations": [],
    "mcps": [
        {"id": "desktop_commander", "command": "python", "args": ["-m", "dc"]},
        {"id": "jupyter_papermill", "command": "python", "args": ["-m", "jp"]},
    ],
}


def _agents_of(config):
    return {a["id"] for a in config["agents"]}


def test_local_only_agent_preserved_with_dependencies():
    """ai-01's notebook-auditor case: a live-caller seat-local agent must
    survive a sync, together with the model and MCP entries the template
    does not carry. Ids on stderr only, never values."""
    with tempfile.TemporaryDirectory() as td:
        proc, config_path = _run_sync(Path(td), LOCAL_WITH_AUDITOR)
        assert proc.returncode == 0, f"stderr={proc.stderr!r}"
        written = json.loads(config_path.read_text(encoding="utf-8"))
        assert "notebook-auditor" in _agents_of(written), "local-only agent deleted"
        assert "mini-assistant" in _agents_of(written)
        model_ids = {m["id"] for m in written["models"]}
        assert "swift-1.5-27b-audit" in model_ids, "template-absent model dropped"
        mcp_ids = {m["id"] for m in written["mcps"]}
        assert {"desktop_commander", "jupyter_papermill"} <= mcp_ids
        # The preserved model entry came verbatim (budget field intact).
        audit_model = next(m for m in written["models"] if m["id"] == "swift-1.5-27b-audit")
        assert audit_model["request_timeout_s"] == 600
        # Visibility: ids only on stderr.
        assert "PRESERVED LOCAL-ONLY AGENTS" in proc.stderr
        assert "notebook-auditor" in proc.stderr
        assert "model:swift-1.5-27b-audit" in proc.stderr
        assert "mcp:desktop_commander" in proc.stderr
        # No endpoint/command values leak in the banner (ids and field names only).
        assert "api.medium.text-generation-webui" not in proc.stderr


def test_prune_local_drops_agent_and_orphaned_dependencies():
    """Retirement is a written gesture: --prune-local mini-assistant drops
    that agent; deps are collected from SURVIVING agents only."""
    with tempfile.TemporaryDirectory() as td:
        proc, config_path = _run_sync(
            Path(td), LOCAL_WITH_AUDITOR, extra_args=("--prune-local", "mini-assistant")
        )
        assert proc.returncode == 0, f"stderr={proc.stderr!r}"
        written = json.loads(config_path.read_text(encoding="utf-8"))
        agents = _agents_of(written)
        assert "mini-assistant" not in agents, "pruned agent must be gone"
        assert "notebook-auditor" in agents, "survivor must stay"
        # notebook-auditor's deps survive; glm-5.3 (template model) unaffected.
        model_ids = {m["id"] for m in written["models"]}
        assert "swift-1.5-27b-audit" in model_ids
        assert "glm-5.3" in model_ids
        # The report shows the removal; stderr names the prune.
        assert "mini-assistant" in proc.stdout  # sync report Removed line
        assert "Pruned via --prune-local" in proc.stderr


def test_prune_local_lone_agent_takes_its_unique_deps_down():
    """Pruning the only agent that references a template-absent model/MCP
    removes those deps too — no orphans left behind."""
    with tempfile.TemporaryDirectory() as td:
        proc, config_path = _run_sync(
            Path(td), LOCAL_WITH_AUDITOR, extra_args=("--prune-local", "notebook-auditor")
        )
        assert proc.returncode == 0, f"stderr={proc.stderr!r}"
        written = json.loads(config_path.read_text(encoding="utf-8"))
        assert "notebook-auditor" not in _agents_of(written)
        model_ids = {m["id"] for m in written["models"]}
        assert "swift-1.5-27b-audit" not in model_ids, "orphan model kept"
        mcp_ids = {m["id"] for m in written["mcps"]}
        assert "desktop_commander" not in mcp_ids, "orphan mcp kept"
        assert "jupyter_papermill" not in mcp_ids
        # mini-assistant (the other local-only agent) still preserved.
        assert "mini-assistant" in _agents_of(written)


def test_dry_run_degraded_exits_nonzero_and_writes_nothing():
    with tempfile.TemporaryDirectory() as td:
        before = json.dumps(LOCAL_NO_MEDIUM, sort_keys=True)
        proc, config_path = _run_sync(Path(td), LOCAL_NO_MEDIUM, extra_args=("--dry-run",))
        assert proc.returncode == 1, (
            f"dry-run degraded must exit 1 (pre-check tool) — got {proc.returncode}"
        )
        assert "[DRY RUN]" in proc.stdout
        # Dry-run leaves the local config untouched.
        after = json.dumps(
            json.loads(config_path.read_text(encoding="utf-8")), sort_keys=True
        )
        assert after == before, "dry-run must not rewrite the local config"
        assert not config_path.with_suffix(".json.bak").exists()


def test_missing_local_config_exits_nonzero_with_error():
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        shutil.copy2(SK_AGENT_DIR / SCRIPT_NAME, tmp / SCRIPT_NAME)
        shutil.copy2(SK_AGENT_DIR / "sk_agent_dotenv.py", tmp / "sk_agent_dotenv.py")
        (tmp / "sk_agent_config.template.json").write_text(
            json.dumps(TEMPLATE), encoding="utf-8"
        )
        # No sk_agent_config.json at all.
        proc = subprocess.run(
            [sys.executable, str(tmp / SCRIPT_NAME)],
            capture_output=True,
            text=True, encoding="utf-8", errors="replace",
            cwd=tmp,
        )
        assert proc.returncode == 1
        assert "not found" in proc.stdout


# --- #4085: MCP install-path placeholders -----------------------------------
# The template ships the sk_agent self-inclusion declaration with symbolic
# install paths (VENV_PATH/Scripts/python.exe, INSTALLATION_PATH/sk_agent.py).
# A sync that let them through verbatim left every seat's sk_agent tool dead
# at spawn (c.218 dogfood). The sync must derive the real paths from its own
# location and REFUSE any placeholder that survives the rewrite.


def _template_with_placeholder_mcp():
    template = json.loads(json.dumps(TEMPLATE))
    template["mcps"] = [
        {
            "id": "sk_agent",
            "command": "VENV_PATH/Scripts/python.exe",
            "args": ["INSTALLATION_PATH/sk_agent.py"],
            "env": {"SK_AGENT_HOME": "INSTALLATION_PATH"},
        }
    ]
    return template


def test_mcp_path_placeholders_rewritten_to_script_dir_paths():
    template = _template_with_placeholder_mcp()
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        proc, config_path = _run_sync(tmp, LOCAL_HEALTHY, template=template)
        assert proc.returncode == 0, (
            f"placeholder rewrite must keep the sync healthy — stderr={proc.stderr!r}"
        )
        written = json.loads(config_path.read_text(encoding="utf-8"))
        mcp = next(m for m in written["mcps"] if m["id"] == "sk_agent")
        assert mcp["command"] == f"{tmp / 'venv'}/Scripts/python.exe", mcp["command"]
        assert mcp["args"] == [f"{tmp}/sk_agent.py"], mcp["args"]
        assert mcp["env"] == {"SK_AGENT_HOME": str(tmp)}, mcp["env"]
        # No residual and no refusal banner.
        assert "UNREPLACED MCP PATH PLACEHOLDERS" not in proc.stderr


def test_residual_placeholder_in_untouched_mcp_field_refused():
    # The rewriter covers command/args/env; a placeholder reaching any OTHER
    # field of an MCP declaration must trip the tripwire, not ship silently.
    template = _template_with_placeholder_mcp()
    template["mcps"][0]["cwd"] = "INSTALLATION_PATH/subdir"
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        proc, config_path = _run_sync(tmp, LOCAL_HEALTHY, template=template)
        assert proc.returncode == 1, (
            f"residual placeholder must exit 1 — got {proc.returncode}"
        )
        assert "UNREPLACED MCP PATH PLACEHOLDERS" in proc.stderr, proc.stderr
        assert "sk_agent" in proc.stderr
        # File still written (hand-fixable), and the KNOWN fields were still
        # rewritten — only the untouched field keeps its placeholder.
        written = json.loads(config_path.read_text(encoding="utf-8"))
        mcp = next(m for m in written["mcps"] if m["id"] == "sk_agent")
        assert "VENV_PATH" not in mcp["command"]
        assert "INSTALLATION_PATH" not in mcp["args"][0]
        assert mcp["cwd"] == "INSTALLATION_PATH/subdir"


def test_markitdown_mcp_declares_dedicated_venv_path():
    # #3411: the bare "markitdown-mcp" command resolved nowhere (not on PATH,
    # not in the venv, not in requirements) — 6 agents silently lost the tool.
    # The fix pins a dedicated venv: markitdown-mcp needs mcp>=2.1.1 while the
    # main venv stays under mcp<2 (sk_agent.py uses the mcp 1.x API,
    # mcp.server.fastmcp, removed in 2.x). Guard both halves:
    # the shipped declaration AND the provisioning pin that builds the venv.
    template = json.loads(
        (SK_AGENT_DIR / "sk_agent_config.template.json").read_text(encoding="utf-8")
    )
    mcp = next(m for m in template["mcps"] if m["id"] == "markitdown")
    assert mcp["command"] == (
        "INSTALLATION_PATH/venv-markitdown/Scripts/markitdown-mcp.exe"
    ), mcp["command"]
    pin = (SK_AGENT_DIR / "requirements-markitdown.txt").read_text(encoding="utf-8")
    assert "markitdown-mcp==0.0.1a7" in pin, pin


# --- #1748: api_key_env survives the sync on the same-id path ----------------
# po-2028 incident 10/11 15:49:45: the seat carried seat-local api_key_env
# bindings on swift/qwen models (ms#1723 env-first key resolution — the seat's
# literal api_key values are decoys that never authenticate). The template
# does not declare api_key_env on those ids, so inject_keys_into_template,
# which rebuilds each model from deepcopy(template), dropped the binding on
# the same-id path (it copied api_key/base_url/enabled only). Runtime key
# resolution fell back to the literal decoy and 20 benchmark cells went 401
# (pre-sync .bak, written at 15:49:45 by the sync itself, still carried the
# bindings — the sync is the writer that removed them).

LOCAL_WITH_ENV_BINDINGS = {
    "models": [
        {
            # Same id as a template model WITHOUT api_key_env: the seat-local
            # binding must survive the rebuild.
            "id": "swift-1.5-27b",
            "base_url": "https://api.medium.text-generation-webui.myia.io/v1",
            "api_key": "sk-medium-real-key",
            "api_key_env": "VLLM_API_KEY_MEDIUM",
        },
        {
            # Same id as a template model WITH api_key_env=ZAI_API_KEY: the
            # seat overrides the env var name — local wins.
            "id": "glm-5.3",
            "base_url": "${HUB_BASE_URL}",
            "api_key": "sk-glm-real-key",
            "api_key_env": "ZAI_API_KEY_SEAT",
        },
    ],
    "agents": [],
    "conversations": [],
    "mcps": [],
}


def test_same_id_local_api_key_env_binding_survives_sync():
    """The 15:49:45 incident, replayed: a seat-local api_key_env must carry
    over the template rebuild with the key/base_url/enabled — not doing so
    silently downgrades the model to its decoy literal api_key."""
    with tempfile.TemporaryDirectory() as td:
        proc, config_path = _run_sync(Path(td), LOCAL_WITH_ENV_BINDINGS)
        assert proc.returncode == 0, (
            f"env-binding sync must stay healthy — stderr={proc.stderr!r}"
        )
        assert "MISSING API KEYS" not in proc.stderr
        written = json.loads(config_path.read_text(encoding="utf-8"))
        by_id = {m["id"]: m for m in written["models"]}
        qwen = by_id["swift-1.5-27b"]
        assert qwen["api_key_env"] == "VLLM_API_KEY_MEDIUM", (
            "seat-local api_key_env on a template id without one was dropped "
            f"(model={qwen!r})"
        )
        assert qwen["api_key"] == "sk-medium-real-key"
        glm = by_id["glm-5.3"]
        assert glm["api_key_env"] == "ZAI_API_KEY_SEAT", (
            "seat-local api_key_env must override the template binding "
            f"(model={glm!r})"
        )
        assert glm["api_key"] == "sk-glm-real-key"


def test_template_api_key_env_survives_when_local_has_none():
    """Mirror guard: a local same-id entry WITHOUT api_key_env must not blank
    the template's binding — deepcopy carries it and the fix must not remove
    what it did not replace."""
    local = {
        "models": [
            {
                "id": "glm-5.3",  # same id, real key, NO api_key_env locally
                "base_url": "${HUB_BASE_URL}",
                "api_key": "sk-glm-real-key",
            },
            {
                "id": "swift-1.5-27b-local",
                "base_url": "https://api.medium.text-generation-webui.myia.io/v1",
                "api_key": "sk-medium-real-key",
            },
        ],
        "agents": [],
        "conversations": [],
        "mcps": [],
    }
    with tempfile.TemporaryDirectory() as td:
        proc, config_path = _run_sync(Path(td), local)
        assert proc.returncode == 0, f"stderr={proc.stderr!r}"
        written = json.loads(config_path.read_text(encoding="utf-8"))
        by_id = {m["id"]: m for m in written["models"]}
        glm = by_id["glm-5.3"]
        assert glm["api_key"] == "sk-glm-real-key"
        assert glm["api_key_env"] == "ZAI_API_KEY", glm


def test_env_binding_survives_when_literal_key_is_placeholder():
    """The full po-2028 qwen shape: env-first seats carry their ONLY key
    material in api_key_env while the local literal api_key stays a YOUR_*
    placeholder — such models never enter the same-id lookup (real key
    required), so the binding must survive via its own path. The missing-key
    guard still fires (loud contract — the literal IS a placeholder, and the
    banner hint names the env var to provision), but the written config keeps
    the binding so runtime env-first resolution authenticates."""
    local = {
        "models": [
            {
                "id": "swift-1.5-27b",  # same id as template, PLACEHOLDER literal
                "base_url": "https://api.medium.text-generation-webui.myia.io/v1",
                "api_key": "YOUR_MEDIUM_API_KEY_HERE",
                "api_key_env": "VLLM_API_KEY_MEDIUM",
            },
            {
                "id": "glm-5.3-local",
                "base_url": "${HUB_BASE_URL}",
                "api_key": "sk-hub-real-key",
            },
        ],
        "agents": [],
        "conversations": [],
        "mcps": [],
    }
    with tempfile.TemporaryDirectory() as td:
        proc, config_path = _run_sync(Path(td), local)
        # Loud contract: the placeholder literal is reported, non-zero exit.
        assert proc.returncode == 1
        assert "MISSING API KEYS" in proc.stderr
        assert "VLLM_API_KEY_MEDIUM" in proc.stderr, (
            f"banner must hint the env var to provision: {proc.stderr!r}"
        )
        written = json.loads(config_path.read_text(encoding="utf-8"))
        qwen = next(m for m in written["models"] if m["id"] == "swift-1.5-27b")
        assert qwen["api_key_env"] == "VLLM_API_KEY_MEDIUM", (
            "the incident regression: placeholder-literal env-bound model lost "
            f"its api_key_env in the rebuild (model={qwen!r})"
        )
        assert qwen["api_key"] == "YOUR_MEDIUM_API_KEY_HERE"


# --- #3401 étape 5: role aliases on the hub, option-B seats ------------------
#
# The template names the local medium by ROLE (hub aliases local-coding /
# local-fast, `${HUB_BASE_URL}` + ZAI_API_KEY). Two sync consequences:
#   - such an entry is new to most seats: no same-id local entry, no literal
#     endpoint to match — its key comes from the api_key_env binding it shares
#     with the seat's hub models (step 5);
#   - an option-B seat keeps the template entry id `swift-1.5-27b` while its
#     model_id points at the alias: that local entry is ANOTHER route, and the
#     template's direct fallback must not inherit its endpoint, key or binding.

TEMPLATE_WITH_ROLE_ALIAS = {
    "models": [
        {
            "id": "glm-5.3",
            "base_url": "${HUB_BASE_URL}",
            "api_key": "YOUR_HUB_CLIENT_KEY_HERE",
            "api_key_env": "ZAI_API_KEY",
            "model_id": "glm-5.3",
        },
        {
            "id": "local-coding",
            "base_url": "${HUB_BASE_URL}",
            "api_key": "YOUR_HUB_CLIENT_KEY_HERE",
            "api_key_env": "ZAI_API_KEY",
            "model_id": "local-coding",
        },
    ],
    "agents": [],
    "conversations": [],
    "mcps": [],
}

# web2-shaped seat: literal hub endpoint, the hub client key on glm-5.3 under
# the same env binding, and the medium reached under the template entry id.
LOCAL_OPTION_B_SEAT = {
    "models": [
        {
            "id": "glm-5.3",
            "base_url": "https://models.myia.io/v1",
            "api_key": "sk-hub-real-key",
            "api_key_env": "ZAI_API_KEY",
            "model_id": "glm-5.3",
        },
        {
            # Template entry id kept, wire id re-pointed onto the hub alias.
            "id": "swift-1.5-27b",
            "base_url": "https://models.myia.io/v1",
            "api_key": "sk-hub-real-key",
            "api_key_env": "ZAI_API_KEY",
            "model_id": "local-coding",
        },
        {
            # The seat's pre-rename direct entry (medium endpoint, medium key).
            "id": "qwen3.6-35b-a3b",
            "base_url": "https://api.medium.text-generation-webui.myia.io/v1",
            "api_key": "sk-medium-real-key",
            "model_id": "qwen3.6-35b-a3b",
        },
    ],
    "agents": [],
    "conversations": [],
    "mcps": [],
}

TEMPLATE_WITH_DIRECT_FALLBACK = {
    "models": [
        {
            "id": "local-coding",
            "base_url": "${HUB_BASE_URL}",
            "api_key": "YOUR_HUB_CLIENT_KEY_HERE",
            "api_key_env": "ZAI_API_KEY",
            "model_id": "local-coding",
        },
        {
            "id": "local-fast",
            "base_url": "${HUB_BASE_URL}",
            "api_key": "YOUR_HUB_CLIENT_KEY_HERE",
            "api_key_env": "ZAI_API_KEY",
            "model_id": "local-fast",
        },
        {
            "id": "swift-1.5-27b",
            "base_url": "https://api.medium.text-generation-webui.myia.io/v1",
            "api_key": "YOUR_MEDIUM_API_KEY_HERE",
            "succeeds": "qwen3.6-35b-a3b",
            "model_id": "swift-1.5-27b",
        },
    ],
    "agents": [],
    "conversations": [],
    "mcps": [],
}


def test_role_alias_entry_inherits_key_from_local_entry_bound_to_same_env():
    """#3401: a hub-route entry new to the seat takes the key of a local
    entry bound to the SAME api_key_env — no same-id local entry, no literal
    endpoint to match. Without step 5 the alias shipped a placeholder and the
    sync exited 1 on a seat that already holds the hub client key."""
    with tempfile.TemporaryDirectory() as td:
        proc, config_path = _run_sync(
            Path(td), LOCAL_OPTION_B_SEAT, template=TEMPLATE_WITH_ROLE_ALIAS
        )
        assert proc.returncode == 0, f"stderr={proc.stderr!r}"
        assert "MISSING API KEYS" not in proc.stderr
        written = json.loads(config_path.read_text(encoding="utf-8"))
        by_id = {m["id"]: m for m in written["models"]}
        alias = by_id["local-coding"]
        assert alias["api_key"] == "sk-hub-real-key", (
            f"the role alias must inherit the hub key via its api_key_env: {alias!r}"
        )
        # The route stays the template's — no endpoint is grafted by step 5.
        assert alias["base_url"] == "${HUB_BASE_URL}"
        assert alias["model_id"] == "local-coding"
        # The report never carries a key value.
        assert "sk-hub-real-key" not in proc.stderr + proc.stdout


def test_key_donor_requires_the_same_api_key_env_name():
    """Negative control: a real key bound to ANOTHER env var is not a donor.
    The shared binding is the evidence that the credential is the same."""
    local = json.loads(json.dumps(LOCAL_OPTION_B_SEAT))
    local["models"] = local["models"][:1]
    local["models"][0]["api_key_env"] = "ZAI_API_KEY_SEAT"
    with tempfile.TemporaryDirectory() as td:
        proc, config_path = _run_sync(
            Path(td), local, template=TEMPLATE_WITH_ROLE_ALIAS
        )
        assert proc.returncode == 1
        assert "MISSING API KEYS" in proc.stderr
        written = json.loads(config_path.read_text(encoding="utf-8"))
        by_id = {m["id"]: m for m in written["models"]}
        assert by_id["local-coding"]["api_key"] == "YOUR_HUB_CLIENT_KEY_HERE"
        assert "ZAI_API_KEY" in proc.stderr, "banner must hint the env var"
        assert "sk-hub-real-key" not in proc.stderr + proc.stdout


def test_same_id_entry_serving_another_model_lends_neither_endpoint_nor_binding():
    """#3401 option B seat: its `swift-1.5-27b` entry reaches the hub alias
    (model_id local-coding) while the template entry of that id is the DIRECT
    fallback (model_id swift-1.5-27b). The sync keeps the template's direct
    route, gives it the MEDIUM key (exact endpoint match on the seat's direct
    entry) and carries neither the seat's hub endpoint nor its env binding
    over — the fallback stays direct, or it is no fallback."""
    with tempfile.TemporaryDirectory() as td:
        proc, config_path = _run_sync(
            Path(td), LOCAL_OPTION_B_SEAT, template=TEMPLATE_WITH_DIRECT_FALLBACK
        )
        assert proc.returncode == 0, f"stderr={proc.stderr!r}"
        assert "MISSING API KEYS" not in proc.stderr
        written = json.loads(config_path.read_text(encoding="utf-8"))
        by_id = {m["id"]: m for m in written["models"]}
        direct = by_id["swift-1.5-27b"]
        assert direct["base_url"] == (
            "https://api.medium.text-generation-webui.myia.io/v1"
        ), f"hub endpoint grafted onto the direct fallback: {direct!r}"
        assert direct["model_id"] == "swift-1.5-27b"
        assert direct["api_key"] == "sk-medium-real-key", (
            f"the direct fallback must take the medium key, not the hub key: {direct!r}"
        )
        assert "api_key_env" not in direct, (
            "the seat's binding belongs to the other route (hub alias), not "
            f"to the direct fallback: {direct!r}"
        )
        # No preserved-endpoint note for it: nothing was taken from local.
        notes = [
            line for line in proc.stderr.splitlines()
            if line.strip().startswith("- swift-1.5-27b:")
        ]
        assert notes == [], f"unexpected preserved-endpoint note: {notes!r}"
        # The role aliases take the hub key through the shared binding.
        for alias_id in ("local-coding", "local-fast"):
            alias = by_id[alias_id]
            assert alias["api_key"] == "sk-hub-real-key", alias
            assert alias["base_url"] == "${HUB_BASE_URL}"
            assert alias["model_id"] == alias_id


def test_same_id_entry_serving_the_same_model_still_lends_its_endpoint():
    """Positive control for the #3401 guard: same id AND same model_id on a
    diverging endpoint is still the same route — local key, endpoint and
    enabled flag win, as before the guard."""
    template = json.loads(json.dumps(TEMPLATE_WITH_DIRECT_FALLBACK))
    template["models"] = template["models"][2:]
    local = {
        "models": [
            {
                "id": "swift-1.5-27b",
                "base_url": "http://host.docker.internal:5002/v1",
                "api_key": "sk-medium-real-key",
                "api_key_env": "VLLM_API_KEY_MEDIUM",
                "model_id": "swift-1.5-27b",
                "enabled": False,
            },
        ],
        "agents": [],
        "conversations": [],
        "mcps": [],
    }
    with tempfile.TemporaryDirectory() as td:
        proc, config_path = _run_sync(Path(td), local, template=template)
        assert proc.returncode == 0, f"stderr={proc.stderr!r}"
        written = json.loads(config_path.read_text(encoding="utf-8"))
        entry = next(m for m in written["models"] if m["id"] == "swift-1.5-27b")
        assert entry["base_url"] == "http://host.docker.internal:5002/v1"
        assert entry["api_key"] == "sk-medium-real-key"
        assert entry["api_key_env"] == "VLLM_API_KEY_MEDIUM"
        assert entry["enabled"] is False
        assert "PRESERVED LOCAL ENDPOINTS" in proc.stderr


def test_template_disable_with_reason_beats_local_enabled_true():
    """ms#2327: a template entry disabled WITH a ``disabled_reason`` states a
    fleet fact (the engine behind the route serves text only) — a same-id
    local entry that still carries enabled=true does not re-enable it. The
    local key and endpoint are still taken; the ignored flag is named on
    stderr. Control: without the reason, the local flag still wins."""
    template = {
        "models": [
            {
                "id": "vision-arm",
                "enabled": False,
                "disabled_reason": "no local route accepts images (engine text-only)",
                "base_url": "https://api.medium.text-generation-webui.myia.io/v1",
                "api_key": "YOUR_MEDIUM_API_KEY_HERE",
                "model_id": "swift-1.5-27b",
                "vision": False,
            },
        ],
        "agents": [],
        "conversations": [],
        "mcps": [],
    }
    local = {
        "models": [
            {
                "id": "vision-arm",
                "enabled": True,
                "base_url": "https://api.medium.text-generation-webui.myia.io/v1",
                "api_key": "sk-medium-real-key",
                "model_id": "swift-1.5-27b",
            },
        ],
        "agents": [],
        "conversations": [],
        "mcps": [],
    }
    with tempfile.TemporaryDirectory() as td:
        proc, config_path = _run_sync(Path(td), local, template=template)
        assert proc.returncode == 0, f"stderr={proc.stderr!r}"
        written = json.loads(config_path.read_text(encoding="utf-8"))
        entry = next(m for m in written["models"] if m["id"] == "vision-arm")
        assert entry["enabled"] is False, (
            f"local enabled=true re-enabled a template-disabled entry: {entry!r}"
        )
        assert entry["disabled_reason"] == (
            "no local route accepts images (engine text-only)"
        )
        assert entry["api_key"] == "sk-medium-real-key"
        assert "TEMPLATE-DISABLED ENTRIES" in proc.stderr, proc.stderr
        assert "vision-arm" in proc.stderr

        # Control: no disabled_reason -> the local enabled flag still wins.
        template_no_reason = json.loads(json.dumps(template))
        template_no_reason["models"][0]["enabled"] = False
        del template_no_reason["models"][0]["disabled_reason"]
        with tempfile.TemporaryDirectory() as td2:
            proc2, config_path2 = _run_sync(
                Path(td2), local, template=template_no_reason
            )
            assert proc2.returncode == 0, f"stderr={proc2.stderr!r}"
            entry2 = next(
                m
                for m in json.loads(config_path2.read_text(encoding="utf-8"))["models"]
                if m["id"] == "vision-arm"
            )
            assert entry2["enabled"] is True, (
                f"local enabled flag must still win without a reason: {entry2!r}"
            )
            assert "TEMPLATE-DISABLED ENTRIES" not in proc2.stderr


def test_entry_declaring_no_model_id_cannot_disagree_with_local():
    """An entry without model_id sends its own id: the guard must not turn a
    missing field into a mismatch (the pre-#3411 fixtures have no model_id)."""
    local = {
        "models": [
            {
                "id": "swift-1.5-27b",
                "base_url": "http://host.docker.internal:5002/v1",
                "api_key": "sk-medium-real-key",
            },
        ],
        "agents": [],
        "conversations": [],
        "mcps": [],
    }
    template = json.loads(json.dumps(TEMPLATE_WITH_DIRECT_FALLBACK))
    template["models"] = template["models"][2:]
    del template["models"][0]["model_id"]
    with tempfile.TemporaryDirectory() as td:
        proc, config_path = _run_sync(Path(td), local, template=template)
        assert proc.returncode == 0, f"stderr={proc.stderr!r}"
        written = json.loads(config_path.read_text(encoding="utf-8"))
        entry = next(m for m in written["models"] if m["id"] == "swift-1.5-27b")
        assert entry["base_url"] == "http://host.docker.internal:5002/v1"
        assert entry["api_key"] == "sk-medium-real-key"


# --- #3401 étape 5: the vision role alias and its direct successor ----------
#
# local-vision declares the direct medium route and `succeeds: swift-1.5-27b`
# so a seat whose medium endpoint diverges (host.docker.internal) inherits the
# key and endpoint the seat actually reaches. On an option-B seat the entry
# `swift-1.5-27b` has been re-pointed onto the hub alias (model_id
# local-coding): it is no longer the direct route the successor declares, so
# nothing may be inherited from it (a hub endpoint under vision=true would
# pass sk-agent's own vision gate and fail on an opaque relay 400).

TEMPLATE_WITH_VISION_ALIAS = {
    "models": [
        {
            "id": "glm-5.3",
            "base_url": "${HUB_BASE_URL}",
            "api_key": "YOUR_HUB_CLIENT_KEY_HERE",
            "api_key_env": "ZAI_API_KEY",
            "model_id": "glm-5.3",
        },
        {
            "id": "local-vision",
            "base_url": "https://api.medium.text-generation-webui.myia.io/v1",
            "api_key": "YOUR_MEDIUM_API_KEY_HERE",
            "succeeds": "swift-1.5-27b",
            "model_id": "swift-1.5-27b",
        },
        {
            "id": "swift-1.5-27b",
            "base_url": "https://api.medium.text-generation-webui.myia.io/v1",
            "api_key": "YOUR_MEDIUM_API_KEY_HERE",
            "succeeds": "qwen3.6-35b-a3b",
            "model_id": "swift-1.5-27b",
        },
    ],
    "agents": [],
    "conversations": [],
    "mcps": [],
}

LOCAL_OPTION_B_DIVERGENT = {
    "models": [
        {
            "id": "glm-5.3",
            "base_url": "https://models.myia.io/v1",
            "api_key": "sk-hub-real-key",
            "api_key_env": "ZAI_API_KEY",
            "model_id": "glm-5.3",
        },
        {
            # Option-B seat: entry id kept, wire model re-pointed onto the hub.
            "id": "swift-1.5-27b",
            "base_url": "https://models.myia.io/v1",
            "api_key": "sk-hub-real-key",
            "api_key_env": "ZAI_API_KEY",
            "model_id": "local-coding",
        },
        {
            # Diverging medium endpoint (docker-network URL), old id only.
            "id": "qwen3.6-35b-a3b",
            "base_url": "http://host.docker.internal:5002/v1",
            "api_key": "sk-medium-real-key",
            "model_id": "qwen3.6-35b-a3b",
        },
    ],
    "agents": [],
    "conversations": [],
    "mcps": [],
}


def test_repointed_alias_lends_nothing_to_its_declared_successor():
    with tempfile.TemporaryDirectory() as td:
        proc, config_path = _run_sync(
            Path(td), LOCAL_OPTION_B_DIVERGENT, template=TEMPLATE_WITH_VISION_ALIAS
        )
        assert proc.returncode == 1, (
            "local-vision has no direct credential on this seat — the sync "
            f"must say so, not graft the hub route: stderr={proc.stderr!r}"
        )
        written = json.loads(config_path.read_text(encoding="utf-8"))
        by_id = {m["id"]: m for m in written["models"]}
        vision = by_id["local-vision"]
        assert vision["base_url"] == (
            "https://api.medium.text-generation-webui.myia.io/v1"
        ), f"hub endpoint grafted onto the vision role: {vision!r}"
        assert vision["api_key"] == "YOUR_MEDIUM_API_KEY_HERE", (
            f"hub key grafted onto the vision role: {vision!r}"
        )
        assert vision["model_id"] == "swift-1.5-27b"
        assert "local-vision" in proc.stderr, "banner must name the entry"
        assert "sk-hub-real-key" not in proc.stderr + proc.stdout
        # The direct fallback still inherits from the RETIRED id the template
        # no longer declares (ms#1421 unchanged): medium key + seat endpoint.
        direct = by_id["swift-1.5-27b"]
        assert direct["api_key"] == "sk-medium-real-key"
        assert direct["base_url"] == "http://host.docker.internal:5002/v1"


def test_vision_alias_inherits_from_same_wire_alias_on_diverging_seat():
    """Positive control: the local alias serves the SAME wire model on a
    diverging endpoint — the successor inherits key and endpoint (ms#1421)."""
    local = {
        "models": [
            {
                "id": "glm-5.3",
                "base_url": "https://models.myia.io/v1",
                "api_key": "sk-hub-real-key",
                "api_key_env": "ZAI_API_KEY",
                "model_id": "glm-5.3",
            },
            {
                "id": "swift-1.5-27b",
                "base_url": "http://host.docker.internal:5002/v1",
                "api_key": "sk-medium-real-key",
                "model_id": "swift-1.5-27b",
            },
        ],
        "agents": [],
        "conversations": [],
        "mcps": [],
    }
    with tempfile.TemporaryDirectory() as td:
        proc, config_path = _run_sync(
            Path(td), local, template=TEMPLATE_WITH_VISION_ALIAS
        )
        assert proc.returncode == 0, f"stderr={proc.stderr!r}"
        assert "MISSING API KEYS" not in proc.stderr
        written = json.loads(config_path.read_text(encoding="utf-8"))
        by_id = {m["id"]: m for m in written["models"]}
        vision = by_id["local-vision"]
        assert vision["api_key"] == "sk-medium-real-key"
        assert vision["base_url"] == "http://host.docker.internal:5002/v1"
        assert vision["model_id"] == "swift-1.5-27b"
        assert "local-vision: key+base_url inherited from local alias" in proc.stderr
        assert "sk-medium-real-key" not in proc.stderr + proc.stdout


# --- #4699: F1 runtime flattening of the npx child plugins -------------------
#
# The template ships searxng/playwright as `npx -y <pkg>` chains (one failed
# spawn leaves FOUR processes behind, census 05/11). Seats running F1 have the
# packages installed once under <runtimes-root>/<name>; the sync flattens the
# declaration to `node <entry>` when the runtime resolves and keeps the npx
# declaration VERBATIM otherwise — never a half-resolution.


def _template_with_npx_plugins():
    template = json.loads(json.dumps(TEMPLATE))
    template["mcps"] = [
        {
            "id": "searxng",
            "command": "npx",
            "args": ["-y", "mcp-searxng"],
            "env": {"SEARXNG_URL": "https://search.myia.io"},
        },
        {
            "id": "playwright",
            "command": "npx",
            "args": ["-y", "@playwright/mcp@latest"],
        },
    ]
    return template


def _make_fake_runtime(root, name, package, bin_value, manifest_name=None):
    """Mirror the F1 layout: <root>/<name>/node_modules/<package>/ with a
    package.json manifest and the bin entry actually on disk."""
    pkg_dir = root / name / "node_modules" / package
    pkg_dir.mkdir(parents=True)
    entry_rel = bin_value if isinstance(bin_value, str) else next(iter(bin_value.values()))
    (pkg_dir / entry_rel).parent.mkdir(parents=True, exist_ok=True)
    (pkg_dir / entry_rel).write_text("#!/usr/bin/env node", encoding="utf-8")
    manifest = {
        "name": manifest_name or package,
        "version": "1.0.0",
        "bin": bin_value,
    }
    (pkg_dir / "package.json").write_text(json.dumps(manifest), encoding="utf-8")
    return pkg_dir / entry_rel


def test_npx_child_plugins_flattened_to_node_when_runtime_resolves():
    template = _template_with_npx_plugins()
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        runtimes = tmp / "runtimes"
        # searxng: string bin (real mcp-searxng shape). playwright: dict bin
        # with a single entry under an unrelated key (real @playwright/mcp
        # shape) — exercises the single-entry fallback of the npm resolution.
        searx_entry = _make_fake_runtime(
            runtimes, "searxng", "mcp-searxng", "dist/cli.js"
        )
        pw_entry = _make_fake_runtime(
            runtimes, "playwright", "@playwright/mcp", {"mcp-server": "cli.js"}
        )
        proc, config_path = _run_sync(
            tmp,
            LOCAL_HEALTHY,
            extra_args=("--runtimes-root", str(runtimes)),
            template=template,
        )
        assert proc.returncode == 0, (
            f"flattening must keep the sync healthy — stderr={proc.stderr!r}"
        )
        written = json.loads(config_path.read_text(encoding="utf-8"))
        searx = next(m for m in written["mcps"] if m["id"] == "searxng")
        assert searx["command"] == "node", searx
        assert searx["args"] == [str(searx_entry)], searx["args"]
        # Only command+args change — the env binding survives untouched.
        assert searx["env"] == {"SEARXNG_URL": "https://search.myia.io"}, searx["env"]
        pw = next(m for m in written["mcps"] if m["id"] == "playwright")
        assert pw["command"] == "node", pw
        assert pw["args"] == [str(pw_entry)], pw["args"]
        assert "npx child plugin(s) flattened to node" in proc.stdout


def test_missing_runtimes_root_keeps_npx_declarations_verbatim():
    template = _template_with_npx_plugins()
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        absent_root = tmp / "no-such-runtimes"
        proc, config_path = _run_sync(
            tmp,
            LOCAL_HEALTHY,
            extra_args=("--runtimes-root", str(absent_root)),
            template=template,
        )
        assert proc.returncode == 0, (
            f"a seat without the runtimes must sync fine — stderr={proc.stderr!r}"
        )
        written = json.loads(config_path.read_text(encoding="utf-8"))
        for expected_args in (["-y", "mcp-searxng"], ["-y", "@playwright/mcp@latest"]):
            mcp = next(m for m in written["mcps"] if m["args"] == expected_args)
            assert mcp["command"] == "npx", mcp
        # The report says the template declaration was KEPT, per plugin.
        kept = [line for line in proc.stderr.splitlines() if "[RUNTIME]" in line]
        assert len(kept) == 2, f"expected one note per plugin — stderr={proc.stderr!r}"
        for plugin in ("searxng", "playwright"):
            assert any(
                plugin in line and "npx declaration kept" in line for line in kept
            ), kept


# ---------------------------------------------------------------------------
# #4758 — template env placeholders survive the sync
#
# ai-01's live config carried a LITERAL OPEN_TERMINAL_URL (docker service
# name) instead of the template's `${OPEN_TERMINAL_URL:-...}` placeholder.
# extract_api_keys treated the literal as a secret to preserve, so every
# sync re-wrote it over the placeholder — the env var (#1317) could never
# override again. The template placeholder is the canonical form; a seat
# overrides through its environment, never through the shared config file
# (the container mounts it too).
# ---------------------------------------------------------------------------

OPEN_TERMINAL_PLACEHOLDER = (
    "${OPEN_TERMINAL_URL:-http://open-terminal-myia:8000}"
)


def _template_with_open_terminal():
    return dict(
        TEMPLATE,
        mcps=[
            {
                "id": "open_terminal",
                "command": "python",
                "args": ["../open-terminal-mcp/open_terminal_mcp.py"],
                "env": {
                    "OPEN_TERMINAL_URL": OPEN_TERMINAL_PLACEHOLDER,
                    "OPEN_TERMINAL_API_KEY": "YOUR_OPEN_TERMINAL_API_KEY_HERE",
                },
                "risk_class": "exec",
                "allowed_capabilities": ["shell", "repo_read"],
            }
        ],
    )


def _local_with_open_terminal(url_value):
    return dict(
        LOCAL_HEALTHY,
        mcps=[
            {
                "id": "open_terminal",
                "command": "python",
                "args": ["../open-terminal-mcp/open_terminal_mcp.py"],
                "env": {
                    "OPEN_TERMINAL_URL": url_value,
                    "OPEN_TERMINAL_API_KEY": "sk-open-terminal-real-key",
                },
                "risk_class": "exec",
                "allowed_capabilities": ["shell", "repo_read"],
            }
        ],
    )


def test_env_placeholder_restored_over_local_literal():
    """The regression: a local literal must not survive a sync over the
    template's `${VAR:-default}` (#4758). The placeholder comes back; the
    secret env key is still injected; the drop is named on stderr."""
    with tempfile.TemporaryDirectory() as td:
        proc, config_path = _run_sync(
            Path(td),
            _local_with_open_terminal("http://open-terminal-myia:8000"),
            template=_template_with_open_terminal(),
        )
        assert proc.returncode == 0, (
            f"restoring a placeholder is healing, not degradation — "
            f"stderr={proc.stderr!r}"
        )
        written = json.loads(config_path.read_text(encoding="utf-8"))
        mcp = next(m for m in written["mcps"] if m["id"] == "open_terminal")
        assert mcp["env"]["OPEN_TERMINAL_URL"] == OPEN_TERMINAL_PLACEHOLDER, (
            mcp["env"]
        )
        # Secrets are still injected — only placeholder-shaped template
        # values refuse the local literal.
        assert mcp["env"]["OPEN_TERMINAL_API_KEY"] == "sk-open-terminal-real-key"
        assert "ENV PLACEHOLDERS RESTORED" in proc.stderr, proc.stderr
        assert "open_terminal: env OPEN_TERMINAL_URL" in proc.stderr, proc.stderr


def test_env_literal_local_value_still_injected_without_template_placeholder():
    """Legacy behaviour unchanged: when the template value is a plain
    literal (no `${}`), the local value still wins (seat-specific URLs)."""
    template = _template_with_open_terminal()
    template["mcps"][0]["env"]["OPEN_TERMINAL_URL"] = "http://template.lan:8000"
    with tempfile.TemporaryDirectory() as td:
        proc, config_path = _run_sync(
            Path(td),
            _local_with_open_terminal("http://seat-specific.lan:8000"),
            template=template,
        )
        assert proc.returncode == 0, proc.stderr
        written = json.loads(config_path.read_text(encoding="utf-8"))
        mcp = next(m for m in written["mcps"] if m["id"] == "open_terminal")
        assert mcp["env"]["OPEN_TERMINAL_URL"] == "http://seat-specific.lan:8000"
        assert "ENV PLACEHOLDERS RESTORED" not in proc.stderr


def test_env_placeholder_steady_state_syncs_silently():
    """A local config already carrying the placeholder (the steady state
    after the fix) syncs without a banner — nothing was dropped."""
    with tempfile.TemporaryDirectory() as td:
        proc, config_path = _run_sync(
            Path(td),
            _local_with_open_terminal(OPEN_TERMINAL_PLACEHOLDER),
            template=_template_with_open_terminal(),
        )
        assert proc.returncode == 0, proc.stderr
        written = json.loads(config_path.read_text(encoding="utf-8"))
        mcp = next(m for m in written["mcps"] if m["id"] == "open_terminal")
        assert mcp["env"]["OPEN_TERMINAL_URL"] == OPEN_TERMINAL_PLACEHOLDER
        assert "ENV PLACEHOLDERS RESTORED" not in proc.stderr


# ---------------------------------------------------------------------------
# #4807 — the versioned template must not ship a literal SEARXNG_URL
#
# mcp-searxng configured with only SEARXNG_URL sends no authentication, so a
# literal endpoint baked into the shared template is a 401 on every seat that
# instantiates it (measured 16/11 from po-2028 during the ms#1790 proof: the
# template's endpoint answered 401, the seat's own session instance answered
# 200). The canonical form — same as OPEN_TERMINAL_URL above — is the
# `${SEARXNG_URL}` runtime placeholder (#1317 expansion, vllm#63), resolved
# from each seat's server environment; sync_from_template keeps the
# placeholder and drops any local literal (covered by the open_terminal
# tests). There is deliberately NO default: no fleet-wide unauthenticated
# SearXNG endpoint exists, so shipping one would recreate the bug.
# ---------------------------------------------------------------------------


def test_template_searxng_url_is_runtime_placeholder_not_literal_endpoint():
    """The shipped template's searxng entry must carry the env placeholder,
    never a literal http(s) endpoint (#4807)."""
    template = json.loads(
        (SK_AGENT_DIR / "sk_agent_config.template.json").read_text(encoding="utf-8")
    )
    mcp = next(m for m in template["mcps"] if m["id"] == "searxng")
    url = mcp["env"]["SEARXNG_URL"]
    assert isinstance(url, str) and "${" in url, (
        f"template SEARXNG_URL must be a ${{VAR}} runtime placeholder "
        f"(seat-resolved env), got: {url!r}"
    )
    assert not url.startswith(("http://", "https://")), (
        f"a literal endpoint in the shared template 401s (or leaks a private "
        f"instance) on every seat built from it (#4807): {url!r}"
    )


# ---------------------------------------------------------------------------
# #4814 — the versioned template must not publish fleet topology
#
# The repository is public. A private-range endpoint is not a secret, but a
# literal LAN IP (or a non-myia internal hostname) in the canonical template
# publishes the fleet's network layout and pins every rebuilt seat to one
# seat-specific endpoint. Runtime placeholders (`${HUB_BASE_URL}`,
# `${OPEN_TERMINAL_URL}`) are the canonical form: each seat resolves them from
# the sk-agent server environment. Failure messages deliberately name fields,
# never values, so a red run cannot leak the topology it is rejecting.
# ---------------------------------------------------------------------------

_IPV4_LITERAL_RE = re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b")
_PLACEHOLDER_RE = re.compile(
    r"\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}"
)
_PLACEHOLDER_DEFAULT_RE = re.compile(
    r"\$\{[A-Za-z_][A-Za-z0-9_]*(?::-(?P<default>[^}]*))?\}"
)
_URL_HOST_RE = re.compile(r"https?://([^/\s\"']+)")


def _hosts_outside_myia(value: str) -> list[str]:
    literal = _PLACEHOLDER_RE.sub("", value)
    return [
        host
        for host in _URL_HOST_RE.findall(literal)
        if "myia" not in host.lower()
    ]


def test_template_url_fields_publish_no_internal_topology():
    """The real template ships no IPv4 literal and no non-myia URL host in
    its ``base_url``/``url`` fields or ``${VAR:-default}`` defaults (#4814)."""
    raw = (SK_AGENT_DIR / "sk_agent_config.template.json").read_text(
        encoding="utf-8"
    )
    if _IPV4_LITERAL_RE.search(raw):
        raise AssertionError("template publishes an IPv4 literal (#4814)")

    template = json.loads(raw)
    violations: list[str] = []

    def walk(node: object, path: str) -> None:
        if isinstance(node, dict):
            for key, value in node.items():
                child = f"{path}.{key}" if path else key
                if (
                    key in ("base_url", "url")
                    and isinstance(value, str)
                    and _hosts_outside_myia(value)
                ):
                    violations.append(f"{child}: non-myia URL host")
                if isinstance(value, str):
                    for match in _PLACEHOLDER_DEFAULT_RE.finditer(value):
                        default = match.group("default")
                        if default and _hosts_outside_myia(default):
                            violations.append(
                                f"{child}: non-myia host in placeholder default"
                            )
                walk(value, child)
        elif isinstance(node, list):
            for index, value in enumerate(node):
                walk(value, f"{path}[{index}]")

    walk(template, "")
    assert not violations, "; ".join(violations)

    hub_ids = {
        "glm-5.3",
        "glm-5.3-flash",
        "frognano-4b",
        # #3401 étape 5: the local medium by role alias on the hub, and the
        # three former OWUI entries re-pointed onto it (option B).
        "local-coding",
        "local-fast",
        "owui-swift-1.5-27b",
        "owui-expert-analyste",
        "owui-redacteur-technique",
    }
    for model in template["models"]:
        if model.get("id") in hub_ids:
            assert model["base_url"] == "${HUB_BASE_URL}", (
                f"{model['id']}: hub base_url must be the runtime placeholder"
            )

    # The vision entries stay DIRECT and DISABLED with a reason (ms#2327,
    # option b): no local route accepts images while the medium engine is
    # text-only (since 21/12, REPORTED BY ai-01 22/12) — vision=true here,
    # on either route, would pass sk-agent's own gate and fail on every image.
    direct_vision = {"local-vision", "owui-vision-expert"}
    by_id = {m.get("id"): m for m in template["models"]}
    for model_id in direct_vision:
        model = by_id[model_id]
        assert model["base_url"] == (
            "https://api.medium.text-generation-webui.myia.io/v1"
        ), f"{model_id}: vision entries keep the direct route"
        assert model.get("enabled") is False, (
            f"{model_id}: no local route is measured to accept images"
        )
        assert model.get("vision") is False, f"{model_id}: vision must be false"
        assert model.get("disabled_reason"), (
            f"{model_id}: the typed refusal must say WHY the entry is off"
        )
        assert model.get("succeeds") == "swift-1.5-27b", (
            f"{model_id}: direct route inherits key+endpoint from the seat's "
            "swift-1.5-27b entry (ms#1421), never from the hub"
        )
        assert model["api_key"].startswith("YOUR_"), (
            f"{model_id}: no literal credential in the template"
        )

    open_terminal = next(m for m in template["mcps"] if m["id"] == "open_terminal")
    assert open_terminal["env"]["OPEN_TERMINAL_URL"] == "${OPEN_TERMINAL_URL}", (
        "open_terminal URL must have no internal-host default (#4758/#4814)"
    )


# The same hygiene rule extends to the shipped deployment docs: they are part
# of the public repository, and a private-range literal there publishes the
# same topology the template may no longer carry. Loopback, 0.0.0.0 and the
# documentation range (192.0.2.0/24) stay legal — they are instructions, not
# fleet topology.
_RFC1918_LITERAL_RE = re.compile(
    r"\b(?:192\.168\.\d{1,3}\.\d{1,3}"
    r"|10\.\d{1,3}\.\d{1,3}\.\d{1,3}"
    r"|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b"
)
_DOC_FILES = ("README.md", "DEPLOYMENT.md", "README-DEPLOYMENT.md")


def test_docs_publish_no_rfc1918_literal():
    """#4814 residues: the README and the two deployment guides carry no
    private-range IPv4 literal — the hub endpoint ships as a placeholder."""
    offenders: list[str] = []
    for name in _DOC_FILES:
        text = (SK_AGENT_DIR / name).read_text(encoding="utf-8")
        for lineno, line in enumerate(text.splitlines(), start=1):
            if _RFC1918_LITERAL_RE.search(line):
                # File + line only — a red run must not republish the value.
                offenders.append(f"{name}:{lineno}")
    assert not offenders, (
        "deployment docs publish a private-range IPv4 literal (#4814): "
        + ", ".join(offenders)
    )


# --- Migrated seat: keys named in the config, values in the seat .env (#5673) ---
# migrate_secrets_to_dotenv.py removes every literal key and leaves api_key_env
# (models/embeddings/qdrant) or a ${VAR} placeholder (MCP env); the .env beside
# the config holds the values. A template rebuild must keep those bindings
# instead of writing the template's YOUR_* decoys and exiting 1.

_MIGRATED_TEMPLATE = {
    "models": [
        {
            "id": "glm-5.3",
            "base_url": "${HUB_BASE_URL}",
            "api_key": "YOUR_HUB_CLIENT_KEY_HERE",
            "api_key_env": "SYNC_TEST_HUB_KEY",
        },
        {
            "id": "swift-1.5-27b",
            "base_url": "https://api.medium.text-generation-webui.myia.io/v1",
            "api_key": "YOUR_MEDIUM_API_KEY_HERE",
        },
    ],
    "agents": [],
    "conversations": [],
    "mcps": [
        {"id": "open_terminal", "command": "x",
         "env": {"OPEN_TERMINAL_API_KEY": "YOUR_OPEN_TERMINAL_API_KEY_HERE"}},
    ],
}

_MIGRATED_LOCAL = {
    "models": [
        {"id": "glm-5.3", "base_url": "${HUB_BASE_URL}", "api_key_env": "SYNC_TEST_HUB_KEY"},
        {"id": "swift-1.5-27b",
         "base_url": "https://api.medium.text-generation-webui.myia.io/v1",
         "api_key_env": "SYNC_TEST_MEDIUM_KEY"},
    ],
    "agents": [],
    "conversations": [],
    "mcps": [
        {"id": "open_terminal", "command": "x",
         "env": {"OPEN_TERMINAL_API_KEY": "${SYNC_TEST_OT_KEY}"}},
    ],
}

_MIGRATED_DOTENV = (
    "SYNC_TEST_HUB_KEY=sk-sync-hub-0001\n"
    "SYNC_TEST_MEDIUM_KEY=sk-sync-medium-0002\n"
    "SYNC_TEST_OT_KEY=ot-sync-0003\n"
)


def test_migrated_seat_sync_resolves_keys_from_seat_dotenv():
    with tempfile.TemporaryDirectory() as td:
        proc, config_path = _run_sync(
            Path(td), _MIGRATED_LOCAL, template=_MIGRATED_TEMPLATE,
            dotenv=_MIGRATED_DOTENV,
        )
        assert proc.returncode == 0, (
            f"migrated seat must sync clean — stderr={proc.stderr!r}"
        )
        assert "MISSING API KEYS" not in proc.stderr
        assert "ENV-BOUND KEYS" in proc.stderr
        # Names only: no secret value on any stream.
        for secret in ("sk-sync-hub-0001", "sk-sync-medium-0002", "ot-sync-0003"):
            assert secret not in proc.stdout and secret not in proc.stderr
        written = json.loads(config_path.read_text(encoding="utf-8"))
        by_id = {m["id"]: m for m in written["models"]}
        assert by_id["glm-5.3"]["api_key_env"] == "SYNC_TEST_HUB_KEY"
        assert "api_key" not in by_id["glm-5.3"], "no YOUR_* decoy written"
        assert by_id["swift-1.5-27b"]["api_key_env"] == "SYNC_TEST_MEDIUM_KEY"
        assert "api_key" not in by_id["swift-1.5-27b"]
        env = written["mcps"][0]["env"]
        assert env["OPEN_TERMINAL_API_KEY"] == "${SYNC_TEST_OT_KEY}"


def test_migrated_seat_without_dotenv_still_flags_missing_keys():
    """No .env, no exported variable: the pre-#5673 behaviour is unchanged."""
    with tempfile.TemporaryDirectory() as td:
        proc, _ = _run_sync(Path(td), _MIGRATED_LOCAL, template=_MIGRATED_TEMPLATE)
        assert proc.returncode == 1
        assert "MISSING API KEYS" in proc.stderr
        assert "glm-5.3" in proc.stderr and "swift-1.5-27b" in proc.stderr
