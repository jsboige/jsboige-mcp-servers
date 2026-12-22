"""Figures of a ledger, per arm: the bench that compares models and settings.

The unit is the function. A model is worth its place when it detects more
modified versions per GPU hour, not when its answers read well.
"""

import argparse
import collections
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from targets import read_rows  # noqa: E402


def summary(rows):
    """One line of figures for the rows of an arm; unusable targets are left out."""
    rows = [r for r in rows if "kill_rate" in r]
    mutants = sum(r["mutants"] for r in rows)
    first = [r["rounds"][0] for r in rows if r["rounds"]]
    tokens = sum(r["tokens_out"] for r in rows)
    calls = [x for r in rows for x in r["rounds"]]
    return {
        "functions": len(rows),
        "ok": sum(r["status"] == "ok" for r in rows),
        "mutants": mutants,
        "killed": sum(r["killed"] for r in rows),
        "kill_rate": round(sum(r["killed"] for r in rows) / max(1, mutants), 3),
        "kill_rate_round_1": round(sum(x["killed"] for x in first) / max(1, mutants), 3),
        "tests_written": sum(x["written"] for x in calls),
        "tests_wrong": sum(x["failed"] for x in calls),
        "tests_delivered": sum(r["delivered"] for r in rows),
        "calls": len(calls),
        "calls_cut": sum(x["finish"] == "length" for x in calls),
        "tokens_out": tokens,
        "killed_per_1k_tokens": round(1000 * sum(r["killed"] for r in rows) / max(1, tokens), 2),
        "suspects": sum(len(r["suspects"]) for r in rows),
    }


def common(groups):
    """Keep the functions every arm has treated: arms are compared on the same ground."""
    keys = [{(r["path"], r["function"]) for r in rows if "kill_rate" in r} for rows in groups.values()]
    shared = set.intersection(*keys) if keys else set()
    return {arm: [r for r in rows if (r["path"], r["function"]) in shared] for arm, rows in groups.items()}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("ledger", nargs="+")
    parser.add_argument("--common", action="store_true", help="only the functions treated by every arm")
    args = parser.parse_args(argv)
    groups = collections.defaultdict(list)
    for name in args.ledger:
        for row in read_rows(name):
            groups["%s %s" % (row["model"], row.get("arm") or "-")].append(row)
    if args.common:
        groups = common(groups)
    for arm, rows in groups.items():
        print(arm, dict(collections.Counter(r["status"] for r in rows)))
        for key, value in summary(rows).items():
            print("   %-22s %s" % (key, value))
    return 0


if __name__ == "__main__":
    sys.exit(main())
