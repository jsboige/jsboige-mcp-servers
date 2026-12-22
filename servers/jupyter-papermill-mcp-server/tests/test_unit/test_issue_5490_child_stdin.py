"""No child process of the server inherits its stdin (#5490).

The server's stdin is the JSON-RPC pipe, and a thread of the server reads it
at all times.  On Windows a synchronous read in progress on a pipe blocks any
other operation on the same pipe: a child that inherits the handle stops as
soon as it, or a module it imports, touches its standard input.  It moves on
when the host receives its next message.  Async jobs expired on four seats
that way, with almost no CPU and an empty log, while the same notebook ran in
the direct path and from a shell.
"""

import ast
import json
import subprocess
import sys
import textwrap
from pathlib import Path

import nbformat
import pytest

import papermill_mcp

SERVER_ROOT = Path(papermill_mcp.__file__).resolve().parents[1]
LAUNCHERS = {
    "subprocess": {"Popen", "run", "call", "check_call", "check_output"},
    "asyncio": {"create_subprocess_exec", "create_subprocess_shell"},
}

#: A host like the real one: a thread blocked on a read of its stdin, which
#: the test keeps open and silent.  The driver is replaced by one print: the
#: job's own ``Popen`` is under test, not papermill's import.
HOST = """
    import json, sys, threading, time
    from papermill_mcp.services import async_job_service as m
    threading.Thread(target=sys.stdin.buffer.read, args=(1,), daemon=True).start()
    time.sleep(0.5)
    m.DRIVER_BOOTSTRAP = "import sys; sys.stdin.read(); print('child done', flush=True)"
    service = m.AsyncJobService()
    started = service.start_notebook_async(sys.argv[1], sys.argv[2], timeout_seconds=15)
    job = service.jobs[started["job_id"]]
    limit = time.monotonic() + 40
    while job.ended_at is None and time.monotonic() < limit:
        time.sleep(0.05)
    print("RESULT " + json.dumps({
        "code": job.return_code,
        "status": job.status.value,
        "out": list(job.stdout_buffer),
    }), flush=True)
    import os; os._exit(0)
"""


def test_a_job_ends_while_the_host_reads_a_silent_stdin(tmp_path):
    notebook = tmp_path / "in.ipynb"
    nbformat.write(nbformat.v4.new_notebook(), notebook)
    host = subprocess.Popen(
        [sys.executable, "-c", textwrap.dedent(HOST), str(notebook), str(tmp_path / "out.ipynb")],
        cwd=SERVER_ROOT,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
    )
    try:
        # Not communicate(): it closes the host's stdin, which would free the child.
        line = next((ln for ln in host.stdout if ln.startswith("RESULT ")), "")
    finally:
        host.kill()
        host.wait()
        host.stdin.close()
        host.stdout.close()
    assert line, "the host ended without a result"
    result = json.loads(line[len("RESULT "):])
    assert result["code"] == 0, result
    assert any("child done" in ln for ln in result["out"]), result


def _launches(tree):
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Attribute):
            continue
        owner = ast.unparse(node.func.value)
        if node.func.attr in LAUNCHERS.get(owner, ()):
            yield node


@pytest.mark.parametrize(
    "path",
    sorted((SERVER_ROOT / "papermill_mcp").rglob("*.py")),
    ids=lambda p: p.relative_to(SERVER_ROOT).as_posix(),
)
def test_every_launch_names_its_stdin(path):
    tree = ast.parse(path.read_text(encoding="utf-8"))
    bare = [
        n.lineno for n in _launches(tree)
        if not {"stdin", "input"} & {k.arg for k in n.keywords}
    ]
    assert bare == [], f"{path.name}: a child launched without stdin inherits the JSON-RPC pipe"


def test_the_scan_sees_the_known_launches():
    """The guard above is worth nothing if it finds no launch at all."""
    assert [n.func.attr for n in _launches(ast.parse("import asyncio\nasyncio.run(main())\n"))] == []
    found = sum(
        1
        for p in (SERVER_ROOT / "papermill_mcp").rglob("*.py")
        for _ in _launches(ast.parse(p.read_text(encoding="utf-8")))
    )
    assert found >= 9
