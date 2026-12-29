"""Offline unit tests for the background trio core (roo-extensions#5436, milestone 1).

No network, no real model, no GPU: every agent is a deterministic fake adapter
injected in-process. The test checks the issue's contract:

1. independence — no writer prompt contains another writer's answer (nor any
   answer at all: the writers run before any exists);
2. six cross-critiques — one call per ordered (critic, target) pair, each
   carrying the target answer only;
3. bounded synthesis — explicit token and character caps, obeyed by the call
   request and the prompt; an over-cap synthesis is refused typed, never cut;
4. complete traces — responses and critiques kept in full (far beyond the 400
   characters the vllm bench excerpt keeps), corpus hash, model asked, served
   model, and metadata of every call;
5. explicit typed errors — a writer or critique that raises, errors, answers
   blank or times out gives a typed error and no synthesis;
6. background — ``submit()`` returns at once, the job runs as a task and
   ``wait()`` collects the complete trace.
"""

import ast
import asyncio
import hashlib
import inspect
import json
import sys
from pathlib import Path
from typing import Any

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from sk_agent_trio import (  # noqa: E402
    ERR_AGENT_ERROR,
    ERR_AGENT_RAISED,
    ERR_EMPTY_RESPONSE,
    ERR_INVALID_CONFIG,
    ERR_JOB_CANCELLED,
    ERR_SYNTHESIS_OVER_CAP,
    ERR_TIMEOUT,
    ERR_TRACE_WRITE_FAILED,
    N_CRITIQUES,
    N_WRITERS,
    STAGE_CRITIQUE,
    STAGE_SYNTHESIS,
    STAGE_WRITER,
    TRIO_ROLES,
    TRIO_SCHEMA,
    SynthesisBound,
    TrioCallReply,
    TrioCallRequest,
    TrioConfig,
    TrioConfigError,
    TrioJob,
    TrioJobCancelledError,
    TrioRunner,
    TrioSynthesisOverCapError,
    TrioTraceWriteError,
    TrioWriter,
    make_call_agent_adapter,
    run_trio,
    validate_trio_config,
)

# ---------------------------------------------------------------------------
# Deterministic fake panel — no network, no real model
# ---------------------------------------------------------------------------

TASK = "Explain why the sky is blue, in three sentences, with the physical mechanism."
CORPUS = (
    "Rayleigh scattering: atmospheric molecules scatter light whose wavelength is "
    "smaller far more strongly (intensity ~ 1/lambda^4). At sunset the path is longer, "
    "so blue is scattered out of the direct beam and red/orange reaches the eye."
)

WRITER_AGENTS = {
    "writer-1": "agent-a",
    "writer-2": "agent-b",
    "writer-3": "agent-c",
}
SYNTH_AGENT = "agent-synth"

# Well over the 400-character excerpt real_task_bench.py:513-516 (vllm) keeps.
WRITER_RESPONSES = {
    "writer-1": "WRITER-1-ANSWER-MARKER " + ("alpha " * 900) + "END-OF-WRITER-1",
    "writer-2": "WRITER-2-ANSWER-MARKER " + ("bravo " * 300) + "END-OF-WRITER-2",
    "writer-3": "WRITER-3-ANSWER-MARKER " + ("charlie " * 60) + "END-OF-WRITER-3",
}
CRITIQUE_RESPONSES = {
    (critic, target): (
        f"CRITIQUE-BY-{critic.upper()}-ON-{target.upper()}-MARKER "
        + ("delta " * 150)
        + f"END-{critic}-{target}"
    )
    for critic in TRIO_ROLES
    for target in TRIO_ROLES
    if critic != target
}
SYNTH_RESPONSE = "SYNTHESIS-MARKER: Rayleigh scattering explains the blue sky (bounded synthesis)."


def _metadata(role: str) -> dict[str, Any]:
    return {
        "model_used": f"model-{role}",
        "served_model": f"served-{role}",
        "agent_used": WRITER_AGENTS.get(role, SYNTH_AGENT),
        "usage": {"prompt_tokens": 120, "completion_tokens": 40, "total_tokens": 160},
        "conversation_id": f"conv-{role}",
        "turn_index": 1,
    }


class FakePanel:
    """Deterministic in-process trio: records every request, returns fixed replies."""

    def __init__(
        self,
        *,
        writer_texts: dict[str, str] | None = None,
        critique_texts: dict[tuple[str, str], str] | None = None,
        synth_text: str = SYNTH_RESPONSE,
        on_call=None,
    ):
        self.writer_texts = dict(
            WRITER_RESPONSES if writer_texts is None else writer_texts
        )
        self.critique_texts = dict(
            CRITIQUE_RESPONSES if critique_texts is None else critique_texts
        )
        self.synth_text = synth_text
        self.on_call = on_call
        self.requests: list[TrioCallRequest] = []

    async def __call__(self, request: TrioCallRequest):
        self.requests.append(request)
        if self.on_call is not None:
            override = self.on_call(request)
            if inspect.isawaitable(override):
                override = await override
            if override is not None:
                return override
        if request.stage == STAGE_WRITER:
            return TrioCallReply(
                text=self.writer_texts[request.role], metadata=_metadata(request.role)
            )
        if request.stage == STAGE_CRITIQUE:
            return TrioCallReply(
                text=self.critique_texts[(request.role, request.target)],
                metadata=_metadata(request.role),
            )
        return TrioCallReply(
            text=self.synth_text, metadata=_metadata("synthesizer")
        )


def _config(
    *,
    max_tokens: int = 256,
    max_chars: int = 200,
    corpus: str = CORPUS,
    call_timeout_s: float | None = None,
    panel_max_tokens: int | None = None,
) -> TrioConfig:
    return TrioConfig.from_agents(
        [WRITER_AGENTS[role] for role in TRIO_ROLES],
        SYNTH_AGENT,
        max_tokens=max_tokens,
        max_chars=max_chars,
        corpus=corpus,
        call_timeout_s=call_timeout_s,
        panel_max_tokens=panel_max_tokens,
    )


def _run(panel, config: TrioConfig | None = None) -> dict[str, Any]:
    return asyncio.run(TrioRunner(panel, config or _config()).run(TASK))


def _request(panel: FakePanel, stage: str, role: str, target: str | None = None):
    matches = [
        r
        for r in panel.requests
        if r.stage == stage and r.role == role and r.target == target
    ]
    assert len(matches) == 1, f"{stage}/{role}/{target}: {len(matches)} requests"
    return matches[0]


# ---------------------------------------------------------------------------
# 1. Independence
# ---------------------------------------------------------------------------


class TestIndependence:
    def test_three_writers_run_once_each_on_the_task_and_corpus_only(self):
        panel = FakePanel()
        result = _run(panel)
        assert result["status"] == "completed"
        writer_requests = [r for r in panel.requests if r.stage == STAGE_WRITER]
        assert len(writer_requests) == N_WRITERS == 3
        assert [r.role for r in writer_requests] == list(TRIO_ROLES)
        assert [r.agent_id for r in writer_requests] == [
            WRITER_AGENTS[role] for role in TRIO_ROLES
        ]
        for request in writer_requests:
            assert request.target is None
            assert request.max_tokens is None
            assert TASK in request.prompt
            assert CORPUS in request.prompt

    def test_no_writer_prompt_contains_another_writers_answer(self):
        panel = FakePanel()
        _run(panel)
        for request in [r for r in panel.requests if r.stage == STAGE_WRITER]:
            for other_role in TRIO_ROLES:
                if other_role == request.role:
                    continue
                other = WRITER_RESPONSES[other_role]
                marker = other.split(" ", 1)[0]
                assert other not in request.prompt
                assert marker not in request.prompt
            # no critique / synthesis text was around yet either
            for text in CRITIQUE_RESPONSES.values():
                assert text.split(" ", 1)[0] not in request.prompt
            assert "SYNTHESIS-MARKER" not in request.prompt

    def test_the_three_writer_prompts_are_identical_apart_from_the_role(self):
        panel = FakePanel()
        _run(panel)
        normalised = {
            request.prompt.replace(request.role, "<role>")
            for request in panel.requests
            if request.stage == STAGE_WRITER
        }
        assert len(normalised) == 1

    def test_writer_requests_share_nothing_but_the_task_and_corpus(self):
        panel = FakePanel()
        _run(panel)
        writer_requests = [r for r in panel.requests if r.stage == STAGE_WRITER]
        # each writer is a fresh request: no conversation id, no history field
        fields = {f.name for f in TrioCallRequest.__dataclass_fields__.values()}
        assert fields == {
            "stage",
            "role",
            "agent_id",
            "prompt",
            "target",
            "max_tokens",
        }
        assert len({id(r) for r in writer_requests}) == 3


# ---------------------------------------------------------------------------
# 2. Cross-critiques — 6 calls
# ---------------------------------------------------------------------------


class TestCrossCritiques:
    def test_six_critiques_cover_every_ordered_pair(self):
        panel = FakePanel()
        result = _run(panel)
        critique_requests = [r for r in panel.requests if r.stage == STAGE_CRITIQUE]
        assert len(critique_requests) == N_CRITIQUES == 6
        pairs = {(r.role, r.target) for r in critique_requests}
        assert pairs == {
            (critic, target)
            for critic in TRIO_ROLES
            for target in TRIO_ROLES
            if critic != target
        }
        assert len(pairs) == 6
        assert [r.role for r in critique_requests] == [
            critic for critic in TRIO_ROLES for target in TRIO_ROLES if target != critic
        ]
        # each critique is served by the critic's own agent
        for request in critique_requests:
            assert request.agent_id == WRITER_AGENTS[request.role]
        assert len(result["critiques"]) == 6
        assert {(c["role"], c["target"]) for c in result["critiques"]} == pairs

    def test_call_order_is_writers_then_critiques_then_synthesis(self):
        panel = FakePanel()
        _run(panel)
        assert [r.stage for r in panel.requests] == (
            [STAGE_WRITER] * 3 + [STAGE_CRITIQUE] * 6 + [STAGE_SYNTHESIS]
        )

    def test_each_critique_prompt_carries_the_target_answer_only(self):
        panel = FakePanel()
        _run(panel)
        for request in [r for r in panel.requests if r.stage == STAGE_CRITIQUE]:
            third = [role for role in TRIO_ROLES if role not in (request.role, request.target)]
            assert len(third) == 1
            assert TASK in request.prompt
            assert CORPUS in request.prompt
            # the target answer, verbatim and in full
            assert WRITER_RESPONSES[request.target] in request.prompt
            # neither the critic's own answer nor the third writer's
            assert WRITER_RESPONSES[request.role] not in request.prompt
            assert WRITER_RESPONSES[third[0]] not in request.prompt


# ---------------------------------------------------------------------------
# 3. Bounded synthesis
# ---------------------------------------------------------------------------


class TestSynthesisBound:
    def test_synthesis_call_carries_explicit_token_and_char_caps(self):
        panel = FakePanel()
        result = _run(panel, _config(max_tokens=256, max_chars=120))
        synthesis_requests = [r for r in panel.requests if r.stage == STAGE_SYNTHESIS]
        assert len(synthesis_requests) == 1
        request = synthesis_requests[0]
        assert request.agent_id == SYNTH_AGENT
        assert request.max_tokens == 256
        assert request.role == "synthesizer"
        assert "at most 256" in request.prompt
        assert "at most 120 characters" in request.prompt
        assert "never decide by majority vote alone" in request.prompt
        # the synthesis prompt sees all 3 answers and all 6 critiques, verbatim
        for text in WRITER_RESPONSES.values():
            assert text in request.prompt
        for text in CRITIQUE_RESPONSES.values():
            assert text in request.prompt
        assert result["status"] == "completed"
        assert result["config"]["bound"] == {"max_tokens": 256, "max_chars": 120}
        assert result["synthesis"]["max_tokens"] == 256
        assert len(result["synthesis"]["text"]) <= 120
        assert result["synthesis"]["text"] == SYNTH_RESPONSE

    def test_synthesis_at_the_exact_ceiling_is_accepted(self):
        text = "S" * 120
        result = _run(FakePanel(synth_text=text), _config(max_chars=120))
        assert result["status"] == "completed"
        assert result["synthesis"]["text"] == text

    def test_synthesis_over_the_ceiling_is_typed_and_never_truncated(self):
        oversized = "OVERSIZED-SYNTHESIS " + ("z" * 130) + " END-OVERSIZED"
        assert len(oversized) > 100
        panel = FakePanel(synth_text=oversized)
        result = _run(panel, _config(max_tokens=64, max_chars=100))
        assert result["status"] == "error"
        assert result["synthesis"] is None, "an over-cap synthesis is not delivered"
        assert len(result["errors"]) == 1
        error = result["errors"][0]
        assert error["error_code"] == ERR_SYNTHESIS_OVER_CAP == "synthesis_over_cap"
        assert error["stage"] == STAGE_SYNTHESIS
        assert error["call_id"] == N_WRITERS + N_CRITIQUES == 9
        assert error["detail"] == {"chars": len(oversized), "max_chars": 100}
        last = result["calls"][-1]
        assert last["outcome"] == "error"
        assert last["text"] == oversized, "the refused answer stays in the trace, uncut"
        assert last["error"]["error_code"] == ERR_SYNTHESIS_OVER_CAP
        assert len(result["calls"]) == 10

    def test_panel_calls_carry_no_cap_unless_one_is_set(self):
        panel = FakePanel()
        result = _run(panel)
        panel_requests = [r for r in panel.requests if r.stage != STAGE_SYNTHESIS]
        assert len(panel_requests) == N_WRITERS + N_CRITIQUES
        assert all(r.max_tokens is None for r in panel_requests)
        assert result["config"]["panel_max_tokens"] is None

    def test_panel_cap_reaches_every_writer_and_critique_call(self):
        panel = FakePanel()
        result = _run(panel, _config(max_tokens=256, panel_max_tokens=16000))
        assert result["status"] == "completed"
        panel_requests = [r for r in panel.requests if r.stage != STAGE_SYNTHESIS]
        assert len(panel_requests) == N_WRITERS + N_CRITIQUES
        assert {r.max_tokens for r in panel_requests} == {16000}
        synthesis_request = [r for r in panel.requests if r.stage == STAGE_SYNTHESIS][0]
        assert synthesis_request.max_tokens == 256, "the synthesis keeps its own bound"
        assert result["config"]["panel_max_tokens"] == 16000
        assert {c["max_tokens"] for c in result["calls"][:-1]} == {16000}

    def test_synthesis_over_cap_error_class_is_typed(self):
        error = TrioSynthesisOverCapError("too long")
        assert error.error_code == "synthesis_over_cap"
        assert error.stage == "synthesis"
        assert error.to_payload()["error_code"] == "synthesis_over_cap"


# ---------------------------------------------------------------------------
# 4. Complete traces
# ---------------------------------------------------------------------------


class TestCompleteTraces:
    def test_responses_and_critiques_are_kept_in_full(self):
        panel = FakePanel()
        result = _run(panel)
        by_role = {record["role"]: record for record in result["responses"]}
        assert list(by_role) == list(TRIO_ROLES)
        for role in TRIO_ROLES:
            expected = WRITER_RESPONSES[role]
            record = by_role[role]
            assert record["text"] == expected
            assert record["text_chars"] == len(expected)
            assert record["text_sha256"] == hashlib.sha256(
                expected.encode("utf-8")
            ).hexdigest()
            assert record["call_id"] == TRIO_ROLES.index(role)
        long_text = by_role["writer-1"]["text"]
        assert len(long_text) > 400, "far beyond the 400-char bench excerpt"
        assert long_text.endswith("END-OF-WRITER-1")

        by_pair = {(c["role"], c["target"]): c for c in result["critiques"]}
        assert len(by_pair) == 6
        for pair, expected in CRITIQUE_RESPONSES.items():
            record = by_pair[pair]
            assert len(expected) > 400
            assert record["text"] == expected
            assert record["text_chars"] == len(expected)
            assert record["text_sha256"] == hashlib.sha256(
                expected.encode("utf-8")
            ).hexdigest()
            assert record["text"].endswith(f"END-{pair[0]}-{pair[1]}")

        assert result["synthesis"]["text"] == SYNTH_RESPONSE
        assert result["synthesis"]["call_id"] == 9
        # JSON round-trip keeps every character
        reparsed = json.loads(json.dumps(result, ensure_ascii=False))
        assert reparsed["responses"][0]["text"] == WRITER_RESPONSES["writer-1"]
        assert (
            reparsed["critiques"][0]["text"]
            == CRITIQUE_RESPONSES[(TRIO_ROLES[0], TRIO_ROLES[1])]
        )
        assert reparsed["synthesis"]["text"] == SYNTH_RESPONSE

    def test_corpus_and_task_fingerprints(self):
        panel = FakePanel()
        result = _run(panel)
        assert result["corpus"]["sha256"] == hashlib.sha256(
            CORPUS.encode("utf-8")
        ).hexdigest()
        assert result["corpus"]["chars"] == len(CORPUS)
        assert result["corpus"]["bytes"] == len(CORPUS.encode("utf-8"))
        assert result["corpus"]["present"] is True
        assert result["task"]["prompt"] == TASK
        assert result["task"]["sha256"] == hashlib.sha256(
            TASK.encode("utf-8")
        ).hexdigest()
        assert result["task"]["chars"] == len(TASK)
        # the corpus is fingerprinted, not duplicated into the trace
        assert CORPUS not in json.dumps(result, ensure_ascii=False)

    def test_empty_corpus_is_fingerprinted_too(self):
        panel = FakePanel()
        result = _run(panel, _config(corpus=""))
        assert result["corpus"] == {
            "sha256": hashlib.sha256(b"").hexdigest(),
            "chars": 0,
            "bytes": 0,
            "present": False,
        }

    def test_every_call_records_model_served_model_usage_and_prompt_hash(self):
        panel = FakePanel()
        result = _run(panel)
        calls = result["calls"]
        assert len(calls) == 10 == N_WRITERS + N_CRITIQUES + 1
        assert [c["call_id"] for c in calls] == list(range(10))
        assert [c["stage"] for c in calls] == (
            [STAGE_WRITER] * 3 + [STAGE_CRITIQUE] * 6 + [STAGE_SYNTHESIS]
        )
        by_key = {(r.stage, r.role, r.target): r for r in panel.requests}
        for record in calls:
            request = by_key[(record["stage"], record["role"], record["target"])]
            assert record["agent_id"] == request.agent_id
            assert record["prompt_sha256"] == hashlib.sha256(
                request.prompt.encode("utf-8")
            ).hexdigest()
            assert record["prompt_chars"] == len(request.prompt)
            assert record["model_used"] == f"model-{request.role}"
            assert record["served_model"] == f"served-{request.role}"
            assert record["usage"] == {
                "prompt_tokens": 120,
                "completion_tokens": 40,
                "total_tokens": 160,
            }
            assert record["conversation_id"] == f"conv-{request.role}"
            assert record["metadata"]["agent_used"] == request.agent_id
            assert record["metadata"]["turn_index"] == 1
            assert record["outcome"] == "ok"
            assert record["error"] is None
            assert isinstance(record["elapsed_ms"], int) and record["elapsed_ms"] >= 0
            assert record["started_at"]

    def test_absent_served_model_stays_absent(self):
        def bare_envelope(request):
            return {
                "response": f"plain answer for {request.stage}/{request.role}",
                "model_used": "local-model",
            }

        panel = FakePanel(on_call=bare_envelope)
        result = _run(panel)
        assert result["status"] == "completed"
        for record in result["calls"]:
            assert record["model_used"] == "local-model"
            assert record["served_model"] is None, "never inferred from model_used"
            assert "served_model" not in record["metadata"]

    def test_trace_shape_and_schema(self):
        result = asyncio.run(run_trio(FakePanel(), _config(), TASK))
        assert result["schema"] == TRIO_SCHEMA == "sk-agent.trio/v1"
        assert result["trio_id"].startswith("trio-")
        assert result["errors"] == []
        assert result["config"]["writers"] == [
            {"role": role, "agent_id": WRITER_AGENTS[role]} for role in TRIO_ROLES
        ]
        assert result["config"]["synthesizer"] == SYNTH_AGENT
        assert result["config"]["call_timeout_s"] is None
        assert result["started_at"] and result["finished_at"]
        assert isinstance(result["elapsed_ms"], int)

    def test_trace_file_round_trips_the_full_trace(self, tmp_path):
        panel = FakePanel()
        trace_path = tmp_path / "sub" / "trio-trace.json"
        result = asyncio.run(
            TrioRunner(panel, _config(), trace_path=trace_path).run(TASK)
        )
        raw = trace_path.read_bytes()
        assert b"\r\n" not in raw, "LF line endings"
        loaded = json.loads(raw.decode("utf-8"))
        assert loaded == result
        assert loaded["responses"][0]["text"] == WRITER_RESPONSES["writer-1"]
        assert (
            loaded["critiques"][0]["text"]
            == CRITIQUE_RESPONSES[(TRIO_ROLES[0], TRIO_ROLES[1])]
        )

    def test_unwritable_trace_path_is_a_typed_error(self, tmp_path):
        blocker = tmp_path / "blocked"
        blocker.write_text("a file, not a directory", encoding="utf-8")
        runner = TrioRunner(FakePanel(), _config(), trace_path=blocker / "trace.json")
        with pytest.raises(TrioTraceWriteError) as info:
            asyncio.run(runner.run(TASK))
        assert info.value.error_code == ERR_TRACE_WRITE_FAILED == "trace_write_failed"
        assert info.value.to_payload()["stage"] == "trace"


# ---------------------------------------------------------------------------
# 5. Explicit typed errors
# ---------------------------------------------------------------------------


class TestTypedErrors:
    def test_writer_raising_gives_a_typed_error_and_no_synthesis(self):
        def boom(request):
            if request.stage == STAGE_WRITER and request.role == "writer-2":
                raise RuntimeError("writer-2 exploded")
            return None

        panel = FakePanel(on_call=boom)
        result = _run(panel)
        assert result["status"] == "error"
        assert result["synthesis"] is None
        assert result["critiques"] == []
        assert len(result["errors"]) == 1
        error = result["errors"][0]
        assert error["error_code"] == ERR_AGENT_RAISED == "agent_raised"
        assert error["stage"] == STAGE_WRITER
        assert error["role"] == "writer-2"
        assert error["agent"] == WRITER_AGENTS["writer-2"]
        assert error["call_id"] == 1
        assert "writer-2 exploded" in error["error"]
        assert error["detail"] == {"exception": "RuntimeError"}
        responses = {record["role"]: record for record in result["responses"]}
        assert len(result["responses"]) == 3
        assert responses["writer-1"]["text"] == WRITER_RESPONSES["writer-1"]
        assert responses["writer-3"]["text"] == WRITER_RESPONSES["writer-3"]
        assert responses["writer-2"]["outcome"] == "error"
        assert responses["writer-2"]["text"] is None
        assert responses["writer-2"]["error"]["error_code"] == ERR_AGENT_RAISED
        assert len(panel.requests) == 3, "no critique and no synthesis after a failed writer"
        assert len(result["calls"]) == 3

    def test_critique_raising_gives_a_typed_error_and_no_synthesis(self):
        def boom(request):
            if (
                request.stage == STAGE_CRITIQUE
                and request.role == "writer-3"
                and request.target == "writer-1"
            ):
                raise ValueError("critique failed")
            return None

        panel = FakePanel(on_call=boom)
        result = _run(panel)
        assert result["status"] == "error"
        assert result["synthesis"] is None
        assert len(result["responses"]) == 3
        assert all(record["outcome"] == "ok" for record in result["responses"])
        assert len(result["critiques"]) == 6
        assert len(result["errors"]) == 1
        error = result["errors"][0]
        assert error["error_code"] == ERR_AGENT_RAISED
        assert error["stage"] == STAGE_CRITIQUE
        assert error["role"] == "writer-3"
        assert error["target"] == "writer-1"
        assert error["agent"] == WRITER_AGENTS["writer-3"]
        assert error["call_id"] == 7
        failed = [
            c
            for c in result["critiques"]
            if c["role"] == "writer-3" and c["target"] == "writer-1"
        ][0]
        assert failed["outcome"] == "error" and failed["text"] is None
        assert all(
            c["outcome"] == "ok" for c in result["critiques"] if c is not failed
        )
        assert len(panel.requests) == 9
        assert [r.stage for r in panel.requests].count(STAGE_SYNTHESIS) == 0
        assert len(result["calls"]) == 9

    def test_error_envelope_is_a_typed_agent_error(self):
        def refuse(request):
            if request.stage == STAGE_SYNTHESIS:
                return {
                    "error": "capacity gate refused dispatch to model 'm' (verdict red)",
                    "error_type": "capacity_gate_red",
                    "error_code": "capacity_gate_red",
                }
            return None

        panel = FakePanel(on_call=refuse)
        result = _run(panel)
        assert result["status"] == "error"
        assert result["synthesis"] is None
        assert len(result["errors"]) == 1
        error = result["errors"][0]
        assert error["error_code"] == ERR_AGENT_ERROR == "agent_error"
        assert error["stage"] == STAGE_SYNTHESIS
        assert "capacity gate refused" in error["error"]
        assert error["detail"] == {
            "error_type": "capacity_gate_red",
            "error_code": "capacity_gate_red",
        }
        assert len(result["calls"]) == 10
        assert result["calls"][-1]["outcome"] == "error"
        assert result["calls"][-1]["text"] is None

    def test_error_envelope_metadata_stays_in_the_call_record(self):
        # Shape of sk_agent.call_agent when a model spends its whole output
        # cap without writing an answer (#5436 pilot, writer-2).
        envelope = {
            "agent_used": WRITER_AGENTS["writer-2"],
            "model_used": "model-b",
            "usage": {"prompt_tokens": 3085, "completion_tokens": 4096},
            "conversation_id": "conv-b",
            "status": "error",
            "error": "empty model response — agent.invoke produced no output",
            "error_code": "empty_model_response",
        }

        def empty(request):
            if request.stage == STAGE_WRITER and request.role == "writer-2":
                return dict(envelope)
            return None

        result = _run(FakePanel(on_call=empty))
        assert result["status"] == "error"
        record = {r["role"]: r for r in result["responses"]}["writer-2"]
        assert record["outcome"] == "error" and record["text"] is None
        assert record["error"]["error_code"] == ERR_AGENT_ERROR
        assert record["error"]["detail"] == {"error_code": "empty_model_response"}
        assert record["model_used"] == "model-b"
        assert record["usage"] == {"prompt_tokens": 3085, "completion_tokens": 4096}
        assert record["conversation_id"] == "conv-b"
        assert record["served_model"] is None, "absent from the envelope, not inferred"
        assert record["metadata"] == envelope

    def test_a_raised_failure_has_no_envelope_metadata(self):
        def boom(request):
            if request.stage == STAGE_WRITER and request.role == "writer-2":
                raise RuntimeError("writer-2 exploded")
            return None

        result = _run(FakePanel(on_call=boom))
        record = {r["role"]: r for r in result["responses"]}["writer-2"]
        assert record["metadata"] == {}
        assert record["model_used"] is None and record["usage"] is None

    def test_empty_answer_is_a_typed_error(self):
        def blank(request):
            if request.stage == STAGE_WRITER and request.role == "writer-1":
                return TrioCallReply(text="   \n\t", metadata={"model_used": "m"})
            return None

        panel = FakePanel(on_call=blank)
        result = _run(panel)
        assert result["status"] == "error"
        assert result["synthesis"] is None
        error = result["errors"][0]
        assert error["error_code"] == ERR_EMPTY_RESPONSE == "empty_response"
        assert error["stage"] == STAGE_WRITER
        assert error["role"] == "writer-1"
        assert "empty model response" in error["error"]
        assert len(panel.requests) == 3

    def test_call_timeout_is_a_typed_timeout(self):
        async def slow(request):
            if request.stage == STAGE_WRITER and request.role == "writer-1":
                await asyncio.sleep(5)
            return None

        panel = FakePanel(on_call=slow)
        result = _run(panel, _config(call_timeout_s=0.05))
        assert result["status"] == "error"
        assert result["synthesis"] is None
        error = result["errors"][0]
        assert error["error_code"] == ERR_TIMEOUT == "timeout"
        assert error["stage"] == STAGE_WRITER
        assert error["role"] == "writer-1"
        assert "call_timeout_s=0.05" in error["error"]
        assert len(panel.requests) == 3

    def test_unsupported_reply_type_is_a_typed_agent_error(self):
        def weird(request):
            if request.stage == STAGE_WRITER and request.role == "writer-3":
                return 12345
            return None

        panel = FakePanel(on_call=weird)
        result = _run(panel)
        assert result["status"] == "error"
        error = result["errors"][0]
        assert error["error_code"] == ERR_AGENT_ERROR
        assert "unsupported reply type" in error["error"]


# ---------------------------------------------------------------------------
# 6. Background jobs
# ---------------------------------------------------------------------------


class TestBackgroundJobs:
    def test_submit_returns_immediately_and_wait_collects_the_trace(self):
        async def scenario():
            gate = asyncio.Event()
            started = 0

            async def adapter(request: TrioCallRequest):
                nonlocal started
                if request.stage == STAGE_WRITER:
                    started += 1
                await gate.wait()
                if request.stage == STAGE_WRITER:
                    return TrioCallReply(
                        text=WRITER_RESPONSES[request.role],
                        metadata=_metadata(request.role),
                    )
                if request.stage == STAGE_CRITIQUE:
                    return TrioCallReply(
                        text=CRITIQUE_RESPONSES[(request.role, request.target)],
                        metadata=_metadata(request.role),
                    )
                return TrioCallReply(
                    text=SYNTH_RESPONSE, metadata=_metadata("synthesizer")
                )

            runner = TrioRunner(adapter, _config())
            job = runner.submit(TASK)
            assert isinstance(job, TrioJob)
            assert job.done() is False
            assert job.state in ("pending", "running")
            assert job.result is None
            # the calling session is not blocked: the three writers start in
            # the background while nobody awaits, and all three run at once
            for _ in range(50):
                if started == 3:
                    break
                await asyncio.sleep(0)
            assert started == 3, "the three writers run concurrently in the job"
            assert job.state == "running"
            status = runner.status(job.job_id)
            assert status["job_id"] == job.job_id
            assert status["state"] == "running"
            assert status["done"] is False
            assert status["trio_status"] is None
            assert status["started_at"]
            assert status["finished_at"] is None
            assert runner.job(job.job_id) is job
            with pytest.raises(TimeoutError):
                await job.wait(timeout=0.01)
            assert job.state == "running"
            gate.set()
            result = await job.wait(timeout=5)
            assert job.done() is True
            assert job.state == "completed"
            assert result["status"] == "completed"
            assert result["trio_id"] == job.job_id
            assert len(result["responses"]) == 3
            assert len(result["critiques"]) == 6
            assert result["synthesis"]["text"] == SYNTH_RESPONSE
            assert runner.status(job.job_id)["trio_status"] == "completed"
            assert [s["job_id"] for s in runner.jobs()] == [job.job_id]

        asyncio.run(scenario())

    def test_job_carries_a_typed_error_result_instead_of_raising(self):
        def boom(request):
            if request.stage == STAGE_WRITER:
                raise RuntimeError("all writers down")
            return None

        async def scenario():
            runner = TrioRunner(FakePanel(on_call=boom), _config())
            job = runner.submit(TASK)
            result = await job.wait(timeout=5)
            return job, result

        job, result = asyncio.run(scenario())
        assert job.state == "error"
        assert job.done() is True
        assert job.error is not None and job.error["error_code"] == ERR_AGENT_RAISED
        assert result["status"] == "error"
        assert result["synthesis"] is None
        assert len(result["errors"]) == 3
        assert {e["role"] for e in result["errors"]} == set(TRIO_ROLES)

    def test_cancel_marks_the_job_cancelled_and_wait_is_typed(self):
        async def scenario():
            gate = asyncio.Event()

            async def adapter(request):
                await gate.wait()
                return TrioCallReply(text="never")

            runner = TrioRunner(adapter, _config())
            job = runner.submit(TASK)
            for _ in range(20):
                await asyncio.sleep(0)
            assert job.state == "running"
            assert job.cancel() is True
            assert job.cancel() is False
            assert job.state == "cancelled"
            assert job.done() is True
            with pytest.raises(TrioJobCancelledError) as info:
                await job.wait(timeout=5)
            assert info.value.error_code == ERR_JOB_CANCELLED == "job_cancelled"
            await asyncio.sleep(0)

        asyncio.run(scenario())

    def test_submit_refuses_a_blank_task(self):
        runner = TrioRunner(FakePanel(), _config())
        with pytest.raises(TrioConfigError):
            runner.submit("   ")
        assert runner.jobs() == []

    def test_submit_without_a_running_loop_is_a_typed_error(self):
        runner = TrioRunner(FakePanel(), _config())
        with pytest.raises(TrioConfigError) as info:
            runner.submit(TASK)
        assert "running asyncio loop" in str(info.value)


# ---------------------------------------------------------------------------
# Configuration validation
# ---------------------------------------------------------------------------


class TestConfigValidation:
    def test_from_agents_builds_the_three_roles(self):
        config = _config()
        assert [w.role for w in config.writers] == list(TRIO_ROLES)
        assert [w.agent_id for w in config.writers] == ["agent-a", "agent-b", "agent-c"]
        assert config.synthesizer == SYNTH_AGENT
        assert config.bound == SynthesisBound(max_tokens=256, max_chars=200)
        assert config.corpus == CORPUS

    @pytest.mark.parametrize(
        "writers", [["a", "b"], ["a", "b", "c", "d"], "abc", [], None]
    )
    def test_wrong_number_of_writers_is_refused(self, writers):
        with pytest.raises(TrioConfigError) as info:
            TrioConfig.from_agents(writers, SYNTH_AGENT, max_tokens=10, max_chars=10)
        assert info.value.error_code == ERR_INVALID_CONFIG == "invalid_config"

    def test_duplicate_roles_are_refused(self):
        config = TrioConfig(
            writers=(
                TrioWriter("same", "a1"),
                TrioWriter("same", "a2"),
                TrioWriter("other", "a3"),
            ),
            synthesizer="s",
            bound=SynthesisBound(10, 10),
        )
        with pytest.raises(TrioConfigError) as info:
            validate_trio_config(config)
        assert "distinct" in str(info.value)

    @pytest.mark.parametrize(
        "kwargs",
        [
            {"max_tokens": 0, "max_chars": 10},
            {"max_tokens": 10, "max_chars": 0},
            {"max_tokens": -5, "max_chars": 10},
            {"max_tokens": True, "max_chars": 10},
            {"max_tokens": 10.5, "max_chars": 10},
            {"max_tokens": 10, "max_chars": True},
            {"max_tokens": 10, "max_chars": 10, "call_timeout_s": 0},
            {"max_tokens": 10, "max_chars": 10, "call_timeout_s": -1},
            {"max_tokens": 10, "max_chars": 10, "call_timeout_s": True},
            {"max_tokens": 10, "max_chars": 10, "panel_max_tokens": 0},
            {"max_tokens": 10, "max_chars": 10, "panel_max_tokens": -1},
            {"max_tokens": 10, "max_chars": 10, "panel_max_tokens": True},
            {"max_tokens": 10, "max_chars": 10, "panel_max_tokens": 1.5},
        ],
    )
    def test_invalid_bounds_and_timeouts_are_refused(self, kwargs):
        writers = [WRITER_AGENTS[role] for role in TRIO_ROLES]
        with pytest.raises(TrioConfigError):
            TrioConfig.from_agents(writers, SYNTH_AGENT, **kwargs)

    def test_blank_agent_ids_are_refused(self):
        for writers, synthesizer in [
            (["agent-a", "", "agent-c"], SYNTH_AGENT),
            (["agent-a", "agent-b", "agent-c"], "  "),
        ]:
            with pytest.raises(TrioConfigError):
                TrioConfig.from_agents(
                    writers, synthesizer, max_tokens=10, max_chars=10
                )

    def test_runner_refuses_a_bad_config_or_a_non_callable_adapter(self):
        config = _config()
        with pytest.raises(TrioConfigError):
            TrioRunner("not a callable", config)
        bad = TrioConfig(
            writers=(TrioWriter("writer-1", "a"),),
            synthesizer="s",
            bound=SynthesisBound(10, 10),
        )
        with pytest.raises(TrioConfigError):
            TrioRunner(FakePanel(), bad)

    def test_blank_task_is_refused_before_any_call(self):
        panel = FakePanel()
        runner = TrioRunner(panel, _config())
        with pytest.raises(TrioConfigError):
            asyncio.run(runner.run("  \n "))
        assert panel.requests == []

    def test_unknown_job_id_is_refused(self):
        runner = TrioRunner(FakePanel(), _config())
        assert runner.status("trio-nope") is None
        assert runner.job("trio-nope") is None
        with pytest.raises(TrioConfigError):
            asyncio.run(runner.wait("trio-nope"))


# ---------------------------------------------------------------------------
# Production seam: adapter over sk_agent.call_agent's JSON envelope
# ---------------------------------------------------------------------------


class FakeCallAgent:
    """Stands in for sk_agent.call_agent: same keyword contract, JSON string out."""

    def __init__(self, *, envelope_hook=None):
        self.calls: list[dict[str, Any]] = []
        self.envelope_hook = envelope_hook

    async def __call__(self, **kwargs):
        self.calls.append(kwargs)
        if self.envelope_hook is not None:
            envelope = self.envelope_hook(kwargs)
            if envelope is not None:
                return envelope if isinstance(envelope, str) else json.dumps(envelope)
        agent = kwargs["agent"]
        if agent == SYNTH_AGENT:
            response = SYNTH_RESPONSE
        else:
            response = f"adapter-answer-marker-{agent}"
        return json.dumps(
            {
                "response": response,
                "agent_used": agent,
                "model_used": f"model-for-{agent}",
                "served_model": f"served-{agent}",
                "served_model_variants": [f"served-{agent}"],
                "usage": {
                    "prompt_tokens": 10,
                    "completion_tokens": 20,
                    "total_tokens": 30,
                },
                "conversation_id": f"conv-{agent}",
                "turn_index": 1,
                "status": "completed",
            }
        )


class TestCallAgentAdapter:
    def test_adapter_speaks_the_call_agent_envelope(self):
        fake = FakeCallAgent()
        adapter = make_call_agent_adapter(fake, timeout_s=321, include_steps=True)
        result = _run(adapter, _config(max_tokens=77, max_chars=200))
        assert result["status"] == "completed"
        assert len(fake.calls) == 10
        writer_calls = [c for c in fake.calls if c["agent"] in WRITER_AGENTS.values()]
        synth_calls = [c for c in fake.calls if c["agent"] == SYNTH_AGENT]
        assert len(writer_calls) == 9  # 3 writers + 6 critiques share the writer agents
        assert len(synth_calls) == 1
        for call in fake.calls:
            assert call["timeout"] == 321
            assert call["include_steps"] is True
            assert call["prompt"]
        assert all("agent_spec" not in call for call in writer_calls)
        assert json.loads(synth_calls[0]["agent_spec"]) == {
            "extends": SYNTH_AGENT,
            "sampling": {"max_tokens": 77},
        }
        synth = [c for c in result["calls"] if c["stage"] == STAGE_SYNTHESIS][0]
        assert synth["model_used"] == f"model-for-{SYNTH_AGENT}"
        assert synth["served_model"] == f"served-{SYNTH_AGENT}"
        assert synth["metadata"]["served_model_variants"] == [f"served-{SYNTH_AGENT}"]
        assert synth["conversation_id"] == f"conv-{SYNTH_AGENT}"
        assert synth["metadata"]["turn_index"] == 1
        assert synth["text"] == SYNTH_RESPONSE

    def test_adapter_sends_the_panel_cap_through_agent_spec(self):
        fake = FakeCallAgent()
        adapter = make_call_agent_adapter(fake)
        result = _run(adapter, _config(max_tokens=77, panel_max_tokens=16000))
        assert result["status"] == "completed"
        panel_calls = [c for c in fake.calls if c["agent"] in WRITER_AGENTS.values()]
        assert len(panel_calls) == 9
        for call in panel_calls:
            assert json.loads(call["agent_spec"]) == {
                "extends": call["agent"],
                "sampling": {"max_tokens": 16000},
            }
        synth_call = [c for c in fake.calls if c["agent"] == SYNTH_AGENT][0]
        assert json.loads(synth_call["agent_spec"])["sampling"] == {"max_tokens": 77}

    def test_adapter_passes_the_synthesis_prompt_verbatim(self):
        fake = FakeCallAgent()
        adapter = make_call_agent_adapter(fake)
        result = _run(adapter, _config(max_tokens=77, max_chars=200))
        synth_call = [c for c in fake.calls if c["agent"] == SYNTH_AGENT][0]
        synth_record = [c for c in result["calls"] if c["stage"] == STAGE_SYNTHESIS][0]
        assert synth_record["prompt_sha256"] == hashlib.sha256(
            synth_call["prompt"].encode("utf-8")
        ).hexdigest()
        assert synth_record["prompt_chars"] == len(synth_call["prompt"])

    def test_error_envelope_is_typed(self):
        def hook(kwargs):
            if kwargs["agent"] == SYNTH_AGENT:
                return {"error": "rate limit tripped", "error_type": "rate_limited"}
            return None

        result = _run(make_call_agent_adapter(FakeCallAgent(envelope_hook=hook)))
        assert result["status"] == "error"
        assert result["synthesis"] is None
        error = result["errors"][0]
        assert error["error_code"] == ERR_AGENT_ERROR
        assert error["stage"] == STAGE_SYNTHESIS
        assert error["detail"] == {"error_type": "rate_limited"}
        assert "rate limit tripped" in error["error"]

    def test_non_json_envelope_is_a_typed_error(self):
        def hook(kwargs):
            if kwargs["agent"] == "agent-a":
                return "not json at all"
            return None

        result = _run(make_call_agent_adapter(FakeCallAgent(envelope_hook=hook)))
        assert result["status"] == "error"
        error = result["errors"][0]
        assert error["error_code"] == ERR_AGENT_ERROR
        assert "non-JSON envelope" in error["error"]

    def test_json_list_envelope_is_a_typed_error(self):
        def hook(kwargs):
            if kwargs["agent"] == "agent-a":
                return json.dumps(["nope"])
            return None

        result = _run(make_call_agent_adapter(FakeCallAgent(envelope_hook=hook)))
        assert result["status"] == "error"
        error = result["errors"][0]
        assert "expected a JSON object" in error["error"]

    def test_adapter_refuses_a_non_callable(self):
        with pytest.raises(TrioConfigError):
            make_call_agent_adapter("not callable")


# ---------------------------------------------------------------------------
# Hermeticity: the module imports only the standard library (no network stack)
# ---------------------------------------------------------------------------


class TestHermeticity:
    def test_module_imports_only_the_standard_library(self):
        source = (HERE / "sk_agent_trio.py").read_text(encoding="utf-8")
        tree = ast.parse(source)
        imported: set[str] = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                imported.update(alias.name.split(".")[0] for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.module:
                imported.add(node.module.split(".")[0])
        assert imported <= (set(sys.stdlib_module_names) | {"__future__"}), sorted(
            imported - set(sys.stdlib_module_names)
        )
        network = {
            "socket",
            "ssl",
            "http",
            "urllib",
            "httpx",
            "requests",
            "aiohttp",
            "openai",
            "sk_agent",
        }
        assert not (imported & network), sorted(imported & network)
