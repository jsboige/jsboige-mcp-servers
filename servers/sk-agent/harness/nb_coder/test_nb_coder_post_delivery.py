"""Offline post-delivery revision admission and delivery tests."""
import json
from types import SimpleNamespace

import pytest

from test_nb_coder_operator_cells import NB_REL, OP, D, _args, _harness, _nb, _payload
from test_nb_coder_operator_cells import _resume, _trace

HEAD = "a" * 40
NEW = "b" * 40
LIVE = "c" * 40
OLD = "d" * 40
BRANCH = "nbcoder/existing"
STABLE_ID = "nb-82b3eaf691"
TWIN_LINK = "[jumeau Python](New-08-Python.ipynb)"
REAL_STAGE5 = D.stage5_pr
REAL_PUSH = D._push_branch


def _base(tmp_path):
    """The build before anything: the four cells of the operator-cell harness."""
    return json.loads(_nb(tmp_path, "base.ipynb").read_text(encoding="utf-8"))


def _delivered(tmp_path):
    """The notebook the first delivery pushed: the build before the operator cells with
    what its integration left on it (the twin link on the cell-0 nav bar, the stable id),
    in the repo's own serialisation (indent 1, keys sorted, no ASCII escape)."""
    nb = _base(tmp_path)
    nb["cells"][0]["source"] = ["# Titre", "", "[Retour](../README.md) · " + TWIN_LINK]
    nb["metadata"]["coursia"] = {"id": STABLE_ID}
    return json.dumps(nb, indent=1, sort_keys=True, ensure_ascii=False).encode("utf-8") + b"\n"

def setup_revision(monkeypatch, tmp_path, *, state="open", live_head=HEAD, fetch_ok=True,
                   pr=None, payload=True, push_rc=0, max_stage=5, revise_rounds=0,
                   compare=None, pr_user="owner", fetched=None, refs=None, wt_head=HEAD,
                   worktrees="", delivered="default"):
    calls = _harness(monkeypatch, verdicts=[("approve", [])])
    trace = _trace(tmp_path, verdict="pr-created", last_content_verdict="verify-approved",
                   pr=pr if pr is not None else {"number": 123, "branch": BRANCH,
                                                   "head_sha": HEAD},
                   verify={"verdict": "approve", "findings": []})
    calls.update({"gh": [], "git": [], "push": [], "committed": False, "blobs": []})
    # The notebook the PR's head holds (20/12): the build before the operator cells with
    # what the first delivery's integration left on it -- a nav bar carrying the twin link,
    # the stable id -- read by the revision where git holds it, at `head_sha`.
    held = (_delivered(tmp_path) if delivered == "default" else delivered)
    calls["delivered"] = held

    def blob(wt, spec, **kw):
        calls["blobs"].append(spec)
        return held if spec.endswith(":" + NB_REL) and held is not None else None
    monkeypatch.setattr(D, "_git_blob", blob, raising=False)
    def git(wt, *argv, **kw):
        calls["git"].append(argv)
        if argv == ("remote", "get-url", "origin"):
            return 0, "https://github.com/jsboige/CoursIA.git"
        if argv[:1] == ("fetch",):
            return (0, "") if fetch_ok else (1, "not found")
        if argv[:2] == ("rev-parse", "--verify"):
            if fetched is not None and argv[-1] == "FETCH_HEAD^{commit}":
                return 0, fetched
            if refs is not None and argv[-1].startswith("refs/heads/"):
                return (0, refs[argv[-1]]) if refs.get(argv[-1]) else (1, "")
            return 0, HEAD
        if refs is not None and argv[:1] == ("update-ref",):
            ref, new, old = argv[-3:]
            if refs.get(ref) != old:
                return 1, "cannot lock ref"
            refs[ref] = new
            return 0, ""
        if refs is not None and argv[:2] == ("merge-base", "--is-ancestor"):
            return (0, "") if argv[2] in (HEAD, OLD) else (1, "")
        if argv[:3] == ("worktree", "list", "--porcelain"):
            return 0, worktrees
        if argv[:2] == ("rev-parse", "HEAD"):
            return 0, NEW if calls["committed"] else wt_head
        if argv[:1] == ("commit",) or "commit" in argv:
            calls["committed"] = True
        if argv[:2] == ("rev-parse", "--short"):
            return 0, NEW[:7]
        return 0, ""
    def gh(argv, token=None, timeout=60):
        calls["gh"].append(argv)
        if "PATCH" in argv:
            from pathlib import Path
            arg = next(a for a in argv if a.startswith("body=@"))
            calls["patched_body"] = Path(arg[6:]).read_text(encoding="utf-8")
        if argv[:1] == ["api"] and len(argv) > 1 and argv[1].endswith("/pulls/123"):
            return 0, json.dumps({"state": state, "body": "Original body",
                                  "user": {"login": pr_user}, "head":
                                  {"sha": NEW if calls["push"] and not push_rc else live_head,
                                   "ref": BRANCH,
                                   "repo": {"full_name": "owner/repo"}}})
        if compare is not None and len(argv) > 1 and "/compare/" in argv[1]:
            calls["compare"] = argv[1]
            return 0, json.dumps(compare)
        return 0, "{}"
    def push(wt, branch, **kw):
        calls["push"].append((branch, kw))
        return (push_rc, "non-fast-forward" if push_rc else "")
    monkeypatch.setattr(D, "_git", git)
    monkeypatch.setattr(D, "gh", gh)
    monkeypatch.setattr(D, "_repo_slug", lambda repo: "owner/repo")
    monkeypatch.setattr(D, "_push_branch", push)
    monkeypatch.setattr(D, "git_auth_state", lambda *a: ("ok", []))
    monkeypatch.setattr(D, "gh_app_configured", lambda: False)
    monkeypatch.setattr(D, "stage5_pr", REAL_STAGE5)
    args = _args(tmp_path, trace, _payload(tmp_path, OP) if payload else None,
                 revise_rounds=revise_rounds, pr_repo="owner/repo", pr_branch=None, agent="builder",
                 verifier_agent="critic", grain_tier="MED", pr_base="main",
                 max_stage=max_stage)
    return args, calls


def test_delivered_without_operator_is_refused(monkeypatch, tmp_path):
    args, _ = setup_revision(monkeypatch, tmp_path, payload=False)
    monkeypatch.setattr(D, "held_branch", lambda *a: pytest.fail("preflight hid refusal"))
    D._refuse_held_branch(None, args)
    assert _resume(args)["verdict"] == "refused-revise-not-rejected:verify-approved"


def test_cli_zero_rounds_without_payload_records_the_delivered_refusal(monkeypatch, tmp_path):
    import sys
    args, _ = setup_revision(monkeypatch, tmp_path, payload=False)
    monkeypatch.setattr(D, "_preflight", lambda *a: None)
    monkeypatch.setattr(D, "engine_tokens", lambda: {})
    monkeypatch.setattr(sys, "argv", ["nb_coder_driver.py", "--issue", "8", "--notebook",
                                     args.notebook, "--repo", args.repo, "--out-dir", str(tmp_path),
                                     "--revise-from", args.revise_from, "--revise-rounds", "0",
                                     "--max-stage", "5", "--lane", args.lane])
    assert D.main() == 1
    trace = json.loads((tmp_path / "issue-8.json").read_text(encoding="utf-8"))
    assert trace["verdict"] == "refused-revise-not-rejected:verify-approved"


@pytest.mark.parametrize("options,expected", [
    ({"pr": {}}, "refused-pr-revision-no-pr"),
    ({"state": "closed"}, "refused-pr-revision-pr-closed:closed"),
    ({"live_head": "c" * 40}, "refused-pr-revision-head-moved:" + "c" * 40),
    ({"fetch_ok": False}, "refused-pr-revision-head-absent"),
])
def test_pr_revision_refusals(monkeypatch, tmp_path, options, expected):
    args, calls = setup_revision(monkeypatch, tmp_path, **options)
    assert _resume(args)["verdict"] == expected
    assert calls["kernels"] == 0 and not calls["push"]


def test_pr_revision_end_to_end_and_countertests(monkeypatch, tmp_path):
    args, calls = setup_revision(monkeypatch, tmp_path)
    result = _resume(args)
    assert result["verdict"] == "pr-created", result
    assert result["revised_from"]["mode"] == "pr"
    assert result["pr_revision"]["pushed_sha"] == NEW
    assert result["operator_revisions"][-1]["result"] == "applied"
    assert calls["kernels"] == 1 and calls["push"][0][1]["lease"] is None
    assert any("PATCH" in cmd for cmd in calls["gh"])
    assert "Original body" in calls["patched_body"]
    assert "Révision après livraison" in calls["patched_body"]
    assert "1 (code)" in calls["patched_body"]
    assert ("checkout", "-B", BRANCH) in calls["git"]
    assert not any("origin/main" in cmd for cmd in calls["git"])
    assert not any(cmd[1:2] == ["repos/owner/repo/pulls"] for cmd in calls["gh"])


def test_revision_non_fast_forward_does_not_patch(monkeypatch, tmp_path):
    args, calls = setup_revision(monkeypatch, tmp_path, push_rc=1)
    result = _resume(args)
    assert result["verdict"] == "pr-revision-non-fast-forward"
    assert not any("PATCH" in cmd for cmd in calls["gh"])


def test_released_worktree_is_restored_at_the_delivered_head(monkeypatch, tmp_path):
    args, calls = setup_revision(monkeypatch, tmp_path)
    from pathlib import Path
    path = Path(args.revise_from)
    prior = json.loads(path.read_text(encoding="utf-8"))
    restored = tmp_path / "restored"
    prior["stages"]["worktree"]["path"] = str(restored)
    prior["kernel_cwd"] = str(restored / "Series")
    path.write_text(json.dumps(prior), encoding="utf-8")
    seen = []
    def restore(repo, dest, head):
        seen.append((dest, head))
        (dest / "Series").mkdir(parents=True)
        return {"ok": True, "head": head, "path": str(dest)}
    monkeypatch.setattr(D, "restore_worktree", restore)
    result = _resume(args)
    assert result["verdict"] == "pr-created", result
    assert seen == [(restored, HEAD)] and calls["push"]


def test_revision_refuses_a_mismatched_worktree(monkeypatch, tmp_path):
    args, calls = setup_revision(monkeypatch, tmp_path)
    original = D._git
    def git(wt, *argv, **kw):
        if argv == ("rev-parse", "HEAD"):
            return 0, "c" * 40
        return original(wt, *argv, **kw)
    monkeypatch.setattr(D, "_git", git)
    assert _resume(args)["verdict"] == "refused-pr-revision-worktree-mismatch"
    assert not calls["push"] and calls["kernels"] == 0


@pytest.mark.parametrize("drift", ["structure", "code", "deleted"])
def test_revision_still_refuses_source_drift(monkeypatch, tmp_path, drift):
    from pathlib import Path
    args, calls = setup_revision(monkeypatch, tmp_path)
    path = Path(args.revise_from)
    prior = json.loads(path.read_text(encoding="utf-8"))
    prior["create_mode"] = {"source": "Series/Source.ipynb"}
    path.write_text(json.dumps(prior), encoding="utf-8")
    monkeypatch.setattr(D, "_prior_src_nb", lambda *a: tmp_path / "twin.ipynb")
    monkeypatch.setattr(D, "stage5_source_drift", lambda *a, **k: {"drift": drift})
    assert _resume(args)["verdict"] == f"source-drifted:{drift}"
    assert not calls["push"]


@pytest.mark.parametrize("drift, expected", [
    ({"drift": "unmeasured"}, "refused-pr-revision-drift-unmeasured"),
    ({"drift": "none", "fetch_error": "network"}, "refused-pr-revision-drift-unmeasured"),
    ({"drift": "none"}, "pr-created"),
    ({"drift": "markdown-only"}, "pr-created"),
])
def test_source_drift_must_be_measured_without_rebasing(monkeypatch, tmp_path, drift, expected):
    from pathlib import Path
    args, calls = setup_revision(monkeypatch, tmp_path)
    path = Path(args.revise_from)
    prior = json.loads(path.read_text(encoding="utf-8"))
    prior["create_mode"] = {"source": "Series/Source.ipynb"}
    path.write_text(json.dumps(prior), encoding="utf-8")
    monkeypatch.setattr(D, "_prior_src_nb", lambda *a: tmp_path / "twin.ipynb")
    monkeypatch.setattr(D, "stage5_source_drift", lambda *a, **k: dict(drift))
    real = D._load_integrate_module()
    fake = SimpleNamespace(integrate=lambda *a, **k: {"touched": [], "nav": {}, "readme": {}},
                           register_pair=lambda *a, **k: {"registered": False},
                           find_twin_pair=lambda *a: None,
                           replay_guards=lambda *a: [], red_guards=real.red_guards)
    monkeypatch.setattr(D, "_load_integrate_module", lambda: fake)
    monkeypatch.setattr(D, "_stage5_base_refresh", lambda *a: pytest.fail("rebased"))
    result = _resume(args)
    assert result["verdict"] == expected, result
    assert bool(calls["push"]) == (expected == "pr-created")
    assert not any("origin/main" in cmd for cmd in calls["git"])


def test_divergent_local_branch_is_not_reset(monkeypatch, tmp_path):
    refs = {f"refs/heads/{BRANCH}": "e" * 40}
    args, calls = setup_revision(monkeypatch, tmp_path, refs=refs)
    result = _resume(args)
    assert result["verdict"] == "refused-pr-revision-local-branch-mismatch"
    # ms#2271: refused at admission, before any kernel or model call (was stage 5)
    assert result["local_branch"]["reason"] == "diverged" and calls["kernels"] == 0
    assert not calls["push"] and ("checkout", "-B", BRANCH) not in calls["git"]
    assert not any(cmd[:1] == ("update-ref",) for cmd in calls["git"])
    assert refs[f"refs/heads/{BRANCH}"] == "e" * 40


def test_pr_revision_is_never_recovered_as_a_new_pr(monkeypatch, tmp_path):
    from pathlib import Path
    args, calls = setup_revision(monkeypatch, tmp_path)
    path = Path(args.revise_from)
    prior = json.loads(path.read_text(encoding="utf-8"))
    prior["verdict"] = "pr-git-failed"
    prior["stages"]["pr_revision"] = {"number": 123, "branch": BRANCH, "head_sha": HEAD}
    path.write_text(json.dumps(prior), encoding="utf-8")
    args.verify_from, args.revise_from, args.operator_cells = str(path), None, None
    assert _resume(args)["verdict"] == "refused-pr-revision-recovery-required"
    assert not calls["push"] and not calls["gh"]


@pytest.mark.parametrize("verdict", ["verify-reject", "late-claim-refused:occupied"])
@pytest.mark.parametrize("verify_resume", [True, False])
def test_failed_revision_cannot_reenter_a_creation_path(monkeypatch, tmp_path, verdict,
                                                        verify_resume):
    from pathlib import Path
    args, calls = setup_revision(monkeypatch, tmp_path)
    path = Path(args.revise_from)
    prior = json.loads(path.read_text(encoding="utf-8"))
    prior["verdict"] = verdict
    prior["last_content_verdict"] = verdict
    prior["stages"]["pr_revision"] = {"number": 123, "branch": BRANCH, "head_sha": HEAD}
    path.write_text(json.dumps(prior), encoding="utf-8")
    if verify_resume:
        args.verify_from, args.revise_from, args.operator_cells = str(path), None, None
    assert _resume(args)["verdict"] == "refused-pr-revision-recovery-required"
    assert not calls["push"] and not calls["gh"]


def test_revision_push_error_is_distinct_from_non_fast_forward(monkeypatch, tmp_path):
    args, calls = setup_revision(monkeypatch, tmp_path)
    monkeypatch.setattr(D, "_push_branch", lambda *a, **k: (1, "credential failure"))
    assert _resume(args)["verdict"] == "pr-revision-push-failed"
    assert not any("PATCH" in cmd for cmd in calls["gh"])


# --- review c0377: max-stage 5 at admission, push on both streams, real push argv ---

@pytest.mark.parametrize("max_stage", [4, 3])
def test_pr_revision_refuses_a_max_stage_below_five(monkeypatch, tmp_path, max_stage):
    """Point 2: the post-delivery revision ends on the push of the open PR, a stage-5
    act. Admitted under 5 it stopped at the verify, left stages.pr_revision behind and
    answered refused-pr-revision-recovery-required to every later generic resume, while
    the reaper counted the grain done. Refused at admission, before any git, gh or
    kernel work."""
    args, calls = setup_revision(monkeypatch, tmp_path, max_stage=max_stage)
    assert _resume(args)["verdict"] == f"refused-pr-revision-max-stage:{max_stage}"
    assert calls["git"] == [] and calls["gh"] == [] and not calls["push"]
    assert calls["kernels"] == 0


def test_pr_revision_admits_max_stage_five_as_before(monkeypatch, tmp_path):
    """The boundary: 5 is the stage the revision needs, and it is admitted as before."""
    args, calls = setup_revision(monkeypatch, tmp_path)          # max_stage 5 by default
    assert _resume(args)["verdict"] == "pr-created"
    assert calls["push"]


@pytest.mark.parametrize("rounds", [1, 2, -1])
def test_pr_revision_refuses_explicit_model_rounds(monkeypatch, tmp_path, rounds):
    """c0377 follow-up: the operator payload is the repair, and a model round rewrites
    the cells it restored verbatim (#30168). `--revise-rounds 0` was required by the doc
    alone; an explicit N != 0 on a post-delivery revision is refused at admission, before
    any git, gh or kernel work, under a named verdict. A negative N used to be admitted
    and behave as 0 (NanoClaw P3.1 on ms#2270)."""
    args, calls = setup_revision(monkeypatch, tmp_path, revise_rounds=rounds)
    assert _resume(args)["verdict"] == f"refused-pr-revision-revise-rounds:{rounds}"
    assert calls["git"] == [] and calls["gh"] == [] and not calls["push"]
    assert calls["kernels"] == 0


def test_pr_revision_admits_the_default_zero_rounds(monkeypatch, tmp_path):
    """The boundary: with --operator-cells and no explicit flag, main() resolves the
    rounds to 0 (default_revise_rounds) and the revision is admitted as before."""
    args, calls = setup_revision(monkeypatch, tmp_path, revise_rounds=None)
    args.revise_rounds = D.default_revise_rounds(args)
    assert args.revise_rounds == 0
    assert _resume(args)["verdict"] == "pr-created"
    assert calls["push"]


def test_push_rejection_on_stderr_is_classified_non_fast_forward(monkeypatch, tmp_path):
    """Point 3: the pre-push hook writes its chatter to stdout while git's rejection
    lands on stderr. `stdout or stderr` kept the chatter and the verdict said a plain
    push failure; the push now reads both streams."""
    args, calls = setup_revision(monkeypatch, tmp_path)
    monkeypatch.setattr(D, "_push_branch", REAL_PUSH)
    chatter = "pre-push: 3 LFS files (1.1 MB)"
    rejected = ("To github.com:jsboige/CoursIA.git\n"
                " ! [rejected] nbcoder/existing -> nbcoder/existing (non-fast-forward)\n"
                "error: failed to push some refs")

    def run(argv, **kw):
        if "push" in argv:
            return SimpleNamespace(returncode=1, stdout=chatter, stderr=rejected)
        return SimpleNamespace(returncode=0,
                               stdout="https://github.com/jsboige/CoursIA.git\n", stderr="")
    monkeypatch.setattr(D.subprocess, "run", run)
    result = _resume(args)
    assert result["verdict"] == "pr-revision-non-fast-forward"
    assert chatter in result["pr"]["error"]
    assert "non-fast-forward" in result["pr"]["error"].lower()
    assert not any("PATCH" in cmd for cmd in calls["gh"])


def test_the_revision_push_argv_is_a_plain_push_of_the_branch(monkeypatch, tmp_path):
    """Point 4: the real argv of the revision push was exercised by no test
    (_push_branch was mocked). It is a plain push: no --force, no -f, no
    --force-with-lease, no +refspec -- the open PR's head is only ever advanced."""
    args, calls = setup_revision(monkeypatch, tmp_path)
    monkeypatch.setattr(D, "_push_branch", REAL_PUSH)
    pushes = []

    def run(argv, **kw):
        if "push" in argv:
            pushes.append(list(argv))
            calls["push"].append((argv[-1], kw))   # what the gh fake reads after the push
            return SimpleNamespace(returncode=0, stdout="", stderr="")
        return SimpleNamespace(returncode=0,
                               stdout="https://github.com/jsboige/CoursIA.git\n", stderr="")
    monkeypatch.setattr(D.subprocess, "run", run)
    result = _resume(args)
    assert result["verdict"] == "pr-created", result
    argv, = pushes
    assert argv[argv.index("push") + 1:] == ["-u", "origin", BRANCH]
    assert "--force" not in argv and "-f" not in argv
    assert not any(a.startswith("--force-with-lease") for a in argv)
    assert not any(a.startswith("+") for a in argv)


def test_revision_read_failure_preserves_the_pushed_head(monkeypatch, tmp_path):
    args, calls = setup_revision(monkeypatch, tmp_path)
    original = D.gh
    def gh(argv, token=None, timeout=60):
        if calls["push"] and argv[1:2] == ["repos/owner/repo/pulls/123"]:
            return 1, "unavailable"
        return original(argv, token, timeout)
    monkeypatch.setattr(D, "gh", gh)
    result = _resume(args)
    assert result["verdict"] == "pr-revision-read-failed"
    assert result["pr_revision"]["pushed_sha"] == NEW


def test_shadowed_auth_is_refused_before_fetch(monkeypatch, tmp_path):
    args, calls = setup_revision(monkeypatch, tmp_path)
    monkeypatch.setattr(D, "git_auth_state", lambda *a: ("shadowed", ["origin"]))
    result = _resume(args)
    assert result["verdict"] == "pr-auth-shadowed"
    assert not any(cmd[:1] == ("fetch",) for cmd in calls["git"])


def test_failed_patch_is_recorded_after_the_push(monkeypatch, tmp_path):
    args, calls = setup_revision(monkeypatch, tmp_path)
    original = D.gh
    def gh(argv, token=None, timeout=60):
        if "PATCH" in argv:
            return 1, "patch failed"
        return original(argv, token, timeout)
    monkeypatch.setattr(D, "gh", gh)
    result = _resume(args)
    assert result["verdict"] == "pr-revision-patch-failed"
    assert result["pr_revision"]["pushed_sha"] == NEW and calls["push"]


def test_existing_integration_and_attestation_are_idempotent(monkeypatch, tmp_path):
    import test_nb_coder_integrate as T
    nbci = T.nbci
    notebook, source = T._pair(tmp_path, T.ARG_BAR)
    readme = tmp_path / T.SERIE / "README.md"
    T._readme(readme, "| 03b | [Titre](Serie-03b-Python.ipynb) | desc |\n")
    csharp = source.replace("-Python.ipynb", "-CSharp.ipynb")
    registry = tmp_path / nbci.TWIN_PAIRS_DIR
    registry.mkdir(parents=True)
    conf = tmp_path / nbci.conformance_file(notebook)
    conf.parent.mkdir(parents=True)
    conf.write_text("existing: entry\n", encoding="utf-8")
    registered = nbci.register_pair(tmp_path, source, csharp, "lane:a")
    assert registered["registered"]
    attestation = registry / "already-sealed.yaml"
    attestation.write_text("existing: attestation\n", encoding="utf-8")
    monkeypatch.setattr(nbci, "run_guard_bounded", lambda cmd, **kw: SimpleNamespace(
        returncode=0 if "--check" in cmd else 1, stdout="", stderr="", timed_out=False))
    monkeypatch.setattr(nbci, "_status", lambda *a: [])
    nbci.integrate(tmp_path, notebook, source)
    paths = [readme, tmp_path / source, tmp_path / notebook, conf,
             tmp_path / registered["file"], attestation]
    before = {p: p.read_bytes() for p in paths}
    assert not nbci.register_pair(tmp_path, source, csharp, "lane:a")["registered"]
    assert nbci.reseal_pair(tmp_path, "pair", "lane:a")["skipped"] == "already sealed at HEAD"
    assert nbci.integrate(tmp_path, notebook, source)["touched"] == []
    assert {p: p.read_bytes() for p in paths} == before


# ms#2271 (19/12, CoursIA#32881/#32888/#32893): the lane's own README commit after delivery.
def _readme_compare(**over):
    cmp = {"status": "ahead", "ahead_by": 1, "behind_by": 0,
           "commits": [{"sha": LIVE, "author": {"login": "owner"}}],
           "files": [{"filename": "Series/README.md"}]}
    cmp.update(over)
    return cmp


def test_lane_fast_forward_is_taken_as_the_base_and_disclosed(monkeypatch, tmp_path):
    refs = {f"refs/heads/{BRANCH}": HEAD}
    args, calls = setup_revision(monkeypatch, tmp_path, live_head=LIVE, compare=_readme_compare(),
                                 fetched=LIVE, refs=refs, wt_head=LIVE)
    result = _resume(args)
    assert result["verdict"] == "pr-created", result
    assert calls["compare"] == f"repos/owner/repo/compare/{HEAD}...{LIVE}"
    rebased = result["pr_revision"]["head_rebased"]
    assert rebased["ok"] and rebased["from"] == HEAD and rebased["to"] == LIVE
    assert rebased["commits"] == [LIVE] and rebased["files"] == ["Series/README.md"]
    assert result["pr_revision"]["head_sha"] == LIVE
    # the stale local ref was fast-forwarded with its old value as the guard
    upd = [cmd for cmd in calls["git"] if cmd[:1] == ("update-ref",)]
    assert len(upd) == 1 and upd[0][-3:] == (f"refs/heads/{BRANCH}", LIVE, HEAD)
    assert result["pr_revision"]["local_ref_ff"] == {"from": HEAD, "to": LIVE}
    assert f"`{LIVE[:12]}`" in calls["patched_body"] and f"`{HEAD[:12]}`" in calls["patched_body"]
    assert calls["push"][0][1]["lease"] is None


@pytest.mark.parametrize("over, reason", [
    ({"status": "diverged", "behind_by": 1}, "not-a-small-fast-forward"),
    ({"status": "behind", "ahead_by": 0, "behind_by": 1}, "not-a-small-fast-forward"),
    ({"ahead_by": 4, "commits": [{"sha": LIVE, "author": {"login": "owner"}}] * 4},
     "not-a-small-fast-forward"),
    ({"ahead_by": 2}, "commits-unreadable"),
    ({"commits": [{"sha": LIVE, "author": {"login": "someone-else"}}]}, "foreign-author"),
    ({"commits": [{"sha": LIVE, "author": None}]}, "foreign-author"),
    ({"files": [{"filename": "Series/README.md"}, {"filename": "Series/Page-Rust.ipynb"}]},
     "grain-file-touched"),
    ({"files": [{"filename": "scripts/notebook_tools/rust_conformance.d/page.yaml"}]},
     "grain-file-touched"),
    ({"files": []}, "files-unreadable"),
    ({"files": [{"filename": f"f{i}.md"} for i in range(300)]}, "files-unreadable"),
])
def test_lane_fast_forward_refusals_keep_head_moved(monkeypatch, tmp_path, over, reason):
    refs = {f"refs/heads/{BRANCH}": HEAD}
    args, calls = setup_revision(monkeypatch, tmp_path, live_head=LIVE,
                                 compare=_readme_compare(**over), fetched=LIVE, refs=refs,
                                 wt_head=LIVE)
    result = _resume(args)
    assert result["verdict"] == f"refused-pr-revision-head-moved:{LIVE}"
    assert result["head_moved"]["reason"].startswith(reason), result["head_moved"]
    assert calls["kernels"] == 0 and not calls["push"]
    assert not any(cmd[:1] in (("fetch",), ("update-ref",)) for cmd in calls["git"])


def test_lane_fast_forward_needs_the_pr_author(monkeypatch, tmp_path):
    args, calls = setup_revision(monkeypatch, tmp_path, live_head=LIVE, compare=_readme_compare(),
                                 fetched=LIVE, pr_user=None, wt_head=LIVE)
    result = _resume(args)
    assert result["verdict"] == f"refused-pr-revision-head-moved:{LIVE}"
    assert result["head_moved"]["reason"] == "commits-unreadable"


def test_unreadable_compare_keeps_head_moved(monkeypatch, tmp_path):
    args, calls = setup_revision(monkeypatch, tmp_path, live_head=LIVE, fetched=LIVE)
    result = _resume(args)
    assert result["verdict"] == f"refused-pr-revision-head-moved:{LIVE}"
    assert result["head_moved"]["reason"].startswith("not-a-small-fast-forward")


def test_stale_local_ref_is_fast_forwarded_at_admission(monkeypatch, tmp_path):
    refs = {f"refs/heads/{BRANCH}": OLD}
    args, calls = setup_revision(monkeypatch, tmp_path, refs=refs)
    result = _resume(args)
    assert result["verdict"] == "pr-created", result
    assert result["pr_revision"]["local_ref_ff"] == {"from": OLD, "to": HEAD}
    assert "head_rebased" not in result["pr_revision"]
    assert refs[f"refs/heads/{BRANCH}"] == HEAD


def test_absent_local_ref_needs_no_move(monkeypatch, tmp_path):
    args, calls = setup_revision(monkeypatch, tmp_path, refs={})
    result = _resume(args)
    assert result["verdict"] == "pr-created", result
    assert "local_ref_ff" not in result["pr_revision"]
    assert not any(cmd[:1] == ("update-ref",) for cmd in calls["git"])


def test_checked_out_stale_branch_is_refused_at_admission(monkeypatch, tmp_path):
    refs = {f"refs/heads/{BRANCH}": OLD}
    listing = f"worktree /x\nHEAD {OLD}\nbranch refs/heads/{BRANCH}"
    args, calls = setup_revision(monkeypatch, tmp_path, refs=refs, worktrees=listing)
    result = _resume(args)
    assert result["verdict"] == "refused-pr-revision-local-branch-mismatch"
    assert result["local_branch"]["reason"] == "checked-out"
    assert calls["kernels"] == 0 and not calls["push"]
    assert refs[f"refs/heads/{BRANCH}"] == OLD


# ----------------------------------------------------------- 20/12, CoursIA PR #33101
# A post-delivery revision pushed its BUILD over the delivered notebook. The twin link the
# first delivery's integration had put on the cell-0 nav bar vanished, and the stable id
# was minted a second time, under a revision that meant to change cell 32 alone. The
# pushed notebook is the delivered one with the revised cells alone.

def _three(tmp_path):
    """Coherent inputs of a composition: the delivered notebook, the revision run's build
    (cell 1 revised, cell 3 re-executed with the same source) and the build before the
    operator cells."""
    import copy
    pre = _base(tmp_path)
    built = copy.deepcopy(pre)
    built["cells"][1]["source"] = ["print(round(1 - 0.5, 3))"]
    built["cells"][3]["outputs"] = [{"output_type": "stream", "name": "stdout",
                                     "text": ["0.5\n"]}]
    delivered = json.loads(_delivered(tmp_path))
    for nb in (delivered, built, pre):            # nbformat 4.5: every cell carries an id
        for k, c in enumerate(nb["cells"]):
            c["id"] = f"cell-{k:03d}"
    return delivered, built, pre


def _compose(delivered, built, pre, revised=(1,), inserted=()):
    return D.compose_pr_revision_notebook(json.dumps(delivered).encode(),
                                          json.dumps(built).encode(),
                                          json.dumps(pre).encode(), revised, inserted)


def test_revision_pushes_the_delivered_notebook_with_the_revised_cells_alone(monkeypatch, tmp_path):
    args, calls = setup_revision(monkeypatch, tmp_path)
    result = _resume(args)
    assert result["verdict"] == "pr-created", result
    delivered = json.loads(calls["delivered"])
    pushed = json.loads((tmp_path / "wt" / NB_REL).read_text(encoding="utf-8"))
    assert pushed["cells"][0] == delivered["cells"][0]              # the nav link stays
    assert pushed["cells"][1]["source"] == ["print(round(1 - 0.5, 3))"]
    assert pushed["cells"][1]["outputs"][0]["text"] == ["0.5\n"]
    assert pushed["cells"][2] == delivered["cells"][2]
    assert pushed["metadata"] == delivered["metadata"]              # the id stays
    assert pushed["metadata"]["coursia"]["id"] == STABLE_ID
    moved = [i for i, (a, b) in enumerate(zip(delivered["cells"], pushed["cells"])) if a != b]
    assert moved == [1, 3]       # the revised cell; cell 3 by its re-executed outputs only
    strip = lambda c: {k: v for k, v in c.items() if k not in D.EXECUTION_KEYS}
    assert strip(pushed["cells"][3]) == strip(delivered["cells"][3])
    summary = result["pr"]["revision_notebook"]
    assert summary["revised"] == [1] and summary["kept_delivered"] == [0, 2]
    assert summary["reexecuted"] == [3] and summary["stable_id"] == STABLE_ID
    assert calls["blobs"] == [f"{HEAD}:{NB_REL}"]
    assert "id stable" in calls["patched_body"]
    assert ("checkout", "-B", BRANCH) in calls["git"] and calls["push"][0][1]["lease"] is None


def test_revision_keeps_the_delivered_serialisation_and_line_endings(monkeypatch, tmp_path):
    nb = json.loads(_delivered(tmp_path))
    text = "\r\n".join(json.dumps(nb, indent=2, ensure_ascii=False).splitlines()) + "\r\n"
    args, calls = setup_revision(monkeypatch, tmp_path,
                                 delivered=b"\xef\xbb\xbf" + text.encode("utf-8"))
    assert _resume(args)["verdict"] == "pr-created"
    raw = (tmp_path / "wt" / NB_REL).read_bytes()
    assert raw.startswith(b"\xef\xbb\xbf") and b"\n" not in raw.replace(b"\r\n", b"")
    out = raw[3:].decode("utf-8").replace("\r\n", "\n")
    assert out == json.dumps(json.loads(out), indent=2, ensure_ascii=False) + "\n"
    pushed = json.loads(out)
    assert TWIN_LINK in "".join(pushed["cells"][0]["source"])
    assert pushed["cells"][1]["source"] == ["print(round(1 - 0.5, 3))"]


def test_revision_refusal_pushes_nothing_and_leaves_the_worktree_alone(monkeypatch, tmp_path):
    args, calls = setup_revision(monkeypatch, tmp_path, delivered=b"{not json")
    result = _resume(args)
    assert result["verdict"] == "pr-revision-refused:delivered-unreadable", result
    assert result["pr"]["error"].endswith("nothing is pushed")
    assert not (tmp_path / "wt" / NB_REL).exists()
    assert not calls["push"] and not any("PATCH" in cmd for cmd in calls["gh"])
    assert not any(cmd[:2] == ("checkout", "-B") for cmd in calls["git"])
    assert calls["kernels"] == 1 and calls["executed"]     # the round ran; stage 5 refused


@pytest.mark.parametrize("mutate,reason", [
    (lambda d, b, p: d.clear(), "delivered-unreadable"),
    (lambda d, b, p: b.clear(), "build-unreadable"),
    (lambda d, b, p: p.clear(), "pre-revision-build-unreadable"),
    (lambda d, b, p: d["cells"].append(dict(d["cells"][2])),
     "cell-count:delivered=5,pre-revision=4"),
    (lambda d, b, p: b["cells"].append(dict(b["cells"][2])),
     "cell-count:build=5,pre-revision=4,grafted=0"),
    (lambda d, b, p: d.__setitem__("nbformat_minor", 4), "nbformat-changed"),
    (lambda d, b, p: b["metadata"].__setitem__("language_info", {"name": "python"}),
     "notebook-metadata-changed:language_info"),
    (lambda d, b, p: b["cells"][2].__setitem__("source", ["édité hors charge"]),
     "undeclared-change:cells=2"),
    (lambda d, b, p: b["cells"][3].__setitem__("source", ["x = 3"]),
     "undeclared-change:cells=3"),
    (lambda d, b, p: d["cells"][3].__setitem__("source", ["x = 3"]),
     "delivered-code-differs:cells=3"),
])
def test_composition_refuses_every_undeclared_move(tmp_path, mutate, reason):
    delivered, built, pre = _three(tmp_path)
    mutate(delivered, built, pre)
    assert _compose(delivered, built, pre) == {"ok": False, "reason": reason}


def test_composition_refuses_unreadable_indices_and_misaligned_grafts(tmp_path):
    delivered, built, pre = _three(tmp_path)
    raw = lambda nb: json.dumps(nb).encode()
    assert D.compose_pr_revision_notebook(b"not json", raw(built), raw(pre), [1]) == \
        {"ok": False, "reason": "delivered-unreadable"}
    assert _compose(delivered, built, pre, revised=[9]) == \
        {"ok": False, "reason": "revised-cell-out-of-range:9"}
    assert _compose(delivered, built, pre, revised=[None]) == \
        {"ok": False, "reason": "indices-unreadable"}
    built["cells"].append(dict(built["cells"][2]))            # a graft at 2, declared at 9
    assert _compose(delivered, built, pre, inserted=[9]) == \
        {"ok": False, "reason": "graft-misaligned:indices=9"}


def test_composition_keeps_a_reexecuted_cell_and_a_graft_in_place(tmp_path):
    delivered, built, pre = _three(tmp_path)
    grafted = {"cell_type": "markdown", "metadata": {}, "source": ["greffé"], "id": "x"}
    built["cells"].insert(2, grafted)
    out = _compose(delivered, built, pre, inserted=[2])
    assert out["ok"], out
    nb = out["nb"]
    assert [c["source"] for c in nb["cells"]] == [nb["cells"][0]["source"],
                                                  ["print(round(1 - 0.5, 3))"],
                                                  ["greffé"], ["Synthèse."], ["x = 2"]]
    assert nb["cells"][2]["source"] == ["greffé"]
    assert nb["cells"][0]["source"][-1].endswith(TWIN_LINK)
    assert [c["id"] for c in nb["cells"]] == [f"cell-{k:03d}" for k in range(5)]
    assert nb["metadata"] == delivered["metadata"]
    assert (out["kept_delivered"], out["reexecuted"], out["revised"], out["grafted"]) == \
        ([0, 2], [3], [1], [2])


def test_composition_refuses_duplicate_cell_ids(tmp_path):
    delivered, built, pre = _three(tmp_path)
    for nb in (delivered, built, pre):
        for c in nb["cells"]:
            c["id"] = "same"
    assert _compose(delivered, built, pre) == {"ok": False, "reason": "duplicate-cell-ids"}


def test_composition_inputs_come_from_the_trace_and_the_repository(monkeypatch, tmp_path):
    delivered, built, pre = _three(tmp_path)
    build = tmp_path / "nb_8_built.ipynb"
    build.write_bytes(json.dumps(built).encode())
    backup = tmp_path / "nb_8_built.op0.ipynb"
    backup.write_bytes(json.dumps(pre).encode())
    pr_revision = {"head_sha": HEAD, "cells": [{"idx": 1, "cell_type": "code"}]}
    rec = {"operator_revisions": [{"draft_backup": str(backup)}]}
    held, blobs = json.loads(_delivered(tmp_path)), []
    for k, c in enumerate(held["cells"]):
        c["id"] = f"cell-{k:03d}"                # as the three inputs above
    held_bytes = json.dumps(held, indent=1, sort_keys=True,
                            ensure_ascii=False).encode("utf-8") + b"\n"
    monkeypatch.setattr(D, "_git_blob", lambda wt, spec, **kw: blobs.append(spec) or held_bytes)
    ok = D.revision_notebook(pr_revision, rec, tmp_path / "wt", NB_REL, build)
    assert "data" in ok and "reason" not in ok, ok
    assert blobs == [f"{HEAD}:{NB_REL}"]
    pushed = json.loads(ok["data"])
    assert pushed["metadata"]["coursia"]["id"] == STABLE_ID
    assert pushed["cells"][1]["source"] == ["print(round(1 - 0.5, 3))"]
    assert ok["summary"]["revised"] == [1] and len(ok["sha256"]) == 64
    monkeypatch.setattr(D, "_git_blob", lambda *a, **k: None)
    assert D.revision_notebook(pr_revision, rec, tmp_path / "wt", NB_REL,
                               build)["reason"] == "delivered-unreadable"
    monkeypatch.setattr(D, "_git_blob", lambda *a, **k: json.dumps(delivered).encode())
    assert D.revision_notebook(pr_revision, rec, tmp_path / "wt", NB_REL,
                               build)["reason"] == "delivered-format"
    monkeypatch.setattr(D, "_git_blob", lambda *a, **k: held_bytes)
    assert D.revision_notebook(pr_revision, rec, tmp_path / "wt", NB_REL,
                               tmp_path / "absent.ipynb")["reason"] == "build-unreadable"
    assert D.revision_notebook(pr_revision, {}, tmp_path / "wt", NB_REL,
                               build)["reason"] == "pre-revision-build-missing"
