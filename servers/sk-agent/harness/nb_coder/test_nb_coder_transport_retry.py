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
"""
import importlib.util
from pathlib import Path

_spec = importlib.util.spec_from_file_location(
    "nb_coder_driver",
    Path(__file__).resolve().parent / "nb_coder_driver.py")
d = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(d)


HANDSHAKE = ('pr create (as jsboige): Post "https://api.github.com/repos/jsboige/CoursIA/pulls": '
             'net/http: TLS handshake timeout')
DIAL = 'Post "https://api.github.com/repos/jsboige/CoursIA/pulls": dial tcp 140.82.121.4:443: i/o timeout'


def test_the_measured_failures_are_recognised():
    assert d.github_transport_failed(HANDSHAKE)
    assert d.github_transport_failed(DIAL)
    assert d.github_transport_failed("dial tcp: lookup api.github.com: no such host")
    assert d.github_transport_failed("connect: connection refused")


def test_a_failure_that_may_have_reached_the_server_is_not_replayed():
    """These can arrive after GitHub read the request: replaying them could open the PR twice."""
    assert not d.github_transport_failed("read: connection reset by peer")
    assert not d.github_transport_failed("EOF")
    assert not d.github_transport_failed("HTTP 422: Validation Failed")
    assert not d.github_transport_failed("Not Found")
    assert not d.github_transport_failed("")


def test_a_transport_failure_is_repeated_until_it_answers(monkeypatch):
    """The PR creation of #35254: one handshake timeout, then the answer."""
    seen = []

    def once(args, token=None, timeout=60):
        seen.append(args)
        if len(seen) == 1:
            return 1, HANDSHAKE
        return 0, '{"number": 35297}'
    monkeypatch.setattr(d, "_gh_once", once)
    monkeypatch.setattr(d.time, "sleep", lambda s: None)
    rc, out = d.gh(["api", "repos/jsboige/CoursIA/pulls"])
    assert rc == 0 and '"number": 35297' in out
    assert len(seen) == 2


def test_the_retry_is_bounded_and_the_failure_is_reported(monkeypatch):
    """A network that stays down must not spin: the grain gets its verdict, not a hang."""
    seen = []

    def once(args, token=None, timeout=60):
        seen.append(args)
        return 1, HANDSHAKE
    monkeypatch.setattr(d, "_gh_once", once)
    monkeypatch.setattr(d.time, "sleep", lambda s: None)
    rc, out = d.gh(["api", "repos/jsboige/CoursIA/pulls"])
    assert rc != 0 and "TLS handshake timeout" in out
    assert len(seen) == d.GH_TRANSPORT_RETRIES + 1


def test_a_refusal_of_github_is_not_treated_as_a_transport_failure(monkeypatch):
    """A drained bucket is GitHub's own answer: it must go through the refill path, not the
    transport retry (which would burn the bucket again without waiting)."""
    seen = []

    def once(args, token=None, timeout=60):
        seen.append(args)
        return 1, 'API rate limit exceeded for user ID 3159389.'
    monkeypatch.setattr(d, "_gh_once", once)
    monkeypatch.setattr(d, "wait_github_refill", lambda *a, **k: False)
    rc, out = d.gh(["api", "repos/jsboige/CoursIA/pulls"])
    assert rc != 0
    assert len(seen) == 1
