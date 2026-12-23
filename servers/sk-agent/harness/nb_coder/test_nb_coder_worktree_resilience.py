# --- provenance ---------------------------------------------------------------
# Authored here (22/12, ai-01:vllm) — no jsboige/vllm original.
# -----------------------------------------------------------------------------
"""What an interrupted `git worktree add` / `remove` leaves never blocks a grain (22/12).

Measured on ai-01 while CoursIA's shared clone was being repacked: `crashed:TimeoutExpired`
(#33485), then `worktree-refused:dirty` / `rebuild-failed` on every relaunch (#33489,
#33490). Real git on temporary repositories; only the timeouts are simulated."""
import importlib.util
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest

HERE = Path(__file__).resolve().parent


def _load(name):
    spec = importlib.util.spec_from_file_location(name, HERE / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


D = _load("nb_coder_driver")
S = _load("nb_coder_scheduler")
REAL_RUN = subprocess.run


def git(cwd, *args):
    p = REAL_RUN(["git", "-C", str(cwd), "-c", "user.name=t", "-c", "user.email=t@t", *args],
                 capture_output=True, text=True, encoding="utf-8")
    assert p.returncode == 0, p.stderr
    return p.stdout.strip()


@pytest.fixture
def repo(tmp_path):
    """A clone whose origin/main holds two files."""
    up = tmp_path / "up"
    up.mkdir()
    git(up, "init", "-q", "-b", "main")
    (up / "A.txt").write_text("a\n", encoding="utf-8")
    (up / "Dir").mkdir()
    (up / "Dir" / "N1.ipynb").write_text("{}\n", encoding="utf-8")
    git(up, "add", "-A")
    git(up, "commit", "-qm", "one")
    REAL_RUN(["git", "clone", "-q", str(up), str(tmp_path / "clone")], check=True,
             capture_output=True)
    return tmp_path / "clone"


def _slow(monkeypatch, verb, before=None):
    """`git worktree <verb>` runs out of its budget, after `before()` did its half."""
    seen = []

    def run(argv, **kw):
        if "worktree" in argv and verb in argv:
            seen.append(kw.get("timeout"))
            if before:
                before(argv)
            raise subprocess.TimeoutExpired(argv, kw.get("timeout"))
        return REAL_RUN(argv, **kw)

    monkeypatch.setattr(D.subprocess, "run", run)
    return seen


def test_an_add_that_runs_out_of_time_is_a_refusal_not_a_crash(monkeypatch, repo, tmp_path):
    seen = _slow(monkeypatch, "add")
    got = D.prepare_worktree(repo, tmp_path / "wt", False)
    assert got["ok"] is False and got["timed_out"] is True and got["refused"] == "add-timeout"
    assert seen == [D.WORKTREE_TIMEOUT_S] and D.WORKTREE_TIMEOUT_S >= 1800


def test_the_half_written_tree_of_a_killed_add_is_rebuilt(monkeypatch, repo, tmp_path):
    wt = tmp_path / "wt"

    def half(argv):
        # what a git killed mid-checkout leaves: a registered tree, files missing, and one
        # written but not in the index yet (untracked)
        REAL_RUN([*argv[:4], "add", "--no-checkout", *argv[5:]], check=True,
                 capture_output=True)
        (wt / "A.txt").write_text("a\n", encoding="utf-8")

    _slow(monkeypatch, "add", half)
    assert D.prepare_worktree(repo, wt, False)["timed_out"] is True
    assert (wt / ".git").exists() and D.worktree_partial_mark(wt).exists()
    assert git(wt, "status", "--porcelain")                 # dirty, and it is nobody's work
    monkeypatch.setattr(D.subprocess, "run", REAL_RUN)
    got = D.prepare_worktree(repo, wt, False)
    assert got["ok"] is True and got["reused"] is False
    assert git(wt, "status", "--porcelain") == "" and (wt / "Dir" / "N1.ipynb").is_file()
    assert not D.worktree_partial_mark(wt).exists()


def test_a_folder_without_git_is_set_aside_never_deleted(repo, tmp_path):
    wt = tmp_path / "wt"
    assert D.prepare_worktree(repo, wt, False)["ok"] is True
    (wt / ".git").unlink()                      # an interrupted removal, still registered
    (wt / "left.txt").write_text("left\n", encoding="utf-8")
    got = D.prepare_worktree(repo, wt, False)
    assert got["ok"] is True, got
    aside = [p for p in tmp_path.iterdir() if p.name.startswith("wt.stale-")]
    assert len(aside) == 1 and (aside[0] / "left.txt").read_text(encoding="utf-8") == "left\n"
    assert git(wt, "status", "--porcelain") == ""


def test_a_tree_that_only_misses_files_is_rebuilt_an_edited_one_is_refused(repo, tmp_path):
    wt = tmp_path / "wt"
    D.prepare_worktree(repo, wt, False)
    (wt / "A.txt").unlink()                                 # a killed `worktree remove`
    assert D.prepare_worktree(repo, wt, False)["ok"] is True
    assert (wt / "A.txt").is_file()
    (wt / "A.txt").write_text("work\n", encoding="utf-8")
    (wt / "Dir" / "N1.ipynb").unlink()
    got = D.prepare_worktree(repo, wt, False)
    assert got["ok"] is False and got["refused"] == "dirty"
    assert (wt / "A.txt").read_text(encoding="utf-8") == "work\n"


@pytest.mark.parametrize("porcelain,only", [
    (" D A.txt\n D Dir/N1.ipynb", True), (" D A.txt\n M B.txt", False),
    (" D A.txt\n?? new.txt", False), ("D  A.txt", False), ("", False)])
def test_only_missing_files(porcelain, only):
    assert D.only_missing_files(porcelain) is only


def test_a_removal_that_runs_out_of_time_defers_too(monkeypatch, repo, tmp_path):
    wt = tmp_path / "wt"
    D.prepare_worktree(repo, wt, False)
    _slow(monkeypatch, "remove")
    got = D.prepare_worktree(repo, wt, True)
    assert got["ok"] is False and got["timed_out"] is True
    assert got["refused"] == "remove-timeout" and (wt / "A.txt").is_file()


def test_a_restore_rebuilds_the_tree_of_an_add_that_never_finished(monkeypatch, repo, tmp_path):
    wt, head = tmp_path / "wt", git(repo, "rev-parse", "origin/main")
    _slow(monkeypatch, "add", lambda argv: REAL_RUN(
        [*argv[:4], "add", "--no-checkout", *argv[5:]], check=True, capture_output=True))
    got = D.restore_worktree(repo, wt, head)
    assert got["ok"] is False and got["timed_out"] is True
    monkeypatch.setattr(D.subprocess, "run", REAL_RUN)
    assert D.restore_worktree(repo, wt, head)["ok"] is True
    assert (wt / "A.txt").is_file() and git(wt, "rev-parse", "HEAD") == head


def test_the_run_reads_a_timeout_as_a_deferral_the_scheduler_knows():
    assert D.WORKTREE_TIMEOUT_VERDICT == S.WORKTREE_TIMEOUT_VERDICT
    assert D.WORKTREE_TIMEOUT_VERDICT in S.DEFERRED_VERDICT_PREFIXES


# ---------------------------------------------------------------- review of ms#2323
def _registration(repo, wt):
    return Path((wt / ".git").read_text(encoding="utf-8").split("gitdir:", 1)[1].strip())


def test_a_tree_whose_registration_is_gone_is_set_aside(repo, tmp_path):
    """F2: `worktree remove --force` unregistered it, then died on an open `.git`."""
    import shutil
    wt = tmp_path / "wt"
    assert D.prepare_worktree(repo, wt, False)["ok"] is True
    shutil.rmtree(_registration(repo, wt))
    (wt / "left.txt").write_text("left\n", encoding="utf-8")
    got = D.prepare_worktree(repo, wt, False)
    assert got["ok"] is True, got
    aside = [p for p in tmp_path.iterdir() if p.name.startswith("wt.stale-")]
    assert len(aside) == 1 and (aside[0] / "left.txt").is_file()
    assert git(wt, "status", "--porcelain") == ""


def test_a_registration_without_its_folder_is_freed(repo, tmp_path):
    """F3: `worktree add` answers "missing but already registered" at every relaunch."""
    import shutil
    wt, other = tmp_path / "wt", tmp_path / "other"
    assert D.prepare_worktree(repo, wt, False)["ok"] is True
    git(repo, "worktree", "add", str(other), "--detach", "origin/main")
    shutil.rmtree(wt)
    shutil.rmtree(other)
    assert D.prepare_worktree(repo, wt, False)["ok"] is True
    assert (wt / "A.txt").is_file()
    # the missing tree of another path keeps its registration: only this path is touched
    assert "other" in git(repo, "worktree", "list")


@pytest.mark.parametrize("verb,refused", [("fetch", "fetch-timeout"), ("rev-parse", "read-timeout"),
                                          ("status", "read-timeout")])
def test_every_git_of_the_preparation_defers_on_a_timeout(monkeypatch, repo, tmp_path, verb,
                                                          refused):
    """F4: only `worktree` had a budget; the others escaped as `crashed:TimeoutExpired`."""
    wt = tmp_path / "wt"
    D.prepare_worktree(repo, wt, False)

    def run(argv, **kw):
        if verb in argv:
            assert kw.get("timeout") == D.WORKTREE_TIMEOUT_S
            raise subprocess.TimeoutExpired(argv, kw.get("timeout"))
        return REAL_RUN(argv, **kw)

    monkeypatch.setattr(D.subprocess, "run", run)
    got = D.prepare_worktree(repo, wt, False)
    assert got["ok"] is False and got["timed_out"] is True and got["refused"] == refused
    assert (wt / "A.txt").is_file()


def test_a_tree_git_cannot_read_is_never_rebuilt(monkeypatch, repo, tmp_path):
    """A failed `status` prints nothing, which read as clean: the rebuild then dropped work."""
    wt = tmp_path / "wt"
    D.prepare_worktree(repo, wt, False)
    (wt / "A.txt").write_text("work\n", encoding="utf-8")

    def run(argv, **kw):
        if "status" in argv:
            return subprocess.CompletedProcess(argv, 128, "", "fatal: index file corrupt")
        return REAL_RUN(argv, **kw)

    monkeypatch.setattr(D.subprocess, "run", run)
    got = D.prepare_worktree(repo, wt, False)
    assert got["ok"] is False and got["refused"] == "unreadable"
    assert (wt / "A.txt").read_text(encoding="utf-8") == "work\n"


@pytest.mark.parametrize("folder_left", [True, False])
def test_the_lock_a_killed_add_leaves_is_released(repo, tmp_path, folder_left):
    wt = tmp_path / "wt"
    assert D.prepare_worktree(repo, wt, False)["ok"] is True
    git(repo, "worktree", "lock", "--reason", "initializing", str(wt))
    D.worktree_partial_mark(wt).write_text("x", encoding="utf-8")
    if not folder_left:
        wt.rename(tmp_path / "preserved-wt")
    got = D.prepare_worktree(repo, wt, False)
    assert got["ok"] is True, got
    assert (wt / "A.txt").is_file() and not D.worktree_partial_mark(wt).exists()


def test_a_lock_that_is_not_ours_is_kept(repo, tmp_path):
    wt = tmp_path / "wt"
    assert D.prepare_worktree(repo, wt, False)["ok"] is True
    git(repo, "worktree", "lock", "--reason", "kept by hand", str(wt))
    got = D.prepare_worktree(repo, wt, True)
    assert got["ok"] is False and got["refused"] == "rebuild-failed"
    assert (wt / "A.txt").is_file()


# ---------------------------------------------------------------- superseded (ms#2316)
def _sched(tmp_path, items, repo, spawn=None, **over):
    queue = tmp_path / "queue.jsonl"
    _write(queue, items)
    args = S.parse_args(["--queue", str(queue), "--state-dir", str(tmp_path / "state"),
                         "--repo", str(repo), "--max-active", "4"])
    for k, v in over.items():
        setattr(args, k, v)
    calls = []

    def default_spawn(cmd):
        calls.append(cmd)
        return S.FakeProc(done_after=99)

    sched = S.Scheduler(args, spawn=spawn or default_spawn,
                        gate=lambda: {"verdict": "green", "running": 0, "waiting": 0,
                                      "preemptions": 0, "exit": 0},
                        sleep=lambda s=0: None, clock=lambda: 1000.0)
    loaded, digest = S.load_queue(queue)
    sched.merge_queue(loaded, digest)
    return sched, calls, queue


def _write(queue, items):
    import json
    queue.write_text("".join(json.dumps(i) + "\n" for i in items), encoding="utf-8")


def _events(sched, kind):
    import json
    if not sched.journal_path.is_file():
        return []
    rows = [json.loads(ln) for ln in sched.journal_path.read_text(encoding="utf-8").splitlines()]
    return [r for r in rows if r["kind"] == kind]


HERE_ALREADY = {"issue": 1, "notebook": "Dir/N1.ipynb", "source_nb": "Dir/Twin.ipynb"}
MOVED = {"issue": 2, "notebook": "Old/N1.ipynb", "source_nb": "Dir/Twin.ipynb"}
ABSENT = {"issue": 3, "notebook": "Dir/N3.ipynb", "source_nb": "Dir/Twin.ipynb"}


def _grain(sched, item):
    return sched.state["grains"][S.grain_key(item)]


def test_a_creation_already_on_main_ends_superseded_without_a_launch(repo, tmp_path):
    sched, calls, _ = _sched(tmp_path, [HERE_ALREADY, ABSENT], repo)
    sched.tick()
    g = _grain(sched, HERE_ALREADY)
    assert g["status"] == "superseded" and g["attempts"] == 0
    assert g["superseded_by"] == {"where": "same-path", "paths": ["Dir/N1.ipynb"]}
    assert [c[c.index("--issue") + 1] for c in calls] == ["3"]      # the next one took the slot
    assert [e["key"] for e in _events(sched, "launched")] == [S.grain_key(ABSENT)]
    assert len(_events(sched, "superseded")) == 1


def test_a_raised_retry_leaves_it_superseded(repo, tmp_path):
    sched, calls, queue = _sched(tmp_path, [HERE_ALREADY], repo)
    sched.tick()
    _write(queue, [HERE_ALREADY | {"retry": 1}])
    sched.merge_queue(*S.load_queue(queue))
    assert _grain(sched, HERE_ALREADY)["status"] == "pending"
    sched.tick()
    assert _grain(sched, HERE_ALREADY)["status"] == "superseded" and calls == []
    assert not sched.unfinished()


def test_a_moved_notebook_holds_the_grain_and_names_the_path(repo, tmp_path):
    sched, calls, queue = _sched(tmp_path, [MOVED], repo)
    sched.tick()
    g = _grain(sched, MOVED)
    assert g["status"] == "superseded" and calls == []
    assert g["last_verdict"] == "superseded:moved:Dir/N1.ipynb"
    # a homonym: the operator says so on the line, and only then does it launch
    _write(queue, [MOVED | {"retry": 1, "create_anyway": True}])
    sched.merge_queue(*S.load_queue(queue))
    sched.tick()
    assert _grain(sched, MOVED)["status"] == "running" and len(calls) == 1
    assert not any("create" in str(a) and "anyway" in str(a) for a in calls[0])


def test_a_correction_line_and_a_resumed_build_are_never_superseded(repo, tmp_path):
    fix = {"issue": 1, "notebook": "Dir/N1.ipynb"}
    sched, calls, _ = _sched(tmp_path, [fix], repo)
    sched.tick()
    assert len(calls) == 1
    assert sched._superseded_by(HERE_ALREADY, {"resume_from": "x.json"}) is None
    assert sched._superseded_by(HERE_ALREADY, {"deliver_from": "x.json"}) is None
    assert sched._superseded_by(HERE_ALREADY, {})["where"] == "same-path"


def test_a_resume_line_is_never_superseded_by_a_default_source(repo, tmp_path):
    """F5: `driver_command` drops the scheduler's --source-nb on a resume; so does this."""
    sched, _, _ = _sched(tmp_path, [ABSENT], repo, source_nb="Dir/Twin.ipynb")
    line = {"issue": 1, "notebook": "Dir/N1.ipynb"}
    assert sched._superseded_by(line, {})["where"] == "same-path"
    assert sched._superseded_by(line | {"revise_from": "x.json"}, {}) is None
    assert sched._superseded_by(line | {"verify_from": "x.json"}, {}) is None


@pytest.mark.parametrize("attempts,ended", [(0, []), (1, ["claim", "tree"])])
def test_a_launched_grain_delivered_elsewhere_gives_its_claim_back(repo, tmp_path, attempts, ended):
    """F7: the claim of the deferred launch stayed on the issue for the guard's 48 h."""
    sched, calls, _ = _sched(tmp_path, [HERE_ALREADY], repo)
    _grain(sched, HERE_ALREADY)["attempts"] = attempts
    seen = []
    sched._release_claim = lambda key, item, verdict: seen.append("claim")
    sched._release_worktree = lambda key, item: seen.append("tree")
    sched.tick()
    assert _grain(sched, HERE_ALREADY)["status"] == "superseded" and calls == []
    assert seen == ended


def test_a_readded_grain_still_gives_back_the_claim_of_its_previous_life(repo, tmp_path):
    """22/12 (review of ms#2353): a re-added grain counts its launches afresh; superseded
    before a new launch, it must still release what the old launch reserved."""
    sched, calls, _ = _sched(tmp_path, [HERE_ALREADY, ABSENT], repo)
    _grain(sched, HERE_ALREADY)["attempts"] = 2
    sched.merge_queue([ABSENT], "without")
    sched.merge_queue([HERE_ALREADY, ABSENT], "with")
    assert _grain(sched, HERE_ALREADY)["attempts"] == 0
    seen = []
    sched._release_claim = lambda key, item, verdict: seen.append("claim")
    sched._release_worktree = lambda key, item: seen.append("tree")
    sched.tick()
    assert _grain(sched, HERE_ALREADY)["status"] == "superseded" and seen == ["claim", "tree"]


def test_an_unreadable_main_launches(tmp_path):
    """Fail-open: the driver's own preflight still decides."""
    sched, calls, _ = _sched(tmp_path, [HERE_ALREADY], tmp_path / "no-such-repo")
    sched.tick()
    assert len(calls) == 1 and _grain(sched, HERE_ALREADY)["status"] == "running"


def test_main_is_listed_once_per_commit(repo, tmp_path):
    sched, _, _ = _sched(tmp_path, [ABSENT], repo)
    seen = []

    def counting(argv, timeout=300):
        seen.append(argv[3])
        return S.git_run(argv, timeout)

    sched.git = counting
    for _ in range(3):
        assert sched._superseded_by(ABSENT, {}) is None
    assert seen.count("ls-tree") == 1 and seen.count("rev-parse") == 3


def test_a_dry_run_names_it_and_changes_nothing(repo, tmp_path):
    sched, calls, _ = _sched(tmp_path, [HERE_ALREADY], repo, dry_run=True)
    sched.tick()
    assert _grain(sched, HERE_ALREADY)["status"] == "pending" and calls == []
    assert _events(sched, "superseded")[0]["dry_run"] is True
    assert _events(sched, "dry-launch") == []


def test_the_feeder_neither_counts_nor_retries_a_superseded_grain():
    F = _load("nb_coder_feeder")
    logs = []
    k = (1, "Dir/N1.ipynb")
    feeder = SimpleNamespace(fed={k}, started={k: ""}, streak=2, log=logs.append,
                             auto_retried=set(), args=SimpleNamespace(breaker=3))
    feeder.ended = lambda k, v: F.Feeder.ended(feeder, k, v)
    st = {k: {"status": "superseded", "finished": "2026-12-22T02:00:00+00:00",
              "last_verdict": "superseded:same-path:Dir/N1.ipynb"}}
    assert F.Feeder.end_of_grain_scan(feeder, st) is None
    assert feeder.streak == 2 and feeder.fed == set() and logs[0].startswith("superseded 1")
    assert "superseded" in F.REOFFERABLE


def test_a_grain_superseded_in_the_second_it_was_fed_leaves_the_feeder():
    """F1: read as "not ended yet", it held a CAP slot until the feeder's 24 h bound."""
    F = _load("nb_coder_feeder")
    k, at = (1, "Dir/N1.ipynb"), "2026-12-22T02:00:00"
    feeder = SimpleNamespace(fed={k}, started={k: at}, streak=0, log=lambda m: None,
                             auto_retried=set(), args=SimpleNamespace(breaker=3))
    feeder.ended = lambda k, v: F.Feeder.ended(feeder, k, v)
    done = {"status": "superseded", "finished": at + "+00:00", "last_verdict": "superseded:x"}
    assert F.Feeder.reoffer(feeder, k, {k: done}) is False
    assert F.Feeder.end_of_grain_scan(feeder, {k: done}) is None and feeder.fed == set()
    # a `failed` stamp of the same second is the previous end of a grain just retried
    assert F.Feeder.reoffer(feeder, k, {k: done | {"status": "failed"}}) is True
