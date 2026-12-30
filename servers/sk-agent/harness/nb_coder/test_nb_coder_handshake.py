"""The MCP handshake: the client's cap, the named server, the retry, the readable crash.

Measured on po-2025 (30/12): four grains of one day ended
`crashed:ExceptionGroup: unhandled errors in a TaskGroup (1 sub-exception)` — the
sk-agent child had not answered `initialize` within the client's 180 s cap, and each of
those grains had already paid its plan, its build and its execution (30 min on
Compression-04c). The verdict named neither the session nor the cause.

These pins fix the mending:

  * the cap sits above the seat's measured startup (sk-agent's first line lands 9 s at
    the median on a loaded seat, 146 s at the worst success of that day, and four
    openings were still silent at 180 s);
  * the error names the server that did not answer;
  * a late server is retried ONCE, on a FRESH pair of children — the paid stages of the
    grain are still there;
  * the verdict of a crashed run names the LEAF of the exception tree.

The children's stand-ins answer `initialize` late (or never): no child is spawned here.
"""
import asyncio
import sys
from pathlib import Path

import pytest

pytest.importorskip("mcp")

sys.path.insert(0, str(Path(__file__).resolve().parent))
import nb_coder_driver as nbcd  # noqa: E402


class _FakeSession:
    """A stand-in for the MCP session: `initialize` never answers when the server is late."""

    def __init__(self, server: str, late: bool):
        self.server = server
        self.late = late
        self.initialize_calls = 0

    async def initialize(self):
        self.initialize_calls += 1
        if self.late:
            await asyncio.sleep(3600)


class _FakeStreams:
    """A stand-in for `stdio_client`: it hands back a stream named after the server, and
    the stream carries whether that server is late."""

    def __init__(self, server: str, late: bool):
        self.server = server
        self.late = late

    async def __aenter__(self):
        return (self.server, self.late)

    async def __aexit__(self, *exc):
        return False


class _FakeClientSession:
    """A stand-in for `ClientSession`: it reads the server name from the stream."""

    def __init__(self, server: str, late: bool):
        self.server = server
        self.late = late
        self.session = _FakeSession(server, late)

    async def __aenter__(self):
        return self.session

    async def __aexit__(self, *exc):
        return False


def _install(monkeypatch, pairs: list[tuple[bool, bool]]):
    """Stand in for the two MCP children. `pairs` is one (sk late?, pm late?) per attempt."""
    opened: list[str] = []

    def stdio_client(params):
        index = len(opened) // 2
        server = "sk" if len(opened) % 2 == 0 else "pm"
        opened.append(server)
        late = pairs[min(index, len(pairs) - 1)][0 if server == "sk" else 1]
        return _FakeStreams(server, late)

    def client_session(read, write):
        # the driver unpacks the streams: read is the server name, write the lateness
        return _FakeClientSession(read, write)

    monkeypatch.setattr(nbcd, "stdio_client", stdio_client)
    monkeypatch.setattr(nbcd, "ClientSession", client_session)
    _fast_cap(monkeypatch)
    return opened


def _fast_cap(monkeypatch):
    """The production cap is 600 s: a pin that waits for it would wait for it."""
    monkeypatch.setattr(nbcd, "MCP_HANDSHAKE_TIMEOUT_S", 0.05)


def test_the_client_cap_sits_above_the_seat_s_measured_startup():
    """The client's cap has to sit above the server's real startup, or the client always
    gives up first — the same lesson as KERNEL_START_READ_TIMEOUT_S. Measured on this
    seat (30/12): sk-agent's first line lands 9 s at the median, 146 s at the worst
    success, and four openings of that day were still silent at 180 s."""
    assert nbcd.MCP_HANDSHAKE_TIMEOUT_S >= 600
    assert nbcd.MCP_HANDSHAKE_ATTEMPTS == 2


def test_the_handshake_names_the_server_that_did_not_answer(monkeypatch):
    """The record is the only witness an operator gets: it must say WHICH server was late."""
    _fast_cap(monkeypatch)
    sk = _FakeSession("sk", late=True)
    pm = _FakeSession("pm", late=False)

    async def go():
        await nbcd.mcp_handshake(sk, pm)

    with pytest.raises(nbcd.McpHandshakeTimeout) as got:
        asyncio.run(go())
    assert "sk-agent" in str(got.value)


def test_the_papermill_session_is_named_when_it_is_the_late_one(monkeypatch):
    _fast_cap(monkeypatch)
    sk = _FakeSession("sk", late=False)
    pm = _FakeSession("pm", late=True)

    async def go():
        await nbcd.mcp_handshake(sk, pm)

    with pytest.raises(nbcd.McpHandshakeTimeout) as got:
        asyncio.run(go())
    assert "papermill" in str(got.value)


def test_a_late_server_is_retried_on_a_fresh_pair(monkeypatch, tmp_path):
    """The grain had already paid its plan, its build and its execution: a second pair of
    children answers the handshake and the run continues (30/12, four grains)."""
    opened = _install(monkeypatch, [(True, False), (False, False)])

    async def go():
        async with nbcd.mcp_sessions(tmp_path) as (sk, pm):
            return sk.server, pm.server

    assert asyncio.run(go()) == ("sk", "pm")
    assert opened == ["sk", "pm", "sk", "pm"], "the second attempt opens a FRESH pair"


def test_the_second_late_server_gives_up_with_the_named_cause(monkeypatch, tmp_path):
    """A child that truly hangs (the 18/11 wave-1b) must not keep the grain: two bounded
    attempts, and the verdict says which server and which attempt."""
    _install(monkeypatch, [(True, False), (True, False)])

    async def go():
        async with nbcd.mcp_sessions(tmp_path):
            pass

    with pytest.raises(nbcd.McpHandshakeTimeout) as got:
        asyncio.run(go())
    assert "sk-agent" in str(got.value) and "attempt 2 of 2" in str(got.value)


def test_the_callers_exception_is_never_read_as_a_handshake_timeout(monkeypatch, tmp_path):
    """The body of the `async with` may raise anything: it is the caller's failure, not a
    late server, and it is never retried."""
    opened = _install(monkeypatch, [(False, False)])

    async def go():
        async with nbcd.mcp_sessions(tmp_path):
            raise ValueError("the stage failed")

    with pytest.raises(ValueError):
        asyncio.run(go())
    assert opened == ["sk", "pm"], "no second pair is opened for the caller's own failure"


def test_the_verdict_names_the_leaf_of_the_exception_tree():
    """`str(ExceptionGroup)` renders as '(1 sub-exception)': a crash whose cause no
    operator can read. The verdict names the leaf (30/12: four grains of one day)."""
    group = ExceptionGroup("unhandled errors in a TaskGroup (1 sub-exception)",
                           [nbcd.McpHandshakeTimeout("sk-agent did not answer MCP initialize")])
    assert nbcd.crash_verdict(group) == (
        "crashed:McpHandshakeTimeout: sk-agent did not answer MCP initialize")
    assert nbcd.first_leaf(group).__class__ is nbcd.McpHandshakeTimeout


def test_the_handshake_timeout_is_found_among_the_other_leaves():
    """The task group that carries the timeout may hold other leaves (the closed pipe of
    the children it killed): the timeout is found wherever it sits."""
    group = ExceptionGroup("unhandled errors in a TaskGroup (2 sub-exceptions)",
                           [BrokenPipeError("I/O operation on closed pipe"),
                            nbcd.McpHandshakeTimeout("papermill did not answer MCP initialize")])
    assert "papermill" in str(nbcd.handshake_timeout_leaf(group))
    assert nbcd.handshake_timeout_leaf(BrokenPipeError("x")) is None
