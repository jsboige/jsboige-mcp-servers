"""
sk-agent configuration module.

Handles loading, validation, and migration of sk-agent configuration.
Supports two config versions:
  - v1: Model-centric (legacy) - models are the primary entities
  - v2: Agent-centric - agents combine model + prompt + MCPs + memory

When v1 config is detected (no config_version field), it is automatically
migrated to v2 format in memory. The file on disk is not modified.

v2 schemas are validated by ``sk_agent_schemas.SKAgentConfig`` (Pydantic
v2). The dataclasses declared here remain the in-memory representation
returned to callers; ``validate_config`` chains the legacy structural
checks with the Pydantic schema check so that both readable error
messages and structured type errors surface.
"""

from __future__ import annotations

import json
import logging
import os
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

try:
    # Pydantic v2 schemas. The import is best-effort: when pydantic is
    # not installed, the legacy structural checks still run and callers
    # see a clear error if they explicitly invoke the schema validator.
    from sk_agent_schemas import (
        SCHEMA_VERSION,
        coerce_auto_invoke_attempts as _coerce_auto_invoke_attempts,
        validate_config_payload as _validate_payload_via_pydantic,
    )
    _HAS_PYDANTIC_SCHEMA = True
except ImportError:  # pragma: no cover - exercised only when pydantic missing
    _HAS_PYDANTIC_SCHEMA = False
    SCHEMA_VERSION = 2

# #4712: per-model capacity gate parser (module has no config dependency,
# imported here so ModelConfig.from_dict can validate at parse time).
from sk_agent_capacity_gate import parse_capacity_gate

# #5673: seat-local .env beside the config fills the variables it names.
from sk_agent_dotenv import load_config_dotenv

# #4755 W2.4: runtime/container validators shared with sk_agent_schemas so
# the dataclass facade and the Pydantic layer cannot drift (#1773 review).
# Aliased ``parse_runtimes`` -> ``_parse_runtimes`` keeps the historical
# private name used by McpConfig.from_dict.
from sk_agent_runtimes import (
    KNOWN_RUNTIMES,
    parse_container_override,
    parse_runtimes as _parse_runtimes,
)

log = logging.getLogger("sk-agent.config")

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

CONFIG_PATH = os.environ.get(
    "SK_AGENT_CONFIG",
    str(Path(__file__).parent / "sk_agent_config.json"),
)

SK_AGENT_DEPTH = int(os.environ.get("SK_AGENT_DEPTH", "0"))
DEFAULT_MAX_RECURSION_DEPTH = 2

# #3797: default per-model OpenAI client budget (seconds). Value chosen in
# #1587 so a single client attempt does not outlive the call_agent wait_for
# ceilings. A model that does not declare ``request_timeout_s`` (None) uses
# this budget AND keeps the legacy uncoupled tool ceilings (non-regression:
# absent fields = identical behaviour); declaring a value additionally
# couples the call_agent wait_for ceiling to it (see _effective_call_timeout).
DEFAULT_REQUEST_TIMEOUT_S = 300.0

# #4085: separate bound for the TCP/TLS connect phase. A scalar httpx timeout
# shares one budget across phases, so a black-holed connect (unreachable hub,
# e.g. a LAN endpoint from an off-LAN seat) can hold the whole window with no
# error until the budget expires; connect bounded separately fails fast
# instead. Overridable per entry via ModelConfig.connect_timeout_s.
DEFAULT_MODEL_CONNECT_TIMEOUT_S = 5.0


def can_spawn_recursive_agent(
    current_depth: int | None = None,
    max_depth: int | None = None,
) -> bool:
    """Centralized guard for self-inclusion recursion (#3409, parent #1748).

    A child sk-agent process running at ``current_depth + 1`` is allowed iff
    ``current_depth + 1 <= max_depth``. With ``DEFAULT_MAX_RECURSION_DEPTH = 2``
    this permits depths 0, 1, 2 (root + 2 levels of self-inclusion) and refuses
    any deeper attempt — including those reached via ``mcp_overrides`` /
    ``agent_spec`` / inline agents / dynamic specs. Centralizing this decision
    keeps the rule authoritative across stdio and streamable-http transports.

    Args:
        current_depth: Parent's recursion depth. Defaults to ``SK_AGENT_DEPTH``
            (process-global env var). Pass an explicit value to evaluate a
            prospective spawn in advance.
        max_depth: Effective ceiling. Defaults to ``DEFAULT_MAX_RECURSION_DEPTH``
            (2). Values <= 0 are clamped to refuse all spawns to avoid
            misconfiguration producing unbounded recursion.

    Returns:
        True iff spawning a child sk-agent at ``current_depth + 1`` is allowed.
    """
    if current_depth is None:
        current_depth = SK_AGENT_DEPTH
    if max_depth is None:
        max_depth = DEFAULT_MAX_RECURSION_DEPTH

    if max_depth <= 0:
        return False
    if current_depth < 0:
        return False
    return current_depth + 1 <= max_depth


def is_self_referential_mcp(mcp_id: str, args: list[str]) -> bool:
    """Detect an MCP entry that launches sk-agent itself (#3415, parent #1748).

    The recursion ceiling only binds when self-inclusion is recognized, so a
    launch form that escapes this predicate escapes the ceiling entirely. Two
    forms reach the same ``sk_agent.py``:

    - script form -- ``python .../sk_agent.py`` (matched on the filename);
    - module form -- ``python -m sk_agent`` (no ``.py`` in the args at all).

    The module form is a valid entry point: ``importlib.util.find_spec
    ("sk_agent")`` resolves to ``sk_agent.py``, whose ``__main__`` block starts
    the very same server. Matching only ``"sk_agent.py"`` therefore let
    ``{"command": "python", "args": ["-m", "sk_agent"]}`` spawn children at any
    depth. Args are tokenized rather than joined so that an unrelated path such
    as ``.../not_sk_agent_helper/run.py`` cannot match by substring.

    Args:
        mcp_id: The MCP entry id, matched case-insensitively on the ``sk_agent``
            / ``sk-agent`` stem (an id naming sk-agent is self-referential
            whatever its args).
        args: The argv tail passed to ``command``.

    Returns:
        True iff the entry launches sk-agent itself.
    """
    normalized_id = (mcp_id or "").lower().replace("-", "_")
    if "sk_agent" in normalized_id:
        return True

    for raw in args or []:
        token = str(raw).replace("\\", "/")
        # Script form: any path ending in sk_agent.py.
        if token.rsplit("/", 1)[-1] == "sk_agent.py":
            return True
        # Module form: `-m sk_agent` and dotted variants (`pkg.sk_agent`).
        if token.split(".")[-1] == "sk_agent":
            return True
    return False


_ENV_PLACEHOLDER_RE = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}")


def expand_placeholder_string(
    value: Any,
    environ: Mapping[str, str] | None = None,
    context: str = "value",
) -> Any:
    """Expand ``${VAR}`` / ``${VAR:-default}`` in one config string.

    Same shell semantics as :func:`expand_env_placeholders`; ``context`` only
    names the field in the unset-without-default warning. Non-string values
    and text without placeholders pass through unchanged.
    """
    if not isinstance(value, str) or "${" not in value:
        return value
    source = os.environ if environ is None else environ

    def _resolve(match: re.Match[str]) -> str:
        name, default = match.group(1), match.group(2)
        current = source.get(name)
        if default is not None:
            return current if current else default
        if current is not None:
            return current
        log.warning(
            "%s: ${%s} is unset and has no default; "
            "passing the placeholder through literally",
            context,
            name,
        )
        return match.group(0)

    return _ENV_PLACEHOLDER_RE.sub(_resolve, value)


def _unresolved_base_url_error(
    expanded: object, original: object
) -> str | None:
    """Typed load error for a model ``base_url`` that did not resolve (#4814).

    ``None`` when the URL is usable. A ``${VAR}`` still unresolved after
    expansion (unset, no default — kept literally by
    :func:`expand_placeholder_string`), or an expansion to an empty string,
    is a provisioning gap that must fail legibly at load and be refused at
    dispatch, naming the variable — never surface as an invalid-URL error
    at call time, far from its cause.
    """
    if not isinstance(expanded, str):
        return None
    unresolved = sorted(
        {m.group(1) for m in _ENV_PLACEHOLDER_RE.finditer(expanded)}
    )
    if unresolved:
        names = ", ".join(f"${{{name}}}" for name in unresolved)
        return (
            f"base_url placeholder(s) {names} unresolved at load — set it "
            "in the sk-agent server environment (#4814); there is "
            "deliberately no default"
        )
    if not expanded.strip():
        source = sorted(
            {
                m.group(1)
                for m in _ENV_PLACEHOLDER_RE.finditer(
                    original if isinstance(original, str) else ""
                )
            }
        )
        names = (
            ", ".join(f"${{{name}}}" for name in source)
            if source
            else "its source variable"
        )
        return (
            f"base_url expanded to an empty string ({names} set but "
            "empty?) — set it to the hub endpoint in the sk-agent server "
            "environment (#4814)"
        )
    return None


def expand_env_placeholders(
    env: Mapping[str, Any],
    environ: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """Expand ``${VAR}`` / ``${VAR:-default}`` in MCP ``env`` values (vllm#63).

    One config file is read both by the sk-agent container and by the stdio
    sk-agent launched on the host, so a literal value cannot fit both: e.g.
    ``OPEN_TERMINAL_URL`` names a Docker-network host that the host cannot
    resolve. A placeholder lets each process supply its own value from its
    environment while the config entry keeps winning over ``os.environ`` for
    its key (precedence unchanged).

    Args:
        env: The MCP entry's ``env`` mapping (not modified).
        environ: Source environment; defaults to ``os.environ``.

    Returns:
        A new dict with placeholders expanded.
    """
    expanded: dict[str, Any] = {}
    for key, value in env.items():
        expanded[key] = expand_placeholder_string(
            value, environ, f"MCP env {key}"
        )
    return expanded


# #4740: RFC 7230 token for a header name. Used with fullmatch: a ``$``
# anchor would accept a trailing "\n".
_HEADER_NAME_RE = re.compile(r"[!#$%&'*+.^_`|~0-9A-Za-z-]+")


def parse_default_headers(raw: Any) -> dict[str, str] | None:
    """Validate a model's ``default_headers`` (#4740).

    None or an empty mapping means "no extra header" (legacy behaviour).
    Otherwise every name must be an HTTP token and every value a string
    without CR/LF (no header injection). Raises ValueError otherwise.
    """
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ValueError(
            f"default_headers must be an object of name -> string "
            f"(got {type(raw).__name__})"
        )
    headers: dict[str, str] = {}
    for name, value in raw.items():
        if not isinstance(name, str) or not _HEADER_NAME_RE.fullmatch(name):
            raise ValueError(f"default_headers: invalid header name {name!r}")
        if not isinstance(value, str):
            raise ValueError(
                f"default_headers['{name}'] must be a string "
                f"(got {type(value).__name__})"
            )
        if "\r" in value or "\n" in value:
            raise ValueError(f"default_headers['{name}'] must not contain CR/LF")
        headers[name] = value
    return headers or None


def parse_max_retries(raw: Any) -> int | None:
    """Validate a model's ``max_retries`` (#4849).

    None means "legacy default" (the OpenAI client is built with
    ``max_retries=1``, exactly as before). Otherwise it must be an int >= 0
    (0 disables the automatic replay). ``bool`` is refused even though it is
    an int subclass — ``max_retries: true`` is never a sane retry count.
    Raises ValueError otherwise.
    """
    if raw is None:
        return None
    if isinstance(raw, bool) or not isinstance(raw, int):
        raise ValueError(
            f"max_retries must be an integer >= 0 (got {type(raw).__name__})"
        )
    if raw < 0:
        raise ValueError(f"max_retries must be >= 0 (got {raw})")
    return raw


# ---------------------------------------------------------------------------
# Runtime identity (#4741)
# ---------------------------------------------------------------------------

#: The runtime this server process serves. "stdio" is the default: the same
#: config file is read by the host-side stdio server and by the Linux
#: container (:8100); the Dockerfile is the only place that sets the marker.
SK_AGENT_RUNTIME_ENV = "SK_AGENT_RUNTIME"


def current_runtime() -> str:
    """Return the runtime this process serves (``#4741``).

    Read from the environment on every call (no caching): the value is set
    once by the launcher and never changes within a process, but reading it
    live keeps tests and probes able to pin a runtime with ``monkeypatch``
    instead of import-order tricks. Anything unset or blank means ``stdio``
    — the historical behaviour, so every existing seat keeps it without
    touching its launcher.
    """
    value = os.environ.get(SK_AGENT_RUNTIME_ENV, "")
    return value.strip().lower() or "stdio"


# ---------------------------------------------------------------------------
# Dataclasses
# ---------------------------------------------------------------------------


@dataclass
class ModelConfig:
    """A model endpoint (shared resource pool)."""

    id: str
    base_url: str = "https://api.medium.text-generation-webui.myia.io/v1"
    api_key: str = "no-key"
    api_key_env: str = ""
    model_id: str = "default"
    vision: bool = False
    thinking: bool = False
    enabled: bool = True
    description: str = ""
    context_window: int = 32_000
    system_prompt: str = ""  # Legacy: per-model prompt (v1 compat)
    # #3797: per-model overrides (all optional, absent = current behaviour)
    # request_timeout_s: None → DEFAULT_REQUEST_TIMEOUT_S (300, #1587) and the
    # call_agent ceilings stay uncoupled; a declared value couples them.
    request_timeout_s: float | None = None  # OpenAI client budget (seconds)
    # #4085: None → DEFAULT_MODEL_CONNECT_TIMEOUT_S. Bounds only the TCP/TLS
    # connect phase; read/write/pool keep the request budget above.
    connect_timeout_s: float | None = None
    max_tokens: int | None = None  # None → global sampling.max_tokens
    extra_body: dict[str, Any] = field(default_factory=dict)  # vLLM passthrough
    # #4712: per-model capacity gate (optional; absent = no gate, exact
    # legacy behaviour). Validated at parse by parse_capacity_gate. A
    # malformed entry is isolated like a rejected agent (#1748): it neither
    # takes the seat down nor fails open — the raw entry is kept verbatim
    # (so save_config never destroys it) and capacity_gate_error makes
    # every dispatch to THIS model refuse, naming the error.
    capacity_gate: Any = None
    capacity_gate_error: str | None = None
    # #4740: per-model HTTP headers passed to AsyncOpenAI(default_headers=…)
    # — e.g. the claudish lane/seat attribution of the nb-* entries
    # (claudish#1055 g4 §2). Absent = client built exactly as before. A
    # malformed value is isolated like a rejected capacity_gate: kept
    # verbatim, and the model is left out of the pool (fail closed — no
    # traffic without its declared attribution), the other models stay up.
    default_headers: Any = None
    default_headers_error: str | None = None
    # #4814: a base_url runtime placeholder (${HUB_BASE_URL}) still
    # unresolved after expansion — or expanded to an empty string — is a
    # provisioning gap, not a URL. Isolated like a rejected capacity_gate:
    # the value is kept verbatim (so save_config never destroys the
    # placeholder), and base_url_error (derived at parse, never serialized)
    # makes the pool skip this model and agent resolution refuse naming the
    # variable, while the other models stay callable.
    base_url_error: str | None = None
    # #4849: per-model OpenAI client retry count (optional; absent = legacy
    # max_retries=1). vLLM abandons the decode as soon as the client
    # disconnects, so replaying a request that already timed out restarts
    # from zero under the same budget and load — it only doubles the wall
    # time (#4849: a lost decode is never recovered by an identical retry).
    # A malformed value is isolated like a rejected default_headers: kept
    # verbatim, the model is left out of the pool (fail closed), the other
    # models stay up.
    max_retries: int | None = None
    max_retries_error: str | None = None
    # #5531: model id to replay the call on ONCE when the hub refuses a
    # no-failover request (HTTP 429 carrying `[No-failover refusal]`).
    # Empty (the default) keeps the legacy behaviour: the refusal reaches
    # the caller as an error. Serialized only when set.
    fallback_model: str = ""
    # ms#2327 review: WHY a deliberately disabled model is off — e.g. the
    # engine behind the route no longer accepts images. Empty (the default)
    # keeps the legacy disabled-model behaviour exactly: warn and fall
    # through. A non-empty reason opts into the typed ModelDisabledError
    # refusal (sk_agent.py), so a caller asking for this model — or the
    # default vision agent citing it — learns WHY instead of being answered
    # by another model under the requested name. Serialized only when set.
    disabled_reason: str = ""

    @classmethod
    def from_dict(cls, data: dict) -> ModelConfig:
        raw_headers = data.get("default_headers")
        headers_error: str | None = None
        try:
            headers = parse_default_headers(raw_headers)
        except ValueError as exc:
            log.error(
                "models '%s': default_headers rejected: %s — this model is "
                "left out of the pool; the other models stay callable",
                data.get("id", "unknown"),
                exc,
            )
            headers, headers_error = raw_headers, str(exc)
        raw_retries = data.get("max_retries")
        retries_error: str | None = None
        try:
            retries = parse_max_retries(raw_retries)
        except ValueError as exc:
            log.error(
                "models '%s': max_retries rejected: %s — this model is "
                "left out of the pool; the other models stay callable",
                data.get("id", "unknown"),
                exc,
            )
            retries, retries_error = raw_retries, str(exc)
        raw_gate = data.get("capacity_gate")
        gate_error: str | None = None
        try:
            gate = parse_capacity_gate(raw_gate)
        except ValueError as exc:
            log.error(
                "models '%s': capacity_gate rejected: %s — dispatch to this "
                "model will be refused; the other models stay callable",
                data.get("id", "unknown"),
                exc,
            )
            gate, gate_error = raw_gate, str(exc)
        return cls(
            id=data.get("id", "unknown"),
            base_url=data.get("base_url", "https://api.medium.text-generation-webui.myia.io/v1"),
            api_key=data.get("api_key", "no-key"),
            api_key_env=data.get("api_key_env", ""),
            model_id=data.get("model_id", data.get("id", "default")),
            vision=data.get("vision", False),
            thinking=data.get("thinking", False),
            enabled=data.get("enabled", True),
            description=data.get("description", ""),
            context_window=data.get("context_window", _infer_context_window(data)),
            system_prompt=data.get("system_prompt", ""),
            request_timeout_s=data.get("request_timeout_s"),
            connect_timeout_s=data.get("connect_timeout_s"),
            max_tokens=data.get("max_tokens"),
            extra_body=dict(data.get("extra_body") or {}),
            capacity_gate=gate,
            capacity_gate_error=gate_error,
            default_headers=headers,
            default_headers_error=headers_error,
            max_retries=retries,
            max_retries_error=retries_error,
            fallback_model=(
                data.get("fallback_model").strip()
                if isinstance(data.get("fallback_model"), str)
                else ""
            ),
            disabled_reason=data.get("disabled_reason", ""),
        )

    def to_dict(self) -> dict:
        d = {
            "id": self.id,
            "base_url": self.base_url,
            "api_key": self.api_key,
            "model_id": self.model_id,
            "vision": self.vision,
            "thinking": self.thinking,
            "enabled": self.enabled,
            "description": self.description,
            "context_window": self.context_window,
        }
        if self.api_key_env:
            d["api_key_env"] = self.api_key_env
        if self.system_prompt:
            d["system_prompt"] = self.system_prompt
        if self.request_timeout_s is not None:
            d["request_timeout_s"] = self.request_timeout_s
        if self.connect_timeout_s is not None:
            d["connect_timeout_s"] = self.connect_timeout_s
        if self.max_tokens is not None:
            d["max_tokens"] = self.max_tokens
        if self.extra_body:
            d["extra_body"] = dict(self.extra_body)
        if self.capacity_gate_error is not None:
            d["capacity_gate"] = self.capacity_gate  # rejected: kept verbatim
        elif self.capacity_gate:
            d["capacity_gate"] = dict(self.capacity_gate)
        if self.default_headers_error is not None:
            d["default_headers"] = self.default_headers  # rejected: verbatim
        elif self.default_headers:
            d["default_headers"] = dict(self.default_headers)
        if self.max_retries_error is not None:
            d["max_retries"] = self.max_retries  # rejected: kept verbatim
        elif self.max_retries is not None:
            d["max_retries"] = self.max_retries
        if self.fallback_model:
            d["fallback_model"] = self.fallback_model
        if self.disabled_reason:
            d["disabled_reason"] = self.disabled_reason
        return d

    def resolve_api_key(self) -> str:
        """Resolve API key from env var or direct value."""
        if self.api_key_env:
            return os.environ.get(self.api_key_env, self.api_key)
        return self.api_key


@dataclass
class McpConfig:
    """An MCP server (shared resource pool)."""

    id: str
    description: str = ""
    command: str = ""
    args: list[str] = field(default_factory=list)
    env: dict[str, str] = field(default_factory=dict)
    risk_class: str = "read"  # see #3408: ToolRiskClass
    allowed_capabilities: list[str] = field(default_factory=list)
    # None -> SK_AGENT_MCP_CONNECT_TIMEOUT_S, else 30 s (mcp_connect_timeout_s in sk_agent;
    # po-203 finding: a spawned-but-silent server otherwise hangs forever)
    connect_timeout_s: float | None = None
    # #4741: runtimes that serve this plugin. None (or empty) = every
    # runtime — the legacy behaviour, so no existing entry changes meaning.
    # A plugin whose list excludes the current runtime never spawns here:
    # agent creation refuses it (typed) instead of degrading silently.
    runtimes: list[str] | None = None
    # #4741: launch override for the container runtime. One config file is
    # read by the Windows stdio seat and the Linux container; entries whose
    # command is a host path get their container counterpart here instead of
    # duplicating the entry. Only used when current_runtime() == "container".
    container: dict[str, Any] | None = None
    # Set when this entry was REJECTED at parse time (#4741 review d, same
    # isolation as agents via _parse_agent_at / #1748): one malformed MCP
    # entry must not take down the whole seat. The placeholder keeps the id
    # so references still resolve; spawning it is refused loudly. Never
    # serialized — a rejected entry is not a valid entry.
    config_error: str | None = None

    @classmethod
    def from_dict(cls, data: dict) -> McpConfig:
        return cls(
            id=data.get("id") or data.get("name", "unknown"),
            description=data.get("description", ""),
            command=data.get("command", ""),
            args=data.get("args", []),
            env=data.get("env", {}),
            risk_class=data.get("risk_class", "read"),
            allowed_capabilities=list(data.get("allowed_capabilities", [])),
            connect_timeout_s=data.get("connect_timeout_s"),
            runtimes=_parse_runtimes(data.get("runtimes")),
            container=parse_container_override(data.get("container")),
        )

    def to_dict(self) -> dict:
        d = {
            "id": self.id,
            "description": self.description,
            "command": self.command,
            "args": self.args,
        }
        if self.env:
            d["env"] = self.env
        if self.risk_class != "read":
            d["risk_class"] = self.risk_class
        if self.allowed_capabilities:
            d["allowed_capabilities"] = list(self.allowed_capabilities)
        if self.connect_timeout_s is not None:
            d["connect_timeout_s"] = self.connect_timeout_s
        if self.runtimes:
            d["runtimes"] = list(self.runtimes)
        if self.container is not None:
            d["container"] = {
                "command": self.container["command"],
                "args": list(self.container.get("args", [])),
            }
        return d

    def available_in(self, runtime: str) -> bool:
        """True when this runtime serves the plugin (#4741).

        No declared ``runtimes`` (or an empty list) means every runtime —
        a config written before #4741 must keep its meaning.
        """
        return not self.runtimes or runtime in self.runtimes

    def effective_command_args(self, runtime: str) -> tuple[str, list[str]]:
        """Resolve the (command, args) this runtime must spawn (#4741).

        In the container runtime, a declared ``container`` override wins over
        the host ``command``/``args``; everywhere else (and when no override
        is declared) the host fields are used as-is — an entry that works in
        both runtimes (``npx …``) declares no override at all.
        """
        if runtime == "container" and self.container:
            return (
                self.container["command"],
                list(self.container.get("args", [])),
            )
        return self.command, self.args


@dataclass
class MemoryConfig:
    """Per-agent memory configuration."""

    enabled: bool = False
    collection: str = ""  # Auto-generated if empty: "{agent_id}-memory"

    @classmethod
    def from_dict(cls, data: dict | None) -> MemoryConfig:
        if not data:
            return cls()
        return cls(
            enabled=data.get("enabled", False),
            collection=data.get("collection", ""),
        )

    def to_dict(self) -> dict:
        d: dict[str, Any] = {"enabled": self.enabled}
        if self.collection:
            d["collection"] = self.collection
        return d


@dataclass
class EmbeddingsConfig:
    """Shared embeddings endpoint configuration."""

    base_url: str = ""
    api_key: str = ""
    api_key_env: str = ""
    model_id: str = ""
    dimensions: int = 2560
    # #4849: OpenAI client retry count for the shared embeddings endpoint
    # (absent = legacy max_retries=1). Validated at load: there is one
    # embeddings endpoint, no pool to isolate a faulty entry into — a
    # malformed value fails the load, loudly and typed.
    max_retries: int | None = None

    @classmethod
    def from_dict(cls, data: dict | None) -> EmbeddingsConfig:
        if not data:
            return cls()
        return cls(
            base_url=data.get("base_url", ""),
            api_key=data.get("api_key", ""),
            api_key_env=data.get("api_key_env", ""),
            model_id=data.get("model_id", ""),
            dimensions=data.get("dimensions", 2560),
            max_retries=parse_max_retries(data.get("max_retries")),
        )

    def to_dict(self) -> dict:
        d: dict[str, Any] = {}
        if self.base_url:
            d["base_url"] = self.base_url
        if self.api_key:
            d["api_key"] = self.api_key
        if self.api_key_env:
            d["api_key_env"] = self.api_key_env
        if self.model_id:
            d["model_id"] = self.model_id
        d["dimensions"] = self.dimensions
        if self.max_retries is not None:
            d["max_retries"] = self.max_retries
        return d

    @property
    def is_configured(self) -> bool:
        return bool(self.base_url and self.model_id)

    def resolve_api_key(self) -> str:
        if self.api_key_env:
            return os.environ.get(self.api_key_env, self.api_key)
        return self.api_key


@dataclass
class QdrantConfig:
    """Shared Qdrant vector store configuration."""

    url: str = "http://localhost"
    port: int = 6333
    api_key: str = ""
    api_key_env: str = ""
    default_collection_prefix: str = "sk-agent"

    def resolve_api_key(self) -> str | None:
        """Resolve API key from env var or direct value."""
        if self.api_key_env:
            key = os.environ.get(self.api_key_env, "")
            if key:
                return key
        return self.api_key if self.api_key else None

    @classmethod
    def from_dict(cls, data: dict | None) -> QdrantConfig:
        if not data:
            return cls()
        return cls(
            url=data.get("url", "http://localhost"),
            port=data.get("port", 6333),
            api_key=data.get("api_key", ""),
            api_key_env=data.get("api_key_env", ""),
            default_collection_prefix=data.get("default_collection_prefix", "sk-agent"),
        )

    def to_dict(self) -> dict:
        d = {
            "url": self.url,
            "port": self.port,
            "default_collection_prefix": self.default_collection_prefix,
        }
        if self.api_key:
            d["api_key"] = self.api_key
        if self.api_key_env:
            d["api_key_env"] = self.api_key_env
        return d


@dataclass
class SamplingConfig:
    """Global sampling parameters for LLM inference."""

    temperature: float = 1.0
    top_p: float = 1.0
    top_k: int = -1  # -1 = disabled (server default)
    min_p: float = 0.0
    presence_penalty: float = 0.0
    repetition_penalty: float = 1.0
    max_tokens: int = 4096

    @classmethod
    def from_dict(cls, data: dict | None) -> SamplingConfig:
        if not data:
            return cls()
        return cls(
            temperature=data.get("temperature", 1.0),
            top_p=data.get("top_p", 1.0),
            top_k=data.get("top_k", -1),
            min_p=data.get("min_p", 0.0),
            presence_penalty=data.get("presence_penalty", 0.0),
            repetition_penalty=data.get("repetition_penalty", 1.0),
            max_tokens=data.get("max_tokens", 4096),
        )

    def to_dict(self) -> dict:
        return {
            "temperature": self.temperature,
            "top_p": self.top_p,
            "top_k": self.top_k,
            "min_p": self.min_p,
            "presence_penalty": self.presence_penalty,
            "repetition_penalty": self.repetition_penalty,
            "max_tokens": self.max_tokens,
        }


@dataclass
class RateLimitConfig:
    """Per-agent admission limit (#1748): max_calls per sliding window_s.

    Absent from an agent entry = unlimited (exact legacy behaviour). Invalid
    values are refused at config load rather than silently ignored — a
    dead rate limit is worse than none because the caller believes the
    agent is bounded when it is not.
    """

    max_calls: int = 1
    window_s: int = 3600

    @classmethod
    def from_dict(cls, data) -> RateLimitConfig | None:
        if data is None:
            return None
        if not isinstance(data, dict):
            raise ValueError(
                f"rate_limit must be an object {{max_calls, window_s}}, "
                f"got {type(data).__name__}"
            )
        for name in ("max_calls", "window_s"):
            value = data.get(name)
            if not isinstance(value, int) or isinstance(value, bool) or value < 1:
                raise ValueError(
                    f"rate_limit.{name} must be an integer >= 1, got {value!r}"
                )
        return cls(max_calls=data["max_calls"], window_s=data["window_s"])

    def to_dict(self) -> dict:
        return {"max_calls": self.max_calls, "window_s": self.window_s}


@dataclass
class AgentConfig:
    """An agent: model + system prompt + MCP subset + memory + parameters."""

    id: str
    description: str = ""
    model: str = ""  # Reference to a ModelConfig.id
    system_prompt: str = ""
    mcps: list[str] = field(default_factory=list)  # References to McpConfig.id
    # #4741 review (b): MCP ids this agent DECLARES but can be served without.
    # When such a plugin is unavailable in the current runtime (e.g.
    # sk_agent in container), the agent is created WITHOUT it instead of
    # being refused — non-optional ids keep the typed refusal.
    optional_mcps: list[str] = field(default_factory=list)
    capabilities: list[str] = field(default_factory=list)  # see #3408
    memory: MemoryConfig = field(default_factory=MemoryConfig)
    parameters: dict[str, Any] = field(default_factory=dict)
    condensation: dict[str, Any] = field(default_factory=dict)
    rate_limit: RateLimitConfig | None = None  # see #1748
    # Set when this entry was REJECTED at parse time (#1748 review item 2):
    # the agent stays in the list so its id still resolves, and call_agent
    # refuses it by name instead of failing the whole config load. Never
    # serialized — a rejected entry is not a valid entry.
    config_error: str | None = None

    @classmethod
    def from_dict(cls, data: dict) -> AgentConfig:
        return cls(
            id=data.get("id", "unknown"),
            description=data.get("description", ""),
            model=data.get("model", ""),
            system_prompt=data.get("system_prompt", ""),
            mcps=data.get("mcps", []),
            optional_mcps=list(data.get("optional_mcps") or []),
            capabilities=list(data.get("capabilities", [])),
            memory=MemoryConfig.from_dict(data.get("memory")),
            parameters=data.get("parameters", {}),
            condensation=dict(data.get("condensation") or {}),
            rate_limit=RateLimitConfig.from_dict(data.get("rate_limit")),
        )

    def to_dict(self) -> dict:
        d = {
            "id": self.id,
            "description": self.description,
            "model": self.model,
            "system_prompt": self.system_prompt,
            "mcps": self.mcps,
            "memory": self.memory.to_dict(),
            "parameters": self.parameters,
        }
        if self.optional_mcps:
            d["optional_mcps"] = list(self.optional_mcps)
        if self.capabilities:
            d["capabilities"] = list(self.capabilities)
        if self.condensation:
            d["condensation"] = dict(self.condensation)
        if self.rate_limit is not None:
            d["rate_limit"] = self.rate_limit.to_dict()
        return d


ConversationType = Literal[
    "sequential", "concurrent", "group_chat", "handoff", "magentic"
]


def _parse_auto_invoke_attempts(value: Any) -> int | None:
    """Parse the #5514 auto-invoke cap with the schema's own field rules (#5577).

    ``validate_config`` and ``ConversationConfig.from_dict`` must give the
    same verdict: the same lax coercion (``"2"``, ``2.0``, ``"2.0"`` -> ``2``)
    and the same bounds (1..10_000). Without pydantic the historical
    ``int()`` conversion is kept.
    """
    if _HAS_PYDANTIC_SCHEMA:
        return _coerce_auto_invoke_attempts(value)
    return None if value is None else int(value)


@dataclass
class ConversationConfig:
    """A multi-agent conversation preset."""

    id: str
    description: str = ""
    type: ConversationType = "sequential"
    agents: list[str] = field(default_factory=list)  # Agent IDs
    max_rounds: int = 10
    # roo-extensions#5514: cap on the kernel auto-invoke loop of each turn
    # (N requests with tools, then one final without). None keeps the kernel
    # default (5), which no longer fits a 300 s tier-2 budget at the measured
    # 42-109 s per completion.
    max_auto_invoke_attempts: int | None = None
    # roo-extensions#5514: output ceiling for the completions of this
    # conversation's turns (None = the model's own budget). It lowers the
    # model's budget, never raises it; a completion that stops at it is a
    # typed `truncated` error, not a turn waited out to the timeout.
    max_tokens: int | None = None
    inline_agents: list[AgentConfig] = field(default_factory=list)
    # Set when this entry was REJECTED at parse time (#5577, same isolation
    # as agents #1748): the conversation stays in the list so ``run`` can
    # refuse it by name instead of failing the whole config load. Never
    # serialized — a rejected entry is not a valid entry.
    config_error: str | None = None

    @classmethod
    def from_dict(cls, data: dict) -> ConversationConfig:
        inline = [AgentConfig.from_dict(a) for a in data.get("inline_agents", [])]
        return cls(
            id=data.get("id", "unknown"),
            description=data.get("description", ""),
            type=data.get("type", "sequential"),
            agents=data.get("agents", []),
            max_rounds=data.get("max_rounds", 10),
            # roo-extensions#5577: one reading with the schema — same
            # coercion and bounds as ConversationPreset.max_auto_invoke_attempts.
            # A value the schema rejects raises ValueError here and
            # _parse_conversation_at isolates the conversation.
            max_auto_invoke_attempts=_parse_auto_invoke_attempts(
                data.get("max_auto_invoke_attempts")
            ),
            max_tokens=(
                None if data.get("max_tokens") is None else int(data["max_tokens"])
            ),
            inline_agents=inline,
        )

    def to_dict(self) -> dict:
        d: dict[str, Any] = {
            "id": self.id,
            "description": self.description,
            "type": self.type,
            "agents": self.agents,
            "max_rounds": self.max_rounds,
        }
        if self.max_auto_invoke_attempts is not None:
            d["max_auto_invoke_attempts"] = self.max_auto_invoke_attempts
        if self.max_tokens is not None:
            d["max_tokens"] = self.max_tokens
        if self.inline_agents:
            d["inline_agents"] = [a.to_dict() for a in self.inline_agents]
        return d


@dataclass
class SKAgentConfig:
    """Top-level configuration for sk-agent v2."""

    config_version: int = 2
    max_recursion_depth: int = DEFAULT_MAX_RECURSION_DEPTH
    default_agent: str = ""
    default_vision_agent: str = ""
    system_prompt: str = ""  # Global fallback

    models: list[ModelConfig] = field(default_factory=list)
    mcps: list[McpConfig] = field(default_factory=list)
    agents: list[AgentConfig] = field(default_factory=list)
    conversations: list[ConversationConfig] = field(default_factory=list)
    embeddings: EmbeddingsConfig = field(default_factory=EmbeddingsConfig)
    qdrant: QdrantConfig = field(default_factory=QdrantConfig)
    sampling: SamplingConfig = field(default_factory=SamplingConfig)

    # Indexes for fast lookup (built by _build_indexes)
    _model_map: dict[str, ModelConfig] = field(default_factory=dict, repr=False)
    _mcp_map: dict[str, McpConfig] = field(default_factory=dict, repr=False)
    _agent_map: dict[str, AgentConfig] = field(default_factory=dict, repr=False)
    _conversation_map: dict[str, ConversationConfig] = field(
        default_factory=dict, repr=False
    )

    def __post_init__(self):
        self._build_indexes()

    def _build_indexes(self):
        self._model_map = {m.id: m for m in self.models}
        self._mcp_map = {m.id: m for m in self.mcps}
        self._agent_map = {a.id: a for a in self.agents}
        self._conversation_map = {c.id: c for c in self.conversations}

    def get_model(self, model_id: str) -> ModelConfig | None:
        return self._model_map.get(model_id)

    def get_mcp(self, mcp_id: str) -> McpConfig | None:
        return self._mcp_map.get(mcp_id)

    def get_agent(self, agent_id: str) -> AgentConfig | None:
        return self._agent_map.get(agent_id)

    def get_conversation(self, conv_id: str) -> ConversationConfig | None:
        return self._conversation_map.get(conv_id)

    def get_default_agent(self) -> AgentConfig | None:
        """Get the default agent for text queries."""
        if self.default_agent:
            return self.get_agent(self.default_agent)
        if self.agents:
            return self.agents[0]
        return None

    def get_default_vision_agent(self) -> AgentConfig | None:
        """Get the default agent for vision queries."""
        if self.default_vision_agent:
            return self.get_agent(self.default_vision_agent)
        # Find first agent whose model supports vision
        for agent in self.agents:
            model = self.get_model(agent.model)
            if model and model.vision:
                return agent
        return None

    def find_agent_for_model(self, model_id: str) -> AgentConfig | None:
        """Find an agent that uses a given model (backward compat)."""
        for agent in self.agents:
            if agent.model == model_id:
                return agent
        return None

    def agent_has_vision(self, agent_id: str) -> bool:
        """Check if an agent's model supports vision."""
        agent = self.get_agent(agent_id)
        if not agent:
            return False
        model = self.get_model(agent.model)
        return bool(model and model.vision)

    def to_dict(self) -> dict:
        d: dict[str, Any] = {
            "config_version": self.config_version,
            "max_recursion_depth": self.max_recursion_depth,
            "default_agent": self.default_agent,
            "default_vision_agent": self.default_vision_agent,
            "models": [m.to_dict() for m in self.models],
            "mcps": [m.to_dict() for m in self.mcps],
            "agents": [a.to_dict() for a in self.agents],
        }
        if self.system_prompt:
            d["system_prompt"] = self.system_prompt
        if self.conversations:
            d["conversations"] = [c.to_dict() for c in self.conversations]
        if self.embeddings.is_configured:
            d["embeddings"] = self.embeddings.to_dict()
        d["qdrant"] = self.qdrant.to_dict()
        d["sampling"] = self.sampling.to_dict()
        return d


# ---------------------------------------------------------------------------
# Helper functions
# ---------------------------------------------------------------------------


def _infer_context_window(model_data: dict) -> int:
    """Infer context window from model metadata when not explicitly set."""
    if model_data.get("vision", False):
        return 128_000
    base_url = model_data.get("base_url", "")
    if "z.ai" in base_url or "openai.com" in base_url:
        return 200_000
    return 32_000


def get_model_context_window(config: SKAgentConfig, model_id: str) -> int:
    """Get context window for a model."""
    model = config.get_model(model_id)
    if model:
        return model.context_window
    return 32_000


# ---------------------------------------------------------------------------
# V1 -> V2 Migration
# ---------------------------------------------------------------------------


def migrate_config_v1_to_v2(raw: dict) -> dict:
    """Migrate a v1 (model-centric) config to v2 (agent-centric) format.

    V1 format:
      - models: list of model defs (each is an independent entity)
      - mcps: list of MCP defs (shared by all models)
      - default_ask_model / default_vision_model
      - system_prompt: global prompt

    V2 format:
      - models: shared model pool (unchanged)
      - mcps: shared MCP pool (id field added if missing)
      - agents: one agent per enabled model (1:1 mapping)
      - default_agent / default_vision_agent
      - embeddings, qdrant, conversations: new sections (empty in migrated)

    The file on disk is NOT modified.
    """
    # Already v2
    if raw.get("config_version", 0) >= 2:
        return raw

    log.info("Migrating config from v1 to v2 format")

    # Handle very old single-model format
    if "model" in raw and "models" not in raw:
        old_model = raw["model"]
        model_id = old_model.get("model_id", "default")
        raw["models"] = [{"id": model_id, **old_model}]
        raw.setdefault("default_ask_model", model_id)
        del raw["model"]

    migrated: dict[str, Any] = {
        "config_version": 2,
        "max_recursion_depth": raw.get(
            "max_recursion_depth", DEFAULT_MAX_RECURSION_DEPTH
        ),
    }

    # Copy models as-is (shared pool)
    models = raw.get("models", [])
    migrated["models"] = models

    # Normalize MCPs: ensure each has an "id" field
    mcps = []
    for mcp in raw.get("mcps", []):
        normalized = dict(mcp)
        if "id" not in normalized:
            normalized["id"] = normalized.get("name", "unknown")
        mcps.append(normalized)
    migrated["mcps"] = mcps

    # Collect all MCP IDs
    all_mcp_ids = [m.get("id") or m.get("name", "") for m in mcps]

    # Global system prompt
    global_prompt = raw.get("system_prompt", "")
    if global_prompt:
        migrated["system_prompt"] = global_prompt

    # Set default models
    default_ask = raw.get("default_ask_model", "")
    default_vision = raw.get("default_vision_model", "")

    if not default_ask and models:
        default_ask = models[0].get("id", "")
    if not default_vision and models:
        for m in models:
            if m.get("vision", False):
                default_vision = m.get("id", "")
                break
        else:
            default_vision = models[0].get("id", "")

    # Create one agent per enabled model (1:1 mapping)
    agents = []
    for model in models:
        if not model.get("enabled", True):
            continue

        model_id = model.get("id", "unknown")
        model_prompt = model.get("system_prompt", "")
        agent = {
            "id": model_id,
            "description": model.get("description", ""),
            "model": model_id,
            "system_prompt": model_prompt or global_prompt,
            "mcps": list(all_mcp_ids),  # All MCPs shared in v1
            "memory": {"enabled": False},
            "parameters": {},
        }
        agents.append(agent)

    migrated["agents"] = agents

    # Map default model IDs to agent IDs (same in 1:1 mapping)
    migrated["default_agent"] = default_ask
    migrated["default_vision_agent"] = default_vision

    # Empty advanced sections (not available in v1)
    migrated["conversations"] = []
    # embeddings and qdrant are optional, omit in migrated

    return migrated


def _is_schema_shape(raw: dict) -> bool:
    """Return True when ``raw`` is **plausible** as a schema payload so
    that the Pydantic v2 schema can validate it.

    Kept for backward compatibility with external callers; the
    ``validate_config`` function no longer uses this gate, because the
    schema now accepts legacy field names via
    ``_normalize_legacy_fields``.
    """
    return _is_v2_payload(raw)


def _is_v2_payload(raw: dict) -> bool:
    """True when ``raw`` carries ``config_version >= 2`` and is a dict.

    v1 payloads and non-dict inputs are rejected at this gate.
    """
    if not isinstance(raw, dict):
        return False
    version = raw.get("config_version", 0)
    if version < 2:
        return False
    return True


def _normalise_for_schema(raw: dict) -> dict:
    """Return a deep-copied payload with the legacy field names the
    schema expects to translate folded out before validation.

    Mirrors the work done by ``SKAgentConfig._normalize_legacy_fields``
    (mode="before") at the schema boundary, so the schema still sees a
    dict whose keys it can read deterministically even though the
    validator itself runs before the data is bound.

    Kept deliberately small and explicit: any new legacy field name the
    schema can fold should also be folded here so external tooling
    that bypasses ``validate_config`` and calls
    ``validate_config_payload`` directly gets the same shape.
    """
    import copy

    if not _is_v2_payload(raw):
        return raw

    data = copy.deepcopy(raw)

    # mcps -> tools (schema canonical name).
    if "mcps" in data and "tools" not in data:
        data["tools"] = data.pop("mcps")
    elif "mcps" in data:
        data.pop("mcps")

    # Placeholder api_key -> api_key_env (model-level).
    for model in data.get("models", []) or []:
        if not isinstance(model, dict):
            continue
        if "api_key" in model and "api_key_env" not in model:
            val = model["api_key"]
            from sk_agent_schemas import _API_KEY_PLACEHOLDER_PATTERN
            if isinstance(val, str) and (
                __import__("re").fullmatch(_API_KEY_PLACEHOLDER_PATTERN, val)
            ):
                model_id = model.get("id", "model")
                derived = __import__("re").sub(
                    r"[^A-Z0-9]+", "_", str(model_id).upper()
                ).strip("_")
                if derived:
                    model["api_key_env"] = f"{derived}_API_KEY"
                model.pop("api_key")

    return data


# ---------------------------------------------------------------------------
# Validation
# ---------------------------------------------------------------------------


class ConfigValidationError(Exception):
    """Raised when config validation fails."""

    def __init__(self, errors: list[str]):
        self.errors = errors
        super().__init__(f"Config validation failed: {'; '.join(errors)}")


def validate_config(raw: dict) -> list[str]:
    """Validate a v2 config and return list of error messages (empty = valid).

    Combines two layers:
      1. **Legacy structural checks** (the checks this function performed
         before Pydantic schemas landed): duplicate IDs, dangling
         references, conversation-type whitelist, etc. These remain in
         place because they produce very readable error strings the
         existing test suite asserts on.
      2. **Pydantic v2 schema validation** (``sk_agent_schemas``): runs
         after the legacy checks and contributes typed errors
         (range, pattern, type, reference-integrity) on top.

    The schema accepts legacy field names (``mcps`` -> ``tools``,
    placeholder ``api_key`` -> ``api_key_env``, etc.) via its
    ``_normalize_legacy_fields`` validator. To keep the legacy
    structural checks working on the original payload while the
    schema validates the normalised one, we run a *copy* through the
    normalisation step before handing it to Pydantic.
    """
    errors: list[str] = []

    version = raw.get("config_version", 0)
    if version < 2:
        errors.append(f"Invalid config_version: {version} (expected >= 2)")
        return errors  # Can't validate further

    if _HAS_PYDANTIC_SCHEMA:
        schema_payload = _normalise_for_schema(raw)
        _, pyd_errors = _validate_payload_via_pydantic(schema_payload)
        errors.extend(f"[schema] {msg}" for msg in pyd_errors)

    # Validate models
    model_ids = set()
    for i, m in enumerate(raw.get("models", [])):
        mid = m.get("id")
        if not mid:
            errors.append(f"models[{i}]: missing 'id'")
        elif mid in model_ids:
            errors.append(f"models[{i}]: duplicate id '{mid}'")
        else:
            model_ids.add(mid)

    # Validate MCPs / tools. Both keys map to the same registry
    # (schema name: ``tools``; legacy alias: ``mcps``). The schema
    # itself folds ``mcps`` -> ``tools`` before validation, but the
    # legacy structural checks run on the original payload, so we
    # accept either name here.
    mcp_ids: set[str] = set()
    for key in ("mcps", "tools"):
        for i, m in enumerate(raw.get(key, [])):
            mid = m.get("id") or m.get("name")
            if not mid:
                errors.append(f"{key}[{i}]: missing 'id'")
            elif mid in mcp_ids:
                errors.append(f"{key}[{i}]: duplicate id '{mid}'")
            else:
                mcp_ids.add(mid)
            # #4755 W2.1: a misspelled runtime name ("stdoi") is refused at
            # parse time (entry becomes a rejected placeholder); surface it
            # here too so the load-time log names the typo before any agent
            # is refused with the typed error.
            if m.get("runtimes") is not None:
                try:
                    _parse_runtimes(m.get("runtimes"))
                except ValueError as exc:
                    errors.append(f"{key}[{i}] '{mid}': {exc}")

    # Validate agents
    agent_ids = set()
    for i, a in enumerate(raw.get("agents", [])):
        aid = a.get("id")
        if not aid:
            errors.append(f"agents[{i}]: missing 'id'")
        elif aid in agent_ids:
            errors.append(f"agents[{i}]: duplicate id '{aid}'")
        else:
            agent_ids.add(aid)

        # Agent model must reference existing model
        amodel = a.get("model", "")
        if amodel and amodel not in model_ids:
            errors.append(f"agents[{i}] '{aid}': model '{amodel}' not found in models")

        # Agent MCPs must reference existing MCPs
        for mcp_ref in a.get("mcps", []):
            if mcp_ref not in mcp_ids:
                errors.append(f"agents[{i}] '{aid}': mcp '{mcp_ref}' not found in mcps")

        # #4755 W2.8: optional_mcps only modulates ids already declared in
        # ``mcps`` — an id outside that list is a no-op the author believes
        # is doing something. Refuse it at load instead.
        declared = set(a.get("mcps", []))
        for opt_ref in a.get("optional_mcps", []) or []:
            if opt_ref not in declared:
                errors.append(
                    f"agents[{i}] '{aid}': optional_mcps '{opt_ref}' is not "
                    "declared in mcps — remove it or add it to mcps"
                )

    # Validate default agents
    default_agent = raw.get("default_agent", "")
    if default_agent and default_agent not in agent_ids:
        errors.append(f"default_agent '{default_agent}' not found in agents")

    default_vision = raw.get("default_vision_agent", "")
    if default_vision and default_vision not in agent_ids:
        errors.append(f"default_vision_agent '{default_vision}' not found in agents")

    # Validate conversations
    for i, c in enumerate(raw.get("conversations", [])):
        cid = c.get("id")
        if not cid:
            errors.append(f"conversations[{i}]: missing 'id'")

        ctype = c.get("type", "")
        valid_types = ("sequential", "concurrent", "group_chat", "handoff", "magentic")
        if ctype and ctype not in valid_types:
            errors.append(f"conversations[{i}] '{cid}': invalid type '{ctype}'")

        # Build set of inline agent IDs for this conversation
        inline_ids = set()
        for ia in c.get("inline_agents", []):
            iaid = ia.get("id")
            if iaid:
                inline_ids.add(iaid)

        # Each agent ref must be in top-level agents OR inline agents
        for agent_ref in c.get("agents", []):
            if agent_ref not in agent_ids and agent_ref not in inline_ids:
                errors.append(
                    f"conversations[{i}] '{cid}': agent '{agent_ref}' not found "
                    "in top-level agents or inline_agents"
                )

    # Validate embeddings (if memory is used by any agent)
    any_memory = any(
        a.get("memory", {}).get("enabled", False) for a in raw.get("agents", [])
    )
    embeddings = raw.get("embeddings", {})
    if any_memory and not (embeddings.get("base_url") and embeddings.get("model_id")):
        errors.append(
            "embeddings.base_url and embeddings.model_id are required "
            "when any agent has memory enabled"
        )

    return errors


# ---------------------------------------------------------------------------
# Loading
# ---------------------------------------------------------------------------


def load_config(path: str | None = None) -> SKAgentConfig:
    """Load and parse configuration from JSON file.

    Handles:
    - Missing file (returns empty config)
    - v1 format (auto-migrates to v2)
    - v2 format (parsed directly)
    - Validation warnings (logged, not fatal)
    """
    config_path = Path(path or CONFIG_PATH)

    if not config_path.exists():
        log.warning("Config not found at %s, using defaults", config_path)
        return SKAgentConfig()

    # #5673: the keys live in the .env beside the config; variables already
    # exported keep priority, no .env means nothing changes.
    load_config_dotenv(config_path)

    with open(config_path, encoding="utf-8") as f:
        raw = json.load(f)

    # Migrate v1 -> v2 if needed
    if raw.get("config_version", 0) < 2:
        raw = migrate_config_v1_to_v2(raw)

    # Validate
    errors = validate_config(raw)
    if errors:
        for err in errors:
            log.warning("Config validation: %s", err)

    # Parse into dataclasses
    return _parse_config(raw)


def _parse_config(raw: dict) -> SKAgentConfig:
    """Parse a validated v2 config dict into SKAgentConfig.

    A malformed agent entry is isolated, not fatal (#1748 review item 2):
    ``AgentConfig.from_dict`` raises on a meaningless ``rate_limit``, and
    letting that propagate out of ``load_config`` takes down every agent on
    the seat over one typo. The rejected entry stays in the list carrying
    ``config_error`` so ``call_agent`` can name it explicitly, while the
    other agents keep working. Conversations get the same isolation
    (#5577): a rejected entry keeps its id with ``config_error`` and
    ``ConversationRunner.run`` refuses it by name.
    """
    models = []
    for model_raw in raw.get("models", []):
        raw_url = (
            model_raw.get("base_url") if isinstance(model_raw, dict) else None
        )
        if isinstance(raw_url, str):
            context = (
                f"models[{model_raw.get('id', 'unknown')}].base_url"
            )
            model_raw = {
                **model_raw,
                "base_url": expand_placeholder_string(
                    raw_url, context=context
                ),
            }
        model = ModelConfig.from_dict(model_raw)
        url_error = _unresolved_base_url_error(model.base_url, raw_url)
        if url_error is not None:
            model.base_url_error = url_error
            log.error(
                "models '%s': %s — this model is left out of the pool; "
                "the other models stay callable",
                model.id,
                url_error,
            )
        models.append(model)
    mcps = [
        _parse_mcp_at(index, entry)
        for index, entry in enumerate(raw.get("mcps", []))
    ]
    agents = [
        _parse_agent_at(index, entry)
        for index, entry in enumerate(raw.get("agents", []))
    ]
    conversations = [
        _parse_conversation_at(index, entry)
        for index, entry in enumerate(raw.get("conversations", []))
    ]

    return SKAgentConfig(
        config_version=raw.get("config_version", 2),
        max_recursion_depth=raw.get("max_recursion_depth", DEFAULT_MAX_RECURSION_DEPTH),
        default_agent=raw.get("default_agent", ""),
        default_vision_agent=raw.get("default_vision_agent", ""),
        system_prompt=raw.get("system_prompt", ""),
        models=models,
        mcps=mcps,
        agents=agents,
        conversations=conversations,
        embeddings=EmbeddingsConfig.from_dict(raw.get("embeddings")),
        qdrant=QdrantConfig.from_dict(raw.get("qdrant")),
        sampling=SamplingConfig.from_dict(raw.get("sampling")),
    )


def _parse_mcp_at(index: int, entry: Any) -> McpConfig:
    """Parse one MCP entry; a rejected entry becomes an inert placeholder.

    Same isolation as ``_parse_agent_at`` (#1748) for agents, per the #4741
    review (d): a malformed entry (e.g. ``runtimes: "stdio"``) used to raise
    out of ``_parse_config`` and take down the WHOLE seat over one typo.
    The placeholder keeps the id (when it has one) so agent references still
    resolve; ``_ensure_mcp_loaded`` refuses to spawn it, loudly — never
    silently degraded.
    """
    try:
        return McpConfig.from_dict(entry)
    except (ValueError, TypeError, AttributeError) as exc:
        mcp_id = None
        if isinstance(entry, dict):
            mcp_id = entry.get("id") or entry.get("name")
        log.error(
            "mcps[%d] '%s' rejected: %s — this plugin will refuse to spawn; "
            "the other MCPs and agents stay usable",
            index,
            mcp_id,
            exc,
        )
        return McpConfig(id=mcp_id or "", config_error=str(exc))


def _parse_agent_at(index: int, entry: Any) -> AgentConfig:
    """Parse one agent entry; a rejected entry becomes an inert placeholder.

    The placeholder keeps the id (when it has one) so resolution still finds
    it and ``call_agent`` can refuse THAT agent by name — the alternative,
    dropping it, would make the caller's explicit ``agent`` parameter fall
    through to the default agent and silently answer with a different agent.
    """
    try:
        return AgentConfig.from_dict(entry)
    except ValueError as exc:
        agent_id = entry.get("id") if isinstance(entry, dict) else None
        log.error(
            "agents[%d] '%s' rejected: %s — this agent will refuse calls; "
            "the other agents stay callable",
            index,
            agent_id,
            exc,
        )
        return AgentConfig(id=agent_id or "", config_error=str(exc))


def _parse_conversation_at(index: int, entry: Any) -> ConversationConfig:
    """Parse one conversation entry; a rejected entry becomes an inert placeholder.

    Same isolation as ``_parse_agent_at`` (#1748) for agents and
    ``_parse_mcp_at`` for MCPs: a malformed conversation (roo-extensions#5577,
    e.g. ``max_auto_invoke_attempts: 0`` or ``"deux"``) used to raise out of
    ``load_config`` and take down the whole seat. The placeholder keeps the
    id so ``ConversationRunner.run`` can refuse THAT conversation by name
    while the other conversations and every agent keep working.
    """
    try:
        return ConversationConfig.from_dict(entry)
    except (ValueError, TypeError, AttributeError) as exc:
        conv_id = entry.get("id") if isinstance(entry, dict) else None
        log.error(
            "conversations[%d] '%s' rejected: %s — this conversation will refuse "
            "to run; the other conversations stay usable",
            index,
            conv_id,
            exc,
        )
        return ConversationConfig(id=conv_id or "", config_error=str(exc))


def save_config(config: SKAgentConfig, path: str | None = None) -> None:
    """Save configuration to JSON file."""
    config_path = Path(path or CONFIG_PATH)
    with open(config_path, "w", encoding="utf-8") as f:
        json.dump(config.to_dict(), f, indent=2, ensure_ascii=False)
