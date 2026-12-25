"""On demand: unit tests for one Python file, in one JSON answer.

    python ask.py --repo D:/dev/some-repo --path scripts/tool.py [--function name] [--ref HEAD]

For a lane that has just written or changed a script. The code is read from a
commit (`--ref`, default HEAD), never from the working copy: commit first. Nothing
is written in the repository; the answer carries the test file and where to put it.
Count 20 seconds to one minute per function on the po-2025 seat.

The last line printed is the answer:

    {"ok": true, "repo": ..., "sha": ..., "path": ..., "test_file": "scripts/test_gen_tool.py",
     "text": "...", "functions": [{"function", "status", "killed", "mutants", "tests", "survivors"}],
     "to_review": [{"function", "test", "kind", "error", "code"}],
     "review_prompts": [{"function", "prompt"}], "delivered_prompts": [{"tests", "prompt"}],
     "tokens_out": 0, "seconds": 0}

`ok` is true when `text` holds tests that pass on the code of this commit, replayed
as a whole file. `incomplete` is there, and true, when a function asked for has no
record: it is listed with the status `not-run` and a `reason` (`engine-down`). The status of a function is `ok`, `weak` (its tests detect too little),
`too-few-mutants`, or, with a `reason`, `no-run` (no test could be executed: nothing was
measured) and `unloadable` (the module does not load in the sandbox). `to_review` lists tests that failed on the real code: an error of
the small model most of the time, a defect of the code sometimes. `review_prompts` are
the ready questions for a model of a higher tier that tells one from the other;
`delivered_prompts` are its questions on the tests of `text`: exact name, wrong behaviour recorded.
Engine options go after `--`, as for driver.py: `-- --base-url ... --model ...`.
"""

import argparse
import contextlib
import io
import json
import os
import sys
import time
import uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import assemble  # noqa: E402
import driver  # noqa: E402
import targets as target_list  # noqa: E402
import triage  # noqa: E402

PER_FUNCTION = 4
NOTHING = "no function to test: all named in a test file, or too simple, or with foreign imports"


def engine_options(extra, queue_file=HERE / "queue.po2025.json"):
    """The options of the seat, replaced by those the caller gives."""
    given = {e for e in extra if e.startswith("--")}
    options = []
    for name, value in json.loads(Path(queue_file).read_text("utf-8"))["driver"].items():
        if "--" + name not in given and not (name == "key-container" and "--key-env" in given):
            options += ["--" + name, str(value)]
    return options + extra


def answer_for(rows, path, sha, copy, out_dir=None, replay=assemble.replay, repo=None):
    """What the caller gets, from the records of one file. `repo`: its clone, for a name still free there."""
    best = [r for (p, _), r in assemble.best_records(rows).items() if p == path]
    target = assemble.free_name(assemble.destination(path, out_dir), copy, repo or copy)
    relative = os.path.relpath(path, os.path.dirname(target) or ".").replace("\\", "/")
    text, note, errors = "", "", []
    dropped = set()
    for _ in range(2 if best else 0):
        text = assemble.render(path, best, relative, dropped, sha)
        failed, errors, note = replay(copy, {target: text}) if text else (set(), [], "no test left")
        if not failed and not errors:
            break
        dropped |= {t for _, t in failed}
        text = ""
    doubts = {key: items[:PER_FUNCTION] for key, items in triage.collect(rows).items()}
    return {
        "ok": bool(text), "sha": sha, "path": path, "test_file": target if text else "", "text": text,
        "replay": "; ".join([*errors, note]),
        "functions": [{"function": r["function"], "status": r["status"], "killed": r.get("killed", 0),
                       "mutants": r.get("mutants", 0), "tests": r.get("delivered", 0),
                       "survivors": r.get("survivors", [])[:8],
                       **({"reason": r["reason"]} if r.get("reason") else {})} for r in rows],
        "to_review": [{"function": name, "test": item["test"], "kind": what, "error": item["error"],
                       "code": item["code"]}
                      for (_, name), items in doubts.items() for what, item in items],
        "review_prompts": triage.questions(copy, doubts) if doubts else [],
        "delivered_prompts": triage.delivered_questions(copy, path, text) if text else [],
        "tokens_out": sum(r.get("tokens_out", 0) for r in rows),
    }


def mark_untreated(answer, items, rows, code):
    """Names the functions asked for that have no record: a partial run must not read as a whole one."""
    done = {row["function"] for row in rows}
    left = [item["function"] for item in items if item["function"] not in done]
    if not left:
        return answer
    reason = "engine-down" if code == 3 else "not treated (driver exit %s)" % code
    answer["incomplete"] = True
    answer["functions"] = list(answer["functions"]) + [
        {"function": name, "status": "not-run", "killed": 0, "mutants": 0, "tests": 0, "survivors": [],
         "reason": reason} for name in left]
    return answer


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--repo", required=True)
    parser.add_argument("--path", required=True, help="file, relative to the repository")
    parser.add_argument("--function", action="append", default=[], help="default: every function that no test names")
    parser.add_argument("--ref", default="HEAD")
    parser.add_argument("--work", default=".tmp/mini_tests")
    parser.add_argument("--out-dir", help="directory of the test file (default: next to the module)")
    parser.add_argument("extra", nargs="*", help="options of driver.py, after --")
    args = parser.parse_args(argv)
    path = args.path.replace("\\", "/")
    started = time.monotonic()

    work = Path(args.work) / "ask"
    work.mkdir(parents=True, exist_ok=True)
    ticket = work / uuid.uuid4().hex[:12]
    sub = path.split("/")[0]
    frozen = argparse.Namespace(repo=args.repo, ref=args.ref, work=str(work), subdirs=[sub],
                                repo_name=Path(args.repo).resolve().name)
    sha, copy = driver.freeze(frozen)
    if args.function:
        items = [{"path": path, "function": name} for name in args.function]
    else:
        items = [t for t in target_list.list_targets(copy, [sub]) if t["path"] == path]
    answer = {"ok": False, "sha": sha, "path": path, "text": "", "functions": [], "error": NOTHING}
    code = 0
    if items:
        wanted, ledger = ticket.with_suffix(".targets"), ticket.with_suffix(".jsonl")
        wanted.write_text("".join(json.dumps(i) + "\n" for i in items), "utf-8")
        with contextlib.redirect_stdout(io.StringIO()) as log:
            try:
                code = driver.main(["--repo", args.repo, "--ref", sha, "--work", str(work), "--subdirs", sub,
                                    "--targets", str(wanted), "--ledger", str(ledger), *engine_options(args.extra)])
            except SystemExit as exc:  # no Docker, no key: the reason is the answer
                print(exc.code)
        rows = target_list.read_rows(ledger) if ledger.exists() else []
        if rows:
            answer = answer_for(rows, path, sha, copy, args.out_dir, repo=args.repo)
        else:
            answer["error"] = (log.getvalue().strip().splitlines() or ["no record"])[-1]
        mark_untreated(answer, items, rows, code)
    answer["repo"] = frozen.repo_name
    answer["seconds"] = round(time.monotonic() - started, 1)
    print(json.dumps(answer, ensure_ascii=False))
    return 0 if answer["ok"] else (code or 1)


if __name__ == "__main__":
    sys.exit(main())
