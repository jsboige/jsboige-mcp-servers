# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Copied verbatim from jsboige/vllm @ 7a09e1caec22441d9402ab25a222206c8905bfe1
# original path: myia_vllm/scripts/adoption/nb_coder/test_nb_coder_claim.py
# Source of truth is THIS tree since the 22/11 cutover (#4781): fix bugs here. The
# jsboige/vllm copy is frozen at the SHA above: never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""Regression pins for the #466 fixes: scoped claim check + kernel working_dir.

Two measured defects (jsboige/vllm#466, cycle 17/11 00:4xZ):
- `check_claim()` called check_lane_claim.py WITHOUT `--paths`, so the guard answered
  NOT_SCOPED (rc=2) whenever any PR touched the issue but none named this notebook —
  and the driver let rc=2 pass where a scoped check says BLOCKED. Measured on
  CoursIA#27018 vs PR #27025 (po-2023, 21:29Z): scoped = rc=1, unscoped = rc=2.
- The execution kernel started with no `working_dir`, inheriting the MCP server's cwd
  (the out-dir); CoursIA#27021 lost 5 cells on `import ict` — the ICT package sits
  next to the SOURCE notebook in the worktree.

Skipped when `mcp` is not importable (the driver imports the MCP client at load).
"""
import asyncio
import sys
from pathlib import Path

import pytest

pytest.importorskip("mcp")

sys.path.insert(0, str(Path(__file__).resolve().parent))
import nb_coder_driver as nbcd  # noqa: E402


def test_check_claim_scopes_to_the_notebook(monkeypatch, tmp_path):
    """The guard must receive --paths <notebook>: unscoped, rc=2 masquerades as clear."""
    seen = {}

    def fake_run(argv, **kw):
        seen["argv"] = argv
        class P:
            returncode = 0
            stdout = "CLEAR"
            stderr = ""
        return P()

    monkeypatch.setattr(nbcd.subprocess, "run", fake_run)
    guard = tmp_path / "scripts" / "check_lane_claim.py"
    guard.parent.mkdir(exist_ok=True)
    guard.write_text("# stub", encoding="utf-8")
    out = nbcd.check_claim(tmp_path, 27018, "myia-ai-01:vllm", "19451-ICT/ICT-18b/nb.ipynb")
    assert seen["argv"][seen["argv"].index("--paths") + 1] == "19451-ICT/ICT-18b/nb.ipynb"
    assert out["rc"] == 0 and out["ok"] is True


def test_claim_verdict_is_fail_closed():
    v = nbcd.claim_verdict
    assert v({"rc": 1}) == "refused-claim-held-by-another-lane"
    # rc=2 passed through before #466 — now it refuses
    assert v({"rc": 2}) == "refused-claim-check-not-scoped"
    # absent guard used to KeyError mid-run; now a crash-free refusal
    assert v({"ok": None, "error": "check_lane_claim.py absent"}) == "refused-claim-check-broken"
    assert v({"rc": 0}) is None


# The guard's wording (CoursIA scripts/check_lane_claim.py, consumer-side qualification).
_RELACHEE_LINE = ("[QUALIFICATION] RELACHEE : rendue par myia-po-2028:claudish il y a 0.1 j "
                  "(< 7 j) : lire son motif -- grain non qualifie : ni reclame, ni edite "
                  "(la qualification est prealable a l'action).")


def test_rc1_qualification_is_not_a_cross_lane_collision():
    """22/11 salvage: our own recent [RELEASED] exits 1 through the QUALIFICATION leg;
    the driver used to report it as a claim held by another lane."""
    v = nbcd.claim_verdict
    # stderr only -> `out` carries it (the guard returns before printing any JSON)
    assert v({"rc": 1, "out": _RELACHEE_LINE}) == "refused-claim-not-qualified:RELACHEE"
    # stdout present -> stderr rides in `warnings`
    assert v({"rc": 1, "out": "{}", "warnings": _RELACHEE_LINE}) == \
        "refused-claim-not-qualified:RELACHEE"
    assert v({"rc": 1, "out": "[QUALIFICATION] GEL : gel mainteneur"}) == \
        "refused-claim-not-qualified:GEL"
    # no qualification line -> still a live collision
    assert v({"rc": 1, "out": "BLOCKED: [CLAIMED] lane myia-po-2023:CoursIA"}) == \
        "refused-claim-held-by-another-lane"
    # the code is only read on rc=1: rc=0 stays clear even if the text mentions it
    assert v({"rc": 0, "out": _RELACHEE_LINE}) is None


def test_not_qualified_never_stops_a_run_midway():
    """A qualification refusal is not a live collision: the mid-run probe must not
    throw away an engine run on it."""
    assert "refused-claim-not-qualified:RELACHEE" not in nbcd.MIDRUN_COLLISIONS


def test_guard_result_keeps_the_qualification_line(tmp_path):
    from types import SimpleNamespace
    p = SimpleNamespace(returncode=1, stdout="", stderr=_RELACHEE_LINE + "\n")
    cc = nbcd._guard_result(p, "MyIA.AI.Notebooks/x.ipynb")
    assert nbcd.claim_verdict(cc) == "refused-claim-not-qualified:RELACHEE"


# --- 03/12: a GitHub outage is not a claim verdict ----------------------------
# Measured 07:51 -> 09:10Z on CoursIA#29799, #29803, #29808 and #29805: `gh api graphql`
# answered HTTP 502 for a few minutes, the guard could not read its open-PR legs and
# answered its fail-closed rc=2 -- "l'absence de mesure", in its own words (#28869).
# The driver read that as a scope problem (`refused-claim-check-not-scoped`): four
# grains burned, two of them [RELEASED], for a GitHub outage. The lines below are the
# real guard's, captured by an offline run of scripts/check_lane_claim.py: its stderr
# was 1 776 chars, `gh: HTTP 502` at offsets 96 and 422.
_OUTAGE = "gh api graphql failed (exit 1): gh: HTTP 502 (https://api.github.com/graphql)"
_WARN_PR_LEG = (
    "WARN: la jambe PR-ouverte n'a pas pu tourner sur `--paths` (gh api graphql failed "
    "(exit 1): gh: HTTP 502 (https://api.github.com/graphql)) : ce CLEAR ne dit rien "
    "des PRs OUVERTES touchant ces chemins. Verifier a la main avec "
    "`check_lane_claim.py --lane myia-ai-01:vllm --paths ...` (sans numero d'issue) "
    "avant d'editer (cf. #16570).")
_WARN_IMPLICIT = (
    "WARN: la jambe IMPLICIT (#14300) n'a pas pu tourner (gh api graphql failed "
    "(exit 1): gh: HTTP 502 (https://api.github.com/graphql)) : le verdict ci-dessous "
    "ne dit rien des PRs OUVERTES d'une autre lane referencant ce grain. Verifier a la "
    "main avec `gh pr list --state open --search \"<N>\"` avant d'editer.")
_WARN_GLOB = ('WARN: glob sans correspondance : "MyIA.AI.Notebooks/GenAI/Texte/'
              '13c_Agent_Gouvernance-CSharp.ipynb" (lane myia-ai-01:vllm)')
_SCOPE_DEAD_GLOB = (
    "SCOPE_DEAD_GLOB: your declared scope contains globs that match zero tracked files "
    "in this repo: 'MyIA.AI.Notebooks/GenAI/Texte/13c_Agent_Gouvernance-CSharp.ipynb'. "
    "The live globs (if any) continue to carry disjointness. Those are syntactically "
    "valid -- read as a CREATION scope (#12862): the paths are expected not to exist "
    "yet. The verdict below clears if no lane blocks.")
_SCOPE_ZERO_COVERAGE = (
    "SCOPE_ZERO_COVERAGE: your declared claim scope "
    "['MyIA.AI.Notebooks/GenAI/Texte/13c_Agent_Gouvernance-CSharp.ipynb'] matches zero "
    "tracked files in the repo. The claim is recorded, but the lock is empty -- reissue "
    "with valid globs.")
_IMPLICIT_UNMEASURED = (
    "IMPLICIT_UNMEASURED: la jambe IMPLICIT (#14300) a ete demandee sur #29799 et n'a "
    "pas pu tourner : l'organe ne dit rien des PRs OUVERTES d'une autre lane qui "
    "referencent ce grain, et ne rend donc PAS CLEAR (#28869). Le WARN ci-dessus nomme "
    "la cause (slug `GH_REPO`, `gh` joignable) ; la corriger et relancer. `exit 2` : "
    "l'appelant branche sur l'absence de mesure, sans la lire comme un BLOCKED d'une "
    "autre lane.")
# The guard's other rc=2: the call SUCCEEDED but its answer covers nothing (#21742).
# Not an outage -- the refusal must stand.
_WARN_NOT_TRANSIENT = (
    "WARN: la jambe IMPLICIT (#14300) n'a pas pu tourner (depot introuvable dans la "
    "reponse GraphQL: jsboige/CoursIA) : le verdict ci-dessous ne dit rien des PRs "
    "OUVERTES d'une autre lane referencant ce grain.")


def test_a_github_outage_on_the_claim_guard_defers_instead_of_refusing():
    v = nbcd.claim_verdict
    deferred = nbcd.CLAIM_GUARD_TRANSIENT_VERDICT
    assert deferred == "deferred-by-claim-guard-transient"
    assert v({"rc": 2, "out": "{}", "warnings": "\n".join(
        [_WARN_PR_LEG, _WARN_IMPLICIT, _IMPLICIT_UNMEASURED])}) == deferred
    # stderr only (no stdout): the cause rides in `out`
    assert v({"rc": 2, "out": _WARN_PR_LEG}) == deferred
    # the guard's bounded GraphQL call expiring is the same outage
    assert v({"rc": 2, "out": "la jambe IMPLICIT (#14300) n'a pas pu tourner "
              "(delai de l'appel GraphQL depasse (60s))"}) == deferred
    assert v({"rc": 2, "out": "gh repo view timed out after 60s"}) == deferred
    # a deferred probe never stops a run midway: it is not a collision
    assert deferred not in nbcd.MIDRUN_COLLISIONS


def test_the_residual_github_wordings_defer_and_the_bucket_is_read(monkeypatch):
    """The three wordings the 03/12 fix left out (review, 05/12): GraphQL's own
    `RATE_LIMITED` error, a non-JSON payload, and a DNS/TCP failure. All three are
    GitHub's side, so none is a verdict on the claim."""
    v = nbcd.claim_verdict
    # the GraphQL bucket draining is a wait WITH its own reset, not the core one's
    seen = []
    monkeypatch.setattr(nbcd, "github_reset",
                        lambda bucket="core", token=None: seen.append(bucket) or 1795237229)
    rate = v({"rc": 2, "out": 'GraphQL a retourne des erreurs: [{"type":"RATE_LIMITED"}]'})
    assert rate == "deferred-by-github-rate-limit:reset=1795237229"
    assert seen == ["graphql"]
    assert nbcd.github_rate_bucket('issue fetch failed rc=1: {"message": '
                                   '"API rate limit exceeded for user ID 3159389."}') == "core"
    assert nbcd.github_rate_bucket('gh api graphql returned non-JSON: Rate limit exceeded') \
        == "graphql"
    # transport failures that carry no rate limit: the ordinary backoff
    assert v({"rc": 2, "out": "gh api graphql returned non-JSON: <html>502</html>"}) == \
        nbcd.CLAIM_GUARD_TRANSIENT_VERDICT
    assert v({"rc": 2, "out": "gh repo view failed (exit 1): Get "
              '"https://api.github.com/graphql": dial tcp: lookup api.github.com: '
              'no such host'}) == nbcd.CLAIM_GUARD_TRANSIENT_VERDICT
    # the reservation carries the same wait on both legs, reset included
    clear = {"rc": 0, "ok": True}
    assert nbcd.claim_reservation_verdict(
        {"rc": 2, "out": 'GraphQL a retourne des erreurs: [{"type":"RATE_LIMITED"}]'},
        clear) == "deferred-by-github-rate-limit:reset=1795237229"
    assert nbcd.claim_reservation_verdict(clear, {"rc": 2, "out": "gh repo view failed "
                                                  "(exit 1): dial tcp: lookup api.github.com: "
                                                  "no such host"}) == \
        nbcd.CLAIM_GUARD_TRANSIENT_VERDICT


def test_the_outage_cause_survives_the_guard_capture():
    """The cause sits at the HEAD of the guard's stderr and its verdict at the tail.
    The capture kept the tail alone (600 chars) and cut the cause off before
    claim_verdict ran -- measured on the real guard under a 502: 1 776 chars of
    stderr, `gh: HTTP 502` at offsets 96 and 422, both gone from the tail slice,
    and the grain refused with a verdict that named nothing."""
    from types import SimpleNamespace
    # the real guard's stderr, line for line (its length is the capture's)
    stderr = "\n".join([_WARN_PR_LEG, _WARN_IMPLICIT, _WARN_GLOB, _SCOPE_DEAD_GLOB,
                        _SCOPE_ZERO_COVERAGE, "", _IMPLICIT_UNMEASURED])
    assert len(stderr) == 1775 and stderr.find("HTTP 502") == 96
    assert _OUTAGE not in stderr[-600:]                      # what the old slice kept
    p = SimpleNamespace(returncode=2, stdout='{"implicit_occupation_measured": false}',
                        stderr=stderr + "\n")
    cc = nbcd._guard_result(p, "MyIA.AI.Notebooks/x.ipynb")
    assert _OUTAGE in cc["warnings"] and _IMPLICIT_UNMEASURED in cc["warnings"]
    assert nbcd.claim_verdict(cc) == nbcd.CLAIM_GUARD_TRANSIENT_VERDICT
    # the head was added, the tail is kept: a long stderr still ends in its last line
    long_err = "\n".join(["WARN: " + "y" * 300 for _ in range(10)] + [_RELACHEE_LINE])
    p = SimpleNamespace(returncode=1, stdout="{}", stderr=long_err + "\n")
    assert nbcd.claim_verdict(nbcd._guard_result(p, "x.ipynb")) == \
        "refused-claim-not-qualified:RELACHEE"


def test_rc2_that_names_no_outage_still_refuses():
    """Fail-closed stands: only a failure on GitHub's side is a wait."""
    v = nbcd.claim_verdict
    assert v({"rc": 2}) == "refused-claim-check-not-scoped"
    assert v({"rc": 2, "out": "NOT_SCOPED: this call did not pass `--paths`"}) == \
        "refused-claim-check-not-scoped"
    assert v({"rc": 2, "out": _WARN_NOT_TRANSIENT}) == "refused-claim-check-not-scoped"
    # a dead credential names itself: an operator problem, never a deferral loop
    assert v({"rc": 2, "out": "gh api graphql failed (exit 1): gh: Bad credentials "
              "(HTTP 401)"}) == "refused-claim-check-not-scoped"
    # the outage is read on rc=2 only: a clear check stays clear
    assert v({"rc": 0, "warnings": _WARN_PR_LEG}) is None
    # ... and a real collision (rc=1) stays a collision, whatever else its output says
    assert v({"rc": 1, "warnings": _WARN_PR_LEG}) == "refused-claim-held-by-another-lane"


def test_the_reservation_defers_on_an_outage_at_the_post_and_the_re_read():
    deferred = nbcd.CLAIM_GUARD_TRANSIENT_VERDICT
    outage = {"rc": 2, "out": "{}", "warnings": _WARN_PR_LEG}
    clear = {"rc": 0, "ok": True}
    assert nbcd.claim_reservation_verdict(outage, {"rc": None}) == deferred
    assert nbcd.claim_reservation_verdict(clear, outage) == deferred
    # a real collision is refused as before, at either leg
    blocked = {"rc": 1, "out": "BLOCKED: another lane holds an active claim"}
    assert nbcd.claim_reservation_verdict(blocked, clear) == "refused-claim-post-failed"
    assert nbcd.claim_reservation_verdict(clear, blocked) == "refused-claim-not-verified"


def test_start_kernel_sends_working_dir(monkeypatch, tmp_path):
    """#27021: the kernel cwd must be the source notebook's directory, not the out-dir."""
    captured = {}

    async def fake_pm_call(pm, tool, payload, read_timeout_s=None):
        captured["tool"] = tool
        captured["payload"] = payload
        return {"kernel_id": "k-466"}

    monkeypatch.setattr(nbcd, "pm_call", fake_pm_call)
    kid = asyncio.run(nbcd.start_kernel(None, "python3", tmp_path))
    assert kid == "k-466"
    assert captured["tool"] == "manage_kernel"
    assert captured["payload"]["working_dir"] == str(tmp_path)


# ---- reservation gate (#4781 follow-up): admission before any spend ------------
# The two-client witness below models the AUTHORITATIVE guard's documented
# check-then-post semantics over a Manager-shared state. It pins the DRIVER's
# admission contract: AT MOST one start under contention -- exactly one when the
# post leg serializes, ZERO (plus two leaked claim comments) when both posts
# interleave and succeed, zero on a failed post. It is NOT a proof of atomicity
# on GitHub and claims none -- see reserve_claim's docstring.

def _post_claim_argv_seen(monkeypatch, tmp_path, rc, out):
    from types import SimpleNamespace
    seen = {}

    def fake_run(argv, **kw):
        seen["argv"] = argv
        return SimpleNamespace(returncode=rc, stdout=out, stderr="")

    monkeypatch.setattr(nbcd.subprocess, "run", fake_run)
    guard = tmp_path / "scripts" / "check_lane_claim.py"
    guard.parent.mkdir(exist_ok=True)
    guard.write_text("# stub", encoding="utf-8")
    return seen


def test_post_claim_scopes_the_write_to_the_notebook(monkeypatch, tmp_path):
    """The WRITE must carry --paths too: an unscoped marker is a claim on nothing."""
    seen = _post_claim_argv_seen(monkeypatch, tmp_path, 0, "posted")
    out = nbcd.post_claim(tmp_path, 27018, "lane:a", "witness",
                          "19451-ICT/ICT-18b/nb.ipynb")
    argv = seen["argv"]
    assert argv[argv.index("--paths") + 1] == "19451-ICT/ICT-18b/nb.ipynb"
    assert argv[argv.index("--claim") + 1] == "witness"
    assert out["rc"] == 0


def test_reserve_refuses_when_the_guard_refuses_to_post(monkeypatch, tmp_path):
    """rc!=0 from the post leg refuses BEFORE a second read -- nothing was acquired."""
    _post_claim_argv_seen(monkeypatch, tmp_path, 1, "BLOCKED")
    checks = {"n": 0}

    def counting_check(*a):
        checks["n"] += 1
        return {"rc": 0, "ok": True}

    monkeypatch.setattr(nbcd, "check_claim", counting_check)
    res = nbcd.reserve_claim(tmp_path, 42, "lane:a", "witness", "N.ipynb")
    assert res["verdict"] == "refused-claim-post-failed"
    assert checks["n"] == 1, "a refused post must not pay a verify read"


def test_reserve_refuses_when_the_post_write_recheck_cannot_confirm(monkeypatch, tmp_path):
    """The race window: post says 0 but the fresh re-read sees another lane's claim."""
    _post_claim_argv_seen(monkeypatch, tmp_path, 0, "posted")
    reads = iter([{"rc": 0, "ok": True},   # pre-check: clear
                  {"rc": 1, "ok": False}])  # re-read: someone else landed first

    monkeypatch.setattr(nbcd, "check_claim", lambda *a: next(reads))
    res = nbcd.reserve_claim(tmp_path, 42, "lane:a", "witness", "N.ipynb")
    assert res["verdict"] == "refused-claim-not-verified"


def test_reserve_admits_exactly_the_clear_post_verified_path(monkeypatch, tmp_path):
    _post_claim_argv_seen(monkeypatch, tmp_path, 0, "posted")
    monkeypatch.setattr(nbcd, "check_claim", lambda *a: {"rc": 0, "ok": True})
    res = nbcd.reserve_claim(tmp_path, 42, "lane:a", "witness", "N.ipynb")
    assert res["verdict"] is None
    assert res["posted"]["rc"] == 0 and res["verified"]["rc"] == 0


def _witness_child(idx, lane, nb, ready, gate, owner, comments, lock, queue,
                   fail_post, interleave=False, posted=None, verify_gate=None):
    """One admission client. The pre-check signals `ready`, then WAITS on `gate`:
    the adversary's claim can land in the window AFTER this client's pre-check --
    exactly the race the re-read must catch. Never two bare CLEAR pre-checks.

    ``interleave`` models the REAL guard's non-atomic post: both clients' posts
    succeed (each lands its own comment), and BOTH re-reads only start once the
    two posts are in -- the worst case the serialized leg cannot show.
    """
    checks = {"n": 0}

    def fake_check(repo, n, l, nb_arg):
        checks["n"] += 1
        first = checks["n"] == 1
        with lock:
            held = owner.get(nb_arg)
        if first:
            ready.set()
            gate.wait(30)
            if held and held != l:
                return {"rc": 1, "ok": False, "out": "held by another lane"}
            return {"rc": 0, "ok": True, "out": "CLEAR"}
        if interleave:
            verify_gate.wait(30)
            with lock:
                foreign = any(l2 != l for _, l2, n2 in list(comments)
                              if n2 == nb_arg)
            if foreign:
                return {"rc": 1, "ok": False, "out": "another lane's marker"}
            return {"rc": 0, "ok": True, "out": "CLEAR"}
        if held and held != l:
            return {"rc": 1, "ok": False, "out": "held by another lane"}
        return {"rc": 0, "ok": True, "out": "CLEAR"}

    def fake_post(repo, n, l, intention, nb_arg):
        with lock:
            if fail_post:
                return {"rc": 2, "out": "post failed"}
            if interleave:
                # No check-and-write serialization: this post lands unconditionally,
                # exactly two sequential successful posts on the real guard.
                comments.append((idx, l, nb_arg))
                owner[nb_arg] = l
            else:
                held = owner.get(nb_arg)
                if held and held != l:
                    return {"rc": 1, "out": "BLOCKED at write time"}
                owner[nb_arg] = l
                comments.append((idx, l, nb_arg))
        if interleave:
            posted.set()
            verify_gate.wait(30)
        return {"rc": 0, "out": "posted"}

    nbcd.check_claim = fake_check
    nbcd.post_claim = fake_post
    r = nbcd.reserve_claim(Path("repo"), 42, lane, "witness", nb)
    queue.put({"idx": idx, "lane": lane, "nb": nb,
               "admitted": r["verdict"] is None, "verdict": r["verdict"]})


def _run_witness(lanes, notebooks, fail_post=(), interleave=False):
    import multiprocessing as mp
    ctx = mp.get_context("spawn")
    mgr = ctx.Manager()
    owner, comments, lock, queue = mgr.dict(), mgr.list(), mgr.Lock(), mgr.Queue()
    gate, verify_gate = mgr.Event(), mgr.Event()
    procs, readies, posteds = [], [], []
    for i, (lane, nb) in enumerate(zip(lanes, notebooks)):
        ready, posted = mgr.Event(), mgr.Event()
        readies.append(ready)
        posteds.append(posted)
        procs.append(ctx.Process(
            target=_witness_child,
            args=(i, lane, nb, ready, gate, owner, comments, lock, queue,
                  i in fail_post),
            kwargs={"interleave": interleave, "posted": posted,
                    "verify_gate": verify_gate},
            daemon=True))
        procs[-1].start()
    try:
        assert all(e.wait(60) for e in readies), "a child never reached its pre-check"
        gate.set()
        if interleave:
            assert all(e.wait(60) for e in posteds), "a child never posted"
            verify_gate.set()
        results = [queue.get(timeout=60) for _ in procs]
        for p in procs:
            p.join(30)
        return results, list(comments)
    finally:
        for p in procs:
            if p.is_alive():
                p.terminate()


def test_two_clients_same_notebook_serialized_post_admits_exactly_one():
    """Serialized post leg: both pre-checks ran CLEAR, the adversary claim landed in
    the window, and exactly ONE client starts; the loser refuses at the post leg,
    before any worktree or model spend."""
    results, comments = _run_witness(
        ["lane:a", "lane:b"], ["Series/N.ipynb", "Series/N.ipynb"])
    assert sorted(r["admitted"] for r in results) == [False, True]
    loser = next(r for r in results if not r["admitted"])
    assert loser["verdict"] == "refused-claim-post-failed"
    assert len(comments) == 1, "the losing client must not leave a comment behind"


def test_two_interleaved_posts_both_leak_claims_but_admit_zero():
    """The REAL guard's worst case (review ms#1812 finding 2): check-and-post is not
    serialized, so two clients can BOTH post a [CLAIMED] comment. Safety is then
    'at most one start, possibly zero' -- both re-reads see the other lane's marker
    and both refuse. The two leaked comments are the accepted cost, asserted here."""
    results, comments = _run_witness(
        ["lane:a", "lane:b"], ["Series/N.ipynb", "Series/N.ipynb"],
        interleave=True)
    assert not any(r["admitted"] for r in results)
    assert all(r["verdict"] == "refused-claim-not-verified" for r in results)
    assert len(comments) == 2, "both posts landed -- the leak the contract names"


def test_two_clients_disjoint_notebooks_both_admit():
    """Disjoint scopes are not contention: both clients start, two comments."""
    results, comments = _run_witness(
        ["lane:a", "lane:b"], ["Series/A.ipynb", "Series/B.ipynb"])
    assert all(r["admitted"] for r in results)
    assert len(comments) == 2


def test_a_failed_post_write_admits_no_one():
    """Acquisition failure = zero starts, zero comments -- not a degraded start."""
    results, comments = _run_witness(
        ["lane:a", "lane:b"], ["Series/N.ipynb", "Series/N.ipynb"],
        fail_post=(0, 1))
    assert not any(r["admitted"] for r in results)
    assert all(r["verdict"] == "refused-claim-post-failed" for r in results)
    assert comments == []


def test_post_success_with_no_observable_claim_pins_the_narrowed_contract(
        monkeypatch, tmp_path):
    """Review ms#1812 explicit limit: the re-read proves scope-level CLEAR, never
    marker ownership. A post returning 0 while the re-read observes ZERO claim
    comments is ADMITTED -- admission requires no FOREIGN marker, not the presence
    of our own. The real guard makes this state unreachable (it count-verifies its
    write before returning 0); this witness pins the driver-side boundary so a
    future divergence of that guard guarantee surfaces here, not silently."""
    _post_claim_argv_seen(monkeypatch, tmp_path, 0, "posted")
    monkeypatch.setattr(nbcd, "check_claim", lambda *a: {"rc": 0, "ok": True})
    monkeypatch.setattr(nbcd, "post_claim", lambda *a: {"rc": 0, "out": "posted"})
    res = nbcd.reserve_claim(tmp_path, 42, "lane:a", "witness", "N.ipynb")
    assert res["verdict"] is None
    assert res["posted"]["rc"] == 0 and res["verified"]["rc"] == 0


def test_run_gates_worktree_on_a_refused_reservation(monkeypatch, tmp_path):
    """A refused reservation must return BEFORE prepare_worktree: no worktree, no model."""
    from types import SimpleNamespace
    import asyncio
    import subprocess
    rec = {"stages": {}, "calls": []}
    args = SimpleNamespace(out_dir=str(tmp_path), repo="D:/repo", issue=27106,
                           notebook="Series\\N.ipynb", source_nb=None,
                           allow_foreign_origin=False, lane="lane:a", claim=True,
                           intention="witness", conventions="", max_stage=0,
                           worktree=str(tmp_path / "wt"), fresh_worktree=False)
    monkeypatch.setattr(nbcd, "app_token", lambda repo: "")
    monkeypatch.setattr(nbcd, "read_conventions", lambda p: "")
    monkeypatch.setattr(nbcd, "check_claim", lambda *a: {"rc": 0, "ok": True})
    monkeypatch.setattr(nbcd, "fetch_issue", lambda *a: {
        "title": "N", "state": "open", "labels": [], "body": ""})
    monkeypatch.setattr(nbcd, "reserve_claim", lambda *a: {
        "before": None, "posted": {"rc": 1}, "verified": None,
        "verdict": "refused-claim-post-failed"})
    monkeypatch.setattr(nbcd, "prepare_worktree", lambda *a: (_ for _ in ()).throw(
        AssertionError("a refused run must not prepare or mutate a worktree")))
    monkeypatch.setattr(nbcd.subprocess, "run", lambda *a, **kw:
                        SimpleNamespace(stdout="https://github.com/jsboige/CoursIA.git\n"))
    got = asyncio.run(nbcd.run(args, rec))
    assert got["verdict"] == "refused-claim-post-failed"


def test_run_passes_the_normalized_notebook_to_the_reservation(monkeypatch, tmp_path):
    """A Windows backslash CLI path must reach the claim scope POSIX-normalized,
    and an admitted reservation allows exactly one worktree preparation."""
    from types import SimpleNamespace
    import asyncio
    import subprocess
    seen = {}
    rec = {"stages": {}, "calls": []}
    args = SimpleNamespace(out_dir=str(tmp_path), repo="D:/repo", issue=27106,
                           notebook="Series\\N.ipynb", source_nb=None,
                           allow_foreign_origin=False, lane="lane:a", claim=True,
                           intention="witness", conventions="", max_stage=0,
                           worktree=str(tmp_path / "wt"), fresh_worktree=False)
    monkeypatch.setattr(nbcd, "app_token", lambda repo: "")
    monkeypatch.setattr(nbcd, "read_conventions", lambda p: "")
    monkeypatch.setattr(nbcd, "check_claim", lambda *a: {"rc": 0, "ok": True})
    monkeypatch.setattr(nbcd, "fetch_issue", lambda *a: {
        "title": "N", "state": "open", "labels": [], "body": ""})

    def fake_reserve(repo, n, lane, intention, nb):
        seen["notebook"] = nb
        return {"before": None, "posted": {"rc": 0}, "verified": {"rc": 0},
                "verdict": None}

    def fake_wt(repo, dest, fresh):
        seen["wt_calls"] = seen.get("wt_calls", 0) + 1
        return {"path": str(tmp_path / "wt"), "reused": False, "head": "deadbee"}

    monkeypatch.setattr(nbcd, "reserve_claim", fake_reserve)
    monkeypatch.setattr(nbcd, "prepare_worktree", fake_wt)
    monkeypatch.setattr(nbcd.subprocess, "run", lambda *a, **kw:
                        SimpleNamespace(stdout="https://github.com/jsboige/CoursIA.git\n"))
    got = asyncio.run(nbcd.run(args, rec))
    assert seen["notebook"] == "Series/N.ipynb"
    assert seen["wt_calls"] == 1
    assert got["verdict"] == "stage0-only"


def test_a_spending_run_without_claim_refuses_before_worktree(monkeypatch, tmp_path):
    """Review ms#1812 finding 1: --max-stage >= 1 without --claim used to reach the
    worktree and the model on a bare pre-check. A spending run now requires an
    admitted reservation; no reservation -> durable refusal, zero spend."""
    from types import SimpleNamespace
    import asyncio
    import subprocess
    rec = {"stages": {}, "calls": []}
    args = SimpleNamespace(out_dir=str(tmp_path), repo="D:/repo", issue=27106,
                           notebook="Series/N.ipynb", source_nb=None,
                           allow_foreign_origin=False, lane="lane:a", claim=False,
                           intention="witness", conventions="", max_stage=5,
                           worktree=str(tmp_path / "wt"), fresh_worktree=False)
    monkeypatch.setattr(nbcd, "app_token", lambda repo: "")
    monkeypatch.setattr(nbcd, "read_conventions", lambda p: "")
    monkeypatch.setattr(nbcd, "check_claim", lambda *a: {"rc": 0, "ok": True})
    monkeypatch.setattr(nbcd, "fetch_issue", lambda *a: {
        "title": "N", "state": "open", "labels": [], "body": ""})
    monkeypatch.setattr(nbcd, "reserve_claim", lambda *a: (_ for _ in ()).throw(
        AssertionError("a no-claim run must not invent a reservation")))
    monkeypatch.setattr(nbcd, "prepare_worktree", lambda *a: (_ for _ in ()).throw(
        AssertionError("a refused run must not prepare or mutate a worktree")))
    monkeypatch.setattr(nbcd.subprocess, "run", lambda *a, **kw:
                        SimpleNamespace(stdout="https://github.com/jsboige/CoursIA.git\n"))
    got = asyncio.run(nbcd.run(args, rec))
    assert got["verdict"] == "refused-no-reservation"
    assert got["calls"] == []


def test_stage0_only_without_claim_stays_the_sanctioned_exception(monkeypatch, tmp_path):
    """--max-stage 0 is inspection only: it may run without a reservation and still
    must stop before any model stage."""
    from types import SimpleNamespace
    import asyncio
    import subprocess
    seen = {}
    rec = {"stages": {}, "calls": []}
    args = SimpleNamespace(out_dir=str(tmp_path), repo="D:/repo", issue=27106,
                           notebook="Series/N.ipynb", source_nb=None,
                           allow_foreign_origin=False, lane="lane:a", claim=False,
                           intention="witness", conventions="", max_stage=0,
                           worktree=str(tmp_path / "wt"), fresh_worktree=False)
    monkeypatch.setattr(nbcd, "app_token", lambda repo: "")
    monkeypatch.setattr(nbcd, "read_conventions", lambda p: "")
    monkeypatch.setattr(nbcd, "check_claim", lambda *a: {"rc": 0, "ok": True})
    monkeypatch.setattr(nbcd, "fetch_issue", lambda *a: {
        "title": "N", "state": "open", "labels": [], "body": ""})
    monkeypatch.setattr(nbcd, "prepare_worktree", lambda *a: (
        seen.setdefault("wt", True) and {"path": str(tmp_path / "wt"),
                                         "reused": False, "head": "deadbee"}))
    monkeypatch.setattr(nbcd.subprocess, "run", lambda *a, **kw:
                        SimpleNamespace(stdout="https://github.com/jsboige/CoursIA.git\n"))
    got = asyncio.run(nbcd.run(args, rec))
    assert seen.get("wt") is True
    assert got["verdict"] == "stage0-only"
    assert got["calls"] == []


# ---- rc=3 IMPLICIT on a lot issue (CoursIA#27133, 21/11 03:14Z) ------------------
MGS28 = "MyIA.AI.Notebooks/Search/Part4-Metaheuristics/MGS-vs-mealpy/MGS-28-BareBonesPSO-vs-Mealpy-Rust.ipynb"
SUDOKU05 = "MyIA.AI.Notebooks/Sudoku/Sudoku-05-PSO-Rust.ipynb"


def _guard_proc(rc, implicit, filler=0):
    import json as _json
    doc = {"issue": 27133, "my_lane": "myia-ai-01:vllm", "blocking_lanes": [],
           "delivered_claims": [{"paths": ["x" * 40] * filler}],
           "implicit_occupation": implicit}
    tail = "\nIMPLICIT: lane myia-po-2024:CoursIA a une PR ouverte (#27691) sans [CLAIMED] pose."

    class P:
        returncode = rc
        stdout = _json.dumps(doc, indent=2) + tail
        stderr = "WARN: enumeration incomplete"
    return P()


def _po2024(files):
    return [{"number": 27691, "lane": "myia-po-2024:CoursIA", "files": files,
             "created_at": "2026-11-21T02:26:34Z"}]


def test_disjoint_implicit_occupation_defers_instead_of_burning_the_grain():
    cc = nbcd._guard_result(_guard_proc(3, _po2024([SUDOKU05, "README.md"])), MGS28)
    assert cc["implicit"][0]["touches_notebook"] is False
    assert nbcd.claim_verdict(cc) == "deferred-by-claim-implicit-occupation:#27691"


def test_implicit_occupation_on_our_own_file_still_refuses():
    cc = nbcd._guard_result(_guard_proc(3, _po2024([MGS28])), MGS28)
    assert nbcd.claim_verdict(cc) == "refused-claim-implicit-occupation"


def test_unreadable_or_truncated_implicit_report_fails_closed():
    assert nbcd.claim_verdict({"rc": 3}) == "refused-claim-implicit-occupation"
    many = [f"f{i}.py" for i in range(100)]
    cc = nbcd._guard_result(_guard_proc(3, _po2024(many)), MGS28)
    assert cc["implicit"][0]["touches_notebook"] is True
    assert nbcd.claim_verdict(cc) == "refused-claim-implicit-occupation"


def test_recorded_output_keeps_the_verdict_line_past_2000_chars():
    """The old `[:2000]` cut the guard's verdict off: the refusal recorded no reason."""
    cc = nbcd._guard_result(_guard_proc(3, _po2024([SUDOKU05]), filler=80), MGS28)
    assert len(cc["out"]) <= 2100
    assert "IMPLICIT: lane myia-po-2024:CoursIA" in cc["out"]
    assert cc["warnings"].startswith("WARN")


def test_post_refused_by_implicit_leg_defers_without_unknown_residue():
    post = nbcd._guard_result(_guard_proc(3, _po2024([SUDOKU05])), MGS28)
    assert nbcd.claim_reservation_verdict(post, {"rc": None}) == (
        "deferred-by-claim-implicit-occupation:#27691")
    # a real collision at write time still refuses
    post = nbcd._guard_result(_guard_proc(3, _po2024([MGS28])), MGS28)
    assert nbcd.claim_reservation_verdict(post, {"rc": None}) == (
        "refused-claim-implicit-occupation")


def test_verify_seeing_an_older_disjoint_pr_defers():
    verify = nbcd._guard_result(_guard_proc(3, _po2024([SUDOKU05])), MGS28)
    assert nbcd.claim_reservation_verdict({"rc": 0}, verify) == (
        "deferred-by-claim-implicit-occupation:#27691")
    verify = nbcd._guard_result(_guard_proc(3, _po2024([MGS28])), MGS28)
    assert nbcd.claim_reservation_verdict({"rc": 0}, verify) == "refused-claim-not-verified"


# ---- per-issue reservation lock (CoursIA#27133, MGS-25 vs MGS-28, 21/11 02:08Z) ------
def test_reservation_lock_is_exclusive_and_released(tmp_path):
    with nbcd.issue_claim_lock(tmp_path, 27133) as a:
        assert a["held"] is True
        t = {"now": 0.0}
        with nbcd.issue_claim_lock(tmp_path, 27133, wait_s=30, poll_s=10,
                                   clock=lambda: t["now"],
                                   sleep=lambda s: t.__setitem__("now", t["now"] + s)) as b:
            # the sibling waits, then gives up without reserving
            assert b["held"] is False and b["waited_s"] >= 30
        with nbcd.issue_claim_lock(tmp_path, 27134) as other:
            assert other["held"] is True          # another issue is not blocked
    assert not (tmp_path / "issue-27133.lock").exists()
    with nbcd.issue_claim_lock(tmp_path, 27133) as again:
        assert again["held"] is True


def test_a_stale_lock_from_a_dead_holder_is_taken_over(tmp_path):
    import os as _os
    lock = tmp_path / "issue-27133.lock"
    lock.write_text("{}", encoding="utf-8")
    old = lock.stat().st_mtime - 10_000
    _os.utime(lock, (old, old))
    with nbcd.issue_claim_lock(tmp_path, 27133, wait_s=60) as got:
        assert got["held"] is True and got["took_over_stale_s"] > 60


def test_a_lock_timeout_defers_the_grain():
    assert nbcd.claim_verdict({"timed_out": True}).startswith("deferred-by-claim-timeout")
    assert f"{nbcd.CLAIM_TIMEOUT_VERDICT}:lock".startswith("deferred-by-claim-timeout")


# ---- the lane's lot claim is kept, not narrowed (CoursIA#27133, 21/11 03:14Z) ----------
# The guard keeps ONE active [CLAIMED] per lane and issue and writes exactly --paths:
# a grain re-posting its own notebook shrank the coordinator's lot claim to one path and
# re-dated it past po-2024's PR #27691, which the IMPLICIT leg then counted.
MGS25 = "MyIA.AI.Notebooks/Search/Part4-Metaheuristics/MGS-vs-mealpy/MGS-25-DE-vs-Mealpy-Rust.ipynb"
LOT_GLOB = "MyIA.AI.Notebooks/Search/Part4-Metaheuristics/MGS-vs-mealpy/*-Rust.ipynb"


def _ago(hours):
    from datetime import datetime, timedelta, timezone
    return (datetime.now(timezone.utc) - timedelta(hours=hours)).strftime("%Y-%m-%dT%H:%M:%SZ")


def _claim(paths, hours=1.0, **kw):
    return {"marker": "CLAIMED", "claimed_at": _ago(hours), "url": "u#1",
            "pr_ref": None, "locked": False, "paths": paths, **kw}


def test_guard_result_extracts_our_lane_claim():
    import json as _json
    doc = {"issue": 27133, "my_lane": "myia-ai-01:vllm",
           "active_claims": {"myia-ai-01:vllm": {
               "marker": "CLAIMED", "claimed_at": "2026-11-21T03:14:07Z",
               "url": "u#7056461759", "pr_ref": None, "locked": False,
               "paths": ["./" + MGS25]},
               "myia-po-2024:CoursIA": {"marker": "CLAIMED", "paths": [SUDOKU05]}}}

    class P:
        returncode = 0
        stdout = _json.dumps(doc) + "\nCLEAR"
        stderr = ""
    mine = nbcd._guard_result(P(), MGS28)["my_claim"]
    assert mine["claimed_at"] == "2026-11-21T03:14:07Z"
    assert mine["paths"] == [MGS25]           # normalised, and only OUR lane's


def test_a_fresh_lot_claim_covers_its_notebooks_by_glob():
    assert nbcd.lane_claim_covers(_claim([LOT_GLOB]), MGS28)
    assert nbcd.lane_claim_covers(_claim([MGS28]), MGS28)
    assert not nbcd.lane_claim_covers(_claim([MGS25]), MGS28)
    assert not nbcd.lane_claim_covers(_claim([]), MGS28)        # issue-wide: no proof


def test_a_stale_delivered_or_locked_claim_does_not_cover():
    assert not nbcd.lane_claim_covers(_claim([LOT_GLOB], hours=30), MGS28)
    assert not nbcd.lane_claim_covers(_claim([LOT_GLOB], marker="DELIVERED"), MGS28)
    assert not nbcd.lane_claim_covers(_claim([LOT_GLOB], pr_ref="#27700"), MGS28)
    assert not nbcd.lane_claim_covers(_claim([LOT_GLOB], locked=True), MGS28)
    assert not nbcd.lane_claim_covers(_claim([LOT_GLOB], claimed_at="?"), MGS28)
    assert nbcd.lane_claim_scope(_claim([MGS25], marker="DELIVERED"), MGS28) is None


def test_an_amended_lot_claim_covers_and_scopes_like_a_claim():
    """CoursIA asked (21/11 04:19Z) for the lot to be re-posted as [CLAIMED-AMEND]; the
    guard reports that marker verbatim. It must cover and keep its paths, or the next
    grain re-posts its notebook alone and narrows the lot again."""
    amend = _claim([MGS25, MGS28], marker="CLAIMED-AMEND")
    assert nbcd.lane_claim_covers(amend, MGS28)
    assert nbcd.lane_claim_scope(amend, SUDOKU05) == [MGS25, MGS28, SUDOKU05]
    assert nbcd.lane_claim_covers(_claim([MGS28], marker="claimed-amend"), MGS28)
    assert not nbcd.lane_claim_covers(_claim([MGS28], marker="RELEASED"), MGS28)


def test_union_scope_keeps_the_lane_paths_and_adds_ours_once():
    assert nbcd.lane_claim_scope(_claim([MGS25]), MGS28) == [MGS25, MGS28]
    assert nbcd.lane_claim_scope(_claim([MGS25, MGS28]), MGS28) == [MGS25, MGS28]
    assert nbcd.lane_claim_scope(_claim([]), MGS28) is None
    assert nbcd.lane_claim_scope(None, MGS28) is None


def test_covered_notebook_is_admitted_without_any_write(monkeypatch, tmp_path):
    reads = {"n": 0}

    def check(*a):
        reads["n"] += 1
        return {"rc": 0, "ok": True, "my_claim": _claim([LOT_GLOB])}
    monkeypatch.setattr(nbcd, "check_claim", check)
    monkeypatch.setattr(nbcd, "post_claim", lambda *a, **kw: (_ for _ in ()).throw(
        AssertionError("a covered notebook must not re-post (it re-dates the claim)")))
    res = nbcd.reserve_claim(tmp_path, 27133, "myia-ai-01:vllm", "w", MGS28)
    assert res["verdict"] is None and res["posted"] is None
    assert res["covered_by"]["paths"] == [LOT_GLOB]
    assert reads["n"] == 1


def test_covered_but_implicit_disjoint_still_defers(monkeypatch, tmp_path):
    """Cover does not bypass the pre-check verdict: rc=3 is read first."""
    pre = nbcd._guard_result(_guard_proc(3, _po2024([SUDOKU05])), MGS28)
    pre["my_claim"] = _claim([LOT_GLOB])
    monkeypatch.setattr(nbcd, "check_claim", lambda *a: pre)
    res = nbcd.reserve_claim(tmp_path, 27133, "myia-ai-01:vllm", "w", MGS28)
    assert res["verdict"] == "deferred-by-claim-implicit-occupation:#27691"


def test_uncovered_notebook_writes_the_union_of_the_lane_paths(monkeypatch, tmp_path):
    seen = _post_claim_argv_seen(monkeypatch, tmp_path, 0, "posted")
    monkeypatch.setattr(nbcd, "check_claim",
                        lambda *a: {"rc": 0, "ok": True, "my_claim": _claim([MGS25])})
    res = nbcd.reserve_claim(tmp_path, 27133, "myia-ai-01:vllm", "w", MGS28)
    argv = seen["argv"]
    i, j = argv.index("--paths"), argv.index("--claim")
    assert argv[i + 1:j] == [MGS25, MGS28]
    assert res["scope"] == [MGS25, MGS28] and res["verdict"] is None


def test_refused_union_falls_back_to_the_notebook_alone(monkeypatch, tmp_path):
    writes = []

    def post(repo, n, lane, intention, notebook, from_json=None, scope=None):
        writes.append(scope)
        return {"rc": 1, "out": "BLOCKED: MGS-25 held"} if scope else {"rc": 0}
    monkeypatch.setattr(nbcd, "post_claim", post)
    monkeypatch.setattr(nbcd, "check_claim",
                        lambda *a: {"rc": 0, "ok": True, "my_claim": _claim([MGS25])})
    res = nbcd.reserve_claim(tmp_path, 27133, "myia-ai-01:vllm", "w", MGS28)
    assert writes == [[MGS25, MGS28], None]
    assert res["posted"]["union_refused"]["rc"] == 1
    assert res["verdict"] is None


def test_no_live_lane_claim_keeps_the_narrow_write(monkeypatch, tmp_path):
    seen = _post_claim_argv_seen(monkeypatch, tmp_path, 0, "posted")
    monkeypatch.setattr(nbcd, "check_claim", lambda *a: {
        "rc": 0, "ok": True, "my_claim": _claim([MGS25], pr_ref="#27700")})
    res = nbcd.reserve_claim(tmp_path, 27133, "myia-ai-01:vllm", "w", MGS28)
    argv = seen["argv"]
    assert argv[argv.index("--paths") + 1:argv.index("--claim")] == [MGS28]
    assert "scope" not in res and res["verdict"] is None


# ---------------------------------------------------------------- 25/11: the occupation belt
# The guard's IMPLICIT leg keeps, for a lane that already holds its claim, only the open
# PRs ANTERIOR to it (CoursIA scripts/check_lane_claim.py 6076-6099, #26751). On
# CoursIA#27130, PR #28250 -- opened after the lane's claim -- carried the five targets
# of lot 2 and never reached `implicit_occupation`. The belt hands implicit_verdict what
# the guard's own reader answers WITHOUT the date filter. Its contract (ai-01:vllm, 25/11):
# not a second guard -- it adds facts, refuses nothing itself, is bounded, and says so
# when it is down. Condition of removal: harness/README.md, Requirements.
BELT_LANE = "myia-po-2028:claudish"
LOT2 = "MyIA.AI.Notebooks/Sudoku/Sudoku-09-GraphColoring-Rust.ipynb"
LOT2_OTHER = ("MyIA.AI.Notebooks/Search/Part1-Foundations/"
              "Search-01-StateSpace-Rust.ipynb")

# A stand-in for the guard's reader: the organ's reference predicate verbatim
# (check_lane_claim.py 2991) and its own-lane exclusion, nothing else. It proves the
# belt's PLUMBING here; the real reader is run by the test that names it, below.
BELT_GUARD = r'''\
import re
_PR_ISSUE_REF_RE = re.compile(
    r"(?i)\b(?:closes|fixes|refs|see|resolves|part\s+of|part-of)\s*"
    r"#(\d+)\b|\B#(\d+)\b"
)


def _find_open_prs_referencing_issue(issue_number, my_lane, prs=None, threshold=None):
    out = []
    for pr in prs or []:
        body = pr.get("body") or ""
        lane = re.search(r"(?m)\blane[:\s]+(\S+)", body)
        cited = {int(m.group(1) or m.group(2)) for m in _PR_ISSUE_REF_RE.finditer(body)}
        if issue_number not in cited or (lane and lane.group(1) == my_lane):
            continue
        out.append({"number": pr["number"], "lane": lane.group(1) if lane else None,
                    "files": [f["path"] for f in pr.get("files") or []]})
    return sorted(out, key=lambda d: d["number"])
'''


def _belt_pr(number, body, title="", created="2026-11-25T12:40:00Z"):
    """A PR as the REST listing carries it."""
    return {"number": number, "title": title, "body": body, "created_at": created}


def _belt_28250():
    """The incident: another lane's PR, opened 25/11 12:40Z (after the lane's claim of
    20/11 18:25Z), citing the lot issue. Its title and its branch carry no notebook name."""
    return _belt_pr(28250, "Lot 2.\n\n[DELIVERED] lane myia-po-2024:CoursIA-2 -- five ports\n\n"
                           "Closes #27130", title="feat: five Rust ports")


def _belt_repo(tmp_path, monkeypatch, pages, files_by_number, fail=None, guard=BELT_GUARD):
    """A checkout whose guard is `guard`, and a `gh` that answers from canned REST
    documents. `fail` maps a URL fragment to the rc that call dies with."""
    (tmp_path / "scripts").mkdir(exist_ok=True)
    if guard is not None:
        (tmp_path / "scripts" / "check_lane_claim.py").write_text(guard, encoding="utf-8")
    calls = []

    def fake_gh(argv, token=None, timeout=60):
        url = argv[-1]
        calls.append(url)
        for frag, rc in (fail or {}).items():
            if frag in url:
                return rc, f"gh: {url} (HTTP 403)"
        import json
        if "/files?" in url:
            number = int(url.rsplit("/", 2)[1])
            return 0, json.dumps([{"filename": f} for f in files_by_number.get(number, [])])
        return 0, json.dumps(pages[int(url.rsplit("page=", 1)[1]) - 1])

    monkeypatch.setattr(nbcd, "gh", fake_gh)
    return calls


def _belt_guard(monkeypatch, rc, implicit):
    """The guard's PROCESS: a JSON summary that lists only `implicit` (the PRs anterior to
    the claim), then its verdict lines."""
    import json
    from types import SimpleNamespace
    out = json.dumps({"my_lane": BELT_LANE, "active_claims": {},
                      "implicit_occupation": implicit}) + f"\nIMPLICIT rc={rc}\n"
    monkeypatch.setattr(nbcd.subprocess, "run",
                        lambda argv, **kw: SimpleNamespace(returncode=rc, stdout=out, stderr=""))


def test_belt_defers_on_a_pr_posterior_to_the_claim(monkeypatch, tmp_path):
    """CoursIA#27130: the lane's claim predates PR #28250. The guard's summary carries the
    anterior PR only; the posterior one -- disjoint from this notebook too -- is now named
    by the deferral instead of being invisible to it."""
    calls = _belt_repo(
        tmp_path, monkeypatch,
        [[_belt_pr(28500, "closes #27130\nlane myia-po-2024:CoursIA-2", created="2026-11-10T10:00:00Z"),
          _belt_28250()]],
        {28500: [LOT2_OTHER], 28250: [LOT2_OTHER, "MyIA.AI.Notebooks/GameTheory/README.md"]})
    _belt_guard(monkeypatch, 3, [{"number": 28500, "lane": "myia-po-2024:CoursIA-2",
                                  "files": ["MyIA.AI.Notebooks/Search/README.md"]}])
    cc = nbcd.check_claim(tmp_path, 27130, BELT_LANE, LOT2)
    assert nbcd.claim_verdict(cc) == "deferred-by-claim-implicit-occupation:#28500,#28250"
    assert [i["number"] for i in cc["implicit"]] == [28500, 28250]
    assert "source" not in cc["implicit"][0] and cc["implicit"][1]["source"] == "belt"
    assert cc["occupation_check"] == {
        "status": "ok", "listing_truncated": False, "listed": 2,
        "citing": 2, "read": 2, "unread": 0, "added": [28250]}
    assert len(calls) == 3 and calls[0].endswith("page=1")


def test_belt_names_the_pr_that_holds_the_notebook(monkeypatch, tmp_path, capsys):
    """The same posterior PR with the notebook among its files: the one decision point
    refuses, and its list says on which PR -- a refusal that names nothing teaches no one."""
    _belt_repo(tmp_path, monkeypatch, [[_belt_28250()]], {28250: [LOT2, "MyIA.AI.Notebooks/Sudoku/README.md"]})
    _belt_guard(monkeypatch, 3, [])
    cc = nbcd.check_claim(tmp_path, 27130, BELT_LANE, LOT2)
    assert nbcd.claim_verdict(cc) == "refused-claim-implicit-occupation"
    assert [i["number"] for i in cc["implicit"]] == [28250]
    assert cc["implicit"][0]["touches_notebook"] is True
    assert cc["implicit"][0]["file_count"] == 2
    assert "[claim] occupation_check: ok (added=[28250])" in capsys.readouterr().err


def test_belt_never_loosens_the_guard_own_verdict(monkeypatch, tmp_path):
    """The guard's list already refuses on an anterior PR; a disjoint posterior one
    changes nothing. Entries are added, the guard's own are never rewritten."""
    _belt_repo(tmp_path, monkeypatch, [[_belt_28250()]], {28250: [LOT2_OTHER]})
    _belt_guard(monkeypatch, 3, [{"number": 28500, "lane": "x", "files": [LOT2]}])
    cc = nbcd.check_claim(tmp_path, 27130, BELT_LANE, LOT2)
    assert nbcd.claim_verdict(cc) == "refused-claim-implicit-occupation"
    assert cc["implicit"][0]["files"] == [LOT2] and "source" not in cc["implicit"][0]


def test_belt_does_not_add_a_pr_the_guard_already_reports(monkeypatch, tmp_path):
    _belt_repo(tmp_path, monkeypatch, [[_belt_28250()]], {28250: [LOT2_OTHER]})
    _belt_guard(monkeypatch, 3, [{"number": 28250, "lane": "myia-po-2024:CoursIA-2",
                                  "files": [LOT2_OTHER]}])
    cc = nbcd.check_claim(tmp_path, 27130, BELT_LANE, LOT2)
    assert nbcd.claim_verdict(cc) == "deferred-by-claim-implicit-occupation:#28250"
    assert len(cc["implicit"]) == 1 and cc["occupation_check"]["added"] == []


def test_belt_refuses_nothing_it_did_not_read(monkeypatch, tmp_path):
    """Over the cap, or no diff at all: not added -- no refusal can come from the belt's
    own bound. What WAS read is added, and the trace counts the rest."""
    cap = nbcd.OCCUPATION_PR_CAP
    prs = [_belt_pr(28200 + i, f"refs #27130\nlane other:{i}") for i in range(cap + 5)]
    files = {28200 + i: ["MyIA.AI.Notebooks/Other/N.ipynb"] for i in range(cap)}
    files[28200] = []                       # read: this PR has no diff at all
    calls = _belt_repo(tmp_path, monkeypatch, [prs], files)
    _belt_guard(monkeypatch, 3, [])
    cc = nbcd.check_claim(tmp_path, 27130, BELT_LANE, LOT2)
    files_calls = [c for c in calls if "/files?" in c]
    assert len(files_calls) == cap and files_calls[-1].endswith(f"pulls/{28199 + cap}/files?per_page=100")
    assert [i["number"] for i in cc["implicit"]] == list(range(28201, 28200 + cap))
    assert cc["occupation_check"]["unread"] == 6
    assert nbcd.claim_verdict(cc) == nbcd.CLAIM_IMPLICIT_VERDICT + ":" + ",".join(
        f"#{i}" for i in range(28201, 28200 + cap))


@pytest.mark.parametrize("dead", ["pulls?state=open", "/files?"])
def test_belt_failure_adds_nothing_and_says_so(monkeypatch, tmp_path, capsys, dead):
    """A dead REST leg is not a verdict: the guard's own list stands, and the trace line
    says the belt was down -- no refusal on a broken instrument, no silent green."""
    _belt_repo(tmp_path, monkeypatch, [[_belt_28250()]], {28250: [LOT2]}, fail={dead: 1})
    _belt_guard(monkeypatch, 3, [{"number": 28500, "lane": "x", "files": [LOT2_OTHER]}])
    cc = nbcd.check_claim(tmp_path, 27130, BELT_LANE, LOT2)
    assert nbcd.claim_verdict(cc) == "deferred-by-claim-implicit-occupation:#28500"
    assert cc["occupation_check"]["status"] == "unavailable"
    assert cc["occupation_check"]["added"] == [] and [i["number"] for i in cc["implicit"]] == [28500]
    assert cc["occupation_check"]["error"].startswith("OSError: gh repos/")
    assert "[claim] occupation_check: unavailable (error: OSError" in capsys.readouterr().err


def test_belt_runs_on_rc3_only_and_never_from_json(monkeypatch, tmp_path):
    """rc=0 is the nominal path (no second guard there); `--from-json` is an offline
    witness that must read no live GitHub. Neither spends a single REST call."""
    for rc, from_json in ((0, None), (1, None), (2, None), (3, "witness.json")):
        calls = _belt_repo(tmp_path, monkeypatch, [[_belt_28250()]], {28250: [LOT2]})
        _belt_guard(monkeypatch, rc, [{"number": 28250, "lane": "x", "files": [LOT2]}])
        cc = nbcd.check_claim(tmp_path, 27130, BELT_LANE, LOT2, from_json=from_json)
        post = nbcd.post_claim(tmp_path, 27130, BELT_LANE, "witness", LOT2, from_json=from_json)
        assert calls == [] and "occupation_check" not in cc and "occupation_check" not in post
        if rc == 3:        # the guard's own list still decides, as before the belt
            assert nbcd.claim_verdict(cc) == "refused-claim-implicit-occupation"


def test_belt_feeds_the_write_leg_too(monkeypatch, tmp_path):
    """The WRITE leg resumes an old claim as readily as the check reads one: same feed."""
    _belt_repo(tmp_path, monkeypatch, [[_belt_28250()]], {28250: [LOT2]})
    _belt_guard(monkeypatch, 3, [])
    post = nbcd.post_claim(tmp_path, 27130, BELT_LANE, "witness", LOT2)
    assert post["rc"] == 3 and [i["number"] for i in post["implicit"]] == [28250]
    assert nbcd.implicit_verdict(post) == "refused-claim-implicit-occupation"


def test_belt_reads_bodies_and_files_never_titles(monkeypatch, tmp_path):
    """277 open PRs on 25/11 = three REST pages, all read. A PR occupies by its BODY and
    its FILES: a title that names the notebook without citing the issue is nothing, and
    the lane's own PR is not an occupant."""
    pages = [[_belt_pr(27000 + i, f"refs #{9000 + i}\nlane other:{i}") for i in range(100)],
             [_belt_pr(27100 + i, "no reference at all") for i in range(100)],
             [_belt_28250(),
              _belt_pr(28251, "lane other:9", title=f"twin of {LOT2}"),
              _belt_pr(28252, f"[DELIVERED] lane {BELT_LANE} -- ours\n\nCloses #27130")]]
    _belt_repo(tmp_path, monkeypatch, pages, {28250: [LOT2]})
    belt = nbcd.occupation_belt(tmp_path, 27130, BELT_LANE, LOT2)
    assert belt["status"] == "ok" and belt["listing_truncated"] is False
    assert belt["listed"] == 203 and belt["citing"] == 1 and belt["unread"] == 0
    assert [(f["number"], f["lane"], f["touches_notebook"]) for f in belt["findings"]] == [
        (28250, "myia-po-2024:CoursIA-2", True)]


def test_belt_out_of_budget_or_without_a_reader_makes_no_call(monkeypatch, tmp_path):
    """No REST call leaves without something to answer it: an exhausted budget, a guard
    with no reader (renamed symbol), one that cannot even be loaded."""
    budget = tmp_path / "budget"
    budget.mkdir()
    monkeypatch.setattr(nbcd, "OCCUPATION_BUDGET_S", 0)
    calls = _belt_repo(budget, monkeypatch, [[]], {})
    out = nbcd.occupation_belt(budget, 27130, BELT_LANE, LOT2)
    assert out["status"] == "unavailable" and out["error"].startswith("TimeoutError")
    monkeypatch.setattr(nbcd, "OCCUPATION_BUDGET_S", 120)
    for i, guard in enumerate(("X = 1\n", "raise SystemExit(3)\n", "def broken(:\n")):
        home = tmp_path / f"guard{i}"
        home.mkdir()
        calls = _belt_repo(home, monkeypatch, [[]], {}, guard=guard)
        out = nbcd.occupation_belt(home, 27130, BELT_LANE, LOT2)
        assert out["status"] == "unavailable" and out["error"].split(":")[0] == (
            "AttributeError", "ImportError", "SyntaxError")[i]
        assert calls == []
    assert "check_lane_claim" not in sys.modules
    assert not any(p.startswith(str(tmp_path)) for p in sys.path)


_CLOSURE_MARKER = "__CLOSURE__"
_CLOSURE_PROBE = r"""
import importlib.util, json, sys
from pathlib import Path

guard = Path(sys.argv[1]).resolve()
sys.path.insert(0, str(guard.parent))
spec = importlib.util.spec_from_file_location("_guard_closure_probe", guard)
module = importlib.util.module_from_spec(spec)
sys.modules["_guard_closure_probe"] = module
spec.loader.exec_module(module)
files = sorted({v.__file__ for v in list(sys.modules.values())
                if getattr(v, "__file__", None)})
sys.stdout.write("\n__CLOSURE__" + json.dumps(files))
"""


def _guard_closure(guard: Path) -> tuple[str, ...]:
    """The files the guard pulls in, as paths relative to the repository root.

    MEASURED, never listed by hand. The guard is imported in a CHILD interpreter (so the
    test's own sys.modules and sys.path stay clean) and every file it loaded is collected.
    That is its FULL import closure, whatever shape the next import takes: a sibling of
    `scripts/`, a predicate in `scripts/coordination/`, the reader the guard reaches
    through a directory it puts on sys.path itself (`scripts/notebook_tools/`).

    Two hand-derivations died on this, each answering `unavailable` on a checkout the
    guard itself loads fine: `from coordination import plafond_epic` (CoursIA #30504,
    a package-qualified import) and `import rename_ledger_io` (#30717, `notebook_tools/`).
    An AST walk saw neither; importing the guard measures both, and the next form too.
    """
    import json
    import subprocess
    out = subprocess.run([sys.executable, "-B", "-c", _CLOSURE_PROBE, str(guard)],
                         capture_output=True, text=True, timeout=120,
                         encoding="utf-8", errors="replace")
    line = next((l for l in out.stdout.splitlines()
                 if l.startswith(_CLOSURE_MARKER)), None)
    if line is None:
        raise AssertionError(
            f"the guard's import closure was not measured (rc={out.returncode}): "
            f"{out.stderr[-400:]}")
    root = guard.parent.parent.resolve()     # <repo>/scripts/check_lane_claim.py
    rel = []
    for raw in json.loads(line[len(_CLOSURE_MARKER):]):
        try:
            rel.append(Path(raw).resolve().relative_to(root).as_posix())
        except ValueError:
            continue                         # a stdlib/site-package file: not to mirror
    return tuple(sorted(rel))


def _under(path, root: Path) -> bool:
    try:
        Path(path).resolve().relative_to(root)
        return True
    except ValueError:
        return False


def _purge_mirror(root: Path) -> None:
    """Nothing of the mirror outlives the test: the modules the guard loaded (and the
    paths it put on sys.path itself) are removed, so no later test imports a temp tree."""
    root = root.resolve()
    for name, mod in list(sys.modules.items()):
        here = [getattr(mod, "__file__", None)] + list(getattr(mod, "__path__", None) or [])
        if any(p and _under(p, root) for p in here):
            sys.modules.pop(name, None)
    sys.path[:] = [p for p in sys.path if not _under(p, root)]


def _fake_guard_repo(root: Path) -> Path:
    """A stand-in checkout carrying the two imports that broke the mirror."""
    scripts = root / "scripts"
    (scripts / "coordination").mkdir(parents=True)      # a namespace package: no __init__
    (scripts / "notebook_tools").mkdir()
    (scripts / "grain_tag.py").write_text("def extract_lane():\n    return None\n",
                                          encoding="utf-8")
    (scripts / "coordination" / "plafond_epic.py").write_text("CLOSE = 1\n", encoding="utf-8")
    (scripts / "notebook_tools" / "rename_ledger_io.py").write_text(
        "def rows():\n    return []\n", encoding="utf-8")
    (scripts / "lazy_sibling.py").write_text("x = 1\n", encoding="utf-8")
    (scripts / "not_imported.py").write_text("x = 1\n", encoding="utf-8")
    (scripts / "check_lane_claim.py").write_text(
        "import json\n"
        "import sys\n"
        "from pathlib import Path\n"
        "_NB_TOOLS = str(Path(__file__).resolve().parent / 'notebook_tools')\n"
        "if _NB_TOOLS not in sys.path:\n"
        "    sys.path.insert(0, _NB_TOOLS)\n"
        "from grain_tag import extract_lane\n"
        "from coordination import plafond_epic\n"
        "import rename_ledger_io\n"
        "def later():\n"
        "    import lazy_sibling\n",
        encoding="utf-8")
    return root


def test_the_closure_is_measured_and_carries_every_import_form(tmp_path):
    """The two forms that broke the mirror are in the measured closure -- `from
    coordination import plafond_epic` (#30504) and `import rename_ledger_io` (#30717, a
    module the guard reaches through a directory it puts on sys.path itself). A stdlib
    import, a lazy import inside a function and an existing file nobody imports are not.
    The CI sees this test; it skips the real-reader test below."""
    repo = _fake_guard_repo(tmp_path / "repo")
    assert _guard_closure(repo / "scripts" / "check_lane_claim.py") == (
        "scripts/check_lane_claim.py",
        "scripts/coordination/plafond_epic.py",
        "scripts/grain_tag.py",
        "scripts/notebook_tools/rename_ledger_io.py")


def test_the_mirror_carries_each_module_at_its_relative_location(tmp_path):
    """A copy of the closure must LOAD where the guard looks for it: its siblings beside
    it, `coordination/` and `notebook_tools/` at their own sub-directories. Each module is
    then imported FROM THE MIRROR, not from the checkout it was measured in."""
    import importlib.util
    import shutil
    repo = _fake_guard_repo(tmp_path / "repo")
    mirror = tmp_path / "mirror"
    for rel in _guard_closure(repo / "scripts" / "check_lane_claim.py"):
        dst = mirror / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(repo / rel, dst)
    sys.path.insert(0, str(mirror / "scripts"))      # what the reader does before exec
    spec = importlib.util.spec_from_file_location(
        "check_lane_claim", mirror / "scripts" / "check_lane_claim.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules["check_lane_claim"] = module
    try:
        spec.loader.exec_module(module)
        assert module.plafond_epic.CLOSE == 1 and module.rename_ledger_io.rows() == []
        for name in ("grain_tag", "coordination.plafond_epic", "rename_ledger_io"):
            assert _under(sys.modules[name].__file__, mirror), name
    finally:
        sys.modules.pop("check_lane_claim", None)
        _purge_mirror(mirror)


def test_belt_against_the_real_guard_reader(monkeypatch, tmp_path):
    """The stand-in above proves the plumbing; this one runs the REAL reader of a CoursIA
    checkout (copied, so the test reads no git state), so a renamed symbol or a changed
    `prs` seam fails HERE, on any seat that has the checkout, instead of answering
    `unavailable` in production. Skipped where there is no checkout (CI)."""
    import os
    import shutil
    repo = Path(os.environ.get("NBCODER_TEST_COURSIA_REPO", "D:/dev/CoursIA"))
    guard = repo / "scripts" / "check_lane_claim.py"
    if not guard.is_file():
        pytest.skip("no CoursIA checkout on this seat")
    for rel in _guard_closure(guard):     # the guard's full closure, at its relative path
        dst = tmp_path / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(repo / rel, dst)
    pages = [[_belt_pr(1, f"lane {BELT_LANE} -- ours\n\nCloses #27130"),
              _belt_pr(28250, "Lot 2.\n\n[DELIVERED] lane myia-po-2024:CoursIA-2 -- five ports\n\n"
                              "Closes #27130"),
              _belt_pr(28251, "lane myia-po-2024:CoursIA-2 -- a long list\n\n" + " ".join(
                  f"#{n}" for n in range(27140, 27160)) + " -- part of #27130")]]
    _belt_repo(tmp_path, monkeypatch, pages, {28250: [LOT2, "MyIA.AI.Notebooks/Sudoku/README.md"]},
               guard=None)
    try:
        belt = nbcd.occupation_belt(tmp_path, 27130, BELT_LANE, LOT2)
    finally:
        _purge_mirror(tmp_path)       # the guard's modules and the paths it inserted
    assert belt["status"] == "ok" and belt["citing"] == 1, belt
    assert [(f["number"], f["lane"], f["touches_notebook"], f["source"])
            for f in belt["findings"]] == [(28250, "myia-po-2024:CoursIA-2", True, "belt")]
