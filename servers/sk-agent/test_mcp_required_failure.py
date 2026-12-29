"""Required failed MCPs must fail closed without leaking spawn details (#5309)."""
import asyncio
import ctypes
import inspect
import json
import os
import subprocess
import sys
import time
from contextlib import asynccontextmanager

import pytest
import sk_agent
from sk_agent_config import AgentConfig, McpConfig, ModelConfig, SKAgentConfig


def manager():
    cfg = SKAgentConfig(
        mcps=[McpConfig(id="broken", command="definitely-not-a-real-binary-xyz")],
        models=[ModelConfig(id="model")],
        agents=[AgentConfig(id="agent", model="model", mcps=["broken"])],
    )
    return sk_agent.SKAgentManager(cfg)


@pytest.mark.parametrize("runtime", ["stdio", "container"])
def test_required_first_failure_and_cached_refusal(runtime, monkeypatch):
    monkeypatch.setenv("SK_AGENT_RUNTIME", runtime)
    mgr = manager()

    async def scenario():
        with pytest.raises(sk_agent.McpPluginUnavailableError) as first:
            await mgr._get_or_create_agent("agent")
        assert first.value.to_payload()["reason"] == "executable_not_found"
        assert first.value.retry_after_s > 0
        assert "agent" not in mgr._sk_agents
        start = time.monotonic()
        with pytest.raises(sk_agent.McpPluginUnavailableError) as second:
            await mgr._get_or_create_agent("agent")
        assert time.monotonic() - start < 1
        assert second.value.reason == first.value.reason
    asyncio.run(scenario())


@pytest.mark.parametrize("override", [False, True])
def test_cached_required_failure_refuses_before_loading_earlier_plugin(override, monkeypatch):
    mgr = manager()
    ids = ["other", "broken"]
    mgr.config.agents[0].mcps = ids
    mgr._mcp_failed_until["broken"] = time.monotonic() + 300
    mgr._mcp_failure_reason["broken"] = "connection_closed"

    async def unexpected_load(mcp_id):
        pytest.fail(f"attempted to load {mcp_id} before refusing cached failure")

    monkeypatch.setattr(mgr, "_ensure_mcp_loaded", unexpected_load)
    with pytest.raises(sk_agent.McpPluginUnavailableError) as error:
        if override:
            asyncio.run(mgr._collect_mcp_plugins(ids, "agent"))
        else:
            asyncio.run(mgr._get_or_create_agent("agent"))
    assert error.value.mcp_id == "broken"
    assert error.value.reason == "connection_closed"
    assert 0 < error.value.retry_after_s <= 300


def test_override_optional_and_diagnostics_do_not_expose_exception(monkeypatch):
    mgr = manager()
    mgr._mcp_failed_until["broken"] = time.monotonic() + 300
    mgr._mcp_failure_reason["broken"] = "load_failed"
    monkeypatch.setattr(sk_agent, "_manager", mgr)

    async def scenario():
        with pytest.raises(sk_agent.McpPluginUnavailableError):
            await mgr._collect_mcp_plugins(["broken"], "agent")
        assert await mgr._collect_mcp_plugins(["broken"], "agent", ["broken"]) == []
        data = json.loads(await sk_agent.diagnostics())
        assert data["mcp_plugins_failed"][0]["reason"] == "load_failed"
        assert "definitely-not-a-real-binary-xyz" not in json.dumps(data)
        mgr._mcp_failure_reason["broken"] = "sensitive-child-output"
        safe = json.loads(await sk_agent.diagnostics())
        assert "sensitive-child-output" not in json.dumps(safe)
        with pytest.raises(sk_agent.McpPluginUnavailableError) as error:
            await mgr._collect_mcp_plugins(["broken"], "agent")
        assert "sensitive-child-output" not in json.dumps(error.value.to_payload())
    asyncio.run(scenario())


def test_unclassified_load_failure_does_not_strip_required_plugin(monkeypatch):
    mgr = manager()

    async def failed_load(_):
        return False

    monkeypatch.setattr(mgr, "_ensure_mcp_loaded", failed_load)
    with pytest.raises(sk_agent.McpPluginUnavailableError) as error:
        asyncio.run(mgr._collect_mcp_plugins(["broken"], "agent"))
    assert error.value.reason == "load_failed"


def test_missing_required_id_is_refused_and_optional_is_skipped(monkeypatch):
    mgr = manager()
    monkeypatch.setattr(sk_agent, "_manager", mgr)

    async def scenario():
        with pytest.raises(sk_agent.McpPluginUnavailableError) as error:
            await mgr._collect_mcp_plugins(["missing"], "agent")
        assert error.value.reason == "not_configured"
        assert await mgr._collect_mcp_plugins(["missing"], "agent", ["missing"]) == []
        data = json.loads(await sk_agent.diagnostics())
        assert {"id": "missing", "reason": "not_configured", "retryable": False} in data["mcp_plugins_failed"]
    asyncio.run(scenario())


@pytest.mark.parametrize("tier", [1, 2])
def test_review_pr_preserves_typed_failure(tier, monkeypatch):
    failure = sk_agent.McpPluginUnavailableError("agent", "broken", "load_failed", 17)

    class FakeManager:
        async def call_agent(self, **kwargs):
            return failure.to_payload()

    class FakeRunner:
        async def run(self, **kwargs):
            raise failure

    async def get_manager():
        return FakeManager()

    async def get_runner():
        return FakeRunner()

    async def diff(*args):
        return {"diff": "diff", "diff_chars": 4, "diff_truncated": False}

    monkeypatch.setattr(sk_agent, "_get_manager", get_manager)
    monkeypatch.setattr(sk_agent, "_get_conversation_runner", get_runner)
    monkeypatch.setattr(sk_agent, "_fetch_review_diff", diff)
    payload = json.loads(asyncio.run(sk_agent.review_pr("example/repo", 1, tier=tier)))
    assert payload["error"] == "mcp_plugin_unavailable"
    assert payload["mcp_id"] == "broken"
    assert payload["reason"] == "load_failed"
    assert payload["retry_after_s"] == 17


def test_container_override_failure_is_typed_and_does_not_leak(monkeypatch):
    monkeypatch.setenv("SK_AGENT_RUNTIME", "container")
    cfg = SKAgentConfig(mcps=[McpConfig(
        id="broken", command="host-command", container={"command": "container-command", "args": []}
    )])
    mgr = sk_agent.SKAgentManager(cfg)
    observed = []

    class FailedPlugin:
        def __init__(self, **kwargs):
            observed.append(kwargs["command"])

        @asynccontextmanager
        async def open_owned(self, load):
            if load.stop.is_set():
                yield None
            else:
                raise RuntimeError("sensitive spawn failure")

    monkeypatch.setattr(sk_agent, "SchemaNormalizingMCPStdioPlugin", FailedPlugin)
    monkeypatch.setattr(sk_agent, "_manager", mgr)

    async def scenario():
        with pytest.raises(sk_agent.McpPluginUnavailableError) as error:
            await mgr._collect_mcp_plugins(["broken"], "agent")
        assert observed == ["container-command"]
        assert error.value.reason == "load_failed"
        payload = json.dumps(error.value.to_payload()) + await sk_agent.diagnostics()
        assert "sensitive spawn failure" not in payload
        assert "container-command" not in payload
        await mgr.stop()

    asyncio.run(scenario())


def test_cache_expiry_allows_recovery_and_clears_diagnostics(monkeypatch):
    mgr = manager()
    mgr._mcp_failed_until["broken"] = time.monotonic() - 1
    mgr._mcp_failure_reason["broken"] = "load_failed"
    monkeypatch.setattr(sk_agent, "_manager", mgr)

    class ConnectedPlugin:
        def __init__(self, **kwargs):
            self.session = object()

        @asynccontextmanager
        async def open_owned(self, load):
            yield self

    monkeypatch.setattr(sk_agent, "SchemaNormalizingMCPStdioPlugin", ConnectedPlugin)

    async def scenario():
        assert await mgr._ensure_mcp_loaded("broken") is True
        assert "broken" not in mgr._mcp_failed_until
        assert "broken" not in mgr._mcp_failure_reason
        data = json.loads(await sk_agent.diagnostics())
        assert not any(item["id"] == "broken" for item in data["mcp_plugins_failed"])
        await mgr.stop()

    asyncio.run(scenario())


def test_call_agent_returns_typed_refusal():
    mgr = manager()
    mgr._mcp_failed_until["broken"] = time.monotonic() + 300
    mgr._mcp_failure_reason["broken"] = "load_failed"
    payload = asyncio.run(mgr.call_agent(prompt="hello", agent_id="agent"))
    assert payload["error"] == "mcp_plugin_unavailable"
    assert payload["mcp_id"] == "broken"
    assert payload["reason"] == "load_failed"
    assert "agent" not in mgr._sk_agents


def test_run_conversation_returns_typed_refusal(monkeypatch):
    class FakeRunner:
        async def run(self, **kwargs):
            raise sk_agent.McpPluginUnavailableError("agent", "broken", "load_failed", 17)

    async def get_runner():
        return FakeRunner()

    monkeypatch.setattr(sk_agent, "_get_conversation_runner", get_runner)
    payload = json.loads(asyncio.run(sk_agent.run_conversation(prompt="hello", conversation="conv")))
    assert payload["error"] == "mcp_plugin_unavailable"
    assert payload["mcp_id"] == "broken"
    assert payload["conversation_id"] == "conv"


def test_required_recursion_ceiling_is_not_silently_stripped(monkeypatch):
    monkeypatch.setattr(sk_agent, "SK_AGENT_DEPTH", 100)
    mgr = sk_agent.SKAgentManager(SKAgentConfig(mcps=[McpConfig(id="sk_agent", command="python", args=["sk_agent.py"])]))
    with pytest.raises(sk_agent.McpPluginUnavailableError) as error:
        asyncio.run(mgr._collect_mcp_plugins(["sk_agent"], "agent"))
    assert error.value.reason == "recursion_ceiling"
    assert error.value.to_payload()["retryable"] is False
    assert "retry_after_s" not in error.value.to_payload()
    monkeypatch.setattr(sk_agent, "_manager", mgr)
    data = json.loads(asyncio.run(sk_agent.diagnostics()))
    assert {"id": "sk_agent", "reason": "recursion_ceiling", "retryable": False} in data["mcp_plugins_failed"]


@pytest.mark.parametrize("failure", [
    sk_agent.McpRuntimeUnavailableError("agent", "broken", ["stdio"], "container"),
    sk_agent.McpConfigRejectedError("agent", "broken", "invalid configuration"),
])
def test_review_pr_conversation_preserves_sibling_refusals(monkeypatch, failure):
    class FakeRunner:
        async def run(self, **kwargs):
            raise failure

    async def get_manager():
        return object()

    async def get_runner():
        return FakeRunner()

    async def diff(*args):
        return {"diff": "diff", "diff_chars": 4, "diff_truncated": False}

    monkeypatch.setattr(sk_agent, "_get_manager", get_manager)
    monkeypatch.setattr(sk_agent, "_get_conversation_runner", get_runner)
    monkeypatch.setattr(sk_agent, "_fetch_review_diff", diff)
    payload = json.loads(asyncio.run(sk_agent.review_pr("example/repo", 1, tier=2)))
    assert payload["error"] == failure.to_payload()["error"]
    assert payload["mcp_id"] == "broken"


_CHILD = r'''
import json, os, signal, sys, time
from pathlib import Path

root, mode = Path(sys.argv[1]), sys.argv[2]
pid = os.getpid()

def record(event):
    with (root / "events").open("a", encoding="utf-8") as f:
        f.write(f"{pid} {event}\n")

def wait_for(name):
    deadline = time.monotonic() + 30
    while not (root / name).exists() and time.monotonic() < deadline:
        time.sleep(0.01)

if mode == "ignore" and sys.platform != "win32":
    signal.signal(signal.SIGTERM, lambda *_: record("terminated"))
record("start")
for line in sys.stdin:
    request = json.loads(line)
    method = request["method"]
    if method == "initialize":
        record("initialize")
        if mode == "closed":
            sys.exit(0)
        if mode in {"silent", "hold"}:
            continue
        if mode == "gate":
            wait_for("initialize")
        result = {"protocolVersion": request["params"]["protocolVersion"],
                  "capabilities": {"tools": {}},
                  "serverInfo": {"name": "witness", "version": "1"}}
    elif "id" not in request:
        continue
    else:
        result = {"tools": [], "prompts": []}
    print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)
record("eof")
if mode in {"hold", "ignore"}:
    wait_for("finish")
record("exit")
'''


def _pid_alive(pid):
    if sys.platform != "win32":
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        return True
    from ctypes import wintypes

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel.WaitForSingleObject.restype = wintypes.DWORD
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
    if not handle:
        assert ctypes.get_last_error() == 87  # Unknown PID; not access denied.
        return False
    try:
        state = kernel.WaitForSingleObject(handle, 0)
        assert state in {0, 258}
        return state == 258
    finally:
        kernel.CloseHandle(handle)


async def _until(predicate):
    async with asyncio.timeout(8):
        while not (result := predicate()):
            await asyncio.sleep(0.01)
    return result


@pytest.fixture
def child(tmp_path, monkeypatch):
    script = tmp_path / "witness.py"
    script.write_text(_CHILD, encoding="utf-8")
    monkeypatch.setattr(sk_agent, "CONFIG_PATH", str(tmp_path / "unused.json"))
    monkeypatch.setattr(sk_agent, "_MCP_CLOSE_TIMEOUT_S", 0.6)

    def events(event):
        log = tmp_path / "events"
        if not log.exists():
            return []
        return [int(line.split()[0]) for line in log.read_text().splitlines() if line.endswith(" " + event)]

    def make(mode, timeout=12):
        # The Windows venv executable is a redirector; this stdlib-only
        # witness uses the real interpreter so its logged PID is the child.
        cfg = McpConfig(id="child", command=sys._base_executable,
                        args=[str(script), str(tmp_path), mode], connect_timeout_s=timeout)
        mgr = sk_agent.SKAgentManager(SKAgentConfig(mcps=[cfg]))
        return mgr, cfg

    yield make, events, tmp_path
    for pid in events("start"):
        if _pid_alive(pid):
            import signal
            os.kill(pid, signal.SIGTERM if sys.platform == "win32" else signal.SIGKILL)


def test_mcp_sdk_private_launcher_contract():
    """sk_agent keeps the child's handle through two private SDK functions.

    The real-child tests below exercise them; this one names the cause when an SDK
    upgrade inside ``mcp>=1.26,<2`` moves them or changes what they accept.
    """
    launcher = sk_agent._create_platform_compatible_process
    assert inspect.iscoroutinefunction(launcher)
    inspect.signature(launcher).bind(
        "cmd", ["arg"], env={"A": "b"}, cwd=None, errlog=sys.stderr)
    assert isinstance(sk_agent._get_executable_command(sys.executable), str)
    # A native Windows process keeps its job here; its absence only skips the tree kill.
    assert inspect.iscoroutinefunction(sk_agent.terminate_windows_process_tree)
    with subprocess.Popen([sys.executable, "-c", ""], stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE) as popen:
        assert sk_agent.FallbackProcess(popen).popen is popen


@pytest.mark.parametrize("cancel_first", [False, True])
def test_concurrent_requests_share_a_real_child(child, cancel_first):
    make, events, root = child
    mgr, _ = make("gate")

    async def scenario():
        try:
            first = asyncio.create_task(mgr._ensure_mcp_loaded("child"))
            [pid] = await _until(lambda: events("initialize"))
            second = asyncio.create_task(mgr._ensure_mcp_loaded("child"))
            await _until(lambda: mgr._loading_mcps["child"].waiters == 2)
            if cancel_first:
                first.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await first
                assert _pid_alive(pid)
            (root / "initialize").touch()
            assert await second
            if not cancel_first:
                assert await first
            await mgr._mcp_plugins["child"].session.send_ping()
            assert events("start") == [pid]
        finally:
            await mgr.stop()
        assert events("exit") == [pid]
        assert not _pid_alive(pid)

    asyncio.run(scenario())


def test_abandoned_child_exits_before_next_spawn(child, monkeypatch):
    make, events, root = child
    mgr, cfg = make("hold")
    spawn = sk_agent._create_platform_compatible_process
    seen = []

    async def observe_spawn(*args, **kwargs):
        if seen:
            assert not _pid_alive(seen[0]), "replacement started before the first child exited"
        process = await spawn(*args, **kwargs)
        seen.append(process.pid)
        return process

    monkeypatch.setattr(sk_agent, "_create_platform_compatible_process", observe_spawn)

    async def scenario():
        try:
            first, second = [asyncio.create_task(mgr._ensure_mcp_loaded("child")) for _ in range(2)]
            [pid] = await _until(lambda: events("initialize"))
            assert mgr._loading_mcps["child"].waiters == 2
            first.cancel()
            second.cancel()
            await _until(lambda: events("eof"))
            assert _pid_alive(pid)
            cfg.args[-1] = "gate"
            (root / "initialize").touch()
            # Start while the old child is measurably alive, not after join.
            next_request = asyncio.create_task(mgr._ensure_mcp_loaded("child"))
            checkpoint = asyncio.get_running_loop().create_future()
            asyncio.get_running_loop().call_soon(checkpoint.set_result, None)
            await checkpoint
            assert not next_request.done()
            (root / "finish").touch()
            for request in (first, second):
                with pytest.raises(asyncio.CancelledError):
                    await request
            assert await next_request
            assert events("start") == seen and len(seen) == 2
            assert not _pid_alive(pid)
        finally:
            await mgr.stop()

    asyncio.run(scenario())


def test_second_cancellation_cannot_interrupt_close(child):
    make, events, root = child
    mgr, _ = make("hold")

    async def scenario():
        try:
            request = asyncio.create_task(mgr._ensure_mcp_loaded("child"))
            [pid] = await _until(lambda: events("initialize"))
            request.cancel("first")
            await _until(lambda: events("eof"))
            assert _pid_alive(pid)
            request.cancel("second")
            # A ready-queue checkpoint, not a time delay: deliver cancel #2.
            checkpoint = asyncio.get_running_loop().create_future()
            asyncio.get_running_loop().call_soon(checkpoint.set_result, None)
            await checkpoint
            assert not request.done()
            assert "child" in mgr._loading_mcps
            (root / "finish").touch()
            with pytest.raises(asyncio.CancelledError):
                await request
            assert events("exit") == [pid]
            assert not _pid_alive(pid)
            assert "child" not in mgr._loading_mcps
        finally:
            await mgr.stop()

    asyncio.run(scenario())


@pytest.mark.parametrize("mode, reason", [("silent", "handshake_timeout"), ("closed", "connection_closed")])
def test_failed_real_child_is_reaped_and_refused_from_cache(child, monkeypatch, mode, reason):
    make, events, _ = child
    mgr, _ = make(mode, timeout=1.5)
    monkeypatch.setattr(sk_agent, "_manager", mgr)

    async def scenario():
        try:
            with pytest.raises(sk_agent.McpPluginUnavailableError) as first:
                await mgr._collect_mcp_plugins(["child"], "agent")
            [pid] = events("initialize")
            assert not _pid_alive(pid)
            assert first.value.reason == reason
            assert 0 < first.value.retry_after_s <= 300
            with pytest.raises(sk_agent.McpPluginUnavailableError) as cached:
                await mgr._collect_mcp_plugins(["child"], "agent")
            assert 0 < cached.value.retry_after_s <= first.value.retry_after_s
            assert cached.value.reason == first.value.reason
            [failed] = json.loads(await sk_agent.diagnostics())["mcp_plugins_failed"]
            assert failed["reason"] == reason
            assert 0 < failed["retry_after_s"] <= 300
            assert events("start") == [pid]
        finally:
            await mgr.stop()

    asyncio.run(scenario())


def test_real_child_ignoring_eof_is_stopped_within_budget(child):
    make, events, _ = child
    mgr, _ = make("ignore")

    async def scenario():
        try:
            assert await mgr._ensure_mcp_loaded("child")
            [pid] = events("start")
            async with asyncio.timeout(3 * sk_agent._MCP_CLOSE_TIMEOUT_S + 1):
                await mgr.stop()
            assert events("eof") == [pid]
            assert not _pid_alive(pid)
            assert events("exit") == [], "child did not exit voluntarily"
            assert mgr._mcp_failure_reason.get("child") != "child_exit_unconfirmed"
            if sys.platform != "win32":
                assert events("terminated") == [pid], "SIGTERM must precede SIGKILL"
        finally:
            await mgr.stop()

    asyncio.run(scenario())
