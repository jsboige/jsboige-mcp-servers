"""Prepares the failing tests of a ledger for a reader of a higher tier.

A generated test that fails on the real code is either an error of the small
model or a defect of the code. This script sorts them, removes what says nothing
about the code (undefined names, unknown fixtures) and prints one question per
function: source, failing tests, what happened. It decides nothing.

    python triage.py --ledger L.jsonl --copy COPY [--only REGEX] [--limit 10]
"""

import argparse
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import targets as target_list  # noqa: E402

QUESTION = """\
Below: a function that runs in production, then tests written by a small model that fail on it.
The small model is often wrong. Answer with one line per test, nothing else:

<test name> | TEST-WRONG
<test name> | DEFECT | <the input, what the code returns, what it should return, the line of the source that decides>
<test name> | UNSPECIFIED | <what the source does not say>

DEFECT: the code contradicts its own docstring, comments, labels, names or evident purpose for an input
that can happen, even when the expected value of the test is not exactly right either. TEST-WRONG: the
expected value is a slip, or the input breaks the contract of the function. UNSPECIFIED: nothing in the
source tells which one is right.
"""

# The tests that pass. Execution says that they detect something, not that they say what they check.
DELIVERED = """\
Below: functions that run in production, each followed by unit tests that PASS on it. A small model wrote
them by looking at the code: a name may announce something else than what the test asserts, and a test may
record a wrong behaviour. Answer with one line per test, nothing else:

<test name> | OK
<test name> | NAME | <a name that is exact: test_ then at most 10 words in snake_case>
<test name> | BUG | <the input, what the code returns, what it should return, the line of the source that decides>

NAME: only when the name is false or misleading, not when it could be better. BUG: the asserted result
contradicts the docstring, comments, labels or names of the source, for an input that can happen.
When in doubt, answer OK.
"""


def kind(error):
    """harness: says nothing about the code; raised: exception from the module; value: another result."""
    if re.search(r"^E\s+(NameError|fixture '|ModuleNotFoundError|ImportError)", error, flags=re.M):
        return "harness"
    frames = re.findall(r"^(\S+?):\d+: in ", error, flags=re.M)
    if frames and not frames[-1].endswith("test_generated.py"):
        return "raised"
    return "value"


def signature(error):
    """Two failures with the same signature are one question."""
    lines = re.findall(r"^E\s+(\S.*)$", error, flags=re.M)
    return re.sub(r"\d+", "0", lines[0])[:80] if lines else error[-80:]


def collect(rows, only=None, keep=lambda row: True):
    """(path, function) -> distinct failures, exceptions of the module first."""
    found = {}
    for row in rows:
        key = row.get("path", ""), row.get("function", "")
        if not keep(row) or (only and not re.search(only, "::".join(key))):
            continue
        for item in row.get("divergences") or []:
            what = kind(item["error"])
            if what == "harness":
                continue
            found.setdefault(key, {}).setdefault((what, signature(item["error"])), item)
    order = sorted(found, key=lambda k: (-sum(w == "raised" for w, _ in found[k]), k))
    return {k: [(w, item) for (w, _), item in sorted(found[k].items(), key=lambda e: e[0])] for k in order}


def question(copy, path, name, items):
    """One function and its failing tests, as shown to the reader."""
    source = target_list.read_source(copy, path)
    shown = "\n\n".join(part for part in target_list.context(source, name) if part)
    tests = ["--- %s (%s)\n```python\n%s\n```\n%s\n" % (item["test"], what, item["code"], item["error"])
             for what, item in items]
    return "\n".join(["=== %s::%s\n```python\n%s\n```" % (path, name, shown), *tests])


def questions(copy, found, size=6):
    """Complete prompts: one function, at most `size` tests, so that a reader answers in time."""
    return [
        {"function": name, "prompt": "\n".join([QUESTION, question(copy, path, name, items[start:start + size])])}
        for (path, name), items in found.items() for start in range(0, len(items), size)
    ]


def delivered(text):
    """(function, its part of the file, its test names), from an assembled test file."""
    for part in re.split(r"^(?=# \w+: \d+ of \d+ modified versions detected$)", text, flags=re.M)[1:]:
        yield re.match(r"# (\w+):", part).group(1), part, re.findall(r"^def (test\w*)\(", part, flags=re.M)


def delivered_questions(copy, path, text, tests=10, size=16000):
    """Complete prompts on the delivered tests, several small functions together."""
    source, prompts = target_list.read_source(copy, path), []
    shown, names = [], []

    def close():
        if names:
            prompts.append({"tests": list(names), "prompt": "\n".join([DELIVERED, *shown])})
        shown.clear()
        names.clear()

    for name, part, found in delivered(text):
        code = "\n\n".join(p for p in target_list.context(source, name) if p)
        block = "=== %s::%s\n```python\n%s\n```\n--- tests\n```python\n%s\n```\n" % (path, name, code, part.strip())
        if len(names) + len(found) > tests or sum(map(len, shown)) + len(block) > size:
            close()
        shown.append(block)
        names.extend(found)
    close()
    return prompts


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--ledger", required=True, nargs="+")
    parser.add_argument("--copy", required=True, help="frozen copy made by driver.py")
    parser.add_argument("--only", help="regular expression on path::function")
    parser.add_argument("--limit", type=int, default=10, help="functions to print")
    parser.add_argument("--per-function", type=int, default=6)
    parser.add_argument("--list", action="store_true", help="counts only")
    args = parser.parse_args(argv)

    from assemble import unchanged

    rows = [row for ledger in args.ledger for row in target_list.read_rows(ledger)]
    found = collect(rows, args.only, unchanged(args.copy))
    if args.list:
        for (path, name), items in found.items():
            print("%2d raised %2d value  %s::%s" % (
                sum(w == "raised" for w, _ in items), sum(w == "value" for w, _ in items), path, name))
        return 0
    print(QUESTION)
    for (path, name), items in list(found.items())[:args.limit]:
        print(question(args.copy, path, name, items[:args.per_function]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
