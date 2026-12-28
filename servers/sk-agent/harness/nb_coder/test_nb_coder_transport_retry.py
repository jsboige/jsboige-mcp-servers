#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# NEW in this tree (28/12): no jsboige/vllm original. The failure class it pins (a GitHub
# call that died on the network before the request reached the server) was measured on
# po-2025:roo-extensions, 28/12. This tree is the source of truth; the vllm copy of the
# sibling tests stays frozen at 7a09e1caec22441d9402ab25a222206c8905bfe1 — never re-copy
# it over this tree.
# -----------------------------------------------------------------------------
"""Pins for the transport retry of a GitHub call — CoursIA#35254, 2026-12-28.

The GROTH-07 grain of lot #9 (issue #35254) was built, sealed, pushed and APPROVED by the
critic, then died creating its PR:

    pr create (as jsboige): Post "https://api.github.com/repos/jsboige/CoursIA/pulls":
    net/http: TLS handshake timeout

`gh()` only ever repeated a call that GitHub had REFUSED (a drained bucket, which the
refusal itself announced). A transport that died before the request reached GitHub was
terminal: the delivery was lost, the grain waited for a full rebuild, and the credit the
build had already spent bought nothing.

The retry must stay narrow. A failure that arrives AFTER the server read the request
("connection reset by peer", "EOF") may well have created the PR; replaying it could open
the same PR twice. Only the failures that send NOTHING are replayed: the TLS handshake and
the dial never reached the server, so the request is safe to send again — a write included.

Follow-up of the review of ms#2509 (ai-01, 28/12):

  1. how the call ended is read on stderr alone — a refusal body that quotes a network
     failure is an answer, never replayed;
  2. a call that outlives its budget ends `deferred-by-github-timeout`, not `crashed:`;
  3. the pauses of the retry are pinned: 5, 10, 15 s;
  4. the wordings gh 2.91.0 prints on this seat are recognised (measured 28/12).
"""
import importlib.util
import json
import subprocess
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent


def _load(name):
    spec = importlib.util.spec_from_file_location(name, HERE / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


d = _load("nb_coder_driver")


HANDSHAKE = ('pr create (as jsboige): Post "https://api.github.com/repos/jsboige/CoursIA/pulls": '
             'net/http: TLS handshake timeout')
DIAL = 'Post "https://api.github.com/repos/jsboige/CoursIA/pulls": dial tcp 140.82.121.4:443: i/o timeout'

# What gh 2.91.0 printed on po-2025 (Windows) on 28/12 for three calls that sent nothing:
# stdout EMPTY each time, the wording on stderr, rc=1. A local listener that accepts and
# stays silent gave the first, a closed port the second, a name that does not resolve the
# third (`GH_HOST=nosuchhost.invalid gh api user`).
TLS_STALLED = 'Get "https://127.0.0.1:18765/api/v3/user": net/http: TLS handshake timeout'
REFUSED_WINDOWS = ('Get "https://127.0.0.1:9/api/v3/user": dial tcp 127.0.0.1:9: connectex: '
                   'No connection could be made because the target machine actively refused it.')
DNS_FAILED = ('error connecting to nosuchhost.invalid\n'
              'check your internet connection or https://githubstatus.com')

# An HTTP refusal as gh splits it: the body on stdout (the shape of a real 422, with a
# message that QUOTES a dead network), gh's own line on stderr.
REFUSAL_ERR = "gh: Validation Failed (HTTP 422)"
BODY_QUOTING_A_DIAL = ('{"message":"Validation Failed","errors":[{"resource":"PullRequest",'
                       '"field":"head","code":"invalid",'
                       '"message":"dial tcp: lookup api.github.com: no such host"}],'
                       '"documentation_url":"https://docs.github.com/rest",'
                       '"status":"422"}')
PR_CREATE = ["api", "repos/jsboige/CoursIA/pulls", "-f", "title=GROTH-07",
             "-f", "head=nb/35254", "-F", "body=@run/pr-body.md"]


def test_the_measured_failures_are_recognised():
    assert d.github_transport_failed(HANDSHAKE)
    assert d.github_transport_failed(DIAL)
    assert d.github_transport_failed("dial tcp: lookup api.github.com: no such host")
    assert d.github_transport_failed("connect: connection refused")


def test_what_gh_291_really_prints_on_this_seat_is_recognised():
    """The first pattern set (ms#2509) knew the Go-level wording alone: a failed lookup
    reads `error connecting to <host>` (gh internal/ghcmd/cmd.go printError, on a
    *net.DNSError), and a refused dial on Windows reads `actively refused`. Both send
    nothing -- neither was replayed."""
    for measured in (TLS_STALLED, REFUSED_WINDOWS, DNS_FAILED):
        assert d.github_transport_failed(measured), measured
    assert d.github_transport_failed(d.GhOutput("", DNS_FAILED))


def test_a_failure_that_may_have_reached_the_server_is_not_replayed():
    """These can arrive after GitHub read the request: replaying them could open the PR twice."""
    assert not d.github_transport_failed("read: connection reset by peer")
    assert not d.github_transport_failed("EOF")
    assert not d.github_transport_failed("HTTP 422: Validation Failed")
    assert not d.github_transport_failed("Not Found")
    assert not d.github_transport_failed("")


def test_gh_once_keeps_the_two_streams_apart(monkeypatch):
    """The value is what it always was (the body, else the error); stderr is kept beside it."""
    monkeypatch.setattr(d.subprocess, "run", lambda argv, **kw: subprocess.CompletedProcess(
        argv, 1, stdout=BODY_QUOTING_A_DIAL, stderr=REFUSAL_ERR))
    rc, out = d._gh_once(PR_CREATE, timeout=120)
    assert (rc, str(out), out.err) == (1, BODY_QUOTING_A_DIAL, REFUSAL_ERR)
    monkeypatch.setattr(d.subprocess, "run", lambda argv, **kw: subprocess.CompletedProcess(
        argv, 1, stdout="", stderr=TLS_STALLED + "\n"))
    rc, out = d._gh_once(PR_CREATE, timeout=120)
    assert (rc, str(out), out.err) == (1, TLS_STALLED, TLS_STALLED)


def test_a_refusal_body_that_quotes_a_network_failure_is_not_replayed(monkeypatch):
    """ms#2509 review, point 1 — the one that touches « a write is never sent twice ».
    The body says "no such host"; stderr says GitHub answered 422. One call, not four."""
    calls = []

    def run(argv, **kw):
        calls.append(argv)
        return subprocess.CompletedProcess(argv, 1, stdout=BODY_QUOTING_A_DIAL, stderr=REFUSAL_ERR)
    monkeypatch.setattr(d.subprocess, "run", run)
    monkeypatch.setattr(d.time, "sleep", lambda s: pytest.fail(f"slept {s}s before a replay"))
    rc, out = d.gh(PR_CREATE, timeout=120)
    assert rc == 1 and len(calls) == 1
    assert out == BODY_QUOTING_A_DIAL and out.err == REFUSAL_ERR


def test_an_gh_output_is_judged_on_its_stderr_alone():
    assert not d.github_transport_failed(d.GhOutput(BODY_QUOTING_A_DIAL, REFUSAL_ERR))
    assert not d.github_transport_failed(d.GhOutput(HANDSHAKE, REFUSAL_ERR))
    assert not d.github_transport_failed(d.GhOutput(HANDSHAKE, ""))    # nothing says how it ended
    assert d.github_transport_failed(d.GhOutput("", TLS_STALLED))


def test_a_text_without_its_stream_is_refused_when_it_carries_an_http_status():
    """A status means a server answered (GitHub's own line, a proxy's, a body's)."""
    for answered in ("gh: Not Found (HTTP 404): no such host",
                     'gh: HTTP 502: Bad Gateway (https://docs.github.com/rest) dial tcp: i/o timeout',
                     "HTTP/2.0 504 Gateway Timeout",
                     '{"message":"no such host","status":"404"}',
                     '{"message": "TLS handshake timeout", "status": 503}',
                     "gh: At least 1 second must pass between requests. (HTTP 403)"):  # secondary limit
        assert not d.github_transport_failed(answered), answered


def _once_then(after):
    seen = []

    def once(args, token=None, timeout=60):
        seen.append(args)
        return after(len(seen))
    return seen, once


def test_a_transport_failure_is_repeated_until_it_answers(monkeypatch):
    """The PR creation of #35254: one handshake timeout, then the answer, after ONE pause
    of 5 s."""
    seen, once = _once_then(lambda n: (1, HANDSHAKE) if n == 1 else (0, '{"number": 35297}'))
    monkeypatch.setattr(d, "_gh_once", once)
    sleeps = []
    monkeypatch.setattr(d.time, "sleep", sleeps.append)
    rc, out = d.gh(["api", "repos/jsboige/CoursIA/pulls"])
    assert rc == 0 and '"number": 35297' in out
    assert len(seen) == 2
    assert sleeps == [5]


def test_a_failure_on_the_second_call_is_waited_ten_more_seconds(monkeypatch):
    seen, once = _once_then(lambda n: (1, DIAL) if n <= 2 else (0, '{"number": 35297}'))
    monkeypatch.setattr(d, "_gh_once", once)
    sleeps = []
    monkeypatch.setattr(d.time, "sleep", sleeps.append)
    rc, out = d.gh(["api", "repos/jsboige/CoursIA/pulls"])
    assert rc == 0 and len(seen) == 3
    assert sleeps == [5, 10]


def test_the_retry_is_bounded_and_the_failure_is_reported(monkeypatch):
    """A network that stays down must not spin: the grain gets its verdict, not a hang.
    Three pauses -- 5, 10, 15 s -- then the failure as gh worded it (ms#2509 review, point 3)."""
    seen, once = _once_then(lambda n: (1, HANDSHAKE))
    monkeypatch.setattr(d, "_gh_once", once)
    sleeps = []
    monkeypatch.setattr(d.time, "sleep", sleeps.append)
    rc, out = d.gh(["api", "repos/jsboige/CoursIA/pulls"])
    assert rc != 0 and "TLS handshake timeout" in out
    assert len(seen) == d.GH_TRANSPORT_RETRIES + 1
    assert sleeps == [5, 10, 15]


def test_a_refusal_of_github_is_not_treated_as_a_transport_failure(monkeypatch):
    """A drained bucket is GitHub's own answer: it must go through the refill path, not the
    transport retry (which would burn the bucket again without waiting)."""
    seen, once = _once_then(lambda n: (1, 'API rate limit exceeded for user ID 3159389.'))
    monkeypatch.setattr(d, "_gh_once", once)
    monkeypatch.setattr(d, "wait_github_refill", lambda *a, **k: False)
    rc, out = d.gh(["api", "repos/jsboige/CoursIA/pulls"])
    assert rc != 0
    assert len(seen) == 1


# --- a call that outlives its budget (ms#2509 review, point 2) -------------------------------

def test_a_gh_call_that_outlives_its_budget_raises_its_own_timeout(monkeypatch):
    def run(argv, **kw):
        raise subprocess.TimeoutExpired(argv, kw["timeout"])
    monkeypatch.setattr(d.subprocess, "run", run)
    with pytest.raises(d.GhTimeout) as e:
        d._gh_once(PR_CREATE, timeout=120)
    assert isinstance(e.value, subprocess.TimeoutExpired)   # the catchers of that class still catch it
    assert e.value.timeout == 120
    assert e.value.call == "api repos/jsboige/CoursIA/pulls"   # the title and the body file stay out


def test_a_timed_out_call_is_never_replayed(monkeypatch):
    """Its request may have reached GitHub and only the answer be late: the same call
    again would be the duplicate write."""
    seen = []

    def once(args, token=None, timeout=60):
        seen.append(args)
        raise d.GhTimeout(args, timeout)
    monkeypatch.setattr(d, "_gh_once", once)
    monkeypatch.setattr(d.time, "sleep", lambda s: pytest.fail("a timed-out call was replayed"))
    with pytest.raises(d.GhTimeout):
        d.gh(PR_CREATE, timeout=120)
    assert len(seen) == 1


def test_the_run_ends_deferred_by_github_timeout_not_crashed(tmp_path, monkeypatch, capsys):
    """The whole driver entry point on a run whose PR creation outlived its 120 s. The
    verdict is a deferral the scheduler knows (ordinary backoff, claim kept): before, the
    TimeoutExpired escaped as `crashed:TimeoutExpired`, a run failure."""
    async def boom(args, rec):
        rec["stages"] = {"claim_check": {"verdict": "clear"}, "issue": {"state": "open"},
                         "claim_reservation": {"ok": True}, "worktree": {"path": "wt"}}
        rec["stage5_steps"] = [{"name": n, "elapsed_s": 1.0} for n in (
            "authentication", "source_drift_and_base", "branch_and_notebook", "integration",
            "integration_commit", "repo_guards", "pre_push_checks", "push")]
        raise d.GhTimeout(PR_CREATE, 120)
    monkeypatch.setattr(d, "run", boom)
    monkeypatch.setattr(d, "engine_tokens", lambda: {})          # no probe of a seat's engine
    monkeypatch.setattr(d, "SK_CONFIG", tmp_path / "sk_agent_config.json")   # no seat .env is read
    out_dir = tmp_path / "run"
    out_dir.mkdir()
    monkeypatch.setattr(sys, "argv", [
        "nb_coder_driver.py", "--issue", "35254", "--notebook", "Series/GROTH-07.ipynb",
        "--max-stage", "0",            # git-only: no MCP wiring is looked for
        "--repo", str(tmp_path), "--out-dir", str(out_dir)])
    assert d.main() == 1
    rec = json.loads((out_dir / "issue-35254.json").read_text(encoding="utf-8"))
    assert rec["verdict"] == "deferred-by-github-timeout" == d.GITHUB_TIMEOUT_VERDICT
    assert rec["verdict"].startswith("deferred-by-")
    assert "crash" not in rec and "last_content_verdict" not in rec
    assert rec["gh_timeout"]["call"] == "api repos/jsboige/CoursIA/pulls"
    assert rec["gh_timeout"]["timeout_s"] == 120
    assert rec["gh_timeout"]["stages"] == ["claim_check", "claim_reservation", "issue", "worktree"]
    assert rec["gh_timeout"]["stage5_steps"][-2:] == ["pre_push_checks", "push"]
    assert "boom" in rec["gh_timeout"]["traceback_tail"]          # the frame that raised
    assert "GROTH-07" not in json.dumps(rec["gh_timeout"])         # the write's title stays out
    last = [ln for ln in capsys.readouterr().out.splitlines() if ln.strip()][-1]
    assert json.loads(last)["verdict"] == "deferred-by-github-timeout"   # the line a scheduler reads


def test_the_scheduler_defers_on_that_verdict():
    """The invariant the two modules share: one name, and it is in the registry a deferral
    is recognised by -- else the scheduler reads it as a run failure and releases the claim."""
    S = _load("nb_coder_scheduler")
    assert S.GITHUB_TIMEOUT_VERDICT == d.GITHUB_TIMEOUT_VERDICT
    assert d.GITHUB_TIMEOUT_VERDICT in S.DEFERRED_VERDICT_PREFIXES
    assert S.deferred_verdict(d.GITHUB_TIMEOUT_VERDICT) == d.GITHUB_TIMEOUT_VERDICT
    assert S.github_reset_wait(d.GITHUB_TIMEOUT_VERDICT, 0.0) is None   # no bucket to wait for
