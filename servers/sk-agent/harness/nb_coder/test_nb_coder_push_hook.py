# -*- coding: utf-8 -*-
"""The pre-push hook decision of ``_push_branch`` (ms#2312, measured 21/12 on CoursIA).

CoursIA's ``pre-push`` is the stock Git-LFS hook and its object store (34 260 packs) makes
``git lfs pre-push`` run 14-15 min on a branch that holds no LFS file. The push skips the
hook with ``--no-verify`` when, and only when, the hook is the stock one and no path of the
pushed commits is ``filter=lfs``. Every other case keeps the hook: unreadable repository,
other hook, LFS path, ``NBCODER_PUSH_KEEP_HOOK``."""

import subprocess

import pytest

import nb_coder_driver as d

STOCK_HOOK = (
    "#!/bin/sh\n"
    "command -v git-lfs >/dev/null 2>&1 || { printf >&2 \"\\n%s\\n\\n\" \"This repository is "
    "configured for Git LFS but 'git-lfs' was not found on your path.\"; exit 2; }\n"
    'git lfs pre-push "$@"\n'
)


def _git(cwd, *args, input_text=None):
    p = subprocess.run(["git", "-C", str(cwd), "-c", "user.name=t", "-c", "user.email=t@example.com",
                        "-c", "commit.gpgsign=false", *args], capture_output=True, text=True,
                       encoding="utf-8", errors="replace", input=input_text, timeout=120)
    assert p.returncode == 0, (args, p.stdout, p.stderr)
    return p.stdout.strip()


def _repo(tmp_path, hook=STOCK_HOOK):
    """A clone with an `origin` (bare) that knows `main`; one commit on main."""
    origin = tmp_path / "origin.git"
    _git(tmp_path, "init", "-q", "--bare", "-b", "main", str(origin))
    wt = tmp_path / "wt"
    _git(tmp_path, "init", "-q", "-b", "main", str(wt))
    (wt / ".gitattributes").write_text("*.pt filter=lfs diff=lfs merge=lfs -text\n"
                                       "*.pkl filter=lfs diff=lfs merge=lfs -text\n", encoding="utf-8")
    (wt / "README.md").write_text("# base\n", encoding="utf-8")
    _git(wt, "add", "-A")
    _git(wt, "commit", "-q", "-m", "base")
    _git(wt, "remote", "add", "origin", str(origin))
    _git(wt, "push", "-q", "-u", "origin", "main")
    if hook is not None:
        (wt / ".git" / "hooks").mkdir(exist_ok=True)
        (wt / ".git" / "hooks" / "pre-push").write_text(hook, encoding="utf-8")
    return wt, origin


def _branch_commit(wt, branch, files):
    _git(wt, "checkout", "-q", "-b", branch)
    for name, text in files.items():
        (wt / name).parent.mkdir(parents=True, exist_ok=True)
        (wt / name).write_text(text, encoding="utf-8")
    _git(wt, "add", "-A")
    _git(wt, "commit", "-q", "-m", "lane")


# ---------------------------------------------------------------- the hook file

def test_the_stock_lfs_hook_is_recognised_and_nothing_else():
    assert d._is_stock_lfs_hook(STOCK_HOOK)
    assert d._is_stock_lfs_hook("#!/bin/sh\n# installed by git lfs\n\n"
                                'command -v git-lfs >/dev/null 2>&1 || { exit 2; }\n'
                                'git lfs pre-push "$@"\n')
    assert not d._is_stock_lfs_hook(STOCK_HOOK + "npm test\n")          # one more line
    assert not d._is_stock_lfs_hook("#!/bin/sh\nnpm test\n")            # another hook
    assert not d._is_stock_lfs_hook(STOCK_HOOK.replace('git lfs pre-push "$@"', "git lfs pre-push"))
    assert not d._is_stock_lfs_hook("")
    assert not d._is_stock_lfs_hook("#!/bin/sh\n# comment only\n")


# ---------------------------------------------------------------- the decision

def test_skipped_for_a_stock_hook_and_no_lfs_path(tmp_path):
    wt, _ = _repo(tmp_path)
    _branch_commit(wt, "lane", {"Book-Rust.ipynb": "{}", "README.md": "# twin\n"})
    skip, why = d._push_skips_lfs_hook(wt, "lane")
    assert skip and "none LFS-filtered" in why and "2 changed path(s)" in why


def test_first_push_measures_the_range_from_origin_main(tmp_path):
    wt, _ = _repo(tmp_path)
    _branch_commit(wt, "lane", {"Book-Rust.ipynb": "{}"})
    _git(wt, "push", "-q", "origin", "lane")
    # the remote branch now exists: the range is read from it, not from main any more
    _git(wt, "commit", "-q", "--allow-empty", "-m", "second")
    skip, why = d._push_skips_lfs_hook(wt, "lane")
    assert skip and "no path changed" in why


def test_hook_runs_when_a_pushed_path_is_lfs_filtered(tmp_path):
    wt, _ = _repo(tmp_path)
    _branch_commit(wt, "lane", {"Book-Rust.ipynb": "{}", "data/weights.pkl": "x"})
    skip, why = d._push_skips_lfs_hook(wt, "lane")
    assert not skip and why == "LFS-filtered path in the push: data/weights.pkl"


def test_an_lfs_path_added_then_removed_in_the_range_still_runs_the_hook(tmp_path):
    wt, _ = _repo(tmp_path)
    _branch_commit(wt, "lane", {"data/model.pt": "x"})
    (wt / "data" / "model.pt").unlink()
    _git(wt, "add", "-A")
    _git(wt, "commit", "-q", "-m", "drop it")
    skip, why = d._push_skips_lfs_hook(wt, "lane")
    assert not skip and why == "LFS-filtered path in the push: data/model.pt"


def test_hook_runs_when_it_is_not_the_stock_one(tmp_path):
    wt, _ = _repo(tmp_path, hook=STOCK_HOOK + "echo policy\n")
    _branch_commit(wt, "lane", {"Book-Rust.ipynb": "{}"})
    skip, why = d._push_skips_lfs_hook(wt, "lane")
    assert not skip and "not the stock Git-LFS one" in why


def test_no_hook_is_reported_not_skipped(tmp_path):
    wt, _ = _repo(tmp_path, hook=None)
    _branch_commit(wt, "lane", {"Book-Rust.ipynb": "{}"})
    skip, why = d._push_skips_lfs_hook(wt, "lane")
    assert not skip and why == "no pre-push hook"


def test_hook_runs_when_the_push_range_is_unreadable(tmp_path):
    wt = tmp_path / "alone"
    _git(tmp_path, "init", "-q", "-b", "main", str(wt))
    (wt / ".git" / "hooks" / "pre-push").write_text(STOCK_HOOK, encoding="utf-8")
    (wt / "Book-Rust.ipynb").write_text("{}", encoding="utf-8")
    _git(wt, "add", "-A")
    _git(wt, "commit", "-q", "-m", "one")
    skip, why = d._push_skips_lfs_hook(wt, "lane")        # no origin, no origin/main
    assert not skip and why.startswith("hook decision unreadable")


def test_hook_runs_outside_a_repository(tmp_path):
    skip, why = d._push_skips_lfs_hook(tmp_path, "lane")
    assert not skip and why.startswith("hook decision unreadable")


def test_keep_hook_env_keeps_the_hook(tmp_path, monkeypatch):
    wt, _ = _repo(tmp_path)
    _branch_commit(wt, "lane", {"Book-Rust.ipynb": "{}"})
    monkeypatch.setenv(d.PUSH_KEEP_HOOK_ENV, "1")
    skip, why = d._push_skips_lfs_hook(wt, "lane")
    assert not skip and why == f"{d.PUSH_KEEP_HOOK_ENV} set"


# ---------------------------------------------------------------- the push itself

def test_push_carries_no_verify_only_when_the_hook_is_skipped(tmp_path, monkeypatch):
    seen = []

    def both(w, *args, timeout=300, **kw):
        seen.append(args)
        return 0, "To ../origin.git"
    monkeypatch.setattr(d, "_git_both", both)
    monkeypatch.setattr(d, "_push_skips_lfs_hook", lambda w, b: (True, "3 changed path(s), none LFS-filtered"))
    rc, out = d._push_branch(tmp_path, "lane")
    assert rc == 0 and seen == [("push", "-u", "--no-verify", "origin", "lane")]
    assert out == "To ../origin.git\n[push] pre-push hook skipped (--no-verify): 3 changed path(s), none LFS-filtered"
    seen.clear()
    monkeypatch.setattr(d, "_push_skips_lfs_hook", lambda w, b: (False, "LFS-filtered path in the push: a.pt"))
    rc, out = d._push_branch(tmp_path, "lane", lease="0" * 40)
    assert rc == 0 and "skipped" not in out
    assert seen == [("push", "-u", "--force-with-lease=refs/heads/lane:" + "0" * 40, "origin", "lane")]


def test_a_timed_out_push_is_still_judged_by_the_remote(tmp_path, monkeypatch):
    def both(w, *args, timeout=300, **kw):
        raise subprocess.TimeoutExpired(["git", *args], timeout)
    monkeypatch.setattr(d, "_git_both", both)
    monkeypatch.setattr(d, "_push_skips_lfs_hook", lambda w, b: (True, "why"))
    rc, out = d._push_branch(tmp_path, "lane", timeout=5)
    assert rc != 0 and out == "push timed out after 5 s (origin/lane not at HEAD)"


def test_real_push_lands_without_running_the_lfs_hook(tmp_path):
    """The stock hook answers exit 2 when git-lfs is absent and runs `git lfs pre-push`
    otherwise: on this branch it must not run at all, and the push must land."""
    wt, origin = _repo(tmp_path)
    _branch_commit(wt, "lane", {"Book-Rust.ipynb": "{}"})
    rc, out = d._push_branch(wt, "lane")
    assert rc == 0 and "[push] pre-push hook skipped (--no-verify)" in out, out
    head = _git(wt, "rev-parse", "HEAD")
    assert _git(wt, "ls-remote", "origin", "refs/heads/lane").split()[0] == head
    assert _git(origin, "rev-parse", "refs/heads/lane") == head


def test_env_and_lease_travel_with_the_skipped_hook(tmp_path, monkeypatch):
    seen = []

    def both(w, *args, timeout=300, **kw):
        seen.append((args, kw))
        return 0, ""
    monkeypatch.setattr(d, "_git_both", both)
    monkeypatch.setattr(d, "_push_skips_lfs_hook", lambda w, b: (True, "why"))
    env = {"GIT_CONFIG_COUNT": "0"}
    d._push_branch(tmp_path, "lane", timeout=5, env=env)
    assert seen == [(("push", "-u", "--no-verify", "origin", "lane"), {"env": env})]
