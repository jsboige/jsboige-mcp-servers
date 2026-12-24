"""Sync sk_agent_config.json from template, preserving local secrets.

Usage:
    python sync_from_template.py [--dry-run] [--local-additions]
                                 [--prune-local ID[,ID...]]

Reads sk_agent_config.template.json (git source of truth) and regenerates
sk_agent_config.json by injecting API keys from the existing local config.
Local-only agents (absent from the template) are PRESERVED by default with
the model and MCP entries they reference; removal is a written gesture via
--prune-local. Oracle additions stay behind --local-additions.

Exit code: 0 when every template model got a real key; 1 when at least one api_key
is still a template placeholder (the config IS written — the non-zero code makes the
silent degradation detectable by callers).

Strategy:
- Models: Take from template, inject api_key from local (same id first, then
  base_url patterns, then a local entry bound to the same api_key_env); a
  same-id local entry that serves another model_id never lends its endpoint
  or its env binding (#3401), nor does a re-pointed alias lend its route to a
  declared successor; local-only agents carry their template-absent
  models over
- Agents: Take from template, plus every local-only agent (dropped only via
  --prune-local, together with their template-absent dependencies)
- Conversations: Take from template
- MCPs: Take from template, plus those a preserved local-only agent references
- Embeddings/Qdrant/Sampling: Take structure from template, keys from local
- Oracle agents/models (claude-sonnet/opus): Local-only, appended if --local-additions
"""

import json
import os
import re
import sys
import argparse
from pathlib import Path
from copy import deepcopy

from sk_agent_dotenv import dotenv_path_for, read_dotenv

SCRIPT_DIR = Path(__file__).parent
TEMPLATE_PATH = SCRIPT_DIR / "sk_agent_config.template.json"
LOCAL_PATH = SCRIPT_DIR / "sk_agent_config.json"

# URL patterns to match for key injection
KEY_PATTERNS = {
    "z.ai": "ZAI_API_KEY",
    "mini.text-generation-webui": "MINI_API_KEY",
    "medium.text-generation-webui": "MEDIUM_API_KEY",
    "open-webui": "OWUI_API_KEY",
    "embeddings.myia.io": "EMBEDDINGS_API_KEY",
    "qdrant.myia.io": "QDRANT_API_KEY",
}

# Oracle models (local-only, not in template)
ORACLE_MODELS = ["claude-sonnet", "claude-opus"]

# Oracle agents (local-only)
ORACLE_AGENT_IDS = ["oracle-sonnet", "oracle-opus"]

# #1748: oracles are the costly SOTA escape hatches — bounded by default at
# 5 calls / 3600 s unless the local entry declares an explicit rate_limit.
ORACLE_RATE_LIMIT_DEFAULT = {"max_calls": 5, "window_s": 3600}


def apply_oracle_rate_defaults(config: dict) -> int:
    """Stamp the default rate_limit on oracle agents that lack one (#1748).

    Runs over the FINAL config (template + preserved-local + additions) so
    an oracle arriving via ``preserve_local_agents`` or via
    ``add_oracle_additions`` is bounded either way. An entry that already
    carries the key is left untouched — the default never overrides a
    deliberate operator bound, and an explicit ``"rate_limit": null`` means
    "unlimited" (``RateLimitConfig.from_dict`` parses null as no bound), so
    it must not be read as "missing". Returns the number of stamped agents
    (report only).
    """
    stamped = 0
    for agent in config.get("agents", []):
        if (
            isinstance(agent, dict)
            and agent.get("id") in ORACLE_AGENT_IDS
            and "rate_limit" not in agent
        ):
            agent["rate_limit"] = dict(ORACLE_RATE_LIMIT_DEFAULT)
            stamped += 1
    return stamped


def load_json(path: Path) -> dict:
    if not path.exists():
        print(f"ERROR: {path} not found")
        sys.exit(1)
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def extract_api_keys(local_config: dict) -> dict[str, str]:
    """Extract API keys from local config, keyed by model/section ID."""
    keys = {}

    # Model API keys
    for model in local_config.get("models", []):
        mid = model.get("id", "")
        api_key = model.get("api_key", "")
        if api_key and not api_key.startswith("YOUR_"):
            keys[f"model:{mid}"] = api_key

    # Embeddings key
    emb = local_config.get("embeddings", {})
    if emb.get("api_key") and not emb["api_key"].startswith("YOUR_"):
        keys["embeddings"] = emb["api_key"]

    # Qdrant key
    qd = local_config.get("qdrant", {})
    if qd.get("api_key") and not qd["api_key"].startswith("YOUR_"):
        keys["qdrant"] = qd["api_key"]

    # MCP env keys. #4758: a `${VAR:-default}` value is a runtime
    # placeholder (#1317), never a secret — extracting it as a "key" made
    # the injection below able to write a placeholder where the template
    # has none.
    for mcp in local_config.get("mcps", []):
        mid = mcp.get("id", "")
        for env_key, env_val in mcp.get("env", {}).items():
            if (
                env_val
                and not env_val.startswith("YOUR_")
                and "${" not in env_val
            ):
                keys[f"mcp:{mid}:{env_key}"] = env_val

    return keys


def match_api_key(model_id: str, model_config: dict, local_keys: dict) -> str:
    """Find the right API key for a model by checking local keys."""
    # Direct match by model ID
    direct = local_keys.get(f"model:{model_id}")
    if direct:
        return direct

    # Match by base_url pattern
    base_url = model_config.get("base_url", "")
    for pattern, _ in KEY_PATTERNS.items():
        if pattern in base_url:
            # Find any local model with same pattern
            for key_name, key_val in local_keys.items():
                if key_name.startswith("model:"):
                    # Check if local had a model with same base_url pattern
                    return key_val

    return "REPLACE_ME"


def _same_wire_model(template_model: dict, local_model: dict) -> bool:
    """True when the template entry and the local entry of the same id talk
    to the SAME served model.

    ``model_id`` is what goes on the wire (sk_agent_config.py defaults it to
    the entry id). Since #3401 option B a seat may keep the template entry id
    — ``swift-1.5-27b`` — while re-pointing ``model_id`` to the hub role
    alias ``local-coding``: same id, another served model. The local endpoint,
    key and env binding are then that OTHER route's, not the template
    entry's. An entry that declares no ``model_id`` sends its own id and
    cannot disagree.
    """
    template_wire = template_model.get("model_id")
    local_wire = local_model.get("model_id")
    if not template_wire or not local_wire:
        return True
    return template_wire == local_wire


# #5673: a migrated seat carries no literal key (migrate_secrets_to_dotenv.py
# moved it to the .env beside the config) and NAMES the variable instead.
_ENV_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_BRACE_VAR_RE = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)")


def _is_template_placeholder(value) -> bool:
    """True for a value that is not a usable literal key (absent, empty, decoy)."""
    if value is None:
        return True
    if not isinstance(value, str):
        return False
    return value == "" or value.startswith("YOUR_") or value == "REPLACE_ME"


def _resolved_env_value(name: str, dotenv_values: dict[str, str]) -> str:
    """The value a runtime resolves for env var ``name`` (#5673).

    Mirror of ``os.environ.get(name, literal)``: an exported variable wins,
    even when empty; the seat .env only fills the names the environment does
    not carry (sk_agent_dotenv.load_config_dotenv).
    """
    if name in os.environ:
        return os.environ[name]
    return dotenv_values.get(name, "")


def bind_env_resolved_keys(
    config: dict, local_config: dict, dotenv_values: dict[str, str]
) -> list[str]:
    """Bind to their variable the entries a migrated seat keys through .env (#5673).

    A migrated seat (migrate_secrets_to_dotenv.py) carries no literal key:
    models, embeddings and qdrant name the variable in ``api_key_env`` and
    MCP env values are ``${VAR}`` placeholders, the .env beside the config
    holding the value. A template rebuild used to re-inject the template's
    ``YOUR_*`` decoy into every entry no literal matched, and the missing-keys
    guard then exited 1.

    For an entry whose rebuilt ``api_key`` is still a template placeholder (or
    absent), the variable is resolved the way the runtime does -- exported
    environment first (even when empty), then the seat .env:

    - the entry's own ``api_key_env`` (carried from the local seat by the
      rebuild);
    - embeddings / qdrant: the local section's ``api_key_env``, carried over;
    - a model with none: the binding of the local same-id entry (same served
      model only, #3401), of its declared ``succeeds`` alias, or of a local
      entry on the same base_url;
    - an MCP env value: the seat's ``${VAR}`` placeholder beats a template
      literal when VAR resolves (a template placeholder stays canonical, #4758).

    When the variable resolves, the placeholder is dropped -- no decoy is
    written -- and the binding stays. A variable that does not resolve leaves
    the entry as it was: the missing-keys guard names it. Without a .env and
    without exported variables, nothing changes.

    Returns notes naming ids and variables only, never a value.
    """
    notes: list[str] = []
    if not isinstance(config, dict):
        return notes
    local_models = [
        m for m in (local_config.get("models") or []) if isinstance(m, dict)
    ]
    local_by_id = {m["id"]: m for m in local_models if m.get("id")}
    local_env_by_url: dict[str, str] = {}
    for m in local_models:
        var = (m.get("api_key_env") or "").strip()
        if (
            var
            and _ENV_NAME_RE.match(var)
            and m.get("base_url")
            and _resolved_env_value(var, dotenv_values)
        ):
            local_env_by_url.setdefault(m["base_url"], var)

    def _resolves(name: str) -> bool:
        return bool(_ENV_NAME_RE.match(name)) and bool(
            _resolved_env_value(name, dotenv_values)
        )

    for model in config.get("models") or []:
        if not isinstance(model, dict) or not model.get("id"):
            continue
        mid = model["id"]
        if not _is_template_placeholder(model.get("api_key")):
            continue  # a real literal was injected by the rebuild: unchanged
        declared = (model.get("api_key_env") or "").strip()
        candidates: list[str] = [declared] if declared else []
        local_same = local_by_id.get(mid)
        if local_same is not None and _same_wire_model(model, local_same):
            cand = (local_same.get("api_key_env") or "").strip()
            if cand:
                candidates.append(cand)
        if model.get("succeeds"):
            alias = local_by_id.get(model["succeeds"])
            if alias and alias.get("api_key_env"):
                candidates.append(alias["api_key_env"].strip())
        url_var = local_env_by_url.get(model.get("base_url", ""))
        if url_var:
            candidates.append(url_var)
        chosen = next((c for c in candidates if _resolves(c)), None)
        if chosen is None:
            continue
        if "api_key" in model:
            model.pop("api_key")
            notes.append(f"model {mid}: api_key dropped, bound to {chosen}")
        elif declared != chosen:
            notes.append(f"model {mid}: bound to {chosen}")
        model["api_key_env"] = chosen

    for section_name in ("embeddings", "qdrant"):
        section = config.get(section_name)
        if not isinstance(section, dict):
            continue
        local_section = local_config.get(section_name) or {}
        carried = (
            (local_section.get("api_key_env") or "").strip()
            if isinstance(local_section, dict)
            else ""
        )
        declared = (section.get("api_key_env") or "").strip()
        var = declared or carried
        if carried and not declared:
            section["api_key_env"] = carried
        if (
            _is_template_placeholder(section.get("api_key"))
            and var
            and _resolves(var)
        ):
            if "api_key" in section:
                section.pop("api_key")
                notes.append(f"{section_name}: api_key dropped, bound to {var}")
            elif not declared:
                notes.append(f"{section_name}: bound to {var}")

    local_mcp_env: dict[tuple[str, str], str] = {}
    for mcp in local_config.get("mcps") or []:
        if isinstance(mcp, dict):
            for k, v in (mcp.get("env") or {}).items():
                local_mcp_env[(str(mcp.get("id", "")), k)] = v
    for mcp in config.get("mcps") or []:
        if not isinstance(mcp, dict):
            continue
        mid = str(mcp.get("id", ""))
        env = mcp.get("env")
        if not isinstance(env, dict):
            continue
        for env_key, tpl_val in list(env.items()):
            local_val = local_mcp_env.get((mid, env_key))
            if not isinstance(local_val, str) or "${" not in local_val:
                continue
            if isinstance(tpl_val, str) and "${" in tpl_val:
                continue  # template placeholder is already canonical (#4758)
            referenced = _BRACE_VAR_RE.search(local_val)
            if not referenced or not _resolves(referenced.group(1)):
                continue
            env[env_key] = local_val
            notes.append(
                f"mcp {mid}: env {env_key} bound to seat placeholder "
                f"${{{referenced.group(1)}}}"
            )

    return notes


def inject_keys_into_template(
    template: dict, local_keys: dict, local_config: dict
) -> tuple[dict, list[str]]:
    """Inject API keys from local config into template structure.

    Returns (config, preserved_endpoint_notes, restored_placeholder_notes,
    template_disable_notes) — endpoint notes name a model whose local
    base_url was kept over the template's (same-id off-LAN seats, #3411
    web2; or a declared successor inheriting its alias's endpoint,
    ms#1421); placeholder notes name an MCP env entry whose template
    `${VAR:-default}` was kept over a local literal (#4758); disable notes
    name a template entry disabled WITH a ``disabled_reason`` whose local
    enabled=true was ignored (ms#2327).
    """
    result = deepcopy(template)
    preserved_endpoint_notes: list[str] = []
    template_disable_notes: list[str] = []

    # Build a local model lookup by base_url pattern for better matching
    local_models_by_url = {}
    for model in local_config.get("models", []):
        base_url = model.get("base_url", "")
        api_key = model.get("api_key", "")
        if api_key and not api_key.startswith("YOUR_"):
            local_models_by_url[base_url] = api_key

    # Same-id lookup: the strongest match. A local model with the SAME id and
    # a real key authenticates against its own base_url by construction — the
    # seat's endpoint and enabled flag are its network reality (web2 is an
    # off-LAN VPS serving glm-5.3 via models.myia.io while the template points
    # at the LAN hub; a plain sync left the key a placeholder AND regressed
    # the URL to one unreachable from that seat — #3411 web2 cell).
    local_models_by_id = {}
    for model in local_config.get("models", []):
        mid = model.get("id", "")
        api_key = model.get("api_key", "")
        if mid and api_key and not api_key.startswith("YOUR_"):
            local_models_by_id[mid] = model

    # Every local entry by id, with or without a real key: the wire-model
    # comparison below must also see env-first entries (placeholder literal).
    local_models_any_id = {
        m["id"]: m for m in local_config.get("models", []) if m.get("id")
    }

    def _serves_another_model(model: dict) -> bool:
        """True when the seat's entry of the same id serves another
        model_id than the template entry (#3401 option B)."""
        local_model = local_models_any_id.get(model.get("id", ""))
        return local_model is not None and not _same_wire_model(
            model, local_model
        )

    # api_key_env donors (#3401): a local entry bound to an env var WITH a
    # real literal key holds that credential by the seat's own declaration.
    local_models_by_env: dict[str, dict] = {}
    for model in local_config.get("models", []):
        env_var = model.get("api_key_env", "")
        api_key = model.get("api_key", "")
        if env_var and api_key and not api_key.startswith("YOUR_"):
            local_models_by_env.setdefault(env_var, model)

    # The template's own entries by id: step 4 compares what the TEMPLATE
    # says an alias serves with what the seat's entry of that id serves.
    template_models_by_id = {
        m["id"]: m for m in template.get("models", []) if m.get("id")
    }

    # Seat-local api_key_env bindings survive the template rebuild (#1748,
    # po-2028, 10/11 14:49Z): the template does not declare api_key_env on
    # every id, and env-first seats (ms#1723) carry their ONLY key material
    # there — the local literal api_key can legitimately stay a YOUR_*
    # placeholder (po-2028 qwens: api_key=YOUR_*, api_key_env=VLLM_API_KEY_
    # MEDIUM). The rebuild used to drop the binding, runtime resolution fell
    # back to the literal — a decoy that never authenticates on such seats —
    # and the server 401'd (20 benchmark cells). Local wins when set; when
    # the local entry has no binding, deepcopy already carries the template's
    # own through untouched.
    local_env_bindings = {
        m["id"]: m["api_key_env"]
        for m in local_config.get("models", [])
        if m.get("id") and m.get("api_key_env")
    }
    for model in result.get("models", []):
        env_binding = local_env_bindings.get(model.get("id", ""))
        # #3401: a binding that belongs to another served model is another
        # route's credential — the template entry is never pointed at it.
        if env_binding and not _serves_another_model(model):
            model["api_key_env"] = env_binding

    # Inject model API keys
    for model in result.get("models", []):
        mid = model.get("id", "")
        base_url = model.get("base_url", "")

        # 0. Same model id with a real local key: local endpoint wins —
        # unless the seat's entry of that id serves ANOTHER model_id
        # (#3401 option B). Then it is another route: the template entry
        # keeps its own endpoint and takes a key from the steps below.
        local_same_id = local_models_by_id.get(mid)
        if local_same_id is not None and not _serves_another_model(model):
            model["api_key"] = local_same_id["api_key"]
            if local_same_id.get("base_url") and local_same_id["base_url"] != base_url:
                model["base_url"] = local_same_id["base_url"]
                preserved_endpoint_notes.append(
                    f"{mid}: base_url kept from local (diverges from template)"
                )
            if "enabled" in local_same_id:
                if model.get("disabled_reason") and local_same_id["enabled"]:
                    # ms#2327: a template disable WITH a reason states a fleet
                    # fact (the engine behind the route), not this seat's
                    # network reality — a local enabled=true does not
                    # re-enable it. Reported below, never silent.
                    template_disable_notes.append(
                        f"{mid}: disabled by template (reason declared), "
                        "local enabled=true ignored"
                    )
                else:
                    model["enabled"] = local_same_id["enabled"]
            continue

        # Try exact base_url match first
        exact = local_models_by_url.get(base_url)
        if exact:
            model["api_key"] = exact
            continue

        # Try pattern match
        for local_url, local_key in local_models_by_url.items():
            # Same provider (same base_url prefix)
            if base_url.rstrip("/") == local_url.rstrip("/"):
                model["api_key"] = local_key
                break
        else:
            # Fallback: any key from same env var pattern
            env_var = model.get("api_key_env", "")
            if env_var:
                for pattern, expected_env in KEY_PATTERNS.items():
                    if pattern in base_url:
                        # Use any local key from same provider
                        for local_url, local_key in local_models_by_url.items():
                            if pattern in local_url:
                                model["api_key"] = local_key
                                break
                        break

        # 4. Declared successor of a local alias (template field "succeeds"):
        # a renamed id inherits the alias's local key AND base_url. Reached
        # only when steps 0-3 all missed — e.g. a seat whose local medium
        # endpoint diverges from the template (ai-01 host.docker.internal) —
        # where the renamed id would otherwise deploy keyless against a URL
        # the seat may not even reach (#3411 option A, ms#1421 review).
        succeeds = model.get("succeeds", "")
        if succeeds and model.get("api_key", "").startswith("YOUR_"):
            alias_local = local_models_by_id.get(succeeds)
            # #3401: the seat may have RE-POINTED the alias entry onto another
            # served model (option-B seat: the id swift-1.5-27b serves the hub
            # alias local-coding). That route is not the one the successor
            # declares — nothing is inherited from it, and the missing-key
            # guard below says so. An alias the template no longer declares
            # (a retired id) has nothing to compare and lends as before.
            alias_template = template_models_by_id.get(succeeds)
            if (
                alias_local is not None
                and alias_template is not None
                and not _same_wire_model(alias_template, alias_local)
            ):
                alias_local = None
            if alias_local is not None:
                model["api_key"] = alias_local["api_key"]
                if alias_local.get("base_url") and alias_local["base_url"] != base_url:
                    model["base_url"] = alias_local["base_url"]
                    preserved_endpoint_notes.append(
                        f"{mid}: key+base_url inherited from local alias "
                        f"'{succeeds}' (diverges from template)"
                    )

        # 5. Shared key binding (template field "api_key_env"): the entry
        # names the env var of its credential, so a local entry bound to the
        # SAME var with a real key is that credential on this seat (#3401).
        # Reached when steps 0-4 all missed — a hub-route entry the seat
        # does not carry yet (role alias, mini twin, new seat model) while
        # the same hub client key sits on its glm-* entries. Same-var
        # equality is the whole rule: no key value is compared and no
        # endpoint is touched. At runtime the env var still wins over the
        # literal (sk_agent_config.py: os.environ.get(api_key_env, api_key)).
        env_var = model.get("api_key_env", "")
        if env_var and model.get("api_key", "").startswith("YOUR_"):
            donor = local_models_by_env.get(env_var)
            if donor is not None:
                model["api_key"] = donor["api_key"]

    # Inject embeddings key
    if "embeddings" in result and "embeddings" in local_keys:
        result["embeddings"]["api_key"] = local_keys["embeddings"]

    # Inject qdrant key
    if "qdrant" in result and "qdrant" in local_keys:
        result["qdrant"]["api_key"] = local_keys["qdrant"]

    # Inject MCP env keys. #4758: a template value that is itself a
    # `${VAR:-default}` placeholder is the canonical form — a seat overrides
    # it through its ENVIRONMENT (#1317), never through a literal in the
    # config file (the container mounts the same one). A local literal —
    # hand edit, or a value resolved before #1317 existed — used to
    # overwrite the placeholder on every sync, so the env var could never
    # override again: ai-01's open_terminal was pinned to a docker service
    # name that neither the Windows stdio seat nor the container resolves.
    # The placeholder wins; the dropped literal is named on stderr (ids and
    # field names only, never values).
    restored_placeholder_notes: list[str] = []
    for mcp in result.get("mcps", []):
        mid = mcp.get("id", "")
        env = mcp.get("env", {})
        for env_key in env:
            template_val = env[env_key]
            mcp_key = f"mcp:{mid}:{env_key}"
            if isinstance(template_val, str) and "${" in template_val:
                local_val = local_keys.get(mcp_key)
                if local_val is not None and local_val != template_val:
                    restored_placeholder_notes.append(
                        f"{mid}: env {env_key} keeps template placeholder "
                        "(local literal dropped)"
                    )
                continue
            if mcp_key in local_keys:
                env[env_key] = local_keys[mcp_key]

    return (
        result,
        preserved_endpoint_notes,
        restored_placeholder_notes,
        template_disable_notes,
    )


def add_oracle_additions(config: dict, local_config: dict) -> dict:
    """Add oracle models and agents (local-only, not in template)."""
    # Add oracle models
    local_models_by_id = {m["id"]: m for m in local_config.get("models", [])}
    existing_ids = {m["id"] for m in config.get("models", [])}

    for oracle_id in ORACLE_MODELS:
        if oracle_id not in existing_ids and oracle_id in local_models_by_id:
            config["models"].append(local_models_by_id[oracle_id])

    # Add oracle agents
    local_agents_by_id = {a["id"]: a for a in local_config.get("agents", [])}
    existing_agent_ids = {a["id"] for a in config.get("agents", [])}

    for oracle_agent_id in ORACLE_AGENT_IDS:
        if oracle_agent_id not in existing_agent_ids and oracle_agent_id in local_agents_by_id:
            config["agents"].append(local_agents_by_id[oracle_agent_id])

    return config


def preserve_local_agents(
    config: dict, local_config: dict, prune_ids: set[str]
) -> tuple[dict, list[str]]:
    """Keep local-only agents (absent from the template) + their dependencies.

    #3411 (ai-01 spec, c.6105550181): a seat's local agent with a live caller
    (e.g. ai-01's ``notebook-auditor``) must survive a sync instead of being
    silently deleted by the template-only agent strategy. Every local agent
    whose id is not in the template is appended, together with the model and
    MCP entries it references when the template lacks them. Removal is a
    written gesture: ``--prune-local <id,...>`` names the agents to drop —
    their template-absent dependencies go with them when no surviving agent
    references them (dependencies are collected from surviving agents only).

    Returns ``(config, preserved_ids)`` — ids only, never values.
    """
    template_agent_ids = {a.get("id") for a in config.get("agents", [])}
    local_only = [
        a for a in local_config.get("agents", [])
        if a.get("id") and a.get("id") not in template_agent_ids
    ]
    kept = [a for a in local_only if a["id"] not in prune_ids]

    preserved: list[str] = []
    if not kept:
        return config, preserved

    config["agents"].extend(deepcopy(kept))
    preserved.extend(sorted(a["id"] for a in kept))

    # Dependencies the template does not carry: the kept agents' model and
    # MCP references, copied verbatim from local when absent from the result.
    config_model_ids = {m.get("id") for m in config.get("models", [])}
    local_models_by_id = {m.get("id"): m for m in local_config.get("models", [])}
    needed_models = sorted({a.get("model") for a in kept if a.get("model")})
    for mid in needed_models:
        if mid not in config_model_ids and mid in local_models_by_id:
            config["models"].append(deepcopy(local_models_by_id[mid]))
            preserved.append(f"model:{mid}")

    config_mcp_ids = {m.get("id") for m in config.get("mcps", [])}
    local_mcps_by_id = {m.get("id"): m for m in local_config.get("mcps", [])}
    needed_mcps: set[str] = set()
    for a in kept:
        needed_mcps.update(a.get("mcps") or [])
    for mid in sorted(needed_mcps):
        if mid not in config_mcp_ids and mid in local_mcps_by_id:
            config["mcps"].append(deepcopy(local_mcps_by_id[mid]))
            preserved.append(f"mcp:{mid}")

    return config, preserved


# MCP install-path placeholders (#4085): the template's self-inclusion
# declaration ships symbolic paths that a blind sync left verbatim — every
# seat's sk_agent tool then died at spawn (c.218 dogfood). The sync derives
# the real paths from its own location: it lives beside sk_agent.py and its
# venv/ by construction. Token -> relative dir under SCRIPT_DIR.
MCP_PATH_PLACEHOLDERS = {
    "VENV_PATH": "venv",      # -> <script_dir>/venv
    "INSTALLATION_PATH": "",  # -> <script_dir>
}


def _replace_path_placeholders(value: str, script_dir: Path) -> str:
    for token, rel in MCP_PATH_PLACEHOLDERS.items():
        if token in value:
            value = value.replace(token, str(script_dir / rel) if rel else str(script_dir))
    return value


def inject_mcp_install_paths(config: dict, script_dir: Path) -> int:
    """Rewrite MCP install-path placeholders with script-dir-derived paths.

    Covers command, args items and env values of every MCP declaration —
    template-derived AND preserved-local: fleet seats synced before this fix
    carry placeholder MCPs that preserve_local_agents copies verbatim, so the
    cure must run over the final config, not just the template half. Returns
    the number of rewritten fields (report only).
    """
    rewritten = 0

    def _rewrite(value):
        nonlocal rewritten
        new = _replace_path_placeholders(value, script_dir)
        if new != value:
            rewritten += 1
        return new

    for mcp in config.get("mcps", []):
        if isinstance(mcp.get("command"), str):
            mcp["command"] = _rewrite(mcp["command"])
        if isinstance(mcp.get("args"), list):
            mcp["args"] = [_rewrite(a) if isinstance(a, str) else a for a in mcp["args"]]
        if isinstance(mcp.get("env"), dict):
            mcp["env"] = {
                k: _rewrite(v) if isinstance(v, str) else v for k, v in mcp["env"].items()
            }
    return rewritten


# --- F1 runtime launch flattening (#4699, parent #4149 pt 4) ------------------
# The template ships the two child plugins as `npx -y <pkg>` chains: one failed
# spawn leaves FOUR processes behind (census 05/11, myia-po-2027). Seats that
# run F1 (deploy-claude-mcp-settings.ps1) have the packages installed once
# under <runtimes-root>/<name>; those seats launch the manifest bin with
# `node <entry>` — one process, no registry access at start. The sync performs
# the same flattening when the runtime is present and its entry resolves;
# otherwise the template npx declaration survives VERBATIM (the seat has no F1
# install for that plugin) and the report says so — never a half-resolution.

RUNTIME_PLUGIN_SPECS = {
    "searxng": {"name": "searxng", "package": "mcp-searxng"},
    "playwright": {"name": "playwright", "package": "@playwright/mcp"},
}

DEFAULT_RUNTIMES_ROOT = Path.home() / ".claude" / "mcp-runtimes"


def resolve_runtime_entry(runtimes_root: Path, spec: dict):
    """READ side of Resolve-McpRuntimeEntry (mcp-runtime.lib.ps1), no install.

    Bin resolution mirrors npm: manifest name key first, then the UNSCOPED
    name, then the single entry. The entry file must exist — a manifest
    without its bin on disk does not resolve (returns None, npx survives).
    """
    pkg_dir = runtimes_root / spec["name"] / "node_modules" / spec["package"]
    manifest_path = pkg_dir / "package.json"
    if not manifest_path.is_file():
        return None
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    bin_value = manifest.get("bin")
    if not bin_value:
        return None
    if isinstance(bin_value, dict):
        pkg_name = manifest.get("name") or spec["package"]
        unscoped = pkg_name.rsplit("/", 1)[-1]
        chosen = bin_value.get(pkg_name)
        if chosen is None:
            chosen = bin_value.get(unscoped)
        if chosen is None and len(bin_value) == 1:
            chosen = next(iter(bin_value.values()))
        if chosen is None:
            return None
        bin_value = chosen
    if not isinstance(bin_value, str):
        return None
    entry = pkg_dir / bin_value
    return entry if entry.is_file() else None


def inject_runtime_node_commands(config: dict, runtimes_root: Path):
    """Rewrite npx child-plugin declarations to `node <entry>` when the F1
    runtime resolves. Only command+args change (env and every other field
    survive, per the searxng-takeover contract). Declarations that are not
    the template's plain `npx` are left alone. Returns (flattened, notes).
    """
    flattened = 0
    notes: list[str] = []
    for mcp in config.get("mcps", []):
        spec = RUNTIME_PLUGIN_SPECS.get(mcp.get("id"))
        if spec is None or mcp.get("command") != "npx":
            continue
        entry = resolve_runtime_entry(runtimes_root, spec)
        if entry is None:
            notes.append(
                f"{mcp['id']}: no F1 runtime under {runtimes_root} — "
                "template npx declaration kept"
            )
            continue
        mcp["command"] = "node"
        mcp["args"] = [str(entry)]
        flattened += 1
    return flattened, notes


def main():
    parser = argparse.ArgumentParser(description="Sync sk_agent_config.json from template")
    parser.add_argument("--dry-run", action="store_true", help="Print diff instead of writing")
    parser.add_argument("--local-additions", action="store_true",
                        help="Preserve local-only additions (oracle agents/models)")
    parser.add_argument("--prune-local", default="",
                        help="Comma-separated local-only agent ids to DROP "
                             "instead of preserving (their template-absent "
                             "model/MCP dependencies go with them)")
    parser.add_argument("--runtimes-root", default="",
                        help="F1 runtimes root to flatten npx child plugins "
                             "to node <entry> (default: ~/.claude/mcp-runtimes); "
                             "tests point this at a fixture directory")
    args = parser.parse_args()
    prune_ids = {p.strip() for p in args.prune_local.split(",") if p.strip()}

    template = load_json(TEMPLATE_PATH)
    local = load_json(LOCAL_PATH)
    # #5673: the values a migrated seat keeps in the .env beside its config.
    dotenv_values = read_dotenv(dotenv_path_for(LOCAL_PATH))

    # Extract secrets from local
    local_keys = extract_api_keys(local)

    # Build new config from template + local secrets
    (
        new_config,
        preserved_endpoint_notes,
        restored_placeholder_notes,
        template_disable_notes,
    ) = inject_keys_into_template(template, local_keys, local)

    # Local-only agents survive the sync (#3411): preserve them and their
    # template-absent dependencies unless explicitly pruned.
    new_config, preserved_agent_ids = preserve_local_agents(
        new_config, local, prune_ids
    )
    if preserved_agent_ids:
        print("", file=sys.stderr)
        print("=" * 62, file=sys.stderr)
        print("PRESERVED LOCAL-ONLY AGENTS (+deps; ids only, never values):", file=sys.stderr)
        for pid in preserved_agent_ids:
            print(f"  - {pid}", file=sys.stderr)
        if prune_ids:
            print(f"Pruned via --prune-local: {sorted(prune_ids)}", file=sys.stderr)
        else:
            print("Remove deliberately via --prune-local <id,...>", file=sys.stderr)
        print("=" * 62, file=sys.stderr)

    # Off-LAN endpoint visibility (#3411): a preserved base_url is a seat
    # divergence from the template — say so on stderr so the operator sees
    # it next to the sync report, never silently (ids and field names only,
    # per review: no endpoint values on output).
    if preserved_endpoint_notes:
        print("", file=sys.stderr)
        print("=" * 62, file=sys.stderr)
        print("PRESERVED LOCAL ENDPOINTS (local key set — same id or declared successor):", file=sys.stderr)
        for note in preserved_endpoint_notes:
            print(f"  - {note}", file=sys.stderr)
        print("=" * 62, file=sys.stderr)

    # #4758: env placeholders restored over local literals — the operator
    # whose literal was dropped must see it and move the override to the
    # seat's environment (#1317), never back into the config file.
    if restored_placeholder_notes:
        print("", file=sys.stderr)
        print("=" * 62, file=sys.stderr)
        print(
            "ENV PLACEHOLDERS RESTORED (local literal dropped; override via",
            file=sys.stderr,
        )
        print(
            "the seat ENVIRONMENT, #1317 — the container mounts this file):",
            file=sys.stderr,
        )
        for note in restored_placeholder_notes:
            print(f"  - {note}", file=sys.stderr)
        print("=" * 62, file=sys.stderr)

    # ms#2327: a template disable WITH a reason is a fleet fact (the engine
    # behind the route) — the seat's enabled=true does not re-enable it, and
    # the operator sees that the local flag was ignored.
    if template_disable_notes:
        print("", file=sys.stderr)
        print("=" * 62, file=sys.stderr)
        print("TEMPLATE-DISABLED ENTRIES (disabled_reason declared; local enabled=true ignored):", file=sys.stderr)
        for note in template_disable_notes:
            print(f"  - {note}", file=sys.stderr)
        print("=" * 62, file=sys.stderr)

    # Optionally add local-only additions
    if args.local_additions:
        new_config = add_oracle_additions(new_config, local)

    # #1748: bound the oracles by default, whichever path carried them into
    # the final config (preserve-local or local-additions).
    stamped_rate_limits = apply_oracle_rate_defaults(new_config)
    if stamped_rate_limits:
        print(
            f"Oracle rate_limit default applied to {stamped_rate_limits} "
            "agent(s): " + str(ORACLE_RATE_LIMIT_DEFAULT),
            file=sys.stderr,
        )

    # #5673: a migrated seat names its variables (api_key_env, ${VAR}) and holds
    # the values in the .env beside the config: keep those bindings instead of
    # writing the template's YOUR_* decoys. Nothing changes without a .env.
    env_bound_notes = bind_env_resolved_keys(new_config, local, dotenv_values)
    if env_bound_notes:
        print("", file=sys.stderr)
        print("=" * 62, file=sys.stderr)
        print("ENV-BOUND KEYS (read from the seat .env/environment; names only):", file=sys.stderr)
        for note in env_bound_notes:
            print(f"  - {note}", file=sys.stderr)
        print("=" * 62, file=sys.stderr)

    # MCP install-path cure (#4085): runs over the FINAL config (template +
    # preserved-local + additions) so seats synced before the fix heal too.
    rewritten_path_fields = inject_mcp_install_paths(new_config, SCRIPT_DIR)

    # F1 runtime flattening (#4699): same FINAL-config timing as #4085 — a
    # preserved local-only agent's searxng/playwright reference flattens too.
    # Only the template's plain `npx` declarations are rewritten; anything
    # else (an operator's explicit node/uvx launch) is left untouched.
    runtimes_root = (
        Path(args.runtimes_root) if args.runtimes_root else DEFAULT_RUNTIMES_ROOT
    )
    flattened_runtimes, runtime_notes = inject_runtime_node_commands(
        new_config, runtimes_root
    )
    for note in runtime_notes:
        print(f"[RUNTIME] {note}", file=sys.stderr)

    # Report changes
    template_models = {m["id"] for m in template.get("models", [])}
    local_models = {m["id"] for m in local.get("models", [])}
    new_models = {m["id"] for m in new_config.get("models", [])}

    template_agents = {a["id"] for a in template.get("agents", [])}
    local_agents = {a["id"] for a in local.get("agents", [])}
    new_agents = {a["id"] for a in new_config.get("agents", [])}

    print("=== Sync Report ===")
    print(f"Models: local={len(local_models)} template={len(template_models)} new={len(new_models)}")
    added = new_models - local_models
    removed = local_models - new_models
    if added:
        print(f"  Added: {sorted(added)}")
    if removed:
        print(f"  Removed: {sorted(removed)}")

    print(f"Agents: local={len(local_agents)} template={len(template_agents)} new={len(new_agents)}")
    added_a = new_agents - local_agents
    removed_a = local_agents - new_agents
    if added_a:
        print(f"  Added: {sorted(added_a)}")
    if removed_a:
        print(f"  Removed: {sorted(removed_a)}")

    print(
        f"MCPs: {len(new_config.get('mcps', []))} declarations, "
        f"{rewritten_path_fields} install-path placeholder field(s) rewritten, "
        f"{flattened_runtimes} npx child plugin(s) flattened to node"
    )

    # Missing-keys guard (sk-agent thread 27/09): a template placeholder left in the
    # WRITTEN api_key is how the medium-key incident shipped — the old warning drowned
    # in stdout and the script exited 0. The file is still written (operators may fix
    # keys by hand; refusing would break the resync flow), but the warning goes to
    # stderr as a banner and the exit code is non-zero so callers can detect it.
    missing = []
    for model in new_config.get("models", []):
        api_key = model.get("api_key", "")
        if api_key.startswith("YOUR_") or api_key == "REPLACE_ME":
            missing.append(model)

    # Residual-placeholder tripwire (#4085): the rewriter covers command/args/
    # env; a placeholder surfacing ANYWHERE else in an MCP declaration (future
    # field, new shape) means the rewrite missed it — same refusal contract as
    # missing keys: loud stderr banner, non-zero exit, config still written.
    residual: list[tuple[str, str]] = []
    for mcp in new_config.get("mcps", []):
        dumped = json.dumps(mcp)
        for token in MCP_PATH_PLACEHOLDERS:
            if token in dumped:
                residual.append((str(mcp.get("id", "?")), token))

    exit_code = 1 if (missing or residual) else 0
    if missing:
        print("", file=sys.stderr)
        print("=" * 62, file=sys.stderr)
        print("MISSING API KEYS — the generated config will NOT authenticate:", file=sys.stderr)
        print("=" * 62, file=sys.stderr)
        for model in missing:
            hint = f" (provision {model['api_key_env']})" if model.get("api_key_env") else ""
            print(f"  - {model['id']}: api_key is a template placeholder{hint}", file=sys.stderr)
        print("Config still written — fix these keys or the server will 401 on them.", file=sys.stderr)
        print("=" * 62, file=sys.stderr)
    if residual:
        print("", file=sys.stderr)
        print("=" * 62, file=sys.stderr)
        print("UNREPLACED MCP PATH PLACEHOLDERS — the generated config has dead MCP commands:", file=sys.stderr)
        print("=" * 62, file=sys.stderr)
        for mcp_id, token in residual:
            print(f"  - {mcp_id}: {token} still present after rewrite", file=sys.stderr)
        print("Config still written — fix these paths or the MCP will fail to spawn.", file=sys.stderr)
        print("=" * 62, file=sys.stderr)

    if args.dry_run:
        print("\n[DRY RUN] No changes written.")
        sys.exit(exit_code)

    # Backup local config
    backup_path = LOCAL_PATH.with_suffix(".json.bak")
    with open(backup_path, "w", encoding="utf-8") as f:
        json.dump(local, f, indent=2, ensure_ascii=False)
    print(f"\nBackup: {backup_path}")

    # Write new config
    with open(LOCAL_PATH, "w", encoding="utf-8") as f:
        json.dump(new_config, f, indent=2, ensure_ascii=False)
    print(f"Written: {LOCAL_PATH}")
    print("\nRestart sk-agent MCP to load the new config.")
    sys.exit(exit_code)


if __name__ == "__main__":
    main()
