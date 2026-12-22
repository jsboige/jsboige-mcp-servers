"""
Runner behind the ``unit_tests_workflow`` MCP tool.

A lane that has just committed a Python script asks for its missing unit tests.
A small self-hosted model writes them; execution decides what is kept: a test is
delivered when it passes on the real code and fails on at least one modified
version of the function. No model judges what is delivered, so a 9B is enough.
A test that fails on the real code is another matter: the model is wrong most of
the time, the code sometimes. ``review_answer`` has an agent of a higher tier read
those, so the caller only receives the probable defects.

The harness (``ask.py`` and its modules, standard library only) is
``harness/unit_tests``. This module only locates it, hands it the engine declared
in this server's configuration and returns its answer. Same refusal philosophy as
``nb_coder_plugin``: a seat that lacks the harness (the public container image does
not carry it) gets a typed error naming what was probed, never a silent fallback.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import sys
import tempfile
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any

log = logging.getLogger("sk-agent.unit-tests")

ENTRY = "ask.py"
KEY_VARIABLE = "MT_API_KEY"
DEFAULT_TIMEOUT_S = 3600


def harness_home() -> Path:
    env = os.environ.get("SK_AGENT_UNIT_TESTS_HOME")
    if env:
        return Path(env)
    return Path(__file__).resolve().parent / "harness" / "unit_tests"


async def run_unit_tests_workflow(
    repo: str,
    path: str,
    functions: list[str] | None = None,
    ref: str = "HEAD",
    engine: dict[str, str] | None = None,
    work: str = "",
    timeout: int = 0,
    test_dir: str = "",
) -> dict[str, Any]:
    """Tests for one file of a local clone, read at a commit; nothing is written there.

    ``engine``: ``base_url``, ``model`` and ``api_key``. The key travels in the
    environment of the child, never on its command line. Without ``engine`` the
    harness uses the settings of its own seat.
    """
    home = harness_home()
    if not (home / ENTRY).is_file():
        return {
            "error": "unit_tests_harness_unresolved",
            "detail": f"{ENTRY} not found under {home}",
            "hint": "run sk-agent from a clone of jsboige/jsboige-mcp-servers, or point "
                    "SK_AGENT_UNIT_TESTS_HOME at its harness/unit_tests; the sandbox needs Docker",
        }
    if not repo or not path:
        return {"error": "unit_tests_bad_params", "detail": "repo and path are required"}
    for given in (path, test_dir):
        if given.startswith(("/", "\\", "-")) or ":" in given or ".." in given.replace("\\", "/").split("/"):
            return {"error": "unit_tests_bad_params", "detail": "path and test_dir are relative to the repository"}
    if not Path(repo).is_dir():
        return {"error": "unit_tests_bad_params", "detail": f"repo is not a directory of this host: {repo}"}
    if ref.startswith("-"):
        return {"error": "unit_tests_bad_params", "detail": "ref is a commit or a branch"}

    # The harness keeps a frozen copy of the commit there: never in the server's own directory.
    work = work or str(Path(tempfile.gettempdir()) / "sk-agent-unit-tests")
    argv = [sys.executable, str(home / ENTRY), "--repo", repo, "--path", path, "--ref", ref, "--work", work]
    if test_dir:
        argv += ["--out-dir", test_dir.replace("\\", "/")]
    for name in functions or []:
        argv.append(f"--function={name}")
    env = dict(os.environ)
    if engine:
        env[KEY_VARIABLE] = engine.get("api_key", "")
        argv += ["--", "--base-url", engine["base_url"], "--model", engine["model"], "--key-env", KEY_VARIABLE]
    limit = timeout if timeout and timeout > 0 else DEFAULT_TIMEOUT_S
    log.info("unit tests asked for %s in %s (timeout=%ss)", path, repo, limit)

    # stdin=DEVNULL: the stdin of an MCP server is a JSON-RPC pipe, a child must not inherit it.
    proc = await asyncio.create_subprocess_exec(
        *argv, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        stdin=asyncio.subprocess.DEVNULL, env=env)
    try:
        out, err = await asyncio.wait_for(proc.communicate(), timeout=limit)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        return {"error": "unit_tests_timeout", "timeout_s": limit}
    lines = out.decode("utf-8", errors="replace").strip().splitlines()
    try:
        answer = json.loads(lines[-1])
        if not isinstance(answer, dict) or "ok" not in answer:
            raise ValueError("not an answer")
    except (IndexError, ValueError):
        return {"error": "unit_tests_no_answer", "exit": proc.returncode,
                "tail": err.decode("utf-8", errors="replace").strip()[-600:]}
    return answer


VERDICTS = ("TEST-WRONG", "DEFECT", "UNSPECIFIED")
READERS = 3  # questions asked at the same time


async def review_answer(
    answer: dict[str, Any],
    ask: Callable[[str], Awaitable[dict[str, Any]]],
    producer: str = "",
) -> dict[str, Any]:
    """Has the tests that failed on the real code read by a model of a higher tier.

    ``ask`` takes a prompt and returns a ``call_agent`` payload. The tests read as
    wrong leave ``to_review``; the others stay, with a ``verdict`` and a ``reason``.
    A test the reader did not answer for stays without a verdict: silence is not
    an acquittal. The producer never reads its own work. Each question is about one
    function: two functions may well have a test of the same name.
    """
    prompts = answer.pop("review_prompts", [])
    doubts = answer.get("to_review") or []
    if not prompts or not doubts:
        return answer
    gate = asyncio.Semaphore(READERS)

    async def one(prompt: str) -> dict[str, Any]:
        async with gate:
            try:
                return await ask(prompt)
            except Exception as exc:  # the tests are already paid for: never lose them here
                return {"error": repr(exc)}

    replies = await asyncio.gather(*(one(asked["prompt"]) for asked in prompts))
    read: dict[tuple[str, str], tuple[str, str]] = {}
    models, errors = set(), []
    for asked, reply in zip(prompts, replies, strict=True):
        model = str(reply.get("model_used") or "")
        if reply.get("error"):
            errors.append(str(reply["error"])[:200])
            continue
        if producer and model == producer:
            errors.append(f"{model} wrote these tests, its reading is not used")
            continue
        models.add(model)
        for line in str(reply.get("response") or "").splitlines():
            parts = [part.strip(" `*") for part in line.split("|", 2)]
            if len(parts) >= 2 and parts[1] in VERDICTS:
                read[asked["function"], parts[0]] = parts[1], parts[2] if len(parts) == 3 else ""
    kept = []
    for item in doubts:
        verdict, reason = read.get((item["function"], item["test"]), ("", ""))
        if verdict != "TEST-WRONG":
            kept.append({**item, "verdict": verdict or None, "reason": reason})
    answer["to_review"] = sorted(kept, key=lambda item: item["verdict"] != "DEFECT")
    answer["review"] = {"models": sorted(models), "failed_tests": len(doubts), "set_aside": len(doubts) - len(kept)}
    if errors:
        answer["review"]["errors"] = errors
    return answer
