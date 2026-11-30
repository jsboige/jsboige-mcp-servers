#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Authored here (window bilan port) — no jsboige/vllm original. The lane-local
# original (D:/dev/claudish/.tmp/consolid/bilan_window.py on po-2028, 29-30/11, the
# MiniMax bonus windows) hard-coded its root and its window; this port takes them as
# arguments and splits bilan() / render() / main(). Same readers, same dedups, same
# lines: on the real state root both printed the same 30 lines. This tree is the
# source of truth.
# Harness base is the vllm re-copy @ 7a09e1caec22441d9402ab25a222206c8905bfe1.
# -----------------------------------------------------------------------------
"""Offline pins for nb_coder_bilan_window.py: the window bilan from the state dirs.

Each pin is a trap that produced a wrong-but-plausible number on the seat
(measured 30/11, claudish#445): a ledger read under `runs/` alone saw 66
attempts where the window held 116; a driver.log summed per file multiplied
the tokens (it is a BATCH log, copied into every grain dir and recopied by
every resume); bounds compared in two shapes (`T` sorts above a space) let
the whole day through.

Pinned on a synthetic state root, in the seat layout
``<root>/<batch>/<runs|resume>/<grain>/``:
  1. an attempt recopied by a resume counts once (dedup by issue + started);
  2. a `resume` record never replaces a `runs` one, a `runs` record replaces
     a `resume` one;
  3. an attempt outside the window is out, the end minute is out, the start
     minute is in;
  4. an identical driver.log in two grain dirs counts its lines once;
  5. a usage line at the cap is a cut; above the cap is counted apart;
  6. a LaneBudget line gives its agent, its retry-after and its window reading;
  7. `main()` prints what `render()` returns, and exits 2 on a missing root or
     a malformed or empty window.

The fidelity to the seat script itself is not pinned here (it needs the real
state root): on that root, window 2026-11-28T01:39Z .. 2026-11-30T00:00Z, the
port printed the script's lines, and both read 116 attempts / 31 issues / 62
batches (measured 30/11).

Run: python nb_coder/test_nb_coder_bilan_window.py
"""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import nb_coder_bilan_window as bw  # noqa: E402

W0, W1 = "2026-11-28T01:39Z", "2026-11-30T00:00Z"


def _root(tmp_path):
    """<root>/<batch>/<runs|resume>/<grain>/{ledger.jsonl,driver.log} (the seat layout)."""
    for rel in ("b1/runs/issue-1", "b1/resume/issue-1",
                "b2/runs/issue-2", "b2/resume/issue-2"):
        (tmp_path / rel).mkdir(parents=True)
    return tmp_path


def _ledger(path, *records):
    with open(path, "w", encoding="utf-8") as fh:
        for r in records:
            fh.write(json.dumps(r) + "\n")


def _log(path, *lines):
    with open(path, "w", encoding="utf-8") as fh:
        fh.write("".join(ln + "\n" for ln in lines))


USAGE = ("{ts} OpenAI usage: CompletionUsage(completion_tokens={out}, "
         "prompt_tokens={inp}, total_tokens={tot}, completion_tokens_details=None)")
LB = ("{ts} HTTP 429 [LaneBudget] agent=critic retry after 37s "
      "(50000 of 60000 output tokens used)")
SPEC = "{ts} Agent spec: base=nb-terra model=nb-terra-oai"
LOG = [
    SPEC.format(ts="2026-11-28T01:40:00,100"),
    USAGE.format(ts="2026-11-28T01:41:00,200", out=700, inp=9000, tot=9700),
    LB.format(ts="2026-11-28T01:45:00,300"),
    # out of the window: before W0, and inside the excluded end minute
    USAGE.format(ts="2026-11-28T01:38:59,900", out=5, inp=5, tot=10),
    USAGE.format(ts="2026-11-30T00:00:00,000", out=5, inp=5, tot=10),
    # a line without a readable stamp is skipped
    "no stamp here " + USAGE.format(ts="", out=5, inp=5, tot=10).strip(),
]
A = {"issue": 5, "started": "2026-11-28T01:40:12+00:00", "finished": "2026-11-28T02:10:00+00:00",
     "verdict": "approve", "calls": 3, "pr": "b1/issue-1#7", "stage2_s": 120, "lane": "x"}
B = {"issue": 6, "started": "2026-11-29T10:00:00+00:00", "finished": "2026-11-29T11:00:00+00:00",
     "verdict": "verify-reject: 2 majors", "calls": 5, "pr": None, "stage4_s": 180}
C = {"issue": 7, "started": "2026-11-27T23:00:00+00:00", "verdict": "approve", "calls": 9}


def _state(tmp_path):
    root = _root(tmp_path)
    _ledger(root / "b1/runs/issue-1/ledger.jsonl", A)
    _ledger(root / "b1/resume/issue-1/ledger.jsonl", A)            # recopied by the resume
    _ledger(root / "b2/resume/issue-2/ledger.jsonl", B)            # first pass: a resume
    _ledger(root / "b2/runs/issue-2/ledger.jsonl", {**B, "calls": 6})  # then a run: it wins
    _ledger(root / "b1/runs/issue-1/ledger.jsonl", A, C)           # C is before the window
    _log(root / "b1/runs/issue-1/driver.log", *LOG)
    _log(root / "b1/resume/issue-1/driver.log", *LOG)              # the identical copy
    _log(root / "b2/runs/issue-2/driver.log",
         SPEC.format(ts="2026-11-29T10:00:00,000").replace("nb-terra-oai", "nb-terra"),
         USAGE.format(ts="2026-11-29T10:05:00,000", out=32768, inp=30000, tot=62768),
         USAGE.format(ts="2026-11-29T10:06:00,000", out=40000, inp=1, tot=40001))
    return root


def test_the_window_bilan_of_a_synthetic_state_root(tmp_path):
    r = bw.bilan(str(_state(tmp_path)), W0, W1)
    assert r["attempts"] == 2 and r["issues"] == 2 and r["batches"] == 2, r
    assert r["kinds"] == {"runs": 2}, "a run record wins over a resume record"
    # `copied` counts SIGHTINGS of a key already held: the resume's copy of A, and
    # the run record of B that replaced its resume record. Both are 2nd sightings.
    assert r["copied"] == 2, r["copied"]
    assert r["verdicts"] == [("approve", 1, 3), ("verify-reject", 1, 6)], r["verdicts"]
    assert r["sum_calls"] == 9
    assert r["prs"] == [(5, "b1/issue-1#7", "b1/runs", "2026-11-28T02:10:00", "x")], r["prs"]
    assert r["stage_hours"] == {"stage2_s": 0.0, "stage4_s": 0.1}, r["stage_hours"]
    assert r["finished"] == 2 and r["first"].startswith("2026-11-28T01:40"), r
    # logs: the two identical copies count once, the out-of-window lines are out
    assert r["usage_answers"] == 3 and r["prompt_tokens"] == 39001, r
    assert r["completion_tokens"] == 73468 and r["cuts"] == 1 and r["above_cap"] == 1, r
    assert [k for k, _ in r["by_model"]] == ["nb-terra", "nb-terra-oai"], r["by_model"]
    assert r["by_model"][0][1] == (2, 30001, 72768, 1), r["by_model"]
    assert r["by_model"][1][1] == (1, 9000, 700, 0), r["by_model"]
    assert r["lb_lines"] == 1 and r["lb_agents"] == {"critic": 1}, r
    assert r["lb_windows"] == {("50000", "60000"): 1} and r["retry_after"] == (37, 37), r
    assert r["log_files"] == 3 and len(r["log_sizes"]) == 2, "two sizes for three files"


def test_the_window_is_half_open_at_minute_granularity(tmp_path):
    root = _root(tmp_path)
    a = {**A, "started": "2026-11-28T01:39:30+00:00", "verdict": "approve"}
    b = {**A, "issue": 8, "started": "2026-11-30T00:00:30+00:00", "verdict": "approve"}
    c = {**A, "issue": 9, "started": "2026-11-28T01:38:30+00:00", "verdict": "approve"}
    _ledger(root / "b1/runs/issue-1/ledger.jsonl", a, b, c)
    r = bw.bilan(str(root), W0, W1)
    assert r["attempts"] == 1 and r["issues"] == 1, (r["attempts"], r["issues"])


def test_the_lines_of_the_seat_script_are_the_lines_printed(tmp_path, capsys):
    root = _state(tmp_path)
    assert bw.main([str(root), "--from", W0, "--to", W1]) == 0
    out = capsys.readouterr().out.splitlines()
    assert out == bw.render(bw.bilan(str(root), W0, W1))
    for label in ("copied attempts seen in more than one state dir: 2",
                  "LEDGER attempts in window 2 · issues 2 · batches 2",
                  "VERDICTS (attempts / calls recorded by the driver):",
                  "sum calls 9",
                  "LOGS LaneBudget 429 lines 1 · by agent {'critic': 1}",
                  "LOGS retry_after s min/max 37 37"):
        assert label in out, (label, out)
    assert "LOGS usage answers 3 · prompt_tokens 39001 · completion_tokens 73468 · cuts@32768 1" in out


def test_a_missing_root_or_a_bad_bound_exits_cleanly(tmp_path, capsys):
    assert bw.main([str(tmp_path / "absent"), "--from", W0, "--to", W1]) == 2
    assert "state root not found" in capsys.readouterr().err
    root = _root(tmp_path)
    assert bw.main([str(root), "--from", "2026-11-28", "--to", W1]) == 2
    assert "bound '2026-11-28'" in capsys.readouterr().err
    assert bw.main([str(root), "--from", W1, "--to", W0]) == 2
    assert "empty window" in capsys.readouterr().err


if __name__ == "__main__":
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        tp = Path(td)
        test_the_window_bilan_of_a_synthetic_state_root(tp)
        with tempfile.TemporaryDirectory() as td2:
            test_the_window_is_half_open_at_minute_granularity(Path(td2))
        print("all checks passed")
