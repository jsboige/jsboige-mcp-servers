"""
Kernel start handshake wait is configurable, 30 s stays the default (#5458).

Incident (myia-ai-01:vllm, 16/12 02:45-02:48Z): a cold Rust (evcxr) kernel
needed 39.6 s to answer; ``kc.wait_for_ready(30)`` in
``jupyter_manager.start_kernel`` aborted every attempt after a hard-coded 30 s
and the grain was lost.

Precedence: kernelspec metadata ``kernel_start_timeout`` (kernel.json, per
kernel) -- then ``PAPERMILL_MCP_KERNEL_START_TIMEOUT`` (server env) -- then the
unchanged 30 s default. An unusable value is ignored and the next source
applies.
"""

import asyncio
import threading
import time
from unittest.mock import AsyncMock, MagicMock, patch

import anyio
import pytest
from jupyter_client.kernelspec import NoSuchKernel

from papermill_mcp.core.jupyter_manager import (
    DEFAULT_KERNEL_START_TIMEOUT,
    KERNEL_START_TIMEOUT_ENV,
    JupyterManager,
    _kernel_redirect_handles,
    _positive_seconds,
)

ENV = KERNEL_START_TIMEOUT_ENV  # "PAPERMILL_MCP_KERNEL_START_TIMEOUT"


def _manager(metadata=None, spec_error=None):
    """JupyterManager whose kernelspec lookup returns ``metadata``."""
    mgr = JupyterManager()
    specs = MagicMock()
    if spec_error is not None:
        specs.get_kernel_spec.side_effect = spec_error
    else:
        specs.get_kernel_spec.return_value = MagicMock(
            metadata={} if metadata is None else metadata
        )
    mgr._kernel_spec_manager = specs
    return mgr


def _spawned_kernel(KM):
    """Patched KernelManager: a spawned process whose client is ``kc_mock``."""
    km_mock = MagicMock()
    kc_mock = MagicMock()
    km_mock.client.return_value = kc_mock
    KM.return_value = km_mock
    return km_mock, kc_mock


async def _wait_until(predicate, timeout=5.0):
    deadline = time.monotonic() + timeout
    while not predicate():
        if time.monotonic() > deadline:
            return False
        await asyncio.sleep(0.01)
    return True


@pytest.fixture(autouse=True)
def _no_env(monkeypatch):
    monkeypatch.delenv(ENV, raising=False)


@pytest.fixture(autouse=True)
def _kernel_logs_in_tmp(tmp_path, monkeypatch):
    """#1819 console redirection stays on, but writes under tmp_path."""
    monkeypatch.setenv("PAPERMILL_MCP_KERNEL_LOG_DIR", str(tmp_path))


@pytest.fixture
def redirect_handles_opened():
    """The console handles start_kernel opened, kept visible after cleanup."""
    opened = []

    def _capture(kernel_id):
        handles = _kernel_redirect_handles(kernel_id)
        opened.extend(handles.values())
        return handles

    with patch(
        "papermill_mcp.core.jupyter_manager._kernel_redirect_handles",
        side_effect=_capture,
    ):
        yield opened


def test_default_is_the_unchanged_30_seconds():
    assert DEFAULT_KERNEL_START_TIMEOUT == 30.0
    assert _manager({})._kernel_start_timeout("python3") == 30.0


def test_kernelspec_metadata_wins_over_env(monkeypatch):
    monkeypatch.setenv(ENV, "45")
    mgr = _manager({"kernel_start_timeout": 120, "debugger": True})
    assert mgr._kernel_start_timeout("rust") == 120.0


def test_metadata_accepts_a_numeric_string():
    assert _manager({"kernel_start_timeout": "90"})._kernel_start_timeout("rust") == 90.0


def test_env_is_the_fallback_when_metadata_has_no_key(monkeypatch):
    monkeypatch.setenv(ENV, "45")
    assert _manager({"debugger": True})._kernel_start_timeout("rust") == 45.0


@pytest.mark.parametrize("bad", ["soon", 0, -5, True, float("nan"), float("inf")])
def test_invalid_metadata_is_ignored_and_env_applies(bad, monkeypatch):
    monkeypatch.setenv(ENV, "45")
    mgr = _manager({"kernel_start_timeout": bad})
    assert mgr._kernel_start_timeout("rust") == 45.0


@pytest.mark.parametrize("bad", ["soon", "0", "-3", "nan", "inf", ""])
def test_invalid_env_is_ignored_and_default_applies(bad, monkeypatch):
    monkeypatch.setenv(ENV, bad)
    assert _manager({})._kernel_start_timeout("rust") == 30.0


def test_unknown_kernelspec_falls_back_to_env(monkeypatch):
    assert _manager(spec_error=NoSuchKernel("ghost"))._kernel_start_timeout("ghost") == 30.0
    monkeypatch.setenv(ENV, "60")
    assert _manager(spec_error=NoSuchKernel("ghost"))._kernel_start_timeout("ghost") == 60.0


@pytest.mark.asyncio
async def test_start_kernel_waits_with_the_resolved_timeout():
    mgr = _manager({"kernel_start_timeout": 120})
    with patch("papermill_mcp.core.jupyter_manager.KernelManager") as KM:
        km_mock = MagicMock()
        KM.return_value = km_mock
        kernel_id = await mgr.start_kernel("rust")
    km_mock.client.return_value.wait_for_ready.assert_called_once_with(120.0)
    assert kernel_id in mgr._kernel_info


@pytest.mark.asyncio
async def test_start_kernel_default_handshake_wait_is_30_seconds():
    mgr = _manager({})
    with patch("papermill_mcp.core.jupyter_manager.KernelManager") as KM:
        km_mock = MagicMock()
        KM.return_value = km_mock
        await mgr.start_kernel("python3")
    km_mock.client.return_value.wait_for_ready.assert_called_once_with(30.0)


# ---------------------------------------------------------------------------
# Review of ms#2230 (NanoClaw, 16/12): a huge integer is "unusable", not an
# error, and the wait is resolved before anything spawns.
# ---------------------------------------------------------------------------


def test_huge_integer_setting_is_ignored_and_default_applies():
    """float(10**400) raises OverflowError -- neither TypeError nor ValueError,
    so it used to escape as "int too large to convert to float"."""
    assert _positive_seconds(10**400) is None
    assert _manager({"kernel_start_timeout": 10**400})._kernel_start_timeout("rust") == 30.0


@pytest.mark.asyncio
async def test_huge_integer_setting_starts_with_the_default_wait():
    mgr = _manager({"kernel_start_timeout": 10**400})
    with patch("papermill_mcp.core.jupyter_manager.KernelManager") as KM:
        km_mock, _ = _spawned_kernel(KM)
        kernel_id = await mgr.start_kernel("rust")
    km_mock.client.return_value.wait_for_ready.assert_called_once_with(30.0)
    km_mock.shutdown_kernel.assert_not_called()
    assert kernel_id in mgr._kernel_info


@pytest.mark.asyncio
async def test_a_failing_wait_resolution_never_spawns_a_process():
    """The wait is resolved before anything spawns: a resolution that fails
    leaves no process to kill."""
    mgr = _manager({})
    with patch.object(mgr, "_kernel_start_timeout", side_effect=RuntimeError("boom")), patch(
        "papermill_mcp.core.jupyter_manager.KernelManager"
    ) as KM:
        km_mock, _ = _spawned_kernel(KM)
        with pytest.raises(RuntimeError, match="Failed to start kernel 'rust': boom"):
            await mgr.start_kernel("rust")
    km_mock.start_kernel.assert_not_called()
    km_mock.shutdown_kernel.assert_not_called()


# ---------------------------------------------------------------------------
# Review of ms#2230: a cancelled handshake gets the #3346 cleanup too.
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_cancelled_handshake_cleans_up_the_spawned_kernel(redirect_handles_opened):
    """manage_kernel caps a start with asyncio.wait_for (#2206). When that cap
    fires first, the handshake await is cancelled -- and CancelledError is not
    an Exception, so the #3346 cleanup used to be skipped: orphan process,
    open console handles, channels never closed."""
    mgr = _manager({"kernel_start_timeout": 5})
    with patch("papermill_mcp.core.jupyter_manager.KernelManager") as KM:
        km_mock, kc_mock = _spawned_kernel(KM)
        kc_mock.wait_for_ready.side_effect = lambda timeout: time.sleep(0.4)
        # wait_for cancels its task once; the same cancel, sent when the
        # handshake is known to be running rather than after a fixed delay
        # that a busy machine spends before it.
        task = asyncio.create_task(mgr.start_kernel("rust"))
        assert await _wait_until(lambda: kc_mock.wait_for_ready.called)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        km_mock.shutdown_kernel.assert_called_once_with(now=True)
    assert len(redirect_handles_opened) == 2
    assert all(handle.closed for handle in redirect_handles_opened)
    assert mgr._active_kernels == {}
    assert mgr._kernel_info == {}
    # The handshake worker is the only user of the client's ZMQ sockets: it
    # closes the channels itself once it returns, never from the loop thread.
    kc_mock.stop_channels.assert_not_called()
    assert await _wait_until(lambda: kc_mock.stop_channels.called)
    kc_mock.stop_channels.assert_called_once()


@pytest.mark.asyncio
async def test_a_handshake_finished_before_cancellation_has_its_channels_closed():
    """Other interleave: the worker returned before the cancellation landed.
    That thread is gone -- the cleanup closes the channels itself."""
    mgr = _manager({})
    loop = asyncio.get_running_loop()
    with patch("papermill_mcp.core.jupyter_manager.KernelManager") as KM:
        km_mock, kc_mock = _spawned_kernel(KM)
        # The kernel answers at once, and the task is cancelled before the
        # coroutine resumes on that answer.
        kc_mock.wait_for_ready.side_effect = lambda timeout: loop.call_soon_threadsafe(
            task.cancel
        )
        task = asyncio.create_task(mgr.start_kernel("rust"))
        results = await asyncio.gather(task, return_exceptions=True)
    assert isinstance(results[0], asyncio.CancelledError)
    km_mock.shutdown_kernel.assert_called_once_with(now=True)
    kc_mock.stop_channels.assert_called_once()
    assert mgr._kernel_info == {}


# ---------------------------------------------------------------------------
# roo-extensions#6113: whoever cancels, and whenever, no kernel stays behind.
# An MCP client's cancel goes through an anyio scope, which cancels EVERY await
# of the cancelled coroutine; asyncio.wait_for cancels it once.
# ---------------------------------------------------------------------------


def _start_to_cancel(mgr, how):
    """Start "rust" in a task; returns it with the gesture that cancels it."""
    if how == "once":
        task = asyncio.create_task(mgr.start_kernel("rust"))
        return task, task.cancel
    scope = anyio.CancelScope()

    async def _in_scope():
        with scope:
            await mgr.start_kernel("rust")
        assert scope.cancelled_caught

    return asyncio.create_task(_in_scope()), scope.cancel


@pytest.mark.parametrize("how", ["once", "client"])
@pytest.mark.asyncio
async def test_a_start_cancelled_while_the_process_is_created_leaves_no_kernel(
    how, redirect_handles_opened
):
    """The executor call that creates the process cannot be stopped: it returns
    a live kernel to a caller that is gone. It is killed then, not before."""
    mgr = _manager({})
    creating, go_on = threading.Event(), threading.Event()
    with patch("papermill_mcp.core.jupyter_manager.KernelManager") as KM:
        km_mock, _ = _spawned_kernel(KM)

        def _create(**popen_kwargs):
            creating.set()
            go_on.wait(5)

        km_mock.start_kernel.side_effect = _create
        task, cancel = _start_to_cancel(mgr, how)
        assert await _wait_until(creating.is_set)
        cancel()
        # the caller is released while the process is still being created
        await asyncio.wait([task], timeout=2)
        assert task.done()
        km_mock.shutdown_kernel.assert_not_called()
        go_on.set()
        assert await _wait_until(lambda: not mgr._start_cleanups)
        km_mock.shutdown_kernel.assert_called_once_with(now=True)
        km_mock.client.assert_not_called()
    assert len(redirect_handles_opened) == 2
    assert all(handle.closed for handle in redirect_handles_opened)
    assert mgr._active_kernels == {}
    assert mgr._kernel_info == {}


@pytest.mark.asyncio
async def test_a_handshake_cancelled_by_the_client_leaves_no_kernel(redirect_handles_opened):
    """Same cleanup as the cap's cancel above, which a scope used to cut at its
    first await: process alive, console handles open."""
    mgr = _manager({"kernel_start_timeout": 5})
    with patch("papermill_mcp.core.jupyter_manager.KernelManager") as KM:
        km_mock, kc_mock = _spawned_kernel(KM)
        kc_mock.wait_for_ready.side_effect = lambda timeout: time.sleep(0.4)
        # a shutdown that takes a while, as a real one does
        km_mock.shutdown_kernel.side_effect = lambda now: time.sleep(0.1)
        task, cancel = _start_to_cancel(mgr, "client")
        assert await _wait_until(lambda: kc_mock.wait_for_ready.called)
        cancel()
        await asyncio.wait([task], timeout=2)
        assert task.done()
        assert await _wait_until(lambda: not mgr._start_cleanups)
        km_mock.shutdown_kernel.assert_called_once_with(now=True)
        assert await _wait_until(lambda: kc_mock.stop_channels.called)
    assert len(redirect_handles_opened) == 2
    assert all(handle.closed for handle in redirect_handles_opened)
    assert mgr._active_kernels == {}
    assert mgr._kernel_info == {}


# ---------------------------------------------------------------------------
# Review of ms#2230: manage_kernel's transport cap follows the resolved wait.
# A flat 120 s pre-empted any configured wait of 120 s or more.
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "action, handshake_wait, cap",
    [
        # the historical flat caps, unchanged for the default wait
        ("start", None, 120.0),
        ("start", 30.0, 120.0),
        ("stop", 30.0, 30.0),
        ("interrupt", None, 30.0),
        ("restart", 30.0, 30.0),
        # the cap follows the configured wait, with the same 90 s margin
        ("start", 120.0, 210.0),
        ("start", 180, 270.0),
        ("start", 45.5, 135.5),
    ],
)
def test_start_cap_follows_the_resolved_handshake_wait(action, handshake_wait, cap):
    from papermill_mcp.tools.kernel_tools import _kernel_mgmt_timeout

    assert _kernel_mgmt_timeout(action, handshake_wait) == cap


async def _run_manage_kernel(service, arguments):
    """Call the registered manage_kernel tool against ``service``."""
    from mcp.server.fastmcp import FastMCP
    from papermill_mcp.tools.kernel_tools import register_kernel_tools

    app = FastMCP("test_kernel_start_timeout")
    register_kernel_tools(app)
    tool = app._tool_manager.get_tool("manage_kernel")
    with patch("papermill_mcp.tools.kernel_tools.get_kernel_service", return_value=service):
        return await tool.run(arguments, None, None)


@pytest.mark.asyncio
async def test_manage_kernel_sizes_its_cap_from_the_resolved_wait(monkeypatch):
    """End to end through the tool, constants shrunk to keep the test short:
    a start longer than the flat floor still completes when the resolved wait
    (plus its margin) lifts the cap above that floor."""
    from papermill_mcp.tools import kernel_tools

    service = MagicMock()
    service.kernel_start_timeout.return_value = 1.0

    async def _start(**kwargs):
        await asyncio.sleep(0.3)  # over the floor (0.1), under the cap (2.0)
        return {"action": "start", "success": True}

    service.manage_kernel_consolidated.side_effect = _start
    monkeypatch.setattr(kernel_tools, "MGMT_START_TIMEOUT", 0.1)
    monkeypatch.setattr(kernel_tools, "KERNEL_START_CAP_MARGIN", 1.0)
    result = await _run_manage_kernel(service, {"action": "start", "kernel_name": "rust"})
    service.kernel_start_timeout.assert_called_once_with("rust")
    assert result == {"action": "start", "success": True}


@pytest.mark.asyncio
async def test_manage_kernel_cap_still_bounds_a_hung_start(monkeypatch):
    """The cap is still a cap: a start that never returns is cut at the
    derived value, which the error names."""
    from papermill_mcp.tools import kernel_tools

    service = MagicMock()
    service.kernel_start_timeout.return_value = 0.3

    async def _hang(**kwargs):
        await asyncio.sleep(30)

    service.manage_kernel_consolidated.side_effect = _hang
    monkeypatch.setattr(kernel_tools, "MGMT_START_TIMEOUT", 0.1)
    monkeypatch.setattr(kernel_tools, "KERNEL_START_CAP_MARGIN", 0.2)
    result = await _run_manage_kernel(service, {"action": "start", "kernel_name": "rust"})
    assert result == {
        "error": "Kernel management timed out (0.5s)",
        "action": "start",
        "kernel_id": None,
        "status": "timeout",
        "success": False,
    }


@pytest.mark.parametrize(
    "action, arguments",
    [("stop", {"kernel_id": "k1"}), ("start", {})],
)
@pytest.mark.asyncio
async def test_manage_kernel_resolves_no_wait_without_a_kernel_to_start(action, arguments):
    """Other actions, and a start with no kernel name (the service raises the
    validation error): the flat caps apply and nothing is resolved."""
    service = MagicMock()
    service.manage_kernel_consolidated = AsyncMock(
        side_effect=ValueError("kernel_name is required for start action")
        if action == "start"
        else None,
        return_value={"action": action, "success": True},
    )
    result = await _run_manage_kernel(service, {"action": action, **arguments})
    service.kernel_start_timeout.assert_not_called()
    assert result["action"] == action
    assert result["success"] is (action == "stop")


def test_service_resolves_the_wait_for_the_tool_and_never_raises():
    from papermill_mcp.config import MCPConfig
    from papermill_mcp.services.kernel_service import KernelService

    service = KernelService(MCPConfig())
    service.jupyter_manager = _manager({})
    assert service.kernel_start_timeout("python3") == DEFAULT_KERNEL_START_TIMEOUT

    # a resolution that fails must not turn into a tool error: the cap falls
    # back to the default wait and the real start error gets to surface
    with patch.object(
        service.jupyter_manager, "_kernel_start_timeout", side_effect=RuntimeError("boom")
    ):
        assert service.kernel_start_timeout("rust") == DEFAULT_KERNEL_START_TIMEOUT
