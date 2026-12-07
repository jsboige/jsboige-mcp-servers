#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# NEW in this tree (04/12): no jsboige/vllm original. The caller's paperwork it replaces is
# MEASURED on the po-2028 campaign: o180, o184 and o188 each relaunched a stuck grain with a
# hand-written launcher that re-typed what the driver record already carried. This tree is the
# source of truth; the vllm copy of the sibling tests stays frozen at
# 7a09e1caec22441d9402ab25a222206c8905bfe1 -- never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""Offline tests for the recycle-queue builder. No engine, no MCP, no GitHub -- the only
reader involved is the scheduler's own `load_queue`, because that is the gate the emitted
file must pass on the seat that consumes it."""
import json
import sys
import types
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import nb_coder_recycle as R  # noqa: E402
import nb_coder_scheduler as S  # noqa: E402

NB = "MyIA.AI.Notebooks/IIT/ICT-Series/ICT-34-X-CSharp.ipynb"
# an attested seat, as a real caller passes it: a resume line is never emitted with a guessed
# or defaulted seat (the trace's `models` are model ids, not presets)
SEATS = ("--agent", "nb-luna-oai", "--verifier-agent", "nb-terra")


def _trace(tmp_path: Path, issue=5, verdict="verify-reject", findings=2,
           started="2026-12-04T10:00:00+00:00", built=True, wt=True, run="run-a",
           tag="abc", nb=NB, models=None, kernel=".net-csharp", extra=None,
           head="a1b2c3d4e5f6") -> Path:
    d = tmp_path / run / "runs" / f"issue-{issue}-{tag}"
    d.mkdir(parents=True)
    built_p = d / f"nb_{issue}_built.ipynb"
    built_p.write_text("{}", encoding="utf-8")
    wt_p = tmp_path / run / "worktrees" / f"wt-{issue}-{tag}"
    wt_p.mkdir(parents=True)
    t = {"issue": issue, "notebook": nb, "verdict": verdict, "started": started,
         "built_notebook": {"path": str(built_p) if built else ""},
         "stages": {"worktree": {"path": str(wt_p) if wt else "", "head": head}},
         # the driver writes MODEL IDs here (args.coder_model / args.verifier_model), never
         # presets: no test may read a seat out of this block (revue ai-01 du 04/12).
         "models": models or {"spec": None, "coder": "gpt-6.1-terra", "verifier": "gpt-6.2-sol"},
         "kernel": {"kernel_name": kernel}}
    if verdict == "verify-reject":
        t["verify"] = {"verdict": "reject", "findings": [
            {"cell": i, "severity": "major", "detail": "d"} for i in range(findings)]}
    t.update(extra or {})
    p = d / f"issue-{issue}.json"
    p.write_text(json.dumps(t), encoding="utf-8")
    return p


# ------------------------------------------------------------------- pure readings
@pytest.mark.parametrize("verdict,mode", [
    ("verify-reject", "revise_from"),
    ("gates-failed:dotnet-format", "revise_from"),
    ("built-execution-failed:3", "revise_from"),
    ("verify-error", "verify_from"),
    ("verify-same-served-model", "verify_from"),
    ("verify-approved", ""),
    ("pr-created", ""),
    ("refused-claim-not-qualified", ""),
    ("deferred-by-provider-rate-limit:wall: reset at 2026-11-23 08:48:53", ""),
    ("", ""),
])
def test_a_content_verdict_names_its_resume_path_or_its_refusal(verdict, mode):
    got, reason = R.classify({"verdict": verdict})
    assert got == mode
    assert (reason == "") is False                 # a refusal says why, never silently
    if not mode:
        assert verdict[:20] in reason or "absent" in reason


def test_the_content_verdict_wins_over_a_late_instrument_refusal():
    t = {"verdict": "verify-error", "last_content_verdict": "verify-reject"}
    assert R.content_verdict(t) == "verify-reject" and R.classify(t)[0] == "revise_from"


def test_an_approval_by_the_producer_model_reverifies_instead_of_revising_the_old_reject(
        tmp_path):
    # measured 05/12 (vllm, ms#2075): without a branch, the newest same-model approval was not
    # usable, so the group fell back on its OLD verify-reject and asked for a revision of a
    # draft nobody rejected -- the deliverable waits for ANOTHER verifier, not for a coder turn.
    older = _trace(tmp_path, issue=5, tag="old", started="2026-12-04T10:00:00+00:00")
    newer = _trace(tmp_path, issue=5, tag="new", verdict="verify-same-served-model",
                  started="2026-12-04T11:00:00+00:00")
    code, out = _run(tmp_path)
    assert code == 0
    (item,) = S.load_queue(out)[0]
    assert Path(item["verify_from"]) == newer.resolve() and "revise_from" not in item
    assert Path(item["verify_from"]) != older.resolve()


def test_blockers_name_what_would_make_the_resume_fail(tmp_path):
    p = _trace(tmp_path)
    assert R.blockers(R.read_trace(p)) == []
    assert R.blockers(R.read_trace(_trace(tmp_path, tag="nobuilt", built=False))) == [
        "livrable non nomme par la trace"]
    assert any(x.startswith("worktree non nomme") for x in
               R.blockers(R.read_trace(_trace(tmp_path, tag="nowt2", wt=False))))
    assert "aucun constat a repondre" in R.blockers(R.read_trace(_trace(tmp_path, tag="nof", findings=0)))
    # a built notebook named but deleted
    gone = _trace(tmp_path, tag="gone")
    t = R.read_trace(gone)
    Path(t["built_notebook"]["path"]).unlink()
    assert any(x.startswith("livrable absent du disque") for x in R.blockers(t))


def test_a_vanished_worktree_is_recreated_from_the_head_the_trace_recorded(tmp_path, capsys):
    """`restore_worktree` (nb_coder_driver.py) re-adds a resumed grain's worktree at the head
    its trace recorded, precisely because the scheduler releases it when a grain fails. The
    OLD refusal here would have refused what the driver can resume: measured 04/12, the 7
    rejected grains whose worktree is gone all carry head + livrable."""
    p = _trace(tmp_path, issue=5)
    t = R.read_trace(p)
    Path(t["stages"]["worktree"]["path"]).rmdir()
    assert R.blockers(t) == []
    assert R.worktree_to_restore(t) == "a1b2c3d4e5f6"
    code, out = _run(tmp_path)
    assert code == 0 and Path(S.load_queue(out)[0][0]["revise_from"]) == p.resolve()
    assert "worktree a restaurer depuis a1b2c3d4e5f6" in capsys.readouterr().err


def test_a_vanished_worktree_without_a_head_is_refused_and_says_why(tmp_path, capsys):
    """`restore_worktree` refuses without a head (never a silent re-base on today's
    origin/main), so the queue must refuse too -- and name the reason, not just the path."""
    p = _trace(tmp_path, issue=5, head="")
    t = R.read_trace(p)
    Path(t["stages"]["worktree"]["path"]).rmdir()
    assert R.worktree_to_restore(t) == ""
    assert any(x.startswith("worktree absent du disque (aucun head dans la trace")
               for x in R.blockers(t))
    assert _run(tmp_path)[0] == 3
    assert "aucun head dans la trace, rien a restaurer" in capsys.readouterr().err


def test_the_pre_round_copies_are_not_traces(tmp_path):
    p = _trace(tmp_path)
    (p.parent / "issue-5.pre-revise-20261204T092729Z.json").write_text("{}", encoding="utf-8")
    (p.parent / "facts-5.json").write_text("{}", encoding="utf-8")
    assert R.trace_paths([tmp_path]) == [p]


def test_one_line_per_group_the_newest_resumable_trace(tmp_path):
    # two traces whose worktree cannot be restored (no head in the trace): a vanished
    # worktree IS a blocker there -- with a head it would not be (next test)
    old = _trace(tmp_path, tag="old", started="2026-12-04T09:00:00+00:00", head="")
    new = _trace(tmp_path, run="run-b", tag="new", started="2026-12-04T11:00:00+00:00",
                 head="")
    pairs = [(p, R.read_trace(p)) for p in R.trace_paths([tmp_path])]
    (d,) = R.decide(pairs)
    assert d["chosen"]["path"] == new and [s["path"] for s in d["skipped"]] == [old]
    # the newest trace lost its worktree: the older one, still whole, is the one resumed --
    # and the newest is named with its blocker instead of vanishing
    gone = _trace(tmp_path, run="run-c", tag="gone", wt=False,
                  started="2026-12-04T12:00:00+00:00")
    pairs = [(p, R.read_trace(p)) for p in R.trace_paths([tmp_path])]
    (d,) = R.decide(pairs)
    assert d["chosen"]["path"] == new
    assert [(s["path"], s["blockers"]) for s in d["skipped"]] == [
        (gone, ["worktree non nomme par la trace"]), (old, [])]
    # nothing whole in the group: the newest is reported, with its blockers, no line
    for t in (new, old):
        Path(R.read_trace(t)["stages"]["worktree"]["path"]).rmdir()
    (d,) = R.decide([(p, R.read_trace(p)) for p in R.trace_paths([tmp_path])])
    assert d["chosen"]["path"] == gone and d["chosen"]["blockers"]
    assert d["chosen"]["mode"] == "revise_from"      # resumable in kind, blocked on disk


def test_an_out_path_whose_parent_is_missing_is_named_not_a_traceback(tmp_path, capsys):
    """Minor finding of the 04/12 review: a mistyped `--out` must fail at the last moment
    as a named refusal, not as a FileNotFoundError after the whole corpus was scanned."""
    _trace(tmp_path, issue=5)
    code = R.main(["--runs", str(tmp_path), "--out", str(tmp_path / "nope" / "q.jsonl"), *SEATS])
    assert code == 2 and "le dossier parent n'existe pas" in capsys.readouterr().err


@pytest.mark.parametrize("verdict", ["verify-approved", "pr-created"])
def test_a_newer_terminal_trace_closes_the_group(tmp_path, capsys, verdict):
    """Second blocking finding of the 04/12 review: a grain delivered since its last rejection
    must not be re-queued from the older `verify-reject`. The terminal verdict wins over
    anything before it, and the older trace is named as closed rather than silently skipped."""
    old = _trace(tmp_path, issue=5, started="2026-12-04T09:00:00+00:00")
    new = _trace(tmp_path, issue=5, tag="done", verdict=verdict,
                 started="2026-12-04T12:00:00+00:00")
    pairs = [(p, R.read_trace(p)) for p in R.trace_paths([tmp_path])]
    (d,) = R.decide(pairs)
    assert d["chosen"]["path"] == new and d["chosen"]["mode"] == ""
    assert [s["path"] for s in d["skipped"]] == [old]
    code, out = _run(tmp_path)
    assert code == 3 and not out.exists()
    assert f"groupe clos par {new.name} ({verdict})" in capsys.readouterr().err


@pytest.mark.parametrize("verdict", ["refused-agent-unknown", "kernel-start-failed",
                                    "deferred-by-provider-rate-limit:wall"])
def test_newer_instrument_failure_does_not_hide_older_reject(tmp_path, capsys, verdict):
    old = _trace(tmp_path, started="2026-12-04T09:00:00+00:00")
    _trace(tmp_path, run="run-b", tag="new", verdict=verdict,
           started="2026-12-04T12:00:00+00:00")
    code, out = _run(tmp_path)
    assert code == 0
    items, _ = S.load_queue(out)
    assert len(items) == 1 and Path(items[0]["revise_from"]) == old.resolve()
    assert "groupe clos" not in capsys.readouterr().err


def test_latest_finished_run_wins_even_if_it_started_earlier(tmp_path):
    long = _trace(tmp_path, started="2026-12-04T09:00:00+00:00",
                  extra={"finished": "2026-12-04T12:00:00+00:00"})
    _trace(tmp_path, run="run-b", started="2026-12-04T10:00:00+00:00",
           extra={"finished": "2026-12-04T11:00:00+00:00"})
    (decision,) = R.decide([(p, R.read_trace(p)) for p in R.trace_paths([tmp_path])])
    assert decision["chosen"]["path"] == long


def test_validation_failure_precedes_table_including_dry_run(tmp_path, capsys, monkeypatch):
    _trace(tmp_path)
    def reject(_path):
        raise ValueError("invalid queue")
    monkeypatch.setattr(S, "load_queue", reject)
    for extra in ([], ["--dry-run"]):
        assert R.main(["--runs", str(tmp_path), *SEATS, *extra]) == 2
        captured = capsys.readouterr()
        assert "invalid queue" in captured.err and "REPRIS" not in captured.err
        assert not captured.out


def test_empty_dry_run_returns_nothing_exit_code(tmp_path, capsys):
    assert R.main(["--runs", str(tmp_path), "--dry-run"]) == 3
    assert "aucune ligne a valider" in capsys.readouterr().err


# ------------------------------------------------------------------- the file
def _run(tmp_path, *extra, seats=("nb-luna-oai", "nb-terra")):
    """Run `main` against `tmp_path`. A resume line needs an ATTESTED seat (never a default,
    never the trace's model ids), so unless the test is about the seats themselves the caller
    attests one here, exactly as a real caller would with the flags. `seats=None` leaves the
    seat question open -- that is what the seat tests exercise."""
    out = tmp_path / "queue.jsonl"
    given = {"--agent", "--verifier-agent", "--launch-from"} & set(extra)
    base = ["--runs", str(tmp_path), "--out", str(out)]
    if seats and not given:
        base += ["--agent", seats[0], "--verifier-agent", seats[1]]
    code = R.main([*base, *extra])
    return code, out


def test_the_queue_is_read_by_the_scheduler_itself_and_reuses_the_waves_seats(tmp_path):
    a = _trace(tmp_path, issue=5, findings=6)
    b = _trace(tmp_path, issue=7, verdict="verify-error", tag="xyz", kernel="python3",
               nb="MyIA.AI.Notebooks/Y/Z.ipynb")
    _scheduler_log(tmp_path, issue=5)
    _scheduler_log(tmp_path, issue=7, nb="MyIA.AI.Notebooks/Y/Z.ipynb",
                   agent="notebook-coder-sol", verifier="critic-terra")
    code, out = _run(tmp_path, seats=None)       # the journals beside the runs attest the seats
    assert code == 0 and out.is_file()
    items, _digest = S.load_queue(out)               # the consuming seat's own reader
    assert [(i["issue"], i["notebook"]) for i in items] == [(5, NB), (7, "MyIA.AI.Notebooks/Y/Z.ipynb")]
    first, second = items
    assert Path(first["revise_from"]) == a.resolve() and "verify_from" not in first
    assert Path(second["verify_from"]) == b.resolve() and "revise_from" not in second
    assert first["agent"] == "notebook-coder-terra" and first["verifier_agent"] == "critic-sol"
    assert second["agent"] == "notebook-coder-sol" and second["verifier_agent"] == "critic-terra"
    # the trace's `models` block holds MODEL ids (args.coder_model / args.verifier_model):
    # none of them may surface as a seat
    assert "gpt-6." not in json.dumps(items)
    assert first["kernel_override"] == ".net-csharp" and second["kernel_override"] == "python3"
    assert first["revise_rounds"] == R.REVISE_ROUNDS_DEFAULT == 3
    assert first["max_stage"] == 5 and first["claim"] is True
    assert "from_spec" not in first and "source_nb" not in first   # read from the trace


def test_flags_override_the_trace_and_the_drain_follows_the_scheduler(tmp_path):
    _trace(tmp_path, issue=5)
    code, out = _run(tmp_path, "--agent", "nb-terra", "--verifier-agent", "nb-sol-oai",
                     "--kernel", "python3", "--no-claim", "--revise-rounds", "5",
                     "--revise-drain", "2")
    assert code == 0
    (item,) = S.load_queue(out)[0]
    assert item["agent"] == "nb-terra" and item["verifier_agent"] == "nb-sol-oai"
    assert item["kernel_override"] == "python3" and item["claim"] is False
    assert item["revise_rounds"] == 5
    assert item.get("revise_drain") == (2 if "revise_drain" in S.ITEM_FIELDS else None)


def test_a_scheduler_that_knows_the_drain_gets_the_field(tmp_path, monkeypatch):
    _trace(tmp_path, issue=5)
    monkeypatch.setattr(S, "ITEM_FIELDS", {**S.ITEM_FIELDS, "revise_drain": int})
    code, out = _run(tmp_path, "--revise-drain", "4")
    assert code == 0
    (item,) = S.load_queue(out)[0]
    assert item["revise_drain"] == 4


def test_the_table_goes_to_stderr_and_dry_run_writes_nothing(tmp_path, capsys):
    _trace(tmp_path, issue=5)
    _trace(tmp_path, issue=9, verdict="pr-created", tag="pr")
    out = tmp_path / "queue.jsonl"
    assert R.main(["--runs", str(tmp_path), "--out", str(out), "--dry-run", *SEATS]) == 0
    assert not out.exists()
    err = capsys.readouterr().err
    assert "REPRIS -> revise_from" in err and "#5" in err
    assert "non repris (pr-created)" in err and "#9" in err
    assert "1 groupe(s)" not in err and "2 groupe(s), 1 ligne(s)" in err


def test_nothing_to_recycle_is_exit_3_and_no_file(tmp_path):
    _trace(tmp_path, issue=5, verdict="verify-approved")
    code, out = _run(tmp_path)
    assert code == 3 and not out.exists()


def test_stdout_mode_prints_the_file(tmp_path, capsys):
    _trace(tmp_path, issue=5)
    assert R.main(["--runs", str(tmp_path), *SEATS]) == 0
    lines = capsys.readouterr().out.splitlines()
    assert len(lines) == 1 and json.loads(lines[0])["issue"] == 5


def test_an_unreadable_trace_is_skipped_not_a_crash(tmp_path):
    good = _trace(tmp_path, issue=5)
    (good.parent / "issue-6.json").write_text("{not json", encoding="utf-8")
    (good.parent / "issue-8.json").write_text("[1, 2]", encoding="utf-8")
    assert [p for p in R.trace_paths([tmp_path]) if R.read_trace(p) is not None] == [good]


# ------------------------------------------------------------------- the seats
def _scheduler_log(where: Path, issue=5, nb=NB,
                   agent="notebook-coder-terra", verifier="critic-sol") -> Path:
    """A scheduler.jsonl: the launch the trace is resumed from carried the SEATS and the
    resource limits -- o188 (04/12) is the measured shape, `--revise-rounds 1` included.
    `where` is the `--runs` directory it sits beside (the default reading), unless the
    caller points `--launch-from` at it."""
    p = where / "scheduler.jsonl"
    lines = p.read_text(encoding="utf-8").splitlines() if p.is_file() else []
    lines += [
        json.dumps({"kind": "queued", "key": f"#{issue}:{nb}",
                    "ts": "2026-12-04T11:33:21+00:00"}),
        json.dumps({"kind": "launched", "key": f"#{issue}:{nb}",
                    "ts": "2026-12-04T11:33:27+00:00", "pid": 4242, "attempt": 1,
                    "cmd": ["python", "nb_coder_driver.py", "--issue", str(issue),
                            "--notebook", nb, "--agent", agent,
                            "--verifier-agent", verifier, "--spec-mode", "skip",
                            "--max-tokens", "32768", "--timeout", "3600",
                            "--repair-rounds", "2", "--revise-rounds", "1",
                            "--claim", "--claim-late",
                            "--revise-from", "older-trace.json"]}),
    ]
    p.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return p


def test_a_trace_without_seats_is_blocked_until_a_journal_sits_beside_the_runs(tmp_path, capsys):
    """The o180 traces carry `models` all None (04/12): such a grain can only be queued from
    a launch record, and falling back on the driver's defaults would queue the wrong provider
    under the OpenAI mandate. The journal that ran the wave lives BESIDE it, so the seats are
    read with no typed path -- and with no journal the grain is refused, named, not guessed."""
    _trace(tmp_path, issue=5, models={"spec": None, "coder": None, "verifier": None})
    code, out = _run(tmp_path, seats=None)
    assert code == 3 and not out.exists()
    assert "siege agent ni dans le journal de la vague" in capsys.readouterr().err
    _scheduler_log(tmp_path)                     # beside the runs: read without any flag
    code, out = _run(tmp_path, seats=None)
    assert code == 0 and S.load_queue(out)[0][0]["agent"] == "notebook-coder-terra"


def test_the_traces_models_are_model_ids_and_never_a_seat(tmp_path, capsys):
    """Blocking finding of the 04/12 review: the driver writes MODEL ids into `models`
    (`args.coder_model` / `args.verifier_model`, nb_coder_driver.py:11879-11880). Reading
    them as seats would emit `--agent gpt-6.1-terra`, which the driver's preflight refuses
    (`refused-agent-unknown`) -- a line that looks attested and burns a launch slot. The
    pass-through fields are the launch record's only."""
    t = _trace(tmp_path, issue=5)                # models: model ids, as a real trace carries
    assert R.resolved_seats(R.read_trace(t), {}, types.SimpleNamespace(
        agent=None, verifier_agent=None)) == {"agent": None, "verifier_agent": None}
    code, out = _run(tmp_path, seats=None)
    assert code == 3 and not out.exists()
    err = capsys.readouterr().err
    assert "siege agent" in err and "gpt-6" not in err


def test_a_batch_takes_each_wave_own_journal_with_no_typed_path(tmp_path):
    """`--runs` is repeatable because the harness works by fournees: wave A carries its
    grains' seats, wave B its own (regime A: Sol verifies, Terra codes). One typed
    `--launch-from` could only ever serve one of the two."""
    a, b = tmp_path / "wave-a", tmp_path / "wave-b"
    _trace(a, issue=5, models={"spec": None, "coder": None, "verifier": None})
    _trace(b, issue=7, tag="b", nb="MyIA.AI.Notebooks/Y/Z.ipynb",
           models={"spec": None, "coder": None, "verifier": None})
    _scheduler_log(a, issue=5)
    _scheduler_log(b, issue=7, nb="MyIA.AI.Notebooks/Y/Z.ipynb",
                   agent="notebook-coder-sol", verifier="critic-terra")
    out = tmp_path / "queue.jsonl"
    assert R.main(["--runs", str(a), "--runs", str(b), "--out", str(out)]) == 0
    items, _digest = S.load_queue(out)
    assert [(i["agent"], i["verifier_agent"]) for i in items] == [
        ("notebook-coder-terra", "critic-sol"), ("notebook-coder-sol", "critic-terra")]


def test_an_explicit_launch_from_replaces_the_automatic_journals(tmp_path):
    """One semantics, never a silent merge: a caller pointing at another run's journal gets
    exactly that run's seats, even when a journal sits beside the runs."""
    _scheduler_log(tmp_path, issue=5)                         # beside the runs
    _trace(tmp_path, issue=5, models={"spec": None, "coder": None, "verifier": None})
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    explicit = _scheduler_log(elsewhere, issue=5, agent="notebook-coder-sol",
                              verifier="critic-terra")
    code, out = _run(tmp_path, "--launch-from", str(explicit))
    assert code == 0
    (item,) = S.load_queue(out)[0]
    assert item["agent"] == "notebook-coder-sol" and item["verifier_agent"] == "critic-terra"


def test_the_launch_record_carries_the_seats_and_limits_never_the_revision_budget(tmp_path):
    t = _trace(tmp_path, issue=5, models={"spec": None, "coder": None, "verifier": None})
    code, out = _run(tmp_path, "--launch-from", str(_scheduler_log(tmp_path)))
    assert code == 0
    (item,) = S.load_queue(out)[0]
    assert item["agent"] == "notebook-coder-terra" and item["verifier_agent"] == "critic-sol"
    assert item["spec_mode"] == "skip" and item["claim_late"] is True
    assert item["max_tokens"] == 32768 and item["timeout"] == 3600
    assert item["repair_rounds"] == 2
    assert item["revise_rounds"] == R.REVISE_ROUNDS_DEFAULT      # NOT the launch's 1
    assert "revise_from" in item and Path(item["revise_from"]) == t.resolve()


@pytest.mark.parametrize("extra,why", [
    (["--no-claim"], "claim false (--no-claim)"),
    (["--max-stage", "4"], "max_stage=4 < 5"),
])
def test_a_copied_claim_late_never_contradicts_its_own_line(tmp_path, capsys, extra, why):
    """Measured 04/12 on the po-2028 corpus: a wave launched with `--claim-late` and rebuilt
    with `--no-claim` emitted `claim: false` beside `claim_late: true`, and the scheduler's
    own reader refused the whole file (`queue line 2: claim_late defers claim`). The launch
    record's flag yields to the line it would contradict, and the omission is named."""
    _trace(tmp_path, issue=5, models={"spec": None, "coder": None, "verifier": None})
    code, out = _run(tmp_path, "--launch-from", str(_scheduler_log(tmp_path)), *extra)
    assert code == 0
    (item,) = S.load_queue(out)[0]
    assert "claim_late" not in item and "revise_from" in item
    assert f"#5 : claim_late du journal omis ({why})" in capsys.readouterr().err


def test_a_launch_record_without_our_grain_does_not_fabricate_a_seat(tmp_path, capsys):
    """The corpus searched is wider than one run: most groups have no launch line, and that
    is the common case -- silent. What must never happen is a seat invented for them."""
    t = _trace(tmp_path, issue=5, models={"spec": None, "coder": None, "verifier": None})
    other = tmp_path / "scheduler.jsonl"
    other.write_text(json.dumps({
        "kind": "launched", "key": "#999:other.ipynb", "ts": "2026-12-04T10:00:00+00:00",
        "cmd": ["python", "nb_coder_driver.py", "--agent", "x"]}) + "\n", encoding="utf-8")
    code, out = _run(tmp_path, "--launch-from", str(other))
    assert code == 3 and not out.exists()
    err = capsys.readouterr().err
    assert "aucune mise en file" not in err              # the common case stays silent
    assert "siege agent ni dans le journal de la vague" in err   # the gap is the group's line


def test_a_launch_value_the_scheduler_rejects_is_named_and_dropped(tmp_path, capsys):
    t = _trace(tmp_path, issue=5, models={"spec": None, "coder": None, "verifier": None})
    p = tmp_path / "scheduler.jsonl"
    p.write_text(json.dumps({
        "kind": "launched", "key": f"#5:{NB}", "cmd": ["d", "--agent", "notebook-coder-terra",
                                                        "--verifier-agent", "critic-sol",
                                                        "--max-tokens", "beaucoup"]}) + "\n",
                 encoding="utf-8")
    code, out = _run(tmp_path, "--launch-from", str(p))
    assert code == 0
    (item,) = S.load_queue(out)[0]
    assert "max_tokens" not in item                      # illisible : nomme, pas recopie
    assert "'beaucoup' n'est pas un entier, ignore" in capsys.readouterr().err


def test_an_excluded_issue_is_named_not_silently_dropped(tmp_path, capsys):
    """The campaign contract "a second content failure on the same draft is terminal" is a
    DECISION, not something a trace can carry: it enters as --exclude, and the table says so
    instead of the grain vanishing from the corpus."""
    _trace(tmp_path, issue=5)
    _trace(tmp_path, issue=7, tag="b", nb="MyIA.AI.Notebooks/Y/Z.ipynb")
    code = R.main(["--runs", str(tmp_path), "--exclude", "5", "--dry-run", *SEATS])
    assert code == 0
    err = capsys.readouterr().err
    assert "#5" in err and "exclu par --exclude (contrat de campagne)" in err
    assert "#7" in err and "REPRIS -> revise_from" in err
    out = tmp_path / "queue.jsonl"
    assert R.main(["--runs", str(tmp_path), "--exclude", "5", "--exclude", "7",
                   "--out", str(out), *SEATS]) == 3 and not out.exists()


def test_an_issue_dump_named_issue_n_is_not_a_trace(tmp_path, capsys):
    """`c0034/issue-14623.json` (04/12) is a GitHub issue dump in a campaign directory: it
    produced a `#None` group before `is_trace` -- a dump carries `body`/`number`, a trace
    carries an integer `issue` and a `notebook`."""
    good = _trace(tmp_path, issue=5)
    (good.parent / "issue-14623.json").write_text(json.dumps(
        {"assignees": [], "body": "See #13737.", "number": 14623}), encoding="utf-8")
    assert not R.is_trace({"assignees": [], "body": "x"})
    assert R.is_trace(R.read_trace(good))
    assert R.main(["--runs", str(tmp_path), *SEATS]) == 0
    err = capsys.readouterr().err
    assert "#None" not in err and "1 fichier(s) ignore(s) (pas une trace)" in err


def test_since_bounds_the_corpus_and_a_naive_date_means_utc(tmp_path, capsys):
    _trace(tmp_path, issue=5, started="2026-11-01T10:00:00+00:00")
    p = _trace(tmp_path, issue=7, tag="new", started="2026-12-04T10:00:00+00:00")
    assert R.main(["--runs", str(tmp_path), "--since", "2026-12-03", *SEATS]) == 0
    out = json.loads(capsys.readouterr().out)
    assert out["issue"] == 7                       # the November trace is out
    assert R.main(["--runs", str(tmp_path), "--since", "2026-12-05", *SEATS]) == 3
    err = capsys.readouterr().err
    assert "anterieure a --since" in err
    assert R.main(["--runs", str(tmp_path), "--since", "pas-une-date", *SEATS]) == 2
