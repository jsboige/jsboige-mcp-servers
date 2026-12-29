"""Offline post-delivery revision admission and delivery tests."""
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from test_nb_coder_operator_cells import NB_REL, OP, D, _args, _harness, _nb, _payload
from test_nb_coder_operator_cells import OP_CODE, _resume, _trace

HEAD = "a" * 40
NEW = "b" * 40
LIVE = "c" * 40
OLD = "d" * 40
BRANCH = "nbcoder/existing"
STABLE_ID = "nb-82b3eaf691"
TWIN_LINK = "[jumeau Python](New-08-Python.ipynb)"
HEAD_REF = "refs/nb_coder/pr-123/head"      # where a revision's PR head is fetched (20/12)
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
                   worktrees="", delivered="default", fetch_head=None):
    calls = _harness(monkeypatch, verdicts=[("approve", [])])
    trace = _trace(tmp_path, verdict="pr-created", last_content_verdict="verify-approved",
                   pr=pr if pr is not None else {"number": 123, "branch": BRANCH,
                                                   "head_sha": HEAD},
                   verify={"verdict": "approve", "findings": []})
    calls.update({"gh": [], "git": [], "push": [], "committed": False, "blobs": []})
    # The notebook the PR's head holds (20/12): the build before the operator cells with
    # what the first delivery's integration left on it -- a nav bar carrying the twin link,
    # the stable id -- read where git holds it, at `head_sha`: once at admission
    # (`precheck_pr_revision`, ms#2294) and once at stage 5. `_git_blob` is a wrapper over
    # the reader faked here.
    held = (_delivered(tmp_path) if delivered == "default" else delivered)
    calls["delivered"] = held

    def blob(wt, spec, **kw):
        calls["blobs"].append(spec)
        if spec.endswith(":" + NB_REL) and held is not None:
            return held, ""
        rev, _, path = spec.partition(":")          # what git says of an absent path
        return None, f"absent:fatal: path '{path}' does not exist in '{rev}'"
    monkeypatch.setattr(D, "_git_blob_detail", blob, raising=False)
    def git(wt, *argv, **kw):
        calls["git"].append(argv)
        if argv == ("remote", "get-url", "origin"):
            return 0, "https://github.com/jsboige/CoursIA.git"
        if argv[:1] == ("fetch",):
            return (0, "") if fetch_ok else (1, "not found")
        if argv[:2] == ("rev-parse", "--verify"):
            if fetched is not None and argv[-1] in (f"{HEAD_REF}^{{commit}}",
                                                  "FETCH_HEAD^{commit}"):
                return 0, fetched
            if fetch_head is not None and argv[-1] == "FETCH_HEAD^{commit}":
                return 0, fetch_head        # what a concurrent fetch left there
            if refs is not None and argv[-1].startswith("refs/heads/"):
                return (0, refs[argv[-1]]) if refs.get(argv[-1]) else (1, "")
            return 0, HEAD
        if argv[:2] == ("update-ref", "-d"):
            return 0, ""
        if refs is not None and argv[:1] == ("update-ref",):
            ref, new, old = argv[-3:]
            if refs.get(ref) != old:
                return 1, "cannot lock ref"
            refs[ref] = new
            return 0, ""
        if refs is not None and argv[:2] == ("merge-base", "--is-ancestor"):
            return (0, "") if argv[2] in (HEAD, OLD) and argv[3] != "e" * 40 else (1, "")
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
    assert "- Cellules opérateur : 1 — indices (base 0) 1 (code)." in calls["patched_body"]
    assert ("checkout", "-B", BRANCH) in calls["git"]
    assert not any("origin/main" in cmd for cmd in calls["git"])
    assert not any(cmd[1:2] == ["repos/owner/repo/pulls"] for cmd in calls["gh"])


def test_the_revision_section_names_a_count_and_zero_based_indices(monkeypatch, tmp_path):
    """Issue #2305: « Cellules opérateur : 0 (markdown), 32 (markdown) » read as a count
    (« 0 operator cells »). The PR-body section and the delivery comment now say how many
    cells were revised and that the numbers are 0-based indices."""
    args, calls = setup_revision(monkeypatch, tmp_path)
    result = _resume(args)
    assert result["verdict"] == "pr-created", result
    assert ("- Cellules opérateur : 1 — indices (base 0) 1 (code)."
            in calls["patched_body"])
    comment = next(a[len("body="):] for cmd in calls["gh"]
                   if len(cmd) > 1 and cmd[1].endswith("/comments")
                   for a in cmd if a.startswith("body="))
    assert "1 cellule(s)" in comment
    assert "indices (base 0) 1 (code)" in comment


@pytest.mark.parametrize("stale", [True, False])
def test_a_revision_says_the_kept_conformance_entry_is_stale(monkeypatch, tmp_path, stale):
    """ms#2304: a kept entry writes nothing, so `with_fresh_conformance` leaves the body as it
    is; only the revision section can say that the spec moved past the entry."""
    args, calls = setup_revision(monkeypatch, tmp_path)
    trace = Path(args.revise_from)
    data = json.loads(trace.read_text(encoding="utf-8"))
    data["create_mode"]["source"] = "Series/New-08-Python.ipynb"
    trace.write_text(json.dumps(data), encoding="utf-8")
    entry = "scripts/notebook_tools/rust_conformance.d/new-08.yaml"
    why = "registry entry stale vs spec (spec modifiée)" if stale else "entry already present"
    conf = {"todo": False, "file": entry, "why": why, **({"stale_vs_spec": True} if stale else {})}
    nbci = SimpleNamespace(
        warm_worktree=lambda path: {},
        integrate=lambda *a, **kw: {"touched": [], "nav": {}, "readme": {}, "conformance": conf},
        register_pair=lambda *a, **kw: {"registered": False},
        find_twin_pair=lambda *a: None, replay_guards=lambda *a: [], red_guards=lambda g: [])
    monkeypatch.setattr(D, "_load_integrate_module", lambda: nbci)
    monkeypatch.setattr(D, "delivery_source_drift", lambda *a: ({"drift": "none"}, "base"))
    result = _resume(args)
    assert result["verdict"] == "pr-created", result
    line = f"- Entrée de conformité Rust `{entry}` : {why}."
    assert (line in calls["patched_body"]) is stale


# ------------------------------------------------ 20/12, grain #32884 (CoursIA PR #32892)
# A post-delivery revision whose verifier call was refused by a provider rate limit ends
# `verify-error`. The scheduler relaunched it with `--verify-from` on its own trace and the
# driver refused it before any model call: the held-branch preflight read the PR's pushed
# branch as a first pass's leftover, and run_revision would have answered
# `refused-pr-revision-recovery-required` next. The resume is admitted again like a first
# revision (open PR, head, remote, local branch), re-gates and re-verifies the paid build.

def _crashed_revision(tmp_path, args, pre_backup=True):
    """The trace a revision leaves when its verifier crashed, and what its round left on
    disk: the operator cell applied to the build and executed, and the build BEFORE the
    operator cells kept as the round's own backup (`operator_revisions[-1].draft_backup`,
    which the pushed notebook is composed from, ms#2294)."""
    import shutil
    from pathlib import Path
    path = Path(args.revise_from)
    prior = json.loads(path.read_text(encoding="utf-8"))
    built = Path(prior["built_notebook"]["path"])
    backup = built.with_name(f"{built.stem}.op0{built.suffix}")
    if pre_backup:
        shutil.copy2(built, backup)
    nb = json.loads(built.read_text(encoding="utf-8"))
    nb["cells"][1].update({"source": [OP_CODE], "execution_count": 1, "outputs": [
        {"output_type": "stream", "name": "stdout", "text": ["0.5\n"]}]})
    built.write_text(json.dumps(nb, ensure_ascii=False), encoding="utf-8")
    prior.update({"verdict": "verify-error", "last_content_verdict": "built-executed-ok",
                  "verify": {"verdict": "error", "error": "429 rate limit"},
                  "revised_from": {"mode": "pr"},
                  "operator_revisions": [{"path": str(path.with_name("op.json")),
                                          "sha256": "0" * 64, "cells": [1], "note": "",
                                          "draft_backup": str(backup), "addressed": [],
                                          "contested": [], "applied": "2026-11-29T15:30:00Z"}]})
    prior["stages"]["pr_revision"] = {
        "number": 123, "branch": BRANCH, "head_sha": HEAD, "repo": "owner/repo",
        "cells": [{"idx": 1, "cell_type": "code"}], "main_blob": None}
    path.write_text(json.dumps(prior), encoding="utf-8")
    args.verify_from, args.revise_from, args.operator_cells = str(path), None, None
    return path


def test_the_verify_resume_of_a_revision_whose_verifier_crashed_is_delivered(monkeypatch,
                                                                           tmp_path):
    args, calls = setup_revision(monkeypatch, tmp_path)
    _crashed_revision(tmp_path, args)
    result = _resume(args)
    assert result["verdict"] == "pr-created", result
    assert result["revised_from"]["mode"] == "pr"
    assert result["pr_revision"]["pushed_sha"] == NEW
    assert result["stages"]["pr_revision"]["cells"] == [{"idx": 1, "cell_type": "code"}]
    assert calls["kernels"] == 0 and len(calls["push"]) == 1     # the paid build, re-verified
    assert calls["push"][0][1]["lease"] is None
    assert ("checkout", "-B", BRANCH) in calls["git"]
    assert ("fetch", "-q", "--no-write-fetch-head", "origin",
            f"+refs/heads/{BRANCH}:{HEAD_REF}") in calls["git"]
    # what lands on the PR is the DELIVERED notebook with the revised cell alone
    pushed = json.loads((tmp_path / "wt" / NB_REL).read_text(encoding="utf-8"))
    delivered = json.loads(calls["delivered"])
    assert pushed["cells"][1]["source"] == [OP_CODE]
    assert pushed["cells"][0] == delivered["cells"][0]              # its nav link stays
    assert pushed["metadata"]["coursia"]["id"] == STABLE_ID         # its stable id stays
    assert result["pr"]["revision_notebook"]["revised"] == [1]


@pytest.mark.parametrize("options,expected", [
    ({"live_head": LIVE}, "refused-pr-revision-head-moved:" + LIVE),
    ({"state": "closed"}, "refused-pr-revision-pr-closed:closed"),
    ({"fetch_ok": False}, "refused-pr-revision-head-absent"),
    ({"max_stage": 4}, "refused-pr-revision-max-stage:4"),
    ({"revise_rounds": 2}, "refused-pr-revision-revise-rounds:2"),
    # the composition's own inputs, refused BEFORE the verifier is paid again -- at
    # admission, with a first revision's own names since ms#2294's review answer (21/12)
    ({"pre_backup": False}, "refused-pr-revision-notebook:pre-revision-build-missing"),
    ({"delivered": None}, "refused-pr-revision-notebook:delivered-unreadable"),
])
def test_the_readmitted_resume_keeps_every_revision_refusal(monkeypatch, tmp_path, options,
                                                           expected):
    options = dict(options)
    pre_backup = options.pop("pre_backup", True)
    args, calls = setup_revision(monkeypatch, tmp_path, **options)
    _crashed_revision(tmp_path, args, pre_backup=pre_backup)
    assert _resume(args)["verdict"] == expected
    assert calls["kernels"] == 0 and not calls["push"]


def test_the_recovery_refuses_a_notebook_no_round_can_change_like_a_first_revision(
        monkeypatch, tmp_path):
    """ms#2294's review answer (NanoClaw P2), merged 21/12: the recovery of a crashed
    revision used to refuse its two notebook inputs under names of its own; they are its
    first revision's refusals now -- same organ, same reasons, same prefix, so the
    scheduler reads an admission failure, never a failed run -- and the recovery gains
    every reason that organ decides before a round (here: the cell count)."""
    from pathlib import Path
    import nb_coder_scheduler as S
    def refused(**options):
        pre_backup = options.pop("pre_backup", True)
        args, calls = setup_revision(monkeypatch, tmp_path, **options)
        _crashed_revision(tmp_path, args, pre_backup=pre_backup)
        result = _resume(args)
        assert calls["kernels"] == 0 and not calls["push"], result
        return result, calls
    result, _ = refused(pre_backup=False)
    assert result["verdict"] == "refused-pr-revision-notebook:pre-revision-build-missing"
    assert result["stages"]["pr_revision_precheck"]["reason"] == "pre-revision-build-missing"
    result, calls = refused(delivered=None)
    assert result["verdict"] == "refused-pr-revision-notebook:delivered-unreadable"
    assert calls["blobs"] == [f"{HEAD}:{NB_REL}"]       # read once, at admission
    assert "pr_revision" not in result["stages"]        # nothing to recover from
    result, _ = refused(delivered=json.dumps({"cells": []}).encode("utf-8"))
    assert result["verdict"].startswith("refused-pr-revision-notebook:cell-count:"), result
    for reason in ("pre-revision-build-missing", "delivered-unreadable", "cell-count:a,b"):
        assert S.failure_class(f"refused-pr-revision-notebook:{reason}") == "admission"
    src = Path(D.__file__).read_text(encoding="utf-8")
    for old in ("refused-pr-revision-pre-revision-build-missing",
                "refused-pr-revision-delivered-unreadable"):
        assert old not in src, old


@pytest.mark.parametrize("verdict", ["verify-reject", "pr-revision-push-failed",
                                     "pr-revision-read-failed", "refused-pr-revision-drift-unmeasured"])
def test_a_revision_trace_that_was_judged_is_still_never_recovered(monkeypatch, tmp_path,
                                                                  verdict):
    from pathlib import Path
    args, calls = setup_revision(monkeypatch, tmp_path)
    path = Path(args.revise_from)
    prior = json.loads(path.read_text(encoding="utf-8"))
    prior.update({"verdict": verdict, "revised_from": {"mode": "pr"}})
    prior["stages"]["pr_revision"] = {"number": 123, "branch": BRANCH, "head_sha": HEAD}
    path.write_text(json.dumps(prior), encoding="utf-8")
    args.verify_from, args.revise_from, args.operator_cells = str(path), None, None
    assert _resume(args)["verdict"] == "refused-pr-revision-recovery-required"
    assert calls["kernels"] == 0 and not calls["push"] and not calls["gh"]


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
    result = _resume(args)
    assert result["verdict"] == f"source-drifted:{drift}"
    assert not calls["push"]
    # 22/12 (CoursIA#33813): refused before the kernel run and the verifier call are paid
    assert calls["kernels"] == 0 and calls["verify"] == []
    assert result["resume_source_drift"]["source"] == "Series/Source.ipynb"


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
    # (the preflight deletes its own temporary ref with `update-ref -d`: not a move)
    assert not any(cmd[:1] == ("update-ref",) and "-d" not in cmd for cmd in calls["git"])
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
    monkeypatch.setattr(D.time, "sleep", lambda s: None)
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
    # the stale local ref was fast-forwarded with its old value as the guard (the
    # preflight's deletion of its own temporary ref is not an update)
    upd = [cmd for cmd in calls["git"] if cmd[:1] == ("update-ref",) and "-d" not in cmd]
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
    # (the preflight deletes its own temporary ref with `update-ref -d`: not a move)
    assert not any(cmd[:1] == ("update-ref",) and "-d" not in cmd for cmd in calls["git"])


def test_checked_out_stale_branch_is_refused_at_admission(monkeypatch, tmp_path):
    refs = {f"refs/heads/{BRANCH}": OLD}
    listing = f"worktree /x\nHEAD {OLD}\nbranch refs/heads/{BRANCH}"
    args, calls = setup_revision(monkeypatch, tmp_path, refs=refs, worktrees=listing)
    result = _resume(args)
    assert result["verdict"] == "refused-pr-revision-local-branch-mismatch"
    assert result["local_branch"]["reason"] == "checked-out"
    assert calls["kernels"] == 0 and not calls["push"]
    assert refs[f"refs/heads/{BRANCH}"] == OLD


# ---------------------------------------------------- 20/12, grain #33070 (CoursIA#33087)
# `.git/FETCH_HEAD` is written by ANY fetch of the shared repository. A foreign fetch that
# finished between the revision preflight's own fetch and its read of FETCH_HEAD made the
# preflight read the tip of main for the PR branch's and refuse a revision whose head had
# not moved (`refused-pr-revision-head-moved:1d90b098...`). The PR head is now fetched
# into a ref the driver owns, and a fetch that loses a ref lock is made again.

def test_revision_preflight_reads_its_own_ref_never_fetch_head(monkeypatch, tmp_path):
    args, calls = setup_revision(monkeypatch, tmp_path, fetch_head="1d90b098" + "0" * 32)
    result = _resume(args)
    assert result["verdict"] == "pr-created", result
    refspec = f"+refs/heads/{BRANCH}:{HEAD_REF}"
    assert ("fetch", "-q", "--no-write-fetch-head", "origin", refspec) in calls["git"]
    assert ("rev-parse", "--verify", f"{HEAD_REF}^{{commit}}") in calls["git"]
    assert ("update-ref", "-d", HEAD_REF) in calls["git"]     # read once, then gone
    assert not any("FETCH_HEAD" in " ".join(cmd) for cmd in calls["git"])


@pytest.mark.parametrize("options,expected", [
    ({"fetched": "c" * 40}, "refused-pr-revision-head-moved:" + "c" * 40),
    ({"fetch_ok": False}, "refused-pr-revision-head-absent"),
])
def test_revision_preflight_still_refuses_on_its_own_ref(monkeypatch, tmp_path, options,
                                                         expected):
    args, calls = setup_revision(monkeypatch, tmp_path, **options)
    assert _resume(args)["verdict"] == expected
    assert calls["kernels"] == 0 and not calls["push"]


def test_a_git_without_no_write_fetch_head_fetches_as_before(monkeypatch, tmp_path):
    args, calls = setup_revision(monkeypatch, tmp_path)
    installed = D._git
    seen = []

    def git(wt, *argv, **kw):
        seen.append(argv)
        if "--no-write-fetch-head" in argv:
            return 1, "error: unknown option `no-write-fetch-head'"
        return installed(wt, *argv, **kw)
    monkeypatch.setattr(D, "_git", git)
    assert _resume(args)["verdict"] == "pr-created"
    refspec = f"+refs/heads/{BRANCH}:{HEAD_REF}"
    assert [a for a in seen if a[:1] == ("fetch",)] == [
        ("fetch", "-q", "--no-write-fetch-head", "origin", refspec),
        ("fetch", "-q", "origin", refspec)]


@pytest.mark.parametrize("answers,rc,attempts,sleeps", [
    # the two measured messages, then the same fetch succeeding
    ([(1, "error: cannot lock ref 'refs/remotes/origin/main': is at 134fe0059eaef but "
         "expected 2426daccbcb8"),
      (1, "fatal: cannot lock ref 'refs/remotes/origin/main': Unable to create "
          "'D:/CoursIA/.git/refs/remotes/origin/main.lock': File exists."),
      (0, "")], 0, 3, [2.0, 4.0]),
    # a race that lasts: the fetch is given up, as a fetch failure, after three attempts
    ([(1, "error: cannot lock ref 'refs/remotes/origin/main': is at 134fe0059eaef but "
         "expected 2426daccbcb8")] * 3, 1, 3, [2.0, 4.0]),
    # any other failure is final: one attempt, no sleep
    ([(1, "fatal: unable to access 'https://github.com/': Could not resolve host")], 1, 1, []),
])
def test_a_fetch_that_loses_a_lock_race_is_made_again(monkeypatch, answers, rc, attempts,
                                                      sleeps):
    from pathlib import Path
    slept, calls = [], []
    monkeypatch.setattr(D.time, "sleep", slept.append)

    def git(wt, *argv, **kw):
        calls.append(argv)
        return answers[min(len(calls) - 1, len(answers) - 1)]
    monkeypatch.setattr(D, "_git", git)
    out_rc, out = D._git_fetch(Path("r"), "-q", "origin", "main")
    assert out_rc == rc and len(calls) == attempts and slept == sleeps
    assert all(a == ("fetch", "-q", "origin", "main") for a in calls)
    assert ("[fetch attempts:" in out) == (attempts > 1)


def test_a_revision_drift_is_measured_against_the_harness_own_main_ref(tmp_path):
    """A first run reads origin/main; a revision, whose branch is the PR head, fetches main
    into `refs/nb_coder/main` and measures against that: the remote-tracking ref is
    rewritten by every fetch of the shared repository (20/12, 07:09:52Z: a lock race on it
    left an approved build `refused-pr-revision-drift-unmeasured`)."""
    fetches, measured = [], []
    mod = SimpleNamespace(source_drift=lambda repo, base, src, main_rev="origin/main",
                                               old_blob=None: measured.append(main_rev)
                          or {"drift": "none"})
    mp = pytest.MonkeyPatch()
    try:
        mp.setattr(D, "_load_drift_module", lambda: mod)
        mp.setattr(D, "_git_fetch", lambda wt, *a, **kw: fetches.append(a) or (0, ""))
        first = D.stage5_source_drift(tmp_path, "S/T.ipynb", rebase=False)
        revision = D.stage5_source_drift(tmp_path, "S/T.ipynb", rebase=False,
                                         main_rev=D.NB_MAIN_REF)
    finally:
        mp.undo()
    assert first == {"drift": "none", "main_rev": "origin/main"}
    assert revision == {"drift": "none", "main_rev": D.NB_MAIN_REF}
    assert fetches == [("-q", "origin", "main"),
                       ("-q", "origin", "+refs/heads/main:refs/nb_coder/main")]
    assert measured == ["origin/main", "refs/nb_coder/main"]


def test_a_resume_that_stops_before_stage_5_measures_no_drift(monkeypatch, tmp_path):
    """--max-stage 4 delivers nothing: the source's drift is not its question."""
    from pathlib import Path
    from test_nb_coder_operator_cells import _args as args_of, _trace as trace_of
    _harness(monkeypatch, verdicts=[("approve", [])])
    trace = Path(trace_of(tmp_path, create_mode={"source": "Series/Source.ipynb"}))
    monkeypatch.setattr(D, "_prior_src_nb", lambda *a: tmp_path / "twin.ipynb")
    monkeypatch.setattr(D, "stage5_source_drift", lambda *a, **k: pytest.fail("measured"))
    args = args_of(tmp_path, trace, _payload(tmp_path, OP), revise_rounds=0, max_stage=4)
    result = _resume(args)
    assert result["verdict"] == "verify-approved", result
    assert "resume_source_drift" not in result


def test_a_revision_whose_drift_fetch_keeps_losing_the_lock_is_refused_unmeasured(tmp_path):
    mod = SimpleNamespace(source_drift=lambda repo, base, src, main_rev="origin/main",
                                               old_blob=None: {"drift": "unmeasured"})
    mp = pytest.MonkeyPatch()
    try:
        mp.setattr(D, "_load_drift_module", lambda: mod)
        mp.setattr(D, "_git_fetch", lambda wt, *a, **kw: (1, "error: cannot lock ref"))
        drift = D.stage5_source_drift(tmp_path, "S/T.ipynb", rebase=False,
                                      main_rev=D.NB_MAIN_REF)
    finally:
        mp.undo()
    assert drift["fetch_error"] and drift["drift"] == "unmeasured"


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
    assert calls["blobs"] == [f"{HEAD}:{NB_REL}"] * 2     # the admission, then stage 5
    assert "id stable" in calls["patched_body"]
    assert "cellules de code non révisées dont la sortie a changé : 1" in calls["patched_body"]
    assert "2 cellules de code exécutées dans l'ordre sur un noyau neuf, 0 en erreur" in calls["patched_body"]
    assert "code réexécuté" not in calls["patched_body"]
    assert ("checkout", "-B", BRANCH) in calls["git"] and calls["push"][0][1]["lease"] is None


def test_the_replay_line_says_what_the_kernel_ran():
    """« code réexécuté : 0 » was read as « nothing was run » (CoursIA#33101 and #33087, 22/12)."""
    runs = [{"cell": 1, "ok": True}, {"cell": 3, "ok": False}]
    assert D.replayed_cells({"execution": runs}).startswith("2 cellules de code exécutées")
    assert D.replayed_cells({"execution": runs}).endswith("1 en erreur")
    assert D.replayed_cells({}) == "non mesuré"
    kept = [{"exec": "kept-markdown-only"}]
    assert D.replayed_cells({"execution": runs, "operator_revisions": kept}).startswith("aucun, seule la prose")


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


# A refusal of a revision's notebook pushes nothing and leaves the worktree alone. Since
# review NanoClaw on ms#2294 it has two places, both pinned at the end of this file: what
# no round can change is refused at admission (before any git gesture on the worktree),
# what the round decides at stage 5 (after the round, before any git gesture).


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
    monkeypatch.setattr(D, "_git_blob_detail",
                        lambda wt, spec, **kw: blobs.append(spec) or (held_bytes, ""))
    ok = D.revision_notebook(pr_revision, rec, tmp_path / "wt", NB_REL, build)
    assert "data" in ok and "reason" not in ok, ok
    assert blobs == [f"{HEAD}:{NB_REL}"]
    pushed = json.loads(ok["data"])
    assert pushed["metadata"]["coursia"]["id"] == STABLE_ID
    assert pushed["cells"][1]["source"] == ["print(round(1 - 0.5, 3))"]
    assert ok["summary"]["revised"] == [1] and len(ok["sha256"]) == 64
    monkeypatch.setattr(D, "_git_blob_detail", lambda *a, **k: (None, "absent:fatal: no path"))
    refused = D.revision_notebook(pr_revision, rec, tmp_path / "wt", NB_REL, build)
    assert refused["reason"] == "delivered-unreadable"
    assert "(absent:fatal: no path)" in refused["error"]     # the state is in the detail
    monkeypatch.setattr(D, "_git_blob_detail",
                        lambda *a, **k: (json.dumps(delivered).encode(), ""))
    assert D.revision_notebook(pr_revision, rec, tmp_path / "wt", NB_REL,
                               build)["reason"] == "delivered-format"
    monkeypatch.setattr(D, "_git_blob_detail", lambda *a, **k: (held_bytes, ""))
    assert D.revision_notebook(pr_revision, rec, tmp_path / "wt", NB_REL,
                               tmp_path / "absent.ipynb")["reason"] == "build-unreadable"
    assert D.revision_notebook(pr_revision, {}, tmp_path / "wt", NB_REL,
                               build)["reason"] == "pre-revision-build-missing"


# ------------------------------------------ 21/12, review NanoClaw on ms#2294 (P2, P3-1 .. P3-6)
# A post-delivery revision has no model pass (`--revise-rounds 0`), yet an unreadable
# delivered notebook still cost the round that precedes stage 5 -- operator cells applied,
# notebook executed, gates, verifier -- to end in a refusal that needed none of it. What no
# round can change is refused at admission (`precheck_pr_revision`), read-only; what depends
# on the state after execution is left to stage 5.

def _mutate(tmp_path, change):
    """The delivered notebook with `change` made on it, in the repo's own serialisation."""
    nb = json.loads(_delivered(tmp_path))
    change(nb)
    return json.dumps(nb, indent=1, sort_keys=True, ensure_ascii=False).encode("utf-8") + b"\n"


def _drop_build(tmp_path):
    (tmp_path / "nb_8_built.ipynb").unlink()


def _spoil_build(tmp_path):
    (tmp_path / "nb_8_built.ipynb").write_bytes(b"not json")


def _index_out_of_range(tmp_path):
    _payload(tmp_path, {"cells": [dict(OP["cells"][0], idx=9)], "addressed": OP["addressed"]})


# (id, setup_revision options, what is made incoherent once the harness stands, the reason)
BEFORE_THE_ROUND = [
    ("not-utf8", lambda tp: {"delivered": b"\xff\xfe du latin-1"}, None, "delivered-unreadable"),
    ("no-cells", lambda tp: {"delivered": b"[]"}, None, "delivered-unreadable"),
    ("default-separators",
     lambda tp: {"delivered": json.dumps(json.loads(_delivered(tp))).encode("utf-8")},
     None, "delivered-format"),
    ("cell-count", lambda tp: {"delivered": _mutate(
        tp, lambda nb: nb["cells"].append(dict(nb["cells"][2])))}, None,
     "cell-count:delivered=5,pre-revision=4"),
    ("nbformat", lambda tp: {"delivered": _mutate(
        tp, lambda nb: nb.__setitem__("nbformat_minor", 4))}, None, "nbformat-changed"),
    ("metadata-unreadable", lambda tp: {"delivered": _mutate(
        tp, lambda nb: nb.__setitem__("metadata", "x"))}, None, "notebook-metadata-unreadable"),
    ("build-gone", lambda tp: {}, _drop_build, "pre-revision-build-missing"),
    ("build-unreadable", lambda tp: {}, _spoil_build, "build-unreadable"),
    ("index-out-of-range", lambda tp: {}, _index_out_of_range, "revised-cell-out-of-range:9"),
]


@pytest.mark.parametrize("name, options, after, reason", BEFORE_THE_ROUND,
                         ids=[case[0] for case in BEFORE_THE_ROUND])
def test_what_no_round_can_change_is_refused_before_the_round(monkeypatch, tmp_path, name,
                                                              options, after, reason):
    """P2: each of these refusals was decided at stage 5, after the operator cells were
    applied and the notebook executed, gated and verified. They come from the admission
    now, with the reason stage 5 would have given after all of it."""
    args, calls = setup_revision(monkeypatch, tmp_path, **options(tmp_path))
    if after:
        after(tmp_path)
    result = _resume(args)
    assert result["verdict"] == f"refused-pr-revision-notebook:{reason}", result
    precheck = result["stages"]["pr_revision_precheck"]
    assert precheck["reason"] == reason and precheck["detail"], precheck
    assert result.get("pr") is None
    assert calls["kernels"] == 0 and not calls["executed"]       # none of the round ran
    assert calls["blobs"] == [f"{HEAD}:{NB_REL}"]                # the precheck's single read
    assert not calls["push"] and not any("PATCH" in cmd for cmd in calls["gh"])
    assert not any(cmd[:1] in (("checkout",), ("commit",), ("push",), ("add",))
                   for cmd in calls["git"])
    assert not (tmp_path / "wt" / NB_REL).exists()


def test_the_precheck_is_read_only(monkeypatch, tmp_path):
    """P2, the path: right after the PR head is checked and the local branch
    fast-forwarded -- one `git cat-file`, one file read. The worktree is not restored, the
    operator cells are not applied, no kernel starts."""
    args, calls = setup_revision(monkeypatch, tmp_path, delivered=b"{not json")
    monkeypatch.setattr(D, "restore_worktree", lambda *a, **k: pytest.fail("worktree restored"))
    monkeypatch.setattr(D, "apply_operator_cells",
                        lambda *a, **k: pytest.fail("operator cells applied"))
    result = _resume(args)
    assert result["verdict"] == "refused-pr-revision-notebook:delivered-unreadable", result
    precheck = result["stages"]["pr_revision_precheck"]
    assert set(precheck) == {"reason", "detail"} and "delivered-unreadable" in precheck["detail"]
    assert result.get("pr") is None and not (tmp_path / "wt" / NB_REL).exists()
    assert not calls["push"] and not any("PATCH" in cmd for cmd in calls["gh"])
    assert not any(cmd[:2] == ("checkout", "-B") for cmd in calls["git"])
    assert calls["kernels"] == 0 and not calls["executed"]
    assert calls["blobs"] == [f"{HEAD}:{NB_REL}"]


def test_an_absent_delivered_notebook_names_its_state_at_admission(monkeypatch, tmp_path):
    """P3-3 end to end: the refusal says which of the reader's three states it is."""
    args, calls = setup_revision(monkeypatch, tmp_path, delivered=None)
    result = _resume(args)
    assert result["verdict"] == "refused-pr-revision-notebook:delivered-unreadable", result
    detail = result["stages"]["pr_revision_precheck"]["detail"]
    assert f"at {HEAD[:12]}:{NB_REL} (absent:" in detail
    assert calls["kernels"] == 0 and not calls["push"]


def test_what_the_round_decides_is_still_refused_at_stage_five(monkeypatch, tmp_path):
    """The other half of P2: a reason that depends on the state AFTER execution
    (`PR_REVISION_POST_ROUND_REASONS`) is left to stage 5. Here the round's execution wrote
    `language_info` into the build: the round ran, and nothing is pushed."""
    args, calls = setup_revision(monkeypatch, tmp_path)
    real = D.apply_operator_cells

    async def apply(rec, payload, info, *, built, **kw):
        out = await real(rec, payload, info, built=built, **kw)
        nb = json.loads(built.read_text(encoding="utf-8"))
        nb["metadata"]["language_info"] = {"name": "python"}
        built.write_text(json.dumps(nb), encoding="utf-8")
        return out
    monkeypatch.setattr(D, "apply_operator_cells", apply)
    result = _resume(args)
    wanted = "refused-pr-revision-notebook:notebook-metadata-changed:language_info"
    assert result["verdict"] == wanted, result
    assert result["pr"]["error"].endswith("nothing is pushed")
    assert "pr_revision_precheck" not in result["stages"]
    assert calls["kernels"] == 1 and calls["executed"]
    assert calls["blobs"] == [f"{HEAD}:{NB_REL}"] * 2      # the admission, then stage 5
    assert not calls["push"] and not (tmp_path / "wt" / NB_REL).exists()
    assert not any("PATCH" in cmd for cmd in calls["gh"])
    assert not any(cmd[:2] == ("checkout", "-B") for cmd in calls["git"])   # no git gesture


def test_the_precheck_leaves_to_stage_five_what_only_the_round_can_decide(monkeypatch, tmp_path):
    """The build before the operator cells stands for the revision build at admission: a
    difference the round may well create (`notebook-metadata-changed`,
    `delivered-code-differs`, `undeclared-change`) is not decided there."""
    from pathlib import Path
    args, _ = setup_revision(monkeypatch, tmp_path)
    prior = json.loads(Path(args.revise_from).read_text(encoding="utf-8"))
    delivered = _mutate(tmp_path, lambda nb: nb["metadata"].__setitem__(
        "language_info", {"name": "python"}))
    monkeypatch.setattr(D, "_git_blob_detail", lambda *a, **k: (delivered, ""))
    pr_revision = {"head_sha": HEAD, "cells": [{"idx": 1, "cell_type": "code"}]}
    assert D.precheck_pr_revision(pr_revision, prior, Path(args.repo), NB_REL) == {"ok": True}


@pytest.mark.parametrize("raw, detail", [
    (b"\xff\xfe", "not UTF-8"),
    (b"{not json", "not JSON"),
    (b"[]", "no array of cell objects"),
    (b'{"cells": [1]}', "no array of cell objects"),
    (b'{"cells": {}}', "no array of cell objects"),
])
def test_an_unreadable_delivered_notebook_is_a_refusal_never_an_exception(tmp_path, raw, detail):
    out = D.read_delivered_notebook(raw, "aaaa:Series/New-08.ipynb")
    assert out["reason"] == "delivered-unreadable" and detail in out["detail"]
    assert "Series/New-08.ipynb" in out["detail"]


def test_an_unreadable_blob_says_which_of_three_states_it_is(tmp_path, monkeypatch):
    """P3-3: an absent path, a git error and a timeout were one blank `None` -- the operator
    could not tell a notebook that is not in that revision (something to correct) from a
    promisor remote that did not answer (something to relaunch)."""
    import subprocess
    repo = tmp_path / "repo"
    repo.mkdir()
    sh = lambda *argv: subprocess.run(["git", "-C", str(repo), *argv], capture_output=True)
    sh("init", "-q")
    (repo / "nb.ipynb").write_bytes(b'{"cells": []}')
    sh("add", "nb.ipynb")
    sh("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "init")
    assert D._git_blob_detail(repo, "HEAD:nb.ipynb") == (b'{"cells": []}', "")
    assert D._git_blob(repo, "HEAD:nb.ipynb") == b'{"cells": []}'    # the wrapper, as before
    raw, why = D._git_blob_detail(repo, "HEAD:absent.ipynb")
    assert raw is None and why.startswith("absent:fatal:"), why
    assert "does not exist" in why
    nowhere = tmp_path / "nowhere"               # a directory that is no repository
    nowhere.mkdir()
    raw, why = D._git_blob_detail(nowhere, "HEAD:nb.ipynb")
    assert raw is None and why.startswith("git-error:") and "not a git repository" in why, why

    def expire(*a, **kw):
        raise subprocess.TimeoutExpired(["git", "cat-file"], 7)
    monkeypatch.setattr(D.subprocess, "run", expire)
    assert D._git_blob_detail(repo, "HEAD:nb.ipynb", timeout=7) == \
        (None, "timeout:git cat-file gave no answer in 7 s")

    def no_git(*a, **kw):
        raise FileNotFoundError("git")
    monkeypatch.setattr(D.subprocess, "run", no_git)
    assert D._git_blob_detail(repo, "HEAD:nb.ipynb") == (None, "git-error:FileNotFoundError")

    def remote(*a, **kw):
        return SimpleNamespace(returncode=128, stdout=b"", stderr=(
            b"fatal: unable to access 'https://user:s3cret-token@github.com/o/r.git/': "
            b"Could not resolve host: github.com\na second line is not read"))
    monkeypatch.setattr(D.subprocess, "run", remote)
    assert D._git_blob_detail(repo, "HEAD:nb.ipynb") == (
        None, "git-error:fatal: unable to access 'https://***@github.com/o/r.git/': "
              "Could not resolve host: github.com")
    monkeypatch.setattr(D.subprocess, "run", lambda *a, **k: SimpleNamespace(
        returncode=1, stdout=b"", stderr=b""))
    assert D._git_blob_detail(repo, "HEAD:nb.ipynb") == (None, "git-error")
    monkeypatch.setattr(D.subprocess, "run", lambda *a, **k: SimpleNamespace(
        returncode=128, stdout=b"", stderr=b"fatal: Not a valid object name HEAD\n"))
    assert D._git_blob_detail(repo, "HEAD:nb.ipynb") == \
        (None, "absent:fatal: Not a valid object name HEAD")


def test_composition_refuses_a_negative_index_and_an_unreadable_metadata(tmp_path):
    """P3-1: two guards no test had reached."""
    delivered, built, pre = _three(tmp_path)
    assert _compose(delivered, built, pre, revised=[-1]) == \
        {"ok": False, "reason": "revised-cell-out-of-range:-1"}
    assert _compose(delivered, built, pre, revised=[1, -3, 9]) == \
        {"ok": False, "reason": "revised-cell-out-of-range:-3,1,9"}
    for side in (delivered, built):
        kept = side["metadata"]
        side["metadata"] = ["not", "an", "object"]
        assert _compose(delivered, built, pre) == \
            {"ok": False, "reason": "notebook-metadata-unreadable"}
        side["metadata"] = None
        assert _compose(delivered, built, pre) == \
            {"ok": False, "reason": "notebook-metadata-unreadable"}
        side["metadata"] = kept


# The twelve serialisations, written out longhand on purpose -- not by the comprehension
# `_serialisation_forms` uses: a loop narrowed there (`for indent in (1,)`, one of the
# review's surviving mutants) fails here, not by construction.
FORMS = [
    {"indent": 1, "sort_keys": True, "ensure_ascii": False},
    {"indent": 1, "sort_keys": True, "ensure_ascii": True},
    {"indent": 1, "sort_keys": False, "ensure_ascii": False},
    {"indent": 1, "sort_keys": False, "ensure_ascii": True},
    {"indent": 2, "sort_keys": True, "ensure_ascii": False},
    {"indent": 2, "sort_keys": True, "ensure_ascii": True},
    {"indent": 2, "sort_keys": False, "ensure_ascii": False},
    {"indent": 2, "sort_keys": False, "ensure_ascii": True},
    {"indent": None, "sort_keys": True, "ensure_ascii": False, "separators": (",", ":")},
    {"indent": None, "sort_keys": True, "ensure_ascii": True, "separators": (",", ":")},
    {"indent": None, "sort_keys": False, "ensure_ascii": False, "separators": (",", ":")},
    {"indent": None, "sort_keys": False, "ensure_ascii": True, "separators": (",", ":")},
]


def _cells_at(text):
    """Where the root `cells` array of a text starts and ends, read without the driver."""
    start = text.index("[", text.index('"cells"'))
    cells, end = json.JSONDecoder().raw_decode(text, idx=start)
    return start, end, cells


def _unsorted(obj):
    """The same object with every object's keys in an order that is not the sorted one.
    `_cells_span` reads the CELLS array: on a notebook whose cell keys already are in
    sorted order it cannot tell `sort_keys` apart -- and need not, both forms rewrite such
    an array byte for byte."""
    if isinstance(obj, dict):
        return dict((k, _unsorted(v)) for k, v in reversed(list(obj.items())))
    return [_unsorted(v) for v in obj] if isinstance(obj, list) else obj


@pytest.mark.parametrize("tail", ["\n", ""], ids=["newline", "no-newline"])
@pytest.mark.parametrize("kw", FORMS, ids=lambda kw: f"i{kw['indent']}-sorted{int(kw['sort_keys'])}"
                                                   f"-ascii{int(kw['ensure_ascii'])}")
def test_each_of_the_twelve_serialisations_is_found_and_kept(tmp_path, kw, tail):
    """P3-2: the tests pinned two of the twelve serialisations `_cells_span` tries; three
    narrowed loops survived the review's mutants."""
    nb = _unsorted(json.loads(_delivered(tmp_path)))     # "Synthèse." is not ASCII
    text = json.dumps(nb, **kw) + tail
    start, end, cells = _cells_at(text)
    assert cells == nb["cells"]
    pad = " " * (kw["indent"] or 0)
    assert D._cells_span(text, nb["cells"]) == (start, end, kw, pad)
    assert D._nb_style(text, nb) == {"kw": kw, "tail": tail}
    crlf = text.replace("\n", "\r\n")         # the same file with CRLF line endings
    assert D._cells_span(crlf, nb["cells"]) == (
        start + text[:start].count("\n"), end + text[:end].count("\n"), kw, pad)


def test_the_default_separators_are_refused_on_purpose(tmp_path):
    """The decision the review asked for: `json.dumps(nb)`'s own separators are NOT one of
    the twelve, and a delivered file written that way is refused `delivered-format` -- at
    admission, by name -- never rewritten. Measured on the CoursIA checkout on 21/12 (2756
    notebooks, read-only): 2702 hold their cells array in one of the twelve (2501 in
    nbformat's own form, 201 unsorted), none in the default separators, 53 in another
    serialisation altogether -- 49 .NET Interactive notebooks (C#, F#, PowerShell), one
    Lean, three Python SOURCE notebooks; no Rust twin."""
    assert list(D._serialisation_forms()) == FORMS
    nb = json.loads(_delivered(tmp_path))
    text = json.dumps(nb)                     # separators (", ", ": "), no indent
    start, end, cells = _cells_at(text)
    assert cells == nb["cells"]                       # it IS the notebook's cells array…
    assert D._cells_span(text, nb["cells"]) is None   # …in a form the harness never writes
    assert D._nb_style(text, nb) == {
        "kw": {"indent": 1, "sort_keys": True, "ensure_ascii": False}, "tail": "\n"}


def _mostly(segment):
    return D._mostly_crlf(segment)


@pytest.mark.parametrize("segment, mostly", [
    ("a\nb\n", False), ("a\r\nb\r\n", True), ("a\r\nb\n", False), ("a\nb\r\n\r\n", True),
    ("", False), ("no line ending at all", False)])
def test_the_cells_take_the_ending_most_of_their_own_lines_use(segment, mostly):
    """P3-4, the rule: counted on the array ALONE -- not `any CRLF writes CRLF` (the old
    rule, which one foreign line was enough to trigger), not on the whole file either."""
    assert _mostly(segment) is mostly


def _mixed(tmp_path, array):
    """A delivered file whose root cells array and its surroundings do not share a line
    ending: `(bytes, prefix, suffix)` -- the bytes outside the array, as delivered.
    `array`: "lf" (an LF array in a CRLF file), "crlf" (a CRLF array in an LF file),
    "one-crlf-line" (an LF array where one line only ends in CRLF, in a CRLF file)."""
    nb = json.loads(_delivered(tmp_path))
    text = json.dumps(nb, indent=1, sort_keys=True, ensure_ascii=False) + "\n"
    start, end, _, _ = D._cells_span(text, nb["cells"])
    head, cells, tail = text[:start], text[start:end], text[end:]
    if array == "crlf":
        cells = cells.replace("\n", "\r\n")
    else:
        head, tail = head.replace("\n", "\r\n"), tail.replace("\n", "\r\n")
    if array == "one-crlf-line":
        cells = cells.replace("\n", "\r\n", 1)
    enc = lambda s: s.encode("utf-8")
    return b"\xef\xbb\xbf" + enc(head + cells + tail), enc(head), enc(tail)


@pytest.mark.parametrize("array", ["lf", "one-crlf-line", "crlf"])
def test_mixed_line_endings_stay_where_the_delivery_put_them(monkeypatch, tmp_path, array):
    """P3-4: one CRLF anywhere rewrote the WHOLE file to CRLF -- what the delivery had
    written with LF outside the cells array was lost. Outside the array the delivered
    bytes are pushed back as they are; inside, the new cells take the ending most of the
    array's own lines use."""
    raw, head, tail = _mixed(tmp_path, array)
    args, calls = setup_revision(monkeypatch, tmp_path, delivered=raw)
    assert _resume(args)["verdict"] == "pr-created", calls
    pushed = (tmp_path / "wt" / NB_REL).read_bytes()
    assert pushed.startswith(b"\xef\xbb\xbf" + head) and pushed.endswith(tail)
    body = pushed[3 + len(head):len(pushed) - len(tail)].decode("utf-8")
    rendered = D._render_cells(json.loads(body), {"indent": 1, "sort_keys": True,
                                                  "ensure_ascii": False}, " ")
    assert body == rendered.replace("\n", "\r\n" if array == "crlf" else "\n")


def test_indices_that_are_not_lists_of_objects_are_a_refusal_not_a_crash(monkeypatch, tmp_path):
    """P3-5: "never raises" was overstated -- `cells: [1]` and `inserted: [2]` raised
    AttributeError out of two unchecked `.get`. Refused before anything is read."""
    from pathlib import Path
    args, _ = setup_revision(monkeypatch, tmp_path)
    monkeypatch.setattr(D, "_git_blob_detail", lambda *a, **k: pytest.fail("blob was read"))
    build = tmp_path / "nb_8_built.ipynb"
    for pr_revision, graft in [({"head_sha": HEAD, "cells": [1]}, None),
                               ({"head_sha": HEAD, "cells": [None, {"idx": 1}]}, None),
                               ({"head_sha": HEAD, "cells": [{"idx": 1}]}, {"inserted": [2]}),
                               ({"head_sha": HEAD, "cells": [{"idx": 1}]}, ["a graft"]),
                               ({"head_sha": HEAD, "cells": [{"idx": 1}]}, "graft")]:
        out = D.revision_notebook(pr_revision, {}, tmp_path, NB_REL, build, graft=graft)
        assert out["reason"] == "indices-unreadable" and "nothing is pushed" in out["error"], out
    prior = json.loads(Path(args.revise_from).read_text(encoding="utf-8"))
    out = D.precheck_pr_revision({"head_sha": HEAD, "cells": [1]}, prior, Path(args.repo), NB_REL)
    assert out["ok"] is False and out["reason"] == "indices-unreadable"


def test_the_notebook_refusals_of_a_revision_share_their_siblings_prefix():
    """P3-6: `pr-revision-refused:` was the only refusal of a revision that did not start
    with `refused-pr-revision-`. Source pin: the old name is gone; the new one is written
    in the two places that refuse a revision's notebook -- the admission and stage 5 -- on
    one line each (`test_nb_coder_revise.py` reads the stage-5 one there)."""
    from pathlib import Path
    src = Path(D.__file__).read_text(encoding="utf-8")
    assert "pr-revision-refused" not in src
    assert src.count('f"refused-pr-revision-notebook:') == 2
