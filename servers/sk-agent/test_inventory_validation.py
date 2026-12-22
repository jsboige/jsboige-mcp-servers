#!/usr/bin/env python3
"""
Validate that the canonical template config and the README example blocks
all parse via the existing schema (sk_agent_config.validate_config).

Issue: #3410 — Acceptance criterion 2:
"Les exemples de configuration sont validés par Pydantic."

The schema in sk_agent_config.py uses dataclasses (not Pydantic), but the
project's validate_config() is the equivalent contract. This test exercises:
  1. The canonical template (sk_agent_config.template.json) validates cleanly
  2. The minimal example in mcps/internal/servers/sk-agent/README.md validates
  3. All model/agent/MCP references in the template resolve correctly
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from sk_agent_config import (  # noqa: E402
    load_config,
    validate_config,
)

TEMPLATE_PATH = HERE / "sk_agent_config.template.json"
README_PATH = HERE / "README.md"


# ---------------------------------------------------------------------------
# Template config validation (acceptance criterion 2)
# ---------------------------------------------------------------------------


def test_template_loads_without_errors():
    """The canonical template config must load without errors.

    Re-resolves the module at call time: test_recursion_guard reloads
    sk_agent_config in the same pytest process, and a from-import captured
    at collection time goes stale (isinstance False against the refreshed
    class).
    """
    import sk_agent_config  # noqa: PLC0415

    cfg = sk_agent_config.load_config(str(TEMPLATE_PATH))
    assert isinstance(cfg, sk_agent_config.SKAgentConfig)
    assert cfg.config_version == 2
    assert cfg.default_agent == "analyst"
    assert cfg.default_vision_agent == "vision-analyst"


def test_template_validate_returns_no_errors():
    """The validate_config() function must return no errors for the template."""
    with open(TEMPLATE_PATH, encoding="utf-8") as f:
        raw = json.load(f)
    errors = validate_config(raw)
    assert errors == [], f"Template validation errors: {errors}"


def test_template_counts_match_expected_baseline():
    """Lock in the canonical counts derived from the template (#3410).

    If you legitimately change these counts, update the template, this test,
    and the generated parent docs in the same change. 16->17 models: #3389
    added glm-5.3-flash after the initial freeze; the stale assert sat red
    unseen because this file was not in the CI pytest list.
    17->8 models (8/8 enabled): glm-5.3 era, user mandate 22/09 — GLM entries
    consolidated to glm-5.3/glm-5.3-flash via the fleet hub, dead models
    purged (omnicoder-9b, owui-glm-4.7-flash-*, owui-omnicoder-9b).
    32->35 agents: #2002 added the cheap-task lane (summarizer-local,
    classifier-local, formatter-local) on the non-thinking Swift entry.
    5->6 mcps / 35->37 agents: LOT E (vllm#63) added the roo_state_manager
    coordination broker + the terminal-analyst/coordination-agent showcase
    presets.
    8->9 models / 37->42 agents (#4107, volet C of #4085): the mini tier —
    the frognano-4b model (FrogNano-4B on po-2025, alias `mini`, thinking
    OFF by correctness) plus the four mini presets (mini-coder-fix,
    mini-repo-scan, mini-summarizer, mini-web-research) and the Swift
    delegating preset swift-delegator.
    9->11 models (11/11 enabled, #3411 option A): canonical swift-1.5-27b
    id (+swift-1.5-27b-no-thinking preset) added; the pre-rename aliases
    kept 30 days for ad hoc agent_specs.
    11->9 models (9/9 enabled, #3401 item 3, 2026-11-15): the pre-rename
    alias entries retired from the template (the succeeds fields stay for
    key inheritance at sync); the OWUI entry renamed in place to
    owui-swift-1.5-27b (model_id moved to the audited `Local.swift-1.5-27b`
    (both `Local.*` ids are served through OWUI's vLLM connection — measured
    15/11 12:10Z: 200 on both, 404 on an unknown name)) — count unchanged.
    42->43 agents (#4816): the pass-resumer preset (finalize an inherited
    dead pass) — baseline bump for the CI red web2 flagged on ms#1804.
    43->44 agents (#1530): the mini-log-triager preset (verbatim line triage
    of logs, fan-out shard worker); the same change raises the frognano-4b
    model output budget 4096->8192.
    11->12 conversations / 15->18 inline agents (vllm#663, user mandate
    01/12): the pool-verify preset — two mini readers (frognano-4b), then a
    verifier one tier above (swift-1.5-27b).
    9->10 models (10/10 enabled, #4085, 2026-12-03): frognano-4b-thinking,
    the thinking twin of the mini entry (same route and served id); the four
    spec mini presets move to it, the cheap-task lane stays no-thinking.
    10->11 models (11/11 enabled) / 44->48 agents (vllm#663, rx#5089 G3/G4,
    2026-12-03): the voltron-harness model (the gated-contract harness of
    po-2028, reached through the fleet hub) and its four presets
    (voltron-extract, voltron-classify, voltron-numbers, voltron-diff).
    11->13 models (13/13 enabled) / 48->49 agents (vllm#663, 2026-12-07): the
    po-2026 seat model — mellum-2.1-12b (131 072 ctx, thinking on) and its
    no-thinking twin on the same hub route (the context/latency arm, not a
    quality arm) — plus the toolless `mellum-reader` producer preset.
    13->16 models (16/16 enabled, #3401 point 1, 2026-12-22): the local medium
    is declared by ROLE ALIAS — `local-coding` (thinking arm) and `local-fast`
    (no-thinking arm) on the hub, `local-vision` (vision arm) on the direct
    route. The local-medium presets and the pool-verify verifier run on
    them; the direct `swift-1.5-27b` pair stays declared as the direct
    fallback, referenced by no preset; three `owui-*` entries are re-pointed
    onto `local-coding` (option B, 02/12).
    16/16 -> 14/16 enabled (ms#2327 review, 2026-12-22, option b): NO local
    vision while the medium engine is text-only. Since 21/12 02:30Z the
    direct medium route refuses images (REPORTED BY ai-01, 22/12: HTTP 400
    on the direct route as on the relay), so `local-vision` and
    `owui-vision-expert` are disabled with a `disabled_reason` — an image
    call gets a typed model_disabled refusal that says why, not a silent
    answer by the text default. The entries keep their route leaves and
    their presets: re-enabling a measured vision route is a two-leaf edit.
    """
    cfg = load_config(str(TEMPLATE_PATH))
    assert len(cfg.models) == 16, f"models: {len(cfg.models)}"
    assert len(cfg.agents) == 49, f"agents: {len(cfg.agents)}"
    assert len(cfg.mcps) == 6, f"mcps: {len(cfg.mcps)}"
    assert len(cfg.conversations) == 12, f"conversations: {len(cfg.conversations)}"

    inline_total = sum(len(c.inline_agents) for c in cfg.conversations)
    assert inline_total == 18, f"inline agents: {inline_total}"

    enabled = sum(1 for m in cfg.models if m.enabled)
    assert enabled == 14, f"enabled models: {enabled}"

    mem_agents = sum(1 for a in cfg.agents if a.memory.enabled)
    assert mem_agents == 5, f"memory-enabled agents: {mem_agents}"


def test_template_lot_e_entries():
    """LOT E (vllm#63): RSM broker in mcps[] + the two showcase presets.

    Locks the acceptance surface so a later template edit cannot silently
    drop the coordination grant or the write_shared gating.
    """
    cfg = load_config(str(TEMPLATE_PATH))

    rsm = next((m for m in cfg.mcps if m.id == "roo_state_manager"), None)
    assert rsm is not None, "roo_state_manager missing from mcps[]"
    assert rsm.risk_class == "write_shared"
    assert rsm.allowed_capabilities == ["coordination"]

    ta = next((a for a in cfg.agents if a.id == "terminal-analyst"), None)
    assert ta is not None, "terminal-analyst preset missing"
    assert ta.mcps == ["open_terminal", "searxng"]
    assert set(ta.capabilities) == {"shell", "repo_read", "web"}

    ca = next((a for a in cfg.agents if a.id == "coordination-agent"), None)
    assert ca is not None, "coordination-agent preset missing"
    assert ca.mcps == ["roo_state_manager", "searxng"]
    assert set(ca.capabilities) == {"coordination", "web"}
    # Both presets run the local fleet medium, memory off (vllm dossier §4).
    # Canonical id swift-1.5-27b since #3411 option A; the hub ROLE ALIAS
    # local-coding since #3401 étape 5 (the template names the role).
    for preset in (ta, ca):
        assert preset.model == "local-coding"
        assert preset.memory.enabled is False


def _pool_verify():
    """The pool-verify preset of the template, resolved through load_config."""
    cfg = load_config(str(TEMPLATE_PATH))
    conv = cfg.get_conversation("pool-verify")
    assert conv is not None, "pool-verify preset missing from the template"
    return cfg, conv


def test_template_pool_verify_is_producers_then_verifier():
    """vllm#663: `pool-verify` runs the mini producers first, the verifier last.

    The round-robin engine of a `sequential` conversation returns the text of
    its last agent, so "the verifier concludes" is an order property: the
    verifier is the last entry of `agents`, after at least one producer. Every
    agent of the conversation is defined inline, so the preset stands alone.
    """
    _cfg, conv = _pool_verify()
    assert conv.type == "sequential"
    assert len(conv.agents) >= 2, "at least one producer before the verifier"
    assert conv.agents[-1] == "pool-verifier"
    assert conv.max_rounds == len(conv.agents)
    assert set(conv.agents) == {ia.id for ia in conv.inline_agents}


def test_template_pool_verify_verifier_is_never_a_producer():
    """vllm#663 rule 1: the producer is never its own verifier.

    Structural reading: the verifier runs on a model none of the producers
    runs on. Every model is declared in the template's own pool.
    """
    cfg, conv = _pool_verify()
    by_id = {ia.id: ia for ia in conv.inline_agents}
    producers = [by_id[a] for a in conv.agents[:-1]]
    verifier = by_id[conv.agents[-1]]
    model_ids = {m.id for m in cfg.models}
    for agent in (*producers, verifier):
        assert agent.model in model_ids, (
            f"pool-verify agent {agent.id!r} references unknown model {agent.model!r}"
        )
    producer_models = {p.model for p in producers}
    assert verifier.model not in producer_models, (
        f"the verifier (model {verifier.model!r}) is its own producer: "
        f"producers run on {sorted(producer_models)!r}"
    )


def test_template_pool_verify_agents_are_toolless():
    """vllm#663 rule 2: the verifier compares to the SOURCE, never elsewhere.

    A reader or a verifier holding a tool (web search, terminal) or a memory
    could ground a value outside the SOURCE the caller supplied. The pipeline
    reads one source: every agent of the conversation is toolless, memory off.
    """
    _cfg, conv = _pool_verify()
    for ia in conv.inline_agents:
        assert ia.mcps == [], f"{ia.id} carries MCPs: {ia.mcps}"
        assert ia.memory.enabled is False, f"{ia.id} carries memory"


def test_template_pool_verify_does_not_shadow_shared_presets():
    """An inline definition shadows a top-level preset of the same id.

    The pool-verify agents are conversation-scoped readers: none may silently
    replace a shared preset for the conversations that reference it.
    """
    cfg, conv = _pool_verify()
    top_level = {a.id for a in cfg.agents}
    shadowed = sorted(ia.id for ia in conv.inline_agents if ia.id in top_level)
    assert shadowed == [], f"pool-verify inline agents shadow shared presets: {shadowed}"


def _voltron_presets():
    """The voltron-* presets of the template, resolved through load_config."""
    cfg = load_config(str(TEMPLATE_PATH))
    return cfg, [a for a in cfg.agents if a.id.startswith("voltron-")]


def test_template_voltron_presets_carry_the_task_and_nothing_else():
    """vllm#663 / claudish#1351: a voltron preset carries the task, nothing else.

    The gated-contract harness of po-2028 executes the task and returns an
    already gated JSON; the preset's only job is to hand it ONE task. So every
    voltron-* preset runs on the voltron-harness entry and holds no tool and
    no memory: either would let an answer come from anywhere but the gated
    service.
    """
    _cfg, presets = _voltron_presets()
    assert sorted(a.id for a in presets) == [
        "voltron-classify", "voltron-diff", "voltron-extract", "voltron-numbers",
    ]
    for preset in presets:
        assert preset.model == "voltron-harness", preset.id
        assert preset.mcps == [], f"{preset.id} carries MCPs: {preset.mcps}"
        assert preset.memory.enabled is False, f"{preset.id} carries memory"
        assert preset.system_prompt, f"{preset.id} carries no task contract"


def test_template_voltron_model_takes_the_hub_route_of_the_mini_tier():
    """vllm#663 / claudish#1351: voltron-harness reaches the fleet through the hub.

    Same route as frognano-4b — the hub endpoint and the hub client key — so
    the seat's direct endpoint and its incoming key are never handed to a
    client: the direct route would bypass the hub's capture and attribution.
    Compared through the loader rather than as a literal: the loader expands
    the placeholder from a provisioned environment. Declared without thinking
    and without vision: the service serves four text contracts.

    The WIRE id is the hub's addressable form, not the service's own id: a
    claudish customEndpoint is reached as `<endpoint>@<model>` (claudish
    docs/settings-reference.md §7.5, and the DoD of #1351 names exactly
    `voltron-harness@voltron-harness`). The local `id` stays bare so the
    presets reference it by a short name.
    """
    cfg = load_config(str(TEMPLATE_PATH))
    model = next((m for m in cfg.models if m.id == "voltron-harness"), None)
    mini = next((m for m in cfg.models if m.id == "frognano-4b"), None)
    assert model is not None, "voltron-harness model missing from the pool"
    assert mini is not None, "frognano-4b model missing from the pool"
    assert model.enabled is True
    assert model.model_id == "voltron-harness@voltron-harness"
    assert model.base_url == mini.base_url
    assert model.api_key_env == mini.api_key_env
    assert model.vision is False and model.thinking is False


# ---------------------------------------------------------------------------
# #3401 point 1 — the template names a ROLE, not a model
#
# Dispatch 22/12: "Le gabarit sk-agent doit nommer un rôle, pas un modèle : un
# seul endroit à changer quand le modèle local change." GO ai-01 05/12:
# "déclarer les modèles d'usage courant par alias de rôle dans le template
# sk-agent, repli direct conservé". Arbitrage user 04/09: "le swap devient 1
# ligne routeur". Routing fields are read from the RAW template — the loader
# expands `${HUB_BASE_URL}` from the environment, and routing is what the
# file declares.
# ---------------------------------------------------------------------------

#: the public direct route of the fleet medium (a myia host — #4814 hygiene)
MEDIUM_DIRECT_URL = "https://api.medium.text-generation-webui.myia.io/v1"

#: role alias -> thinking arm?
ROLE_ALIASES = {"local-coding": True, "local-fast": False, "local-vision": True}

#: the role aliases served through the hub relay
HUB_ROLE_ALIASES = {"local-coding", "local-fast"}

#: engine-named entries kept as the direct fallback, referenced by no preset
DIRECT_FALLBACK_ENTRIES = {"swift-1.5-27b", "swift-1.5-27b-no-thinking"}

#: former OWUI entries re-pointed onto the hub role alias (option B, 02/12)
RE_POINTED_OWUI_ENTRIES = {
    "owui-swift-1.5-27b",
    "owui-expert-analyste",
    "owui-redacteur-technique",
}

#: the vision entry of that family: stays DIRECT, disabled with local-vision
DIRECT_VISION_OWUI_ENTRY = "owui-vision-expert"

#: entries disabled because NO local route accepts images (ms#2327, option b)
DISABLED_VISION_ENTRIES = {"local-vision", "owui-vision-expert"}

#: the presets an image goes to — vision-analyst is the default vision agent
VISION_PRESETS = {"vision-analyst", "vision-local", "vision-local-owui", "owui-vision"}

#: retired model identifiers (#3401 item 3, 15/11 — never a routing target
#: again). Substring match: covers `qwen3.6-35b-a3b`, `qwen3.6-35b-no-thinking`,
#: `owui-qwen3.6-35b`, `Local.qwen3.6-35b-a3b`.
RETIRED_MODEL_IDENTIFIERS = ("qwen3.6-35b", "Local.qwen3.6")

#: the fields that route a call: an entry id a preset cites, the wire id sent
#: upstream, the endpoint, a preset's model reference
ROUTING_FIELDS = {"id", "model", "model_id", "base_url"}


def _template_raw() -> dict:
    with open(TEMPLATE_PATH, encoding="utf-8") as f:
        return json.load(f)


def _preset_model_refs(raw: dict) -> list[tuple[str, str]]:
    """(where, model) for every top-level and inline agent of the template."""
    refs = [(f"agents[{a.get('id')}]", a.get("model", "")) for a in raw.get("agents", [])]
    for conv in raw.get("conversations", []):
        for inline in conv.get("inline_agents") or []:
            refs.append(
                (f"conversations[{conv.get('id')}].inline_agents[{inline.get('id')}]",
                 inline.get("model", ""))
            )
    return refs


def test_template_declares_the_local_medium_as_hub_role_aliases():
    """#3401: the two text arms of the local medium are hub ROLE ALIASES.

    `local-coding` is the thinking arm, `local-fast` the no-thinking arm with
    enable_thinking=false declared (the #2002 conversation path only applies
    what the entry declares). Both take the hub route and the hub client key
    binding, like the glm-* entries: moving the engine behind an alias is one
    hub routing line, and this template does not move.
    """
    models = {m["id"]: m for m in _template_raw()["models"]}
    for alias in sorted(HUB_ROLE_ALIASES):
        model = models.get(alias)
        assert model is not None, f"role alias {alias!r} missing from the pool"
        assert model["enabled"] is True
        assert model["model_id"] == alias, (
            f"{alias!r}: the wire id must be the alias itself — an engine name "
            "here would name the model again"
        )
        assert model["base_url"] == "${HUB_BASE_URL}", (
            f"{alias!r} must take the hub route placeholder (#4814)"
        )
        assert model["api_key_env"] == "ZAI_API_KEY"
        assert model["api_key"] == "YOUR_HUB_CLIENT_KEY_HERE"
        assert model["thinking"] is ROLE_ALIASES[alias]
        assert model["context_window"] == 262144
        assert model["vision"] is False, (
            f"{alias!r}: the relay refuses images on the local route (HTTP 400, "
            "measured from web2 22/12) — vision=true here would pass sk-agent's "
            "own gate and fail on every image"
        )
    fast = models["local-fast"]
    assert fast.get("extra_body", {}).get("chat_template_kwargs", {}).get(
        "enable_thinking"
    ) is False, "#2002: the no-thinking alias must declare enable_thinking=false"


def test_template_declares_the_vision_role_alias_disabled_with_a_reason():
    """`local-vision` states the gap: NO local vision while the engine is
    text-only (ms#2327 review, option b — not "the direct route serves
    images", false since 21/12 02:30Z, REPORTED BY ai-01 22/12).

    Disabled with a `disabled_reason`: a call naming it — and an image call
    resolving to the default vision agent — gets a typed model_disabled
    refusal instead of a silent fallback to the text agent. Its wire id and
    route leaves stay declared: the entry is still the single place to
    change, and re-enabling is two leaves (enabled, vision) plus the reason.
    """
    raw = _template_raw()
    model = {m["id"]: m for m in raw["models"]}.get("local-vision")
    assert model is not None, "role alias 'local-vision' missing from the pool"
    assert model["enabled"] is False, (
        "no local route is measured to accept images — enabled=true here "
        "would claim a servable vision path"
    )
    reason = model.get("disabled_reason", "")
    assert "text-only" in reason and "images" in reason, (
        "the refusal must say WHY: the engine is text-only and refuses images"
    )
    assert "enabled=true" in reason and "vision=true" in reason, (
        "the reason must carry the re-enable condition"
    )
    assert model["vision"] is False, "disabled vision entry: vision stays false"
    assert model["base_url"] == MEDIUM_DIRECT_URL, (
        "route leaves stay declared: this entry is the single place to change"
    )
    assert model["api_key"] == "YOUR_MEDIUM_API_KEY_HERE"
    assert not model.get("api_key_env"), (
        "a hub env binding on the direct route would override the seat's key"
    )
    assert model["model_id"] == "swift-1.5-27b"
    assert model["thinking"] is True
    assert model["context_window"] == 262144
    assert model["succeeds"] == "swift-1.5-27b", (
        "the direct route inherits key and endpoint from the seat's own "
        "swift-1.5-27b entry at sync (ms#1421)"
    )
    # No entry claims a vision capability no route can serve: vision=true on
    # the direct medium route is exactly the false premise this closes.
    for m in raw["models"]:
        if m["base_url"] == MEDIUM_DIRECT_URL:
            assert m.get("vision") is not True, (
                f"{m['id']!r}: the direct medium engine is text-only since "
                "21/12 (REPORTED BY ai-01, 22/12) — vision=true is a false name"
            )
        if m["id"] in DISABLED_VISION_ENTRIES:
            assert m["enabled"] is False and m.get("disabled_reason"), m["id"]


def test_template_local_medium_presets_name_the_role_not_the_engine():
    """#3401: no preset routes by engine name any more.

    The direct `swift-1.5-27b` pair stays declared — the direct fallback is
    conserved — but no top-level agent and no inline agent references it: the
    local-medium presets run on `local-coding` / `local-fast` / `local-vision`.
    """
    raw = _template_raw()
    models = {m["id"]: m for m in raw["models"]}
    for entry_id in DIRECT_FALLBACK_ENTRIES:
        assert entry_id in models, f"direct fallback {entry_id!r} must stay declared"
        assert "medium.text-generation-webui" in models[entry_id]["base_url"], (
            f"{entry_id!r}: the fallback must stay DIRECT"
        )
    refs = _preset_model_refs(raw)
    assert refs, "template carries no preset model reference"
    offenders = [f"{where}: {model}" for where, model in refs if model in DIRECT_FALLBACK_ENTRIES]
    assert not offenders, (
        "a preset still routes by engine name — point it at the role aliases "
        "(local-coding / local-fast / local-vision), the direct entries are the "
        "fallback only (#3401): " + ", ".join(offenders)
    )
    # The re-pointed set is the local-medium presets: 15 top-level agents
    # (6 coding, 5 fast, 4 vision) plus the pool-verify verifier.
    on_aliases = sorted(
        where for where, model in refs if model in ROLE_ALIASES
    )
    assert len(on_aliases) == 16, (
        f"local-medium presets on the role aliases: {len(on_aliases)} — {on_aliases}"
    )
    pool = next(c for c in raw["conversations"] if c["id"] == "pool-verify")
    verifier = next(ia for ia in pool["inline_agents"] if ia["id"] == "pool-verifier")
    assert verifier["model"] == "local-coding"


def test_template_vision_path_refuses_typed_instead_of_claiming_a_route():
    """The default vision path states the gap, not a servable route.

    sk-agent's `_validate_vision` only reads the entry's `vision` flag: a
    vision=true entry on a route that refuses images passes that gate and
    returns an opaque HTTP 400 on every image — true of the relay (measured
    from web2 22/12) AND of the direct medium route since 21/12 02:30Z
    (REPORTED BY ai-01, 22/12). Pinned: no entry on those routes declares
    vision; vision presets cite the role alias, disabled with a reason, so
    an image call gets the typed refusal; the default vision agent is one
    of them (so the refusal names the declared default).
    """
    raw = _template_raw()
    models = {m["id"]: m for m in raw["models"]}
    for model in raw["models"]:
        if model.get("model_id") in HUB_ROLE_ALIASES:
            assert model.get("vision") is not True, (
                f"{model['id']!r}: vision=true behind the hub relay — the relay "
                "refuses images on the local route (#3401)"
            )
        assert not (model.get("vision") is True and not model["enabled"]), (
            f"{model['id']!r}: vision=true on a disabled entry is a false name"
        )
    agents = {a["id"]: a for a in raw["agents"]}
    for preset_id in sorted(VISION_PRESETS):
        preset = agents.get(preset_id)
        assert preset is not None, f"vision preset {preset_id!r} missing"
        served = models[preset["model"]]
        assert served["id"] == "local-vision", (
            f"{preset_id}: the vision presets cite the role alias, not an engine"
        )
        assert served["enabled"] is False and served.get("disabled_reason"), (
            f"{preset_id}: its model must state WHY no image can be served"
        )
        assert served["base_url"] != "${HUB_BASE_URL}", (
            f"{preset_id}: routed through the hub relay, which refuses images"
        )
        # The preset's own description must not claim a working vision path.
        assert "REFUSED" in preset["description"] or "DISABLED" in preset["description"], (
            f"{preset_id}: its description must state the gap, not a servable route"
        )
    default_vision = raw.get("default_vision_agent")
    assert default_vision in VISION_PRESETS, (
        f"default_vision_agent {default_vision!r} is not one of the vision presets"
    )
    assert agents[default_vision]["model"] in ROLE_ALIASES, (
        "the default vision agent must cite the role alias local-vision"
    )


def test_template_routing_never_names_a_retired_model_identifier():
    """#3401 (dispatch 22/12): a retired model identifier must not come back.

    Scanned: every routing field of the template — `id` (the entry a preset
    cites), `model` (a preset's reference), `model_id` (the id sent upstream),
    `base_url`. Exempt by design: `succeeds`, the sync-only rename lineage
    (sk_agent_config.py never reads it), and the free-text `_comment` /
    `description` fields, which carry the history.
    """
    raw = _template_raw()
    offenders: list[str] = []

    def walk(node: object, path: str) -> None:
        if isinstance(node, dict):
            for key, value in node.items():
                child = f"{path}.{key}" if path else key
                if key in ROUTING_FIELDS and isinstance(value, str):
                    if any(token in value for token in RETIRED_MODEL_IDENTIFIERS):
                        offenders.append(f"{child}={value!r}")
                else:
                    walk(value, child)
        elif isinstance(node, list):
            for index, value in enumerate(node):
                walk(value, f"{path}[{index}]")

    walk(raw, "")
    assert not offenders, (
        "retired model identifier in a routing field (#3401): " + ", ".join(offenders)
    )


def test_template_owui_entries_are_re_pointed_onto_the_hub_role_alias():
    """#3401 option B (ai-01 decision 02/12): the former OWUI entries are
    re-pointed onto the relay role alias — three of the four.

    Entry ids are kept, so the presets that cite them keep resolving. The
    route is the hub's; the OWUI key family and the lineage to the retired
    OWUI id are gone — that lineage would graft an OWUI endpoint onto a hub
    entry at sync. `owui-vision-expert` stays off the relay and is disabled
    with `local-vision` (ms#2327 option b): no local route accepts images
    while the medium engine is text-only, so a vision=true entry here would
    pass sk-agent's gate and fail on every image.
    """
    raw = _template_raw()
    models = {m["id"]: m for m in raw["models"]}
    for entry_id in sorted(RE_POINTED_OWUI_ENTRIES):
        model = models.get(entry_id)
        assert model is not None, f"former OWUI entry {entry_id!r} must keep its id"
        assert model["base_url"] == "${HUB_BASE_URL}", entry_id
        assert model["model_id"] == "local-coding", entry_id
        assert model["api_key_env"] == "ZAI_API_KEY", entry_id
        assert model["api_key"] == "YOUR_HUB_CLIENT_KEY_HERE", entry_id
        assert model["vision"] is False, (
            f"{entry_id}: vision=true behind the hub relay (#3401)"
        )
        assert "succeeds" not in model, (
            f"{entry_id!r}: a lineage to the retired OWUI id would graft an "
            "OWUI endpoint onto a hub entry at sync"
        )
    for entry in raw["models"]:
        assert "open-webui" not in json.dumps(entry.get("base_url", "")), (
            f"{entry['id']!r} still routes through OWUI"
        )
    vision = models[DIRECT_VISION_OWUI_ENTRY]
    assert vision["base_url"] == MEDIUM_DIRECT_URL, DIRECT_VISION_OWUI_ENTRY
    assert vision["model_id"] == "swift-1.5-27b", DIRECT_VISION_OWUI_ENTRY
    assert vision["enabled"] is False, DIRECT_VISION_OWUI_ENTRY
    assert vision["vision"] is False, DIRECT_VISION_OWUI_ENTRY
    assert vision.get("disabled_reason"), (
        f"{DIRECT_VISION_OWUI_ENTRY}: the refusal must say why (ms#2327)"
    )
    assert vision["succeeds"] == "swift-1.5-27b", DIRECT_VISION_OWUI_ENTRY
    assert vision["api_key"] == "YOUR_MEDIUM_API_KEY_HERE", DIRECT_VISION_OWUI_ENTRY
    assert not vision.get("api_key_env"), DIRECT_VISION_OWUI_ENTRY
    # Every preset that cites one of the re-pointed entries still resolves.
    refs = _preset_model_refs(raw)
    citers = [where for where, model in refs if model in RE_POINTED_OWUI_ENTRIES]
    assert len(citers) == 3, f"presets on the re-pointed OWUI entries: {citers}"
    assert not [w for w, m in refs if m == DIRECT_VISION_OWUI_ENTRY], (
        "a preset cites owui-vision-expert — the vision presets cite the role "
        "alias local-vision (#3401)"
    )


def test_template_all_agent_model_refs_resolve():
    """Every agent's model must reference an existing model in the pool."""
    cfg = load_config(str(TEMPLATE_PATH))
    model_ids = {m.id for m in cfg.models}
    for a in cfg.agents:
        assert a.model in model_ids, (
            f"agent {a.id!r} references unknown model {a.model!r}"
        )


def test_template_all_agent_mcp_refs_resolve():
    """Every agent's MCPs must reference existing MCPs in the pool."""
    cfg = load_config(str(TEMPLATE_PATH))
    mcp_ids = {m.id for m in cfg.mcps}
    for a in cfg.agents:
        for mcp_ref in a.mcps:
            assert mcp_ref in mcp_ids, (
                f"agent {a.id!r} references unknown mcp {mcp_ref!r}"
            )


def test_template_default_agents_exist():
    """default_agent and default_vision_agent must reference existing agents."""
    cfg = load_config(str(TEMPLATE_PATH))
    assert cfg.get_default_agent() is not None
    assert cfg.get_default_vision_agent() is not None
    assert cfg.get_default_agent().id == "analyst"
    assert cfg.get_default_vision_agent().id == "vision-analyst"


def test_template_conversation_agent_refs_resolve():
    """Every agent ref in a conversation must exist in agents OR inline_agents."""
    cfg = load_config(str(TEMPLATE_PATH))
    top_level = {a.id for a in cfg.agents}
    for conv in cfg.conversations:
        inline = {ia.id for ia in conv.inline_agents}
        for ref in conv.agents:
            assert ref in top_level or ref in inline, (
                f"conversation {conv.id!r} references unknown agent {ref!r}"
            )


def test_template_all_conversation_types_valid():
    """All conversation types must be in the allowed Literal set."""
    cfg = load_config(str(TEMPLATE_PATH))
    valid = {"sequential", "concurrent", "group_chat", "handoff", "magentic"}
    for conv in cfg.conversations:
        assert conv.type in valid, (
            f"conversation {conv.id!r} has invalid type {conv.type!r}"
        )


# ---------------------------------------------------------------------------
# README inline example validation
# ---------------------------------------------------------------------------


def _extract_readme_json_block() -> dict:
    """Extract the v2 config ```json ... ``` block from the README."""
    text = README_PATH.read_text(encoding="utf-8")
    # Find the v2 config example block by anchor then take the first fenced JSON
    anchor = "### v2 Config (agent-centric)"
    idx = text.find(anchor)
    assert idx >= 0, "No v2 Config section in README"
    sub = text[idx:]
    match = re.search(r"```json\s*(\{.*?\})\s*```", sub, re.DOTALL)
    assert match is not None, "No v2 config JSON example found in README"
    return json.loads(match.group(1))


def test_readme_v2_example_validates():
    """The v2 Config JSON example embedded in README.md must validate."""
    example = _extract_readme_json_block()
    errors = validate_config(example)
    assert errors == [], f"README example validation errors: {errors}"


def test_readme_v2_example_loads():
    """The v2 Config JSON example must be parseable by load_config()."""
    example = _extract_readme_json_block()
    # load_config() expects a file path; parse manually
    from sk_agent_config import _parse_config  # noqa: PLC0415
    cfg = _parse_config(example)
    assert cfg.config_version == 2
    assert cfg.default_agent == "analyst"
    # The example has 2 models (text + vision) and 2 agents
    assert len(cfg.models) == 2
    assert len(cfg.agents) == 2
    assert cfg.default_vision_agent == "vision-analyst"


# ---------------------------------------------------------------------------
# Inventory doc / generator check (acceptance criterion 1)
# ---------------------------------------------------------------------------


def test_inventory_generator_check_mode_passes():
    """generate_inventory.py --check must succeed on a freshly rendered doc.

    Round-trips through a temp dir: the generator's DEFAULT_DOC_PATH resolves
    into the PARENT repo (outside this submodule), which a standalone checkout
    does not have — checking the default path couples the test cross-repo.
    """
    import subprocess  # noqa: PLC0415
    import tempfile  # noqa: PLC0415

    with tempfile.TemporaryDirectory() as td:
        doc = Path(td) / "AGENT_INVENTORY.md"
        render = subprocess.run(
            [sys.executable, str(HERE / "generate_inventory.py"),
             "--doc-path", str(doc)],
            capture_output=True,
            text=True, encoding="utf-8", errors="replace",
            cwd=str(HERE),
        )
        assert render.returncode == 0, (
            f"render failed:\nSTDOUT: {render.stdout}\nSTDERR: {render.stderr}"
        )
        result = subprocess.run(
            [sys.executable, str(HERE / "generate_inventory.py"),
             "--check", "--doc-path", str(doc)],
            capture_output=True,
            text=True, encoding="utf-8", errors="replace",
            cwd=str(HERE),
        )
        assert result.returncode == 0, (
            f"drift detected:\nSTDOUT: {result.stdout}\nSTDERR: {result.stderr}"
        )
        assert "OK:" in result.stdout


def test_deployment_doc_check_detects_drift():
    """--deployment-doc must pass on matching counts and fail on a stale one.

    Acceptance criterion 1 of #3410: a check FAILS when doc and config
    diverge. The deployment guide is hand-written, so its counts table is
    exactly where silent drift lived before.
    """
    import subprocess  # noqa: PLC0415
    import tempfile  # noqa: PLC0415

    good = (
        "# Deployment\n\n"
        "| Metric | Count | Notes |\n|---|---|---|\n"
        "| **Models** | 16 | notes |\n"
        "| **Top-level agents** | 49 | notes |\n"
        "| **Inline agents** (conversation-scoped) | 18 | notes |\n"
        "| **Memory-enabled agents** | 5 | notes |\n"
        "| **MCP plugins** | 6 | notes |\n"
        "| **Conversations** | 12 | notes |\n"
    )
    bad = good.replace(
        "| **Top-level agents** | 49 |", "| **Top-level agents** | 13 |"
    )
    with tempfile.TemporaryDirectory() as td:
        inv = Path(td) / "AGENT_INVENTORY.md"
        dep = Path(td) / "deployment.md"
        render = subprocess.run(
            [sys.executable, str(HERE / "generate_inventory.py"),
             "--doc-path", str(inv)],
            capture_output=True, text=True, encoding="utf-8", errors="replace", cwd=str(HERE),
        )
        assert render.returncode == 0, render.stderr
        for text, expected_ok in ((good, True), (bad, False)):
            dep.write_text(text, encoding="utf-8")
            result = subprocess.run(
                [sys.executable, str(HERE / "generate_inventory.py"),
                 "--check", "--doc-path", str(inv),
                 "--deployment-doc", str(dep)],
                capture_output=True, text=True, encoding="utf-8", errors="replace", cwd=str(HERE),
            )
            if expected_ok:
                assert result.returncode == 0, (
                    f"STDERR: {result.stderr}"
                )
                assert "deployment doc counts match" in result.stdout
            else:
                assert result.returncode == 1, (
                    f"STDOUT: {result.stdout}\nSTDERR: {result.stderr}"
                )
                assert "agents_total" in result.stderr
