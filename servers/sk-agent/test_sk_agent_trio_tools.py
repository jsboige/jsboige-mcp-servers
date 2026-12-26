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


@pytest.mark.asyncio
async def test_trio_tools_keep_only_recent_finished_jobs(monkeypatch):
    release = asyncio.Event()

    async def fake_call_agent(**kwargs):
        if "slow task" in kwargs["prompt"]:
            await release.wait()
        raise ValueError("fake failure")

    async def submit(task):
        return json.loads(await sk_agent.trio_submit(task, ["a", "b", "c"], "s", 10, 100))["job_id"]

    monkeypatch.setattr(sk_agent, "call_agent", fake_call_agent)
    monkeypatch.setattr(sk_agent, "_trio_jobs", {})
    monkeypatch.setattr(sk_agent, "_TRIO_MAX_FINISHED_JOBS", 1)

    running = await submit("slow task")
    finished = []
    for name in ("first", "second"):
        finished.append(await submit(name))
        await sk_agent._trio_jobs[finished[-1]].wait(timeout=5)
    latest = await submit("third")

    assert set(sk_agent._trio_jobs) == {running, finished[1], latest}
    assert json.loads(await sk_agent.trio_status(finished[0]))["error_code"] == "unknown_job"
    release.set()
    await sk_agent._trio_jobs[running].wait(timeout=5)


@pytest.mark.asyncio
async def test_trio_tools_call_timeout_reaches_the_agent_call(monkeypatch):
    seen = []

    async def fake_call_agent(**kwargs):
        seen.append(kwargs["timeout"])
        raise ValueError("fake failure")

    monkeypatch.setattr(sk_agent, "call_agent", fake_call_agent)
    submitted = await sk_agent.trio_submit(
        "task", ["a", "b", "c"], "s", 10, 100, call_timeout_s=900.5
    )
    await sk_agent._trio_jobs[json.loads(submitted)["job_id"]].wait(timeout=5)

    assert seen and set(seen) == {901}


@pytest.mark.asyncio
async def test_trio_tools_panel_cap_reaches_the_panel_calls(monkeypatch):
    specs = []

    async def fake_call_agent(**kwargs):
        specs.append((kwargs["agent"], kwargs.get("agent_spec")))
        return json.dumps({"response": "answer", "model_used": "fake"})

    monkeypatch.setattr(sk_agent, "call_agent", fake_call_agent)
    submitted = await sk_agent.trio_submit(
        "task", ["a", "b", "c"], "s", 200, 2000, panel_max_tokens=16000
    )
    job_id = json.loads(submitted)["job_id"]
    await sk_agent._trio_jobs[job_id].wait(timeout=5)
    result = json.loads(await sk_agent.trio_result(job_id))

    assert result["status"] == "completed"
    assert result["config"]["panel_max_tokens"] == 16000
    panel = [json.loads(spec) for agent, spec in specs if agent != "s"]
    assert len(panel) == 9
    assert {spec["sampling"]["max_tokens"] for spec in panel} == {16000}
    synthesis = [json.loads(spec) for agent, spec in specs if agent == "s"]
    assert [spec["sampling"]["max_tokens"] for spec in synthesis] == [200]
