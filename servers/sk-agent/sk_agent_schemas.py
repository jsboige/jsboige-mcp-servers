"""
sk-agent Pydantic v2 schemas.

Pure data-validation models used as the canonical schema for sk-agent
configuration. ``sk_agent_config.py`` remains the loading/migration facade
(it imports these models, validates raw config through them, and exposes
the legacy dataclasses to any caller that still imports them).

Design goals
------------
- **Typed validation**: every field has an explicit type and constraint;
  invalid values produce readable ``ValidationError`` messages thanks to
  Pydantic v2's structured error reporting.
- **No secret literals**: ``api_key`` is **not** a model field. Callers
  that need to inject a literal key go through the legacy dataclass
  facade, where it remains a string with the historical ``"no-key"``
  default. Schemas require either an env-var name or an empty value.
- **Reference integrity**: agent ``model`` references, agent ``mcps``
  references, and the global ``default_agent`` / ``default_vision_agent``
  are validated against the in-config registries via ``model_validator``.
- **Strict extra-rejection**: ``extra="forbid"`` so unknown fields surface
  as readable validation errors instead of being silently ignored.
- **Canonical-shape round-trip**: ``SKAgentConfig.model_validate`` ->
  ``.model_dump()`` -> ``model_validate`` preserves the schema shape
  (validated by tests). Legacy shapes are normalised in
  ``_normalize_legacy_fields`` so a v1/v2 config can pass through the
  schema without losing information.

See issue roo-extensions#3406 for the full acceptance and parent epic #1748.
"""

from __future__ import annotations

import os
import re
from typing import Annotated, Any, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    TypeAdapter,
    ValidationError,
    field_validator,
    model_validator,
)

# #4755 W2.4: the runtime/container validators live in one dependency-free
# module shared with the dataclass facade (sk_agent_config) — the schema
# layer delegates instead of carrying a drifting copy.
from sk_agent_runtimes import parse_container_override, parse_runtimes

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

#: Current supported schema version. ``config_version`` in ``SKAgentConfig``
#: must equal this value.
SCHEMA_VERSION: int = 2

#: Pattern for env-var names. Lower-case is rejected on purpose: env-var
#: conventions on the platforms we target are uppercase, and rejecting
#: mixed-case here catches typos early.
ENV_VAR_NAME_PATTERN: str = r"^[A-Z][A-Z0-9_]*$"

#: Runtime URL placeholder (``${VAR}``, no default): the shared template can
#: name a seat-resolved endpoint without publishing it (#4814). The facade
#: expands it against the server environment before building model clients.
_RUNTIME_URL_PLACEHOLDER_PATTERN: str = r"\$\{[A-Z][A-Z0-9_]*\}"

#: Placeholder pattern used by ``sk_agent_config.template.json`` to mark
#: "fill this in with your real key at deploy time". When a model carries
#: an ``api_key`` literal matching this pattern, the schema routes the
#: value to a deterministic ``api_key_env`` name (derived from the model
#: ``id``) so the legacy template keeps validating.
_API_KEY_PLACEHOLDER_PATTERN: str = r"^YOUR_[A-Z][A-Z0-9_]+_HERE$"

#: A second, more permissive placeholder set used by legacy test
#: fixtures (``"key"``, ``"test-key"``, ``"example"``, ...). These are
#: not real secrets and do not deserve a hard rejection: the schema
#: folds them into a deterministic ``api_key_env`` instead.
_API_KEY_BENIGN_PATTERN: str = (
    r"^(key|test[-_]?key|example|dummy|placeholder|changeme|no-key)$"
)

#: Real-secret prefixes that the schema **rejects** when found on a
#: model ``api_key`` literal. Anything matching one of these prefixes is
#: treated as a real secret leaked into the config and surfaced via
#: ``extra=forbid`` so the caller sees the leak.
_REAL_SECRET_PREFIXES: tuple[str, ...] = (
    "sk-",       # OpenAI / Anthropic API keys
    "ghp_",      # GitHub personal access token
    "xai-",      # xAI
    "AIza",      # Google
    "pplx-",     # Perplexity
    "anthropic-",
    "huggingface_",
    "sk-ant-",
)

#: Convenience annotation for typed env-var name fields. Empty string is
#: allowed (= "no env var, fall back to a different mechanism"), but when
#: present the name must match the canonical pattern. ``pattern`` cannot
#: be set on the alias because Pydantic applies it even to empty strings
#: (rejects ``""``); the pattern is enforced via a ``field_validator`` on
#: each field that uses this annotation instead.
EnvVarName = Annotated[
    str,
    Field(
        default="",
        max_length=128,
        description="Name of the environment variable holding the secret.",
    ),
]

#: Convenience annotation for opaque identifier fields.
RefId = Annotated[
    str,
    Field(
        min_length=1,
        max_length=128,
        pattern=r"^[A-Za-z0-9._\-:]+$",
        description="Stable identifier referencing a config object.",
    ),
]

# Reusable helper applied per-field (Pydantic v2 cannot attach validators
# to ``Annotated`` aliases, so each EnvVarName field calls
# ``_env_var_name_pattern_check`` directly).
def _env_var_name_pattern_check(value: Any) -> str:
    """Reject empty / malformed env-var names. Empty is allowed (= no env)."""
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ValueError(
            f"env-var name must be a string (got {type(value).__name__})"
        )
    if value == "":
        return value
    if not re.fullmatch(ENV_VAR_NAME_PATTERN, value):
        raise ValueError(
            f"env-var name {value!r} must match {ENV_VAR_NAME_PATTERN!r}"
        )
    return value


def _is_env_var_name(value: str) -> bool:
    """True iff ``value`` is a canonical env-var name (``UPPER_SNAKE``).

    Used by ``ToolSpec._validate_env`` to distinguish env-var references
    from configuration literals: callers may mix either, depending on
    whether the value is a secret (env-var name) or a non-secret
    configuration literal (URL, port, ...).
    """
    return bool(re.fullmatch(ENV_VAR_NAME_PATTERN, value))


ConversationType = Literal[
    "sequential", "concurrent", "group_chat", "handoff", "magentic"
]


# ---------------------------------------------------------------------------
# Capability catalog (issue #3408)
# ---------------------------------------------------------------------------
#
# The catalog enumerates the *advertised* capabilities an agent may claim.
# Each tool declares the subset of capabilities it requires via
# ``ToolSpec.allowed_capabilities``; the schema cross-validates that every
# capability required by an agent's MCPs is in the agent's capability set.
#
# The catalog is intentionally a closed set — adding a new capability is
# a code change, not a config value, because every capability has security
# semantics ("shell" gates ``risk_class=exec``, "browser" gates
# ``risk_class=browser``, ...).
CAPABILITY_CATALOG: tuple[str, ...] = (
    "web",              # HTTP GET (read-only web content)
    "browser",          # Interactive browser automation (playwright)
    "vision",           # Image / video / multimodal inputs
    "document_text",    # Text extraction from documents (markitdown, ...)
    "document_visual",  # Visual document analysis (PDF rendered, ...)
    "repo_read",        # Read repository files (no execution)
    "github_read",      # Read GitHub artefacts (issues, PRs, ...)
    "github_write",     # Mutate GitHub artefacts (issue comment, PR review, ...)
    "shell",            # Spawn a shell process / arbitrary command execution
    "repl",             # Long-lived interpreter (jupyter, ...)
    "memory",           # Vector memory write/read
    "recursive_agents", # Spawn child sk-agent invocations
    "coordination",     # Read/write fleet-shared coordination state (RooSync
                        # dashboards append, messages inbox — LOT E, vllm#63)
)

#: Type alias for the catalog — used as the ``Literal`` basis for
#: ``AgentPreset.capabilities`` and ``ToolSpec.allowed_capabilities``.
CapabilityName = Literal[
    "web",
    "browser",
    "vision",
    "document_text",
    "document_visual",
    "repo_read",
    "github_read",
    "github_write",
    "shell",
    "repl",
    "memory",
    "recursive_agents",
    "coordination",
]


#: Tool risk classes (issue #3408, scope §2). Default-deny for ``exec``,
#: ``stateful`` and ``write_shared`` — an agent must explicitly grant the
#: matching capability (``shell``, ``repl``, ``coordination``, ...) before
#: such a tool is allowed.
ToolRiskClass = Literal["read", "browser", "stateful", "exec", "write_shared"]

#: Mapping ``risk_class`` → minimum capability that must appear in
#: ``AgentPreset.capabilities`` for the tool to be admitted.
#:
#: - ``read``          → no capability required (web, repo_read, ...).
#: - ``browser``       → ``browser`` capability.
#: - ``stateful``      → ``memory`` or ``repl`` capability (e.g. self-inclusion
#:                      plugin carries conversation state).
#: - ``exec``          → ``shell`` or ``repl`` capability (default-deny on
#:                      non-shell agents per issue scope §3).
#: - ``write_shared``  → ``coordination`` capability (fleet-shared state a
#:                      lane can mutate — RooSync dashboards/inbox; default-
#:                      deny so an agent never appends to a seven-machine
#:                      channel without an explicit grant — LOT E, vllm#63).
RISK_CLASS_REQUIRED_CAPABILITIES: dict[str, frozenset[str]] = {
    "read": frozenset(),
    "browser": frozenset({"browser"}),
    "stateful": frozenset({"memory", "repl"}),
    "exec": frozenset({"shell", "repl"}),
    "write_shared": frozenset({"coordination"}),
}


# ---------------------------------------------------------------------------
# Base configuration shared by every schema model
# ---------------------------------------------------------------------------


class _StrictModel(BaseModel):
    """Base model with strict extras + trimmed strings."""

    model_config = ConfigDict(
        extra="forbid",
        str_strip_whitespace=True,
        validate_assignment=True,
        populate_by_name=True,
    )


# ---------------------------------------------------------------------------
# Profile models
# ---------------------------------------------------------------------------


class CapabilityProfile(_StrictModel):
    """Capability flags advertised by a model or expected by an agent."""

    vision: bool = False
    thinking: bool = False
    description: str = Field(default="", max_length=1024)


class ExecutionProfile(_StrictModel):
    """Per-agent execution tuning (sampling + memory)."""

    temperature: float = Field(default=1.0, ge=0.0, le=2.0)
    top_p: float = Field(default=1.0, ge=0.0, le=1.0)
    top_k: int = Field(default=-1, ge=-1)
    min_p: float = Field(default=0.0, ge=0.0, le=1.0)
    presence_penalty: float = Field(default=0.0, ge=-2.0, le=2.0)
    repetition_penalty: float = Field(default=1.0, ge=0.0, le=2.0)
    max_tokens: int = Field(default=4096, ge=1, le=1_000_000)
    memory_collection: str = Field(
        default="",
        max_length=128,
        description="Optional memory collection name (auto-generated when empty).",
    )


class RateLimitSpec(_StrictModel):
    """Admission bound for one agent (#1748).

    Declared as a schema model so ``AgentPreset`` (``extra="forbid"``)
    accepts the field ``sync_from_template`` stamps on the oracle agents:
    without this, every config load on every seat would log a ``Config
    validation`` warning about the server's own field. Ranges mirror
    ``sk_agent_config.RateLimitConfig.from_dict`` — a bound of zero or less
    is meaningless, not "unlimited" (absent means unlimited) — and
    ``strict=True`` keeps this layer from being *looser* than the parser,
    which rejects ``"5"`` and ``true`` (a schema that accepted them would
    advertise a bound the loader then refuses).
    """

    max_calls: int = Field(
        ge=1, strict=True, description="Admitted calls per window."
    )
    window_s: int = Field(
        ge=1, strict=True, description="Sliding window length, seconds."
    )


class CondensationSpec(_StrictModel):
    """Per-agent context condensation block (#4816).

    Declared on ``AgentPreset`` (``extra="forbid"``) so the condensation
    block the nb_coder seat template stamps on its builder variants
    validates instead of tripping "Extra inputs are not permitted".
    Keys and ranges mirror ``sk_context_condensation.CondensationConfig.
    from_dict``: a typo like ``"enable"`` surfaces here as a validation
    error rather than silently disabling the condenser at runtime.
    ``preset`` is a Literal because the loader silently falls back to
    ``balanced`` on an unknown name — surfacing the typo beats accepting
    it and reporting the wrong preset.
    """

    enabled: bool = Field(
        default=False, description="Master toggle. Absent = no condensation."
    )
    preset: Literal["conservative", "balanced", "aggressive"] = Field(
        default="balanced", description="Named preset bundle (#3944)."
    )
    trigger_tokens: int | None = Field(
        default=None, ge=1, strict=True,
        description="Hard trigger threshold in estimated tokens. None = off.",
    )
    trigger_fraction: float | None = Field(
        default=None, ge=0.0, le=1.0, strict=True,
        description="Trigger as a fraction of the model context window.",
    )
    recent_message_window: int = Field(
        default=6, ge=1, strict=True,
        description="Recent messages preserved verbatim.",
    )
    tool_result_window: int = Field(
        default=8, ge=1, strict=True,
        description="Recent tool-result messages kept in full (hot window).",
    )
    summarise_max_tokens: int = Field(
        default=1024, ge=1, strict=True,
        description="Output budget for the summarisation pass.",
    )
    max_tool_chars: int = Field(
        default=8000, ge=1, strict=True,
        description="Cap on a tool result before truncation.",
    )
    summarise_model_id: str | None = Field(
        default=None, max_length=256,
        description="Model for the summarisation pass. None = agent's own.",
    )
    dry_run: bool = Field(
        default=False,
        description="Compute metrics without mutating the thread.",
    )


class CapacityGateSpec(_StrictModel):
    """Per-model capacity gate probe (#4712).

    Declared on ``ModelSpec`` (``extra="forbid"``), absent = no gate =
    exact legacy behaviour. Ranges and strictness mirror
    ``sk_agent_capacity_gate.parse_capacity_gate`` so this layer is never
    *looser* than the parser: a gate the schema accepts but the parser
    refuses would surface as a warning-free crash at load. The probe's
    exit code is authoritative (0 green / 1 yellow / 2 red, anything else
    unknown); stdout JSON is informational detail only.
    """

    command: list[Annotated[str, Field(min_length=1, max_length=512)]] = Field(
        min_length=1,
        max_length=32,
        description=(
            "Probe command + args, executed without a shell between two "
            "turns. Exit code: 0 green, 1 yellow, 2 red, else unknown."
        ),
    )
    env: dict[str, str] = Field(
        default_factory=dict,
        description=(
            "Extra environment for the probe child, merged over the "
            "server's own environment (e.g. SWIFT_GATE_URL)."
        ),
    )
    allow_yellow: bool = Field(
        default=False,
        strict=True,
        description="Dispatch on a yellow verdict (default: refuse).",
    )
    cache_s: float = Field(
        default=10.0, ge=0.0, description="Verdict cache lifetime, seconds."
    )
    timeout_s: float = Field(
        default=10.0,
        gt=0.0,
        description="Probe budget, seconds; overrun kills the child (unknown).",
    )
    retry_after_s: int = Field(
        default=60,
        ge=0,
        strict=True,
        description="Advisory delay carried by a refusal, seconds.",
    )

    @field_validator("cache_s", "timeout_s", mode="before")
    @classmethod
    def _numbers_not_bool_or_string(cls, value: Any) -> Any:
        """Keep parity with the parser: ``true``/``"10"`` are refused here
        too (lax Pydantic would otherwise coerce both into numbers)."""
        if isinstance(value, (bool, str)):
            raise ValueError("must be a JSON number, not a boolean or string")
        return value


# ---------------------------------------------------------------------------
# Spec models
# ---------------------------------------------------------------------------


class ModelSpec(_StrictModel):
    """A model endpoint (shared resource pool)."""

    id: RefId
    base_url: str = Field(
        default="https://api.medium.text-generation-webui.myia.io/v1",
        max_length=2048,
    )
    api_key_env: EnvVarName = Field(
        default="",
        description=(
            "Environment variable name holding the API key. "
            "Empty means the legacy facade resolves the key elsewhere; "
            "schemas never store a literal secret."
        ),
    )
    model_id: str = Field(default="default", min_length=1, max_length=256)
    succeeds: RefId | None = Field(
        default=None,
        description=(
            "Predecessor model id this id supersedes (rename lineage, "
            "#3411 option A / ms#1421). Consumed by sync_from_template.py "
            "step 4: when no local key matches this id, inherit the "
            "predecessor's local key AND base_url (seats whose local "
            "endpoint diverges from the template). Not a runtime field."
        ),
    )
    description: str = Field(default="", max_length=2048)
    capabilities: CapabilityProfile = Field(default_factory=CapabilityProfile)
    context_window: int = Field(default=32_000, ge=128, le=10_000_000)
    enabled: bool = True
    disabled_reason: str = Field(
        default="",
        max_length=4096,
        description=(
            "WHY a deliberately disabled model is off (ms#2327), e.g. the "
            "engine behind the route no longer accepts images. Empty "
            "(default) keeps the legacy disabled-model behaviour: warn and "
            "fall through. A non-empty reason opts into the typed "
            "model_disabled refusal, so the caller learns why instead of "
            "being answered by another model. Serialized only when set."
        ),
    )
    system_prompt: str = Field(default="", max_length=32_768)
    # #3797: per-model budget overrides (optional; defaults keep #1587 behaviour)
    request_timeout_s: float | None = Field(
        default=None,
        gt=0.0,
        le=3600.0,
        description=(
            "OpenAI client timeout for this model, in seconds. None (default) "
            "keeps the #1587 budget (300 s) and the legacy uncoupled "
            "call_agent ceilings. Declaring a value raises this model's "
            "client budget AND couples the call_agent wait_for ceiling to it "
            "(ceiling = max(caller timeout, request_timeout_s + margin))."
        ),
    )
    max_tokens: int | None = Field(
        default=None,
        ge=1,
        le=1_000_000,
        description=(
            "Default output budget for this model. None (default) keeps the "
            "global sampling.max_tokens. Precedence: per-call/agent_spec "
            "override > model default > global."
        ),
    )
    extra_body: dict[str, Any] = Field(
        default_factory=dict,
        description=(
            "Generic vLLM passthrough merged into the request extra_body "
            "(e.g. a reasoning budget key). Model keys override "
            "sampling-derived keys; chat_template_kwargs is deep-merged."
        ),
    )
    # #4712: opt-in capacity gate consulted before each agent dispatch on
    # this model. None (default) = no gate = today's behaviour.
    capacity_gate: CapacityGateSpec | None = Field(
        default=None,
        description=(
            "Optional capacity gate probe consulted before each dispatch "
            "to this model (#4712). Absent = no gate."
        ),
    )
    # #4740: per-model HTTP headers for the OpenAI client (e.g. claudish
    # lane/seat attribution). Absent = no extra header.
    default_headers: dict[str, str] | None = Field(
        default=None,
        description=(
            "Extra HTTP headers sent with every request to this model "
            "(#4740), e.g. {\"x-claudish-lane\": \"nb-coder\"}. Absent = none."
        ),
    )
    # #4849: per-model OpenAI client retry count. Absent = legacy 1.
    max_retries: int | None = Field(
        default=None,
        ge=0,
        description=(
            "OpenAI client retry count for this model (#4849). Absent = 1 "
            "(legacy). 0 disables the automatic replay — vLLM abandons the "
            "decode at client disconnect, so replaying an expired request "
            "restarts from zero and only doubles the wall time."
        ),
    )

    @field_validator("base_url")
    @classmethod
    def _validate_base_url(cls, value: str) -> str:
        if not value:
            raise ValueError("base_url must not be empty")
        if re.fullmatch(_RUNTIME_URL_PLACEHOLDER_PATTERN, value):
            return value
        if not value.startswith(("http://", "https://")):
            raise ValueError(
                f"base_url must start with http:// or https:// (got {value!r})"
            )
        return value

    @field_validator("api_key_env", mode="before")
    @classmethod
    def _validate_api_key_env(cls, value: Any) -> Any:
        return _env_var_name_pattern_check(value)

    def resolve_api_key(self, legacy_key: str = "no-key") -> str:
        """Resolve an API key from the env-var name, falling back to a
        legacy literal if the env var is unset.

        The literal fallback exists only to keep the facade working; the
        schema itself never persists a literal.
        """
        if self.api_key_env:
            return os.environ.get(self.api_key_env, legacy_key)
        return legacy_key


class ToolSpec(_StrictModel):
    """An MCP tool (shared resource pool).

    Capability & risk (issue #3408)
    -------------------------------
    Every tool carries two security-relevant fields:

    - ``risk_class`` (``"read" | "browser" | "stateful" | "exec" |
      "write_shared"``): the threat surface this tool exposes. ``exec``
      and ``write_shared`` are default-deny: the schema rejects an agent
      that lists such a tool in its ``mcps`` unless the agent advertises a
      capability in the matching ``RISK_CLASS_REQUIRED_CAPABILITIES`` entry
      (``shell``/``repl`` for ``exec``, ``coordination`` for
      ``write_shared``).
    - ``allowed_capabilities``: the subset of ``CAPABILITY_CATALOG`` this
      tool needs to function (e.g. ``playwright`` declares
      ``["browser", "web"]``; ``open_terminal`` declares ``["shell"]``).
      The cross-validator rejects an agent that lists this tool unless
      every element of ``allowed_capabilities`` is in
      ``AgentPreset.capabilities``.

    Per-call MCP overrides (the ``mcp_overrides`` argument of
    ``call_agent``) cannot elaborate capabilities: ``sk_agent.py`` calls
    into the same cross-validator at runtime, so a client passing
    ``{"replace": ["open_terminal"]}`` on an agent without ``shell`` is
    rejected with an actionable error rather than silently escalated.

    The ``env`` mapping accepts two kinds of values, both as plain strings:

    - **env-var reference** (e.g. ``{"API_KEY": "GLM_API_KEY"}``): the value
      matches ``ENV_VAR_NAME_PATTERN`` (uppercase, underscore, leading
      letter). The runtime resolves the literal by reading the named
      environment variable.
    - **non-secret configuration literal** (e.g. ``{"SEARXNG_URL":
      "https://search.myia.io"}``): the value is used verbatim. Use this
      for URLs, ports, log-level strings, and other non-secret config.

    Mixing the two within one mapping is allowed. The schema rejects only
    *typed* values (numbers, bools, ...); raw strings are accepted
    regardless of shape. Callers that need to assert "this value is an
    env-var reference" should validate via ``_is_env_var_name`` at the
    call site.
    """

    id: RefId
    description: str = Field(default="", max_length=2048)
    command: str = Field(default="", max_length=512)
    args: list[str] = Field(default_factory=list, max_length=64)
    env: dict[str, str] = Field(
        default_factory=dict,
        description=(
            "Tool environment variables. Values may be either env-var "
            "names (uppercase, see ENV_VAR_NAME_PATTERN) or non-secret "
            "configuration literals (URLs, ports, log levels, ...). "
            "Plain strings only."
        ),
    )
    risk_class: ToolRiskClass = Field(
        default="read",
        description=(
            "Threat surface class for this tool (issue #3408). "
            "``exec`` is default-deny unless the agent advertises "
            "``shell`` or ``repl``."
        ),
    )
    allowed_capabilities: list[CapabilityName] = Field(
        default_factory=list,
        max_length=len(CAPABILITY_CATALOG),
        description=(
            "Subset of CAPABILITY_CATALOG this tool requires. The agent "
            "must declare every capability listed here for the tool to "
            "be reachable in its ``mcps`` list."
        ),
    )
    runtimes: list[str] | None = Field(
        default=None,
        description=(
            "Runtimes that serve this tool (issue #4741). None/empty = "
            "every runtime (legacy). An agent referencing a tool whose "
            "list excludes the server's runtime is refused with a typed "
            "error before any LLM call."
        ),
    )
    container: dict[str, Any] | None = Field(
        default=None,
        description=(
            "Launch override for the container runtime (issue #4741): "
            "``{command, args}`` replaces ``command``/``args`` when the "
            "server runs runtime 'container'. Ignored elsewhere."
        ),
    )

    @field_validator("runtimes", mode="before")
    @classmethod
    def _validate_runtimes(cls, value: Any) -> Any:
        # #4755 W2.4: delegated to the shared validator (same rules as the
        # dataclass facade, including the unknown-name refusal of W2.1).
        return parse_runtimes(value)

    @field_validator("container", mode="before")
    @classmethod
    def _validate_container(cls, value: Any) -> Any:
        # #4755 W2.4: delegated to the shared validator (same rules as the
        # dataclass facade).
        return parse_container_override(value)

    @field_validator("env", mode="before")
    @classmethod
    def _validate_env(cls, value: Any) -> Any:
        if value is None:
            return {}
        if not isinstance(value, dict):
            raise ValueError("env must be a dict[str, str]")
        for key, val in value.items():
            if not isinstance(key, str):
                raise ValueError(
                    f"env keys must be strings (got {type(key).__name__})"
                )
            if not isinstance(val, str):
                raise ValueError(
                    f"env[{key!r}] must be a string (got {type(val).__name__}); "
                    "use api_key_env or a literal env-var name for secrets"
                )
        return value

    @field_validator("args")
    @classmethod
    def _validate_args(cls, value: list[str]) -> list[str]:
        if any(not isinstance(a, str) for a in value):
            raise ValueError("args entries must all be strings")
        return value

    @model_validator(mode="after")
    def _validate_invocation(self) -> "ToolSpec":
        # Either ``command`` is set (we know how to spawn it) or both
        # ``command`` and ``args`` are empty (declarative-only, e.g. for
        # test fixtures). Mixing them is a config bug.
        if not self.command and self.args:
            raise ValueError(
                "args provided without a command; specify a command or remove args"
            )
        return self


class AgentPreset(_StrictModel):
    """An agent preset: a model reference, a system prompt, an MCP subset."""

    id: RefId
    description: str = Field(default="", max_length=2048)
    model: RefId = Field(
        description="Reference to a ModelSpec.id resolved at validation time."
    )
    system_prompt: str = Field(default="", max_length=32_768)
    mcps: list[RefId] = Field(default_factory=list, max_length=64)
    optional_mcps: list[RefId] = Field(
        default_factory=list,
        max_length=64,
        description=(
            "MCP ids this agent declares but can be served without (#4741): "
            "when a plugin is unavailable in the current runtime, the agent "
            "is created WITHOUT it instead of being refused. Non-optional "
            "ids keep the typed refusal."
        ),
    )
    capabilities: list[CapabilityName] = Field(
        default_factory=list,
        max_length=len(CAPABILITY_CATALOG),
        description=(
            "Subset of CAPABILITY_CATALOG this agent is granted. Every "
            "capability required by an MCP in ``mcps`` (via "
            "``ToolSpec.allowed_capabilities``) must appear here. Issue "
            "#3408 acceptance #1 (matrix derived from config)."
        ),
    )
    execution: ExecutionProfile = Field(default_factory=ExecutionProfile)
    parameters: dict[str, Any] = Field(default_factory=dict)
    rate_limit: RateLimitSpec | None = Field(
        default=None,
        description=(
            "Optional admission bound (#1748): max_calls per window_s. "
            "Absent = unlimited (exact legacy behaviour)."
        ),
    )
    condensation: CondensationSpec | None = Field(
        default=None,
        description=(
            "Optional context condensation block (#3944/#4816): "
            "differential condensation of the thread at turn boundaries "
            "and of the live request history mid-turn. Absent = no "
            "condensation (exact legacy behaviour)."
        ),
    )

    @field_validator("parameters")
    @classmethod
    def _validate_parameters(cls, value: dict[str, Any]) -> dict[str, Any]:
        # Pydantic already enforces dict shape; this guards against
        # accidentally passing nested env-var *values* in this dict.
        for key in value:
            if not isinstance(key, str):
                raise ValueError(f"parameter keys must be strings (got {type(key).__name__})")
        return value


# roo-extensions#5577: one definition for the auto-invoke cap's coercion and
# bounds. ``ConversationPreset`` declares the field with this alias and
# ``coerce_auto_invoke_attempts`` runs the same field rules for the dataclass
# loader (``ConversationConfig.from_dict``), so the schema and the loader give
# the same verdict: "2", 2.0 and "2.0" -> 2; 2.5, 0, -1, 10001 and "deux" are
# rejected.
AUTO_INVOKE_ATTEMPTS_MIN = 1
AUTO_INVOKE_ATTEMPTS_MAX = 10_000
AutoInvokeAttempts = Annotated[
    int, Field(ge=AUTO_INVOKE_ATTEMPTS_MIN, le=AUTO_INVOKE_ATTEMPTS_MAX)
]
_AUTO_INVOKE_ATTEMPTS_ADAPTER: TypeAdapter[AutoInvokeAttempts | None] = (
    TypeAdapter(AutoInvokeAttempts | None)
)


def coerce_auto_invoke_attempts(value: Any) -> int | None:
    """Validate and coerce a ``max_auto_invoke_attempts`` value.

    Runs the ConversationPreset field's own lax rules (``"2"``, ``2.0`` and
    ``"2.0"`` all bind to ``2``; ``None`` stays ``None``) and bounds
    (1..10_000). Raises ``ValueError`` for any value the schema rejects.
    """
    try:
        return _AUTO_INVOKE_ATTEMPTS_ADAPTER.validate_python(value)
    except ValidationError as exc:
        raise ValueError(
            f"max_auto_invoke_attempts must be an integer between "
            f"{AUTO_INVOKE_ATTEMPTS_MIN} and {AUTO_INVOKE_ATTEMPTS_MAX} "
            f"(got {value!r})"
        ) from exc


class ConversationPreset(_StrictModel):
    """A multi-agent conversation preset."""

    id: RefId
    description: str = Field(default="", max_length=2048)
    type: ConversationType = "sequential"
    agents: list[RefId] = Field(default_factory=list, max_length=64)
    max_rounds: int = Field(default=10, ge=1, le=10_000)
    # roo-extensions#5514: at least one tool round. 0 would run no tool round and
    # switch off the spent-budget recovery (`limit > 0`).
    # roo-extensions#5577: shared alias (same verdict as coerce_auto_invoke_attempts).
    max_auto_invoke_attempts: AutoInvokeAttempts | None = Field(default=None)
    # roo-extensions#5514: output ceiling for every completion of the
    # conversation's turns. It lowers the model's budget, never raises it.
    max_tokens: int | None = Field(default=None, ge=1, le=1_000_000)
    inline_agents: list[AgentPreset] = Field(default_factory=list, max_length=64)


# ---------------------------------------------------------------------------
# Top-level config
# ---------------------------------------------------------------------------


class SKAgentConfig(_StrictModel):
    """Top-level sk-agent configuration schema."""

    config_version: Literal[2] = SCHEMA_VERSION
    max_recursion_depth: int = Field(default=2, ge=0, le=16)
    default_agent: RefId = Field(
        default="",
        description="Reference to an AgentPreset.id (resolved at validation time).",
    )
    default_vision_agent: RefId = Field(
        default="",
        description=(
            "Reference to an AgentPreset.id with vision capability "
            "(resolved at validation time)."
        ),
    )
    system_prompt: str = Field(default="", max_length=32_768)

    models: list[ModelSpec] = Field(default_factory=list)
    tools: list[ToolSpec] = Field(
        default_factory=list,
        description=(
            "MCP tool registry. ``tools`` is the schema name; the legacy "
            "facade exposes this collection under the key ``mcps``."
        ),
    )
    agents: list[AgentPreset] = Field(default_factory=list)
    conversations: list[ConversationPreset] = Field(default_factory=list)

    @model_validator(mode="before")
    @classmethod
    def _normalize_legacy_fields(cls, data: Any) -> Any:
        """Translate legacy field names to schema names so that callers
        can still feed the schema the output of
        ``migrate_config_v1_to_v2`` or the canonical
        ``sk_agent_config.template.json`` without the schema rejecting
        them as extras.

        The translations are:

          - ``mcps`` (legacy) → ``tools`` (schema)
          - ``models[i].api_key`` is **never silently dropped**: if it
            matches the placeholder pattern (``YOUR_X_HERE``), the schema
            routes the value to a deterministic ``api_key_env`` derived
            from the model ``id``; any other literal is rejected
            (``extra=forbid`` makes the rejection visible to callers —
            acceptance #3406: schemas never store a literal secret).
          - ``models[i].vision`` / ``models[i].thinking`` fold into
            ``capabilities.{vision,thinking}``.
          - ``tools[i].name`` (legacy) → ``tools[i].id`` (schema).
          - ``agents[i].memory`` (legacy dataclass shape) folds into
            ``execution.memory_collection`` when memory is enabled.
          - Top-level ``embeddings`` / ``qdrant`` / ``sampling`` blocks
            are dropped — they live outside the schema today; the facade
            handles them. ``_comment`` keys are dropped too.

        Any other unknown fields still raise ``extra=forbid`` because
        this validator runs in ``before`` mode and only edits known
        keys.
        """
        if not isinstance(data, dict):
            return data

        # mcps -> tools
        if "mcps" in data and "tools" not in data:
            data["tools"] = data.pop("mcps")
        elif "mcps" in data:
            data.pop("mcps")

        # Top-level blocks the schema does not own today. We drop them
        # after a sanity check (must be dict-shaped) so the schema
        # does not raise ``extra=forbid`` on the canonical template.
        for top_level_key in ("embeddings", "qdrant", "sampling"):
            if top_level_key in data:
                block = data.pop(top_level_key)
                if not isinstance(block, dict):
                    raise ValueError(
                        f"{top_level_key!r} must be a dict (got {type(block).__name__})"
                    )

        # Drop ``_comment`` markers anywhere in the tree.
        def _drop_comments(node: Any) -> Any:
            if isinstance(node, dict):
                node.pop("_comment", None)
                for v in node.values():
                    _drop_comments(v)
            elif isinstance(node, list):
                for v in node:
                    _drop_comments(v)
            return node

        _drop_comments(data)

        # models: fold ``vision`` and ``thinking`` into ``capabilities``,
        # and route placeholder ``api_key`` to ``api_key_env``.
        for model in data.get("models", []) or []:
            if not isinstance(model, dict):
                continue
            caps = dict(model.get("capabilities") or {})
            if "vision" in model and "vision" not in caps:
                caps["vision"] = model.pop("vision")
            elif "vision" in model:
                model.pop("vision")
            if "thinking" in model and "thinking" not in caps:
                caps["thinking"] = model.pop("thinking")
            elif "thinking" in model:
                model.pop("thinking")
            if caps:
                model["capabilities"] = caps

            # Placeholder ``api_key`` ("YOUR_X_HERE") -> derived
            # ``api_key_env``. The schema also folds a small set of
            # benign placeholder literals (``"key"``, ``"test-key"``,
            # ``"example"``, ...) so legacy test fixtures keep working
            # without leaking real secrets. Anything that looks like a
            # **real** secret (known vendor prefix) is left in place so
            # ``extra=forbid`` surfaces a readable leak warning.
            if "api_key" in model:
                api_key_value = model["api_key"]
                if not isinstance(api_key_value, str):
                    # ``extra=forbid`` will surface a "must be a string"
                    # error; we keep the value as-is so the location is
                    # informative.
                    pass
                elif re.fullmatch(_API_KEY_PLACEHOLDER_PATTERN, api_key_value):
                    model_id = model.get("id", "model")
                    if "api_key_env" not in model:
                        derived = re.sub(
                            r"[^A-Z0-9]+", "_", str(model_id).upper()
                        ).strip("_")
                        if derived:
                            model["api_key_env"] = f"{derived}_API_KEY"
                    model.pop("api_key")
                elif re.fullmatch(
                    _API_KEY_BENIGN_PATTERN, api_key_value, flags=re.IGNORECASE
                ):
                    # Benign placeholder used by test fixtures. Map it to
                    # an explicit ``<MODEL>_TEST_KEY`` env-var name so the
                    # schema no longer carries a literal.
                    model_id = model.get("id", "model")
                    if "api_key_env" not in model:
                        derived = re.sub(
                            r"[^A-Z0-9]+", "_", str(model_id).upper()
                        ).strip("_")
                        if derived:
                            model["api_key_env"] = f"{derived}_TEST_KEY"
                    model.pop("api_key")
                elif any(
                    api_key_value.startswith(prefix)
                    for prefix in _REAL_SECRET_PREFIXES
                ):
                    # Real-looking secret leaked into the config: leave
                    # it in place so ``extra=forbid`` raises a readable
                    # error naming the offending field. This is the
                    # path that makes acceptance #3406 (no secret
                    # literal in models) **visible** to callers.
                    pass
                # else: a string that does not match either placeholder
                # set and does not look like a real secret. Conservatively
                # leave it in place so ``extra=forbid`` surfaces it;
                # tightening this requires explicit user sign-off because
                # we cannot tell apart "real key we don't recognise" from
                # "fixture we don't recognise".

        # tools (legacy ``mcps`` entries): ``name`` (legacy) → ``id``.
        for tool in data.get("tools", []) or []:
            if not isinstance(tool, dict):
                continue
            if "name" in tool and "id" not in tool:
                tool["id"] = tool.pop("name")
            elif "name" in tool:
                tool.pop("name")

        # agents: fold legacy ``memory`` (dataclass shape) into the
        # schema's ``execution.memory_collection``.
        for agent in data.get("agents", []) or []:
            if not isinstance(agent, dict):
                continue
            memory = agent.pop("memory", None)
            if isinstance(memory, dict) and memory.get("enabled"):
                execution = dict(agent.get("execution") or {})
                if not execution.get("memory_collection"):
                    collection = memory.get("collection") or ""
                    if not collection:
                        collection = f"{agent.get('id', 'agent')}-memory"
                    execution["memory_collection"] = collection
                agent["execution"] = execution

        return data

    # ------------------------------------------------------------------
    # Cross-reference validators
    # ------------------------------------------------------------------

    @model_validator(mode="after")
    def _validate_unique_ids(self) -> "SKAgentConfig":
        """Reject duplicate ids in models/tools/agents/conversations.

        Duplicates silently shadow the first occurrence at runtime and
        produce flaky behaviour; surfacing them at validation time
        removes the ambiguity. This check is intentionally separate from
        ``_validate_references`` so that the message names the offending
        registry and the duplicate values explicitly.
        """
        for registry_name, items in (
            ("models", self.models),
            ("tools", self.tools),
            ("agents", self.agents),
            ("conversations", self.conversations),
        ):
            seen: set[str] = set()
            duplicates: list[str] = []
            for item in items:
                if item.id in seen:
                    duplicates.append(item.id)
                seen.add(item.id)
            if duplicates:
                raise ValueError(
                    f"{registry_name} registry contains duplicate ids: "
                    f"{sorted(set(duplicates))}"
                )
        return self

    @model_validator(mode="after")
    def _validate_references(self) -> "SKAgentConfig":
        model_ids = {m.id for m in self.models}
        tool_ids = {t.id for t in self.tools}
        agent_ids = {a.id for a in self.agents}

        for agent in self.agents:
            if agent.model and agent.model not in model_ids:
                raise ValueError(
                    f"agent {agent.id!r} references unknown model {agent.model!r}; "
                    f"known models: {sorted(model_ids)}"
                )
            unknown_mcps = [m for m in agent.mcps if m not in tool_ids]
            if unknown_mcps:
                raise ValueError(
                    f"agent {agent.id!r} references unknown tools {unknown_mcps}; "
                    f"known tools: {sorted(tool_ids)}"
                )
            # #4755 W2.8: optional_mcps modulates ids already in ``mcps``;
            # anything else is a silent no-op the author believes is active.
            _validate_optional_mcps_subset(agent, where=f"agent {agent.id!r}")

        if self.default_agent and self.default_agent not in agent_ids:
            raise ValueError(
                f"default_agent {self.default_agent!r} does not match any agent; "
                f"known agents: {sorted(agent_ids)}"
            )
        if self.default_vision_agent and self.default_vision_agent not in agent_ids:
            raise ValueError(
                f"default_vision_agent {self.default_vision_agent!r} does not match "
                f"any agent; known agents: {sorted(agent_ids)}"
            )

        for conv in self.conversations:
            # A conversation's ``agents`` list may reference names that
            # are either defined at the top level (``agents``) or inline
            # in ``inline_agents`` — both are valid resolutions.
            inline_ids = {a.id for a in conv.inline_agents}
            valid_ids = agent_ids | inline_ids
            unknown = [a for a in conv.agents if a not in valid_ids]
            if unknown:
                raise ValueError(
                    f"conversation {conv.id!r} references unknown agents {unknown}; "
                    f"known agents: {sorted(agent_ids)}, "
                    f"inline agents: {sorted(inline_ids)}"
                )

            # Inline agents shadowing top-level agents with the same id
            # are tolerated: the inline definition wins. We log nothing
            # here — the caller decides via ``get_agent`` resolution.

            unknown_inline_models: list[str] = []
            for inline in conv.inline_agents:
                if inline.model and inline.model not in model_ids:
                    unknown_inline_models.append(
                        f"{inline.id!r}->{inline.model!r}"
                    )
            if unknown_inline_models:
                raise ValueError(
                    f"conversation {conv.id!r} has inline agents referencing "
                    f"unknown models {unknown_inline_models}"
                )

            # Inline agents inside one conversation must have unique ids.
            seen_inline: set[str] = set()
            dup_inline: list[str] = []
            for inline in conv.inline_agents:
                if inline.id in seen_inline:
                    dup_inline.append(inline.id)
                seen_inline.add(inline.id)
            if dup_inline:
                raise ValueError(
                    f"conversation {conv.id!r} has duplicate inline agent ids: "
                    f"{sorted(set(dup_inline))}"
                )

            # Capability matrix (issue #3408): inline agents must also
            # satisfy the same cross-validator as top-level agents.
            _validate_capability_matrix_inline(
                conv.id, inline_agents=conv.inline_agents, tools=self.tools
            )
            # #4755 W2.8: same optional_mcps subset rule for inline agents.
            for inline in conv.inline_agents:
                _validate_optional_mcps_subset(
                    inline, where=f"conversation {conv.id!r} inline agent {inline.id!r}"
                )

        # Capability matrix (issue #3408) for top-level agents — accepts
        # the whole validated config in one call so the helper is reusable
        # at runtime by ``sk_agent.py`` for override enforcement.
        _validate_capability_matrix(agents=self.agents, tools=self.tools)

        return self

    # ------------------------------------------------------------------
    # Helpers (kept on the schema so callers do not need to import the
    # facade for read-only operations).
    # ------------------------------------------------------------------

    def get_model(self, model_id: str) -> ModelSpec | None:
        return next((m for m in self.models if m.id == model_id), None)

    def get_tool(self, tool_id: str) -> ToolSpec | None:
        return next((t for t in self.tools if t.id == tool_id), None)

    def get_agent(self, agent_id: str) -> "AgentPreset | None":
        return next((a for a in self.agents if a.id == agent_id), None)


# ---------------------------------------------------------------------------
# Capability matrix helpers (issue #3408)
# ---------------------------------------------------------------------------


def _required_capabilities_for(
    tool_ids: list[str],
    tools: list[ToolSpec] | list[dict[str, Any]],
    *,
    source_label: str = "agent",
) -> set[str]:
    """Return the set of capabilities required by ``tool_ids``.

    Accepts either ``ToolSpec`` instances (post-validation) or raw dict
    payloads (pre-validation, used by ``sk_agent.py`` which holds the
    legacy dataclass shape). Unrecognised tool ids are ignored — the
    reference validator in ``_validate_references`` is the canonical
    surface for those.
    """
    tool_index: dict[str, Any] = {}
    for t in tools:
        if isinstance(t, dict):
            tool_id = t.get("id")
            tool_caps = t.get("allowed_capabilities") or []
        else:
            tool_id = getattr(t, "id", None)
            tool_caps = getattr(t, "allowed_capabilities", []) or []
        if tool_id:
            tool_index[tool_id] = tool_caps
    required: set[str] = set()
    for tool_id in tool_ids:
        caps = tool_index.get(tool_id)
        if caps is None:
            continue
        required.update(caps)
    return required


def _tool_lookup(
    tools: list[ToolSpec] | list[dict[str, Any]], tool_id: str
) -> Any:
    """Find a tool by id across ``ToolSpec`` instances and raw dicts."""
    for t in tools:
        if isinstance(t, dict):
            if t.get("id") == tool_id:
                return t
        else:
            if getattr(t, "id", None) == tool_id:
                return t
    return None


def _tool_risk_class(tool: Any) -> str:
    """Return the ``risk_class`` of a tool, accepting both shapes."""
    if isinstance(tool, dict):
        return tool.get("risk_class", "read") or "read"
    return getattr(tool, "risk_class", "read") or "read"


def _missing_capabilities(
    required: set[str], granted: set[str]
) -> list[str]:
    """Return sorted capabilities required but not granted."""
    return sorted(required - granted)


def _side_channel_requirements(agent: "AgentPreset") -> dict[str, list[str]]:
    """Capabilities demanded by non-MCP tool attach channels (#3408).

    Two attach paths bypass the ``mcps`` registry and therefore the
    ``ToolSpec`` matrix: the GitHub plugin (``parameters.github_tools``)
    and per-agent vector memory (``execution.memory_collection``, set by
    the legacy ``memory.enabled`` fold). Mapping each channel to a
    required capability keeps the default-deny rule over the *whole*
    effective tool surface, not only MCP plugins.

    ``github_write`` is deliberately NOT required here: the plugin's
    write function (``post_review_comment``) is runtime-gated on the
    capability by ``sk_agent.py``, so gh stays read-only unless a
    profile explicitly declares ``github_write``.
    """
    required: dict[str, list[str]] = {}
    if agent.parameters.get("github_tools"):
        required["github_tools"] = ["github_read"]
    if agent.execution.memory_collection:
        required["memory"] = ["memory"]
    return required


def _validate_optional_mcps_subset(agent: AgentPreset, where: str) -> None:
    """#4755 W2.8: ``optional_mcps`` must be a subset of ``mcps``.

    An optional id outside ``mcps`` never reaches the runtime gate — the
    agent does not declare the plugin at all, so the entry is a silent
    no-op its author believes is active. Refuse it at validation.
    """
    declared = set(agent.mcps)
    stray = [m for m in agent.optional_mcps if m not in declared]
    if stray:
        raise ValueError(
            f"{where}: optional_mcps {stray} not declared in mcps — "
            "remove the id or add it to mcps"
        )


def _validate_capability_matrix_inline(
    conversation_id: str,
    inline_agents: list[AgentPreset],
    tools: list[ToolSpec],
) -> None:
    """Capability matrix for inline agents inside a conversation preset.

    Mirrors the top-level matrix but labels errors with the conversation
    id so the operator can locate the offending entry without searching
    through every agent preset.
    """
    for inline in inline_agents:
        granted = set(inline.capabilities)
        required = _required_capabilities_for(inline.mcps, tools)
        missing = _missing_capabilities(required, granted)
        if missing:
            raise ValueError(
                f"conversation {conversation_id!r} inline agent {inline.id!r} "
                f"requires capabilities {missing} not granted; granted={sorted(granted)}"
            )
        # risk_class-based default-deny per-tool (issue #3408 §3):
        # ``exec`` requires ``shell`` or ``repl``; ``browser`` requires
        # ``browser``; ``stateful`` requires ``memory`` or ``repl``.
        for tool_id in inline.mcps:
            tool = _tool_lookup(tools, tool_id)
            if tool is None:
                continue
            risk_class = _tool_risk_class(tool)
            needed = RISK_CLASS_REQUIRED_CAPABILITIES.get(risk_class, frozenset())
            if needed and not (granted & needed):
                raise ValueError(
                    f"conversation {conversation_id!r} inline agent {inline.id!r} "
                    f"tool {tool_id!r} risk_class={risk_class!r} requires one of "
                    f"{sorted(needed)}; granted={sorted(granted)}"
                )
        # Non-MCP attach channels (github_tools, memory) obey the same
        # default-deny as the tool matrix (#3408).
        for channel, needed_caps in _side_channel_requirements(inline).items():
            missing = sorted(set(needed_caps) - granted)
            if missing:
                raise ValueError(
                    f"conversation {conversation_id!r} inline agent {inline.id!r} "
                    f"side-channel {channel!r} requires capabilities {missing} "
                    f"not granted; granted={sorted(granted)}"
                )


def _validate_capability_matrix(
    agents: list[AgentPreset], tools: list[ToolSpec]
) -> None:
    """Capability matrix for top-level agents (issue #3408 acceptance #1).

    Two checks per agent:

    1. ``allowed_capabilities`` of each MCP must be a subset of
       ``agent.capabilities``. This is the **least privilege** invariant:
       the agent cannot use a tool that needs a capability it does not
       declare.
    2. ``risk_class=exec | browser | stateful`` enumerates a required
       capability set in ``RISK_CLASS_REQUIRED_CAPABILITIES``; the agent
       must intersect that set. This is the **default-deny** invariant
       (acceptance #2: tools beyond profile are refused).

    Both checks raise ``ValueError`` with the agent id, offending tool
    ids, missing capabilities, and the granted set so the operator does
    not have to cross-reference the registries by hand.
    """
    for agent in agents:
        granted = set(agent.capabilities)
        required = _required_capabilities_for(agent.mcps, tools)
        missing = _missing_capabilities(required, granted)
        if missing:
            raise ValueError(
                f"agent {agent.id!r} requires capabilities {missing} not granted; "
                f"granted={sorted(granted)}, mcps={list(agent.mcps)}"
            )
        for tool_id in agent.mcps:
            tool = _tool_lookup(tools, tool_id)
            if tool is None:
                continue
            risk_class = _tool_risk_class(tool)
            needed = RISK_CLASS_REQUIRED_CAPABILITIES.get(risk_class, frozenset())
            if needed and not (granted & needed):
                raise ValueError(
                    f"agent {agent.id!r} tool {tool_id!r} "
                    f"risk_class={risk_class!r} requires one of "
                    f"{sorted(needed)}; granted={sorted(granted)}"
                )
        # Non-MCP attach channels (github_tools, memory) obey the same
        # default-deny as the tool matrix (#3408).
        for channel, needed_caps in _side_channel_requirements(agent).items():
            missing = sorted(set(needed_caps) - granted)
            if missing:
                raise ValueError(
                    f"agent {agent.id!r} side-channel {channel!r} requires "
                    f"capabilities {missing} not granted; "
                    f"granted={sorted(granted)}"
                )


def validate_effective_capabilities(
    agent_capabilities: list[str],
    effective_mcp_ids: list[str],
    tools: list[ToolSpec],
) -> tuple[set[str], list[str], list[str]]:
    """Cross-validator reusable at runtime (issue #3408 acceptance #3).

    ``sk_agent.py`` calls this before honouring a per-call
    ``mcp_overrides`` so a client cannot grant itself capabilities the
    agent preset does not declare. The function is **read-only** — it
    does not mutate the config — and returns a structured result the
    caller can format as an error or log line.

    Returns ``(granted_set, required_set, missing_list)``. ``missing_list``
    is empty on success. ``granted_set`` defaults ``agent_capabilities``
    and is returned for convenience so the caller can re-use the set
    when formatting the error.
    """
    granted = set(agent_capabilities)
    required = _required_capabilities_for(effective_mcp_ids, tools)
    return granted, required, _missing_capabilities(required, granted)


def resolve_effective_mcp_ids(
    base_mcps: list[str],
    mcp_overrides: dict | None,
    *,
    agent_capabilities: list[str] | None = None,
    tools: list[ToolSpec] | None = None,
) -> list[str]:
    """Effective MCP ids after applying ``mcp_overrides`` (issue #3408).

    When ``agent_capabilities`` and ``tools`` are provided, the same
    default-deny rule that protects the static config also protects the
    per-call override: a client cannot ``replace`` ``["open_terminal"]``
    on an agent that does not declare ``shell``. The check raises
    ``ValueError`` with the missing capability so the caller can surface
    the refusal as a normal MCP error (acceptance #2 + #3).

    When the capability context is absent (``agent_capabilities=None`` or
    ``tools=None``), the function falls back to the legacy behaviour
    (no privilege check) so legacy callers — and the original
    ``test_mcp_overrides.py`` suite — keep working unchanged.
    """
    if not mcp_overrides:
        effective = list(base_mcps)
    elif "replace" in mcp_overrides:
        effective = list(mcp_overrides["replace"])
    else:
        effective = list(base_mcps)
        for mcp_id in mcp_overrides.get("add", []):
            if mcp_id not in effective:
                effective.append(mcp_id)
        for mcp_id in mcp_overrides.get("remove", []):
            if mcp_id in effective:
                effective.remove(mcp_id)

    if agent_capabilities is None or tools is None:
        return effective

    granted, required, missing = validate_effective_capabilities(
        agent_capabilities, effective, tools
    )
    if missing:
        raise ValueError(
            f"mcp_overrides would require capabilities {missing} not granted; "
            f"effective_mcps={effective}, granted={sorted(granted)}"
        )
    # risk_class default-deny on the effective set (the override path
    # cannot loosen the static rule).
    for tool_id in effective:
        tool = _tool_lookup(tools, tool_id)
        if tool is None:
            continue
        risk_class = _tool_risk_class(tool)
        needed = RISK_CLASS_REQUIRED_CAPABILITIES.get(risk_class, frozenset())
        if needed and not (granted & needed):
            raise ValueError(
                f"mcp_overrides would activate tool {tool_id!r} "
                f"risk_class={risk_class!r} requiring one of "
                f"{sorted(needed)}; granted={sorted(granted)}"
            )
    return effective


# ---------------------------------------------------------------------------
# Validation entry points
# ---------------------------------------------------------------------------


def validate_config_payload(
    payload: dict[str, Any],
) -> tuple[SKAgentConfig | None, list[str]]:
    """Validate a raw dict payload against the schema.

    Returns ``(config, errors)`` where ``config`` is non-None on success.
    Errors are human-readable strings so they can be logged without
    importing pydantic directly.
    """
    try:
        cfg = SKAgentConfig.model_validate(payload)
    except ValidationError as exc:
        return None, _format_errors(exc)
    return cfg, []


def _format_errors(exc: ValidationError) -> list[str]:
    """Render pydantic errors as one readable line per failure."""
    lines: list[str] = []
    for err in exc.errors():
        loc = ".".join(str(p) for p in err.get("loc", ())) or "<root>"
        msg = err.get("msg", "invalid value")
        lines.append(f"{loc}: {msg}")
    return lines


__all__ = [
    "SCHEMA_VERSION",
    "ENV_VAR_NAME_PATTERN",
    "EnvVarName",
    "RefId",
    "ConversationType",
    "CAPABILITY_CATALOG",
    "CapabilityName",
    "ToolRiskClass",
    "RISK_CLASS_REQUIRED_CAPABILITIES",
    "CapabilityProfile",
    "ExecutionProfile",
    "RateLimitSpec",
    "ModelSpec",
    "ToolSpec",
    "AgentPreset",
    "ConversationPreset",
    "AutoInvokeAttempts",
    "coerce_auto_invoke_attempts",
    "SKAgentConfig",
    "validate_config_payload",
    "validate_effective_capabilities",
    "resolve_effective_mcp_ids",
    "_validate_capability_matrix",
    "_side_channel_requirements",
    "_validate_capability_matrix_inline",
    "_required_capabilities_for",
    "_missing_capabilities",
    "_tool_lookup",
    "_tool_risk_class",
    "_is_env_var_name",
    "_env_var_name_pattern_check",
    "_format_errors",
]
