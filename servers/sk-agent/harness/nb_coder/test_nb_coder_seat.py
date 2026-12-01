#!/usr/bin/env python3
# --- provenance ---------------------------------------------------------------
# Canonical home is sk-agent: new harness fixes belong here, not in vllm.
# Authored here (28/11, seat-wide slot semaphore) — no vllm counterpart.
# Harness base is the vllm re-copy @ 7a09e1caec22441d9402ab25a222206c8905bfe1.
# -----------------------------------------------------------------------------
"""Offline tests for the seat-wide slot semaphore (28/11).

Measured 28/11 on po-2028:claudish: the seat's cap is 4 grains, and it was enforced by
a shell check BEFORE each scheduler started — `running + new <= cap`, read from the
state files. That check is not atomic: at 20:16Z two slots freed and seven waiting
launchers all passed it within 33 s. The cap must be held by the SEAT.

The semaphore is a directory of slot files. Every test here uses a fake liveness
(no process is probed, none is signalled) and tmp_path: no socket, no server.
"""

import importlib.util
import json
import os
from pathlib import Path

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location(
    "nb_coder_seat", HERE / "nb_coder_seat.py")
S = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(S)


def _slots(root, cap=2, pid=100, alive=None, clock=None, identity=None):
    return S.SeatSlots(root, cap=cap, owner_pid=pid,
                       is_alive=alive if alive is not None else (lambda p: True),
                       clock=clock if clock is not None else (lambda: 1000.0),
                       identity=identity if identity is not None else (lambda p: None))


def _write_slot(root, index, pid, key="other", **extra):
    path = Path(root) / f"slot-{index}.json"
    path.write_text(json.dumps({"pid": pid, "key": key,
                                "acquired_utc": "2026-11-28T20:00:00+00:00", **extra}),
                    encoding="utf-8")
    return path


# ---------------------------------------------------------------- the driver holds the slot
# ms#1992 review (ai-01, 29/11): the slot named the SCHEDULER, which freed every slot on
# its way out -- at its `--timeout-s` deadline or on a kill -- while its drivers were still
# mid-build. The scheduler relaunched on the seat then launched `cap` more on top of them
# (cap 4 + 3 drivers mid-build = 7 at once). The slot now follows the driver.
def test_bind_hands_the_slot_to_the_driver(tmp_path):
    s = _slots(tmp_path, cap=1, pid=100)
    path = s.acquire("grain-1")
    assert json.loads(path.read_text(encoding="utf-8"))["pid"] == 100   # not bound yet
    assert s.bind(path, 4242, created=5.0) is True
    record = json.loads(path.read_text(encoding="utf-8"))
    assert record["pid"] == 4242 and record["owner"] == 100 and record["created"] == 5.0
    assert record["key"] == "grain-1" and "bound_utc" in record
    assert list(Path(tmp_path).glob("*.tmp")) == []       # the rewrite left nothing behind


def test_bind_reads_the_create_time_when_the_launcher_does_not_know_it(tmp_path):
    s = _slots(tmp_path, cap=1, pid=100, identity=lambda p: 77.0 if p == 4242 else None)
    path = s.acquire("grain-1")
    assert s.bind(path, 4242) is True
    assert json.loads(path.read_text(encoding="utf-8"))["created"] == 77.0


def test_bind_refuses_a_foreign_slot(tmp_path):
    a = _slots(tmp_path, cap=1, pid=100)
    path = a.acquire("grain-1")
    b = _slots(tmp_path, cap=1, pid=200)
    assert b.bind(path, 4242) is False
    assert json.loads(path.read_text(encoding="utf-8"))["pid"] == 100


def test_release_all_leaves_a_running_driver_its_slot(tmp_path):
    """The scheduler's way out frees what no live driver holds -- and only that."""
    live = {4242}
    s = _slots(tmp_path, cap=2, pid=100, alive=lambda p: p in live)
    bound = s.acquire("grain-1")
    s.bind(bound, 4242)
    s.acquire("grain-2")                                 # taken, never bound
    assert s.release_all() == 1
    assert [p.name for p in Path(tmp_path).glob("slot-*.json")] == [bound.name]
    other = _slots(tmp_path, cap=1, pid=200, alive=lambda p: p in live)
    assert other.acquire("grain-3") is None, "the running driver still holds the seat"
    live.discard(4242)                                   # the driver ends
    assert other.acquire("grain-3") is not None


def test_the_owner_gives_back_a_bound_slot_when_its_driver_ends(tmp_path):
    s = _slots(tmp_path, cap=1, pid=100)
    path = s.acquire("grain-1")
    s.bind(path, 4242)
    assert s.release(path) is True
    assert not path.exists()


def test_a_reused_pid_does_not_hold_a_slot(tmp_path):
    """A live pid whose create time differs is another process: the holder is gone.
    Within the slack, or with no readable create time, the holder still holds."""
    _write_slot(tmp_path, 0, pid=4242, owner=1, created=5.0)
    for current, held in ((5.4, True), (None, True), (99.0, False)):
        s = _slots(tmp_path, cap=1, pid=100, alive=lambda p: True,
                   identity=lambda p, c=current: c)
        assert (s.acquire("grain-1") is None) is held, current
    assert len(list(Path(tmp_path).glob("slot-0.stale-4242-*.json"))) == 1


# ---------------------------------------------------------------- the cap
def test_the_cap_is_never_exceeded(tmp_path):
    """The seat's cap is a property of the seat: the fourth slot does not exist."""
    s = _slots(tmp_path)
    first = s.acquire("grain-1")
    second = s.acquire("grain-2")
    assert first is not None and second is not None
    assert first.name == "slot-0.json" and second.name == "slot-1.json"
    assert s.acquire("grain-3") is None
    assert len(list(Path(tmp_path).glob("slot-*.json"))) == 2


def test_two_owners_never_exceed_the_cap(tmp_path):
    """Two schedulers of the same seat: the second one waits, it does not launch."""
    a = _slots(tmp_path, cap=2, pid=100)
    b = _slots(tmp_path, cap=2, pid=200)
    assert a.acquire("grain-1") is not None
    assert a.acquire("grain-2") is not None
    assert b.acquire("grain-3") is None
    assert b.acquire("grain-4") is None
    assert len(list(Path(tmp_path).glob("slot-*.json"))) == 2


# ---------------------------------------------------------------- reclaiming
def test_a_dead_holder_is_reclaimed(tmp_path):
    """A scheduler that died leaves its slot behind: the next contender takes it."""
    _write_slot(tmp_path, 0, pid=4242)
    s = _slots(tmp_path, cap=2, pid=100, alive=lambda p: False)
    got = s.acquire("grain-1")
    assert got is not None and got.name == "slot-0.json"
    stale = list(Path(tmp_path).glob("slot-0.stale-*.json"))
    assert len(stale) == 1 and "4242" in stale[0].name
    # the slot the dead holder left is now OURS, and the record says so
    record = json.loads(got.read_text(encoding="utf-8"))
    assert record["pid"] == 100 and record["key"] == "grain-1"
    assert "acquired_utc" in record


def test_a_live_holder_is_never_reclaimed(tmp_path):
    """A slot held by a running process is never taken, whatever the key says."""
    _write_slot(tmp_path, 0, pid=4242)
    s = _slots(tmp_path, cap=1, pid=100, alive=lambda p: True)
    assert s.acquire("grain-1") is None
    assert (Path(tmp_path) / "slot-0.json").exists()


def test_an_unreadable_slot_is_only_taken_when_it_is_old(tmp_path):
    """A slot being written right now must not be stolen; an old one may be."""
    empty = Path(tmp_path) / "slot-0.json"
    empty.write_text("", encoding="utf-8")
    now = {"t": 10000.0}
    s = _slots(tmp_path, cap=1, pid=100, alive=lambda p: True, clock=lambda: now["t"])
    assert s.acquire("grain-1") is None, "a fresh slot is not stolen"
    now["t"] = 10000.0 + S.SLOT_STALE_AGE_S + 1
    import os as _os
    _os.utime(empty, (now["t"] - 120, now["t"] - 120))
    assert s.acquire("grain-1") is not None


# ---------------------------------------------------------------- releasing
def test_release_refuses_a_foreign_slot(tmp_path):
    """A slot is given back only by the owner that took it."""
    a = _slots(tmp_path, cap=2, pid=100)
    path = a.acquire("grain-1")
    b = _slots(tmp_path, cap=2, pid=200)
    assert b.release(path) is False
    assert Path(path).exists(), "the foreign release does not delete the slot"
    assert a.release(path) is True
    assert not Path(path).exists()


def test_release_all_gives_every_slot_back(tmp_path):
    """The scheduler's way out: every slot it holds comes back at once."""
    s = _slots(tmp_path, cap=3, pid=100)
    s.acquire("grain-1")
    s.acquire("grain-2")
    assert len(list(Path(tmp_path).glob("slot-*.json"))) == 2
    assert s.release_all() == 2
    assert list(Path(tmp_path).glob("slot-*.json")) == []


def test_held_names_the_live_holders_only(tmp_path):
    """The log of a full seat names who holds the slots."""
    _write_slot(tmp_path, 0, pid=4242)          # a live holder
    _write_slot(tmp_path, 1, pid=4343, key="dead")
    s = _slots(tmp_path, cap=3, pid=100, alive=lambda p: p == 4242)
    held = s.held()
    assert [h["pid"] for h in held] == [4242]


# ---------------------------------------------------------------- the liveness probe
def test_the_liveness_probe_answers_for_this_process():
    """The default probe must not kill anything — os.kill(pid, 0) TERMINATES a process
    on Windows, so the probe asks the kernel for the exit code instead."""
    assert S.process_alive(os.getpid()) is True
    assert S.process_alive(0x7FFFFFF0) is False


def test_the_create_time_probe_answers_or_says_unknown():
    """psutil present: this process has a create time; a pid that names nothing has none.
    psutil absent: both are None, and liveness alone decides."""
    mine = S.process_created(os.getpid())
    assert mine is None or mine > 0
    assert S.process_created(0x7FFFFFF0) is None
