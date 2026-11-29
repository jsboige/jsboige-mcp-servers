#!/usr/bin/env python3
# --- provenance ---------------------------------------------------------------
# Canonical home is sk-agent: new harness fixes belong here, not in vllm.
# Authored here (28/11, seat-wide slot semaphore) — no vllm counterpart.
# Harness base is the vllm re-copy @ 7a09e1caec22441d9402ab25a222206c8905bfe1.
# -----------------------------------------------------------------------------
"""nb_coder_seat.py — the seat-wide slot semaphore shared by every scheduler (28/11).

A seat runs SEVERAL schedulers (one per batch) against a seat-wide cap of grains. The
cap was enforced by a shell check BEFORE each scheduler started — `running + new <= cap`
read from the state files — which is not atomic: measured 28/11 on po-2028:claudish, at
20:16Z two slots freed and seven waiting launchers all passed the check within 33 s. A
scheduler's own later relaunches (a grain re-offered after a deferral) were not gated
by anything seat-wide at all.

This module is the missing primitive: a directory of slot files, one per grain in
flight, claimed atomically with O_EXCL and released when the grain's process ends. The
cap is then a property of the SEAT, not of each scheduler's own count.

The slot is held by the DRIVER, not by the scheduler (ms#1992 review, 29/11). A slot is
taken by the scheduler before the launch (its record names the scheduler's own pid), then
`bind` rewrites it with the driver's pid and create time as soon as the driver exists.
The scheduler that took it stays its `owner`, the one that gives it back when the
driver ends. A scheduler that EXITS while its drivers still run (the `--timeout-s`
deadline, a kill) leaves their slots held: `release_all` frees only the slots no live
driver holds. Otherwise the relaunched scheduler saw free slots while three drivers were
still mid-build, and launched up to `cap` more on top of them. A slot whose holder is dead
(or whose pid now names another process, told apart by the create time) is reclaimed by
the next contender, race-safely: one rename wins, the losers move on.

Liveness NEVER uses os.kill(pid, 0) on Windows: there it TERMINATES the process
(CPython maps every signal but the two console ones to TerminateProcess). The Windows
path asks the kernel for the exit code instead.

Offline tests: test_nb_coder_seat.py (fake liveness, tmp_path, no socket).
"""

from __future__ import annotations

import json
import os
import time
from datetime import datetime, timezone
from pathlib import Path

# A slot file that cannot be read (empty, truncated by a crash) is only reclaimed when
# it is older than this: a slot being written right now must never be stolen.
SLOT_STALE_AGE_S = 60.0


def _windows_alive(pid: int) -> bool:
    """Is this pid running? (Windows: the kernel's own answer, never a signal.)"""
    import ctypes
    from ctypes import wintypes

    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    STILL_ACTIVE = 259
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    kernel32.GetExitCodeProcess.restype = wintypes.BOOL
    kernel32.GetExitCodeProcess.argtypes = (wintypes.HANDLE,
                                            ctypes.POINTER(wintypes.DWORD))
    kernel32.CloseHandle.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
    handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
    if not handle:
        return False
    try:
        code = wintypes.DWORD()
        if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
            return False
        return code.value == STILL_ACTIVE
    finally:
        kernel32.CloseHandle(handle)


def process_alive(pid: int) -> bool:
    """Is this pid still running?

    NEVER os.kill(pid, 0) on Windows: there it TERMINATES the process. This is the
    only liveness probe the module uses when none is injected."""
    if os.name == "nt":
        return _windows_alive(pid)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True          # it exists, another user owns it
    except OSError:
        return False
    return True


def process_created(pid: int) -> float | None:
    """The create time of a live process (epoch seconds), None when unknown.

    It tells a slot's holder apart from a later process that reused its pid. Needs
    psutil, which the scheduler already uses to adopt detached drivers; without it,
    and for a process that is gone, the answer is None and liveness alone decides."""
    try:
        import psutil
        return float(psutil.Process(int(pid)).create_time())
    except Exception:
        return None


# Two create times naming the same process differ by less than this (psutil rounds them;
# the scheduler's adoption of a detached driver uses the same slack).
CREATE_TIME_SLACK_S = 1.0
# A slot being rewritten by `bind` may be open for reading by a contender at that instant:
# on Windows the replace then fails with a sharing violation, so it is tried again.
BIND_ATTEMPTS = 5
BIND_RETRY_S = 0.05


class SeatSlots:
    """A seat-wide semaphore: at most `cap` slots, held by files in `root`.

    The holder is identified by its pid and create time, so a slot left behind by a dead
    driver is reclaimed instead of shrinking the seat's capacity for ever. The owner is
    the scheduler that took the slot: it gives the slot back when the driver ends.
    """

    def __init__(self, root, cap: int, owner_pid: int,
                 is_alive=process_alive, clock=time.time, identity=process_created):
        self.root = Path(root)
        self.cap = int(cap)
        self.owner_pid = int(owner_pid)
        self.is_alive = is_alive
        self.clock = clock
        self.identity = identity
        self.root.mkdir(parents=True, exist_ok=True)
        self._mine: dict[Path, str] = {}      # slot path -> the key we took it for

    # ------------------------------------------------------------------ internals
    def _slot_path(self, index: int) -> Path:
        return self.root / f"slot-{index}.json"

    def _read(self, path: Path) -> dict | None:
        """The slot's record, or None when it cannot be read as one."""
        try:
            raw = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return None
        try:
            data = json.loads(raw)
        except Exception:
            return None
        if not isinstance(data, dict):
            return None
        pid = data.get("pid")
        if not isinstance(pid, int) or isinstance(pid, bool):
            return None
        return data

    def _holder_alive(self, info: dict) -> bool:
        """Is the process named by this slot record still the one that holds it?

        A live pid whose create time differs from the recorded one is ANOTHER process
        (the pid was reused): the holder is gone. Without a recorded or a readable create
        time, liveness alone decides."""
        pid = info["pid"]
        if not self.is_alive(pid):
            return False
        recorded = info.get("created")
        if not isinstance(recorded, (int, float)) or isinstance(recorded, bool):
            return True
        current = self.identity(pid)
        if current is None:
            return True
        return abs(float(current) - float(recorded)) < CREATE_TIME_SLACK_S

    def _owned(self, info: dict) -> bool:
        """Did THIS scheduler take the slot? (A record without an owner predates `bind`:
        its holder is the scheduler that wrote it.)"""
        return info.get("owner", info.get("pid")) == self.owner_pid

    def _write_record(self, path: Path, record: dict) -> bool:
        """Replace the slot's record in one move (a reader sees the old or the new one,
        never a half-written file)."""
        tmp = path.with_name(f"{path.stem}.bind-{self.owner_pid}.tmp")
        for attempt in range(BIND_ATTEMPTS):
            try:
                tmp.write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")
                os.replace(tmp, path)
                return True
            except OSError:
                if attempt + 1 < BIND_ATTEMPTS:
                    time.sleep(BIND_RETRY_S)
        try:
            os.unlink(tmp)
        except OSError:
            pass
        return False

    def _reclaim(self, path: Path) -> bool:
        """Take a slot whose holder is dead. False when it is still held.

        The rename is the arbiter: exactly one contender renames the file aside, the
        losers get FileNotFoundError and move on to the next slot."""
        info = self._read(path)
        if info is None:
            # unreadable or empty: only an OLD slot may be taken (one being written
            # now must not be stolen)
            try:
                age = self.clock() - path.stat().st_mtime
            except OSError:
                return False
            if age < SLOT_STALE_AGE_S:
                return False
            pid_label = "unknown"
        else:
            if self._holder_alive(info):
                return False
            pid_label = str(info["pid"])
        stale = path.with_name(
            f"{path.stem}.stale-{pid_label}-{int(self.clock())}.json")
        try:
            os.rename(path, stale)
        except OSError:
            return False               # FileNotFoundError: another contender won
        return True

    # ------------------------------------------------------------------ the API
    def _slot_files(self) -> list[Path]:
        """The slot files in play (the ones set aside as stale are not slots)."""
        return [p for p in sorted(self.root.glob("slot-*.json"))
                if ".stale-" not in p.name]

    def acquire(self, key: str) -> Path | None:
        """Take a slot for `key`, or None when every slot is held by a live process."""
        for index in range(self.cap):
            path = self._slot_path(index)
            try:
                fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            except FileExistsError:
                if self._reclaim(path):
                    try:
                        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
                    except FileExistsError:
                        continue        # taken again in the meantime: next slot
                    except OSError:
                        continue
                else:
                    continue
            except OSError:
                continue
            # Until `bind` names the driver, the holder is the scheduler itself.
            record = {"pid": self.owner_pid, "owner": self.owner_pid, "key": key,
                      "created": self.identity(self.owner_pid),
                      "acquired_utc": datetime.now(timezone.utc).isoformat(
                          timespec="seconds")}
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as fh:
                    json.dump(record, fh, ensure_ascii=False)
            except OSError:
                try:
                    os.unlink(path)
                except OSError:
                    pass
                return None
            self._mine[path] = key
            return path
        return None

    def bind(self, path, pid: int, created: float | None = None) -> bool:
        """Hand the slot to the driver just launched for it: from now on the slot lives
        as long as THAT process, whoever its scheduler is.

        Only a slot this owner took, for the key it took it for, is rewritten. `created`
        is the driver's create time when the launcher knows it; otherwise it is read
        here. False (the slot stays the scheduler's) when the slot is not ours or the
        rewrite failed: the slot is then given back at the latest when the scheduler
        exits, as before."""
        path = Path(path)
        info = self._read(path)
        if info is None or not self._owned(info) or info.get("key") != self._mine.get(path):
            return False
        if created is None:
            created = self.identity(int(pid))
        record = {**info, "pid": int(pid), "owner": self.owner_pid,
                  "created": created,
                  "bound_utc": datetime.now(timezone.utc).isoformat(timespec="seconds")}
        return self._write_record(path, record)

    def release(self, path) -> bool:
        """Give the slot back, but only if it is still ours (owner AND key)."""
        path = Path(path)
        info = self._read(path)
        if info is None:
            self._mine.pop(path, None)
            return False
        if not self._owned(info):
            return False
        if info.get("key") != self._mine.get(path):
            return False
        try:
            os.unlink(path)
        except OSError:
            return False
        self._mine.pop(path, None)
        return True

    def _driver_runs(self, info: dict) -> bool:
        """The slot is bound to a process other than this scheduler, and it runs."""
        return info["pid"] != self.owner_pid and self._holder_alive(info)

    def release_all(self) -> int:
        """Give back every slot this owner holds and NO live driver holds. Returns how
        many were released.

        A slot bound to a driver that still runs is left in place: that driver still
        occupies the seat, and a scheduler relaunched on top of it must see the slot
        held (ms#1992 review). The slot comes back when the driver ends, reclaimed by
        the next contender."""
        released = 0
        for path in list(self._mine):
            info = self._read(path)
            if info is not None and self._driver_runs(info):
                self._mine.pop(path, None)
                continue
            if self.release(path):
                released += 1
        # a slot taken before a restart of THIS owner (same pid) is found by its record
        for path in self._slot_files():
            info = self._read(path)
            if info is None or not self._owned(info) or self._driver_runs(info):
                continue
            try:
                os.unlink(path)
                released += 1
            except OSError:
                pass
            self._mine.pop(path, None)
        return released

    def held(self) -> list[dict]:
        """The slots held by a LIVE process, for the log."""
        out = []
        for path in self._slot_files():
            info = self._read(path)
            if info is None:
                continue
            if not self._holder_alive(info):
                continue
            out.append(info)
        return out
