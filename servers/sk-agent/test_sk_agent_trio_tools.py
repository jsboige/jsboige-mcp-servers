"""Offline MCP wrapper tests for the background trio."""
import asyncio
import json

import pytest

import sk_agent


@pytest.mark.asyncio
async def test_trio_tools_return_full_trace(monkeypatch):
    release = asyncio.Event()
    calls = []

    async def fake_call_agent(**kwargs):
        calls.append(kwargs)
        await release.wait()
        return json.dumps({"response": "complete response " + "x" * 500,
                           "model_used": "fake", "served_model": "served",
                           "usage": {"tokens": 3}})

    monkeypatch.setattr(sk_agent, "call_agent", fake_call_agent)
    submitted = json.loads(await sk_agent.trio_submit("task", ["a", "b", "c"], "s", 200, 2000, "corpus"))
    job_id = submitted["job_id"]
    assert not submitted["done"]
    assert not json.loads(await sk_agent.trio_status(job_id))["done"]
    assert json.loads(await sk_agent.trio_result(job_id))["error_code"] == "job_not_ready"
    release.set()
    await sk_agent._trio_jobs[job_id].wait(timeout=5)
    status = json.loads(await sk_agent.trio_status(job_id))
    result = json.loads(await sk_agent.trio_result(job_id))
    assert status["state"] == "completed"
    assert result["status"] == "completed"
    assert len(result["calls"]) == 10
    assert all(call["text"] == "complete response " + "x" * 500 for call in result["calls"])
    assert all(call["metadata"]["served_model"] == "served" for call in result["calls"])
    assert json.loads(calls[-1]["agent_spec"])["sampling"]["max_tokens"] == 200


@pytest.mark.asyncio
async def test_trio_tools_typed_errors(monkeypatch):
    async def fake_call_agent(**kwargs):
        raise ValueError("fake failure")

    monkeypatch.setattr(sk_agent, "call_agent", fake_call_agent)
    invalid = json.loads(await sk_agent.trio_submit("task", ["a"], "s", 10, 100))
    assert invalid["error_code"] == "invalid_config"
    assert json.loads(await sk_agent.trio_status("missing"))["error_code"] == "unknown_job"
    assert json.loads(await sk_agent.trio_result("missing"))["error_code"] == "unknown_job"
    job_id = json.loads(await sk_agent.trio_submit("task", ["a", "b", "c"], "s", 10, 100))["job_id"]
    await sk_agent._trio_jobs[job_id].wait(timeout=5)
    result = json.loads(await sk_agent.trio_result(job_id))
    assert result["status"] == "error"
    assert result["errors"][0]["error_code"] == "agent_raised"
    assert result["synthesis"] is None
