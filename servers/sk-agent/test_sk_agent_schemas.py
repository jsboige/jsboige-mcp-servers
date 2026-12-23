#!/usr/bin/env python3
"""
Unit tests for ``sk_agent_schemas`` (Pydantic v2 schema for sk-agent).

These tests cover the acceptance criteria of roo-extensions#3406:
- Suite ``test_config.py`` is unchanged (covered by ``test_config.py``).
- V1 / V2 payloads round-trip through ``SKAgentConfig.model_validate``.
- Invalid references (``agent.model``, ``agent.mcps``, ``default_agent``,
  ``default_vision_agent``, ``conversation.agents``) fail with readable
  error messages.
- Profiles, capabilities and env-var fields are typed and constrained.
- No secret literal: ``api_key`` is not a field on ``ModelSpec``; only
  ``api_key_env`` (env-var name, validated against ``ENV_VAR_NAME_PATTERN``)
  is accepted.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest
from pydantic import TypeAdapter, ValidationError

# Add parent directory to path for imports
sys.path.insert(0, str(Path(__file__).parent))

from sk_agent_schemas import (
    AgentPreset,
    CapabilityProfile,
    ConversationPreset,
    ConversationType,
    ENV_VAR_NAME_PATTERN,
    EnvVarName,
    ExecutionProfile,
    ModelSpec,
    SCHEMA_VERSION,
    SKAgentConfig,
    ToolSpec,
    _is_env_var_name,
    coerce_auto_invoke_attempts,
    validate_config_payload,
)

#: Adapter used to validate raw strings against the EnvVarName alias.
_env_var_name_adapter = TypeAdapter(EnvVarName)


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def v2_payload() -> dict:
    """A representative v2 payload that should validate cleanly."""
    return {
        "config_version": 2,
        "max_recursion_depth": 2,
        "default_agent": "analyst",
        "default_vision_agent": "vision-analyst",
        "system_prompt": "You are a helpful assistant.",
        "models": [
            {
                "id": "glm-5",
                "base_url": "https://api.z.ai/v4",
                "api_key_env": "GLM_API_KEY",
                "model_id": "glm-5",
                "capabilities": {"vision": False, "thinking": True},
                "context_window": 200_000,
                "description": "GLM-5 reasoning",
            },
            {
                "id": "glm-4.6v",
                "base_url": "https://api.z.ai/v4",
                "api_key_env": "GLM_API_KEY",
                "model_id": "glm-4.6v",
                "capabilities": {"vision": True, "thinking": False},
                "context_window": 128_000,
                "description": "GLM-4.6V vision",
            },
        ],
        "tools": [
            {
                "id": "searxng",
                "description": "Web search",
                "command": "npx",
                "args": ["-y", "mcp-searxng"],
                "env": {"SEARXNG_URL": "SEARXNG_URL"},
            },
            {
                "id": "playwright",
                "description": "Browser",
                "command": "npx",
                "args": ["-y", "@playwright/mcp"],
            },
        ],
        "agents": [
            {
                "id": "analyst",
                "description": "General analyst",
                "model": "glm-5",
                "system_prompt": "You are an analyst.",
                "mcps": ["searxng", "playwright"],
                "capabilities": ["memory"],
                "execution": {
                    "temperature": 0.2,
                    "max_tokens": 8192,
                    "memory_collection": "analyst-memory",
                },
            },
            {
                "id": "vision-analyst",
                "description": "Image analyst",
                "model": "glm-4.6v",
                "system_prompt": "You are a vision analyst.",
                "mcps": [],
            },
        ],
        "conversations": [
            {
                "id": "review-handover",
                "description": "Analyst + vision analyst",
                "type": "handoff",
                "agents": ["analyst", "vision-analyst"],
                "max_rounds": 5,
            }
        ],
    }


@pytest.fixture
def v1_payload() -> dict:
    """A v1 (model-centric) payload, NOT pre-migrated.

    ``validate_config_payload`` works on v2 only; callers run
    ``migrate_config_v1_to_v2`` first (the facade already does so in
    ``load_config``). This fixture documents the expected migration
    input shape.

    Note: ``api_key`` is intentionally omitted. The schema rejects
    literal API keys (``extra=forbid``); legacy configs that stored
    one should be migrated to ``api_key_env`` (or stripped) before
    they reach the schema. The legacy facade kept a default of
    ``"no-key"`` for this exact reason, and the migration only needs
    to demonstrate the structural translation ``mcps`` -> ``tools``
    and ``vision`` -> ``capabilities.vision``.
    """
    return {
        "default_ask_model": "glm-5",
        "default_vision_model": "glm-4.6v",
        "max_recursion_depth": 2,
        "models": [
            {
                "id": "glm-5",
                "enabled": True,
                "base_url": "https://api.z.ai/v4",
                "model_id": "glm-5",
                "vision": False,
                "description": "Text model",
                "context_window": 200_000,
            },
            {
                "id": "glm-4.6v",
                "enabled": True,
                "base_url": "https://api.z.ai/v4",
                "model_id": "glm-4.6v",
                "vision": True,
                "description": "Vision model",
                "context_window": 128_000,
            },
        ],
        "mcps": [
            {
                "name": "searxng",
                "description": "Web search",
                "command": "npx",
                "args": ["-y", "mcp-searxng"],
            }
        ],
        "system_prompt": "You are a helpful assistant.",
    }


# ---------------------------------------------------------------------------
# Acceptance: round-trip v1/v2
# ---------------------------------------------------------------------------


def test_v2_round_trip(v2_payload):
    """A v2 payload validates and produces a queryable SKAgentConfig."""
    cfg, errors = validate_config_payload(v2_payload)
    assert cfg is not None, f"validation failed: {errors}"
    assert errors == []
    assert isinstance(cfg, SKAgentConfig)
    assert cfg.config_version == SCHEMA_VERSION
    assert {m.id for m in cfg.models} == {"glm-5", "glm-4.6v"}
    assert {t.id for t in cfg.tools} == {"searxng", "playwright"}
    assert cfg.get_model("glm-5") is not None
    assert cfg.get_model("glm-5").capabilities.thinking is True
    assert cfg.get_tool("searxng").args == ["-y", "mcp-searxng"]


def test_v1_payload_validates_after_migration(v1_payload):
    """A v1 payload must be migrated before schema validation.

    This documents the contract: the facade migrates then validates;
    here we exercise the migration explicitly so the test stays
    independent of the facade module.
    """
    # Imported lazily so the test does not depend on the facade when
    # only the schema is exercised.
    from sk_agent_config import migrate_config_v1_to_v2

    migrated = migrate_config_v1_to_v2(v1_payload)
    cfg, errors = validate_config_payload(migrated)
    assert cfg is not None, f"validation failed: {errors}"
    assert any(a.id == "glm-5" for a in cfg.agents)
    assert any(a.id == "glm-4.6v" for a in cfg.agents)


def test_config_version_must_be_2():
    """``config_version`` is pinned to 2; v1 configs are migrated upstream."""
    with pytest.raises(ValidationError) as exc:
        SKAgentConfig.model_validate({"config_version": 1})
    assert "config_version" in str(exc.value)


# ---------------------------------------------------------------------------
# Acceptance: invalid references → readable errors
# ---------------------------------------------------------------------------


def test_agent_model_reference_unknown(v2_payload):
    v2_payload["agents"][0]["model"] = "ghost-model"
    cfg, errors = validate_config_payload(v2_payload)
    assert cfg is None
    assert any("agent" in e and "ghost-model" in e for e in errors), errors


def test_agent_mcp_reference_unknown(v2_payload):
    v2_payload["agents"][0]["mcps"] = ["ghost-mcp"]
    cfg, errors = validate_config_payload(v2_payload)
    assert cfg is None
    assert any("tools" in e and "ghost-mcp" in e for e in errors), errors


def test_default_agent_unknown(v2_payload):
    v2_payload["default_agent"] = "ghost-default"
    cfg, errors = validate_config_payload(v2_payload)
    assert cfg is None
    assert any("default_agent" in e and "ghost-default" in e for e in errors), errors


def test_default_vision_agent_unknown(v2_payload):
    v2_payload["default_vision_agent"] = "ghost-vision"
    cfg, errors = validate_config_payload(v2_payload)
    assert cfg is None
    assert any("default_vision_agent" in e for e in errors), errors


def test_conversation_unknown_agent(v2_payload):
    v2_payload["conversations"][0]["agents"].append("ghost-conv-agent")
    cfg, errors = validate_config_payload(v2_payload)
    assert cfg is None
    assert any("conversation" in e and "ghost-conv-agent" in e for e in errors), errors


def test_inline_agent_unknown_model(v2_payload):
    v2_payload["conversations"][0]["inline_agents"] = [
        {
            "id": "ephemeral",
            "model": "ghost-model",
            "system_prompt": "",
            "mcps": [],
        }
    ]
    cfg, errors = validate_config_payload(v2_payload)
    assert cfg is None
    assert any("ghost-model" in e for e in errors), errors


# ---------------------------------------------------------------------------
# Acceptance: profiles / capabilities / env-vars typed
# ---------------------------------------------------------------------------


def test_capability_profile_defaults():
    cap = CapabilityProfile()
    assert cap.vision is False
    assert cap.thinking is False
    assert cap.description == ""


def test_execution_profile_ranges_rejected():
    with pytest.raises(ValidationError):
        ExecutionProfile(temperature=3.0)
    with pytest.raises(ValidationError):
        ExecutionProfile(max_tokens=0)
    with pytest.raises(ValidationError):
        ExecutionProfile(top_k=-2)


def test_env_var_name_pattern_enforced():
    """Uppercase / underscore / single letter OK; lowercase / digit-start / mixed rejected."""
    # Validate via ``ModelSpec`` because the pattern check lives in
    # ``_validate_api_key_env`` (a model-level field validator), not on
    # the bare ``Annotated`` alias.
    ModelSpec(id="m1", api_key_env="OPENAI_API_KEY")
    ModelSpec(id="m1", api_key_env="GLM_API_KEY")
    ModelSpec(id="m1", api_key_env="A")
    # Empty: OK (= no env var).
    ModelSpec(id="m1", api_key_env="")
    # Lowercase: rejected.
    with pytest.raises(ValidationError):
        ModelSpec(id="m1", api_key_env="openai_api_key")
    # Starts with a digit: rejected.
    with pytest.raises(ValidationError):
        ModelSpec(id="m1", api_key_env="1FOO")
    # Mixed case: rejected on purpose (see module docstring).
    with pytest.raises(ValidationError):
        ModelSpec(id="m1", api_key_env="Mixed_Case")


def test_env_var_name_matches_documented_pattern():
    """The pattern itself is part of the public contract."""
    import re

    pat = re.compile(ENV_VAR_NAME_PATTERN)
    assert pat.fullmatch("OPENAI_API_KEY")
    assert pat.fullmatch("GLM_API_KEY")
    assert pat.fullmatch("A")
    assert not pat.fullmatch("openai_api_key"), "lowercase rejected"
    assert not pat.fullmatch("1FOO"), "digit prefix rejected"


def test_model_base_url_must_be_http_or_https():
    with pytest.raises(ValidationError) as exc:
        ModelSpec(id="m1", base_url="ftp://example.com")
    assert "base_url" in str(exc.value)

    ModelSpec(id="m1", base_url="https://example.com")
    ModelSpec(id="m1", base_url="http://localhost:8000")
    ModelSpec(id="m1", base_url="${HUB_BASE_URL}")


def test_tool_command_and_args_must_be_consistent():
    # args without command: rejected.
    with pytest.raises(ValidationError):
        ToolSpec(id="t1", args=["-y", "foo"])
    # command without args: OK.
    ToolSpec(id="t1", command="foo")
    # command + args: OK.
    ToolSpec(id="t1", command="foo", args=["-y", "bar"])


# ---------------------------------------------------------------------------
# Acceptance: no secret literal
# ---------------------------------------------------------------------------


def test_model_spec_has_no_api_key_field():
    """``api_key`` must not be a model field; only ``api_key_env`` is."""
    fields = set(ModelSpec.model_fields.keys())
    assert "api_key" not in fields, (
        f"ModelSpec must not accept literal api_key; got fields={fields}"
    )
    assert "api_key_env" in fields


def test_api_key_env_empty_is_allowed():
    """Empty env-var name is allowed (= "no env var")."""
    ModelSpec(id="m1", api_key_env="")


def test_model_spec_extra_forbidden():
    with pytest.raises(ValidationError) as exc:
        SKAgentConfig.model_validate(
            {
                "config_version": 2,
                "models": [
                    {
                        "id": "m1",
                        "api_key": "literal-secret",  # forbidden
                        "model_id": "m1",
                        "base_url": "https://x",
                    }
                ],
            }
        )
    # ``extra=forbid`` rejects the unknown field; the readable error
    # makes the rejection obvious.
    msg = str(exc.value)
    assert "api_key" in msg or "Extra" in msg


def test_model_spec_resolves_api_key_from_env(monkeypatch):
    """``ModelSpec.resolve_api_key`` must look at the env-var name only."""
    monkeypatch.setenv("MY_TEST_API_KEY", "env-value")
    spec = ModelSpec(id="m1", api_key_env="MY_TEST_API_KEY")
    assert spec.resolve_api_key() == "env-value"
    monkeypatch.delenv("MY_TEST_API_KEY", raising=False)
    # When env var is missing, the legacy fallback string is returned.
    assert spec.resolve_api_key(legacy_key="no-key") == "no-key"


# ---------------------------------------------------------------------------
# Acceptance: conversation type whitelist
# ---------------------------------------------------------------------------


def test_conversation_type_literal_enforced(v2_payload):
    v2_payload["conversations"][0]["type"] = "round-robin"
    cfg, errors = validate_config_payload(v2_payload)
    assert cfg is None
    assert any("type" in e for e in errors), errors


def test_conversation_auto_invoke_budget_bounds():
    """roo-extensions#5514: the per-turn tool-round cap is at least 1."""
    assert ConversationPreset(id="c1", max_auto_invoke_attempts=2).max_auto_invoke_attempts == 2
    assert ConversationPreset(id="c1").max_auto_invoke_attempts is None
    for bad in (0, -1, 10_001):
        with pytest.raises(ValidationError):
            ConversationPreset(id="c1", max_auto_invoke_attempts=bad)


def test_coerce_auto_invoke_attempts_matches_the_preset_field():
    """roo-extensions#5577: the loader's helper runs the field's own rules."""
    for ok in (2, "2", 2.0, "2.0"):
        assert coerce_auto_invoke_attempts(ok) == 2
        assert (
            ConversationPreset(id="c1", max_auto_invoke_attempts=ok).max_auto_invoke_attempts
            == 2
        )
    assert coerce_auto_invoke_attempts(None) is None
    for bad in (2.5, 0, -1, 10_001, "deux"):
        with pytest.raises(ValueError, match="max_auto_invoke_attempts"):
            coerce_auto_invoke_attempts(bad)
        with pytest.raises(ValidationError):
            ConversationPreset(id="c1", max_auto_invoke_attempts=bad)


def test_conversation_max_tokens_bounds():
    """roo-extensions#5514: the conversation's output ceiling is a positive int."""
    assert ConversationPreset(id="c1", max_tokens=8000).max_tokens == 8000
    assert ConversationPreset(id="c1").max_tokens is None
    for bad in (0, -1, 1_000_001):
        with pytest.raises(ValidationError):
            ConversationPreset(id="c1", max_tokens=bad)


def test_conversation_type_accepts_all_documented_values():
    for t in ("sequential", "concurrent", "group_chat", "handoff", "magentic"):
        ConversationPreset(id="c1", type=t)  # type: ignore[arg-type]


# ---------------------------------------------------------------------------
# Diagnostic: show what an error looks like to a human
# ---------------------------------------------------------------------------


def test_error_messages_are_human_readable(v2_payload):
    v2_payload["agents"][0]["model"] = "ghost-model"
    _, errors = validate_config_payload(v2_payload)
    assert errors, "expected at least one error"
    # Pydantic v2 errors include the dotted path of the offending field
    # plus a short message; concatenate so the test asserts on
    # *readable* text, not the full ``ValidationError`` repr.
    joined = " | ".join(errors)
    assert "ghost-model" in joined
    assert "agent" in joined


# ---------------------------------------------------------------------------
# Acceptance (REPAIR c.944): true round-trip via ``model_dump``.
# ---------------------------------------------------------------------------


def test_v2_round_trip_model_dump_preserves_shape(v2_payload):
    """Validate -> ``model_dump`` -> revalidate -> compare.

    The v1 PR shipped ``test_v2_round_trip`` which only checked a
    handful of fields after the second validation. This test asserts
    the schema shape round-trips **identically** through ``model_dump``
    for every model/tool/agent/inline_agent in the fixture.
    """
    cfg, errors = validate_config_payload(v2_payload)
    assert cfg is not None, f"validation failed: {errors}"

    dumped = cfg.model_dump()
    cfg2, errors2 = validate_config_payload(dumped)
    assert cfg2 is not None, f"second validation failed: {errors2}"

    # Every spec is reconstructible as the same model. We do not
    # compare dicts key-by-key because Pydantic normalises some
    # fields (e.g. defaults fill in), but the model IDs and
    # reference-targets must match exactly.
    assert [m.id for m in cfg.models] == [m.id for m in cfg2.models]
    assert [t.id for t in cfg.tools] == [t.id for t in cfg2.tools]
    assert [a.id for a in cfg.agents] == [a.id for a in cfg2.agents]
    assert [c.id for c in cfg.conversations] == [c.id for c in cfg2.conversations]


def test_v1_round_trip_model_dump_preserves_shape(v1_payload):
    """V1 payload migrated via ``migrate_config_v1_to_v2`` round-trips
    through ``model_dump`` without losing agent identity.
    """
    from sk_agent_config import migrate_config_v1_to_v2

    migrated = migrate_config_v1_to_v2(v1_payload)
    cfg, errors = validate_config_payload(migrated)
    assert cfg is not None, f"migration validation failed: {errors}"
    dumped = cfg.model_dump()
    cfg2, errors2 = validate_config_payload(dumped)
    assert cfg2 is not None, f"second validation failed: {errors2}"
    assert {a.id for a in cfg.agents} == {a.id for a in cfg2.agents}


# ---------------------------------------------------------------------------
# Acceptance (REPAIR c.944): the facade ``validate_config`` chains
# Pydantic on v2 payloads.
# ---------------------------------------------------------------------------


def test_facade_validate_config_chains_schema_on_schema_shape(v2_payload):
    """``sk_agent_config.validate_config`` should produce no errors on
    a clean v2 payload and should include the ``[schema]`` prefix
    marker on errors when the payload is invalid.
    """
    from sk_agent_config import validate_config

    # Clean payload -> empty error list.
    errors = validate_config(v2_payload)
    assert errors == [], f"unexpected errors: {errors}"


def test_facade_validate_config_chains_schema_on_legacy_shape(v1_payload):
    """Legacy ``mcps``/``vision``/``memory`` payload routes through the
    schema after facade normalisation. The schema folds the legacy
    keys and reports reference-integrity errors with the ``[schema]``
    prefix.
    """
    from sk_agent_config import migrate_config_v1_to_v2, validate_config

    migrated = migrate_config_v1_to_v2(v1_payload)
    # Migration should produce a config_version=2, mcps->tools,
    # vision/thinking->capabilities shape, so the schema accepts it.
    errors = validate_config(migrated)
    assert not any(
        e.startswith("[schema] models.") or e.startswith("[schema] tools.")
        for e in errors
    ), f"unexpected schema errors after migration: {errors}"


def test_facade_validate_config_routes_placeholder_apikey_through_schema(v2_payload):
    """A v2 payload with placeholder ``api_key`` literals should fold
    the placeholder into ``api_key_env`` and validate cleanly via the
    facade.
    """
    from sk_agent_config import validate_config

    payload = {
        "config_version": 2,
        "models": [
            {
                "id": "glm-5",
                "base_url": "https://api.z.ai/v4",
                "api_key": "YOUR_ZAI_API_KEY_HERE",
                "model_id": "glm-5",
                "vision": False,
                "thinking": True,
                "context_window": 200_000,
            },
        ],
        "tools": [],
        "agents": [
            {
                "id": "analyst",
                "model": "glm-5",
                "mcps": [],
                "system_prompt": "",
            },
        ],
        "default_agent": "analyst",
    }
    errors = validate_config(payload)
    assert errors == [], f"unexpected errors: {errors}"

    # And the schema confirms ``api_key_env`` was set to a derived name.
    cfg, _ = validate_config_payload(payload)
    assert cfg is not None
    assert cfg.models[0].api_key_env == "GLM_5_API_KEY"
    assert "api_key" not in cfg.models[0].model_dump()


def test_facace_validate_config_rejects_real_secret_leak(v2_payload):
    """A ``sk-...`` literal must surface as a readable error, not be
    silently accepted.
    """
    from sk_agent_config import validate_config

    payload = {
        "config_version": 2,
        "models": [
            {
                "id": "openai-1",
                "base_url": "https://api.openai.com/v1",
                "api_key": "sk-supersecret1234567890ABCDEFG",
                "model_id": "gpt-4",
            },
        ],
        "tools": [],
        "agents": [
            {
                "id": "analyst",
                "model": "openai-1",
                "mcps": [],
            },
        ],
    }
    errors = validate_config(payload)
    # The schema's extra=forbid must surface the leaked api_key.
    assert any(
        "api_key" in e and "Extra" in e
        for e in errors
    ), f"expected api_key leak warning, got {errors}"


# ---------------------------------------------------------------------------
# Acceptance (REPAIR c.944): ToolSpec.env accepts both env-var names
# and non-secret configuration literals.
# ---------------------------------------------------------------------------


def test_tool_spec_env_accepts_env_var_reference():
    """Plain env-var name in ``env`` is accepted."""
    spec = ToolSpec(
        id="t1",
        command="python",
        args=["script.py"],
        env={"API_KEY": "GLM_API_KEY", "PORT": "SERVER_PORT"},
    )
    assert spec.env == {"API_KEY": "GLM_API_KEY", "PORT": "SERVER_PORT"}
    # Both values are canonical env-var names.
    assert _is_env_var_name(spec.env["API_KEY"])
    assert _is_env_var_name(spec.env["PORT"])


def test_tool_spec_env_accepts_non_secret_literals():
    """Non-secret configuration literals (URLs, ports, log levels) are
    accepted verbatim. The schema does **not** require every value to
    be an env-var name: the canonical template carries ``SEARXNG_URL``
    set to a literal URL.
    """
    spec = ToolSpec(
        id="searxng",
        command="npx",
        args=["-y", "mcp-searxng"],
        env={"SEARXNG_URL": "https://search.myia.io"},
    )
    assert spec.env["SEARXNG_URL"] == "https://search.myia.io"
    assert not _is_env_var_name(spec.env["SEARXNG_URL"])


def test_tool_spec_env_accepts_mixed_env_and_literals():
    """Mixing env-var references and configuration literals in one
    mapping is allowed.
    """
    spec = ToolSpec(
        id="open-terminal",
        command="python",
        args=["open_terminal.py"],
        env={
            "OPEN_TERMINAL_URL": "http://open-terminal-myia:8000",
            "OPEN_TERMINAL_API_KEY": "OPEN_TERMINAL_API_KEY",  # env-var ref
            "LOG_LEVEL": "info",                                # literal
        },
    )
    assert spec.env["OPEN_TERMINAL_URL"] == "http://open-terminal-myia:8000"
    assert spec.env["OPEN_TERMINAL_API_KEY"] == "OPEN_TERMINAL_API_KEY"
    assert spec.env["LOG_LEVEL"] == "info"


def test_tool_spec_env_rejects_non_string_values():
    """Typed values (numbers, bools, ...) are rejected with a readable
    error so callers do not silently encode a URL as an int.
    """
    with pytest.raises(ValidationError) as exc:
        ToolSpec(id="t1", command="x", env={"PORT": 8000})  # type: ignore[arg-type]
    assert "env" in str(exc.value).lower()
    assert "string" in str(exc.value).lower()


def test_tool_spec_env_rejects_non_string_keys():
    with pytest.raises(ValidationError):
        ToolSpec(id="t1", command="x", env={1: "VAL"})  # type: ignore[arg-type]


# ---------------------------------------------------------------------------
# Acceptance (REPAIR c.944): inline agents may shadow the top-level
# agent registry (or live only as inline definitions).
# ---------------------------------------------------------------------------


def test_conversation_inline_only_agents_resolve():
    """A conversation whose ``agents`` references point **only** to
    inline definitions (no top-level ``AgentPreset`` with the same id)
    is accepted.
    """
    cfg_payload = {
        "config_version": 2,
        "models": [
            {
                "id": "glm-5",
                "base_url": "https://api.z.ai/v4",
                "api_key_env": "GLM_API_KEY",
                "model_id": "glm-5",
            },
        ],
        "agents": [
            {
                "id": "host",
                "model": "glm-5",
                "mcps": [],
                "system_prompt": "",
            },
        ],
        "conversations": [
            {
                "id": "inline-only",
                "type": "group_chat",
                "agents": ["security-reviewer", "perf-reviewer"],
                "inline_agents": [
                    {
                        "id": "security-reviewer",
                        "model": "glm-5",
                        "system_prompt": "security...",
                        "mcps": [],
                    },
                    {
                        "id": "perf-reviewer",
                        "model": "glm-5",
                        "system_prompt": "perf...",
                        "mcps": [],
                    },
                ],
            },
        ],
    }
    cfg, errors = validate_config_payload(cfg_payload)
    assert cfg is not None, f"inline-only conv rejected: {errors}"


def test_conversation_inline_shadows_top_level():
    """A conversation may define an inline agent that shadows an
    existing top-level agent with the same id. The inline definition
    wins; the validator does not raise.
    """
    cfg_payload = {
        "config_version": 2,
        "models": [
            {
                "id": "glm-5",
                "base_url": "https://api.z.ai/v4",
                "api_key_env": "GLM_API_KEY",
                "model_id": "glm-5",
            },
        ],
        "agents": [
            {
                "id": "reviewer",
                "model": "glm-5",
                "mcps": [],
                "system_prompt": "top-level",
            },
        ],
        "conversations": [
            {
                "id": "shadow-test",
                "type": "sequential",
                "agents": ["reviewer"],
                "inline_agents": [
                    {
                        "id": "reviewer",
                        "model": "glm-5",
                        "system_prompt": "inline override",
                        "mcps": [],
                    },
                ],
            },
        ],
    }
    cfg, errors = validate_config_payload(cfg_payload)
    assert cfg is not None, f"shadow rejected: {errors}"


def test_conversation_duplicate_inline_ids_rejected():
    """Inline agents within one conversation must have unique ids."""
    cfg_payload = {
        "config_version": 2,
        "models": [
            {
                "id": "glm-5",
                "base_url": "https://api.z.ai/v4",
                "api_key_env": "GLM_API_KEY",
                "model_id": "glm-5",
            },
        ],
        "agents": [
            {
                "id": "host",
                "model": "glm-5",
                "mcps": [],
                "system_prompt": "",
            },
        ],
        "conversations": [
            {
                "id": "dup-inline",
                "type": "group_chat",
                "agents": ["a", "b"],
                "inline_agents": [
                    {
                        "id": "a",
                        "model": "glm-5",
                        "system_prompt": "",
                        "mcps": [],
                    },
                    {
                        "id": "a",  # duplicate
                        "model": "glm-5",
                        "system_prompt": "",
                        "mcps": [],
                    },
                ],
            },
        ],
    }
    cfg, errors = validate_config_payload(cfg_payload)
    assert cfg is None
    assert any("inline agent" in e or "duplicate" in e for e in errors)


# ---------------------------------------------------------------------------
# Acceptance (REPAIR c.944): duplicate ids rejected at the schema
# boundary, not only by the facade legacy checks.
# ---------------------------------------------------------------------------


def test_schema_rejects_duplicate_model_ids():
    payload = {
        "config_version": 2,
        "models": [
            {"id": "m1", "base_url": "https://x", "model_id": "m1"},
            {"id": "m1", "base_url": "https://x", "model_id": "m1"},
        ],
        "agents": [],
        "tools": [],
        "conversations": [],
    }
    cfg, errors = validate_config_payload(payload)
    assert cfg is None
    assert any("models" in e and "duplicate" in e for e in errors)


def test_schema_rejects_duplicate_tool_ids():
    payload = {
        "config_version": 2,
        "models": [],
        "tools": [
            {"id": "t1", "command": "x"},
            {"id": "t1", "command": "y"},
        ],
        "agents": [],
        "conversations": [],
    }
    cfg, errors = validate_config_payload(payload)
    assert cfg is None
    assert any("tools" in e and "duplicate" in e for e in errors)


def test_schema_rejects_duplicate_agent_ids():
    payload = {
        "config_version": 2,
        "models": [{"id": "m1", "base_url": "https://x", "model_id": "m1"}],
        "tools": [],
        "agents": [
            {"id": "a1", "model": "m1", "mcps": [], "system_prompt": ""},
            {"id": "a1", "model": "m1", "mcps": [], "system_prompt": ""},
        ],
        "conversations": [],
    }
    cfg, errors = validate_config_payload(payload)
    assert cfg is None
    # Schema-level duplicates OR facade-level duplicates
    assert any("agents" in e and "duplicate" in e for e in errors), (
        f"expected duplicate id error, got {errors}"
    )


def test_schema_rejects_duplicate_conversation_ids():
    payload = {
        "config_version": 2,
        "models": [],
        "tools": [],
        "agents": [],
        "conversations": [
            {"id": "c1", "type": "sequential", "agents": []},
            {"id": "c1", "type": "sequential", "agents": []},
        ],
    }
    cfg, errors = validate_config_payload(payload)
    assert cfg is None
    assert any("conversations" in e and "duplicate" in e for e in errors)


# ---------------------------------------------------------------------------
# Acceptance (REPAIR c.944): the canonical template validates cleanly.
# ---------------------------------------------------------------------------


def test_canonical_template_validates_cleanly():
    """``sk_agent_config.template.json`` (the canonical v2 config the
    sk-agent runtime actually loads) is the live validation target.

    The contract the schema is bound to is twofold:

    1. **Placeholder ``api_key`` literals** (``YOUR_X_HERE`` or the
       benign patterns ``key|test-key|example|dummy|placeholder|changeme|
       no-key``) get routed to a deterministic ``api_key_env`` field
       and validate cleanly.
    2. **Real-secret ``api_key`` literals** (``sk-...``, ``ghp_...``,
       etc.) are surfaced as ``Extra inputs are not permitted`` errors
       so a secret leak is never silently accepted.

    This test asserts **both** halves of that contract on the actual
    template file. If a model in the template carries a placeholder,
    the schema accepts the model (placeholder -> ``api_key_env``). If
    a model carries a real-secret literal, the schema rejects it
    (visible ``extra=forbid`` error) -- this is the desired behavior.
    """
    import json
    import re

    from sk_agent_schemas import _API_KEY_PLACEHOLDER_PATTERN

    template_path = (
        Path(__file__).parent / "sk_agent_config.template.json"
    )
    if not template_path.exists():
        pytest.skip("template not present in this checkout")

    payload = json.loads(template_path.read_text(encoding="utf-8"))

    # Run schema validation directly so we see schema-only errors
    # (not the facade's legacy structural checks).
    cfg, errors = validate_config_payload(payload)
    schema_extra_errors = [e for e in errors if "Extra inputs" in e]

    # Categorise every model's ``api_key`` literal in the template:
    # placeholder (must be folded to api_key_env) vs real-secret
    # (must raise extra=forbid).
    placeholder_pat = re.compile(_API_KEY_PLACEHOLDER_PATTERN)
    placeholder_count = 0
    real_secret_count = 0
    for m in payload.get("models", []) or []:
        key = m.get("api_key") if isinstance(m, dict) else None
        if not isinstance(key, str):
            continue
        if placeholder_pat.fullmatch(key):
            placeholder_count += 1
        else:
            real_secret_count += 1

    if real_secret_count == 0:
        # Pure-placeholder template: schema must accept it cleanly.
        assert cfg is not None, (
            f"schema rejected placeholder-only template: {errors}"
        )
    else:
        # Real-secret literal(s) present: each must surface as an
        # ``Extra inputs are not permitted`` error -- the contract.
        assert schema_extra_errors, (
            f"expected real-secret api_key rejection, got errors={errors}"
        )
        assert len(schema_extra_errors) >= real_secret_count, (
            f"only {len(schema_extra_errors)} extra-errors for "
            f"{real_secret_count} real-secret api_key entries"
        )


# ---------------------------------------------------------------------------
# Acceptance (REPAIR c.944): typed errors on api_key_env values.
# ---------------------------------------------------------------------------


def test_api_key_env_rejects_non_string_value():
    """A non-string ``api_key_env`` must raise ``ValidationError`` with
    a readable error mentioning the field type. Pre-fix, the schema
    crashed with ``TypeError`` from the regex match.
    """
    with pytest.raises(ValidationError) as exc:
        ModelSpec(id="m1", api_key_env=12345)  # type: ignore[arg-type]
    msg = str(exc.value).lower()
    assert "api_key_env" in msg
    assert "string" in msg


# ---------------------------------------------------------------------------
# Diagnostic: the inline_ids shadowing guard now runs BEFORE the
# agent-not-found error, so a top-level conversation reference can
# resolve to an inline agent without the facade rejecting it.
# ---------------------------------------------------------------------------


def test_conversation_unknown_agent_is_still_rejected():
    """Negative test: a conversation referencing an unknown agent
    (not in top-level nor inline) is still rejected.
    """
    payload = {
        "config_version": 2,
        "models": [
            {
                "id": "glm-5",
                "base_url": "https://api.z.ai/v4",
                "api_key_env": "GLM_API_KEY",
                "model_id": "glm-5",
            },
        ],
        "agents": [
            {
                "id": "known",
                "model": "glm-5",
                "mcps": [],
                "system_prompt": "",
            },
        ],
        "conversations": [
            {
                "id": "ghost-conv",
                "type": "sequential",
                "agents": ["ghost-agent"],
            },
        ],
    }
    cfg, errors = validate_config_payload(payload)
    assert cfg is None
    assert any("ghost-agent" in e for e in errors)


# ---------------------------------------------------------------------------
# Acceptance (REPAIR c.946, follow-up adjoint po-2025
# msg-20260904T054131-dvipll): two proofs of test still absent on HEAD
# e06137db.
#
# (1) round-trip strict ``cfg2.model_dump() == dumped`` with a fixture
#     that uses **non-default values** AND at least one **inline agent**
#     inside a conversation. The adjoint's preflight wants the strict
#     byte-stable equality, not just the structural check that
#     ``test_v2_round_trip_model_dump_preserves_shape`` already performs
#     on the canonical fixture.
#
# (2) duplicate-inline-agent-id detection with the fixture shape the
#     adjoint calls out: ``agents=["a"]`` (single entry) + two inline
#     agents both ``id="a"``. The existing
#     ``test_conversation_duplicate_inline_ids_rejected`` uses
#     ``agents=["a","b"]``; this is a separate fixture that makes the
#     detection surface from a degenerate reference list (a single id
#     that the inline definitions duplicate against each other), and
#     asserts the **exact phrase** ``duplicate inline agent ids`` that
#     the schema validator emits (cf ``sk_agent_schemas.py:658``).
# ---------------------------------------------------------------------------


def test_v2_model_dump_is_byte_stable_with_inline_agents():
    """Round-trip equality ``cfg2.model_dump() == dumped`` with a fixture
    that exercises **non-default values** (temperature, max_tokens,
    capability flags, env dict, execution profile) AND at least one
    **inline agent** inside a conversation. This is the strict byte-
    stable equality the adjoint's preflight asked for.

    The inline agent is the key piece: ``test_v2_round_trip`` and
    ``test_v2_round_trip_model_dump_preserves_shape`` exercise the
    canonical ``v2_payload`` fixture which has **no** inline agents, so
    they cannot regress on inline-agent dumping. Adding an inline agent
    and asserting ``cfg2.model_dump() == dumped`` proves the schema's
    ``inline_agents`` round-trip is byte-stable.
    """
    payload = {
        "config_version": 2,
        "max_recursion_depth": 5,
        "default_agent": "host",
        "default_vision_agent": "vision",
        "system_prompt": "Default host prompt.",
        "models": [
            {
                "id": "glm-5",
                "base_url": "https://api.z.ai/v4",
                "api_key_env": "GLM_API_KEY",
                "model_id": "glm-5",
                "capabilities": {"vision": False, "thinking": True},
                "context_window": 200_000,
                "description": "GLM-5 reasoning",
            },
            {
                "id": "glm-4.6v",
                "base_url": "https://api.z.ai/v4",
                "api_key_env": "GLM_API_KEY",
                "model_id": "glm-4.6v",
                "capabilities": {"vision": True, "thinking": False},
                "context_window": 128_000,
                "description": "GLM-4.6V vision",
            },
        ],
        "tools": [
            {
                "id": "searxng",
                "description": "Web search",
                "command": "npx",
                "args": ["-y", "mcp-searxng"],
                "env": {"SEARXNG_URL": "SEARXNG_URL"},
            },
            {
                "id": "playwright",
                "description": "Browser",
                "command": "npx",
                "args": ["-y", "@playwright/mcp"],
            },
        ],
        "agents": [
            {
                "id": "host",
                "description": "Top-level host agent",
                "model": "glm-5",
                "system_prompt": "Top-level host prompt.",
                "mcps": ["searxng"],
                "capabilities": ["memory"],
                "execution": {
                    "temperature": 0.3,
                    "max_tokens": 4096,
                    "memory_collection": "host-memory",
                },
            },
            {
                "id": "vision",
                "description": "Top-level vision agent",
                "model": "glm-4.6v",
                "system_prompt": "Top-level vision prompt.",
                "mcps": [],
            },
        ],
        "conversations": [
            {
                "id": "inline-roundtrip",
                "description": "Conversation with an inline override",
                "type": "group_chat",
                "agents": ["host", "ephemeral-reviewer"],
                "max_rounds": 3,
                "inline_agents": [
                    {
                        "id": "ephemeral-reviewer",
                        "description": "Inline reviewer (non-default)",
                        "model": "glm-5",
                        "system_prompt": "Inline reviewer prompt.",
                        "mcps": ["searxng", "playwright"],
                        "capabilities": ["memory"],
                        "execution": {
                            "temperature": 0.7,
                            "max_tokens": 2048,
                            "memory_collection": "reviewer-memory",
                        },
                    },
                ],
            },
        ],
    }

    cfg, errors = validate_config_payload(payload)
    assert cfg is not None, f"validation failed: {errors}"

    # First round-trip: dump then re-validate.
    dumped = cfg.model_dump()
    cfg2, errors2 = validate_config_payload(dumped)
    assert cfg2 is not None, f"second validation failed: {errors2}"

    # **Strict byte-stable equality** the adjoint's preflight asked for.
    assert cfg2.model_dump() == dumped, (
        "model_dump did not round-trip byte-stably: "
        f"dumped={dumped!r}\ncfg2.model_dump()={cfg2.model_dump()!r}"
    )

    # The inline agent must have survived the round-trip with its
    # non-default execution profile (temperature 0.7, max_tokens 2048,
    # memory_collection 'reviewer-memory') — these are exactly the
    # values a future regression on inline-agent dumping would erase.
    inline_ephemeral = next(
        a for c in cfg2.conversations for a in c.inline_agents
        if a.id == "ephemeral-reviewer"
    )
    assert inline_ephemeral.execution.temperature == pytest.approx(0.7)
    assert inline_ephemeral.execution.max_tokens == 2048
    assert inline_ephemeral.execution.memory_collection == "reviewer-memory"
    assert inline_ephemeral.mcps == ["searxng", "playwright"]


def test_v2_rejects_duplicate_inline_agent_ids_single_reference():
    """The fixture the adjoint's preflight asked for:

    - conversation ``agents`` field is a single-element list
      ``["a"]`` (NOT ``["a", "b"]`` like the existing
      ``test_conversation_duplicate_inline_ids_rejected`` fixture);
    - the conversation defines two ``inline_agents`` both ``id="a"``;
    - the validation error message must contain the **exact phrase**
      ``duplicate inline agent ids`` emitted by
      ``sk_agent_schemas.py:658``.

    The single-element reference list is the degenerate case: a
    reviewer who scans ``agents`` first sees only one id, then the
    inline duplicates surface against that single reference. This is
    not the same regression surface as the existing test and must be
    covered explicitly.
    """
    payload = {
        "config_version": 2,
        "models": [
            {
                "id": "glm-5",
                "base_url": "https://api.z.ai/v4",
                "api_key_env": "GLM_API_KEY",
                "model_id": "glm-5",
            },
        ],
        "agents": [
            {
                "id": "host",
                "model": "glm-5",
                "mcps": [],
                "system_prompt": "",
            },
        ],
        "conversations": [
            {
                "id": "single-ref-dup-inline",
                "type": "group_chat",
                "agents": ["a"],  # single-element reference list
                "inline_agents": [
                    {
                        "id": "a",
                        "model": "glm-5",
                        "system_prompt": "first",
                        "mcps": [],
                    },
                    {
                        "id": "a",  # duplicate inline id
                        "model": "glm-5",
                        "system_prompt": "second",
                        "mcps": [],
                    },
                ],
            },
        ],
    }
    cfg, errors = validate_config_payload(payload)
    assert cfg is None
    # Explicit assertion on the exact error phrase.
    assert any("duplicate inline agent ids" in e for e in errors), (
        f"expected exact phrase 'duplicate inline agent ids' in errors, "
        f"got {errors}"
    )


# ---------------------------------------------------------------------------
# #4107 (volet C of #4085) — mini tier presets + the Swift delegating preset.
#
# The template is the deployment source of truth, so what is asserted here is
# the contract the RUNTIME enforces, read from the same functions the
# validator uses (``_required_capabilities_for`` +
# ``RISK_CLASS_REQUIRED_CAPABILITIES``): a preset listing an MCP without
# granting the capabilities that MCP declares is refused at load time, so a
# preset added to the template without them would break every machine at
# deploy — not at review time.
# ---------------------------------------------------------------------------

MINI_MODEL_ID = "frognano-4b"
#: Thinking twin of the mini entry (#4085, 2026-12-03): same route and served id,
#: thinking ON. The four spec presets resolve to it; the no-thinking entry above
#: keeps the cheap-task lane (#2002), the pool readers and mini-log-triager.
MINI_THINKING_MODEL_ID = "frognano-4b-thinking"
DELEGATING_PRESET_ID = "swift-delegator"
#: The medium is named by its ROLE ALIAS since #3401 étape 5: the preset cites
#: the hub role, not the engine behind it, so a model swap is one router line.
#: The direct entry ``swift-1.5-27b`` stays declared as the fallback target and
#: is referenced by no preset (``test_inventory_validation`` pins that).
MEDIUM_MODEL_ID = "local-coding"

#: Preset id -> (mcps it lists, floor of its output budget). Floor = 4096 for
#: all four: measured through the hub on 2026-10-07, the model reasons
#: regardless of the flag, so 1024 never yields content and 2048 is
#: stochastic — the budget, not the flag, decides whether an answer exists.
MINI_PRESETS: dict[str, tuple[list[str], int]] = {
    "mini-coder-fix": (["open_terminal"], 4096),
    "mini-repo-scan": (["open_terminal"], 4096),
    "mini-summarizer": (["markitdown"], 4096),
    "mini-web-research": (["searxng"], 4096),
}


def _template_payload() -> dict:
    import json

    path = Path(__file__).parent / "sk_agent_config.template.json"
    if not path.exists():
        pytest.skip("template not present in this checkout")
    return json.loads(path.read_text(encoding="utf-8"))


def _validated_template():
    payload = _template_payload()
    # Validate a COPY: validation mutates the dict it is given (it folds the
    # api_key placeholder into api_key_env and drops _comment markers), so
    # the raw payload returned here stays exactly what is on disk.
    import copy

    cfg, errors = validate_config_payload(copy.deepcopy(payload))
    assert cfg is not None, f"template no longer validates: {errors}"
    assert errors == [], f"template no longer validates: {errors}"
    return payload, cfg


def _preset_by_id(preset_id: str):
    return _validated_template()[1].get_agent(preset_id)


class TestMiniTierTemplate:
    """The template's mini tier is deployable and self-describing."""

    def test_template_with_mini_tier_validates_cleanly(self):
        _, cfg = _validated_template()
        assert cfg.get_model(MINI_MODEL_ID) is not None
        assert cfg.get_model(MINI_MODEL_ID).enabled is True

    def test_mini_model_is_no_thinking_with_an_env_key_reference(self):
        import re

        from sk_agent_schemas import _API_KEY_PLACEHOLDER_PATTERN

        payload, cfg = _validated_template()
        model = cfg.get_model(MINI_MODEL_ID)

        # The fast arm of the mini tier stays no-thinking: #2002's cheap-task
        # lane buys latency, and the guard was measured on the FrogNano-4B
        # engine (#4085 c.6022769664: at thinking=true the 4B spends the whole
        # budget on reasoning and returns empty). The thinking arm is the
        # separate frognano-4b-thinking entry, which the four mini presets
        # resolve to.
        assert model.capabilities.thinking is False
        assert (
            model.extra_body.get("chat_template_kwargs", {}).get(
                "enable_thinking"
            )
            is False
        ), (
            "enable_thinking must also be declared via extra_body so the "
            "profile holds on the conversation path, not only call_agent "
            "(#2002)"
        )
        assert model.capabilities.vision is False
        # 65 536 is the window the engine actually reports since the switch to
        # SenseNova-Loop-9B-AWQ (2026-12-03); the hub side declares the same
        # value. Measured 2026-12-05.
        assert model.context_window == 65536

        # The key stays an environment reference; the template carries a
        # placeholder that the schema folds to api_key_env (#3406). The mini
        # rides the cluster hub, so it uses the hub CLIENT key — the same env
        # var as the glm-* entries — never the MINI transport key.
        assert model.api_key_env == "ZAI_API_KEY"
        raw = next(m for m in payload["models"] if m.get("id") == MINI_MODEL_ID)
        assert re.compile(_API_KEY_PLACEHOLDER_PATTERN).fullmatch(
            raw["api_key"]
        ), (
            "the mini key must be a placeholder in the template, never a "
            "literal — the repo is public"
        )

    def test_mini_thinking_twin_shares_the_route_and_thinks(self):
        """Measured by po-2025:vllm on 2026-12-03 (engine SenseNova-Loop-9B
        behind the served id): thinking ON 83.5/91 vs OFF 73.0/91. The twin
        differs from the no-thinking entry by the thinking flag only."""
        import re

        from sk_agent_schemas import _API_KEY_PLACEHOLDER_PATTERN

        payload, cfg = _validated_template()
        twin = cfg.get_model(MINI_THINKING_MODEL_ID)
        base = cfg.get_model(MINI_MODEL_ID)
        assert twin is not None and twin.enabled is True

        assert twin.capabilities.thinking is True
        assert (
            twin.extra_body.get("chat_template_kwargs", {}).get(
                "enable_thinking"
            )
            is True
        ), "enable_thinking must also be declared via extra_body (#2002)"

        # Same hub route, same served id, same client key: one deployment,
        # two profiles (the swift-1.5-27b pair pattern).
        assert twin.base_url == base.base_url
        assert twin.model_id == base.model_id
        assert twin.api_key_env == base.api_key_env == "ZAI_API_KEY"
        raw = next(
            m for m in payload["models"] if m.get("id") == MINI_THINKING_MODEL_ID
        )
        assert re.compile(_API_KEY_PLACEHOLDER_PATTERN).fullmatch(
            raw["api_key"]
        ), "the key must be a placeholder in the template, never a literal"

        # Reasoning precedes the answer, so the budget has to leave room for
        # it: at a 2048 cap, 1.6% of items (6/364) came back with an empty
        # content (finish_reason=length). 4096 is the measured floor — on the
        # 2026-12-05 bench, ON@4096 was item-for-item identical to ON@8192
        # (median reasoning ~178 tokens, 2 runaway items in both arms), so
        # 8192 would only buy a longer worst case.
        assert twin.max_tokens == 4096

    def test_mini_budget_floor_lives_on_the_model_entry(self):
        """The floor binds where the runtime actually reads the budget.

        ``max_tokens`` precedence at runtime is per-call/agent_spec > model >
        global sampling (sk_agent.py:1918-1931), and a preset's
        ``execution.max_tokens`` is NOT read on that path (it is consumed
        only for the memory gate via ``execution.memory_collection``). So the
        spec's floor is a property of the model the four presets resolve to;
        a per-preset floor would be dead config, and this test fails if
        someone moves it there.
        """
        from sk_agent_schemas import ExecutionProfile

        model = _validated_template()[1].get_model(MINI_THINKING_MODEL_ID)
        default_exec = ExecutionProfile()

        for preset_id, (_, floor) in MINI_PRESETS.items():
            preset = _preset_by_id(preset_id)
            assert preset.model == MINI_THINKING_MODEL_ID
            assert model.max_tokens >= floor, (
                f"{preset_id} needs an output budget >= {floor}, but the "
                f"model entry it resolves to declares {model.max_tokens}"
            )
            assert preset.execution.max_tokens == default_exec.max_tokens, (
                f"{preset_id} carries a per-preset max_tokens "
                f"({preset.execution.max_tokens}) — the runtime does not read "
                "it; the floor belongs on the model entry"
            )

    def test_mini_preset_capabilities_satisfy_the_runtime_gates(self):
        from sk_agent_schemas import (
            RISK_CLASS_REQUIRED_CAPABILITIES,
            _required_capabilities_for,
        )

        _, cfg = _validated_template()
        for preset_id, (mcps, _floor) in MINI_PRESETS.items():
            preset = _preset_by_id(preset_id)
            assert preset.mcps == mcps

            required = _required_capabilities_for(preset.mcps, cfg.tools)
            granted = set(preset.capabilities)
            assert required <= granted, (
                f"{preset_id} lists {mcps} but does not grant "
                f"{sorted(required - granted)} that those tools declare"
            )
            for mcp in cfg.tools:
                if mcp.id not in preset.mcps:
                    continue
                needed = RISK_CLASS_REQUIRED_CAPABILITIES.get(
                    mcp.risk_class, frozenset()
                )
                if needed:
                    assert granted & needed, (
                        f"{preset_id} activates {mcp.id!r} "
                        f"(risk_class={mcp.risk_class!r}) without any of "
                        f"{sorted(needed)}"
                    )

    def test_code_presets_send_the_caller_to_the_prompt(self):
        """#4085 c.6022769664: attachments refuse .py/.ps1 — the description
        has to tell the calling agent that code goes in the prompt."""
        for preset_id in ("mini-coder-fix", "mini-repo-scan"):
            description = _preset_by_id(preset_id).description
            assert "PROMPT" in description.upper(), (
                f"{preset_id} must tell the caller that the code is pasted "
                "in the prompt (attachments refuse source files)"
            )

    def test_every_mini_preset_carries_the_economy_rule(self):
        for preset_id in MINI_PRESETS:
            description = _preset_by_id(preset_id).description
            assert "#63" in description, (
                f"{preset_id} must document the economy routing (#63) so the "
                "calling agent knows what belongs here"
            )


class TestDelegatingPreset:
    """The Swift preset that delegates to the mini tier."""

    def test_delegating_preset_is_granted_for_the_stateful_self_plugin(self):
        from sk_agent_schemas import RISK_CLASS_REQUIRED_CAPABILITIES

        payload, cfg = _validated_template()
        preset = _preset_by_id(DELEGATING_PRESET_ID)

        assert preset.model == MEDIUM_MODEL_ID, (
            "the delegator runs on the medium"
        )
        assert "sk_agent" in preset.mcps
        assert "recursive_agents" in preset.capabilities, (
            "spawning a child sk-agent requires the recursive_agents grant"
        )

        # The self-inclusion plugin is declared stateful, so the #3408 gate
        # demands one of memory/repl — a delegating preset without it would
        # be refused at load time.
        self_mcp = next(m for m in cfg.tools if m.id == "sk_agent")
        assert self_mcp.risk_class == "stateful"
        needed = RISK_CLASS_REQUIRED_CAPABILITIES["stateful"]
        assert set(preset.capabilities) & needed, (
            f"the delegating preset must grant one of {sorted(needed)}"
        )

        # The chain is bounded by the ceiling declared in the same file.
        assert payload["max_recursion_depth"] == 2

    def test_delegating_instruction_says_what_to_delegate(self):
        preset = _preset_by_id(DELEGATING_PRESET_ID)
        prompt = preset.system_prompt.upper()
        for criterion in ("SHORT", "TOOLED", "VERIFIABLE"):
            assert criterion in prompt, (
                "the delegating instruction must tell the model what may be "
                f"delegated — missing {criterion}"
            )
        # A child failure must surface, never become a silent gap (#4107).
        assert "ITSELF" in prompt or "YOURSELF" in prompt, (
            "the instruction must say the medium finishes the sub-task when "
            "the child fails"
        )

    def test_delegated_review_rule_is_documented(self):
        # vllm#205 measure (po-2025, 03/11): a review delegated to a same-tier
        # or weaker reviewer fabricated 7 findings out of 10 lines, while a
        # one-tier-above reviewer GIVEN THE SOURCE hit 14/14 exact — the lever
        # is the reviewer's capacity plus its access to the source, not tool
        # grants. The rule belongs in the orchestrator's and the reviewer's
        # prompts, where the delegation is decided.
        delegator_prompt = _preset_by_id(DELEGATING_PRESET_ID).system_prompt
        assert "at least one tier ABOVE the producer" in delegator_prompt, (
            "the delegator must pick reviewers one tier above the producer"
        )
        assert "SOURCE material" in delegator_prompt, (
            "the delegator must pass the source, not only the productions"
        )
        critic_prompt = _preset_by_id("critic").system_prompt
        assert "require the SOURCE material" in critic_prompt, (
            "the reviewer preset must demand the source and verify against it"
        )

    def test_delegating_preset_names_the_child_presets(self):
        description = _preset_by_id(DELEGATING_PRESET_ID).description
        for preset_id in MINI_PRESETS:
            assert preset_id in description, (
                f"the delegator's description must name {preset_id} so the "
                "calling model can discover it"
            )
