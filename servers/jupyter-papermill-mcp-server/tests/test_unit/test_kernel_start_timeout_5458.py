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

from unittest.mock import MagicMock, patch

import pytest
from jupyter_client.kernelspec import NoSuchKernel

from papermill_mcp.core.jupyter_manager import (
    DEFAULT_KERNEL_START_TIMEOUT,
    KERNEL_START_TIMEOUT_ENV,
    JupyterManager,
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


@pytest.fixture(autouse=True)
def _no_env(monkeypatch):
    monkeypatch.delenv(ENV, raising=False)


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
