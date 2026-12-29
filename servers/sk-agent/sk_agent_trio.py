"""Background trio agent core (roo-extensions#5436, first milestone).

A reusable "three independent answers -> six cross-critiques -> one bounded
synthesis" core for the sk-agent server:

1. Three independent writers: each writer call is a fresh prompt carrying only
   the task and the corpus -- never another writer's answer. The three writer
   calls are issued concurrently and share no history.
2. Cross-critiques: every writer critiques the other two answers, one call per
   ordered (critic, target) pair -> 6 calls. A critique prompt carries the
   task, the corpus and the TARGET answer only, never the third writer's.
3. Bounded synthesis: ``SynthesisBound(max_tokens, max_chars)`` is explicit.
   ``max_tokens`` travels on the synthesis call request (the adapter passes it
   to the model); the character ceiling is enforced here: a synthesis longer
   than ``max_chars`` is refused with a typed ``synthesis_over_cap`` error,
   never truncated. This module implements no vote at all, and the synthesis
   prompt forbids deciding by majority vote alone. ``panel_max_tokens``
   (optional) caps each writer and critique call through the same request
   field; unset, those calls run under the agent's own output cap.
4. Complete traces: every call record carries the FULL text (responses,
   critiques, and a synthesis that was answered -- no excerpt, no slicing),
   the sha256 of the task and of the corpus, the model asked (``model_used``),
   the model that served (``served_model`` -- only when the envelope carried
   it, never inferred), usage, timing and the remaining envelope metadata.
   A call that ends on an error envelope keeps that envelope's metadata
   as well (model asked, usage): an empty answer at the output cap is
   readable from the trace.
5. Explicit typed errors: an agent that raises, returns an error envelope, an
   empty answer or overruns the call timeout becomes a ``TrioError`` payload
   in ``errors`` and in the call's own ``error`` field. When a writer or a
   critique fails, the pipeline stops before the synthesis
   (``status: "error"``, ``synthesis: null``): never a synthesis silently
   built on an amputated panel.
6. Background: ``TrioRunner.submit(task)`` schedules the run as an asyncio
   task and returns a ``TrioJob`` immediately; ``job.wait(timeout)``,
   ``job.state`` and ``runner.status(job_id)`` observe it without blocking the
   calling session.

The module is stdlib-only and never calls a model itself: the caller injects
an adapter (``TrioAdapter``). ``make_call_agent_adapter`` is the production
seam -- it speaks the existing ``sk_agent.call_agent`` JSON envelope
(``response``, ``model_used``, ``agent_used``, ``served_model``, ``usage``,
``conversation_id``, ``error``, ``error_code``...). Because the real call goes
through ``call_agent``, the per-model capacity gate and rate limit (#4712,
#4742) keep applying unchanged; the trio does not bypass them.

Reused contracts (not duplicated): the typed-refusal shape
(``error_code`` + ``to_payload()``) of ``McpRuntimeUnavailableError`` /
``sk_agent_capacity_gate.check_model_capacity_gate``; the empty-response
guard of ``sk_agent._empty_output_error``; the "served model only when
measured" rule of ``ClaudishHeaderCapture.fold_into_envelope``; the sha256
corpus fingerprint style of ``nb_audit_driver.notebook_fingerprint``; the
call envelope of ``sk_agent.call_agent``.
"""

from __future__ import annotations

import asyncio
import hashlib
import inspect
import json
import logging
import os
import time
import uuid
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

log = logging.getLogger("sk-agent.trio")

TRIO_SCHEMA = "sk-agent.trio/v1"
TRIO_ROLES: tuple[str, str, str] = ("writer-1", "writer-2", "writer-3")
N_WRITERS = 3
N_CRITIQUES = N_WRITERS * (N_WRITERS - 1)  # 6: each writer critiques the other two

STAGE_WRITER = "writer"
STAGE_CRITIQUE = "critique"
STAGE_SYNTHESIS = "synthesis"

STATUS_COMPLETED = "completed"
STATUS_ERROR = "error"

# Closed set of typed error codes carried by TrioError.to_payload()["error_code"].
ERR_AGENT_RAISED = "agent_raised"
ERR_AGENT_ERROR = "agent_error"
ERR_EMPTY_RESPONSE = "empty_response"
ERR_TIMEOUT = "timeout"
ERR_SYNTHESIS_OVER_CAP = "synthesis_over_cap"
ERR_INVALID_CONFIG = "invalid_config"
ERR_TRACE_WRITE_FAILED = "trace_write_failed"
ERR_JOB_CANCELLED = "job_cancelled"
ERR_INTERNAL = "internal_error"
ERROR_CODES = frozenset(
    {
        ERR_AGENT_RAISED,
        ERR_AGENT_ERROR,
        ERR_EMPTY_RESPONSE,
        ERR_TIMEOUT,
        ERR_SYNTHESIS_OVER_CAP,
        ERR_INVALID_CONFIG,
        ERR_TRACE_WRITE_FAILED,
        ERR_JOB_CANCELLED,
        ERR_INTERNAL,
    }
)


# ---------------------------------------------------------------------------
# Typed errors
# ---------------------------------------------------------------------------


class TrioError(Exception):
    """One typed error of the trio core.

    Same contract as the server's typed refusals (#4741/#4712): a stable
    ``error_code`` and a ``to_payload()`` dict that rides in the output's
    ``errors`` list and in the failed call's ``error`` field.
    """

    error_code: str = ERR_INTERNAL
    stage: str = "trio"

    def __init__(
        self,
        message: str,
        *,
        error_code: str | None = None,
        stage: str | None = None,
        role: str | None = None,
        agent: str | None = None,
        target: str | None = None,
        call_id: int | None = None,
        detail: Any = None,
    ) -> None:
        super().__init__(message)
        self.message = str(message)
        if error_code is not None:
            self.error_code = error_code
        if stage is not None:
            self.stage = stage
        self.role = role
        self.agent = agent
        self.target = target
        self.call_id = call_id
        self.detail = detail

    def to_payload(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "error_code": self.error_code,
            "error": self.message,
            "stage": self.stage,
        }
        if self.role is not None:
            payload["role"] = self.role
        if self.agent is not None:
            payload["agent"] = self.agent
        if self.target is not None:
            payload["target"] = self.target
        if self.call_id is not None:
            payload["call_id"] = self.call_id
        if self.detail is not None:
            payload["detail"] = self.detail
        return payload


class TrioConfigError(TrioError):
    """The trio configuration or the task itself is invalid (no call is made)."""

    error_code = ERR_INVALID_CONFIG
    stage = "config"


class TrioAgentError(TrioError):
    """One agent call failed (raised, error envelope, empty answer, timeout)."""

    def __init__(
        self, message: str, *, error_code: str = ERR_AGENT_ERROR, **kwargs: Any
    ) -> None:
        super().__init__(message, error_code=error_code, **kwargs)
        # The error envelope the agent returned, minus its answer field;
        # empty when the failure carried no envelope.
        self.envelope: dict[str, Any] = {}


class TrioSynthesisOverCapError(TrioError):
    """The synthesis exceeded the explicit char ceiling; it is refused, not cut."""

    error_code = ERR_SYNTHESIS_OVER_CAP
    stage = STAGE_SYNTHESIS


class TrioTraceWriteError(TrioError):
    """The complete trace could not be persisted to the requested path."""

    error_code = ERR_TRACE_WRITE_FAILED
    stage = "trace"


class TrioJobCancelledError(TrioError):
    """Waiting on a trio job that was cancelled."""

    error_code = ERR_JOB_CANCELLED
    stage = "job"


# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class TrioWriter:
    """One writer of the panel: a role label and the sk-agent agent id serving it."""

    role: str
    agent_id: str


@dataclass(frozen=True)
class SynthesisBound:
    """Explicit ceiling of the synthesis: both limits are positive integers."""

    max_tokens: int
    max_chars: int


@dataclass(frozen=True)
class TrioConfig:
    """Everything the trio needs to run: 3 writers, 1 synthesizer, 1 bound, corpus."""

    writers: tuple[TrioWriter, ...]
    synthesizer: str
    bound: SynthesisBound
    corpus: str = ""
    call_timeout_s: float | None = None
    # Output cap of each writer and critique call; None = the agent's own.
    panel_max_tokens: int | None = None

    @classmethod
    def from_agents(
        cls,
        writers: Sequence[str],
        synthesizer: str,
        *,
        max_tokens: int,
        max_chars: int,
        corpus: str = "",
        call_timeout_s: float | None = None,
        panel_max_tokens: int | None = None,
    ) -> "TrioConfig":
        """Build a config from three writer agent ids (default roles TRIO_ROLES)."""
        if isinstance(writers, (str, bytes)) or not isinstance(writers, Sequence):
            raise TrioConfigError(
                "writers must be a sequence of three agent ids, "
                f"got {type(writers).__name__}"
            )
        if len(writers) != N_WRITERS:
            raise TrioConfigError(
                f"a trio needs exactly {N_WRITERS} writer agent ids, got {len(writers)}"
            )
        config = cls(
            writers=tuple(
                TrioWriter(TRIO_ROLES[index], agent_id)
                for index, agent_id in enumerate(writers)
            ),
            synthesizer=synthesizer,
            bound=SynthesisBound(max_tokens=max_tokens, max_chars=max_chars),
            corpus=corpus,
            call_timeout_s=call_timeout_s,
            panel_max_tokens=panel_max_tokens,
        )
        validate_trio_config(config)
        return config


def validate_trio_config(config: TrioConfig) -> None:
    """Refuse an invalid config with TrioConfigError before any model call."""
    if not isinstance(config, TrioConfig):
        raise TrioConfigError(
            f"config must be a TrioConfig, got {type(config).__name__}"
        )
    writers = config.writers
    if (
        isinstance(writers, (str, bytes))
        or not isinstance(writers, (tuple, list))
        or len(writers) != N_WRITERS
    ):
        count = len(writers) if isinstance(writers, (tuple, list)) else writers
        raise TrioConfigError(
            f"a trio needs exactly {N_WRITERS} writers, got {count!r}"
        )
    roles: list[str] = []
    for index, writer in enumerate(writers):
        if not isinstance(writer, TrioWriter):
            raise TrioConfigError(
                f"writers[{index}] must be a TrioWriter, got {type(writer).__name__}"
            )
        if not isinstance(writer.role, str) or not writer.role.strip():
            raise TrioConfigError(
                f"writers[{index}].role must be a non-empty string, got {writer.role!r}"
            )
        if not isinstance(writer.agent_id, str) or not writer.agent_id.strip():
            raise TrioConfigError(
                f"writers[{index}].agent_id must be a non-empty string, "
                f"got {writer.agent_id!r}"
            )
        roles.append(writer.role)
    if len(set(roles)) != len(roles):
        raise TrioConfigError(f"writer roles must be distinct, got {roles}")
    if not isinstance(config.synthesizer, str) or not config.synthesizer.strip():
        raise TrioConfigError(
            f"synthesizer must be a non-empty agent id, got {config.synthesizer!r}"
        )
    bound = config.bound
    if not isinstance(bound, SynthesisBound):
        raise TrioConfigError(
            f"bound must be a SynthesisBound(max_tokens, max_chars), "
            f"got {type(bound).__name__}"
        )
    for name in ("max_tokens", "max_chars"):
        value = getattr(bound, name)
        if isinstance(value, bool) or not isinstance(value, int) or value < 1:
            raise TrioConfigError(
                f"bound.{name} must be an integer >= 1, got {value!r}"
            )
    if not isinstance(config.corpus, str):
        raise TrioConfigError(
            f"corpus must be a string, got {type(config.corpus).__name__}"
        )
    timeout = config.call_timeout_s
    if timeout is not None and (
        isinstance(timeout, bool)
        or not isinstance(timeout, (int, float))
        or not timeout > 0
    ):
        raise TrioConfigError(
            f"call_timeout_s must be a positive number or None, got {timeout!r}"
        )
    panel_cap = config.panel_max_tokens
    if panel_cap is not None and (
        isinstance(panel_cap, bool) or not isinstance(panel_cap, int) or panel_cap < 1
    ):
        raise TrioConfigError(
            f"panel_max_tokens must be an integer >= 1 or None, got {panel_cap!r}"
        )


def _validate_task(task: Any) -> None:
    if not isinstance(task, str) or not task.strip():
        raise TrioConfigError(
            f"task must be a non-empty string, got {type(task).__name__}"
        )


# ---------------------------------------------------------------------------
# Call request / reply — the adapter seam
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class TrioCallRequest:
    """One agent invocation the trio asks its adapter to perform."""

    stage: str  # STAGE_WRITER | STAGE_CRITIQUE | STAGE_SYNTHESIS
    role: str  # writer role (critic role for a critique; "synthesizer" for synthesis)
    agent_id: str  # sk-agent agent id
    prompt: str  # full prompt, instructions included
    target: str | None = None  # critique: role of the writer being critiqued
    max_tokens: int | None = None  # synthesis bound, or the panel cap when set


@dataclass
class TrioCallReply:
    """What an adapter returns for one call: the verbatim text + call metadata."""

    text: str
    metadata: dict[str, Any] = field(default_factory=dict)


# An adapter is an async callable. It may return a TrioCallReply, a plain
# string, or a dict -- the dict shape is the ``call_agent`` envelope
# ({"response": ..., "model_used": ..., "served_model": ..., "usage": ...})
# or an error envelope ({"error": ...}). Anything else is a typed agent error.
TrioAdapter = Callable[[TrioCallRequest], Awaitable[TrioCallReply | dict[str, Any] | str]]


def _normalise_reply(raw: Any) -> tuple[str, dict[str, Any]]:
    """Turn an adapter return value into (text, metadata); raise TrioAgentError."""
    if isinstance(raw, TrioCallReply):
        if not isinstance(raw.text, str):
            raise TrioAgentError(
                f"adapter reply text must be a string, got {type(raw.text).__name__}"
            )
        metadata = raw.metadata if isinstance(raw.metadata, dict) else {}
        return raw.text, dict(metadata)
    if isinstance(raw, str):
        return raw, {}
    if isinstance(raw, dict):
        error = raw.get("error")
        if error:
            detail = {
                key: raw.get(key)
                for key in ("error_type", "error_code", "detail")
                if raw.get(key) is not None
            }
            failure = TrioAgentError(
                str(error),
                error_code=ERR_AGENT_ERROR,
                detail=detail or None,
            )
            failure.envelope = {
                key: value for key, value in raw.items() if key != "response"
            }
            raise failure
        response = raw.get("response")
        text = response if isinstance(response, str) else (
            "" if response is None else str(response)
        )
        metadata = {key: value for key, value in raw.items() if key != "response"}
        return text, metadata
    raise TrioAgentError(
        f"unsupported reply type from adapter: {type(raw).__name__} "
        "(expected TrioCallReply, dict envelope or str)"
    )


def make_call_agent_adapter(
    call_agent_fn: Callable[..., Awaitable[Any]],
    *,
    timeout_s: int = 600,
    include_steps: bool = False,
) -> TrioAdapter:
    """Adapter over the existing ``sk_agent.call_agent`` tool function.

    ``call_agent_fn`` is injected (typically ``sk_agent.call_agent``) and never
    imported here, so this module stays stdlib-only and its tests stay offline.
    The envelope parsed is the one ``call_agent`` already returns; the
    synthesis ``max_tokens`` bound travels through the existing
    ``agent_spec.sampling.max_tokens`` surface (#3407), as nb_audit does.
    ``include_steps`` stays False by default: the trace keeps the call
    metadata, not tool traces.
    """
    if not callable(call_agent_fn):
        raise TrioConfigError("call_agent_fn must be callable")

    async def adapter(request: TrioCallRequest) -> dict[str, Any]:
        kwargs: dict[str, Any] = {
            "prompt": request.prompt,
            "agent": request.agent_id,
            "timeout": timeout_s,
            "include_steps": include_steps,
        }
        if request.max_tokens is not None:
            kwargs["agent_spec"] = json.dumps(
                {
                    "extends": request.agent_id,
                    "sampling": {"max_tokens": request.max_tokens},
                },
                ensure_ascii=False,
            )
        raw = await call_agent_fn(**kwargs)
        if isinstance(raw, str):
            try:
                parsed = json.loads(raw)
            except json.JSONDecodeError as exc:
                raise TrioAgentError(
                    f"call_agent returned a non-JSON envelope ({exc})",
                    error_code=ERR_AGENT_ERROR,
                ) from None
        elif isinstance(raw, dict):
            parsed = raw
        else:
            raise TrioAgentError(
                f"call_agent returned {type(raw).__name__}, expected a JSON string or dict",
                error_code=ERR_AGENT_ERROR,
            )
        if not isinstance(parsed, dict):
            raise TrioAgentError(
                f"call_agent returned a {type(parsed).__name__} envelope, "
                "expected a JSON object",
                error_code=ERR_AGENT_ERROR,
            )
        return parsed

    return adapter


# ---------------------------------------------------------------------------
# Prompt builders (pure functions — the independence and bound live here)
# ---------------------------------------------------------------------------


def sha256_hex(text: str) -> str:
    """sha256 of a UTF-8 text (corpus / task / prompt / answer fingerprints)."""
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _corpus_block(corpus: str) -> str:
    if not corpus:
        return ""
    return (
        f"\n\n## Corpus (verbatim, sha256={sha256_hex(corpus)})\n"
        f"<corpus>\n{corpus}\n</corpus>"
    )


def build_writer_prompt(role: str, task: str, corpus: str = "") -> str:
    """Prompt of one writer: the task and the corpus, nothing from the others."""
    return (
        f"You are {role}, one of three independent writers answering the same task.\n"
        "Answer independently: you do not see, and must not guess, the other "
        "writers' answers.\n"
        "Give your own complete answer to the task; state any assumption you had "
        "to make.\n"
        f"\n## Task\n{task}"
        f"{_corpus_block(corpus)}"
        f"\n\n## Your answer ({role})"
    )


def build_critique_prompt(
    critic: str,
    target: str,
    task: str,
    target_text: str,
    corpus: str = "",
) -> str:
    """Prompt of one critique: the task, the corpus and the TARGET answer only."""
    return (
        f"You are {critic}. Critique the answer written by {target} for the task below.\n"
        "Be specific and fair: name factual errors, unsupported claims, gaps and "
        "contradictions, and what the answer got right. Judge the answer; do not "
        "rewrite it.\n"
        f"\n## Task\n{task}"
        f"{_corpus_block(corpus)}"
        f'\n\n## Answer by {target} (verbatim)\n<answer writer="{target}">\n'
        f"{target_text}\n</answer>"
        f"\n\n## Critique by {critic} of {target}"
    )


def build_synthesis_prompt(
    task: str,
    responses: Sequence[tuple[str, str]],
    critiques: Sequence[tuple[str, str, str]],
    bound: SynthesisBound,
    corpus: str = "",
) -> str:
    """Prompt of the synthesizer: 3 answers + 6 critiques, explicit bound, no vote."""
    answers = "\n\n".join(
        f'### {role} — answer (verbatim)\n<answer writer="{role}">\n{text}\n</answer>'
        for role, text in responses
    )
    reviews = "\n\n".join(
        f"### {critic} on {target} (verbatim)\n"
        f'<critique critic="{critic}" target="{target}">\n{text}\n</critique>'
        for critic, target, text in critiques
    )
    return (
        "You are the synthesizer of a three-writer panel. Three writers answered the "
        "same task independently, then each critiqued the other two answers. Write "
        "the final synthesis.\n"
        "\n## Hard bound (enforced)\n"
        f"- output tokens: at most {bound.max_tokens}\n"
        f"- length: at most {bound.max_chars} characters — a synthesis longer than "
        "this is refused, not truncated\n"
        "- never decide by majority vote alone: where the writers disagree, say "
        "which position the evidence supports and why, or say the disagreement is "
        "unresolved\n"
        f"\n## Task\n{task}"
        f"{_corpus_block(corpus)}"
        f"\n\n## Independent answers\n{answers}"
        f"\n\n## Cross-critiques\n{reviews}"
        f"\n\n## Final synthesis (at most {bound.max_chars} characters)"
    )


# ---------------------------------------------------------------------------
# Call outcomes and records
# ---------------------------------------------------------------------------


@dataclass
class _CallOutcome:
    call_id: int
    request: TrioCallRequest
    text: str | None
    metadata: dict[str, Any]
    error: TrioError | None
    started_at: str
    elapsed_ms: int


def _contextualise(
    error: TrioError, request: TrioCallRequest, call_id: int
) -> TrioError:
    """Attach the call's stage/role/agent/target/call_id to a typed error."""
    if error.stage == "trio":
        error.stage = request.stage
    if error.role is None:
        error.role = request.role
    if error.agent is None:
        error.agent = request.agent_id
    if error.target is None:
        error.target = request.target
    if error.call_id is None:
        error.call_id = call_id
    return error


def _call_record(outcome: _CallOutcome) -> dict[str, Any]:
    """One call record: full text, full metadata, prompt and answer hashes."""
    request = outcome.request
    metadata = dict(outcome.metadata)
    text = outcome.text
    return {
        "call_id": outcome.call_id,
        "stage": request.stage,
        "role": request.role,
        "target": request.target,
        "agent_id": request.agent_id,
        "text": text,
        "text_chars": len(text) if text is not None else 0,
        "text_sha256": sha256_hex(text) if text is not None else None,
        "prompt_sha256": sha256_hex(request.prompt),
        "prompt_chars": len(request.prompt),
        "max_tokens": request.max_tokens,
        # Convenience views of the envelope metadata; served_model is null when
        # the envelope carried none -- never inferred from model_used.
        "model_used": metadata.get("model_used"),
        "served_model": metadata.get("served_model"),
        "usage": metadata.get("usage"),
        "conversation_id": metadata.get("conversation_id"),
        "metadata": metadata,
        "started_at": outcome.started_at,
        "elapsed_ms": outcome.elapsed_ms,
        "outcome": "error" if outcome.error is not None else "ok",
        "error": outcome.error.to_payload() if outcome.error is not None else None,
    }


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def _corpus_record(corpus: str) -> dict[str, Any]:
    return {
        "sha256": sha256_hex(corpus),
        "chars": len(corpus),
        "bytes": len(corpus.encode("utf-8")),
        "present": bool(corpus),
    }


def _config_record(config: TrioConfig) -> dict[str, Any]:
    return {
        "writers": [
            {"role": writer.role, "agent_id": writer.agent_id}
            for writer in config.writers
        ],
        "synthesizer": config.synthesizer,
        "bound": {
            "max_tokens": config.bound.max_tokens,
            "max_chars": config.bound.max_chars,
        },
        "call_timeout_s": config.call_timeout_s,
        "panel_max_tokens": config.panel_max_tokens,
    }


# ---------------------------------------------------------------------------
# Background job handle
# ---------------------------------------------------------------------------


class TrioJob:
    """Handle of one background trio run (``TrioRunner.submit``).

    ``state``: ``pending`` -> ``running`` -> ``completed`` | ``error`` | ``cancelled``.
    ``completed`` / ``error`` mirror the trio result's own ``status``; the full
    trace is in ``result``. The job never needs to be awaited to make progress.
    """

    def __init__(self, task: str, job_id: str | None = None) -> None:
        self.job_id = job_id or f"trio-{uuid.uuid4().hex[:12]}"
        self.task = task
        self.state = "pending"
        self.started_at: str | None = None
        self.finished_at: str | None = None
        self.result: dict[str, Any] | None = None
        self.error: dict[str, Any] | None = None
        self._task: asyncio.Task[Any] | None = None
        self._done = asyncio.Event()

    def done(self) -> bool:
        return self.state in (STATUS_COMPLETED, STATUS_ERROR, "cancelled")

    def status(self) -> dict[str, Any]:
        """Small JSON-able view — safe to return from a status tool untouched."""
        return {
            "job_id": self.job_id,
            "state": self.state,
            "done": self.done(),
            "trio_status": (
                self.result.get("status") if isinstance(self.result, dict) else None
            ),
            "started_at": self.started_at,
            "finished_at": self.finished_at,
        }

    def cancel(self) -> bool:
        """Request cancellation; False when the job already finished."""
        if self.done():
            return False
        self.state = "cancelled"
        self.finished_at = _utc_now()
        if self._task is not None:
            self._task.cancel()
        self._done.set()
        return True

    async def wait(self, timeout: float | None = None) -> dict[str, Any]:
        """Await completion and return the result; raise on timeout/cancellation."""
        try:
            await asyncio.wait_for(self._done.wait(), timeout)
        except TimeoutError:
            raise TimeoutError(
                f"trio job {self.job_id} still {self.state} after {timeout}s"
            ) from None
        if self.state == "cancelled":
            raise TrioJobCancelledError(f"trio job {self.job_id} was cancelled")
        if self.result is None:
            raise TrioError(
                f"trio job {self.job_id} finished without a result",
                error_code=ERR_INTERNAL,
                stage="job",
            )
        return self.result

    def _finish(self, result: dict[str, Any]) -> None:
        if self.state == "cancelled":
            return
        self.result = result
        self.state = STATUS_COMPLETED if result.get("status") == STATUS_COMPLETED else STATUS_ERROR
        self.error = (result.get("errors") or [None])[0] if self.state == STATUS_ERROR else None
        self.finished_at = result.get("finished_at") or _utc_now()
        self._done.set()


# ---------------------------------------------------------------------------
# Runner
# ---------------------------------------------------------------------------


class TrioRunner:
    """Runs the trio — 3 writers, 6 critiques, 1 bounded synthesis — as a trace or a job."""

    def __init__(
        self,
        adapter: TrioAdapter,
        config: TrioConfig,
        *,
        trace_path: str | os.PathLike[str] | None = None,
    ) -> None:
        validate_trio_config(config)
        if not callable(adapter):
            raise TrioConfigError(
                f"adapter must be callable, got {type(adapter).__name__}"
            )
        self.adapter = adapter
        self.config = config
        self.trace_path = Path(trace_path) if trace_path is not None else None
        self._jobs: dict[str, TrioJob] = {}

    # -- synchronous (non-blocking) invocation -----------------------------

    async def run(self, task: str) -> dict[str, Any]:
        """Run the whole trio and return the complete trace (awaited)."""
        _validate_task(task)
        trio_id = f"trio-{uuid.uuid4().hex[:12]}"
        return await self._execute(task, trio_id)

    def submit(self, task: str) -> TrioJob:
        """Schedule the trio as an asyncio task and return its handle at once."""
        _validate_task(task)
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            raise TrioConfigError(
                "submit() requires a running asyncio loop (it schedules a background task)"
            ) from None
        job = TrioJob(task=task)
        self._jobs[job.job_id] = job
        job._task = loop.create_task(self._run_job(job))
        return job

    def job(self, job_id: str) -> TrioJob | None:
        return self._jobs.get(job_id)

    def status(self, job_id: str) -> dict[str, Any] | None:
        job = self._jobs.get(job_id)
        return job.status() if job is not None else None

    def jobs(self) -> list[dict[str, Any]]:
        return [job.status() for job in self._jobs.values()]

    async def wait(self, job_id: str, timeout: float | None = None) -> dict[str, Any]:
        job = self._jobs.get(job_id)
        if job is None:
            raise TrioConfigError(f"unknown trio job id: {job_id!r}")
        return await job.wait(timeout=timeout)

    # -- background task body ----------------------------------------------

    async def _run_job(self, job: TrioJob) -> None:
        job.started_at = _utc_now()
        if job.state != "cancelled":
            job.state = "running"
        try:
            result = await self._execute(job.task, job.job_id)
        except asyncio.CancelledError:
            if job.state != "cancelled":
                job.state = "cancelled"
                job.finished_at = _utc_now()
                job._done.set()
            raise
        except Exception as exc:  # a crash is still an explicit typed result
            log.exception("trio job %s crashed", job.job_id)
            result = self._crash_result(job.task, job.job_id, job.started_at, exc)
        job._finish(result)

    def _crash_result(
        self,
        task: str,
        trio_id: str,
        started_at: str | None,
        exc: BaseException,
    ) -> dict[str, Any]:
        if isinstance(exc, TrioError):
            payload = exc.to_payload()
        else:
            payload = TrioError(
                f"{type(exc).__name__}: {exc}",
                error_code=ERR_INTERNAL,
                stage="runner",
            ).to_payload()
        now = _utc_now()
        return {
            "schema": TRIO_SCHEMA,
            "trio_id": trio_id,
            "status": STATUS_ERROR,
            "task": {"prompt": task, "sha256": sha256_hex(task), "chars": len(task)},
            "corpus": _corpus_record(self.config.corpus),
            "config": _config_record(self.config),
            "started_at": started_at or now,
            "finished_at": now,
            "elapsed_ms": 0,
            "responses": [],
            "critiques": [],
            "synthesis": None,
            "errors": [payload],
            "calls": [],
        }

    # -- one agent call -----------------------------------------------------

    async def _call(self, call_id: int, request: TrioCallRequest) -> _CallOutcome:
        started_at = _utc_now()
        started = time.monotonic()
        text: str | None = None
        metadata: dict[str, Any] = {}
        error: TrioError | None = None
        try:
            raw = self.adapter(request)
            if inspect.isawaitable(raw):
                timeout = self.config.call_timeout_s
                if timeout is not None:
                    raw = await asyncio.wait_for(raw, timeout)
                else:
                    raw = await raw
            text, metadata = _normalise_reply(raw)
            if not text.strip():
                raise TrioAgentError(
                    f"empty model response — {request.stage} call produced no output",
                    error_code=ERR_EMPTY_RESPONSE,
                )
        except asyncio.CancelledError:
            raise
        except TrioError as exc:
            error = _contextualise(exc, request, call_id)
            text = None
            if not metadata:
                metadata = dict(getattr(exc, "envelope", None) or {})
        except TimeoutError:
            error = _contextualise(
                TrioAgentError(
                    f"{request.stage} call exceeded call_timeout_s="
                    f"{self.config.call_timeout_s}",
                    error_code=ERR_TIMEOUT,
                ),
                request,
                call_id,
            )
            text = None
        except Exception as exc:
            log.warning(
                "trio %s call #%d (%s %s) raised: %s: %s",
                request.stage,
                call_id,
                request.role,
                request.agent_id,
                type(exc).__name__,
                exc,
            )
            error = _contextualise(
                TrioAgentError(
                    f"{type(exc).__name__}: {exc}",
                    error_code=ERR_AGENT_RAISED,
                    detail={"exception": type(exc).__name__},
                ),
                request,
                call_id,
            )
            text = None
        elapsed_ms = int(round((time.monotonic() - started) * 1000))
        return _CallOutcome(
            call_id=call_id,
            request=request,
            text=text if error is None else None,
            metadata=metadata,
            error=error,
            started_at=started_at,
            elapsed_ms=elapsed_ms,
        )

    # -- the pipeline -------------------------------------------------------

    async def _execute(self, task: str, trio_id: str) -> dict[str, Any]:
        result = await self._pipeline(task, trio_id)
        self._write_trace(result)
        return result

    def _finish(
        self,
        *,
        trio_id: str,
        task: str,
        started_at: str,
        started: float,
        status: str,
        responses: list[dict[str, Any]],
        critiques: list[dict[str, Any]],
        synthesis: dict[str, Any] | None,
        errors: list[dict[str, Any]],
        calls: list[dict[str, Any]],
    ) -> dict[str, Any]:
        return {
            "schema": TRIO_SCHEMA,
            "trio_id": trio_id,
            "status": status,
            "task": {"prompt": task, "sha256": sha256_hex(task), "chars": len(task)},
            "corpus": _corpus_record(self.config.corpus),
            "config": _config_record(self.config),
            "started_at": started_at,
            "finished_at": _utc_now(),
            "elapsed_ms": int(round((time.monotonic() - started) * 1000)),
            "responses": responses,
            "critiques": critiques,
            "synthesis": synthesis,
            "errors": errors,
            "calls": calls,
        }

    async def _pipeline(self, task: str, trio_id: str) -> dict[str, Any]:
        config = self.config
        started_at = _utc_now()
        started = time.monotonic()
        responses: list[dict[str, Any]] = []
        critiques: list[dict[str, Any]] = []
        synthesis: dict[str, Any] | None = None
        errors: list[dict[str, Any]] = []
        calls: list[dict[str, Any]] = []

        def finish(status: str) -> dict[str, Any]:
            return self._finish(
                trio_id=trio_id,
                task=task,
                started_at=started_at,
                started=started,
                status=status,
                responses=responses,
                critiques=critiques,
                synthesis=synthesis,
                errors=errors,
                calls=calls,
            )

        # Stage 1 — the three writers, concurrently; each prompt carries the
        # task and the corpus only (no history, no peer answer).
        writer_requests = [
            TrioCallRequest(
                stage=STAGE_WRITER,
                role=writer.role,
                agent_id=writer.agent_id,
                prompt=build_writer_prompt(writer.role, task, config.corpus),
                max_tokens=config.panel_max_tokens,
            )
            for writer in config.writers
        ]
        writer_outcomes = await asyncio.gather(
            *(self._call(index, request) for index, request in enumerate(writer_requests))
        )
        for outcome in writer_outcomes:
            record = _call_record(outcome)
            responses.append(record)
            calls.append(record)
            if outcome.error is not None:
                errors.append(outcome.error.to_payload())
        if errors:
            # A failed writer amputates the panel: no critique, no synthesis.
            return finish(STATUS_ERROR)

        # Stage 2 — cross-critiques: 6 ordered (critic, target) pairs; each
        # prompt carries the target answer only.
        answers = {record["role"]: record["text"] for record in responses}
        critique_requests: list[TrioCallRequest] = []
        for critic in config.writers:
            for target in config.writers:
                if target.role == critic.role:
                    continue
                critique_requests.append(
                    TrioCallRequest(
                        stage=STAGE_CRITIQUE,
                        role=critic.role,
                        agent_id=critic.agent_id,
                        target=target.role,
                        prompt=build_critique_prompt(
                            critic.role,
                            target.role,
                            task,
                            answers[target.role],
                            config.corpus,
                        ),
                        max_tokens=config.panel_max_tokens,
                    )
                )
        critique_outcomes = await asyncio.gather(
            *(
                self._call(N_WRITERS + index, request)
                for index, request in enumerate(critique_requests)
            )
        )
        for outcome in critique_outcomes:
            record = _call_record(outcome)
            critiques.append(record)
            calls.append(record)
            if outcome.error is not None:
                errors.append(outcome.error.to_payload())
        if errors:
            # A failed critique amputates the review: no synthesis.
            return finish(STATUS_ERROR)

        # Stage 3 — one bounded synthesis over the 3 answers and 6 critiques.
        synthesis_call_id = N_WRITERS + N_CRITIQUES
        synthesis_request = TrioCallRequest(
            stage=STAGE_SYNTHESIS,
            role="synthesizer",
            agent_id=config.synthesizer,
            prompt=build_synthesis_prompt(
                task,
                [(record["role"], record["text"]) for record in responses],
                [
                    (record["role"], record["target"], record["text"])
                    for record in critiques
                ],
                config.bound,
                config.corpus,
            ),
            max_tokens=config.bound.max_tokens,
        )
        synthesis_outcome = await self._call(synthesis_call_id, synthesis_request)
        if (
            synthesis_outcome.error is None
            and synthesis_outcome.text is not None
            and len(synthesis_outcome.text) > config.bound.max_chars
        ):
            synthesis_outcome.error = TrioSynthesisOverCapError(
                f"synthesis is {len(synthesis_outcome.text)} characters, over the "
                f"explicit ceiling of {config.bound.max_chars}; refused, not truncated",
                role="synthesizer",
                agent=config.synthesizer,
                call_id=synthesis_call_id,
                detail={
                    "chars": len(synthesis_outcome.text),
                    "max_chars": config.bound.max_chars,
                },
            )
        synthesis_record = _call_record(synthesis_outcome)
        calls.append(synthesis_record)
        if synthesis_outcome.error is not None:
            errors.append(synthesis_outcome.error.to_payload())
            return finish(STATUS_ERROR)
        synthesis = synthesis_record
        return finish(STATUS_COMPLETED)

    # -- trace persistence --------------------------------------------------

    def _write_trace(self, result: dict[str, Any]) -> None:
        if self.trace_path is None:
            return
        path = self.trace_path
        tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex[:8]}.tmp")
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp.write_text(
                json.dumps(result, ensure_ascii=False, indent=1),
                encoding="utf-8",
                newline="\n",
            )
            os.replace(tmp, path)
        except OSError as exc:
            try:
                tmp.unlink()
            except OSError:
                pass
            raise TrioTraceWriteError(
                f"cannot write trio trace to {path}: {exc}",
                detail={"path": str(path)},
            ) from None


async def run_trio(
    adapter: TrioAdapter,
    config: TrioConfig,
    task: str,
    *,
    trace_path: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    """One-shot convenience: run the trio awaited and return the trace."""
    return await TrioRunner(adapter, config, trace_path=trace_path).run(task)
