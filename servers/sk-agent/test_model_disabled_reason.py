"""ms#2327 review (option b) — runtime refusals for a model disabled WITH a reason.

The template declares the gap: no local route accepts images while the
medium engine is text-only (since 21/12 02:30Z, REPORTED BY ai-01, 22/12).
``local-vision`` / ``owui-vision-expert`` are therefore ``enabled: false``
with a ``disabled_reason``. These tests pin the runtime contract:

- the disabled model stays OUT of the pool, the other models stay callable;
- agent resolution refuses, TYPED, naming the agent, the model and WHY —
  same contract as ModelBaseUrlUnresolvedError (#4814) — on the explicit
  agent path, the model_id compat path and the needs-vision default path;
- an image call WITHOUT agent_id on the REAL template is refused naming
  ``vision-analyst`` / ``local-vision``: no silent answer by the text
  default agent, no opaque upstream 400;
- a model disabled WITHOUT a reason keeps the legacy warn + fall-through.
"""

import asyncio
import json

import pytest

import sk_agent
from sk_agent_config import AgentConfig, ModelConfig
from sk_agent_specs import AgentSpec, SpecError, resolve_agent_spec

_REASON = (
    "No local vision while the medium engine is text-only: the direct "
    "medium route refuses images (HTTP 400). To re-enable, measure a local "
    "route that accepts images, then set enabled=true, vision=true and "
    "remove disabled_reason on this entry."
)


def _manager(default_vision_agent="vision-analyst"):
    return sk_agent.SKAgentManager(
        sk_agent.SKAgentConfig(
            default_agent="analyst",
            default_vision_agent=default_vision_agent,
            models=[
                ModelConfig(
                    id="vision",
                    enabled=False,
                    vision=False,
                    disabled_reason=_REASON,
                ),
                ModelConfig(
                    id="silent",
                    enabled=False,
                    # No disabled_reason: legacy disabled-model behaviour.
                ),
                ModelConfig(id="local", base_url="http://localhost:8000/v1"),
            ],
            agents=[
                AgentConfig(id="analyst", model="local"),
                AgentConfig(id="vision-analyst", model="vision"),
                AgentConfig(id="silent-agent", model="silent"),
            ],
        )
    )


def test_pool_skips_disabled_models_and_serves_the_others():
    mgr = _manager()
    asyncio.run(mgr._init_model_pool())
    assert "vision" not in mgr._openai_clients
    assert "silent" not in mgr._openai_clients
    assert "local" in mgr._openai_clients


def test_disabled_model_with_reason_refused_typed():
    mgr = _manager()
    with pytest.raises(sk_agent.ModelDisabledError) as ei:
        asyncio.run(mgr._get_or_create_agent("vision-analyst"))
    assert ei.value.to_payload() == {
        "error": "model_disabled",
        "agent_id": "vision-analyst",
        "model_id": "vision",
        "reason": _REASON,
    }
    # Refusal happens BEFORE creation: no agent may exist afterwards.
    assert "vision-analyst" not in mgr._sk_agents


def test_call_agent_refuses_the_explicit_agent_typed():
    """The caller asked for THIS agent: another agent must not answer."""
    mgr = _manager()
    result = asyncio.run(mgr.call_agent(prompt="read this", agent_id="vision-analyst"))
    assert result["error"] == "model_disabled"
    assert result["agent_id"] == "vision-analyst"
    assert result["model_id"] == "vision"
    assert "text-only" in result["reason"]
    assert result["status"] == sk_agent.STATUS_ERROR
    assert result["conversation_id"]
    # No LLM call, no agent created, nothing answered under the requested id.
    assert not mgr._sk_agents
    assert "agent_used" not in result


def test_image_call_without_agent_refuses_at_the_vision_default():
    """needs_vision routes to the default vision agent: the refusal must
    surface there — not fall through to the default TEXT agent."""
    mgr = _manager()
    result = asyncio.run(mgr.call_agent(prompt="what is in this image?", attachment="x.png"))
    assert result["error"] == "model_disabled"
    assert result["agent_id"] == "vision-analyst"
    assert result["model_id"] == "vision"
    assert "text-only" in result["reason"]


def test_model_id_compat_path_also_refuses():
    mgr = _manager()
    result = asyncio.run(mgr.call_agent(prompt="hi", model_id="vision"))
    assert result["error"] == "model_disabled"
    assert result["model_id"] == "vision"


def test_disabled_without_reason_keeps_the_legacy_fall_through():
    """Opt-in gate: the reason is what turns the silent fallback into a
    typed refusal. Without it, TestModelEnabled/TestAgentResolution keep
    their historical behaviour (warn, fall through to the default agent)."""
    mgr = _manager()

    async def fake_handle_text(agent_id, agent, prompt, conversation_id, include_steps,
                               model_override=None, sampling_override=None, turn=None):
        return {"response": "ok", "agent_used": agent_id, "model_used": "stub"}

    mgr._handle_text = fake_handle_text
    result = asyncio.run(mgr.call_agent(prompt="hi", agent_id="silent-agent"))
    assert "error" not in result, result
    assert result["agent_used"] == "analyst", (
        "legacy behaviour: no reason declared -> fall through to the default agent"
    )
    assert "analyst" in mgr._sk_agents


def test_list_agents_drops_the_disabled_agents_but_not_the_others():
    mgr = _manager()
    listed = mgr.list_agents()
    ids = {a["id"] for a in listed}
    assert "vision-analyst" not in ids
    assert "silent-agent" not in ids
    assert "analyst" in ids


def test_spec_path_carries_the_disabled_reason():
    cfg = _manager().config
    base = cfg.get_agent("analyst")
    with pytest.raises(SpecError) as ei:
        resolve_agent_spec(cfg, AgentSpec(model="vision"), base)
    assert any(d == f"disabled reason: {_REASON}" for d in ei.value.details)
    assert any(d.startswith("enabled models:") for d in ei.value.details)


def test_spec_path_without_reason_keeps_the_legacy_details():
    cfg = _manager().config
    base = cfg.get_agent("analyst")
    with pytest.raises(SpecError) as ei:
        resolve_agent_spec(cfg, AgentSpec(model="silent"), base)
    assert not any(d.startswith("disabled reason:") for d in ei.value.details)


def test_spec_extends_the_vision_preset_with_an_image_refuses_with_reason():
    """agent_spec extends=vision-analyst: the spec validation refuses the
    disabled model BEFORE the legacy resolution, so the reason surfaces in
    the SpecError details rather than as the model_disabled payload."""
    mgr = _manager()
    result = asyncio.run(
        mgr.call_agent(
            prompt="read this",
            attachment="x.png",
            agent_spec={"extends": "vision-analyst"},
        )
    )
    assert result["error"] == "agent_spec refused: model 'vision' not found or disabled"
    assert f"disabled reason: {_REASON}" in result["details"]
    assert not mgr._sk_agents


def test_disabled_reason_round_trips_only_when_set():
    with_reason = ModelConfig.from_dict(
        {"id": "vision", "enabled": False, "disabled_reason": _REASON}
    )
    assert with_reason.disabled_reason == _REASON
    assert ModelConfig.from_dict(with_reason.to_dict()).disabled_reason == _REASON
    without = ModelConfig.from_dict({"id": "silent", "enabled": False})
    assert without.disabled_reason == ""
    assert "disabled_reason" not in without.to_dict()


def test_run_conversation_surfaces_the_typed_refusal(monkeypatch):
    """run_conversation resolves agents through the same guarded path: the
    typed refusal must reach its JSON-string contract, not vanish."""
    mgr = _manager()

    async def fake_run(self, prompt, conversation_id=None, options=None, conversation_spec=None):
        # The runner calls the manager's lazy agent factory; on a disabled
        # model with a reason that factory raises before any model call.
        await mgr._get_or_create_agent("vision-analyst")

    from sk_conversations import ConversationRunner

    monkeypatch.setattr(ConversationRunner, "run", fake_run)
    raw = asyncio.run(
        sk_agent.run_conversation(prompt="look at this", conversation="deep-think")
    )
    payload = json.loads(raw)
    assert payload["error"] == "model_disabled"
    assert payload["model_id"] == "vision"
    assert payload["conversation_id"] == "deep-think"
    assert payload["reason"] == _REASON


# ---------------------------------------------------------------------------
# End-to-end witness on the REAL template: the declaration itself is served.
# ---------------------------------------------------------------------------


def _template_manager():
    from pathlib import Path

    from sk_agent_config import load_config

    cfg = load_config(str(Path(__file__).parent / "sk_agent_config.template.json"))
    return sk_agent.SKAgentManager(cfg)


def test_real_template_image_call_is_refused_naming_local_vision():
    """An image call with no agent on the shipped template must NOT be
    answered by `analyst` (hub text agent): the default vision agent cites
    the disabled `local-vision`, whose reason the refusal carries."""
    mgr = _template_manager()
    expected = mgr.config.get_model("local-vision").disabled_reason
    assert expected, "the template must declare WHY local-vision is disabled"
    result = asyncio.run(
        mgr.call_agent(prompt="what number is in this image?", attachment="x.png")
    )
    assert result["error"] == "model_disabled"
    assert result["agent_id"] == "vision-analyst"
    assert result["model_id"] == "local-vision"
    assert result["reason"] == expected
    assert "text-only" in result["reason"]
    assert "enabled=true" in result["reason"]  # the re-enable condition
    assert not mgr._sk_agents, "a refusal must not create any agent"


def test_real_template_vision_presets_all_refuse_with_the_same_reason():
    mgr = _template_manager()
    expected = mgr.config.get_model("local-vision").disabled_reason
    for agent_id in ("vision-analyst", "vision-local", "vision-local-owui", "owui-vision"):
        result = asyncio.run(mgr.call_agent(prompt="read", agent_id=agent_id))
        assert result["error"] == "model_disabled", agent_id
        assert result["model_id"] == "local-vision", agent_id
        assert result["reason"] == expected, agent_id
    # No template conversation cites a vision preset: run_conversation has
    # no template-driven witness (checked here so the claim stays measured).
    vision_agents = {"vision-analyst", "vision-local", "vision-local-owui", "owui-vision"}
    for conv in mgr.config.conversations:
        assert not (set(conv.agents) & vision_agents), conv.id


def test_real_template_disabled_vision_entries_are_out_of_list_agents():
    mgr = _template_manager()
    listed = {a["id"]: a for a in mgr.list_agents()}
    assert "analyst" in listed, "the text default stays served"
    for agent_id in ("vision-analyst", "vision-local", "vision-local-owui", "owui-vision"):
        assert agent_id not in listed
    # No remaining entry advertises vision it cannot serve.
    assert not [a for a in listed.values() if a["vision"]], (
        "no enabled template entry may claim vision while no route accepts images"
    )
