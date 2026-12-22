"""Keeps the engine of a seat busy: one pass over the queue of repositories.

    python conveyor.py --queue queue.json [--hours 7] [--dry-run]

`queue.json` lists the repositories in order of priority, with the driver options
they share. For each one: fetch, freeze the head of its default branch, treat the
functions still absent from the ledger. The clones are only read (`git fetch`,
`git archive`): no checkout, no branch, no file is touched there. Delivery stays
a human or higher-tier step: `assemble.py`, then a pull request.

One conveyor at a time per work directory; a second one leaves at once (exit 4).
Meant for a scheduled task: it ends by itself after `--hours`.
"""

import argparse
import datetime
import json
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent


def lock(path):
    """An open handle that holds the lock, or None when another conveyor has it."""
    handle = open(path, "a+", encoding="utf-8")
    try:
        if sys.platform == "win32":
            import msvcrt

            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl

            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        handle.close()
        return None
    return handle


def healthy(base_url):
    url = base_url.rstrip("/").removesuffix("/v1") + "/health"
    try:
        with urllib.request.urlopen(url, timeout=15) as response:
            return response.status == 200
    except OSError:
        return False


def command(entry, queue, work, hours):
    """The driver call for one repository."""
    line = [sys.executable, str(HERE / "driver.py"), "--repo", entry["repo"], "--ref",
            entry.get("ref", "origin/main"), "--work", str(work), "--hours", "%.3f" % hours,
            "--subdirs", *entry["subdirs"]]
    if entry.get("only"):
        line += ["--only", entry["only"]]
    for option, value in queue["driver"].items():
        line += ["--" + option, str(value)]
    return line


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--queue", required=True)
    parser.add_argument("--work", default=".tmp/mini_tests")
    parser.add_argument("--hours", type=float, default=7.0)
    parser.add_argument("--dry-run", action="store_true", help="print the driver calls, run nothing")
    args = parser.parse_args(argv)

    queue = json.loads(Path(args.queue).read_text("utf-8"))
    work = Path(args.work).resolve()
    if args.dry_run:
        for entry in queue["repos"]:
            print(subprocess.list2cmdline(command(entry, queue, work, args.hours)))
        return 0
    work.mkdir(parents=True, exist_ok=True)
    held = lock(work / "conveyor.lock")
    if held is None:
        print("another conveyor is running")
        return 4
    started = time.monotonic()
    log = open(work / "conveyor.log", "a", encoding="utf-8", newline="\n")

    def say(text):
        log.write("%s %s\n" % (datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), text))
        log.flush()

    say("start pid=%d" % os.getpid())
    if not healthy(queue["driver"]["base-url"]):
        say("engine not healthy: nothing done")
        return 3
    code = 0
    for entry in queue["repos"]:
        left = args.hours - (time.monotonic() - started) / 3600
        if left <= 0.05:
            say("time is up")
            break
        subprocess.run(["git", "-C", entry["repo"], "fetch", "--quiet", "origin"], check=False,
                       stdout=log, stderr=log, timeout=900)
        code = subprocess.run(command(entry, queue, work, left), stdout=log, stderr=log, check=False).returncode
        say("%s: driver exit %d" % (entry["repo"], code))
        if code == 3:
            break
    say("end")
    return code


if __name__ == "__main__":
    sys.exit(main())
